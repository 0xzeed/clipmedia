import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getInfraStatus, getSessionSecret } from './config.ts';
import { DATA_DIR } from './db.ts';

export const LOCAL_MEDIA_DIR = path.resolve(DATA_DIR, 'media');

function ensureLocalMediaDir(): void {
  if (!fs.existsSync(LOCAL_MEDIA_DIR)) {
    fs.mkdirSync(LOCAL_MEDIA_DIR, { recursive: true });
  }
}

export function createSignedLocalUploadQuery(mediaAssetId: string, ttlSeconds = 900): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`upload:${mediaAssetId}:${exp}`)
    .digest('base64url');
  return `?exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

export function verifySignedLocalUploadQuery(mediaAssetId: string, expRaw: unknown, sigRaw: unknown): boolean {
  if (typeof expRaw !== 'string' || typeof sigRaw !== 'string') return false;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`upload:${mediaAssetId}:${exp}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sigRaw);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

export function sanitizeDownloadFilename(filename: string): string {
  const base = path.basename(filename || 'video.mp4').replace(/[\r\n"\\/]+/g, '_').trim();
  return (base || 'video.mp4').slice(0, 180);
}

export function isValidWorkspaceObjectKey(workspaceId: string, objectKey: string): boolean {
  if (!workspaceId || !objectKey) return false;
  if (objectKey.includes('..') || objectKey.includes('\\') || objectKey.startsWith('/')) {
    return false;
  }
  const expectedPrefix = `workspaces/${workspaceId}/`;
  return objectKey.startsWith(expectedPrefix) && objectKey.length > expectedPrefix.length;
}

export function resolveSafeLocalPath(objectKey: string): string {
  ensureLocalMediaDir();
  const sanitizedName = path.basename(objectKey).replace(/[^a-zA-Z0-9._-]/g, '_');
  const resolved = path.resolve(LOCAL_MEDIA_DIR, sanitizedName);
  if (!resolved.startsWith(LOCAL_MEDIA_DIR + path.sep)) {
    throw new Error('Jalur file media tidak valid.');
  }
  return resolved;
}

function createR2Client(): S3Client {
  const accountId = process.env.R2_ACCOUNT_ID?.trim() || '';
  const accessKeyId = process.env.R2_ACCESS_KEY_ID?.trim() || '';
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY?.trim() || '';
  return new S3Client({
    region: 'auto',
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
  });
}

export async function createPresignedUpload(params: {
  objectKey: string;
  contentType: string;
  fileSizeBytes: number;
  baseUrl: string;
  mediaAssetId: string;
}): Promise<{ storageProvider: 'r2' | 'local_preview'; uploadUrl: string; method: 'PUT' }> {
  const infra = getInfraStatus();
  if (infra.r2Configured) {
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: params.objectKey,
      ContentType: params.contentType,
      ContentLength: params.fileSizeBytes,
    });
    const uploadUrl = await getSignedUrl(client, command, { expiresIn: 900 });
    return {
      storageProvider: 'r2',
      uploadUrl,
      method: 'PUT',
    };
  }

  return {
    storageProvider: 'local_preview',
    uploadUrl: `${params.baseUrl}/api/media/local-upload/${encodeURIComponent(params.mediaAssetId)}${createSignedLocalUploadQuery(params.mediaAssetId)}`,
    method: 'PUT',
  };
}

export async function createPresignedThumbnailUpload(params: {
  objectKey: string;
  contentType: string;
  fileSizeBytes: number;
  baseUrl: string;
  mediaAssetId: string;
}): Promise<{ storageProvider: 'r2' | 'local_preview'; uploadUrl: string; method: 'PUT' }> {
  const infra = getInfraStatus();
  if (infra.r2Configured) {
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: params.objectKey,
      ContentType: params.contentType,
      ContentLength: params.fileSizeBytes,
    });
    const uploadUrl = await getSignedUrl(client, command, { expiresIn: 900 });
    return {
      storageProvider: 'r2',
      uploadUrl,
      method: 'PUT',
    };
  }

  return {
    storageProvider: 'local_preview',
    uploadUrl: `${params.baseUrl}/api/media/local-thumbnail-upload/${encodeURIComponent(params.mediaAssetId)}${createSignedLocalUploadQuery(params.mediaAssetId)}`,
    method: 'PUT',
  };
}

export async function verifyStoredObject(params: {
  storageProvider: string;
  objectKey: string;
}): Promise<{ exists: boolean; sizeBytes?: number; contentType?: string; lastModified?: string | null }> {
  if (params.storageProvider === 'r2') {
    const infra = getInfraStatus();
    if (!infra.r2Configured) {
      throw new Error('Konfigurasi Cloudflare R2 tidak ditemukan.');
    }
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    try {
      const head = await client.send(
        new HeadObjectCommand({
          Bucket: bucket,
          Key: params.objectKey,
        })
      );
      return {
        exists: true,
        sizeBytes: head.ContentLength,
        contentType: head.ContentType,
        lastModified: head.LastModified ? head.LastModified.toISOString() : null,
      };
    } catch (err) {
      const status = (err as { $metadata?: { httpStatusCode?: number }; name?: string })?.$metadata?.httpStatusCode;
      const name = (err as { name?: string })?.name;
      if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') {
        return { exists: false };
      }
      throw err;
    }
  }

  const localPath = resolveSafeLocalPath(params.objectKey);
  if (!fs.existsSync(localPath)) {
    return { exists: false };
  }
  const stat = fs.statSync(localPath);
  return {
    exists: true,
    sizeBytes: stat.size,
    lastModified: stat.mtime.toISOString(),
  };
}

export async function getReadableMediaStream(params: {
  storageProvider: string;
  objectKey: string;
}): Promise<{ buffer: Buffer; sizeBytes: number }> {
  if (params.storageProvider === 'r2') {
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    const res = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: params.objectKey,
      })
    );
    if (!res.Body) {
      throw new Error('Objek media R2 kosong atau tidak ditemukan.');
    }
    const bytes = await res.Body.transformToByteArray();
    const buffer = Buffer.from(bytes);
    return { buffer, sizeBytes: buffer.byteLength };
  }

  const localPath = resolveSafeLocalPath(params.objectKey);
  if (!fs.existsSync(localPath)) {
    throw new Error('File media sementara tidak ditemukan di penyimpanan.');
  }
  const buffer = fs.readFileSync(localPath);
  return { buffer, sizeBytes: buffer.byteLength };
}

export async function getMediaSizeBytes(params: {
  storageProvider: string;
  objectKey: string;
}): Promise<number> {
  const info = await verifyStoredObject(params);
  if (!info.exists) {
    throw new Error('File media sementara tidak ditemukan di penyimpanan.');
  }
  return Math.max(0, Number(info.sizeBytes ?? 0));
}

export async function getMediaByteRange(params: {
  storageProvider: string;
  objectKey: string;
  start: number;
  end: number;
  knownSizeBytes?: number;
}): Promise<{ buffer: Buffer; start: number; end: number; totalSizeBytes: number }> {
  const start = Math.max(0, Math.floor(params.start));
  const end = Math.max(start, Math.floor(params.end));

  if (params.storageProvider === 'r2') {
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    const res = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: params.objectKey,
        Range: `bytes=${start}-${end}`,
      })
    );
    if (!res.Body) {
      throw new Error('Objek media R2 kosong atau tidak ditemukan saat membaca chunk.');
    }
    const bytes = await res.Body.transformToByteArray();
    const buffer = Buffer.from(bytes);
    let totalSizeBytes = params.knownSizeBytes ?? 0;
    if (res.ContentRange) {
      const m = /\/(\d+)$/.exec(res.ContentRange);
      if (m) totalSizeBytes = Number(m[1]);
    }
    if (!totalSizeBytes && res.ContentLength && start === 0) {
      totalSizeBytes = Number(res.ContentLength);
    }
    return {
      buffer,
      start,
      end: start + Math.max(0, buffer.byteLength - 1),
      totalSizeBytes: totalSizeBytes || start + buffer.byteLength,
    };
  }

  const localPath = resolveSafeLocalPath(params.objectKey);
  if (!fs.existsSync(localPath)) {
    throw new Error('File media sementara tidak ditemukan di penyimpanan.');
  }
  const stat = fs.statSync(localPath);
  const clampedEnd = Math.min(end, Math.max(0, stat.size - 1));
  const length = Math.max(0, clampedEnd - start + 1);
  const buffer = Buffer.alloc(length);
  const fd = fs.openSync(localPath, 'r');
  try {
    if (length > 0) {
      fs.readSync(fd, buffer, 0, length, start);
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    buffer,
    start,
    end: clampedEnd,
    totalSizeBytes: stat.size,
  };
}

export const DEFAULT_PUBLISHING_SIGNED_URL_TTL_SECONDS = 24 * 3600; // 24 hours default for external platform ingestion
export const MIN_PUBLISHING_SIGNED_URL_TTL_SECONDS = 300; // 5 minutes floor
export const MAX_R2_SIGNED_URL_TTL_SECONDS = 7 * 24 * 3600; // 7 days (Cloudflare R2 SigV4 maximum)

/**
 * Returns the configured presigned GET URL lifetime (seconds) for external publishing
 * platforms (e.g. Instagram Reels ingestion). Configurable via IG_PRESIGNED_URL_TTL_SECONDS
 * or R2_PUBLISH_URL_TTL_SECONDS; defaults to 86400 seconds (24 hours).
 */
export function getPublishingSignedUrlTtlSeconds(): number {
  const raw =
    process.env.IG_PRESIGNED_URL_TTL_SECONDS?.trim() ||
    process.env.R2_PUBLISH_URL_TTL_SECONDS?.trim() ||
    '';
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed > 0) {
    return Math.max(
      MIN_PUBLISHING_SIGNED_URL_TTL_SECONDS,
      Math.min(MAX_R2_SIGNED_URL_TTL_SECONDS, Math.floor(parsed))
    );
  }
  return DEFAULT_PUBLISHING_SIGNED_URL_TTL_SECONDS;
}

/**
 * Strips all AWS/R2 SigV4 credentials, signatures, and secret query tokens from a URL
 * before logging or storing diagnostic metadata.
 */
export function sanitizeSignedUrlForLogs(urlStr: string): string {
  try {
    const parsed = new URL(urlStr);
    const redactedKeys = [
      'X-Amz-Signature',
      'X-Amz-Credential',
      'X-Amz-Security-Token',
      'X-Amz-SignedHeaders',
      'sig',
      'signature',
      'token',
      'access_token',
      'AWSAccessKeyId',
    ];
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (redactedKeys.some((rk) => rk.toLowerCase() === key.toLowerCase())) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return '[INVALID_URL]';
  }
}

export interface R2SignedUrlErrorClassification {
  code:
    | 'R2_OBJECT_NOT_FOUND'
    | 'IG_MEDIA_URL_EXPIRED'
    | 'R2_INVALID_SIGNATURE'
    | 'R2_HTTP_METHOD_MISMATCH'
    | 'R2_PERMISSION_DENIED'
    | 'IG_MEDIA_URL_UNREACHABLE';
  r2ErrorCode: string | null;
  message: string;
  transient: boolean;
  actionRequired: boolean;
}

/**
 * Parses Cloudflare R2 / S3 XML error responses and HTTP status codes to accurately
 * distinguish object missing, expired URL, invalid signature, HTTP method mismatch,
 * and bucket/key permission errors instead of mislabeling every HTTP 403 as expired.
 */
export function classifyR2SignedUrlHttpError(params: {
  httpStatus: number;
  responseBody?: string | null;
  requestMethod: string;
  signedMethod: string;
  urlRemainingSeconds?: number | null;
}): R2SignedUrlErrorClassification {
  const { httpStatus, requestMethod, signedMethod, urlRemainingSeconds } = params;
  const body = (params.responseBody || '').slice(0, 4096);
  const codeMatch = /<Code>\s*([^<\s]+)\s*<\/Code>/i.exec(body);
  const msgMatch = /<Message>\s*([^<]+)\s*<\/Message>/i.exec(body);
  const r2ErrorCode = codeMatch ? codeMatch[1].trim() : null;
  const r2Message = msgMatch ? msgMatch[1].trim() : '';
  const combined = `${r2ErrorCode || ''} ${r2Message} ${body}`.toLowerCase();

  const reqMethod = requestMethod.toUpperCase();
  const sigMethod = signedMethod.toUpperCase();

  // 1. Object missing in R2
  if (httpStatus === 404 || r2ErrorCode === 'NoSuchKey' || r2ErrorCode === 'NotFound') {
    return {
      code: 'R2_OBJECT_NOT_FOUND',
      r2ErrorCode: r2ErrorCode || 'NoSuchKey',
      message: `Objek video tidak ditemukan di bucket Cloudflare R2 (HTTP ${httpStatus}${r2ErrorCode ? ` / ${r2ErrorCode}` : ''}).`,
      transient: false,
      actionRequired: false,
    };
  }

  // 2. Explicit HTTP method mismatch (e.g. HEAD sent against a GET-signed SigV4 URL)
  if (httpStatus === 403 && reqMethod !== sigMethod) {
    return {
      code: 'R2_HTTP_METHOD_MISMATCH',
      r2ErrorCode: r2ErrorCode || 'SignatureDoesNotMatch',
      message: `Ketidakcocokan metode HTTP saat memvalidasi presigned URL Cloudflare R2: permintaan menggunakan ${reqMethod}, sedangkan URL ditandatangani untuk ${sigMethod} (HTTP 403).`,
      transient: true,
      actionRequired: false,
    };
  }

  // 3. Explicitly expired presigned URL (RequestExpired XML or verified X-Amz-Date + X-Amz-Expires <= 0)
  if (
    r2ErrorCode === 'RequestExpired' ||
    r2ErrorCode === 'ExpiredToken' ||
    (httpStatus === 403 && /request has expired|url.*expired|expired.*request/i.test(combined)) ||
    (httpStatus === 403 && urlRemainingSeconds !== null && urlRemainingSeconds !== undefined && urlRemainingSeconds <= 0)
  ) {
    return {
      code: 'IG_MEDIA_URL_EXPIRED',
      r2ErrorCode: r2ErrorCode || 'RequestExpired',
      message: `Presigned URL media Cloudflare R2 sudah kedaluwarsa (HTTP ${httpStatus}). ClipMedia akan membuat URL bertanda tangan baru saat percobaan ulang.`,
      transient: true,
      actionRequired: false,
    };
  }

  // 4. Invalid SigV4 signature (SignatureDoesNotMatch or Malformed/Invalid signature)
  if (
    r2ErrorCode === 'SignatureDoesNotMatch' ||
    r2ErrorCode === 'InvalidArgument' ||
    (httpStatus === 403 && /signaturedoesnotmatch|signature we calculated does not match/i.test(combined))
  ) {
    return {
      code: 'R2_INVALID_SIGNATURE',
      r2ErrorCode: r2ErrorCode || 'SignatureDoesNotMatch',
      message: `Tanda tangan (SigV4 signature) presigned URL Cloudflare R2 ditolak (HTTP ${httpStatus} / ${r2ErrorCode || 'SignatureDoesNotMatch'}). Periksa kecocokan metode HTTP (${reqMethod}), encoding URL, dan kredensial R2_SECRET_ACCESS_KEY.`,
      transient: false,
      actionRequired: true,
    };
  }

  // 5. Permission / Credential / Bucket access denied
  if (
    httpStatus === 403 ||
    httpStatus === 401 ||
    r2ErrorCode === 'AccessDenied' ||
    r2ErrorCode === 'InvalidAccessKeyId'
  ) {
    return {
      code: 'R2_PERMISSION_DENIED',
      r2ErrorCode: r2ErrorCode || `HTTP_${httpStatus}`,
      message: `Cloudflare R2 menolak izin akses objek media (HTTP ${httpStatus}${r2ErrorCode ? ` / ${r2ErrorCode}` : ''}). Periksa izin baca (Object Read) pada API Token R2 dan nama bucket.`,
      transient: false,
      actionRequired: true,
    };
  }

  // 6. Other transient / network / 5xx status
  return {
    code: 'IG_MEDIA_URL_UNREACHABLE',
    r2ErrorCode,
    message: `URL media Cloudflare R2 mengembalikan HTTP ${httpStatus} saat pemeriksaan (${reqMethod}).`,
    transient: httpStatus >= 500 || httpStatus === 429 || httpStatus === 408,
    actionRequired: false,
  };
}

export async function getTemporaryDownloadUrl(params: {
  storageProvider: string;
  objectKey: string;
  baseUrl: string;
  mediaAssetId: string;
  expiresInSeconds?: number;
  downloadFilename?: string | null;
}): Promise<string> {
  const result = await getTemporaryDownloadUrlWithMeta(params);
  return result.url;
}

export async function getTemporaryDownloadUrlWithMeta(params: {
  storageProvider: string;
  objectKey: string;
  baseUrl: string;
  mediaAssetId: string;
  expiresInSeconds?: number;
  downloadFilename?: string | null;
}): Promise<{ url: string; signedMethod: 'GET'; expiresInSeconds: number; expiresAt: string }> {
  // Default 2 hours (7200s); callers like Instagram Reels pass getPublishingSignedUrlTtlSeconds()
  // (default 24 hours / 86400s, configurable up to 7 days) so Meta's async fetcher & transcoder
  // never encounter mid-processing URL expiration.
  const ttl = Math.max(60, Math.min(MAX_R2_SIGNED_URL_TTL_SECONDS, Math.floor(params.expiresInSeconds ?? 7200)));
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  const safeDownloadName = params.downloadFilename
    ? sanitizeDownloadFilename(params.downloadFilename)
    : null;

  if (params.storageProvider === 'r2') {
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: params.objectKey,
      ...(safeDownloadName
        ? {
            ResponseContentDisposition: `attachment; filename="${safeDownloadName}"`,
          }
        : {}),
    });
    // Preserve the exact SigV4 GET presigned URL without altering query parameters or encoding.
    const url = await getSignedUrl(client, command, { expiresIn: ttl });
    return { url, signedMethod: 'GET', expiresInSeconds: ttl, expiresAt };
  }
  const downloadParam = safeDownloadName ? '?download=1' : '';
  return {
    url: `${params.baseUrl}/api/media/preview/${encodeURIComponent(params.mediaAssetId)}${downloadParam}`,
    signedMethod: 'GET',
    expiresInSeconds: ttl,
    expiresAt,
  };
}

export async function deleteStoredObject(params: {
  storageProvider: string;
  objectKey: string;
}): Promise<void> {
  if (params.storageProvider === 'r2') {
    const infra = getInfraStatus();
    if (!infra.r2Configured) return;
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    await client.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: params.objectKey,
      })
    );
    return;
  }

  const localPath = resolveSafeLocalPath(params.objectKey);
  if (fs.existsSync(localPath)) {
    fs.unlinkSync(localPath);
  }
}

export async function deleteStoredObjectVerified(params: {
  storageProvider: string;
  objectKey: string;
}): Promise<{ deleted: boolean; existedBefore: boolean; alreadyMissing: boolean; error?: string }> {
  if (params.storageProvider === 'r2') {
    const infra = getInfraStatus();
    if (!infra.r2Configured) {
      return {
        deleted: false,
        existedBefore: false,
        alreadyMissing: false,
        error: 'Konfigurasi Cloudflare R2 tidak tersedia untuk memverifikasi penghapusan objek.',
      };
    }

    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    try {
      const before = await verifyStoredObject(params);
      await client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: params.objectKey,
        })
      );
      const after = await verifyStoredObject(params);
      if (after.exists) {
        return {
          deleted: false,
          existedBefore: before.exists,
          alreadyMissing: false,
          error: 'Objek masih ditemukan di Cloudflare R2 setelah permintaan penghapusan.',
        };
      }
      return { deleted: true, existedBefore: before.exists, alreadyMissing: !before.exists };
    } catch (err) {
      return {
        deleted: false,
        existedBefore: true,
        alreadyMissing: false,
        error: err instanceof Error ? err.message : 'Gagal menghapus atau memverifikasi penghapusan objek di R2.',
      };
    }
  }

  try {
    const localPath = resolveSafeLocalPath(params.objectKey);
    const existedBefore = fs.existsSync(localPath);
    if (existedBefore) {
      fs.unlinkSync(localPath);
    }
    const stillExists = fs.existsSync(localPath);
    if (stillExists) {
      return {
        deleted: false,
        existedBefore,
        alreadyMissing: false,
        error: 'File lokal masih ada setelah penghapusan.',
      };
    }
    return { deleted: true, existedBefore, alreadyMissing: !existedBefore };
  } catch (err) {
    return {
      deleted: false,
      existedBefore: true,
      alreadyMissing: false,
      error: err instanceof Error ? err.message : 'Gagal menghapus file lokal.',
    };
  }
}

export interface StoredObjectListingItem {
  key: string;
  sizeBytes: number;
  lastModified: string | null;
  eTag?: string | null;
}

export async function listStoredObjectsPaginated(params: {
  workspaceId: string;
  prefix?: string;
  maxObjects?: number;
}): Promise<{
  storageProvider: 'r2' | 'local_preview';
  prefix: string;
  objects: StoredObjectListingItem[];
  pagesScanned: number;
  truncated: boolean;
}> {
  const workspacePrefix = `workspaces/${params.workspaceId}/`;
  const effectivePrefix =
    params.prefix && params.prefix.startsWith(workspacePrefix) ? params.prefix : workspacePrefix;
  const maxObjects = Math.max(100, Math.min(20_000, params.maxObjects ?? 5_000));
  const infra = getInfraStatus();

  if (infra.r2Configured) {
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    const objects: StoredObjectListingItem[] = [];
    let continuationToken: string | undefined;
    let pagesScanned = 0;
    let truncated = false;

    do {
      pagesScanned += 1;
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: effectivePrefix,
          MaxKeys: 1000,
          ContinuationToken: continuationToken,
        })
      );

      for (const item of res.Contents || []) {
        if (!item.Key) continue;
        objects.push({
          key: item.Key,
          sizeBytes: Number(item.Size ?? 0),
          lastModified: item.LastModified ? item.LastModified.toISOString() : null,
          eTag: item.ETag ?? null,
        });
        if (objects.length >= maxObjects) {
          truncated = Boolean(res.IsTruncated);
          break;
        }
      }

      if (objects.length >= maxObjects) break;
      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);

    return {
      storageProvider: 'r2',
      prefix: effectivePrefix,
      objects,
      pagesScanned,
      truncated,
    };
  }

  ensureLocalMediaDir();
  const entries = fs.readdirSync(LOCAL_MEDIA_DIR, { withFileTypes: true });
  const objects: StoredObjectListingItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.resolve(LOCAL_MEDIA_DIR, entry.name);
    const stat = fs.statSync(fullPath);
    const syntheticKey = entry.name.startsWith('thumb_')
      ? `${workspacePrefix}thumbnails/${entry.name}`
      : `${workspacePrefix}${entry.name}`;
    objects.push({
      key: syntheticKey,
      sizeBytes: stat.size,
      lastModified: stat.mtime.toISOString(),
      eTag: null,
    });
  }

  return {
    storageProvider: 'local_preview',
    prefix: effectivePrefix,
    objects,
    pagesScanned: 1,
    truncated: false,
  };
}

export interface R2TestResult {
  configured: boolean;
  ok: boolean;
  bucketExists: boolean;
  readWriteProbeReady: boolean;
  presignReady: boolean;
  directUploadOk: boolean;
  signedPreviewOk: boolean;
  deleteObjectOk: boolean;
  latencyMs: number | null;
  bucket: string | null;
  endpoint: string | null;
  message: string;
}

export async function testR2Connection(): Promise<R2TestResult> {
  const infra = getInfraStatus();
  const accountId = process.env.R2_ACCOUNT_ID?.trim() || null;
  const bucket = process.env.R2_BUCKET_NAME?.trim() || null;
  const endpoint = accountId ? `https://${accountId}.r2.cloudflarestorage.com` : null;

  if (!infra.r2Configured || !accountId || !bucket) {
    return {
      configured: false,
      ok: false,
      bucketExists: false,
      readWriteProbeReady: false,
      presignReady: false,
      directUploadOk: false,
      signedPreviewOk: false,
      deleteObjectOk: false,
      latencyMs: null,
      bucket,
      endpoint,
      message: 'Variabel R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, atau R2_BUCKET_NAME belum lengkap.',
    };
  }

  const startedAt = Date.now();
  const client = createR2Client();
  const probeKey = `_diagnostics/clipmedia-probe-${Date.now()}.mp4`;
  const probePayload = Buffer.from('clipmedia-r2-probe-mp4');
  let bucketExists = false;
  let presignReady = false;
  let directUploadOk = false;
  let signedPreviewOk = false;
  let deleteObjectOk = false;

  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    bucketExists = true;
    await client.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }));

    const testPut = new PutObjectCommand({
      Bucket: bucket,
      Key: probeKey,
      ContentType: 'video/mp4',
      ContentLength: probePayload.byteLength,
    });
    const signedPutUrl = await getSignedUrl(client, testPut, { expiresIn: 120 });
    presignReady = signedPutUrl.startsWith('https://');

    // 1. Direct upload via presigned PUT URL
    const putResp = await fetch(signedPutUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(probePayload.byteLength),
      },
      body: new Uint8Array(probePayload),
      signal: AbortSignal.timeout(20_000),
    });
    if (!putResp.ok) {
      const errTxt = (await putResp.text()).slice(0, 160);
      throw new Error(`Upload langsung presigned PUT gagal (HTTP ${putResp.status}): ${errTxt}`);
    }
    directUploadOk = true;

    // 2. Preview via signed GET URL
    const signedGetUrl = await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: bucket, Key: probeKey }),
      { expiresIn: 120 }
    );
    const getResp = await fetch(signedGetUrl, { signal: AbortSignal.timeout(20_000) });
    if (!getResp.ok) {
      throw new Error(`Preview signed GET URL gagal (HTTP ${getResp.status}).`);
    }
    const downloaded = Buffer.from(await getResp.arrayBuffer());
    if (!downloaded.equals(probePayload)) {
      throw new Error('Isi objek preview R2 tidak sesuai dengan payload uji.');
    }
    signedPreviewOk = true;

    // 3. Delete temporary probe object and confirm absence
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: probeKey }));
    try {
      await client.send(new HeadObjectCommand({ Bucket: bucket, Key: probeKey }));
      throw new Error('Objek probe R2 masih ditemukan setelah DeleteObjectCommand.');
    } catch (headErr) {
      const status = (headErr as { $metadata?: { httpStatusCode?: number }; name?: string })?.$metadata?.httpStatusCode;
      const name = (headErr as { name?: string })?.name;
      if (status === 404 || name === 'NotFound' || name === 'NoSuchKey') {
        deleteObjectOk = true;
      } else {
        throw headErr;
      }
    }

    const latencyMs = Date.now() - startedAt;
    return {
      configured: true,
      ok: true,
      bucketExists,
      readWriteProbeReady: true,
      presignReady,
      directUploadOk,
      signedPreviewOk,
      deleteObjectOk,
      latencyMs,
      bucket,
      endpoint,
      message: `Bucket R2 "${bucket}" lolos uji presign PUT, upload langsung, preview signed URL, dan penghapusan (${latencyMs}ms).`,
    };
  } catch (err) {
    // Best-effort cleanup of probe object if left behind
    if (directUploadOk && !deleteObjectOk) {
      try {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: probeKey }));
      } catch {
        // Ignore cleanup error
      }
    }
    const latencyMs = Date.now() - startedAt;
    return {
      configured: true,
      ok: false,
      bucketExists,
      readWriteProbeReady: directUploadOk && signedPreviewOk && deleteObjectOk,
      presignReady,
      directUploadOk,
      signedPreviewOk,
      deleteObjectOk,
      latencyMs,
      bucket,
      endpoint,
      message: err instanceof Error ? err.message : 'Gagal menguji koneksi Cloudflare R2.',
    };
  }
}

export function buildR2CorsPolicy(origins: string[]): Array<{
  AllowedOrigins: string[];
  AllowedMethods: string[];
  AllowedHeaders: string[];
  ExposeHeaders: string[];
  MaxAgeSeconds: number;
}> {
  const uniqueOrigins = Array.from(new Set(origins.map((o) => o.trim()).filter(Boolean)));
  return [
    {
      AllowedOrigins: uniqueOrigins,
      AllowedMethods: ['PUT', 'GET', 'HEAD'],
      AllowedHeaders: ['*', 'Content-Type', 'Content-Length', 'Range'],
      ExposeHeaders: ['ETag', 'Content-Length', 'Content-Type', 'Accept-Ranges', 'Content-Range', 'Content-Disposition'],
      MaxAgeSeconds: 3600,
    },
  ];
}
