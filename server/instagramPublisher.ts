/**
 * ClipMedia — Persistent Asynchronous Instagram Reels Container State Machine
 *
 * Manages the full Instagram Graph API v21.0 Content Publishing lifecycle across
 * short-lived serverless worker executions without blocking HTTP requests or
 * recreating containers during normal processing delays.
 *
 * Lifecycle states:
 *   Queued -> Creating Container -> Processing -> Ready to Publish -> Publishing -> Published
 *   (with safe Retry Scheduled, Failed, Action Required, and publish reconciliation)
 */

import { db, getTrustedProductionUrl, nowIso } from './db.ts';
import {
  DEFAULT_PUBLISHING_SIGNED_URL_TTL_SECONDS,
  getPublishingSignedUrlTtlSeconds,
  getTemporaryDownloadUrlWithMeta,
  sanitizeSignedUrlForLogs,
  verifyStoredObject,
} from './storage.ts';
import {
  classifyPlatformApiError,
  executeWithPlatformAuth,
  PlatformTokenError,
  sanitizeProviderError,
  updateAccountAuthStateAuthoritative,
} from './tokenManager.ts';
import type { ValidTokenContext } from './tokenManager.ts';
import { validateVideoForInstagram } from './videoValidation.ts';
import type { VideoValidationReport } from './videoValidation.ts';

export type InstagramProcessingStage =
  | 'Queued'
  | 'Creating Container'
  | 'Processing'
  | 'Ready to Publish'
  | 'Publishing'
  | 'Published'
  | 'Retry Scheduled'
  | 'Failed'
  | 'Action Required';

export interface InstagramJobState {
  id: string;
  workspace_id: string;
  post_id: string;
  post_target_id: string;
  media_asset_id: string;
  social_account_id: string;
  status: string;
  processing_stage?: string | null;
  progress_pct: number;
  retry_count: number;
  max_retries: number;
  external_container_id?: string | null;
  external_container_status?: string | null;
  processing_started_at?: string | null;
  last_checked_at?: string | null;
  next_check_at?: string | null;
  processing_attempts?: number | null;
  publish_submitted_at?: string | null;
  provider_metadata_json?: string | null;
}

export interface InstagramStepPending {
  outcome: 'pending_processing';
  status: 'Processing' | 'Publishing';
  processingStage: InstagramProcessingStage;
  progressPct: number;
  containerId: string;
  containerStatus: string;
  processingStartedAt: string;
  lastCheckedAt: string;
  nextCheckAt: string;
  processingAttempts: number;
  publishSubmittedAt: string | null;
  message: string;
  providerMetadataPatch: Record<string, unknown>;
}

export interface InstagramStepPublished {
  outcome: 'published';
  platformPostId: string;
  publishedUrl: string;
  containerId: string;
  reconciled: boolean;
  providerMetadataPatch: Record<string, unknown>;
}

export interface InstagramStepRetryOrFail {
  outcome: 'retry_or_fail';
  errorCode: string;
  errorMessage: string;
  transient: boolean;
  actionRequired: boolean;
  httpStatus?: number;
  clearContainer: boolean;
  providerMetadataPatch?: Record<string, unknown>;
}

export type InstagramStepResult =
  | InstagramStepPending
  | InstagramStepPublished
  | InstagramStepRetryOrFail;

export const IG_PRESIGNED_URL_TTL_SECONDS = DEFAULT_PUBLISHING_SIGNED_URL_TTL_SECONDS; // 24 hours default (86400s), configurable via IG_PRESIGNED_URL_TTL_SECONDS
export const IG_MAX_PROCESSING_WAIT_MS = 20 * 60 * 1000; // 20 minutes max async container processing window
export const IG_MAX_PROCESSING_CHECKS = 45;

/**
 * Detects whether a Meta Graph API container creation or processing error indicates
 * that Instagram failed to fetch/ingest the remote media URL (e.g. R2 access, timeout,
 * or expired URL) so we can classify it distinctly as IG_MEDIA_INGESTION_FAILED and
 * safely regenerate a fresh presigned URL on retry.
 */
export function isInstagramMediaIngestionError(params: {
  errorCode?: number | string | null;
  errorSubcode?: number | string | null;
  message?: string | null;
}): boolean {
  const subcode = Number(params.errorSubcode || 0);
  const msg = String(params.message || '').toLowerCase();
  // Meta Graph API known media download / URL fetch subcodes
  if (subcode === 2207052 || subcode === 2207026 || subcode === 2207001 || subcode === 2207032) {
    return true;
  }
  return /video_url|media.*url|unable to download|could not be downloaded|failed to download|fetch.*media|download.*failed|url.*expired|403|forbidden|timed out.*download|media download/i.test(
    msg
  );
}

export function computeNextInstagramCheckIntervalMs(processingAttempts: number): number {
  if (processingAttempts <= 2) return 20_000;
  if (processingAttempts <= 6) return 30_000;
  if (processingAttempts <= 15) return 45_000;
  return 60_000;
}

function parseProviderMeta(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function persistIntermediateJobState(
  jobId: string,
  fields: {
    status?: string;
    processing_stage?: string;
    progress_pct?: number;
    external_container_id?: string | null;
    external_container_status?: string | null;
    processing_started_at?: string | null;
    last_checked_at?: string | null;
    next_check_at?: string | null;
    processing_attempts?: number;
    publish_submitted_at?: string | null;
    provider_metadata_json?: string;
  },
  onPersistRemote?: (patch: Record<string, unknown>) => Promise<void>
): Promise<void> {
  const ts = nowIso();
  const sets: string[] = ['updated_at = ?'];
  const values: Array<string | number | null> = [ts];
  const remotePatch: Record<string, unknown> = { updated_at: ts };

  const mapField = (col: string, val: string | number | null | undefined, remoteCol = col) => {
    if (val === undefined) return;
    sets.push(`${col} = ?`);
    values.push(val);
    remotePatch[remoteCol] =
      col === 'provider_metadata_json' && typeof val === 'string'
        ? parseProviderMeta(val)
        : val;
  };

  mapField('status', fields.status);
  mapField('processing_stage', fields.processing_stage);
  mapField('progress_pct', fields.progress_pct);
  mapField('external_container_id', fields.external_container_id);
  mapField('external_container_status', fields.external_container_status);
  mapField('processing_started_at', fields.processing_started_at);
  mapField('last_checked_at', fields.last_checked_at);
  mapField('next_check_at', fields.next_check_at);
  mapField('processing_attempts', fields.processing_attempts);
  mapField('publish_submitted_at', fields.publish_submitted_at);
  mapField('provider_metadata_json', fields.provider_metadata_json, 'provider_metadata');

  values.push(jobId);
  db.prepare(`UPDATE publish_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values);

  if (onPersistRemote) {
    await onPersistRemote(remotePatch);
  }
}

async function fetchPublishedPermalink(
  mediaId: string,
  accessToken: string
): Promise<string> {
  try {
    const resp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(mediaId)}?fields=id,permalink&access_token=${encodeURIComponent(accessToken)}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (resp.ok) {
      const json = (await resp.json().catch(() => ({}))) as { permalink?: string };
      if (json.permalink && json.permalink.startsWith('https://')) {
        return json.permalink;
      }
    }
  } catch {
    // Fallback to standard Reels URL
  }
  return `https://www.instagram.com/reel/${mediaId}/`;
}

/**
 * Reconciles uncertain Instagram media_publish outcomes by inspecting recent media on
 * the IG Business account around `publishSubmittedAt` to prevent duplicate Reels.
 */
async function reconcileRecentInstagramMedia(params: {
  igUserId: string;
  accessToken: string;
  expectedCaption: string;
  publishSubmittedAt: string;
}): Promise<{ id: string; permalink: string } | null> {
  try {
    const resp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(params.igUserId)}/media?fields=id,caption,permalink,timestamp,media_type,media_product_type&limit=10&access_token=${encodeURIComponent(params.accessToken)}`,
      { signal: AbortSignal.timeout(12_000) }
    );
    if (!resp.ok) return null;
    const json = (await resp.json().catch(() => ({}))) as {
      data?: Array<{
        id?: string;
        caption?: string;
        permalink?: string;
        timestamp?: string;
        media_type?: string;
        media_product_type?: string;
      }>;
    };
    const items = Array.isArray(json.data) ? json.data : [];
    const submittedMs = new Date(params.publishSubmittedAt).getTime();
    const expectedNorm = params.expectedCaption.trim().slice(0, 120).toLowerCase();

    for (const item of items) {
      if (!item.id) continue;
      const itemMs = item.timestamp ? new Date(item.timestamp).getTime() : 0;
      const withinWindow =
        Number.isFinite(submittedMs) &&
        Number.isFinite(itemMs) &&
        itemMs >= submittedMs - 120_000 &&
        itemMs <= submittedMs + 15 * 60_000;

      if (!withinWindow) continue;
      const itemCaptionNorm = (item.caption || '').trim().slice(0, 120).toLowerCase();
      const captionMatches =
        !expectedNorm ||
        itemCaptionNorm === expectedNorm ||
        (expectedNorm.length >= 16 && itemCaptionNorm.startsWith(expectedNorm.slice(0, 24)));

      if (captionMatches) {
        return {
          id: item.id,
          permalink:
            item.permalink && item.permalink.startsWith('https://')
              ? item.permalink
              : `https://www.instagram.com/reel/${item.id}/`,
        };
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function classifyIgFailure(params: {
  tokenCtx: ValidTokenContext;
  httpStatus?: number;
  rawBody?: string;
  parsedBody?: Record<string, unknown> | null;
  fallbackCode: string;
  fallbackMessage: string;
  clearContainer: boolean;
}): Promise<InstagramStepRetryOrFail> {
  const classified = classifyPlatformApiError({
    platform: 'instagram',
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

  return {
    outcome: 'retry_or_fail',
    errorCode: classified.errorCode || params.fallbackCode,
    errorMessage: classified.userMessage || params.fallbackMessage,
    transient: classified.retryable,
    actionRequired: classified.actionRequired,
    httpStatus: params.httpStatus,
    clearContainer: params.clearContainer,
  };
}

/**
 * Executes ONE non-blocking step of the Instagram Reels publishing state machine:
 * - Step A (no containerId): Validates video + R2 URL, creates container, persists containerId immediately, schedules check.
 * - Step B (containerId exists, publish_submitted_at is null): Checks container status once.
 *   - IN_PROGRESS -> schedules next_check_at and returns pending_processing cleanly.
 *   - FINISHED -> persists publish_submitted_at BEFORE calling media_publish, publishes and returns published (or pending reconciliation on timeout).
 *   - PUBLISHED -> reconciles recent media and returns published.
 *   - EXPIRED / ERROR -> handles explicitly with clear diagnostics.
 * - Step C (containerId exists, publish_submitted_at is set): Reconciles uncertain media_publish outcome before any re-publish attempt.
 */
export async function executeInstagramAsyncStep(params: {
  job: InstagramJobState;
  caption: string;
  media: {
    id: string;
    storage_provider: string;
    object_key: string;
    original_filename?: string | null;
    mime_type: string;
    file_size_bytes: number;
    duration_seconds?: number | null;
    width?: number | null;
    height?: number | null;
  };
  onLog: (level: 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>) => void;
  onPersistRemote?: (patch: Record<string, unknown>) => Promise<void>;
  skipMediaNetworkProbe?: boolean;
  skipR2ObjectVerify?: boolean;
  overrideSignedUrlForTest?: { url: string; signedMethod: 'GET' | 'HEAD'; expiresInSeconds: number; expiresAt: string };
  allowInsecureHttpForTest?: boolean;
}): Promise<InstagramStepResult> {
  const { job, caption, media, onLog, onPersistRemote } = params;
  const existingMeta = parseProviderMeta(job.provider_metadata_json);
  const existingContainerId = job.external_container_id?.trim() || null;

  try {
    // =========================================================================
    // PHASE 1: CREATE CONTAINER (ONLY WHEN NO PERSISTED CONTAINER EXISTS)
    // =========================================================================
    if (!existingContainerId) {
      if (media.storage_provider !== 'r2') {
        return {
          outcome: 'retry_or_fail',
          errorCode: 'R2_REQUIRED_FOR_INSTAGRAM',
          errorMessage:
            'Instagram Content Publishing API memerlukan URL video HTTPS publik dari Cloudflare R2.',
          transient: false,
          actionRequired: true,
          clearContainer: false,
        };
      }

      // 1A. Verify object existence in private R2 bucket using authenticated R2 SDK (HeadObjectCommand)
      if (!params.skipR2ObjectVerify) {
        try {
          const verified = await verifyStoredObject({
            storageProvider: media.storage_provider,
            objectKey: media.object_key,
          });
          if (!verified.exists) {
            onLog('error', 'Objek video tidak ditemukan di bucket Cloudflare R2 sebelum publikasi Instagram.', {
              processingStage: 'r2_object_verification',
              objectKey: media.object_key,
            });
            return {
              outcome: 'retry_or_fail',
              errorCode: 'R2_OBJECT_NOT_FOUND',
              errorMessage:
                'Objek video tidak ditemukan di Cloudflare R2. File mungkin sudah dihapus atau gagal tersimpan.',
              transient: false,
              actionRequired: false,
              clearContainer: false,
            };
          }
        } catch (r2Err) {
          const sdkStatus = (r2Err as { $metadata?: { httpStatusCode?: number }; name?: string })?.$metadata
            ?.httpStatusCode;
          const sdkName = (r2Err as { name?: string })?.name || null;
          const isPermDenied = sdkStatus === 403 || sdkStatus === 401 || sdkName === 'AccessDenied';
          onLog(
            'error',
            `Verifikasi objek Cloudflare R2 gagal (${sdkName || sdkStatus || 'SDK_ERROR'}).`,
            {
              processingStage: 'r2_object_verification',
              httpMethod: 'HEAD_SDK',
              responseStatus: sdkStatus ?? null,
              r2ErrorCode: sdkName,
            }
          );
          return {
            outcome: 'retry_or_fail',
            errorCode: isPermDenied ? 'R2_PERMISSION_DENIED' : 'IG_MEDIA_URL_UNREACHABLE',
            errorMessage: isPermDenied
              ? `Cloudflare R2 menolak izin verifikasi objek media (HTTP ${sdkStatus || 403}). Periksa kredensial dan izin baca bucket R2.`
              : `Gagal memverifikasi keberadaan file media di Cloudflare R2: ${sanitizeProviderError(r2Err, 'kesalahan R2')}.`,
            transient: !isPermDenied,
            actionRequired: isPermDenied,
            httpStatus: sdkStatus,
            clearContainer: false,
          };
        }
      }

      // 1B. Always generate a FRESH presigned GET URL directly from permanent object_key immediately
      //     before container creation (configurable TTL, default 24 hours). Never reuse expired URLs.
      const configuredTtl = getPublishingSignedUrlTtlSeconds();
      const urlInfo =
        params.overrideSignedUrlForTest ||
        (await getTemporaryDownloadUrlWithMeta({
          storageProvider: media.storage_provider,
          objectKey: media.object_key,
          baseUrl: getTrustedProductionUrl(job.workspace_id) || '',
          mediaAssetId: media.id,
          expiresInSeconds: configuredTtl,
        }));

      const sanitizedMediaUrl = sanitizeSignedUrlForLogs(urlInfo.url);

      // 1C. Pre-flight video compatibility & R2 URL validation using matching HTTP GET Range request
      //     (NEVER HTTP HEAD on a GET-signed SigV4 URL!)
      const validation: VideoValidationReport = await validateVideoForInstagram({
        media,
        videoUrl: urlInfo.url,
        signedMethod: urlInfo.signedMethod,
        expectedUrlExpiresInSeconds: urlInfo.expiresInSeconds,
        urlExpiresAt: urlInfo.expiresAt,
        skipNetworkProbe: params.skipMediaNetworkProbe,
        allowInsecureHttpForTest: params.allowInsecureHttpForTest,
      });

      if (!validation.valid) {
        const primaryErr = validation.errors[0];
        const allMsgs = validation.errors.map((e) => e.message).join(' ');
        const anyTransient = validation.errors.every((e) => Boolean(e.transient));
        const anyActionRequired = validation.errors.some((e) => Boolean(e.actionRequired));
        onLog('error', `Validasi media & URL Cloudflare R2 untuk Instagram gagal: ${allMsgs}`, {
          processingStage: 'preflight_media_url_validation',
          httpMethod: validation.details.probeHttpMethod,
          signedMethod: validation.details.signedHttpMethod,
          responseStatus: validation.details.urlHttpStatus,
          urlExpiresAt: urlInfo.expiresAt,
          r2ErrorCode: validation.details.r2ErrorCode,
          sanitizedUrl: sanitizedMediaUrl,
          validationErrors: validation.errors,
        });
        return {
          outcome: 'retry_or_fail',
          errorCode: primaryErr?.code || 'IG_VIDEO_VALIDATION_ERROR',
          errorMessage: allMsgs,
          transient: anyTransient,
          actionRequired: anyActionRequired,
          httpStatus: validation.details.urlHttpStatus ?? undefined,
          clearContainer: false,
          providerMetadataPatch: {
            ...existingMeta,
            videoValidation: validation,
          },
        };
      }

      if (validation.warnings.length > 0) {
        onLog('warn', `Peringatan kompatibilitas video Instagram: ${validation.warnings.join(' ')}`, {
          processingStage: 'preflight_media_url_validation',
          httpMethod: validation.details.probeHttpMethod,
          responseStatus: validation.details.urlHttpStatus,
          urlExpiresAt: urlInfo.expiresAt,
        });
      }

      await persistIntermediateJobState(
        job.id,
        {
          status: 'Creating Container',
          processing_stage: 'Creating Container',
          progress_pct: 25,
          provider_metadata_json: JSON.stringify({
            ...existingMeta,
            videoValidation: {
              valid: true,
              warnings: validation.warnings,
              details: validation.details,
              urlExpiresAt: urlInfo.expiresAt,
            },
          }),
        },
        onPersistRemote
      );

      onLog('info', 'Membuat container media Instagram Reels (asinkron)...', {
        processingStage: 'Creating Container',
        httpMethod: validation.details.probeHttpMethod || 'GET',
        signedMethod: urlInfo.signedMethod,
        responseStatus: validation.details.urlHttpStatus,
        urlExpiresAt: urlInfo.expiresAt,
        urlTtlSeconds: urlInfo.expiresInSeconds,
        fileSizeBytes: validation.details.fileSizeBytes,
        sanitizedUrl: sanitizedMediaUrl,
      });

      let createResult: Awaited<
        ReturnType<typeof executeWithPlatformAuth<{ igUserId: string; containerId: string }>>
      >;
      try {
        createResult = await executeWithPlatformAuth<{ igUserId: string; containerId: string }>({
          socialAccountId: job.social_account_id,
          platform: 'instagram',
          stage: 'publish',
          allowRetryAfterRefresh: true,
          execute: async (ctx) => {
            const igUserId = String(ctx.metadata.igUserId || ctx.account.platform_account_id || '');
            if (!igUserId) {
              return {
                ok: false,
                httpStatus: 400,
                rawBody: 'MISSING_IG_USER_ID',
                parsedBody: {
                  error: {
                    code: 100,
                    message: 'ID akun Instagram Business/Creator tidak ditemukan.',
                  },
                },
              };
            }

            // Pass the exact unmodified SigV4 GET presigned URL to Meta's /{igUserId}/media endpoint.
            const resp = await fetch(
              `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`,
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  media_type: 'REELS',
                  video_url: urlInfo.url,
                  caption: caption.slice(0, 2200),
                  access_token: ctx.accessToken,
                }),
                signal: AbortSignal.timeout(20_000),
              }
            );
            const rawBody = await resp.text();
            let json: {
              id?: string;
              error?: { code?: number; error_subcode?: number; message?: string };
            } = {};
            try {
              json = JSON.parse(rawBody);
            } catch {
              // non-json
            }
            if (!resp.ok || !json.id) {
              // Explicitly distinguish Instagram media URL ingestion/download failures
              if (
                isInstagramMediaIngestionError({
                  errorCode: json.error?.code,
                  errorSubcode: json.error?.error_subcode,
                  message: json.error?.message || rawBody,
                })
              ) {
                throw new PlatformTokenError({
                  message: `Instagram gagal mengambil/mengunduh media video dari Cloudflare R2: ${sanitizeProviderError(
                    json.error?.message || rawBody,
                    'gagal mengunduh video dari URL media'
                  )}. Antrean akan membuat presigned URL baru saat percobaan ulang.`,
                  code: 'IG_MEDIA_INGESTION_FAILED',
                  kind: 'transient',
                  accountStatus: null,
                  httpStatus: resp.status,
                  retryable: true,
                  actionRequired: false,
                });
              }
              return {
                ok: false,
                httpStatus: resp.status,
                rawBody,
                parsedBody: json as unknown as Record<string, unknown>,
              };
            }
            return {
              ok: true,
              data: { igUserId, containerId: json.id },
            };
          },
        });
      } catch (createErr) {
        if (createErr instanceof PlatformTokenError && createErr.code === 'IG_MEDIA_INGESTION_FAILED') {
          onLog('error', createErr.message, {
            processingStage: 'Creating Container',
            httpMethod: 'POST',
            responseStatus: createErr.httpStatus ?? null,
            urlExpiresAt: urlInfo.expiresAt,
            sanitizedUrl: sanitizedMediaUrl,
          });
          return {
            outcome: 'retry_or_fail',
            errorCode: 'IG_MEDIA_INGESTION_FAILED',
            errorMessage: createErr.message,
            transient: true,
            actionRequired: false,
            httpStatus: createErr.httpStatus,
            clearContainer: true,
            providerMetadataPatch: {
              ...existingMeta,
              lastIngestionErrorAt: nowIso(),
              lastUrlExpiresAt: urlInfo.expiresAt,
            },
          };
        }
        throw createErr;
      }

      if (createResult.tokenCtx.refreshed) {
        onLog('info', 'Token Instagram/Meta diperbarui otomatis sebelum membuat container.');
      }

      const now = nowIso();
      const nextCheckAt = new Date(Date.now() + computeNextInstagramCheckIntervalMs(1)).toISOString();
      const nextMeta = {
        ...existingMeta,
        igUserId: createResult.data.igUserId,
        containerCreatedAt: now,
        videoUrlExpiresAt: urlInfo.expiresAt,
        videoValidation: {
          valid: true,
          warnings: validation.warnings,
          details: validation.details,
        },
      };

      // Persist container ID immediately BEFORE returning so it survives crashes/cold starts
      await persistIntermediateJobState(
        job.id,
        {
          status: 'Processing',
          processing_stage: 'Processing',
          progress_pct: 45,
          external_container_id: createResult.data.containerId,
          external_container_status: 'IN_PROGRESS',
          processing_started_at: now,
          last_checked_at: now,
          next_check_at: nextCheckAt,
          processing_attempts: 1,
          publish_submitted_at: null,
          provider_metadata_json: JSON.stringify(nextMeta),
        },
        onPersistRemote
      );

      onLog(
        'info',
        `Container Instagram berhasil dibuat (${createResult.data.containerId}). Menunggu transcode asinkron di server Meta.`,
        {
          containerId: createResult.data.containerId,
          nextCheckAt,
        }
      );

      return {
        outcome: 'pending_processing',
        status: 'Processing',
        processingStage: 'Processing',
        progressPct: 45,
        containerId: createResult.data.containerId,
        containerStatus: 'IN_PROGRESS',
        processingStartedAt: now,
        lastCheckedAt: now,
        nextCheckAt,
        processingAttempts: 1,
        publishSubmittedAt: null,
        message: 'Container Instagram dibuat dan sedang diproses secara asinkron oleh Meta.',
        providerMetadataPatch: nextMeta,
      };
    }

    // =========================================================================
    // PHASE 2 & 3: CHECK EXISTING CONTAINER STATUS & RECONCILE / PUBLISH
    // (NEVER recreates container or re-uploads video during normal processing!)
    // =========================================================================
    const statusCheck = await executeWithPlatformAuth<{
      igUserId: string;
      statusCode: string;
      statusDetail: string | null;
    }>({
      socialAccountId: job.social_account_id,
      platform: 'instagram',
      stage: 'publish',
      allowRetryAfterRefresh: true,
      execute: async (ctx) => {
        const igUserId = String(
          existingMeta.igUserId || ctx.metadata.igUserId || ctx.account.platform_account_id || ''
        );
        const resp = await fetch(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(existingContainerId)}?fields=status_code,status&access_token=${encodeURIComponent(ctx.accessToken)}`,
          { signal: AbortSignal.timeout(15_000) }
        );
        const rawBody = await resp.text();
        let json: { status_code?: string; status?: string; error?: Record<string, unknown> } = {};
        try {
          json = JSON.parse(rawBody);
        } catch {
          // non-json
        }
        if (!resp.ok || !json.status_code) {
          return {
            ok: false,
            httpStatus: resp.status,
            rawBody,
            parsedBody: json as unknown as Record<string, unknown>,
          };
        }
        return {
          ok: true,
          data: {
            igUserId,
            statusCode: String(json.status_code).toUpperCase(),
            statusDetail: json.status ? String(json.status) : null,
          },
        };
      },
    });

    const igUserId = statusCheck.data.igUserId;
    const statusCode = statusCheck.data.statusCode;
    const statusDetail = statusCheck.data.statusDetail;
    const checkedAt = nowIso();
    const processingStartedAt = job.processing_started_at || checkedAt;
    const attempts = Number(job.processing_attempts || 0) + 1;
    const elapsedMs = Math.max(0, Date.now() - new Date(processingStartedAt).getTime());

    // -------------------------------------------------------------------------
    // Case 2A: ALREADY PUBLISHED (reconcile without calling media_publish again)
    // -------------------------------------------------------------------------
    if (statusCode === 'PUBLISHED') {
      const reconciled = await reconcileRecentInstagramMedia({
        igUserId,
        accessToken: statusCheck.tokenCtx.accessToken,
        expectedCaption: caption,
        publishSubmittedAt: job.publish_submitted_at || processingStartedAt,
      });

      const resolvedId = reconciled?.id || existingContainerId;
      const resolvedUrl =
        reconciled?.permalink ||
        (reconciled?.id
          ? await fetchPublishedPermalink(reconciled.id, statusCheck.tokenCtx.accessToken)
          : `https://www.instagram.com/reel/${resolvedId}/`);

      onLog('info', `Rekonsiliasi Instagram: container ${existingContainerId} sudah berstatus PUBLISHED.`, {
        containerId: existingContainerId,
        platformPostId: resolvedId,
        reconciledFromMediaList: Boolean(reconciled),
      });

      return {
        outcome: 'published',
        platformPostId: resolvedId,
        publishedUrl: resolvedUrl,
        containerId: existingContainerId,
        reconciled: true,
        providerMetadataPatch: {
          ...existingMeta,
          igUserId,
          lastContainerStatus: 'PUBLISHED',
          reconciledAt: checkedAt,
        },
      };
    }

    // -------------------------------------------------------------------------
    // Case 2B: STILL IN_PROGRESS (normal async processing — NOT a failure!)
    // -------------------------------------------------------------------------
    if (statusCode === 'IN_PROGRESS') {
      if (elapsedMs >= IG_MAX_PROCESSING_WAIT_MS || attempts >= IG_MAX_PROCESSING_CHECKS) {
        onLog(
          'warn',
          `Container Instagram ${existingContainerId} masih IN_PROGRESS setelah ${Math.round(elapsedMs / 60_000)} menit (${attempts} pengecekan).`,
          { containerId: existingContainerId, elapsedMs, attempts }
        );
        return {
          outcome: 'retry_or_fail',
          errorCode: 'IG_PROCESSING_MAX_WAIT_EXCEEDED',
          errorMessage: `Container Instagram (${existingContainerId}) belum selesai diproses oleh Meta setelah ${Math.round(elapsedMs / 60_000)} menit. Antrean akan menjadwalkan percobaan ulang.`,
          transient: true,
          actionRequired: false,
          clearContainer: true,
          providerMetadataPatch: {
            ...existingMeta,
            lastContainerStatus: 'IN_PROGRESS',
            timedOutContainerId: existingContainerId,
            lastCheckedAt: checkedAt,
          },
        };
      }

      const nextCheckAt = new Date(
        Date.now() + computeNextInstagramCheckIntervalMs(attempts)
      ).toISOString();
      const progressPct = Math.min(80, 45 + Math.min(35, attempts * 4));

      onLog(
        'info',
        `Container Instagram ${existingContainerId} masih IN_PROGRESS (cek #${attempts}). Dijadwalkan periksa ulang tanpa membuat container baru.`,
        { containerId: existingContainerId, nextCheckAt, attempts }
      );

      return {
        outcome: 'pending_processing',
        status: 'Processing',
        processingStage: 'Processing',
        progressPct,
        containerId: existingContainerId,
        containerStatus: 'IN_PROGRESS',
        processingStartedAt,
        lastCheckedAt: checkedAt,
        nextCheckAt,
        processingAttempts: attempts,
        publishSubmittedAt: job.publish_submitted_at || null,
        message: `Instagram sedang memproses container ${existingContainerId} (pengecekan #${attempts}).`,
        providerMetadataPatch: {
          ...existingMeta,
          igUserId,
          lastContainerStatus: 'IN_PROGRESS',
          lastStatusDetail: statusDetail,
        },
      };
    }

    // -------------------------------------------------------------------------
    // Case 2C: EXPIRED
    // -------------------------------------------------------------------------
    if (statusCode === 'EXPIRED') {
      if (job.publish_submitted_at) {
        const reconciled = await reconcileRecentInstagramMedia({
          igUserId,
          accessToken: statusCheck.tokenCtx.accessToken,
          expectedCaption: caption,
          publishSubmittedAt: job.publish_submitted_at,
        });
        if (reconciled) {
          onLog('info', `Rekonsiliasi berhasil meski container EXPIRED: media ${reconciled.id} ditemukan terbit.`);
          return {
            outcome: 'published',
            platformPostId: reconciled.id,
            publishedUrl: reconciled.permalink,
            containerId: existingContainerId,
            reconciled: true,
            providerMetadataPatch: { ...existingMeta, lastContainerStatus: 'EXPIRED_RECONCILED' },
          };
        }
      }

      onLog('warn', `Container Instagram ${existingContainerId} kedaluwarsa (EXPIRED).`, {
        containerId: existingContainerId,
        statusDetail,
      });

      return {
        outcome: 'retry_or_fail',
        errorCode: 'IG_CONTAINER_EXPIRED',
        errorMessage:
          'Container media Instagram kedaluwarsa sebelum dipublikasikan. Antrean akan membuat container baru saat retry.',
        transient: true,
        actionRequired: false,
        clearContainer: true,
        providerMetadataPatch: {
          ...existingMeta,
          lastContainerStatus: 'EXPIRED',
          expiredContainerId: existingContainerId,
        },
      };
    }

    // -------------------------------------------------------------------------
    // Case 2D: ERROR
    // -------------------------------------------------------------------------
    if (statusCode === 'ERROR') {
      const detailText = statusDetail ? ` Detail Meta: ${sanitizeProviderError(statusDetail, statusDetail)}` : '';
      const isIngestionFailure = isInstagramMediaIngestionError({ message: statusDetail });
      const isPermanentMediaRejection =
        !isIngestionFailure &&
        /codec|aspect|format|duration|corrupt|unsupported|resolution|bitrate|audio|video/i.test(
          statusDetail || ''
        );

      onLog(
        'error',
        `Instagram melaporkan ERROR saat memproses container ${existingContainerId}.${detailText}`,
        {
          processingStage: 'Processing',
          containerId: existingContainerId,
          statusDetail,
          isIngestionFailure,
          isPermanentMediaRejection,
          urlExpiresAt: (existingMeta.videoUrlExpiresAt as string | undefined) || null,
        }
      );

      return {
        outcome: 'retry_or_fail',
        errorCode: isIngestionFailure ? 'IG_MEDIA_INGESTION_FAILED' : 'IG_PROCESSING_ERROR',
        errorMessage: isIngestionFailure
          ? `Instagram gagal mengunduh/mengambil video dari URL media Cloudflare R2.${detailText} Antrean akan membuat presigned URL baru saat percobaan ulang.`
          : `Instagram gagal memproses media video.${detailText}`,
        transient: isIngestionFailure || !isPermanentMediaRejection,
        actionRequired: false,
        clearContainer: true,
        providerMetadataPatch: {
          ...existingMeta,
          lastContainerStatus: 'ERROR',
          lastStatusDetail: statusDetail,
          failedContainerId: existingContainerId,
          ingestionFailureDetected: isIngestionFailure,
        },
      };
    }

    // -------------------------------------------------------------------------
    // Case 2E: FINISHED -> Ready to Publish -> Reconcile if previously submitted -> media_publish
    // -------------------------------------------------------------------------
    if (statusCode === 'FINISHED') {
      // If a previous worker already submitted media_publish and timed out/crashed,
      // reconcile against recent IG media FIRST so we NEVER publish duplicate Reels!
      if (job.publish_submitted_at) {
        const reconciled = await reconcileRecentInstagramMedia({
          igUserId,
          accessToken: statusCheck.tokenCtx.accessToken,
          expectedCaption: caption,
          publishSubmittedAt: job.publish_submitted_at,
        });
        if (reconciled) {
          onLog(
            'info',
            `Rekonsiliasi media_publish berhasil: Reel ${reconciled.id} sudah terbit sebelumnya (duplikasi dicegah).`,
            { containerId: existingContainerId, platformPostId: reconciled.id }
          );
          return {
            outcome: 'published',
            platformPostId: reconciled.id,
            publishedUrl: reconciled.permalink,
            containerId: existingContainerId,
            reconciled: true,
            providerMetadataPatch: {
              ...existingMeta,
              lastContainerStatus: 'FINISHED_RECONCILED',
              reconciledAt: checkedAt,
            },
          };
        }

        // Give Meta at least 45 seconds after previous media_publish submission before re-issuing
        const sinceSubmitMs = Date.now() - new Date(job.publish_submitted_at).getTime();
        if (sinceSubmitMs < 45_000) {
          const nextCheckAt = new Date(Date.now() + 20_000).toISOString();
          onLog(
            'info',
            `Menunggu konfirmasi hasil media_publish sebelumnya untuk container ${existingContainerId} sebelum memutuskan percobaan ulang.`,
            { containerId: existingContainerId, sinceSubmitMs }
          );
          return {
            outcome: 'pending_processing',
            status: 'Publishing',
            processingStage: 'Publishing',
            progressPct: 90,
            containerId: existingContainerId,
            containerStatus: 'FINISHED',
            processingStartedAt,
            lastCheckedAt: checkedAt,
            nextCheckAt,
            processingAttempts: attempts,
            publishSubmittedAt: job.publish_submitted_at,
            message: 'Merekonsiliasi status publikasi Instagram yang sebelumnya tertunda.',
            providerMetadataPatch: { ...existingMeta, lastContainerStatus: 'FINISHED' },
          };
        }
      }

      // Transition Ready to Publish -> Publishing and persist publish_submitted_at BEFORE calling media_publish
      const submitIso = nowIso();
      await persistIntermediateJobState(
        job.id,
        {
          status: 'Publishing',
          processing_stage: 'Publishing',
          progress_pct: 88,
          external_container_status: 'FINISHED',
          last_checked_at: checkedAt,
          processing_attempts: attempts,
          publish_submitted_at: submitIso,
          provider_metadata_json: JSON.stringify({
            ...existingMeta,
            igUserId,
            lastContainerStatus: 'FINISHED',
            lastPublishSubmitAt: submitIso,
          }),
        },
        onPersistRemote
      );

      onLog('info', `Container Instagram ${existingContainerId} berstatus FINISHED. Memanggil media_publish...`, {
        containerId: existingContainerId,
      });

      let pubResp: Response;
      try {
        pubResp = await fetch(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media_publish`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              creation_id: existingContainerId,
              access_token: statusCheck.tokenCtx.accessToken,
            }),
            signal: AbortSignal.timeout(20_000),
          }
        );
      } catch (networkErr) {
        // Uncertain outcome: media_publish response timed out or dropped AFTER Meta may have committed it!
        // Keep containerId & publish_submitted_at so the next worker reconciles instead of duplicating!
        const nextCheckAt = new Date(Date.now() + 20_000).toISOString();
        onLog(
          'warn',
          `Respons media_publish Instagram terputus/timeout (${networkErr instanceof Error ? networkErr.message : 'jaringan'}). Worker berikutnya akan merekonsiliasi status container ${existingContainerId} sebelum mencoba ulang.`,
          { containerId: existingContainerId, nextCheckAt }
        );
        return {
          outcome: 'pending_processing',
          status: 'Publishing',
          processingStage: 'Publishing',
          progressPct: 90,
          containerId: existingContainerId,
          containerStatus: 'FINISHED',
          processingStartedAt,
          lastCheckedAt: checkedAt,
          nextCheckAt,
          processingAttempts: attempts,
          publishSubmittedAt: submitIso,
          message: 'Menunggu rekonsiliasi hasil media_publish Instagram (mencegah publikasi ganda).',
          providerMetadataPatch: {
            ...existingMeta,
            igUserId,
            lastContainerStatus: 'FINISHED',
            publishResponseUncertain: true,
          },
        };
      }

      const pubRaw = await pubResp.text();
      let pubJson: {
        id?: string;
        error?: { code?: number; error_subcode?: number; message?: string };
      } = {};
      try {
        pubJson = JSON.parse(pubRaw);
      } catch {
        // non-json
      }

      if (pubResp.ok && pubJson.id) {
        const permalink = await fetchPublishedPermalink(pubJson.id, statusCheck.tokenCtx.accessToken);
        return {
          outcome: 'published',
          platformPostId: pubJson.id,
          publishedUrl: permalink,
          containerId: existingContainerId,
          reconciled: false,
          providerMetadataPatch: {
            ...existingMeta,
            igUserId,
            lastContainerStatus: 'PUBLISHED',
            publishedAt: nowIso(),
          },
        };
      }

      // Check if Meta says media not ready yet (9007 / 2207027) -> schedule another check instead of failing
      const errCodeNum = Number(pubJson.error?.code || 0);
      const errSubcode = Number(pubJson.error?.error_subcode || 0);
      if (errCodeNum === 9007 || errSubcode === 2207027 || /not ready|still processing/i.test(pubJson.error?.message || '')) {
        const nextCheckAt = new Date(Date.now() + 25_000).toISOString();
        onLog(
          'warn',
          `Meta mengembalikan status container belum siap saat media_publish (${errCodeNum}/${errSubcode}). Menjadwalkan pemeriksaan ulang.`,
          { containerId: existingContainerId, nextCheckAt }
        );
        return {
          outcome: 'pending_processing',
          status: 'Processing',
          processingStage: 'Processing',
          progressPct: 82,
          containerId: existingContainerId,
          containerStatus: 'IN_PROGRESS',
          processingStartedAt,
          lastCheckedAt: checkedAt,
          nextCheckAt,
          processingAttempts: attempts,
          publishSubmittedAt: null,
          message: 'Container Instagram masih menyelesaikan finalisasi di server Meta.',
          providerMetadataPatch: { ...existingMeta, igUserId, lastContainerStatus: 'IN_PROGRESS' },
        };
      }

      // If 5xx or ambiguous error after submit, reconcile first before classifying as failure
      if (pubResp.status >= 500) {
        const reconciled = await reconcileRecentInstagramMedia({
          igUserId,
          accessToken: statusCheck.tokenCtx.accessToken,
          expectedCaption: caption,
          publishSubmittedAt: submitIso,
        });
        if (reconciled) {
          return {
            outcome: 'published',
            platformPostId: reconciled.id,
            publishedUrl: reconciled.permalink,
            containerId: existingContainerId,
            reconciled: true,
            providerMetadataPatch: { ...existingMeta, lastContainerStatus: 'PUBLISHED' },
          };
        }
      }

      return await classifyIgFailure({
        tokenCtx: statusCheck.tokenCtx,
        httpStatus: pubResp.status,
        rawBody: pubRaw,
        parsedBody: pubJson as unknown as Record<string, unknown>,
        fallbackCode: 'IG_PUBLISH_ERROR',
        fallbackMessage: pubJson.error?.message || `Publikasi Instagram Reels gagal (HTTP ${pubResp.status}).`,
        clearContainer: false,
      });
    }

    // Any other unknown status code -> schedule check safely
    const nextCheckAt = new Date(Date.now() + 30_000).toISOString();
    return {
      outcome: 'pending_processing',
      status: 'Processing',
      processingStage: 'Processing',
      progressPct: Math.max(45, job.progress_pct || 45),
      containerId: existingContainerId,
      containerStatus: statusCode || 'IN_PROGRESS',
      processingStartedAt,
      lastCheckedAt: checkedAt,
      nextCheckAt,
      processingAttempts: attempts,
      publishSubmittedAt: job.publish_submitted_at || null,
      message: `Status container Instagram (${statusCode || 'UNKNOWN'}) masih dipantau.`,
      providerMetadataPatch: { ...existingMeta, lastContainerStatus: statusCode || 'UNKNOWN' },
    };
  } catch (err) {
    if (err instanceof PlatformTokenError) {
      return {
        outcome: 'retry_or_fail',
        errorCode: err.code,
        errorMessage: err.message,
        transient: err.retryable,
        actionRequired: err.actionRequired,
        httpStatus: err.httpStatus,
        clearContainer: false,
      };
    }
    return {
      outcome: 'retry_or_fail',
      errorCode: 'IG_ASYNC_STEP_ERROR',
      errorMessage: sanitizeProviderError(err, 'Kesalahan jaringan saat memproses antrean Instagram.'),
      transient: true,
      actionRequired: false,
      clearContainer: false,
    };
  }
}
