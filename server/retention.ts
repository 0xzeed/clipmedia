import { db, nowIso } from './db.ts';
import { createSupabaseAdminClient } from './supabase.ts';
import { cleanupExpiredTelegramAttachments } from './telegramAttachments.ts';
import { acquireSharedThrottleSlot } from './sharedCache.ts';

export const DEFAULT_RETENTION_DAYS = 90;
const RETENTION_RUN_INTERVAL_MS = 24 * 60 * 60 * 1000;

interface RetentionTableSpec {
  table: string;
  tsColumn: string;
  label: string;
  /** Optional workspace scope column (null for global/shared dedup tables if absent). */
  workspaceColumn: string | null;
}

/**
 * Ephemeral operational log & deduplication tables eligible for 90-day retention.
 * NEVER add publish audit tables here (`posts`, `post_targets`, `publish_jobs`,
 * `publish_attempts`, `publish_logs`, `media_assets`, `content_items`, `content_projects`, `content_batches`).
 */
const OPERATIONAL_RETENTION_TABLES: RetentionTableSpec[] = [
  { table: 'api_activity_logs', tsColumn: 'created_at', label: 'API Activity Logs', workspaceColumn: 'workspace_id' },
  { table: 'queue_worker_runs', tsColumn: 'started_at', label: 'Queue Worker Runs', workspaceColumn: 'workspace_id' },
  { table: 'webhook_deliveries', tsColumn: 'created_at', label: 'Webhook Deliveries', workspaceColumn: 'workspace_id' },
  { table: 'telegram_notification_logs', tsColumn: 'created_at', label: 'Telegram Notification Logs', workspaceColumn: 'workspace_id' },
  { table: 'telegram_update_dedup', tsColumn: 'processed_at', label: 'Telegram Update Dedup', workspaceColumn: 'workspace_id' },
];

export interface RetentionTableReport {
  table: string;
  label: string;
  cutoffIso: string;
  eligibleLocalCount: number;
  prunedLocalCount: number;
  prunedRemoteCount: number | null;
  error?: string;
}

export interface RetentionRunResult {
  ranAt: string;
  retentionDays: number;
  cutoffIso: string;
  dryRun: boolean;
  expiredAttachmentsCleaned: number;
  totalEligibleLocal: number;
  totalPrunedLocal: number;
  totalPrunedRemote: number;
  tables: RetentionTableReport[];
  protectedTables: string[];
}

const PROTECTED_AUDIT_TABLES = [
  'posts',
  'post_targets',
  'publish_jobs',
  'publish_attempts',
  'publish_logs',
  'media_assets',
  'content_items',
  'content_projects',
  'content_batches',
];

let lastRetentionSummary: RetentionRunResult | null = null;

function clampRetentionDays(days?: number): number {
  const num = Number(days);
  if (!Number.isFinite(num)) return DEFAULT_RETENTION_DAYS;
  return Math.max(30, Math.min(365, Math.floor(num)));
}

function computeCutoffIso(retentionDays: number): string {
  return new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
}

function tableExistsLocally(table: string): boolean {
  const row = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`)
    .get(table) as { name?: string } | undefined;
  return Boolean(row?.name);
}

export function getRetentionStatus(workspaceId?: string, retentionDays = DEFAULT_RETENTION_DAYS): {
  defaultRetentionDays: number;
  retentionDays: number;
  cutoffIso: string;
  protectedTables: string[];
  tables: Array<{ table: string; label: string; eligibleLocalCount: number }>;
  lastRun: RetentionRunResult | null;
} {
  const days = clampRetentionDays(retentionDays);
  const cutoffIso = computeCutoffIso(days);

  const tables = OPERATIONAL_RETENTION_TABLES.map((spec) => {
    if (!tableExistsLocally(spec.table)) {
      return { table: spec.table, label: spec.label, eligibleLocalCount: 0 };
    }
    try {
      const row =
        workspaceId && spec.workspaceColumn
          ? (db
              .prepare(
                `SELECT COUNT(*) AS cnt FROM ${spec.table} WHERE ${spec.workspaceColumn} = ? AND ${spec.tsColumn} < ?`
              )
              .get(workspaceId, cutoffIso) as { cnt?: number })
          : (db
              .prepare(`SELECT COUNT(*) AS cnt FROM ${spec.table} WHERE ${spec.tsColumn} < ?`)
              .get(cutoffIso) as { cnt?: number });
      return { table: spec.table, label: spec.label, eligibleLocalCount: Number(row?.cnt || 0) };
    } catch {
      return { table: spec.table, label: spec.label, eligibleLocalCount: 0 };
    }
  });

  return {
    defaultRetentionDays: DEFAULT_RETENTION_DAYS,
    retentionDays: days,
    cutoffIso,
    protectedTables: PROTECTED_AUDIT_TABLES,
    tables,
    lastRun: lastRetentionSummary,
  };
}

/**
 * Runs non-destructive archival & retention on high-volume ephemeral operational logs
 * older than `retentionDays` (default 90 days). Publish history & audit tables are never deleted.
 */
export async function runOperationalRetention(options?: {
  workspaceId?: string;
  retentionDays?: number;
  dryRun?: boolean;
}): Promise<RetentionRunResult> {
  const retentionDays = clampRetentionDays(options?.retentionDays);
  const cutoffIso = computeCutoffIso(retentionDays);
  const dryRun = options?.dryRun === true;
  const workspaceId = options?.workspaceId;
  const admin = createSupabaseAdminClient();

  const tables: RetentionTableReport[] = [];
  let totalEligibleLocal = 0;
  let totalPrunedLocal = 0;
  let totalPrunedRemote = 0;

  for (const spec of OPERATIONAL_RETENTION_TABLES) {
    let eligibleLocalCount = 0;
    let prunedLocalCount = 0;
    let prunedRemoteCount: number | null = null;
    let error: string | undefined;

    if (tableExistsLocally(spec.table)) {
      try {
        const cntRow =
          workspaceId && spec.workspaceColumn
            ? (db
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM ${spec.table} WHERE ${spec.workspaceColumn} = ? AND ${spec.tsColumn} < ?`
                )
                .get(workspaceId, cutoffIso) as { cnt?: number })
            : (db
                .prepare(`SELECT COUNT(*) AS cnt FROM ${spec.table} WHERE ${spec.tsColumn} < ?`)
                .get(cutoffIso) as { cnt?: number });
        eligibleLocalCount = Number(cntRow?.cnt || 0);
        totalEligibleLocal += eligibleLocalCount;

        if (!dryRun && eligibleLocalCount > 0) {
          const delRes =
            workspaceId && spec.workspaceColumn
              ? db
                  .prepare(
                    `DELETE FROM ${spec.table} WHERE ${spec.workspaceColumn} = ? AND ${spec.tsColumn} < ?`
                  )
                  .run(workspaceId, cutoffIso)
              : db
                  .prepare(`DELETE FROM ${spec.table} WHERE ${spec.tsColumn} < ?`)
                  .run(cutoffIso);
          prunedLocalCount = Number(delRes.changes || 0);
          totalPrunedLocal += prunedLocalCount;
        }
      } catch (err) {
        error = err instanceof Error ? err.message : 'Gagal membersihkan log lokal.';
      }
    }

    if (!dryRun && admin) {
      try {
        let q = admin
          .from(spec.table)
          .delete({ count: 'exact' })
          .lt(spec.tsColumn, cutoffIso);
        if (workspaceId && spec.workspaceColumn) {
          q = q.eq(spec.workspaceColumn, workspaceId);
        }
        const { count, error: remErr } = await q;
        if (!remErr) {
          prunedRemoteCount = Number(count || 0);
          totalPrunedRemote += prunedRemoteCount;
        } else if (!/does not exist|schema cache/i.test(remErr.message || '')) {
          error = error ? `${error}; ${remErr.message}` : remErr.message;
        }
      } catch {
        // Ignore unavailable optional migration tables gracefully
      }
    }

    tables.push({
      table: spec.table,
      label: spec.label,
      cutoffIso,
      eligibleLocalCount,
      prunedLocalCount,
      prunedRemoteCount,
      ...(error ? { error } : {}),
    });
  }

  let expiredAttachmentsCleaned = 0;
  if (!dryRun) {
    expiredAttachmentsCleaned = await cleanupExpiredTelegramAttachments().catch(() => 0);
  }

  const result: RetentionRunResult = {
    ranAt: nowIso(),
    retentionDays,
    cutoffIso,
    dryRun,
    expiredAttachmentsCleaned,
    totalEligibleLocal,
    totalPrunedLocal,
    totalPrunedRemote,
    tables,
    protectedTables: PROTECTED_AUDIT_TABLES,
  };

  if (!dryRun) {
    lastRetentionSummary = result;
  }
  return result;
}

/**
 * Throttled once-per-24h retention hook invoked asynchronously at the end of /cron/process-queue.
 * Never delays the 1-minute queue cron on normal ticks.
 */
export async function runOperationalRetentionIfDue(): Promise<void> {
  if (!(await acquireSharedThrottleSlot('operational_retention_24h', Math.floor(RETENTION_RUN_INTERVAL_MS / 1000)))) {
    return;
  }
  await runOperationalRetention({ retentionDays: DEFAULT_RETENTION_DAYS, dryRun: false });
}
