import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { db, getTrustedProductionUrl, IS_SERVERLESS, newId, normalizeUtcIso, nowIso } from '../db.ts';
import { sha256Hex } from '../crypto.ts';
import { getInfraStatus, getPreviewOrigin } from '../config.ts';
import {
  buildPaginationMeta,
  invalidateTtlPrefix,
  isHighFrequencyPollingPath,
  parsePaginationParams,
  parseSinceParam,
  sendJsonWithEtag,
  setCacheDiagnosticsHeaders,
  truncatePreview,
} from '../httpUtils.ts';
import { createPresignedUpload, resolveSafeLocalPath, verifyStoredObject } from '../storage.ts';
import { validateExternalUrl } from '../ssrf.ts';
import { dispatchWebhookEvent } from '../webhooks.ts';
import { processPendingQueue } from '../queue.ts';
import {
  ensureApiKeyRuntimeHydrated,
  ensureWorkspaceBaselineHydrated,
  findPostByIdempotencyKeyAuthoritative,
  flushPendingSync,
  getPhase4FeatureFlags,
  persistNewPostAndJobsAuthoritative,
  recordApiActivityLogInSupabase,
  refreshMediaAssetsFromSupabase,
  refreshPublishJobsFromSupabase,
  refreshSingleMediaAssetFromSupabase,
  refreshTelegramRouterFromSupabase,
  scheduleBackgroundSync,
  syncAfterWrite,
  syncPublishJobRowAuthoritative,
  touchApiKeyLastUsedInSupabase,
  upsertMediaAssetAuthoritative,
  verifyApiKeyFromSupabase,
} from '../sync.ts';
import {
  assignItemsToBatch,
  createContentBatch,
  createContentItem,
  createContentProject,
  ensureAutoProjectForAgent,
  getContentItemDetail,
  linkCompletedTaskToContentProduction,
  listContentBatches,
  listContentItems,
  listContentProjects,
  PIPELINE_STAGES,
  registerMediaVersion,
  updateContentItem,
} from '../contentProduction.ts';
import { sendInteractiveContentCard } from '../telegramContentCards.ts';
import { notifyTelegramPublishingScheduled, notifyTelegramVideoReceived } from '../telegram.ts';
import {
  evaluateAccountTokenHealth,
  isAccountQueueEligible,
  resolveEffectiveAccountStatus,
  resolveEffectiveIntegrationStatus,
  syncAuthoritativeOAuthStateFromSupabase,
} from '../tokenManager.ts';
import {
  cleanDefaultTitle,
  computeAspectRatioLabel,
  computeExpirationForRetention,
  getWorkspaceRetentionPolicy,
  recordMediaAuditLog,
  safeDeleteMediaAsset,
} from '../mediaLibrary.ts';
import {
  deriveInternalTitle,
  normalizeAndDeduplicateHashtags,
} from '../../shared/publishingText.ts';
import {
  resolveAgentAuthContext,
  touchAgentActivity,
  type AiAgentRecord,
} from '../agents.ts';
import {
  claimNextAgentTask,
  completeAgentTask,
  createTelegramPublishingApproval,
  failAgentTask,
  getAgentTaskForAgent,
  listAgentTasksAsync,
  renewAgentTaskLease,
  requestAgentTaskInput,
  updateAgentTaskProgress,
  verifyTaskLeaseOwnership,
} from '../agentTasks.ts';
import {
  listTaskAttachmentsForAgent,
  retrieveTaskTelegramAttachment,
  VERCEL_MAX_DIRECT_STREAM_BYTES,
} from '../telegramAttachments.ts';
import {
  deliverAgentErrorToTelegram,
  deliverAgentInputRequestToTelegram,
  deliverAgentProgressToTelegram,
  deliverAgentResultToTelegram,
  deliverPublishingApprovalToTelegram,
  getTelegramRouterConfigRow,
} from '../telegramRouter.ts';

interface ApiKeyRow {
  id: string;
  workspace_id: string;
  agent_id?: string | null;
  name: string;
  key_prefix: string;
  permissions_json: string;
  allowed_group_ids_json: string;
  rate_limit_per_min: number;
  expires_at: string | null;
  revoked_at: string | null;
}

interface AuthedApiRequest extends Request {
  apiKey?: ApiKeyRow;
  agent?: AiAgentRecord | null;
  apiPermissions?: string[];
  allowedGroupIds?: string[];
  allowedAccountIds?: string[];
  allowedAccountSet?: Set<string>;
  isLegacyUnscoped?: boolean;
}

const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(keyId: string, limitPerMin: number): boolean {
  const now = Date.now();
  const bucket = rateBuckets.get(keyId);
  if (!bucket || bucket.resetAt <= now) {
    rateBuckets.set(keyId, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (bucket.count >= limitPerMin) {
    return false;
  }
  bucket.count += 1;
  return true;
}

function logApiActivity(
  workspaceId: string,
  apiKey: Pick<ApiKeyRow, 'id' | 'name' | 'key_prefix'> | null,
  req: Request,
  statusCode: number,
  startedAt: number,
  errorMessage?: string,
  agent?: Pick<AiAgentRecord, 'id' | 'name'> | null
): void {
  const entry = {
    id: newId(),
    workspace_id: workspaceId,
    api_key_id: apiKey?.id || null,
    api_key_name: apiKey?.name || null,
    api_key_prefix: apiKey?.key_prefix || null,
    agent_id: agent?.id || null,
    agent_name: agent?.name || null,
    method: req.method,
    path: req.originalUrl,
    status_code: statusCode,
    ip_address: req.ip || null,
    duration_ms: Date.now() - startedAt,
    error_message: errorMessage || null,
    created_at: nowIso(),
  };
  try {
    db.prepare(
      `INSERT INTO api_activity_logs (
        id, workspace_id, api_key_id, api_key_name, api_key_prefix, agent_id, agent_name, method, path,
        status_code, ip_address, duration_ms, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      entry.id,
      entry.workspace_id,
      entry.api_key_id,
      entry.api_key_name,
      entry.api_key_prefix,
      entry.agent_id,
      entry.agent_name,
      entry.method,
      entry.path,
      entry.status_code,
      entry.ip_address,
      entry.duration_ms,
      entry.error_message,
      entry.created_at
    );
  } catch {
    // Non-blocking local audit log
  }
  const isRoutinePollingSuccess =
    statusCode >= 200 && statusCode < 300 && !errorMessage && isHighFrequencyPollingPath(req.method, req.originalUrl);
  if (!isRoutinePollingSuccess) {
    void recordApiActivityLogInSupabase(entry);
  }
}

function requireApiKey(permission?: string | string[]) {
  return async (req: AuthedApiRequest, res: Response, next: NextFunction): Promise<void> => {
    const startedAt = Date.now();
    const authHeader = req.headers.authorization || '';
    const xApiKeyHeader = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : '';
    let token = '';
    if (authHeader.startsWith('Bearer ')) {
      token = authHeader.slice(7).trim();
    } else if (xApiKeyHeader) {
      token = xApiKeyHeader;
    } else {
      res.status(401).json({ error: 'Header Authorization Bearer API key wajib disertakan.' });
      return;
    }

    if (!token) {
      res.status(401).json({ error: 'API key kosong.' });
      return;
    }

    const hash = sha256Hex(token);

    // Always verify authoritative API key state against Supabase when configured
    // so revoked or permanently deleted keys are rejected immediately across all instances.
    const remoteCheck = await verifyApiKeyFromSupabase(hash);
    if (remoteCheck.checked && !remoteCheck.found) {
      res.status(401).json({ error: 'API key tidak valid atau telah dihapus.' });
      return;
    }

    const keyRow = db
      .prepare(`SELECT * FROM api_keys WHERE key_hash = ?`)
      .get(hash) as unknown as ApiKeyRow | undefined;

    if (!keyRow) {
      res.status(401).json({ error: 'API key tidak valid atau telah dicabut.' });
      return;
    }

    if (keyRow.revoked_at) {
      logApiActivity(keyRow.workspace_id, keyRow, req, 401, startedAt, 'API key telah dicabut');
      res.status(401).json({ error: 'API key telah dicabut dan tidak dapat digunakan.' });
      return;
    }

    if (keyRow.expires_at && new Date(keyRow.expires_at).getTime() <= Date.now()) {
      logApiActivity(keyRow.workspace_id, keyRow, req, 401, startedAt, 'API key kedaluwarsa');
      res.status(401).json({ error: 'API key telah kedaluwarsa.' });
      return;
    }

    if (!checkRateLimit(keyRow.id, keyRow.rate_limit_per_min || 60)) {
      logApiActivity(keyRow.workspace_id, keyRow, req, 429, startedAt, 'Rate limit terlampaui');
      res.status(429).json({ error: 'Batas laju permintaan (rate limit) terlampaui.' });
      return;
    }

    // On cold serverless containers, run fast targeted workspace/agent hydration before resolving agent & groups
    if (getInfraStatus().supabaseConfigured) {
      const wsExistsLocally = db
        .prepare(`SELECT id FROM workspaces WHERE id = ? LIMIT 1`)
        .get(keyRow.workspace_id);
      if (!wsExistsLocally) {
        await ensureApiKeyRuntimeHydrated(keyRow.workspace_id).catch(() => undefined);
      }
    }

    const authCtx = await resolveAgentAuthContext({
      workspaceId: keyRow.workspace_id,
      apiKeyRow: keyRow,
    });
    if (!authCtx.ok) {
      logApiActivity(keyRow.workspace_id, keyRow, req, authCtx.httpStatus, startedAt, authCtx.error);
      res.status(authCtx.httpStatus).json({ error: authCtx.error, code: authCtx.errorCode });
      return;
    }

    const perms = authCtx.effectivePermissions;
    if (permission) {
      const requiredList = Array.isArray(permission) ? permission : [permission];
      const hasAny = perms.includes('*') || requiredList.some((p) => perms.includes(p));
      if (!hasAny) {
        logApiActivity(
          keyRow.workspace_id,
          keyRow,
          req,
          403,
          startedAt,
          `Izin ${requiredList.join(' / ')} tidak dimiliki`,
          authCtx.agent
        );
        res.status(403).json({ error: `API key / AI Agent tidak memiliki izin '${requiredList[0]}'.` });
        return;
      }
    }

    const usedAt = nowIso();
    db.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).run(usedAt, keyRow.id);
    if (IS_SERVERLESS) {
      await touchApiKeyLastUsedInSupabase(keyRow.id, usedAt).catch(() => undefined);
      if (authCtx.agent) {
        await touchAgentActivity({ workspaceId: keyRow.workspace_id, agentId: authCtx.agent.id, timestampIso: usedAt }).catch(() => undefined);
      }
    } else {
      void touchApiKeyLastUsedInSupabase(keyRow.id, usedAt);
      if (authCtx.agent) {
        void touchAgentActivity({ workspaceId: keyRow.workspace_id, agentId: authCtx.agent.id, timestampIso: usedAt });
      }
    }

    req.apiKey = keyRow;
    req.agent = authCtx.agent;
    req.apiPermissions = perms;
    req.allowedGroupIds = authCtx.allowedGroupIds;
    req.allowedAccountIds = authCtx.allowedAccountIds;
    req.allowedAccountSet = authCtx.allowedAccountSet;
    req.isLegacyUnscoped = authCtx.isLegacyUnscoped;

    res.on('finish', () => {
      logApiActivity(keyRow.workspace_id, keyRow, req, res.statusCode, startedAt, undefined, authCtx.agent);
    });

    next();
  };
}

const presignSchema = z
  .object({
    filename: z.string().min(1).max(200),
    contentType: z.string().regex(/^video\/(mp4|quicktime|webm|x-matroska|mpeg)$/i, 'Tipe file harus video (mp4, mov, webm).').optional(),
    content_type: z.string().regex(/^video\/(mp4|quicktime|webm|x-matroska|mpeg)$/i, 'Tipe file harus video (mp4, mov, webm).').optional(),
    mimeType: z.string().regex(/^video\/(mp4|quicktime|webm|x-matroska|mpeg)$/i, 'Tipe file harus video (mp4, mov, webm).').optional(),
    mime_type: z.string().regex(/^video\/(mp4|quicktime|webm|x-matroska|mpeg)$/i, 'Tipe file harus video (mp4, mov, webm).').optional(),
    fileSizeBytes: z.number().int().positive().max(500 * 1024 * 1024).optional(),
    file_size_bytes: z.number().int().positive().max(500 * 1024 * 1024).optional(),
    sha256Hash: z.string().max(128).optional(),
    sha256_hash: z.string().max(128).optional(),
    durationSeconds: z.number().nonnegative().optional(),
    duration_seconds: z.number().nonnegative().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    title: z.string().max(220).optional(),
    caption: z.string().max(5000).optional(),
    hashtags: z.union([z.string().max(1000), z.array(z.string().max(64)).max(40)]).optional(),
    retentionHours: z.number().int().min(1).max(8760).optional(),
    retention_hours: z.number().int().min(1).max(8760).optional(),
  })
  .refine((d) => Boolean(d.contentType || d.content_type || d.mimeType || d.mime_type), { message: 'contentType / mimeType wajib diisi.' })
  .refine((d) => Boolean(d.fileSizeBytes || d.file_size_bytes), { message: 'fileSizeBytes wajib diisi.' });

const completeSchema = z.object({
  mediaAssetId: z.string().uuid().optional(),
  media_asset_id: z.string().uuid().optional(),
  remoteUrl: z.string().url().optional(),
  remote_url: z.string().url().optional(),
  filename: z.string().min(1).max(200).optional(),
  title: z.string().max(220).optional(),
  durationSeconds: z.number().nonnegative().optional(),
  duration_seconds: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sha256Hash: z.string().max(128).optional(),
  sha256_hash: z.string().max(128).optional(),
  retentionHours: z.number().int().min(1).max(8760).optional(),
  retention_hours: z.number().int().min(1).max(8760).optional(),
});

const tagsSchema = z
  .union([z.string().max(1000), z.array(z.string().max(64)).max(40)])
  .optional()
  .default('');

const hashtagsSchema = z
  .union([z.string().max(1000), z.array(z.string().max(64)).max(40)])
  .optional()
  .default('');

const publishSchema = z.object({
  mediaAssetId: z.string().uuid(),
  title: z.string().max(220).optional(),
  caption: z.string().max(5000).optional(),
  universalCaption: z.string().max(5000).optional(),
  hashtags: hashtagsSchema,
  tags: tagsSchema,
  platformCaptions: z.record(z.string(), z.string()).optional().default({}),
  accountCaptions: z.record(z.string(), z.string()).optional().default({}),
  accountIds: z.array(z.string().uuid()).optional().default([]),
  targetAccounts: z.array(z.string().uuid()).optional().default([]),
  accountGroupIds: z.array(z.string().uuid()).optional().default([]),
  privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional().default('public'),
  instructions: z.union([z.string().max(2000), z.record(z.string(), z.unknown())]).optional(),
  idempotencyKey: z.string().max(128).optional(),
});

const scheduleSchema = publishSchema.extend({
  scheduledAt: z.string().datetime({ offset: true }),
  intervalMinutes: z.number().int().min(0).max(10080).optional().default(0),
});

function normalizeCommaTags(val: string | string[] | undefined): string {
  if (!val) return '';
  if (Array.isArray(val)) {
    return val
      .map((s) => s.trim())
      .filter(Boolean)
      .join(', ');
  }
  return val.trim();
}

function normalizeHashtags(val: string | string[] | undefined): string {
  return normalizeAndDeduplicateHashtags(val).normalizedString;
}

export function createV1Router(): express.Router {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    const infra = getInfraStatus();
    res.json({
      status: 'ok',
      service: 'ClipMedia REST API v1',
      timestamp: nowIso(),
      storage_mode: infra.r2Configured ? 'cloudflare_r2' : 'local_preview',
      database_mode: infra.supabaseConfigured ? 'supabase_configured' : 'local_sqlite',
    });
  });

  router.get('/openapi.json', (req, res) => {
    const trustedUrl = getTrustedProductionUrl();
    const previewUrl = getPreviewOrigin(req);
    const serverUrl = trustedUrl ? `${trustedUrl}/api/v1` : `${previewUrl}/api/v1`;
    res.json({
      openapi: '3.1.0',
      info: {
        title: 'ClipMedia Auto Publisher API',
        version: '2.0.0',
        description:
          'API-first REST interface asinkron multi-agent & multi-account untuk agen AI eksternal (Muse Clipping, Muse 3D Studio, Custom Agent) mendistribusikan dan menjadwalkan video ke beberapa akun YouTube Shorts, TikTok, Instagram Reels, dan Facebook Reels. Setiap API Key agen memiliki cakupan grup & akun yang ditegakkan secara ketat di backend.',
      },
      servers: [
        {
          url: serverUrl,
          description: trustedUrl
            ? 'URL Produksi Tepercaya'
            : 'Origin Preview Otomatis (atur URL Produksi di Pengaturan sebelum integrasi eksternal produksi)',
        },
      ],
      security: [{ bearerAuth: [] }],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'ClipMedia API Key (Bearer cf_live_...)',
          },
        },
        schemas: {
          ErrorResponse: {
            type: 'object',
            properties: {
              error: { type: 'string' },
              code: { type: 'string' },
              details: { type: 'object' },
            },
            required: ['error'],
          },
          PublishRequest: {
            type: 'object',
            required: ['mediaAssetId'],
            properties: {
              mediaAssetId: { type: 'string', format: 'uuid' },
              title: {
                type: 'string',
                maxLength: 220,
                description:
                  'Opsional (kompatibilitas mundur). Hanya digunakan sebagai label internal/pencarian dan tidak pernah ditambahkan di awal caption publikasi. Judul YouTube Shorts dibuat otomatis dari caption + tagar.',
              },
              caption: { type: 'string', maxLength: 5000 },
              universalCaption: { type: 'string', maxLength: 5000 },
              hashtags: {
                oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
              },
              tags: {
                oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
              },
              platformCaptions: {
                type: 'object',
                additionalProperties: { type: 'string' },
              },
              accountCaptions: {
                type: 'object',
                additionalProperties: { type: 'string' },
                description: 'Override caption per socialAccountId saat menerbitkan ke banyak akun pada platform yang sama.',
              },
              privacyStatus: {
                type: 'string',
                enum: ['public', 'unlisted', 'private', 'followers_only'],
                default: 'public',
              },
              accountIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
              targetAccounts: { type: 'array', items: { type: 'string', format: 'uuid' } },
              accountGroupIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
              idempotencyKey: { type: 'string', maxLength: 120 },
              instructions: {
                oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }],
              },
            },
          },
          ScheduleRequest: {
            allOf: [
              { $ref: '#/components/schemas/PublishRequest' },
              {
                type: 'object',
                required: ['scheduledAt'],
                properties: {
                  scheduledAt: { type: 'string', format: 'date-time', description: 'Timestamp ISO-8601 (dinormalisasi ke UTC)' },
                  intervalMinutes: { type: 'integer', minimum: 0, maximum: 10080, default: 0 },
                },
              },
            ],
          },
          PublishJobSummary: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              jobId: { type: 'string', format: 'uuid' },
              targetId: { type: 'string', format: 'uuid' },
              postTargetId: { type: 'string', format: 'uuid' },
              platform: { type: 'string', enum: ['youtube', 'tiktok', 'instagram', 'facebook'] },
              socialAccountId: { type: 'string', format: 'uuid' },
              accountName: { type: 'string' },
              status: {
                type: 'string',
                enum: [
                  'Draft',
                  'Queued',
                  'Scheduled',
                  'Creating Container',
                  'Uploading',
                  'Processing',
                  'Ready to Publish',
                  'Publishing',
                  'Published',
                  'Retry Scheduled',
                  'Failed',
                  'Cancelled',
                  'Action Required',
                ],
              },
              processingStage: { type: 'string' },
              scheduledFor: { type: 'string', format: 'date-time' },
              nextCheckAt: { type: ['string', 'null'], format: 'date-time' },
              nextRetryAt: { type: ['string', 'null'], format: 'date-time' },
            },
            required: ['id', 'jobId', 'targetId', 'platform', 'socialAccountId', 'status'],
          },
          PublishAcceptedResponse: {
            type: 'object',
            properties: {
              accepted: { type: 'boolean' },
              postId: { type: 'string', format: 'uuid' },
              targetIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
              status: { type: 'string' },
              idempotentReplay: { type: 'boolean' },
              duplicatePrevented: { type: 'boolean' },
              jobs: { type: 'array', items: { $ref: '#/components/schemas/PublishJobSummary' } },
            },
            required: ['accepted', 'postId', 'jobs'],
          },
          InstagramContainerStatus: {
            type: ['object', 'null'],
            properties: {
              containerId: { type: ['string', 'null'] },
              status: { type: ['string', 'null'] },
              processingStartedAt: { type: ['string', 'null'], format: 'date-time' },
              lastCheckedAt: { type: ['string', 'null'], format: 'date-time' },
              nextCheckAt: { type: ['string', 'null'], format: 'date-time' },
              attempts: { type: 'integer' },
              publishSubmittedAt: { type: ['string', 'null'], format: 'date-time' },
            },
          },
          PublishJobDetail: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              jobId: { type: 'string', format: 'uuid' },
              post_id: { type: 'string', format: 'uuid' },
              post_target_id: { type: 'string', format: 'uuid' },
              targetId: { type: 'string', format: 'uuid' },
              platform: { type: 'string', enum: ['youtube', 'tiktok', 'instagram', 'facebook'] },
              social_account_id: { type: 'string', format: 'uuid' },
              account_name: { type: 'string' },
              title: { type: 'string' },
              status: { type: 'string' },
              processing_stage: { type: 'string' },
              progress_pct: { type: 'integer' },
              retry_count: { type: 'integer' },
              max_retries: { type: 'integer' },
              scheduled_for: { type: 'string', format: 'date-time' },
              next_retry_at: { type: ['string', 'null'], format: 'date-time' },
              external_container_id: { type: ['string', 'null'] },
              external_container_status: { type: ['string', 'null'] },
              processing_started_at: { type: ['string', 'null'], format: 'date-time' },
              last_checked_at: { type: ['string', 'null'], format: 'date-time' },
              next_check_at: { type: ['string', 'null'], format: 'date-time' },
              processing_attempts: { type: 'integer' },
              publish_submitted_at: { type: ['string', 'null'], format: 'date-time' },
              platform_post_id: { type: ['string', 'null'] },
              published_url: { type: ['string', 'null'] },
              error_code: { type: ['string', 'null'] },
              error_message: { type: ['string', 'null'] },
              isTerminal: { type: 'boolean' },
              isProcessing: { type: 'boolean' },
              isRetryScheduled: { type: 'boolean' },
              canRetry: { type: 'boolean' },
              instagramContainer: { $ref: '#/components/schemas/InstagramContainerStatus' },
              created_at: { type: 'string', format: 'date-time' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
          RetryAcceptedResponse: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              accepted: { type: 'boolean' },
              jobId: { type: 'string', format: 'uuid' },
              postId: { type: 'string', format: 'uuid' },
              targetId: { type: 'string', format: 'uuid' },
              status: { type: 'string', enum: ['Queued'] },
              processingStage: { type: 'string', enum: ['Queued'] },
            },
            required: ['ok', 'accepted', 'jobId', 'status'],
          },
          AgentTaskRecord: {
            type: 'object',
            properties: {
              id: { type: 'string', format: 'uuid' },
              workspace_id: { type: 'string', format: 'uuid' },
              agent_id: { type: 'string', format: 'uuid' },
              session_id: { type: ['string', 'null'], format: 'uuid' },
              source: { type: 'string', enum: ['telegram', 'admin_ui', 'api'] },
              task_type: {
                type: 'string',
                description:
                  'Jenis tugas, mis. chat, analyze_youtube, create_clip, produce_3d, atau connectivity_test (uji worker terisolasi tanpa efek samping).',
              },
              telegram_chat_id: { type: ['string', 'null'] },
              telegram_user_id: { type: ['string', 'null'] },
              telegram_message_id: { type: ['integer', 'null'] },
              instruction: { type: 'string' },
              attachments: { type: 'array', items: { type: 'object' } },
              context_snapshot: { type: 'array', items: { type: 'object' } },
              status: {
                type: 'string',
                enum: ['pending', 'claimed', 'processing', 'waiting_for_input', 'waiting_for_approval', 'completed', 'failed', 'cancelled'],
              },
              progress_pct: { type: 'integer', minimum: 0, maximum: 100 },
              progress_message: { type: ['string', 'null'] },
              result_text: { type: ['string', 'null'] },
              result_payload: { type: 'object', additionalProperties: true },
              claimed_by: { type: ['string', 'null'] },
              lease_token: { type: ['string', 'null'], description: 'Fencing token unik untuk mencegah stale worker menulis ulang hasil.' },
              lease_version: { type: 'integer', description: 'Versi fencing lease yang bertambah setiap kali klaim/batal/ulang.' },
              lease_expires_at: { type: ['string', 'null'], format: 'date-time' },
              claimed_at: { type: ['string', 'null'], format: 'date-time' },
              started_at: { type: ['string', 'null'], format: 'date-time' },
              completed_at: { type: ['string', 'null'], format: 'date-time' },
              cancelled_at: { type: ['string', 'null'], format: 'date-time' },
              error_code: { type: ['string', 'null'] },
              error_message: { type: ['string', 'null'] },
            },
          },
          TaskClaimRequest: {
            type: 'object',
            properties: {
              workerId: { type: 'string', maxLength: 120, example: 'muse-clipping-worker-1' },
              worker_id: { type: 'string', maxLength: 120, description: 'Alias snake_case untuk workerId.' },
              leaseSeconds: { type: 'integer', minimum: 30, maximum: 3600, default: 300 },
              lease_seconds: { type: 'integer', minimum: 30, maximum: 3600, description: 'Alias snake_case untuk leaseSeconds.' },
            },
          },
          TaskClaimResponse: {
            type: 'object',
            properties: {
              claimed: { type: 'boolean' },
              agentId: { type: 'string', format: 'uuid' },
              leaseToken: { type: ['string', 'null'] },
              leaseVersion: { type: ['integer', 'null'] },
              task: { oneOf: [{ $ref: '#/components/schemas/AgentTaskRecord' }, { type: 'null' }] },
            },
            required: ['claimed', 'agentId', 'task'],
          },
          TaskProgressRequest: {
            type: 'object',
            required: ['progressPct', 'progressMessage'],
            properties: {
              progressPct: { type: 'number', minimum: 0, maximum: 100, example: 45 },
              progressMessage: { type: 'string', minLength: 1, maxLength: 1000, example: 'Sedang menganalisis transkrip video...' },
              leaseSeconds: { type: 'integer', minimum: 30, maximum: 3600 },
              leaseToken: { type: 'string', maxLength: 120, description: 'Wajib dikirim melalui body (leaseToken / lease_token) atau header X-Task-Lease-Token.' },
              lease_token: { type: 'string', maxLength: 120 },
              workerId: { type: 'string', maxLength: 120 },
              worker_id: { type: 'string', maxLength: 120 },
              notifyTelegram: { type: 'boolean', default: true },
            },
          },
          TaskLeaseRequest: {
            type: 'object',
            properties: {
              leaseSeconds: { type: 'integer', minimum: 30, maximum: 3600, default: 300 },
              lease_seconds: { type: 'integer', minimum: 30, maximum: 3600 },
              leaseToken: { type: 'string', maxLength: 120 },
              lease_token: { type: 'string', maxLength: 120 },
              workerId: { type: 'string', maxLength: 120 },
              worker_id: { type: 'string', maxLength: 120 },
            },
          },
          TaskRequestInputRequest: {
            type: 'object',
            required: ['question'],
            properties: {
              question: { type: 'string', minLength: 1, maxLength: 3500 },
              leaseToken: { type: 'string', maxLength: 120 },
              lease_token: { type: 'string', maxLength: 120 },
              workerId: { type: 'string', maxLength: 120 },
              worker_id: { type: 'string', maxLength: 120 },
              metadata: { type: 'object', additionalProperties: true },
            },
          },
          TaskCompleteRequest: {
            type: 'object',
            required: ['resultText'],
            properties: {
              resultText: { type: 'string', minLength: 1, maxLength: 12000 },
              resultPayload: { type: 'object', additionalProperties: true },
              leaseToken: { type: 'string', maxLength: 120 },
              lease_token: { type: 'string', maxLength: 120 },
              workerId: { type: 'string', maxLength: 120 },
              worker_id: { type: 'string', maxLength: 120 },
              notifyTelegram: { type: 'boolean', default: true },
            },
          },
          TaskFailRequest: {
            type: 'object',
            required: ['errorMessage'],
            properties: {
              errorCode: { type: 'string', maxLength: 120 },
              errorMessage: { type: 'string', minLength: 1, maxLength: 2000 },
              retryable: { type: 'boolean', default: false },
              leaseToken: { type: 'string', maxLength: 120 },
              lease_token: { type: 'string', maxLength: 120 },
              workerId: { type: 'string', maxLength: 120 },
              worker_id: { type: 'string', maxLength: 120 },
              notifyTelegram: { type: 'boolean', default: true },
            },
          },
          PublishingApprovalRequest: {
            type: 'object',
            required: ['mediaAssetId'],
            properties: {
              mediaAssetId: { type: 'string', format: 'uuid' },
              caption: { type: 'string', maxLength: 5000 },
              hashtags: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
              accountIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
              accountGroupIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
              scheduleMode: { type: 'string', enum: ['now', 'scheduled'], default: 'now' },
              scheduledAt: { type: ['string', 'null'], format: 'date-time' },
              privacyStatus: { type: 'string', enum: ['public', 'unlisted', 'private', 'followers_only'], default: 'public' },
              telegramChatId: { type: 'string', maxLength: 64 },
              leaseToken: { type: 'string', maxLength: 120 },
              lease_token: { type: 'string', maxLength: 120 },
              workerId: { type: 'string', maxLength: 120 },
              worker_id: { type: 'string', maxLength: 120 },
            },
          },
        },
      },
      paths: {
        '/health': {
          get: {
            summary: 'Cek kesehatan layanan',
            security: [],
            responses: { '200': { description: 'Status layanan aktif' } },
          },
        },
        '/agent/me': {
          get: {
            summary: 'Identitas AI Agent terautentikasi, izin efektif, dan cakupan grup/akun',
            responses: { '200': { description: 'Profil dan izin AI Agent aktif' } },
          },
        },
        '/agent/heartbeat': {
          post: {
            summary: 'Kirim heartbeat ringan dari AI Agent untuk pemantauan koneksi real-time',
            responses: { '200': { description: 'Heartbeat tercatat' } },
          },
        },
        '/media': {
          get: {
            summary: 'Daftar aset media aktif di Pustaka Media (Muse AI & Manual Upload) beserta atribusi sumber',
            parameters: [
              {
                name: 'source',
                in: 'query',
                required: false,
                schema: { type: 'string', enum: ['all', 'muse', 'manual'] },
              },
              {
                name: 'page',
                in: 'query',
                required: false,
                schema: { type: 'integer', minimum: 1, default: 1 },
              },
              {
                name: 'pageSize',
                in: 'query',
                required: false,
                schema: { type: 'integer', minimum: 1, maximum: 100, default: 12 },
              },
            ],
            responses: { '200': { description: 'Daftar aset media aktif' } },
          },
        },
        '/media/{id}': {
          get: {
            summary: 'Detail satu aset media beserta metadata dan atribusi sumber',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
            responses: {
              '200': { description: 'Detail aset media' },
              '404': { description: 'Aset media tidak ditemukan' },
            },
          },
          delete: {
            summary: 'Hapus fisik file media dari R2 secara aman (soft delete metadata, riwayat publish tetap utuh, idempoten)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
            responses: {
              '200': {
                description: 'Media terhapus atau sudah terhapus sebelumnya (idempoten): { id, deleted: true, alreadyDeleted?: true }',
              },
              '400': { description: 'ID media tidak valid (bukan UUID)' },
              '403': { description: 'Media milik agent atau API Key lain (CROSS_AGENT_MEDIA_FORBIDDEN / MEDIA_ACCESS_FORBIDDEN)' },
              '404': { description: 'Aset media tidak ditemukan (MEDIA_NOT_FOUND)' },
              '409': { description: 'Media masih dipakai oleh job publish/schedule aktif, approval pending, revisi aktif, atau stage pipeline aktif (MEDIA_IN_USE)' },
              '502': { description: 'Verifikasi hapus di R2 atau Supabase belum tuntas (MEDIA_DELETE_VERIFICATION_FAILED)' },
            },
          },
        },
        '/media/delete-batch': {
          post: {
            summary: 'Hapus massal file media dari R2 (maks 50 UUID unik per permintaan) dengan isolasi kepemilikan dan perlindungan job aktif per item',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['ids'],
                    properties: {
                      ids: {
                        type: 'array',
                        minItems: 1,
                        maxItems: 50,
                        items: { type: 'string', format: 'uuid' },
                      },
                    },
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'Hasil per item: { ok, deletedCount, alreadyDeletedCount, failedCount, results }',
              },
              '400': { description: 'Payload ids tidak valid (wajib 1–50 UUID)' },
            },
          },
        },
        '/media/presign': {
          post: {
            summary: 'Buat URL unggah sementara R2',
            responses: { '200': { description: 'URL presigned upload berhasil dibuat' } },
          },
        },
        '/media/complete': {
          post: {
            summary: 'Konfirmasi unggahan atau tarik URL video eksternal aman (memicu notifikasi video_received)',
            responses: { '200': { description: 'Aset media siap digunakan' } },
          },
        },
        '/publish': {
          post: {
            summary: 'Antrekan publikasi asinkron segera (non-blocking, mengembalikan HTTP 202 Accepted)',
            parameters: [
              {
                name: 'Idempotency-Key',
                in: 'header',
                required: false,
                schema: { type: 'string', maxLength: 120 },
                description: 'Kunci idempotensi unik untuk mencegah publikasi ganda saat retry timeout.',
              },
            ],
            requestBody: {
              required: true,
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/PublishRequest' } },
              },
            },
            responses: {
              '202': {
                description: 'Job publikasi disimpan persisten ke antrean dan akan diproses asinkron oleh worker.',
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/PublishAcceptedResponse' } },
                },
              },
              '200': {
                description: 'Replay idempoten atau pencegahan duplikasi — mengembalikan job yang sudah tersimpan.',
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/PublishAcceptedResponse' } },
                },
              },
              '400': { description: 'Payload atau status akun tidak valid', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
              '409': { description: 'Sebagian target sudah memiliki job aktif/terpublikasi untuk aset media ini', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
            },
          },
        },
        '/schedule': {
          post: {
            summary: 'Jadwalkan publikasi asinkron dengan interval opsional (non-blocking, mengembalikan HTTP 202 Accepted)',
            parameters: [
              {
                name: 'Idempotency-Key',
                in: 'header',
                required: false,
                schema: { type: 'string', maxLength: 120 },
              },
            ],
            requestBody: {
              required: true,
              content: {
                'application/json': { schema: { $ref: '#/components/schemas/ScheduleRequest' } },
              },
            },
            responses: {
              '202': {
                description: 'Job terjadwal disimpan persisten ke Supabase.',
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/PublishAcceptedResponse' } },
                },
              },
              '200': {
                description: 'Replay idempoten untuk kunci yang sama.',
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/PublishAcceptedResponse' } },
                },
              },
            },
          },
        },
        '/content': {
          get: {
            summary: 'Daftar konten dan status publikasi terbaru',
            responses: { '200': { description: 'Daftar konten' } },
          },
        },
        '/accounts': {
          get: {
            summary: 'Daftar akun sosial terhubung',
            responses: { '200': { description: 'Daftar akun sosial' } },
          },
        },
        '/account-groups': {
          get: {
            summary: 'Daftar grup akun',
            responses: { '200': { description: 'Daftar grup akun' } },
          },
        },
        '/jobs': {
          get: {
            summary: 'Daftar antrean job publikasi lengkap dengan status pemrosesan Instagram & jadwal retry',
            parameters: [
              {
                name: 'status',
                in: 'query',
                required: false,
                schema: { type: 'string' },
              },
            ],
            responses: {
              '200': {
                description: 'Daftar job terbaru dari penyimpanan persisten',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        jobs: { type: 'array', items: { $ref: '#/components/schemas/PublishJobDetail' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '/jobs/{id}': {
          get: {
            summary: 'Detail job publikasi termasuk status kontainer Instagram, jadwal cek berikutnya, dan riwayat percobaan',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
            responses: {
              '200': {
                description: 'Detail job',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        job: { $ref: '#/components/schemas/PublishJobDetail' },
                        attempts: { type: 'array', items: { type: 'object' } },
                      },
                    },
                  },
                },
              },
              '404': { description: 'Job tidak ditemukan' },
            },
          },
        },
        '/jobs/{id}/retry': {
          post: {
            summary: 'Antrekan ulang job yang gagal atau dijadwalkan ulang secara aman (non-blocking, HTTP 202 Accepted)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
            responses: {
              '202': {
                description: 'Job berhasil diantrekan ulang secara persisten.',
                content: {
                  'application/json': { schema: { $ref: '#/components/schemas/RetryAcceptedResponse' } },
                },
              },
              '404': { description: 'Job tidak ditemukan' },
              '409': { description: 'Job sudah dipublikasikan atau sedang diproses aktif' },
            },
          },
        },
        '/jobs/{id}/cancel': {
          post: {
            summary: 'Batalkan job tertunda atau dijadwalkan ulang',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
            responses: {
              '200': { description: 'Job dibatalkan' },
              '404': { description: 'Job tertunda tidak ditemukan atau sudah berjalan' },
            },
          },
        },
        '/history': {
          get: {
            summary: 'Riwayat publikasi',
            responses: { '200': { description: 'Daftar riwayat publikasi' } },
          },
        },
        '/tasks': {
          get: {
            summary: 'Daftar tugas AI Agent yang masuk dari Telegram Router (terisolasi per agen)',
            parameters: [
              { name: 'status', in: 'query', schema: { type: 'string' } },
              { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
            ],
            responses: {
              '200': { description: 'Daftar tugas milik agen terautentikasi' },
              '403': { description: 'API Key belum terikat ke AI Agent' },
            },
          },
        },
        '/tasks/claim': {
          post: {
            summary: 'Klaim tugas tertunda berikutnya secara atomik via Supabase RPC (FOR UPDATE SKIP LOCKED + lease_token & lease_version)',
            requestBody: {
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/TaskClaimRequest' },
                },
              },
            },
            responses: {
              '200': {
                description: 'Objek tugas yang berhasil diklaim (termasuk lease_token & lease_version) atau null jika antrean kosong',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskClaimResponse' } } },
              },
            },
          },
        },
        '/tasks/{id}': {
          get: {
            summary: 'Detail tugas agen dan status pembatalan (terisolasi per agen)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
            responses: {
              '200': { description: 'Detail tugas & flag cancelled' },
              '404': { description: 'Tugas tidak ditemukan atau bukan milik agen ini' },
            },
          },
        },
        '/tasks/{id}/progress': {
          post: {
            summary: 'Laporkan progres tugas dan perbarui pesan progres Telegram secara in-place (wajib menyertakan lease token aktif)',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
              { name: 'X-Task-Lease-Token', in: 'header', required: false, schema: { type: 'string' }, description: 'Fencing token dari /tasks/claim (atau kirim melalui body leaseToken / lease_token).' },
            ],
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskProgressRequest' } } },
            },
            responses: {
              '200': { description: 'Progres tersimpan secara atomik di Supabase' },
              '409': { description: 'STALE_TASK_LEASE (token/worker tidak cocok atau lease sudah direclaim) atau tugas sudah dibatalkan/selesai' },
            },
          },
        },
        '/tasks/{id}/lease': {
          post: {
            summary: 'Perpanjang lease eksekusi tugas panjang lintas instance (wajib menyertakan lease token aktif)',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
              { name: 'X-Task-Lease-Token', in: 'header', required: false, schema: { type: 'string' } },
            ],
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskLeaseRequest' } } },
            },
            responses: {
              '200': { description: 'Lease diperpanjang' },
              '409': { description: 'STALE_TASK_LEASE atau tugas sudah terminal' },
            },
          },
        },
        '/tasks/{id}/request-input': {
          post: {
            summary: 'Minta masukan tambahan dari pengguna melalui Telegram (wajib menyertakan lease token aktif)',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
              { name: 'X-Task-Lease-Token', in: 'header', required: false, schema: { type: 'string' } },
            ],
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskRequestInputRequest' } } },
            },
            responses: {
              '200': { description: 'Pertanyaan dikirim ke Telegram & tugas masuk status waiting_for_input' },
              '409': { description: 'STALE_TASK_LEASE atau status tidak valid' },
            },
          },
        },
        '/tasks/{id}/complete': {
          post: {
            summary: 'Selesaikan tugas secara idempoten dengan CAS lease_token + lease_version dan kirim hasil ke Telegram (skip Telegram otomatis untuk task_type=connectivity_test)',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
              { name: 'X-Task-Lease-Token', in: 'header', required: false, schema: { type: 'string' } },
            ],
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskCompleteRequest' } } },
            },
            responses: {
              '200': { description: 'Tugas selesai dan hasil dikirim (mendukung idempotentReplay untuk lease yang sama)' },
              '409': { description: 'STALE_TASK_LEASE atau tugas sudah dibatalkan' },
            },
          },
        },
        '/tasks/{id}/fail': {
          post: {
            summary: 'Laporkan kegagalan tugas dengan validasi lease token (dengan opsi retry otomatis jika retryable=true)',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
              { name: 'X-Task-Lease-Token', in: 'header', required: false, schema: { type: 'string' } },
            ],
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/TaskFailRequest' } } },
            },
            responses: {
              '200': { description: 'Kegagalan dicatat' },
              '409': { description: 'STALE_TASK_LEASE atau tugas sudah selesai/dibatalkan' },
            },
          },
        },
        '/tasks/{id}/approval': {
          post: {
            summary: 'Kirim kartu persetujuan publikasi terikat SHA-256 payload_hash ke Telegram pengguna',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
              { name: 'X-Task-Lease-Token', in: 'header', required: false, schema: { type: 'string' } },
            ],
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/PublishingApprovalRequest' } } },
            },
            responses: {
              '201': { description: 'Kartu persetujuan dibuat & dikirim ke Telegram' },
              '403': { description: 'Akun target atau media tidak diizinkan untuk agen' },
              '409': { description: 'STALE_TASK_LEASE' },
            },
          },
        },
        '/tasks/{id}/attachments': {
          get: {
            summary: 'Daftar lampiran Telegram milik tugas agen (tanpa mengekspos Bot Token)',
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
            responses: { '200': { description: 'Metadata lampiran & endpoint pengambilan aman' }, '404': { description: 'Tugas bukan milik agen ini' } },
          },
        },
        '/tasks/{id}/attachments/{index}': {
          get: {
            summary: 'Ambil URL unduhan aman berbatas waktu (atau stream <= 4 MB dengan ?download=1) untuk lampiran Telegram',
            parameters: [
              { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
              { name: 'index', in: 'path', required: true, schema: { type: 'integer', minimum: 0 } },
              { name: 'download', in: 'query', schema: { type: 'string', enum: ['0', '1'] } },
            ],
            responses: {
              '200': { description: 'URL unduhan aman sementara (15 menit) & metadata SHA-256' },
              '404': { description: 'Tugas/lampiran tidak ditemukan atau bukan milik agen ini' },
              '413': { description: 'Ukuran berkas melebihi batas Telegram 20 MB' },
              '415': { description: 'Tipe MIME atau ekstensi berkas tidak didukung' },
            },
          },
        },
        '/approvals': {
          post: {
            summary: 'Buat kartu persetujuan publikasi Telegram mandiri (wajib digunakan agen saat approval_required=true dan Router aktif)',
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/PublishingApprovalRequest' } } },
            },
            responses: { '201': { description: 'Kartu persetujuan dibuat & dikirim ke Telegram' }, '403': { description: 'Akun atau media di luar izin agen' } },
          },
        },
      },
    });
  });

  router.get('/agent/me', requireApiKey(), (req: AuthedApiRequest, res) => {
    const agent = req.agent || null;
    setCacheDiagnosticsHeaders(res, {
      cachePrefix: 'api_key_verify:',
    });
    sendJsonWithEtag(
      req,
      res,
      {
        authenticated: true,
        apiKey: {
          id: req.apiKey!.id,
          name: req.apiKey!.name,
          keyPrefix: req.apiKey!.key_prefix,
        },
        agent: agent
          ? {
              id: agent.id,
              name: agent.name,
              slug: agent.slug,
              agentType: agent.agent_type,
              description: agent.description,
              isEnabled: agent.is_enabled,
              approvalRequired: agent.approval_required,
              lastActivityAt: agent.last_activity_at,
              lastHeartbeatAt: agent.last_heartbeat_at,
            }
          : null,
        isLegacyUnscoped: Boolean(req.isLegacyUnscoped),
        effectivePermissions: req.apiPermissions || [],
        allowedGroupIds: req.allowedGroupIds || [],
        allowedAccountIds: req.allowedAccountIds || [],
        allowedAccountCount: (req.allowedAccountIds || []).length,
      },
      15
    );
  });

  router.post('/agent/heartbeat', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const ts = nowIso();
    if (req.agent) {
      await touchAgentActivity({
        workspaceId: req.apiKey!.workspace_id,
        agentId: req.agent.id,
        isHeartbeat: true,
        timestampIso: ts,
      });
    }
    res.json({
      ok: true,
      agentId: req.agent?.id ?? null,
      agentName: req.agent?.name ?? null,
      heartbeatAt: ts,
    });
  });

  router.get(
    '/media',
    requireApiKey(['media:read', 'media:write', 'media:upload', 'content:read', 'jobs:read']),
    async (req: AuthedApiRequest, res) => {
      const workspaceId = req.apiKey!.workspace_id;
      if (IS_SERVERLESS && getInfraStatus().supabaseConfigured) {
        await refreshMediaAssetsFromSupabase(workspaceId).catch(() => undefined);
      }

      const sourceParam = String(req.query.source || 'all').toLowerCase();
      const pagination = parsePaginationParams(req.query, 12, 100);
      const { pageSize, offset } = pagination;

      let sourceClause = '';
      if (sourceParam === 'muse' || sourceParam === 'muse_agent') {
        sourceClause = `AND ma.source_type IN ('muse_agent', 'ai_agent', 'remote_url')`;
      } else if (sourceParam === 'manual') {
        sourceClause = `AND ma.source_type = 'manual'`;
      }

      const scopeParams: Array<string | number | null> = [workspaceId];
      let scopeClause = '';
      if (req.agent) {
        scopeClause = `AND ma.agent_id = ?`;
        scopeParams.push(req.agent.id);
      } else if (!req.isLegacyUnscoped) {
        scopeClause = `AND ma.api_key_id = ?`;
        scopeParams.push(req.apiKey!.id);
      }

      const totalRow = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM media_assets ma
           WHERE ma.workspace_id = ? AND ma.deleted_at IS NULL AND ma.status != 'aborted' ${sourceClause} ${scopeClause}`
        )
        .get(...scopeParams) as { cnt: number };

      const rows = db
        .prepare(
          `SELECT ma.id, ma.original_filename, ma.title, ma.file_size_bytes,
                  ma.duration_seconds, ma.agent_id, ag.name AS agent_name,
                  ma.status, ma.storage_status, ma.created_at
           FROM media_assets ma
           LEFT JOIN ai_agents ag ON ag.id = ma.agent_id
           WHERE ma.workspace_id = ? AND ma.deleted_at IS NULL AND ma.status != 'aborted' ${sourceClause} ${scopeClause}
           ORDER BY ma.created_at DESC
           LIMIT ? OFFSET ?`
        )
        .all(...scopeParams, pageSize, offset) as Array<Record<string, unknown>>;

      const items = rows.map((r) => ({
        id: String(r.id),
        title: truncatePreview(
          (r.title as string) || cleanDefaultTitle(String(r.original_filename || 'video')),
          100
        ),
        original_filename: String(r.original_filename),
        file_size_bytes: Number(r.file_size_bytes || 0),
        duration_seconds:
          r.duration_seconds !== null && r.duration_seconds !== undefined ? Number(r.duration_seconds) : null,
        status: String(r.status || 'ready'),
        storage_status: String(r.storage_status || 'available'),
        agent_id: (r.agent_id as string) ?? null,
        agent_name: (r.agent_name as string) ?? null,
        created_at: String(r.created_at),
      }));

      setCacheDiagnosticsHeaders(res, {
        cacheKey: `refresh_media:${workspaceId}`,
        limit: pagination.limit,
        count: items.length,
      });
      sendJsonWithEtag(
        req,
        res,
        {
          items,
          pagination: buildPaginationMeta(Number(totalRow?.cnt || 0), pagination),
        },
        15
      );
    }
  );

  router.get(
    '/media/:id',
    requireApiKey(['media:read', 'media:write', 'media:upload', 'content:read', 'jobs:read']),
    async (req: AuthedApiRequest, res) => {
      const workspaceId = req.apiKey!.workspace_id;
      if (IS_SERVERLESS && getInfraStatus().supabaseConfigured) {
        await refreshMediaAssetsFromSupabase(workspaceId).catch(() => undefined);
      }

      const r = db
        .prepare(
          `SELECT ma.id, ma.original_filename, ma.title, ma.caption, ma.hashtags, ma.tags, ma.mime_type,
                  ma.file_size_bytes, ma.sha256_hash, ma.duration_seconds, ma.width, ma.height,
                  ma.source_type, ma.agent_id, ma.api_key_id, ag.name AS agent_name, ma.storage_provider, ma.status, ma.storage_status,
                  ma.protect_from_auto_delete, ma.retention_hours, ma.expires_at, ma.deleted_at, ma.created_at, ma.updated_at
           FROM media_assets ma
           LEFT JOIN ai_agents ag ON ag.id = ma.agent_id
           WHERE ma.id = ? AND ma.workspace_id = ?`
        )
        .get(req.params.id, workspaceId) as Record<string, unknown> | undefined;

      if (!r) {
        res.status(404).json({ error: 'Aset media tidak ditemukan.' });
        return;
      }

      // Enforce strict agent-level isolation on media detail
      if (req.agent && r.agent_id !== req.agent.id) {
        res.status(403).json({
          error: 'AI Agent tidak memiliki akses ke aset media milik sumber atau agent lain.',
          code: 'CROSS_AGENT_MEDIA_FORBIDDEN',
        });
        return;
      }
      if (!req.agent && !req.isLegacyUnscoped && r.api_key_id !== req.apiKey!.id) {
        res.status(403).json({
          error: 'API Key tidak memiliki akses ke aset media ini.',
          code: 'MEDIA_ACCESS_FORBIDDEN',
        });
        return;
      }

      const sourceType = String(r.source_type || 'manual');
      const agentName = (r.agent_name as string) ?? null;
      const sourceLabel = agentName || (sourceType === 'manual' ? 'Manual Upload' : 'Muse AI');
      const w = r.width !== null && r.width !== undefined ? Number(r.width) : null;
      const h = r.height !== null && r.height !== undefined ? Number(r.height) : null;

      res.json({
        item: {
          id: String(r.id),
          mediaAssetId: String(r.id),
          title: (r.title as string) || cleanDefaultTitle(String(r.original_filename || 'video')),
          original_filename: String(r.original_filename),
          caption: String(r.caption || ''),
          hashtags: String(r.hashtags || ''),
          tags: String(r.tags || ''),
          mime_type: String(r.mime_type),
          file_size_bytes: Number(r.file_size_bytes || 0),
          sha256_hash: String(r.sha256_hash || ''),
          duration_seconds:
            r.duration_seconds !== null && r.duration_seconds !== undefined ? Number(r.duration_seconds) : null,
          width: w,
          height: h,
          aspect_ratio: computeAspectRatioLabel(w, h),
          source_type: sourceType,
          source_label: sourceLabel,
          agent_id: (r.agent_id as string) ?? null,
          agent_name: agentName,
          storage_provider: String(r.storage_provider || 'r2'),
          status: String(r.status || 'ready'),
          storage_status: String(r.storage_status || (r.deleted_at ? 'deleted' : 'available')),
          protect_from_auto_delete: Boolean(r.protect_from_auto_delete),
          retention_hours: Number(r.retention_hours ?? 0),
          expires_at: (r.expires_at as string) ?? null,
          deleted_at: (r.deleted_at as string) ?? null,
          created_at: String(r.created_at),
          updated_at: String(r.updated_at),
        },
      });
    }
  );

  const mediaUuidSchema = z.string().uuid();
  const deleteMediaBatchSchema = z.object({
    ids: z.array(z.string().uuid()).min(1).max(50),
  });

  type AgentDeleteOutcome = {
    httpStatus: number;
    body: Record<string, unknown>;
    shouldInvalidateCache: boolean;
    deleted: boolean;
    alreadyDeleted: boolean;
  };

  async function deleteMediaForApiRequest(
    req: AuthedApiRequest,
    rawMediaId: string,
    reason: string
  ): Promise<AgentDeleteOutcome> {
    const idCheck = mediaUuidSchema.safeParse(rawMediaId);
    if (!idCheck.success) {
      return {
        httpStatus: 400,
        body: { id: rawMediaId, error: 'ID aset media tidak valid (harus UUID).', code: 'INVALID_MEDIA_ID' },
        shouldInvalidateCache: false,
        deleted: false,
        alreadyDeleted: false,
      };
    }

    const mediaAssetId = idCheck.data;
    const workspaceId = req.apiKey!.workspace_id;

    if (getInfraStatus().supabaseConfigured) {
      const refresh = await refreshSingleMediaAssetFromSupabase(workspaceId, mediaAssetId).catch((err) => ({
        found: false,
        fetchError: err instanceof Error ? err.message : String(err),
      }));
      if ('fetchError' in refresh && refresh.fetchError) {
        const localExists = db
          .prepare(`SELECT id FROM media_assets WHERE id = ? AND workspace_id = ?`)
          .get(mediaAssetId, workspaceId);
        if (!localExists) {
          return {
            httpStatus: 502,
            body: {
              id: mediaAssetId,
              error: `Gagal memeriksa status media di Supabase: ${refresh.fetchError}`,
              code: 'MEDIA_DELETE_VERIFICATION_FAILED',
              partialFailure: true,
              pendingReconciliation: true,
              verifiedInStorage: false,
              verifiedInDatabase: false,
            },
            shouldInvalidateCache: false,
            deleted: false,
            alreadyDeleted: false,
          };
        }
      }
    }

    const r = db
      .prepare(
        `SELECT id, agent_id, api_key_id, status, storage_status, deleted_at
         FROM media_assets
         WHERE id = ? AND workspace_id = ?`
      )
      .get(mediaAssetId, workspaceId) as
      | {
          id: string;
          agent_id: string | null;
          api_key_id: string | null;
          status: string | null;
          storage_status: string | null;
          deleted_at: string | null;
        }
      | undefined;

    if (!r) {
      return {
        httpStatus: 404,
        body: {
          id: mediaAssetId,
          error: 'Aset media tidak ditemukan.',
          code: 'MEDIA_NOT_FOUND',
        },
        shouldInvalidateCache: false,
        deleted: false,
        alreadyDeleted: false,
      };
    }

    if (req.agent && r.agent_id !== req.agent.id) {
      await recordMediaAuditLog({
        workspaceId,
        mediaAssetId,
        actorId: req.agent.id,
        actorType: 'muse_agent',
        action: 'delete_blocked',
        status: 'blocked',
        summary: 'Penghapusan ditolak karena aset media milik agent atau sumber lain.',
        details: { reason, code: 'CROSS_AGENT_MEDIA_FORBIDDEN', ownerAgentId: r.agent_id },
      }).catch(() => undefined);
      return {
        httpStatus: 403,
        body: {
          id: mediaAssetId,
          error: 'AI Agent tidak memiliki akses untuk menghapus aset media milik sumber atau agent lain.',
          code: 'CROSS_AGENT_MEDIA_FORBIDDEN',
        },
        shouldInvalidateCache: false,
        deleted: false,
        alreadyDeleted: false,
      };
    }
    if (!req.agent && !req.isLegacyUnscoped && r.api_key_id !== req.apiKey!.id) {
      await recordMediaAuditLog({
        workspaceId,
        mediaAssetId,
        actorId: req.apiKey!.id,
        actorType: 'muse_agent',
        action: 'delete_blocked',
        status: 'blocked',
        summary: 'Penghapusan ditolak karena API Key tidak memiliki akses ke aset media ini.',
        details: { reason, code: 'MEDIA_ACCESS_FORBIDDEN', ownerApiKeyId: r.api_key_id },
      }).catch(() => undefined);
      return {
        httpStatus: 403,
        body: {
          id: mediaAssetId,
          error: 'API Key tidak memiliki akses untuk menghapus aset media ini.',
          code: 'MEDIA_ACCESS_FORBIDDEN',
        },
        shouldInvalidateCache: false,
        deleted: false,
        alreadyDeleted: false,
      };
    }

    const result = await safeDeleteMediaAsset({
      workspaceId,
      mediaAssetId,
      actorId: req.agent?.id || req.apiKey!.id,
      actorType: 'muse_agent',
      reason,
    });

    if (result.blocked) {
      return {
        httpStatus: 409,
        body: {
          id: mediaAssetId,
          error: result.message,
          code: 'MEDIA_IN_USE',
          blockingJobs: result.blockingJobs,
        },
        shouldInvalidateCache: false,
        deleted: false,
        alreadyDeleted: false,
      };
    }

    if (result.partialFailure) {
      return {
        httpStatus: 502,
        body: {
          id: mediaAssetId,
          error: result.message,
          code: 'MEDIA_DELETE_VERIFICATION_FAILED',
          partialFailure: true,
          pendingReconciliation: Boolean(result.pendingReconciliation),
          verifiedInStorage: Boolean(result.verifiedInStorage),
          verifiedInDatabase: Boolean(result.verifiedInDatabase),
        },
        shouldInvalidateCache: Boolean(result.verifiedInDatabase),
        deleted: false,
        alreadyDeleted: false,
      };
    }

    if (!result.ok && !result.alreadyDeleted) {
      return {
        httpStatus: 404,
        body: {
          id: mediaAssetId,
          error: result.message || 'Aset media tidak ditemukan.',
          code: 'MEDIA_NOT_FOUND',
        },
        shouldInvalidateCache: false,
        deleted: false,
        alreadyDeleted: false,
      };
    }

    return {
      httpStatus: 200,
      body: result.alreadyDeleted
        ? { id: mediaAssetId, deleted: true, alreadyDeleted: true }
        : { id: mediaAssetId, deleted: true },
      shouldInvalidateCache: true,
      deleted: Boolean(result.deleted),
      alreadyDeleted: Boolean(result.alreadyDeleted),
    };
  }

  router.post(
    '/media/delete-batch',
    requireApiKey(['media:write', 'media:upload']),
    async (req: AuthedApiRequest, res) => {
      const parsed = deleteMediaBatchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: 'Payload delete-batch tidak valid. Kirim { ids: string[] } berisi 1–50 UUID.',
          code: 'INVALID_BATCH_PAYLOAD',
          details: parsed.error.flatten(),
        });
        return;
      }

      const workspaceId = req.apiKey!.workspace_id;
      const uniqueIds = Array.from(new Set(parsed.data.ids));
      let deletedCount = 0;
      let alreadyDeletedCount = 0;
      let failedCount = 0;
      let shouldInvalidate = false;
      const results: Array<Record<string, unknown>> = [];

      for (const id of uniqueIds) {
        const outcome = await deleteMediaForApiRequest(req, id, 'agent_api_batch_delete');
        if (outcome.shouldInvalidateCache) shouldInvalidate = true;
        if (outcome.httpStatus === 200) {
          if (outcome.alreadyDeleted) {
            alreadyDeletedCount += 1;
          } else {
            deletedCount += 1;
          }
          results.push({ status: outcome.httpStatus, ...outcome.body });
        } else {
          failedCount += 1;
          results.push({ status: outcome.httpStatus, deleted: false, ...outcome.body });
        }
      }

      if (shouldInvalidate) {
        invalidateTtlPrefix(`refresh_media:${workspaceId}`);
      }

      res.status(200).json({
        ok: true,
        deletedCount,
        alreadyDeletedCount,
        failedCount,
        results,
      });
    }
  );

  router.delete(
    '/media/:id',
    requireApiKey(['media:write', 'media:upload']),
    async (req: AuthedApiRequest, res) => {
      const outcome = await deleteMediaForApiRequest(req, req.params.id, 'agent_api_delete');
      if (outcome.shouldInvalidateCache) {
        invalidateTtlPrefix(`refresh_media:${req.apiKey!.workspace_id}`);
      }
      res.status(outcome.httpStatus).json(outcome.body);
    }
  );

  router.post(
    '/media/presign',
    requireApiKey(['media:write', 'media:upload']),
    async (req: AuthedApiRequest, res) => {
      const parsed = presignSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Input presign tidak valid.', details: parsed.error.flatten() });
        return;
      }

      const workspaceId = req.apiKey!.workspace_id;
      const filename = parsed.data.filename;
      const contentType =
        parsed.data.contentType || parsed.data.content_type || parsed.data.mimeType || parsed.data.mime_type || 'video/mp4';
      const fileSizeBytes = parsed.data.fileSizeBytes ?? parsed.data.file_size_bytes ?? 0;
      const sha256Hash = parsed.data.sha256Hash ?? parsed.data.sha256_hash;
      const durationSeconds = parsed.data.durationSeconds ?? parsed.data.duration_seconds ?? null;
      const width = parsed.data.width ?? null;
      const height = parsed.data.height ?? null;
      const requestedRetention = parsed.data.retentionHours ?? parsed.data.retention_hours;
      const caption = (parsed.data.caption || '').trim();
      const hashtags = normalizeHashtags(parsed.data.hashtags);
      const agentId = req.agent?.id ?? null;
      const apiKeyId = req.apiKey!.id;
      const sourceType = req.agent && req.agent.agent_type !== 'muse_ai' ? 'ai_agent' : 'muse_agent';

      const ext = path.extname(filename).replace(/[^a-zA-Z0-9.]/g, '') || '.mp4';
      const mediaAssetId = newId();
      const objectKey = `workspaces/${workspaceId}/${mediaAssetId}${ext}`;
      const ts = nowIso();

      const policy = getWorkspaceRetentionPolicy(workspaceId);
      const { retentionHours: policyHours, expiresAt: policyExpiresAt } = computeExpirationForRetention(policy);
      const retHours = requestedRetention ?? policyHours;
      const expiresAt =
        requestedRetention !== undefined
          ? new Date(Date.now() + requestedRetention * 3600 * 1000).toISOString()
          : policyExpiresAt;
      const title = (parsed.data.title || '').trim() || cleanDefaultTitle(filename);

      const presigned = await createPresignedUpload({
        objectKey,
        contentType,
        fileSizeBytes,
        baseUrl: getPreviewOrigin(req),
        mediaAssetId,
      });

      db.prepare(
        `INSERT INTO media_assets (
          id, workspace_id, storage_provider, object_key, original_filename, title, caption, hashtags, mime_type,
          file_size_bytes, sha256_hash, duration_seconds, width, height, source_type, agent_id, api_key_id,
          retention_hours, expires_at, status, storage_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_upload', 'pending_upload', ?, ?)`
      ).run(
        mediaAssetId,
        workspaceId,
        presigned.storageProvider,
        objectKey,
        filename,
        title,
        caption,
        hashtags,
        contentType,
        fileSizeBytes,
        sha256Hash || `pending-${mediaAssetId}`,
        durationSeconds,
        width,
        height,
        sourceType,
        agentId,
        apiKeyId,
        retHours,
        expiresAt,
        ts,
        ts
      );
      try {
        await upsertMediaAssetAuthoritative(mediaAssetId);
      } catch (persistErr) {
        try {
          db.prepare(`DELETE FROM media_assets WHERE id = ?`).run(mediaAssetId);
        } catch {
          // Best-effort local rollback
        }
        res.status(503).json({
          error:
            persistErr instanceof Error
              ? persistErr.message
              : 'Gagal menyimpan metadata aset media ke Supabase.',
          code: 'PERSISTENCE_ERROR',
        });
        return;
      }

      res.json({
        mediaAssetId,
        media_asset_id: mediaAssetId,
        objectKey,
        object_key: objectKey,
        storageProvider: presigned.storageProvider,
        storage_provider: presigned.storageProvider,
        uploadUrl: presigned.uploadUrl,
        upload_url: presigned.uploadUrl,
        method: presigned.method,
        expiresInSeconds: 900,
      });
    }
  );

  router.post(
    '/media/complete',
    requireApiKey(['media:write', 'media:upload']),
    async (req: AuthedApiRequest, res) => {
      const parsed = completeSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Input tidak valid.', details: parsed.error.flatten() });
        return;
      }

      const workspaceId = req.apiKey!.workspace_id;
      const data = parsed.data;
      const remoteUrl = data.remoteUrl || data.remote_url;
      const mediaAssetIdInput = data.mediaAssetId || data.media_asset_id;
      const durationInput = data.durationSeconds ?? data.duration_seconds;
      const sha256Input = data.sha256Hash ?? data.sha256_hash;
      const retentionInput = data.retentionHours ?? data.retention_hours;
      const ts = nowIso();

      if (remoteUrl) {
        try {
          const safeUrl = await validateExternalUrl(remoteUrl, false);
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 30_000);
          let buf: Buffer;
          let mimeType = 'video/mp4';
          try {
            const resp = await fetch(safeUrl.toString(), { signal: controller.signal, redirect: 'error' });
            if (!resp.ok) {
              res.status(400).json({ error: `Gagal mengunduh URL remote (${resp.status}).` });
              return;
            }
            const cType = resp.headers.get('content-type') || '';
            if (!cType.startsWith('video/')) {
              res.status(400).json({ error: 'URL remote harus mengembalikan tipe konten video/*.' });
              return;
            }
            mimeType = cType.split(';')[0].trim();
            const cLen = Number(resp.headers.get('content-length') || 0);
            if (cLen > 500 * 1024 * 1024) {
              res.status(413).json({ error: 'Ukuran video melebihi batas maksimum 500MB.' });
              return;
            }
            const arr = new Uint8Array(await resp.arrayBuffer());
            if (arr.byteLength === 0 || arr.byteLength > 500 * 1024 * 1024) {
              res.status(400).json({ error: 'Ukuran konten video tidak valid.' });
              return;
            }
            buf = Buffer.from(arr);
          } finally {
            clearTimeout(timer);
          }

          const hash = sha256Hex(buf);
          const mediaAssetId = newId();
          const fname = data.filename || path.basename(safeUrl.pathname) || 'remote_video.mp4';
          const title = (data.title || '').trim() || cleanDefaultTitle(fname);
          const objectKey = `workspaces/${workspaceId}/${mediaAssetId}.mp4`;
          const policy = getWorkspaceRetentionPolicy(workspaceId);
          const { retentionHours: policyHours, expiresAt: policyExpiresAt } = computeExpirationForRetention(policy);
          const retHours = retentionInput ?? policyHours;
          const expiresAt =
            retentionInput !== undefined
              ? new Date(Date.now() + retentionInput * 3600 * 1000).toISOString()
              : policyExpiresAt;
          const infra = getInfraStatus();

          if (infra.r2Configured) {
            const presign = await createPresignedUpload({
              objectKey,
              contentType: mimeType,
              fileSizeBytes: buf.byteLength,
              baseUrl: getPreviewOrigin(req),
              mediaAssetId,
            });
            const putResp = await fetch(presign.uploadUrl, {
              method: 'PUT',
              headers: {
                'Content-Type': mimeType,
                'Content-Length': String(buf.byteLength),
              },
              body: new Uint8Array(buf),
              signal: AbortSignal.timeout(45_000),
            });
            if (!putResp.ok) {
              throw new Error(`Gagal menyimpan video remote ke Cloudflare R2 (HTTP ${putResp.status}).`);
            }
          } else {
            const localPath = resolveSafeLocalPath(objectKey);
            fs.writeFileSync(localPath, buf);
          }

          db.prepare(
            `INSERT INTO media_assets (
              id, workspace_id, storage_provider, object_key, original_filename, title, mime_type,
              file_size_bytes, sha256_hash, duration_seconds, width, height, source_type,
              source_url, agent_id, api_key_id, retention_hours, expires_at, status, storage_status, storage_verified_at,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'remote_url', ?, ?, ?, ?, ?, 'ready', 'available', ?, ?, ?)`
          ).run(
            mediaAssetId,
            workspaceId,
            infra.r2Configured ? 'r2' : 'local_preview',
            objectKey,
            fname,
            title,
            mimeType,
            buf.byteLength,
            hash,
            durationInput ?? null,
            data.width ?? null,
            data.height ?? null,
            safeUrl.toString(),
            req.agent?.id ?? null,
            req.apiKey!.id,
            retHours,
            expiresAt,
            ts,
            ts,
            ts
          );
          try {
            await upsertMediaAssetAuthoritative(mediaAssetId);
          } catch (persistErr) {
            try {
              db.prepare(`DELETE FROM media_assets WHERE id = ?`).run(mediaAssetId);
            } catch {
              // Best-effort local rollback
            }
            res.status(503).json({
              error:
                persistErr instanceof Error
                  ? persistErr.message
                  : 'Gagal menyimpan metadata aset media remote ke Supabase.',
              code: 'PERSISTENCE_ERROR',
            });
            return;
          }
          await recordMediaAuditLog({
            workspaceId,
            mediaAssetId,
            actorId: req.agent?.id || req.apiKey?.id || null,
            actorType: 'muse_agent',
            action: 'upload_completed',
            status: 'success',
            summary: `Video ${req.agent?.name || 'Muse AI'} (URL remote) "${title}" berhasil disimpan (${buf.byteLength} byte).`,
            details: { filename: fname, sizeBytes: buf.byteLength, sourceType: 'remote_url', agentId: req.agent?.id ?? null },
          });
          await notifyTelegramVideoReceived(workspaceId, {
            mediaAssetId,
            filename: fname,
            sourceType: 'remote_url',
            agentName: req.agent?.name ?? null,
            fileSizeBytes: buf.byteLength,
            durationSeconds: durationInput ?? null,
          }).catch(() => {});

          res.json({
            mediaAssetId,
            media_asset_id: mediaAssetId,
            status: 'ready',
            storageStatus: 'available',
            sha256Hash: hash,
            fileSizeBytes: buf.byteLength,
          });
          return;
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : 'Gagal memproses URL video remote.' });
          return;
        }
      }

      if (!mediaAssetIdInput) {
        res.status(400).json({ error: 'Harus menyertakan mediaAssetId atau remoteUrl.' });
        return;
      }

      type CompleteAssetRow = {
        id: string;
        storage_provider: string;
        object_key: string;
        sha256_hash: string;
        original_filename: string;
        title: string | null;
        source_type: string;
        agent_id: string | null;
        api_key_id: string | null;
        duration_seconds: number | null;
        deleted_at: string | null;
      };
      let asset = db
        .prepare(`SELECT * FROM media_assets WHERE id = ? AND workspace_id = ?`)
        .get(mediaAssetIdInput, workspaceId) as CompleteAssetRow | undefined;

      if (!asset && getInfraStatus().supabaseConfigured) {
        await refreshSingleMediaAssetFromSupabase(workspaceId, mediaAssetIdInput);
        asset = db
          .prepare(`SELECT * FROM media_assets WHERE id = ? AND workspace_id = ?`)
          .get(mediaAssetIdInput, workspaceId) as CompleteAssetRow | undefined;
      }

      if (!asset || asset.deleted_at) {
        res.status(404).json({ error: 'Aset media tidak ditemukan.' });
        return;
      }

      if (req.agent && asset.agent_id && asset.agent_id !== req.agent.id) {
        res.status(403).json({
          error: 'AI Agent tidak diizinkan mengonfirmasi unggahan milik AI Agent lain.',
          code: 'CROSS_AGENT_MEDIA_FORBIDDEN',
        });
        return;
      }

      const verified = await verifyStoredObject({
        storageProvider: asset.storage_provider,
        objectKey: asset.object_key,
      });
      if (!verified.exists) {
        res.status(400).json({ error: 'File video belum ditemukan di penyimpanan sementara.' });
        return;
      }

      db.prepare(
        `UPDATE media_assets
         SET status = 'ready',
             storage_status = 'available',
             storage_verified_at = ?,
             title = COALESCE(NULLIF(?, ''), title, ?),
             duration_seconds = COALESCE(?, duration_seconds),
             width = COALESCE(?, width),
             height = COALESCE(?, height),
             sha256_hash = COALESCE(?, sha256_hash),
             file_size_bytes = COALESCE(?, file_size_bytes),
             updated_at = ?
         WHERE id = ?`
      ).run(
        ts,
        data.title?.trim() || '',
        cleanDefaultTitle(asset.original_filename),
        durationInput ?? null,
        data.width ?? null,
        data.height ?? null,
        sha256Input ?? null,
        verified.sizeBytes ?? null,
        ts,
        asset.id
      );

      try {
        await upsertMediaAssetAuthoritative(asset.id);
      } catch (persistErr) {
        res.status(503).json({
          error:
            persistErr instanceof Error
              ? persistErr.message
              : 'Gagal menyinkronkan konfirmasi media ke Supabase.',
          code: 'PERSISTENCE_ERROR',
        });
        return;
      }

      await recordMediaAuditLog({
        workspaceId,
        mediaAssetId: asset.id,
        actorId: req.apiKey?.id || null,
        actorType: 'muse_agent',
        action: 'upload_completed',
        status: 'success',
        summary: `Video Muse AI "${asset.title || asset.original_filename}" selesai diunggah dan terverifikasi.`,
        details: { filename: asset.original_filename, sizeBytes: verified.sizeBytes ?? null },
      });

      if (!IS_SERVERLESS) {
        scheduleBackgroundSync(workspaceId);
      }

      await notifyTelegramVideoReceived(workspaceId, {
        mediaAssetId: asset.id,
        filename: asset.original_filename,
        sourceType: asset.source_type || 'muse_agent',
        agentName: req.agent?.name ?? null,
        fileSizeBytes: verified.sizeBytes ?? null,
        durationSeconds: durationInput ?? asset.duration_seconds ?? null,
      }).catch(() => {});

      res.json({
        mediaAssetId: asset.id,
        media_asset_id: asset.id,
        status: 'ready',
        storageStatus: 'available',
        fileSizeBytes: verified.sizeBytes,
      });
    }
  );

  const TERMINAL_JOB_STATUSES = new Set(['Published', 'Failed', 'Cancelled', 'Action Required']);
  const IN_PROGRESS_JOB_STATUSES = new Set([
    'Creating Container',
    'Uploading',
    'Processing',
    'Ready to Publish',
    'Publishing',
  ]);
  const RETRYABLE_JOB_STATUSES = new Set(['Failed', 'Action Required', 'Retry Scheduled', 'Draft']);

  function formatJobForMuse(row: Record<string, unknown>) {
    const status = String(row.status || 'Queued');
    const processingStage = String(row.processing_stage || status);
    const platform = String(row.platform || '');
    return {
      ...row,
      jobId: String(row.id),
      targetId: String(row.post_target_id || ''),
      processingStage,
      isTerminal: TERMINAL_JOB_STATUSES.has(status),
      isProcessing: IN_PROGRESS_JOB_STATUSES.has(status),
      isRetryScheduled: status === 'Retry Scheduled',
      canRetry: RETRYABLE_JOB_STATUSES.has(status),
      instagramContainer:
        platform === 'instagram'
          ? {
              containerId: (row.external_container_id as string | null) ?? null,
              status: (row.external_container_status as string | null) ?? null,
              processingStartedAt: normalizeUtcIso(row.processing_started_at),
              lastCheckedAt: normalizeUtcIso(row.last_checked_at),
              nextCheckAt: normalizeUtcIso(row.next_check_at),
              attempts: Number(row.processing_attempts ?? 0),
              publishSubmittedAt: normalizeUtcIso(row.publish_submitted_at),
            }
          : null,
    };
  }

  function formatJobSummaryForMuse(row: Record<string, unknown>) {
    const status = String(row.status || 'Queued');
    const processingStage = String(row.processing_stage || status);
    return {
      id: String(row.id),
      jobId: String(row.id),
      post_id: String(row.post_id),
      platform: String(row.platform || ''),
      social_account_id: String(row.social_account_id || ''),
      account_name: (row.account_name as string) ?? null,
      title: truncatePreview(row.title || '', 120),
      status,
      processingStage,
      scheduled_for: normalizeUtcIso(row.scheduled_for),
      completed_at: normalizeUtcIso(row.completed_at),
      published_url: (row.published_url as string) ?? null,
      error_code: (row.error_code as string) ?? null,
      error_message: row.error_message ? truncatePreview(row.error_message, 140) : null,
      isTerminal: TERMINAL_JOB_STATUSES.has(status),
      isProcessing: IN_PROGRESS_JOB_STATUSES.has(status),
      canRetry: RETRYABLE_JOB_STATUSES.has(status),
      updated_at: normalizeUtcIso(row.updated_at),
    };
  }

  function formatAcceptedJobSummary(row: Record<string, unknown>, accountNameMap?: Map<string, string>) {
    const status = String(row.status || 'Queued');
    const socialAccountId = String(row.social_account_id || '');
    return {
      id: String(row.id),
      jobId: String(row.id),
      targetId: String(row.post_target_id || ''),
      postTargetId: String(row.post_target_id || ''),
      platform: String(row.platform || ''),
      socialAccountId,
      accountName:
        (row.account_name as string | undefined) ||
        accountNameMap?.get(socialAccountId) ||
        socialAccountId,
      status,
      processingStage: String(row.processing_stage || status),
      scheduledFor: normalizeUtcIso(row.scheduled_for) || String(row.scheduled_for || ''),
      nextCheckAt: normalizeUtcIso(row.next_check_at),
      nextRetryAt: normalizeUtcIso(row.next_retry_at),
    };
  }

  async function createJobsForAgent(
    req: AuthedApiRequest,
    res: Response,
    mode: 'now' | 'scheduled',
    payload: z.infer<typeof publishSchema> & { scheduledAt?: string; intervalMinutes?: number }
  ): Promise<void> {
    const workspaceId = req.apiKey!.workspace_id;
    const rawHeaderKey = req.headers['idempotency-key'];
    const idempKey =
      (typeof rawHeaderKey === 'string' ? rawHeaderKey.trim() : '') ||
      (payload.idempotencyKey ? payload.idempotencyKey.trim() : '') ||
      null;

    // 1. Cross-container authoritative Idempotency-Key check (Supabase first, then SQLite)
    if (idempKey) {
      const existing = await findPostByIdempotencyKeyAuthoritative(workspaceId, idempKey);
      if (existing) {
        const accountRows = db
          .prepare(`SELECT id, display_name FROM social_accounts WHERE workspace_id = ?`)
          .all(workspaceId) as Array<{ id: string; display_name: string }>;
        const accountMap = new Map(accountRows.map((a) => [a.id, a.display_name]));
        const formatted = existing.jobs.map((j) => formatAcceptedJobSummary(j, accountMap));
        res.status(200).json({
          accepted: true,
          postId: existing.postId,
          targetIds: formatted.map((j) => j.targetId).filter(Boolean),
          status: formatted[0]?.status || (mode === 'scheduled' ? 'Scheduled' : 'Queued'),
          idempotentReplay: true,
          jobs: formatted,
        });
        return;
      }
    }

    if (getInfraStatus().supabaseConfigured) {
      await refreshSingleMediaAssetFromSupabase(workspaceId, payload.mediaAssetId);
    }
    const asset = db
      .prepare(`SELECT id, status, original_filename, title, agent_id, api_key_id FROM media_assets WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`)
      .get(payload.mediaAssetId, workspaceId) as
      | { id: string; status: string; original_filename: string; title: string | null; agent_id: string | null; api_key_id: string | null }
      | undefined;
    if (!asset || asset.status === 'pending_upload') {
      res.status(400).json({ error: 'Media asset tidak ditemukan atau unggahan belum dikonfirmasi.' });
      return;
    }

    // Prevent cross-agent media publishing: an agent can publish its own media or unowned legacy media only if authorized,
    // NEVER media owned by a different AI Agent!
    if (req.agent && asset.agent_id && asset.agent_id !== req.agent.id) {
      res.status(403).json({
        error: 'AI Agent tidak diizinkan memublikasikan aset media milik AI Agent lain.',
        code: 'CROSS_AGENT_MEDIA_FORBIDDEN',
      });
      return;
    }

    // Resolve target accounts from accountIds + targetAccounts + accountGroupIds with strict backend authorization
    const allowedGroups = req.allowedGroupIds || [];
    const allowedGroupSet = new Set(allowedGroups);
    const allowedAccountSet = req.allowedAccountSet || new Set<string>();
    const isLegacyUnscoped = Boolean(req.isLegacyUnscoped);

    if (!isLegacyUnscoped && payload.accountGroupIds.some((gid) => !allowedGroupSet.has(gid))) {
      res.status(403).json({
        error: 'AI Agent / API key tidak diizinkan mengakses salah satu Account Group yang dipilih.',
        code: 'UNAUTHORIZED_ACCOUNT_GROUP',
      });
      return;
    }

    const accountIdSet = new Set<string>([...payload.accountIds, ...payload.targetAccounts]);
    for (const gid of payload.accountGroupIds) {
      const members = db
        .prepare(
          `SELECT m.social_account_id FROM account_group_members m
           JOIN account_groups g ON g.id = m.group_id
           WHERE g.id = ? AND g.workspace_id = ? AND g.archived_at IS NULL`
        )
        .all(gid, workspaceId) as Array<{ social_account_id: string }>;
      for (const m of members) accountIdSet.add(m.social_account_id);
    }

    if (accountIdSet.size === 0) {
      res.status(400).json({ error: 'Pilih minimal satu akun atau grup akun target.' });
      return;
    }

    // Strict backend enforcement: an agent or scoped key can NEVER publish to unauthorized accounts
    // by manually supplying another account ID — and a newly created agent with 0 assigned accounts is denied.
    if (!isLegacyUnscoped) {
      if (allowedAccountSet.size === 0) {
        res.status(403).json({
          error: 'AI Agent ini belum memiliki Account Group atau akun media sosial yang diizinkan.',
          code: 'AGENT_NO_ALLOWED_ACCOUNTS',
        });
        return;
      }
      for (const targetAccId of accountIdSet) {
        if (!allowedAccountSet.has(targetAccId)) {
          res.status(403).json({
            error: 'AI Agent / API key tidak diizinkan memublikasikan ke salah satu akun media sosial yang diminta.',
            code: 'UNAUTHORIZED_SOCIAL_ACCOUNT',
          });
          return;
        }
      }
    }

    // Pull authoritative OAuth state & latest jobs from Supabase before checking accounts/duplicates
    await syncAuthoritativeOAuthStateFromSupabase(workspaceId).catch(() => undefined);
    if (IS_SERVERLESS) {
      await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
    }

    const accountIdsArr = Array.from(accountIdSet);
    const accounts = db
      .prepare(
        `SELECT * FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${accountIdsArr
          .map(() => '?')
          .join(',')})`
      )
      .all(workspaceId, ...accountIdsArr) as Array<{
      id: string;
      platform: string;
      display_name: string;
      connection_status: string;
      metadata_json: string;
    }>;

    if (!accounts.length) {
      res.status(400).json({ error: 'Tidak ada akun media sosial valid yang ditemukan.' });
      return;
    }

    // Enforce Telegram Publishing Approval authoritatively from Supabase when agent requires approval
    // AND Telegram Router is active. Fail-closed (503) if router status cannot be verified from Supabase.
    // Remains backward-compatible while router is_enabled = false during pre-cutover!
    if (req.agent && req.agent.approval_required) {
      const routerRefresh = await refreshTelegramRouterFromSupabase(workspaceId);
      if (routerRefresh.fetchError) {
        res.status(503).json({
          error:
            'Tidak dapat memverifikasi kebijakan persetujuan Telegram Router dari Supabase saat ini. Coba ulangi beberapa saat lagi.',
          code: 'APPROVAL_POLICY_UNVERIFIED',
        });
        return;
      }
      const routerCfg = getTelegramRouterConfigRow(workspaceId);
      if (routerCfg && Boolean(routerCfg.is_enabled)) {
        res.status(403).json({
          error:
            'Agen ini memerlukan persetujuan publikasi pengguna di Telegram. Gunakan POST /api/v1/tasks/:id/approval atau POST /api/v1/approvals alih-alih memanggil /publish atau /schedule secara langsung.',
          code: 'TELEGRAM_APPROVAL_REQUIRED',
          approvalEndpoint: '/api/v1/approvals',
        });
        return;
      }
    }

    // 2. Duplicate publication prevention: prevent creating duplicate active or already-published jobs
    //    for the exact same (workspace_id, media_asset_id, social_account_id), e.g. when Muse retries
    //    after an HTTP timeout without sending Idempotency-Key.
    const existingActiveOrPublished = db
      .prepare(
        `SELECT j.*, sa.display_name AS account_name
         FROM publish_jobs j
         JOIN social_accounts sa ON sa.id = j.social_account_id
         WHERE j.workspace_id = ?
           AND j.media_asset_id = ?
           AND j.social_account_id IN (${accounts.map(() => '?').join(',')})
           AND j.status IN (
             'Queued', 'Scheduled', 'Creating Container', 'Uploading',
             'Processing', 'Ready to Publish', 'Publishing', 'Retry Scheduled', 'Published'
           )
         ORDER BY j.created_at DESC`
      )
      .all(workspaceId, asset.id, ...accounts.map((a) => a.id)) as Array<Record<string, unknown>>;

    if (existingActiveOrPublished.length > 0) {
      const existingByAccount = new Map<string, Record<string, unknown>>();
      for (const row of existingActiveOrPublished) {
        const accId = String(row.social_account_id);
        if (!existingByAccount.has(accId)) existingByAccount.set(accId, row);
      }

      const allRequestedAlreadyExist = accounts.every((a) => existingByAccount.has(a.id));
      const matchedJobs = Array.from(existingByAccount.values()).map((j) => formatAcceptedJobSummary(j));
      const uniquePostIds = new Set(existingActiveOrPublished.map((r) => String(r.post_id)));

      if (allRequestedAlreadyExist && uniquePostIds.size === 1) {
        const existingPostId = Array.from(uniquePostIds)[0];
        res.status(200).json({
          accepted: true,
          postId: existingPostId,
          targetIds: matchedJobs.map((j) => j.targetId).filter(Boolean),
          status: matchedJobs[0]?.status || 'Queued',
          idempotentReplay: true,
          duplicatePrevented: true,
          jobs: matchedJobs,
        });
        return;
      }

      res.status(409).json({
        error:
          'Publikasi ganda dicegah: sebagian akun target sudah memiliki job aktif atau sudah dipublikasikan untuk aset media ini.',
        code: 'DUPLICATE_PUBLISH_PREVENTED',
        existingJobs: matchedJobs,
      });
      return;
    }

    // Verify platform authorization and connection consent before automatic distribution
    for (const acc of accounts) {
      const cfg = db
        .prepare(`SELECT is_enabled, status, config_metadata_json FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
        .get(workspaceId, acc.platform) as { is_enabled: number; status: string; config_metadata_json: string } | undefined;
      const effCfgStatus = cfg ? resolveEffectiveIntegrationStatus(cfg.status, cfg.config_metadata_json) : 'Not Configured';
      if (!cfg || effCfgStatus === 'Not Configured' || !cfg.is_enabled) {
        res.status(400).json({
          error: `Integrasi platform ${acc.platform} belum dikonfigurasi atau dinonaktifkan.`,
        });
        return;
      }
      const eligibility = isAccountQueueEligible(acc.connection_status, acc.metadata_json);
      if (!eligibility.eligible) {
        res.status(400).json({
          error: `Akun ${acc.display_name} (${acc.platform}) berstatus ${eligibility.effectiveStatus}. Otorisasi ulang diperlukan sebelum publikasi otomatis.`,
        });
        return;
      }
    }

    const settings = db
      .prepare(`SELECT default_max_retries FROM app_settings WHERE workspace_id = ?`)
      .get(workspaceId) as { default_max_retries: number } | undefined;
    const maxRetries = settings?.default_max_retries ?? 3;

    const ts = nowIso();
    const postId = newId();
    const normalizedScheduledAt = payload.scheduledAt ? normalizeUtcIso(payload.scheduledAt) : null;
    if (payload.scheduledAt && !normalizedScheduledAt) {
      res.status(400).json({ error: 'Format timestamp scheduledAt tidak valid (gunakan ISO-8601).' });
      return;
    }
    const baseTime = normalizedScheduledAt ? new Date(normalizedScheduledAt).getTime() : Date.now();
    const intervalMs = (payload.intervalMinutes || 0) * 60 * 1000;

    const resolvedCaption = (payload.caption ?? payload.universalCaption ?? '').trim();
    const resolvedHashtags = normalizeHashtags(payload.hashtags);
    const resolvedTags = normalizeCommaTags(payload.tags);
    const resolvedInternalTitle =
      (payload.title || '').trim() ||
      deriveInternalTitle(resolvedCaption, resolvedHashtags, asset.title || asset.original_filename);
    const instructionsPayload =
      typeof payload.instructions === 'string'
        ? { note: payload.instructions }
        : payload.instructions || {};

    const postSourceType = req.agent && req.agent.agent_type !== 'muse_ai' ? 'ai_agent' : 'muse_agent';
    const agentId = req.agent?.id ?? null;
    const apiKeyId = req.apiKey!.id;

    db.prepare(
      `INSERT INTO posts (
        id, workspace_id, media_asset_id, title, universal_caption, hashtags, tags, instructions_json,
        source_type, agent_id, api_key_id, schedule_mode, scheduled_at, idempotency_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      postId,
      workspaceId,
      asset.id,
      resolvedInternalTitle,
      resolvedCaption,
      resolvedHashtags,
      resolvedTags,
      JSON.stringify(instructionsPayload),
      postSourceType,
      agentId,
      apiKeyId,
      mode,
      mode === 'scheduled' ? new Date(baseTime).toISOString() : null,
      idempKey,
      ts,
      ts
    );

    const createdJobs: Array<{
      id: string;
      jobId: string;
      targetId: string;
      postTargetId: string;
      platform: string;
      socialAccountId: string;
      accountName: string;
      status: string;
      processingStage: string;
      scheduledFor: string;
      nextCheckAt: string | null;
      nextRetryAt: string | null;
    }> = [];
    const targetIds: string[] = [];

    accounts.forEach((acc, idx) => {
      const targetId = newId();
      const jobId = newId();
      const scheduledFor = new Date(baseTime + idx * intervalMs).toISOString();
      const customCaption =
        payload.accountCaptions?.[acc.id] ?? payload.platformCaptions?.[acc.platform] ?? null;

      db.prepare(
        `INSERT INTO post_targets (
          id, post_id, social_account_id, platform, custom_caption, privacy_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(targetId, postId, acc.id, acc.platform, customCaption, payload.privacyStatus, ts);

      const jobStatus = mode === 'scheduled' ? 'Scheduled' : 'Queued';
      db.prepare(
        `INSERT INTO publish_jobs (
          id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
          platform, agent_id, status, processing_stage, progress_pct, idempotency_key, retry_count, max_retries,
          scheduled_for, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?)`
      ).run(
        jobId,
        workspaceId,
        postId,
        targetId,
        asset.id,
        acc.id,
        acc.platform,
        agentId,
        jobStatus,
        jobStatus,
        `job-${postId}-${acc.id}`,
        maxRetries,
        scheduledFor,
        ts,
        ts
      );

      targetIds.push(targetId);
      createdJobs.push({
        id: jobId,
        jobId,
        targetId,
        postTargetId: targetId,
        platform: acc.platform,
        socialAccountId: acc.id,
        accountName: acc.display_name,
        status: jobStatus,
        processingStage: jobStatus,
        scheduledFor,
        nextCheckAt: null,
        nextRetryAt: null,
      });
    });

    db.prepare(`UPDATE media_assets SET status = 'in_use', updated_at = ? WHERE id = ?`).run(ts, asset.id);

    // 3. Authoritative persistence to Supabase BEFORE responding HTTP 202 so jobs survive cold starts
    try {
      await persistNewPostAndJobsAuthoritative({
        workspaceId,
        postId,
        mediaAssetId: asset.id,
      });
    } catch (persistErr) {
      try {
        db.prepare(`DELETE FROM posts WHERE id = ?`).run(postId);
      } catch {
        // Best-effort local rollback
      }
      res.status(503).json({
        error:
          persistErr instanceof Error
            ? persistErr.message
            : 'Gagal menyimpan job publikasi secara persisten ke Supabase.',
        code: 'PERSISTENCE_ERROR',
      });
      return;
    }

    // 4. Non-blocking notifications & background dispatch:
    //    NEVER block HTTP /publish or /schedule waiting for platform uploads on serverless!
    if (mode === 'scheduled') {
      await Promise.allSettled([
        dispatchWebhookEvent(workspaceId, 'scheduled.created', {
          post_id: postId,
          title: resolvedInternalTitle,
          jobs: createdJobs,
        }),
        notifyTelegramPublishingScheduled(workspaceId, {
          postId,
          title: resolvedInternalTitle,
          scheduledFor: new Date(baseTime).toISOString(),
          sourceType: postSourceType,
          agentName: req.agent?.name ?? null,
          targets: createdJobs.map((j) => ({
            platform: j.platform,
            accountName: j.accountName,
            scheduledFor: j.scheduledFor,
          })),
        }),
      ]);
    } else if (!IS_SERVERLESS) {
      // On long-running persistent servers, kick off worker asynchronously without blocking HTTP response
      void processPendingQueue('muse-api-trigger', 5, 'api-v1-publish');
    }

    res.status(202).json({
      accepted: true,
      postId,
      targetIds,
      status: mode === 'scheduled' ? 'Scheduled' : 'Queued',
      jobs: createdJobs,
    });
  }

  router.post('/publish', requireApiKey('publish:write'), async (req: AuthedApiRequest, res) => {
    const parsed = publishSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload publish tidak valid.', details: parsed.error.flatten() });
      return;
    }
    await createJobsForAgent(req, res, 'now', parsed.data);
  });

  router.post('/schedule', requireApiKey('publish:write'), async (req: AuthedApiRequest, res) => {
    const parsed = scheduleSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload schedule tidak valid.', details: parsed.error.flatten() });
      return;
    }
    await createJobsForAgent(req, res, 'scheduled', parsed.data);
  });

  router.get('/accounts', requireApiKey('accounts:read'), async (req: AuthedApiRequest, res) => {
    const wsId = req.apiKey!.workspace_id;
    await syncAuthoritativeOAuthStateFromSupabase(wsId).catch(() => undefined);
    const rawAccounts = db
      .prepare(
        `SELECT id, platform, platform_account_id, username, display_name, connection_status, is_default, token_expires_at, last_error, metadata_json
         FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL ORDER BY platform ASC, display_name ASC`
      )
      .all(wsId) as Array<Record<string, unknown>>;

    const credRows = db
      .prepare(
        `SELECT social_account_id,
                CASE WHEN refresh_token_encrypted IS NOT NULL AND refresh_token_encrypted != '' THEN 1 ELSE 0 END AS has_refresh,
                expires_at, refresh_expires_at
         FROM oauth_credentials WHERE workspace_id = ?`
      )
      .all(wsId) as Array<{
      social_account_id: string;
      has_refresh: number;
      expires_at: string | null;
      refresh_expires_at: string | null;
    }>;
    const credMap = new Map(credRows.map((c) => [c.social_account_id, c]));

    const intMetaRows = db
      .prepare(`SELECT platform, config_metadata_json FROM integration_configs WHERE workspace_id = ?`)
      .all(wsId) as Array<{ platform: string; config_metadata_json: string }>;
    const intMetaMap = new Map(intMetaRows.map((i) => [i.platform, i.config_metadata_json]));

    const allowedSet = req.allowedAccountSet || new Set<string>();
    const filteredAccounts = req.isLegacyUnscoped
      ? rawAccounts
      : rawAccounts.filter((a) => allowedSet.has(String(a.id)));

    const accounts = filteredAccounts.map((a) => {
      const accId = String(a.id);
      const cred = credMap.get(accId);
      const health = evaluateAccountTokenHealth({
        platform: String(a.platform),
        connectionStatus: String(a.connection_status || 'Error'),
        tokenExpiresAt: (a.token_expires_at as string | null) ?? null,
        lastError: (a.last_error as string | null) ?? null,
        metadataInput: a.metadata_json,
        credential: cred
          ? {
              hasRefreshToken: Boolean(cred.has_refresh),
              expiresAt: cred.expires_at,
              refreshExpiresAt: cred.refresh_expires_at,
            }
          : null,
        integrationConfigMetadata: intMetaMap.get(String(a.platform)),
      });
      return {
        id: a.id,
        platform: a.platform,
        platform_account_id: a.platform_account_id,
        username: a.username,
        display_name: a.display_name,
        connection_status: health.effectiveStatus,
        token_health: health,
        is_default: a.is_default,
        token_expires_at: a.token_expires_at,
      };
    });
    setCacheDiagnosticsHeaders(res, {
      cacheKey: `oauth_state:${wsId}`,
      count: accounts.length,
    });
    sendJsonWithEtag(req, res, { accounts }, 30);
  });

  router.get('/account-groups', requireApiKey('accounts:read'), (req: AuthedApiRequest, res) => {
    const groups = db
      .prepare(
        `SELECT id, name, description, is_default, created_at
         FROM account_groups WHERE workspace_id = ? AND archived_at IS NULL ORDER BY name ASC`
      )
      .all(req.apiKey!.workspace_id) as Array<{ id: string; name: string }>;

    const allowedGroupSet = new Set(req.allowedGroupIds || []);
    const allowedAccountSet = req.allowedAccountSet || new Set<string>();
    const visibleGroups = req.isLegacyUnscoped
      ? groups
      : groups.filter((g) => allowedGroupSet.has(g.id));

    const withMembers = visibleGroups.map((g) => {
      const members = db
        .prepare(
          `SELECT sa.id, sa.platform, sa.display_name, sa.username, sa.connection_status
           FROM account_group_members m
           JOIN social_accounts sa ON sa.id = m.social_account_id
           WHERE m.group_id = ? AND sa.archived_at IS NULL`
        )
        .all(g.id) as Array<Record<string, unknown>>;
      const visibleMembers = req.isLegacyUnscoped
        ? members
        : members.filter((m) => allowedAccountSet.has(String(m.id)));
      return { ...g, members: visibleMembers };
    });
    setCacheDiagnosticsHeaders(res, {
      cachePrefix: 'api_key_verify:',
      count: withMembers.length,
    });
    sendJsonWithEtag(req, res, { accountGroups: withMembers }, 30);
  });

  function isJobAuthorizedForRequest(
    req: AuthedApiRequest,
    jobRow: { agent_id?: string | null; post_agent_id?: string | null; post_api_key_id?: string | null; social_account_id: string }
  ): boolean {
    if (req.isLegacyUnscoped) return true;
    const effectiveAgentId = jobRow.agent_id ?? jobRow.post_agent_id ?? null;
    if (req.agent) {
      return effectiveAgentId === req.agent.id;
    }
    const allowedSet = req.allowedAccountSet || new Set<string>();
    return allowedSet.has(jobRow.social_account_id) || jobRow.post_api_key_id === req.apiKey!.id;
  }

  router.get('/jobs', requireApiKey('jobs:read'), async (req: AuthedApiRequest, res) => {
    const workspaceId = req.apiKey!.workspace_id;
    if (IS_SERVERLESS) {
      await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
    }
    const statusFilter = typeof req.query.status === 'string' ? req.query.status : null;
    const sinceIso = parseSinceParam(req.query);
    const params: Array<string | number | null> = [workspaceId];
    const whereParts: string[] = ['j.workspace_id = ?'];
    if (statusFilter) {
      whereParts.push('j.status = ?');
      params.push(statusFilter);
    }
    if (sinceIso) {
      whereParts.push('COALESCE(j.updated_at, j.created_at) > ?');
      params.push(sinceIso);
    }
    if (req.agent) {
      whereParts.push('COALESCE(j.agent_id, p.agent_id) = ?');
      params.push(req.agent.id);
    } else if (!req.isLegacyUnscoped) {
      const allowedIds = req.allowedAccountIds || [];
      if (allowedIds.length === 0) {
        sendJsonWithEtag(req, res, { jobs: [], syncCursor: sinceIso }, 10);
        return;
      }
      whereParts.push(`j.social_account_id IN (${allowedIds.map(() => '?').join(',')})`);
      params.push(...allowedIds);
    }

    const pagination = parsePaginationParams(req.query, 15, 100);
    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         WHERE ${whereParts.join(' AND ')}`
      )
      .get(...params) as { cnt: number };

    const rawJobs = db
      .prepare(
        `SELECT j.id, j.post_id, j.social_account_id,
                j.platform, j.status, j.processing_stage,
                j.scheduled_for, j.completed_at, j.published_url,
                j.error_code, j.error_message, j.updated_at,
                p.title, sa.display_name AS account_name
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         WHERE ${whereParts.join(' AND ')}
         ORDER BY ${sinceIso ? 'COALESCE(j.updated_at, j.created_at) ASC' : 'j.created_at DESC'}
         LIMIT ? OFFSET ?`
      )
      .all(...params, pagination.limit, pagination.offset) as Array<Record<string, unknown>>;

    const jobs = rawJobs.map(formatJobSummaryForMuse);
    const syncCursor = jobs.reduce<string | null>(
      (max, j) => (j.updated_at && (!max || j.updated_at > max) ? j.updated_at : max),
      sinceIso
    );
    setCacheDiagnosticsHeaders(res, {
      cacheKey: `refresh_publish_jobs:${workspaceId}:120`,
      limit: pagination.limit,
      count: jobs.length,
      since: sinceIso,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        jobs,
        pagination: buildPaginationMeta(Number(totalRow?.cnt || 0), pagination),
        syncCursor,
      },
      10
    );
  });

  router.get('/jobs/:id', requireApiKey('jobs:read'), async (req: AuthedApiRequest, res) => {
    const workspaceId = req.apiKey!.workspace_id;
    if (IS_SERVERLESS) {
      await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
    }
    const job = db
      .prepare(
        `SELECT j.*, p.title, p.universal_caption, p.hashtags, p.agent_id AS post_agent_id, p.api_key_id AS post_api_key_id,
                sa.display_name AS account_name
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         WHERE j.id = ? AND j.workspace_id = ?`
      )
      .get(req.params.id, workspaceId) as Record<string, unknown> | undefined;

    if (!job) {
      res.status(404).json({ error: 'Job tidak ditemukan.' });
      return;
    }
    if (
      !isJobAuthorizedForRequest(req, {
        agent_id: (job.agent_id as string | null) ?? null,
        post_agent_id: (job.post_agent_id as string | null) ?? null,
        post_api_key_id: (job.post_api_key_id as string | null) ?? null,
        social_account_id: String(job.social_account_id),
      })
    ) {
      res.status(403).json({ error: 'AI Agent tidak diizinkan melihat job milik sumber atau agent lain.', code: 'CROSS_AGENT_JOB_FORBIDDEN' });
      return;
    }
    const attempts = db
      .prepare(`SELECT * FROM publish_attempts WHERE publish_job_id = ? ORDER BY attempt_number ASC`)
      .all(req.params.id);
    res.json({ job: formatJobForMuse(job), attempts });
  });

  router.post('/jobs/:id/retry', requireApiKey('publish:write'), async (req: AuthedApiRequest, res) => {
    const workspaceId = req.apiKey!.workspace_id;
    if (IS_SERVERLESS) {
      await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
    }

    const existing = db
      .prepare(
        `SELECT j.id, j.post_id, j.post_target_id, j.social_account_id, j.agent_id, j.status, j.error_code, j.publish_submitted_at,
                p.agent_id AS post_agent_id, p.api_key_id AS post_api_key_id
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         WHERE j.id = ? AND j.workspace_id = ?`
      )
      .get(req.params.id, workspaceId) as
      | {
          id: string;
          post_id: string;
          post_target_id: string;
          social_account_id: string;
          agent_id: string | null;
          post_agent_id: string | null;
          post_api_key_id: string | null;
          status: string;
          error_code: string | null;
          publish_submitted_at: string | null;
        }
      | undefined;

    if (!existing) {
      res.status(404).json({ error: 'Job tidak ditemukan.' });
      return;
    }
    if (!isJobAuthorizedForRequest(req, existing)) {
      res.status(403).json({
        error: 'AI Agent tidak diizinkan mengulang job milik AI Agent atau akun lain.',
        code: 'CROSS_AGENT_RETRY_FORBIDDEN',
      });
      return;
    }
    if (existing.error_code === 'TIKTOK_SANDBOX_OR_POLICY') {
      res.status(409).json({
        error:
          'Job gagal karena pembatasan kebijakan aplikasi TikTok (TIKTOK_SANDBOX_OR_POLICY / unaudited_client_can_only_post_to_private_accounts) dan tidak dapat diulang otomatis.',
        code: 'TIKTOK_POLICY_NOT_RETRYABLE',
      });
      return;
    }
    if (existing.status === 'Published') {
      res.status(409).json({
        error: 'Job sudah berhasil dipublikasikan dan tidak dapat diulang.',
        code: 'ALREADY_PUBLISHED',
      });
      return;
    }
    if (IN_PROGRESS_JOB_STATUSES.has(existing.status)) {
      res.status(409).json({
        error: `Job sedang berada pada tahap ${existing.status} dan tidak perlu diulang secara manual.`,
        code: 'JOB_IN_PROGRESS',
      });
      return;
    }
    if (!RETRYABLE_JOB_STATUSES.has(existing.status)) {
      res.status(409).json({
        error: `Status job saat ini (${existing.status}) tidak memenuhi syarat untuk diulang.`,
        code: 'RETRY_NOT_ALLOWED',
      });
      return;
    }

    const ts = nowIso();
    const keepContainerForReconcile = Boolean(existing.publish_submitted_at);
    db.prepare(
      `UPDATE publish_jobs
       SET status = 'Queued',
           processing_stage = 'Queued',
           retry_count = 0,
           scheduled_for = CASE WHEN scheduled_for > ? THEN ? ELSE scheduled_for END,
           next_retry_at = ?,
           next_check_at = NULL,
           external_container_id = CASE WHEN ? = 1 THEN external_container_id ELSE NULL END,
           external_container_status = CASE WHEN ? = 1 THEN external_container_status ELSE NULL END,
           processing_started_at = CASE WHEN ? = 1 THEN processing_started_at ELSE NULL END,
           processing_attempts = CASE WHEN ? = 1 THEN processing_attempts ELSE 0 END,
           locked_at = NULL,
           locked_by = NULL,
           worker_lock_expires_at = NULL,
           completed_at = NULL,
           error_code = NULL,
           error_message = NULL,
           updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(
      ts,
      ts,
      ts,
      keepContainerForReconcile ? 1 : 0,
      keepContainerForReconcile ? 1 : 0,
      keepContainerForReconcile ? 1 : 0,
      keepContainerForReconcile ? 1 : 0,
      ts,
      existing.id,
      workspaceId
    );

    await syncPublishJobRowAuthoritative(existing.id);

    // Non-blocking: return 202 Accepted immediately; worker will execute asynchronously
    if (!IS_SERVERLESS) {
      void processPendingQueue('muse-retry', 5, 'api-v1-retry');
    }

    res.status(202).json({
      ok: true,
      accepted: true,
      jobId: existing.id,
      postId: existing.post_id,
      targetId: existing.post_target_id,
      status: 'Queued',
      processingStage: 'Queued',
    });
  });

  router.post('/jobs/:id/cancel', requireApiKey('publish:write'), async (req: AuthedApiRequest, res) => {
    const workspaceId = req.apiKey!.workspace_id;
    const existing = db
      .prepare(
        `SELECT j.id, j.social_account_id, j.agent_id, j.status, p.agent_id AS post_agent_id, p.api_key_id AS post_api_key_id
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         WHERE j.id = ? AND j.workspace_id = ?`
      )
      .get(req.params.id, workspaceId) as
      | {
          id: string;
          social_account_id: string;
          agent_id: string | null;
          post_agent_id: string | null;
          post_api_key_id: string | null;
          status: string;
        }
      | undefined;

    if (!existing) {
      res.status(404).json({ error: 'Job tertunda tidak ditemukan atau sudah berjalan.' });
      return;
    }
    if (!isJobAuthorizedForRequest(req, existing)) {
      res.status(403).json({
        error: 'AI Agent tidak diizinkan membatalkan job milik AI Agent atau akun lain.',
        code: 'CROSS_AGENT_CANCEL_FORBIDDEN',
      });
      return;
    }

    const ts = nowIso();
    const result = db
      .prepare(
        `UPDATE publish_jobs
         SET status = 'Cancelled',
             processing_stage = 'Cancelled',
             next_retry_at = NULL,
             next_check_at = NULL,
             locked_at = NULL,
             locked_by = NULL,
             worker_lock_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND workspace_id = ? AND status IN ('Draft', 'Queued', 'Scheduled', 'Retry Scheduled')`
      )
      .run(ts, req.params.id, workspaceId);

    if (result.changes === 0) {
      res.status(404).json({ error: 'Job tertunda tidak ditemukan atau sudah berjalan.' });
      return;
    }
    await syncPublishJobRowAuthoritative(req.params.id);
    res.json({ ok: true, status: 'Cancelled' });
  });

  router.get('/content', requireApiKey('jobs:read'), (req: AuthedApiRequest, res) => {
    const wsId = req.apiKey!.workspace_id;
    const pagination = parsePaginationParams(req.query, 15, 100);
    const params: Array<string | number | null> = [wsId];
    let scopeClause = '';
    if (req.agent) {
      scopeClause = 'AND p.agent_id = ?';
      params.push(req.agent.id);
    } else if (!req.isLegacyUnscoped) {
      scopeClause = 'AND p.api_key_id = ?';
      params.push(req.apiKey!.id);
    }
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM posts p WHERE p.workspace_id = ? ${scopeClause}`)
      .get(...params) as { cnt: number };

    const rawPosts = db
      .prepare(
        `SELECT p.id, p.title, p.universal_caption, p.agent_id, ag.name AS agent_name,
                p.media_asset_id, p.schedule_mode, p.scheduled_at, p.created_at
         FROM posts p
         LEFT JOIN ai_agents ag ON ag.id = p.agent_id
         WHERE p.workspace_id = ? ${scopeClause}
         ORDER BY p.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, pagination.limit, pagination.offset) as Array<Record<string, unknown>>;

    const posts = rawPosts.map((p) => ({
      id: String(p.id),
      title: truncatePreview(p.title || '', 120),
      universal_caption: truncatePreview(p.universal_caption, 100),
      agent_id: (p.agent_id as string) ?? null,
      agent_name: (p.agent_name as string) ?? null,
      media_asset_id: (p.media_asset_id as string) ?? null,
      schedule_mode: String(p.schedule_mode || 'draft'),
      scheduled_at: normalizeUtcIso(p.scheduled_at),
      created_at: String(p.created_at),
    }));
    setCacheDiagnosticsHeaders(res, {
      limit: pagination.limit,
      count: posts.length,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        content: posts,
        pagination: buildPaginationMeta(Number(totalRow?.cnt || 0), pagination),
      },
      15
    );
  });

  router.get('/history', requireApiKey('history:read'), (req: AuthedApiRequest, res) => {
    const wsId = req.apiKey!.workspace_id;
    const pagination = parsePaginationParams(req.query, 15, 100);
    const params: Array<string | number | null> = [wsId];
    let scopeClause = '';
    if (req.agent) {
      scopeClause = 'AND COALESCE(j.agent_id, p.agent_id) = ?';
      params.push(req.agent.id);
    } else if (!req.isLegacyUnscoped) {
      const allowedIds = req.allowedAccountIds || [];
      if (allowedIds.length === 0) {
        res.json({ history: [], pagination: buildPaginationMeta(0, pagination) });
        return;
      }
      scopeClause = `AND j.social_account_id IN (${allowedIds.map(() => '?').join(',')})`;
      params.push(...allowedIds);
    }

    const totalRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         WHERE j.workspace_id = ? AND j.status IN ('Published', 'Failed', 'Cancelled', 'Action Required') ${scopeClause}`
      )
      .get(...params) as { cnt: number };

    const rawRows = db
      .prepare(
        `SELECT j.id, p.title, p.universal_caption, COALESCE(j.agent_id, p.agent_id) AS agent_id,
                ag.name AS agent_name, j.platform, j.social_account_id,
                sa.display_name AS account_name, j.status, j.published_url,
                j.error_message, j.completed_at, j.created_at
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         LEFT JOIN ai_agents ag ON ag.id = COALESCE(j.agent_id, p.agent_id)
         WHERE j.workspace_id = ? AND j.status IN ('Published', 'Failed', 'Cancelled', 'Action Required') ${scopeClause}
         ORDER BY COALESCE(j.completed_at, j.updated_at) DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, pagination.limit, pagination.offset) as Array<Record<string, unknown>>;

    const rows = rawRows.map((r) => ({
      id: String(r.id),
      title: truncatePreview(r.title || '', 120),
      universal_caption: truncatePreview(r.universal_caption, 100),
      agent_id: (r.agent_id as string) ?? null,
      agent_name: (r.agent_name as string) ?? null,
      platform: String(r.platform || ''),
      social_account_id: String(r.social_account_id || ''),
      account_name: (r.account_name as string) ?? null,
      status: String(r.status || ''),
      published_url: (r.published_url as string) ?? null,
      error_message: r.error_message ? truncatePreview(r.error_message, 140) : null,
      completed_at: normalizeUtcIso(r.completed_at),
      created_at: String(r.created_at),
    }));
    setCacheDiagnosticsHeaders(res, {
      limit: pagination.limit,
      count: rows.length,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        history: rows,
        pagination: buildPaginationMeta(Number(totalRow?.cnt || 0), pagination),
      },
      15
    );
  });

  // =========================================================================
  // PHASE 3: PERSISTENT AGENT TASK QUEUE & TELEGRAM ROUTER CONNECTOR API
  // Strictly isolated per authenticated req.agent (zero cross-agent access)
  // =========================================================================

  const requireBoundAgent = (req: AuthedApiRequest, res: Response): AiAgentRecord | null => {
    if (!req.agent) {
      res.status(403).json({
        error: 'Endpoint tugas agen memerlukan API Key yang terikat pada AI Agent terdaftar.',
        code: 'AGENT_BINDING_REQUIRED',
      });
      return null;
    }
    return req.agent;
  };

  router.get('/tasks', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const wsId = req.apiKey!.workspace_id;
    const status = typeof req.query.status === 'string' ? req.query.status.trim() : undefined;
    const sinceIso = parseSinceParam(req.query);
    const pagination = parsePaginationParams(req.query, 15, 100);
    try {
      const allTasks = await listAgentTasksAsync({
        workspaceId: wsId,
        agentId: agent.id,
        status,
        since: sinceIso,
        skipSessions: true,
        limit: Math.min(100, pagination.offset + pagination.limit),
      });
      const slice = allTasks.slice(pagination.offset, pagination.offset + pagination.limit).map((t) => ({
        id: t.id,
        status: t.status,
        task_type: t.task_type,
        instruction: truncatePreview(t.instruction, 80),
        has_attachments: t.attachments.length > 0,
        error_code: t.error_code ?? null,
        created_at: t.created_at,
        updated_at: t.updated_at,
        completed_at: t.completed_at,
      }));
      const syncCursor = slice.reduce<string | null>(
        (max, t) => (t.updated_at && (!max || t.updated_at > max) ? t.updated_at : max),
        sinceIso
      );
      setCacheDiagnosticsHeaders(res, {
        cacheKey: `refresh_agent_tasks:${wsId}:${agent.id}`,
        limit: pagination.limit,
        count: slice.length,
        since: sinceIso,
      });
      sendJsonWithEtag(
        req,
        res,
        {
          agentId: agent.id,
          tasks: slice,
          pagination: buildPaginationMeta(allTasks.length, pagination),
          syncCursor,
        },
        10
      );
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Gagal memuat antrean tugas agen dari Supabase.',
        code: 'TASK_QUEUE_UNAVAILABLE',
      });
    }
  });

  router.post('/tasks/claim', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      workerId: z.string().max(120).optional(),
      worker_id: z.string().max(120).optional(),
      leaseSeconds: z.number().int().min(30).max(3600).optional(),
      lease_seconds: z.number().int().min(30).max(3600).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload klaim tugas tidak valid.', details: parsed.error.flatten() });
      return;
    }
    const routerCfg = getTelegramRouterConfigRow(req.apiKey!.workspace_id);
    const leaseSeconds =
      parsed.data.leaseSeconds ?? parsed.data.lease_seconds ?? routerCfg?.task_lease_seconds ?? 300;
    const resolvedWorkerId =
      parsed.data.workerId?.trim() || parsed.data.worker_id?.trim() || `${agent.slug}-worker`;
    try {
      const task = await claimNextAgentTask({
        workspaceId: req.apiKey!.workspace_id,
        agentId: agent.id,
        workerId: resolvedWorkerId,
        leaseSeconds,
      });
      res.json({
        claimed: Boolean(task),
        agentId: agent.id,
        leaseToken: task?.lease_token ?? null,
        leaseVersion: task?.lease_version ?? null,
        task,
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : 'Gagal mengklaim tugas agen dari Supabase.',
        code: 'TASK_CLAIM_FAILED',
      });
    }
  });

  router.get('/tasks/:id', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const task = await getAgentTaskForAgent(req.apiKey!.workspace_id, agent.id, req.params.id);
    if (!task) {
      res.status(404).json({
        error: 'Tugas tidak ditemukan atau bukan milik agen ini.',
        code: 'TASK_NOT_FOUND_OR_FORBIDDEN',
      });
      return;
    }
    res.json({
      task,
      cancelled: task.status === 'cancelled',
      cancellationReason: task.status === 'cancelled' ? task.error_message : null,
    });
  });

  const extractLeaseCaller = (
    req: AuthedApiRequest,
    body?: { leaseToken?: string; lease_token?: string; workerId?: string; worker_id?: string }
  ) => {
    const headerToken =
      typeof req.headers['x-task-lease-token'] === 'string' ? req.headers['x-task-lease-token'].trim() : undefined;
    const bodyToken = body?.leaseToken?.trim() || body?.lease_token?.trim() || undefined;
    const bodyWorkerId = body?.workerId?.trim() || body?.worker_id?.trim() || undefined;
    return {
      leaseToken: bodyToken || headerToken || undefined,
      workerId: bodyWorkerId,
    };
  };

  router.post('/tasks/:id/progress', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      progressPct: z.number().min(0).max(100),
      progressMessage: z.string().min(1).max(1000),
      leaseSeconds: z.number().int().min(30).max(3600).optional(),
      lease_seconds: z.number().int().min(30).max(3600).optional(),
      leaseToken: z.string().max(120).optional(),
      lease_token: z.string().max(120).optional(),
      workerId: z.string().max(120).optional(),
      worker_id: z.string().max(120).optional(),
      notifyTelegram: z.boolean().optional().default(true),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload progres tugas tidak valid.', details: parsed.error.flatten() });
      return;
    }
    const caller = extractLeaseCaller(req, parsed.data);
    const result = await updateAgentTaskProgress({
      workspaceId: req.apiKey!.workspace_id,
      agentId: agent.id,
      taskId: req.params.id,
      progressPct: parsed.data.progressPct,
      progressMessage: parsed.data.progressMessage,
      leaseSeconds: parsed.data.leaseSeconds ?? parsed.data.lease_seconds,
      leaseToken: caller.leaseToken,
      workerId: caller.workerId,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    if (parsed.data.notifyTelegram) {
      await deliverAgentProgressToTelegram({
        workspaceId: req.apiKey!.workspace_id,
        agent,
        task: result.task,
        progressPct: result.task.progress_pct,
        progressMessage: result.task.progress_message || parsed.data.progressMessage,
      });
    }
    res.json({
      ok: true,
      leaseToken: result.task.lease_token,
      leaseVersion: result.task.lease_version,
      task: result.task,
    });
  });

  router.post('/tasks/:id/lease', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      leaseSeconds: z.number().int().min(30).max(3600).optional(),
      lease_seconds: z.number().int().min(30).max(3600).optional(),
      leaseToken: z.string().max(120).optional(),
      lease_token: z.string().max(120).optional(),
      workerId: z.string().max(120).optional(),
      worker_id: z.string().max(120).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'leaseSeconds harus antara 30 dan 3600 detik.' });
      return;
    }
    const caller = extractLeaseCaller(req, parsed.data);
    const result = await renewAgentTaskLease({
      workspaceId: req.apiKey!.workspace_id,
      agentId: agent.id,
      taskId: req.params.id,
      leaseSeconds: parsed.data.leaseSeconds ?? parsed.data.lease_seconds ?? 300,
      leaseToken: caller.leaseToken,
      workerId: caller.workerId,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    res.json({
      ok: true,
      leaseExpiresAt: result.task.lease_expires_at,
      leaseToken: result.task.lease_token,
      lease_token: result.task.lease_token,
      leaseVersion: result.task.lease_version,
      lease_version: result.task.lease_version,
      task: result.task,
    });
  });

  router.post('/tasks/:id/request-input', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      question: z.string().min(1).max(3500),
      leaseToken: z.string().max(120).optional(),
      lease_token: z.string().max(120).optional(),
      workerId: z.string().max(120).optional(),
      worker_id: z.string().max(120).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Pertanyaan untuk pengguna wajib diisi.' });
      return;
    }
    const caller = extractLeaseCaller(req, parsed.data);
    const result = await requestAgentTaskInput({
      workspaceId: req.apiKey!.workspace_id,
      agentId: agent.id,
      taskId: req.params.id,
      question: parsed.data.question,
      leaseToken: caller.leaseToken,
      workerId: caller.workerId,
      metadata: parsed.data.metadata,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    await deliverAgentInputRequestToTelegram({
      workspaceId: req.apiKey!.workspace_id,
      agent,
      task: result.task,
      question: parsed.data.question,
    });
    res.json({ ok: true, task: result.task });
  });

  router.post('/tasks/:id/complete', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      resultText: z.string().min(1).max(12000),
      resultPayload: z.record(z.string(), z.unknown()).optional().default({}),
      usageMetrics: z.record(z.string(), z.unknown()).optional(),
      usage_metrics: z.record(z.string(), z.unknown()).optional(),
      leaseToken: z.string().max(120).optional(),
      lease_token: z.string().max(120).optional(),
      workerId: z.string().max(120).optional(),
      worker_id: z.string().max(120).optional(),
      notifyTelegram: z.boolean().optional().default(true),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'resultText wajib diisi saat menyelesaikan tugas.' });
      return;
    }
    const wsId = req.apiKey!.workspace_id;
    const caller = extractLeaseCaller(req, parsed.data);
    const result = await completeAgentTask({
      workspaceId: wsId,
      agentId: agent.id,
      taskId: req.params.id,
      resultText: parsed.data.resultText,
      resultPayload: parsed.data.resultPayload,
      usageMetrics: parsed.data.usageMetrics ?? parsed.data.usage_metrics ?? null,
      leaseToken: caller.leaseToken,
      workerId: caller.workerId,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }

    // Phase 4: Automatically link completed task media into Content Production Pipeline (strictly post-lease verification)
    const rp = parsed.data.resultPayload || {};
    const mediaAssetIdRaw =
      typeof rp.mediaAssetId === 'string'
        ? rp.mediaAssetId
        : typeof rp.media_asset_id === 'string'
          ? rp.media_asset_id
          : null;
    let linkedProduction: Awaited<ReturnType<typeof linkCompletedTaskToContentProduction>> = null;
    if (mediaAssetIdRaw && !result.alreadyCompleted) {
      try {
        linkedProduction = await linkCompletedTaskToContentProduction({
          workspaceId: wsId,
          agentId: agent.id,
          task: result.task,
          mediaAssetId: mediaAssetIdRaw,
          title: typeof rp.title === 'string' ? rp.title : undefined,
          caption: typeof rp.caption === 'string' ? rp.caption : undefined,
          hashtags: typeof rp.hashtags === 'string' ? rp.hashtags : undefined,
          platformCaptions:
            rp.platformCaptions && typeof rp.platformCaptions === 'object'
              ? (rp.platformCaptions as Record<string, string>)
              : undefined,
          projectId: typeof rp.projectId === 'string' ? rp.projectId : undefined,
          batchId: typeof rp.batchId === 'string' ? rp.batchId : undefined,
          contentItemId: typeof rp.contentItemId === 'string' ? rp.contentItemId : undefined,
          changeSummary: typeof rp.changeSummary === 'string' ? rp.changeSummary : undefined,
          productionMetadata:
            rp.productionMetadata && typeof rp.productionMetadata === 'object'
              ? (rp.productionMetadata as Record<string, unknown>)
              : undefined,
        });
      } catch {
        linkedProduction = null;
      }
    }

    if (parsed.data.notifyTelegram && !result.alreadyCompleted) {
      const flags = getPhase4FeatureFlags(wsId);
      let sentInteractiveCard = false;
      if (linkedProduction && flags.interactiveContentCards && result.task.telegram_chat_id) {
        try {
          const cardRes = await sendInteractiveContentCard({
            workspaceId: wsId,
            contentItemId: linkedProduction.contentItem.id,
            chatId: result.task.telegram_chat_id,
            replyToMessageId: result.task.telegram_message_id ?? null,
          });
          sentInteractiveCard = Boolean(cardRes.ok);
        } catch {
          sentInteractiveCard = false;
        }
      }
      if (!sentInteractiveCard) {
        await deliverAgentResultToTelegram({
          workspaceId: wsId,
          agent,
          task: result.task,
          resultText: parsed.data.resultText,
          resultPayload: parsed.data.resultPayload,
        });
      }
    }

    res.json({
      ok: true,
      task: result.task,
      contentItem: linkedProduction?.contentItem ?? null,
      mediaVersion: linkedProduction?.version ?? null,
      idempotentReplay: Boolean(result.alreadyCompleted),
    });
  });

  router.post('/tasks/:id/fail', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      errorCode: z.string().max(120).optional(),
      errorMessage: z.string().min(1).max(2000),
      retryable: z.boolean().optional().default(false),
      leaseToken: z.string().max(120).optional(),
      lease_token: z.string().max(120).optional(),
      workerId: z.string().max(120).optional(),
      worker_id: z.string().max(120).optional(),
      notifyTelegram: z.boolean().optional().default(true),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'errorMessage wajib diisi saat melaporkan kegagalan tugas.' });
      return;
    }
    const caller = extractLeaseCaller(req, parsed.data);
    const result = await failAgentTask({
      workspaceId: req.apiKey!.workspace_id,
      agentId: agent.id,
      taskId: req.params.id,
      errorCode: parsed.data.errorCode,
      errorMessage: parsed.data.errorMessage,
      retryable: parsed.data.retryable,
      leaseToken: caller.leaseToken,
      workerId: caller.workerId,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error, code: result.code });
      return;
    }
    if (parsed.data.notifyTelegram) {
      await deliverAgentErrorToTelegram({
        workspaceId: req.apiKey!.workspace_id,
        agent,
        task: result.task,
        errorMessage: parsed.data.errorMessage,
        requeued: result.requeued,
      });
    }
    res.json({ ok: true, requeued: result.requeued, task: result.task });
  });

  const approvalBodySchema = z.object({
    mediaAssetId: z.string().uuid(),
    caption: z.string().max(5000).optional().default(''),
    hashtags: hashtagsSchema,
    accountIds: z.array(z.string().uuid()).optional().default([]),
    accountGroupIds: z.array(z.string().uuid()).optional().default([]),
    scheduleMode: z.enum(['now', 'scheduled']).optional().default('now'),
    scheduledAt: z.string().datetime({ offset: true }).nullable().optional(),
    privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional().default('public'),
    telegramChatId: z.string().max(64).optional(),
    leaseToken: z.string().max(120).optional(),
    lease_token: z.string().max(120).optional(),
    workerId: z.string().max(120).optional(),
    worker_id: z.string().max(120).optional(),
  });

  const handleCreateApproval = async (
    req: AuthedApiRequest,
    res: Response,
    task: Awaited<ReturnType<typeof getAgentTaskForAgent>>
  ) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const parsed = approvalBodySchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload persetujuan publikasi tidak valid.', details: parsed.error.flatten() });
      return;
    }
    if (task) {
      const caller = extractLeaseCaller(req, parsed.data);
      const leaseCheck = verifyTaskLeaseOwnership(task, caller);
      if (!leaseCheck.ok) {
        res.status(leaseCheck.status).json({ error: leaseCheck.error, code: leaseCheck.code });
        return;
      }
    }

    await ensureWorkspaceBaselineHydrated(req.apiKey!.workspace_id).catch(() => undefined);
    await refreshTelegramRouterFromSupabase(req.apiKey!.workspace_id).catch(() => undefined);

    const routerCfg = getTelegramRouterConfigRow(req.apiKey!.workspace_id);
    const tgCfg = db
      .prepare(`SELECT chat_id FROM telegram_configs WHERE workspace_id = ?`)
      .get(req.apiKey!.workspace_id) as { chat_id: string | null } | undefined;
    const targetChatId = parsed.data.telegramChatId || task?.telegram_chat_id || tgCfg?.chat_id;
    if (!targetChatId) {
      res.status(400).json({
        error: 'Chat ID Telegram tujuan tidak tersedia untuk mengirim kartu persetujuan.',
        code: 'TELEGRAM_CHAT_REQUIRED',
      });
      return;
    }

    const created = await createTelegramPublishingApproval({
      workspaceId: req.apiKey!.workspace_id,
      agentId: agent.id,
      taskId: task?.id ?? null,
      mediaAssetId: parsed.data.mediaAssetId,
      telegramChatId: targetChatId,
      telegramUserId: task?.telegram_user_id ?? null,
      caption: parsed.data.caption,
      hashtags: normalizeHashtags(parsed.data.hashtags),
      accountIds: parsed.data.accountIds,
      accountGroupIds: parsed.data.accountGroupIds,
      scheduleMode: parsed.data.scheduleMode,
      scheduledAt: parsed.data.scheduledAt ?? null,
      privacyStatus: parsed.data.privacyStatus,
      ttlMinutes: routerCfg?.approval_ttl_minutes ?? 60,
    });

    if (!created.ok) {
      res.status(created.status).json({ error: created.error, code: created.code });
      return;
    }

    await deliverPublishingApprovalToTelegram({
      workspaceId: req.apiKey!.workspace_id,
      agent,
      approval: created.approval,
      mediaFilename: created.media.original_filename,
      accounts: created.accounts,
    });

    res.status(201).json({
      ok: true,
      approval: created.approval,
      accounts: created.accounts,
    });
  };

  router.post('/tasks/:id/approval', requireApiKey('publish:write'), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const task = await getAgentTaskForAgent(req.apiKey!.workspace_id, agent.id, req.params.id);
    if (!task) {
      res.status(404).json({
        error: 'Tugas tidak ditemukan atau bukan milik agen ini.',
        code: 'TASK_NOT_FOUND_OR_FORBIDDEN',
      });
      return;
    }
    await handleCreateApproval(req, res, task);
  });

  router.post('/approvals', requireApiKey('publish:write'), async (req: AuthedApiRequest, res) => {
    await handleCreateApproval(req, res, null);
  });

  // Secure Telegram Attachment Retrieval (NEVER exposes Bot Token; enforces agent task ownership & MIME/size limits)
  router.get('/tasks/:id/attachments', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const baseUrl = (getTrustedProductionUrl(req.apiKey!.workspace_id) || getPreviewOrigin(req)).replace(/\/+$/, '');
    const out = await listTaskAttachmentsForAgent({
      workspaceId: req.apiKey!.workspace_id,
      agentId: agent.id,
      taskId: req.params.id,
      apiBaseUrl: `${baseUrl}/api/v1`,
    });
    if (!out.ok) {
      res.status(out.status).json({ error: out.error, code: out.code });
      return;
    }
    res.json({ taskId: req.params.id, attachments: out.attachments });
  });

  router.get('/tasks/:id/attachments/:index', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const indexNum = Number(req.params.index);
    const baseUrl = (getTrustedProductionUrl(req.apiKey!.workspace_id) || getPreviewOrigin(req)).replace(/\/+$/, '');
    const out = await retrieveTaskTelegramAttachment({
      workspaceId: req.apiKey!.workspace_id,
      agentId: agent.id,
      taskId: req.params.id,
      attachmentIndex: indexNum,
      baseUrl,
    });
    if (!out.ok) {
      res.status(out.status).json({ error: out.error, code: out.code });
      return;
    }

    const wantDirectDownload = req.query.download === '1' || req.query.download === 'true';
    if (wantDirectDownload) {
      if (out.attachment.storageProvider === 'r2' || out.attachment.fileSizeBytes > VERCEL_MAX_DIRECT_STREAM_BYTES) {
        res.redirect(302, out.attachment.downloadUrl);
        return;
      }
      const localPath = resolveSafeLocalPath(out.attachment.objectKey);
      if (fs.existsSync(localPath)) {
        res.setHeader('Content-Type', out.attachment.mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${out.attachment.filename}"`);
        res.setHeader('Cache-Control', 'private, max-age=300');
        fs.createReadStream(localPath).pipe(res);
        return;
      }
    }

    res.json({ ok: true, attachment: out.attachment });
  });

  // =========================================================================
  // PHASE 4: AGENT CONTENT PRODUCTION API (STRICT AGENT ISOLATION)
  // =========================================================================

  router.get('/projects', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const wsId = req.apiKey!.workspace_id;
    const pagination = parsePaginationParams(req.query, 15, 100);
    const allProjects = await listContentProjects(wsId, {
      agentId: agent.id,
      strictAgentIsolation: true,
    });
    const paged = allProjects
      .slice(pagination.offset, pagination.offset + pagination.limit)
      .map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        description: truncatePreview(p.description, 100),
        agent_id: p.agent_id,
        agent_name: p.agent_name,
        status: p.status,
        is_auto_project: p.is_auto_project,
        workspace_type: p.workspace_type,
        stats: p.stats,
        created_at: p.created_at,
        updated_at: p.updated_at,
      }));
    setCacheDiagnosticsHeaders(res, {
      cachePrefix: `phase4_hydrate:${wsId}:`,
      limit: pagination.limit,
      count: paged.length,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        projects: paged,
        pagination: buildPaginationMeta(allProjects.length, pagination),
      },
      20
    );
  });

  router.post('/projects', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      name: z.string().min(1).max(160),
      description: z.string().max(2000).optional(),
      defaultHashtags: z.string().max(1000).optional(),
      workspaceType: z.string().max(64).optional(),
      productionMetadata: z.record(z.string(), z.unknown()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload proyek agen tidak valid.' });
      return;
    }
    const created = await createContentProject({
      workspaceId: req.apiKey!.workspace_id,
      name: parsed.data.name,
      description: parsed.data.description,
      agentId: agent.id,
      defaultHashtags: parsed.data.defaultHashtags,
      workspaceType: parsed.data.workspaceType,
      productionMetadata: parsed.data.productionMetadata,
    });
    if (!created.ok) {
      res.status(created.status).json({ error: created.error });
      return;
    }
    res.status(201).json({ ok: true, project: created.project });
  });

  router.post('/projects/auto', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const project = await ensureAutoProjectForAgent(req.apiKey!.workspace_id, agent.id);
    if (!project) {
      res.status(500).json({ error: 'Gagal menyiapkan Auto Project untuk AI Agent.' });
      return;
    }
    res.json({ ok: true, project });
  });

  router.get('/content-items', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const wsId = req.apiKey!.workspace_id;
    const sinceIso = parseSinceParam(req.query);
    const pagination = parsePaginationParams(req.query, 15, 100);
    const rawAllItems = await listContentItems(wsId, {
      agentId: agent.id,
      strictAgentIsolation: true,
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      batchId: typeof req.query.batchId === 'string' ? req.query.batchId : undefined,
      stage: typeof req.query.stage === 'string' ? req.query.stage : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
    });
    const allItems = sinceIso
      ? rawAllItems.filter((it) => String(it.updated_at || it.created_at || '') > sinceIso)
      : rawAllItems;
    const items = allItems
      .slice(pagination.offset, pagination.offset + pagination.limit)
      .map((it) => ({
        id: it.id,
        title: truncatePreview(it.title, 120),
        caption: truncatePreview(it.caption, 100),
        pipeline_stage: it.pipeline_stage,
        review_status: it.review_status,
        project_id: it.project_id,
        project_name: it.project_name,
        batch_id: it.batch_id,
        agent_id: it.agent_id,
        agent_name: it.agent_name,
        current_version_number: it.current_version_number,
        media_deleted: it.media_deleted,
        publish_status: it.publish_summary.status,
        published_count: it.publish_summary.publishedCount,
        failed_count: it.publish_summary.failedCount,
        scheduled_at: it.scheduled_at,
        updated_at: it.updated_at,
        created_at: it.created_at,
      }));
    const syncCursor = items.reduce<string | null>(
      (max, it) => (it.updated_at && (!max || it.updated_at > max) ? it.updated_at : max),
      sinceIso
    );
    setCacheDiagnosticsHeaders(res, {
      cachePrefix: `phase4_hydrate:${wsId}:`,
      limit: pagination.limit,
      count: items.length,
      since: sinceIso,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        items,
        pagination: buildPaginationMeta(allItems.length, pagination),
        syncCursor,
      },
      15
    );
  });

  router.post('/content-items', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      title: z.string().min(1).max(200),
      projectId: z.string().uuid().nullable().optional(),
      batchId: z.string().uuid().nullable().optional(),
      sourceTaskId: z.string().uuid().nullable().optional(),
      mediaAssetId: z.string().uuid().nullable().optional(),
      caption: z.string().max(5000).optional(),
      hashtags: z.string().max(1500).optional(),
      platformCaptions: z.record(z.string(), z.string()).optional(),
      targetAccountIds: z.array(z.string().uuid()).optional(),
      privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional(),
      pipelineStage: z.enum(PIPELINE_STAGES).optional(),
      productionMetadata: z.record(z.string(), z.unknown()).optional(),
      changeSummary: z.string().max(500).optional(),
      idempotencyKey: z.string().max(160).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload item konten agen tidak valid.' });
      return;
    }
    const created = await createContentItem({
      workspaceId: req.apiKey!.workspace_id,
      ...parsed.data,
      agentId: agent.id,
      createdByType: 'agent',
      createdById: agent.id,
      strictAgentIsolation: true,
    });
    if (!created.ok) {
      res.status(created.status).json({ error: created.error, code: created.code });
      return;
    }
    res.status(201).json({ ok: true, item: created.item });
  });

  router.get('/content-items/:id', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const detail = await getContentItemDetail(req.apiKey!.workspace_id, req.params.id, {
      strictAgentId: agent.id,
    });
    if (!detail) {
      res.status(404).json({ error: 'Item konten tidak ditemukan atau bukan milik agen ini.' });
      return;
    }
    res.json(detail);
  });

  router.patch('/content-items/:id', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      title: z.string().min(1).max(200).optional(),
      caption: z.string().max(5000).optional(),
      hashtags: z.string().max(1500).optional(),
      platformCaptions: z.record(z.string(), z.string()).optional(),
      projectId: z.string().uuid().nullable().optional(),
      batchId: z.string().uuid().nullable().optional(),
      pipelineStage: z.enum(PIPELINE_STAGES).optional(),
      productionMetadata: z.record(z.string(), z.unknown()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload pembaruan konten tidak valid.' });
      return;
    }
    const updated = await updateContentItem({
      workspaceId: req.apiKey!.workspace_id,
      contentItemId: req.params.id,
      actor: 'agent',
      strictAgentId: agent.id,
      ...parsed.data,
    });
    if (!updated.ok) {
      res.status(updated.status).json({ error: updated.error, code: updated.code });
      return;
    }
    res.json({ ok: true, item: updated.item, supersededApprovals: updated.supersededApprovals });
  });

  router.post('/content-items/:id/versions', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const detail = await getContentItemDetail(req.apiKey!.workspace_id, req.params.id, {
      strictAgentId: agent.id,
    });
    if (!detail) {
      res.status(404).json({ error: 'Item konten tidak ditemukan atau bukan milik agen ini.' });
      return;
    }
    const schema = z.object({
      mediaAssetId: z.string().uuid(),
      changeSummary: z.string().max(500).optional(),
      sourceTaskId: z.string().uuid().nullable().optional(),
      revisionId: z.string().uuid().nullable().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'mediaAssetId wajib valid.' });
      return;
    }
    const out = await registerMediaVersion({
      workspaceId: req.apiKey!.workspace_id,
      contentItemId: req.params.id,
      mediaAssetId: parsed.data.mediaAssetId,
      changeSummary: parsed.data.changeSummary,
      sourceTaskId: parsed.data.sourceTaskId ?? null,
      revisionId: parsed.data.revisionId ?? null,
      createdByType: 'agent',
      createdById: agent.id,
      metadata: parsed.data.metadata,
    });
    if (!out.ok) {
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.status(201).json({ ok: true, version: out.version, supersededApprovals: out.supersededApprovals });
  });

  router.get('/batches', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const wsId = req.apiKey!.workspace_id;
    const pagination = parsePaginationParams(req.query, 15, 100);
    const allBatches = await listContentBatches(wsId, {
      agentId: agent.id,
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
    });
    const batches = allBatches
      .slice(pagination.offset, pagination.offset + pagination.limit)
      .map((b) => ({
        id: b.id,
        name: b.name,
        description: truncatePreview(b.description, 100),
        status: b.status,
        project_id: b.project_id,
        project_name: b.project_name,
        agent_id: b.agent_id,
        agent_name: b.agent_name,
        schedule_mode: b.schedule_mode,
        schedule_start_at: b.schedule_start_at,
        interval_minutes: b.interval_minutes,
        stats: b.stats,
        created_at: b.created_at,
        updated_at: b.updated_at,
      }));
    setCacheDiagnosticsHeaders(res, {
      cachePrefix: `phase4_hydrate:${wsId}:`,
      limit: pagination.limit,
      count: batches.length,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        batches,
        pagination: buildPaginationMeta(allBatches.length, pagination),
      },
      15
    );
  });

  router.post('/batches', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const schema = z.object({
      name: z.string().min(1).max(160),
      description: z.string().max(1500).optional(),
      projectId: z.string().uuid().nullable().optional(),
      intervalMinutes: z.number().int().min(5).max(10080).optional(),
      contentItemIds: z.array(z.string().uuid()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload batch agen tidak valid.' });
      return;
    }
    const out = await createContentBatch({
      workspaceId: req.apiKey!.workspace_id,
      name: parsed.data.name,
      description: parsed.data.description,
      projectId: parsed.data.projectId ?? null,
      agentId: agent.id,
      intervalMinutes: parsed.data.intervalMinutes,
      contentItemIds: parsed.data.contentItemIds,
    });
    if (!out.ok) {
      res.status(out.status).json({ error: out.error });
      return;
    }
    res.status(201).json({ ok: true, batch: out.batch });
  });

  router.post('/batches/:id/items', requireApiKey(), async (req: AuthedApiRequest, res) => {
    const agent = requireBoundAgent(req, res);
    if (!agent) return;
    const batchRow = db
      .prepare(`SELECT id FROM content_batches WHERE workspace_id = ? AND id = ? AND agent_id = ? LIMIT 1`)
      .get(req.apiKey!.workspace_id, req.params.id, agent.id) as { id: string } | undefined;
    if (!batchRow) {
      res.status(404).json({ error: 'Batch tidak ditemukan atau bukan milik agen ini.' });
      return;
    }
    const schema = z.object({ contentItemIds: z.array(z.string().uuid()).min(1) });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'contentItemIds wajib berisi minimal satu item.' });
      return;
    }
    // Filter to items strictly owned by this agent
    const ownItems = await listContentItems(req.apiKey!.workspace_id, {
      agentId: agent.id,
      strictAgentIsolation: true,
      skipHydrate: true,
    });
    const ownSet = new Set(ownItems.map((i) => i.id));
    const allowedIds = parsed.data.contentItemIds.filter((id) => ownSet.has(id));
    if (allowedIds.length === 0) {
      res.status(403).json({ error: 'Tidak ada item konten milik agen ini dalam daftar.' });
      return;
    }
    const assignedCount = await assignItemsToBatch(req.apiKey!.workspace_id, req.params.id, allowedIds);
    res.json({ ok: true, assignedCount });
  });

  return router;
}
