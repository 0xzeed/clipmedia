import { classifyPlatformApiError, sanitizeProviderError } from './tokenManager.ts';
import type { AccountConnectionStatus, IntegrationStatus } from './tokenManager.ts';

export const META_GRAPH_VERSION = 'v21.0';
export const META_GRAPH_BASE = `https://graph.facebook.com/${META_GRAPH_VERSION}`;
export const META_OAUTH_DIALOG_BASE = `https://www.facebook.com/${META_GRAPH_VERSION}/dialog/oauth`;

export type MetaPlatform = 'facebook' | 'instagram';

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
  } else {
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
 * any previously revoked/declined permissions or Business Integration Page/IG asset selections
 * (even when the user connects from a fresh/incognito browser after revoking in Business Integrations).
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
  message: string;
} {
  const errObj =
    parsed.error && typeof parsed.error === 'object'
      ? (parsed.error as Record<string, unknown>)
      : null;
  const code = errObj && typeof errObj.code === 'number' ? errObj.code : null;
  const subcode =
    errObj && typeof errObj.error_subcode === 'number' ? errObj.error_subcode : null;
  const message =
    (errObj && typeof errObj.message === 'string' && errObj.message) ||
    (typeof parsed.error_description === 'string' && parsed.error_description) ||
    '';
  return { code, subcode, message };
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
  granted: string[];
  declined: string[];
  expired: string[];
  missingRequired: string[];
  granularScopes: MetaGranularScope[];
  granularPageTargetIds: string[] | null;
  granularIgTargetIds: string[] | null;
}

/**
 * Inspects a Meta user token via BOTH `/me/permissions` and `/debug_token` so we accurately
 * distinguish invalid tokens, declined/expired permissions, and empty Business Integration
 * granular asset selections (`target_ids: []`) from an empty Page list.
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
  const permResp = await fetch(`${META_GRAPH_BASE}/me/permissions`, {
    headers: { Authorization: `Bearer ${params.userToken}` },
    signal: AbortSignal.timeout(15_000),
  });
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
    throw new MetaOAuthError({
      message:
        classified.userMessage ||
        'Gagal memverifikasi izin Meta (/me/permissions). Token akses tidak valid atau sudah dicabut.',
      code: classified.errorCode || 'META_PERMISSIONS_CHECK_FAILED',
      integrationStatus:
        classified.kind === 'insufficient_permissions'
          ? 'Insufficient Permissions'
          : classified.kind === 'reconnection_required' || classified.kind === 'token_expired_or_invalid'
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

  // 2. Optionally inspect token via /debug_token using App Access Token (reveals granular_scopes target_ids!)
  let tokenChecked = false;
  let tokenValid: boolean | null = null;
  let tokenType: string | null = null;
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

        if (Array.isArray(dataObj.granular_scopes)) {
          for (const gs of dataObj.granular_scopes as Array<Record<string, unknown>>) {
            const scopeName = typeof gs.scope === 'string' ? gs.scope.trim() : '';
            if (!scopeName) continue;
            const targetIds = Array.isArray(gs.target_ids)
              ? gs.target_ids.map((id) => String(id)).filter(Boolean)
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
            message: `Token akses Meta tidak valid (${sanitizeProviderError(debugErrMsg)}). Silakan hubungkan ulang akun Anda.`,
            code: 'META_TOKEN_INVALID',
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

  const findGranularTargets = (scopeName: string): string[] | null => {
    const match = granularScopes.find((g) => g.scope === scopeName);
    if (!match) return null;
    return match.targetIds;
  };

  const granularPageTargetIds = findGranularTargets('pages_show_list');
  const granularIgTargetIds = findGranularTargets('instagram_basic');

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

  throw new MetaOAuthError({
    message: `Izin Meta yang dibutuhkan untuk ${platformLabel} belum lengkap (${detailParts.join('; ')}). Klik "Hubungkan Akun" lagi, pilih "Edit Access / Edit Pengaturan" pada popup Meta, aktifkan semua izin dan centang Facebook Page${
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

function parseMetaPageRow(raw: Record<string, unknown>): DiscoveredMetaPage | null {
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
  };
}

/**
 * Discovers all Facebook Pages authorized to the given Meta User token with full pagination,
 * platform-appropriate field selection (never requesting `instagram_business_account` when
 * `instagram_basic` is not granted), and granular `target_ids` direct-lookup fallback.
 */
export async function discoverMetaManagedPages(params: {
  platform: MetaPlatform;
  workspaceId?: string;
  userToken: string;
  includeInstagramFields: boolean;
  granularPageTargetIds?: string[] | null;
}): Promise<{ pages: DiscoveredMetaPage[]; paginationPagesFetched: number }> {
  const fields = params.includeInstagramFields
    ? 'id,name,access_token,tasks,picture{url},instagram_business_account{id,username,name,profile_picture_url},connected_instagram_account{id,username,name,profile_picture_url}'
    : 'id,name,access_token,tasks,picture{url}';

  const initialUrl = new URL(`${META_GRAPH_BASE}/me/accounts`);
  initialUrl.searchParams.set('fields', fields);
  initialUrl.searchParams.set('limit', '100');

  const pageMap = new Map<string, DiscoveredMetaPage>();
  let nextUrl: string | null = initialUrl.toString();
  let paginationPagesFetched = 0;
  const MAX_PAGES = 10;

  while (nextUrl && paginationPagesFetched < MAX_PAGES) {
    paginationPagesFetched += 1;
    const resp = await fetch(nextUrl, {
      headers: { Authorization: `Bearer ${params.userToken}` },
      signal: AbortSignal.timeout(20_000),
    });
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
      throw new MetaOAuthError({
        message:
          classified.userMessage ||
          `Meta Graph API gagal mengambil daftar Facebook Page (HTTP ${resp.status}).`,
        code: classified.errorCode || 'META_PAGES_API_ERROR',
        integrationStatus:
          classified.kind === 'insufficient_permissions'
            ? 'Insufficient Permissions'
            : classified.kind === 'reconnection_required' || classified.kind === 'token_expired_or_invalid'
            ? 'Reconnection Required'
            : 'Error',
        accountStatus: classified.accountStatus,
        httpStatus: resp.status,
      });
    }

    const rows = Array.isArray(json.data) ? (json.data as Array<Record<string, unknown>>) : [];
    for (const row of rows) {
      const parsed = parseMetaPageRow(row);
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

  // Fallback: if /me/accounts returned 0 rows BUT debug_token granular_scopes explicitly lists Page target_ids,
  // probe those Page IDs directly using the user token (handles Business Portfolio / granular-asset edge cases).
  if (
    pageMap.size === 0 &&
    Array.isArray(params.granularPageTargetIds) &&
    params.granularPageTargetIds.length > 0
  ) {
    const targetIds = params.granularPageTargetIds.slice(0, 25);
    for (const targetId of targetIds) {
      try {
        const directUrl = new URL(`${META_GRAPH_BASE}/${encodeURIComponent(targetId)}`);
        directUrl.searchParams.set('fields', fields);
        const directResp = await fetch(directUrl.toString(), {
          headers: { Authorization: `Bearer ${params.userToken}` },
          signal: AbortSignal.timeout(12_000),
        });
        if (!directResp.ok) continue;
        const directJson = safeParseJsonObject(await directResp.text());
        const parsed = parseMetaPageRow(directJson);
        if (parsed) {
          pageMap.set(parsed.id, parsed);
        }
      } catch {
        // Non-fatal direct probe failure
      }
    }
  }

  const pages = Array.from(pageMap.values());
  const pagesWithToken = pages.filter((p) => Boolean(p.accessToken)).length;

  logMetaDiagnostic('info', 'Completed Meta Facebook Page discovery', {
    stage: 'page_discovery',
    platform: params.platform,
    workspaceId: params.workspaceId,
    pagesFetched: pages.length,
    pagesWithToken,
    paginationPages: paginationPagesFetched,
  });

  return { pages, paginationPagesFetched };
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

  // Case 1: Meta explicitly granted pages_show_list, BUT granular_scopes shows 0 selected Page target_ids!
  // This is the #1 root cause after revoking ClipMedia in Facebook Business Integrations.
  if (Array.isArray(params.audit.granularPageTargetIds) && params.audit.granularPageTargetIds.length === 0) {
    return new MetaOAuthError({
      message: `Izin "pages_show_list" diberikan, tetapi tidak ada Facebook Page yang dipilih pada dialog izin Meta (Business Integrations). Klik "Hubungkan Akun" lagi, pilih "Edit pengaturan sebelumnya" / "Edit Access", centang Facebook Page${
        isInstagram ? ' dan akun Instagram Profesional' : ''
      } yang ingin dihubungkan, lalu lanjutkan.`,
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

  // Case 2: Token & permissions granted, yet /me/accounts genuinely returned 0 Pages
  return new MetaOAuthError({
    message:
      'Meta Graph API (/me/accounts) mengembalikan 0 Facebook Page untuk akun ini. Penyebab umum setelah mencabut izin di Facebook Business Integrations atau menautkan Instagram: (1) Page belum dicentang pada dialog "Edit Access / Pilih Halaman" Meta, (2) akun Facebook tidak memiliki akses penuh (Full Control / Admin) pada Page tersebut di Meta Business Suite, atau (3) entri ClipMedia lama di Facebook Settings → Business Integrations belum dihapus bersih. Hapus entri ClipMedia di facebook.com/settings?tab=business_tools (jika ada), lalu klik "Hubungkan Akun" dan centang Page Anda.',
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

    // Direct Page-token lookup fallback when /me/accounts omitted instagram_business_account
    if (!ig && page.accessToken) {
      try {
        const pageUrl = new URL(`${META_GRAPH_BASE}/${encodeURIComponent(page.id)}`);
        pageUrl.searchParams.set(
          'fields',
          'instagram_business_account{id,username,name,profile_picture_url},connected_instagram_account{id,username,name,profile_picture_url}'
        );
        const resp = await fetch(pageUrl.toString(), {
          headers: { Authorization: `Bearer ${page.accessToken}` },
          signal: AbortSignal.timeout(12_000),
        });
        if (resp.ok) {
          const json = safeParseJsonObject(await resp.text());
          ig =
            parseInstagramNode(json.instagram_business_account, 'page_direct_lookup') ||
            parseInstagramNode(json.connected_instagram_account, 'page_direct_lookup');
        }
      } catch {
        // Non-fatal fallback probe
      }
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
        message:
          'Facebook Page ditemukan, tetapi tidak ada akun Instagram Profesional yang dicentang pada dialog izin Meta (instagram_basic). Klik "Hubungkan Akun" lagi, pilih "Edit Access / Edit Pengaturan", lalu centang akun Instagram Profesional dan Facebook Page yang tertaut.',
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
      message: `Ditemukan ${params.pages.length} Facebook Page (${pageNamesPreview}), tetapi tidak ada akun Instagram Profesional (Business/Creator) yang terdeteksi tertaut. Pastikan akun Instagram sudah bertipe Profesional, tertaut ke Facebook Page di Meta Accounts Center / Pengaturan Page → Linked Accounts, dan dicentang pada dialog izin Meta.`,
      code: 'META_NO_LINKED_INSTAGRAM_PROFESSIONAL',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 400,
    });
  }

  return discovered;
}
