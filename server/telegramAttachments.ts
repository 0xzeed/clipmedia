import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { db, getTrustedProductionUrl, newId, nowIso } from './db.ts';
import { decryptSecret } from './crypto.ts';
import { getInfraStatus } from './config.ts';
import { createSupabaseAdminClient } from './supabase.ts';
import {
  deleteStoredObject,
  getTemporaryDownloadUrl,
  resolveSafeLocalPath,
  sanitizeDownloadFilename,
} from './storage.ts';
import { getAgentTaskForAgent, type TaskAttachment } from './agentTasks.ts';
import {
  ensureWorkspaceBaselineHydrated,
  refreshExpiredTelegramAttachmentsFromSupabase,
  refreshTelegramAttachmentCacheFromSupabase,
} from './sync.ts';

// Telegram Bot API standard download cap is 20 MB
export const TELEGRAM_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
// Safe cap for direct HTTP binary streaming through Vercel Serverless (4.5 MB hard limit)
export const VERCEL_MAX_DIRECT_STREAM_BYTES = 4 * 1024 * 1024;
// Temporary cached attachment TTL (24 hours) before automated cleanup
const ATTACHMENT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// Presigned download URL TTL (15 minutes)
const DOWNLOAD_URL_TTL_SECONDS = 900;

const ALLOWED_EXTENSIONS = new Set([
  // Images
  '.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp',
  // Videos
  '.mp4', '.mov', '.webm', '.mkv', '.m4v',
  // Audio & Voice
  '.ogg', '.oga', '.opus', '.mp3', '.wav', '.m4a', '.aac', '.flac',
  // Documents & Briefs
  '.pdf', '.txt', '.md', '.json', '.csv', '.doc', '.docx', '.rtf',
  // 3D Production Reference Files
  '.blend', '.obj', '.fbx', '.glb', '.gltf', '.stl', '.usdz', '.mtl', '.hdr', '.exr', '.zip',
]);

const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.dll', '.bat', '.cmd', '.sh', '.bash', '.ps1', '.msi', '.com', '.scr',
  '.js', '.mjs', '.cjs', '.vbs', '.jar', '.php', '.py', '.rb', '.html', '.htm', '.svg',
]);

const ALLOWED_MIME_PREFIXES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/aac',
  'audio/flac',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/zip',
  'application/x-zip-compressed',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'model/gltf-binary',
  'model/gltf+json',
  'model/obj',
  'model/stl',
  'model/vnd.usdz+zip',
  'application/octet-stream', // Allowed ONLY when extension is in ALLOWED_EXTENSIONS (e.g. .blend, .fbx, .obj, .glb)
];

function getLocalSigningSecret(): string {
  return (
    process.env.ENCRYPTION_KEY?.trim() ||
    process.env.SESSION_SECRET?.trim() ||
    'clipmedia-local-attachment-secret'
  );
}

export function createSignedLocalAttachmentQuery(cacheId: string, ttlSeconds = DOWNLOAD_URL_TTL_SECONDS): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = crypto
    .createHmac('sha256', getLocalSigningSecret())
    .update(`tg-att:${cacheId}:${exp}`)
    .digest('hex');
  return `?exp=${exp}&sig=${sig}`;
}

export function verifySignedLocalAttachmentQuery(
  cacheId: string,
  expRaw: unknown,
  sigRaw: unknown
): boolean {
  const exp = Number(expRaw);
  const sig = typeof sigRaw === 'string' ? sigRaw.trim() : '';
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000) || !sig) return false;
  const expected = crypto
    .createHmac('sha256', getLocalSigningSecret())
    .update(`tg-att:${cacheId}:${exp}`)
    .digest('hex');
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function inferExtensionAndMime(
  attachment: TaskAttachment,
  telegramFilePath?: string
): { filename: string; ext: string; mimeType: string } {
  const rawName =
    attachment.file_name ||
    (telegramFilePath ? path.basename(telegramFilePath) : '') ||
    `telegram-${attachment.type}`;
  const cleanName = sanitizeDownloadFilename(rawName);
  let ext = path.extname(cleanName).toLowerCase();

  if (!ext) {
    if (attachment.type === 'photo') ext = '.jpg';
    else if (attachment.type === 'video') ext = '.mp4';
    else if (attachment.type === 'voice') ext = '.ogg';
    else if (attachment.type === 'audio') ext = '.mp3';
  }

  const finalFilename = path.extname(cleanName) ? cleanName : `${cleanName}${ext}`;
  let mimeType = (attachment.mime_type || '').toLowerCase().split(';')[0].trim();

  if (!mimeType) {
    const extMimeMap: Record<string, string> = {
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.mp4': 'video/mp4',
      '.mov': 'video/quicktime',
      '.webm': 'video/webm',
      '.ogg': 'audio/ogg',
      '.oga': 'audio/ogg',
      '.opus': 'audio/ogg',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.m4a': 'audio/mp4',
      '.pdf': 'application/pdf',
      '.txt': 'text/plain',
      '.md': 'text/markdown',
      '.json': 'application/json',
      '.glb': 'model/gltf-binary',
      '.gltf': 'model/gltf+json',
      '.obj': 'model/obj',
      '.stl': 'model/stl',
      '.usdz': 'model/vnd.usdz+zip',
      '.blend': 'application/octet-stream',
      '.fbx': 'application/octet-stream',
      '.zip': 'application/zip',
    };
    mimeType = extMimeMap[ext] || 'application/octet-stream';
  }

  return { filename: finalFilename, ext, mimeType };
}

function validateAttachmentType(ext: string, mimeType: string): { ok: true } | { ok: false; error: string } {
  if (ext && BLOCKED_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: `Ekstensi berkas lampiran (${ext}) tidak diizinkan demi keamanan.`,
    };
  }
  if (!ALLOWED_MIME_PREFIXES.includes(mimeType)) {
    return {
      ok: false,
      error: `Tipe MIME lampiran (${mimeType}) tidak didukung.`,
    };
  }
  if (mimeType === 'application/octet-stream' && (!ext || !ALLOWED_EXTENSIONS.has(ext))) {
    return {
      ok: false,
      error: `Berkas biner tanpa ekstensi yang didukung (${ext || 'tanpa ekstensi'}) ditolak.`,
    };
  }
  if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      error: `Ekstensi berkas lampiran (${ext}) tidak termasuk format media/dokumen/3D yang didukung.`,
    };
  }
  return { ok: true };
}

function createR2DirectClient(): S3Client {
  const accountId = process.env.R2_ACCOUNT_ID!.trim();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID!.trim();
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY!.trim();
  const endpoint = process.env.R2_ENDPOINT?.trim() || `https://${accountId}.r2.cloudflarestorage.com`;
  return new S3Client({
    region: 'auto',
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
  });
}

function getWorkspaceBotTokenPlain(workspaceId: string): string | null {
  const row = db
    .prepare(`SELECT bot_token_encrypted FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as { bot_token_encrypted: string | null } | undefined;
  if (!row?.bot_token_encrypted) return null;
  try {
    return decryptSecret(row.bot_token_encrypted);
  } catch {
    return null;
  }
}

function sanitizeTelegramFilePath(filePath: string): string | null {
  const clean = filePath.trim();
  if (!clean || clean.startsWith('/') || clean.includes('..') || clean.includes('://')) {
    return null;
  }
  if (!/^[A-Za-z0-9/_.-]+$/.test(clean)) {
    return null;
  }
  return clean;
}

export interface RetrievedTelegramAttachment {
  cacheId: string;
  taskId: string;
  attachmentIndex: number;
  attachmentType: TaskAttachment['type'];
  filename: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
  storageProvider: 'r2' | 'local';
  objectKey: string;
  downloadUrl: string;
  expiresAt: string;
  cached: boolean;
  canDirectStream: boolean;
}

/**
 * Lists attachments on an agent-owned task with safe retrieval endpoints
 * (never exposes Bot Token or raw Telegram file download URLs).
 */
export async function listTaskAttachmentsForAgent(params: {
  workspaceId: string;
  agentId: string;
  taskId: string;
  apiBaseUrl: string;
}): Promise<
  | {
      ok: true;
      attachments: Array<{
        index: number;
        type: TaskAttachment['type'];
        fileName: string | null;
        mimeType: string | null;
        fileSizeBytes: number | null;
        caption: string | null;
        url: string | null;
        downloadable: boolean;
        retrieveEndpoint: string | null;
      }>;
    }
  | { ok: false; status: number; code: string; error: string }
> {
  const task = await getAgentTaskForAgent(params.workspaceId, params.agentId, params.taskId);
  if (!task) {
    return {
      ok: false,
      status: 404,
      code: 'TASK_NOT_FOUND_OR_FORBIDDEN',
      error: 'Tugas tidak ditemukan atau bukan milik agen ini.',
    };
  }
  const base = params.apiBaseUrl.replace(/\/+$/, '');
  return {
    ok: true,
    attachments: task.attachments.map((att, idx) => ({
      index: idx,
      type: att.type,
      fileName: att.file_name ?? null,
      mimeType: att.mime_type ?? null,
      fileSizeBytes: att.file_size ?? null,
      caption: att.caption ?? null,
      url: att.type === 'url' ? (att.url ?? null) : null,
      downloadable: Boolean(att.file_id),
      retrieveEndpoint: att.file_id ? `${base}/tasks/${task.id}/attachments/${idx}` : null,
    })),
  };
}

/**
 * Securely retrieves a Telegram attachment belonging to an authorized agent's task.
 * - Enforces task ownership (workspace_id + agent_id)
 * - Uses server-side Bot Token only (NEVER exposed)
 * - Enforces MIME & 20 MB Telegram download limits
 * - Deduplicates storage in Cloudflare R2 (or local cache) via telegram_attachment_cache
 * - Returns a time-limited download URL (15 min)
 */
export async function retrieveTaskTelegramAttachment(params: {
  workspaceId: string;
  agentId: string;
  taskId: string;
  attachmentIndex: number;
  baseUrl: string;
}): Promise<
  | { ok: true; attachment: RetrievedTelegramAttachment }
  | { ok: false; status: number; code: string; error: string }
> {
  // 1. Validate strict task & agent ownership
  const task = await getAgentTaskForAgent(params.workspaceId, params.agentId, params.taskId);
  if (!task) {
    return {
      ok: false,
      status: 404,
      code: 'TASK_NOT_FOUND_OR_FORBIDDEN',
      error: 'Tugas tidak ditemukan atau bukan milik agen ini.',
    };
  }

  if (
    !Number.isInteger(params.attachmentIndex) ||
    params.attachmentIndex < 0 ||
    params.attachmentIndex >= task.attachments.length
  ) {
    return {
      ok: false,
      status: 404,
      code: 'ATTACHMENT_NOT_FOUND',
      error: 'Lampiran tidak ditemukan pada tugas ini.',
    };
  }

  const att = task.attachments[params.attachmentIndex];
  if (!att.file_id) {
    return {
      ok: false,
      status: 400,
      code: 'ATTACHMENT_NOT_TELEGRAM_FILE',
      error: 'Lampiran ini bukan berkas Telegram yang dapat diunduh (misalnya tautan URL teks).',
    };
  }

  if (att.file_size && att.file_size > TELEGRAM_MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'ATTACHMENT_TOO_LARGE',
      error: `Ukuran lampiran melebihi batas maksimum Telegram Bot API (20 MB).`,
    };
  }

  const baseUrl = (getTrustedProductionUrl(params.workspaceId) || params.baseUrl).replace(/\/+$/, '');
  const now = nowIso();

  // 2. Check deduplicated cache (authoritative Supabase first on cold/multi-instance containers)
  await refreshTelegramAttachmentCacheFromSupabase(params.workspaceId, att.file_id).catch(() => false);
  const cachedRow = db
    .prepare(
      `SELECT * FROM telegram_attachment_cache
       WHERE workspace_id = ? AND telegram_file_id = ? AND deleted_at IS NULL AND expires_at > ?
       LIMIT 1`
    )
    .get(params.workspaceId, att.file_id, now) as
    | {
        id: string;
        storage_provider: 'r2' | 'local';
        object_key: string;
        original_filename: string;
        mime_type: string;
        file_size_bytes: number;
        sha256_hash: string;
        expires_at: string;
      }
    | undefined;

  if (cachedRow) {
    const localExists =
      cachedRow.storage_provider === 'r2' ||
      fs.existsSync(resolveSafeLocalPath(cachedRow.object_key));
    if (localExists) {
      const downloadUrl =
        cachedRow.storage_provider === 'r2'
          ? await getTemporaryDownloadUrl({
              storageProvider: 'r2',
              objectKey: cachedRow.object_key,
              baseUrl,
              mediaAssetId: cachedRow.id,
              expiresInSeconds: DOWNLOAD_URL_TTL_SECONDS,
            })
          : `${baseUrl}/api/telegram/attachments/${encodeURIComponent(cachedRow.id)}${createSignedLocalAttachmentQuery(cachedRow.id)}`;

      return {
        ok: true,
        attachment: {
          cacheId: cachedRow.id,
          taskId: task.id,
          attachmentIndex: params.attachmentIndex,
          attachmentType: att.type,
          filename: cachedRow.original_filename,
          mimeType: cachedRow.mime_type,
          fileSizeBytes: Number(cachedRow.file_size_bytes),
          sha256Hash: cachedRow.sha256_hash,
          storageProvider: cachedRow.storage_provider,
          objectKey: cachedRow.object_key,
          downloadUrl,
          expiresAt: new Date(Date.now() + DOWNLOAD_URL_TTL_SECONDS * 1000).toISOString(),
          cached: true,
          canDirectStream: Number(cachedRow.file_size_bytes) <= VERCEL_MAX_DIRECT_STREAM_BYTES,
        },
      };
    }
  }

  // 3. Retrieve file metadata from official Telegram Bot API using server-side Bot Token
  // Ensure workspace telegram_configs is hydrated from Supabase on cold-start instances
  let botToken = getWorkspaceBotTokenPlain(params.workspaceId);
  if (!botToken) {
    await ensureWorkspaceBaselineHydrated(params.workspaceId);
    botToken = getWorkspaceBotTokenPlain(params.workspaceId);
  }
  if (!botToken) {
    return {
      ok: false,
      status: 503,
      code: 'TELEGRAM_BOT_NOT_CONFIGURED',
      error: 'Bot Token Telegram belum dikonfigurasi pada workspace ini.',
    };
  }

  const getFileCtrl = new AbortController();
  const getFileTimer = setTimeout(() => getFileCtrl.abort(), 12_000);
  let tgFilePath: string;
  let tgFileUniqueId: string | null = null;
  let tgFileSize: number | null = att.file_size ?? null;

  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/getFile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: att.file_id }),
      signal: getFileCtrl.signal,
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      description?: string;
      result?: { file_id?: string; file_unique_id?: string; file_size?: number; file_path?: string };
    };
    if (!res.ok || !body.ok || !body.result?.file_path) {
      const desc = String(body.description || 'Gagal mengambil metadata berkas dari Telegram.');
      if (/file is too big/i.test(desc)) {
        return {
          ok: false,
          status: 413,
          code: 'ATTACHMENT_TOO_LARGE',
          error: 'Ukuran berkas melebihi batas unduhan Telegram Bot API (20 MB).',
        };
      }
      return {
        ok: false,
        status: 502,
        code: 'TELEGRAM_GET_FILE_FAILED',
        error: 'Gagal mengambil informasi berkas lampiran dari server Telegram.',
      };
    }
    const sanitizedPath = sanitizeTelegramFilePath(body.result.file_path);
    if (!sanitizedPath) {
      return {
        ok: false,
        status: 502,
        code: 'INVALID_TELEGRAM_FILE_PATH',
        error: 'Path berkas yang dikembalikan Telegram tidak valid.',
      };
    }
    tgFilePath = sanitizedPath;
    tgFileUniqueId = body.result.file_unique_id ?? null;
    if (typeof body.result.file_size === 'number') tgFileSize = body.result.file_size;
  } catch {
    return {
      ok: false,
      status: 502,
      code: 'TELEGRAM_GET_FILE_TIMEOUT',
      error: 'Koneksi ke Telegram Bot API gagal saat mengambil metadata lampiran.',
    };
  } finally {
    clearTimeout(getFileTimer);
  }

  if (tgFileSize && tgFileSize > TELEGRAM_MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'ATTACHMENT_TOO_LARGE',
      error: 'Ukuran berkas melebihi batas maksimum Telegram Bot API (20 MB).',
    };
  }

  // 4. Validate filename, extension & MIME type BEFORE downloading binary
  const { filename, ext, mimeType } = inferExtensionAndMime(att, tgFilePath);
  const typeCheck = validateAttachmentType(ext, mimeType);
  if (!typeCheck.ok) {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_ATTACHMENT_TYPE',
      error: typeCheck.error,
    };
  }

  // 5. Download binary from Telegram official file endpoint with strict byte cap
  const dlCtrl = new AbortController();
  const dlTimer = setTimeout(() => dlCtrl.abort(), 30_000);
  let fileBuffer: Buffer;
  try {
    const dlRes = await fetch(`https://api.telegram.org/file/bot${botToken}/${tgFilePath}`, {
      method: 'GET',
      signal: dlCtrl.signal,
    });
    if (!dlRes.ok || !dlRes.body) {
      return {
        ok: false,
        status: 502,
        code: 'TELEGRAM_FILE_DOWNLOAD_FAILED',
        error: 'Gagal mengunduh konten lampiran dari server Telegram.',
      };
    }
    const contentLenHeader = Number(dlRes.headers.get('content-length') || '0');
    if (contentLenHeader > TELEGRAM_MAX_ATTACHMENT_BYTES) {
      dlCtrl.abort();
      return {
        ok: false,
        status: 413,
        code: 'ATTACHMENT_TOO_LARGE',
        error: 'Ukuran berkas melebihi batas maksimum 20 MB.',
      };
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const reader = dlRes.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      totalBytes += buf.length;
      if (totalBytes > TELEGRAM_MAX_ATTACHMENT_BYTES) {
        dlCtrl.abort();
        return {
          ok: false,
          status: 413,
          code: 'ATTACHMENT_TOO_LARGE',
          error: 'Ukuran berkas melebihi batas maksimum 20 MB.',
        };
      }
      chunks.push(buf);
    }
    fileBuffer = Buffer.concat(chunks);
  } catch {
    return {
      ok: false,
      status: 502,
      code: 'TELEGRAM_FILE_DOWNLOAD_TIMEOUT',
      error: 'Timeout atau kegagalan jaringan saat mengunduh lampiran Telegram.',
    };
  } finally {
    clearTimeout(dlTimer);
  }

  const sha256Hash = crypto.createHash('sha256').update(fileBuffer).digest('hex');
  const fileSizeBytes = fileBuffer.length;
  const dedupKey = tgFileUniqueId || sha256Hash.slice(0, 24);
  const objectKey = `workspaces/${params.workspaceId}/tg-attachments/${dedupKey}/${filename}`;
  const cacheExpiresAt = new Date(Date.now() + ATTACHMENT_CACHE_TTL_MS).toISOString();

  // 6. Persist to Cloudflare R2 (preferred) or local temporary cache
  const infra = getInfraStatus();
  let storageProvider: 'r2' | 'local' = 'local';
  if (infra.r2Configured) {
    try {
      const r2 = createR2DirectClient();
      await r2.send(
        new PutObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME!.trim(),
          Key: objectKey,
          Body: fileBuffer,
          ContentType: mimeType,
          ContentLength: fileSizeBytes,
        })
      );
      storageProvider = 'r2';
    } catch {
      return {
        ok: false,
        status: 502,
        code: 'R2_ATTACHMENT_UPLOAD_FAILED',
        error: 'Gagal menyimpan sementara lampiran Telegram ke Cloudflare R2.',
      };
    }
  } else {
    const localPath = resolveSafeLocalPath(objectKey);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, fileBuffer);
    storageProvider = 'local';
  }

  // 7. Record deduplicated cache entry in SQLite + Supabase
  const cacheId = newId();
  const ts = nowIso();
  db.prepare(
    `INSERT OR REPLACE INTO telegram_attachment_cache (
      id, workspace_id, telegram_file_id, telegram_file_unique_id, telegram_file_path,
      storage_provider, object_key, original_filename, mime_type, file_size_bytes, sha256_hash,
      expires_at, deleted_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
  ).run(
    cacheId,
    params.workspaceId,
    att.file_id,
    tgFileUniqueId,
    tgFilePath,
    storageProvider,
    objectKey,
    filename,
    mimeType,
    fileSizeBytes,
    sha256Hash,
    cacheExpiresAt,
    ts,
    ts
  );

  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      await admin.from('telegram_attachment_cache').upsert(
        [
          {
            id: cacheId,
            workspace_id: params.workspaceId,
            telegram_file_id: att.file_id,
            telegram_file_unique_id: tgFileUniqueId,
            telegram_file_path: tgFilePath,
            storage_provider: storageProvider,
            object_key: objectKey,
            original_filename: filename,
            mime_type: mimeType,
            file_size_bytes: fileSizeBytes,
            sha256_hash: sha256Hash,
            expires_at: cacheExpiresAt,
            deleted_at: null,
            created_at: ts,
            updated_at: ts,
          },
        ],
        { onConflict: 'workspace_id,telegram_file_id' }
      );
    } catch {
      // non-blocking if Migration 009 not applied yet
    }
  }

  const downloadUrl =
    storageProvider === 'r2'
      ? await getTemporaryDownloadUrl({
          storageProvider: 'r2',
          objectKey,
          baseUrl,
          mediaAssetId: cacheId,
          expiresInSeconds: DOWNLOAD_URL_TTL_SECONDS,
        })
      : `${baseUrl}/api/telegram/attachments/${encodeURIComponent(cacheId)}${createSignedLocalAttachmentQuery(cacheId)}`;

  return {
    ok: true,
    attachment: {
      cacheId,
      taskId: task.id,
      attachmentIndex: params.attachmentIndex,
      attachmentType: att.type,
      filename,
      mimeType,
      fileSizeBytes,
      sha256Hash,
      storageProvider,
      objectKey,
      downloadUrl,
      expiresAt: new Date(Date.now() + DOWNLOAD_URL_TTL_SECONDS * 1000).toISOString(),
      cached: false,
      canDirectStream: fileSizeBytes <= VERCEL_MAX_DIRECT_STREAM_BYTES,
    },
  };
}

/**
 * Cleans up expired temporary Telegram attachment cache objects from R2 and local disk.
 */
export async function cleanupExpiredTelegramAttachments(): Promise<number> {
  await refreshExpiredTelegramAttachmentsFromSupabase().catch(() => 0);
  const ts = nowIso();
  const expired = db
    .prepare(
      `SELECT id, storage_provider, object_key
       FROM telegram_attachment_cache
       WHERE deleted_at IS NULL AND expires_at <= ?`
    )
    .all(ts) as Array<{ id: string; storage_provider: 'r2' | 'local'; object_key: string }>;

  let cleaned = 0;
  const admin = createSupabaseAdminClient();
  for (const row of expired) {
    try {
      await deleteStoredObject({
        storageProvider: row.storage_provider === 'r2' ? 'r2' : 'local_preview',
        objectKey: row.object_key,
      });
    } catch {
      // best-effort object deletion
    }
    db.prepare(
      `UPDATE telegram_attachment_cache SET deleted_at = ?, updated_at = ? WHERE id = ?`
    ).run(ts, ts, row.id);
    if (admin) {
      try {
        await admin
          .from('telegram_attachment_cache')
          .update({ deleted_at: ts, updated_at: ts })
          .eq('id', row.id);
      } catch {
        // non-blocking
      }
    }
    cleaned += 1;
  }
  return cleaned;
}
