import { db, getTrustedProductionUrl, newId, nowIso } from '../db.ts';
import type { PlatformType } from '../db.ts';
import { getReadableMediaStream, getTemporaryDownloadUrl } from '../storage.ts';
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

export interface PublishJobRow {
  id: string;
  workspace_id: string;
  post_id: string;
  post_target_id: string;
  media_asset_id: string;
  social_account_id: string;
  platform: PlatformType;
  status: string;
  progress_pct: number;
  idempotency_key: string;
  retry_count: number;
  max_retries: number;
  scheduled_for: string;
  next_retry_at: string | null;
}

export interface AdapterPublishResult {
  platformPostId: string;
  publishedUrl: string;
}

export class PublishAdapterError extends Error {
  public readonly code: string;
  public readonly transient: boolean;
  public readonly actionRequired: boolean;
  public readonly httpStatus?: number;

  constructor(
    message: string,
    opts: { code: string; transient?: boolean; actionRequired?: boolean; httpStatus?: number }
  ) {
    super(sanitizeProviderError(message, 'Kesalahan saat memublikasikan konten ke platform.'));
    this.code = opts.code;
    this.transient = Boolean(opts.transient);
    this.actionRequired = Boolean(opts.actionRequired);
    this.httpStatus = opts.httpStatus;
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
  });
}

export async function publishToOfficialPlatform(job: PublishJobRow): Promise<AdapterPublishResult> {
  const post = db.prepare(`SELECT * FROM posts WHERE id = ?`).get(job.post_id) as {
    id: string;
    title: string;
    universal_caption: string;
    hashtags: string;
    tags?: string;
  } | undefined;
  if (!post) {
    throw new PublishAdapterError('Data postingan tidak ditemukan.', {
      code: 'POST_NOT_FOUND',
      transient: false,
    });
  }

  const target = db.prepare(`SELECT * FROM post_targets WHERE id = ?`).get(job.post_target_id) as {
    custom_caption: string | null;
    custom_title: string | null;
    privacy_status: string;
    platform_options_json: string;
  } | undefined;
  if (!target) {
    throw new PublishAdapterError('Target akun postingan tidak ditemukan.', {
      code: 'TARGET_NOT_FOUND',
      transient: false,
    });
  }

  const media = db.prepare(`SELECT * FROM media_assets WHERE id = ?`).get(job.media_asset_id) as {
    id: string;
    storage_provider: string;
    object_key: string;
    mime_type: string;
    file_size_bytes: number;
    deleted_at: string | null;
  } | undefined;

  if (!media || media.deleted_at) {
    throw new PublishAdapterError('File video sementara sudah tidak tersedia di penyimpanan.', {
      code: 'MEDIA_UNAVAILABLE',
      transient: false,
    });
  }

  const title = (target.custom_title || post.title).trim();
  const baseCaption = (target.custom_caption || post.universal_caption || '').trim();
  const hashtagsStr = (post.hashtags || '').trim();
  const parsedTags = (post.tags || '')
    .split(/[,\n]+/)
    .map((t) => t.trim().replace(/^#/, ''))
    .filter(Boolean)
    .slice(0, 30);
  const fullDescription = [baseCaption, hashtagsStr].filter(Boolean).join('\n\n');

  appendJobLog(job.workspace_id, job.id, 'info', `Memulai unggahan resmi ke ${job.platform}.`);

  try {
    // =========================================================================
    // 1. YOUTUBE SHORTS (YouTube Data API v3 Resumable Upload)
    // =========================================================================
    if (job.platform === 'youtube') {
      const { buffer, sizeBytes } = await getReadableMediaStream({
        storageProvider: media.storage_provider,
        objectKey: media.object_key,
      });

      const snippetTitle = title.includes('#Shorts') ? title.slice(0, 100) : `${title} #Shorts`.slice(0, 100);
      const snippetPayload: Record<string, unknown> = {
        title: snippetTitle,
        description: fullDescription,
        categoryId: '22',
      };
      if (parsedTags.length > 0) {
        snippetPayload.tags = parsedTags;
      }

      // Pre-commit resumable session init wrapped in executeWithPlatformAuth:
      // automatically refreshes expiring/401 tokens and retries init ONCE safely before binary transfer starts.
      const initResult = await executeWithPlatformAuth<{ uploadLocation: URL }>({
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
                'X-Upload-Content-Length': String(sizeBytes),
                'X-Upload-Content-Type': media.mime_type || 'video/mp4',
              },
              body: JSON.stringify({
                snippet: snippetPayload,
                status: {
                  privacyStatus: target.privacy_status === 'followers_only' ? 'unlisted' : target.privacy_status,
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

          const uploadLocation = initResp.headers.get('location');
          let parsedUploadLoc: URL | null = null;
          try {
            if (uploadLocation) parsedUploadLoc = new URL(uploadLocation);
          } catch {
            parsedUploadLoc = null;
          }
          if (
            !parsedUploadLoc ||
            parsedUploadLoc.protocol !== 'https:' ||
            !parsedUploadLoc.hostname.endsWith('.googleapis.com')
          ) {
            throw new PublishAdapterError(
              'YouTube tidak mengembalikan header lokasi unggahan HTTPS googleapis.com yang valid.',
              {
                code: 'YOUTUBE_MISSING_LOCATION',
                transient: true,
              }
            );
          }
          return { ok: true, data: { uploadLocation: parsedUploadLoc } };
        },
      });

      if (initResult.tokenCtx.refreshed) {
        appendJobLog(job.workspace_id, job.id, 'info', 'Token OAuth YouTube diperbarui otomatis sebelum unggah.');
      }

      db.prepare(`UPDATE publish_jobs SET progress_pct = 55, status = 'Processing', updated_at = ? WHERE id = ?`).run(
        nowIso(),
        job.id
      );

      // Binary transfer uses the pre-authorized uploadLocation — NEVER retried automatically after transfer begins
      const uploadResp = await fetch(initResult.data.uploadLocation.toString(), {
        method: 'PUT',
        headers: {
          'Content-Length': String(sizeBytes),
          'Content-Type': media.mime_type || 'video/mp4',
        },
        body: new Uint8Array(buffer),
        signal: AbortSignal.timeout(45_000),
      });
      const uploadRaw = await uploadResp.text();
      let uploadData: { id?: string; error?: { message?: string } } = {};
      try {
        uploadData = JSON.parse(uploadRaw);
      } catch {
        // non-json
      }

      if (!uploadResp.ok || !uploadData.id) {
        await handlePostCommitProviderFailure({
          tokenCtx: initResult.tokenCtx,
          httpStatus: uploadResp.status,
          rawBody: uploadRaw,
          parsedBody: uploadData as Record<string, unknown>,
          fallbackCode: 'YOUTUBE_UPLOAD_ERROR',
          fallbackMessage: uploadData.error?.message || `Unggahan biner YouTube gagal (${uploadResp.status}).`,
        });
      }

      return {
        platformPostId: uploadData.id!,
        publishedUrl: `https://youtube.com/shorts/${uploadData.id}`,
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
                    title: [title, fullDescription].filter(Boolean).join(' — ').slice(0, 2200),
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
      const { buffer, sizeBytes } = await getReadableMediaStream({
        storageProvider: media.storage_provider,
        objectKey: media.object_key,
      });

      // Pre-commit upload_phase=start wrapped in executeWithPlatformAuth
      const startResult = await executeWithPlatformAuth<{
        pageId: string;
        videoId: string;
        uploadUrl: string;
      }>({
        socialAccountId: job.social_account_id,
        platform: 'facebook',
        stage: 'publish',
        allowRetryAfterRefresh: true,
        execute: async (ctx) => {
          const pageId = String(ctx.metadata.pageId || ctx.account.platform_account_id || '');
          if (!pageId) {
            throw new PublishAdapterError('ID Facebook Page tidak ditemukan pada akun.', {
              code: 'MISSING_PAGE_ID',
              actionRequired: true,
            });
          }

          const startResp = await fetch(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/video_reels`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                upload_phase: 'start',
                access_token: ctx.accessToken,
              }),
              signal: AbortSignal.timeout(20_000),
            }
          );
          const rawBody = await startResp.text();
          let startJson: {
            video_id?: string;
            upload_url?: string;
            error?: Record<string, unknown>;
          } = {};
          try {
            startJson = JSON.parse(rawBody);
          } catch {
            // non-json
          }

          if (
            !startResp.ok ||
            !startJson.video_id ||
            !startJson.upload_url ||
            !startJson.upload_url.startsWith('https://')
          ) {
            return {
              ok: false,
              httpStatus: startResp.status,
              rawBody,
              parsedBody: startJson as unknown as Record<string, unknown>,
            };
          }

          return {
            ok: true,
            data: {
              pageId,
              videoId: startJson.video_id,
              uploadUrl: startJson.upload_url,
            },
          };
        },
      });

      if (startResult.tokenCtx.refreshed) {
        appendJobLog(job.workspace_id, job.id, 'info', 'Token Facebook Page diperbarui otomatis sebelum unggah.');
      }

      db.prepare(`UPDATE publish_jobs SET progress_pct = 55, status = 'Processing', updated_at = ? WHERE id = ?`).run(
        nowIso(),
        job.id
      );

      // Binary transfer & publish finish use the validated Page Access Token (no duplicate retries)
      const ruploadResp = await fetch(startResult.data.uploadUrl, {
        method: 'POST',
        headers: {
          Authorization: `OAuth ${startResult.tokenCtx.accessToken}`,
          offset: '0',
          file_size: String(sizeBytes),
        },
        body: new Uint8Array(buffer),
        signal: AbortSignal.timeout(45_000),
      });
      if (!ruploadResp.ok) {
        const ruploadRaw = await ruploadResp.text().catch(() => '');
        await handlePostCommitProviderFailure({
          tokenCtx: startResult.tokenCtx,
          httpStatus: ruploadResp.status,
          rawBody: ruploadRaw,
          fallbackCode: 'FB_RUPLOAD_ERROR',
          fallbackMessage: `Transfer biner Facebook Reels gagal (${ruploadResp.status}).`,
        });
      }

      const finishResp = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(startResult.data.pageId)}/video_reels`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            upload_phase: 'finish',
            video_id: startResult.data.videoId,
            video_state: 'PUBLISHED',
            description: [title, fullDescription].filter(Boolean).join('\n\n'),
            access_token: startResult.tokenCtx.accessToken,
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
        await handlePostCommitProviderFailure({
          tokenCtx: startResult.tokenCtx,
          httpStatus: finishResp.status,
          rawBody: finishRaw,
          parsedBody: finishJson as unknown as Record<string, unknown>,
          fallbackCode: 'FB_REELS_FINISH_ERROR',
          fallbackMessage: finishJson.error?.message || 'Facebook Reels finish gagal.',
        });
      }

      return {
        platformPostId: startResult.data.videoId,
        publishedUrl: `https://www.facebook.com/reel/${startResult.data.videoId}`,
      };
    }

    // =========================================================================
    // 4. INSTAGRAM REELS (Meta Graph API v21.0 — Content Publishing API)
    // =========================================================================
    if (media.storage_provider !== 'r2') {
      throw new PublishAdapterError(
        'Instagram Content Publishing API memerlukan URL video HTTPS publik dari Cloudflare R2.',
        {
          code: 'R2_REQUIRED_FOR_INSTAGRAM',
          actionRequired: true,
        }
      );
    }

    const videoUrl = await getTemporaryDownloadUrl({
      storageProvider: media.storage_provider,
      objectKey: media.object_key,
      baseUrl: getTrustedProductionUrl(job.workspace_id) || '',
      mediaAssetId: media.id,
    });

    // Pre-commit container creation wrapped in executeWithPlatformAuth
    const containerResult = await executeWithPlatformAuth<{ igUserId: string; containerId: string }>({
      socialAccountId: job.social_account_id,
      platform: 'instagram',
      stage: 'publish',
      allowRetryAfterRefresh: true,
      execute: async (ctx) => {
        const igUserId = String(ctx.metadata.igUserId || ctx.account.platform_account_id || '');
        if (!igUserId) {
          throw new PublishAdapterError('ID akun Instagram Business/Creator tidak ditemukan.', {
            code: 'MISSING_IG_USER_ID',
            actionRequired: true,
          });
        }

        const containerResp = await fetch(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              media_type: 'REELS',
              video_url: videoUrl,
              caption: [title, fullDescription].filter(Boolean).join('\n\n').slice(0, 2200),
              access_token: ctx.accessToken,
            }),
            signal: AbortSignal.timeout(20_000),
          }
        );
        const rawBody = await containerResp.text();
        let containerJson: { id?: string; error?: Record<string, unknown> } = {};
        try {
          containerJson = JSON.parse(rawBody);
        } catch {
          // non-json
        }
        if (!containerResp.ok || !containerJson.id) {
          return {
            ok: false,
            httpStatus: containerResp.status,
            rawBody,
            parsedBody: containerJson as unknown as Record<string, unknown>,
          };
        }
        return {
          ok: true,
          data: { igUserId, containerId: containerJson.id },
        };
      },
    });

    if (containerResult.tokenCtx.refreshed) {
      appendJobLog(job.workspace_id, job.id, 'info', 'Token Instagram/Meta diperbarui otomatis sebelum unggah.');
    }

    db.prepare(`UPDATE publish_jobs SET progress_pct = 65, status = 'Processing', updated_at = ? WHERE id = ?`).run(
      nowIso(),
      job.id
    );

    // Poll container status up to 5 times
    let ready = false;
    for (let i = 0; i < 5; i++) {
      const checkResp = await fetch(
        `https://graph.facebook.com/v21.0/${encodeURIComponent(containerResult.data.containerId)}?fields=status_code&access_token=${encodeURIComponent(containerResult.tokenCtx.accessToken)}`,
        { signal: AbortSignal.timeout(15_000) }
      );
      const checkJson = (await checkResp.json()) as { status_code?: string };
      if (checkJson.status_code === 'FINISHED') {
        ready = true;
        break;
      }
      if (checkJson.status_code === 'ERROR') {
        throw new PublishAdapterError('Instagram gagal memproses media video.', {
          code: 'IG_PROCESSING_ERROR',
        });
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    if (!ready) {
      throw new PublishAdapterError('Container Instagram masih diproses. Antrean akan memeriksa ulang.', {
        code: 'IG_PROCESSING_TIMEOUT',
        transient: true,
      });
    }

    // Final publish commitment (never retried automatically to prevent duplicate Reels)
    const pubResp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(containerResult.data.igUserId)}/media_publish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          creation_id: containerResult.data.containerId,
          access_token: containerResult.tokenCtx.accessToken,
        }),
        signal: AbortSignal.timeout(20_000),
      }
    );
    const pubRaw = await pubResp.text();
    let pubJson: { id?: string; error?: { message?: string } } = {};
    try {
      pubJson = JSON.parse(pubRaw);
    } catch {
      // non-json
    }
    if (!pubResp.ok || !pubJson.id) {
      await handlePostCommitProviderFailure({
        tokenCtx: containerResult.tokenCtx,
        httpStatus: pubResp.status,
        rawBody: pubRaw,
        parsedBody: pubJson as unknown as Record<string, unknown>,
        fallbackCode: 'IG_PUBLISH_ERROR',
        fallbackMessage: pubJson.error?.message || 'Publikasi Instagram Reels gagal.',
      });
    }

    return {
      platformPostId: pubJson.id!,
      publishedUrl: `https://www.instagram.com/reel/${pubJson.id}/`,
    };
  } catch (err) {
    throw toPublishAdapterError(err, `Gagal memublikasikan video ke ${job.platform}.`);
  }
}
