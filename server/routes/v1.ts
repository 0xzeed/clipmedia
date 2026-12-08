import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { db, getTrustedProductionUrl, IS_SERVERLESS, newId, nowIso } from '../db.ts';
import { sha256Hex } from '../crypto.ts';
import { getInfraStatus, getPreviewOrigin } from '../config.ts';
import { createPresignedUpload, resolveSafeLocalPath, verifyStoredObject } from '../storage.ts';
import { validateExternalUrl } from '../ssrf.ts';
import { dispatchWebhookEvent } from '../webhooks.ts';
import { processPendingQueue } from '../queue.ts';
import {
  flushPendingSync,
  hydrateFromSupabase,
  recordApiActivityLogInSupabase,
  scheduleBackgroundSync,
  syncAfterWrite,
  touchApiKeyLastUsedInSupabase,
  verifyApiKeyFromSupabase,
} from '../sync.ts';
import { notifyTelegramPublishingScheduled, notifyTelegramVideoReceived } from '../telegram.ts';
import {
  isAccountQueueEligible,
  resolveEffectiveAccountStatus,
  resolveEffectiveIntegrationStatus,
  syncAuthoritativeOAuthStateFromSupabase,
} from '../tokenManager.ts';

interface ApiKeyRow {
  id: string;
  workspace_id: string;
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
  apiPermissions?: string[];
  allowedGroupIds?: string[];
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
  errorMessage?: string
): void {
  const entry = {
    id: newId(),
    workspace_id: workspaceId,
    api_key_id: apiKey?.id || null,
    api_key_name: apiKey?.name || null,
    api_key_prefix: apiKey?.key_prefix || null,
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
        id, workspace_id, api_key_id, api_key_name, api_key_prefix, method, path,
        status_code, ip_address, duration_ms, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      entry.id,
      entry.workspace_id,
      entry.api_key_id,
      entry.api_key_name,
      entry.api_key_prefix,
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
  void recordApiActivityLogInSupabase(entry);
}

function requireApiKey(permission?: string) {
  return async (req: AuthedApiRequest, res: Response, next: NextFunction): Promise<void> => {
    const startedAt = Date.now();
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'Header Authorization Bearer API key wajib disertakan.' });
      return;
    }

    const token = authHeader.slice(7).trim();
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

    const perms = JSON.parse(keyRow.permissions_json || '[]') as string[];
    const allowedGroups = JSON.parse(keyRow.allowed_group_ids_json || '[]') as string[];

    if (permission && !perms.includes(permission) && !perms.includes('*')) {
      logApiActivity(keyRow.workspace_id, keyRow, req, 403, startedAt, `Izin ${permission} tidak dimiliki`);
      res.status(403).json({ error: `API key tidak memiliki izin '${permission}'.` });
      return;
    }

    const usedAt = nowIso();
    db.prepare(`UPDATE api_keys SET last_used_at = ? WHERE id = ?`).run(usedAt, keyRow.id);
    if (IS_SERVERLESS) {
      await touchApiKeyLastUsedInSupabase(keyRow.id, usedAt).catch(() => undefined);
    } else {
      void touchApiKeyLastUsedInSupabase(keyRow.id, usedAt);
    }

    // On cold serverless containers, hydrate workspace data if not yet loaded locally
    if (getInfraStatus().supabaseConfigured) {
      const wsExistsLocally = db
        .prepare(`SELECT id FROM workspaces WHERE id = ? LIMIT 1`)
        .get(keyRow.workspace_id);
      if (!wsExistsLocally) {
        await hydrateFromSupabase().catch(() => undefined);
      }
    }

    req.apiKey = keyRow;
    req.apiPermissions = perms;
    req.allowedGroupIds = allowedGroups;

    res.on('finish', () => {
      logApiActivity(keyRow.workspace_id, keyRow, req, res.statusCode, startedAt);
    });

    next();
  };
}

const presignSchema = z.object({
  filename: z.string().min(1).max(200),
  contentType: z.string().regex(/^video\/(mp4|quicktime|webm|x-matroska|mpeg)$/i, 'Tipe file harus video (mp4, mov, webm).'),
  fileSizeBytes: z.number().int().positive().max(500 * 1024 * 1024),
  sha256Hash: z.string().max(128).optional(),
  retentionHours: z.number().int().min(1).max(720).optional(),
});

const completeSchema = z.object({
  mediaAssetId: z.string().uuid().optional(),
  remoteUrl: z.string().url().optional(),
  filename: z.string().min(1).max(200).optional(),
  durationSeconds: z.number().nonnegative().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  sha256Hash: z.string().max(128).optional(),
  retentionHours: z.number().int().min(1).max(720).optional(),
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
  title: z.string().min(1).max(220),
  caption: z.string().max(5000).optional(),
  universalCaption: z.string().max(5000).optional(),
  hashtags: hashtagsSchema,
  tags: tagsSchema,
  platformCaptions: z.record(z.string(), z.string()).optional().default({}),
  accountIds: z.array(z.string().uuid()).optional().default([]),
  targetAccounts: z.array(z.string().uuid()).optional().default([]),
  accountGroupIds: z.array(z.string().uuid()).optional().default([]),
  privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional().default('public'),
  instructions: z.union([z.string().max(2000), z.record(z.string(), z.unknown())]).optional(),
  idempotencyKey: z.string().max(128).optional(),
});

const scheduleSchema = publishSchema.extend({
  scheduledAt: z.string().datetime(),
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
  if (!val) return '';
  if (Array.isArray(val)) {
    return val
      .map((s) => {
        const clean = s.trim();
        if (!clean) return '';
        return clean.startsWith('#') ? clean : `#${clean}`;
      })
      .filter(Boolean)
      .join(' ');
  }
  return val.trim();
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
        version: '1.0.0',
        description:
          'API-first REST interface untuk agen AI eksternal (Muse) mendistribusikan dan menjadwalkan video ke YouTube Shorts, TikTok, Instagram Reels, dan Facebook Reels.',
      },
      servers: [
        {
          url: serverUrl,
          description: trustedUrl
            ? 'URL Produksi Tepercaya'
            : 'Origin Preview Otomatis (atur URL Produksi di Pengaturan sebelum integrasi eksternal produksi)',
        },
      ],
      paths: {
        '/health': { get: { summary: 'Cek kesehatan layanan' } },
        '/media/presign': { post: { summary: 'Buat URL unggah sementara R2' } },
        '/media/complete': { post: { summary: 'Konfirmasi unggahan atau tarik URL video eksternal aman (memicu notifikasi video_received)' } },
        '/publish': { post: { summary: 'Publikasi otomatis segera dengan title, caption/universalCaption, hashtags, tags, accountIds/targetAccounts, dan instructions' } },
        '/schedule': { post: { summary: 'Jadwalkan publikasi otomatis dengan interval opsional (memicu notifikasi publishing_scheduled)' } },
        '/content': { get: { summary: 'Daftar konten dan status publikasi terbaru' } },
        '/accounts': { get: { summary: 'Daftar akun sosial terhubung' } },
        '/account-groups': { get: { summary: 'Daftar grup akun' } },
        '/jobs': { get: { summary: 'Daftar antrean job publikasi' } },
        '/jobs/{id}': { get: { summary: 'Detail job publikasi' } },
        '/jobs/{id}/retry': { post: { summary: 'Ulangi job gagal' } },
        '/jobs/{id}/cancel': { post: { summary: 'Batalkan job tertunda' } },
        '/history': { get: { summary: 'Riwayat publikasi' } },
      },
    });
  });

  router.post('/media/presign', requireApiKey('media:write'), async (req: AuthedApiRequest, res) => {
    const parsed = presignSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Input presign tidak valid.', details: parsed.error.flatten() });
      return;
    }

    const workspaceId = req.apiKey!.workspace_id;
    const { filename, contentType, fileSizeBytes, sha256Hash, retentionHours } = parsed.data;
    const ext = path.extname(filename).replace(/[^a-zA-Z0-9.]/g, '') || '.mp4';
    const mediaAssetId = newId();
    const objectKey = `workspaces/${workspaceId}/${mediaAssetId}${ext}`;
    const ts = nowIso();
    const retHours = retentionHours ?? 168;
    const expiresAt = new Date(Date.now() + retHours * 3600 * 1000).toISOString();

    const presigned = await createPresignedUpload({
      objectKey,
      contentType,
      fileSizeBytes,
      baseUrl: getPreviewOrigin(req),
      mediaAssetId,
    });

    db.prepare(
      `INSERT INTO media_assets (
        id, workspace_id, storage_provider, object_key, original_filename, mime_type,
        file_size_bytes, sha256_hash, source_type, retention_hours, expires_at, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'muse_agent', ?, ?, 'pending_upload', ?, ?)`
    ).run(
      mediaAssetId,
      workspaceId,
      presigned.storageProvider,
      objectKey,
      filename,
      contentType,
      fileSizeBytes,
      sha256Hash || `pending-${mediaAssetId}`,
      retHours,
      expiresAt,
      ts,
      ts
    );
    await syncAfterWrite(workspaceId);

    res.json({
      mediaAssetId,
      objectKey,
      storageProvider: presigned.storageProvider,
      uploadUrl: presigned.uploadUrl,
      method: presigned.method,
      expiresInSeconds: 900,
    });
  });

  router.post('/media/complete', requireApiKey('media:write'), async (req: AuthedApiRequest, res) => {
    const parsed = completeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Input tidak valid.', details: parsed.error.flatten() });
      return;
    }

    const workspaceId = req.apiKey!.workspace_id;
    const data = parsed.data;
    const ts = nowIso();

    if (data.remoteUrl) {
      try {
        const safeUrl = await validateExternalUrl(data.remoteUrl, false);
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
        const objectKey = `workspaces/${workspaceId}/${mediaAssetId}.mp4`;
        const retHours = data.retentionHours ?? 168;
        const expiresAt = new Date(Date.now() + retHours * 3600 * 1000).toISOString();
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
            id, workspace_id, storage_provider, object_key, original_filename, mime_type,
            file_size_bytes, sha256_hash, duration_seconds, width, height, source_type,
            source_url, retention_hours, expires_at, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'remote_url', ?, ?, ?, 'ready', ?, ?)`
        ).run(
          mediaAssetId,
          workspaceId,
          infra.r2Configured ? 'r2' : 'local_preview',
          objectKey,
          fname,
          mimeType,
          buf.byteLength,
          hash,
          data.durationSeconds ?? null,
          data.width ?? null,
          data.height ?? null,
          safeUrl.toString(),
          retHours,
          expiresAt,
          ts,
          ts
        );
        await syncAfterWrite(workspaceId);
        await notifyTelegramVideoReceived(workspaceId, {
          mediaAssetId,
          filename: fname,
          sourceType: 'remote_url',
          fileSizeBytes: buf.byteLength,
          durationSeconds: data.durationSeconds ?? null,
        }).catch(() => {});

        res.json({ mediaAssetId, status: 'ready', sha256Hash: hash, fileSizeBytes: buf.byteLength });
        return;
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Gagal memproses URL video remote.' });
        return;
      }
    }

    if (!data.mediaAssetId) {
      res.status(400).json({ error: 'Harus menyertakan mediaAssetId atau remoteUrl.' });
      return;
    }

    const asset = db
      .prepare(`SELECT * FROM media_assets WHERE id = ? AND workspace_id = ?`)
      .get(data.mediaAssetId, workspaceId) as
      | {
          id: string;
          storage_provider: string;
          object_key: string;
          sha256_hash: string;
          original_filename: string;
          source_type: string;
          duration_seconds: number | null;
        }
      | undefined;

    if (!asset) {
      res.status(404).json({ error: 'Aset media tidak ditemukan.' });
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
           duration_seconds = COALESCE(?, duration_seconds),
           width = COALESCE(?, width),
           height = COALESCE(?, height),
           sha256_hash = COALESCE(?, sha256_hash),
           file_size_bytes = COALESCE(?, file_size_bytes),
           updated_at = ?
       WHERE id = ?`
    ).run(
      data.durationSeconds ?? null,
      data.width ?? null,
      data.height ?? null,
      data.sha256Hash ?? null,
      verified.sizeBytes ?? null,
      ts,
      asset.id
    );
    if (IS_SERVERLESS) {
      await flushPendingSync(workspaceId).catch(() => undefined);
    } else {
      scheduleBackgroundSync(workspaceId);
    }

    await notifyTelegramVideoReceived(workspaceId, {
      mediaAssetId: asset.id,
      filename: asset.original_filename,
      sourceType: asset.source_type || 'muse_agent',
      fileSizeBytes: verified.sizeBytes ?? null,
      durationSeconds: data.durationSeconds ?? asset.duration_seconds ?? null,
    }).catch(() => {});

    res.json({ mediaAssetId: asset.id, status: 'ready', fileSizeBytes: verified.sizeBytes });
  });

  async function createJobsForAgent(
    req: AuthedApiRequest,
    res: Response,
    mode: 'now' | 'scheduled',
    payload: z.infer<typeof publishSchema> & { scheduledAt?: string; intervalMinutes?: number }
  ): Promise<void> {
    const workspaceId = req.apiKey!.workspace_id;
    const idempKey =
      (req.headers['idempotency-key'] as string | undefined) || payload.idempotencyKey || null;

    if (idempKey) {
      const existingPost = db
        .prepare(`SELECT id FROM posts WHERE workspace_id = ? AND idempotency_key = ?`)
        .get(workspaceId, idempKey) as { id: string } | undefined;
      if (existingPost) {
        const jobs = db.prepare(`SELECT * FROM publish_jobs WHERE post_id = ?`).all(existingPost.id);
        res.status(200).json({ postId: existingPost.id, idempotentReplay: true, jobs });
        return;
      }
    }

    const asset = db
      .prepare(`SELECT * FROM media_assets WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`)
      .get(payload.mediaAssetId, workspaceId) as { id: string; status: string } | undefined;
    if (!asset || asset.status === 'pending_upload') {
      res.status(400).json({ error: 'Media asset tidak ditemukan atau unggahan belum dikonfirmasi.' });
      return;
    }

    // Resolve target accounts from accountIds + accountGroupIds (with strict allowedGroupIds enforcement)
    const allowedGroups = req.allowedGroupIds || [];
    if (allowedGroups.length > 0 && payload.accountGroupIds.some((gid) => !allowedGroups.includes(gid))) {
      res.status(403).json({ error: 'API key tidak diizinkan mengakses salah satu grup akun yang dipilih.' });
      return;
    }

    const accountIdSet = new Set<string>([...payload.accountIds, ...payload.targetAccounts]);
    for (const gid of payload.accountGroupIds) {
      const members = db
        .prepare(
          `SELECT m.social_account_id FROM account_group_members m
           JOIN account_groups g ON g.id = m.group_id
           WHERE g.id = ? AND g.workspace_id = ?`
        )
        .all(gid, workspaceId) as Array<{ social_account_id: string }>;
      for (const m of members) accountIdSet.add(m.social_account_id);
    }

    if (accountIdSet.size === 0) {
      res.status(400).json({ error: 'Pilih minimal satu akun atau grup akun target.' });
      return;
    }

    // Enforce allowedGroupIds against all resolved target accounts (prevents bypassing group scope via accountIds/targetAccounts)
    if (allowedGroups.length > 0) {
      const groupPlaceholders = allowedGroups.map(() => '?').join(',');
      const allowedMembers = db
        .prepare(
          `SELECT DISTINCT m.social_account_id FROM account_group_members m
           JOIN account_groups g ON g.id = m.group_id
           WHERE g.workspace_id = ? AND g.id IN (${groupPlaceholders})`
        )
        .all(workspaceId, ...allowedGroups) as Array<{ social_account_id: string }>;
      const allowedAccountSet = new Set(allowedMembers.map((m) => m.social_account_id));
      for (const targetAccId of accountIdSet) {
        if (!allowedAccountSet.has(targetAccId)) {
          res.status(403).json({
            error: 'API key hanya diizinkan memublikasikan ke akun di dalam grup yang ditetapkan.',
          });
          return;
        }
      }
    }

    // Pull authoritative OAuth state from Supabase before checking accounts & integrations
    await syncAuthoritativeOAuthStateFromSupabase(workspaceId).catch(() => undefined);

    const accounts = db
      .prepare(
        `SELECT * FROM social_accounts WHERE workspace_id = ? AND id IN (${Array.from(accountIdSet)
          .map(() => '?')
          .join(',')})`
      )
      .all(workspaceId, ...Array.from(accountIdSet)) as Array<{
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
    const baseTime = payload.scheduledAt ? new Date(payload.scheduledAt).getTime() : Date.now();
    const intervalMs = (payload.intervalMinutes || 0) * 60 * 1000;

    const resolvedCaption = payload.caption ?? payload.universalCaption ?? '';
    const resolvedHashtags = normalizeHashtags(payload.hashtags);
    const resolvedTags = normalizeCommaTags(payload.tags);
    const instructionsPayload =
      typeof payload.instructions === 'string'
        ? { note: payload.instructions }
        : payload.instructions || {};

    db.prepare(
      `INSERT INTO posts (
        id, workspace_id, media_asset_id, title, universal_caption, hashtags, tags, instructions_json,
        source_type, schedule_mode, scheduled_at, idempotency_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'muse_agent', ?, ?, ?, ?, ?)`
    ).run(
      postId,
      workspaceId,
      asset.id,
      payload.title,
      resolvedCaption,
      resolvedHashtags,
      resolvedTags,
      JSON.stringify(instructionsPayload),
      mode,
      mode === 'scheduled' ? new Date(baseTime).toISOString() : null,
      idempKey,
      ts,
      ts
    );

    const createdJobs: Array<{
      id: string;
      platform: string;
      socialAccountId: string;
      accountName: string;
      status: string;
      scheduledFor: string;
    }> = [];
    accounts.forEach((acc, idx) => {
      const targetId = newId();
      const jobId = newId();
      const scheduledFor = new Date(baseTime + idx * intervalMs).toISOString();
      const customCaption = payload.platformCaptions?.[acc.platform] ?? null;

      db.prepare(
        `INSERT INTO post_targets (
          id, post_id, social_account_id, platform, custom_caption, privacy_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(targetId, postId, acc.id, acc.platform, customCaption, payload.privacyStatus, ts);

      const jobStatus = mode === 'scheduled' ? 'Scheduled' : 'Queued';
      db.prepare(
        `INSERT INTO publish_jobs (
          id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
          platform, status, progress_pct, idempotency_key, retry_count, max_retries,
          scheduled_for, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?)`
      ).run(
        jobId,
        workspaceId,
        postId,
        targetId,
        asset.id,
        acc.id,
        acc.platform,
        jobStatus,
        `job-${postId}-${acc.id}`,
        maxRetries,
        scheduledFor,
        ts,
        ts
      );

      createdJobs.push({
        id: jobId,
        platform: acc.platform,
        socialAccountId: acc.id,
        accountName: acc.display_name,
        status: jobStatus,
        scheduledFor,
      });
    });

    db.prepare(`UPDATE media_assets SET status = 'in_use', updated_at = ? WHERE id = ?`).run(ts, asset.id);
    scheduleBackgroundSync(workspaceId);

    if (mode === 'scheduled') {
      await dispatchWebhookEvent(workspaceId, 'scheduled.created', {
        post_id: postId,
        title: payload.title,
        jobs: createdJobs,
      });
      await notifyTelegramPublishingScheduled(workspaceId, {
        postId,
        title: payload.title,
        scheduledFor: new Date(baseTime).toISOString(),
        sourceType: 'muse_agent',
        targets: createdJobs.map((j) => ({
          platform: j.platform,
          accountName: j.accountName,
          scheduledFor: j.scheduledFor,
        })),
      }).catch(() => {});
      if (IS_SERVERLESS) {
        await flushPendingSync(workspaceId).catch(() => undefined);
      }
    } else if (IS_SERVERLESS) {
      await processPendingQueue('muse-api-trigger', 3).catch(() => undefined);
      await flushPendingSync(workspaceId).catch(() => undefined);
    } else {
      // Trigger immediate queue pass asynchronously
      void processPendingQueue('muse-api-trigger', 5);
    }

    res.status(201).json({ postId, jobs: createdJobs });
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
    await syncAuthoritativeOAuthStateFromSupabase(req.apiKey!.workspace_id).catch(() => undefined);
    const rawAccounts = db
      .prepare(
        `SELECT id, platform, platform_account_id, username, display_name, connection_status, is_default, token_expires_at, metadata_json
         FROM social_accounts WHERE workspace_id = ? ORDER BY created_at DESC`
      )
      .all(req.apiKey!.workspace_id) as Array<Record<string, unknown>>;
    const accounts = rawAccounts.map((a) => ({
      id: a.id,
      platform: a.platform,
      platform_account_id: a.platform_account_id,
      username: a.username,
      display_name: a.display_name,
      connection_status: resolveEffectiveAccountStatus(String(a.connection_status || 'Error'), a.metadata_json),
      is_default: a.is_default,
      token_expires_at: a.token_expires_at,
    }));
    res.json({ accounts });
  });

  router.get('/account-groups', requireApiKey('accounts:read'), (req: AuthedApiRequest, res) => {
    const groups = db
      .prepare(`SELECT id, name, description, is_default, created_at FROM account_groups WHERE workspace_id = ?`)
      .all(req.apiKey!.workspace_id) as Array<{ id: string; name: string }>;
    const withMembers = groups.map((g) => {
      const members = db
        .prepare(
          `SELECT sa.id, sa.platform, sa.display_name, sa.username
           FROM account_group_members m
           JOIN social_accounts sa ON sa.id = m.social_account_id
           WHERE m.group_id = ?`
        )
        .all(g.id);
      return { ...g, members };
    });
    res.json({ accountGroups: withMembers });
  });

  router.get('/jobs', requireApiKey('jobs:read'), (req: AuthedApiRequest, res) => {
    const statusFilter = typeof req.query.status === 'string' ? req.query.status : null;
    const jobs = statusFilter
      ? db
          .prepare(
            `SELECT j.*, p.title, sa.display_name AS account_name
             FROM publish_jobs j
             JOIN posts p ON p.id = j.post_id
             JOIN social_accounts sa ON sa.id = j.social_account_id
             WHERE j.workspace_id = ? AND j.status = ?
             ORDER BY j.created_at DESC LIMIT 100`
          )
          .all(req.apiKey!.workspace_id, statusFilter)
      : db
          .prepare(
            `SELECT j.*, p.title, sa.display_name AS account_name
             FROM publish_jobs j
             JOIN posts p ON p.id = j.post_id
             JOIN social_accounts sa ON sa.id = j.social_account_id
             WHERE j.workspace_id = ?
             ORDER BY j.created_at DESC LIMIT 100`
          )
          .all(req.apiKey!.workspace_id);
    res.json({ jobs });
  });

  router.get('/jobs/:id', requireApiKey('jobs:read'), (req: AuthedApiRequest, res) => {
    const job = db
      .prepare(
        `SELECT j.*, p.title, p.universal_caption, p.hashtags, sa.display_name AS account_name
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         WHERE j.id = ? AND j.workspace_id = ?`
      )
      .get(req.params.id, req.apiKey!.workspace_id);

    if (!job) {
      res.status(404).json({ error: 'Job tidak ditemukan.' });
      return;
    }
    const attempts = db
      .prepare(`SELECT * FROM publish_attempts WHERE publish_job_id = ? ORDER BY attempt_number ASC`)
      .all(req.params.id);
    res.json({ job, attempts });
  });

  router.post('/jobs/:id/retry', requireApiKey('publish:write'), async (req: AuthedApiRequest, res) => {
    const ts = nowIso();
    const result = db
      .prepare(
        `UPDATE publish_jobs
         SET status = 'Queued', retry_count = 0, scheduled_for = CASE WHEN scheduled_for > ? THEN ? ELSE scheduled_for END,
             next_retry_at = ?, error_code = NULL, error_message = NULL, updated_at = ?
         WHERE id = ? AND workspace_id = ? AND status IN ('Failed', 'Action Required')`
      )
      .run(ts, ts, ts, ts, req.params.id, req.apiKey!.workspace_id);

    if (result.changes === 0) {
      res.status(404).json({ error: 'Job gagal tidak ditemukan atau tidak dapat diulang.' });
      return;
    }
    if (IS_SERVERLESS) {
      await syncAuthoritativeOAuthStateFromSupabase(req.apiKey!.workspace_id).catch(() => undefined);
      await processPendingQueue('muse-retry', 3).catch(() => undefined);
      await flushPendingSync(req.apiKey!.workspace_id).catch(() => undefined);
    } else {
      scheduleBackgroundSync(req.apiKey!.workspace_id);
      void processPendingQueue('muse-retry', 5);
    }
    res.json({ ok: true, status: 'Queued' });
  });

  router.post('/jobs/:id/cancel', requireApiKey('publish:write'), async (req: AuthedApiRequest, res) => {
    const ts = nowIso();
    const result = db
      .prepare(
        `UPDATE publish_jobs
         SET status = 'Cancelled', updated_at = ?
         WHERE id = ? AND workspace_id = ? AND status IN ('Draft', 'Queued', 'Scheduled')`
      )
      .run(ts, req.params.id, req.apiKey!.workspace_id);

    if (result.changes === 0) {
      res.status(404).json({ error: 'Job tertunda tidak ditemukan atau sudah berjalan.' });
      return;
    }
    await syncAfterWrite(req.apiKey!.workspace_id);
    res.json({ ok: true, status: 'Cancelled' });
  });

  router.get('/content', requireApiKey('jobs:read'), (req: AuthedApiRequest, res) => {
    const wsId = req.apiKey!.workspace_id;
    const posts = db
      .prepare(
        `SELECT p.id, p.title, p.universal_caption, p.hashtags, p.tags, p.instructions_json, p.source_type, p.schedule_mode,
                p.scheduled_at, p.created_at, p.updated_at,
                ma.id AS media_asset_id, ma.original_filename, ma.file_size_bytes,
                ma.duration_seconds, ma.width, ma.height, ma.status AS media_status
         FROM posts p
         JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE p.workspace_id = ?
         ORDER BY p.created_at DESC
         LIMIT 100`
      )
      .all(wsId);
    res.json({ content: posts });
  });

  router.get('/history', requireApiKey('history:read'), (req: AuthedApiRequest, res) => {
    const rows = db
      .prepare(
        `SELECT j.id, p.title, p.universal_caption, p.source_type, j.platform,
                sa.display_name AS account_name, j.status, j.published_url,
                j.duration_ms, j.error_message, j.completed_at, j.created_at
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         WHERE j.workspace_id = ? AND j.status IN ('Published', 'Failed', 'Cancelled', 'Action Required')
         ORDER BY COALESCE(j.completed_at, j.updated_at) DESC
         LIMIT 200`
      )
      .all(req.apiKey!.workspace_id);
    res.json({ history: rows });
  });

  return router;
}
