/**
 * ClipMedia — Chunked Resumable Upload State Machines for YouTube Shorts & Facebook Reels
 *
 * Designed for short-lived serverless workers (Vercel 60s maxDuration):
 * - Never loads a 100+ MB file into memory at once.
 * - Executes ONE small chunk or lifecycle step per invocation (16 MB default chunk,
 *   multiple of 256 KB required by YouTube Data API v3).
 * - Persists resumable session URI / video_id + confirmed byte offset in publish_jobs.
 * - Queries the platform's confirmed offset on retry/recovery so uploads resume instead of
 *   restarting from byte 0 or creating duplicate posts.
 * - Caps automatic stale-lock recoveries at MAX_RESUMABLE_RECOVERY_COUNT (5) before
 *   moving the job to Action Required with a clear message.
 */

import { nowIso } from './db.ts';
import { getMediaByteRange, getMediaSizeBytes } from './storage.ts';
import {
  classifyPlatformApiError,
  executeWithPlatformAuth,
  updateAccountAuthStateAuthoritative,
} from './tokenManager.ts';
import type { ValidTokenContext } from './tokenManager.ts';
import type { InstagramStepPending } from './instagramPublisher.ts';

const ALIGN_256KB = 256 * 1024;
const DEFAULT_CHUNK_BYTES = 16 * 1024 * 1024; // 16 MB (64 * 256 KB)
const MIN_CHUNK_BYTES = 1 * 1024 * 1024;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
export const MAX_RESUMABLE_RECOVERY_COUNT = 5;
export const RESUMABLE_LOCK_LEASE_SECONDS = 600; // 10 minutes
const CHUNK_TIMEOUT_MS = 35_000;

export function getResumableChunkSizeBytes(): number {
  const raw = Number(process.env.RESUMABLE_UPLOAD_CHUNK_BYTES);
  const clamped = Number.isFinite(raw)
    ? Math.max(MIN_CHUNK_BYTES, Math.min(MAX_CHUNK_BYTES, Math.floor(raw)))
    : DEFAULT_CHUNK_BYTES;
  return Math.max(ALIGN_256KB, Math.floor(clamped / ALIGN_256KB) * ALIGN_256KB);
}

export interface ResumableUploadState {
  platform: 'youtube' | 'facebook';
  phase: 'uploading' | 'ready_to_finish';
  uploadUrl: string;
  totalBytes: number;
  offset: number;
  chunkSizeBytes: number;
  recoveryCount: number;
  videoId?: string;
  pageId?: string;
  mimeType?: string;
  startedAt: string;
  lastChunkAt?: string;
}

export interface ResumableStepJobContext {
  id: string;
  workspace_id: string;
  social_account_id: string;
  external_container_id?: string | null;
  processing_started_at?: string | null;
  processing_attempts?: number | null;
  publish_submitted_at?: string | null;
  provider_metadata_json?: string | null;
}

export interface ResumableStepMediaContext {
  storage_provider: string;
  object_key: string;
  mime_type: string;
  file_size_bytes: number;
}

export interface ResumableStepCallbacks {
  onLog: (level: 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>) => void;
  onPersistRemote: (patch: Record<string, unknown>) => Promise<void>;
  onError: (params: {
    tokenCtx: ValidTokenContext;
    httpStatus?: number;
    rawBody?: string;
    parsedBody?: Record<string, unknown> | null;
    fallbackCode: string;
    fallbackMessage: string;
    clearContainer?: boolean;
    providerMetadataPatch?: Record<string, unknown>;
  }) => Promise<never>;
  throwAdapterError: (
    message: string,
    opts: {
      code: string;
      transient?: boolean;
      actionRequired?: boolean;
      httpStatus?: number;
      clearContainer?: boolean;
      providerMetadataPatch?: Record<string, unknown>;
    }
  ) => never;
}

export type ResumableStepResult =
  | InstagramStepPending
  | {
      outcome: 'published';
      platformPostId: string;
      publishedUrl: string;
      reconciled?: boolean;
      providerMetadataPatch: Record<string, unknown>;
    };

function parseProviderMeta(raw?: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function getResumableState(rawMeta?: string | null): ResumableUploadState | null {
  const meta = parseProviderMeta(rawMeta);
  const res = meta.resumable;
  if (!res || typeof res !== 'object') return null;
  const r = res as Record<string, unknown>;
  if ((r.platform !== 'youtube' && r.platform !== 'facebook') || typeof r.uploadUrl !== 'string') {
    return null;
  }
  return {
    platform: r.platform,
    phase: r.phase === 'ready_to_finish' ? 'ready_to_finish' : 'uploading',
    uploadUrl: r.uploadUrl,
    totalBytes: Number(r.totalBytes || 0),
    offset: Math.max(0, Number(r.offset || 0)),
    chunkSizeBytes: Math.max(ALIGN_256KB, Number(r.chunkSizeBytes || getResumableChunkSizeBytes())),
    recoveryCount: Math.max(0, Number(r.recoveryCount || 0)),
    videoId: typeof r.videoId === 'string' ? r.videoId : undefined,
    pageId: typeof r.pageId === 'string' ? r.pageId : undefined,
    mimeType: typeof r.mimeType === 'string' ? r.mimeType : undefined,
    startedAt: typeof r.startedAt === 'string' ? r.startedAt : nowIso(),
    lastChunkAt: typeof r.lastChunkAt === 'string' ? r.lastChunkAt : undefined,
  };
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUploadStage(platformLabel: string, offset: number, total: number): {
  stage: string;
  pct: number;
  statusTag: string;
} {
  const ratio = total > 0 ? Math.min(1, Math.max(0, offset / total)) : 0;
  const uploadPct = Math.round(ratio * 100);
  const jobPct = Math.min(94, Math.max(5, Math.round(5 + ratio * 88)));
  return {
    stage: `Upload ${platformLabel} (${uploadPct}% · ${formatMb(offset)}/${formatMb(total)})`,
    pct: jobPct,
    statusTag: `UPLOADING_${uploadPct}PCT`,
  };
}

function parseYouTubeRangeHeader(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const m = /bytes=\d+-(\d+)/i.exec(rangeHeader);
  if (!m) return null;
  const lastByte = Number(m[1]);
  return Number.isFinite(lastByte) && lastByte >= 0 ? lastByte + 1 : null;
}

function isValidYouTubeUploadUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.protocol === 'https:' && u.hostname.endsWith('.googleapis.com');
  } catch {
    return false;
  }
}

function isValidFacebookUploadUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr);
    return u.protocol === 'https:' && (u.hostname.endsWith('.facebook.com') || u.hostname === 'rupload.facebook.com');
  } catch {
    return false;
  }
}

async function resolveTotalBytes(media: ResumableStepMediaContext): Promise<number> {
  try {
    const headSize = await getMediaSizeBytes({
      storageProvider: media.storage_provider,
      objectKey: media.object_key,
    });
    if (headSize > 0) return headSize;
  } catch {
    // Fallback to DB size metadata if HEAD fails momentarily
  }
  const fallback = Number(media.file_size_bytes || 0);
  if (fallback > 0) return fallback;
  throw new Error('Ukuran file media tidak dapat ditentukan sebelum memulai upload resumable.');
}

function buildHeartbeatLeaseIso(): string {
  return new Date(Date.now() + RESUMABLE_LOCK_LEASE_SECONDS * 1000).toISOString();
}

function buildPendingResult(params: {
  containerId: string;
  stage: string;
  statusTag: string;
  pct: number;
  startedAt: string;
  attempts: number;
  publishSubmittedAt: string | null;
  message: string;
  resumable: ResumableUploadState;
}): InstagramStepPending {
  const ts = nowIso();
  return {
    outcome: 'pending_processing',
    status: 'Processing',
    processingStage: params.stage as InstagramStepPending['processingStage'],
    progressPct: params.pct,
    containerId: params.containerId,
    containerStatus: params.statusTag,
    processingStartedAt: params.startedAt,
    lastCheckedAt: ts,
    nextCheckAt: new Date(Date.now() + 5_000).toISOString(),
    processingAttempts: params.attempts,
    publishSubmittedAt: params.publishSubmittedAt,
    message: params.message,
    providerMetadataPatch: { resumable: params.resumable },
  };
}

// =============================================================================
// YOUTUBE SHORTS — CHUNKED RESUMABLE UPLOAD
// =============================================================================
export async function executeYouTubeResumableStep(params: {
  job: ResumableStepJobContext;
  media: ResumableStepMediaContext;
  snippetPayload: Record<string, unknown>;
  privacyStatus: string;
  callbacks: ResumableStepCallbacks;
}): Promise<ResumableStepResult> {
  const { job, media, snippetPayload, privacyStatus, callbacks } = params;
  const chunkSizeBytes = getResumableChunkSizeBytes();
  const baseAttempts = Number(job.processing_attempts || 0);
  let state = getResumableState(job.provider_metadata_json);
  if (state && state.platform !== 'youtube') state = null;

  if (state && state.recoveryCount >= MAX_RESUMABLE_RECOVERY_COUNT) {
    callbacks.throwAdapterError(
      `Unggahan YouTube terhenti berulang kali (${state.recoveryCount}x pemulihan otomatis) tanpa selesai. Silakan periksa file video dan ulangi publikasi secara manual.`,
      {
        code: 'MAX_RECOVERY_EXCEEDED',
        transient: false,
        actionRequired: true,
        clearContainer: true,
        providerMetadataPatch: { resumable: null },
      }
    );
  }

  let validatedTokenCtx: ValidTokenContext | null = null;
  const containerId = job.external_container_id || `yt_resumable:${job.id.slice(0, 8)}`;

  // Step 1: Initiate resumable upload session if none exists yet
  if (!state) {
    const totalBytes = await resolveTotalBytes(media);
    const initResult = await executeWithPlatformAuth<{ uploadUrl: string }>({
      socialAccountId: job.social_account_id,
      platform: 'youtube',
      stage: 'publish',
      allowRetryAfterRefresh: true,
      execute: async (ctx) => {
        const initResp = await fetch(
          'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ctx.accessToken}`,
              'Content-Type': 'application/json; charset=UTF-8',
              'X-Upload-Content-Length': String(totalBytes),
              'X-Upload-Content-Type': media.mime_type || 'video/mp4',
            },
            body: JSON.stringify({
              snippet: snippetPayload,
              status: {
                privacyStatus: privacyStatus === 'followers_only' ? 'unlisted' : privacyStatus,
                selfDeclaredMadeForKids: false,
              },
            }),
            signal: AbortSignal.timeout(20_000),
          }
        );

        if (!initResp.ok) {
          const rawBody = await initResp.text();
          return { ok: false, httpStatus: initResp.status, rawBody };
        }

        const uploadLocation = initResp.headers.get('location') || '';
        if (!isValidYouTubeUploadUrl(uploadLocation)) {
          callbacks.throwAdapterError(
            'YouTube tidak mengembalikan header lokasi unggahan HTTPS googleapis.com yang valid.',
            { code: 'YOUTUBE_MISSING_LOCATION', transient: true }
          );
        }
        return { ok: true, data: { uploadUrl: uploadLocation } };
      },
    });

    validatedTokenCtx = initResult.tokenCtx;
    if (initResult.tokenCtx.refreshed) {
      callbacks.onLog('info', 'Token OAuth YouTube diperbarui otomatis sebelum memulai sesi resumable.');
    }

    const startedAt = job.processing_started_at || nowIso();
    state = {
      platform: 'youtube',
      phase: 'uploading',
      uploadUrl: initResult.data.uploadUrl,
      totalBytes,
      offset: 0,
      chunkSizeBytes,
      recoveryCount: 0,
      mimeType: media.mime_type || 'video/mp4',
      startedAt,
    };

    const metaMerged = { ...parseProviderMeta(job.provider_metadata_json), resumable: state };
    const stageInfo = formatUploadStage('YouTube', 0, totalBytes);
    await callbacks.onPersistRemote({
      status: 'Processing',
      processing_stage: stageInfo.stage,
      progress_pct: stageInfo.pct,
      external_container_id: containerId,
      external_container_status: 'SESSION_INIT',
      processing_started_at: startedAt,
      last_checked_at: nowIso(),
      worker_lock_expires_at: buildHeartbeatLeaseIso(),
      provider_metadata: metaMerged,
      updated_at: nowIso(),
    });

    callbacks.onLog('info', `Sesi upload resumable YouTube dimulai (${formatMb(totalBytes)}).`, {
      totalBytes,
      chunkSizeBytes,
    });

    // Large files (>1 chunk): stop after init step so session URI is durably committed before bytes transfer
    if (totalBytes > chunkSizeBytes) {
      return buildPendingResult({
        containerId,
        stage: stageInfo.stage,
        statusTag: 'SESSION_INIT',
        pct: stageInfo.pct,
        startedAt,
        attempts: baseAttempts + 1,
        publishSubmittedAt: job.publish_submitted_at ?? null,
        message: 'Sesi upload resumable YouTube berhasil dibuat; chunk pertama dijadwalkan.',
        resumable: state,
      });
    }
  } else {
    // Validate existing resumable URI before resuming
    if (!isValidYouTubeUploadUrl(state.uploadUrl)) {
      callbacks.throwAdapterError(
        'Session URI upload resumable YouTube tersimpan tidak valid.',
        {
          code: 'YOUTUBE_INVALID_SESSION_URI',
          transient: true,
          clearContainer: true,
          providerMetadataPatch: { resumable: null },
        }
      );
    }

    // Query authoritative offset from YouTube before sending the next chunk (prevents restarting or duplicating)
    let sessionExpired = false;
    try {
      const statusResp = await fetch(state.uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': '0',
          'Content-Range': `bytes */${state.totalBytes}`,
        },
        signal: AbortSignal.timeout(15_000),
      });

      if (statusResp.status === 200 || statusResp.status === 201) {
        const raw = await statusResp.text();
        let parsed: { id?: string } = {};
        try {
          parsed = JSON.parse(raw);
        } catch {
          // non-json
        }
        if (parsed.id) {
          callbacks.onLog('info', 'YouTube mengonfirmasi upload resumable sudah selesai (reconciled).', {
            videoId: parsed.id,
          });
          return {
            outcome: 'published',
            platformPostId: parsed.id,
            publishedUrl: `https://youtube.com/shorts/${parsed.id}`,
            reconciled: true,
            providerMetadataPatch: { resumable: null, youtubeVideoId: parsed.id },
          };
        }
      } else if (statusResp.status === 308) {
        const serverOffset = parseYouTubeRangeHeader(statusResp.headers.get('range'));
        if (serverOffset !== null && serverOffset >= 0 && serverOffset <= state.totalBytes) {
          if (serverOffset !== state.offset) {
            callbacks.onLog(
              'info',
              `Offset upload YouTube disinkronkan dari server: ${formatMb(state.offset)} → ${formatMb(serverOffset)}.`
            );
          }
          state.offset = serverOffset;
        }
      } else if (statusResp.status === 404 || statusResp.status === 410) {
        sessionExpired = true;
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'PublishAdapterError') throw err;
      // Non-fatal network blip during offset query: keep saved offset and proceed to chunk or retry
    }

    if (sessionExpired) {
      callbacks.throwAdapterError(
        'Sesi upload resumable YouTube telah kedaluwarsa. Sesi baru akan dibuat pada percobaan ulang berikutnya.',
        {
          code: 'YOUTUBE_SESSION_EXPIRED',
          transient: true,
          clearContainer: true,
          providerMetadataPatch: { resumable: null },
        }
      );
    }
  }

  // Step 2: Upload exactly ONE byte range chunk
  const startByte = state.offset;
  const endByte = Math.min(state.totalBytes - 1, startByte + state.chunkSizeBytes - 1);
  const { buffer: chunkBuf } = await getMediaByteRange({
    storageProvider: media.storage_provider,
    objectKey: media.object_key,
    start: startByte,
    end: endByte,
    knownSizeBytes: state.totalBytes,
  });

  if (chunkBuf.byteLength === 0) {
    callbacks.throwAdapterError(
      'Chunk media kosong saat mengunggah ke YouTube.',
      { code: 'EMPTY_MEDIA_CHUNK', transient: true }
    );
  }

  const actualEnd = startByte + chunkBuf.byteLength - 1;
  const putResp = await fetch(state.uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Length': String(chunkBuf.byteLength),
      'Content-Type': state.mimeType || media.mime_type || 'video/mp4',
      'Content-Range': `bytes ${startByte}-${actualEnd}/${state.totalBytes}`,
    },
    body: new Uint8Array(chunkBuf),
    signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
  });

  if (putResp.status === 200 || putResp.status === 201) {
    const uploadRaw = await putResp.text();
    let uploadData: { id?: string; error?: { message?: string } } = {};
    try {
      uploadData = JSON.parse(uploadRaw);
    } catch {
      // non-json
    }
    const videoId = uploadData.id;
    if (!videoId) {
      callbacks.throwAdapterError(
        uploadData.error?.message || 'YouTube tidak mengembalikan ID video setelah chunk terakhir.',
        { code: 'YOUTUBE_MISSING_VIDEO_ID', transient: true }
      );
      throw new Error('YOUTUBE_MISSING_VIDEO_ID');
    }
    return {
      outcome: 'published',
      platformPostId: videoId,
      publishedUrl: `https://youtube.com/shorts/${videoId}`,
      providerMetadataPatch: { resumable: null, youtubeVideoId: videoId },
    };
  }

  if (putResp.status === 308) {
    const rangeOffset = parseYouTubeRangeHeader(putResp.headers.get('range'));
    const nextOffset =
      rangeOffset !== null && rangeOffset > startByte ? rangeOffset : actualEnd + 1;
    state.offset = Math.min(state.totalBytes, nextOffset);
    state.lastChunkAt = nowIso();

    const stageInfo = formatUploadStage('YouTube', state.offset, state.totalBytes);
    callbacks.onLog(
      'info',
      `Chunk YouTube selesai (${formatMb(startByte)}–${formatMb(actualEnd + 1)} / ${formatMb(state.totalBytes)}).`
    );

    return buildPendingResult({
      containerId,
      stage: stageInfo.stage,
      statusTag: stageInfo.statusTag,
      pct: stageInfo.pct,
      startedAt: state.startedAt,
      attempts: baseAttempts + 1,
      publishSubmittedAt: null,
      message: `Upload YouTube berlanjut dari ${formatMb(state.offset)}.`,
      resumable: state,
    });
  }

  const uploadRaw = await putResp.text().catch(() => '');
  let uploadData: Record<string, unknown> = {};
  try {
    uploadData = JSON.parse(uploadRaw) as Record<string, unknown>;
  } catch {
    // non-json
  }

  if (putResp.status === 404 || putResp.status === 410) {
    callbacks.throwAdapterError(
      'Sesi upload resumable YouTube kedaluwarsa saat transfer chunk. Sesi baru akan dibuat.',
      {
        code: 'YOUTUBE_SESSION_EXPIRED',
        transient: true,
        httpStatus: putResp.status,
        clearContainer: true,
        providerMetadataPatch: { resumable: null },
      }
    );
  }

  if (validatedTokenCtx) {
    return callbacks.onError({
      tokenCtx: validatedTokenCtx,
      httpStatus: putResp.status,
      rawBody: uploadRaw,
      parsedBody: uploadData,
      fallbackCode: 'YOUTUBE_UPLOAD_ERROR',
      fallbackMessage: `Unggahan chunk YouTube gagal (HTTP ${putResp.status}). Offset tersimpan di ${formatMb(state.offset)}.`,
      clearContainer: false,
      providerMetadataPatch: { resumable: state },
    });
  }

  const classified = classifyPlatformApiError({
    platform: 'youtube',
    httpStatus: putResp.status,
    rawBody: uploadRaw,
    parsedBody: uploadData,
    stage: 'publish',
  });
  callbacks.throwAdapterError(
    classified.userMessage || `Unggahan chunk YouTube gagal (HTTP ${putResp.status}).`,
    {
      code: classified.errorCode || 'YOUTUBE_UPLOAD_ERROR',
      transient: classified.retryable,
      actionRequired: classified.actionRequired,
      httpStatus: putResp.status,
      clearContainer: false,
      providerMetadataPatch: { resumable: state },
    }
  );
  throw new Error(classified.errorCode || 'YOUTUBE_UPLOAD_ERROR');
}

// =============================================================================
// FACEBOOK REELS — CHUNKED RESUMABLE UPLOAD (start -> transfer chunks -> finish)
// =============================================================================
export async function executeFacebookResumableStep(params: {
  job: ResumableStepJobContext;
  media: ResumableStepMediaContext;
  description: string;
  callbacks: ResumableStepCallbacks;
}): Promise<ResumableStepResult> {
  const { job, media, description, callbacks } = params;
  const chunkSizeBytes = getResumableChunkSizeBytes();
  const baseAttempts = Number(job.processing_attempts || 0);
  let state = getResumableState(job.provider_metadata_json);
  if (state && state.platform !== 'facebook') state = null;

  if (state && state.recoveryCount >= MAX_RESUMABLE_RECOVERY_COUNT) {
    callbacks.throwAdapterError(
      `Unggahan Facebook Reels terhenti berulang kali (${state.recoveryCount}x pemulihan otomatis) tanpa selesai. Silakan periksa file video dan ulangi publikasi secara manual.`,
      {
        code: 'MAX_RECOVERY_EXCEEDED',
        transient: false,
        actionRequired: true,
        clearContainer: true,
        providerMetadataPatch: { resumable: null },
      }
    );
  }

  // Acquire valid Page Access Token safely (auto-refresh if nearing expiry)
  const tokenRes = await executeWithPlatformAuth<{ pageId: string }>({
    socialAccountId: job.social_account_id,
    platform: 'facebook',
    stage: 'publish',
    allowRetryAfterRefresh: true,
    execute: async (ctx) => {
      const pageId = String(state?.pageId || ctx.metadata.pageId || ctx.account.platform_account_id || '');
      if (!pageId) {
        callbacks.throwAdapterError('ID Facebook Page tidak ditemukan pada akun.', {
          code: 'MISSING_PAGE_ID',
          actionRequired: true,
        });
      }
      return { ok: true, data: { pageId } };
    },
  });
  const tokenCtx = tokenRes.tokenCtx;
  const pageId = tokenRes.data.pageId;
  if (tokenCtx.refreshed) {
    callbacks.onLog('info', 'Token Facebook Page diperbarui otomatis.');
  }

  // Step 1: upload_phase=start
  if (!state) {
    const totalBytes = await resolveTotalBytes(media);
    const startResp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/video_reels`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          upload_phase: 'start',
          access_token: tokenCtx.accessToken,
        }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    const rawBody = await startResp.text();
    let startJson: { video_id?: string; upload_url?: string; error?: Record<string, unknown> } = {};
    try {
      startJson = JSON.parse(rawBody);
    } catch {
      // non-json
    }
    if (!startResp.ok || !startJson.video_id || !startJson.upload_url || !isValidFacebookUploadUrl(startJson.upload_url)) {
      return callbacks.onError({
        tokenCtx,
        httpStatus: startResp.status,
        rawBody,
        parsedBody: startJson as unknown as Record<string, unknown>,
        fallbackCode: 'FB_REELS_START_ERROR',
        fallbackMessage: 'Gagal memulai sesi upload resumable Facebook Reels.',
      });
    }

    const startedAt = job.processing_started_at || nowIso();
    state = {
      platform: 'facebook',
      phase: 'uploading',
      pageId,
      videoId: startJson.video_id,
      uploadUrl: startJson.upload_url,
      totalBytes,
      offset: 0,
      chunkSizeBytes,
      recoveryCount: 0,
      startedAt,
    };

    const metaMerged = { ...parseProviderMeta(job.provider_metadata_json), resumable: state };
    const stageInfo = formatUploadStage('Facebook', 0, totalBytes);
    await callbacks.onPersistRemote({
      status: 'Processing',
      processing_stage: stageInfo.stage,
      progress_pct: stageInfo.pct,
      external_container_id: startJson.video_id,
      external_container_status: 'SESSION_INIT',
      processing_started_at: startedAt,
      last_checked_at: nowIso(),
      worker_lock_expires_at: buildHeartbeatLeaseIso(),
      provider_metadata: metaMerged,
      updated_at: nowIso(),
    });

    callbacks.onLog('info', `Sesi upload resumable Facebook Reels dimulai (${formatMb(totalBytes)}).`, {
      videoId: startJson.video_id,
      totalBytes,
    });

    if (totalBytes > chunkSizeBytes) {
      return buildPendingResult({
        containerId: startJson.video_id,
        stage: stageInfo.stage,
        statusTag: 'SESSION_INIT',
        pct: stageInfo.pct,
        startedAt,
        attempts: baseAttempts + 1,
        publishSubmittedAt: null,
        message: 'Sesi upload Facebook Reels dibuat; transfer chunk pertama dijadwalkan.',
        resumable: state,
      });
    }
  }

  const videoId = state.videoId || job.external_container_id || '';
  if (!videoId || !isValidFacebookUploadUrl(state.uploadUrl)) {
    callbacks.throwAdapterError('State sesi upload Facebook Reels tersimpan tidak valid.', {
      code: 'FB_INVALID_SESSION',
      transient: true,
      clearContainer: true,
      providerMetadataPatch: { resumable: null },
    });
  }

  // Step 2: Check server offset on rupload before sending a chunk (prevents restarting from byte 0)
  if (state.phase === 'uploading') {
    if (state.offset > 0 || baseAttempts > 0) {
      try {
        const offsetResp = await fetch(state.uploadUrl, {
          method: 'GET',
          headers: { Authorization: `OAuth ${tokenCtx.accessToken}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (offsetResp.ok) {
          const offsetJson = (await offsetResp.json().catch(() => ({}))) as { offset?: number | string };
          const serverOffset = Number(offsetJson.offset);
          if (Number.isFinite(serverOffset) && serverOffset >= 0 && serverOffset <= state.totalBytes) {
            if (serverOffset !== state.offset) {
              callbacks.onLog(
                'info',
                `Offset Facebook Reels disinkronkan dari server: ${formatMb(state.offset)} → ${formatMb(serverOffset)}.`
              );
            }
            state.offset = serverOffset;
          }
        }
      } catch {
        // Non-fatal: continue with locally persisted offset
      }
    }

    if (state.offset < state.totalBytes) {
      const startByte = state.offset;
      const endByte = Math.min(state.totalBytes - 1, startByte + state.chunkSizeBytes - 1);
      const { buffer: chunkBuf } = await getMediaByteRange({
        storageProvider: media.storage_provider,
        objectKey: media.object_key,
        start: startByte,
        end: endByte,
        knownSizeBytes: state.totalBytes,
      });

      if (chunkBuf.byteLength === 0) {
        callbacks.throwAdapterError('Chunk media kosong saat mengunggah ke Facebook Reels.', {
          code: 'EMPTY_MEDIA_CHUNK',
          transient: true,
        });
      }

      const ruploadResp = await fetch(state.uploadUrl, {
        method: 'POST',
        headers: {
          Authorization: `OAuth ${tokenCtx.accessToken}`,
          offset: String(startByte),
          file_size: String(state.totalBytes),
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(chunkBuf.byteLength),
        },
        body: new Uint8Array(chunkBuf),
        signal: AbortSignal.timeout(CHUNK_TIMEOUT_MS),
      });

      if (!ruploadResp.ok) {
        const ruploadRaw = await ruploadResp.text().catch(() => '');
        return callbacks.onError({
          tokenCtx,
          httpStatus: ruploadResp.status,
          rawBody: ruploadRaw,
          fallbackCode: 'FB_RUPLOAD_ERROR',
          fallbackMessage: `Transfer chunk Facebook Reels gagal (HTTP ${ruploadResp.status}) di offset ${formatMb(startByte)}.`,
          clearContainer: false,
          providerMetadataPatch: { resumable: state },
        });
      }

      state.offset = Math.min(state.totalBytes, startByte + chunkBuf.byteLength);
      state.lastChunkAt = nowIso();

      if (state.offset < state.totalBytes) {
        const stageInfo = formatUploadStage('Facebook', state.offset, state.totalBytes);
        callbacks.onLog(
          'info',
          `Chunk Facebook Reels selesai (${formatMb(startByte)}–${formatMb(state.offset)} / ${formatMb(state.totalBytes)}).`
        );
        return buildPendingResult({
          containerId: videoId,
          stage: stageInfo.stage,
          statusTag: stageInfo.statusTag,
          pct: stageInfo.pct,
          startedAt: state.startedAt,
          attempts: baseAttempts + 1,
          publishSubmittedAt: null,
          message: `Upload Facebook Reels berlanjut dari ${formatMb(state.offset)}.`,
          resumable: state,
        });
      }

      state.phase = 'ready_to_finish';
      // For large files (>1 chunk), persist ready_to_finish and execute finish in its own clean tick
      if (state.totalBytes > chunkSizeBytes) {
        return buildPendingResult({
          containerId: videoId,
          stage: 'Finishing Facebook (95%)',
          statusTag: 'READY_TO_FINISH',
          pct: 95,
          startedAt: state.startedAt,
          attempts: baseAttempts + 1,
          publishSubmittedAt: null,
          message: 'Seluruh chunk Facebook Reels terkirim; tahap publikasi akhir dijadwalkan.',
          resumable: state,
        });
      }
    } else {
      state.phase = 'ready_to_finish';
    }
  }

  // Step 3: Duplicate-post check BEFORE calling upload_phase=finish
  if (job.publish_submitted_at) {
    try {
      const checkResp = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(videoId)}?fields=id,status,permalink_url&access_token=${encodeURIComponent(tokenCtx.accessToken)}`,
        { signal: AbortSignal.timeout(15_000) }
      );
      if (checkResp.ok) {
        const info = (await checkResp.json().catch(() => ({}))) as {
          id?: string;
          permalink_url?: string;
          status?: { video_status?: string; publishing_phase?: { status?: string } };
        };
        const pubPhase = info.status?.publishing_phase?.status?.toLowerCase();
        const vidStatus = info.status?.video_status?.toLowerCase();
        if (pubPhase === 'complete' || vidStatus === 'ready') {
          callbacks.onLog('info', 'Facebook Reels sudah terpublikasi sebelumnya (reconciled).', {
            videoId,
          });
          return {
            outcome: 'published',
            platformPostId: videoId,
            publishedUrl: info.permalink_url
              ? info.permalink_url.startsWith('http')
                ? info.permalink_url
                : `https://www.facebook.com${info.permalink_url}`
              : `https://www.facebook.com/reel/${videoId}`,
            reconciled: true,
            providerMetadataPatch: { resumable: null, facebookVideoId: videoId },
          };
        }
      }
    } catch {
      // Proceed to finish check carefully
    }
  }

  // Mark publish_submitted_at authoritatively before calling finish
  const submitIso = nowIso();
  await callbacks.onPersistRemote({
    processing_stage: 'Finishing Facebook (95%)',
    progress_pct: 95,
    publish_submitted_at: submitIso,
    worker_lock_expires_at: buildHeartbeatLeaseIso(),
    updated_at: submitIso,
  });

  const finishResp = await fetch(
    `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/video_reels`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upload_phase: 'finish',
        video_id: videoId,
        video_state: 'PUBLISHED',
        description,
        access_token: tokenCtx.accessToken,
      }),
      signal: AbortSignal.timeout(20_000),
    }
  );
  const finishRaw = await finishResp.text();
  let finishJson: { success?: boolean; error?: { message?: string } } = {};
  try {
    finishJson = JSON.parse(finishRaw);
  } catch {
    // non-json
  }
  if (!finishResp.ok || !finishJson.success) {
    const classified = classifyPlatformApiError({
      platform: 'facebook',
      httpStatus: finishResp.status,
      rawBody: finishRaw,
      parsedBody: finishJson as unknown as Record<string, unknown>,
      stage: 'publish',
    });
    if (classified.accountStatus) {
      await updateAccountAuthStateAuthoritative({
        account: tokenCtx.account,
        status: classified.accountStatus,
        lastError: classified.userMessage,
      }).catch(() => undefined);
    }
    callbacks.throwAdapterError(
      classified.userMessage || finishJson.error?.message || 'Facebook Reels finish gagal.',
      {
        code: classified.errorCode || 'FB_REELS_FINISH_ERROR',
        transient: classified.retryable,
        actionRequired: classified.actionRequired,
        httpStatus: finishResp.status,
        clearContainer: false,
        providerMetadataPatch: { resumable: state },
      }
    );
  }

  return {
    outcome: 'published',
    platformPostId: videoId,
    publishedUrl: `https://www.facebook.com/reel/${videoId}`,
    providerMetadataPatch: { resumable: null, facebookVideoId: videoId },
  };
}
