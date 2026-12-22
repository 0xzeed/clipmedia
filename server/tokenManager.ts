import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { db, newId, nowIso, PLATFORMS } from './db.ts';
import type { PlatformType } from './db.ts';
import { decryptSecret, encryptSecret, sha256Hex } from './crypto.ts';
import {
  classifyPostgrestError,
  createSupabaseAdminClient,
  getSupabasePublicConfig,
  sanitizeSupabaseErrorMessage,
} from './supabase.ts';
import { requireSupabaseAdminIfConfigured, SupabasePersistenceError } from './sync.ts';
import { runWithTtlDedup } from './httpUtils.ts';
import {
  discoverMetaManagedPages,
  discoverSingleMetaPageDirect,
  fetchLinkedInstagramForPage,
  inspectMetaUserTokenAndPermissions,
  isValidNumericMetaId,
  META_FACEBOOK_SCOPES,
  META_INSTAGRAM_SCOPES,
  META_MESSAGES,
  MetaOAuthError,
} from './metaOAuth.ts';
import type { DiscoveredMetaPage } from './metaOAuth.ts';
import {
  buildTikTokCapabilitySummaryIndonesian,
  buildTikTokUserInfoFields,
  evaluateTikTokScopeCapabilities,
  formatTikTokEndpointError,
  TIKTOK_OAUTH_TOKEN_URL,
  TIKTOK_USER_INFO_URL,
} from './tiktokOAuth.ts';

function throwPostgrestError(
  err: { code?: string; message?: string; details?: string; hint?: string } | null | undefined,
  contextLabel: string
): never {
  const pub = getSupabasePublicConfig();
  const classified = classifyPostgrestError(err, pub.projectHost, contextLabel);
  throw new SupabasePersistenceError({
    message: classified.error,
    httpStatus: classified.httpStatus,
    errorCode: classified.errorCode,
    errorCategory: classified.errorCategory,
  });
}

// ============================================================================
// STATUS TYPES & CONSTANTS
// ============================================================================

export type AccountConnectionStatus =
  | 'Connected'
  | 'Refreshing Token'
  | 'Token Expired'
  | 'Reconnection Required'
  | 'Insufficient Permissions'
  | 'Disconnected'
  | 'Approval Required'
  | 'Error';

export type AccountTokenHealthState =
  | 'connected_valid'
  | 'expired_refreshable'
  | 'refresh_failed'
  | 'reconnection_required'
  | 'policy_restricted';

export interface AccountTokenHealthInfo {
  state: AccountTokenHealthState;
  label: string;
  effectiveStatus: AccountConnectionStatus;
  accessTokenExpired: boolean;
  hasRefreshToken: boolean;
  refreshTokenExpired: boolean;
  autoRefreshable: boolean;
  policyRestricted: boolean;
  policyNote: string | null;
  lastError: string | null;
}

export type IntegrationStatus =
  | 'Not Configured'
  | 'Configured'
  | 'Authorization Required'
  | 'Connected'
  | 'Refreshing Token'
  | 'Token Expired'
  | 'Reconnection Required'
  | 'Insufficient Permissions'
  | 'Approval Required'
  | 'Disabled'
  | 'Error';

export type PlatformAuthErrorKind =
  | 'token_expired_or_invalid'
  | 'reconnection_required'
  | 'insufficient_permissions'
  | 'sandbox_or_policy'
  | 'transient'
  | 'unknown';

export interface ClassifiedPlatformError {
  kind: PlatformAuthErrorKind;
  retryAfterRefresh: boolean;
  retryable: boolean;
  actionRequired: boolean;
  accountStatus: AccountConnectionStatus | null;
  errorCode: string;
  userMessage: string;
}

export interface IntegrationConfigRecord {
  id: string;
  workspace_id: string;
  platform: PlatformType;
  client_id_encrypted: string | null;
  client_secret_encrypted: string | null;
  client_id_masked: string | null;
  client_secret_masked: string | null;
  is_enabled: number;
  status: string;
  scopes_json: string;
  config_metadata_json: string;
  last_tested_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface SocialAccountRecord {
  id: string;
  workspace_id: string;
  platform: PlatformType;
  platform_account_id: string;
  username: string | null;
  display_name: string;
  profile_picture_url: string | null;
  connection_status: string;
  is_default: number;
  token_expires_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  archived_at?: string | null;
  metadata_json: string;
  created_at: string;
  updated_at: string;
}

export interface OAuthCredentialRecord {
  id: string;
  workspace_id: string;
  social_account_id: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string | null;
  token_type: string;
  scope: string | null;
  expires_at: string | null;
  refresh_expires_at: string | null;
  rotated_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ValidTokenContext {
  socialAccountId: string;
  workspaceId: string;
  platform: PlatformType;
  accessToken: string;
  tokenFingerprint: string;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
  scope: string | null;
  refreshed: boolean;
  account: SocialAccountRecord;
  metadata: Record<string, unknown>;
}

export class PlatformTokenError extends Error {
  readonly code: string;
  readonly kind: PlatformAuthErrorKind;
  readonly accountStatus: AccountConnectionStatus | null;
  readonly retryable: boolean;
  readonly actionRequired: boolean;
  readonly httpStatus?: number;

  constructor(params: {
    message: string;
    code: string;
    kind: PlatformAuthErrorKind;
    accountStatus: AccountConnectionStatus | null;
    retryable: boolean;
    actionRequired: boolean;
    httpStatus?: number;
  }) {
    super(params.message);
    this.name = 'PlatformTokenError';
    this.code = params.code;
    this.kind = params.kind;
    this.accountStatus = params.accountStatus;
    this.retryable = params.retryable;
    this.actionRequired = params.actionRequired;
    this.httpStatus = params.httpStatus;
  }
}

// Proactive refresh windows per platform
const PROACTIVE_REFRESH_BUFFER_MS: Record<PlatformType, number> = {
  youtube: 5 * 60 * 1000, // 5 minutes before Google 1h expiry
  tiktok: 10 * 60 * 1000, // 10 minutes before TikTok 24h expiry
  facebook: 7 * 24 * 60 * 60 * 1000, // 7 days before 60-day long-lived Meta token expiry
  instagram: 7 * 24 * 60 * 60 * 1000, // 7 days before 60-day long-lived Meta token expiry
};

const CROSS_INSTANCE_LOCK_TTL_MS = 12_000;
const CROSS_INSTANCE_POLL_WINDOW_MS = 3_200;
const INSTANCE_OWNER_ID = `inst-${crypto.randomBytes(6).toString('hex')}`;

// In-process singleflight map to deduplicate simultaneous token refreshes for the same account
const inFlightRefreshes = new Map<string, Promise<ValidTokenContext>>();

// Optional override hook strictly for automated tests (defaults to real createSupabaseAdminClient)
let customAdminClientProvider: (() => SupabaseClient | null) | null = null;

export function __setTokenManagerAdminProviderForTest(
  provider: (() => SupabaseClient | null) | null
): void {
  customAdminClientProvider = provider;
}

function getAdminClient(): SupabaseClient | null {
  if (customAdminClientProvider) {
    return customAdminClientProvider();
  }
  return requireSupabaseAdminIfConfigured();
}

function getOptionalAdminClient(): SupabaseClient | null {
  if (customAdminClientProvider) {
    return customAdminClientProvider();
  }
  return createSupabaseAdminClient();
}

// ============================================================================
// SANITIZATION & METADATA HELPERS
// ============================================================================

export function safeJsonObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ...(raw as Record<string, unknown>) };
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore invalid json
    }
  }
  return {};
}

export function safeStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is string => typeof x === 'string');
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      // ignore
    }
  }
  return [];
}

/**
 * Strips any potential OAuth tokens, secrets, or Authorization headers from provider error strings
 * before persisting them to Supabase/SQLite or returning them to the frontend.
 */
export function sanitizeProviderError(raw: unknown, fallback = 'Autentikasi platform gagal.'): string {
  const text =
    raw instanceof Error
      ? raw.message
      : typeof raw === 'string'
      ? raw
      : raw != null
      ? String(raw)
      : '';

  if (!text.trim()) return fallback;

  const cleaned = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(access_token|refresh_token|client_secret|fb_exchange_token|appsecret_proof)=([^&\s"']+)/gi, '$1=[REDACTED]')
    .replace(/"(access_token|refresh_token|client_secret|id_token)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"')
    .replace(/\bya29\.[A-Za-z0-9._-]{12,}/g, '[REDACTED_TOKEN]')
    .replace(/\bEAA[A-Za-z0-9]{16,}/g, '[REDACTED_TOKEN]')
    .replace(/\bact\.[A-Za-z0-9._-]{12,}/g, '[REDACTED_TOKEN]')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned.length > 360 ? `${cleaned.slice(0, 357)}...` : cleaned;
}

export function mapAccountStatusForLegacyDb(status: AccountConnectionStatus): string {
  switch (status) {
    case 'Connected':
    case 'Token Expired':
    case 'Disconnected':
    case 'Approval Required':
    case 'Error':
      return status;
    case 'Refreshing Token':
      return 'Connected';
    case 'Reconnection Required':
      return 'Token Expired';
    case 'Insufficient Permissions':
      return 'Approval Required';
  }
}

export function mapIntegrationStatusForLegacyDb(status: IntegrationStatus): string {
  switch (status) {
    case 'Not Configured':
    case 'Configured':
    case 'Authorization Required':
    case 'Connected':
    case 'Token Expired':
    case 'Approval Required':
    case 'Disabled':
    case 'Error':
      return status;
    case 'Refreshing Token':
      return 'Connected';
    case 'Reconnection Required':
      return 'Token Expired';
    case 'Insufficient Permissions':
      return 'Approval Required';
  }
}

export function resolveEffectiveAccountStatus(
  connectionStatus: string,
  metadataInput?: unknown
): AccountConnectionStatus {
  const meta = safeJsonObject(metadataInput);
  const metaStatus = typeof meta.auth_status === 'string' ? meta.auth_status : null;
  const validRich: AccountConnectionStatus[] = [
    'Connected',
    'Refreshing Token',
    'Token Expired',
    'Reconnection Required',
    'Insufficient Permissions',
    'Disconnected',
    'Approval Required',
    'Error',
  ];
  if (metaStatus && validRich.includes(metaStatus as AccountConnectionStatus)) {
    // Only honor metadata override when DB had to fall back to a legacy status
    if (
      connectionStatus === mapAccountStatusForLegacyDb(metaStatus as AccountConnectionStatus) &&
      connectionStatus !== metaStatus
    ) {
      return metaStatus as AccountConnectionStatus;
    }
  }
  if (validRich.includes(connectionStatus as AccountConnectionStatus)) {
    return connectionStatus as AccountConnectionStatus;
  }
  return 'Error';
}

/**
 * Accurately evaluates the live authentication & token health state of a connected
 * social account by combining stored status, access/refresh token expiry timestamps,
 * refresh error diagnostics, and platform policy restrictions (e.g. TikTok Sandbox).
 *
 * Explicitly distinguishes:
 * - connected_valid       : OAuth connected and access token has not expired.
 * - expired_refreshable   : Access token passed token_expires_at, but a valid refresh
 *                           token exists so Token Manager will refresh automatically.
 * - refresh_failed        : Last token refresh attempt failed (transient/provider error).
 * - reconnection_required : Missing/expired/revoked refresh token or revoked consent.
 * - policy_restricted     : OAuth auth is valid, but platform policy (e.g. TikTok Sandbox /
 *                           unaudited client) restricts public posting — NOT an auth error.
 */
export function evaluateAccountTokenHealth(params: {
  platform: PlatformType | string;
  connectionStatus: string;
  tokenExpiresAt?: string | null;
  lastError?: string | null;
  metadataInput?: unknown;
  credential?: {
    hasRefreshToken: boolean;
    expiresAt?: string | null;
    refreshExpiresAt?: string | null;
  } | null;
  integrationConfigMetadata?: unknown;
  nowMs?: number;
}): AccountTokenHealthInfo {
  const now = params.nowMs ?? Date.now();
  const baseStatus = resolveEffectiveAccountStatus(params.connectionStatus, params.metadataInput);
  const meta = safeJsonObject(params.metadataInput);
  const intMeta = safeJsonObject(params.integrationConfigMetadata);

  const effectiveExpiresIso = params.credential?.expiresAt || params.tokenExpiresAt || null;
  const accessExpMs = parseIsoMs(effectiveExpiresIso);
  const accessTokenExpired = accessExpMs > 0 && accessExpMs <= now;

  const hasRefreshToken = Boolean(params.credential?.hasRefreshToken);
  const refreshExpMs = parseIsoMs(params.credential?.refreshExpiresAt);
  const refreshTokenExpired = refreshExpMs > 0 && refreshExpMs <= now;

  const platformStr = String(params.platform || '').toLowerCase();
  const supportsRefreshToken = platformStr === 'youtube' || platformStr === 'tiktok';
  const autoRefreshable = supportsRefreshToken && hasRefreshToken && !refreshTokenExpired;

  const lastErrorStr = (params.lastError || (typeof meta.last_refresh_error === 'string' ? meta.last_refresh_error : '') || '').trim();
  const isPolicyErrorText = /TIKTOK_SANDBOX_OR_POLICY|unaudited_client_can_only_post_to_private_accounts/i.test(
    `${lastErrorStr} ${String(meta.last_policy_error || '')}`
  );
  const isTikTokSandbox =
    platformStr === 'tiktok' &&
    (String(meta.tiktok_environment || '').toLowerCase() === 'sandbox' ||
      String(intMeta.tiktok_environment || '').toLowerCase() === 'sandbox' ||
      Boolean(meta.tiktok_publish_policy_restricted) ||
      isPolicyErrorText);

  const policyRestricted = isTikTokSandbox;
  const policyNote = policyRestricted
    ? 'Terbatas Kebijakan Platform TikTok (Sandbox / Unaudited Client — publikasi publik dibatasi oleh TikTok, autentikasi OAuth tetap valid).'
    : null;

  // 1. Explicit reconnection / disconnection / permission revocation
  if (
    baseStatus === 'Reconnection Required' ||
    baseStatus === 'Disconnected' ||
    baseStatus === 'Insufficient Permissions'
  ) {
    return {
      state: 'reconnection_required',
      label: baseStatus === 'Insufficient Permissions' ? 'Izin Tidak Mencukupi' : 'Perlu Hubungkan Ulang',
      effectiveStatus: baseStatus,
      accessTokenExpired,
      hasRefreshToken,
      refreshTokenExpired,
      autoRefreshable: false,
      policyRestricted,
      policyNote,
      lastError: lastErrorStr || null,
    };
  }

  // 2. Refresh token itself has expired on a refresh-based platform, or access token expired without any refresh token
  if (accessTokenExpired && !autoRefreshable) {
    return {
      state: 'reconnection_required',
      label: 'Perlu Hubungkan Ulang (Token Kedaluwarsa)',
      effectiveStatus: 'Reconnection Required',
      accessTokenExpired: true,
      hasRefreshToken,
      refreshTokenExpired,
      autoRefreshable: false,
      policyRestricted,
      policyNote,
      lastError:
        lastErrorStr ||
        (refreshTokenExpired
          ? 'Refresh token telah kedaluwarsa. Hubungkan ulang akun.'
          : 'Access token kedaluwarsa dan tidak memiliki refresh token aktif.'),
    };
  }

  // 3. Last refresh explicitly failed (non-policy error)
  if (
    (baseStatus === 'Error' || (baseStatus === 'Token Expired' && Boolean(lastErrorStr))) &&
    !isPolicyErrorText
  ) {
    return {
      state: 'refresh_failed',
      label: 'Gagal Refresh Token',
      effectiveStatus: baseStatus === 'Error' ? 'Error' : 'Token Expired',
      accessTokenExpired,
      hasRefreshToken,
      refreshTokenExpired,
      autoRefreshable,
      policyRestricted,
      policyNote,
      lastError: lastErrorStr || 'Gagal menyegarkan token akses platform.',
    };
  }

  // 4. Access token passed expiry, but valid refresh token exists -> honest 'expired_refreshable'
  if (accessTokenExpired && autoRefreshable) {
    return {
      state: 'expired_refreshable',
      label: policyRestricted
        ? 'Token Kedaluwarsa (Auto-Refresh Siap · Kebijakan Sandbox)'
        : 'Token Kedaluwarsa (Auto-Refresh Siap)',
      effectiveStatus: 'Token Expired',
      accessTokenExpired: true,
      hasRefreshToken: true,
      refreshTokenExpired: false,
      autoRefreshable: true,
      policyRestricted,
      policyNote,
      lastError: isPolicyErrorText ? null : lastErrorStr || null,
    };
  }

  // 5. Auth is connected & valid, but platform policy restricts publishing (e.g. TikTok Sandbox)
  if (policyRestricted) {
    return {
      state: 'policy_restricted',
      label: 'Terhubung · Terbatas Kebijakan Platform',
      effectiveStatus: 'Connected',
      accessTokenExpired: false,
      hasRefreshToken,
      refreshTokenExpired,
      autoRefreshable,
      policyRestricted: true,
      policyNote,
      lastError: null,
    };
  }

  // 6. Connected and valid
  return {
    state: 'connected_valid',
    label: 'Terhubung & Valid',
    effectiveStatus: baseStatus === 'Refreshing Token' ? 'Refreshing Token' : 'Connected',
    accessTokenExpired: false,
    hasRefreshToken,
    refreshTokenExpired,
    autoRefreshable,
    policyRestricted: false,
    policyNote: null,
    lastError: null,
  };
}

export function resolveEffectiveIntegrationStatus(
  status: string,
  configMetadataInput?: unknown
): IntegrationStatus {
  const meta = safeJsonObject(configMetadataInput);
  const metaStatus = typeof meta.auth_status === 'string' ? meta.auth_status : null;
  const validRich: IntegrationStatus[] = [
    'Not Configured',
    'Configured',
    'Authorization Required',
    'Connected',
    'Refreshing Token',
    'Token Expired',
    'Reconnection Required',
    'Insufficient Permissions',
    'Approval Required',
    'Disabled',
    'Error',
  ];
  if (metaStatus && validRich.includes(metaStatus as IntegrationStatus)) {
    if (
      status === mapIntegrationStatusForLegacyDb(metaStatus as IntegrationStatus) &&
      status !== metaStatus
    ) {
      return metaStatus as IntegrationStatus;
    }
  }
  if (validRich.includes(status as IntegrationStatus)) {
    return status as IntegrationStatus;
  }
  return 'Error';
}

function isCheckConstraintViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  const msg = String((err as { message?: string }).message || '');
  return code === '23514' || /violates check constraint/i.test(msg);
}

function parseIsoMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================================
// PROVIDER ERROR CLASSIFICATION (ALL 4 PLATFORMS)
// ============================================================================

export function classifyPlatformApiError(params: {
  platform: PlatformType;
  httpStatus?: number;
  rawBody?: string;
  parsedBody?: Record<string, unknown> | null;
  stage?: 'token_refresh' | 'api_call' | 'publish';
}): ClassifiedPlatformError {
  const { platform, httpStatus, stage = 'api_call' } = params;
  let parsed = params.parsedBody || null;
  if (!parsed && params.rawBody) {
    try {
      const candidate = JSON.parse(params.rawBody);
      if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
      }
    } catch {
      // non-JSON body
    }
  }

  const rawText = params.rawBody || (parsed ? JSON.stringify(parsed) : '');

  // ---- YOUTUBE (Google OAuth + YouTube Data API v3) ----
  if (platform === 'youtube') {
    const oauthErr = typeof parsed?.error === 'string' ? parsed.error : '';
    const oauthDesc = typeof parsed?.error_description === 'string' ? parsed.error_description : '';
    const apiErrObj =
      parsed?.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null;
    const apiErrMsg = typeof apiErrObj?.message === 'string' ? apiErrObj.message : '';
    const apiErrStatus = typeof apiErrObj?.status === 'string' ? apiErrObj.status : '';
    const firstReason =
      Array.isArray(apiErrObj?.errors) && apiErrObj.errors[0] && typeof apiErrObj.errors[0] === 'object'
        ? String((apiErrObj.errors[0] as Record<string, unknown>).reason || '')
        : '';

    const combined = `${oauthErr} ${oauthDesc} ${apiErrStatus} ${firstReason} ${apiErrMsg} ${rawText}`;

    if (
      oauthErr === 'invalid_grant' ||
      oauthErr === 'unauthorized_client' ||
      /token has been expired or revoked|invalid_grant|refresh token.*invalid/i.test(combined)
    ) {
      return {
        kind: 'reconnection_required',
        retryAfterRefresh: false,
        retryable: false,
        actionRequired: true,
        accountStatus: 'Reconnection Required',
        errorCode: 'YOUTUBE_RECONNECTION_REQUIRED',
        userMessage: sanitizeProviderError(
          'Akses OAuth YouTube telah dicabut atau refresh token kedaluwarsa. Hubungkan ulang akun YouTube di halaman Akun.',
          'Otorisasi ulang YouTube diperlukan.'
        ),
      };
    }

    if (
      oauthErr === 'invalid_client' ||
      /invalid_client|deleted_client/i.test(combined)
    ) {
      return {
        kind: 'reconnection_required',
        retryAfterRefresh: false,
        retryable: false,
        actionRequired: true,
        accountStatus: 'Error',
        errorCode: 'YOUTUBE_INVALID_CLIENT',
        userMessage: 'Kredensial Google OAuth Client ID atau Client Secret tidak valid. Periksa pengaturan integrasi YouTube.',
      };
    }

    if (
      httpStatus === 401 ||
      apiErrStatus === 'UNAUTHENTICATED' ||
      firstReason === 'authError' ||
      /invalid authentication credentials|invalid credentials|expected oauth 2 access token/i.test(combined)
    ) {
      return {
        kind: 'token_expired_or_invalid',
        retryAfterRefresh: stage !== 'token_refresh',
        retryable: false,
        actionRequired: true,
        accountStatus: 'Token Expired',
        errorCode: 'YOUTUBE_AUTH_401',
        userMessage: sanitizeProviderError(
          apiErrMsg || 'Kredensial akses YouTube kedaluwarsa atau tidak valid (HTTP 401).',
          'Token akses YouTube tidak valid.'
        ),
      };
    }

    if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded/i.test(combined) || httpStatus === 429) {
      return {
        kind: 'transient',
        retryAfterRefresh: false,
        retryable: true,
        actionRequired: false,
        accountStatus: null,
        errorCode: 'YOUTUBE_QUOTA_OR_RATE_LIMIT',
        userMessage: sanitizeProviderError(
          apiErrMsg || 'Kuota atau batas permintaan YouTube Data API v3 tercapai sementara.',
          'Batas permintaan YouTube tercapai.'
        ),
      };
    }

    if (
      httpStatus === 403 ||
      /insufficientPermissions|insufficient authentication scopes|youtubeSignupRequired|accessNotConfigured|forbidden/i.test(
        combined
      )
    ) {
      return {
        kind: 'insufficient_permissions',
        retryAfterRefresh: false,
        retryable: false,
        actionRequired: true,
        accountStatus: 'Insufficient Permissions',
        errorCode: 'YOUTUBE_INSUFFICIENT_PERMISSIONS',
        userMessage: sanitizeProviderError(
          apiErrMsg ||
            'Izin YouTube Data API v3 (youtube.upload / youtube.readonly) belum memadai atau channel belum memenuhi syarat. Hubungkan ulang akun dengan izin lengkap.',
          'Izin YouTube tidak mencukupi.'
        ),
      };
    }

    if (httpStatus && httpStatus >= 500) {
      return {
        kind: 'transient',
        retryAfterRefresh: false,
        retryable: true,
        actionRequired: false,
        accountStatus: null,
        errorCode: `YOUTUBE_HTTP_${httpStatus}`,
        userMessage: sanitizeProviderError(apiErrMsg || `Layanan YouTube sedang mengalami gangguan sementara (HTTP ${httpStatus}).`),
      };
    }

    return {
      kind: 'unknown',
      retryAfterRefresh: false,
      retryable: !httpStatus || httpStatus >= 500,
      actionRequired: Boolean(httpStatus && httpStatus >= 400 && httpStatus < 500),
      accountStatus: null,
      errorCode: httpStatus ? `YOUTUBE_HTTP_${httpStatus}` : 'YOUTUBE_API_ERROR',
      userMessage: sanitizeProviderError(apiErrMsg || rawText, 'Permintaan YouTube API gagal.'),
    };
  }

  // ---- TIKTOK (TikTok v2 OAuth & Content Posting API) ----
  if (platform === 'tiktok') {
    const errObj =
      parsed?.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null;
    const errCode = String(
      errObj?.code || (typeof parsed?.error === 'string' ? parsed.error : '') || ''
    ).toLowerCase();
    const errMsg = String(errObj?.message || parsed?.error_description || parsed?.message || '');
    const combined = `${errCode} ${errMsg} ${rawText}`;

    if (
      errCode === 'invalid_grant' ||
      errCode === 'refresh_token_invalid' ||
      errCode === 'refresh_token_expired' ||
      /refresh_token.*(invalid|expired)|invalid_grant/i.test(combined)
    ) {
      return {
        kind: 'reconnection_required',
        retryAfterRefresh: false,
        retryable: false,
        actionRequired: true,
        accountStatus: 'Reconnection Required',
        errorCode: 'TIKTOK_RECONNECTION_REQUIRED',
        userMessage: 'Refresh token TikTok sudah kedaluwarsa atau dicabut. Hubungkan ulang akun TikTok di halaman Akun.',
      };
    }

    if (
      errCode === 'scope_not_authorized' ||
      errCode === 'permission_denied' ||
      /scope_not_authorized|scope.*not.*authorized|missing.*scope/i.test(combined)
    ) {
      return {
        kind: 'insufficient_permissions',
        retryAfterRefresh: false,
        retryable: false,
        actionRequired: true,
        accountStatus: 'Insufficient Permissions',
        errorCode: 'TIKTOK_INSUFFICIENT_SCOPES',
        userMessage: sanitizeProviderError(
          errMsg ||
            'Akun TikTok belum memberikan izin lengkap (user.info.basic, video.publish, video.upload). Hubungkan ulang akun dan setujui semua scope.'
        ),
      };
    }

    if (
      httpStatus === 401 ||
      errCode === 'access_token_invalid' ||
      errCode === 'token_expired' ||
      /access_token_invalid|access token.*expired/i.test(combined)
    ) {
      return {
        kind: 'token_expired_or_invalid',
        retryAfterRefresh: stage !== 'token_refresh',
        retryable: false,
        actionRequired: true,
        accountStatus: 'Token Expired',
        errorCode: 'TIKTOK_TOKEN_INVALID',
        userMessage: sanitizeProviderError(errMsg || 'Token akses TikTok kedaluwarsa atau tidak valid.'),
      };
    }

    if (
      errCode === 'unaudited_client_can_only_post_to_private_accounts' ||
      errCode === 'privacy_level_option_mismatch' ||
      errCode === 'spam_risk_too_many_posts' ||
      errCode === 'spam_risk_user_banned_from_posting' ||
      /unaudited_client|sandbox|private.*only/i.test(combined)
    ) {
      return {
        kind: 'sandbox_or_policy',
        retryAfterRefresh: false,
        retryable: false,
        actionRequired: true,
        accountStatus: null, // Do NOT mark valid connection disconnected for TikTok sandbox/privacy rules
        errorCode: 'TIKTOK_SANDBOX_OR_POLICY',
        userMessage: sanitizeProviderError(
          errMsg ||
            'Pembatasan kebijakan atau Sandbox TikTok: aplikasi belum diaudit hanya dapat memublikasikan video dengan privasi Privat (SELF_ONLY).'
        ),
      };
    }

    if (httpStatus === 429 || errCode === 'rate_limit_exceeded' || (httpStatus && httpStatus >= 500)) {
      return {
        kind: 'transient',
        retryAfterRefresh: false,
        retryable: true,
        actionRequired: false,
        accountStatus: null,
        errorCode: 'TIKTOK_TRANSIENT_ERROR',
        userMessage: sanitizeProviderError(errMsg || `TikTok API sibuk atau tidak tersedia sementara (HTTP ${httpStatus || 503}).`),
      };
    }

    return {
      kind: 'unknown',
      retryAfterRefresh: false,
      retryable: !httpStatus || httpStatus >= 500,
      actionRequired: Boolean(httpStatus && httpStatus >= 400 && httpStatus < 500),
      accountStatus: null,
      errorCode: errCode ? `TIKTOK_${errCode.toUpperCase()}` : 'TIKTOK_API_ERROR',
      userMessage: sanitizeProviderError(errMsg || rawText, 'Permintaan TikTok API gagal.'),
    };
  }

  // ---- FACEBOOK & INSTAGRAM (Meta Graph API v21.0) ----
  const metaErr =
    parsed?.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null;
  const metaCode = typeof metaErr?.code === 'number' ? metaErr.code : Number(metaErr?.code || 0);
  const metaSubcode =
    typeof metaErr?.error_subcode === 'number' ? metaErr.error_subcode : Number(metaErr?.error_subcode || 0);
  const metaMsg = String(metaErr?.message || parsed?.error_description || '');
  const metaLabel = platform === 'instagram' ? 'Instagram' : 'Facebook';
  const combinedMeta = `${metaCode} ${metaSubcode} ${metaMsg} ${rawText}`;

  // Permanent Meta token invalidation subcodes (app removed, password changed, user checkpointed, logged out, revoked)
  const permanentMetaSubcodes = new Set([458, 459, 460, 464, 467]);
  if (metaCode === 190 && permanentMetaSubcodes.has(metaSubcode)) {
    return {
      kind: 'reconnection_required',
      retryAfterRefresh: false,
      retryable: false,
      actionRequired: true,
      accountStatus: 'Reconnection Required',
      errorCode: `${platform.toUpperCase()}_META_190_${metaSubcode}`,
      userMessage: sanitizeProviderError(
        `Sesi OAuth ${metaLabel} telah dicabut atau kata sandi akun Meta berubah (subcode ${metaSubcode}). Hubungkan ulang akun ${metaLabel}.`
      ),
    };
  }

  // Expired or invalid Meta OAuth token (code 190, subcode 463 or HTTP 401)
  if (metaCode === 190 || httpStatus === 401 || /error validating access token|session has expired/i.test(combinedMeta)) {
    return {
      kind: 'token_expired_or_invalid',
      retryAfterRefresh: stage !== 'token_refresh',
      retryable: false,
      actionRequired: true,
      accountStatus: 'Token Expired',
      errorCode: `${platform.toUpperCase()}_META_190`,
      userMessage: sanitizeProviderError(
        metaMsg || `Token akses Meta untuk ${metaLabel} telah kedaluwarsa atau tidak valid.`
      ),
    };
  }

  // Permission / business account eligibility errors
  if (
    metaCode === 10 ||
    metaCode === 200 ||
    metaCode === 283 ||
    metaCode === 294 ||
    metaCode === 100 && /permission|instagram_content_publish|pages_manage_posts|business|professional/i.test(combinedMeta) ||
    /requires.*permission|missing permission|instagram_content_publish|pages_manage_posts|not an instagram business/i.test(
      combinedMeta
    )
  ) {
    return {
      kind: 'insufficient_permissions',
      retryAfterRefresh: false,
      retryable: false,
      actionRequired: true,
      accountStatus: 'Insufficient Permissions',
      errorCode: `${platform.toUpperCase()}_INSUFFICIENT_PERMISSIONS`,
      userMessage: sanitizeProviderError(
        metaMsg ||
          (platform === 'instagram'
            ? 'Izin Instagram Reels (instagram_basic, instagram_content_publish, pages_show_list) atau status akun Profesional belum terpenuhi.'
            : 'Izin Facebook Page (pages_show_list, pages_read_engagement, pages_manage_posts) belum terpenuhi.')
      ),
    };
  }

  // Rate limit or transient Meta errors
  if (
    metaCode === 4 ||
    metaCode === 17 ||
    metaCode === 32 ||
    metaCode === 613 ||
    httpStatus === 429 ||
    (httpStatus && httpStatus >= 500)
  ) {
    return {
      kind: 'transient',
      retryAfterRefresh: false,
      retryable: true,
      actionRequired: false,
      accountStatus: null,
      errorCode: `${platform.toUpperCase()}_TRANSIENT`,
      userMessage: sanitizeProviderError(metaMsg || `Meta Graph API mengalami batas laju atau gangguan sementara.`),
    };
  }

  return {
    kind: 'unknown',
    retryAfterRefresh: false,
    retryable: !httpStatus || httpStatus >= 500,
    actionRequired: Boolean(httpStatus && httpStatus >= 400 && httpStatus < 500),
    accountStatus: null,
    errorCode: metaCode ? `${platform.toUpperCase()}_META_${metaCode}` : `${platform.toUpperCase()}_API_ERROR`,
    userMessage: sanitizeProviderError(metaMsg || rawText, `Permintaan Meta Graph API (${metaLabel}) gagal.`),
  };
}

// ============================================================================
// LOCAL SQLITE MIRROR WRITERS (NON-AUTHORITATIVE CACHE)
// ============================================================================

function mirrorIntegrationConfigLocally(row: {
  id: string;
  workspace_id: string;
  platform: string;
  client_id_encrypted: string | null;
  client_secret_encrypted: string | null;
  client_id_masked: string | null;
  client_secret_masked: string | null;
  is_enabled: boolean | number;
  status: string;
  scopes: unknown;
  config_metadata: unknown;
  last_tested_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}): IntegrationConfigRecord {
  const scopesJson = JSON.stringify(safeStringArray(row.scopes));
  const metaJson = JSON.stringify(safeJsonObject(row.config_metadata));
  const isEnabledInt = row.is_enabled ? 1 : 0;

  // Ensure no duplicate local row with a different ID for the same (workspace_id, platform)
  db.prepare(`DELETE FROM integration_configs WHERE workspace_id = ? AND platform = ? AND id != ?`).run(
    row.workspace_id,
    row.platform,
    row.id
  );

  // Use true UPSERT (ON CONFLICT DO UPDATE) instead of INSERT OR REPLACE to avoid SQLite DELETE+INSERT side effects
  db.prepare(
    `INSERT INTO integration_configs (
      id, workspace_id, platform, client_id_encrypted, client_secret_encrypted,
      client_id_masked, client_secret_masked, is_enabled, status, scopes_json,
      config_metadata_json, last_tested_at, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      platform = excluded.platform,
      client_id_encrypted = excluded.client_id_encrypted,
      client_secret_encrypted = excluded.client_secret_encrypted,
      client_id_masked = excluded.client_id_masked,
      client_secret_masked = excluded.client_secret_masked,
      is_enabled = excluded.is_enabled,
      status = excluded.status,
      scopes_json = excluded.scopes_json,
      config_metadata_json = excluded.config_metadata_json,
      last_tested_at = excluded.last_tested_at,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at`
  ).run(
    row.id,
    row.workspace_id,
    row.platform,
    row.client_id_encrypted ?? null,
    row.client_secret_encrypted ?? null,
    row.client_id_masked ?? null,
    row.client_secret_masked ?? null,
    isEnabledInt,
    row.status,
    scopesJson,
    metaJson,
    row.last_tested_at ?? null,
    row.last_error ?? null,
    row.created_at,
    row.updated_at
  );

  return {
    id: row.id,
    workspace_id: row.workspace_id,
    platform: row.platform as PlatformType,
    client_id_encrypted: row.client_id_encrypted ?? null,
    client_secret_encrypted: row.client_secret_encrypted ?? null,
    client_id_masked: row.client_id_masked ?? null,
    client_secret_masked: row.client_secret_masked ?? null,
    is_enabled: isEnabledInt,
    status: row.status,
    scopes_json: scopesJson,
    config_metadata_json: metaJson,
    last_tested_at: row.last_tested_at ?? null,
    last_error: row.last_error ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mirrorSocialAccountLocally(row: {
  id: string;
  workspace_id: string;
  platform: string;
  platform_account_id: string;
  username: string | null;
  display_name: string;
  profile_picture_url: string | null;
  connection_status: string;
  is_default: boolean | number;
  token_expires_at: string | null;
  last_synced_at: string | null;
  last_error: string | null;
  archived_at?: string | null;
  metadata: unknown;
  created_at: string;
  updated_at: string;
}): SocialAccountRecord {
  const metaJson = JSON.stringify(safeJsonObject(row.metadata));
  const isDefaultInt = row.is_default ? 1 : 0;
  const archivedAt = row.archived_at ?? null;

  // Remove any conflicting local row with a stale UUID for the same platform_account_id
  db.prepare(
    `DELETE FROM social_accounts WHERE workspace_id = ? AND platform = ? AND platform_account_id = ? AND id != ?`
  ).run(row.workspace_id, row.platform, row.platform_account_id, row.id);

  // CRITICAL: Use ON CONFLICT(id) DO UPDATE (never INSERT OR REPLACE!) so PRAGMA foreign_keys = ON
  // never triggers ON DELETE CASCADE on oauth_credentials, account_group_members, post_targets, or publish_jobs!
  db.prepare(
    `INSERT INTO social_accounts (
      id, workspace_id, platform, platform_account_id, username, display_name,
      profile_picture_url, connection_status, is_default, token_expires_at,
      last_synced_at, last_error, archived_at, metadata_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      platform = excluded.platform,
      platform_account_id = excluded.platform_account_id,
      username = excluded.username,
      display_name = excluded.display_name,
      profile_picture_url = excluded.profile_picture_url,
      connection_status = excluded.connection_status,
      is_default = excluded.is_default,
      token_expires_at = excluded.token_expires_at,
      last_synced_at = excluded.last_synced_at,
      last_error = excluded.last_error,
      archived_at = excluded.archived_at,
      metadata_json = excluded.metadata_json,
      updated_at = excluded.updated_at`
  ).run(
    row.id,
    row.workspace_id,
    row.platform,
    row.platform_account_id,
    row.username ?? null,
    row.display_name,
    row.profile_picture_url ?? null,
    row.connection_status,
    isDefaultInt,
    row.token_expires_at ?? null,
    row.last_synced_at ?? null,
    row.last_error ?? null,
    archivedAt,
    metaJson,
    row.created_at,
    row.updated_at
  );

  return {
    id: row.id,
    workspace_id: row.workspace_id,
    platform: row.platform as PlatformType,
    platform_account_id: row.platform_account_id,
    username: row.username ?? null,
    display_name: row.display_name,
    profile_picture_url: row.profile_picture_url ?? null,
    connection_status: row.connection_status,
    is_default: isDefaultInt,
    token_expires_at: row.token_expires_at ?? null,
    last_synced_at: row.last_synced_at ?? null,
    last_error: row.last_error ?? null,
    archived_at: archivedAt,
    metadata_json: metaJson,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function mirrorOAuthCredentialLocally(row: {
  id: string;
  workspace_id: string;
  social_account_id: string;
  access_token_encrypted: string;
  refresh_token_encrypted: string | null;
  token_type: string;
  scope: string | null;
  expires_at: string | null;
  refresh_expires_at: string | null;
  rotated_at: string | null;
  created_at: string;
  updated_at: string;
}): OAuthCredentialRecord {
  db.prepare(`DELETE FROM oauth_credentials WHERE social_account_id = ? AND id != ?`).run(
    row.social_account_id,
    row.id
  );

  db.prepare(
    `INSERT INTO oauth_credentials (
      id, workspace_id, social_account_id, access_token_encrypted, refresh_token_encrypted,
      token_type, scope, expires_at, refresh_expires_at, rotated_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      workspace_id = excluded.workspace_id,
      social_account_id = excluded.social_account_id,
      access_token_encrypted = excluded.access_token_encrypted,
      refresh_token_encrypted = excluded.refresh_token_encrypted,
      token_type = excluded.token_type,
      scope = excluded.scope,
      expires_at = excluded.expires_at,
      refresh_expires_at = excluded.refresh_expires_at,
      rotated_at = excluded.rotated_at,
      updated_at = excluded.updated_at`
  ).run(
    row.id,
    row.workspace_id,
    row.social_account_id,
    row.access_token_encrypted,
    row.refresh_token_encrypted ?? null,
    row.token_type || 'Bearer',
    row.scope ?? null,
    row.expires_at ?? null,
    row.refresh_expires_at ?? null,
    row.rotated_at ?? null,
    row.created_at,
    row.updated_at
  );

  return {
    id: row.id,
    workspace_id: row.workspace_id,
    social_account_id: row.social_account_id,
    access_token_encrypted: row.access_token_encrypted,
    refresh_token_encrypted: row.refresh_token_encrypted ?? null,
    token_type: row.token_type || 'Bearer',
    scope: row.scope ?? null,
    expires_at: row.expires_at ?? null,
    refresh_expires_at: row.refresh_expires_at ?? null,
    rotated_at: row.rotated_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ============================================================================
// AUTHORITATIVE SUPABASE-FIRST READERS
// ============================================================================

/**
 * Loads the authoritative integration_configs row from Supabase (when configured)
 * and mirrors it into local SQLite. Never overwrites Supabase with empty defaults.
 */
export async function loadAuthoritativeIntegrationConfig(
  workspaceId: string,
  platform: PlatformType
): Promise<IntegrationConfigRecord | null> {
  const admin = getOptionalAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('integration_configs')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('platform', platform)
      .maybeSingle();

    if (error) {
      throwPostgrestError(error, 'membaca konfigurasi integrasi dari Supabase');
    }

    if (data) {
      const rec = data as Record<string, unknown>;
      return mirrorIntegrationConfigLocally({
        id: String(rec.id),
        workspace_id: String(rec.workspace_id),
        platform: String(rec.platform),
        client_id_encrypted: (rec.client_id_encrypted as string | null) ?? null,
        client_secret_encrypted: (rec.client_secret_encrypted as string | null) ?? null,
        client_id_masked: (rec.client_id_masked as string | null) ?? null,
        client_secret_masked: (rec.client_secret_masked as string | null) ?? null,
        is_enabled: Boolean(rec.is_enabled),
        status: String(rec.status || 'Not Configured'),
        scopes: rec.scopes,
        config_metadata: rec.config_metadata,
        last_tested_at: (rec.last_tested_at as string | null) ?? null,
        last_error: (rec.last_error as string | null) ?? null,
        created_at: String(rec.created_at || nowIso()),
        updated_at: String(rec.updated_at || nowIso()),
      });
    }
    return null;
  }

  const local = db
    .prepare(`SELECT * FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
    .get(workspaceId, platform) as unknown as IntegrationConfigRecord | undefined;
  return local ?? null;
}

/**
 * Pulls authoritative integration_configs, social_accounts, and oauth_credentials for a workspace
 * from Supabase into SQLite so cold-start or multi-instance serverless containers never serve stale data.
 */
export async function syncAuthoritativeOAuthStateFromSupabase(
  workspaceId: string,
  options?: { force?: boolean }
): Promise<{
  integrations: IntegrationConfigRecord[];
  accounts: SocialAccountRecord[];
}> {
  const admin = getOptionalAdminClient();
  if (admin) {
    return runWithTtlDedup(
      `oauth_state:${workspaceId}`,
      30_000,
      async () => {
        const [intRes, accRes, credRes] = await Promise.all([
          admin.from('integration_configs').select('*').eq('workspace_id', workspaceId),
          admin
            .from('social_accounts')
            .select('*')
            .eq('workspace_id', workspaceId)
            .order('created_at', { ascending: false }),
          admin.from('oauth_credentials').select('*').eq('workspace_id', workspaceId),
        ]);

        if (intRes.error) {
          throwPostgrestError(intRes.error, 'memuat konfigurasi integrasi dari Supabase');
        }
        if (accRes.error) {
          throwPostgrestError(accRes.error, 'memuat akun sosial dari Supabase');
        }
        if (credRes.error) {
          throwPostgrestError(credRes.error, 'memuat kredensial OAuth dari Supabase');
        }

        const remoteInts = (intRes.data || []) as Array<Record<string, unknown>>;
        const remoteAccs = (accRes.data || []) as Array<Record<string, unknown>>;
        const remoteCreds = (credRes.data || []) as Array<Record<string, unknown>>;

        const integrations: IntegrationConfigRecord[] = [];
        for (const rec of remoteInts) {
          integrations.push(
            mirrorIntegrationConfigLocally({
              id: String(rec.id),
              workspace_id: String(rec.workspace_id),
              platform: String(rec.platform),
              client_id_encrypted: (rec.client_id_encrypted as string | null) ?? null,
              client_secret_encrypted: (rec.client_secret_encrypted as string | null) ?? null,
              client_id_masked: (rec.client_id_masked as string | null) ?? null,
              client_secret_masked: (rec.client_secret_masked as string | null) ?? null,
              is_enabled: Boolean(rec.is_enabled),
              status: String(rec.status || 'Not Configured'),
              scopes: rec.scopes,
              config_metadata: rec.config_metadata,
              last_tested_at: (rec.last_tested_at as string | null) ?? null,
              last_error: (rec.last_error as string | null) ?? null,
              created_at: String(rec.created_at || nowIso()),
              updated_at: String(rec.updated_at || nowIso()),
            })
          );
        }

        // Reconcile accounts: mirror all remote accounts and remove locally stale accounts that were deleted remotely
        const remoteAccIds = new Set<string>();
        const accounts: SocialAccountRecord[] = [];
        for (const rec of remoteAccs) {
          const id = String(rec.id);
          remoteAccIds.add(id);
          accounts.push(
            mirrorSocialAccountLocally({
              id,
              workspace_id: String(rec.workspace_id),
              platform: String(rec.platform),
              platform_account_id: String(rec.platform_account_id),
              username: (rec.username as string | null) ?? null,
              display_name: String(rec.display_name || ''),
              profile_picture_url: (rec.profile_picture_url as string | null) ?? null,
              connection_status: String(rec.connection_status || 'Connected'),
              is_default: Boolean(rec.is_default),
              token_expires_at: (rec.token_expires_at as string | null) ?? null,
              last_synced_at: (rec.last_synced_at as string | null) ?? null,
              last_error: (rec.last_error as string | null) ?? null,
              archived_at: (rec.archived_at as string | null) ?? null,
              metadata: rec.metadata,
              created_at: String(rec.created_at || nowIso()),
              updated_at: String(rec.updated_at || nowIso()),
            })
          );
        }

        const localAccRows = db
          .prepare(`SELECT id FROM social_accounts WHERE workspace_id = ?`)
          .all(workspaceId) as Array<{ id: string }>;
        for (const localAcc of localAccRows) {
          if (!remoteAccIds.has(localAcc.id)) {
            db.prepare(`DELETE FROM social_accounts WHERE id = ?`).run(localAcc.id);
          }
        }

        for (const rec of remoteCreds) {
          if (!remoteAccIds.has(String(rec.social_account_id))) continue;
          mirrorOAuthCredentialLocally({
            id: String(rec.id),
            workspace_id: String(rec.workspace_id),
            social_account_id: String(rec.social_account_id),
            access_token_encrypted: String(rec.access_token_encrypted),
            refresh_token_encrypted: (rec.refresh_token_encrypted as string | null) ?? null,
            token_type: String(rec.token_type || 'Bearer'),
            scope: (rec.scope as string | null) ?? null,
            expires_at: (rec.expires_at as string | null) ?? null,
            refresh_expires_at: (rec.refresh_expires_at as string | null) ?? null,
            rotated_at: (rec.rotated_at as string | null) ?? null,
            created_at: String(rec.created_at || nowIso()),
            updated_at: String(rec.updated_at || nowIso()),
          });
        }

        return { integrations, accounts };
      },
      options?.force === true
    );
  }

  const integrations = db
    .prepare(`SELECT * FROM integration_configs WHERE workspace_id = ?`)
    .all(workspaceId) as unknown as IntegrationConfigRecord[];
  const accounts = db
    .prepare(`SELECT * FROM social_accounts WHERE workspace_id = ? ORDER BY created_at DESC`)
    .all(workspaceId) as unknown as SocialAccountRecord[];
  return { integrations, accounts };
}

/**
 * Loads authoritative account + oauth_credentials + integration_configs bundle from Supabase
 * (or local SQLite when Supabase is not configured).
 */
export async function loadAuthoritativeAccountBundle(socialAccountId: string): Promise<{
  account: SocialAccountRecord | null;
  credential: OAuthCredentialRecord | null;
  integration: IntegrationConfigRecord | null;
}> {
  const admin = getOptionalAdminClient();
  if (admin) {
    const { data: accData, error: accErr } = await admin
      .from('social_accounts')
      .select('*')
      .eq('id', socialAccountId)
      .maybeSingle();

    if (accErr) {
      throwPostgrestError(accErr, 'membaca akun sosial dari Supabase');
    }

    if (!accData) {
      return { account: null, credential: null, integration: null };
    }

    const aRec = accData as Record<string, unknown>;
    const account = mirrorSocialAccountLocally({
      id: String(aRec.id),
      workspace_id: String(aRec.workspace_id),
      platform: String(aRec.platform),
      platform_account_id: String(aRec.platform_account_id),
      username: (aRec.username as string | null) ?? null,
      display_name: String(aRec.display_name || ''),
      profile_picture_url: (aRec.profile_picture_url as string | null) ?? null,
      connection_status: String(aRec.connection_status || 'Connected'),
      is_default: Boolean(aRec.is_default),
      token_expires_at: (aRec.token_expires_at as string | null) ?? null,
      last_synced_at: (aRec.last_synced_at as string | null) ?? null,
      last_error: (aRec.last_error as string | null) ?? null,
      metadata: aRec.metadata,
      created_at: String(aRec.created_at || nowIso()),
      updated_at: String(aRec.updated_at || nowIso()),
    });

    const [credRes, intRes] = await Promise.all([
      admin.from('oauth_credentials').select('*').eq('social_account_id', socialAccountId).maybeSingle(),
      admin
        .from('integration_configs')
        .select('*')
        .eq('workspace_id', account.workspace_id)
        .eq('platform', account.platform)
        .maybeSingle(),
    ]);

    if (credRes.error) {
      throwPostgrestError(credRes.error, 'membaca kredensial OAuth dari Supabase');
    }
    if (intRes.error) {
      throwPostgrestError(intRes.error, 'membaca konfigurasi integrasi dari Supabase');
    }

    let credential: OAuthCredentialRecord | null = null;
    if (credRes.data) {
      const cRec = credRes.data as Record<string, unknown>;
      credential = mirrorOAuthCredentialLocally({
        id: String(cRec.id),
        workspace_id: String(cRec.workspace_id),
        social_account_id: String(cRec.social_account_id),
        access_token_encrypted: String(cRec.access_token_encrypted),
        refresh_token_encrypted: (cRec.refresh_token_encrypted as string | null) ?? null,
        token_type: String(cRec.token_type || 'Bearer'),
        scope: (cRec.scope as string | null) ?? null,
        expires_at: (cRec.expires_at as string | null) ?? null,
        refresh_expires_at: (cRec.refresh_expires_at as string | null) ?? null,
        rotated_at: (cRec.rotated_at as string | null) ?? null,
        created_at: String(cRec.created_at || nowIso()),
        updated_at: String(cRec.updated_at || nowIso()),
      });
    }

    let integration: IntegrationConfigRecord | null = null;
    if (intRes.data) {
      const iRec = intRes.data as Record<string, unknown>;
      integration = mirrorIntegrationConfigLocally({
        id: String(iRec.id),
        workspace_id: String(iRec.workspace_id),
        platform: String(iRec.platform),
        client_id_encrypted: (iRec.client_id_encrypted as string | null) ?? null,
        client_secret_encrypted: (iRec.client_secret_encrypted as string | null) ?? null,
        client_id_masked: (iRec.client_id_masked as string | null) ?? null,
        client_secret_masked: (iRec.client_secret_masked as string | null) ?? null,
        is_enabled: Boolean(iRec.is_enabled),
        status: String(iRec.status || 'Not Configured'),
        scopes: iRec.scopes,
        config_metadata: iRec.config_metadata,
        last_tested_at: (iRec.last_tested_at as string | null) ?? null,
        last_error: (iRec.last_error as string | null) ?? null,
        created_at: String(iRec.created_at || nowIso()),
        updated_at: String(iRec.updated_at || nowIso()),
      });
    }

    return { account, credential, integration };
  }

  const account = db
    .prepare(`SELECT * FROM social_accounts WHERE id = ?`)
    .get(socialAccountId) as unknown as SocialAccountRecord | undefined;
  if (!account) {
    return { account: null, credential: null, integration: null };
  }
  const credential = db
    .prepare(`SELECT * FROM oauth_credentials WHERE social_account_id = ?`)
    .get(socialAccountId) as unknown as OAuthCredentialRecord | undefined;
  const integration = db
    .prepare(`SELECT * FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
    .get(account.workspace_id, account.platform) as unknown as IntegrationConfigRecord | undefined;

  return {
    account,
    credential: credential ?? null,
    integration: integration ?? null,
  };
}

// ============================================================================
// AUTHORITATIVE SUPABASE-FIRST WRITERS
// ============================================================================

async function upsertIntegrationRowToSupabase(
  admin: SupabaseClient,
  payload: {
    id: string;
    workspace_id: string;
    platform: PlatformType;
    client_id_encrypted: string | null;
    client_secret_encrypted: string | null;
    client_id_masked: string | null;
    client_secret_masked: string | null;
    is_enabled: boolean;
    status: IntegrationStatus;
    scopes: string[];
    config_metadata: Record<string, unknown>;
    last_tested_at: string | null;
    last_error: string | null;
    created_at: string;
    updated_at: string;
  }
): Promise<IntegrationStatus> {
  const enrichedMeta: Record<string, unknown> = {
    ...payload.config_metadata,
    auth_status: payload.status,
  };

  const { error } = await admin
    .from('integration_configs')
    .upsert(
      {
        ...payload,
        config_metadata: enrichedMeta,
      },
      { onConflict: 'workspace_id,platform' }
    );

  if (error && isCheckConstraintViolation(error)) {
    const legacyStatus = mapIntegrationStatusForLegacyDb(payload.status);
    const { error: retryErr } = await admin
      .from('integration_configs')
      .upsert(
        {
          ...payload,
          status: legacyStatus,
          config_metadata: enrichedMeta,
        },
        { onConflict: 'workspace_id,platform' }
      );
    if (retryErr) {
      throwPostgrestError(retryErr, 'menyimpan konfigurasi integrasi ke Supabase');
    }
    return payload.status;
  }

  if (error) {
    throwPostgrestError(error, 'menyimpan konfigurasi integrasi ke Supabase');
  }

  return payload.status;
}

async function upsertSocialAccountRowToSupabase(
  admin: SupabaseClient,
  payload: {
    id: string;
    workspace_id: string;
    platform: PlatformType;
    platform_account_id: string;
    username: string | null;
    display_name: string;
    profile_picture_url: string | null;
    connection_status: AccountConnectionStatus;
    is_default: boolean;
    token_expires_at: string | null;
    last_synced_at: string | null;
    last_error: string | null;
    archived_at?: string | null;
    metadata: Record<string, unknown>;
    created_at: string;
    updated_at: string;
  }
): Promise<void> {
  const enrichedMeta: Record<string, unknown> = {
    ...payload.metadata,
    auth_status: payload.connection_status,
  };

  const fullRow: Record<string, unknown> = {
    ...payload,
    archived_at: payload.archived_at ?? null,
    metadata: enrichedMeta,
  };

  const { error } = await admin
    .from('social_accounts')
    .upsert(fullRow, { onConflict: 'workspace_id,platform,platform_account_id' });

  if (
    error &&
    (isCheckConstraintViolation(error) ||
      (error as { code?: string }).code === 'PGRST204' ||
      /archived_at|column.*social_accounts/i.test(error.message || ''))
  ) {
    const legacyStatus = mapAccountStatusForLegacyDb(payload.connection_status);
    const { archived_at: _arch, ...legacyBase } = fullRow;
    const { error: retryErr } = await admin
      .from('social_accounts')
      .upsert(
        {
          ...legacyBase,
          connection_status: legacyStatus,
          metadata: enrichedMeta,
        },
        { onConflict: 'workspace_id,platform,platform_account_id' }
      );
    if (retryErr) {
      throwPostgrestError(retryErr, 'menyimpan akun sosial ke Supabase');
    }
    return;
  }

  if (error) {
    throwPostgrestError(error, 'menyimpan akun sosial ke Supabase');
  }
}

/**
 * Computes accurate integration_configs.status from real credentials + connected account states.
 */
export async function recomputeIntegrationSummaryStatus(
  workspaceId: string,
  platform: PlatformType,
  opts?: { lastTestedAt?: string | null; lastError?: string | null; overrideStatus?: IntegrationStatus }
): Promise<IntegrationConfigRecord | null> {
  const existing = await loadAuthoritativeIntegrationConfig(workspaceId, platform);
  if (!existing) return null;

  const admin = getAdminClient();
  let accounts: SocialAccountRecord[] = [];
  if (admin) {
    const { data, error } = await admin
      .from('social_accounts')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('platform', platform);
    if (!error && Array.isArray(data)) {
      accounts = data.map((rec) =>
        mirrorSocialAccountLocally({
          id: String(rec.id),
          workspace_id: String(rec.workspace_id),
          platform: String(rec.platform),
          platform_account_id: String(rec.platform_account_id),
          username: (rec.username as string | null) ?? null,
          display_name: String(rec.display_name || ''),
          profile_picture_url: (rec.profile_picture_url as string | null) ?? null,
          connection_status: String(rec.connection_status || 'Connected'),
          is_default: Boolean(rec.is_default),
          token_expires_at: (rec.token_expires_at as string | null) ?? null,
          last_synced_at: (rec.last_synced_at as string | null) ?? null,
          last_error: (rec.last_error as string | null) ?? null,
          archived_at: (rec.archived_at as string | null) ?? null,
          metadata: rec.metadata,
          created_at: String(rec.created_at || nowIso()),
          updated_at: String(rec.updated_at || nowIso()),
        })
      );
    }
  } else {
    accounts = db
      .prepare(`SELECT * FROM social_accounts WHERE workspace_id = ? AND platform = ? AND archived_at IS NULL`)
      .all(workspaceId, platform) as unknown as SocialAccountRecord[];
  }

  accounts = accounts.filter((a) => !a.archived_at && a.connection_status !== 'Disconnected');

  const hasCreds = Boolean(existing.client_id_encrypted && existing.client_secret_encrypted);
  const statuses = accounts.map((a) => resolveEffectiveAccountStatus(a.connection_status, a.metadata_json));

  let computedStatus: IntegrationStatus;
  if (opts?.overrideStatus) {
    computedStatus = opts.overrideStatus;
  } else if (!hasCreds) {
    computedStatus = 'Not Configured';
  } else if (!existing.is_enabled) {
    computedStatus = 'Disabled';
  } else if (accounts.length === 0) {
    computedStatus = 'Configured';
  } else if (statuses.includes('Connected')) {
    computedStatus = 'Connected';
  } else if (statuses.includes('Refreshing Token')) {
    computedStatus = 'Refreshing Token';
  } else if (statuses.includes('Insufficient Permissions')) {
    computedStatus = 'Insufficient Permissions';
  } else if (statuses.includes('Reconnection Required')) {
    computedStatus = 'Reconnection Required';
  } else if (statuses.includes('Token Expired')) {
    computedStatus = 'Token Expired';
  } else if (statuses.includes('Approval Required')) {
    computedStatus = 'Approval Required';
  } else {
    computedStatus = 'Error';
  }

  const derivedLastError =
    opts?.lastError !== undefined
      ? opts.lastError
      : computedStatus === 'Connected' || computedStatus === 'Configured' || computedStatus === 'Disabled'
      ? null
      : accounts.find((a) => a.last_error)?.last_error ?? existing.last_error ?? null;

  const ts = nowIso();
  const nextTestedAt = opts?.lastTestedAt !== undefined ? opts.lastTestedAt : existing.last_tested_at;
  const meta = {
    ...safeJsonObject(existing.config_metadata_json),
    auth_status: computedStatus,
  };

  if (admin) {
    await upsertIntegrationRowToSupabase(admin, {
      id: existing.id,
      workspace_id: existing.workspace_id,
      platform: existing.platform,
      client_id_encrypted: existing.client_id_encrypted,
      client_secret_encrypted: existing.client_secret_encrypted,
      client_id_masked: existing.client_id_masked,
      client_secret_masked: existing.client_secret_masked,
      is_enabled: Boolean(existing.is_enabled),
      status: computedStatus,
      scopes: safeStringArray(existing.scopes_json),
      config_metadata: meta,
      last_tested_at: nextTestedAt,
      last_error: derivedLastError,
      created_at: existing.created_at,
      updated_at: ts,
    });
  }

  return mirrorIntegrationConfigLocally({
    id: existing.id,
    workspace_id: existing.workspace_id,
    platform: existing.platform,
    client_id_encrypted: existing.client_id_encrypted,
    client_secret_encrypted: existing.client_secret_encrypted,
    client_id_masked: existing.client_id_masked,
    client_secret_masked: existing.client_secret_masked,
    is_enabled: Boolean(existing.is_enabled),
    status: computedStatus,
    scopes: safeStringArray(existing.scopes_json),
    config_metadata: meta,
    last_tested_at: nextTestedAt,
    last_error: derivedLastError,
    created_at: existing.created_at,
    updated_at: ts,
  });
}

/**
 * Authoritatively saves integration client credentials / enabled state to Supabase + SQLite mirror.
 * Preserves existing encrypted credentials when omitted (e.g. toggling enable/disable) and preserves remote ID.
 */
export async function persistIntegrationConfigAuthoritative(params: {
  workspaceId: string;
  platform: PlatformType;
  clientIdEncrypted?: string | null;
  clientSecretEncrypted?: string | null;
  clientIdMasked?: string | null;
  clientSecretMasked?: string | null;
  isEnabled?: boolean;
  requiredScopes: string[];
}): Promise<IntegrationConfigRecord> {
  const existing = await loadAuthoritativeIntegrationConfig(params.workspaceId, params.platform);
  const ts = nowIso();
  const id = existing?.id || newId();
  const createdAt = existing?.created_at || ts;

  const clientIdEnc =
    params.clientIdEncrypted !== undefined ? params.clientIdEncrypted : existing?.client_id_encrypted ?? null;
  const clientSecretEnc =
    params.clientSecretEncrypted !== undefined
      ? params.clientSecretEncrypted
      : existing?.client_secret_encrypted ?? null;
  const clientIdMasked =
    params.clientIdMasked !== undefined ? params.clientIdMasked : existing?.client_id_masked ?? null;
  const clientSecretMasked =
    params.clientSecretMasked !== undefined ? params.clientSecretMasked : existing?.client_secret_masked ?? null;
  const isEnabled = params.isEnabled !== undefined ? params.isEnabled : Boolean(existing?.is_enabled);
  const scopes = safeStringArray(existing?.scopes_json).length
    ? safeStringArray(existing?.scopes_json)
    : params.requiredScopes;

  const hasCreds = Boolean(clientIdEnc && clientSecretEnc);
  const initialStatus: IntegrationStatus = !hasCreds ? 'Not Configured' : !isEnabled ? 'Disabled' : 'Configured';

  const meta = {
    ...safeJsonObject(existing?.config_metadata_json),
    auth_status: initialStatus,
  };

  const admin = getAdminClient();
  if (admin) {
    await upsertIntegrationRowToSupabase(admin, {
      id,
      workspace_id: params.workspaceId,
      platform: params.platform,
      client_id_encrypted: clientIdEnc,
      client_secret_encrypted: clientSecretEnc,
      client_id_masked: clientIdMasked,
      client_secret_masked: clientSecretMasked,
      is_enabled: isEnabled,
      status: initialStatus,
      scopes,
      config_metadata: meta,
      last_tested_at: existing?.last_tested_at ?? null,
      last_error: null,
      created_at: createdAt,
      updated_at: ts,
    });
  }

  mirrorIntegrationConfigLocally({
    id,
    workspace_id: params.workspaceId,
    platform: params.platform,
    client_id_encrypted: clientIdEnc,
    client_secret_encrypted: clientSecretEnc,
    client_id_masked: clientIdMasked,
    client_secret_masked: clientSecretMasked,
    is_enabled: isEnabled,
    status: initialStatus,
    scopes,
    config_metadata: meta,
    last_tested_at: existing?.last_tested_at ?? null,
    last_error: null,
    created_at: createdAt,
    updated_at: ts,
  });

  // Recompute status based on connected accounts (e.g. if accounts are already Connected, keep Connected)
  const recomputed = await recomputeIntegrationSummaryStatus(params.workspaceId, params.platform, {
    lastError: null,
  });
  return recomputed!;
}

/**
 * Authoritatively persists a newly connected or reconnected social account and its encrypted OAuth credentials
 * directly to Supabase FIRST (when configured), preserving existing account IDs, foreign keys, and refresh tokens.
 */
export async function persistConnectedAccountAuthoritative(input: {
  workspaceId: string;
  platform: PlatformType;
  platformAccountId: string;
  username: string;
  displayName: string;
  profilePictureUrl: string | null;
  accessToken: string;
  refreshToken: string | null;
  tokenType?: string;
  scope: string;
  expiresAt: string | null;
  refreshExpiresAt?: string | null;
  metadata: Record<string, unknown>;
  reconnectAccountId?: string | null;
}): Promise<{ account: SocialAccountRecord; credential: OAuthCredentialRecord }> {
  const ts = nowIso();
  const admin = getAdminClient();

  // Guard: If reconnecting a specific existing account, verify that the authorized external account
  // matches that target account so Account A can NEVER be accidentally confused with or overwritten by Account B.
  if (input.reconnectAccountId) {
    const targetAcc = db
      .prepare(`SELECT id, platform_account_id, display_name FROM social_accounts WHERE id = ? AND workspace_id = ? AND platform = ?`)
      .get(input.reconnectAccountId, input.workspaceId, input.platform) as
      | { id: string; platform_account_id: string; display_name: string }
      | undefined;
    if (targetAcc && targetAcc.platform_account_id !== input.platformAccountId) {
      throw new Error(
        `Akun ${input.platform} yang diotorisasi ("${input.displayName}") berbeda dengan akun yang sedang dihubungkan ulang ("${targetAcc.display_name}"). Silakan pilih akun yang sesuai saat OAuth, atau gunakan tombol "Tambah Akun" untuk menghubungkan akun kedua secara terpisah.`
      );
    }
  }

  let existingAcc: SocialAccountRecord | null = null;
  let existingCred: OAuthCredentialRecord | null = null;

  if (admin) {
    // 1. Check by natural unique key (workspace_id, platform, platform_account_id) first
    const { data: accByKey, error: keyErr } = await admin
      .from('social_accounts')
      .select('*')
      .eq('workspace_id', input.workspaceId)
      .eq('platform', input.platform)
      .eq('platform_account_id', input.platformAccountId)
      .maybeSingle();

    if (keyErr) {
      throwPostgrestError(keyErr, 'memeriksa akun sosial eksisting di Supabase');
    }

    if (accByKey) {
      const r = accByKey as Record<string, unknown>;
      existingAcc = {
        id: String(r.id),
        workspace_id: String(r.workspace_id),
        platform: String(r.platform) as PlatformType,
        platform_account_id: String(r.platform_account_id),
        username: (r.username as string | null) ?? null,
        display_name: String(r.display_name || ''),
        profile_picture_url: (r.profile_picture_url as string | null) ?? null,
        connection_status: String(r.connection_status || 'Connected'),
        is_default: r.is_default ? 1 : 0,
        token_expires_at: (r.token_expires_at as string | null) ?? null,
        last_synced_at: (r.last_synced_at as string | null) ?? null,
        last_error: (r.last_error as string | null) ?? null,
        metadata_json: JSON.stringify(safeJsonObject(r.metadata)),
        created_at: String(r.created_at || ts),
        updated_at: String(r.updated_at || ts),
      };
    }

    if (existingAcc) {
      const { data: credData, error: credErr } = await admin
        .from('oauth_credentials')
        .select('*')
        .eq('social_account_id', existingAcc.id)
        .maybeSingle();
      if (credErr) {
        throwPostgrestError(credErr, 'membaca kredensial OAuth eksisting dari Supabase');
      }
      if (credData) {
        const c = credData as Record<string, unknown>;
        existingCred = {
          id: String(c.id),
          workspace_id: String(c.workspace_id),
          social_account_id: String(c.social_account_id),
          access_token_encrypted: String(c.access_token_encrypted),
          refresh_token_encrypted: (c.refresh_token_encrypted as string | null) ?? null,
          token_type: String(c.token_type || 'Bearer'),
          scope: (c.scope as string | null) ?? null,
          expires_at: (c.expires_at as string | null) ?? null,
          refresh_expires_at: (c.refresh_expires_at as string | null) ?? null,
          rotated_at: (c.rotated_at as string | null) ?? null,
          created_at: String(c.created_at || ts),
          updated_at: String(c.updated_at || ts),
        };
      }
    }
  } else {
    existingAcc =
      (db
        .prepare(
          `SELECT * FROM social_accounts WHERE workspace_id = ? AND platform = ? AND platform_account_id = ?`
        )
        .get(input.workspaceId, input.platform, input.platformAccountId) as unknown as
        | SocialAccountRecord
        | undefined) ?? null;
    if (existingAcc) {
      existingCred =
        (db
          .prepare(`SELECT * FROM oauth_credentials WHERE social_account_id = ?`)
          .get(existingAcc.id) as unknown as OAuthCredentialRecord | undefined) ?? null;
    }
  }

  const accountId = existingAcc?.id || newId();
  const accountCreatedAt = existingAcc?.created_at || ts;
  const isDefault = Boolean(existingAcc?.is_default);

  // Clear any stale in-flight refresh promise for this account so freshly reauthorized credentials
  // can never be overwritten or raced by a pre-reauthorization refresh flight.
  inFlightRefreshes.delete(accountId);

  // Merge metadata cleanly, stripping any stale refresh lock or prior declined-permission error state
  const mergedMeta: Record<string, unknown> = {
    ...safeJsonObject(existingAcc?.metadata_json),
    ...input.metadata,
    auth_status: 'Connected',
    refresh_lock_at: null,
    refresh_lock_owner: null,
  };

  // Encrypt secrets with AES-256-GCM; NEVER discard an existing valid refresh_token if provider omitted it on reconnect
  const accessEnc = encryptSecret(input.accessToken);
  const refreshEnc = input.refreshToken
    ? encryptSecret(input.refreshToken)
    : existingCred?.refresh_token_encrypted ?? null;

  const effectiveRefreshExpiresAt =
    input.refreshExpiresAt !== undefined
      ? input.refreshExpiresAt
      : input.refreshToken
      ? null
      : existingCred?.refresh_expires_at ?? null;

  const credId = existingCred?.id || newId();
  const credCreatedAt = existingCred?.created_at || ts;

  if (admin) {
    await upsertSocialAccountRowToSupabase(admin, {
      id: accountId,
      workspace_id: input.workspaceId,
      platform: input.platform,
      platform_account_id: input.platformAccountId,
      username: input.username,
      display_name: input.displayName,
      profile_picture_url: input.profilePictureUrl,
      connection_status: 'Connected',
      is_default: isDefault,
      token_expires_at: input.expiresAt,
      last_synced_at: ts,
      last_error: null,
      archived_at: null,
      metadata: mergedMeta,
      created_at: accountCreatedAt,
      updated_at: ts,
    });

    const { error: credUpsertErr } = await admin.from('oauth_credentials').upsert(
      {
        id: credId,
        workspace_id: input.workspaceId,
        social_account_id: accountId,
        access_token_encrypted: accessEnc,
        refresh_token_encrypted: refreshEnc,
        token_type: input.tokenType || 'Bearer',
        scope: input.scope || existingCred?.scope || null,
        expires_at: input.expiresAt,
        refresh_expires_at: effectiveRefreshExpiresAt,
        rotated_at: ts,
        created_at: credCreatedAt,
        updated_at: ts,
      },
      { onConflict: 'social_account_id' }
    );

    if (credUpsertErr) {
      throwPostgrestError(credUpsertErr, 'menyimpan kredensial OAuth terenkripsi ke Supabase');
    }
  }

  const account = mirrorSocialAccountLocally({
    id: accountId,
    workspace_id: input.workspaceId,
    platform: input.platform,
    platform_account_id: input.platformAccountId,
    username: input.username,
    display_name: input.displayName,
    profile_picture_url: input.profilePictureUrl,
    connection_status: 'Connected',
    is_default: isDefault,
    token_expires_at: input.expiresAt,
    last_synced_at: ts,
    last_error: null,
    archived_at: null,
    metadata: mergedMeta,
    created_at: accountCreatedAt,
    updated_at: ts,
  });

  const credential = mirrorOAuthCredentialLocally({
    id: credId,
    workspace_id: input.workspaceId,
    social_account_id: accountId,
    access_token_encrypted: accessEnc,
    refresh_token_encrypted: refreshEnc,
    token_type: input.tokenType || 'Bearer',
    scope: input.scope || existingCred?.scope || null,
    expires_at: input.expiresAt,
    refresh_expires_at: effectiveRefreshExpiresAt,
    rotated_at: ts,
    created_at: credCreatedAt,
    updated_at: ts,
  });

  await recomputeIntegrationSummaryStatus(input.workspaceId, input.platform, {
    lastError: null,
  });

  return { account, credential };
}

/**
 * Updates social_accounts auth status & last_error authoritatively in Supabase + SQLite mirror,
 * and recomputes the parent integration_configs summary status.
 */
export async function updateAccountAuthStateAuthoritative(params: {
  account: SocialAccountRecord;
  status: AccountConnectionStatus;
  lastError: string | null;
  metadataPatch?: Record<string, unknown>;
  tokenExpiresAt?: string | null;
  lastSyncedAt?: string | null;
  skipIntegrationRecompute?: boolean;
}): Promise<SocialAccountRecord> {
  const ts = nowIso();
  const sanitizedError = params.lastError ? sanitizeProviderError(params.lastError) : null;
  const nextMeta: Record<string, unknown> = {
    ...safeJsonObject(params.account.metadata_json),
    ...(params.metadataPatch || {}),
    auth_status: params.status,
  };
  if (params.status !== 'Refreshing Token') {
    nextMeta.refresh_lock_at = null;
    nextMeta.refresh_lock_owner = null;
  }

  const tokenExpiresAt =
    params.tokenExpiresAt !== undefined ? params.tokenExpiresAt : params.account.token_expires_at;
  const lastSyncedAt =
    params.lastSyncedAt !== undefined ? params.lastSyncedAt : params.account.last_synced_at;

  const admin = getOptionalAdminClient();
  if (admin) {
    await upsertSocialAccountRowToSupabase(admin, {
      id: params.account.id,
      workspace_id: params.account.workspace_id,
      platform: params.account.platform,
      platform_account_id: params.account.platform_account_id,
      username: params.account.username,
      display_name: params.account.display_name,
      profile_picture_url: params.account.profile_picture_url,
      connection_status: params.status,
      is_default: Boolean(params.account.is_default),
      token_expires_at: tokenExpiresAt,
      last_synced_at: lastSyncedAt,
      last_error: sanitizedError,
      metadata: nextMeta,
      created_at: params.account.created_at,
      updated_at: ts,
    });
  }

  const updated = mirrorSocialAccountLocally({
    id: params.account.id,
    workspace_id: params.account.workspace_id,
    platform: params.account.platform,
    platform_account_id: params.account.platform_account_id,
    username: params.account.username,
    display_name: params.account.display_name,
    profile_picture_url: params.account.profile_picture_url,
    connection_status: params.status,
    is_default: Boolean(params.account.is_default),
    token_expires_at: tokenExpiresAt,
    last_synced_at: lastSyncedAt,
    last_error: sanitizedError,
    metadata: nextMeta,
    created_at: params.account.created_at,
    updated_at: ts,
  });

  if (!params.skipIntegrationRecompute) {
    await recomputeIntegrationSummaryStatus(updated.workspace_id, updated.platform).catch(() => undefined);
  }

  return updated;
}

// ============================================================================
// PLATFORM-SPECIFIC TOKEN REFRESH ADAPTERS
// ============================================================================

interface PlatformRefreshResult {
  accessToken: string;
  refreshToken: string | null; // null = keep existing encrypted refresh token
  expiresAt: string | null;
  refreshExpiresAt?: string | null;
  scope?: string | null;
  metadataPatch?: Record<string, unknown>;
}

async function refreshYouTubeToken(params: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}): Promise<PlatformRefreshResult> {
  const resp = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      refresh_token: params.refreshToken,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(20_000),
  });

  const rawText = await resp.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    // non-json
  }

  if (!resp.ok || !data.access_token) {
    const classified = classifyPlatformApiError({
      platform: 'youtube',
      httpStatus: resp.status,
      rawBody: rawText,
      parsedBody: data,
      stage: 'token_refresh',
    });
    throw new PlatformTokenError({
      message: classified.userMessage,
      code: classified.errorCode,
      kind: classified.kind,
      accountStatus: classified.accountStatus || 'Reconnection Required',
      retryable: classified.retryable,
      actionRequired: !classified.retryable,
      httpStatus: resp.status,
    });
  }

  const expiresIn = Number(data.expires_in || 3600);
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

  return {
    accessToken: String(data.access_token),
    refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : null,
    expiresAt,
    scope: typeof data.scope === 'string' && data.scope ? data.scope : null,
  };
}

async function refreshTikTokToken(params: {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  refreshExpiresAt: string | null;
}): Promise<PlatformRefreshResult> {
  // Detect expired TikTok refresh token before issuing a doomed request
  if (params.refreshExpiresAt && parseIsoMs(params.refreshExpiresAt) <= Date.now()) {
    throw new PlatformTokenError({
      message: 'Refresh token TikTok telah kedaluwarsa. Hubungkan ulang akun TikTok di halaman Akun.',
      code: 'TIKTOK_REFRESH_TOKEN_EXPIRED',
      kind: 'reconnection_required',
      accountStatus: 'Reconnection Required',
      retryable: false,
      actionRequired: true,
    });
  }

  const resp = await fetch(TIKTOK_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_key: params.clientId,
      client_secret: params.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: params.refreshToken,
    }),
    signal: AbortSignal.timeout(20_000),
  });

  const rawText = await resp.text();
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(rawText) as Record<string, unknown>;
  } catch {
    // non-json
  }

  if (!resp.ok || !data.access_token) {
    const classified = classifyPlatformApiError({
      platform: 'tiktok',
      httpStatus: resp.status,
      rawBody: rawText,
      parsedBody: data,
      stage: 'token_refresh',
    });
    const errObj =
      data.error && typeof data.error === 'object' ? (data.error as Record<string, unknown>) : null;
    const errCode =
      (typeof errObj?.code === 'string' && errObj.code) ||
      (typeof data.error === 'string' && data.error) ||
      null;
    throw new PlatformTokenError({
      message: formatTikTokEndpointError({
        endpoint: 'POST /v2/oauth/token/ (refresh_token)',
        httpStatus: resp.status,
        errorCode: errCode,
        providerMessage: classified.userMessage,
      }),
      code: classified.errorCode,
      kind: classified.kind,
      accountStatus: classified.accountStatus || 'Reconnection Required',
      retryable: classified.retryable,
      actionRequired: !classified.retryable,
      httpStatus: resp.status,
    });
  }

  const expiresIn = Number(data.expires_in || 86400);
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  const refreshExpiresIn = Number(data.refresh_expires_in || 0);
  const refreshExpiresAt =
    refreshExpiresIn > 0
      ? new Date(Date.now() + refreshExpiresIn * 1000).toISOString()
      : params.refreshExpiresAt;

  const refreshedScopeRaw = typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim() : null;
  const scopeAudit = refreshedScopeRaw ? evaluateTikTokScopeCapabilities(refreshedScopeRaw) : null;

  return {
    accessToken: String(data.access_token),
    refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : null,
    expiresAt,
    refreshExpiresAt,
    scope: scopeAudit ? scopeAudit.rawScopeString : null,
    metadataPatch: scopeAudit
      ? {
          grantedScopes: scopeAudit.grantedScopes,
          tiktokCapabilities: scopeAudit.capabilities,
          missingRecommendedScopes: scopeAudit.missingRecommendedScopes,
          refreshExpiresAt,
        }
      : { refreshExpiresAt },
  };
}

async function refreshMetaPageToken(params: {
  platform: 'facebook' | 'instagram';
  clientId: string;
  clientSecret: string;
  longLivedUserToken: string;
  account: SocialAccountRecord;
  metadata: Record<string, unknown>;
}): Promise<PlatformRefreshResult> {
  // Step 1: Exchange / extend the stored long-lived User token
  const exchangeUrl = new URL('https://graph.facebook.com/v21.0/oauth/access_token');
  exchangeUrl.searchParams.set('grant_type', 'fb_exchange_token');
  exchangeUrl.searchParams.set('client_id', params.clientId);
  exchangeUrl.searchParams.set('client_secret', params.clientSecret);
  exchangeUrl.searchParams.set('fb_exchange_token', params.longLivedUserToken);

  const llResp = await fetch(exchangeUrl.toString(), { signal: AbortSignal.timeout(20_000) });
  const llRaw = await llResp.text();
  let llData: Record<string, unknown> = {};
  try {
    llData = JSON.parse(llRaw) as Record<string, unknown>;
  } catch {
    // non-json
  }

  if (!llResp.ok || !llData.access_token) {
    const classified = classifyPlatformApiError({
      platform: params.platform,
      httpStatus: llResp.status,
      rawBody: llRaw,
      parsedBody: llData,
      stage: 'token_refresh',
    });
    throw new PlatformTokenError({
      message: classified.userMessage,
      code: classified.errorCode,
      kind: classified.kind === 'token_expired_or_invalid' ? 'reconnection_required' : classified.kind,
      accountStatus:
        classified.kind === 'transient' ? null : classified.accountStatus || 'Reconnection Required',
      retryable: classified.retryable,
      actionRequired: !classified.retryable,
      httpStatus: llResp.status,
    });
  }

  const nextUserToken = String(llData.access_token);
  const userExpiresIn = Number(llData.expires_in || 5184000); // ~60 days
  const userTokenExpiresAt = new Date(Date.now() + userExpiresIn * 1000).toISOString();

  // Step 2: Re-fetch managed Pages via primary /me/accounts (paginated)
  let pages: DiscoveredMetaPage[] = [];
  try {
    const discovered = await discoverMetaManagedPages({
      platform: params.platform,
      workspaceId: params.account.workspace_id,
      userToken: nextUserToken,
      includeInstagramFields: params.platform === 'instagram',
    });
    pages = discovered.pages;
  } catch (err) {
    if (err instanceof MetaOAuthError) {
      throw new PlatformTokenError({
        message: err.message,
        code: err.code,
        kind:
          err.accountStatus === 'Insufficient Permissions'
            ? 'insufficient_permissions'
            : 'reconnection_required',
        accountStatus: err.accountStatus || 'Reconnection Required',
        retryable: false,
        actionRequired: true,
        httpStatus: err.httpStatus,
      });
    }
    throw err;
  }

  if (params.platform === 'facebook') {
    const targetPageId = String(params.metadata.pageId || params.account.platform_account_id);
    let matched: DiscoveredMetaPage | undefined = pages.find((p) => p.id === targetPageId);

    // Fallback: if /me/accounts returned empty or omitted this directly-discovered Page,
    // query GET /{pageId}?fields=id,name,access_token directly using the renewed long-lived User token!
    if ((!matched || !matched.accessToken) && isValidNumericMetaId(targetPageId)) {
      try {
        matched = await discoverSingleMetaPageDirect({
          pageId: targetPageId,
          userToken: nextUserToken,
          platform: 'facebook',
          workspaceId: params.account.workspace_id,
          includeInstagramFields: false,
          discoveryMethod:
            params.metadata.discoveryMethod === 'manual_page_id'
              ? 'manual_page_id'
              : 'granular_direct_lookup',
          requirePageAccessToken: true,
          validatePageToken: true,
        });
      } catch (directErr) {
        if (directErr instanceof MetaOAuthError) {
          throw new PlatformTokenError({
            message: directErr.message,
            code: directErr.code,
            kind:
              directErr.accountStatus === 'Reconnection Required'
                ? 'reconnection_required'
                : 'insufficient_permissions',
            accountStatus: directErr.accountStatus || 'Insufficient Permissions',
            retryable: false,
            actionRequired: true,
            httpStatus: directErr.httpStatus,
          });
        }
      }
    }

    if (!matched || !matched.accessToken) {
      throw new PlatformTokenError({
        message: `${META_MESSAGES.PAGE_TOKEN_MISSING} Facebook Page (${params.account.display_name}) tidak lagi dapat diakses atau tidak mengembalikan Page Access Token. ${META_MESSAGES.REAUTH_REQUIRED}`,
        code: 'FACEBOOK_PAGE_ACCESS_LOST',
        kind: 'insufficient_permissions',
        accountStatus: 'Insufficient Permissions',
        retryable: false,
        actionRequired: true,
      });
    }
    return {
      accessToken: matched.accessToken,
      refreshToken: nextUserToken,
      expiresAt: userTokenExpiresAt,
      refreshExpiresAt: userTokenExpiresAt,
      metadataPatch: {
        pageId: matched.id,
        pageName: matched.name,
        pageTasks: matched.tasks,
        discoveryMethod:
          typeof params.metadata.discoveryMethod === 'string'
            ? params.metadata.discoveryMethod
            : matched.discoveryMethod,
        tokenKind: 'page_access_token',
        authFlow: 'meta_graph_business',
        userTokenExpiresAt,
      },
    };
  }

  // Instagram Reels via Meta Graph API (linked Facebook Page -> instagram_business_account / connected_instagram_account)
  const targetIgId = String(params.metadata.igUserId || params.account.platform_account_id);
  const targetLinkedPageId = params.metadata.linkedPageId ? String(params.metadata.linkedPageId) : null;
  let matchedPage: DiscoveredMetaPage | undefined =
    pages.find((p) => p.instagramAccount?.id === targetIgId) ||
    (targetLinkedPageId
      ? pages.find((p) => p.id === targetLinkedPageId && Boolean(p.instagramAccount?.id))
      : undefined);

  // If /me/accounts returned the linked Page but omitted instagram_business_account inline, probe via Page token
  if (!matchedPage && targetLinkedPageId) {
    const pageWithoutIg = pages.find((p) => p.id === targetLinkedPageId && Boolean(p.accessToken));
    if (pageWithoutIg && pageWithoutIg.accessToken) {
      const probedIg = await fetchLinkedInstagramForPage({
        pageId: pageWithoutIg.id,
        token: pageWithoutIg.accessToken,
      });
      if (probedIg) {
        matchedPage = { ...pageWithoutIg, instagramAccount: probedIg };
      }
    }
  }

  // Fallback 1: direct authorized lookup on the stored linkedPageId when /me/accounts returned empty or omitted it
  if ((!matchedPage || !matchedPage.accessToken || !matchedPage.instagramAccount?.id) && targetLinkedPageId && isValidNumericMetaId(targetLinkedPageId)) {
    try {
      const directLinked = await discoverSingleMetaPageDirect({
        pageId: targetLinkedPageId,
        userToken: nextUserToken,
        platform: 'instagram',
        workspaceId: params.account.workspace_id,
        includeInstagramFields: true,
        discoveryMethod:
          params.metadata.discoveryMethod === 'manual_page_id'
            ? 'manual_page_id'
            : 'granular_direct_lookup',
        requirePageAccessToken: true,
        validatePageToken: true,
      });
      if (directLinked.instagramAccount?.id) {
        matchedPage = directLinked;
      }
    } catch (directErr) {
      if (directErr instanceof MetaOAuthError && directErr.accountStatus === 'Reconnection Required') {
        throw new PlatformTokenError({
          message: directErr.message,
          code: directErr.code,
          kind: 'reconnection_required',
          accountStatus: 'Reconnection Required',
          retryable: false,
          actionRequired: true,
          httpStatus: directErr.httpStatus,
        });
      }
    }
  }

  // Fallback 2: if legacy Instagram metadata had no linkedPageId and /me/accounts was empty,
  // inspect /debug_token granular_scopes to find authorized Page IDs and probe them directly
  if ((!matchedPage || !matchedPage.accessToken || !matchedPage.instagramAccount?.id) && pages.length === 0) {
    try {
      const audit = await inspectMetaUserTokenAndPermissions({
        platform: 'instagram',
        workspaceId: params.account.workspace_id,
        userToken: nextUserToken,
        clientId: params.clientId,
        clientSecret: params.clientSecret,
      });
      if (Array.isArray(audit.granularPageTargetIds) && audit.granularPageTargetIds.length > 0) {
        for (const candidateId of audit.granularPageTargetIds.slice(0, 15)) {
          try {
            const directCandidate = await discoverSingleMetaPageDirect({
              pageId: candidateId,
              userToken: nextUserToken,
              platform: 'instagram',
              workspaceId: params.account.workspace_id,
              includeInstagramFields: true,
              discoveryMethod: 'granular_direct_lookup',
              requirePageAccessToken: true,
              validatePageToken: true,
            });
            if (directCandidate.instagramAccount?.id === targetIgId) {
              matchedPage = directCandidate;
              break;
            }
          } catch {
            // Continue checking remaining granular candidates
          }
        }
      }
    } catch {
      // Non-fatal fallback
    }
  }

  if (!matchedPage || !matchedPage.accessToken || !matchedPage.instagramAccount?.id) {
    throw new PlatformTokenError({
      message: `${META_MESSAGES.INSTAGRAM_NOT_LINKED} Akun Instagram Profesional (${params.account.display_name}) tidak lagi tertaut ke Facebook Page yang dapat diakses. ${META_MESSAGES.REAUTH_REQUIRED}`,
      code: 'INSTAGRAM_PROFESSIONAL_LINK_LOST',
      kind: 'insufficient_permissions',
      accountStatus: 'Insufficient Permissions',
      retryable: false,
      actionRequired: true,
    });
  }

  return {
    accessToken: matchedPage.accessToken,
    refreshToken: nextUserToken,
    expiresAt: userTokenExpiresAt,
    refreshExpiresAt: userTokenExpiresAt,
    metadataPatch: {
      igUserId: matchedPage.instagramAccount.id,
      linkedPageId: matchedPage.id,
      linkedPageName: matchedPage.name,
      discoveryMethod:
        typeof params.metadata.discoveryMethod === 'string'
          ? params.metadata.discoveryMethod
          : matchedPage.discoveryMethod,
      tokenKind: 'page_access_token',
      authFlow: 'meta_instagram_graph',
      userTokenExpiresAt,
    },
  };
}

// ============================================================================
// CONCURRENT-SAFE TOKEN RESOLUTION & REFRESH ENGINE
// ============================================================================

function tokenNeedsProactiveRefresh(params: {
  platform: PlatformType;
  credential: OAuthCredentialRecord;
  metadata: Record<string, unknown>;
}): boolean {
  const { platform, credential, metadata } = params;
  const now = Date.now();
  const buffer = PROACTIVE_REFRESH_BUFFER_MS[platform];

  if (platform === 'facebook' || platform === 'instagram') {
    // Legacy Meta Page access tokens without a stored long-lived User token are often non-expiring;
    // do NOT proactively mark them expired unless we actually have a User token to renew with.
    if (!credential.refresh_token_encrypted) {
      return false;
    }
    const userExpMs = parseIsoMs(
      typeof metadata.userTokenExpiresAt === 'string'
        ? metadata.userTokenExpiresAt
        : credential.refresh_expires_at || credential.expires_at
    );
    if (!userExpMs) return false;
    return userExpMs - now <= buffer;
  }

  // YouTube & TikTok: proactively refresh if expires_at is missing or within proactive window
  const expMs = parseIsoMs(credential.expires_at);
  if (!expMs) return Boolean(credential.refresh_token_encrypted);
  return expMs - now <= buffer;
}

/**
 * Acquires a valid access token for a social account from authoritative Supabase credentials,
 * proactively refreshing when near expiration (or when forceRefresh=true on HTTP 401),
 * with both in-process singleflight and cross-instance Supabase concurrency protection.
 */
export async function ensureValidAccountToken(
  socialAccountId: string,
  options?: {
    forceRefresh?: boolean;
    failedTokenFingerprint?: string;
  }
): Promise<ValidTokenContext> {
  const forceRefresh = Boolean(options?.forceRefresh);
  const failedTokenFingerprint = options?.failedTokenFingerprint;

  // Fast path: if an in-process refresh is already running for this account, join it!
  const existingFlight = inFlightRefreshes.get(socialAccountId);
  if (existingFlight) {
    const result = await existingFlight;
    if (!forceRefresh || !failedTokenFingerprint || result.tokenFingerprint !== failedTokenFingerprint) {
      return result;
    }
  }

  // Load authoritative bundle from Supabase (or local SQLite if Supabase unconfigured)
  const bundle = await loadAuthoritativeAccountBundle(socialAccountId);
  if (!bundle.account) {
    throw new PlatformTokenError({
      message: 'Akun media sosial tidak ditemukan.',
      code: 'ACCOUNT_NOT_FOUND',
      kind: 'reconnection_required',
      accountStatus: null,
      retryable: false,
      actionRequired: true,
    });
  }

  if (!bundle.credential) {
    await updateAccountAuthStateAuthoritative({
      account: bundle.account,
      status: 'Reconnection Required',
      lastError: 'Kredensial OAuth tidak ditemukan untuk akun ini. Hubungkan ulang akun.',
    }).catch(() => undefined);
    throw new PlatformTokenError({
      message: `Kredensial OAuth untuk ${bundle.account.display_name} tidak ditemukan. Hubungkan ulang akun.`,
      code: 'OAUTH_CREDENTIALS_MISSING',
      kind: 'reconnection_required',
      accountStatus: 'Reconnection Required',
      retryable: false,
      actionRequired: true,
    });
  }

  const metadata = safeJsonObject(bundle.account.metadata_json);
  const decryptedAccessToken = decryptSecret(bundle.credential.access_token_encrypted);
  const currentFingerprint = sha256Hex(decryptedAccessToken);

  // If reactive refresh was requested for a specific failed token, but Supabase ALREADY has a different
  // fresher token (rotated by another serverless instance!), adopt it immediately without calling provider!
  if (forceRefresh && failedTokenFingerprint && currentFingerprint !== failedTokenFingerprint) {
    const needsRefresh = tokenNeedsProactiveRefresh({
      platform: bundle.account.platform,
      credential: bundle.credential,
      metadata,
    });
    if (!needsRefresh) {
      return {
        socialAccountId: bundle.account.id,
        workspaceId: bundle.account.workspace_id,
        platform: bundle.account.platform,
        accessToken: decryptedAccessToken,
        tokenFingerprint: currentFingerprint,
        expiresAt: bundle.credential.expires_at,
        refreshExpiresAt: bundle.credential.refresh_expires_at,
        scope: bundle.credential.scope,
        refreshed: true,
        account: bundle.account,
        metadata,
      };
    }
  }

  const needsRefresh =
    forceRefresh ||
    tokenNeedsProactiveRefresh({
      platform: bundle.account.platform,
      credential: bundle.credential,
      metadata,
    });

  if (!needsRefresh) {
    return {
      socialAccountId: bundle.account.id,
      workspaceId: bundle.account.workspace_id,
      platform: bundle.account.platform,
      accessToken: decryptedAccessToken,
      tokenFingerprint: currentFingerprint,
      expiresAt: bundle.credential.expires_at,
      refreshExpiresAt: bundle.credential.refresh_expires_at,
      scope: bundle.credential.scope,
      refreshed: false,
      account: bundle.account,
      metadata,
    };
  }

  // Re-check inFlightRefreshes synchronously AFTER awaiting loadAuthoritativeAccountBundle!
  // Because JS is single-threaded between awaits, the first caller to reach this point inserts
  // its promise synchronously and all concurrent callers join the exact same refresh flight.
  const concurrentFlight = inFlightRefreshes.get(socialAccountId);
  if (concurrentFlight) {
    const result = await concurrentFlight;
    if (!forceRefresh || !failedTokenFingerprint || result.tokenFingerprint !== failedTokenFingerprint) {
      return result;
    }
  }

  // Run singleflight-protected refresh for this account
  const refreshPromise = executeProtectedTokenRefresh({
    socialAccountId,
    snapshotRotatedAt: bundle.credential.rotated_at,
    snapshotFingerprint: failedTokenFingerprint || currentFingerprint,
    forceRefresh,
  });

  inFlightRefreshes.set(socialAccountId, refreshPromise);
  try {
    return await refreshPromise;
  } finally {
    if (inFlightRefreshes.get(socialAccountId) === refreshPromise) {
      inFlightRefreshes.delete(socialAccountId);
    }
  }
}

async function executeProtectedTokenRefresh(params: {
  socialAccountId: string;
  snapshotRotatedAt: string | null;
  snapshotFingerprint: string;
  forceRefresh: boolean;
}): Promise<ValidTokenContext> {
  const admin = getOptionalAdminClient();

  // Step 1: Cross-instance coordination — check if another Vercel instance is currently refreshing or just finished
  let latestBundle = await loadAuthoritativeAccountBundle(params.socialAccountId);
  if (!latestBundle.account || !latestBundle.credential) {
    throw new PlatformTokenError({
      message: 'Kredensial OAuth akun tidak ditemukan saat menyegarkan token.',
      code: 'OAUTH_CREDENTIALS_MISSING',
      kind: 'reconnection_required',
      accountStatus: 'Reconnection Required',
      retryable: false,
      actionRequired: true,
    });
  }

  const checkAdoptedFreshToken = (
    bundle: Awaited<ReturnType<typeof loadAuthoritativeAccountBundle>>
  ): ValidTokenContext | null => {
    if (!bundle.account || !bundle.credential) return null;
    const token = decryptSecret(bundle.credential.access_token_encrypted);
    const fp = sha256Hex(token);
    const meta = safeJsonObject(bundle.account.metadata_json);
    const rotatedChanged =
      Boolean(bundle.credential.rotated_at) &&
      parseIsoMs(bundle.credential.rotated_at) > parseIsoMs(params.snapshotRotatedAt);
    const tokenChanged = fp !== params.snapshotFingerprint;
    const stillNeedsRefresh = tokenNeedsProactiveRefresh({
      platform: bundle.account.platform,
      credential: bundle.credential,
      metadata: meta,
    });
    if ((rotatedChanged || tokenChanged) && !stillNeedsRefresh) {
      return {
        socialAccountId: bundle.account.id,
        workspaceId: bundle.account.workspace_id,
        platform: bundle.account.platform,
        accessToken: token,
        tokenFingerprint: fp,
        expiresAt: bundle.credential.expires_at,
        refreshExpiresAt: bundle.credential.refresh_expires_at,
        scope: bundle.credential.scope,
        refreshed: true,
        account: bundle.account,
        metadata: meta,
      };
    }
    return null;
  };

  const adoptedImmediately = checkAdoptedFreshToken(latestBundle);
  if (adoptedImmediately) return adoptedImmediately;

  // If another serverless instance holds a fresh refresh lock (< 12s old), poll briefly so we adopt its rotated token
  // (crucial for TikTok, where two concurrent refresh calls would invalidate the rotated refresh_token!)
  if (admin) {
    const meta = safeJsonObject(latestBundle.account.metadata_json);
    const lockAtMs = parseIsoMs(typeof meta.refresh_lock_at === 'string' ? meta.refresh_lock_at : null);
    const lockOwner = typeof meta.refresh_lock_owner === 'string' ? meta.refresh_lock_owner : null;
    if (lockAtMs > 0 && Date.now() - lockAtMs < CROSS_INSTANCE_LOCK_TTL_MS && lockOwner !== INSTANCE_OWNER_ID) {
      const deadline = Date.now() + CROSS_INSTANCE_POLL_WINDOW_MS;
      while (Date.now() < deadline) {
        await sleep(300 + Math.floor(Math.random() * 200));
        latestBundle = await loadAuthoritativeAccountBundle(params.socialAccountId);
        const adopted = checkAdoptedFreshToken(latestBundle);
        if (adopted) return adopted;
        const polledMeta = safeJsonObject(latestBundle.account?.metadata_json);
        const polledLockAt = parseIsoMs(
          typeof polledMeta.refresh_lock_at === 'string' ? polledMeta.refresh_lock_at : null
        );
        if (!polledLockAt || Date.now() - polledLockAt >= CROSS_INSTANCE_LOCK_TTL_MS) {
          break;
        }
      }
    }
  }

  if (!latestBundle.account || !latestBundle.credential) {
    throw new PlatformTokenError({
      message: 'Kredensial OAuth akun tidak ditemukan.',
      code: 'OAUTH_CREDENTIALS_MISSING',
      kind: 'reconnection_required',
      accountStatus: 'Reconnection Required',
      retryable: false,
      actionRequired: true,
    });
  }

  const account = latestBundle.account;
  const credential = latestBundle.credential;
  const integration = latestBundle.integration;
  const metadata = safeJsonObject(account.metadata_json);

  // Verify refresh capability
  if (!credential.refresh_token_encrypted) {
    const status: AccountConnectionStatus =
      account.platform === 'facebook' || account.platform === 'instagram'
        ? 'Reconnection Required'
        : 'Reconnection Required';
    const message =
      account.platform === 'facebook' || account.platform === 'instagram'
        ? `Token akses ${account.platform === 'instagram' ? 'Instagram' : 'Facebook'} tidak valid atau kedaluwarsa dan tidak memiliki long-lived User token tersimpan. Hubungkan ulang akun untuk mengaktifkan pembaruan otomatis.`
        : `Token ${account.platform} telah kedaluwarsa dan tidak memiliki refresh token tersimpan. Hubungkan ulang akun di halaman Akun.`;

    await updateAccountAuthStateAuthoritative({
      account,
      status,
      lastError: message,
    }).catch(() => undefined);

    throw new PlatformTokenError({
      message,
      code: `${account.platform.toUpperCase()}_NO_REFRESH_TOKEN`,
      kind: 'reconnection_required',
      accountStatus: status,
      retryable: false,
      actionRequired: true,
    });
  }

  if (!integration || !integration.client_id_encrypted || !integration.client_secret_encrypted) {
    const message = `Kredensial aplikasi OAuth ${account.platform} belum dikonfigurasi sehingga token tidak dapat diperbarui.`;
    await updateAccountAuthStateAuthoritative({
      account,
      status: 'Error',
      lastError: message,
    }).catch(() => undefined);
    throw new PlatformTokenError({
      message,
      code: 'INTEGRATION_NOT_CONFIGURED',
      kind: 'reconnection_required',
      accountStatus: 'Error',
      retryable: false,
      actionRequired: true,
    });
  }

  const clientId = decryptSecret(integration.client_id_encrypted);
  const clientSecret = decryptSecret(integration.client_secret_encrypted);
  const refreshToken = decryptSecret(credential.refresh_token_encrypted);

  // Step 2: Mark account as "Refreshing Token" with cross-instance lease metadata
  const lockTs = nowIso();
  const lockedAccount = await updateAccountAuthStateAuthoritative({
    account,
    status: 'Refreshing Token',
    lastError: null,
    metadataPatch: {
      refresh_lock_at: lockTs,
      refresh_lock_owner: INSTANCE_OWNER_ID,
    },
    skipIntegrationRecompute: true,
  }).catch(() => account);

  // Step 3: Execute platform-specific refresh call
  let refreshed: PlatformRefreshResult;
  try {
    if (account.platform === 'youtube') {
      refreshed = await refreshYouTubeToken({ clientId, clientSecret, refreshToken });
    } else if (account.platform === 'tiktok') {
      refreshed = await refreshTikTokToken({
        clientId,
        clientSecret,
        refreshToken,
        refreshExpiresAt: credential.refresh_expires_at,
      });
    } else {
      refreshed = await refreshMetaPageToken({
        platform: account.platform,
        clientId,
        clientSecret,
        longLivedUserToken: refreshToken,
        account: lockedAccount,
        metadata,
      });
    }
  } catch (err) {
    if (err instanceof PlatformTokenError) {
      if (err.accountStatus) {
        await updateAccountAuthStateAuthoritative({
          account: lockedAccount,
          status: err.accountStatus,
          lastError: err.message,
        }).catch(() => undefined);
      } else {
        // Transient error: restore prior non-locking status without breaking valid connection
        const restoredStatus = resolveEffectiveAccountStatus(account.connection_status, account.metadata_json);
        await updateAccountAuthStateAuthoritative({
          account: lockedAccount,
          status: restoredStatus === 'Refreshing Token' ? 'Connected' : restoredStatus,
          lastError: err.message,
        }).catch(() => undefined);
      }
      throw err;
    }

    const sanitized = sanitizeProviderError(err, `Gagal menyegarkan token ${account.platform}.`);
    const restoredStatus = resolveEffectiveAccountStatus(account.connection_status, account.metadata_json);
    await updateAccountAuthStateAuthoritative({
      account: lockedAccount,
      status: restoredStatus === 'Refreshing Token' ? 'Token Expired' : restoredStatus,
      lastError: sanitized,
    }).catch(() => undefined);

    throw new PlatformTokenError({
      message: sanitized,
      code: `${account.platform.toUpperCase()}_REFRESH_NETWORK_ERROR`,
      kind: 'transient',
      accountStatus: null,
      retryable: true,
      actionRequired: false,
    });
  }

  // Step 4: Atomically persist rotated credentials to authoritative Supabase FIRST, then mirror locally
  const ts = nowIso();
  const nextAccessEnc = encryptSecret(refreshed.accessToken);
  const nextRefreshEnc = refreshed.refreshToken
    ? encryptSecret(refreshed.refreshToken)
    : credential.refresh_token_encrypted;
  const nextRefreshExpiresAt =
    refreshed.refreshExpiresAt !== undefined ? refreshed.refreshExpiresAt : credential.refresh_expires_at;
  const nextScope = refreshed.scope || credential.scope;
  const nextMeta: Record<string, unknown> = {
    ...metadata,
    ...(refreshed.metadataPatch || {}),
    auth_status: 'Connected',
    refresh_lock_at: null,
    refresh_lock_owner: null,
    last_token_refresh_at: ts,
  };

  if (admin) {
    const { error: credErr } = await admin.from('oauth_credentials').upsert(
      {
        id: credential.id,
        workspace_id: credential.workspace_id,
        social_account_id: credential.social_account_id,
        access_token_encrypted: nextAccessEnc,
        refresh_token_encrypted: nextRefreshEnc,
        token_type: credential.token_type || 'Bearer',
        scope: nextScope,
        expires_at: refreshed.expiresAt,
        refresh_expires_at: nextRefreshExpiresAt,
        rotated_at: ts,
        created_at: credential.created_at,
        updated_at: ts,
      },
      { onConflict: 'social_account_id' }
    );

    if (credErr) {
      throwPostgrestError(credErr, 'menyimpan token OAuth hasil refresh ke Supabase');
    }
  }

  mirrorOAuthCredentialLocally({
    id: credential.id,
    workspace_id: credential.workspace_id,
    social_account_id: credential.social_account_id,
    access_token_encrypted: nextAccessEnc,
    refresh_token_encrypted: nextRefreshEnc,
    token_type: credential.token_type || 'Bearer',
    scope: nextScope,
    expires_at: refreshed.expiresAt,
    refresh_expires_at: nextRefreshExpiresAt,
    rotated_at: ts,
    created_at: credential.created_at,
    updated_at: ts,
  });

  const updatedAccount = await updateAccountAuthStateAuthoritative({
    account: lockedAccount,
    status: 'Connected',
    lastError: null,
    tokenExpiresAt: refreshed.expiresAt,
    lastSyncedAt: ts,
    metadataPatch: nextMeta,
  });

  return {
    socialAccountId: updatedAccount.id,
    workspaceId: updatedAccount.workspace_id,
    platform: updatedAccount.platform,
    accessToken: refreshed.accessToken,
    tokenFingerprint: sha256Hex(refreshed.accessToken),
    expiresAt: refreshed.expiresAt,
    refreshExpiresAt: nextRefreshExpiresAt,
    scope: nextScope,
    refreshed: true,
    account: updatedAccount,
    metadata: nextMeta,
  };
}

// ============================================================================
// SAFE SINGLE-RETRY AUTH EXECUTION WRAPPER
// ============================================================================

export interface AuthAttemptResponse<T> {
  ok: true;
  data: T;
  tokenCtx: ValidTokenContext;
}

export interface AuthAttemptFailure {
  ok: false;
  httpStatus?: number;
  rawBody?: string;
  parsedBody?: Record<string, unknown> | null;
}

/**
 * Executes an idempotent/pre-commit platform API call with automatic proactive token refresh
 * and a SINGLE reactive refresh + retry if the provider returns an expired/invalid token error (e.g. HTTP 401).
 *
 * IMPORTANT: Callers must ONLY wrap read-only or session-initialization requests here
 * (never binary upload transfers or final publish commitments) to guarantee zero duplicate uploads/publications.
 */
export async function executeWithPlatformAuth<T>(params: {
  socialAccountId: string;
  platform: PlatformType;
  stage?: 'api_call' | 'publish';
  allowRetryAfterRefresh?: boolean;
  execute: (ctx: ValidTokenContext) => Promise<{ ok: true; data: T } | AuthAttemptFailure>;
}): Promise<AuthAttemptResponse<T>> {
  const allowRetry = params.allowRetryAfterRefresh !== false;
  const stage = params.stage || 'api_call';

  const firstCtx = await ensureValidAccountToken(params.socialAccountId);
  const firstResult = await params.execute(firstCtx);

  if (firstResult.ok) {
    return { ok: true, data: firstResult.data, tokenCtx: firstCtx };
  }

  const firstClassified = classifyPlatformApiError({
    platform: params.platform,
    httpStatus: firstResult.httpStatus,
    rawBody: firstResult.rawBody,
    parsedBody: firstResult.parsedBody,
    stage,
  });

  // Reactive recovery: refresh token ONCE and retry ONLY if classified as expired/invalid token and retry is safe
  if (allowRetry && firstClassified.retryAfterRefresh) {
    const refreshedCtx = await ensureValidAccountToken(params.socialAccountId, {
      forceRefresh: true,
      failedTokenFingerprint: firstCtx.tokenFingerprint,
    });

    const retryResult = await params.execute(refreshedCtx);
    if (retryResult.ok) {
      return { ok: true, data: retryResult.data, tokenCtx: refreshedCtx };
    }

    const retryClassified = classifyPlatformApiError({
      platform: params.platform,
      httpStatus: retryResult.httpStatus,
      rawBody: retryResult.rawBody,
      parsedBody: retryResult.parsedBody,
      stage,
    });

    const finalStatus: AccountConnectionStatus | null =
      retryClassified.kind === 'token_expired_or_invalid'
        ? 'Reconnection Required'
        : retryClassified.accountStatus;

    if (finalStatus) {
      await updateAccountAuthStateAuthoritative({
        account: refreshedCtx.account,
        status: finalStatus,
        lastError: retryClassified.userMessage,
      }).catch(() => undefined);
    }

    throw new PlatformTokenError({
      message: retryClassified.userMessage,
      code: retryClassified.errorCode,
      kind: retryClassified.kind === 'token_expired_or_invalid' ? 'reconnection_required' : retryClassified.kind,
      accountStatus: finalStatus,
      retryable: retryClassified.retryable,
      actionRequired: retryClassified.actionRequired || finalStatus !== null,
      httpStatus: retryResult.httpStatus,
    });
  }

  // Non-refreshable error: persist accurate account status if applicable
  if (firstClassified.accountStatus) {
    await updateAccountAuthStateAuthoritative({
      account: firstCtx.account,
      status: firstClassified.accountStatus,
      lastError: firstClassified.userMessage,
    }).catch(() => undefined);
  }

  throw new PlatformTokenError({
    message: firstClassified.userMessage,
    code: firstClassified.errorCode,
    kind: firstClassified.kind,
    accountStatus: firstClassified.accountStatus,
    retryable: firstClassified.retryable,
    actionRequired: firstClassified.actionRequired,
    httpStatus: firstResult.httpStatus,
  });
}

// ============================================================================
// LIVE ACCOUNT CONNECTION VALIDATION (ALL 4 PLATFORMS)
// ============================================================================

export async function validateAccountConnection(socialAccountId: string): Promise<{
  ok: boolean;
  status: AccountConnectionStatus;
  refreshed: boolean;
  message: string;
  accountName: string;
}> {
  const bundle = await loadAuthoritativeAccountBundle(socialAccountId);
  if (!bundle.account) {
    return {
      ok: false,
      status: 'Disconnected',
      refreshed: false,
      message: 'Akun media sosial tidak ditemukan.',
      accountName: '',
    };
  }

  const account = bundle.account;
  const platform = account.platform;

  try {
    if (platform === 'youtube') {
      const result = await executeWithPlatformAuth<{
        channelTitle: string;
        channelId: string;
      }>({
        socialAccountId,
        platform: 'youtube',
        stage: 'api_call',
        execute: async (ctx) => {
          const r = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
            headers: { Authorization: `Bearer ${ctx.accessToken}` },
            signal: AbortSignal.timeout(15_000),
          });
          const raw = await r.text();
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            // non-json
          }
          if (!r.ok) {
            return { ok: false, httpStatus: r.status, rawBody: raw, parsedBody: parsed };
          }
          const items = Array.isArray(parsed?.items) ? (parsed.items as Array<Record<string, unknown>>) : [];
          if (!items.length) {
            return {
              ok: false,
              httpStatus: 403,
              rawBody: JSON.stringify({
                error: {
                  message: 'Tidak ada channel YouTube aktif pada akun Google ini.',
                  errors: [{ reason: 'youtubeSignupRequired' }],
                },
              }),
            };
          }
          const ch = items[0];
          const snippet = (ch.snippet as Record<string, unknown> | undefined) || {};
          return {
            ok: true,
            data: {
              channelId: String(ch.id || account.platform_account_id),
              channelTitle: String(snippet.title || account.display_name),
            },
          };
        },
      });

      // Verify granted upload scope if recorded
      const grantedScope = result.tokenCtx.scope || '';
      if (grantedScope && !grantedScope.includes('youtube.upload')) {
        const msg = 'Scope youtube.upload belum diberikan oleh akun Google ini. Hubungkan ulang akun YouTube.';
        await updateAccountAuthStateAuthoritative({
          account: result.tokenCtx.account,
          status: 'Insufficient Permissions',
          lastError: msg,
        });
        return {
          ok: false,
          status: 'Insufficient Permissions',
          refreshed: result.tokenCtx.refreshed,
          message: msg,
          accountName: account.display_name,
        };
      }

      await updateAccountAuthStateAuthoritative({
        account: result.tokenCtx.account,
        status: 'Connected',
        lastError: null,
        lastSyncedAt: nowIso(),
      });

      return {
        ok: true,
        status: 'Connected',
        refreshed: result.tokenCtx.refreshed,
        message: result.tokenCtx.refreshed
          ? `Token YouTube berhasil diperbarui otomatis dan koneksi terverifikasi untuk ${result.data.channelTitle}.`
          : `Koneksi YouTube Data API v3 terverifikasi untuk ${result.data.channelTitle}.`,
        accountName: result.data.channelTitle,
      };
    }

    if (platform === 'tiktok') {
      const initialScopeAudit = evaluateTikTokScopeCapabilities(bundle.credential?.scope || '');
      const result = await executeWithPlatformAuth<{ displayName: string; profileFetched: boolean }>({
        socialAccountId,
        platform: 'tiktok',
        stage: 'api_call',
        execute: async (ctx) => {
          const currentAudit = evaluateTikTokScopeCapabilities(ctx.scope || '');
          // If user.info.basic was explicitly omitted during OAuth, do not fail connection validation over optional profile lookup
          if (currentAudit.grantedScopes.length > 0 && !currentAudit.capabilities.canReadBasicProfile) {
            return {
              ok: true,
              data: {
                displayName: account.display_name,
                profileFetched: false,
              },
            };
          }

          const allowedFields = buildTikTokUserInfoFields(currentAudit.grantedScopes);
          const fieldsParam = allowedFields.join(',');
          const r = await fetch(
            `${TIKTOK_USER_INFO_URL}?fields=${encodeURIComponent(fieldsParam)}`,
            {
              headers: { Authorization: `Bearer ${ctx.accessToken}` },
              signal: AbortSignal.timeout(15_000),
            }
          );
          const raw = await r.text();
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            // non-json
          }
          const errObj =
            parsed?.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null;
          const errCode = typeof errObj?.code === 'string' ? errObj.code.toLowerCase() : '';
          if (!r.ok || (errCode && errCode !== 'ok')) {
            const detailedMsg = formatTikTokEndpointError({
              endpoint: `GET /v2/user/info/ (fields=${fieldsParam})`,
              httpStatus: r.status,
              errorCode: errCode || null,
              providerMessage: typeof errObj?.message === 'string' ? errObj.message : raw,
              expectedScopes: allowedFields.includes('username')
                ? ['user.info.basic', 'user.info.profile']
                : ['user.info.basic'],
              grantedScopes: currentAudit.grantedScopes,
            });
            return {
              ok: false,
              httpStatus: r.status,
              rawBody: raw,
              parsedBody: {
                ...(parsed || {}),
                error: {
                  ...(errObj || {}),
                  code: errCode || `http_${r.status}`,
                  message: detailedMsg,
                },
              },
            };
          }
          const user = ((parsed?.data as Record<string, unknown> | undefined)?.user || {}) as Record<
            string,
            unknown
          >;
          return {
            ok: true,
            data: {
              displayName: String(user.display_name || user.username || account.display_name),
              profileFetched: true,
            },
          };
        },
      });

      const finalScopeAudit = evaluateTikTokScopeCapabilities(
        result.tokenCtx.scope || initialScopeAudit.rawScopeString
      );
      const capabilitySummary = buildTikTokCapabilitySummaryIndonesian(finalScopeAudit);

      // Account connection remains Connected even when video.publish/video.upload are absent;
      // capabilities are tracked separately in metadata so publishing/uploading enforces exact scopes.
      await updateAccountAuthStateAuthoritative({
        account: result.tokenCtx.account,
        status: 'Connected',
        lastError: null,
        lastSyncedAt: nowIso(),
        metadataPatch: {
          grantedScopes: finalScopeAudit.grantedScopes,
          tiktokCapabilities: finalScopeAudit.capabilities,
          missingRecommendedScopes: finalScopeAudit.missingRecommendedScopes,
        },
      });

      return {
        ok: true,
        status: 'Connected',
        refreshed: result.tokenCtx.refreshed,
        message: result.tokenCtx.refreshed
          ? `Token TikTok berhasil diperbarui otomatis dan koneksi terverifikasi untuk ${result.data.displayName}. ${capabilitySummary}`
          : `Koneksi TikTok terverifikasi aktif untuk ${result.data.displayName}. ${capabilitySummary}`,
        accountName: result.data.displayName,
      };
    }

    if (platform === 'facebook') {
      const meta = safeJsonObject(account.metadata_json);
      const pageId = String(meta.pageId || account.platform_account_id);
      const result = await executeWithPlatformAuth<{ pageName: string }>({
        socialAccountId,
        platform: 'facebook',
        stage: 'api_call',
        execute: async (ctx) => {
          const r = await fetch(
            `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}?fields=id,name`,
            {
              headers: { Authorization: `Bearer ${ctx.accessToken}` },
              signal: AbortSignal.timeout(15_000),
            }
          );
          const raw = await r.text();
          let parsed: Record<string, unknown> | null = null;
          try {
            parsed = JSON.parse(raw) as Record<string, unknown>;
          } catch {
            // non-json
          }
          if (!r.ok || !parsed?.id) {
            return { ok: false, httpStatus: r.status, rawBody: raw, parsedBody: parsed };
          }
          return {
            ok: true,
            data: { pageName: String(parsed.name || account.display_name) },
          };
        },
      });

      // Optionally verify granted permissions when long-lived User token is stored
      const latestCred = (await loadAuthoritativeAccountBundle(socialAccountId)).credential;
      if (latestCred?.refresh_token_encrypted) {
        const permCheck = await verifyMetaUserPermissions({
          userToken: decryptSecret(latestCred.refresh_token_encrypted),
          required: [...META_FACEBOOK_SCOPES],
        });
        if (permCheck.checked && permCheck.missing.length > 0) {
          const msg = `Izin Facebook berikut belum aktif: ${permCheck.missing.join(', ')}. Klik "Hubungkan Ulang" dan pilih Edit Access pada dialog Meta.`;
          await updateAccountAuthStateAuthoritative({
            account: result.tokenCtx.account,
            status: 'Insufficient Permissions',
            lastError: msg,
          });
          return {
            ok: false,
            status: 'Insufficient Permissions',
            refreshed: result.tokenCtx.refreshed,
            message: msg,
            accountName: result.data.pageName,
          };
        }
      }

      await updateAccountAuthStateAuthoritative({
        account: result.tokenCtx.account,
        status: 'Connected',
        lastError: null,
        lastSyncedAt: nowIso(),
      });

      return {
        ok: true,
        status: 'Connected',
        refreshed: result.tokenCtx.refreshed,
        message: result.tokenCtx.refreshed
          ? `Token Facebook Page berhasil diperbarui dan terverifikasi untuk ${result.data.pageName}.`
          : `Koneksi Facebook Graph API (Reels) terverifikasi untuk ${result.data.pageName}.`,
        accountName: result.data.pageName,
      };
    }

    // Instagram Reels via Meta Graph API (Facebook Login for Business)
    const meta = safeJsonObject(account.metadata_json);
    const igUserId = String(meta.igUserId || account.platform_account_id);
    const result = await executeWithPlatformAuth<{ username: string }>({
      socialAccountId,
      platform: 'instagram',
      stage: 'api_call',
      execute: async (ctx) => {
        const r = await fetch(
          `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}?fields=id,username,name`,
          {
            headers: { Authorization: `Bearer ${ctx.accessToken}` },
            signal: AbortSignal.timeout(15_000),
          }
        );
        const raw = await r.text();
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // non-json
        }
        if (!r.ok || !parsed?.id) {
          return { ok: false, httpStatus: r.status, rawBody: raw, parsedBody: parsed };
        }
        return {
          ok: true,
          data: { username: String(parsed.username || parsed.name || account.display_name) },
        };
      },
    });

    const latestCred = (await loadAuthoritativeAccountBundle(socialAccountId)).credential;
    if (latestCred?.refresh_token_encrypted) {
      const permCheck = await verifyMetaUserPermissions({
        userToken: decryptSecret(latestCred.refresh_token_encrypted),
        required: [...META_INSTAGRAM_SCOPES],
      });
      if (permCheck.checked && permCheck.missing.length > 0) {
        const msg = `Izin Instagram berikut belum aktif: ${permCheck.missing.join(', ')}. Pastikan akun bertipe Profesional (Business/Creator), klik "Hubungkan Ulang", dan centang semua izin pada dialog Meta.`;
        await updateAccountAuthStateAuthoritative({
          account: result.tokenCtx.account,
          status: 'Insufficient Permissions',
          lastError: msg,
        });
        return {
          ok: false,
          status: 'Insufficient Permissions',
          refreshed: result.tokenCtx.refreshed,
          message: msg,
          accountName: result.data.username,
        };
      }
    }

    await updateAccountAuthStateAuthoritative({
      account: result.tokenCtx.account,
      status: 'Connected',
      lastError: null,
      lastSyncedAt: nowIso(),
    });

    return {
      ok: true,
      status: 'Connected',
      refreshed: result.tokenCtx.refreshed,
      message: result.tokenCtx.refreshed
        ? `Token Instagram Reels berhasil diperbarui dan terverifikasi untuk @${result.data.username}.`
        : `Koneksi Instagram Content Publishing API terverifikasi untuk @${result.data.username}.`,
      accountName: result.data.username,
    };
  } catch (err) {
    if (err instanceof PlatformTokenError) {
      return {
        ok: false,
        status: err.accountStatus || 'Error',
        refreshed: false,
        message: err.message,
        accountName: account.display_name,
      };
    }
    const message = sanitizeProviderError(err, `Pengujian koneksi ${account.display_name} gagal.`);
    await updateAccountAuthStateAuthoritative({
      account,
      status: 'Error',
      lastError: message,
    }).catch(() => undefined);
    return {
      ok: false,
      status: 'Error',
      refreshed: false,
      message,
      accountName: account.display_name,
    };
  }
}

async function verifyMetaUserPermissions(params: {
  userToken: string;
  required: string[];
}): Promise<{ checked: boolean; missing: string[]; declined: string[] }> {
  try {
    const r = await fetch('https://graph.facebook.com/v21.0/me/permissions', {
      headers: { Authorization: `Bearer ${params.userToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return { checked: false, missing: [], declined: [] };
    const data = (await r.json()) as {
      data?: Array<{ permission?: string; status?: string }>;
    };
    if (!Array.isArray(data.data)) return { checked: false, missing: [], declined: [] };
    const granted = new Set(
      data.data.filter((p) => p.status === 'granted' && p.permission).map((p) => String(p.permission))
    );
    const declined = data.data
      .filter((p) => (p.status === 'declined' || p.status === 'expired') && p.permission)
      .map((p) => String(p.permission));
    const missing = params.required.filter((req) => !granted.has(req));
    return { checked: true, missing, declined };
  } catch {
    return { checked: false, missing: [], declined: [] };
  }
}

/**
 * Helper to determine if an account is eligible to enter the publishing queue.
 * Allows 'Connected' and 'Token Expired' (so automatic refresh can recover seamlessly on execution),
 * while rejecting accounts that explicitly require user reconnection or permissions.
 */
export function isAccountQueueEligible(connectionStatus: string, metadataInput?: unknown): {
  eligible: boolean;
  effectiveStatus: AccountConnectionStatus;
} {
  const effectiveStatus = resolveEffectiveAccountStatus(connectionStatus, metadataInput);
  const eligible =
    effectiveStatus === 'Connected' ||
    effectiveStatus === 'Token Expired' ||
    effectiveStatus === 'Refreshing Token';
  return { eligible, effectiveStatus };
}

export function listAllSupportedPlatforms(): readonly PlatformType[] {
  return PLATFORMS;
}

/**
 * Safely disconnects a social account WITHOUT deleting the social_accounts row so
 * historical publishing records (post_targets, publish_jobs, publish_attempts, publish_logs)
 * are 100% preserved despite ON DELETE CASCADE foreign keys.
 * Deletes encrypted OAuth credentials, removes group memberships, marks status = 'Disconnected'
 * and archived_at = nowIso(), and recomputes the parent platform integration summary.
 */
export async function softDisconnectSocialAccountAuthoritative(
  workspaceId: string,
  accountId: string
): Promise<{
  ok: boolean;
  notFound?: boolean;
  platform?: PlatformType;
  displayName?: string;
  activeJobsWarningCount: number;
  scheduledJobsWarningCount: number;
}> {
  const existing = db
    .prepare(`SELECT * FROM social_accounts WHERE id = ? AND workspace_id = ?`)
    .get(accountId, workspaceId) as unknown as SocialAccountRecord | undefined;

  if (!existing) {
    return { ok: false, notFound: true, activeJobsWarningCount: 0, scheduledJobsWarningCount: 0 };
  }

  const jobStats = db
    .prepare(
      `SELECT
         SUM(CASE WHEN status IN ('Queued', 'Uploading', 'Creating Container', 'Processing', 'Ready to Publish', 'Publishing', 'Retry Scheduled') THEN 1 ELSE 0 END) AS active_cnt,
         SUM(CASE WHEN status = 'Scheduled' THEN 1 ELSE 0 END) AS scheduled_cnt
       FROM publish_jobs
       WHERE workspace_id = ? AND social_account_id = ?`
    )
    .get(workspaceId, accountId) as { active_cnt: number | null; scheduled_cnt: number | null };

  const ts = nowIso();
  const nextMeta: Record<string, unknown> = {
    ...safeJsonObject(existing.metadata_json),
    auth_status: 'Disconnected',
    disconnected_at: ts,
    refresh_lock_at: null,
    refresh_lock_owner: null,
  };

  inFlightRefreshes.delete(accountId);

  const admin = getAdminClient();
  if (admin) {
    // 1. Delete encrypted OAuth tokens from Supabase
    const { error: credDelErr } = await admin
      .from('oauth_credentials')
      .delete()
      .eq('social_account_id', accountId)
      .eq('workspace_id', workspaceId);
    if (credDelErr) {
      throwPostgrestError(credDelErr, 'menghapus kredensial OAuth akun yang diputus');
    }

    // 2. Remove from account groups
    const { error: memDelErr } = await admin
      .from('account_group_members')
      .delete()
      .eq('social_account_id', accountId);
    if (memDelErr) {
      throwPostgrestError(memDelErr, 'melepaskan akun dari Account Group');
    }

    // 3. Soft-disconnect the social_accounts row (preserves all publish_jobs & post_targets)
    await upsertSocialAccountRowToSupabase(admin, {
      id: existing.id,
      workspace_id: existing.workspace_id,
      platform: existing.platform,
      platform_account_id: existing.platform_account_id,
      username: existing.username,
      display_name: existing.display_name,
      profile_picture_url: existing.profile_picture_url,
      connection_status: 'Disconnected',
      is_default: false,
      token_expires_at: null,
      last_synced_at: existing.last_synced_at,
      last_error: null,
      archived_at: ts,
      metadata: nextMeta,
      created_at: existing.created_at,
      updated_at: ts,
    });
  }

  // Mirror locally
  db.prepare(`DELETE FROM oauth_credentials WHERE social_account_id = ?`).run(accountId);
  db.prepare(`DELETE FROM account_group_members WHERE social_account_id = ?`).run(accountId);
  mirrorSocialAccountLocally({
    id: existing.id,
    workspace_id: existing.workspace_id,
    platform: existing.platform,
    platform_account_id: existing.platform_account_id,
    username: existing.username,
    display_name: existing.display_name,
    profile_picture_url: existing.profile_picture_url,
    connection_status: 'Disconnected',
    is_default: false,
    token_expires_at: null,
    last_synced_at: existing.last_synced_at,
    last_error: null,
    archived_at: ts,
    metadata: nextMeta,
    created_at: existing.created_at,
    updated_at: ts,
  });

  await recomputeIntegrationSummaryStatus(workspaceId, existing.platform);

  return {
    ok: true,
    platform: existing.platform,
    displayName: existing.display_name,
    activeJobsWarningCount: Number(jobStats?.active_cnt ?? 0),
    scheduledJobsWarningCount: Number(jobStats?.scheduled_cnt ?? 0),
  };
}
