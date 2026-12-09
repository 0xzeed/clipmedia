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

export async function verifyStoredObject(params: {
  storageProvider: string;
  objectKey: string;
}): Promise<{ exists: boolean; sizeBytes?: number }> {
  if (params.storageProvider === 'r2') {
    const infra = getInfraStatus();
    if (!infra.r2Configured) {
      throw new Error('Konfigurasi Cloudflare R2 tidak ditemukan.');
    }
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    const head = await client.send(
      new HeadObjectCommand({
        Bucket: bucket,
        Key: params.objectKey,
      })
    );
    return { exists: true, sizeBytes: head.ContentLength };
  }

  const localPath = resolveSafeLocalPath(params.objectKey);
  if (!fs.existsSync(localPath)) {
    return { exists: false };
  }
  const stat = fs.statSync(localPath);
  return { exists: true, sizeBytes: stat.size };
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

export async function getTemporaryDownloadUrl(params: {
  storageProvider: string;
  objectKey: string;
  baseUrl: string;
  mediaAssetId: string;
  expiresInSeconds?: number;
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
}): Promise<{ url: string; expiresInSeconds: number; expiresAt: string }> {
  // Default 2 hours (7200s); callers like Instagram Reels pass 14400s (4 hours)
  // so Meta's async fetcher & transcoder never encounter mid-processing URL expiration.
  const ttl = Math.max(300, Math.min(86400, Math.floor(params.expiresInSeconds ?? 7200)));
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
  if (params.storageProvider === 'r2') {
    const client = createR2Client();
    const bucket = process.env.R2_BUCKET_NAME!.trim();
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: params.objectKey,
    });
    const url = await getSignedUrl(client, command, { expiresIn: ttl });
    return { url, expiresInSeconds: ttl, expiresAt };
  }
  return {
    url: `${params.baseUrl}/api/media/preview/${encodeURIComponent(params.mediaAssetId)}`,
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
      AllowedHeaders: ['*'],
      ExposeHeaders: ['ETag', 'Content-Length', 'Content-Type'],
      MaxAgeSeconds: 3600,
    },
  ];
}
