/**
 * ClipMedia — Global Asynchronous Publishing Queue Worker & Diagnostics
 *
 * Key serverless guarantees:
 * - Atomic job claiming via Supabase PostgreSQL RPC `claim_publish_jobs` (`FOR UPDATE SKIP LOCKED`)
 *   with automatic fallback to conditional Supabase locking / local SQLite UTC locking.
 * - Independent per-platform execution with bounded concurrency so Instagram async processing
 *   never blocks YouTube, Facebook, or TikTok jobs.
 * - Persistent Instagram container lifecycle (`Creating Container` -> `Processing` -> `Publishing` -> `Published`)
 *   releasing worker locks cleanly between ticks without false failures or container recreation.
 * - Automatic stale worker lock recovery (preserving IG container IDs without losing progress).
 * - Persistent worker run telemetry in `queue_worker_runs` and comprehensive diagnostics API.
 */

import { db, IS_SERVERLESS, newId, normalizeUtcIso, nowIso } from './db.ts';
import type { PlatformType } from './db.ts';
import { getInfraStatus } from './config.ts';
import { createSupabaseAdminClient } from './supabase.ts';
import { appendJobLog, PublishAdapterError, publishToOfficialPlatform } from './adapters/publisher.ts';
import type { PublishJobRow } from './adapters/publisher.ts';
import {
  MAX_RESUMABLE_RECOVERY_COUNT,
  RESUMABLE_LOCK_LEASE_SECONDS,
} from './resumableUploader.ts';
import { getWorkspaceRetentionPolicy, safeDeleteMediaAsset } from './mediaLibrary.ts';
import { dispatchWebhookEvent } from './webhooks.ts';
import {
  fetchQueueWorkerRunsAuthoritative,
  hydrateClaimedJobsContextFromSupabase,
  hydratePublishJobContextFromSupabase,
  recordQueueWorkerRunAuthoritative,
  refreshPublishJobsFromSupabase,
  scheduleBackgroundSync,
  syncAfterWrite,
  syncPublishJobRowAuthoritative,
  updatePublishJobAuthoritative,
} from './sync.ts';
import type { QueueWorkerRunRecord } from './sync.ts';
import {
  notifyTelegramBatchSummary,
  notifyTelegramPublishingFailed,
  notifyTelegramPublishingStarted,
  notifyTelegramPublishingSuccess,
} from './telegram.ts';
import { cleanupExpiredTelegramAttachments } from './telegramAttachments.ts';
import { processPendingTelegramOutbox } from './telegramRouter.ts';
import { acquireSharedThrottleSlot } from './sharedCache.ts';

export const ACTIVE_JOB_STATUSES = new Set([
  'Draft',
  'Queued',
  'Scheduled',
  'Creating Container',
  'Uploading',
  'Processing',
  'Ready to Publish',
  'Publishing',
  'Retry Scheduled',
]);

export const DEFAULT_WORKER_BATCH_SIZE = Math.max(
  1,
  Math.min(20, Number(process.env.CRON_WORKER_BATCH_SIZE || (IS_SERVERLESS ? 6 : 10)) || 6)
);
export const WORKER_LOCK_LEASE_SECONDS = RESUMABLE_LOCK_LEASE_SECONDS; // 10 minutes (renewed every chunk/stage)
export const STALE_LOCK_THRESHOLD_MS = RESUMABLE_LOCK_LEASE_SECONDS * 1000;
export const WORKER_CONCURRENCY = 4; // Up to 4 independent platform jobs in parallel
export const WORKER_TIME_BUDGET_MS = Number(
  process.env.WORKER_MAX_EXECUTION_MS || (IS_SERVERLESS ? 42_000 : 120_000)
);
export const EXPECTED_SCHEDULER_INTERVAL_SECONDS = Math.max(
  30,
  Number(process.env.QUEUE_SCHEDULER_INTERVAL_SECONDS || 60) || 60
);

export interface QueueProcessSummary {
  runId: string;
  workerId: string;
  triggerSource: string;
  claimed: number;
  published: number;
  processing: number;
  retried: number;
  failed: number;
  recovered: number;
  cleanedMedia: number;
  durationMs: number;
  claimingMode: 'supabase_rpc' | 'supabase_conditional' | 'local_sqlite';
  idle?: boolean;
  maintenanceRan?: boolean;
}

const idleDurationSamples: number[] = [];
const MAX_IDLE_DURATION_SAMPLES = 60;

function recordIdleDurationSample(durationMs: number): void {
  idleDurationSamples.push(Math.max(0, Math.round(durationMs)));
  if (idleDurationSamples.length > MAX_IDLE_DURATION_SAMPLES) {
    idleDurationSamples.shift();
  }
}

export function getIdleCronTimingStats(): {
  samples: number;
  lastMs: number | null;
  avgMs: number | null;
  maxMs: number | null;
} {
  if (idleDurationSamples.length === 0) {
    return { samples: 0, lastMs: null, avgMs: null, maxMs: null };
  }
  const sum = idleDurationSamples.reduce((acc, v) => acc + v, 0);
  const max = idleDurationSamples.reduce((acc, v) => (v > acc ? v : acc), 0);
  return {
    samples: idleDurationSamples.length,
    lastMs: idleDurationSamples[idleDurationSamples.length - 1],
    avgMs: Math.round(sum / idleDurationSamples.length),
    maxMs: max,
  };
}

export interface QueueDiagnosticsReport {
  generatedAt: string;
  workerHealth: 'healthy' | 'delayed' | 'stale' | 'never_run';
  healthMessage: string;
  lastWorkerRun: QueueWorkerRunRecord | null;
  nextExpectedRunAt: string | null;
  recentRuns: QueueWorkerRunRecord[];
  counts: {
    queued: number;
    scheduled: number;
    processing: number;
    retryScheduled: number;
    overdueRetries: number;
    staleJobs: number;
    failed: number;
    actionRequired: number;
    published: number;
  };
  scheduler: {
    intervalSeconds: number;
    cronSecretConfigured: boolean;
    batchSize: number;
    serverlessMode: boolean;
    vercelCronSchedule: string;
    recommendedExternalScheduler: string;
    idleTiming?: {
      samples: number;
      lastMs: number | null;
      avgMs: number | null;
      maxMs: number | null;
    };
  };
}

function mapRemoteClaimedRowToLocal(row: Record<string, unknown>): PublishJobRow {
  const fallbackTs = nowIso();
  const providerMetaJson =
    typeof row.provider_metadata === 'string'
      ? row.provider_metadata
      : JSON.stringify(row.provider_metadata || {});
  const tgEventsJson =
    typeof row.telegram_notified_events === 'string'
      ? row.telegram_notified_events
      : JSON.stringify(row.telegram_notified_events || []);

  const mapped: PublishJobRow = {
    id: String(row.id),
    workspace_id: String(row.workspace_id),
    post_id: String(row.post_id),
    post_target_id: String(row.post_target_id),
    media_asset_id: String(row.media_asset_id),
    social_account_id: String(row.social_account_id),
    platform: String(row.platform) as PlatformType,
    status: String(row.status),
    processing_stage: (row.processing_stage as string) || String(row.status),
    progress_pct: Number(row.progress_pct ?? 0),
    idempotency_key: String(row.idempotency_key),
    retry_count: Number(row.retry_count ?? 0),
    max_retries: Number(row.max_retries ?? 3),
    scheduled_for: normalizeUtcIso(row.scheduled_for) || fallbackTs,
    next_retry_at: normalizeUtcIso(row.next_retry_at),
    external_container_id: (row.external_container_id as string) ?? null,
    external_container_status: (row.external_container_status as string) ?? null,
    processing_started_at: normalizeUtcIso(row.processing_started_at),
    last_checked_at: normalizeUtcIso(row.last_checked_at),
    next_check_at: normalizeUtcIso(row.next_check_at),
    processing_attempts: Number(row.processing_attempts ?? 0),
    publish_submitted_at: normalizeUtcIso(row.publish_submitted_at),
    locked_at: normalizeUtcIso(row.locked_at),
    locked_by: (row.locked_by as string) ?? null,
    worker_lock_expires_at: normalizeUtcIso(row.worker_lock_expires_at),
    provider_metadata_json: providerMetaJson,
    telegram_notified_events_json: tgEventsJson,
  };

  // Mirror claimed job state locally so adapter queries see fresh container/attempt fields
  try {
    db.exec('PRAGMA foreign_keys = OFF;');
    db.prepare(
      `INSERT OR REPLACE INTO publish_jobs (
        id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
        platform, status, processing_stage, progress_pct, idempotency_key, retry_count, max_retries,
        scheduled_for, next_retry_at, external_container_id, external_container_status,
        processing_started_at, last_checked_at, next_check_at, processing_attempts,
        publish_submitted_at, locked_at, locked_by, worker_lock_expires_at,
        started_at, completed_at, duration_ms, platform_post_id, published_url,
        error_code, error_message, provider_metadata_json, telegram_notified_events_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      mapped.id,
      mapped.workspace_id,
      mapped.post_id,
      mapped.post_target_id,
      mapped.media_asset_id,
      mapped.social_account_id,
      mapped.platform,
      mapped.status,
      mapped.processing_stage || mapped.status,
      mapped.progress_pct,
      mapped.idempotency_key,
      mapped.retry_count,
      mapped.max_retries,
      mapped.scheduled_for,
      mapped.next_retry_at,
      mapped.external_container_id ?? null,
      mapped.external_container_status ?? null,
      mapped.processing_started_at ?? null,
      mapped.last_checked_at ?? null,
      mapped.next_check_at ?? null,
      mapped.processing_attempts ?? 0,
      mapped.publish_submitted_at ?? null,
      mapped.locked_at ?? null,
      mapped.locked_by ?? null,
      mapped.worker_lock_expires_at ?? null,
      normalizeUtcIso(row.started_at),
      normalizeUtcIso(row.completed_at),
      row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
      (row.platform_post_id as string) ?? null,
      (row.published_url as string) ?? null,
      (row.error_code as string) ?? null,
      (row.error_message as string) ?? null,
      providerMetaJson,
      tgEventsJson,
      normalizeUtcIso(row.created_at) || fallbackTs,
      normalizeUtcIso(row.updated_at) || fallbackTs
    );
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }

  return mapped;
}

async function recoverAndClaimResumableRemoteJobs(params: {
  admin: NonNullable<ReturnType<typeof createSupabaseAdminClient>>;
  workerId: string;
  batchLimit: number;
  ts: string;
  lockExpiresIso: string;
  staleCutoffIso: string;
  mode: 'recover_only' | 'claim_only' | 'both';
}): Promise<{ jobs: PublishJobRow[]; recovered: number }> {
  const { admin, workerId, batchLimit, ts, lockExpiresIso, staleCutoffIso, mode } = params;
  let recovered = 0;
  const claimed: PublishJobRow[] = [];

  if (mode === 'recover_only' || mode === 'both') {
    const { data: lockedRows } = await admin
      .from('publish_jobs')
      .select('id,processing_stage,progress_pct,publish_submitted_at,locked_at,worker_lock_expires_at,provider_metadata')
      .in('platform', ['youtube', 'facebook'])
      .not('external_container_id', 'is', null)
      .in('status', ['Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing'])
      .not('locked_at', 'is', null)
      .limit(20);

    for (const row of (lockedRows || []) as Array<Record<string, unknown>>) {
      const expiresAt = row.worker_lock_expires_at ? String(row.worker_lock_expires_at) : null;
      const lockedAt = row.locked_at ? String(row.locked_at) : null;
      const isStale = Boolean((expiresAt && expiresAt < ts) || (!expiresAt && lockedAt && lockedAt < staleCutoffIso));
      if (!isStale) continue;

      const metaObj = parseRemoteMetaObj(row.provider_metadata);
      const resumableObj =
        metaObj.resumable && typeof metaObj.resumable === 'object' && !Array.isArray(metaObj.resumable)
          ? ({ ...(metaObj.resumable as Record<string, unknown>) })
          : null;
      const nextRecovery = Math.max(0, Number(resumableObj?.recoveryCount || 0)) + 1;
      const exceeded = nextRecovery >= MAX_RESUMABLE_RECOVERY_COUNT;
      const nextMeta = resumableObj
        ? { ...metaObj, resumable: { ...resumableObj, recoveryCount: nextRecovery } }
        : metaObj;

      const updatePayload: Record<string, unknown> = exceeded
        ? {
            status: 'Action Required',
            processing_stage: 'Action Required',
            locked_at: null,
            locked_by: null,
            worker_lock_expires_at: null,
            next_check_at: null,
            completed_at: ts,
            error_code: 'MAX_RECOVERY_EXCEEDED',
            error_message: `Unggahan terhenti berulang kali (${nextRecovery}x pemulihan otomatis setelah >10 menit tanpa progres). Periksa file video atau ulangi publikasi secara manual.`,
            provider_metadata: nextMeta,
            updated_at: ts,
          }
        : {
            status: 'Processing',
            processing_stage:
              typeof row.processing_stage === 'string' && row.processing_stage
                ? row.processing_stage
                : row.publish_submitted_at
                ? 'Publishing'
                : 'Processing',
            locked_at: null,
            locked_by: null,
            worker_lock_expires_at: null,
            next_check_at: ts,
            provider_metadata: nextMeta,
            updated_at: ts,
          };

      let q = admin
        .from('publish_jobs')
        .update(updatePayload)
        .eq('id', String(row.id))
        .not('locked_at', 'is', null);
      if (expiresAt) {
        q = q.lt('worker_lock_expires_at', ts);
      } else {
        q = q.is('worker_lock_expires_at', null).lt('locked_at', staleCutoffIso);
      }
      const { data: upd } = await q.select('id');
      if (upd && upd.length > 0) recovered++;
    }
  }

  if ((mode === 'claim_only' || mode === 'both') && batchLimit > 0) {
    const { data: dueRows } = await admin
      .from('publish_jobs')
      .select('*')
      .in('platform', ['youtube', 'facebook'])
      .not('external_container_id', 'is', null)
      .in('status', ['Processing', 'Ready to Publish', 'Publishing'])
      .is('locked_at', null)
      .order('next_check_at', { ascending: true, nullsFirst: true })
      .limit(batchLimit * 2);

    for (const cand of (dueRows || []) as Array<Record<string, unknown>>) {
      if (claimed.length >= batchLimit) break;
      const nextCheckMs = cand.next_check_at ? new Date(String(cand.next_check_at)).getTime() : 0;
      if (nextCheckMs > Date.now()) continue;

      const { data: locked } = await admin
        .from('publish_jobs')
        .update({
          locked_at: ts,
          locked_by: workerId,
          worker_lock_expires_at: lockExpiresIso,
          started_at: cand.started_at || ts,
          updated_at: ts,
        })
        .eq('id', String(cand.id))
        .is('locked_at', null)
        .in('status', ['Processing', 'Ready to Publish', 'Publishing'])
        .select('*');

      if (locked && locked.length > 0) {
        claimed.push(mapRemoteClaimedRowToLocal(locked[0] as Record<string, unknown>));
      }
    }
  }

  return { jobs: claimed, recovered };
}

function parseRemoteMetaObj(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string') {
    return safeParseJsonObj(raw);
  }
  return {};
}

/**
 * Atomically recovers stale locks and claims up to `batchSize` due jobs across all platforms.
 * Prefers Supabase PostgreSQL `claim_publish_jobs` (`FOR UPDATE SKIP LOCKED`), falling back
 * to conditional Supabase locking (pre-005 schema) or atomic local SQLite locking.
 */
async function claimDueJobsAtomically(
  workerId: string,
  batchSize: number
): Promise<{
  jobs: PublishJobRow[];
  recovered: number;
  claimingMode: 'supabase_rpc' | 'supabase_conditional' | 'local_sqlite';
}> {
  const admin = createSupabaseAdminClient();
  const ts = nowIso();
  const lockExpiresIso = new Date(Date.now() + WORKER_LOCK_LEASE_SECONDS * 1000).toISOString();
  const staleCutoffIso = new Date(Date.now() - STALE_LOCK_THRESHOLD_MS).toISOString();

  // TIER 1: Authoritative Supabase PostgreSQL FOR UPDATE SKIP LOCKED RPC
  if (admin) {
    try {
      // Near-zero egress idle pre-check: 0-byte HEAD count on active/queued statuses.
      // Only invokes claim_publish_jobs RPC when at least one active/due row exists.
      if (IS_SERVERLESS) {
        const { count: activeCount, error: countErr } = await admin
          .from('publish_jobs')
          .select('id', { count: 'exact', head: true })
          .in('status', [
            'Queued',
            'Scheduled',
            'Creating Container',
            'Uploading',
            'Processing',
            'Ready to Publish',
            'Publishing',
            'Retry Scheduled',
          ]);
        if (!countErr && Number(activeCount || 0) === 0) {
          return { jobs: [], recovered: 0, claimingMode: 'supabase_rpc' };
        }
      }

      // Backward-compatibility guard for deployments before migration 011:
      // protect stale (>10m) YouTube/Facebook resumable jobs before legacy RPC Step 6b runs.
      const preRecover = await recoverAndClaimResumableRemoteJobs({
        admin,
        workerId,
        batchLimit: 0,
        ts,
        lockExpiresIso,
        staleCutoffIso,
        mode: 'recover_only',
      }).catch(() => ({ jobs: [], recovered: 0 }));

      const { data, error } = await admin.rpc('claim_publish_jobs', {
        p_worker_id: workerId,
        p_batch_size: batchSize,
        p_lock_seconds: WORKER_LOCK_LEASE_SECONDS,
      });

      if (!error && Array.isArray(data)) {
        const rows = data as Array<Record<string, unknown>>;
        let recovered = preRecover.recovered + (rows.length > 0 ? Number(rows[0].recovered_stale_count ?? 0) : 0);
        const claimed = rows.map(mapRemoteClaimedRowToLocal);

        // Backward-compatibility claim for due YouTube/Facebook resumable jobs when RPC is still migration 005
        const remaining = batchSize - claimed.length;
        if (remaining > 0) {
          const extra = await recoverAndClaimResumableRemoteJobs({
            admin,
            workerId,
            batchLimit: remaining,
            ts,
            lockExpiresIso,
            staleCutoffIso,
            mode: 'claim_only',
          }).catch(() => ({ jobs: [], recovered: 0 }));
          recovered += extra.recovered;
          const seenIds = new Set(claimed.map((j) => j.id));
          for (const ej of extra.jobs) {
            if (!seenIds.has(ej.id)) {
              claimed.push(ej);
            }
          }
        }

        return { jobs: claimed, recovered, claimingMode: 'supabase_rpc' };
      }

      // TIER 2: Fallback if migration 005 RPC doesn't exist yet in Supabase
      if (error) {
        let recovered = preRecover.recovered;
        // Recover stale non-resumable locks via Supabase direct query (>10 min threshold, max 5x cap)
        const { data: staleRows } = await admin
          .from('publish_jobs')
          .select('id,retry_count,max_retries,external_container_id,platform')
          .in('status', ['Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing'])
          .lt('locked_at', staleCutoffIso)
          .limit(20);

        for (const sr of (staleRows || []) as Array<{
          id: string;
          retry_count: number;
          max_retries: number;
          external_container_id: string | null;
          platform: string;
        }>) {
          if (sr.external_container_id) continue;
          const nextRetries = sr.retry_count + 1;
          const exceededCap = nextRetries >= MAX_RESUMABLE_RECOVERY_COUNT || sr.retry_count >= sr.max_retries;
          const { data: upd } = await admin
            .from('publish_jobs')
            .update({
              status: exceededCap ? 'Action Required' : 'Retry Scheduled',
              processing_stage: exceededCap ? 'Action Required' : 'Retry Scheduled',
              retry_count: exceededCap ? sr.retry_count : nextRetries,
              locked_at: null,
              locked_by: null,
              worker_lock_expires_at: null,
              error_code: exceededCap ? 'MAX_RECOVERY_EXCEEDED' : 'STALE_WORKER_LOCK',
              error_message: exceededCap
                ? 'Eksekusi worker terhenti berulang kali tanpa progres (>10 menit). Silakan periksa file video dan ulangi publikasi secara manual.'
                : 'Eksekusi worker sebelumnya terhenti lebih dari 10 menit dan dipulihkan otomatis.',
              next_retry_at: exceededCap ? null : new Date(Date.now() + 30_000).toISOString(),
              completed_at: exceededCap ? ts : null,
              updated_at: ts,
            })
            .eq('id', sr.id)
            .lt('locked_at', staleCutoffIso)
            .select('id');
          if (upd && upd.length > 0) recovered++;
        }

        const resumableClaim = await recoverAndClaimResumableRemoteJobs({
          admin,
          workerId,
          batchLimit: batchSize,
          ts,
          lockExpiresIso,
          staleCutoffIso,
          mode: 'claim_only',
        }).catch(() => ({ jobs: [], recovered: 0 }));

        const claimed: PublishJobRow[] = [...resumableClaim.jobs];
        const remaining = batchSize - claimed.length;

        if (remaining > 0) {
          const { data: dueRows } = await admin
            .from('publish_jobs')
            .select('*')
            .in('status', ['Queued', 'Scheduled', 'Retry Scheduled'])
            .lte('scheduled_for', ts)
            .is('locked_at', null)
            .order('scheduled_for', { ascending: true })
            .limit(remaining * 2);

          for (const cand of (dueRows || []) as Array<Record<string, unknown>>) {
            if (claimed.length >= batchSize) break;
            const nextRetryMs = cand.next_retry_at ? new Date(String(cand.next_retry_at)).getTime() : 0;
            if (nextRetryMs > Date.now()) continue;

            // Atomic conditional lock in Supabase: only ONE worker wins `locked_at IS NULL`
            const { data: locked } = await admin
              .from('publish_jobs')
              .update({
                locked_at: ts,
                locked_by: workerId,
                worker_lock_expires_at: lockExpiresIso,
                started_at: cand.started_at || ts,
                updated_at: ts,
              })
              .eq('id', String(cand.id))
              .is('locked_at', null)
              .in('status', ['Queued', 'Scheduled', 'Retry Scheduled'])
              .select('*');

            if (locked && locked.length > 0) {
              claimed.push(mapRemoteClaimedRowToLocal(locked[0] as Record<string, unknown>));
            }
          }
        }
        return { jobs: claimed, recovered, claimingMode: 'supabase_conditional' };
      }
    } catch {
      // Fall through to local SQLite atomic claim if Supabase is unreachable
    }
  }

  // TIER 3: Local SQLite atomic recovery & claiming (used in local preview & unit tests)
  // 3a. Recover stale resumable jobs (Instagram, YouTube, Facebook) that ALREADY have a persisted
  //     external_container_id without losing session/offset; cap at MAX_RESUMABLE_RECOVERY_COUNT (5).
  const staleResumableRows = db
    .prepare(
      `SELECT id, platform, processing_stage, publish_submitted_at, provider_metadata_json
       FROM publish_jobs
       WHERE external_container_id IS NOT NULL
         AND status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')
         AND locked_at IS NOT NULL
         AND (
           (worker_lock_expires_at IS NOT NULL AND worker_lock_expires_at < ?)
           OR (worker_lock_expires_at IS NULL AND locked_at < ?)
         )`
    )
    .all(ts, staleCutoffIso) as Array<{
    id: string;
    platform: string;
    processing_stage: string | null;
    publish_submitted_at: string | null;
    provider_metadata_json: string | null;
  }>;

  let staleResumableRecovered = 0;
  for (const sr of staleResumableRows) {
    const metaObj = safeParseJsonObj(sr.provider_metadata_json);
    const resumableObj =
      metaObj.resumable && typeof metaObj.resumable === 'object' && !Array.isArray(metaObj.resumable)
        ? ({ ...(metaObj.resumable as Record<string, unknown>) })
        : null;
    const nextRecovery = Math.max(0, Number(resumableObj?.recoveryCount || 0)) + 1;
    const exceeded = nextRecovery >= MAX_RESUMABLE_RECOVERY_COUNT;
    const nextMeta = resumableObj
      ? JSON.stringify({ ...metaObj, resumable: { ...resumableObj, recoveryCount: nextRecovery } })
      : JSON.stringify(metaObj);

    if (exceeded && sr.platform !== 'instagram') {
      const upd = db
        .prepare(
          `UPDATE publish_jobs
           SET status = 'Action Required',
               processing_stage = 'Action Required',
               locked_at = NULL,
               locked_by = NULL,
               worker_lock_expires_at = NULL,
               next_check_at = NULL,
               completed_at = ?,
               error_code = 'MAX_RECOVERY_EXCEEDED',
               error_message = ?,
               provider_metadata_json = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          ts,
          `Unggahan terhenti berulang kali (${nextRecovery}x pemulihan otomatis setelah >10 menit tanpa progres). Periksa file video atau ulangi publikasi secara manual.`,
          nextMeta,
          ts,
          sr.id
        );
      if (upd.changes > 0) staleResumableRecovered++;
    } else {
      const nextStage =
        sr.platform === 'instagram'
          ? sr.publish_submitted_at
            ? 'Publishing'
            : 'Processing'
          : sr.processing_stage || 'Processing';
      const upd = db
        .prepare(
          `UPDATE publish_jobs
           SET status = 'Processing',
               processing_stage = ?,
               locked_at = NULL,
               locked_by = NULL,
               worker_lock_expires_at = NULL,
               next_check_at = ?,
               provider_metadata_json = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(nextStage, ts, nextMeta, ts, sr.id);
      if (upd.changes > 0) staleResumableRecovered++;
    }
  }

  // 3b. Recover other abandoned locked jobs (no resumable session yet), with max recovery cap
  const staleOtherRes = db
    .prepare(
      `UPDATE publish_jobs
       SET status = CASE WHEN retry_count < max_retries AND retry_count < ? THEN 'Retry Scheduled' ELSE 'Action Required' END,
           processing_stage = CASE WHEN retry_count < max_retries AND retry_count < ? THEN 'Retry Scheduled' ELSE 'Action Required' END,
           retry_count = CASE WHEN retry_count < max_retries AND retry_count < ? THEN retry_count + 1 ELSE retry_count END,
           locked_at = NULL,
           locked_by = NULL,
           worker_lock_expires_at = NULL,
           error_code = CASE WHEN retry_count < max_retries AND retry_count < ? THEN 'STALE_WORKER_LOCK' ELSE 'MAX_RECOVERY_EXCEEDED' END,
           error_message = CASE
             WHEN retry_count < max_retries AND retry_count < ? THEN 'Eksekusi worker sebelumnya terhenti lebih dari 10 menit dan dipulihkan otomatis.'
             ELSE 'Eksekusi worker terhenti berulang kali tanpa selesai. Silakan periksa file video dan ulangi publikasi secara manual.'
           END,
           next_retry_at = CASE WHEN retry_count < max_retries AND retry_count < ? THEN ? ELSE NULL END,
           completed_at = CASE WHEN retry_count < max_retries AND retry_count < ? THEN NULL ELSE ? END,
           updated_at = ?
       WHERE status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')
         AND external_container_id IS NULL
         AND locked_at IS NOT NULL
         AND (
           (worker_lock_expires_at IS NOT NULL AND worker_lock_expires_at < ?)
           OR (worker_lock_expires_at IS NULL AND locked_at < ?)
         )`
    )
    .run(
      MAX_RESUMABLE_RECOVERY_COUNT - 1,
      MAX_RESUMABLE_RECOVERY_COUNT - 1,
      MAX_RESUMABLE_RECOVERY_COUNT - 1,
      MAX_RESUMABLE_RECOVERY_COUNT - 1,
      MAX_RESUMABLE_RECOVERY_COUNT - 1,
      MAX_RESUMABLE_RECOVERY_COUNT - 1,
      new Date(Date.now() + 30_000).toISOString(),
      MAX_RESUMABLE_RECOVERY_COUNT - 1,
      ts,
      ts,
      ts,
      staleCutoffIso
    );

  const recovered = staleResumableRecovered + Number(staleOtherRes.changes || 0);

  // 3c. Select due candidates (queued/scheduled/retry jobs AND resumable IG/YT/FB sessions ready for next chunk/check)
  const candidates = db
    .prepare(
      `SELECT * FROM publish_jobs
       WHERE (
         locked_at IS NULL
         OR (worker_lock_expires_at IS NOT NULL AND worker_lock_expires_at < ?)
         OR (worker_lock_expires_at IS NULL AND locked_at < ?)
       )
       AND (
         (
           status IN ('Queued', 'Scheduled', 'Retry Scheduled')
           AND scheduled_for <= ?
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         )
         OR (
           external_container_id IS NOT NULL
           AND status IN ('Processing', 'Ready to Publish', 'Publishing')
           AND (next_check_at IS NULL OR next_check_at <= ?)
         )
       )
       ORDER BY
         CASE
           WHEN external_container_id IS NOT NULL AND status IN ('Processing', 'Ready to Publish', 'Publishing') THEN 0
           WHEN status = 'Retry Scheduled' THEN 1
           ELSE 2
         END ASC,
         COALESCE(next_check_at, next_retry_at, scheduled_for, created_at) ASC
       LIMIT ?`
    )
    .all(ts, staleCutoffIso, ts, ts, ts, batchSize) as unknown as PublishJobRow[];

  const claimed: PublishJobRow[] = [];
  for (const job of candidates) {
    const lockRes = db
      .prepare(
        `UPDATE publish_jobs
         SET locked_at = ?, locked_by = ?, worker_lock_expires_at = ?,
             started_at = COALESCE(started_at, ?), updated_at = ?
         WHERE id = ?
           AND (
             locked_at IS NULL
             OR (worker_lock_expires_at IS NOT NULL AND worker_lock_expires_at < ?)
             OR (worker_lock_expires_at IS NULL AND locked_at < ?)
           )`
      )
      .run(ts, workerId, lockExpiresIso, ts, ts, job.id, ts, staleCutoffIso);

    if (lockRes.changes > 0) {
      claimed.push({
        ...job,
        locked_at: ts,
        locked_by: workerId,
        worker_lock_expires_at: lockExpiresIso,
      });
    }
  }

  return { jobs: claimed, recovered, claimingMode: 'local_sqlite' };
}

async function releaseUnusedClaim(job: PublishJobRow): Promise<void> {
  const ts = nowIso();
  db.prepare(
    `UPDATE publish_jobs SET locked_at = NULL, locked_by = NULL, worker_lock_expires_at = NULL, updated_at = ? WHERE id = ?`
  ).run(ts, job.id);
  await updatePublishJobAuthoritative(job.id, {
    locked_at: null,
    locked_by: null,
    worker_lock_expires_at: null,
    updated_at: ts,
  });
}

function safeParseJsonObj(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function executeSingleClaimedJob(
  job: PublishJobRow
): Promise<'published' | 'processing' | 'retried' | 'failed'> {
  const startMs = Date.now();
  const startIso = nowIso();
  const isResumableContinuation = Boolean(job.external_container_id);

  // Transition initial jobs to active status while preserving resumable upload/container stage & progress
  if (!isResumableContinuation) {
    const activeStatus = job.platform === 'instagram' ? 'Creating Container' : 'Uploading';
    const activeProgress = job.platform === 'instagram' ? 20 : 5;
    db.prepare(
      `UPDATE publish_jobs
       SET status = ?, processing_stage = ?, progress_pct = ?, updated_at = ?
       WHERE id = ?`
    ).run(activeStatus, activeStatus, activeProgress, startIso, job.id);
    await updatePublishJobAuthoritative(job.id, {
      status: activeStatus,
      processing_stage: activeStatus,
      progress_pct: activeProgress,
      updated_at: startIso,
    });
  }

  const attemptId = newId();
  const attemptNum = isResumableContinuation
    ? Math.max(1, job.retry_count + 1)
    : job.retry_count + 1;

  if (!isResumableContinuation) {
    db.prepare(
      `INSERT INTO publish_attempts (id, publish_job_id, attempt_number, status, started_at)
       VALUES (?, ?, ?, ?, ?)`
    ).run(attemptId, job.id, attemptNum, job.platform === 'instagram' ? 'Creating Container' : 'Uploading', startIso);
  }

  let jobMeta = db
    .prepare(
      `SELECT p.title, sa.display_name AS account_name
       FROM posts p
       JOIN social_accounts sa ON sa.id = ?
       WHERE p.id = ?`
    )
    .get(job.social_account_id, job.post_id) as { title?: string; account_name?: string } | undefined;

  if (!jobMeta && getInfraStatus().supabaseConfigured) {
    await hydratePublishJobContextFromSupabase(job).catch(() => undefined);
    jobMeta = db
      .prepare(
        `SELECT p.title, sa.display_name AS account_name
         FROM posts p
         JOIN social_accounts sa ON sa.id = ?
         WHERE p.id = ?`
      )
      .get(job.social_account_id, job.post_id) as { title?: string; account_name?: string } | undefined;
  }

  // Send deduplicated publishing_started notification only on initial start/retry (not on resumable chunk/status ticks)
  if (!isResumableContinuation) {
    await notifyTelegramPublishingStarted(job.workspace_id, {
      jobId: job.id,
      postId: job.post_id,
      title: jobMeta?.title || 'Konten Video',
      platform: job.platform,
      accountName: jobMeta?.account_name || null,
      attemptNumber: attemptNum,
    }).catch(() => {});
  }

  try {
    const result = await publishToOfficialPlatform(job);

    // =========================================================================
    // ASYNC PROCESSING CONTINUATION (IG container / YT & FB resumable chunks)
    // =========================================================================
    if ('outcome' in result && result.outcome === 'pending_processing') {
      const checkIso = nowIso();
      const mergedMeta = {
        ...safeParseJsonObj(job.provider_metadata_json),
        ...result.providerMetadataPatch,
      };
      const metaStr = JSON.stringify(mergedMeta);

      db.prepare(
        `UPDATE publish_jobs
         SET status = ?, processing_stage = ?, progress_pct = ?,
             external_container_id = ?, external_container_status = ?,
             processing_started_at = ?, last_checked_at = ?, next_check_at = ?,
             processing_attempts = ?, publish_submitted_at = ?,
             locked_at = NULL, locked_by = NULL, worker_lock_expires_at = NULL,
             error_code = NULL, error_message = NULL,
             provider_metadata_json = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        result.status,
        result.processingStage,
        result.progressPct,
        result.containerId,
        result.containerStatus,
        result.processingStartedAt,
        result.lastCheckedAt,
        result.nextCheckAt,
        result.processingAttempts,
        result.publishSubmittedAt,
        metaStr,
        checkIso,
        job.id
      );

      if (!isResumableContinuation) {
        db.prepare(
          `UPDATE publish_attempts SET status = 'Processing', http_status = 200, finished_at = ? WHERE id = ?`
        ).run(checkIso, attemptId);
      }

      await updatePublishJobAuthoritative(job.id, {
        status: result.status,
        processing_stage: result.processingStage,
        progress_pct: result.progressPct,
        external_container_id: result.containerId,
        external_container_status: result.containerStatus,
        processing_started_at: result.processingStartedAt,
        last_checked_at: result.lastCheckedAt,
        next_check_at: result.nextCheckAt,
        processing_attempts: result.processingAttempts,
        publish_submitted_at: result.publishSubmittedAt,
        locked_at: null,
        locked_by: null,
        worker_lock_expires_at: null,
        error_code: null,
        error_message: null,
        provider_metadata: mergedMeta,
        updated_at: checkIso,
      });

      return 'processing';
    }

    // =========================================================================
    // TERMINAL SUCCESS (PUBLISHED)
    // =========================================================================
    const finishIso = nowIso();
    const durationMs = Date.now() - startMs;
    const mergedMeta = {
      ...safeParseJsonObj(job.provider_metadata_json),
      ...(result.providerMetadataPatch || {}),
    };

    db.prepare(
      `UPDATE publish_jobs
       SET status = 'Published', processing_stage = 'Published', progress_pct = 100,
           external_container_status = CASE WHEN platform = 'instagram' THEN 'PUBLISHED' ELSE external_container_status END,
           next_check_at = NULL, next_retry_at = NULL,
           locked_at = NULL, locked_by = NULL, worker_lock_expires_at = NULL,
           completed_at = ?, duration_ms = ?, platform_post_id = ?, published_url = ?,
           error_code = NULL, error_message = NULL,
           provider_metadata_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      finishIso,
      durationMs,
      result.platformPostId,
      result.publishedUrl,
      JSON.stringify(mergedMeta),
      finishIso,
      job.id
    );

    if (!isResumableContinuation) {
      db.prepare(
        `UPDATE publish_attempts SET status = 'Published', http_status = 200, finished_at = ? WHERE id = ?`
      ).run(finishIso, attemptId);
    }

    appendJobLog(job.workspace_id, job.id, 'info', 'Publikasi dikonfirmasi berhasil oleh platform.', {
      platformPostId: result.platformPostId,
      publishedUrl: result.publishedUrl,
      reconciled: Boolean(result.reconciled),
    });

    await updatePublishJobAuthoritative(job.id, {
      status: 'Published',
      processing_stage: 'Published',
      progress_pct: 100,
      external_container_status: job.platform === 'instagram' ? 'PUBLISHED' : job.external_container_status ?? null,
      next_check_at: null,
      next_retry_at: null,
      locked_at: null,
      locked_by: null,
      worker_lock_expires_at: null,
      completed_at: finishIso,
      duration_ms: durationMs,
      platform_post_id: result.platformPostId,
      published_url: result.publishedUrl,
      error_code: null,
      error_message: null,
      provider_metadata: mergedMeta,
      updated_at: finishIso,
    });

    await notifyTelegramPublishingSuccess(job.workspace_id, {
      jobId: job.id,
      postId: job.post_id,
      title: jobMeta?.title || 'Konten Video',
      platform: job.platform,
      accountName: jobMeta?.account_name || null,
      publishedUrl: result.publishedUrl,
      durationMs,
    }).catch(() => {});

    await evaluatePostCompletionAndCleanup(job.workspace_id, job.post_id, job.media_asset_id).catch(
      () => undefined
    );
    if (!IS_SERVERLESS) {
      scheduleBackgroundSync(job.workspace_id);
    }
    return 'published';
  } catch (err) {
    const finishIso = nowIso();
    const durationMs = Date.now() - startMs;
    const isAdapterErr = err instanceof PublishAdapterError;
    const errCode = isAdapterErr ? err.code : 'UNKNOWN_ERROR';
    const errMsg = err instanceof Error ? err.message : 'Kesalahan tidak terduga saat publikasi.';
    const httpStatus = isAdapterErr ? (err.httpStatus ?? null) : null;
    const transient = isAdapterErr ? err.transient : false;
    const actionRequired = isAdapterErr ? err.actionRequired : false;
    const clearContainer = isAdapterErr ? Boolean(err.clearContainer) : false;

    const settings = db
      .prepare(`SELECT retry_backoff_seconds, failed_retention_hours FROM app_settings WHERE workspace_id = ?`)
      .get(job.workspace_id) as { retry_backoff_seconds: number; failed_retention_hours: number } | undefined;

    const baseBackoff = settings?.retry_backoff_seconds ?? 60;
    const canRetry = transient && !actionRequired && attemptNum <= job.max_retries;
    const nextStatus = actionRequired ? 'Action Required' : canRetry ? 'Retry Scheduled' : 'Failed';
    const backoffSeconds = Math.min(900, baseBackoff * Math.pow(2, job.retry_count));
    const nextRetryAt = canRetry ? new Date(Date.now() + backoffSeconds * 1000).toISOString() : null;
    const nextContainerId = clearContainer ? null : (job.external_container_id ?? null);
    const nextContainerStatus = clearContainer ? null : (job.external_container_status ?? null);
    const nextPublishSubmitted = clearContainer ? null : (job.publish_submitted_at ?? null);
    const mergedMeta = {
      ...safeParseJsonObj(job.provider_metadata_json),
      ...(isAdapterErr && err.providerMetadataPatch ? err.providerMetadataPatch : {}),
    };
    const preserveResumableProgress =
      !clearContainer && Boolean(nextContainerId || mergedMeta.resumable);
    const nextProgressPct = preserveResumableProgress ? Math.max(0, job.progress_pct || 0) : 0;
    const nextStageLabel =
      preserveResumableProgress && nextStatus === 'Retry Scheduled' && job.processing_stage
        ? job.processing_stage
        : nextStatus;

    db.prepare(
      `UPDATE publish_jobs
       SET status = ?, processing_stage = ?, progress_pct = ?, retry_count = ?, next_retry_at = ?,
           next_check_at = NULL,
           external_container_id = ?, external_container_status = ?, publish_submitted_at = ?,
           locked_at = NULL, locked_by = NULL, worker_lock_expires_at = NULL,
           completed_at = ?, duration_ms = ?,
           error_code = ?, error_message = ?, provider_metadata_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      nextStatus,
      nextStageLabel,
      nextProgressPct,
      canRetry ? attemptNum : job.retry_count,
      nextRetryAt,
      nextContainerId,
      nextContainerStatus,
      nextPublishSubmitted,
      nextStatus === 'Failed' || nextStatus === 'Action Required' ? finishIso : null,
      durationMs,
      errCode,
      errMsg,
      JSON.stringify(mergedMeta),
      finishIso,
      job.id
    );

    if (!isResumableContinuation) {
      db.prepare(
        `UPDATE publish_attempts
         SET status = ?, http_status = ?, error_code = ?, error_message = ?, finished_at = ?
         WHERE id = ?`
      ).run(nextStatus === 'Retry Scheduled' ? 'Retry Scheduled' : nextStatus, httpStatus, errCode, errMsg, finishIso, attemptId);
    }

    appendJobLog(job.workspace_id, job.id, 'error', errMsg, { errCode, nextStatus, nextRetryAt, clearContainer });

    await updatePublishJobAuthoritative(job.id, {
      status: nextStatus,
      processing_stage: nextStageLabel,
      progress_pct: nextProgressPct,
      retry_count: canRetry ? attemptNum : job.retry_count,
      next_retry_at: nextRetryAt,
      next_check_at: null,
      external_container_id: nextContainerId,
      external_container_status: nextContainerStatus,
      publish_submitted_at: nextPublishSubmitted,
      locked_at: null,
      locked_by: null,
      worker_lock_expires_at: null,
      completed_at: nextStatus === 'Failed' || nextStatus === 'Action Required' ? finishIso : null,
      duration_ms: durationMs,
      error_code: errCode,
      error_message: errMsg,
      provider_metadata: mergedMeta,
      updated_at: finishIso,
    });

    if (nextStatus === 'Failed' || nextStatus === 'Action Required') {
      const failedRetention = settings?.failed_retention_hours ?? 168;
      const newExpiry = new Date(Date.now() + failedRetention * 3600 * 1000).toISOString();
      db.prepare(`UPDATE media_assets SET expires_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`).run(
        newExpiry,
        finishIso,
        job.media_asset_id
      );
      await notifyTelegramPublishingFailed(job.workspace_id, {
        jobId: job.id,
        postId: job.post_id,
        title: jobMeta?.title || 'Konten Video',
        platform: job.platform,
        accountName: jobMeta?.account_name || null,
        status: nextStatus,
        errorCode: errCode,
        errorMessage: errMsg,
      }).catch(() => {});
      await evaluatePostCompletionAndCleanup(job.workspace_id, job.post_id, job.media_asset_id).catch(
        () => undefined
      );
      if (!IS_SERVERLESS) {
        scheduleBackgroundSync(job.workspace_id);
      }
      return 'failed';
    }

    if (!IS_SERVERLESS) {
      scheduleBackgroundSync(job.workspace_id);
    }
    return 'retried';
  }
}

export async function processPendingQueue(
  workerId = `worker-${process.pid}`,
  batchSize = DEFAULT_WORKER_BATCH_SIZE,
  triggerSource = 'cron'
): Promise<QueueProcessSummary> {
  const runId = newId();
  const startedMs = Date.now();
  const startedAt = nowIso();
  const clampedBatch = Math.max(1, Math.min(20, Number(batchSize) || DEFAULT_WORKER_BATCH_SIZE));

  let claimed: PublishJobRow[] = [];
  let recovered = 0;
  let claimingMode: 'supabase_rpc' | 'supabase_conditional' | 'local_sqlite' = 'local_sqlite';
  let published = 0;
  let processing = 0;
  let retried = 0;
  let failed = 0;
  let cleanedMedia = 0;
  let runError: string | null = null;

  let runIdleMaintenance = false;
  let isIdleTick = false;

  try {
    const claimRes = await claimDueJobsAtomically(workerId, clampedBatch);
    claimed = claimRes.jobs;
    recovered = claimRes.recovered;
    claimingMode = claimRes.claimingMode;

    isIdleTick = claimed.length === 0 && recovered === 0;

    if (isIdleTick) {
      // Single coordinated gate for ALL idle background work (outbox, expired media, heartbeat, retention).
      // 14 out of 15 idle 1-min ticks return immediately after the single 0-byte HEAD pre-check.
      runIdleMaintenance = await acquireSharedThrottleSlot('queue_idle_maintenance_15m', 15 * 60);
      if (runIdleMaintenance) {
        if (Date.now() - startedMs < WORKER_TIME_BUDGET_MS) {
          const shouldSweepMedia = await acquireSharedThrottleSlot(
            'queue_cleanup_expired_media_60m',
            60 * 60
          );
          if (shouldSweepMedia) {
            cleanedMedia = await cleanupExpiredMedia();
          }
        }
        await processPendingTelegramOutbox().catch(() => undefined);
      }
    } else {
      // Cold-start serverless guarantee: hydrate parent posts, post_targets, media_assets,
      // social_accounts, and oauth_credentials from Supabase BEFORE running any publisher adapter.
      if (claimed.length > 0 && getInfraStatus().supabaseConfigured) {
        await hydrateClaimedJobsContextFromSupabase(claimed);
      }

      // Execute independent platform jobs with bounded concurrency so Instagram never blocks YouTube/Facebook/TikTok
      let cursor = 0;
      const concurrency = Math.min(WORKER_CONCURRENCY, Math.max(1, claimed.length));
      const workers: Promise<void>[] = [];

      for (let w = 0; w < concurrency; w++) {
        workers.push(
          (async () => {
            while (cursor < claimed.length) {
              const idx = cursor++;
              const job = claimed[idx];
              if (!job) break;

              // Respect serverless execution time budget so worker finishes cleanly before Vercel kills it
              if (Date.now() - startedMs >= WORKER_TIME_BUDGET_MS) {
                await releaseUnusedClaim(job);
                continue;
              }

              const outcome = await executeSingleClaimedJob(job);
              if (outcome === 'published') published++;
              else if (outcome === 'processing') processing++;
              else if (outcome === 'retried') retried++;
              else if (outcome === 'failed') failed++;
            }
          })()
        );
      }

      await Promise.allSettled(workers);

      if (Date.now() - startedMs < WORKER_TIME_BUDGET_MS && claimed.length > 0) {
        cleanedMedia = await cleanupExpiredMedia();
      }
      await processPendingTelegramOutbox().catch(() => undefined);
    }

    if (recovered > 0 || cleanedMedia > 0) {
      if (IS_SERVERLESS) {
        await syncAfterWrite();
      } else {
        scheduleBackgroundSync();
      }
    }
  } catch (err) {
    runError = err instanceof Error ? err.message : 'Kesalahan internal worker antrean.';
  }

  const finishedAt = nowIso();
  const durationMs = Date.now() - startedMs;

  if (isIdleTick && !runError) {
    recordIdleDurationSample(durationMs);
  }

  // Only persist worker run row when active, errored, or on the 15-min idle maintenance tick
  if (!isIdleTick || runIdleMaintenance || runError) {
    await recordQueueWorkerRunAuthoritative({
      id: runId,
      worker_id: workerId,
      trigger_source: triggerSource,
      started_at: startedAt,
      finished_at: finishedAt,
      duration_ms: durationMs,
      status: runError ? 'failed' : 'completed',
      claimed_count: claimed.length,
      published_count: published,
      processing_count: processing,
      retried_count: retried,
      failed_count: failed,
      recovered_count: recovered,
      cleaned_media_count: cleanedMedia,
      error_message: runError,
      metadata: {
        claimingMode,
        batchSize: clampedBatch,
        serverless: IS_SERVERLESS,
        idle: isIdleTick,
        maintenanceRan: runIdleMaintenance,
      },
      created_at: startedAt,
    }).catch(() => undefined);
  }

  return {
    runId,
    workerId,
    triggerSource,
    claimed: claimed.length,
    published,
    processing,
    retried,
    failed,
    recovered,
    cleanedMedia,
    durationMs,
    claimingMode,
    idle: isIdleTick,
    maintenanceRan: runIdleMaintenance,
  };
}

export async function getQueueDiagnostics(
  workspaceId: string,
  options?: { skipRefresh?: boolean }
): Promise<QueueDiagnosticsReport> {
  if (!options?.skipRefresh && IS_SERVERLESS && getInfraStatus().supabaseConfigured) {
    await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
  }

  const nowMs = Date.now();
  const nowStr = new Date(nowMs).toISOString();
  const staleCutoffStr = new Date(nowMs - STALE_LOCK_THRESHOLD_MS).toISOString();
  const overdueCutoffStr = new Date(nowMs - 2 * 60 * 1000).toISOString();

  const recentRuns = await fetchQueueWorkerRunsAuthoritative(8);
  const lastWorkerRun = recentRuns[0] ?? null;

  const jobs = db
    .prepare(
      `SELECT id, status, processing_stage, scheduled_for, next_retry_at, next_check_at,
              locked_at, worker_lock_expires_at, external_container_id
       FROM publish_jobs
       WHERE workspace_id = ?`
    )
    .all(workspaceId) as Array<{
    id: string;
    status: string;
    processing_stage: string | null;
    scheduled_for: string;
    next_retry_at: string | null;
    next_check_at: string | null;
    locked_at: string | null;
    worker_lock_expires_at: string | null;
    external_container_id: string | null;
  }>;

  let queued = 0;
  let scheduled = 0;
  let processing = 0;
  let retryScheduled = 0;
  let overdueRetries = 0;
  let staleJobs = 0;
  let failed = 0;
  let actionRequired = 0;
  let published = 0;

  for (const j of jobs) {
    if (j.status === 'Queued') queued++;
    else if (j.status === 'Scheduled') scheduled++;
    else if (
      j.status === 'Processing' ||
      j.status === 'Uploading' ||
      j.status === 'Creating Container' ||
      j.status === 'Ready to Publish' ||
      j.status === 'Publishing'
    ) {
      processing++;
    } else if (j.status === 'Retry Scheduled') retryScheduled++;
    else if (j.status === 'Failed') failed++;
    else if (j.status === 'Action Required') actionRequired++;
    else if (j.status === 'Published') published++;

    // Detect overdue retries (or overdue queued/scheduled jobs past 2 min without pickup)
    if (
      (j.status === 'Retry Scheduled' || (j.status === 'Queued' && j.next_retry_at)) &&
      j.next_retry_at &&
      j.next_retry_at < overdueCutoffStr
    ) {
      overdueRetries++;
    }

    // Detect stale active worker locks
    const lockExpired =
      j.locked_at &&
      ((j.worker_lock_expires_at && j.worker_lock_expires_at < nowStr) ||
        (!j.worker_lock_expires_at && j.locked_at < staleCutoffStr));
    if (lockExpired && ACTIVE_JOB_STATUSES.has(j.status)) {
      staleJobs++;
    }
  }

  let workerHealth: QueueDiagnosticsReport['workerHealth'] = 'healthy';
  let healthMessage = 'Worker antrean berjalan normal sesuai jadwal.';
  let nextExpectedRunAt: string | null = null;

  if (!lastWorkerRun) {
    workerHealth = 'never_run';
    healthMessage =
      'Belum ada riwayat eksekusi worker otomatis. Pastikan scheduler pg_cron (Supabase) atau cron aktif, atau klik "Jalankan Antrean Sekarang".';
    nextExpectedRunAt = new Date(nowMs + EXPECTED_SCHEDULER_INTERVAL_SECONDS * 1000).toISOString();
  } else {
    const lastMs = new Date(lastWorkerRun.started_at).getTime();
    const ageSec = Math.max(0, Math.floor((nowMs - lastMs) / 1000));
    const expectedNextMs = lastMs + EXPECTED_SCHEDULER_INTERVAL_SECONDS * 1000;
    nextExpectedRunAt = new Date(Math.max(expectedNextMs, nowMs)).toISOString();

    if (lastWorkerRun.status === 'failed') {
      workerHealth = 'stale';
      healthMessage = `Eksekusi worker terakhir gagal: ${lastWorkerRun.error_message || 'kesalahan tidak diketahui'}.`;
    } else if (ageSec > EXPECTED_SCHEDULER_INTERVAL_SECONDS * 5 || overdueRetries > 0 || staleJobs > 0) {
      workerHealth = 'stale';
      healthMessage =
        overdueRetries > 0
          ? `${overdueRetries} job retry melewati jadwal eksekusi (terakhir worker aktif ${Math.round(ageSec / 60)} menit lalu). Periksa jadwal pg_cron Supabase.`
          : staleJobs > 0
          ? `${staleJobs} job memiliki lock worker kedaluwarsa dan siap dipulihkan pada eksekusi berikutnya.`
          : `Worker tidak aktif selama ${Math.round(ageSec / 60)} menit. Vercel Hobby cron hanya berjalan harian; aktifkan Supabase pg_cron 1-menit.`;
    } else if (ageSec > EXPECTED_SCHEDULER_INTERVAL_SECONDS * 2) {
      workerHealth = 'delayed';
      healthMessage = `Worker sedikit terlambat (${ageSec} detik sejak eksekusi terakhir).`;
    } else {
      workerHealth = 'healthy';
      healthMessage = `Worker sehat — eksekusi terakhir ${ageSec} detik lalu (${lastWorkerRun.trigger_source}).`;
    }
  }

  return {
    generatedAt: nowStr,
    workerHealth,
    healthMessage,
    lastWorkerRun,
    nextExpectedRunAt,
    recentRuns,
    counts: {
      queued,
      scheduled,
      processing,
      retryScheduled,
      overdueRetries,
      staleJobs,
      failed,
      actionRequired,
      published,
    },
    scheduler: {
      intervalSeconds: EXPECTED_SCHEDULER_INTERVAL_SECONDS,
      cronSecretConfigured: getInfraStatus().cronSecretConfigured,
      batchSize: DEFAULT_WORKER_BATCH_SIZE,
      serverlessMode: IS_SERVERLESS,
      vercelCronSchedule: '0 0 * * *',
      recommendedExternalScheduler: 'Supabase pg_cron + pg_net (* * * * *)',
      idleTiming: getIdleCronTimingStats(),
    },
  };
}

export async function evaluatePostCompletionAndCleanup(
  workspaceId: string,
  postId: string,
  mediaAssetId: string
): Promise<void> {
  // Refresh latest sibling job states from Supabase on serverless so batch summary is accurate
  if (IS_SERVERLESS && getInfraStatus().supabaseConfigured) {
    await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
  }

  const jobs = db
    .prepare(
      `SELECT j.id, j.status, j.platform, j.published_url, j.error_message,
              sa.display_name AS account_name
       FROM publish_jobs j
       LEFT JOIN social_accounts sa ON sa.id = j.social_account_id
       WHERE j.post_id = ?`
    )
    .all(postId) as Array<{
    id: string;
    status: string;
    platform: string;
    published_url: string | null;
    error_message: string | null;
    account_name: string | null;
  }>;

  if (!jobs.length) return;
  const stillActive = jobs.some((j) => ACTIVE_JOB_STATUSES.has(j.status));
  if (stillActive) return;

  const postRow = db.prepare(`SELECT title FROM posts WHERE id = ?`).get(postId) as { title?: string } | undefined;

  const publishedCount = jobs.filter((j) => j.status === 'Published').length;
  const failedCount = jobs.filter((j) => j.status === 'Failed' || j.status === 'Action Required').length;

  if (publishedCount === jobs.length) {
    await dispatchWebhookEvent(workspaceId, 'publishing.completed', {
      post_id: postId,
      media_asset_id: mediaAssetId,
      jobs,
    }).catch(() => undefined);
  } else if (publishedCount > 0 && failedCount > 0) {
    await dispatchWebhookEvent(workspaceId, 'publishing.partially_completed', {
      post_id: postId,
      media_asset_id: mediaAssetId,
      jobs,
    }).catch(() => undefined);
  } else if (failedCount > 0) {
    await dispatchWebhookEvent(workspaceId, 'publishing.failed', {
      post_id: postId,
      media_asset_id: mediaAssetId,
      jobs,
    }).catch(() => undefined);
  }

  await notifyTelegramBatchSummary(workspaceId, {
    postId,
    title: postRow?.title || 'Konten Video',
    jobs: jobs.map((j) => ({
      platform: j.platform,
      accountName: j.account_name,
      status: j.status,
      publishedUrl: j.published_url,
      errorMessage: j.error_message,
    })),
  }).catch(() => {});

  // Never auto-delete media immediately after publishing when retention mode is 'indefinite'
  // or when the asset is explicitly protected from auto-deletion.
  const policy = getWorkspaceRetentionPolicy(workspaceId);
  if (policy.mode === 'indefinite' || !policy.autoCleanupEnabled) {
    return;
  }

  const assetMeta = db
    .prepare(
      `SELECT protect_from_auto_delete, expires_at FROM media_assets WHERE id = ? AND workspace_id = ?`
    )
    .get(mediaAssetId, workspaceId) as
    | { protect_from_auto_delete: number; expires_at: string | null }
    | undefined;

  if (!assetMeta || assetMeta.protect_from_auto_delete) {
    return;
  }

  // Only clean up when expiration has actually elapsed and no active or failed jobs need the asset
  if (!assetMeta.expires_at || assetMeta.expires_at > nowIso()) {
    return;
  }

  const assetJobs = db
    .prepare(`SELECT status FROM publish_jobs WHERE media_asset_id = ?`)
    .all(mediaAssetId) as Array<{ status: string }>;

  const hasPendingOrFailed = assetJobs.some(
    (j) => ACTIVE_JOB_STATUSES.has(j.status) || j.status === 'Failed' || j.status === 'Action Required'
  );

  if (!hasPendingOrFailed && assetJobs.some((j) => j.status === 'Published')) {
    await deleteMediaAssetSafely(mediaAssetId).catch(() => false);
  }
}

export async function deleteMediaAssetSafely(mediaAssetId: string): Promise<boolean> {
  const asset = db
    .prepare(
      `SELECT id, workspace_id, protect_from_auto_delete, deleted_at FROM media_assets WHERE id = ?`
    )
    .get(mediaAssetId) as
    | { id: string; workspace_id: string; protect_from_auto_delete: number; deleted_at: string | null }
    | undefined;

  if (!asset || asset.deleted_at || asset.protect_from_auto_delete) {
    return false;
  }

  const result = await safeDeleteMediaAsset({
    workspaceId: asset.workspace_id,
    mediaAssetId: asset.id,
    actorId: null,
    actorType: 'system',
    reason: 'automatic_retention_cleanup',
  });
  return result.deleted;
}

export async function cleanupExpiredMedia(): Promise<number> {
  const ts = nowIso();
  const expired = db
    .prepare(
      `SELECT id, workspace_id FROM media_assets
       WHERE deleted_at IS NULL
         AND COALESCE(protect_from_auto_delete, 0) = 0
         AND expires_at IS NOT NULL
         AND expires_at <= ?`
    )
    .all(ts) as Array<{ id: string; workspace_id: string }>;

  let cleaned = 0;
  for (const row of expired) {
    const policy = getWorkspaceRetentionPolicy(row.workspace_id);
    if (policy.mode === 'indefinite' || !policy.autoCleanupEnabled) {
      continue;
    }
    const deleted = await deleteMediaAssetSafely(row.id);
    if (deleted) cleaned++;
  }
  const cleanedTgAttachments = await cleanupExpiredTelegramAttachments().catch(() => 0);
  return cleaned + cleanedTgAttachments;
}

export interface SafeRetryVerificationResult {
  ok: boolean;
  httpStatus: number;
  error?: string;
  errorCode?: string;
  recoveredFromSupabase?: boolean;
  job?: {
    id: string;
    status: string;
    publish_submitted_at: string | null;
    error_code: string | null;
  };
}

/**
 * Safely validates and hydrates a failed/overdue publish job before retrying.
 * Specifically designed to recover legacy/cold-start `POST_NOT_FOUND` jobs ONLY when
 * the authoritative `posts`, `post_targets`, and active `media_assets` records are verified
 * in Supabase and no duplicate publication exists for the same (media_asset_id, social_account_id).
 */
export async function verifyAndPrepareJobForSafeRetry(
  workspaceId: string,
  jobId: string
): Promise<SafeRetryVerificationResult> {
  if (getInfraStatus().supabaseConfigured) {
    await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
  }

  const job = db
    .prepare(
      `SELECT id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
              platform, status, publish_submitted_at, platform_post_id, published_url, error_code
       FROM publish_jobs
       WHERE id = ? AND workspace_id = ?`
    )
    .get(jobId, workspaceId) as
    | {
        id: string;
        workspace_id: string;
        post_id: string;
        post_target_id: string;
        media_asset_id: string;
        social_account_id: string;
        platform: string;
        status: string;
        publish_submitted_at: string | null;
        platform_post_id: string | null;
        published_url: string | null;
        error_code: string | null;
      }
    | undefined;

  if (!job) {
    return { ok: false, httpStatus: 404, error: 'Job tidak ditemukan.', errorCode: 'JOB_NOT_FOUND' };
  }

  if (job.status === 'Published' || job.platform_post_id || job.published_url) {
    return {
      ok: false,
      httpStatus: 409,
      error: 'Job ini sudah terpublikasi dan tidak boleh dijalankan ulang untuk mencegah duplikasi.',
      errorCode: 'ALREADY_PUBLISHED',
    };
  }

  if (!['Failed', 'Action Required', 'Retry Scheduled', 'Draft'].includes(job.status)) {
    return {
      ok: false,
      httpStatus: 409,
      error: `Job berstatus ${job.status} tidak dapat diulang saat ini.`,
      errorCode: 'JOB_NOT_RETRYABLE',
    };
  }

  // Hydrate parent post, target, media asset, and social account directly from Supabase
  let recoveredFromSupabase = false;
  if (getInfraStatus().supabaseConfigured) {
    const ctx = await hydratePublishJobContextFromSupabase(job);
    if (ctx.fetchError) {
      return {
        ok: false,
        httpStatus: 503,
        error: `Gagal memverifikasi data postingan di Supabase sebelum retry: ${ctx.fetchError}`,
        errorCode: 'SUPABASE_CONTEXT_FETCH_ERROR',
      };
    }
    recoveredFromSupabase = ctx.hydrated && ctx.postFound && ctx.targetFound && ctx.mediaFound;
  }

  // Prevent duplicate publications: reject if any OTHER job for the same (media_asset_id, social_account_id)
  // is already Published or actively running.
  const siblingConflict = db
    .prepare(
      `SELECT id, status, published_url
       FROM publish_jobs
       WHERE workspace_id = ?
         AND media_asset_id = ?
         AND social_account_id = ?
         AND id != ?
         AND status IN ('Published', 'Queued', 'Scheduled', 'Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing', 'Retry Scheduled')
       ORDER BY updated_at DESC
       LIMIT 1`
    )
    .get(workspaceId, job.media_asset_id, job.social_account_id, job.id) as
    | { id: string; status: string; published_url: string | null }
    | undefined;

  if (siblingConflict) {
    return {
      ok: false,
      httpStatus: 409,
      error:
        siblingConflict.status === 'Published'
          ? 'Media ini sudah terpublikasi di akun target melalui job lain — retry diblokir demi mencegah publikasi ganda.'
          : `Akun target sudah memiliki job aktif (${siblingConflict.status}) untuk media ini — retry diblokir demi mencegah publikasi ganda.`,
      errorCode: 'DUPLICATE_PUBLICATION_PREVENTED',
    };
  }

  // Verify original publication intent: post, post_target, and non-deleted media_asset MUST exist
  const postExists = db
    .prepare(`SELECT id FROM posts WHERE id = ? AND workspace_id = ?`)
    .get(job.post_id, workspaceId);
  if (!postExists) {
    return {
      ok: false,
      httpStatus: 409,
      error:
        'Data postingan asli tidak ditemukan di Supabase sehingga niat publikasi tidak dapat diverifikasi. Buat publikasi baru dari Pustaka Media jika video masih tersedia.',
      errorCode: 'POST_NOT_FOUND',
    };
  }

  const targetExists = db
    .prepare(`SELECT id FROM post_targets WHERE id = ? AND post_id = ?`)
    .get(job.post_target_id, job.post_id);
  if (!targetExists) {
    return {
      ok: false,
      httpStatus: 409,
      error: 'Target akun postingan asli tidak ditemukan di Supabase sehingga retry tidak dapat dipulihkan secara aman.',
      errorCode: 'TARGET_NOT_FOUND',
    };
  }

  const mediaRow = db
    .prepare(`SELECT id, deleted_at, status, storage_status FROM media_assets WHERE id = ? AND workspace_id = ?`)
    .get(job.media_asset_id, workspaceId) as
    | { id: string; deleted_at: string | null; status: string; storage_status: string | null }
    | undefined;
  if (
    !mediaRow ||
    mediaRow.deleted_at ||
    mediaRow.status === 'deleted' ||
    mediaRow.storage_status === 'deleted' ||
    mediaRow.storage_status === 'missing_in_storage'
  ) {
    return {
      ok: false,
      httpStatus: 409,
      error: 'File video untuk job ini sudah dihapus atau hilang di penyimpanan sehingga tidak dapat dipublikasikan ulang.',
      errorCode: 'MEDIA_UNAVAILABLE',
    };
  }

  return {
    ok: true,
    httpStatus: 200,
    recoveredFromSupabase,
    job: {
      id: job.id,
      status: job.status,
      publish_submitted_at: job.publish_submitted_at,
      error_code: job.error_code,
    },
  };
}

export { syncPublishJobRowAuthoritative };
