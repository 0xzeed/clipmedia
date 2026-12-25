import { classifyPlatformApiError, sanitizeProviderError } from './tokenManager.ts';
import type { AccountConnectionStatus, IntegrationStatus } from './tokenManager.ts';

export const META_GRAPH_VERSION = 'v21.0';
export const META_GRAPH_BASE = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
export const META_OAUTH_DIALOG_BASE = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;

export type MetaPlatform = 'facebook' | 'instagram';
export type MetaDiscoveryMethod = 'me_accounts' | 'granular_direct_lookup' | 'manual_page_id' | 'none';

export const META_FACEBOOK_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
] as const;

export const META_INSTAGRAM_SCOPES = [
  'instagram_basic',
  'instagram_content_publish',
  'pages_show_list',
  'pages_read_engagement',
] as const;

export const META_PAGE_GRANULAR_SCOPES = [
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'pages_manage_metadata',
] as const;

export const META_INSTAGRAM_GRANULAR_SCOPES = [
  'instagram_basic',
  'instagram_content_publish',
] as const;

export const META_MESSAGES = {
  AUTO_DISCOVERY_EMPTY: 'Tidak ditemukan Halaman melalui deteksi otomatis.',
  TRYING_ALTERNATIVE: 'Mencoba metode deteksi alternatif.',
  FOUND_VIA_PERMISSIONS: 'Halaman ditemukan melalui izin Meta.',
  INVALID_PAGE_ID: 'ID Halaman tidak valid.',
  PAGE_ACCESS_DENIED: 'Akses ke Halaman tidak diberikan.',
  PAGE_TOKEN_MISSING: 'Token Halaman tidak tersedia.',
  INSTAGRAM_NOT_LINKED: 'Instagram belum terhubung ke Halaman Facebook.',
  PUBLISH_PERMISSION_MISSING: 'Izin publikasi belum diberikan.',
  REAUTH_REQUIRED: 'Otorisasi ulang diperlukan.',
} as const;

const NUMERIC_META_ID_REGEX = /^\d{5,30}$/;

export function isValidNumericMetaId(raw: unknown): boolean {
  if (typeof raw !== 'string' && typeof raw !== 'number') return false;
  return NUMERIC_META_ID_REGEX.test(String(raw).trim());
}

/**
 * Strictly validates a Facebook Page ID before it is ever interpolated into a Graph API path.
 * Rejects non-numeric values, URLs, slugs, or path traversal attempts.
 */
export function validateFacebookPageId(raw: unknown): string {
  const cleaned = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  if (!NUMERIC_META_ID_REGEX.test(cleaned)) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.INVALID_PAGE_ID} Masukkan ID Halaman Facebook berupa angka (contoh: 123456789012345).`,
      code: 'META_INVALID_PAGE_ID',
      integrationStatus: 'Error',
      httpStatus: 400,
    });
  }
  return cleaned;
}

export function getRequiredMetaScopes(platform: MetaPlatform): readonly string[] {
  return platform === 'facebook' ? META_FACEBOOK_SCOPES : META_INSTAGRAM_SCOPES;
}

export interface MetaDiagnosticMeta {
  stage: string;
  platform: MetaPlatform;
  workspaceId?: string;
  httpStatus?: number;
  tokenType?: string | null;
  tokenValid?: boolean | null;
  grantedPermissions?: string[];
  declinedPermissions?: string[];
  expiredPermissions?: string[];
  missingPermissions?: string[];
  granularScopes?: Array<{ scope: string; targetCount: number | null }>;
  discoveryMethod?: MetaDiscoveryMethod;
  pagesFetched?: number;
  pagesWithToken?: number;
  paginationPages?: number;
  igAccountsDiscovered?: number;
  graphErrorCode?: number | null;
  graphErrorSubcode?: number | null;
  note?: string;
}

/**
 * Emits structured, strictly sanitized server-side diagnostics for Meta OAuth.
 * Never logs access tokens, app secrets, authorization codes, or raw headers.
 */
export function logMetaDiagnostic(
  level: 'info' | 'warn',
  summary: string,
  meta: MetaDiagnosticMeta
): void {
  const safePayload = {
    stage: meta.stage,
    platform: meta.platform,
    workspaceId: meta.workspaceId ? `${meta.workspaceId.slice(0, 8)}...` : undefined,
    httpStatus: meta.httpStatus,
    tokenType: meta.tokenType,
    tokenValid: meta.tokenValid,
    grantedPermissions: meta.grantedPermissions,
    declinedPermissions: meta.declinedPermissions,
    expiredPermissions: meta.expiredPermissions,
    missingPermissions: meta.missingPermissions,
    granularScopes: meta.granularScopes,
    discoveryMethod: meta.discoveryMethod,
    pagesFetched: meta.pagesFetched,
    pagesWithToken: meta.pagesWithToken,
    paginationPages: meta.paginationPages,
    igAccountsDiscovered: meta.igAccountsDiscovered,
    graphErrorCode: meta.graphErrorCode,
    graphErrorSubcode: meta.graphErrorSubcode,
    note: meta.note ? sanitizeProviderError(meta.note, '') : undefined,
  };
  const safeSummary = sanitizeProviderError(summary, 'Meta OAuth diagnostic');
  if (level === 'warn') {
    console.warn(`[ClipMedia Meta OAuth] ${safeSummary}`, safePayload);
  } else if (process.env.NODE_ENV !== 'production') {
    console.info(`[ClipMedia Meta OAuth] ${safeSummary}`, safePayload);
  }
}

export class MetaOAuthError extends Error {
  public readonly code: string;
  public readonly integrationStatus: IntegrationStatus;
  public readonly accountStatus: AccountConnectionStatus | null;
  public readonly httpStatus?: number;
  public readonly diagnostics?: Record<string, unknown>;

  constructor(params: {
    message: string;
    code: string;
    integrationStatus?: IntegrationStatus;
    accountStatus?: AccountConnectionStatus | null;
    httpStatus?: number;
    diagnostics?: Record<string, unknown>;
  }) {
    super(sanitizeProviderError(params.message, 'Otorisasi Meta gagal.'));
    this.name = 'MetaOAuthError';
    this.code = params.code;
    this.integrationStatus = params.integrationStatus || 'Error';
    this.accountStatus = params.accountStatus ?? null;
    this.httpStatus = params.httpStatus;
    this.diagnostics = params.diagnostics;
  }
}

/**
 * Builds the Meta OAuth authorization URL for Facebook Reels or Instagram Reels.
 * Always passes `auth_type=rerequest` and `return_scopes=true` so Meta re-prompts for
 * any previously revoked/declined permissions or Business Integration Page/IG asset selections.
 */
export function buildMetaAuthorizationUrl(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  platform: MetaPlatform;
  loginConfigId?: string | null;
}): string {
  const scopes = getRequiredMetaScopes(params.platform);
  const q = new URLSearchParams({
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    response_type: 'code',
    scope: scopes.join(','),
    state: params.state,
    auth_type: 'rerequest',
    return_scopes: 'true',
  });

  const trimmedConfigId = params.loginConfigId?.trim();
  if (trimmedConfigId) {
    q.set('config_id', trimmedConfigId);
    q.set('override_default_response_type', 'true');
  }

  return `${META_OAUTH_DIALOG_BASE}?${q.toString()}`;
}

function safeParseJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // non-json
  }
  return {};
}

function extractGraphErrorMeta(parsed: Record<string, unknown>): {
  code: number | null;
  subcode: number | null;
  type: string;
  message: string;
} {
  const errObj =
    parsed.error && typeof parsed.error === 'object'
      ? (parsed.error as Record<string, unknown>)
      : null;
  const code = errObj && typeof errObj.code === 'number' ? errObj.code : null;
  const subcode =
    errObj && typeof errObj.error_subcode === 'number' ? errObj.error_subcode : null;
  const type = errObj && typeof errObj.type === 'string' ? errObj.type : '';
  const message =
    (errObj && typeof errObj.message === 'string' && errObj.message) ||
    (typeof parsed.error_description === 'string' && parsed.error_description) ||
    '';
  return { code, subcode, type, message };
}

function isAllowedMetaPaginationUrl(nextUrl: string): boolean {
  try {
    const parsed = new URL(nextUrl);
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'graph.facebook.com';
  } catch {
    return false;
  }
}

export interface MetaTokenExchangeResult {
  longLivedUserToken: string;
  userTokenExpiresAt: string;
  usedLongLivedExchange: boolean;
}

/**
 * Exchanges Meta OAuth authorization code for a short-lived user token, then exchanges it
 * for a long-lived user access token (~60 days) via `fb_exchange_token`.
 */
export async function exchangeMetaAuthorizationCode(params: {
  platform: MetaPlatform;
  workspaceId?: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  code: string;
}): Promise<MetaTokenExchangeResult> {
  const tokenUrl = new URL(`${META_GRAPH_BASE}/oauth/access_token`);
  tokenUrl.searchParams.set('client_id', params.clientId);
  tokenUrl.searchParams.set('client_secret', params.clientSecret);
  tokenUrl.searchParams.set('redirect_uri', params.redirectUri);
  tokenUrl.searchParams.set('code', params.code);

  const tokenResp = await fetch(tokenUrl.toString(), { signal: AbortSignal.timeout(20_000) });
  const tokenRaw = await tokenResp.text();
  const tokenData = safeParseJsonObject(tokenRaw);

  if (!tokenResp.ok || typeof tokenData.access_token !== 'string' || !tokenData.access_token) {
    const errMeta = extractGraphErrorMeta(tokenData);
    logMetaDiagnostic('warn', 'Code-to-token exchange failed', {
      stage: 'code_exchange',
      platform: params.platform,
      workspaceId: params.workspaceId,
      httpStatus: tokenResp.status,
      graphErrorCode: errMeta.code,
      graphErrorSubcode: errMeta.subcode,
      note: errMeta.message || 'Empty access_token',
    });
    const classified = classifyPlatformApiError({
      platform: params.platform,
      httpStatus: tokenResp.status,
      rawBody: tokenRaw,
      parsedBody: tokenData,
      stage: 'api_call',
    });
    throw new MetaOAuthError({
      message:
        classified.userMessage ||
        'Gagal menukar kode otorisasi Meta Graph API. Pastikan App ID, App Secret, dan Valid OAuth Redirect URI sudah sesuai.',
      code: classified.errorCode || 'META_CODE_EXCHANGE_FAILED',
      integrationStatus:
        classified.kind === 'reconnection_required' ? 'Reconnection Required' : 'Error',
      httpStatus: tokenResp.status,
    });
  }

  const shortLivedToken = tokenData.access_token;
  const shortExpiresIn = Number(tokenData.expires_in || 3600);

  // Exchange for long-lived user access token (~60 days)
  const llUrl = new URL(`${META_GRAPH_BASE}/oauth/access_token`);
  llUrl.searchParams.set('grant_type', 'fb_exchange_token');
  llUrl.searchParams.set('client_id', params.clientId);
  llUrl.searchParams.set('client_secret', params.clientSecret);
  llUrl.searchParams.set('fb_exchange_token', shortLivedToken);

  const llResp = await fetch(llUrl.toString(), { signal: AbortSignal.timeout(20_000) });
  const llRaw = await llResp.text();
  const llData = safeParseJsonObject(llRaw);

  if (!llResp.ok || typeof llData.access_token !== 'string' || !llData.access_token) {
    const errMeta = extractGraphErrorMeta(llData);
    logMetaDiagnostic('warn', 'Long-lived user token exchange failed; falling back to short-lived token', {
      stage: 'long_lived_exchange',
      platform: params.platform,
      workspaceId: params.workspaceId,
      httpStatus: llResp.status,
      graphErrorCode: errMeta.code,
      graphErrorSubcode: errMeta.subcode,
      note: errMeta.message,
    });
    return {
      longLivedUserToken: shortLivedToken,
      userTokenExpiresAt: new Date(Date.now() + shortExpiresIn * 1000).toISOString(),
      usedLongLivedExchange: false,
    };
  }

  const longLivedExpiresIn = Number(llData.expires_in || 5184000); // ~60 days
  logMetaDiagnostic('info', 'Exchanged code for long-lived Meta user token', {
    stage: 'long_lived_exchange',
    platform: params.platform,
    workspaceId: params.workspaceId,
    httpStatus: llResp.status,
  });

  return {
    longLivedUserToken: llData.access_token,
    userTokenExpiresAt: new Date(Date.now() + longLivedExpiresIn * 1000).toISOString(),
    usedLongLivedExchange: true,
  };
}

export interface MetaGranularScope {
  scope: string;
  targetIds: string[] | null; // null means unrestricted/not specified; [] means explicitly 0 assets selected
}

export interface MetaPermissionAndTokenAudit {
  tokenChecked: boolean;
  tokenValid: boolean | null;
  tokenType: string | null;
  tokenAppId: string | null;
  tokenUserId: string | null;
  tokenExpiresAtIso: string | null;
  granted: string[];
  declined: string[];
  expired: string[];
  missingRequired: string[];
  granularScopes: MetaGranularScope[];
  /** Deduplicated authorized Page IDs across ALL Page-related granular_scopes; null if unrestricted/absent; [] if explicitly 0 selected */
  granularPageTargetIds: string[] | null;
  /** Deduplicated authorized IG IDs across instagram_basic / instagram_content_publish */
  granularIgTargetIds: string[] | null;
}

/**
 * Inspects a Meta user token via BOTH `/me/permissions` and `/debug_token` so we accurately
 * validate `is_valid`, `app_id`, `user_id`, expiration, granted/declined/expired permissions,
 * and collect deduplicated Page/IG target IDs across ALL granular_scopes.
 */
export async function inspectMetaUserTokenAndPermissions(params: {
  platform: MetaPlatform;
  workspaceId?: string;
  userToken: string;
  clientId?: string;
  clientSecret?: string;
  requiredScopes?: readonly string[];
}): Promise<MetaPermissionAndTokenAudit> {
  const required = params.requiredScopes || getRequiredMetaScopes(params.platform);

  // 1. Query /me/permissions with Authorization header
  let permResp: Response;
  try {
    permResp = await fetch(`${META_GRAPH_BASE}/me/permissions`, {
      headers: { Authorization: `Bearer ${params.userToken}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new MetaOAuthError({
      message: `Gagal menghubungi Meta Graph API (/me/permissions): ${sanitizeProviderError(err, 'gangguan jaringan')}.`,
      code: 'META_NETWORK_ERROR',
      integrationStatus: 'Error',
      httpStatus: 503,
    });
  }

  const permRaw = await permResp.text();
  const permJson = safeParseJsonObject(permRaw);

  if (!permResp.ok) {
    const errMeta = extractGraphErrorMeta(permJson);
    logMetaDiagnostic('warn', 'Failed to query /me/permissions', {
      stage: 'permissions_check',
      platform: params.platform,
      workspaceId: params.workspaceId,
      httpStatus: permResp.status,
      graphErrorCode: errMeta.code,
      graphErrorSubcode: errMeta.subcode,
      note: errMeta.message,
    });
    const classified = classifyPlatformApiError({
      platform: params.platform,
      httpStatus: permResp.status,
      rawBody: permRaw,
      parsedBody: permJson,
      stage: 'api_call',
    });
    const isReauth =
      classified.kind === 'reconnection_required' || classified.kind === 'token_expired_or_invalid';
    throw new MetaOAuthError({
      message: isReauth
        ? `${META_MESSAGES.REAUTH_REQUIRED} ${classified.userMessage || 'Token akses Meta tidak valid atau sudah dicabut.'}`
        : classified.userMessage ||
          `${META_MESSAGES.REAUTH_REQUIRED} Gagal memverifikasi izin Meta (/me/permissions).`,
      code: classified.errorCode || 'META_PERMISSIONS_CHECK_FAILED',
      integrationStatus:
        classified.kind === 'insufficient_permissions'
          ? 'Insufficient Permissions'
          : isReauth
          ? 'Reconnection Required'
          : 'Error',
      accountStatus: classified.accountStatus,
      httpStatus: permResp.status,
    });
  }

  const permRows = Array.isArray(permJson.data)
    ? (permJson.data as Array<{ permission?: string; status?: string }>)
    : [];

  const grantedSet = new Set<string>();
  const declinedSet = new Set<string>();
  const expiredSet = new Set<string>();

  for (const row of permRows) {
    const pName = typeof row.permission === 'string' ? row.permission.trim() : '';
    const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
    if (!pName) continue;
    if (status === 'granted') grantedSet.add(pName);
    else if (status === 'declined') declinedSet.add(pName);
    else if (status === 'expired') expiredSet.add(pName);
  }

  // 2. Inspect token via /debug_token using App Access Token (reveals is_valid, app_id, user_id, expires_at, granular_scopes)
  let tokenChecked = false;
  let tokenValid: boolean | null = null;
  let tokenType: string | null = null;
  let tokenAppId: string | null = null;
  let tokenUserId: string | null = null;
  let tokenExpiresAtIso: string | null = null;
  const granularScopes: MetaGranularScope[] = [];

  if (params.clientId && params.clientSecret) {
    try {
      const appAccessToken = `${params.clientId}|${params.clientSecret}`;
      const debugUrl = new URL(`${META_GRAPH_BASE}/debug_token`);
      debugUrl.searchParams.set('input_token', params.userToken);

      const debugResp = await fetch(debugUrl.toString(), {
        headers: { Authorization: `Bearer ${appAccessToken}` },
        signal: AbortSignal.timeout(12_000),
      });
      const debugRaw = await debugResp.text();
      const debugJson = safeParseJsonObject(debugRaw);
      const dataObj =
        debugJson.data && typeof debugJson.data === 'object'
          ? (debugJson.data as Record<string, unknown>)
          : null;

      if (debugResp.ok && dataObj) {
        tokenChecked = true;
        tokenValid = typeof dataObj.is_valid === 'boolean' ? dataObj.is_valid : null;
        tokenType = typeof dataObj.type === 'string' ? dataObj.type : null;
        tokenAppId =
          typeof dataObj.app_id === 'string' || typeof dataObj.app_id === 'number'
            ? String(dataObj.app_id).trim()
            : null;
        tokenUserId =
          typeof dataObj.user_id === 'string' || typeof dataObj.user_id === 'number'
            ? String(dataObj.user_id).trim()
            : null;

        const expiresAtSec =
          typeof dataObj.expires_at === 'number'
            ? dataObj.expires_at
            : Number(dataObj.expires_at || 0);
        if (expiresAtSec > 0) {
          tokenExpiresAtIso = new Date(expiresAtSec * 1000).toISOString();
        }

        // Also absorb scopes from debug_token if /me/permissions returned none
        if (grantedSet.size === 0 && Array.isArray(dataObj.scopes)) {
          for (const s of dataObj.scopes) {
            if (typeof s === 'string' && s.trim()) grantedSet.add(s.trim());
          }
        }

        if (Array.isArray(dataObj.granular_scopes)) {
          for (const gs of dataObj.granular_scopes as Array<Record<string, unknown>>) {
            const scopeName = typeof gs.scope === 'string' ? gs.scope.trim() : '';
            if (!scopeName) continue;
            const targetIds = Array.isArray(gs.target_ids)
              ? gs.target_ids
                  .map((id) => String(id).trim())
                  .filter((id) => isValidNumericMetaId(id))
              : null;
            granularScopes.push({ scope: scopeName, targetIds });
          }
        }

        if (tokenValid === false) {
          const debugErr =
            dataObj.error && typeof dataObj.error === 'object'
              ? (dataObj.error as Record<string, unknown>)
              : null;
          const debugErrMsg =
            (debugErr && typeof debugErr.message === 'string' && debugErr.message) ||
            'Token akses Meta tidak valid atau sudah dicabut.';
          logMetaDiagnostic('warn', 'Meta /debug_token reported invalid token', {
            stage: 'debug_token',
            platform: params.platform,
            workspaceId: params.workspaceId,
            tokenValid: false,
            tokenType,
            note: debugErrMsg,
          });
          throw new MetaOAuthError({
            message: `${META_MESSAGES.REAUTH_REQUIRED} Token akses Meta tidak valid (${sanitizeProviderError(debugErrMsg)}).`,
            code: 'META_TOKEN_INVALID',
            integrationStatus: 'Reconnection Required',
            accountStatus: 'Reconnection Required',
            httpStatus: 401,
          });
        }

        // Verify token belongs to the configured Meta Application ID
        if (tokenAppId && params.clientId && tokenAppId !== String(params.clientId).trim()) {
          logMetaDiagnostic('warn', 'Meta /debug_token app_id mismatch', {
            stage: 'debug_token',
            platform: params.platform,
            workspaceId: params.workspaceId,
            tokenValid,
            tokenType,
            note: 'app_id_mismatch',
          });
          throw new MetaOAuthError({
            message: `${META_MESSAGES.REAUTH_REQUIRED} Token akses Meta tidak cocok dengan App ID yang dikonfigurasi di ClipMedia.`,
            code: 'META_TOKEN_APP_MISMATCH',
            integrationStatus: 'Reconnection Required',
            accountStatus: 'Reconnection Required',
            httpStatus: 401,
          });
        }

        // Verify token is not already expired
        if (expiresAtSec > 0 && expiresAtSec * 1000 < Date.now()) {
          logMetaDiagnostic('warn', 'Meta /debug_token reported expired token', {
            stage: 'debug_token',
            platform: params.platform,
            workspaceId: params.workspaceId,
            tokenValid,
            tokenType,
            note: 'token_expired',
          });
          throw new MetaOAuthError({
            message: `${META_MESSAGES.REAUTH_REQUIRED} Token akses Meta telah kedaluwarsa.`,
            code: 'META_TOKEN_EXPIRED',
            integrationStatus: 'Reconnection Required',
            accountStatus: 'Reconnection Required',
            httpStatus: 401,
          });
        }
      }
    } catch (err) {
      if (err instanceof MetaOAuthError) throw err;
      logMetaDiagnostic('warn', 'Non-fatal /debug_token inspection failure; continuing with /me/permissions', {
        stage: 'debug_token',
        platform: params.platform,
        workspaceId: params.workspaceId,
        note: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const granted = Array.from(grantedSet);
  const declined = Array.from(declinedSet);
  const expired = Array.from(expiredSet);
  const missingRequired = required.filter((req) => !grantedSet.has(req));

  // Collect & deduplicate target IDs across ALL Page-related granular_scopes
  const collectGranularTargets = (scopeNames: readonly string[]): string[] | null => {
    const matched = granularScopes.filter((g) => scopeNames.includes(g.scope));
    if (matched.length === 0) return null;

    const dedup = new Set<string>();
    let sawExplicitTargetArray = false;
    for (const entry of matched) {
      if (Array.isArray(entry.targetIds)) {
        sawExplicitTargetArray = true;
        for (const id of entry.targetIds) {
          if (isValidNumericMetaId(id)) dedup.add(id);
        }
      }
    }

    if (dedup.size > 0) return Array.from(dedup);
    return sawExplicitTargetArray ? [] : null;
  };

  const granularPageTargetIds = collectGranularTargets(META_PAGE_GRANULAR_SCOPES);
  const granularIgTargetIds = collectGranularTargets(META_INSTAGRAM_GRANULAR_SCOPES);

  logMetaDiagnostic('info', 'Inspected Meta user token and permissions', {
    stage: 'permissions_audit',
    platform: params.platform,
    workspaceId: params.workspaceId,
    tokenValid,
    tokenType,
    grantedPermissions: granted,
    declinedPermissions: declined,
    expiredPermissions: expired,
    missingPermissions: missingRequired,
    granularScopes: granularScopes.map((g) => ({
      scope: g.scope,
      targetCount: g.targetIds ? g.targetIds.length : null,
    })),
  });

  return {
    tokenChecked,
    tokenValid,
    tokenType,
    tokenAppId,
    tokenUserId,
    tokenExpiresAtIso,
    granted,
    declined,
    expired,
    missingRequired,
    granularScopes,
    granularPageTargetIds,
    granularIgTargetIds,
  };
}

/**
 * Throws an actionable Indonesian MetaOAuthError if any required Meta permission was
 * declined, expired, or omitted during OAuth authorization.
 */
export function assertMetaRequiredPermissions(params: {
  platform: MetaPlatform;
  audit: MetaPermissionAndTokenAudit;
  requiredScopes?: readonly string[];
}): void {
  const required = params.requiredScopes || getRequiredMetaScopes(params.platform);
  const missing = required.filter((r) => !params.audit.granted.includes(r));
  if (missing.length === 0) return;

  const declinedMissing = missing.filter((m) => params.audit.declined.includes(m));
  const expiredMissing = missing.filter((m) => params.audit.expired.includes(m));
  const missingPublishPermission =
    missing.includes('pages_manage_posts') || missing.includes('instagram_content_publish');

  const platformLabel = params.platform === 'facebook' ? 'Facebook Reels' : 'Instagram Reels';
  const detailParts: string[] = [];
  if (declinedMissing.length > 0) {
    detailParts.push(`ditolak: ${declinedMissing.join(', ')}`);
  }
  if (expiredMissing.length > 0) {
    detailParts.push(`kedaluwarsa: ${expiredMissing.join(', ')}`);
  }
  const notReturned = missing.filter(
    (m) => !declinedMissing.includes(m) && !expiredMissing.includes(m)
  );
  if (notReturned.length > 0) {
    detailParts.push(`tidak diberikan: ${notReturned.join(', ')}`);
  }

  const lead = missingPublishPermission
    ? `${META_MESSAGES.PUBLISH_PERMISSION_MISSING} `
    : '';

  throw new MetaOAuthError({
    message: `${lead}Izin Meta untuk ${platformLabel} belum lengkap (${detailParts.join('; ')}). ${META_MESSAGES.REAUTH_REQUIRED} Klik "Hubungkan Akun" lagi, pilih "Edit Access / Edit Pengaturan" pada popup Meta, aktifkan semua izin dan centang Facebook Page${
      params.platform === 'instagram' ? ' serta akun Instagram Profesional' : ''
    } yang ingin dihubungkan.`,
    code: 'META_INSUFFICIENT_PERMISSIONS',
    integrationStatus: 'Insufficient Permissions',
    accountStatus: 'Insufficient Permissions',
    httpStatus: 403,
    diagnostics: {
      granted: params.audit.granted,
      declined: params.audit.declined,
      expired: params.audit.expired,
      missing,
    },
  });
}

export interface DiscoveredMetaInstagramAccount {
  id: string;
  username: string | null;
  name: string | null;
  profilePictureUrl: string | null;
  source: 'instagram_business_account' | 'connected_instagram_account' | 'page_direct_lookup';
}

export interface DiscoveredMetaPage {
  id: string;
  name: string;
  accessToken: string | null;
  tasks: string[];
  profilePictureUrl: string | null;
  instagramAccount: DiscoveredMetaInstagramAccount | null;
  discoveryMethod: MetaDiscoveryMethod;
}

export interface SafeMetaPageSummary {
  id: string;
  name: string;
  profilePictureUrl: string | null;
  hasPageToken: boolean;
  tasks: string[];
  discoveryMethod: MetaDiscoveryMethod;
  instagramAccount: {
    id: string;
    username: string | null;
    name: string | null;
    profilePictureUrl: string | null;
  } | null;
}

export function toSafeMetaPageSummary(page: DiscoveredMetaPage): SafeMetaPageSummary {
  return {
    id: page.id,
    name: page.name,
    profilePictureUrl: page.profilePictureUrl,
    hasPageToken: Boolean(page.accessToken),
    tasks: page.tasks,
    discoveryMethod: page.discoveryMethod,
    instagramAccount: page.instagramAccount
      ? {
          id: page.instagramAccount.id,
          username: page.instagramAccount.username,
          name: page.instagramAccount.name,
          profilePictureUrl: page.instagramAccount.profilePictureUrl,
        }
      : null,
  };
}

function parseInstagramNode(
  raw: unknown,
  source: DiscoveredMetaInstagramAccount['source']
): DiscoveredMetaInstagramAccount | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  if (!id) return null;
  return {
    id,
    username: typeof obj.username === 'string' && obj.username.trim() ? obj.username.trim() : null,
    name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : null,
    profilePictureUrl:
      typeof obj.profile_picture_url === 'string' && obj.profile_picture_url.trim()
        ? obj.profile_picture_url.trim()
        : null,
    source,
  };
}

function parseMetaPageRow(
  raw: Record<string, unknown>,
  discoveryMethod: MetaDiscoveryMethod
): DiscoveredMetaPage | null {
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
  if (!id) return null;

  const picObj =
    raw.picture && typeof raw.picture === 'object' ? (raw.picture as Record<string, unknown>) : null;
  const picData =
    picObj?.data && typeof picObj.data === 'object'
      ? (picObj.data as Record<string, unknown>)
      : null;

  const igBiz = parseInstagramNode(raw.instagram_business_account, 'instagram_business_account');
  const igConn = parseInstagramNode(raw.connected_instagram_account, 'connected_instagram_account');

  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : `Facebook Page ${id}`,
    accessToken:
      typeof raw.access_token === 'string' && raw.access_token.trim()
        ? raw.access_token.trim()
        : null,
    tasks: Array.isArray(raw.tasks) ? raw.tasks.map((t) => String(t)) : [],
    profilePictureUrl:
      picData && typeof picData.url === 'string' && picData.url.trim() ? picData.url.trim() : null,
    instagramAccount: igBiz || igConn || null,
    discoveryMethod,
  };
}

function isOptionalFieldGraphError(errMeta: { code: number | null; message: string }): boolean {
  if (errMeta.code !== 100) return false;
  return /nonexisting field|tried accessing nonexisting field|unknown fields|field.*not found/i.test(
    errMeta.message
  );
}

/**
 * Validates that a Page Access Token actually works against the target Facebook Page node
 * (and optionally checks `/debug_token` when App credentials are provided).
 */
export async function validateMetaPageAccessToken(params: {
  pageId: string;
  pageAccessToken: string;
  platform: MetaPlatform;
  workspaceId?: string;
}): Promise<{ ok: boolean; pageName?: string; message?: string }> {
  const safePageId = validateFacebookPageId(params.pageId);
  try {
    const url = new URL(`${META_GRAPH_BASE}/${encodeURIComponent(safePageId)}`);
    url.searchParams.set('fields', 'id,name');
    const resp = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${params.pageAccessToken}` },
      signal: AbortSignal.timeout(12_000),
    });
    const raw = await resp.text();
    const json = safeParseJsonObject(raw);
    if (!resp.ok || !json.id || String(json.id) !== safePageId) {
      const errMeta = extractGraphErrorMeta(json);
      logMetaDiagnostic('warn', 'Page Access Token validation failed', {
        stage: 'page_token_validation',
        platform: params.platform,
        workspaceId: params.workspaceId,
        httpStatus: resp.status,
        graphErrorCode: errMeta.code,
        graphErrorSubcode: errMeta.subcode,
        note: errMeta.message || 'Page token probe failed',
      });
      return {
        ok: false,
        message: errMeta.message || META_MESSAGES.PAGE_TOKEN_MISSING,
      };
    }
    return {
      ok: true,
      pageName: typeof json.name === 'string' ? json.name.trim() : undefined,
    };
  } catch (err) {
    return {
      ok: false,
      message: sanitizeProviderError(err, META_MESSAGES.PAGE_TOKEN_MISSING),
    };
  }
}

/**
 * Probes a single linked Instagram Professional account directly on a Facebook Page node
 * using the Page Access Token (or User Token as fallback).
 */
export async function fetchLinkedInstagramForPage(params: {
  pageId: string;
  token: string;
}): Promise<DiscoveredMetaInstagramAccount | null> {
  const safePageId = validateFacebookPageId(params.pageId);
  const fieldAttempts = [
    'instagram_business_account{id,username,name,profile_picture_url},connected_instagram_account{id,username,name,profile_picture_url}',
    'instagram_business_account{id,username,name}',
    'instagram_business_account{id,username}',
  ];

  for (const fields of fieldAttempts) {
    try {
      const url = new URL(`${META_GRAPH_BASE}/${encodeURIComponent(safePageId)}`);
      url.searchParams.set('fields', fields);
      const resp = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${params.token}` },
        signal: AbortSignal.timeout(12_000),
      });
      const raw = await resp.text();
      const json = safeParseJsonObject(raw);
      if (!resp.ok) {
        const errMeta = extractGraphErrorMeta(json);
        if (isOptionalFieldGraphError(errMeta)) continue;
        return null;
      }
      const ig =
        parseInstagramNode(json.instagram_business_account, 'page_direct_lookup') ||
        parseInstagramNode(json.connected_instagram_account, 'page_direct_lookup');
      if (ig) return ig;
      return null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Directly queries a single Facebook Page by ID (`GET /{pageId}?fields=...`) using an
 * authorized Meta User Access Token. Gracefully falls back across field sets if Meta
 * rejects optional fields, validates the returned Page Access Token, and discovers any
 * linked Instagram Professional account.
 */
export async function discoverSingleMetaPageDirect(params: {
  pageId: string;
  userToken: string;
  platform: MetaPlatform;
  workspaceId?: string;
  includeInstagramFields: boolean;
  discoveryMethod: 'granular_direct_lookup' | 'manual_page_id';
  requirePageAccessToken?: boolean;
  validatePageToken?: boolean;
}): Promise<DiscoveredMetaPage> {
  const safePageId = validateFacebookPageId(params.pageId);

  const fieldCandidates = params.includeInstagramFields
    ? [
        'id,name,access_token,tasks,picture{url},instagram_business_account{id,username,name,profile_picture_url},connected_instagram_account{id,username,name,profile_picture_url}',
        'id,name,access_token,instagram_business_account{id,username,name,profile_picture_url}',
        'id,name,access_token,instagram_business_account{id,username}',
        'id,name,access_token',
      ]
    : [
        'id,name,access_token,tasks,picture{url}',
        'id,name,access_token',
      ];

  let lastRespStatus = 0;
  let lastRaw = '';
  let lastJson: Record<string, unknown> = {};
  let resolvedPage: DiscoveredMetaPage | null = null;

  for (let i = 0; i < fieldCandidates.length; i++) {
    const fields = fieldCandidates[i];
    const directUrl = new URL(`${META_GRAPH_BASE}/${encodeURIComponent(safePageId)}`);
    directUrl.searchParams.set('fields', fields);

    let resp: Response;
    try {
      resp = await fetch(directUrl.toString(), {
        headers: { Authorization: `Bearer ${params.userToken}` },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new MetaOAuthError({
        message: `Gagal menghubungi Meta Graph API untuk memeriksa Halaman: ${sanitizeProviderError(err, 'gangguan jaringan')}.`,
        code: 'META_DIRECT_LOOKUP_NETWORK_ERROR',
        integrationStatus: 'Error',
        httpStatus: 503,
      });
    }

    lastRespStatus = resp.status;
    lastRaw = await resp.text();
    lastJson = safeParseJsonObject(lastRaw);

    if (!resp.ok) {
      const errMeta = extractGraphErrorMeta(lastJson);
      if (i < fieldCandidates.length - 1 && isOptionalFieldGraphError(errMeta)) {
        continue;
      }

      logMetaDiagnostic('warn', 'Direct Meta Page lookup failed', {
        stage: 'direct_page_lookup',
        platform: params.platform,
        workspaceId: params.workspaceId,
        discoveryMethod: params.discoveryMethod,
        httpStatus: resp.status,
        graphErrorCode: errMeta.code,
        graphErrorSubcode: errMeta.subcode,
        note: errMeta.message,
      });

      const classified = classifyPlatformApiError({
        platform: params.platform,
        httpStatus: resp.status,
        rawBody: lastRaw,
        parsedBody: lastJson,
        stage: 'api_call',
      });

      if (classified.kind === 'reconnection_required' || classified.kind === 'token_expired_or_invalid') {
        throw new MetaOAuthError({
          message: `${META_MESSAGES.REAUTH_REQUIRED} ${classified.userMessage}`,
          code: classified.errorCode || 'META_REAUTH_REQUIRED',
          integrationStatus: 'Reconnection Required',
          accountStatus: 'Reconnection Required',
          httpStatus: 401,
        });
      }

      if (classified.kind === 'transient') {
        throw new MetaOAuthError({
          message: classified.userMessage,
          code: classified.errorCode || 'META_GRAPH_TRANSIENT',
          integrationStatus: 'Error',
          httpStatus: resp.status >= 400 ? resp.status : 503,
        });
      }

      // Distinguish unauthorized Page access from non-existent / invalid Page ID
      const lowerMsg = errMeta.message.toLowerCase();
      if (
        classified.kind === 'insufficient_permissions' ||
        errMeta.code === 10 ||
        errMeta.code === 200 ||
        errMeta.code === 283 ||
        errMeta.code === 294 ||
        resp.status === 403 ||
        /missing permissions|not authorized|permission|cannot be loaded due to missing/i.test(lowerMsg)
      ) {
        throw new MetaOAuthError({
          message: `${META_MESSAGES.PAGE_ACCESS_DENIED} Pastikan akun Meta Anda memiliki akses penuh pada Halaman ini dan Halaman telah dicentang pada izin aplikasi ClipMedia.`,
          code: 'META_PAGE_ACCESS_DENIED',
          integrationStatus: 'Insufficient Permissions',
          accountStatus: 'Insufficient Permissions',
          httpStatus: 403,
        });
      }

      if (
        errMeta.code === 803 ||
        errMeta.code === 100 ||
        /does not exist|unsupported get request|unknown path|invalid/i.test(lowerMsg)
      ) {
        throw new MetaOAuthError({
          message: `${META_MESSAGES.INVALID_PAGE_ID} Halaman tidak ditemukan atau akun Meta Anda belum diberi akses ke ID Halaman tersebut.`,
          code: 'META_PAGE_NOT_FOUND_OR_INVALID',
          integrationStatus: 'Error',
          httpStatus: 404,
        });
      }

      throw new MetaOAuthError({
        message: classified.userMessage || `${META_MESSAGES.PAGE_ACCESS_DENIED} (HTTP ${resp.status}).`,
        code: classified.errorCode || 'META_DIRECT_LOOKUP_FAILED',
        integrationStatus: 'Error',
        httpStatus: resp.status,
      });
    }

    const parsed = parseMetaPageRow(lastJson, params.discoveryMethod);
    if (!parsed || parsed.id !== safePageId) {
      throw new MetaOAuthError({
        message: `${META_MESSAGES.INVALID_PAGE_ID} Meta tidak mengembalikan data Halaman Facebook yang sesuai.`,
        code: 'META_INVALID_PAGE_RESPONSE',
        integrationStatus: 'Error',
        httpStatus: 400,
      });
    }
    resolvedPage = parsed;
    break;
  }

  if (!resolvedPage) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.INVALID_PAGE_ID} (HTTP ${lastRespStatus || 400}).`,
      code: 'META_DIRECT_LOOKUP_EMPTY',
      integrationStatus: 'Error',
      httpStatus: lastRespStatus || 400,
    });
  }

  // If access_token was omitted on the initial combined field query, explicitly query id,name,access_token
  if (!resolvedPage.accessToken) {
    try {
      const tokenProbeUrl = new URL(`${META_GRAPH_BASE}/${encodeURIComponent(safePageId)}`);
      tokenProbeUrl.searchParams.set('fields', 'id,name,access_token');
      const tokenResp = await fetch(tokenProbeUrl.toString(), {
        headers: { Authorization: `Bearer ${params.userToken}` },
        signal: AbortSignal.timeout(12_000),
      });
      if (tokenResp.ok) {
        const tokenJson = safeParseJsonObject(await tokenResp.text());
        if (typeof tokenJson.access_token === 'string' && tokenJson.access_token.trim()) {
          resolvedPage.accessToken = tokenJson.access_token.trim();
        }
      }
    } catch {
      // Non-fatal probe
    }
  }

  if (params.requirePageAccessToken && !resolvedPage.accessToken) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.PAGE_TOKEN_MISSING} Pastikan akun Facebook Anda memiliki akses Admin / Full Control pada Halaman ini serta izin pages_manage_posts dan pages_read_engagement telah diberikan.`,
      code: 'META_PAGE_TOKEN_MISSING',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 403,
    });
  }

  // Validate returned Page Access Token directly against Graph API
  if (params.validatePageToken && resolvedPage.accessToken) {
    const tokenCheck = await validateMetaPageAccessToken({
      pageId: resolvedPage.id,
      pageAccessToken: resolvedPage.accessToken,
      platform: params.platform,
      workspaceId: params.workspaceId,
    });
    if (!tokenCheck.ok) {
      throw new MetaOAuthError({
        message: `${META_MESSAGES.PAGE_TOKEN_MISSING} ${tokenCheck.message || META_MESSAGES.REAUTH_REQUIRED}`,
        code: 'META_PAGE_TOKEN_INVALID',
        integrationStatus: 'Reconnection Required',
        accountStatus: 'Reconnection Required',
        httpStatus: 401,
      });
    }
  }

  // If Instagram fields are wanted and not yet present, probe directly via Page token (or User token)
  if (params.includeInstagramFields && !resolvedPage.instagramAccount) {
    const ig = await fetchLinkedInstagramForPage({
      pageId: resolvedPage.id,
      token: resolvedPage.accessToken || params.userToken,
    });
    if (ig) {
      resolvedPage.instagramAccount = ig;
    }
  }

  logMetaDiagnostic('info', 'Direct Meta Page lookup succeeded', {
    stage: 'direct_page_lookup',
    platform: params.platform,
    workspaceId: params.workspaceId,
    discoveryMethod: params.discoveryMethod,
    pagesFetched: 1,
    pagesWithToken: resolvedPage.accessToken ? 1 : 0,
    igAccountsDiscovered: resolvedPage.instagramAccount ? 1 : 0,
  });

  return resolvedPage;
}

export interface MetaPageDiscoveryResult {
  pages: DiscoveredMetaPage[];
  paginationPagesFetched: number;
  discoveryMethod: MetaDiscoveryMethod;
  meAccountsEmpty: boolean;
  discoverySteps: string[];
}

/**
 * Multi-tier Facebook Page discovery:
 *  Tier 1 (Primary): Paginated `GET /me/accounts?limit=100` (distinguishing empty list from Graph errors/rate limits/auth errors).
 *  Tier 2 (Granular Fallback): When `/me/accounts` returns 0 rows, inspects deduplicated `granularPageTargetIds`
 *    from `/debug_token` and queries each authorized Page directly via `discoverSingleMetaPageDirect`.
 */
export async function discoverMetaManagedPages(params: {
  platform: MetaPlatform;
  workspaceId?: string;
  userToken: string;
  includeInstagramFields: boolean;
  granularPageTargetIds?: string[] | null;
  validateDirectPageTokens?: boolean;
}): Promise<MetaPageDiscoveryResult> {
  const fields = params.includeInstagramFields
    ? 'id,name,access_token,tasks,picture{url},instagram_business_account{id,username,name,profile_picture_url},connected_instagram_account{id,username,name,profile_picture_url}'
    : 'id,name,access_token,tasks,picture{url}';

  const initialUrl = new URL(`${META_GRAPH_BASE}/me/accounts`);
  initialUrl.searchParams.set('fields', fields);
  initialUrl.searchParams.set('limit', '100');

  const pageMap = new Map<string, DiscoveredMetaPage>();
  const discoverySteps: string[] = [];
  let nextUrl: string | null = initialUrl.toString();
  let paginationPagesFetched = 0;
  const MAX_PAGES = 10;

  while (nextUrl && paginationPagesFetched < MAX_PAGES) {
    paginationPagesFetched += 1;
    let resp: Response;
    try {
      resp = await fetch(nextUrl, {
        headers: { Authorization: `Bearer ${params.userToken}` },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new MetaOAuthError({
        message: `Gagal menghubungi Meta Graph API (/me/accounts): ${sanitizeProviderError(err, 'gangguan jaringan')}.`,
        code: 'META_PAGES_NETWORK_ERROR',
        integrationStatus: 'Error',
        httpStatus: 503,
      });
    }

    const raw = await resp.text();
    const json = safeParseJsonObject(raw);

    if (!resp.ok) {
      const errMeta = extractGraphErrorMeta(json);
      logMetaDiagnostic('warn', 'Meta Graph API /me/accounts returned an error', {
        stage: 'page_discovery',
        platform: params.platform,
        workspaceId: params.workspaceId,
        httpStatus: resp.status,
        paginationPages: paginationPagesFetched,
        graphErrorCode: errMeta.code,
        graphErrorSubcode: errMeta.subcode,
        note: errMeta.message,
      });
      const classified = classifyPlatformApiError({
        platform: params.platform,
        httpStatus: resp.status,
        rawBody: raw,
        parsedBody: json,
        stage: 'api_call',
      });
      const isReauth =
        classified.kind === 'reconnection_required' || classified.kind === 'token_expired_or_invalid';
      throw new MetaOAuthError({
        message: isReauth
          ? `${META_MESSAGES.REAUTH_REQUIRED} ${classified.userMessage}`
          : classified.userMessage ||
            `Meta Graph API gagal mengambil daftar Facebook Page (HTTP ${resp.status}).`,
        code: classified.errorCode || 'META_PAGES_API_ERROR',
        integrationStatus:
          classified.kind === 'insufficient_permissions'
            ? 'Insufficient Permissions'
            : isReauth
            ? 'Reconnection Required'
            : 'Error',
        accountStatus: classified.accountStatus,
        httpStatus: resp.status,
      });
    }

    const rows = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
    for (const row of rows) {
      const parsed = parseMetaPageRow(row, 'me_accounts');
      if (parsed) {
        pageMap.set(parsed.id, parsed);
      }
    }

    const paging =
      json.paging && typeof json.paging === 'object'
        ? (json.paging as Record<string, unknown>)
        : null;
    const candidateNext =
      paging && typeof paging.next === 'string' && paging.next.trim() ? paging.next.trim() : null;
    if (candidateNext && isAllowedMetaPaginationUrl(candidateNext)) {
      nextUrl = candidateNext;
    } else {
      nextUrl = null;
    }
  }

  const meAccountsEmpty = pageMap.size === 0;
  let discoveryMethod: MetaDiscoveryMethod = meAccountsEmpty ? 'none' : 'me_accounts';

  // Tier 2 Fallback: /me/accounts returned 0 rows — inspect authorized granular_scopes Page target_ids directly!
  if (meAccountsEmpty) {
    discoverySteps.push(META_MESSAGES.AUTO_DISCOVERY_EMPTY);

    const validGranularIds = Array.isArray(params.granularPageTargetIds)
      ? Array.from(new Set(params.granularPageTargetIds.filter((id) => isValidNumericMetaId(id))))
      : [];

    if (validGranularIds.length > 0) {
      discoverySteps.push(META_MESSAGES.TRYING_ALTERNATIVE);
      logMetaDiagnostic('info', 'Primary /me/accounts empty; probing authorized granular_scopes Page IDs directly', {
        stage: 'granular_page_fallback',
        platform: params.platform,
        workspaceId: params.workspaceId,
        note: `candidate_count=${validGranularIds.length}`,
      });

      const targetIds = validGranularIds.slice(0, 25);
      for (const targetId of targetIds) {
        try {
          const directPage = await discoverSingleMetaPageDirect({
            pageId: targetId,
            userToken: params.userToken,
            platform: params.platform,
            workspaceId: params.workspaceId,
            includeInstagramFields: params.includeInstagramFields,
            discoveryMethod: 'granular_direct_lookup',
            requirePageAccessToken: false,
            validatePageToken: Boolean(params.validateDirectPageTokens),
          });
          pageMap.set(directPage.id, directPage);
        } catch (err) {
          logMetaDiagnostic('warn', 'Granular Page direct lookup skipped unauthorized/failed target', {
            stage: 'granular_page_fallback',
            platform: params.platform,
            workspaceId: params.workspaceId,
            note: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (pageMap.size > 0) {
        discoveryMethod = 'granular_direct_lookup';
        discoverySteps.push(META_MESSAGES.FOUND_VIA_PERMISSIONS);
      }
    }
  }

  const pages = Array.from(pageMap.values());
  const pagesWithToken = pages.filter((p) => Boolean(p.accessToken)).length;

  logMetaDiagnostic('info', 'Completed Meta Facebook Page discovery', {
    stage: 'page_discovery',
    platform: params.platform,
    workspaceId: params.workspaceId,
    discoveryMethod,
    pagesFetched: pages.length,
    pagesWithToken,
    paginationPages: paginationPagesFetched,
  });

  return {
    pages,
    paginationPagesFetched,
    discoveryMethod,
    meAccountsEmpty,
    discoverySteps,
  };
}

/**
 * Throws a detailed, actionable Indonesian error when 0 Facebook Pages are discovered,
 * explicitly distinguishing empty granular asset selection (`target_ids: []` in Business Integrations)
 * from genuine absence of managed Pages / missing Page admin role.
 */
export function buildEmptyMetaPagesError(params: {
  platform: MetaPlatform;
  audit: MetaPermissionAndTokenAudit;
}): MetaOAuthError {
  const isInstagram = params.platform === 'instagram';

  if (Array.isArray(params.audit.granularPageTargetIds) && params.audit.granularPageTargetIds.length === 0) {
    return new MetaOAuthError({
      message: `${META_MESSAGES.AUTO_DISCOVERY_EMPTY} ${META_MESSAGES.PAGE_ACCESS_DENIED} Izin "pages_show_list" diberikan, tetapi tidak ada Facebook Page yang dipilih pada dialog izin Meta. Klik "Hubungkan Akun" lagi, pilih "Edit pengaturan sebelumnya" / "Edit Access", centang Facebook Page${
        isInstagram ? ' dan akun Instagram Profesional' : ''
      } yang ingin dihubungkan, atau gunakan "Hubungkan dengan ID Halaman".`,
      code: 'META_NO_PAGES_SELECTED_IN_DIALOG',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 403,
      diagnostics: {
        reason: 'empty_granular_page_targets',
        grantedPermissions: params.audit.granted,
      },
    });
  }

  return new MetaOAuthError({
    message: `${META_MESSAGES.AUTO_DISCOVERY_EMPTY} Anda dapat memasukkan ID Halaman Facebook secara manual melalui "Hubungkan dengan ID Halaman", atau memastikan Page telah dicentang pada dialog izin Meta.`,
    code: 'META_NO_MANAGED_PAGES_FOUND',
    integrationStatus: 'Insufficient Permissions',
    accountStatus: 'Insufficient Permissions',
    httpStatus: 400,
    diagnostics: {
      reason: 'me_accounts_empty',
      grantedPermissions: params.audit.granted,
      tokenType: params.audit.tokenType,
    },
  });
}

export interface DiscoveredLinkedInstagramPage {
  page: DiscoveredMetaPage;
  instagram: DiscoveredMetaInstagramAccount;
}

/**
 * Discovers linked Instagram Professional (Business/Creator) accounts across authorized Facebook Pages.
 * Uses inline `instagram_business_account` / `connected_instagram_account` first, and falls back to
 * querying `/{pageId}?fields=instagram_business_account{...},connected_instagram_account{...}`
 * directly with each Page Access Token when inline fields are empty.
 */
export async function discoverLinkedInstagramAccounts(params: {
  workspaceId?: string;
  pages: DiscoveredMetaPage[];
  audit: MetaPermissionAndTokenAudit;
}): Promise<DiscoveredLinkedInstagramPage[]> {
  const discovered: DiscoveredLinkedInstagramPage[] = [];
  const seenIgIds = new Set<string>();

  for (const page of params.pages) {
    let ig = page.instagramAccount;

    if (!ig && page.accessToken) {
      ig = await fetchLinkedInstagramForPage({
        pageId: page.id,
        token: page.accessToken,
      });
    }

    if (ig && !seenIgIds.has(ig.id)) {
      seenIgIds.add(ig.id);
      discovered.push({ page, instagram: ig });
    }
  }

  logMetaDiagnostic('info', 'Completed linked Instagram Professional account discovery', {
    stage: 'instagram_discovery',
    platform: 'instagram',
    workspaceId: params.workspaceId,
    pagesFetched: params.pages.length,
    igAccountsDiscovered: discovered.length,
  });

  if (discovered.length === 0) {
    if (
      Array.isArray(params.audit.granularIgTargetIds) &&
      params.audit.granularIgTargetIds.length === 0
    ) {
      throw new MetaOAuthError({
        message: `${META_MESSAGES.INSTAGRAM_NOT_LINKED} Tidak ada akun Instagram Profesional yang dicentang pada dialog izin Meta (instagram_basic). Klik "Hubungkan Akun" lagi, pilih "Edit Access / Edit Pengaturan", lalu centang akun Instagram Profesional dan Facebook Page yang tertaut.`,
        code: 'META_NO_INSTAGRAM_SELECTED_IN_DIALOG',
        integrationStatus: 'Insufficient Permissions',
        accountStatus: 'Insufficient Permissions',
        httpStatus: 403,
      });
    }

    const pageNamesPreview = params.pages
      .slice(0, 3)
      .map((p) => p.name)
      .join(', ');
    throw new MetaOAuthError({
      message: `${META_MESSAGES.INSTAGRAM_NOT_LINKED} Ditemukan ${params.pages.length} Facebook Page (${pageNamesPreview}), tetapi tidak ada akun Instagram Profesional (Business/Creator) yang terdeteksi tertaut.`,
      code: 'META_NO_LINKED_INSTAGRAM_PROFESSIONAL',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 400,
    });
  }

  return discovered;
}
