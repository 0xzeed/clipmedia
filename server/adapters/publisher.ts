import { db, newId, nowIso } from '../db.ts';
import type { PlatformType } from '../db.ts';
import { getReadableMediaStream } from '../storage.ts';
import {
  classifyPlatformApiError,
  executeWithPlatformAuth,
  PlatformTokenError,
  sanitizeProviderError,
  updateAccountAuthStateAuthoritative,
} from '../tokenManager.ts';
import type { ValidTokenContext } from '../tokenManager.ts';
import {
  evaluateTikTokScopeCapabilities,
  formatTikTokEndpointError,
  TIKTOK_DIRECT_PUBLISH_INIT_URL,
  TIKTOK_INBOX_UPLOAD_INIT_URL,
  TIKTOK_PUBLISH_STATUS_URL,
} from '../tiktokOAuth.ts';
import { executeInstagramAsyncStep } from '../instagramPublisher.ts';
import type { InstagramStepPending } from '../instagramPublisher.ts';
import {
  executeFacebookResumableStep,
  executeYouTubeResumableStep,
} from '../resumableUploader.ts';
import { getInfraStatus } from '../config.ts';
import { hydratePublishJobContextFromSupabase, updatePublishJobAuthoritative } from '../sync.ts';
import { composePublishingText, generateYouTubeTitle } from '../../shared/publishingText.ts';

export interface PlatformPublishTexts {
  publishedText: string;
  youtubeTitle: string;
  youtubeDescription: string;
  tiktokTitle: string;
  facebookDescription: string;
  instagramCaption: string;
  deduplicatedHashtags: string[];
  duplicateHashtagsRemoved: number;
}

/**
 * Computes exact per-platform publishing text strictly from caption + hashtags:
 * - Instagram Reels: combined caption + deduplicated hashtags (no title prepended)
 * - Facebook Reels: combined caption + deduplicated hashtags (no title prepended)
 * - TikTok: combined caption + deduplicated hashtags (no title prepended)
 * - YouTube Shorts: auto-generated token-safe title (<= 100 chars) + full combined description
 */
export function buildPlatformPublishTexts(params: {
  caption?: string | null;
  hashtags?: string | string[] | null;
  fallbackLabel?: string | null;
}): PlatformPublishTexts {
  const composed = composePublishingText(params.caption, params.hashtags);
  const youtubeTitle = generateYouTubeTitle(
    params.caption,
    params.hashtags,
    params.fallbackLabel,
    100
  );
  return {
    publishedText: composed.text,
    youtubeTitle,
    youtubeDescription: composed.text,
    tiktokTitle: composed.text.slice(0, 2200),
    facebookDescription: composed.text,
    instagramCaption: composed.text.slice(0, 2200),
    deduplicatedHashtags: composed.deduplicatedHashtags,
    duplicateHashtagsRemoved: composed.duplicateCountRemoved,
  };
}

export interface PublishJobRow {
  id: string;
  workspace_id: string;
  post_id: string;
  post_target_id: string;
  media_asset_id: string;
  social_account_id: string;
  platform: PlatformType;
  status: string;
  processing_stage?: string | null;
  progress_pct: number;
  idempotency_key: string;
  retry_count: number;
  max_retries: number;
  scheduled_for: string;
  next_retry_at: string | null;
  external_container_id?: string | null;
  external_container_status?: string | null;
  processing_started_at?: string | null;
  last_checked_at?: string | null;
  next_check_at?: string | null;
  processing_attempts?: number | null;
  publish_submitted_at?: string | null;
  locked_at?: string | null;
  locked_by?: string | null;
  worker_lock_expires_at?: string | null;
  provider_metadata_json?: string | null;
  telegram_notified_events_json?: string | null;
}

export interface AdapterPublishPublishedResult {
  outcome?: 'published';
  platformPostId: string;
  publishedUrl: string;
  reconciled?: boolean;
  providerMetadataPatch?: Record<string, unknown>;
}

export type AdapterPublishResult = AdapterPublishPublishedResult | InstagramStepPending;

export class PublishAdapterError extends Error {
  public readonly code: string;
  public readonly transient: boolean;
  public readonly actionRequired: boolean;
  public readonly httpStatus?: number;
  public readonly clearContainer?: boolean;
  public readonly providerMetadataPatch?: Record<string, unknown>;

  constructor(
    message: string,
    opts: {
      code: string;
      transient?: boolean;
      actionRequired?: boolean;
      httpStatus?: number;
      clearContainer?: boolean;
      providerMetadataPatch?: Record<string, unknown>;
    }
  ) {
    super(sanitizeProviderError(message, 'Kesalahan saat memublikasikan konten ke platform.'));
    this.name = 'PublishAdapterError';
    this.code = opts.code;
    this.transient = Boolean(opts.transient);
    this.actionRequired = Boolean(opts.actionRequired);
    this.httpStatus = opts.httpStatus;
    this.clearContainer = opts.clearContainer;
    this.providerMetadataPatch = opts.providerMetadataPatch;
  }
}

function mirrorResumablePatchLocally(job: PublishJobRow, patch: Record<string, unknown>): void {
  const sets: string[] = [];
  const vals: Array<string | number | null> = [];
  const mapCol = (key: string, col: string) => {
    if (key in patch) {
      sets.push(`${col} = ?`);
      const v = patch[key];
      vals.push(v === undefined ? null : (v as string | number | null));
    }
  };
  mapCol('status', 'status');
  mapCol('processing_stage', 'processing_stage');
  mapCol('progress_pct', 'progress_pct');
  mapCol('external_container_id', 'external_container_id');
  mapCol('external_container_status', 'external_container_status');
  mapCol('processing_started_at', 'processing_started_at');
  mapCol('last_checked_at', 'last_checked_at');
  mapCol('publish_submitted_at', 'publish_submitted_at');
  mapCol('worker_lock_expires_at', 'worker_lock_expires_at');
  mapCol('updated_at', 'updated_at');

  if ('provider_metadata' in patch) {
    const metaJson =
      typeof patch.provider_metadata === 'string'
        ? patch.provider_metadata
        : JSON.stringify(patch.provider_metadata || {});
    sets.push('provider_metadata_json = ?');
    vals.push(metaJson);
    job.provider_metadata_json = metaJson;
  }
  if (typeof patch.external_container_id === 'string') {
    job.external_container_id = patch.external_container_id;
  }
  if (typeof patch.publish_submitted_at === 'string') {
    job.publish_submitted_at = patch.publish_submitted_at;
  }
  if (typeof patch.processing_stage === 'string') {
    job.processing_stage = patch.processing_stage;
  }
  if (typeof patch.progress_pct === 'number') {
    job.progress_pct = patch.progress_pct;
  }

  if (sets.length === 0) return;
  vals.push(job.id);
  try {
    db.prepare(`UPDATE publish_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  } catch {
    // Non-fatal local mirror
  }
}

export function appendJobLog(
  workspaceId: string,
  jobId: string,
  level: 'info' | 'warn' | 'error',
  message: string,
  context: Record<string, unknown> = {}
): void {
  db.prepare(
    `INSERT INTO publish_logs (id, workspace_id, publish_job_id, level, message, context_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(
    newId(),
    workspaceId,
    jobId,
    level,
    sanitizeProviderError(message, message),
    JSON.stringify(context),
    nowIso()
  );
}

function toPublishAdapterError(err: unknown, fallbackMessage: string): PublishAdapterError {
  if (err instanceof PublishAdapterError) return err;
  if (err instanceof PlatformTokenError) {
    return new PublishAdapterError(err.message, {
      code: err.code,
      transient: err.retryable,
      actionRequired: err.actionRequired,
      httpStatus: err.httpStatus,
    });
  }
  return new PublishAdapterError(sanitizeProviderError(err, fallbackMessage), {
    code: 'PLATFORM_PUBLISH_ERROR',
    transient: true,
    actionRequired: false,
  });
}

async function handlePostCommitProviderFailure(params: {
  tokenCtx: ValidTokenContext;
  httpStatus?: number;
  rawBody?: string;
  parsedBody?: Record<string, unknown> | null;
  fallbackCode: string;
  fallbackMessage: string;
  clearContainer?: boolean;
  providerMetadataPatch?: Record<string, unknown>;
}): Promise<never> {
  const classified = classifyPlatformApiError({
    platform: params.tokenCtx.platform,
    httpStatus: params.httpStatus,
    rawBody: params.rawBody,
    parsedBody: params.parsedBody,
    stage: 'publish',
  });

  if (classified.accountStatus) {
    await updateAccountAuthStateAuthoritative({
      account: params.tokenCtx.account,
      status: classified.accountStatus,
      lastError: classified.userMessage,
    }).catch(() => undefined);
  }

  throw new PublishAdapterError(classified.userMessage || params.fallbackMessage, {
    code: classified.errorCode || params.fallbackCode,
    transient: classified.retryable,
    actionRequired: classified.actionRequired,
    httpStatus: params.httpStatus,
    clearContainer: params.clearContainer,
    providerMetadataPatch: params.providerMetadataPatch,
  });
}

export async function publishToOfficialPlatform(job: PublishJobRow): Promise<AdapterPublishResult> {
  type PostRow = {
    id: string;
    title: string;
    universal_caption: string;
    hashtags: string;
    tags?: string;
  };
  type TargetRow = {
    custom_caption: string | null;
    custom_title: string | null;
    privacy_status: string;
    platform_options_json: string;
  };
  type MediaRow = {
    id: string;
    storage_provider: string;
    object_key: string;
    original_filename?: string | null;
    mime_type: string;
    file_size_bytes: number;
    duration_seconds?: number | null;
    width?: number | null;
    height?: number | null;
    deleted_at: string | null;
  };

  let post = db.prepare(`SELECT * FROM posts WHERE id = ?`).get(job.post_id) as PostRow | undefined;
  let target = db.prepare(`SELECT * FROM post_targets WHERE id = ?`).get(job.post_target_id) as TargetRow | undefined;
  let media = db.prepare(`SELECT * FROM media_assets WHERE id = ?`).get(job.media_asset_id) as MediaRow | undefined;

  // Authoritative serverless cold-start fallback: if any parent record is missing locally,
  // hydrate directly from Supabase before ever reporting POST_NOT_FOUND / TARGET_NOT_FOUND / MEDIA_UNAVAILABLE.
  if ((!post || !target || !media) && getInfraStatus().supabaseConfigured) {
    const ctx = await hydratePublishJobContextFromSupabase(job);
    if (ctx.fetchError) {
      throw new PublishAdapterError(
        `Gagal memuat konteks postingan dari Supabase (${ctx.fetchError}). Tugas akan dijadwalkan ulang otomatis.`,
        {
          code: 'SUPABASE_CONTEXT_FETCH_ERROR',
          transient: true,
        }
      );
    }
    post = db.prepare(`SELECT * FROM posts WHERE id = ?`).get(job.post_id) as PostRow | undefined;
    target = db.prepare(`SELECT * FROM post_targets WHERE id = ?`).get(job.post_target_id) as TargetRow | undefined;
    media = db.prepare(`SELECT * FROM media_assets WHERE id = ?`).get(job.media_asset_id) as MediaRow | undefined;
  }

  if (!post) {
    throw new PublishAdapterError('Data postingan tidak ditemukan.', {
      code: 'POST_NOT_FOUND',
      transient: false,
    });
  }

  if (!target) {
    throw new PublishAdapterError('Target akun postingan tidak ditemukan.', {
      code: 'TARGET_NOT_FOUND',
      transient: false,
    });
  }

  if (!media || media.deleted_at) {
    throw new PublishAdapterError('File video sementara sudah tidak tersedia di penyimpanan.', {
      code: 'MEDIA_UNAVAILABLE',
      transient: false,
    });
  }

  const baseCaption = (target.custom_caption || post.universal_caption || '').trim();
  const hashtagsStr = (post.hashtags || '').trim();
  const parsedTags = (post.tags || '')
    .split(/[,\n]+/)
    .map((t) => t.trim().replace(/^#/, ''))
    .filter(Boolean)
    .slice(0, 30);
  const publishTexts = buildPlatformPublishTexts({
    caption: baseCaption,
    hashtags: hashtagsStr,
    fallbackLabel: media.original_filename || post.title,
  });

  appendJobLog(job.workspace_id, job.id, 'info', `Memulai unggahan resmi ke ${job.platform}.`);

  try {
    // =========================================================================
    // 1. YOUTUBE SHORTS (YouTube Data API v3 Resumable Upload)
    // =========================================================================
    if (job.platform === 'youtube') {
      const snippetPayload: Record<string, unknown> = {
        title: publishTexts.youtubeTitle,
        description: publishTexts.youtubeDescription,
        categoryId: '22',
      };
      if (parsedTags.length > 0) {
        snippetPayload.tags = parsedTags;
      }

      const ytStep = await executeYouTubeResumableStep({
        job,
        media,
        snippetPayload,
        privacyStatus: target.privacy_status,
        callbacks: {
          onLog: (level, message, context) => {
            appendJobLog(job.workspace_id, job.id, level, message, context || {});
          },
          onPersistRemote: async (patch) => {
            mirrorResumablePatchLocally(job, patch);
            await updatePublishJobAuthoritative(job.id, patch);
          },
          onError: handlePostCommitProviderFailure,
          throwAdapterError: (message, opts) => {
            throw new PublishAdapterError(message, opts);
          },
        },
      });

      if (ytStep.outcome === 'pending_processing') {
        return ytStep;
      }

      return {
        outcome: 'published',
        platformPostId: ytStep.platformPostId,
        publishedUrl: ytStep.publishedUrl,
        reconciled: ytStep.reconciled,
        providerMetadataPatch: ytStep.providerMetadataPatch,
      };
    }

    // =========================================================================
    // 2. TIKTOK (Content Posting API v2)
    // =========================================================================
    if (job.platform === 'tiktok') {
      const { buffer, sizeBytes } = await getReadableMediaStream({
        storageProvider: media.storage_provider,
        objectKey: media.object_key,
      });
      const privacyMap: Record<string, string> = {
        public: 'PUBLIC_TO_EVERYONE',
        followers_only: 'FOLLOWER_OF_CREATOR',
        unlisted: 'SELF_ONLY',
        private: 'SELF_ONLY',
      };

      const maxSingleChunkBytes = 64 * 1024 * 1024;
      const chunkSize = sizeBytes <= maxSingleChunkBytes ? sizeBytes : 10 * 1024 * 1024;
      const totalChunkCount = sizeBytes <= maxSingleChunkBytes ? 1 : Math.floor(sizeBytes / chunkSize);

      // Pre-commit video/init wrapped in executeWithPlatformAuth
      // Separate Direct Publishing (video.publish -> /v2/post/publish/video/init/) from
      // Upload-to-TikTok / Draft Inbox (video.upload -> /v2/post/publish/inbox/video/init/).
      const initResult = await executeWithPlatformAuth<{
        publishId: string;
        uploadUrl: string;
        mode: 'direct_publish' | 'inbox_upload';
      }>({
        socialAccountId: job.social_account_id,
        platform: 'tiktok',
        stage: 'publish',
        allowRetryAfterRefresh: true,
        execute: async (ctx) => {
          const scopeAudit = evaluateTikTokScopeCapabilities(ctx.scope || '');
          const hasExplicitScopes = scopeAudit.grantedScopes.length > 0;
          const canDirect = !hasExplicitScopes || scopeAudit.capabilities.canDirectPublish;
          const canInbox = scopeAudit.capabilities.canUploadToTikTok;

          if (!canDirect && !canInbox) {
            const msg = formatTikTokEndpointError({
              endpoint: 'POST /v2/post/publish/video/init/ & POST /v2/post/publish/inbox/video/init/',
              httpStatus: 403,
              errorCode: 'scope_not_authorized',
              expectedScopes: ['video.publish', 'video.upload'],
              grantedScopes: scopeAudit.grantedScopes,
            });
            return {
              ok: false,
              httpStatus: 403,
              rawBody: msg,
              parsedBody: { error: { code: 'scope_not_authorized', message: msg } },
            };
          }

          const mode: 'direct_publish' | 'inbox_upload' = canDirect ? 'direct_publish' : 'inbox_upload';
          const endpointUrl =
            mode === 'direct_publish' ? TIKTOK_DIRECT_PUBLISH_INIT_URL : TIKTOK_INBOX_UPLOAD_INIT_URL;
          const endpointLabel =
            mode === 'direct_publish'
              ? 'POST /v2/post/publish/video/init/'
              : 'POST /v2/post/publish/inbox/video/init/';
          const requiredScope = mode === 'direct_publish' ? 'video.publish' : 'video.upload';

          const requestBody =
            mode === 'direct_publish'
              ? {
                  post_info: {
                    title: publishTexts.tiktokTitle,
                    privacy_level: privacyMap[target.privacy_status] || 'SELF_ONLY',
                    disable_duet: false,
                    disable_comment: false,
                    disable_stitch: false,
                  },
                  source_info: {
                    source: 'FILE_UPLOAD',
                    video_size: sizeBytes,
                    chunk_size: chunkSize,
                    total_chunk_count: totalChunkCount,
                  },
                }
              : {
                  source_info: {
                    source: 'FILE_UPLOAD',
                    video_size: sizeBytes,
                    chunk_size: chunkSize,
                    total_chunk_count: totalChunkCount,
                  },
                };

          const initResp = await fetch(endpointUrl, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ctx.accessToken}`,
              'Content-Type': 'application/json; charset=UTF-8',
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(20_000),
          });

          const rawBody = await initResp.text();
          let initJson: {
            data?: { publish_id?: string; upload_url?: string };
            error?: { code?: string; message?: string };
          } = {};
          try {
            initJson = JSON.parse(rawBody);
          } catch {
            // non-json
          }

          const errCode = (initJson.error?.code || '').toLowerCase();
          if (
            !initResp.ok ||
            (errCode && errCode !== 'ok') ||
            !initJson.data?.upload_url ||
            !initJson.data?.publish_id ||
            !initJson.data.upload_url.startsWith('https://')
          ) {
            const detailedMsg = formatTikTokEndpointError({
              endpoint: endpointLabel,
              httpStatus: initResp.status,
              errorCode: errCode || null,
              providerMessage: initJson.error?.message || rawBody,
              expectedScopes: [requiredScope],
              grantedScopes: scopeAudit.grantedScopes,
            });
            return {
              ok: false,
              httpStatus: initResp.status,
              rawBody,
              parsedBody: {
                ...(initJson as unknown as Record<string, unknown>),
                error: {
                  ...(initJson.error || {}),
                  code: errCode || `http_${initResp.status}`,
                  message: detailedMsg,
                },
              },
            };
          }

          return {
            ok: true,
            data: {
              publishId: initJson.data.publish_id,
              uploadUrl: initJson.data.upload_url,
              mode,
            },
          };
        },
      });

      if (initResult.tokenCtx.refreshed) {
        appendJobLog(job.workspace_id, job.id, 'info', 'Token OAuth TikTok diperbarui otomatis sebelum unggah.');
      }
      if (initResult.data.mode === 'inbox_upload') {
        appendJobLog(
          job.workspace_id,
          job.id,
          'info',
          'Mengunggah video ke Draf/Inbox TikTok (mode video.upload karena scope video.publish tidak aktif).'
        );
      }

      db.prepare(`UPDATE publish_jobs SET progress_pct = 50, status = 'Processing', updated_at = ? WHERE id = ?`).run(
        nowIso(),
        job.id
      );

      // Binary chunk transfer (never retried with auth refresh to prevent duplicate uploads)
      for (let i = 0; i < totalChunkCount; i++) {
        const start = i * chunkSize;
        const end = i === totalChunkCount - 1 ? sizeBytes - 1 : start + chunkSize - 1;
        const chunkSlice = buffer.subarray(start, end + 1);
        const putResp = await fetch(initResult.data.uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': media.mime_type || 'video/mp4',
            'Content-Length': String(chunkSlice.byteLength),
            'Content-Range': `bytes ${start}-${end}/${sizeBytes}`,
          },
          body: new Uint8Array(chunkSlice),
          signal: AbortSignal.timeout(45_000),
        });
        if (!putResp.ok) {
          const putRaw = await putResp.text().catch(() => '');
          await handlePostCommitProviderFailure({
            tokenCtx: initResult.tokenCtx,
            httpStatus: putResp.status,
            rawBody: putRaw,
            fallbackCode: 'TIKTOK_UPLOAD_ERROR',
            fallbackMessage: `TikTok file upload gagal (${putResp.status}).`,
          });
        }
      }

      // Status check uses the already validated token
      const publishId = initResult.data.publishId;
      const statusResp = await fetch(TIKTOK_PUBLISH_STATUS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${initResult.tokenCtx.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ publish_id: publishId }),
        signal: AbortSignal.timeout(15_000),
      });
      const statusRaw = await statusResp.text();
      let statusJson: {
        data?: { status?: string; fail_reason?: string; publicaly_available_post_id?: string[] };
      } = {};
      try {
        statusJson = JSON.parse(statusRaw);
      } catch {
        // non-json
      }
      if (statusJson.data?.status === 'FAILED') {
        throw new PublishAdapterError(statusJson.data.fail_reason || 'TikTok gagal memproses video.', {
          code: 'TIKTOK_PROCESS_FAILED',
        });
      }
      const postId = statusJson.data?.publicaly_available_post_id?.[0] || publishId;
      return {
        platformPostId: postId,
        publishedUrl: `https://www.tiktok.com/@/video/${postId}`,
      };
    }

    // =========================================================================
    // 3. FACEBOOK REELS (Meta Graph API v21.0 — Page Access Token)
    // =========================================================================
    if (job.platform === 'facebook') {
      const fbStep = await executeFacebookResumableStep({
        job,
        media,
        description: publishTexts.facebookDescription,
        callbacks: {
          onLog: (level, message, context) => {
            appendJobLog(job.workspace_id, job.id, level, message, context || {});
          },
          onPersistRemote: async (patch) => {
            mirrorResumablePatchLocally(job, patch);
            await updatePublishJobAuthoritative(job.id, patch);
          },
          onError: handlePostCommitProviderFailure,
          throwAdapterError: (message, opts) => {
            throw new PublishAdapterError(message, opts);
          },
        },
      });

      if (fbStep.outcome === 'pending_processing') {
        return fbStep;
      }

      return {
        outcome: 'published',
        platformPostId: fbStep.platformPostId,
        publishedUrl: fbStep.publishedUrl,
        reconciled: fbStep.reconciled,
        providerMetadataPatch: fbStep.providerMetadataPatch,
      };
    }

    // =========================================================================
    // 4. INSTAGRAM REELS (Meta Graph API v21.0 — Persistent Async Container)
    // =========================================================================
    const igCaption = publishTexts.instagramCaption;
    const igStep = await executeInstagramAsyncStep({
      job,
      caption: igCaption,
      media,
      onLog: (level, message, context) => {
        appendJobLog(job.workspace_id, job.id, level, message, context || {});
      },
      onPersistRemote: async (patch) => {
        await updatePublishJobAuthoritative(job.id, patch);
      },
    });

    if (igStep.outcome === 'pending_processing') {
      return igStep;
    }

    if (igStep.outcome === 'published') {
      return {
        outcome: 'published',
        platformPostId: igStep.platformPostId,
        publishedUrl: igStep.publishedUrl,
        reconciled: igStep.reconciled,
        providerMetadataPatch: igStep.providerMetadataPatch,
      };
    }

    throw new PublishAdapterError(igStep.errorMessage, {
      code: igStep.errorCode,
      transient: igStep.transient,
      actionRequired: igStep.actionRequired,
      httpStatus: igStep.httpStatus,
      clearContainer: igStep.clearContainer,
      providerMetadataPatch: igStep.providerMetadataPatch,
    });
  } catch (err) {
    throw toPublishAdapterError(err, `Gagal memublikasikan video ke ${job.platform}.`);
  }
}
