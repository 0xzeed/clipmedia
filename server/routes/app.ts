import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { db, ensureDefaultIntegrationRows, getTrustedProductionUrl, IS_SERVERLESS, newId, normalizeUtcIso, nowIso, PLATFORMS } from '../db.ts';
import type { PlatformType } from '../db.ts';
import {
  buildAuthCookieHeader,
  decryptSecret,
  encryptSecret,
  maskSecret,
  parseCookies,
  SB_REFRESH_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  sha256Hex,
  signSessionToken,
  timingSafeStringMatch,
  verifySessionToken,
} from '../crypto.ts';
import type { SessionPayload } from '../crypto.ts';
import {
  getInfraStatus,
  getPreviewOrigin,
  getSessionSecret,
  normalizeTrustedProductionUrl,
  verifyTokenEncryptionKey,
} from '../config.ts';
import {
  buildPaginationMeta,
  parsePaginationParams,
  parseSinceParam,
  sendJsonWithEtag,
  setCacheDiagnosticsHeaders,
  truncatePreview,
} from '../httpUtils.ts';
import {
  getRetentionStatus,
  runOperationalRetention,
  runOperationalRetentionIfDue,
} from '../retention.ts';
import { getEgressDiagnosticsReport } from '../egressMonitor.ts';
import { getSharedCacheStatus } from '../sharedCache.ts';
import {
  buildR2CorsPolicy,
  createPresignedThumbnailUpload,
  createPresignedUpload,
  getTemporaryDownloadUrl,
  getTemporaryDownloadUrlWithMeta,
  isValidWorkspaceObjectKey,
  resolveSafeLocalPath,
  sanitizeDownloadFilename,
  testR2Connection,
  verifySignedLocalUploadQuery,
  verifyStoredObject,
} from '../storage.ts';
import {
  createSupabaseAnonClient,
  fetchAuthenticatedSuperAdminFromSupabase,
  getSupabaseProjectInfo,
  getSupabasePublicConfig,
  sanitizeSupabaseErrorMessage,
  testSupabaseConnection,
} from '../supabase.ts';
import {
  ALLOWED_API_KEY_SCOPES,
  assignApiKeyToAgent,
  bulkDeleteInactiveWorkspaceApiKeys,
  createWorkspaceApiKey,
  deleteInactiveWorkspaceApiKey,
  listWorkspaceApiKeys,
  revokeWorkspaceApiKey,
  sanitizeApiKeyError,
} from '../apiKeys.ts';
import {
  ALLOWED_AGENT_TYPES,
  archiveWorkspaceAgent,
  createWorkspaceAgent,
  generateAgentSetupGuide,
  generateMuseConnectorGuide,
  getWorkspaceAgent,
  getWorkspaceAgentDetail,
  listWorkspaceAgents,
  pauseWorkspaceAgent,
  resumeWorkspaceAgent,
  sanitizeAgentError,
  updateAgentCapabilities,
  updateWorkspaceAgent,
} from '../agents.ts';
import {
  cancelAgentTask,
  createAgentTask,
  getAgentTaskByIdWorkspace,
  getAgentTaskSummaryCounts,
  getAgentTaskSummaryCountsAsync,
  listAgentConversationSessions,
  listAgentTasks,
  listAgentTasksAsync,
  resetConversationSession,
  retryAgentTaskAdmin,
  type AgentTaskRecord,
} from '../agentTasks.ts';
import {
  activateTelegramRouterWebhook,
  deactivateTelegramRouterWebhook,
  generateTelegramWebhookSecret,
  getTelegramRouterPublicConfig,
  getTelegramWebhookInfo,
  handleIncomingTelegramWebhookUpdate,
  saveTelegramRouterConfig,
  type TelegramWebhookUpdate,
} from '../telegramRouter.ts';
import { verifySignedLocalAttachmentQuery } from '../telegramAttachments.ts';
import {
  deriveInternalTitle,
  normalizeAndDeduplicateHashtags,
} from '../../shared/publishingText.ts';
import type { ApiKeyFilterStatus } from '../apiKeys.ts';
import {
  connectMetaPagesFromSession,
  createOAuthAuthorizationUrl,
  exchangeOAuthCallback,
  inspectMetaPageById,
  PLATFORM_GUIDES,
  testIntegrationConnection,
} from '../oauth.ts';
import { MetaOAuthError } from '../metaOAuth.ts';
import {
  cleanupExpiredMedia,
  DEFAULT_WORKER_BATCH_SIZE,
  deleteMediaAssetSafely,
  getQueueDiagnostics,
  processPendingQueue,
  verifyAndPrepareJobForSafeRetry,
} from '../queue.ts';
import {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  dispatchWebhookEvent,
  listWebhooks,
  retryWebhookDelivery,
  testWebhookEndpoint,
  updateWebhookEndpoint,
} from '../webhooks.ts';
import {
  cacheVerifiedSuperAdminLocally,
  checkSupabaseSyncParity,
  deleteRemoteRecordStrict,
  flushPendingSync,
  getPhase4FeatureFlags,
  hydrateFromSupabase,
  invalidateApiKeyCache,
  persistNewPostAndJobsAuthoritative,
  refreshAccountGroupsFromSupabase,
  refreshAgentsFromSupabase,
  refreshAgentTasksFromSupabase,
  refreshMediaAssetsFromSupabase,
  refreshPhase4FeatureFlagsFromSupabase,
  refreshPublishJobsFromSupabase,
  refreshSingleMediaAssetFromSupabase,
  resolvePrimaryWorkspaceIdFromSupabase,
  savePhase4FeatureFlags,
  SupabasePersistenceError,
  syncAfterWriteStrict,
  syncProfilesAndWorkspacesFromSupabase,
  syncPublishJobRowAuthoritative,
  syncWorkspaceToSupabase,
  upsertMediaAssetAuthoritative,
} from '../sync.ts';
import {
  approveContentReview,
  assignItemsToBatch,
  buildBatchApprovalPreview,
  createContentBatch,
  createContentItem,
  createContentProject,
  createContentRevision,
  detectScheduleConflicts,
  executeBatchAction,
  getContentCalendarEvents,
  getContentItemDetail,
  getContentProjectLocal,
  getProductionMonitorSnapshot,
  listContentBatches,
  listContentItems,
  listContentProjects,
  listPublishingProviders,
  PIPELINE_STAGES,
  publishOrScheduleContentItem,
  registerMediaVersion,
  retryFailedTargetsOnly,
  suggestSmartSlots,
  switchContentMediaVersion,
  updateContentItem,
  updateContentProject,
} from '../contentProduction.ts';
import type { PipelineStage } from '../contentProduction.ts';
import { sendInteractiveContentCard } from '../telegramContentCards.ts';
import {
  BLOCKING_MEDIA_JOB_STATUS_SET,
  cleanDefaultTitle,
  computeExpirationForRetention,
  createSignedLocalMediaQuery,
  getActiveMediaJobReferences,
  getMediaLibraryData,
  getWorkspaceRetentionPolicy,
  previewManualStorageCleanup,
  reconcileWorkspaceStorage,
  recordMediaAuditLog,
  safeDeleteMediaAsset,
  verifySignedLocalMediaQuery,
} from '../mediaLibrary.ts';
import type { MediaLibraryQueryOptions, MediaRetentionMode } from '../mediaLibrary.ts';
import {
  deleteTelegramConfig,
  getTelegramIntegrationState,
  notifyTelegramPublishingScheduled,
  notifyTelegramVideoReceived,
  saveTelegramConfig,
  sendTelegramTestMessage,
  TelegramValidationError,
  testTelegramConnection,
} from '../telegram.ts';
import {
  evaluateAccountTokenHealth,
  isAccountQueueEligible,
  persistIntegrationConfigAuthoritative,
  recomputeIntegrationSummaryStatus,
  resolveEffectiveAccountStatus,
  resolveEffectiveIntegrationStatus,
  softDisconnectSocialAccountAuthoritative,
  syncAuthoritativeOAuthStateFromSupabase,
  validateAccountConnection,
} from '../tokenManager.ts';
import {
  executeLegacyAgentMigration,
  scanLegacyRecordsForAgent,
} from '../legacyMigration.ts';

interface AuthedRequest extends Request {
  session?: SessionPayload;
}

interface ProfileRecord {
  id: string;
  workspace_id: string;
  full_name: string;
  email: string;
  password_hash: string;
  role: string;
  is_super_admin: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sendRouteError(res: Response, err: unknown, fallbackMessage: string): void {
  if (err instanceof SupabasePersistenceError) {
    res.status(err.httpStatus).json({
      error: err.message,
      errorCode: err.errorCode,
      errorCategory: err.errorCategory,
      errorSource: 'supabase',
    });
    return;
  }
  res.status(500).json({
    error: err instanceof Error ? sanitizeSupabaseErrorMessage(err.message, fallbackMessage) : fallbackMessage,
    errorCode: 'INTERNAL_SERVER_ERROR',
    errorCategory: 'database',
    errorSource: 'backend',
  });
}

function isHttpsRequest(req: Request): boolean {
  if (IS_SERVERLESS) return true;
  const proto = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim().toLowerCase();
  return req.secure || proto === 'https';
}

function setSessionCookies(
  req: Request,
  res: Response,
  sessionToken: string,
  supabaseRefreshToken?: string | null
): void {
  const isHttps = isHttpsRequest(req);
  const cookies: string[] = [
    buildAuthCookieHeader(SESSION_COOKIE_NAME, sessionToken, {
      maxAgeSeconds: SESSION_TTL_SECONDS,
      isHttps,
    }),
  ];
  if (supabaseRefreshToken) {
    try {
      const encryptedRefresh = encryptSecret(supabaseRefreshToken);
      cookies.push(
        buildAuthCookieHeader(SB_REFRESH_COOKIE_NAME, encryptedRefresh, {
          maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
          isHttps,
        })
      );
    } catch {
      // Non-blocking if encryption fails
    }
  }
  res.setHeader('Set-Cookie', cookies);
}

function clearSessionCookies(req: Request, res: Response): void {
  const isHttps = isHttpsRequest(req);
  res.setHeader('Set-Cookie', [
    buildAuthCookieHeader(SESSION_COOKIE_NAME, '', { maxAgeSeconds: 0, isHttps }),
    buildAuthCookieHeader(SB_REFRESH_COOKIE_NAME, '', { maxAgeSeconds: 0, isHttps }),
  ]);
}

function verifyCsrfForCookieMutation(req: Request): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  if (req.headers['x-requested-with'] === 'ClipMedia') return true;
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const expectedHost = (
      (req.headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim() ||
      req.get('host') ||
      ''
    ).toLowerCase();
    return Boolean(expectedHost && originHost === expectedHost);
  } catch {
    return false;
  }
}

function getCanonicalSuperAdmin(): ProfileRecord | null {
  const explicitSuper = db
    .prepare(
      `SELECT p.id, p.workspace_id, p.full_name, p.email, p.password_hash, p.role, p.is_super_admin, p.archived_at, p.created_at, p.updated_at
       FROM profiles p
       INNER JOIN workspaces w ON w.id = p.workspace_id
       WHERE p.archived_at IS NULL
         AND w.archived_at IS NULL
         AND (p.role = 'super_admin' OR p.is_super_admin = 1)
       ORDER BY w.is_primary DESC, p.created_at ASC
       LIMIT 1`
    )
    .get() as ProfileRecord | undefined;
  return explicitSuper ?? null;
}

function isAuthorizedSuperAdminProfile(profile: ProfileRecord | null | undefined): profile is ProfileRecord {
  if (!profile) return false;
  if (profile.archived_at) return false;
  if (profile.role !== 'super_admin' && !profile.is_super_admin) return false;
  if (!profile.workspace_id) return false;

  const activeWorkspace = db
    .prepare(`SELECT id FROM workspaces WHERE id = ? AND archived_at IS NULL AND is_primary = 1 LIMIT 1`)
    .get(profile.workspace_id) as { id: string } | undefined;
  return Boolean(activeWorkspace);
}

interface VerifiedSupabaseTokenEntry {
  userId: string;
  workspaceId: string;
  email: string;
  expiresAtMs: number;
}

const VERIFIED_SB_TOKEN_TTL_MS = 60_000;
const verifiedSupabaseTokenCache = new Map<string, VerifiedSupabaseTokenEntry>();

function decodeJwtExpMs(jwt: string): number | null {
  try {
    const parts = jwt.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function getCachedSupabaseToken(token: string): VerifiedSupabaseTokenEntry | null {
  const key = sha256Hex(token);
  const entry = verifiedSupabaseTokenCache.get(key);
  if (!entry) return null;
  if (Date.now() >= entry.expiresAtMs) {
    verifiedSupabaseTokenCache.delete(key);
    return null;
  }
  return entry;
}

function setCachedSupabaseToken(token: string, entry: Omit<VerifiedSupabaseTokenEntry, 'expiresAtMs'>): void {
  const jwtExpMs = decodeJwtExpMs(token);
  const now = Date.now();
  const maxAllowedExp = now + VERIFIED_SB_TOKEN_TTL_MS;
  const expiresAtMs = jwtExpMs ? Math.min(jwtExpMs, maxAllowedExp) : maxAllowedExp;
  if (expiresAtMs <= now) return;
  if (verifiedSupabaseTokenCache.size >= 16) {
    const firstKey = verifiedSupabaseTokenCache.keys().next().value;
    if (firstKey) verifiedSupabaseTokenCache.delete(firstKey);
  }
  verifiedSupabaseTokenCache.set(sha256Hex(token), { ...entry, expiresAtMs });
}

function evictCachedSupabaseToken(token: string | undefined | null): void {
  if (!token) return;
  verifiedSupabaseTokenCache.delete(sha256Hex(token));
}

function getActiveSuperAdminCount(): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM profiles p
       INNER JOIN workspaces w ON w.id = p.workspace_id
       WHERE p.archived_at IS NULL
         AND w.archived_at IS NULL
         AND (p.role = 'super_admin' OR p.is_super_admin = 1)`
    )
    .get() as { cnt: number };
  return row.cnt;
}

function toPublicProfile(p: ProfileRecord) {
  return {
    id: p.id,
    workspace_id: p.workspace_id,
    full_name: p.full_name,
    email: p.email,
    role: 'super_admin',
    created_at: p.created_at,
  };
}

function ensureAppSettingsRow(workspaceId: string): Record<string, unknown> {
  let settings = db
    .prepare(`SELECT * FROM app_settings WHERE workspace_id = ?`)
    .get(workspaceId) as Record<string, unknown> | undefined;
  if (!settings) {
    const ts = nowIso();
    db.prepare(
      `INSERT OR IGNORE INTO app_settings (workspace_id, app_name, timezone, public_registration_enabled, updated_at)
       VALUES (?, 'ClipMedia', 'Asia/Jakarta', 0, ?)`
    ).run(workspaceId, ts);
    settings = db
      .prepare(`SELECT * FROM app_settings WHERE workspace_id = ?`)
      .get(workspaceId) as Record<string, unknown> | undefined;
  }
  return (
    settings || {
      workspace_id: workspaceId,
      app_name: 'ClipMedia',
      production_url: null,
      timezone: 'Asia/Jakarta',
      default_publish_interval_minutes: 30,
      default_account_group_id: null,
      default_max_retries: 3,
      retry_backoff_seconds: 60,
      default_retention_hours: 168,
      failed_retention_hours: 168,
      auto_cleanup_enabled: 1,
      theme_mode: 'dark',
      public_registration_enabled: 0,
      updated_at: nowIso(),
    }
  );
}

function extractUserTokenFromRequest(req: Request): string {
  const customHeader = req.headers['x-clipmedia-auth'];
  if (typeof customHeader === 'string' && customHeader.trim()) {
    const val = customHeader.trim();
    return val.startsWith('Bearer ') ? val.slice(7).trim() : val;
  }
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return '';
}

async function resolveSessionFromRequest(
  req: Request,
  res: Response
): Promise<{
  session: SessionPayload | null;
  profile: ProfileRecord | null;
  refreshedToken: string | null;
  usedCookie: boolean;
  errorStatus?: number;
  errorMessage?: string;
  errorCode?: string;
  errorCategory?: string;
  errorSource?: 'supabase' | 'backend';
}> {
  const bearerToken = extractUserTokenFromRequest(req);
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME] || '';
  const hasAnyAuthCookie = Boolean(cookieToken || cookies[SB_REFRESH_COOKIE_NAME]);

  const rawToken = bearerToken || cookieToken;
  const usedCookie = !bearerToken && Boolean(cookieToken);

  // Fast path: unauthenticated caller with neither session token nor Supabase refresh cookie.
  // NEVER query protected profiles or workspaces before authentication.
  if (!rawToken && !cookies[SB_REFRESH_COOKIE_NAME]) {
    return {
      session: null,
      profile: null,
      refreshedToken: null,
      usedCookie: false,
      errorStatus: 401,
      errorMessage: 'Sesi login Super Admin diperlukan.',
      errorCode: 'AUTH_REQUIRED',
      errorCategory: 'auth',
      errorSource: 'backend',
    };
  }

  let session = rawToken ? verifySessionToken(rawToken) : null;
  let refreshedToken: string | null = null;

  // Support direct Supabase user access token (3-part JWT) in Authorization: Bearer
  if (!session && bearerToken && bearerToken.split('.').length === 3 && !bearerToken.startsWith('sb_')) {
    const cached = getCachedSupabaseToken(bearerToken);
    if (cached) {
      const cachedProfile = db
        .prepare(
          `SELECT id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at
           FROM profiles WHERE id = ? LIMIT 1`
        )
        .get(cached.userId) as ProfileRecord | undefined;
      if (cachedProfile && isAuthorizedSuperAdminProfile(cachedProfile)) {
        const expSec = Math.floor(cached.expiresAtMs / 1000);
        return {
          session: {
            userId: cachedProfile.id,
            workspaceId: cachedProfile.workspace_id,
            email: cachedProfile.email,
            role: 'super_admin',
            authProvider: 'supabase',
            exp: expSec,
          },
          profile: cachedProfile,
          refreshedToken: null,
          usedCookie: false,
        };
      }
      evictCachedSupabaseToken(bearerToken);
    }

    const verified = await fetchAuthenticatedSuperAdminFromSupabase(bearerToken, '');
    if (verified.ok) {
      cacheVerifiedSuperAdminLocally(verified.workspace, verified.profile);
      const localIntegrations = db
        .prepare(`SELECT COUNT(*) AS cnt FROM integration_configs WHERE workspace_id = ?`)
        .get(verified.profile.workspace_id) as { cnt: number };
      if (localIntegrations.cnt === 0) {
        await hydrateFromSupabase().catch(() => undefined);
      }
      ensureAppSettingsRow(verified.profile.workspace_id);

      const profileRecord = db
        .prepare(
          `SELECT id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at
           FROM profiles WHERE id = ? LIMIT 1`
        )
        .get(verified.profile.id) as ProfileRecord | undefined;

      if (profileRecord) {
        setCachedSupabaseToken(bearerToken, {
          userId: profileRecord.id,
          workspaceId: profileRecord.workspace_id,
          email: profileRecord.email,
        });
        const expSec = Math.floor((decodeJwtExpMs(bearerToken) || Date.now() + VERIFIED_SB_TOKEN_TTL_MS) / 1000);
        return {
          session: {
            userId: profileRecord.id,
            workspaceId: profileRecord.workspace_id,
            email: profileRecord.email,
            role: 'super_admin',
            authProvider: 'supabase',
            exp: expSec,
          },
          profile: profileRecord,
          refreshedToken: null,
          usedCookie: false,
        };
      }
    } else {
      return {
        session: null,
        profile: null,
        refreshedToken: null,
        usedCookie: false,
        errorStatus: verified.httpStatus,
        errorMessage: verified.error,
        errorCode: verified.errorCode,
        errorCategory: verified.errorCategory,
        errorSource: 'supabase',
      };
    }
  }

  // Attempt seamless Supabase Auth refresh using encrypted HttpOnly refresh cookie if session cookie expired
  if (!session && cookies[SB_REFRESH_COOKIE_NAME]) {
    const supabaseAnon = createSupabaseAnonClient();
    if (supabaseAnon) {
      try {
        const refreshToken = decryptSecret(cookies[SB_REFRESH_COOKIE_NAME]);
        const { data, error } = await supabaseAnon.auth.refreshSession({ refresh_token: refreshToken });
        if (!error && data.user && data.session) {
          const verified = await fetchAuthenticatedSuperAdminFromSupabase(
            data.session.access_token,
            data.user.id
          );
          if (verified.ok) {
            cacheVerifiedSuperAdminLocally(verified.workspace, verified.profile);
            const localIntegrations = db
              .prepare(`SELECT COUNT(*) AS cnt FROM integration_configs WHERE workspace_id = ?`)
              .get(verified.profile.workspace_id) as { cnt: number };
            if (localIntegrations.cnt === 0) {
              await hydrateFromSupabase().catch(() => undefined);
            }
            ensureAppSettingsRow(verified.profile.workspace_id);

            const profileRecord = db
              .prepare(
                `SELECT id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at
                 FROM profiles WHERE id = ? LIMIT 1`
              )
              .get(verified.profile.id) as ProfileRecord | undefined;

            if (profileRecord) {
              const newToken = signSessionToken({
                userId: profileRecord.id,
                workspaceId: profileRecord.workspace_id,
                email: profileRecord.email,
                role: 'super_admin',
                authProvider: 'supabase',
              });
              setSessionCookies(req, res, newToken, data.session.refresh_token);
              session = verifySessionToken(newToken);
              refreshedToken = newToken;
              return { session, profile: profileRecord, refreshedToken, usedCookie: true };
            }
          }
        }
      } catch {
        // Invalid or stale refresh token; clear cookies below so stale session never interferes
      }
    }
  }

  if (!session) {
    if (hasAnyAuthCookie) {
      clearSessionCookies(req, res);
    }
    return {
      session: null,
      profile: null,
      refreshedToken: null,
      usedCookie,
      errorStatus: 401,
      errorMessage: rawToken ? 'Sesi telah kedaluwarsa atau tidak valid. Silakan masuk kembali.' : 'Sesi login Super Admin diperlukan.',
      errorCode: rawToken ? 'SESSION_EXPIRED' : 'AUTH_REQUIRED',
      errorCategory: 'auth',
      errorSource: 'backend',
    };
  }

  let profile = db
    .prepare(
      `SELECT id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at
       FROM profiles WHERE id = ?`
    )
    .get(session.userId) as ProfileRecord | undefined;

  // On cold/multi-instance Vercel containers, refresh authoritative profiles & workspaces from Supabase
  // ONLY because the caller already holds a cryptographically verified session token.
  if (!profile || profile.workspace_id !== session.workspaceId) {
    await syncProfilesAndWorkspacesFromSupabase();
    profile = db
      .prepare(
        `SELECT id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at
         FROM profiles WHERE id = ?`
      )
      .get(session.userId) as ProfileRecord | undefined;
  }

  if (!profile) {
    if (hasAnyAuthCookie) {
      clearSessionCookies(req, res);
    }
    return {
      session: null,
      profile: null,
      refreshedToken: null,
      usedCookie,
      errorStatus: 401,
      errorMessage: 'Sesi Super Admin tidak ditemukan. Silakan masuk kembali.',
      errorCode: 'SESSION_PROFILE_MISSING',
      errorCategory: 'auth',
      errorSource: 'backend',
    };
  }

  if (!isAuthorizedSuperAdminProfile(profile)) {
    if (hasAnyAuthCookie) {
      clearSessionCookies(req, res);
    }
    return {
      session: null,
      profile: null,
      refreshedToken: null,
      usedCookie,
      errorStatus: 403,
      errorMessage: 'Akses ditolak. Dasbor ClipMedia hanya dapat diakses oleh Super Admin aktif.',
      errorCode: 'NOT_SUPER_ADMIN',
      errorCategory: 'unauthorized_role',
      errorSource: 'backend',
    };
  }

  // Ensure workspace operational data is hydrated on cold serverless instances after session verification
  const localIntegrations = db
    .prepare(`SELECT COUNT(*) AS cnt FROM integration_configs WHERE workspace_id = ?`)
    .get(profile.workspace_id) as { cnt: number };
  if (localIntegrations.cnt === 0 && getInfraStatus().supabaseConfigured) {
    await hydrateFromSupabase().catch(() => undefined);
  }

  // Smoothly reconcile workspace_id/userId if updated via SQL without breaking active Super Admin session
  if (session.workspaceId !== profile.workspace_id || session.userId !== profile.id) {
    const reconciledToken = signSessionToken({
      userId: profile.id,
      workspaceId: profile.workspace_id,
      email: profile.email,
      role: 'super_admin',
      authProvider: session.authProvider || 'supabase',
    });
    setSessionCookies(req, res, reconciledToken);
    session = verifySessionToken(reconciledToken)!;
    refreshedToken = reconciledToken;
  }

  // Always provide a valid session token so frontend requests keep their in-memory Bearer token in sync
  if (!refreshedToken && cookieToken && !bearerToken) {
    refreshedToken = cookieToken;
  }

  return { session, profile, refreshedToken, usedCookie };
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const resolved = await resolveSessionFromRequest(req, res);
    if (!resolved.session || !resolved.profile) {
      res.status(resolved.errorStatus || 401).json({
        error: resolved.errorMessage || 'Sesi login Super Admin diperlukan.',
        errorCode: resolved.errorCode || 'AUTH_REQUIRED',
        errorCategory: resolved.errorCategory || 'auth',
        errorSource: resolved.errorSource || 'backend',
        endpoint: req.originalUrl,
      });
      return;
    }
    if (resolved.usedCookie && !verifyCsrfForCookieMutation(req)) {
      res.status(403).json({
        error: 'Validasi keamanan permintaan gagal (header CSRF/Origin tidak cocok).',
        errorCode: 'CSRF_VALIDATION_FAILED',
        errorCategory: 'auth',
        errorSource: 'backend',
        endpoint: req.originalUrl,
      });
      return;
    }
    req.session = resolved.session;
    next();
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Gagal memverifikasi sesi Super Admin.',
      errorCode: 'SESSION_VERIFY_ERROR',
      errorCategory: 'database',
      errorSource: 'backend',
      endpoint: req.originalUrl,
    });
  }
}

function createSignedLocalPreviewQuery(mediaAssetId: string, ttlSeconds = 3600): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const sig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`preview:${mediaAssetId}:${exp}`)
    .digest('base64url');
  return `?exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

function verifySignedLocalPreviewQuery(mediaAssetId: string, expRaw: unknown, sigRaw: unknown): boolean {
  if (typeof expRaw !== 'string' || typeof sigRaw !== 'string') return false;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`preview:${mediaAssetId}:${exp}`)
    .digest('base64url');
  const sigBuf = Buffer.from(sigRaw);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

async function resolveMediaPreviewUrl(
  asset: { id: string; storage_provider: string; object_key: string; deleted_at?: string | null; status?: string },
  baseUrl: string
): Promise<string | null> {
  if (asset.deleted_at || asset.status === 'pending_upload') return null;
  if (asset.storage_provider === 'r2') {
    const infra = getInfraStatus();
    if (!infra.r2Configured) return null;
    try {
      return await getTemporaryDownloadUrl({
        storageProvider: 'r2',
        objectKey: asset.object_key,
        baseUrl,
        mediaAssetId: asset.id,
      });
    } catch {
      return null;
    }
  }
  return `${baseUrl}/api/media/preview/${encodeURIComponent(asset.id)}${createSignedLocalPreviewQuery(asset.id)}`;
}

export function createAppRouter(): express.Router {
  const router = express.Router();

  // =========================================================================
  // SINGLE-OWNER SUPER ADMIN AUTH (DIRECT SUPABASE AUTH + SERVER VERIFICATION)
  // =========================================================================
  router.get('/auth/status', async (req, res) => {
    const infra = getInfraStatus();
    const publicConfig = getSupabasePublicConfig();

    // NEVER query protected public.profiles before authentication.
    // resolveSessionFromRequest immediately returns unauthenticated if no Bearer token/cookie is present.
    const resolved = await resolveSessionFromRequest(req, res);
    const authenticated = Boolean(resolved.session && resolved.profile);
    const publicProfile = authenticated && resolved.profile ? toPublicProfile(resolved.profile) : null;

    const previewOrigin = getPreviewOrigin(req);
    const productionUrl = authenticated ? getTrustedProductionUrl(resolved.session?.workspaceId) : null;

    res.json({
      authenticated,
      profile: publicProfile,
      token: authenticated ? resolved.refreshedToken : null,
      authMode: 'supabase',
      publicRegistrationEnabled: false,
      supabaseUrl: publicConfig.supabaseUrl,
      supabaseAnonKey: publicConfig.supabaseAnonKey,
      supabaseAuthConfigured: publicConfig.authConfigured,
      supabaseProjectHost: publicConfig.projectHost,
      supabaseUrlError: publicConfig.urlError,
      infra,
      baseUrl: previewOrigin,
      previewOrigin,
      productionUrl,
    });
  });

  // Validates a Supabase user access token (X-ClipMedia-Auth or Authorization: Bearer) directly against Supabase Auth + RLS,
  // enforces active Super Admin role & primary workspace, and returns the verified profile.
  router.get('/auth/me', async (req, res) => {
    const bearerToken = extractUserTokenFromRequest(req);
    const projectInfo = getSupabaseProjectInfo();

    if (!bearerToken) {
      res.status(401).json({
        error: 'Token akses Supabase diperlukan pada header X-ClipMedia-Auth atau Authorization: Bearer.',
        errorCode: 'AUTH_REQUIRED',
        errorCategory: 'auth',
        errorSource: 'backend',
        endpoint: req.originalUrl,
        supabaseProjectHost: projectInfo.host,
      });
      return;
    }

    const verified = await fetchAuthenticatedSuperAdminFromSupabase(bearerToken, '');
    if (!verified.ok) {
      evictCachedSupabaseToken(bearerToken);
      res.status(verified.httpStatus).json({
        error: verified.error,
        errorCode: verified.errorCode,
        errorCategory: verified.errorCategory,
        errorSource: 'supabase',
        endpoint: req.originalUrl,
        supabaseProjectHost: verified.projectHost,
      });
      return;
    }

    cacheVerifiedSuperAdminLocally(verified.workspace, verified.profile);

    const localIntegrations = db
      .prepare(`SELECT COUNT(*) AS cnt FROM integration_configs WHERE workspace_id = ?`)
      .get(verified.profile.workspace_id) as { cnt: number };
    if (localIntegrations.cnt === 0) {
      await hydrateFromSupabase().catch(() => undefined);
    }

    ensureAppSettingsRow(verified.profile.workspace_id);
    setCachedSupabaseToken(bearerToken, {
      userId: verified.profile.id,
      workspaceId: verified.profile.workspace_id,
      email: verified.profile.email,
    });

    res.json({
      authenticated: true,
      profile: {
        id: verified.profile.id,
        workspace_id: verified.profile.workspace_id,
        full_name: verified.profile.full_name,
        email: verified.profile.email,
        role: 'super_admin',
        created_at: verified.profile.created_at,
      },
      workspace: {
        id: verified.workspace.id,
        name: verified.workspace.name,
        slug: verified.workspace.slug,
        is_primary: verified.workspace.is_primary,
      },
      productionUrl: getTrustedProductionUrl(verified.profile.workspace_id),
      supabaseProjectHost: verified.projectHost,
      rlsVerified: verified.rlsVerified,
    });
  });

  // Public registration and automated setup endpoints are permanently disabled.
  // Super Admin accounts are created manually in Supabase Auth and authorized via SQL.
  router.post(['/auth/setup', '/auth/register'], (req, res) => {
    res.status(403).json({
      error:
        'Pendaftaran publik dan pembuatan akun otomatis dinonaktifkan secara permanen. Buat akun Super Admin melalui Supabase Authentication dan tetapkan role melalui skrip SQL.',
      errorCode: 'REGISTRATION_DISABLED',
      errorCategory: 'unauthorized_role',
      errorSource: 'backend',
      endpoint: req.originalUrl,
    });
  });

  // Custom password login endpoint has been replaced by direct Supabase signInWithPassword on the client.
  router.post('/auth/login', (req, res) => {
    res.status(410).json({
      error:
        'Endpoint login kustom dinonaktifkan. Autentikasi ClipMedia kini menggunakan Supabase Auth (signInWithPassword) secara langsung.',
      errorCode: 'DIRECT_SUPABASE_AUTH_REQUIRED',
      errorCategory: 'auth',
      errorSource: 'backend',
      endpoint: req.originalUrl,
    });
  });

  router.post('/auth/logout', (req, res) => {
    const bearerToken = extractUserTokenFromRequest(req);
    evictCachedSupabaseToken(bearerToken);
    clearSessionCookies(req, res);
    res.json({ ok: true });
  });

  // =========================================================================
  // OAUTH CALLBACK HANDLER (PUBLIC ENDPOINT VALIDATING SERVER-SIDE STATE)
  // =========================================================================
  router.get(['/oauth/callback/:platform', '/oauth/callback/:platform/'], async (req, res) => {
    const platform = req.params.platform as PlatformType;
    if (!PLATFORMS.includes(platform)) {
      res.status(400).send('Platform tidak dikenali.');
      return;
    }

    const stateParam = typeof req.query.state === 'string' ? req.query.state : undefined;
    if (stateParam && IS_SERVERLESS) {
      const localState = db.prepare(`SELECT state FROM oauth_states WHERE state = ?`).get(stateParam);
      if (!localState) {
        await hydrateFromSupabase().catch(() => undefined);
      }
    }

    const result = await exchangeOAuthCallback({
      platform,
      code: typeof req.query.code === 'string' ? req.query.code : undefined,
      state: stateParam,
      error: typeof req.query.error === 'string' ? req.query.error : undefined,
      errorDescription:
        typeof req.query.error_description === 'string' ? req.query.error_description : undefined,
    });

    const messageType = result.requiresPageSelection
      ? 'OAUTH_META_SELECTION_REQUIRED'
      : result.requiresManualPageId
      ? 'OAUTH_META_MANUAL_PAGE_REQUIRED'
      : result.ok
      ? 'OAUTH_AUTH_SUCCESS'
      : 'OAUTH_AUTH_ERROR';

    const payload = safeInlineJson({
      type: messageType,
      platform,
      message: result.message,
      metaSessionId: result.metaSessionId || null,
      candidatePages: result.candidatePages || [],
      discoverySteps: result.discoverySteps || [],
      discoveryMethod: result.discoveryMethod || null,
    });

    if (IS_SERVERLESS) {
      await flushPendingSync().catch(() => undefined);
    }

    const heading = result.requiresPageSelection
      ? 'Pilih Halaman Meta'
      : result.requiresManualPageId
      ? 'Hubungkan dengan ID Halaman'
      : result.ok
      ? 'Otorisasi Berhasil'
      : 'Otorisasi Gagal';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html lang="id">
<head><meta charset="utf-8"><title>ClipMedia OAuth</title></head>
<body style="font-family:sans-serif;background:#09090b;color:#fafafa;display:flex;align-items:center;justify-content:center;height:100vh;margin:0">
  <div style="text-align:center;max-width:420px;padding:24px">
    <h2 style="margin-bottom:8px">${heading}</h2>
    <p style="color:#a1a1aa;font-size:14px">${result.message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>
    <p style="color:#71717a;font-size:12px;margin-top:16px">Jendela ini akan tertutup otomatis...</p>
  </div>
  <script>
    if (window.opener) {
      window.opener.postMessage(${payload}, window.location.origin);
      setTimeout(function() { window.close(); }, 600);
    }
  </script>
</body>
</html>`);
  });

  // =========================================================================
  // CRON WORKER ENDPOINT (SUPPORTS GET FOR VERCEL CRON & POST FOR PG_CRON/EXTERNAL)
  // Runs completely independently of browser sessions
  // =========================================================================
  router.all('/cron/process-queue', async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.status(405).json({ error: 'Metode harus GET atau POST.' });
      return;
    }

    const cronSecret = process.env.CRON_SECRET?.trim();
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const headerSecret =
      typeof req.headers['x-cron-secret'] === 'string' ? req.headers['x-cron-secret'].trim() : '';

    const isCronValid = Boolean(
      cronSecret &&
        ((bearer && timingSafeStringMatch(bearer, cronSecret)) ||
          (headerSecret && timingSafeStringMatch(headerSecret, cronSecret)))
    );

    let isSuperAdminSession = false;
    if (!isCronValid) {
      const resolved = await resolveSessionFromRequest(req, res);
      isSuperAdminSession = Boolean(
        resolved.session &&
          resolved.profile &&
          (!resolved.usedCookie || verifyCsrfForCookieMutation(req))
      );
    }

    if (!isCronValid && !isSuperAdminSession) {
      res.status(401).json({ error: 'Token cron atau sesi Super Admin tidak valid.' });
      return;
    }

    const rawBatch =
      req.query.batchSize ??
      (req.body && typeof req.body === 'object' ? (req.body as { batchSize?: unknown }).batchSize : undefined);
    const parsedBatch = Number(rawBatch);
    const batchSize =
      Number.isFinite(parsedBatch) && parsedBatch >= 1
        ? Math.min(20, Math.floor(parsedBatch))
        : DEFAULT_WORKER_BATCH_SIZE;

    const rawSource =
      typeof req.headers['x-trigger-source'] === 'string'
        ? req.headers['x-trigger-source'].replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)
        : '';
    const triggerSource =
      rawSource ||
      (isCronValid
        ? req.headers['user-agent']?.toLowerCase().includes('vercel-cron')
          ? 'vercel-cron'
          : 'external-cron'
        : 'super-admin-cron');

    // processPendingQueue() atomically claims due jobs directly from Supabase and
    // selectively hydrates only claimed job contexts (posts/targets/media/accounts/OAuth).
    // Never call full hydrateFromSupabase() on every 1-minute cron tick.

    const workerId = `cron-worker-${newId().slice(0, 8)}`;
    const summary = await processPendingQueue(workerId, batchSize, triggerSource);
    // Run 24h-throttled operational retention only during the coordinated 15-min idle maintenance tick
    if (summary.maintenanceRan) {
      await runOperationalRetentionIfDue().catch(() => undefined);
    }
    res.json({ ok: true, summary });
  });

  // =========================================================================
  // LOCAL PREVIEW DIRECT UPLOAD (FALLBACK WHEN R2 NOT YET CONFIGURED)
  // =========================================================================
  router.put(
    '/media/local-upload/:mediaAssetId',
    express.raw({ type: '*/*', limit: '500mb' }),
    (req, res) => {
      const authHeader = req.headers.authorization || '';
      const bearerSession = authHeader.startsWith('Bearer ')
        ? verifySessionToken(authHeader.slice(7).trim())
        : null;
      const validSignedQuery = verifySignedLocalUploadQuery(
        req.params.mediaAssetId,
        req.query.exp,
        req.query.sig
      );

      if (!bearerSession && !validSignedQuery) {
        res.status(401).json({ error: 'Token unggahan lokal tidak valid atau kedaluwarsa.' });
        return;
      }

      const asset = db
        .prepare(`SELECT id, workspace_id, object_key, storage_provider FROM media_assets WHERE id = ? AND status = 'pending_upload'`)
        .get(req.params.mediaAssetId) as
        | { id: string; workspace_id: string; object_key: string; storage_provider: string }
        | undefined;

      if (!asset || asset.storage_provider !== 'local_preview' || (bearerSession && asset.workspace_id !== bearerSession.workspaceId)) {
        res.status(404).json({ error: 'Target unggahan sementara tidak ditemukan.' });
        return;
      }

      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.byteLength === 0) {
        res.status(400).json({ error: 'File video kosong.' });
        return;
      }

      const localPath = resolveSafeLocalPath(asset.object_key);
      fs.writeFileSync(localPath, body);
      res.status(200).json({ ok: true, sizeBytes: body.byteLength });
    }
  );

  // =========================================================================
  // LOCAL PREVIEW DIRECT THUMBNAIL UPLOAD (FALLBACK WHEN R2 NOT CONFIGURED)
  // =========================================================================
  router.put(
    '/media/local-thumbnail-upload/:mediaAssetId',
    express.raw({ type: '*/*', limit: '10mb' }),
    (req, res) => {
      const authHeader = req.headers.authorization || '';
      const bearerSession = authHeader.startsWith('Bearer ')
        ? verifySessionToken(authHeader.slice(7).trim())
        : null;
      const validSignedQuery = verifySignedLocalUploadQuery(
        req.params.mediaAssetId,
        req.query.exp,
        req.query.sig
      );

      if (!bearerSession && !validSignedQuery) {
        res.status(401).json({ error: 'Token unggahan thumbnail lokal tidak valid atau kedaluwarsa.' });
        return;
      }

      const asset = db
        .prepare(
          `SELECT id, workspace_id, thumbnail_object_key, storage_provider
           FROM media_assets WHERE id = ? AND deleted_at IS NULL`
        )
        .get(req.params.mediaAssetId) as
        | { id: string; workspace_id: string; thumbnail_object_key: string | null; storage_provider: string }
        | undefined;

      if (
        !asset ||
        !asset.thumbnail_object_key ||
        asset.storage_provider !== 'local_preview' ||
        (bearerSession && asset.workspace_id !== bearerSession.workspaceId)
      ) {
        res.status(404).json({ error: 'Target unggahan thumbnail sementara tidak ditemukan.' });
        return;
      }

      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.byteLength === 0) {
        res.status(400).json({ error: 'Berkas thumbnail kosong.' });
        return;
      }

      const localPath = resolveSafeLocalPath(asset.thumbnail_object_key);
      fs.writeFileSync(localPath, body);
      res.status(200).json({ ok: true, sizeBytes: body.byteLength });
    }
  );

  // =========================================================================
  // SIGNED MEDIA THUMBNAIL ROUTE (LOCAL PREVIEW / R2 REDIRECT)
  // =========================================================================
  router.get('/media/thumbnail/:mediaAssetId', async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerSession = authHeader.startsWith('Bearer ')
      ? verifySessionToken(authHeader.slice(7).trim())
      : null;
    const validSignedQuery = verifySignedLocalMediaQuery(
      'thumbnail',
      req.params.mediaAssetId,
      req.query.exp,
      req.query.sig
    );

    if (!bearerSession && !validSignedQuery) {
      res.status(401).json({ error: 'Token thumbnail media tidak valid atau kedaluwarsa.' });
      return;
    }

    const asset = db
      .prepare(
        `SELECT id, workspace_id, storage_provider, thumbnail_object_key, deleted_at
         FROM media_assets WHERE id = ? AND deleted_at IS NULL`
      )
      .get(req.params.mediaAssetId) as
      | {
          id: string;
          workspace_id: string;
          storage_provider: string;
          thumbnail_object_key: string | null;
          deleted_at: string | null;
        }
      | undefined;

    if (!asset || !asset.thumbnail_object_key || (bearerSession && asset.workspace_id !== bearerSession.workspaceId)) {
      res.status(404).json({ error: 'Thumbnail media tidak ditemukan.' });
      return;
    }

    if (asset.storage_provider === 'r2') {
      try {
        const signed = await getTemporaryDownloadUrlWithMeta({
          storageProvider: 'r2',
          objectKey: asset.thumbnail_object_key,
          baseUrl: getPreviewOrigin(req),
          mediaAssetId: asset.id,
          expiresInSeconds: 1800,
        });
        res.redirect(302, signed.url);
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Gagal membuat URL thumbnail R2.' });
      }
      return;
    }

    const localPath = resolveSafeLocalPath(asset.thumbnail_object_key);
    if (!fs.existsSync(localPath)) {
      res.status(404).json({ error: 'Berkas thumbnail tidak ditemukan.' });
      return;
    }

    const ext = path.extname(asset.thumbnail_object_key).toLowerCase();
    const contentType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, max-age=1800');
    fs.createReadStream(localPath).pipe(res);
  });

  // =========================================================================
  // SIGNED MEDIA PREVIEW & ATTACHMENT DOWNLOAD ROUTE
  // =========================================================================
  router.get('/media/preview/:mediaAssetId', async (req, res) => {
    const authHeader = req.headers.authorization || '';
    const bearerSession = authHeader.startsWith('Bearer ')
      ? verifySessionToken(authHeader.slice(7).trim())
      : null;
    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const validSignedQuery =
      verifySignedLocalPreviewQuery(req.params.mediaAssetId, req.query.exp, req.query.sig) ||
      verifySignedLocalMediaQuery(
        isDownload ? 'download' : 'preview',
        req.params.mediaAssetId,
        req.query.exp,
        req.query.sig
      );

    if (!bearerSession && !validSignedQuery) {
      res.status(401).json({ error: 'Token pratinjau media tidak valid atau sudah kedaluwarsa.' });
      return;
    }

    const asset = db
      .prepare(
        `SELECT id, workspace_id, storage_provider, object_key, original_filename, mime_type, deleted_at
         FROM media_assets WHERE id = ? AND deleted_at IS NULL`
      )
      .get(req.params.mediaAssetId) as
      | {
          id: string;
          workspace_id: string;
          storage_provider: string;
          object_key: string;
          original_filename: string;
          mime_type: string;
          deleted_at: string | null;
        }
      | undefined;

    if (!asset || (bearerSession && asset.workspace_id !== bearerSession.workspaceId)) {
      res.status(404).json({ error: 'Media tidak ditemukan atau sudah dihapus.' });
      return;
    }

    if (asset.storage_provider === 'r2') {
      try {
        const signedR2Url = await getTemporaryDownloadUrl({
          storageProvider: 'r2',
          objectKey: asset.object_key,
          baseUrl: getPreviewOrigin(req),
          mediaAssetId: asset.id,
          expiresInSeconds: isDownload ? 600 : 1800,
          downloadFilename: isDownload ? asset.original_filename : null,
        });
        res.redirect(302, signedR2Url);
      } catch (err) {
        res.status(502).json({ error: err instanceof Error ? err.message : 'Gagal membuat signed URL R2.' });
      }
      return;
    }

    const localPath = resolveSafeLocalPath(asset.object_key);
    if (!fs.existsSync(localPath)) {
      res.status(404).json({ error: 'File media sementara tidak ditemukan.' });
      return;
    }

    const stat = fs.statSync(localPath);
    const totalSize = stat.size;
    const mimeType = asset.mime_type || 'video/mp4';
    const range = req.headers.range;

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (isDownload) {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${sanitizeDownloadFilename(asset.original_filename)}"`
      );
    }

    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) {
        res.status(416).end();
        return;
      }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), totalSize - 1) : totalSize - 1;
      if (start >= totalSize || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${totalSize}`).end();
        return;
      }
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', String(end - start + 1));
      fs.createReadStream(localPath, { start, end }).pipe(res);
      return;
    }

    res.setHeader('Content-Length', String(totalSize));
    fs.createReadStream(localPath).pipe(res);
  });

  // =========================================================================
  // PUBLIC TELEGRAM MULTI-AGENT ROUTER WEBHOOK (AUTHENTICATED VIA SECRET TOKEN)
  // Inactive by default until explicitly activated by Super Admin.
  // =========================================================================
  const handleTelegramWebhookRoute = async (req: Request, res: Response) => {
    const requestedWsId = typeof req.params.workspaceId === 'string' ? req.params.workspaceId.trim() : '';
    let workspaceId = requestedWsId;
    if (!workspaceId) {
      workspaceId = (await resolvePrimaryWorkspaceIdFromSupabase().catch(() => null)) || '';
    }
    if (!workspaceId) {
      res.status(404).json({ ok: false, error: 'Workspace tidak ditemukan.' });
      return;
    }

    const secretHeader =
      typeof req.headers['x-telegram-bot-api-secret-token'] === 'string'
        ? req.headers['x-telegram-bot-api-secret-token']
        : undefined;

    try {
      const result = await handleIncomingTelegramWebhookUpdate({
        workspaceId,
        secretTokenHeader: secretHeader,
        update: req.body,
      });
      res.status(result.httpStatus).json(result);
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Gagal memproses pembaruan webhook Telegram.',
      });
    }
  };

  router.post('/telegram/webhook/:workspaceId', handleTelegramWebhookRoute);
  router.post('/telegram/webhook', handleTelegramWebhookRoute);

  // Signed temporary local Telegram attachment download (used only when R2 is unconfigured)
  router.get('/telegram/attachments/:cacheId', (req, res) => {
    const cacheId = String(req.params.cacheId || '').trim();
    if (!verifySignedLocalAttachmentQuery(cacheId, req.query.exp, req.query.sig)) {
      res.status(401).json({ error: 'Tautan unduhan lampiran tidak valid atau sudah kedaluwarsa.' });
      return;
    }
    const row = db
      .prepare(
        `SELECT object_key, original_filename, mime_type, deleted_at, expires_at
         FROM telegram_attachment_cache WHERE id = ? LIMIT 1`
      )
      .get(cacheId) as
      | {
          object_key: string;
          original_filename: string;
          mime_type: string;
          deleted_at: string | null;
          expires_at: string;
        }
      | undefined;
    if (!row || row.deleted_at || row.expires_at <= nowIso()) {
      res.status(404).json({ error: 'Lampiran sementara tidak ditemukan atau sudah kedaluwarsa.' });
      return;
    }
    const localPath = resolveSafeLocalPath(row.object_key);
    if (!fs.existsSync(localPath)) {
      res.status(404).json({ error: 'Berkas lampiran tidak ditemukan pada penyimpanan lokal.' });
      return;
    }
    res.setHeader('Content-Type', row.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${row.original_filename}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    fs.createReadStream(localPath).pipe(res);
  });

  // =========================================================================
  // PROTECTED WORKSPACE ROUTES
  // =========================================================================
  router.use(requireAuth);

  // Dashboard summary (100% real DB stats)
  router.get('/dashboard', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    await syncAuthoritativeOAuthStateFromSupabase(wsId).catch(() => undefined);

    const counts = db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'Scheduled' THEN 1 ELSE 0 END) AS scheduled_count,
           SUM(CASE WHEN status IN ('Queued', 'Uploading', 'Processing') THEN 1 ELSE 0 END) AS processing_count,
           SUM(CASE WHEN status = 'Published' THEN 1 ELSE 0 END) AS published_count,
           SUM(CASE WHEN status IN ('Failed', 'Action Required') THEN 1 ELSE 0 END) AS failed_count
         FROM publish_jobs WHERE workspace_id = ?`
      )
      .get(wsId) as {
      scheduled_count: number | null;
      processing_count: number | null;
      published_count: number | null;
      failed_count: number | null;
    };

    const rawAccounts = db
      .prepare(`SELECT connection_status, metadata_json FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL`)
      .all(wsId) as Array<{ connection_status: string; metadata_json: string }>;
    const accountStats = {
      total: rawAccounts.length,
      connected: rawAccounts.filter(
        (a) => resolveEffectiveAccountStatus(a.connection_status, a.metadata_json) === 'Connected'
      ).length,
    };

    const storageStats = db
      .prepare(
        `SELECT COUNT(*) AS active_files,
                COALESCE(SUM(file_size_bytes), 0) AS total_bytes
         FROM media_assets WHERE workspace_id = ? AND deleted_at IS NULL`
      )
      .get(wsId) as { active_files: number; total_bytes: number };

    const recentActivity = db
      .prepare(
        `SELECT j.id, p.title, p.source_type, j.platform, sa.display_name AS account_name,
                j.status, j.published_url, j.error_message, j.updated_at
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         WHERE j.workspace_id = ?
         ORDER BY j.updated_at DESC LIMIT 8`
      )
      .all(wsId);

    const upcomingScheduled = db
      .prepare(
        `SELECT j.id, p.title, j.platform, sa.display_name AS account_name, j.scheduled_for, j.status
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         WHERE j.workspace_id = ? AND j.status IN ('Scheduled', 'Queued')
         ORDER BY j.scheduled_for ASC LIMIT 6`
      )
      .all(wsId);

    const apiKeyCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM api_keys
           WHERE workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`
        )
        .get(wsId, nowIso()) as { cnt: number }
    ).cnt;

    const lastAgentRequest = db
      .prepare(`SELECT created_at, path, status_code FROM api_activity_logs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(wsId) || null;

    const rawIntegrations = db
      .prepare(`SELECT platform, status, is_enabled, config_metadata_json FROM integration_configs WHERE workspace_id = ?`)
      .all(wsId) as Array<{ platform: string; status: string; is_enabled: number; config_metadata_json: string }>;
    const integrations = rawIntegrations.map((i) => ({
      platform: i.platform,
      status: resolveEffectiveIntegrationStatus(i.status, i.config_metadata_json),
      is_enabled: i.is_enabled,
    }));

    sendJsonWithEtag(
      req,
      res,
      {
        stats: {
          scheduled: counts.scheduled_count ?? 0,
          processing: counts.processing_count ?? 0,
          published: counts.published_count ?? 0,
          failed: counts.failed_count ?? 0,
          connectedAccounts: accountStats.connected ?? 0,
          totalAccounts: accountStats.total ?? 0,
          tempFiles: storageStats.active_files ?? 0,
          tempBytes: storageStats.total_bytes ?? 0,
          activeApiKeys: apiKeyCount,
        },
        lastAgentRequest,
        integrations,
        recentActivity,
        upcomingScheduled,
        infra: getInfraStatus(),
      },
      10
    );
  });

  // =========================================================================
  // MEDIA LIBRARY, STORAGE MANAGEMENT, RECONCILIATION & MANUAL PUBLISHING
  // =========================================================================
  router.get('/media/library', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    if (getInfraStatus().supabaseConfigured) {
      await refreshMediaAssetsFromSupabase(wsId).catch(() => undefined);
    }

    const query: MediaLibraryQueryOptions = {
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      source: (typeof req.query.source === 'string' ? req.query.source : 'all') as MediaLibraryQueryOptions['source'],
      agentId: typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
      accountGroupId: typeof req.query.accountGroupId === 'string' ? req.query.accountGroupId : undefined,
      accountId: typeof req.query.accountId === 'string' ? req.query.accountId : undefined,
      platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
      publicationStatus: (typeof req.query.publicationStatus === 'string'
        ? req.query.publicationStatus
        : 'all') as MediaLibraryQueryOptions['publicationStatus'],
      storageStatus: (typeof req.query.storageStatus === 'string'
        ? req.query.storageStatus
        : 'active') as MediaLibraryQueryOptions['storageStatus'],
      dateFrom: typeof req.query.dateFrom === 'string' ? req.query.dateFrom : undefined,
      dateTo: typeof req.query.dateTo === 'string' ? req.query.dateTo : undefined,
      sizeFilter: (typeof req.query.sizeFilter === 'string'
        ? req.query.sizeFilter
        : 'all') as MediaLibraryQueryOptions['sizeFilter'],
      sortBy: (typeof req.query.sortBy === 'string'
        ? req.query.sortBy
        : 'created_desc') as MediaLibraryQueryOptions['sortBy'],
      projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
      batchId: typeof req.query.batchId === 'string' ? req.query.batchId : undefined,
      versionFilter: (typeof req.query.versionFilter === 'string'
        ? req.query.versionFilter
        : 'all') as MediaLibraryQueryOptions['versionFilter'],
      reviewStatus: (typeof req.query.reviewStatus === 'string'
        ? req.query.reviewStatus
        : 'all') as MediaLibraryQueryOptions['reviewStatus'],
      duplicatesOnly: req.query.duplicatesOnly === '1' || req.query.duplicatesOnly === 'true',
      page: Number(req.query.page || 1) || 1,
      pageSize: Number(req.query.pageSize || 24) || 24,
    };

    try {
      const data = await getMediaLibraryData({
        workspaceId: wsId,
        baseUrl: getPreviewOrigin(req),
        query,
      });
      setCacheDiagnosticsHeaders(res, {
        cacheKey: `refresh_media:${wsId}`,
        limit: query.pageSize,
        count: data.items.length,
      });
      sendJsonWithEtag(req, res, data, 15);
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat daftar Pustaka Media.');
    }
  });

  router.get('/media/storage-stats', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    if (getInfraStatus().supabaseConfigured) {
      await refreshMediaAssetsFromSupabase(wsId).catch(() => undefined);
    }
    try {
      const data = await getMediaLibraryData({
        workspaceId: wsId,
        baseUrl: getPreviewOrigin(req),
        query: { page: 1, pageSize: 1 },
      });
      res.json({ stats: data.stats, retentionPolicy: data.stats.retentionPolicy });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat statistik penyimpanan R2.');
    }
  });

  router.get('/media/audit-logs', (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const limit = Math.max(1, Math.min(200, Number(req.query.limit || 60) || 60));
    const rows = db
      .prepare(
        `SELECT id, media_asset_id, actor_id, actor_type, action, status, summary, details_json, created_at
         FROM media_audit_logs
         WHERE workspace_id = ?
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(wsId, limit) as Array<{
      id: string;
      media_asset_id: string | null;
      actor_id: string | null;
      actor_type: string;
      action: string;
      status: string;
      summary: string;
      details_json: string;
      created_at: string;
    }>;

    res.json({
      logs: rows.map((r) => {
        let details: Record<string, unknown> = {};
        try {
          details = JSON.parse(r.details_json || '{}') as Record<string, unknown>;
        } catch {
          details = {};
        }
        return {
          id: r.id,
          mediaAssetId: r.media_asset_id,
          actorId: r.actor_id,
          actorType: r.actor_type,
          action: r.action,
          status: r.status,
          summary: r.summary,
          details,
          createdAt: r.created_at,
        };
      }),
    });
  });

  router.put('/media/retention-policy', async (req: AuthedRequest, res) => {
    const schema = z.object({
      mode: z.enum(['indefinite', '7d', '14d', '30d', 'custom']),
      customDays: z.number().int().min(1).max(3650).nullable().optional(),
      autoCleanupEnabled: z.boolean().optional(),
      applyToExisting: z.boolean().optional().default(false),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Konfigurasi retensi tidak valid.', details: parsed.error.flatten() });
      return;
    }

    const wsId = req.session!.workspaceId;
    const { mode, customDays, autoCleanupEnabled, applyToExisting } = parsed.data;
    const resolvedDays = mode === 'custom' ? Math.max(1, Math.min(3650, customDays ?? 14)) : null;
    const effectiveAutoCleanup = mode === 'indefinite' ? false : (autoCleanupEnabled ?? true);
    const defaultRetentionHours =
      mode === '7d'
        ? 7 * 24
        : mode === '14d'
          ? 14 * 24
          : mode === '30d'
            ? 30 * 24
            : mode === 'custom'
              ? (resolvedDays || 14) * 24
              : 0;
    const ts = nowIso();

    db.prepare(
      `UPDATE app_settings
       SET media_retention_mode = ?,
           media_retention_days = ?,
           default_retention_hours = ?,
           auto_cleanup_enabled = ?,
           updated_at = ?
       WHERE workspace_id = ?`
    ).run(mode, resolvedDays, defaultRetentionHours, effectiveAutoCleanup ? 1 : 0, ts, wsId);

    const policy = getWorkspaceRetentionPolicy(wsId);
    let updatedExistingCount = 0;

    if (applyToExisting) {
      const existingAssets = db
        .prepare(
          `SELECT id, created_at, protect_from_auto_delete
           FROM media_assets
           WHERE workspace_id = ? AND deleted_at IS NULL AND COALESCE(protect_from_auto_delete, 0) = 0`
        )
        .all(wsId) as Array<{ id: string; created_at: string; protect_from_auto_delete: number }>;

      for (const a of existingAssets) {
        const baseMs = new Date(a.created_at).getTime();
        const safeBaseMs = Number.isFinite(baseMs) ? baseMs : Date.now();
        const { retentionHours, expiresAt } = computeExpirationForRetention(policy, safeBaseMs);
        db.prepare(
          `UPDATE media_assets SET retention_hours = ?, expires_at = ?, updated_at = ? WHERE id = ?`
        ).run(retentionHours, expiresAt, ts, a.id);
        updatedExistingCount += 1;
      }
    }

    await recordMediaAuditLog({
      workspaceId: wsId,
      mediaAssetId: null,
      actorId: req.session!.userId,
      actorType: 'super_admin',
      action: 'retention_policy_updated',
      status: 'success',
      summary: `Kebijakan retensi diperbarui ke mode "${mode}"${
        resolvedDays ? ` (${resolvedDays} hari)` : ''
      }${applyToExisting ? ` dan diterapkan ke ${updatedExistingCount} file` : ''}.`,
      details: { mode, customDays: resolvedDays, autoCleanupEnabled: effectiveAutoCleanup, updatedExistingCount },
    });

    try {
      await syncAfterWriteStrict(wsId);
      res.json({
        ok: true,
        retentionPolicy: policy,
        updatedExistingCount,
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan kebijakan retensi ke Supabase.');
    }
  });

  router.get('/media/cleanup/preview', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    if (getInfraStatus().supabaseConfigured) {
      await refreshMediaAssetsFromSupabase(wsId).catch(() => undefined);
    }
    try {
      const preview = await previewManualStorageCleanup(wsId, getPreviewOrigin(req));
      res.json(preview);
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat pratinjau pembersihan penyimpanan.');
    }
  });

  router.post('/media/cleanup/execute', async (req: AuthedRequest, res) => {
    const schema = z.object({
      confirmed: z.boolean(),
      mediaAssetIds: z.array(z.string().uuid()).max(200).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success || !parsed.data.confirmed) {
      res.status(400).json({ error: 'Konfirmasi eksplisit diperlukan sebelum menjalankan pembersihan manual.' });
      return;
    }

    const wsId = req.session!.workspaceId;
    try {
      const preview = await previewManualStorageCleanup(wsId, getPreviewOrigin(req));
      const allowedCandidateIds = new Set(preview.candidates.map((c) => c.id));
      const targetIds = parsed.data.mediaAssetIds?.length
        ? parsed.data.mediaAssetIds.filter((id) => allowedCandidateIds.has(id))
        : preview.candidates.map((c) => c.id);

      let deletedCount = 0;
      let blockedCount = 0;
      let failedCount = 0;
      const results = [];

      for (const id of targetIds) {
        const result = await safeDeleteMediaAsset({
          workspaceId: wsId,
          mediaAssetId: id,
          actorId: req.session!.userId,
          actorType: 'super_admin',
          reason: 'manual_storage_cleanup',
        });
        results.push(result);
        if (result.deleted) deletedCount += 1;
        else if (result.blocked) blockedCount += 1;
        else failedCount += 1;
      }

      await recordMediaAuditLog({
        workspaceId: wsId,
        mediaAssetId: null,
        actorId: req.session!.userId,
        actorType: 'super_admin',
        action: 'manual_cleanup_executed',
        status: failedCount > 0 ? 'warning' : 'success',
        summary: `Pembersihan manual selesai: ${deletedCount} dihapus, ${blockedCount} dilindungi, ${failedCount} gagal.`,
        details: { deletedCount, blockedCount, failedCount, targetCount: targetIds.length },
      });

      res.json({ ok: failedCount === 0, deletedCount, blockedCount, failedCount, results });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menjalankan pembersihan penyimpanan manual.');
    }
  });

  router.post('/media/reconcile', async (req: AuthedRequest, res) => {
    const schema = z.object({
      actions: z
        .object({
          fixIncorrectSizes: z.boolean().optional(),
          markMissingInStorage: z.boolean().optional(),
          markExpiredPendingAborted: z.boolean().optional(),
          completeVerifiedPending: z.boolean().optional(),
          importOrphanedVideos: z.boolean().optional(),
          cleanDeletedDbRemainingR2: z.boolean().optional(),
          retryFailedDeletions: z.boolean().optional(),
          clearMissingThumbnails: z.boolean().optional(),
        })
        .optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Parameter rekonsiliasi tidak valid.' });
      return;
    }

    const wsId = req.session!.workspaceId;
    if (getInfraStatus().supabaseConfigured) {
      await refreshMediaAssetsFromSupabase(wsId).catch(() => undefined);
    }

    try {
      const report = await reconcileWorkspaceStorage({
        workspaceId: wsId,
        actorId: req.session!.userId,
        actions: parsed.data.actions,
      });
      res.json({ ok: report.failedActions.length === 0, report });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menjalankan rekonsiliasi penyimpanan Cloudflare R2.');
    }
  });

  router.post('/media/bulk-delete', async (req: AuthedRequest, res) => {
    const schema = z.object({
      mediaAssetIds: z.array(z.string().uuid()).min(1).max(100),
      confirmed: z.boolean(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success || !parsed.data.confirmed) {
      res.status(400).json({ error: 'Konfirmasi eksplisit dan minimal satu media diperlukan untuk hapus massal.' });
      return;
    }

    const wsId = req.session!.workspaceId;
    let deletedCount = 0;
    let alreadyDeletedCount = 0;
    let blockedCount = 0;
    let failedCount = 0;
    let pendingReconciliationCount = 0;
    const results = [];

    for (const id of parsed.data.mediaAssetIds) {
      const result = await safeDeleteMediaAsset({
        workspaceId: wsId,
        mediaAssetId: id,
        actorId: req.session!.userId,
        actorType: 'super_admin',
        reason: 'bulk_manual_delete',
      });
      results.push(result);
      if (result.deleted) deletedCount += 1;
      else if (result.alreadyDeleted) alreadyDeletedCount += 1;
      else if (result.blocked) blockedCount += 1;
      else {
        failedCount += 1;
        if (result.pendingReconciliation) pendingReconciliationCount += 1;
      }
    }

    res.json({
      ok: failedCount === 0,
      deletedCount,
      alreadyDeletedCount,
      blockedCount,
      failedCount,
      pendingReconciliationCount,
      results,
    });
  });

  router.post('/media/presign', async (req: AuthedRequest, res) => {
    const schema = z.object({
      filename: z.string().min(1).max(200),
      contentType: z.string().regex(/^video\//i),
      fileSizeBytes: z.number().int().positive().max(500 * 1024 * 1024),
      sha256Hash: z.string().min(16).max(128),
      durationSeconds: z.number().nonnegative().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      title: z.string().max(220).optional(),
      caption: z.string().max(5000).optional(),
      hashtags: z.string().max(1000).optional(),
      tags: z.string().max(1000).optional(),
      protectFromAutoDelete: z.boolean().optional(),
      thumbnailContentType: z.enum(['image/jpeg', 'image/png', 'image/webp']).optional(),
      thumbnailSizeBytes: z.number().int().positive().max(5 * 1024 * 1024).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Validasi file video gagal. Pastikan format video valid dan ukuran ≤ 500MB.' });
      return;
    }

    const wsId = req.session!.workspaceId;
    const {
      filename,
      contentType,
      fileSizeBytes,
      sha256Hash,
      durationSeconds,
      width,
      height,
      title,
      caption,
      hashtags,
      tags,
      protectFromAutoDelete,
      thumbnailContentType,
      thumbnailSizeBytes,
    } = parsed.data;

    // Duplicate SHA-256 detection (only active non-aborted files)
    const duplicate = db
      .prepare(
        `SELECT id, title, original_filename, created_at, status FROM media_assets
         WHERE workspace_id = ? AND sha256_hash = ? AND deleted_at IS NULL AND status != 'aborted'
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(wsId, sha256Hash);

    const policy = getWorkspaceRetentionPolicy(wsId);
    const { retentionHours: retHours, expiresAt } = computeExpirationForRetention(policy);

    const mediaAssetId = newId();
    const ext = path.extname(filename).replace(/[^a-zA-Z0-9.]/g, '') || '.mp4';
    const objectKey = `workspaces/${wsId}/${mediaAssetId}${ext}`;
    const thumbExt =
      thumbnailContentType === 'image/png' ? '.png' : thumbnailContentType === 'image/webp' ? '.webp' : '.jpg';
    const thumbnailObjectKey =
      thumbnailContentType && thumbnailSizeBytes
        ? `workspaces/${wsId}/thumbnails/thumb_${mediaAssetId}${thumbExt}`
        : null;
    const ts = nowIso();
    const resolvedTitle =
      (title || '').trim() || deriveInternalTitle(caption, hashtags, filename) || cleanDefaultTitle(filename);

    const presigned = await createPresignedUpload({
      objectKey,
      contentType,
      fileSizeBytes,
      baseUrl: getPreviewOrigin(req),
      mediaAssetId,
    });

    const thumbPresigned =
      thumbnailObjectKey && thumbnailContentType && thumbnailSizeBytes
        ? await createPresignedThumbnailUpload({
            objectKey: thumbnailObjectKey,
            contentType: thumbnailContentType,
            fileSizeBytes: thumbnailSizeBytes,
            baseUrl: getPreviewOrigin(req),
            mediaAssetId,
          })
        : null;

    db.prepare(
      `INSERT INTO media_assets (
        id, workspace_id, storage_provider, object_key, original_filename, title, caption,
        hashtags, tags, thumbnail_object_key, mime_type, file_size_bytes, sha256_hash,
        duration_seconds, width, height, source_type, retention_hours, expires_at,
        protect_from_auto_delete, status, storage_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, 'pending_upload', 'pending_upload', ?, ?)`
    ).run(
      mediaAssetId,
      wsId,
      presigned.storageProvider,
      objectKey,
      filename,
      resolvedTitle,
      caption || '',
      hashtags || '',
      tags || '',
      thumbnailObjectKey,
      contentType,
      fileSizeBytes,
      sha256Hash,
      durationSeconds ?? null,
      width ?? null,
      height ?? null,
      retHours,
      protectFromAutoDelete ? null : expiresAt,
      protectFromAutoDelete ? 1 : 0,
      ts,
      ts
    );

    try {
      await upsertMediaAssetAuthoritative(mediaAssetId);
      res.json({
        mediaAssetId,
        uploadUrl: presigned.uploadUrl,
        thumbnailUploadUrl: thumbPresigned?.uploadUrl || null,
        storageProvider: presigned.storageProvider,
        duplicateWarning: duplicate || null,
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan metadata aset media ke Supabase.');
    }
  });

  router.post('/media/:id/complete', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const bodySchema = z.object({
      durationSeconds: z.number().nonnegative().optional(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      title: z.string().max(220).optional(),
    });
    const parsedBody = bodySchema.safeParse(req.body || {});
    const meta = parsedBody.success ? parsedBody.data : {};

    type CompleteRow = {
      id: string;
      storage_provider: string;
      object_key: string;
      thumbnail_object_key: string | null;
      original_filename: string;
      title: string | null;
      source_type: string;
      file_size_bytes: number;
      duration_seconds: number | null;
    };
    let asset = db
      .prepare(`SELECT * FROM media_assets WHERE id = ? AND workspace_id = ?`)
      .get(req.params.id, wsId) as CompleteRow | undefined;

    if (!asset && getInfraStatus().supabaseConfigured) {
      await refreshSingleMediaAssetFromSupabase(wsId, req.params.id);
      asset = db
        .prepare(`SELECT * FROM media_assets WHERE id = ? AND workspace_id = ?`)
        .get(req.params.id, wsId) as CompleteRow | undefined;
    }

    if (!asset) {
      res.status(404).json({ error: 'Aset media tidak ditemukan.' });
      return;
    }

    if (!isValidWorkspaceObjectKey(wsId, asset.object_key)) {
      res.status(400).json({ error: 'Object key media tidak valid untuk workspace ini.' });
      return;
    }

    const check = await verifyStoredObject({
      storageProvider: asset.storage_provider,
      objectKey: asset.object_key,
    });
    if (!check.exists) {
      res.status(400).json({ error: 'Berkas video belum selesai diunggah ke penyimpanan.' });
      return;
    }

    let validThumbnailKey = asset.thumbnail_object_key;
    if (validThumbnailKey) {
      const thumbCheck = await verifyStoredObject({
        storageProvider: asset.storage_provider,
        objectKey: validThumbnailKey,
      }).catch(() => ({ exists: false }));
      if (!thumbCheck.exists) {
        validThumbnailKey = null;
      }
    }

    const ts = nowIso();
    db.prepare(
      `UPDATE media_assets
       SET status = 'ready',
           storage_status = 'available',
           storage_verified_at = ?,
           thumbnail_object_key = ?,
           file_size_bytes = COALESCE(?, file_size_bytes),
           duration_seconds = COALESCE(?, duration_seconds),
           width = COALESCE(?, width),
           height = COALESCE(?, height),
           title = COALESCE(NULLIF(?, ''), title, ?),
           updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(
      ts,
      validThumbnailKey,
      check.sizeBytes ?? null,
      meta.durationSeconds ?? null,
      meta.width ?? null,
      meta.height ?? null,
      meta.title?.trim() || '',
      cleanDefaultTitle(asset.original_filename),
      ts,
      asset.id,
      wsId
    );

    try {
      await upsertMediaAssetAuthoritative(asset.id);
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyinkronkan status media ke Supabase.');
      return;
    }

    await recordMediaAuditLog({
      workspaceId: wsId,
      mediaAssetId: asset.id,
      actorId: req.session!.userId,
      actorType: 'super_admin',
      action: 'upload_completed',
      status: 'success',
      summary: `Video "${meta.title?.trim() || asset.title || asset.original_filename}" selesai diunggah dan terverifikasi.`,
      details: {
        filename: asset.original_filename,
        sizeBytes: check.sizeBytes ?? asset.file_size_bytes,
        hasThumbnail: Boolean(validThumbnailKey),
      },
    });

    await notifyTelegramVideoReceived(wsId, {
      mediaAssetId: asset.id,
      filename: asset.original_filename,
      sourceType: asset.source_type || 'manual',
      fileSizeBytes: check.sizeBytes ?? asset.file_size_bytes,
      durationSeconds: meta.durationSeconds ?? asset.duration_seconds,
    }).catch(() => {});

    res.json({
      ok: true,
      mediaAssetId: asset.id,
      status: 'ready',
      storageStatus: 'available',
      fileSizeBytes: check.sizeBytes ?? asset.file_size_bytes,
      hasThumbnail: Boolean(validThumbnailKey),
    });
  });

  router.post('/media/:id/abort', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const asset = db
      .prepare(`SELECT id, status, original_filename FROM media_assets WHERE id = ? AND workspace_id = ?`)
      .get(req.params.id, wsId) as { id: string; status: string; original_filename: string } | undefined;

    if (!asset) {
      res.status(404).json({ error: 'Aset media tidak ditemukan.' });
      return;
    }

    if (asset.status !== 'pending_upload') {
      res.status(409).json({ error: 'Hanya unggahan tertunda yang dapat dibatalkan.' });
      return;
    }

    const ts = nowIso();
    db.prepare(
      `UPDATE media_assets
       SET status = 'aborted', storage_status = 'deleted', deleted_at = ?, updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(ts, ts, asset.id, wsId);

    try {
      await upsertMediaAssetAuthoritative(asset.id, { verifyDeleted: true });
    } catch (err) {
      db.prepare(
        `UPDATE media_assets
         SET status = 'pending_upload', storage_status = 'pending_upload', deleted_at = NULL, updated_at = ?
         WHERE id = ? AND workspace_id = ?`
      ).run(ts, asset.id, wsId);
      sendRouteError(res, err, 'Gagal menyimpan pembatalan unggahan ke Supabase.');
      return;
    }
    await recordMediaAuditLog({
      workspaceId: wsId,
      mediaAssetId: asset.id,
      actorId: req.session!.userId,
      actorType: 'super_admin',
      action: 'upload_aborted',
      status: 'warning',
      summary: `Unggahan "${asset.original_filename}" dibatalkan oleh Super Admin.`,
    });

    res.json({ ok: true, mediaAssetId: asset.id, status: 'aborted' });
  });

  router.get('/media/:id/detail', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    if (getInfraStatus().supabaseConfigured) {
      await refreshMediaAssetsFromSupabase(wsId).catch(() => undefined);
    }

    const exists = db
      .prepare(`SELECT id FROM media_assets WHERE id = ? AND workspace_id = ?`)
      .get(req.params.id, wsId) as { id: string } | undefined;

    if (!exists) {
      res.status(404).json({ error: 'Aset media tidak ditemukan.' });
      return;
    }

    try {
      const lib = await getMediaLibraryData({
        workspaceId: wsId,
        baseUrl: getPreviewOrigin(req),
        query: { storageStatus: 'all', page: 1, pageSize: 500 },
      });
      const item = lib.items.find((i) => i.id === exists.id);
      if (!item) {
        res.status(404).json({ error: 'Aset media tidak ditemukan.' });
        return;
      }

      const activeJobs = getActiveMediaJobReferences(wsId, exists.id);
      const publicationHistory = db
        .prepare(
          `SELECT j.id, j.post_id, j.social_account_id, j.platform, j.status, j.processing_stage,
                  j.progress_pct, j.retry_count, j.max_retries, j.scheduled_for, j.next_retry_at,
                  j.completed_at, j.duration_ms, j.platform_post_id, j.published_url,
                  j.error_code, j.error_message, j.created_at, j.updated_at,
                  p.title AS post_title, p.universal_caption, p.hashtags, p.tags, p.source_type AS post_source_type,
                  sa.display_name AS account_name, sa.username AS account_username
           FROM publish_jobs j
           LEFT JOIN posts p ON p.id = j.post_id
           LEFT JOIN social_accounts sa ON sa.id = j.social_account_id
           WHERE j.workspace_id = ? AND j.media_asset_id = ?
           ORDER BY j.created_at DESC`
        )
        .all(wsId, exists.id);

      const auditRows = db
        .prepare(
          `SELECT id, media_asset_id, actor_id, actor_type, action, status, summary, details_json, created_at
           FROM media_audit_logs
           WHERE workspace_id = ? AND media_asset_id = ?
           ORDER BY created_at DESC LIMIT 50`
        )
        .all(wsId, exists.id) as Array<{
        id: string;
        media_asset_id: string | null;
        actor_id: string | null;
        actor_type: string;
        action: string;
        status: string;
        summary: string;
        details_json: string;
        created_at: string;
      }>;

      const auditLogs = auditRows.map((r) => {
        let details: Record<string, unknown> = {};
        try {
          details = JSON.parse(r.details_json || '{}') as Record<string, unknown>;
        } catch {
          details = {};
        }
        return {
          id: r.id,
          mediaAssetId: r.media_asset_id,
          actorId: r.actor_id,
          actorType: r.actor_type,
          action: r.action,
          status: r.status,
          summary: r.summary,
          details,
          createdAt: r.created_at,
        };
      });

      res.json({ item, activeJobs, publicationHistory, auditLogs });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat detail media.');
    }
  });

  router.patch('/media/:id', async (req: AuthedRequest, res) => {
    const schema = z.object({
      title: z.string().max(220).optional(),
      caption: z.string().max(5000).optional(),
      hashtags: z.string().max(1000).optional(),
      tags: z.string().max(1000).optional(),
      protectFromAutoDelete: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Input pembaruan metadata tidak valid.', details: parsed.error.flatten() });
      return;
    }

    const wsId = req.session!.workspaceId;
    if (getInfraStatus().supabaseConfigured) {
      await refreshSingleMediaAssetFromSupabase(wsId, req.params.id);
    }
    const asset = db
      .prepare(
        `SELECT id, title, original_filename, caption, hashtags, tags, protect_from_auto_delete, created_at, deleted_at
         FROM media_assets WHERE id = ? AND workspace_id = ?`
      )
      .get(req.params.id, wsId) as
      | {
          id: string;
          title: string | null;
          original_filename: string;
          caption: string;
          hashtags: string;
          tags: string;
          protect_from_auto_delete: number;
          created_at: string;
          deleted_at: string | null;
        }
      | undefined;

    if (!asset || asset.deleted_at) {
      res.status(404).json({ error: 'Aset media tidak ditemukan atau sudah dihapus.' });
      return;
    }

    const nextCaption = parsed.data.caption !== undefined ? parsed.data.caption : asset.caption;
    const nextHashtags =
      parsed.data.hashtags !== undefined
        ? normalizeAndDeduplicateHashtags(parsed.data.hashtags).normalizedString
        : asset.hashtags;
    const nextTags = parsed.data.tags !== undefined ? parsed.data.tags : asset.tags;
    const nextTitle =
      parsed.data.title !== undefined && parsed.data.title.trim()
        ? parsed.data.title.trim()
        : asset.title || deriveInternalTitle(nextCaption, nextHashtags, asset.original_filename) || cleanDefaultTitle(asset.original_filename);
    const nextProtect =
      parsed.data.protectFromAutoDelete !== undefined
        ? parsed.data.protectFromAutoDelete
          ? 1
          : 0
        : asset.protect_from_auto_delete;

    const ts = nowIso();
    let expiresClause = '';
    const extraParams: Array<string | number | null> = [];
    if (parsed.data.protectFromAutoDelete !== undefined) {
      if (nextProtect === 1) {
        expiresClause = ', expires_at = NULL';
      } else {
        const policy = getWorkspaceRetentionPolicy(wsId);
        const baseMs = new Date(asset.created_at).getTime();
        const { expiresAt } = computeExpirationForRetention(policy, Number.isFinite(baseMs) ? baseMs : Date.now());
        expiresClause = ', expires_at = ?';
        extraParams.push(expiresAt);
      }
    }

    db.prepare(
      `UPDATE media_assets
       SET title = ?, caption = ?, hashtags = ?, tags = ?, protect_from_auto_delete = ?${expiresClause}, updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(nextTitle, nextCaption, nextHashtags, nextTags, nextProtect, ...extraParams, ts, asset.id, wsId);

    try {
      await upsertMediaAssetAuthoritative(asset.id);
      await recordMediaAuditLog({
        workspaceId: wsId,
        mediaAssetId: asset.id,
        actorId: req.session!.userId,
        actorType: 'super_admin',
        action: 'metadata_updated',
        status: 'success',
        summary: `Metadata media "${nextTitle}" diperbarui.`,
        details: { protectFromAutoDelete: Boolean(nextProtect) },
      });
      res.json({
        ok: true,
        id: asset.id,
        title: nextTitle,
        caption: nextCaption,
        hashtags: nextHashtags,
        tags: nextTags,
        protectFromAutoDelete: Boolean(nextProtect),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memperbarui metadata media ke Supabase.');
    }
  });

  router.get('/media/:id/preview-url', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const asset = db
      .prepare(
        `SELECT id, storage_provider, object_key, mime_type, original_filename, status, storage_status, deleted_at
         FROM media_assets WHERE id = ? AND workspace_id = ?`
      )
      .get(req.params.id, wsId) as
      | {
          id: string;
          storage_provider: string;
          object_key: string;
          mime_type: string;
          original_filename: string;
          status: string;
          storage_status: string | null;
          deleted_at: string | null;
        }
      | undefined;

    if (!asset) {
      res.status(404).json({ error: 'Aset media tidak ditemukan.' });
      return;
    }

    if (asset.deleted_at || asset.storage_status === 'missing_in_storage') {
      res.json({
        ok: false,
        deleted: Boolean(asset.deleted_at),
        storageProvider: asset.storage_provider,
        previewUrl: null,
        message: asset.deleted_at
          ? 'File media sudah dihapus dari penyimpanan.'
          : 'Objek media tidak ditemukan di penyimpanan R2.',
      });
      return;
    }

    const previewUrl = await resolveMediaPreviewUrl(asset, getPreviewOrigin(req));
    res.json({
      ok: Boolean(previewUrl),
      deleted: false,
      storageProvider: asset.storage_provider,
      mimeType: asset.mime_type,
      filename: asset.original_filename,
      previewUrl,
    });
  });

  router.get('/media/:id/download-url', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const asset = db
      .prepare(
        `SELECT id, storage_provider, object_key, original_filename, mime_type, status, storage_status, deleted_at
         FROM media_assets WHERE id = ? AND workspace_id = ?`
      )
      .get(req.params.id, wsId) as
      | {
          id: string;
          storage_provider: string;
          object_key: string;
          original_filename: string;
          mime_type: string;
          status: string;
          storage_status: string | null;
          deleted_at: string | null;
        }
      | undefined;

    if (!asset) {
      res.status(404).json({ error: 'Aset media tidak ditemukan.' });
      return;
    }

    if (asset.deleted_at || asset.status === 'pending_upload' || asset.storage_status === 'missing_in_storage') {
      res.status(404).json({ error: 'Berkas video asli tidak tersedia untuk diunduh.' });
      return;
    }

    if (!isValidWorkspaceObjectKey(wsId, asset.object_key)) {
      res.status(400).json({ error: 'Object key media tidak valid untuk workspace ini.' });
      return;
    }

    try {
      const baseUrl = getPreviewOrigin(req);
      let downloadUrl: string;
      let expiresAt: string;
      if (asset.storage_provider === 'r2') {
        const signed = await getTemporaryDownloadUrlWithMeta({
          storageProvider: 'r2',
          objectKey: asset.object_key,
          baseUrl,
          mediaAssetId: asset.id,
          expiresInSeconds: 600,
          downloadFilename: asset.original_filename,
        });
        downloadUrl = signed.url;
        expiresAt = signed.expiresAt;
      } else {
        const q = createSignedLocalMediaQuery('download', asset.id, 600);
        downloadUrl = `${baseUrl}/api/media/preview/${encodeURIComponent(asset.id)}${q}&download=1`;
        expiresAt = new Date(Date.now() + 600 * 1000).toISOString();
      }

      await recordMediaAuditLog({
        workspaceId: wsId,
        mediaAssetId: asset.id,
        actorId: req.session!.userId,
        actorType: 'super_admin',
        action: 'download_requested',
        status: 'success',
        summary: `Tautan unduhan sementara dibuat untuk "${asset.original_filename}".`,
      });

      res.json({
        ok: true,
        downloadUrl,
        expiresAt,
        filename: sanitizeDownloadFilename(asset.original_filename),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal membuat tautan unduhan video.');
    }
  });

  router.post('/media/:id/publish', async (req: AuthedRequest, res) => {
    const schema = z.object({
      title: z.string().max(220).optional(),
      universalCaption: z.string().max(5000).optional().default(''),
      hashtags: z.string().max(1000).optional().default(''),
      tags: z.string().max(1000).optional().default(''),
      platformCaptions: z.record(z.string(), z.string()).optional().default({}),
      accountCaptions: z.record(z.string(), z.string()).optional().default({}),
      platformOptions: z.record(z.string(), z.record(z.string(), z.unknown())).optional().default({}),
      accountIds: z.array(z.string().uuid()).optional().default([]),
      accountGroupIds: z.array(z.string().uuid()).optional().default([]),
      onlyFailedPlatforms: z.boolean().optional().default(false),
      privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional().default('public'),
      scheduleMode: z.enum(['now', 'scheduled']).optional().default('now'),
      scheduledAt: z.string().datetime({ offset: true }).optional(),
      confirmRepublish: z.boolean().optional().default(false),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload publikasi media tidak valid.', details: parsed.error.flatten() });
      return;
    }

    const wsId = req.session!.workspaceId;
    const data = parsed.data;
    if (getInfraStatus().supabaseConfigured) {
      await refreshSingleMediaAssetFromSupabase(wsId, req.params.id);
    }
    const asset = db
      .prepare(
        `SELECT id, status, storage_status, deleted_at, original_filename, title
         FROM media_assets WHERE id = ? AND workspace_id = ?`
      )
      .get(req.params.id, wsId) as
      | {
          id: string;
          status: string;
          storage_status: string | null;
          deleted_at: string | null;
          original_filename: string;
          title: string | null;
        }
      | undefined;

    if (!asset || asset.deleted_at || asset.status === 'deleted' || asset.storage_status === 'deleted') {
      res.status(404).json({ error: 'Aset media tidak ditemukan atau sudah dihapus.' });
      return;
    }
    if (asset.status === 'pending_upload' || asset.storage_status === 'missing_in_storage') {
      res.status(400).json({ error: 'File media belum siap atau tidak ditemukan di penyimpanan.' });
      return;
    }

    if (data.scheduleMode === 'scheduled' && !data.scheduledAt) {
      res.status(400).json({ error: 'Waktu penjadwalan wajib diisi saat memilih mode terjadwal.' });
      return;
    }

    const targetAccountIdSet = new Set<string>(data.accountIds);
    for (const gid of data.accountGroupIds) {
      const members = db
        .prepare(
          `SELECT m.social_account_id FROM account_group_members m
           JOIN account_groups g ON g.id = m.group_id
           WHERE g.id = ? AND g.workspace_id = ?`
        )
        .all(gid, wsId) as Array<{ social_account_id: string }>;
      for (const m of members) targetAccountIdSet.add(m.social_account_id);
    }

    // Load historical jobs for this media asset to compute active conflicts, already-published guards, and failed-only filter
    const existingJobs = db
      .prepare(
        `SELECT social_account_id, platform, status, updated_at
         FROM publish_jobs
         WHERE workspace_id = ? AND media_asset_id = ?
         ORDER BY created_at DESC`
      )
      .all(wsId, asset.id) as Array<{
      social_account_id: string;
      platform: string;
      status: string;
      updated_at: string;
    }>;

    const latestStatusByAccount = new Map<string, string>();
    const activeAccountIds = new Set<string>();
    const publishedAccountIds = new Set<string>();
    for (const ej of existingJobs) {
      if (!latestStatusByAccount.has(ej.social_account_id)) {
        latestStatusByAccount.set(ej.social_account_id, ej.status);
      }
      if (BLOCKING_MEDIA_JOB_STATUS_SET.has(ej.status)) {
        activeAccountIds.add(ej.social_account_id);
      }
      if (ej.status === 'Published') {
        publishedAccountIds.add(ej.social_account_id);
      }
    }

    if (data.onlyFailedPlatforms) {
      const failedAccountIds = Array.from(latestStatusByAccount.entries())
        .filter(([accId, st]) => (st === 'Failed' || st === 'Action Required') && !publishedAccountIds.has(accId))
        .map(([accId]) => accId);

      if (targetAccountIdSet.size === 0) {
        for (const id of failedAccountIds) targetAccountIdSet.add(id);
      } else {
        const failedSet = new Set(failedAccountIds);
        for (const id of Array.from(targetAccountIdSet)) {
          if (!failedSet.has(id)) targetAccountIdSet.delete(id);
        }
      }
    }

    if (targetAccountIdSet.size === 0) {
      res.status(400).json({
        error: data.onlyFailedPlatforms
          ? 'Tidak ada platform gagal yang tersisa untuk dipublikasikan ulang.'
          : 'Pilih minimal satu akun sosial media target.',
      });
      return;
    }

    const accounts = db
      .prepare(
        `SELECT id, platform, display_name, connection_status, metadata_json
         FROM social_accounts
         WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${Array.from(targetAccountIdSet)
           .map(() => '?')
           .join(',')})`
      )
      .all(wsId, ...Array.from(targetAccountIdSet)) as Array<{
      id: string;
      platform: string;
      display_name: string;
      connection_status: string;
      metadata_json: string;
    }>;

    if (!accounts.length) {
      res.status(400).json({ error: 'Akun media sosial target tidak ditemukan.' });
      return;
    }

    for (const acc of accounts) {
      const eligibility = isAccountQueueEligible(acc.connection_status, acc.metadata_json);
      if (!eligibility.eligible) {
        res.status(400).json({
          error: `Akun ${acc.display_name} (${acc.platform}) berstatus ${eligibility.effectiveStatus}. Hubungkan ulang sebelum memublikasikan.`,
        });
        return;
      }
    }

    // 1. Guard against duplicate concurrent active jobs on the same media + account
    const activeConflicts = accounts.filter((a) => activeAccountIds.has(a.id));
    if (activeConflicts.length > 0) {
      res.status(409).json({
        error: `Media ini sudah memiliki antrean aktif pada akun: ${activeConflicts
          .map((a) => `${a.display_name} (${a.platform})`)
          .join(', ')}.`,
        errorCode: 'ACTIVE_JOB_EXISTS',
        conflictingAccounts: activeConflicts.map((a) => ({
          id: a.id,
          platform: a.platform,
          displayName: a.display_name,
        })),
      });
      return;
    }

    // 2. Guard against accidental republishing to already-published platforms without explicit confirmation
    const alreadyPublishedTargets = accounts.filter((a) => publishedAccountIds.has(a.id));
    if (alreadyPublishedTargets.length > 0 && !data.confirmRepublish) {
      res.status(409).json({
        error: `Media ini sudah pernah dipublikasikan ke: ${alreadyPublishedTargets
          .map((a) => `${a.display_name} (${a.platform})`)
          .join(', ')}. Konfirmasi publikasi ulang secara eksplisit jika ingin melanjutkan.`,
        errorCode: 'REPUBLISH_CONFIRMATION_REQUIRED',
        alreadyPublishedAccounts: alreadyPublishedTargets.map((a) => ({
          id: a.id,
          platform: a.platform,
          displayName: a.display_name,
        })),
      });
      return;
    }

    // 3. Persist new post + targets + publish_jobs reusing existing mediaAssetId (no re-upload!)
    const ts = nowIso();
    const scheduledIso =
      data.scheduleMode === 'scheduled' && data.scheduledAt
        ? normalizeUtcIso(data.scheduledAt) || ts
        : ts;
    const settings = db
      .prepare(`SELECT default_max_retries FROM app_settings WHERE workspace_id = ?`)
      .get(wsId) as { default_max_retries: number } | undefined;
    const maxRetries = settings?.default_max_retries ?? 3;

    const postId = newId();
    const initialStatus = data.scheduleMode === 'scheduled' ? 'Scheduled' : 'Queued';
    const resolvedHashtags = normalizeAndDeduplicateHashtags(data.hashtags).normalizedString;
    const resolvedTitle =
      (data.title || '').trim() ||
      deriveInternalTitle(data.universalCaption, resolvedHashtags, asset.title || asset.original_filename);

    db.prepare(
      `INSERT INTO posts (
        id, workspace_id, media_asset_id, title, universal_caption, hashtags, tags,
        source_type, schedule_mode, scheduled_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?)`
    ).run(
      postId,
      wsId,
      asset.id,
      resolvedTitle,
      data.universalCaption,
      resolvedHashtags,
      data.tags,
      data.scheduleMode,
      data.scheduleMode === 'scheduled' ? scheduledIso : null,
      ts,
      ts
    );

    const createdTargetIds: string[] = [];
    const createdJobs: Array<{
      id: string;
      postTargetId: string;
      platform: string;
      socialAccountId: string;
      accountName: string;
      status: string;
      scheduledFor: string;
    }> = [];

    for (const acc of accounts) {
      const targetId = newId();
      const jobId = newId();
      const customCaption = data.accountCaptions?.[acc.id] ?? data.platformCaptions?.[acc.platform] ?? null;
      const platformOpts = data.platformOptions?.[acc.platform] ?? {};

      db.prepare(
        `INSERT INTO post_targets (
          id, post_id, social_account_id, platform, custom_caption, privacy_status, platform_options_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(targetId, postId, acc.id, acc.platform, customCaption, data.privacyStatus, JSON.stringify(platformOpts), ts);

      db.prepare(
        `INSERT INTO publish_jobs (
          id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
          platform, status, processing_stage, progress_pct, idempotency_key, max_retries,
          scheduled_for, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
      ).run(
        jobId,
        wsId,
        postId,
        targetId,
        asset.id,
        acc.id,
        acc.platform,
        initialStatus,
        initialStatus,
        `reuse-${postId}-${acc.id}-${newId().slice(0, 8)}`,
        maxRetries,
        scheduledIso,
        ts,
        ts
      );

      createdTargetIds.push(targetId);
      createdJobs.push({
        id: jobId,
        postTargetId: targetId,
        platform: acc.platform,
        socialAccountId: acc.id,
        accountName: acc.display_name,
        status: initialStatus,
        scheduledFor: scheduledIso,
      });
    }

    const prevAssetStatus = asset.status || 'ready';
    db.prepare(`UPDATE media_assets SET status = 'in_use', updated_at = ? WHERE id = ? AND workspace_id = ?`).run(
      ts,
      asset.id,
      wsId
    );

    try {
      await persistNewPostAndJobsAuthoritative({
        workspaceId: wsId,
        postId,
        mediaAssetId: asset.id,
      });
    } catch (err) {
      try {
        db.prepare(`DELETE FROM posts WHERE id = ?`).run(postId);
        db.prepare(`UPDATE media_assets SET status = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`).run(
          prevAssetStatus,
          nowIso(),
          asset.id,
          wsId
        );
      } catch {
        // Best-effort local rollback
      }
      sendRouteError(res, err, 'Gagal menyimpan tugas publikasi ke Supabase.');
      return;
    }

    await recordMediaAuditLog({
      workspaceId: wsId,
      mediaAssetId: asset.id,
      actorId: req.session!.userId,
      actorType: 'super_admin',
      action: data.scheduleMode === 'scheduled' ? 'media_reused_scheduled' : 'media_reused_published',
      status: 'success',
      summary: `Media "${asset.title || asset.original_filename}" digunakan ulang untuk ${accounts.length} akun (${data.scheduleMode}).`,
      details: {
        postId,
        platforms: accounts.map((a) => a.platform),
        onlyFailedPlatforms: data.onlyFailedPlatforms,
        confirmRepublish: data.confirmRepublish,
      },
    });

    if (data.scheduleMode === 'scheduled') {
      await notifyTelegramPublishingScheduled(wsId, {
        postId,
        title: resolvedTitle,
        scheduledFor: scheduledIso,
        sourceType: 'manual',
        targets: accounts.map((a) => ({ platform: a.platform, accountName: a.display_name, scheduledFor: scheduledIso })),
      }).catch(() => {});
    } else if (!IS_SERVERLESS) {
      // Non-blocking background queue kick on persistent servers; on Vercel serverless cron/worker claims cleanly
      setImmediate(() => {
        void processPendingQueue(`reuse-${wsId.slice(0, 8)}`, 6, 'reuse-publish').catch(() => undefined);
      });
    }

    res.status(202).json({
      ok: true,
      accepted: true,
      postId,
      mediaAssetId: asset.id,
      targetIds: createdTargetIds,
      jobs: createdJobs,
      message:
        data.scheduleMode === 'scheduled'
          ? `Video dijadwalkan untuk ${createdJobs.length} akun tanpa mengunggah ulang.`
          : `Video masuk antrean publikasi untuk ${createdJobs.length} akun tanpa mengunggah ulang.`,
    });
  });

  router.delete('/media/:id', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const result = await safeDeleteMediaAsset({
      workspaceId: wsId,
      mediaAssetId: req.params.id,
      actorId: req.session!.userId,
      actorType: 'super_admin',
      reason: 'manual_single_delete',
    });

    if (result.blocked) {
      res.status(409).json({
        error: result.message,
        errorCode: 'MEDIA_IN_USE',
        blockingJobs: result.blockingJobs,
      });
      return;
    }

    if (result.partialFailure) {
      res.status(502).json({
        error: result.message,
        errorCode: 'MEDIA_DELETE_VERIFICATION_FAILED',
        partialFailure: true,
        pendingReconciliation: Boolean(result.pendingReconciliation),
        verifiedInStorage: Boolean(result.verifiedInStorage),
        verifiedInDatabase: Boolean(result.verifiedInDatabase),
      });
      return;
    }

    if (!result.ok && !result.alreadyDeleted) {
      res.status(404).json({ error: result.message || 'Aset media tidak ditemukan.' });
      return;
    }

    res.json({
      ok: true,
      deleted: result.deleted,
      alreadyDeleted: result.alreadyDeleted,
      pendingReconciliation: false,
      verifiedInStorage: Boolean(result.verifiedInStorage),
      verifiedInDatabase: Boolean(result.verifiedInDatabase),
      mediaAssetId: result.mediaAssetId,
      message: result.message,
    });
  });

  router.post('/media/cleanup', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    try {
      const expiredCleaned = await cleanupExpiredMedia();
      const preview = await previewManualStorageCleanup(wsId, getPreviewOrigin(req));
      let manualCleaned = 0;
      for (const c of preview.candidates) {
        const result = await safeDeleteMediaAsset({
          workspaceId: wsId,
          mediaAssetId: c.id,
          actorId: req.session!.userId,
          actorType: 'super_admin',
          reason: 'legacy_manual_cleanup',
        });
        if (result.deleted) manualCleaned++;
      }
      res.json({ ok: true, deletedCount: expiredCleaned + manualCleaned });
    } catch (err) {
      sendRouteError(res, err, 'Gagal membersihkan penyimpanan media.');
    }
  });

  router.get('/media', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    if (getInfraStatus().supabaseConfigured) {
      await refreshMediaAssetsFromSupabase(wsId).catch(() => undefined);
    }
    const pagination = parsePaginationParams(req.query, 20, 100);
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM media_assets WHERE workspace_id = ?`)
      .get(wsId) as { cnt: number };
    const rows = db
      .prepare(
        `SELECT id, original_filename, title, mime_type, file_size_bytes, duration_seconds, width, height,
                storage_provider, source_type, status, storage_status, protect_from_auto_delete,
                retention_hours, expires_at, deleted_at, created_at
         FROM media_assets WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`
      )
      .all(wsId, pagination.limit, pagination.offset);
    setCacheDiagnosticsHeaders(res, {
      cacheKey: `refresh_media:${wsId}`,
      limit: pagination.limit,
      count: rows.length,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        media: rows,
        pagination: buildPaginationMeta(Number(totalRow?.cnt || 0), pagination),
      },
      15
    );
  });

  // =========================================================================
  // POSTS & PUBLISHING CREATION (SINGLE, BULK, DRAFT, SCHEDULE)
  // =========================================================================
  const createPostsSchema = z.object({
    items: z
      .array(
        z.object({
          mediaAssetId: z.string().uuid(),
          title: z.string().max(220).optional(),
          universalCaption: z.string().max(5000).default(''),
          hashtags: z.string().max(1000).default(''),
          tags: z.string().max(1000).default(''),
          platformCaptions: z.record(z.string(), z.string()).default({}),
          accountCaptions: z.record(z.string(), z.string()).optional().default({}),
          accountIds: z.array(z.string().uuid()).default([]),
          accountGroupIds: z.array(z.string().uuid()).default([]),
          privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).default('public'),
        })
      )
      .min(1)
      .max(25),
    scheduleMode: z.enum(['now', 'scheduled', 'draft', 'bulk']),
    scheduledAt: z.string().optional(),
    intervalMinutes: z.number().int().min(0).max(10080).default(30),
  });

  router.post('/posts', async (req: AuthedRequest, res) => {
    const parsed = createPostsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Data publikasi tidak valid.', details: parsed.error.flatten() });
      return;
    }

    const wsId = req.session!.workspaceId;
    const { items, scheduleMode, scheduledAt, intervalMinutes } = parsed.data;
    const settings = db
      .prepare(`SELECT default_max_retries FROM app_settings WHERE workspace_id = ?`)
      .get(wsId) as { default_max_retries: number } | undefined;
    const maxRetries = settings?.default_max_retries ?? 3;

    const baseTime = scheduledAt ? new Date(scheduledAt).getTime() : Date.now();
    if (scheduleMode === 'scheduled' && Number.isNaN(baseTime)) {
      res.status(400).json({ error: 'Format waktu jadwal tidak valid.' });
      return;
    }

    const ts = nowIso();
    const createdPosts: Array<{ postId: string; jobCount: number }> = [];

    for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
      const item = items[itemIdx];
      const asset = db
        .prepare(
          `SELECT id, status, original_filename, title FROM media_assets WHERE id = ? AND workspace_id = ? AND deleted_at IS NULL`
        )
        .get(item.mediaAssetId, wsId) as
        | { id: string; status: string; original_filename: string; title: string | null }
        | undefined;

      const resolvedHashtags = normalizeAndDeduplicateHashtags(item.hashtags).normalizedString;
      const resolvedItemTitle =
        (item.title || '').trim() ||
        deriveInternalTitle(item.universalCaption, resolvedHashtags, asset?.title || asset?.original_filename);

      if (!asset || asset.status === 'pending_upload') {
        res.status(400).json({ error: `Media untuk "${resolvedItemTitle}" belum selesai diunggah.` });
        return;
      }

      const accountIdSet = new Set<string>(item.accountIds);
      for (const gid of item.accountGroupIds) {
        const members = db
          .prepare(
            `SELECT m.social_account_id FROM account_group_members m
             JOIN account_groups g ON g.id = m.group_id
             WHERE g.id = ? AND g.workspace_id = ?`
          )
          .all(gid, wsId) as Array<{ social_account_id: string }>;
        for (const m of members) accountIdSet.add(m.social_account_id);
      }

      if (accountIdSet.size === 0) {
        res.status(400).json({ error: `Pilih minimal satu akun sosial untuk "${resolvedItemTitle}".` });
        return;
      }

      const accounts = db
        .prepare(
          `SELECT id, platform, display_name, connection_status, metadata_json FROM social_accounts
           WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${Array.from(accountIdSet)
             .map(() => '?')
             .join(',')})`
        )
        .all(wsId, ...Array.from(accountIdSet)) as Array<{
        id: string;
        platform: string;
        display_name: string;
        connection_status: string;
        metadata_json: string;
      }>;

      if (!accounts.length) {
        res.status(400).json({ error: 'Akun media sosial target tidak ditemukan.' });
        return;
      }

      // Pull authoritative OAuth state from Supabase before validating targets
      await syncAuthoritativeOAuthStateFromSupabase(wsId).catch(() => undefined);

      // Verify platform integrations are configured & enabled and accounts are queue-eligible unless saving as Draft
      if (scheduleMode !== 'draft') {
        for (const acc of accounts) {
          const cfg = db
            .prepare(`SELECT is_enabled, status, config_metadata_json FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
            .get(wsId, acc.platform) as { is_enabled: number; status: string; config_metadata_json: string } | undefined;
          const effCfgStatus = cfg ? resolveEffectiveIntegrationStatus(cfg.status, cfg.config_metadata_json) : 'Not Configured';
          if (!cfg || effCfgStatus === 'Not Configured' || !cfg.is_enabled) {
            res.status(400).json({
              error: `Integrasi platform ${acc.platform} belum dikonfigurasi atau sedang dinonaktifkan.`,
            });
            return;
          }
          const eligibility = isAccountQueueEligible(acc.connection_status, acc.metadata_json);
          if (!eligibility.eligible) {
            res.status(400).json({
              error: `Akun ${acc.display_name} (${acc.platform}) berstatus ${eligibility.effectiveStatus}. Hubungkan ulang sebelum memublikasikan.`,
            });
            return;
          }
        }
      }

      const postId = newId();
      const itemScheduledAt = new Date(baseTime + itemIdx * intervalMinutes * 60 * 1000).toISOString();

      db.prepare(
        `INSERT INTO posts (
          id, workspace_id, media_asset_id, title, universal_caption, hashtags, tags,
          source_type, schedule_mode, scheduled_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?)`
      ).run(
        postId,
        wsId,
        asset.id,
        resolvedItemTitle,
        item.universalCaption,
        resolvedHashtags,
        item.tags || '',
        scheduleMode,
        scheduleMode === 'now' || scheduleMode === 'draft' ? null : itemScheduledAt,
        ts,
        ts
      );

      for (const acc of accounts) {
        const targetId = newId();
        const jobId = newId();
        const customCaption = item.accountCaptions?.[acc.id] ?? item.platformCaptions?.[acc.platform] ?? null;

        db.prepare(
          `INSERT INTO post_targets (
            id, post_id, social_account_id, platform, custom_caption, privacy_status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(targetId, postId, acc.id, acc.platform, customCaption, item.privacyStatus, ts);

        const jobStatus =
          scheduleMode === 'draft' ? 'Draft' : scheduleMode === 'now' ? 'Queued' : 'Scheduled';

        db.prepare(
          `INSERT INTO publish_jobs (
            id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
            platform, status, processing_stage, progress_pct, idempotency_key, retry_count, max_retries,
            scheduled_for, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?)`
        ).run(
          jobId,
          wsId,
          postId,
          targetId,
          asset.id,
          acc.id,
          acc.platform,
          jobStatus,
          jobStatus,
          `job-${postId}-${acc.id}`,
          maxRetries,
          scheduleMode === 'now' || scheduleMode === 'draft' ? ts : itemScheduledAt,
          ts,
          ts
        );
      }

      db.prepare(`UPDATE media_assets SET status = 'in_use', updated_at = ? WHERE id = ?`).run(ts, asset.id);

      try {
        await persistNewPostAndJobsAuthoritative({
          workspaceId: wsId,
          postId,
          mediaAssetId: asset.id,
        });
      } catch (err) {
        try {
          db.prepare(`DELETE FROM posts WHERE id = ?`).run(postId);
        } catch {
          // Best-effort local rollback
        }
        sendRouteError(res, err, 'Gagal menyimpan postingan dan antrean ke Supabase.');
        return;
      }

      createdPosts.push({ postId, jobCount: accounts.length });

      if (scheduleMode === 'scheduled' || scheduleMode === 'bulk') {
        await Promise.allSettled([
          dispatchWebhookEvent(wsId, 'scheduled.created', {
            post_id: postId,
            title: resolvedItemTitle,
            scheduled_for: itemScheduledAt,
          }),
          notifyTelegramPublishingScheduled(wsId, {
            postId,
            title: resolvedItemTitle,
            scheduledFor: itemScheduledAt,
            sourceType: 'manual',
            targets: accounts.map((acc) => ({
              platform: acc.platform,
              accountName: acc.display_name,
              scheduledFor: itemScheduledAt,
            })),
          }),
        ]);
      }
    }

    // Non-blocking: on persistent servers kick off worker in background;
    // on Vercel serverless never block HTTP response waiting for platform uploads.
    if (scheduleMode === 'now' && !IS_SERVERLESS) {
      void processPendingQueue('ui-publish-now', 5, 'ui-publish');
    }

    res.status(scheduleMode === 'draft' ? 201 : 202).json({
      ok: true,
      accepted: scheduleMode !== 'draft',
      createdPosts,
    });
  });

  // =========================================================================
  // AUTOMATION-FIRST CONTENT MANAGEMENT ("KONTEN")
  // =========================================================================
  router.get('/content', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    if (IS_SERVERLESS) {
      await refreshPublishJobsFromSupabase(wsId).catch(() => undefined);
    }
    const baseUrl = getPreviewOrigin(req);
    const pagination = parsePaginationParams(req.query, 20, 100);
    const totalContentRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM posts WHERE workspace_id = ?`)
      .get(wsId) as { cnt: number };

    const posts = db
      .prepare(
        `SELECT p.id, p.workspace_id, p.media_asset_id, p.title, p.universal_caption, p.hashtags, p.tags,
                p.source_type, p.agent_id, ag.name AS agent_name, p.schedule_mode, p.scheduled_at,
                p.created_at, p.updated_at, ma.original_filename, ma.mime_type, ma.file_size_bytes,
                ma.duration_seconds, ma.width, ma.height, ma.storage_provider, ma.object_key,
                ma.status AS media_status, ma.deleted_at AS media_deleted_at
         FROM posts p
         JOIN media_assets ma ON ma.id = p.media_asset_id
         LEFT JOIN ai_agents ag ON ag.id = p.agent_id
         WHERE p.workspace_id = ?
         ORDER BY p.created_at DESC
         LIMIT ? OFFSET ?`
      )
      .all(wsId, pagination.limit, pagination.offset) as Array<{
      id: string;
      workspace_id: string;
      media_asset_id: string;
      title: string;
      universal_caption: string;
      hashtags: string;
      tags?: string;
      source_type: string;
      agent_id?: string | null;
      agent_name?: string | null;
      schedule_mode: string;
      scheduled_at: string | null;
      created_at: string;
      updated_at: string;
      original_filename: string;
      mime_type: string;
      file_size_bytes: number;
      duration_seconds: number | null;
      width: number | null;
      height: number | null;
      storage_provider: string;
      object_key: string;
      media_status: string;
      media_deleted_at: string | null;
    }>;

    const previewCache = new Map<string, string | null>();
    const items = [];

    for (const p of posts) {
      if (!previewCache.has(p.media_asset_id)) {
        previewCache.set(
          p.media_asset_id,
          await resolveMediaPreviewUrl(
            {
              id: p.media_asset_id,
              storage_provider: p.storage_provider,
              object_key: p.object_key,
              deleted_at: p.media_deleted_at,
              status: p.media_status,
            },
            baseUrl
          )
        );
      }

      const targets = db
        .prepare(
          `SELECT pt.id, pt.social_account_id, pt.platform, pt.custom_caption, pt.privacy_status,
                  sa.display_name AS account_name, sa.username AS account_username, sa.connection_status,
                  pj.id AS job_id, pj.status AS job_status, pj.progress_pct, pj.scheduled_for,
                  pj.published_url, pj.error_message, pj.updated_at AS job_updated_at
           FROM post_targets pt
           JOIN social_accounts sa ON sa.id = pt.social_account_id
           LEFT JOIN publish_jobs pj ON pj.post_target_id = pt.id
           WHERE pt.post_id = ?
           ORDER BY pt.created_at ASC`
        )
        .all(p.id) as Array<{
        id: string;
        social_account_id: string;
        platform: string;
        custom_caption: string | null;
        privacy_status: string;
        account_name: string;
        account_username: string | null;
        connection_status: string;
        job_id: string | null;
        job_status: string | null;
        progress_pct: number | null;
        scheduled_for: string | null;
        published_url: string | null;
        error_message: string | null;
        job_updated_at: string | null;
      }>;

      const statuses = targets.map((t) => t.job_status || 'Draft');
      let overallStatus = 'Draft';
      if (
        statuses.some((s) =>
          ['Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing'].includes(s)
        )
      ) {
        overallStatus = 'Processing';
      } else if (statuses.length > 0 && statuses.every((s) => s === 'Published')) {
        overallStatus = 'Published';
      } else if (statuses.some((s) => s === 'Published') && statuses.some((s) => s === 'Failed' || s === 'Action Required')) {
        overallStatus = 'Partial';
      } else if (statuses.some((s) => s === 'Failed' || s === 'Action Required')) {
        overallStatus = 'Failed';
      } else if (statuses.some((s) => s === 'Queued' || s === 'Retry Scheduled')) {
        overallStatus = 'Queued';
      } else if (statuses.some((s) => s === 'Scheduled')) {
        overallStatus = 'Scheduled';
      } else if (statuses.some((s) => s === 'Draft')) {
        overallStatus = 'Draft';
      } else if (statuses.length > 0 && statuses.every((s) => s === 'Cancelled')) {
        overallStatus = 'Cancelled';
      }

      items.push({
        id: p.id,
        mediaAssetId: p.media_asset_id,
        title: p.title,
        universalCaption: p.universal_caption,
        hashtags: p.hashtags,
        tags: p.tags || '',
        sourceType: p.source_type,
        agentId: p.agent_id ?? null,
        agentName: p.agent_name ?? null,
        scheduleMode: p.schedule_mode,
        scheduledAt: p.scheduled_at,
        overallStatus,
        createdAt: p.created_at,
        updatedAt: p.updated_at,
        media: {
          id: p.media_asset_id,
          filename: p.original_filename,
          mimeType: p.mime_type,
          fileSizeBytes: p.file_size_bytes,
          durationSeconds: p.duration_seconds,
          width: p.width,
          height: p.height,
          storageProvider: p.storage_provider,
          deleted: Boolean(p.media_deleted_at),
          previewUrl: previewCache.get(p.media_asset_id) ?? null,
        },
        targets,
      });
    }

    const activeApiKeys = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM api_keys
           WHERE workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`
        )
        .get(wsId, nowIso()) as { cnt: number }
    ).cnt;

    const lastActivity =
      db
        .prepare(
          `SELECT method, path, status_code, created_at
           FROM api_activity_logs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1`
        )
        .get(wsId) || null;

    setCacheDiagnosticsHeaders(res, {
      cacheKey: `refresh_publish_jobs:${wsId}:120`,
      limit: pagination.limit,
      count: items.length,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        items,
        pagination: buildPaginationMeta(Number(totalContentRow?.cnt || 0), pagination),
        museStatus: {
          activeApiKeys,
          lastActivity,
        },
      },
      10
    );
  });

  router.patch('/posts/:id', async (req: AuthedRequest, res) => {
    const schema = z.object({
      title: z.string().max(220).optional(),
      universalCaption: z.string().max(5000).default(''),
      hashtags: z.string().max(1000).default(''),
      tags: z.string().max(1000).optional(),
      privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional(),
      platformCaptions: z.record(z.string(), z.string()).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Metadata konten tidak valid.', details: parsed.error.flatten() });
      return;
    }

    const wsId = req.session!.workspaceId;
    const post = db
      .prepare(`SELECT id, title, tags FROM posts WHERE id = ? AND workspace_id = ?`)
      .get(req.params.id, wsId) as { id: string; title: string; tags?: string } | undefined;
    if (!post) {
      res.status(404).json({ error: 'Konten tidak ditemukan.' });
      return;
    }

    const busyCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM publish_jobs
           WHERE post_id = ? AND workspace_id = ? AND status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')`
        )
        .get(post.id, wsId) as { cnt: number }
    ).cnt;

    if (busyCount > 0) {
      res.status(409).json({ error: 'Konten sedang diproses platform dan metadata tidak dapat diubah.' });
      return;
    }

    const ts = nowIso();
    const resolvedHashtags = normalizeAndDeduplicateHashtags(parsed.data.hashtags).normalizedString;
    const resolvedTitle =
      (parsed.data.title || '').trim() ||
      deriveInternalTitle(parsed.data.universalCaption, resolvedHashtags, post.title);

    db.prepare(
      `UPDATE posts SET title = ?, universal_caption = ?, hashtags = ?, tags = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`
    ).run(
      resolvedTitle,
      parsed.data.universalCaption,
      resolvedHashtags,
      parsed.data.tags !== undefined ? parsed.data.tags : post.tags || '',
      ts,
      post.id,
      wsId
    );

    if (parsed.data.privacyStatus) {
      db.prepare(`UPDATE post_targets SET privacy_status = ? WHERE post_id = ?`).run(parsed.data.privacyStatus, post.id);
    }
    if (parsed.data.platformCaptions) {
      for (const [platform, caption] of Object.entries(parsed.data.platformCaptions)) {
        db.prepare(`UPDATE post_targets SET custom_caption = ? WHERE post_id = ? AND platform = ?`).run(
          caption || null,
          post.id,
          platform
        );
      }
    }

    try {
      await syncAfterWriteStrict(wsId);
      res.json({ ok: true });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyinkronkan metadata konten ke Supabase.');
    }
  });

  router.post('/posts/:id/publish', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const post = db
      .prepare(
        `SELECT p.id, p.media_asset_id, ma.deleted_at, ma.status AS media_status
         FROM posts p JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE p.id = ? AND p.workspace_id = ?`
      )
      .get(req.params.id, wsId) as
      | { id: string; media_asset_id: string; deleted_at: string | null; media_status: string }
      | undefined;

    if (!post) {
      res.status(404).json({ error: 'Konten tidak ditemukan.' });
      return;
    }
    if (post.deleted_at || post.media_status === 'pending_upload') {
      res.status(400).json({ error: 'File video media tidak tersedia atau sudah dihapus dari penyimpanan.' });
      return;
    }

    await syncAuthoritativeOAuthStateFromSupabase(wsId).catch(() => undefined);

    const targets = db
      .prepare(
        `SELECT pt.platform, sa.connection_status, sa.metadata_json, sa.display_name
         FROM post_targets pt
         JOIN social_accounts sa ON sa.id = pt.social_account_id
         WHERE pt.post_id = ?`
      )
      .all(post.id) as Array<{ platform: string; connection_status: string; metadata_json: string; display_name: string }>;

    for (const t of targets) {
      const cfg = db
        .prepare(`SELECT is_enabled, status, config_metadata_json FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
        .get(wsId, t.platform) as { is_enabled: number; status: string; config_metadata_json: string } | undefined;
      const effCfgStatus = cfg ? resolveEffectiveIntegrationStatus(cfg.status, cfg.config_metadata_json) : 'Not Configured';
      if (!cfg || effCfgStatus === 'Not Configured' || !cfg.is_enabled) {
        res.status(400).json({
          error: `Integrasi platform ${t.platform} belum dikonfigurasi atau dinonaktifkan.`,
        });
        return;
      }
      const eligibility = isAccountQueueEligible(t.connection_status, t.metadata_json);
      if (!eligibility.eligible) {
        res.status(400).json({
          error: `Akun ${t.display_name} (${t.platform}) berstatus ${eligibility.effectiveStatus}. Hubungkan ulang atau perbaiki izin akun terlebih dahulu.`,
        });
        return;
      }
    }

    const ts = nowIso();
    const upd = db
      .prepare(
        `UPDATE publish_jobs
         SET status = 'Queued',
             processing_stage = 'Queued',
             scheduled_for = ?,
             next_retry_at = NULL,
             next_check_at = NULL,
             locked_at = NULL,
             locked_by = NULL,
             worker_lock_expires_at = NULL,
             completed_at = NULL,
             error_code = NULL,
             error_message = NULL,
             updated_at = ?
         WHERE post_id = ? AND workspace_id = ? AND status IN ('Draft', 'Scheduled', 'Retry Scheduled', 'Failed', 'Action Required')`
      )
      .run(ts, ts, post.id, wsId);

    if (upd.changes === 0) {
      res.status(400).json({ error: 'Tidak ada target publikasi yang dapat dijalankan sekarang.' });
      return;
    }

    db.prepare(`UPDATE posts SET schedule_mode = 'now', scheduled_at = NULL, updated_at = ? WHERE id = ?`).run(ts, post.id);
    try {
      await syncAfterWriteStrict(wsId);
      if (!IS_SERVERLESS) {
        void processPendingQueue('ui-content-publish-now', 5, 'ui-publish');
      }
      res.status(202).json({ ok: true, accepted: true, queuedJobs: upd.changes });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyinkronkan antrean publikasi ke Supabase.');
    }
  });

  router.post('/posts/:id/reschedule', async (req: AuthedRequest, res) => {
    const schema = z.object({ scheduledAt: z.string().min(1) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Tanggal jadwal wajib diisi.' });
      return;
    }
    const dt = new Date(parsed.data.scheduledAt);
    if (Number.isNaN(dt.getTime())) {
      res.status(400).json({ error: 'Format tanggal jadwal tidak valid.' });
      return;
    }

    const wsId = req.session!.workspaceId;
    const post = db
      .prepare(
        `SELECT p.id, p.title, ma.deleted_at
         FROM posts p JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE p.id = ? AND p.workspace_id = ?`
      )
      .get(req.params.id, wsId) as { id: string; title: string; deleted_at: string | null } | undefined;

    if (!post) {
      res.status(404).json({ error: 'Konten tidak ditemukan.' });
      return;
    }
    if (post.deleted_at) {
      res.status(400).json({ error: 'File media sudah dihapus dari penyimpanan.' });
      return;
    }

    const busy = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM publish_jobs
           WHERE post_id = ? AND workspace_id = ? AND status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')`
        )
        .get(post.id, wsId) as { cnt: number }
    ).cnt;
    if (busy > 0) {
      res.status(409).json({ error: 'Konten sedang diproses dan tidak dapat dijadwalkan ulang.' });
      return;
    }

    const iso = dt.toISOString();
    const ts = nowIso();
    const upd = db
      .prepare(
        `UPDATE publish_jobs
         SET status = 'Scheduled', processing_stage = 'Scheduled', scheduled_for = ?, next_retry_at = NULL, next_check_at = NULL,
             locked_at = NULL, locked_by = NULL, worker_lock_expires_at = NULL,
             error_code = NULL, error_message = NULL, updated_at = ?
         WHERE post_id = ? AND workspace_id = ? AND status IN ('Draft', 'Queued', 'Scheduled', 'Retry Scheduled', 'Failed', 'Action Required')`
      )
      .run(iso, ts, post.id, wsId);

    if (upd.changes === 0) {
      res.status(400).json({ error: 'Semua target konten ini sudah dipublikasikan atau dibatalkan.' });
      return;
    }

    db.prepare(`UPDATE posts SET schedule_mode = 'scheduled', scheduled_at = ?, updated_at = ? WHERE id = ?`).run(
      iso,
      ts,
      post.id
    );
    try {
      await syncAfterWriteStrict(wsId);
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyinkronkan penjadwalan ulang ke Supabase.');
      return;
    }
    await dispatchWebhookEvent(wsId, 'scheduled.created', {
      post_id: post.id,
      title: post.title,
      scheduled_for: iso,
    });
    const reschedTargets = db
      .prepare(
        `SELECT pt.platform, sa.display_name AS account_name
         FROM post_targets pt
         JOIN social_accounts sa ON sa.id = pt.social_account_id
         WHERE pt.post_id = ?`
      )
      .all(post.id) as Array<{ platform: string; account_name: string }>;
    await notifyTelegramPublishingScheduled(wsId, {
      postId: post.id,
      title: post.title,
      scheduledFor: iso,
      targets: reschedTargets.map((t) => ({ platform: t.platform, accountName: t.account_name })),
    }).catch(() => {});
    res.json({ ok: true, scheduledAt: iso });
  });

  router.delete('/posts/:id', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const post = db
      .prepare(`SELECT id, media_asset_id FROM posts WHERE id = ? AND workspace_id = ?`)
      .get(req.params.id, wsId) as { id: string; media_asset_id: string } | undefined;

    if (!post) {
      res.status(404).json({ error: 'Konten tidak ditemukan.' });
      return;
    }

    const activeJobs = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM publish_jobs
           WHERE post_id = ? AND workspace_id = ? AND status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')`
        )
        .get(post.id, wsId) as { cnt: number }
    ).cnt;

    if (activeJobs > 0) {
      res.status(409).json({ error: 'Konten sedang dalam proses publikasi aktif dan tidak dapat dihapus.' });
      return;
    }

    try {
      db.prepare(`DELETE FROM posts WHERE id = ? AND workspace_id = ?`).run(post.id, wsId);
      await deleteRemoteRecordStrict('posts', 'id', post.id, { column: 'workspace_id', value: wsId });

      const remainingRefs = (
        db.prepare(`SELECT COUNT(*) AS cnt FROM posts WHERE media_asset_id = ?`).get(post.media_asset_id) as {
          cnt: number;
        }
      ).cnt;

      let mediaDeleted = false;
      if (remainingRefs === 0) {
        mediaDeleted = await deleteMediaAssetSafely(post.media_asset_id);
      }

      await syncAfterWriteStrict(wsId);
      res.json({ ok: true, mediaDeleted });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menghapus konten di Supabase.');
    }
  });

  // =========================================================================
  // QUEUE, DIAGNOSTICS & HISTORY
  // =========================================================================
  router.get('/queue', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    if (IS_SERVERLESS) {
      await refreshPublishJobsFromSupabase(wsId).catch(() => undefined);
    }
    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : 'all';
    const accountGroupId = typeof req.query.accountGroupId === 'string' ? req.query.accountGroupId : 'all';
    const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : 'all';
    const platform = typeof req.query.platform === 'string' ? req.query.platform : 'all';

    const whereParts: string[] = ['j.workspace_id = ?'];
    const params: Array<string | number | null> = [wsId];

    if (agentId === 'manual') {
      whereParts.push(`p.source_type = 'manual' AND COALESCE(j.agent_id, p.agent_id) IS NULL`);
    } else if (agentId === 'legacy_muse') {
      whereParts.push(`p.source_type IN ('muse_agent', 'remote_url', 'ai_agent') AND COALESCE(j.agent_id, p.agent_id) IS NULL`);
    } else if (agentId && agentId !== 'all') {
      whereParts.push(`COALESCE(j.agent_id, p.agent_id) = ?`);
      params.push(agentId);
    }

    if (accountId && accountId !== 'all') {
      whereParts.push(`j.social_account_id = ?`);
      params.push(accountId);
    }

    if (platform && platform !== 'all') {
      whereParts.push(`j.platform = ?`);
      params.push(platform);
    }

    if (accountGroupId && accountGroupId !== 'all') {
      whereParts.push(`EXISTS (SELECT 1 FROM account_group_members gm WHERE gm.group_id = ? AND gm.social_account_id = j.social_account_id)`);
      params.push(accountGroupId);
    }

    const sinceIso = parseSinceParam(req.query);
    if (sinceIso) {
      whereParts.push('COALESCE(j.updated_at, j.created_at) > ?');
      params.push(sinceIso);
    }

    const pagination = parsePaginationParams(req.query, 30, 150);
    const totalQueueRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         WHERE ${whereParts.join(' AND ')}`
      )
      .get(...params) as { cnt: number };

    const jobs = db
      .prepare(
        `SELECT j.id, j.workspace_id, j.post_id, j.post_target_id, j.media_asset_id, j.social_account_id,
                j.platform, j.status, j.processing_stage, j.progress_pct,
                j.scheduled_for, j.started_at, j.completed_at, j.next_retry_at,
                j.retry_count, j.max_retries, j.external_container_id, j.external_container_status,
                j.platform_post_id, j.published_url, j.duration_ms,
                j.error_code, j.error_message, j.locked_at, j.locked_by,
                j.created_at, j.updated_at,
                p.title, p.universal_caption, p.hashtags, p.source_type,
                COALESCE(j.agent_id, p.agent_id) AS resolved_agent_id,
                ag.name AS agent_name,
                sa.display_name AS account_name, sa.username AS account_username,
                ma.original_filename, ma.file_size_bytes
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         JOIN media_assets ma ON ma.id = j.media_asset_id
         LEFT JOIN ai_agents ag ON ag.id = COALESCE(j.agent_id, p.agent_id)
         WHERE ${whereParts.join(' AND ')}
         ORDER BY ${sinceIso ? 'COALESCE(j.updated_at, j.created_at) ASC' : 'j.created_at DESC'}
         LIMIT ? OFFSET ?`
      )
      .all(...params, pagination.limit, pagination.offset) as Array<Record<string, unknown>>;
    const normalizedJobs = jobs.map((r) => ({
      ...r,
      universal_caption: truncatePreview(r.universal_caption, 160),
      agent_id: (r.resolved_agent_id as string) ?? null,
    }));
    const syncCursor = normalizedJobs.reduce<string | null>((max, j) => {
      const updatedAt = (j as Record<string, unknown>).updated_at;
      const ts = typeof updatedAt === 'string' ? updatedAt : null;
      return ts && (!max || ts > max) ? ts : max;
    }, sinceIso);
    const diagnostics = await getQueueDiagnostics(wsId, { skipRefresh: true }).catch(() => null);
    setCacheDiagnosticsHeaders(res, {
      cacheKey: `refresh_publish_jobs:${wsId}:120`,
      limit: pagination.limit,
      count: normalizedJobs.length,
      since: sinceIso,
    });
    sendJsonWithEtag(
      req,
      res,
      {
        jobs: normalizedJobs,
        pagination: buildPaginationMeta(Number(totalQueueRow?.cnt || 0), pagination),
        diagnostics,
        syncCursor,
      },
      10
    );
  });

  router.get('/queue/diagnostics', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const diagnostics = await getQueueDiagnostics(wsId);
    res.json({ ok: true, diagnostics });
  });

  router.post('/queue/:id/retry', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const verification = await verifyAndPrepareJobForSafeRetry(wsId, req.params.id);
    if (!verification.ok || !verification.job) {
      res.status(verification.httpStatus).json({
        error: verification.error || 'Job tidak dapat diulang saat ini.',
        errorCode: verification.errorCode,
      });
      return;
    }

    const existing = verification.job;
    const ts = nowIso();
    const keepContainer = existing.publish_submitted_at ? 1 : 0;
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
    ).run(ts, ts, ts, keepContainer, keepContainer, keepContainer, keepContainer, ts, existing.id, wsId);

    try {
      await syncPublishJobRowAuthoritative(existing.id);
      if (!IS_SERVERLESS) {
        void processPendingQueue('ui-retry', 5, 'ui-retry');
      }
      res.status(202).json({
        ok: true,
        accepted: true,
        status: 'Queued',
        recoveredFromSupabase: Boolean(verification.recoveredFromSupabase),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyinkronkan status antrean ke Supabase.');
    }
  });

  router.post('/queue/:id/cancel', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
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
      .run(ts, req.params.id, wsId);

    if (result.changes === 0) {
      res.status(404).json({ error: 'Job tidak ditemukan atau sudah diproses.' });
      return;
    }
    try {
      await syncPublishJobRowAuthoritative(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyinkronkan pembatalan antrean ke Supabase.');
    }
  });

  router.post('/queue/:id/reschedule', async (req: AuthedRequest, res) => {
    const schema = z.object({ scheduledFor: z.string().min(1) });
    const parsed = schema.safeParse(req.body);
    const normalized = parsed.success ? normalizeUtcIso(parsed.data.scheduledFor) : null;
    if (!parsed.success || !normalized) {
      res.status(400).json({ error: 'Format tanggal jadwal tidak valid.' });
      return;
    }
    const wsId = req.session!.workspaceId;
    const ts = nowIso();
    const result = db
      .prepare(
        `UPDATE publish_jobs
         SET status = 'Scheduled',
             processing_stage = 'Scheduled',
             scheduled_for = ?,
             next_retry_at = NULL,
             next_check_at = NULL,
             locked_at = NULL,
             locked_by = NULL,
             worker_lock_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND workspace_id = ? AND status IN ('Draft', 'Queued', 'Scheduled', 'Retry Scheduled', 'Failed')`
      )
      .run(normalized, ts, req.params.id, wsId);

    if (result.changes === 0) {
      res.status(404).json({ error: 'Job tidak ditemukan atau tidak dapat dijadwalkan ulang.' });
      return;
    }
    try {
      await syncPublishJobRowAuthoritative(req.params.id);
      res.json({ ok: true, scheduledFor: normalized });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyinkronkan penjadwalan antrean ke Supabase.');
    }
  });

  router.post('/queue/bulk', async (req: AuthedRequest, res) => {
    const schema = z.object({
      jobIds: z.array(z.string().uuid()).min(1).max(100),
      action: z.enum(['retry', 'cancel']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Permintaan aksi massal tidak valid.' });
      return;
    }
    const wsId = req.session!.workspaceId;
    const ts = nowIso();
    const placeholders = parsed.data.jobIds.map(() => '?').join(',');

    if (parsed.data.action === 'retry') {
      const r = db
        .prepare(
          `UPDATE publish_jobs
           SET status = 'Queued',
               processing_stage = 'Queued',
               retry_count = 0,
               scheduled_for = CASE WHEN scheduled_for > ? THEN ? ELSE scheduled_for END,
               next_retry_at = ?,
               next_check_at = NULL,
               external_container_id = CASE WHEN publish_submitted_at IS NOT NULL THEN external_container_id ELSE NULL END,
               external_container_status = CASE WHEN publish_submitted_at IS NOT NULL THEN external_container_status ELSE NULL END,
               processing_started_at = CASE WHEN publish_submitted_at IS NOT NULL THEN processing_started_at ELSE NULL END,
               processing_attempts = CASE WHEN publish_submitted_at IS NOT NULL THEN processing_attempts ELSE 0 END,
               locked_at = NULL,
               locked_by = NULL,
               worker_lock_expires_at = NULL,
               completed_at = NULL,
               error_code = NULL,
               error_message = NULL,
               updated_at = ?
           WHERE workspace_id = ? AND id IN (${placeholders}) AND status IN ('Failed', 'Action Required', 'Retry Scheduled', 'Draft')`
        )
        .run(ts, ts, ts, ts, wsId, ...parsed.data.jobIds);
      try {
        await Promise.all(parsed.data.jobIds.map((id) => syncPublishJobRowAuthoritative(id)));
        if (!IS_SERVERLESS) {
          void processPendingQueue('ui-bulk-retry', 10, 'ui-bulk-retry');
        }
        res.status(202).json({ ok: true, accepted: true, updated: r.changes });
      } catch (err) {
        sendRouteError(res, err, 'Gagal menyinkronkan aksi massal ke Supabase.');
      }
      return;
    }

    const r = db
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
         WHERE workspace_id = ? AND id IN (${placeholders}) AND status IN ('Draft', 'Queued', 'Scheduled', 'Retry Scheduled')`
      )
      .run(ts, wsId, ...parsed.data.jobIds);
    try {
      await Promise.all(parsed.data.jobIds.map((id) => syncPublishJobRowAuthoritative(id)));
      res.json({ ok: true, updated: r.changes });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyinkronkan pembatalan massal ke Supabase.');
    }
  });

  router.post('/queue/run-now', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const caller = db
      .prepare(`SELECT id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at FROM profiles WHERE id = ?`)
      .get(req.session!.userId) as ProfileRecord | undefined;
    if (!isAuthorizedSuperAdminProfile(caller)) {
      res.status(403).json({ error: 'Hanya Super Admin yang dapat menjalankan worker antrean secara manual.' });
      return;
    }

    const parsedBatch = Number((req.body as { batchSize?: unknown } | undefined)?.batchSize);
    const batchSize =
      Number.isFinite(parsedBatch) && parsedBatch >= 1
        ? Math.min(20, Math.floor(parsedBatch))
        : DEFAULT_WORKER_BATCH_SIZE;

    try {
      const workerId = `manual-super-admin-${newId().slice(0, 8)}`;
      const summary = await processPendingQueue(workerId, batchSize, 'manual-ui');
      const diagnostics = await getQueueDiagnostics(wsId, { skipRefresh: false }).catch(() => null);
      res.json({ ok: true, summary, diagnostics });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memproses atau menyinkronkan antrean publikasi.');
    }
  });

  router.get('/history', (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : 'all';
    const accountGroupId = typeof req.query.accountGroupId === 'string' ? req.query.accountGroupId : 'all';
    const accountId = typeof req.query.accountId === 'string' ? req.query.accountId : 'all';
    const platform = typeof req.query.platform === 'string' ? req.query.platform : 'all';

    const whereParts: string[] = [
      'j.workspace_id = ?',
      `j.status IN ('Published', 'Failed', 'Cancelled', 'Action Required')`,
    ];
    const params: Array<string | number | null> = [wsId];

    if (agentId === 'manual') {
      whereParts.push(`p.source_type = 'manual' AND COALESCE(j.agent_id, p.agent_id) IS NULL`);
    } else if (agentId === 'legacy_muse') {
      whereParts.push(`p.source_type IN ('muse_agent', 'remote_url', 'ai_agent') AND COALESCE(j.agent_id, p.agent_id) IS NULL`);
    } else if (agentId && agentId !== 'all') {
      whereParts.push(`COALESCE(j.agent_id, p.agent_id) = ?`);
      params.push(agentId);
    }

    if (accountId && accountId !== 'all') {
      whereParts.push(`j.social_account_id = ?`);
      params.push(accountId);
    }

    if (platform && platform !== 'all') {
      whereParts.push(`j.platform = ?`);
      params.push(platform);
    }

    if (accountGroupId && accountGroupId !== 'all') {
      whereParts.push(`EXISTS (SELECT 1 FROM account_group_members gm WHERE gm.group_id = ? AND gm.social_account_id = j.social_account_id)`);
      params.push(accountGroupId);
    }

    const pagination = parsePaginationParams(req.query, 30, 150);
    const totalHistoryRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         WHERE ${whereParts.join(' AND ')}`
      )
      .get(...params) as { cnt: number };

    const rawRows = db
      .prepare(
        `SELECT j.id, j.post_id, j.social_account_id, p.title, p.universal_caption, p.hashtags, p.source_type,
                COALESCE(j.agent_id, p.agent_id) AS agent_id, ag.name AS agent_name,
                j.platform, sa.display_name AS account_name, sa.username AS account_username,
                j.status, j.published_url,
                j.platform_post_id, j.duration_ms, j.error_code, j.error_message,
                j.completed_at, j.created_at
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         JOIN social_accounts sa ON sa.id = j.social_account_id
         LEFT JOIN ai_agents ag ON ag.id = COALESCE(j.agent_id, p.agent_id)
         WHERE ${whereParts.join(' AND ')}
         ORDER BY COALESCE(j.completed_at, j.updated_at) DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params, pagination.limit, pagination.offset) as Array<Record<string, unknown>>;
    const rows = rawRows.map((r) => ({
      ...r,
      universal_caption: truncatePreview(r.universal_caption, 160),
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
        pagination: buildPaginationMeta(Number(totalHistoryRow?.cnt || 0), pagination),
      },
      15
    );
  });

  // =========================================================================
  // SOCIAL ACCOUNTS & GROUPS (MULTI-ACCOUNT PER PLATFORM)
  // =========================================================================
  router.get('/accounts', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const includeArchivedGroups = req.query.includeArchivedGroups === '1' || req.query.includeArchivedGroups === 'true';
    try {
      await Promise.all([
        syncAuthoritativeOAuthStateFromSupabase(wsId),
        refreshAccountGroupsFromSupabase(wsId),
        refreshAgentsFromSupabase(wsId),
      ]);
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat akun media sosial dari Supabase.');
      return;
    }

    const rawAccounts = db
      .prepare(
        `SELECT id, platform, platform_account_id, username, display_name, profile_picture_url,
                connection_status, is_default, token_expires_at, last_synced_at, last_error, archived_at, metadata_json, created_at
         FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL ORDER BY platform ASC, created_at DESC`
      )
      .all(wsId) as Array<Record<string, unknown>>;

    const groups = db
      .prepare(
        `SELECT id, workspace_id, name, description, is_default, archived_at, created_at, updated_at
         FROM account_groups
         WHERE workspace_id = ? ${includeArchivedGroups ? '' : 'AND archived_at IS NULL'}
         ORDER BY archived_at IS NOT NULL ASC, is_default DESC, name ASC`
      )
      .all(wsId) as Array<{
      id: string;
      workspace_id: string;
      name: string;
      description: string | null;
      is_default: number;
      archived_at: string | null;
      created_at: string;
      updated_at: string;
    }>;

    const allAgents = db
      .prepare(
        `SELECT id, name, slug, agent_type, is_enabled, allowed_group_ids_json, allowed_account_ids_json
         FROM ai_agents WHERE workspace_id = ? AND archived_at IS NULL`
      )
      .all(wsId) as Array<{
      id: string;
      name: string;
      slug: string;
      agent_type: string;
      is_enabled: number;
      allowed_group_ids_json: string;
      allowed_account_ids_json: string;
    }>;

    const parsedAgents = allAgents.map((ag) => {
      let gIds: string[] = [];
      let aIds: string[] = [];
      try { gIds = JSON.parse(ag.allowed_group_ids_json || '[]') as string[]; } catch { gIds = []; }
      try { aIds = JSON.parse(ag.allowed_account_ids_json || '[]') as string[]; } catch { aIds = []; }
      return { ...ag, allowedGroupIds: gIds, allowedAccountIds: aIds };
    });

    const memberships = db
      .prepare(
        `SELECT m.group_id, m.social_account_id, g.name AS group_name
         FROM account_group_members m
         JOIN account_groups g ON g.id = m.group_id
         WHERE g.workspace_id = ? AND g.archived_at IS NULL`
      )
      .all(wsId) as Array<{ group_id: string; social_account_id: string; group_name: string }>;

    const groupsByAccount = new Map<string, Array<{ id: string; name: string }>>();
    const membersByGroup = new Map<string, string[]>();
    for (const m of memberships) {
      const gList = groupsByAccount.get(m.social_account_id) || [];
      gList.push({ id: m.group_id, name: m.group_name });
      groupsByAccount.set(m.social_account_id, gList);

      const mList = membersByGroup.get(m.group_id) || [];
      mList.push(m.social_account_id);
      membersByGroup.set(m.group_id, mList);
    }

    const jobCountsRows = db
      .prepare(
        `SELECT social_account_id,
                SUM(CASE WHEN status IN ('Queued', 'Uploading', 'Creating Container', 'Processing', 'Ready to Publish', 'Publishing', 'Retry Scheduled') THEN 1 ELSE 0 END) AS active_cnt,
                SUM(CASE WHEN status = 'Scheduled' THEN 1 ELSE 0 END) AS scheduled_cnt,
                SUM(CASE WHEN status = 'Published' THEN 1 ELSE 0 END) AS published_cnt
         FROM publish_jobs
         WHERE workspace_id = ?
         GROUP BY social_account_id`
      )
      .all(wsId) as Array<{
      social_account_id: string;
      active_cnt: number | null;
      scheduled_cnt: number | null;
      published_cnt: number | null;
    }>;
    const jobCountsMap = new Map(jobCountsRows.map((r) => [r.social_account_id, r]));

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

    const accounts = rawAccounts.map((a) => {
      const accId = String(a.id);
      const accGroups = groupsByAccount.get(accId) || [];
      const accGroupIdSet = new Set(accGroups.map((g) => g.id));
      const directAgents = parsedAgents.filter((ag) => ag.allowedAccountIds.includes(accId));
      const effectiveAgents = parsedAgents.filter(
        (ag) => ag.allowedAccountIds.includes(accId) || ag.allowedGroupIds.some((gid) => accGroupIdSet.has(gid))
      );
      const jc = jobCountsMap.get(accId);
      const cred = credMap.get(accId);
      const tokenHealth = evaluateAccountTokenHealth({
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
        id: accId,
        platform: a.platform,
        platform_account_id: a.platform_account_id,
        username: a.username,
        display_name: a.display_name,
        profile_picture_url: a.profile_picture_url,
        connection_status: tokenHealth.effectiveStatus,
        token_health: tokenHealth,
        is_default: a.is_default,
        token_expires_at: a.token_expires_at,
        last_synced_at: a.last_synced_at,
        last_error: a.last_error,
        created_at: a.created_at,
        groupIds: accGroups.map((g) => g.id),
        groupNames: accGroups.map((g) => g.name),
        directAgentIds: directAgents.map((ag) => ag.id),
        agentIds: effectiveAgents.map((ag) => ag.id),
        agentNames: effectiveAgents.map((ag) => ag.name),
        activeJobsCount: Number(jc?.active_cnt ?? 0),
        scheduledJobsCount: Number(jc?.scheduled_cnt ?? 0),
        publishedCount: Number(jc?.published_cnt ?? 0),
      };
    });

    const activeAccountMap = new Map(accounts.map((a) => [a.id, a]));
    const groupsWithMembers = groups.map((g) => {
      const rawMemberIds = (
        db
          .prepare(`SELECT social_account_id FROM account_group_members WHERE group_id = ?`)
          .all(g.id) as Array<{ social_account_id: string }>
      ).map((m) => m.social_account_id);
      const activeMemberIds = rawMemberIds.filter((id) => activeAccountMap.has(id));
      const associatedAgents = parsedAgents
        .filter((ag) => ag.allowedGroupIds.includes(g.id))
        .map((ag) => ({ id: ag.id, name: ag.name, is_enabled: Boolean(ag.is_enabled) }));
      return {
        ...g,
        memberIds: activeMemberIds,
        connectedAccountCount: activeMemberIds.filter((id) => {
          const acc = activeAccountMap.get(id);
          if (!acc) return false;
          return (
            acc.token_health.state === 'connected_valid' ||
            acc.token_health.state === 'expired_refreshable' ||
            acc.token_health.state === 'policy_restricted'
          );
        }).length,
        associatedAgents,
      };
    });

    res.json({
      accounts,
      groups: groupsWithMembers,
      oauthReady: Boolean(getTrustedProductionUrl(wsId)),
      productionUrl: getTrustedProductionUrl(wsId),
    });
  });

  router.put('/accounts/:id/assignments', async (req: AuthedRequest, res) => {
    const schema = z.object({
      groupIds: z.array(z.string().uuid()).optional(),
      directAgentIds: z.array(z.string().uuid()).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Daftar Account Group atau AI Agent tidak valid.' });
      return;
    }

    const wsId = req.session!.workspaceId;
    const accountId = req.params.id;
    const acc = db
      .prepare(`SELECT id FROM social_accounts WHERE id = ? AND workspace_id = ? AND archived_at IS NULL`)
      .get(accountId, wsId) as { id: string } | undefined;
    if (!acc) {
      res.status(404).json({ error: 'Akun media sosial tidak ditemukan.' });
      return;
    }

    const ts = nowIso();
    if (parsed.data.groupIds !== undefined) {
      const uniqueGroups = Array.from(new Set(parsed.data.groupIds));
      if (uniqueGroups.length > 0) {
        const valid = db
          .prepare(
            `SELECT id FROM account_groups WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${uniqueGroups
              .map(() => '?')
              .join(',')})`
          )
          .all(wsId, ...uniqueGroups) as Array<{ id: string }>;
        if (valid.length !== uniqueGroups.length) {
          res.status(400).json({ error: 'Salah satu Account Group tidak valid.' });
          return;
        }
      }
      db.prepare(`DELETE FROM account_group_members WHERE social_account_id = ?`).run(accountId);
      for (const gid of uniqueGroups) {
        db.prepare(
          `INSERT OR IGNORE INTO account_group_members (id, group_id, social_account_id, created_at)
           VALUES (?, ?, ?, ?)`
        ).run(newId(), gid, accountId, ts);
      }
    }

    if (parsed.data.directAgentIds !== undefined) {
      const desiredSet = new Set(parsed.data.directAgentIds);
      const workspaceAgents = db
        .prepare(`SELECT id, allowed_account_ids_json FROM ai_agents WHERE workspace_id = ? AND archived_at IS NULL`)
        .all(wsId) as Array<{ id: string; allowed_account_ids_json: string }>;
      for (const ag of workspaceAgents) {
        let currentIds: string[] = [];
        try { currentIds = JSON.parse(ag.allowed_account_ids_json || '[]') as string[]; } catch { currentIds = []; }
        const hasNow = currentIds.includes(accountId);
        const shouldHave = desiredSet.has(ag.id);
        if (hasNow !== shouldHave) {
          const nextIds = shouldHave
            ? Array.from(new Set([...currentIds, accountId]))
            : currentIds.filter((id) => id !== accountId);
          await updateWorkspaceAgent({
            workspaceId: wsId,
            agentId: ag.id,
            allowedAccountIds: nextIds,
          });
        }
      }
    }

    try {
      await syncAfterWriteStrict(wsId);
      res.json({ ok: true });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan penugasan grup dan agen untuk akun ini.');
    }
  });

  router.post('/accounts/:id/test', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    try {
      await syncAuthoritativeOAuthStateFromSupabase(wsId);
      const acc = db
        .prepare(`SELECT id FROM social_accounts WHERE id = ? AND workspace_id = ?`)
        .get(req.params.id, wsId) as { id: string } | undefined;
      if (!acc) {
        res.status(404).json({ error: 'Akun media sosial tidak ditemukan.' });
        return;
      }
      const result = await validateAccountConnection(acc.id);
      res.json(result);
    } catch (err) {
      sendRouteError(res, err, 'Gagal memverifikasi koneksi akun media sosial.');
    }
  });

  router.post('/accounts/:id/default', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    await syncAuthoritativeOAuthStateFromSupabase(wsId).catch(() => undefined);
    const acc = db
      .prepare(`SELECT id, is_default FROM social_accounts WHERE id = ? AND workspace_id = ?`)
      .get(req.params.id, wsId) as { id: string; is_default: number } | undefined;
    if (!acc) {
      res.status(404).json({ error: 'Akun tidak ditemukan.' });
      return;
    }
    db.prepare(`UPDATE social_accounts SET is_default = ?, updated_at = ? WHERE id = ?`).run(
      acc.is_default ? 0 : 1,
      nowIso(),
      acc.id
    );
    try {
      await syncAfterWriteStrict(wsId);
      res.json({ ok: true });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memperbarui status akun default di Supabase.');
    }
  });

  router.delete('/accounts/:id', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    await syncAuthoritativeOAuthStateFromSupabase(wsId).catch(() => undefined);

    try {
      const result = await softDisconnectSocialAccountAuthoritative(wsId, req.params.id);
      if (result.notFound) {
        res.status(404).json({ error: 'Akun tidak ditemukan.' });
        return;
      }

      await dispatchWebhookEvent(wsId, 'account.disconnected', {
        account_id: req.params.id,
        platform: result.platform,
        display_name: result.displayName,
      });

      res.json({
        ok: true,
        historyPreserved: true,
        activeJobsWarningCount: result.activeJobsWarningCount,
        scheduledJobsWarningCount: result.scheduledJobsWarningCount,
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memutus koneksi akun sosial di Supabase.');
    }
  });

  router.post('/account-groups', async (req: AuthedRequest, res) => {
    const schema = z.object({
      name: z.string().trim().min(1, 'Nama grup wajib diisi.').max(80),
      description: z.string().max(240).optional().default(''),
      accountIds: z.array(z.string().uuid()).default([]),
      isDefault: z.boolean().optional().default(false),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Nama grup tidak valid.' });
      return;
    }
    const wsId = req.session!.workspaceId;
    const cleanName = parsed.data.name.trim();
    const dup = db
      .prepare(`SELECT id FROM account_groups WHERE workspace_id = ? AND LOWER(name) = LOWER(?)`)
      .get(wsId, cleanName);
    if (dup) {
      res.status(409).json({ error: `Account Group dengan nama "${cleanName}" sudah ada.` });
      return;
    }

    const uniqueAccountIds = Array.from(new Set(parsed.data.accountIds));
    if (uniqueAccountIds.length > 0) {
      const validAccs = db
        .prepare(
          `SELECT id FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${uniqueAccountIds
            .map(() => '?')
            .join(',')})`
        )
        .all(wsId, ...uniqueAccountIds) as Array<{ id: string }>;
      if (validAccs.length !== uniqueAccountIds.length) {
        res.status(400).json({ error: 'Salah satu akun yang dipilih tidak valid atau bukan milik workspace ini.' });
        return;
      }
    }

    const groupId = newId();
    const ts = nowIso();

    if (parsed.data.isDefault) {
      db.prepare(`UPDATE account_groups SET is_default = 0 WHERE workspace_id = ?`).run(wsId);
    }

    db.prepare(
      `INSERT INTO account_groups (id, workspace_id, name, description, is_default, archived_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(groupId, wsId, cleanName, parsed.data.description.trim(), parsed.data.isDefault ? 1 : 0, ts, ts);

    for (const accId of uniqueAccountIds) {
      db.prepare(
        `INSERT OR IGNORE INTO account_group_members (id, group_id, social_account_id, created_at)
         VALUES (?, ?, ?, ?)`
      ).run(newId(), groupId, accId, ts);
    }

    try {
      await syncAfterWriteStrict(wsId);
      res.status(201).json({ id: groupId });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan grup akun ke Supabase.');
    }
  });

  const handleUpdateAccountGroup = async (req: AuthedRequest, res: Response) => {
    const schema = z.object({
      name: z.string().trim().min(1).max(80).optional(),
      description: z.string().max(240).optional(),
      accountIds: z.array(z.string().uuid()).optional(),
      isDefault: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Data pembaruan Account Group tidak valid.' });
      return;
    }

    const wsId = req.session!.workspaceId;
    const groupId = req.params.id;
    const existing = db
      .prepare(`SELECT * FROM account_groups WHERE id = ? AND workspace_id = ?`)
      .get(groupId, wsId) as
      | { id: string; name: string; description: string | null; is_default: number; archived_at: string | null }
      | undefined;

    if (!existing) {
      res.status(404).json({ error: 'Account Group tidak ditemukan.' });
      return;
    }

    const nextName = parsed.data.name !== undefined ? parsed.data.name.trim() : existing.name;
    if (nextName.toLowerCase() !== existing.name.toLowerCase()) {
      const dup = db
        .prepare(`SELECT id FROM account_groups WHERE workspace_id = ? AND LOWER(name) = LOWER(?) AND id != ?`)
        .get(wsId, nextName, groupId);
      if (dup) {
        res.status(409).json({ error: `Account Group dengan nama "${nextName}" sudah ada.` });
        return;
      }
    }

    if (parsed.data.accountIds !== undefined) {
      const uniqueIds = Array.from(new Set(parsed.data.accountIds));
      if (uniqueIds.length > 0) {
        const validAccs = db
          .prepare(
            `SELECT id FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${uniqueIds
              .map(() => '?')
              .join(',')})`
          )
          .all(wsId, ...uniqueIds) as Array<{ id: string }>;
        if (validAccs.length !== uniqueIds.length) {
          res.status(400).json({ error: 'Salah satu akun media sosial tidak valid.' });
          return;
        }
      }
      db.prepare(`DELETE FROM account_group_members WHERE group_id = ?`).run(groupId);
      const tsNow = nowIso();
      for (const accId of uniqueIds) {
        db.prepare(
          `INSERT OR IGNORE INTO account_group_members (id, group_id, social_account_id, created_at)
           VALUES (?, ?, ?, ?)`
        ).run(newId(), groupId, accId, tsNow);
      }
    }

    const ts = nowIso();
    if (parsed.data.isDefault) {
      db.prepare(`UPDATE account_groups SET is_default = 0 WHERE workspace_id = ?`).run(wsId);
    }

    db.prepare(
      `UPDATE account_groups
       SET name = ?, description = ?, is_default = ?, updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(
      nextName,
      parsed.data.description !== undefined ? parsed.data.description.trim() : existing.description || '',
      parsed.data.isDefault !== undefined ? (parsed.data.isDefault ? 1 : 0) : existing.is_default,
      ts,
      groupId,
      wsId
    );

    try {
      await syncAfterWriteStrict(wsId);
      res.json({ ok: true, id: groupId });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memperbarui Account Group di Supabase.');
    }
  };

  router.put('/account-groups/:id', handleUpdateAccountGroup);
  router.patch('/account-groups/:id', handleUpdateAccountGroup);

  router.post('/account-groups/:id/archive', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const ts = nowIso();
    const result = db
      .prepare(`UPDATE account_groups SET archived_at = ?, is_default = 0, updated_at = ? WHERE id = ? AND workspace_id = ?`)
      .run(ts, ts, req.params.id, wsId);
    if (result.changes === 0) {
      res.status(404).json({ error: 'Account Group tidak ditemukan.' });
      return;
    }
    try {
      await syncAfterWriteStrict(wsId);
      res.json({ ok: true, archivedAt: ts });
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengarsipkan Account Group.');
    }
  });

  router.post('/account-groups/:id/restore', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const ts = nowIso();
    const result = db
      .prepare(`UPDATE account_groups SET archived_at = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?`)
      .run(ts, req.params.id, wsId);
    if (result.changes === 0) {
      res.status(404).json({ error: 'Account Group tidak ditemukan.' });
      return;
    }
    try {
      await syncAfterWriteStrict(wsId);
      res.json({ ok: true });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memulihkan Account Group.');
    }
  });

  router.delete('/account-groups/:id', async (req: AuthedRequest, res) => {
    try {
      db.prepare(`DELETE FROM account_groups WHERE id = ? AND workspace_id = ?`).run(
        req.params.id,
        req.session!.workspaceId
      );
      await deleteRemoteRecordStrict('account_groups', 'id', req.params.id, {
        column: 'workspace_id',
        value: req.session!.workspaceId,
      });
      await syncAfterWriteStrict(req.session!.workspaceId);
      res.json({ ok: true });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menghapus grup akun di Supabase.');
    }
  });

  // =========================================================================
  // DYNAMIC INTEGRATIONS (AES-256-GCM ENCRYPTED, NEVER EXPOSE SECRETS)
  // =========================================================================
  router.get('/integrations', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    try {
      await syncAuthoritativeOAuthStateFromSupabase(wsId);
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat konfigurasi integrasi dari Supabase.');
      return;
    }
    ensureDefaultIntegrationRows(wsId);
    const productionUrl = getTrustedProductionUrl(wsId);
    const oauthReady = Boolean(productionUrl);
    const previewOrigin = getPreviewOrigin(req);

    const rows = db
      .prepare(
        `SELECT id, platform, client_id_masked, client_secret_masked, is_enabled, status,
                scopes_json, config_metadata_json, last_tested_at, last_error, updated_at
         FROM integration_configs WHERE workspace_id = ?`
      )
      .all(wsId) as Array<{
      id: string;
      platform: PlatformType;
      client_id_masked: string | null;
      client_secret_masked: string | null;
      is_enabled: number;
      status: string;
      scopes_json: string;
      config_metadata_json: string;
      last_tested_at: string | null;
      last_error: string | null;
      updated_at: string;
    }>;

    const allAccs = db
      .prepare(`SELECT platform, connection_status, metadata_json FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL`)
      .all(wsId) as Array<{ platform: PlatformType; connection_status: string; metadata_json: string }>;

    const integrations = PLATFORMS.map((p) => {
      const row = rows.find((r) => r.platform === p);
      const guide = PLATFORM_GUIDES[p];
      const platformAccs = allAccs.filter((a) => a.platform === p);
      const connectedCount = platformAccs.filter(
        (a) => resolveEffectiveAccountStatus(a.connection_status, a.metadata_json) === 'Connected'
      ).length;
      const issueCount = platformAccs.length - connectedCount;

      return {
        platform: p,
        label: guide.label,
        apiName: guide.apiName,
        consoleUrl: guide.consoleUrl,
        clientIdLabel: guide.clientIdLabel,
        clientSecretLabel: guide.clientSecretLabel,
        requiredScopes: guide.requiredScopes,
        approvalNote: guide.approvalNote,
        setupSteps: guide.setupSteps,
        callbackUrl: productionUrl ? `${productionUrl}/api/oauth/callback/${p}` : null,
        hasCredentials: Boolean(row?.client_id_masked && row?.client_secret_masked),
        clientIdMasked: row?.client_id_masked || '',
        clientSecretMasked: row?.client_secret_masked || '',
        isEnabled: Boolean(row?.is_enabled),
        status: row ? resolveEffectiveIntegrationStatus(row.status, row.config_metadata_json) : 'Not Configured',
        connectedAccounts: connectedCount,
        issueAccounts: issueCount,
        totalAccounts: platformAccs.length,
        lastTestedAt: row?.last_tested_at || null,
        lastError: row?.last_error || null,
        updatedAt: row?.updated_at || null,
      };
    });

    res.json({ integrations, productionUrl, oauthReady, previewOrigin });
  });

  // =========================================================================
  // TELEGRAM BOT OUTGOING NOTIFICATIONS (SEPARATE FROM SOCIAL PLATFORMS)
  // =========================================================================
  const handleGetTelegram = async (req: AuthedRequest, res: Response) => {
    try {
      const state = await getTelegramIntegrationState(req.session!.workspaceId);
      res.json({
        config: state.config,
        logs: Array.isArray(state.logs) ? state.logs : [],
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat konfigurasi Telegram.');
    }
  };

  const handlePutTelegram = async (req: AuthedRequest, res: Response) => {
    const schema = z.object({
      botToken: z.string().max(200).optional(),
      chatId: z.string().max(120).optional(),
      isEnabled: z.boolean().optional(),
      notifications: z
        .object({
          video_received: z.boolean().optional(),
          publishing_scheduled: z.boolean().optional(),
          publishing_started: z.boolean().optional(),
          publishing_successful: z.boolean().optional(),
          publishing_failed: z.boolean().optional(),
          published_post_links: z.boolean().optional(),
          batch_summary: z.boolean().optional(),
        })
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Konfigurasi Telegram tidak valid.' });
      return;
    }

    try {
      const config = await saveTelegramConfig(req.session!.workspaceId, {
        botToken: parsed.data.botToken?.trim() || undefined,
        chatId: parsed.data.chatId,
        isEnabled: parsed.data.isEnabled,
        notifications: parsed.data.notifications,
      });
      res.json({ ok: true, config });
    } catch (err) {
      if (err instanceof TelegramValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      sendRouteError(res, err, 'Gagal menyimpan konfigurasi Telegram ke Supabase.');
    }
  };

  const handleTestTelegram = async (req: AuthedRequest, res: Response) => {
    try {
      const result = await testTelegramConnection(req.session!.workspaceId);
      const state = await getTelegramIntegrationState(req.session!.workspaceId);
      res.json({
        ...result,
        config: state.config,
        logs: Array.isArray(state.logs) ? state.logs : [],
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menguji koneksi Bot Telegram.');
    }
  };

  const handleSendTelegramTestMessage = async (req: AuthedRequest, res: Response) => {
    try {
      const result = await sendTelegramTestMessage(req.session!.workspaceId);
      const state = await getTelegramIntegrationState(req.session!.workspaceId);
      res.json({
        ...result,
        config: state.config,
        logs: Array.isArray(state.logs) ? state.logs : [],
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengirim pesan uji Bot Telegram.');
    }
  };

  const handleDeleteTelegram = async (req: AuthedRequest, res: Response) => {
    try {
      await deleteTelegramConfig(req.session!.workspaceId);
      const state = await getTelegramIntegrationState(req.session!.workspaceId);
      res.json({
        ok: true,
        config: state.config,
        logs: Array.isArray(state.logs) ? state.logs : [],
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menghapus konfigurasi Telegram.');
    }
  };

  // Dedicated Telegram endpoints (completely separate from /integrations/:platform)
  router.get('/telegram', handleGetTelegram);
  router.put('/telegram', handlePutTelegram);
  router.post('/telegram/test', handleTestTelegram);
  router.post('/telegram/test-message', handleSendTelegramTestMessage);
  router.delete('/telegram', handleDeleteTelegram);

  // Backwards-compatible static Telegram & Muse routes MUST be registered BEFORE /integrations/:platform
  router.get('/integrations/telegram', handleGetTelegram);
  router.put('/integrations/telegram', handlePutTelegram);
  router.post('/integrations/telegram/test', handleTestTelegram);
  router.post('/integrations/telegram/test-message', handleSendTelegramTestMessage);
  router.delete('/integrations/telegram', handleDeleteTelegram);

  router.post('/integrations/muse/test', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const previewOrigin = getPreviewOrigin(req);
    const productionUrl = getTrustedProductionUrl(wsId);

    try {
      const activeApiKeys = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM api_keys
             WHERE workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`
          )
          .get(wsId, nowIso()) as { cnt: number }
      ).cnt;
      const totalApiKeys = (
        db.prepare(`SELECT COUNT(*) AS cnt FROM api_keys WHERE workspace_id = ?`).get(wsId) as { cnt: number }
      ).cnt;
      const connectedAccounts = (
        db
          .prepare(`SELECT COUNT(*) AS cnt FROM social_accounts WHERE workspace_id = ? AND connection_status = 'Connected'`)
          .get(wsId) as { cnt: number }
      ).cnt;
      const enabledPlatforms = (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM integration_configs WHERE workspace_id = ? AND is_enabled = 1 AND status != 'Not Configured'`
          )
          .get(wsId) as { cnt: number }
      ).cnt;
      const webhooksData = await listWebhooks(wsId);
      const enabledWebhooks = webhooksData.endpoints.filter((e) => Boolean(e.is_enabled)).length;
      const latestActivity =
        db
          .prepare(
            `SELECT id, method, path, status_code, duration_ms, error_message, created_at
             FROM api_activity_logs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 1`
          )
          .get(wsId) || null;

      const telegramState = (await getTelegramIntegrationState(wsId)).config;

      res.json({
        ok: activeApiKeys > 0,
        testedAt: nowIso(),
        restApiReady: true,
        activeApiKeys,
        totalApiKeys,
        connectedAccounts,
        enabledPlatforms,
        enabledWebhooks,
        telegramStatus: telegramState.connectionStatus,
        telegramEnabled: telegramState.isEnabled,
        latestActivity,
        previewApiBaseUrl: `${previewOrigin}/api/v1`,
        productionApiBaseUrl: productionUrl ? `${productionUrl}/api/v1` : null,
        message:
          activeApiKeys === 0
            ? 'REST API /api/v1 aktif, namun belum ada API Key Muse aktif. Buat API Key terlebih dahulu agar Muse dapat mengirim video dan instruksi terbit.'
            : connectedAccounts === 0
            ? `REST API siap (${activeApiKeys} API Key aktif). Hubungkan minimal satu akun sosial agar instruksi publikasi otomatis Muse dapat dieksekusi.`
            : `REST API Muse siap digunakan (${activeApiKeys} API Key aktif, ${connectedAccounts} akun terhubung, ${enabledWebhooks} webhook aktif).`,
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menguji kesiapan REST API Muse.');
    }
  });

  // Social media dynamic OAuth platform routes (strictly :platform after static sub-routes)
  router.put('/integrations/:platform', async (req: AuthedRequest, res) => {
    const platform = req.params.platform as PlatformType;
    if (!PLATFORMS.includes(platform)) {
      res.status(400).json({ error: 'Platform tidak valid.' });
      return;
    }

    const schema = z.object({
      clientId: z.string().min(4).max(300).optional(),
      clientSecret: z.string().min(4).max(300).optional(),
      isEnabled: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Kredensial tidak valid.' });
      return;
    }

    const wsId = req.session!.workspaceId;
    try {
      const saved = await persistIntegrationConfigAuthoritative({
        workspaceId: wsId,
        platform,
        clientIdEncrypted: parsed.data.clientId ? encryptSecret(parsed.data.clientId.trim()) : undefined,
        clientSecretEncrypted: parsed.data.clientSecret ? encryptSecret(parsed.data.clientSecret.trim()) : undefined,
        clientIdMasked: parsed.data.clientId ? maskSecret(parsed.data.clientId) : undefined,
        clientSecretMasked: parsed.data.clientSecret ? maskSecret(parsed.data.clientSecret) : undefined,
        isEnabled: parsed.data.isEnabled,
        requiredScopes: PLATFORM_GUIDES[platform].requiredScopes,
      });
      res.json({
        ok: true,
        status: resolveEffectiveIntegrationStatus(saved.status, saved.config_metadata_json),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan konfigurasi integrasi ke Supabase.');
    }
  });

  router.post('/integrations/:platform/test', async (req: AuthedRequest, res) => {
    const platform = req.params.platform as PlatformType;
    if (!PLATFORMS.includes(platform)) {
      res.status(400).json({ error: 'Platform tidak valid.' });
      return;
    }
    try {
      const result = await testIntegrationConnection(req.session!.workspaceId, platform);
      res.json(result);
    } catch (err) {
      sendRouteError(res, err, 'Gagal menguji koneksi integrasi platform.');
    }
  });

  router.get('/integrations/:platform/oauth-url', async (req: AuthedRequest, res) => {
    const platform = req.params.platform as PlatformType;
    if (!PLATFORMS.includes(platform)) {
      res.status(400).json({ error: 'Platform tidak valid.' });
      return;
    }
    const productionUrl = getTrustedProductionUrl(req.session!.workspaceId);
    if (!productionUrl) {
      res.status(400).json({
        error: 'OAuth dinonaktifkan hingga URL Produksi yang valid dikonfigurasi di Pengaturan.',
      });
      return;
    }
    try {
      const reconnectAccountId = typeof req.query.reconnectAccountId === 'string' ? req.query.reconnectAccountId : null;
      const result = await createOAuthAuthorizationUrl({
        workspaceId: req.session!.workspaceId,
        platform,
        baseUrl: productionUrl,
        reconnectAccountId,
        initiatedByUserId: req.session!.userId,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof SupabasePersistenceError) {
        sendRouteError(res, err, 'Gagal menyimpan state OAuth ke Supabase.');
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gagal membuat URL OAuth.' });
    }
  });

  const metaInspectPageSchema = z.object({
    pageId: z.string().trim().min(1, 'ID Halaman Facebook wajib diisi.').max(40),
    metaSessionId: z.string().trim().max(200).optional().nullable(),
    detectInstagram: z.boolean().optional(),
  });

  router.post('/integrations/:platform/meta/inspect-page', async (req: AuthedRequest, res) => {
    const platform = req.params.platform as PlatformType;
    if (platform !== 'facebook' && platform !== 'instagram') {
      res.status(400).json({ error: 'Endpoint ini hanya berlaku untuk integrasi Facebook dan Instagram.' });
      return;
    }

    const parsed = metaInspectPageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'ID Halaman tidak valid.',
      });
      return;
    }

    try {
      const result = await inspectMetaPageById({
        workspaceId: req.session!.workspaceId,
        userId: req.session!.userId,
        platform,
        pageId: parsed.data.pageId,
        metaSessionId: parsed.data.metaSessionId ?? null,
        detectInstagram: parsed.data.detectInstagram,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof MetaOAuthError) {
        res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof SupabasePersistenceError) {
        sendRouteError(res, err, 'Gagal menyimpan sesi penemuan Meta ke Supabase.');
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Gagal memeriksa ID Halaman Facebook.',
      });
    }
  });

  const metaConnectPagesSchema = z.object({
    metaSessionId: z.string().trim().min(10, 'Sesi otorisasi Meta tidak valid.').max(200),
    pageIds: z.array(z.string().trim().min(1).max(40)).min(1, 'Pilih minimal satu Halaman Facebook.').max(25),
    connectFacebook: z.boolean().optional(),
    connectInstagram: z.boolean().optional(),
  });

  router.post('/integrations/:platform/meta/connect-pages', async (req: AuthedRequest, res) => {
    const platform = req.params.platform as PlatformType;
    if (platform !== 'facebook' && platform !== 'instagram') {
      res.status(400).json({ error: 'Endpoint ini hanya berlaku untuk integrasi Facebook dan Instagram.' });
      return;
    }

    const parsed = metaConnectPagesSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Data koneksi Halaman Meta tidak valid.',
      });
      return;
    }

    try {
      const result = await connectMetaPagesFromSession({
        workspaceId: req.session!.workspaceId,
        userId: req.session!.userId,
        platform,
        metaSessionId: parsed.data.metaSessionId,
        pageIds: parsed.data.pageIds,
        connectFacebook: parsed.data.connectFacebook,
        connectInstagram: parsed.data.connectInstagram,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof MetaOAuthError) {
        res.status(err.httpStatus || 400).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof SupabasePersistenceError) {
        sendRouteError(res, err, 'Gagal menyimpan akun Meta ke Supabase.');
        return;
      }
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Gagal menghubungkan Halaman Meta.',
      });
    }
  });

  // =========================================================================
  // MUSE AI AGENT API KEYS & AUDIT LOGS (SUPER ADMIN ONLY)
  // =========================================================================
  function ensureSuperAdminForApiKeys(req: AuthedRequest, res: Response): boolean {
    if (!req.session || req.session.role !== 'super_admin') {
      res.status(403).json({
        error: 'Hanya Super Admin aktif yang berwenang mengelola API Key ClipMedia.',
        errorCode: 'NOT_SUPER_ADMIN',
        errorCategory: 'unauthorized_role',
        errorSource: 'backend',
      });
      return false;
    }
    return true;
  }

  const uuidParamSchema = z.string().uuid('ID API Key tidak valid.');

  router.get('/api-keys', async (req: AuthedRequest, res) => {
    if (!ensureSuperAdminForApiKeys(req, res)) return;
    const rawStatus = typeof req.query.status === 'string' ? req.query.status.trim().toLowerCase() : 'all';
    const statusFilter: ApiKeyFilterStatus =
      rawStatus === 'active' || rawStatus === 'revoked' || rawStatus === 'expired' ? rawStatus : 'all';

    try {
      const result = await listWorkspaceApiKeys({
        workspaceId: req.session!.workspaceId,
        userAccessToken: extractUserTokenFromRequest(req),
        statusFilter,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({
          error: result.error,
          errorCode: result.errorCode,
          errorCategory: result.errorCategory,
          errorSource: result.errorSource,
        });
        return;
      }
      res.json({
        apiKeys: result.apiKeys,
        counts: result.counts,
        activityLogs: result.activityLogs,
        syncedWithSupabase: result.syncedWithSupabase,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeApiKeyError(err, 'Gagal memuat daftar API Key dari database.'),
        errorCode: 'API_KEY_LIST_ERROR',
        errorCategory: 'database',
        errorSource: 'backend',
      });
    }
  });

  router.post('/api-keys', async (req: AuthedRequest, res) => {
    if (!ensureSuperAdminForApiKeys(req, res)) return;
    const schema = z.object({
      name: z.string().trim().min(2, 'Nama API Key minimal 2 karakter.').max(80, 'Nama API Key maksimal 80 karakter.'),
      agentId: z.string().uuid().nullable().optional(),
      permissions: z.array(z.enum(ALLOWED_API_KEY_SCOPES)).min(1, 'Pilih minimal satu scope izin.'),
      allowedGroupIds: z.array(z.string().uuid()).default([]),
      rateLimitPerMin: z.number().int().min(5).max(600).default(60),
      expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Konfigurasi API key tidak valid.',
        errorCode: 'INVALID_API_KEY_INPUT',
        errorCategory: 'validation',
        errorSource: 'backend',
      });
      return;
    }

    try {
      const result = await createWorkspaceApiKey({
        workspaceId: req.session!.workspaceId,
        userAccessToken: extractUserTokenFromRequest(req),
        agentId: parsed.data.agentId ?? null,
        name: parsed.data.name,
        permissions: parsed.data.permissions,
        allowedGroupIds: parsed.data.allowedGroupIds,
        rateLimitPerMin: parsed.data.rateLimitPerMin,
        expiresInDays: parsed.data.expiresInDays ?? null,
      });

      if (!result.ok) {
        res.status(result.httpStatus).json({
          error: result.error,
          errorCode: result.errorCode,
          errorCategory: result.errorCategory,
          errorSource: result.errorSource,
        });
        return;
      }

      res.status(201).json({
        id: result.apiKey.id,
        name: result.apiKey.name,
        keyPrefix: result.apiKey.key_prefix,
        apiKey: result.apiKey,
        plainTextKeyOnce: result.plainTextKeyOnce,
        persistedToSupabase: result.persistedToSupabase,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeApiKeyError(err, 'Gagal membuat dan menyimpan API Key ke database.'),
        errorCode: 'API_KEY_CREATE_ERROR',
        errorCategory: 'database',
        errorSource: 'backend',
      });
    }
  });

  router.post('/api-keys/:id/assign-agent', async (req: AuthedRequest, res) => {
    if (!ensureSuperAdminForApiKeys(req, res)) return;
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID API Key tidak valid.' });
      return;
    }
    const bodySchema = z.object({
      agentId: z.string().uuid().nullable(),
    });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }

    try {
      const result = await assignApiKeyToAgent({
        workspaceId: req.session!.workspaceId,
        keyId: idCheck.data,
        agentId: parsed.data.agentId,
        userAccessToken: extractUserTokenFromRequest(req),
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({
          error: result.error,
          errorCode: result.errorCode,
          errorCategory: result.errorCategory,
          errorSource: result.errorSource,
        });
        return;
      }
      res.json({ ok: true, apiKey: result.apiKey });
    } catch (err) {
      res.status(500).json({
        error: sanitizeApiKeyError(err, 'Gagal menautkan API Key ke AI Agent.'),
        errorCode: 'API_KEY_ASSIGN_AGENT_ERROR',
        errorCategory: 'database',
        errorSource: 'backend',
      });
    }
  });

  // =========================================================================
  // AI AGENTS MANAGEMENT (MULTI-AGENT REGISTRY, SCOPED KEYS & MONITORING)
  // =========================================================================
  const resolveApiBaseUrlForGuide = (req: AuthedRequest): string => {
    const trusted = getTrustedProductionUrl(req.session!.workspaceId);
    const origin = trusted || getPreviewOrigin(req);
    return `${origin.replace(/\/+$/, '')}/api/v1`;
  };

  const agentCreateSchema = z.object({
    name: z.string().trim().min(2, 'Nama AI Agent minimal 2 karakter.').max(80),
    slug: z.string().trim().max(64).optional(),
    description: z.string().max(400).optional().default(''),
    agentType: z.enum(ALLOWED_AGENT_TYPES as unknown as [string, ...string[]]).optional().default('muse_ai'),
    avatarIcon: z.string().trim().max(32).optional().default('bot'),
    isEnabled: z.boolean().optional().default(true),
    allowedGroupIds: z.array(z.string().uuid()).optional().default([]),
    allowedAccountIds: z.array(z.string().uuid()).optional().default([]),
    permissions: z.array(z.enum(ALLOWED_API_KEY_SCOPES)).min(1).optional(),
    approvalRequired: z.boolean().optional().default(true),
    telegramRoutingMetadata: z.record(z.string(), z.unknown()).optional(),
  });

  const agentUpdateSchema = z.object({
    name: z.string().trim().min(2).max(80).optional(),
    slug: z.string().trim().max(64).optional(),
    description: z.string().max(400).optional(),
    agentType: z.enum(ALLOWED_AGENT_TYPES as unknown as [string, ...string[]]).optional(),
    avatarIcon: z.string().trim().max(32).optional(),
    isEnabled: z.boolean().optional(),
    allowedGroupIds: z.array(z.string().uuid()).optional(),
    allowedAccountIds: z.array(z.string().uuid()).optional(),
    permissions: z.array(z.enum(ALLOWED_API_KEY_SCOPES)).min(1).optional(),
    approvalRequired: z.boolean().optional(),
    telegramRoutingMetadata: z.record(z.string(), z.unknown()).optional(),
  });

  router.get('/agents', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const includeArchived = req.query.includeArchived === '1' || req.query.includeArchived === 'true';
    try {
      const agents = await listWorkspaceAgents({ workspaceId: wsId, includeArchived });
      const unassignedKeys = db
        .prepare(
          `SELECT id, name, key_prefix, permissions_json, allowed_group_ids_json, last_used_at, revoked_at, expires_at, created_at
           FROM api_keys
           WHERE workspace_id = ? AND agent_id IS NULL AND revoked_at IS NULL
           ORDER BY created_at DESC`
        )
        .all(wsId) as Array<Record<string, unknown>>;
      res.json({
        agents,
        unassignedApiKeys: unassignedKeys.map((k) => ({
          id: String(k.id),
          name: String(k.name),
          key_prefix: String(k.key_prefix),
          last_used_at: (k.last_used_at as string) ?? null,
          created_at: String(k.created_at),
        })),
        apiBaseUrl: resolveApiBaseUrlForGuide(req),
      });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal memuat daftar AI Agents.') });
    }
  });

  router.post('/agents', async (req: AuthedRequest, res) => {
    const parsed = agentCreateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data AI Agent tidak valid.' });
      return;
    }
    try {
      const result = await createWorkspaceAgent({
        workspaceId: req.session!.workspaceId,
        name: parsed.data.name,
        slug: parsed.data.slug,
        description: parsed.data.description,
        agentType: parsed.data.agentType as 'muse_ai' | 'custom_agent' | 'external_automation',
        avatarIcon: parsed.data.avatarIcon,
        isEnabled: parsed.data.isEnabled,
        allowedGroupIds: parsed.data.allowedGroupIds,
        allowedAccountIds: parsed.data.allowedAccountIds,
        permissions: parsed.data.permissions,
        approvalRequired: parsed.data.approvalRequired,
        telegramRoutingMetadata: parsed.data.telegramRoutingMetadata,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.status(201).json({ agent: result.agent });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal membuat AI Agent baru.') });
    }
  });

  router.get('/agents/:id', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    try {
      const result = await getWorkspaceAgentDetail({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
        apiBaseUrl: resolveApiBaseUrlForGuide(req),
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal memuat detail AI Agent.') });
    }
  });

  const handleUpdateAgent = async (req: AuthedRequest, res: Response) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    const parsed = agentUpdateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Data pembaruan AI Agent tidak valid.' });
      return;
    }
    try {
      const result = await updateWorkspaceAgent({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
        name: parsed.data.name,
        slug: parsed.data.slug,
        description: parsed.data.description,
        agentType: parsed.data.agentType as 'muse_ai' | 'custom_agent' | 'external_automation' | undefined,
        avatarIcon: parsed.data.avatarIcon,
        isEnabled: parsed.data.isEnabled,
        allowedGroupIds: parsed.data.allowedGroupIds,
        allowedAccountIds: parsed.data.allowedAccountIds,
        permissions: parsed.data.permissions,
        approvalRequired: parsed.data.approvalRequired,
        telegramRoutingMetadata: parsed.data.telegramRoutingMetadata,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json({ agent: result.agent });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal memperbarui AI Agent.') });
    }
  };

  router.put('/agents/:id', handleUpdateAgent);
  router.patch('/agents/:id', handleUpdateAgent);

  router.post('/agents/:id/toggle', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    const bodySchema = z.object({ isEnabled: z.boolean() });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Field isEnabled wajib berupa boolean.' });
      return;
    }
    try {
      const result = await updateWorkspaceAgent({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
        isEnabled: parsed.data.isEnabled,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json({ agent: result.agent });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal mengubah status aktif AI Agent.') });
    }
  });

  router.post('/agents/:id/archive', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    try {
      const result = await archiveWorkspaceAgent({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
        archived: true,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json({ agent: result.agent });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal mengarsipkan AI Agent.') });
    }
  });

  router.post('/agents/:id/restore', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    try {
      const result = await archiveWorkspaceAgent({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
        archived: false,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json({ agent: result.agent });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal memulihkan AI Agent.') });
    }
  });

  router.post('/agents/:id/api-keys', async (req: AuthedRequest, res) => {
    if (!ensureSuperAdminForApiKeys(req, res)) return;
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    const schema = z.object({
      name: z.string().trim().min(2).max(80).optional(),
      permissions: z.array(z.enum(ALLOWED_API_KEY_SCOPES)).min(1).optional(),
      rateLimitPerMin: z.number().int().min(5).max(600).default(60),
      expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Konfigurasi API Key agen tidak valid.' });
      return;
    }
    const wsId = req.session!.workspaceId;
    const detail = await getWorkspaceAgentDetail({
      workspaceId: wsId,
      agentId: idCheck.data,
      apiBaseUrl: resolveApiBaseUrlForGuide(req),
    });
    if (!detail.ok) {
      res.status(detail.httpStatus).json({ error: detail.error });
      return;
    }

    const keyName = parsed.data.name || `${detail.agent.name} API Key`;
    const perms = parsed.data.permissions || (detail.agent.permissions.length ? detail.agent.permissions : [...ALLOWED_API_KEY_SCOPES]);
    const result = await createWorkspaceApiKey({
      workspaceId: wsId,
      userAccessToken: extractUserTokenFromRequest(req),
      agentId: detail.agent.id,
      name: keyName,
      permissions: perms,
      allowedGroupIds: detail.agent.allowed_group_ids,
      rateLimitPerMin: parsed.data.rateLimitPerMin,
      expiresInDays: parsed.data.expiresInDays ?? null,
    });
    if (!result.ok) {
      res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
      return;
    }
    res.status(201).json({
      id: result.apiKey.id,
      apiKey: result.apiKey,
      plainTextKeyOnce: result.plainTextKeyOnce,
      persistedToSupabase: result.persistedToSupabase,
    });
  });

  router.post('/agents/:id/assign-api-key', async (req: AuthedRequest, res) => {
    if (!ensureSuperAdminForApiKeys(req, res)) return;
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    const bodySchema = z.object({ apiKeyId: z.string().uuid() });
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'apiKeyId tidak valid.' });
      return;
    }
    const result = await assignApiKeyToAgent({
      workspaceId: req.session!.workspaceId,
      keyId: parsed.data.apiKeyId,
      agentId: idCheck.data,
      userAccessToken: extractUserTokenFromRequest(req),
    });
    if (!result.ok) {
      res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
      return;
    }
    res.json({ ok: true, apiKey: result.apiKey });
  });

  router.get('/agents/:id/setup-guide', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    const detail = await getWorkspaceAgentDetail({
      workspaceId: req.session!.workspaceId,
      agentId: idCheck.data,
      apiBaseUrl: resolveApiBaseUrlForGuide(req),
    });
    if (!detail.ok) {
      res.status(detail.httpStatus).json({ error: detail.error });
      return;
    }
    res.json({
      agentId: detail.agent.id,
      agentName: detail.agent.name,
      setupGuide: generateAgentSetupGuide({
        agent: detail.agent,
        apiBaseUrl: resolveApiBaseUrlForGuide(req),
      }),
    });
  });

  router.post('/api-keys/:id/revoke', async (req: AuthedRequest, res) => {
    if (!ensureSuperAdminForApiKeys(req, res)) return;
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID API Key tidak valid.' });
      return;
    }

    try {
      const result = await revokeWorkspaceApiKey({
        workspaceId: req.session!.workspaceId,
        keyId: idCheck.data,
        userAccessToken: extractUserTokenFromRequest(req),
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({
          error: result.error,
          errorCode: result.errorCode,
          errorCategory: result.errorCategory,
          errorSource: result.errorSource,
        });
        return;
      }
      invalidateApiKeyCache();
      res.json({
        ok: true,
        apiKey: result.apiKey,
        alreadyRevoked: result.alreadyRevoked,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeApiKeyError(err, 'Gagal mencabut API Key di database.'),
        errorCode: 'API_KEY_REVOKE_ERROR',
        errorCategory: 'database',
        errorSource: 'backend',
      });
    }
  });

  const bulkDeleteApiKeysHandler = async (req: AuthedRequest, res: Response) => {
    if (!ensureSuperAdminForApiKeys(req, res)) return;
    const schema = z
      .object({
        ids: z.array(z.string().uuid()).max(200).optional(),
        targetStatus: z.enum(['inactive', 'revoked', 'expired']).optional().default('inactive'),
      })
      .optional()
      .default({ targetStatus: 'inactive' });

    const parsed = schema.safeParse(req.body && Object.keys(req.body).length > 0 ? req.body : undefined);
    if (!parsed.success) {
      res.status(400).json({ error: 'Parameter penghapusan massal API Key tidak valid.' });
      return;
    }

    try {
      const result = await bulkDeleteInactiveWorkspaceApiKeys({
        workspaceId: req.session!.workspaceId,
        userAccessToken: extractUserTokenFromRequest(req),
        requestedIds: parsed.data.ids,
        targetStatus: parsed.data.targetStatus,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({
          error: result.error,
          errorCode: result.errorCode,
          errorCategory: result.errorCategory,
          errorSource: result.errorSource,
        });
        return;
      }
      res.json({
        ok: true,
        deletedCount: result.deletedCount,
        deletedIds: result.deletedIds,
        skippedActiveCount: result.skippedActiveCount,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeApiKeyError(err, 'Gagal menghapus massal API Key tidak aktif di database.'),
        errorCode: 'API_KEY_BULK_DELETE_ERROR',
        errorCategory: 'database',
        errorSource: 'backend',
      });
    }
  };

  // Must be registered BEFORE DELETE /api-keys/:id so 'inactive' is never parsed as :id
  router.delete('/api-keys/inactive', bulkDeleteApiKeysHandler);
  router.post('/api-keys/bulk-delete', bulkDeleteApiKeysHandler);

  router.delete('/api-keys/:id', async (req: AuthedRequest, res) => {
    if (!ensureSuperAdminForApiKeys(req, res)) return;
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID API Key tidak valid.' });
      return;
    }

    try {
      const result = await deleteInactiveWorkspaceApiKey({
        workspaceId: req.session!.workspaceId,
        keyId: idCheck.data,
        userAccessToken: extractUserTokenFromRequest(req),
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({
          error: result.error,
          errorCode: result.errorCode,
          errorCategory: result.errorCategory,
          errorSource: result.errorSource,
        });
        return;
      }
      res.json({
        ok: true,
        deletedId: result.deletedId,
        name: result.name,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizeApiKeyError(err, 'Gagal menghapus permanen API Key di database.'),
        errorCode: 'API_KEY_DELETE_ERROR',
        errorCategory: 'database',
        errorSource: 'backend',
      });
    }
  });

  // =========================================================================
  // WEBHOOKS
  // =========================================================================
  router.get('/webhooks', async (req: AuthedRequest, res) => {
    try {
      const data = await listWebhooks(req.session!.workspaceId);
      res.json({
        endpoints: Array.isArray(data.endpoints) ? data.endpoints : [],
        deliveries: Array.isArray(data.deliveries) ? data.deliveries : [],
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat daftar webhook dari Supabase.');
    }
  });

  router.post('/webhooks', async (req: AuthedRequest, res) => {
    const schema = z.object({
      name: z.string().min(2).max(80),
      url: z.string().url(),
      events: z.array(z.string()).min(1),
      isEnabled: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Konfigurasi webhook tidak valid.' });
      return;
    }

    try {
      const created = await createWebhookEndpoint(req.session!.workspaceId, {
        name: parsed.data.name,
        url: parsed.data.url,
        events: parsed.data.events,
        isEnabled: parsed.data.isEnabled,
      });
      res.status(201).json(created);
    } catch (err) {
      if (err instanceof SupabasePersistenceError) {
        sendRouteError(res, err, 'Gagal menyimpan endpoint webhook ke Supabase.');
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : 'URL webhook ditolak oleh keamanan.' });
    }
  });

  router.patch('/webhooks/:id', async (req: AuthedRequest, res) => {
    const schema = z.object({
      name: z.string().min(2).max(80).optional(),
      url: z.string().url().optional(),
      events: z.array(z.string()).min(1).optional(),
      isEnabled: z.boolean().optional(),
      rotateSecret: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Pembaruan konfigurasi webhook tidak valid.' });
      return;
    }

    try {
      const updated = await updateWebhookEndpoint(req.session!.workspaceId, req.params.id, {
        name: parsed.data.name,
        url: parsed.data.url,
        events: parsed.data.events,
        isEnabled: parsed.data.isEnabled,
        rotateSecret: parsed.data.rotateSecret,
      });
      res.json({ ok: true, ...updated });
    } catch (err) {
      if (err instanceof SupabasePersistenceError) {
        sendRouteError(res, err, 'Gagal memperbarui endpoint webhook di Supabase.');
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : 'Gagal memperbarui endpoint webhook.' });
    }
  });

  router.post('/webhooks/:id/test', async (req: AuthedRequest, res) => {
    try {
      const result = await testWebhookEndpoint(req.session!.workspaceId, req.params.id);
      res.json(result);
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengirim webhook uji.');
    }
  });

  router.post('/webhooks/deliveries/:deliveryId/retry', async (req: AuthedRequest, res) => {
    try {
      const result = await retryWebhookDelivery(req.session!.workspaceId, req.params.deliveryId);
      res.json(result);
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengirim ulang webhook.');
    }
  });

  router.delete('/webhooks/:id', async (req: AuthedRequest, res) => {
    try {
      await deleteWebhookEndpoint(req.session!.workspaceId, req.params.id);
      res.json({ ok: true });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menghapus endpoint webhook di Supabase.');
    }
  });

  // =========================================================================
  // CAPTION TEMPLATES & SETTINGS
  // =========================================================================
  router.get('/settings', (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const settings = ensureAppSettingsRow(wsId);
    const templates = db
      .prepare(`SELECT * FROM caption_templates WHERE workspace_id = ? ORDER BY created_at DESC`)
      .all(wsId);
    const profileRow = db
      .prepare(
        `SELECT id, workspace_id, full_name, email, password_hash, role, is_super_admin, archived_at, created_at, updated_at
         FROM profiles WHERE id = ?`
      )
      .get(req.session!.userId) as ProfileRecord | undefined;
    const profile = profileRow ? toPublicProfile(profileRow) : null;

    const previewOrigin = getPreviewOrigin(req);
    const effectiveProductionUrl = getTrustedProductionUrl(wsId);
    const corsOrigins = [
      previewOrigin,
      ...(effectiveProductionUrl ? [effectiveProductionUrl] : []),
      'http://localhost:3000',
    ];

    res.json({
      settings,
      templates,
      profile,
      infra: getInfraStatus(),
      encryptionKeyCheck: verifyTokenEncryptionKey(),
      r2CorsPolicy: buildR2CorsPolicy(corsOrigins),
      previewOrigin,
      effectiveProductionUrl,
    });
  });

  router.post('/infra/test', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const previewOrigin = getPreviewOrigin(req);
    const effectiveProductionUrl = getTrustedProductionUrl(wsId);

    const [supabase, r2] = await Promise.all([
      testSupabaseConnection(),
      testR2Connection(),
    ]);

    const syncParity =
      supabase.dbConnectivity.ok &&
      supabase.secretKeyValidation.ok &&
      supabase.schemaValidation.ok
        ? await checkSupabaseSyncParity(wsId)
        : {
            configured: supabase.configured,
            ok: false,
            inSync: false,
            tables: [],
            message: !supabase.dbConnectivity.ok
              ? 'Pemeriksaan sinkronisasi belum diuji karena koneksi ke database Supabase gagal.'
              : !supabase.secretKeyValidation.ok
              ? 'Pemeriksaan sinkronisasi belum diuji karena validasi secret key Supabase gagal.'
              : 'Pemeriksaan sinkronisasi dilewati karena skema 22 tabel Supabase belum lengkap.',
          };

    const encryptionKey = verifyTokenEncryptionKey();
    const infra = getInfraStatus();

    const adminCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM profiles
           WHERE workspace_id = ? AND archived_at IS NULL AND role IN ('super_admin', 'admin')`
        )
        .get(wsId) as { cnt: number }
    ).cnt;

    const supabaseAuthUserCount = supabase.authService.adminApiReady
      ? supabase.authService.userCount
      : null;

    let dashboardProbeOk = false;
    let dashboardProbeMsg = '';
    try {
      const counts = db
        .prepare(`SELECT COUNT(*) AS jobs_count FROM publish_jobs WHERE workspace_id = ?`)
        .get(wsId) as { jobs_count: number };
      const accs = db
        .prepare(`SELECT COUNT(*) AS accounts_count FROM social_accounts WHERE workspace_id = ?`)
        .get(wsId) as { accounts_count: number };
      const keys = db
        .prepare(
          `SELECT COUNT(*) AS keys_count FROM api_keys
           WHERE workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`
        )
        .get(wsId, nowIso()) as { keys_count: number };
      dashboardProbeOk = true;
      dashboardProbeMsg = `Statistik aktif (${counts.jobs_count} job, ${accs.accounts_count} akun, ${keys.keys_count} API key aktif).`;
    } catch (err) {
      dashboardProbeMsg = sanitizeSupabaseErrorMessage(
        err instanceof Error ? err.message : 'Gagal membaca statistik dashboard.'
      );
    }

    const sampleKey = `cf_live_${crypto.randomBytes(24).toString('hex')}`;
    const apiKeyReadiness = {
      ok: sampleKey.startsWith('cf_live_') && sha256Hex(sampleKey).length === 64,
      prefixFormat: 'cf_live_*',
      hashAlgorithm: 'SHA-256 (64 hex)',
      activeKeysCount: (
        db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM api_keys
             WHERE workspace_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`
          )
          .get(wsId, nowIso()) as { cnt: number }
      ).cnt,
    };

    const corsOrigins = [
      previewOrigin,
      ...(effectiveProductionUrl ? [effectiveProductionUrl] : []),
      'http://localhost:3000',
    ];

    res.json({
      testedAt: nowIso(),
      infra,
      supabase,
      r2,
      encryptionKey,
      syncParity,
      dashboardProbe: {
        ok: dashboardProbeOk,
        message: dashboardProbeMsg,
      },
      apiKeyReadiness,
      auth: {
        superAdminConfigured: Boolean(getCanonicalSuperAdmin()),
        localAdminProfiles: adminCount,
        supabaseAuthReady: supabase.authService.ok,
        supabaseAuthUsers: supabaseAuthUserCount,
        conflictFree: true,
        note: 'Autentikasi menggunakan Supabase Auth dengan otorisasi Super Admin berbasis database (tabel profiles & RLS). Secret key Supabase hanya dipakai di server.',
      },
      r2CorsPolicy: buildR2CorsPolicy(corsOrigins),
    });
  });

  router.post('/infra/sync', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const syncResult = await syncWorkspaceToSupabase(wsId);
    const syncParity = await checkSupabaseSyncParity(wsId);
    res.json({
      syncedAt: nowIso(),
      syncResult,
      syncParity,
    });
  });

  router.put('/settings', async (req: AuthedRequest, res) => {
    const schema = z.object({
      appName: z.string().min(1).max(60),
      productionUrl: z.string().max(300).nullable().optional(),
      timezone: z.string().min(1).max(60),
      defaultPublishIntervalMinutes: z.number().int().min(1).max(1440),
      defaultAccountGroupId: z.string().uuid().nullable().optional(),
      defaultMaxRetries: z.number().int().min(0).max(10),
      retryBackoffSeconds: z.number().int().min(10).max(3600),
      defaultRetentionHours: z.number().int().min(1).max(720),
      failedRetentionHours: z.number().int().min(1).max(720),
      autoCleanupEnabled: z.boolean(),
      themeMode: z.enum(['light', 'dark']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Pengaturan tidak valid.' });
      return;
    }

    let normalizedProductionUrl: string | null = null;
    try {
      normalizedProductionUrl = normalizeTrustedProductionUrl(parsed.data.productionUrl);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'URL Produksi tidak valid.' });
      return;
    }

    const d = parsed.data;
    const wsId = req.session!.workspaceId;
    db.prepare(
      `UPDATE app_settings
       SET app_name = ?, production_url = ?, timezone = ?, default_publish_interval_minutes = ?,
           default_account_group_id = ?, default_max_retries = ?, retry_backoff_seconds = ?,
           default_retention_hours = ?, failed_retention_hours = ?, auto_cleanup_enabled = ?,
           theme_mode = ?, updated_at = ?
       WHERE workspace_id = ?`
    ).run(
      d.appName,
      normalizedProductionUrl,
      d.timezone,
      d.defaultPublishIntervalMinutes,
      d.defaultAccountGroupId ?? null,
      d.defaultMaxRetries,
      d.retryBackoffSeconds,
      d.defaultRetentionHours,
      d.failedRetentionHours,
      d.autoCleanupEnabled ? 1 : 0,
      d.themeMode,
      nowIso(),
      wsId
    );
    try {
      await syncAfterWriteStrict(wsId);
      res.json({ ok: true, productionUrl: normalizedProductionUrl });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan pengaturan ke Supabase.');
    }
  });

  router.post('/templates', async (req: AuthedRequest, res) => {
    const schema = z.object({
      name: z.string().min(1).max(80),
      captionBody: z.string().max(4000).default(''),
      hashtags: z.string().max(1000).default(''),
      platform: z.enum(['all', 'youtube', 'tiktok', 'facebook', 'instagram']).default('all'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Template caption tidak valid.' });
      return;
    }
    const id = newId();
    const ts = nowIso();
    const wsId = req.session!.workspaceId;
    db.prepare(
      `INSERT INTO caption_templates (id, workspace_id, name, caption_body, hashtags, platform, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      wsId,
      parsed.data.name,
      parsed.data.captionBody,
      parsed.data.hashtags,
      parsed.data.platform,
      ts,
      ts
    );
    try {
      await syncAfterWriteStrict(wsId);
      res.status(201).json({ id });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan template caption ke Supabase.');
    }
  });

  router.delete('/templates/:id', async (req: AuthedRequest, res) => {
    try {
      db.prepare(`DELETE FROM caption_templates WHERE id = ? AND workspace_id = ?`).run(
        req.params.id,
        req.session!.workspaceId
      );
      await deleteRemoteRecordStrict('caption_templates', 'id', req.params.id, {
        column: 'workspace_id',
        value: req.session!.workspaceId,
      });
      await syncAfterWriteStrict(req.session!.workspaceId);
      res.json({ ok: true });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menghapus template caption di Supabase.');
    }
  });

  // =========================================================================
  // PHASE 3: TELEGRAM MULTI-AGENT ROUTER & AGENT TASK QUEUE ADMIN ROUTES
  // =========================================================================

  function buildWorkerTestDiagnostics(task: AgentTaskRecord) {
    const nowMs = Date.now();
    const leaseExpiresMs = task.lease_expires_at ? new Date(task.lease_expires_at).getTime() : 0;
    let leaseStatus: 'active' | 'expired' | 'unclaimed' | 'released' = 'unclaimed';
    if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
      leaseStatus = 'released';
    } else if (task.claimed_by) {
      leaseStatus = leaseExpiresMs > nowMs ? 'active' : 'expired';
    }
    return {
      taskId: task.id,
      agentId: task.agent_id,
      agentName: task.agent_name || null,
      taskType: task.task_type,
      source: task.source,
      status: task.status,
      workerId: task.claimed_by || null,
      leaseStatus,
      leaseVersion: task.lease_version ?? 0,
      leaseExpiresAt: task.lease_expires_at || null,
      hasLeaseToken: Boolean(task.lease_token),
      claimedAt: task.claimed_at || null,
      startedAt: task.started_at || null,
      completedAt: task.completed_at || null,
      cancelledAt: task.cancelled_at || null,
      progressPct: task.progress_pct ?? 0,
      progressMessage: task.progress_message || null,
      resultText: task.result_text || null,
      errorCode: task.error_code || null,
      errorMessage: task.error_message || null,
      telegramIsolated: task.telegram_chat_id === null,
      createdAt: task.created_at,
      updatedAt: task.updated_at,
    };
  }

  router.get('/telegram/router', async (req: AuthedRequest, res) => {
    try {
      const wsId = req.session!.workspaceId;
      const config = await getTelegramRouterPublicConfig(wsId, getPreviewOrigin(req));
      const taskCounts = await getAgentTaskSummaryCountsAsync(wsId);
      res.json({ config, taskCounts });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat konfigurasi Telegram Multi-Agent Router.');
    }
  });

  router.put('/telegram/router', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const schema = z.object({
      isEnabled: z.boolean().optional(),
      allowedChatIds: z.array(z.string().max(64)).optional(),
      allowedUserIds: z.array(z.string().max(64)).optional(),
      defaultAgentId: z.string().uuid().nullable().optional(),
      contextMessageLimit: z.number().int().min(2).max(50).optional(),
      approvalTtlMinutes: z.number().int().min(5).max(1440).optional(),
      taskLeaseSeconds: z.number().int().min(30).max(3600).optional(),
      maxTaskAttempts: z.number().int().min(1).max(10).optional(),
      webhookUrl: z.string().max(400).nullable().optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Konfigurasi Telegram Router tidak valid.', details: parsed.error.flatten() });
      return;
    }
    try {
      const config = await saveTelegramRouterConfig(wsId, parsed.data);
      res.json({ ok: true, config });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan konfigurasi Telegram Router ke Supabase.');
    }
  });

  router.post('/telegram/router/generate-secret', async (req: AuthedRequest, res) => {
    try {
      const wsId = req.session!.workspaceId;
      const out = await generateTelegramWebhookSecret(wsId);
      res.json({ ok: true, webhookSecretMasked: out.webhookSecretMasked, config: out.config });
    } catch (err) {
      sendRouteError(res, err, 'Gagal membuat webhook secret baru.');
    }
  });

  router.get('/telegram/router/webhook-info', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const info = await getTelegramWebhookInfo(wsId);
    if (!info.ok) {
      res.status(400).json({ ok: false, error: info.error });
      return;
    }
    res.json({ ok: true, info: info.info });
  });

  router.post('/telegram/router/activate-webhook', async (req: AuthedRequest, res) => {
    try {
      const wsId = req.session!.workspaceId;
      const out = await activateTelegramRouterWebhook(wsId, getPreviewOrigin(req));
      if (!out.ok) {
        res.status(400).json({ ok: false, error: out.error });
        return;
      }
      res.json({ ok: true, webhookUrl: out.webhookUrl, config: out.config });
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengaktifkan webhook Telegram Router.');
    }
  });

  router.post('/telegram/router/deactivate-webhook', async (req: AuthedRequest, res) => {
    try {
      const wsId = req.session!.workspaceId;
      const deleteRemoteWebhook = req.body?.deleteRemoteWebhook !== false;
      const out = await deactivateTelegramRouterWebhook(wsId, { deleteRemoteWebhook });
      if (!out.ok) {
        res.status(400).json({ ok: false, error: out.error });
        return;
      }
      res.json({ ok: true, config: out.config });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menonaktifkan webhook Telegram Router.');
    }
  });

  router.post('/telegram/router/simulate-update', async (req: AuthedRequest, res) => {
    try {
      const wsId = req.session!.workspaceId;
      const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
      const isRawTelegramUpdate = typeof rawBody.update_id === 'number';
      const dryRun =
        typeof rawBody.dryRun === 'boolean'
          ? rawBody.dryRun
          : !isRawTelegramUpdate; // Structured calls default to safe dryRun: true
      const allowWhenDisabled =
        typeof rawBody.allowWhenDisabled === 'boolean'
          ? rawBody.allowWhenDisabled
          : dryRun; // Dry-run defaults to allowWhenDisabled: true so admin can test pre-cutover
      const overrideAgentId =
        typeof rawBody.agentId === 'string' && rawBody.agentId.trim() ? rawBody.agentId.trim() : null;

      let updatePayload: TelegramWebhookUpdate;
      if (isRawTelegramUpdate) {
        updatePayload = rawBody as unknown as TelegramWebhookUpdate;
      } else if (rawBody.update && typeof rawBody.update === 'object' && typeof (rawBody.update as Record<string, unknown>).update_id === 'number') {
        updatePayload = rawBody.update as TelegramWebhookUpdate;
      } else {
        const text = typeof rawBody.text === 'string' ? rawBody.text.trim() : '';
        if (!text) {
          res.status(400).json({
            ok: false,
            error: 'Sertakan pesan simulasi (text) atau objek Telegram update yang valid.',
          });
          return;
        }
        const cfg = await getTelegramRouterPublicConfig(wsId, getPreviewOrigin(req));
        const fallbackChatId =
          (typeof rawBody.chatId === 'string' && rawBody.chatId.trim()) ||
          cfg.allowedChatIds[0] ||
          cfg.defaultNotificationChatId ||
          '999000111';
        const fallbackUserId =
          (typeof rawBody.userId === 'string' && rawBody.userId.trim()) ||
          cfg.allowedUserIds[0] ||
          fallbackChatId;
        const parsedChatNum = Number(fallbackChatId);
        const parsedUserNum = Number(fallbackUserId);
        updatePayload = {
          update_id: Math.floor(Date.now() / 1000),
          message: {
            message_id: Math.floor(Date.now() % 1_000_000),
            from: {
              id: Number.isFinite(parsedUserNum) ? parsedUserNum : 999000111,
              first_name: 'Admin Simulation',
              is_bot: false,
            },
            chat: {
              id: Number.isFinite(parsedChatNum) ? parsedChatNum : 999000111,
              type: 'private',
            },
            date: Math.floor(Date.now() / 1000),
            text,
          },
        };
      }

      const result = await handleIncomingTelegramWebhookUpdate({
        workspaceId: wsId,
        secretTokenHeader: undefined,
        update: updatePayload,
        skipSecretCheck: true,
        dryRun,
        allowWhenDisabled,
        overrideAgentId,
      });
      res.status(result.httpStatus).json(result);
    } catch (err) {
      sendRouteError(res, err, 'Gagal menjalankan simulasi Telegram Router.');
    }
  });

  // Isolated Worker Connectivity Test (Super Admin only — works even when webhook/router is disabled)
  // Creates a task with telegram_chat_id = NULL, source = 'admin_ui', task_type = 'connectivity_test'
  // so it NEVER sends Telegram messages or triggers production video/publish side effects.
  router.post('/telegram/router/worker-test', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const schema = z.object({
      agentId: z.string().uuid('Pilih AI Agent yang valid untuk diuji.'),
      message: z
        .string()
        .trim()
        .min(1, 'Pesan uji tidak boleh kosong.')
        .max(1000, 'Pesan uji maksimal 1000 karakter.')
        .optional()
        .default('Halo, ini tes koneksi worker ClipMedia. Balas singkat untuk mengonfirmasi koneksi aktif.'),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload uji worker tidak valid.', details: parsed.error.flatten() });
      return;
    }

    try {
      await refreshAgentsFromSupabase(wsId).catch(() => undefined);
      const agent = getWorkspaceAgent(wsId, parsed.data.agentId);
      if (!agent || agent.archived_at) {
        res.status(404).json({ error: 'AI Agent tidak ditemukan di workspace ini.' });
        return;
      }
      if (!agent.is_enabled) {
        res.status(400).json({ error: `AI Agent "${agent.name}" sedang nonaktif. Aktifkan terlebih dahulu untuk uji worker.` });
        return;
      }

      const safeInstruction = [
        '[CLIPMEDIA_WORKER_TEST] Uji koneksi worker terisolasi (NO SIDE EFFECTS).',
        'Balas pesan ini dengan respons teks singkat melalui POST /api/v1/tasks/:id/complete untuk mengonfirmasi polling, lease fencing, dan penyelesaian tugas berjalan normal.',
        'DILARANG mengirim pesan Telegram, memproduksi video, mengunggah media, memublikasikan, atau menjadwalkan konten apa pun.',
        '',
        `Pesan uji admin: ${parsed.data.message}`,
      ].join('\n');

      const created = await createAgentTask({
        workspaceId: wsId,
        agentId: agent.id,
        sessionId: null,
        source: 'admin_ui',
        taskType: 'connectivity_test',
        telegramChatId: null,
        telegramUserId: null,
        telegramMessageId: null,
        instruction: safeInstruction,
        attachments: [],
        contextSnapshot: [],
        resultPayload: {
          is_connectivity_test: true,
          no_side_effects: true,
          original_message: parsed.data.message,
          initiated_by: req.session!.email,
        },
        priority: 90,
        maxAttempts: 1,
        strictPersistence: true,
      });

      res.status(201).json({
        ok: true,
        task: created.task,
        diagnostics: buildWorkerTestDiagnostics(created.task),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal membuat tugas uji worker terisolasi.');
    }
  });

  router.get('/telegram/router/worker-test/:taskId', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.taskId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID tugas uji worker tidak valid.' });
      return;
    }
    try {
      const wsId = req.session!.workspaceId;
      const task = await getAgentTaskByIdWorkspace(wsId, idCheck.data);
      if (!task || task.source !== 'admin_ui') {
        res.status(404).json({ error: 'Tugas uji worker tidak ditemukan.' });
        return;
      }
      res.json({
        ok: true,
        task,
        diagnostics: buildWorkerTestDiagnostics(task),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat status tugas uji worker.');
    }
  });

  router.post('/telegram/router/worker-test/:taskId/cancel', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.taskId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID tugas uji worker tidak valid.' });
      return;
    }
    try {
      const wsId = req.session!.workspaceId;
      const existing = await getAgentTaskByIdWorkspace(wsId, idCheck.data);
      if (!existing || existing.source !== 'admin_ui') {
        res.status(404).json({ error: 'Tugas uji worker tidak ditemukan.' });
        return;
      }
      const cancelled = await cancelAgentTask({
        workspaceId: wsId,
        taskId: idCheck.data,
        reason: 'Dibatalkan oleh Super Admin dari panel Pengujian Koneksi Agen',
      });
      if (!cancelled.ok) {
        res.status(cancelled.status).json({ error: cancelled.error });
        return;
      }
      res.json({
        ok: true,
        task: cancelled.task,
        diagnostics: buildWorkerTestDiagnostics(cancelled.task),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal membatalkan tugas uji worker.');
    }
  });

  router.get('/agents/:id/tasks', async (req: AuthedRequest, res) => {
    try {
      const wsId = req.session!.workspaceId;
      const agentId = req.params.id;
      const status = typeof req.query.status === 'string' ? req.query.status : undefined;
      const sinceIso = parseSinceParam(req.query);
      const pagination = parsePaginationParams(req.query, 25, 100);
      const allTasks = await listAgentTasksAsync({
        workspaceId: wsId,
        agentId,
        status,
        since: sinceIso,
        skipSessions: true,
        limit: Math.min(200, pagination.offset + pagination.limit),
      });
      const tasks = allTasks.slice(pagination.offset, pagination.offset + pagination.limit);
      const counts = await getAgentTaskSummaryCountsAsync(wsId, agentId);
      const syncCursor = tasks.reduce<string | null>(
        (max, t) => (t.updated_at && (!max || t.updated_at > max) ? t.updated_at : max),
        sinceIso
      );
      setCacheDiagnosticsHeaders(res, {
        cacheKey: `refresh_agent_tasks:${wsId}:${agentId}`,
        limit: pagination.limit,
        count: tasks.length,
        since: sinceIso,
      });
      sendJsonWithEtag(
        req,
        res,
        {
          tasks,
          counts,
          pagination: buildPaginationMeta(allTasks.length, pagination),
          syncCursor,
        },
        10
      );
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat antrean tugas AI Agent.');
    }
  });

  router.post('/agents/:id/tasks/:taskId/retry', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const result = await retryAgentTaskAdmin({ workspaceId: wsId, taskId: req.params.taskId });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, task: result.task });
  });

  router.post('/agents/:id/tasks/:taskId/cancel', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Dibatalkan oleh Super Admin';
    const result = await cancelAgentTask({
      workspaceId: wsId,
      taskId: req.params.taskId,
      agentId: req.params.id,
      reason,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    res.json({ ok: true, task: result.task });
  });

  router.get('/agents/:id/sessions', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const agentId = req.params.id;
    await refreshAgentTasksFromSupabase(wsId, agentId);
    const sessions = await listAgentConversationSessions(wsId, agentId, 50);
    res.json({ sessions });
  });

  router.post('/agents/:id/sessions/:sessionId/reset', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const out = await resetConversationSession({
      workspaceId: wsId,
      sessionId: req.params.sessionId,
      agentId: req.params.id,
    });
    res.json({ ok: true, resetCount: out.resetCount, newSession: out.newSession });
  });

  router.get('/agents/:id/connector-guide', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const apiBaseUrl = `${getTrustedProductionUrl(wsId) || getPreviewOrigin(req)}/api/v1`;
    const detail = await getWorkspaceAgentDetail({
      workspaceId: wsId,
      agentId: req.params.id,
      apiBaseUrl,
    });
    if (!detail.ok) {
      res.status(detail.httpStatus).json({ error: detail.error });
      return;
    }
    const connectorGuide = generateMuseConnectorGuide({ agent: detail.agent, apiBaseUrl });
    res.json({ ok: true, agentName: detail.agent.name, connectorGuide });
  });

  // =========================================================================
  // LEGACY AGENT DATA MIGRATION (SUPER ADMIN ONLY — SAFE, IDEMPOTENT, AUDITED)
  // =========================================================================
  router.get('/agents/:id/legacy-migration/scan', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    try {
      const result = await scanLegacyRecordsForAgent({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json(result.scan);
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal memindai data historis agen.') });
    }
  });

  router.post('/agents/:id/legacy-migration/execute', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    const bodySchema = z.object({
      mediaAssetIds: z.array(z.string().uuid()).optional().default([]),
      postIds: z.array(z.string().uuid()).optional().default([]),
      publishJobIds: z.array(z.string().uuid()).optional().default([]),
      includeRelatedRecords: z.boolean().optional().default(true),
      allowAmbiguous: z.boolean().optional().default(false),
    });
    const parsed = bodySchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload migrasi data lama tidak valid.', details: parsed.error.flatten() });
      return;
    }
    try {
      const result = await executeLegacyAgentMigration({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
        actorId: req.session!.userId,
        mediaAssetIds: parsed.data.mediaAssetIds,
        postIds: parsed.data.postIds,
        publishJobIds: parsed.data.publishJobIds,
        includeRelatedRecords: parsed.data.includeRelatedRecords,
        allowAmbiguous: parsed.data.allowAmbiguous,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal menjalankan migrasi data lama.') });
    }
  });

  // =========================================================================
  // PHASE 4: CONTENT PRODUCTION & PUBLISHING CONTROL CENTER
  // =========================================================================

  // --- Feature Flags ---
  router.get('/settings/phase4-flags', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    try {
      const flags = await refreshPhase4FeatureFlagsFromSupabase(wsId);
      res.json({ flags, providers: listPublishingProviders() });
    } catch {
      res.json({ flags: getPhase4FeatureFlags(wsId), providers: listPublishingProviders() });
    }
  });

  router.put('/settings/phase4-flags', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const schema = z.object({
      contentPipeline: z.boolean().optional(),
      interactiveContentCards: z.boolean().optional(),
      revisionWorkflow: z.boolean().optional(),
      batchPublishing: z.boolean().optional(),
      contentCalendar: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload feature flags Phase 4 tidak valid.' });
      return;
    }
    try {
      const flags = await savePhase4FeatureFlags(wsId, parsed.data);
      res.json({ ok: true, flags });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan pengaturan feature flags Phase 4.');
    }
  });

  // --- Agent Pause / Resume / Capabilities ---
  router.post('/agents/:id/pause', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.slice(0, 300) : null;
    try {
      const result = await pauseWorkspaceAgent({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
        reason,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json({ ok: true, agent: result.agent });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal menjeda AI Agent.') });
    }
  });

  router.post('/agents/:id/resume', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    try {
      const result = await resumeWorkspaceAgent({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json({ ok: true, agent: result.agent });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal melanjutkan AI Agent.') });
    }
  });

  router.patch('/agents/:id/capabilities', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID AI Agent tidak valid.' });
      return;
    }
    const schema = z.object({
      capabilities: z.record(z.string(), z.boolean()),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload kapabilitas agen tidak valid.' });
      return;
    }
    try {
      const result = await updateAgentCapabilities({
        workspaceId: req.session!.workspaceId,
        agentId: idCheck.data,
        capabilities: parsed.data.capabilities,
      });
      if (!result.ok) {
        res.status(result.httpStatus).json({ error: result.error, errorCode: result.errorCode });
        return;
      }
      res.json({ ok: true, agent: result.agent });
    } catch (err) {
      res.status(500).json({ error: sanitizeAgentError(err, 'Gagal memperbarui kapabilitas AI Agent.') });
    }
  });

  // --- Content Projects ---
  router.get('/projects', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const pagination = parsePaginationParams(req.query, 50, 100);
    try {
      const allProjects = await listContentProjects(wsId, {
        agentId: typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
        includeArchived: req.query.includeArchived === '1' || req.query.includeArchived === 'true',
      });
      const projects = allProjects.slice(pagination.offset, pagination.offset + pagination.limit);
      res.json({
        projects,
        pagination: buildPaginationMeta(allProjects.length, pagination),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat daftar proyek konten.');
    }
  });

  router.post('/projects', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const schema = z.object({
      name: z.string().min(1).max(160),
      description: z.string().max(2000).optional(),
      agentId: z.string().uuid().nullable().optional(),
      defaultAccountGroupId: z.string().uuid().nullable().optional(),
      defaultAccountIds: z.array(z.string().uuid()).optional(),
      defaultHashtags: z.string().max(1000).optional(),
      workspaceType: z.string().max(64).optional(),
      productionMetadata: z.record(z.string(), z.unknown()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload proyek tidak valid.', details: parsed.error.flatten() });
      return;
    }
    try {
      const created = await createContentProject({ workspaceId: wsId, ...parsed.data });
      if (!created.ok) {
        res.status(created.status).json({ error: created.error });
        return;
      }
      res.status(201).json({ ok: true, project: created.project });
    } catch (err) {
      sendRouteError(res, err, 'Gagal membuat proyek produksi.');
    }
  });

  router.get('/projects/:id', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID proyek tidak valid.' });
      return;
    }
    try {
      await listContentProjects(req.session!.workspaceId, { includeArchived: true });
      const project = getContentProjectLocal(req.session!.workspaceId, idCheck.data);
      if (!project) {
        res.status(404).json({ error: 'Proyek tidak ditemukan.' });
        return;
      }
      res.json({ project });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat detail proyek.');
    }
  });

  router.patch('/projects/:id', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID proyek tidak valid.' });
      return;
    }
    const schema = z.object({
      name: z.string().min(1).max(160).optional(),
      description: z.string().max(2000).optional(),
      agentId: z.string().uuid().nullable().optional(),
      defaultAccountGroupId: z.string().uuid().nullable().optional(),
      defaultAccountIds: z.array(z.string().uuid()).optional(),
      defaultHashtags: z.string().max(1000).optional(),
      status: z.enum(['active', 'paused', 'completed', 'archived']).optional(),
      workspaceType: z.string().max(64).optional(),
      productionMetadata: z.record(z.string(), z.unknown()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload pembaruan proyek tidak valid.' });
      return;
    }
    try {
      const updated = await updateContentProject({
        workspaceId: req.session!.workspaceId,
        projectId: idCheck.data,
        ...parsed.data,
      });
      if (!updated.ok) {
        res.status(updated.status).json({ error: updated.error });
        return;
      }
      res.json({ ok: true, project: updated.project });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memperbarui proyek.');
    }
  });

  router.post('/projects/:id/archive', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID proyek tidak valid.' });
      return;
    }
    try {
      const updated = await updateContentProject({
        workspaceId: req.session!.workspaceId,
        projectId: idCheck.data,
        status: 'archived',
      });
      if (!updated.ok) {
        res.status(updated.status).json({ error: updated.error });
        return;
      }
      res.json({ ok: true, project: updated.project });
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengarsipkan proyek.');
    }
  });

  // --- Content Items & Pipeline ---
  router.get('/content-items', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const sinceIso = parseSinceParam(req.query);
    const pagination = parsePaginationParams(req.query, 30, 150);
    try {
      const rawAllItems = await listContentItems(wsId, {
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
        agentId: typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
        projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
        batchId: typeof req.query.batchId === 'string' ? req.query.batchId : undefined,
        stage: typeof req.query.stage === 'string' ? req.query.stage : undefined,
        reviewStatus: typeof req.query.reviewStatus === 'string' ? req.query.reviewStatus : undefined,
        includeArchived: req.query.includeArchived === '1' || req.query.includeArchived === 'true',
      });
      const allItems = sinceIso
        ? rawAllItems.filter((it) => String(it.updated_at || it.created_at || '') > sinceIso)
        : rawAllItems;
      const items = allItems.slice(pagination.offset, pagination.offset + pagination.limit);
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
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat daftar konten pipeline.');
    }
  });

  router.post('/content-items', async (req: AuthedRequest, res) => {
    const wsId = req.session!.workspaceId;
    const schema = z.object({
      title: z.string().min(1).max(200),
      projectId: z.string().uuid().nullable().optional(),
      batchId: z.string().uuid().nullable().optional(),
      agentId: z.string().uuid().nullable().optional(),
      mediaAssetId: z.string().uuid().nullable().optional(),
      caption: z.string().max(5000).optional(),
      hashtags: z.string().max(1500).optional(),
      platformCaptions: z.record(z.string(), z.string()).optional(),
      targetAccountIds: z.array(z.string().uuid()).optional(),
      privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional(),
      pipelineStage: z.enum(PIPELINE_STAGES).optional(),
      productionMetadata: z.record(z.string(), z.unknown()).optional(),
      changeSummary: z.string().max(500).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload item konten tidak valid.', details: parsed.error.flatten() });
      return;
    }
    try {
      const created = await createContentItem({
        workspaceId: wsId,
        ...parsed.data,
        createdByType: 'super_admin',
        createdById: req.session!.userId,
      });
      if (!created.ok) {
        res.status(created.status).json({ error: created.error, code: created.code });
        return;
      }
      res.status(201).json({ ok: true, item: created.item });
    } catch (err) {
      sendRouteError(res, err, 'Gagal membuat item konten.');
    }
  });

  router.get('/content-items/:id', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID item konten tidak valid.' });
      return;
    }
    try {
      const detail = await getContentItemDetail(req.session!.workspaceId, idCheck.data);
      if (!detail) {
        res.status(404).json({ error: 'Item konten tidak ditemukan.' });
        return;
      }
      res.json(detail);
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat detail item konten.');
    }
  });

  router.patch('/content-items/:id', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID item konten tidak valid.' });
      return;
    }
    const schema = z.object({
      title: z.string().min(1).max(200).optional(),
      caption: z.string().max(5000).optional(),
      hashtags: z.string().max(1500).optional(),
      platformCaptions: z.record(z.string(), z.string()).optional(),
      targetAccountIds: z.array(z.string().uuid()).optional(),
      privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional(),
      projectId: z.string().uuid().nullable().optional(),
      batchId: z.string().uuid().nullable().optional(),
      pipelineStage: z.enum(PIPELINE_STAGES).optional(),
      productionMetadata: z.record(z.string(), z.unknown()).optional(),
      scheduledAt: z.string().nullable().optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload pembaruan konten tidak valid.', details: parsed.error.flatten() });
      return;
    }
    try {
      const updated = await updateContentItem({
        workspaceId: req.session!.workspaceId,
        contentItemId: idCheck.data,
        actor: 'admin',
        ...parsed.data,
      });
      if (!updated.ok) {
        res.status(updated.status).json({ error: updated.error, code: updated.code });
        return;
      }
      res.json({ ok: true, item: updated.item, supersededApprovals: updated.supersededApprovals });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memperbarui item konten.');
    }
  });

  const handleAdminReviewApprove = async (req: AuthedRequest, res: Response) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID item konten tidak valid.' });
      return;
    }
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 1000) : undefined;
    try {
      const out = await approveContentReview({
        workspaceId: req.session!.workspaceId,
        contentItemId: idCheck.data,
        actorName: req.session!.email || 'Super Admin',
        notes,
      });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error });
        return;
      }
      res.json({ ok: true, item: out.item });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyetujui review konten.');
    }
  };
  router.post('/content-items/:id/review-approve', handleAdminReviewApprove);
  router.post('/content-items/:id/review', handleAdminReviewApprove);

  router.post('/content-items/:id/versions', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID item konten tidak valid.' });
      return;
    }
    const schema = z.object({
      mediaAssetId: z.string().uuid(),
      changeSummary: z.string().max(500).optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'mediaAssetId wajib valid.' });
      return;
    }
    try {
      const out = await registerMediaVersion({
        workspaceId: req.session!.workspaceId,
        contentItemId: idCheck.data,
        mediaAssetId: parsed.data.mediaAssetId,
        changeSummary: parsed.data.changeSummary,
        createdByType: 'super_admin',
        createdById: req.session!.userId,
        metadata: parsed.data.metadata,
      });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error });
        return;
      }
      res.status(201).json({ ok: true, version: out.version, supersededApprovals: out.supersededApprovals });
    } catch (err) {
      sendRouteError(res, err, 'Gagal mendaftarkan versi media baru.');
    }
  });

  router.post('/content-items/:id/versions/:versionNumber/restore', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    const versionNumber = Number(req.params.versionNumber);
    if (!idCheck.success || !Number.isInteger(versionNumber) || versionNumber < 1) {
      res.status(400).json({ error: 'Parameter item konten atau nomor versi tidak valid.' });
      return;
    }
    try {
      const out = await switchContentMediaVersion({
        workspaceId: req.session!.workspaceId,
        contentItemId: idCheck.data,
        versionNumber,
      });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error });
        return;
      }
      res.json({ ok: true, version: out.version, supersededApprovals: out.supersededApprovals });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memulihkan versi media.');
    }
  });

  router.post('/content-items/:id/revisions', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID item konten tidak valid.' });
      return;
    }
    const schema = z.object({
      instructions: z.string().min(3).max(4000),
      sourceVersionNumber: z.number().int().min(1).optional(),
      references: z
        .array(
          z.object({
            label: z.string().max(120).optional(),
            url: z.string().max(1000).optional(),
            note: z.string().max(500).optional(),
          })
        )
        .optional(),
      forceLegacyChatDispatch: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Instruksi revisi minimal 3 karakter.' });
      return;
    }
    try {
      const out = await createContentRevision({
        workspaceId: req.session!.workspaceId,
        contentItemId: idCheck.data,
        instructions: parsed.data.instructions,
        sourceVersionNumber: parsed.data.sourceVersionNumber,
        references: parsed.data.references,
        requestedByType: 'super_admin',
        requestedById: req.session!.userId,
        forceLegacyChatDispatch: parsed.data.forceLegacyChatDispatch,
      });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error });
        return;
      }
      res.status(201).json(out);
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengirim permintaan revisi.');
    }
  });

  router.post('/content-items/:id/publish', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID item konten tidak valid.' });
      return;
    }
    const schema = z.object({
      mode: z.enum(['now', 'scheduled', 'draft']).default('now'),
      scheduledAt: z.string().nullable().optional(),
      accountIds: z.array(z.string().uuid()).optional(),
      caption: z.string().max(5000).optional(),
      hashtags: z.string().max(1500).optional(),
      platformCaptions: z.record(z.string(), z.string()).optional(),
      privacyStatus: z.enum(['public', 'unlisted', 'private', 'followers_only']).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload publikasi konten tidak valid.' });
      return;
    }
    try {
      const out = await publishOrScheduleContentItem({
        workspaceId: req.session!.workspaceId,
        contentItemId: idCheck.data,
        mode: parsed.data.mode,
        scheduledAt: parsed.data.scheduledAt ?? null,
        accountIds: parsed.data.accountIds,
        caption: parsed.data.caption,
        hashtags: parsed.data.hashtags,
        platformCaptions: parsed.data.platformCaptions,
        privacyStatus: parsed.data.privacyStatus,
        actorType: 'super_admin',
        actorId: req.session!.userId,
      });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error, code: out.code });
        return;
      }
      res.json(out);
    } catch (err) {
      sendRouteError(res, err, 'Gagal mempublikasikan atau menjadwalkan konten.');
    }
  });

  router.post('/content-items/:id/retry-failed', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID item konten tidak valid.' });
      return;
    }
    try {
      const detail = await getContentItemDetail(req.session!.workspaceId, idCheck.data);
      if (!detail || !detail.item.latest_post_id) {
        res.status(404).json({ error: 'Item konten belum memiliki post publikasi untuk dicoba ulang.' });
        return;
      }
      const out = await retryFailedTargetsOnly({
        workspaceId: req.session!.workspaceId,
        postId: detail.item.latest_post_id,
      });
      if (!out.ok) {
        res.status(400).json({ error: out.error });
        return;
      }
      res.json({
        ok: true,
        retriedCount: out.retriedJobIds.length,
        retriedJobIds: out.retriedJobIds,
        skippedPublishedCount: out.skippedPublishedCount,
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengulang target yang gagal.');
    }
  });

  router.post('/content-items/:id/send-telegram-card', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID item konten tidak valid.' });
      return;
    }
    const wsId = req.session!.workspaceId;
    const requestedChatId = typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '';
    const tgCfg = db
      .prepare(`SELECT chat_id FROM telegram_configs WHERE workspace_id = ? LIMIT 1`)
      .get(wsId) as { chat_id: string | null } | undefined;
    const targetChatId = requestedChatId || tgCfg?.chat_id || '';
    if (!targetChatId) {
      res.status(400).json({ error: 'Chat ID Telegram belum dikonfigurasi pada halaman Integrasi.' });
      return;
    }
    try {
      const out = await sendInteractiveContentCard({
        workspaceId: wsId,
        contentItemId: idCheck.data,
        chatId: targetChatId,
      });
      if (!out.ok) {
        res.status(400).json({ error: out.error || 'Gagal mengirim kartu konten ke Telegram.' });
        return;
      }
      res.json(out);
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengirim Kartu Konten Interaktif ke Telegram.');
    }
  });

  // --- Partial Publish Retry (Per-Post, Failed Targets Only) ---
  router.post('/posts/:postId/retry-failed', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.postId);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID post tidak valid.' });
      return;
    }
    try {
      const out = await retryFailedTargetsOnly({
        workspaceId: req.session!.workspaceId,
        postId: idCheck.data,
      });
      if (!out.ok) {
        res.status(400).json({ error: out.error });
        return;
      }
      res.json({
        ok: true,
        retriedCount: out.retriedJobIds.length,
        retriedJobIds: out.retriedJobIds,
        skippedPublishedCount: out.skippedPublishedCount,
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengulang target publikasi yang gagal.');
    }
  });

  // --- Content Batches ---
  router.get('/batches', async (req: AuthedRequest, res) => {
    const pagination = parsePaginationParams(req.query, 50, 100);
    try {
      const allBatches = await listContentBatches(req.session!.workspaceId, {
        projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
        agentId: typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
      });
      const batches = allBatches.slice(pagination.offset, pagination.offset + pagination.limit);
      res.json({
        batches,
        pagination: buildPaginationMeta(allBatches.length, pagination),
      });
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat daftar batch konten.');
    }
  });

  router.post('/batches', async (req: AuthedRequest, res) => {
    const schema = z.object({
      name: z.string().min(1).max(160),
      description: z.string().max(1500).optional(),
      projectId: z.string().uuid().nullable().optional(),
      agentId: z.string().uuid().nullable().optional(),
      defaultAccountGroupId: z.string().uuid().nullable().optional(),
      targetAccountIds: z.array(z.string().uuid()).optional(),
      scheduleMode: z.enum(['now', 'scheduled', 'interval', 'draft']).optional(),
      scheduleStartAt: z.string().nullable().optional(),
      intervalMinutes: z.number().int().min(5).max(10080).optional(),
      contentItemIds: z.array(z.string().uuid()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload batch konten tidak valid.' });
      return;
    }
    try {
      const out = await createContentBatch({ workspaceId: req.session!.workspaceId, ...parsed.data });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error });
        return;
      }
      res.status(201).json({ ok: true, batch: out.batch });
    } catch (err) {
      sendRouteError(res, err, 'Gagal membuat batch konten.');
    }
  });

  router.post('/batches/:id/items', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID batch tidak valid.' });
      return;
    }
    const schema = z.object({ contentItemIds: z.array(z.string().uuid()).min(1) });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'contentItemIds wajib berisi minimal satu item.' });
      return;
    }
    try {
      const assignedCount = await assignItemsToBatch(
        req.session!.workspaceId,
        idCheck.data,
        parsed.data.contentItemIds
      );
      res.json({ ok: true, assignedCount });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menambahkan item ke batch.');
    }
  });

  const handleBatchApprovalPreview = async (req: AuthedRequest, res: Response) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID batch tidak valid.' });
      return;
    }
    const src = req.method === 'GET' ? req.query : req.body || {};
    const modeRaw = typeof src.mode === 'string' ? src.mode : 'interval';
    const mode = (['now', 'scheduled', 'interval'].includes(modeRaw) ? modeRaw : 'interval') as
      | 'now'
      | 'scheduled'
      | 'interval';
    const scheduleStartAt = typeof src.scheduleStartAt === 'string' ? src.scheduleStartAt : null;
    const intervalMinutes = src.intervalMinutes ? Number(src.intervalMinutes) : undefined;
    const targetAccountIds = Array.isArray(src.targetAccountIds)
      ? (src.targetAccountIds as string[]).filter((s) => typeof s === 'string')
      : undefined;

    try {
      const preview = await buildBatchApprovalPreview({
        workspaceId: req.session!.workspaceId,
        batchId: idCheck.data,
        mode,
        scheduleStartAt,
        intervalMinutes,
        targetAccountIds,
      });
      if (!preview) {
        res.status(404).json({ error: 'Batch konten tidak ditemukan.' });
        return;
      }
      res.json(preview);
    } catch (err) {
      sendRouteError(res, err, 'Gagal membangun pratinjau persetujuan batch.');
    }
  };
  router.get('/batches/:id/approval-preview', handleBatchApprovalPreview);
  router.post('/batches/:id/approval-preview', handleBatchApprovalPreview);

  router.post('/batches/:id/action', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID batch tidak valid.' });
      return;
    }
    const schema = z.object({
      action: z.enum(['approve_review', 'publish_now', 'schedule_interval', 'cancel']),
      scheduleStartAt: z.string().nullable().optional(),
      intervalMinutes: z.number().int().min(5).max(10080).optional(),
      targetAccountIds: z.array(z.string().uuid()).optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Payload aksi batch tidak valid.' });
      return;
    }
    try {
      const out = await executeBatchAction({
        workspaceId: req.session!.workspaceId,
        batchId: idCheck.data,
        action: parsed.data.action,
        actorName: req.session!.email || 'Super Admin',
        scheduleStartAt: parsed.data.scheduleStartAt ?? null,
        intervalMinutes: parsed.data.intervalMinutes,
        targetAccountIds: parsed.data.targetAccountIds,
      });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error });
        return;
      }
      res.json(out);
    } catch (err) {
      sendRouteError(res, err, 'Gagal mengeksekusi aksi batch.');
    }
  });

  router.post('/batches/:id/approve-publish', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID batch tidak valid.' });
      return;
    }
    const mode = req.body?.mode === 'now' ? 'publish_now' : 'schedule_interval';
    try {
      const out = await executeBatchAction({
        workspaceId: req.session!.workspaceId,
        batchId: idCheck.data,
        action: mode,
        actorName: req.session!.email || 'Super Admin',
        scheduleStartAt: typeof req.body?.scheduleStartAt === 'string' ? req.body.scheduleStartAt : null,
        intervalMinutes: req.body?.intervalMinutes ? Number(req.body.intervalMinutes) : undefined,
        targetAccountIds: Array.isArray(req.body?.targetAccountIds) ? req.body.targetAccountIds : undefined,
      });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error });
        return;
      }
      res.json(out);
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyetujui publikasi batch.');
    }
  });

  router.post('/batches/:id/cancel', async (req: AuthedRequest, res) => {
    const idCheck = uuidParamSchema.safeParse(req.params.id);
    if (!idCheck.success) {
      res.status(400).json({ error: 'ID batch tidak valid.' });
      return;
    }
    try {
      const out = await executeBatchAction({
        workspaceId: req.session!.workspaceId,
        batchId: idCheck.data,
        action: 'cancel',
        actorName: req.session!.email || 'Super Admin',
      });
      if (!out.ok) {
        res.status(out.status).json({ error: out.error });
        return;
      }
      res.json(out);
    } catch (err) {
      sendRouteError(res, err, 'Gagal membatalkan batch.');
    }
  });

  // --- Content Calendar, Conflict Detection & Smart Slots ---
  router.get('/calendar', async (req: AuthedRequest, res) => {
    try {
      const data = await getContentCalendarEvents(req.session!.workspaceId, {
        from: typeof req.query.from === 'string' ? req.query.from : undefined,
        to: typeof req.query.to === 'string' ? req.query.to : undefined,
        agentId: typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
        projectId: typeof req.query.projectId === 'string' ? req.query.projectId : undefined,
        batchId: typeof req.query.batchId === 'string' ? req.query.batchId : undefined,
        platform: typeof req.query.platform === 'string' ? req.query.platform : undefined,
        accountId: typeof req.query.accountId === 'string' ? req.query.accountId : undefined,
        accountGroupId: typeof req.query.accountGroupId === 'string' ? req.query.accountGroupId : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
      });
      setCacheDiagnosticsHeaders(res, {
        cachePrefix: `phase4_hydrate:${req.session!.workspaceId}:`,
        count: data.events.length,
      });
      sendJsonWithEtag(req, res, data, 15);
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat kalender konten.');
    }
  });

  const handleCalendarConflicts = (req: AuthedRequest, res: Response) => {
    const src = req.method === 'GET' ? req.query : req.body || {};
    const accountIds = Array.isArray(src.accountIds)
      ? (src.accountIds as string[]).filter(Boolean)
      : typeof src.accountIds === 'string'
        ? src.accountIds.split(',').filter(Boolean)
        : [];
    const scheduledAt = typeof src.scheduledAt === 'string' ? src.scheduledAt : nowIso();
    const conflicts = detectScheduleConflicts({
      workspaceId: req.session!.workspaceId,
      accountIds,
      scheduledAt,
      windowMinutes: src.windowMinutes ? Number(src.windowMinutes) : 30,
      excludeContentItemId: typeof src.excludeContentItemId === 'string' ? src.excludeContentItemId : null,
    });
    res.json({ conflicts });
  };
  router.get('/calendar/conflicts', handleCalendarConflicts);
  router.post('/calendar/conflicts', handleCalendarConflicts);

  const handleCalendarSmartSlots = (req: AuthedRequest, res: Response) => {
    const src = req.method === 'GET' ? req.query : req.body || {};
    const accountIds = Array.isArray(src.accountIds)
      ? (src.accountIds as string[]).filter(Boolean)
      : typeof src.accountIds === 'string'
        ? src.accountIds.split(',').filter(Boolean)
        : [];
    const count = Math.min(10, Math.max(1, Number(src.count || 5)));
    const intervalMinutes = Math.min(720, Math.max(15, Number(src.minGapMinutes || src.intervalMinutes || 60)));
    const slots = suggestSmartSlots({
      workspaceId: req.session!.workspaceId,
      accountIds,
      count,
      intervalMinutes,
      startFromIso: typeof src.startFromIso === 'string' ? src.startFromIso : undefined,
    });
    res.json({
      slots,
      disclaimer:
        'Saran slot dihitung dari kekosongan jadwal antrean lokal & riwayat jam terbit workspace — bukan prediksi algoritma platform sosial.',
    });
  };
  router.get('/calendar/smart-slots', handleCalendarSmartSlots);
  router.post('/calendar/smart-slots', handleCalendarSmartSlots);

  router.post('/calendar/reschedule', async (req: AuthedRequest, res) => {
    const schema = z.object({
      jobId: z.string().uuid(),
      scheduledFor: z.string().min(10),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'jobId dan scheduledFor wajib diisi.' });
      return;
    }
    const wsId = req.session!.workspaceId;
    const parsedDate = new Date(parsed.data.scheduledFor);
    if (Number.isNaN(parsedDate.getTime()) || parsedDate.getTime() <= Date.now()) {
      res.status(400).json({ error: 'Waktu penjadwalan ulang harus berada di masa depan.' });
      return;
    }
    const nextIso = parsedDate.toISOString();
    const job = db
      .prepare(
        `SELECT id, post_id, social_account_id, status FROM publish_jobs
         WHERE workspace_id = ? AND id = ? LIMIT 1`
      )
      .get(wsId, parsed.data.jobId) as
      | { id: string; post_id: string; social_account_id: string; status: string }
      | undefined;

    if (!job) {
      res.status(404).json({ error: 'Tugas publikasi tidak ditemukan.' });
      return;
    }
    if (!['Scheduled', 'Queued', 'Retry Scheduled', 'Draft'].includes(job.status)) {
      res.status(409).json({
        error: `Tugas dengan status "${job.status}" tidak dapat dijadwalkan ulang.`,
      });
      return;
    }

    const ts = nowIso();
    db.prepare(
      `UPDATE publish_jobs SET status = 'Scheduled', scheduled_for = ?, updated_at = ?
       WHERE workspace_id = ? AND id = ?`
    ).run(nextIso, ts, wsId, job.id);

    try {
      await syncPublishJobRowAuthoritative(job.id);
    } catch (err) {
      sendRouteError(res, err, 'Gagal menyimpan jadwal baru ke Supabase.');
      return;
    }

    const conflicts = detectScheduleConflicts({
      workspaceId: wsId,
      accountIds: [job.social_account_id],
      scheduledAt: nextIso,
      excludePostId: job.post_id,
    });

    res.json({ ok: true, jobId: job.id, scheduledFor: nextIso, conflicts });
  });

  // --- Production Monitor ---
  router.get('/production/monitor', async (req: AuthedRequest, res) => {
    try {
      const wsId = req.session!.workspaceId;
      const snapshot = await getProductionMonitorSnapshot(wsId, {
        agentId: typeof req.query.agentId === 'string' ? req.query.agentId : undefined,
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
      });
      setCacheDiagnosticsHeaders(res, {
        cacheKey: `prod_monitor_pull:${wsId}`,
        count: snapshot.recentTasks.length,
      });
      sendJsonWithEtag(req, res, snapshot, 10);
    } catch (err) {
      sendRouteError(res, err, 'Gagal memuat snapshot Production Monitor.');
    }
  });

  // --- Egress Diagnostics (Hourly in-memory aggregates, zero DB writes) ---
  router.get('/diagnostics/egress', (req: AuthedRequest, res) => {
    const rawLimit = Number(req.query.top);
    const topLimit = Number.isFinite(rawLimit) ? rawLimit : 10;
    const report = getEgressDiagnosticsReport(topLimit);
    res.json({
      ...report,
      sharedCache: getSharedCacheStatus(),
    });
  });

  // --- Operational Log Retention (Non-destructive, 90-day default) ---
  router.get('/retention/status', (req: AuthedRequest, res) => {
    const rawDays = Number(req.query.retentionDays);
    const retentionDays = Number.isFinite(rawDays) ? rawDays : undefined;
    const egress = getEgressDiagnosticsReport(5);
    res.json({
      ...getRetentionStatus(req.session!.workspaceId, retentionDays),
      sharedCache: getSharedCacheStatus(),
      egress: {
        currentHour: egress.currentHour,
        totals24h: egress.totals24h,
        topContributors: egress.topContributors,
      },
    });
  });

  router.post('/retention/run', async (req: AuthedRequest, res) => {
    const schema = z.object({
      retentionDays: z.number().int().min(30).max(365).optional(),
      dryRun: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Parameter retensi tidak valid (retentionDays: 30–365).' });
      return;
    }
    try {
      const result = await runOperationalRetention({
        workspaceId: req.session!.workspaceId,
        retentionDays: parsed.data.retentionDays,
        dryRun: parsed.data.dryRun === true,
      });
      res.json({ ok: true, result });
    } catch (err) {
      sendRouteError(res, err, 'Gagal menjalankan pembersihan retensi log operasional.');
    }
  });

  return router;
}
