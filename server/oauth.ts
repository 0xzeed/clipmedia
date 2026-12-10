import crypto from 'node:crypto';
import { db, getTrustedProductionUrl, nowIso } from './db.ts';
import type { PlatformType } from './db.ts';
import { decryptSecret, encryptSecret, generatePkcePair } from './crypto.ts';
import { normalizeTrustedProductionUrl } from './config.ts';
import {
  consumeOAuthStateRemote,
  deleteOAuthStateRemote,
  deleteRemoteRecordSafe,
  loadOAuthStateRemote,
  persistOAuthStateRemote,
} from './sync.ts';
import {
  loadAuthoritativeAccountBundle,
  loadAuthoritativeIntegrationConfig,
  persistConnectedAccountAuthoritative,
  recomputeIntegrationSummaryStatus,
  safeJsonObject,
  sanitizeProviderError,
  syncAuthoritativeOAuthStateFromSupabase,
  validateAccountConnection,
} from './tokenManager.ts';
import type { IntegrationConfigRecord } from './tokenManager.ts';
import {
  assertMetaRequiredPermissions,
  buildMetaAuthorizationUrl,
  discoverLinkedInstagramAccounts,
  discoverMetaManagedPages,
  discoverSingleMetaPageDirect,
  exchangeMetaAuthorizationCode,
  inspectMetaUserTokenAndPermissions,
  logMetaDiagnostic,
  META_FACEBOOK_SCOPES,
  META_INSTAGRAM_SCOPES,
  META_MESSAGES,
  MetaOAuthError,
  toSafeMetaPageSummary,
  validateFacebookPageId,
} from './metaOAuth.ts';
import type {
  DiscoveredMetaPage,
  MetaDiscoveryMethod,
  MetaPermissionAndTokenAudit,
  MetaPlatform,
  SafeMetaPageSummary,
} from './metaOAuth.ts';
import {
  buildTikTokCapabilitySummaryIndonesian,
  evaluateTikTokScopeCapabilities,
  fetchTikTokBasicProfile,
  formatTikTokEndpointError,
  inferTikTokCredentialMode,
  TIKTOK_OAUTH_TOKEN_URL,
  TIKTOK_REQUESTED_SCOPES,
} from './tiktokOAuth.ts';

export interface PlatformGuide {
  platform: PlatformType;
  label: string;
  apiName: string;
  consoleUrl: string;
  clientIdLabel: string;
  clientSecretLabel: string;
  requiredScopes: string[];
  approvalNote: string;
  setupSteps: string[];
}

export const PLATFORM_GUIDES: Record<PlatformType, PlatformGuide> = {
  youtube: {
    platform: 'youtube',
    label: 'YouTube Shorts',
    apiName: 'YouTube Data API v3',
    consoleUrl: 'https://console.cloud.google.com/apis/credentials',
    clientIdLabel: 'Google OAuth Client ID',
    clientSecretLabel: 'Google OAuth Client Secret',
    requiredScopes: [
      'https://www.googleapis.com/auth/youtube.upload',
      'https://www.googleapis.com/auth/youtube.readonly',
    ],
    approvalNote:
      'Aplikasi Google Cloud berstatus Testing membatasi video menjadi Private hingga melewati verifikasi OAuth & audit YouTube API.',
    setupSteps: [
      'Buka Google Cloud Console dan aktifkan YouTube Data API v3.',
      'Buat OAuth 2.0 Client ID bertipe Web Application.',
      'Tambahkan Authorized Redirect URI sesuai URL Callback OAuth di bawah.',
      'Salin Client ID dan Client Secret ke form konfigurasi di ClipMedia.',
    ],
  },
  tiktok: {
    platform: 'tiktok',
    label: 'TikTok',
    apiName: 'TikTok Content Posting API',
    consoleUrl: 'https://developers.tiktok.com/apps/',
    clientIdLabel: 'TikTok Client Key',
    clientSecretLabel: 'TikTok Client Secret',
    requiredScopes: [...TIKTOK_REQUESTED_SCOPES],
    approvalNote:
      'Publikasi publik membutuhkan persetujuan TikTok App Review untuk Content Posting API. Mode Sandbox hanya mendukung posting privat.',
    setupSteps: [
      'Buat aplikasi di TikTok for Developers.',
      'Tambahkan produk Login Kit dan Content Posting API.',
      'Daftarkan Redirect URI yang tertera di bawah pada pengaturan Login Kit.',
      'Masukkan Client Key dan Client Secret ke ClipMedia.',
    ],
  },
  facebook: {
    platform: 'facebook',
    label: 'Facebook Reels',
    apiName: 'Facebook Graph API (Reels)',
    consoleUrl: 'https://developers.facebook.com/apps/',
    clientIdLabel: 'Meta App ID',
    clientSecretLabel: 'Meta App Secret',
    requiredScopes: [...META_FACEBOOK_SCOPES],
    approvalNote:
      'Memerlukan Halaman Facebook (Page) yang dikelola dengan akses penuh (Admin / Full Control) serta lolos Meta App Review untuk pengguna non-developer.',
    setupSteps: [
      'Buat aplikasi Business di Meta for Developers.',
      'Tambahkan produk Facebook Login for Business.',
      'Tambahkan Valid OAuth Redirect URI dari ClipMedia.',
      'Masukkan App ID dan App Secret di bawah.',
    ],
  },
  instagram: {
    platform: 'instagram',
    label: 'Instagram Reels',
    apiName: 'Instagram Content Publishing API',
    consoleUrl: 'https://developers.facebook.com/apps/',
    clientIdLabel: 'Meta / Instagram App ID',
    clientSecretLabel: 'Meta / Instagram App Secret',
    requiredScopes: [...META_INSTAGRAM_SCOPES],
    approvalNote:
      'Menggunakan Meta Graph API (Facebook Login for Business). Akun Instagram wajib bertipe Profesional (Business/Creator) yang tertaut ke Facebook Page.',
    setupSteps: [
      'Pastikan akun Instagram adalah akun Profesional (Business/Creator) yang tertaut ke Facebook Page.',
      'Aktifkan Instagram Graph API di Meta for Developers.',
      'Daftarkan Valid OAuth Redirect URI dari ClipMedia.',
      'Masukkan App ID dan App Secret di bawah.',
    ],
  },
};

export type IntegrationConfigRow = IntegrationConfigRecord;

const META_SESSION_PREFIX = 'meta_session:';
const META_SESSION_TTL_MS = 15 * 60 * 1000;

interface MetaDiscoverySessionPayload {
  version: 1;
  kind: 'meta_discovery_session';
  workspaceId: string;
  userId: string | null;
  platform: MetaPlatform;
  longLivedUserToken: string;
  userTokenExpiresAt: string;
  usedLongLivedExchange: boolean;
  grantedPermissions: string[];
  declinedPermissions: string[];
  expiredPermissions: string[];
  granularPageTargetIds: string[] | null;
  granularIgTargetIds: string[] | null;
  reconnectAccountId: string | null;
  discoverySteps: string[];
  candidatePages: DiscoveredMetaPage[];
}

function encodeMetaOAuthStateVerifier(codeVerifier: string, initiatedByUserId?: string | null): string {
  if (!initiatedByUserId) return codeVerifier;
  return JSON.stringify({ v: 1, pkce: codeVerifier, userId: initiatedByUserId });
}

function decodeMetaOAuthStateUserId(rawCodeVerifier: string): string | null {
  if (!rawCodeVerifier || !rawCodeVerifier.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(rawCodeVerifier) as Record<string, unknown>;
    return typeof parsed.userId === 'string' && parsed.userId.trim() ? parsed.userId.trim() : null;
  } catch {
    return null;
  }
}

async function saveMetaDiscoverySession(
  payload: MetaDiscoverySessionPayload,
  existingSessionId?: string | null
): Promise<string> {
  const sessionId =
    existingSessionId && existingSessionId.startsWith(META_SESSION_PREFIX)
      ? existingSessionId
      : `${META_SESSION_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + META_SESSION_TTL_MS).toISOString();
  const encryptedPayload = encryptSecret(JSON.stringify(payload));

  await persistOAuthStateRemote({
    state: sessionId,
    workspace_id: payload.workspaceId,
    platform: payload.platform,
    code_verifier: encryptedPayload,
    redirect_uri: 'meta://discovery-session',
    reconnect_account_id: payload.reconnectAccountId ?? null,
    expires_at: expiresAt,
    created_at: createdAt,
  });

  db.prepare(
    `INSERT OR REPLACE INTO oauth_states (
      state, workspace_id, platform, code_verifier, redirect_uri, reconnect_account_id, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    sessionId,
    payload.workspaceId,
    payload.platform,
    encryptedPayload,
    'meta://discovery-session',
    payload.reconnectAccountId ?? null,
    expiresAt,
    createdAt
  );

  return sessionId;
}

async function deleteMetaDiscoverySession(sessionId: string): Promise<void> {
  db.prepare(`DELETE FROM oauth_states WHERE state = ?`).run(sessionId);
  await deleteOAuthStateRemote(sessionId);
}

async function loadMetaDiscoverySession(params: {
  sessionId: string;
  workspaceId: string;
  userId: string;
}): Promise<MetaDiscoverySessionPayload> {
  const cleanId = params.sessionId.trim();
  if (!cleanId.startsWith(META_SESSION_PREFIX) || cleanId.length < META_SESSION_PREFIX.length + 16) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.REAUTH_REQUIRED} Sesi otorisasi Meta tidak valid.`,
      code: 'META_SESSION_INVALID',
      integrationStatus: 'Reconnection Required',
      httpStatus: 401,
    });
  }

  let row: OAuthStateRow | undefined;
  const remote = await loadOAuthStateRemote(cleanId);
  if (remote) {
    row = {
      state: remote.state,
      workspace_id: remote.workspace_id,
      platform: remote.platform as PlatformType,
      code_verifier: remote.code_verifier,
      redirect_uri: remote.redirect_uri,
      reconnect_account_id: remote.reconnect_account_id,
      expires_at: remote.expires_at,
    };
  } else {
    row = db
      .prepare(`SELECT * FROM oauth_states WHERE state = ?`)
      .get(cleanId) as unknown as OAuthStateRow | undefined;
  }

  if (!row) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.REAUTH_REQUIRED} Sesi otorisasi Meta sementara tidak ditemukan atau sudah digunakan. Klik "Hubungkan Akun" lagi.`,
      code: 'META_SESSION_NOT_FOUND',
      integrationStatus: 'Reconnection Required',
      httpStatus: 401,
    });
  }

  if (row.workspace_id !== params.workspaceId) {
    throw new MetaOAuthError({
      message: 'Akses sesi otorisasi Meta ditolak (workspace tidak cocok).',
      code: 'META_SESSION_WORKSPACE_MISMATCH',
      integrationStatus: 'Error',
      httpStatus: 403,
    });
  }

  if (new Date(row.expires_at).getTime() < Date.now()) {
    await deleteMetaDiscoverySession(cleanId);
    throw new MetaOAuthError({
      message: `${META_MESSAGES.REAUTH_REQUIRED} Sesi otorisasi Meta sementara telah kedaluwarsa (15 menit). Klik "Hubungkan Akun" lagi.`,
      code: 'META_SESSION_EXPIRED',
      integrationStatus: 'Reconnection Required',
      httpStatus: 401,
    });
  }

  let payload: MetaDiscoverySessionPayload;
  try {
    const decrypted = decryptSecret(row.code_verifier);
    payload = JSON.parse(decrypted) as MetaDiscoverySessionPayload;
  } catch {
    await deleteMetaDiscoverySession(cleanId);
    throw new MetaOAuthError({
      message: `${META_MESSAGES.REAUTH_REQUIRED} Sesi otorisasi Meta tidak dapat didekripsi. Klik "Hubungkan Akun" lagi.`,
      code: 'META_SESSION_CORRUPT',
      integrationStatus: 'Reconnection Required',
      httpStatus: 401,
    });
  }

  if (payload.kind !== 'meta_discovery_session' || payload.workspaceId !== params.workspaceId) {
    throw new MetaOAuthError({
      message: 'Sesi otorisasi Meta tidak valid untuk workspace ini.',
      code: 'META_SESSION_INVALID_PAYLOAD',
      integrationStatus: 'Error',
      httpStatus: 403,
    });
  }

  if (payload.userId && payload.userId !== params.userId) {
    throw new MetaOAuthError({
      message: 'Sesi otorisasi Meta hanya dapat digunakan oleh Super Admin yang memulainya.',
      code: 'META_SESSION_USER_MISMATCH',
      integrationStatus: 'Error',
      httpStatus: 403,
    });
  }

  return payload;
}

/**
 * Reuses a valid, server-stored Meta long-lived User Access Token from an already-connected
 * Facebook or Instagram account in the SAME workspace so users can discover another Page ID or
 * connect a linked Instagram Professional account without unnecessary repeated OAuth dialogs
 * (while strictly re-verifying token validity & required Meta permissions via Graph API!).
 */
async function resolveExistingWorkspaceMetaUserToken(params: {
  workspaceId: string;
  platform: MetaPlatform;
}): Promise<{
  longLivedUserToken: string;
  userTokenExpiresAt: string;
  audit: MetaPermissionAndTokenAudit;
} | null> {
  const { clientId, clientSecret } = await getAuthoritativeDecryptedIntegrationCredentials(
    params.workspaceId,
    params.platform
  );

  const synced = await syncAuthoritativeOAuthStateFromSupabase(params.workspaceId);
  const metaAccounts = synced.accounts.filter(
    (a) => a.platform === 'facebook' || a.platform === 'instagram'
  );

  for (const acc of metaAccounts) {
    const bundle = await loadAuthoritativeAccountBundle(acc.id);
    if (!bundle.credential?.refresh_token_encrypted) continue;
    try {
      const candidateUserToken = decryptSecret(bundle.credential.refresh_token_encrypted);
      if (!candidateUserToken) continue;

      const audit = await inspectMetaUserTokenAndPermissions({
        platform: params.platform,
        workspaceId: params.workspaceId,
        userToken: candidateUserToken,
        clientId,
        clientSecret,
      });

      const meta = safeJsonObject(acc.metadata_json);
      const userTokenExpiresAt =
        (typeof meta.userTokenExpiresAt === 'string' && meta.userTokenExpiresAt) ||
        bundle.credential.refresh_expires_at ||
        bundle.credential.expires_at ||
        new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

      return {
        longLivedUserToken: candidateUserToken,
        userTokenExpiresAt,
        audit,
      };
    } catch {
      // Try next stored Meta credential if one is expired/revoked
    }
  }

  return null;
}

export function getDecryptedIntegrationCredentials(
  workspaceId: string,
  platform: PlatformType
): { clientId: string; clientSecret: string; config: IntegrationConfigRow } {
  const row = db
    .prepare(`SELECT * FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
    .get(workspaceId, platform) as unknown as IntegrationConfigRow | undefined;

  if (!row || !row.client_id_encrypted || !row.client_secret_encrypted) {
    throw new Error(`Integrasi ${PLATFORM_GUIDES[platform].label} belum dikonfigurasi.`);
  }

  return {
    clientId: decryptSecret(row.client_id_encrypted),
    clientSecret: decryptSecret(row.client_secret_encrypted),
    config: row,
  };
}

export async function getAuthoritativeDecryptedIntegrationCredentials(
  workspaceId: string,
  platform: PlatformType
): Promise<{ clientId: string; clientSecret: string; config: IntegrationConfigRow }> {
  const row = await loadAuthoritativeIntegrationConfig(workspaceId, platform);
  if (!row || !row.client_id_encrypted || !row.client_secret_encrypted) {
    throw new Error(`Integrasi ${PLATFORM_GUIDES[platform].label} belum dikonfigurasi.`);
  }
  return {
    clientId: decryptSecret(row.client_id_encrypted),
    clientSecret: decryptSecret(row.client_secret_encrypted),
    config: row,
  };
}

export async function createOAuthAuthorizationUrl(params: {
  workspaceId: string;
  platform: PlatformType;
  baseUrl: string;
  reconnectAccountId?: string | null;
  initiatedByUserId?: string | null;
}): Promise<{ url: string; state: string; redirectUri: string }> {
  const trustedOrigin = normalizeTrustedProductionUrl(params.baseUrl);
  if (!trustedOrigin) {
    throw new Error('OAuth dinonaktifkan hingga URL Produksi yang valid dikonfigurasi di Pengaturan.');
  }

  const { clientId, config } = await getAuthoritativeDecryptedIntegrationCredentials(
    params.workspaceId,
    params.platform
  );
  if (!config.is_enabled) {
    throw new Error(`Integrasi ${PLATFORM_GUIDES[params.platform].label} sedang dinonaktifkan.`);
  }

  const state = crypto.randomBytes(24).toString('hex');
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const storedVerifier =
    params.platform === 'facebook' || params.platform === 'instagram'
      ? encodeMetaOAuthStateVerifier(codeVerifier, params.initiatedByUserId)
      : codeVerifier;
  const redirectUri = `${trustedOrigin}/api/oauth/callback/${params.platform}`;
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  // Persist strictly to Supabase FIRST (when configured) so cross-instance serverless callbacks always find the state
  await persistOAuthStateRemote({
    state,
    workspace_id: params.workspaceId,
    platform: params.platform,
    code_verifier: storedVerifier,
    redirect_uri: redirectUri,
    reconnect_account_id: params.reconnectAccountId ?? null,
    expires_at: expiresAt,
    created_at: createdAt,
  });

  db.prepare(
    `INSERT OR REPLACE INTO oauth_states (
      state, workspace_id, platform, code_verifier, redirect_uri, reconnect_account_id, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    state,
    params.workspaceId,
    params.platform,
    storedVerifier,
    redirectUri,
    params.reconnectAccountId ?? null,
    expiresAt,
    createdAt
  );

  let authUrl = '';
  const guide = PLATFORM_GUIDES[params.platform];

  if (params.platform === 'youtube') {
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: guide.requiredScopes.join(' '),
      access_type: 'offline',
      prompt: 'select_account consent',
      include_granted_scopes: 'true',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`;
  } else if (params.platform === 'tiktok') {
    const tiktokParams: Record<string, string> = {
      client_key: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: guide.requiredScopes.join(','),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    };
    if (!params.reconnectAccountId) {
      tiktokParams.disable_auto_auth = '1';
    }
    const q = new URLSearchParams(tiktokParams);
    authUrl = `https://www.tiktok.com/v2/auth/authorize/?${q.toString()}`;
  } else {
    // Facebook Reels & Instagram Reels via Meta Graph API (Facebook Login for Business)
    const configMeta = safeJsonObject(config.config_metadata_json);
    const loginConfigId =
      typeof configMeta.login_config_id === 'string' && configMeta.login_config_id.trim()
        ? configMeta.login_config_id.trim()
        : null;
    authUrl = buildMetaAuthorizationUrl({
      clientId,
      redirectUri,
      state,
      platform: params.platform,
      loginConfigId,
    });
    logMetaDiagnostic('info', 'Generated Meta OAuth authorization URL with auth_type=rerequest', {
      stage: 'oauth_url',
      platform: params.platform,
      workspaceId: params.workspaceId,
      note: params.reconnectAccountId ? 'reconnect_flow' : 'connect_flow',
    });
  }

  return { url: authUrl, state, redirectUri };
}

interface OAuthStateRow {
  state: string;
  workspace_id: string;
  platform: PlatformType;
  code_verifier: string;
  redirect_uri: string;
  reconnect_account_id: string | null;
  expires_at: string;
}

export interface OAuthCallbackResult {
  ok: boolean;
  message: string;
  accountCount?: number;
  requiresPageSelection?: boolean;
  requiresManualPageId?: boolean;
  metaSessionId?: string;
  candidatePages?: SafeMetaPageSummary[];
  discoverySteps?: string[];
  discoveryMethod?: MetaDiscoveryMethod;
}

async function persistDiscoveredFacebookPage(params: {
  workspaceId: string;
  page: DiscoveredMetaPage;
  longLivedUserToken: string;
  userTokenExpiresAt: string;
  usedLongLivedExchange: boolean;
  grantedPermissions: string[];
  declinedPermissions: string[];
  reconnectAccountId?: string | null;
}): Promise<void> {
  if (!params.page.accessToken) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.PAGE_TOKEN_MISSING} Pastikan akun Facebook Anda memiliki peran Admin / Full Control pada Page ${params.page.name}.`,
      code: 'FACEBOOK_PAGE_TOKEN_MISSING',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 403,
    });
  }

  const scopeStr =
    params.grantedPermissions.length > 0
      ? params.grantedPermissions.join(',')
      : META_FACEBOOK_SCOPES.join(',');

  await persistConnectedAccountAuthoritative({
    workspaceId: params.workspaceId,
    platform: 'facebook',
    platformAccountId: params.page.id,
    username: params.page.name,
    displayName: params.page.name,
    profilePictureUrl: params.page.profilePictureUrl,
    accessToken: params.page.accessToken,
    refreshToken: params.longLivedUserToken,
    scope: scopeStr,
    expiresAt: params.userTokenExpiresAt,
    refreshExpiresAt: params.userTokenExpiresAt,
    metadata: {
      pageId: params.page.id,
      pageName: params.page.name,
      pageTasks: params.page.tasks,
      discoveryMethod: params.page.discoveryMethod,
      linkedInstagramId: params.page.instagramAccount?.id || null,
      linkedInstagramUsername: params.page.instagramAccount?.username || null,
      tokenKind: 'page_access_token',
      authFlow: 'meta_graph_business',
      usedLongLivedExchange: params.usedLongLivedExchange,
      userTokenExpiresAt: params.userTokenExpiresAt,
      grantedPermissions: params.grantedPermissions,
      declinedPermissions: params.declinedPermissions,
    },
    reconnectAccountId: params.reconnectAccountId ?? null,
  });
}

async function persistDiscoveredInstagramAccount(params: {
  workspaceId: string;
  page: DiscoveredMetaPage;
  longLivedUserToken: string;
  userTokenExpiresAt: string;
  usedLongLivedExchange: boolean;
  grantedPermissions: string[];
  declinedPermissions: string[];
  reconnectAccountId?: string | null;
}): Promise<void> {
  const ig = params.page.instagramAccount;
  if (!ig?.id) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.INSTAGRAM_NOT_LINKED} Halaman ${params.page.name} belum terhubung ke akun Instagram Profesional.`,
      code: 'META_NO_LINKED_INSTAGRAM_PROFESSIONAL',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 400,
    });
  }
  if (!params.page.accessToken) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.PAGE_TOKEN_MISSING} Facebook Page tertaut (${params.page.name}) tidak mengembalikan Page Access Token.`,
      code: 'INSTAGRAM_PAGE_TOKEN_MISSING',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 403,
    });
  }

  const scopeStr =
    params.grantedPermissions.length > 0
      ? params.grantedPermissions.join(',')
      : META_INSTAGRAM_SCOPES.join(',');

  await persistConnectedAccountAuthoritative({
    workspaceId: params.workspaceId,
    platform: 'instagram',
    platformAccountId: ig.id,
    username: ig.username || ig.id,
    displayName: ig.name || ig.username || 'Instagram Professional',
    profilePictureUrl: ig.profilePictureUrl,
    accessToken: params.page.accessToken,
    refreshToken: params.longLivedUserToken,
    scope: scopeStr,
    expiresAt: params.userTokenExpiresAt,
    refreshExpiresAt: params.userTokenExpiresAt,
    metadata: {
      igUserId: ig.id,
      linkedPageId: params.page.id,
      linkedPageName: params.page.name,
      discoverySource: ig.source,
      discoveryMethod: params.page.discoveryMethod,
      tokenKind: 'page_access_token',
      authFlow: 'meta_instagram_graph',
      usedLongLivedExchange: params.usedLongLivedExchange,
      userTokenExpiresAt: params.userTokenExpiresAt,
      grantedPermissions: params.grantedPermissions,
      declinedPermissions: params.declinedPermissions,
    },
    reconnectAccountId: params.reconnectAccountId ?? null,
  });
}

export async function exchangeOAuthCallback(params: {
  platform: PlatformType;
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}): Promise<OAuthCallbackResult> {
  if (params.error) {
    if (params.platform === 'facebook' || params.platform === 'instagram') {
      logMetaDiagnostic('warn', 'Meta OAuth callback returned provider error', {
        stage: 'callback_error',
        platform: params.platform,
        note: `${params.error}: ${params.errorDescription || ''}`,
      });
      if (params.error === 'access_denied') {
        return {
          ok: false,
          message:
            'Otorisasi Meta dibatalkan atau izin ditolak. Klik "Hubungkan Akun" lagi dan setujui semua izin serta pilih Facebook Page yang diinginkan.',
        };
      }
    }
    return {
      ok: false,
      message: sanitizeProviderError(
        params.errorDescription || `Otorisasi ditolak oleh penyedia (${params.error}).`
      ),
    };
  }
  if (!params.code || !params.state) {
    return { ok: false, message: 'Parameter code atau state OAuth tidak lengkap.' };
  }

  // Reject discovery session tokens passed to OAuth callback
  if (params.state.startsWith(META_SESSION_PREFIX)) {
    return { ok: false, message: 'State OAuth tidak valid.' };
  }

  // Consume single-use OAuth state authoritatively from Supabase first (with local SQLite fallback)
  let stateRow: OAuthStateRow | undefined;
  const remoteState = await consumeOAuthStateRemote(params.state, params.platform);
  if (remoteState) {
    db.prepare(`DELETE FROM oauth_states WHERE state = ?`).run(params.state);
    stateRow = {
      state: remoteState.state,
      workspace_id: remoteState.workspace_id,
      platform: remoteState.platform as PlatformType,
      code_verifier: remoteState.code_verifier,
      redirect_uri: remoteState.redirect_uri,
      reconnect_account_id: remoteState.reconnect_account_id,
      expires_at: remoteState.expires_at,
    };
  } else {
    stateRow = db
      .prepare(`SELECT * FROM oauth_states WHERE state = ? AND platform = ?`)
      .get(params.state, params.platform) as unknown as OAuthStateRow | undefined;
    if (stateRow) {
      db.prepare(`DELETE FROM oauth_states WHERE state = ?`).run(params.state);
      await deleteRemoteRecordSafe('oauth_states', 'state', params.state);
    }
  }

  if (!stateRow) {
    return { ok: false, message: 'State OAuth tidak valid atau sudah digunakan.' };
  }

  if (new Date(stateRow.expires_at).getTime() < Date.now()) {
    return { ok: false, message: 'Sesi otorisasi OAuth telah kedaluwarsa. Silakan coba lagi.' };
  }

  try {
    const { clientId, clientSecret } = await getAuthoritativeDecryptedIntegrationCredentials(
      stateRow.workspace_id,
      params.platform
    );
    const ts = nowIso();
    let connectedAccounts = 0;

    if (params.platform === 'youtube') {
      const tokenResp = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: params.code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: stateRow.redirect_uri,
          grant_type: 'authorization_code',
          code_verifier: stateRow.code_verifier,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const tokenData = (await tokenResp.json()) as Record<string, unknown>;
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(
          sanitizeProviderError(tokenData.error_description || tokenData.error, 'Gagal menukar token Google.')
        );
      }
      const accessToken = String(tokenData.access_token);
      const refreshToken = typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
        ? tokenData.refresh_token
        : null;
      const expiresIn = Number(tokenData.expires_in || 3600);
      const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
      const grantedScope = String(tokenData.scope || PLATFORM_GUIDES.youtube.requiredScopes.join(' '));

      const chResp = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
      });
      const chData = (await chResp.json()) as {
        items?: Array<{
          id: string;
          snippet?: { title?: string; customUrl?: string; thumbnails?: { default?: { url?: string } } };
        }>;
        error?: { message?: string };
      };
      if (!chResp.ok) {
        throw new Error(
          sanitizeProviderError(chData.error?.message, 'Gagal mengambil profil channel YouTube.')
        );
      }
      const items = chData.items || [];
      if (!items.length) {
        throw new Error('Tidak ada channel YouTube pada akun Google ini.');
      }

      for (const ch of items) {
        await persistConnectedAccountAuthoritative({
          workspaceId: stateRow.workspace_id,
          platform: 'youtube',
          platformAccountId: ch.id,
          username: ch.snippet?.customUrl || ch.id,
          displayName: ch.snippet?.title || 'YouTube Channel',
          profilePictureUrl: ch.snippet?.thumbnails?.default?.url || null,
          accessToken,
          refreshToken,
          scope: grantedScope,
          expiresAt,
          metadata: {
            channelId: ch.id,
            authFlow: 'google_oauth2',
            hasRefreshToken: Boolean(refreshToken),
          },
          reconnectAccountId: stateRow.reconnect_account_id,
        });
        connectedAccounts++;
      }
    } else if (params.platform === 'tiktok') {
      const tokenResp = await fetch(TIKTOK_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_key: clientId,
          client_secret: clientSecret,
          code: params.code,
          grant_type: 'authorization_code',
          redirect_uri: stateRow.redirect_uri,
          code_verifier: stateRow.code_verifier,
        }),
        signal: AbortSignal.timeout(20_000),
      });
      const tokenRaw = await tokenResp.text();
      let tokenData: Record<string, unknown> = {};
      try {
        tokenData = JSON.parse(tokenRaw) as Record<string, unknown>;
      } catch {
        // non-json
      }
      const tokenErrObj =
        tokenData.error && typeof tokenData.error === 'object'
          ? (tokenData.error as Record<string, unknown>)
          : null;
      const tokenErrCode =
        (typeof tokenErrObj?.code === 'string' && tokenErrObj.code) ||
        (typeof tokenData.error === 'string' && tokenData.error) ||
        null;
      const tokenErrMsg =
        (typeof tokenErrObj?.message === 'string' && tokenErrObj.message) ||
        (typeof tokenData.error_description === 'string' && tokenData.error_description) ||
        (typeof tokenData.message === 'string' && tokenData.message) ||
        null;

      if (!tokenResp.ok || typeof tokenData.access_token !== 'string' || !tokenData.access_token) {
        throw new Error(
          formatTikTokEndpointError({
            endpoint: 'POST /v2/oauth/token/',
            httpStatus: tokenResp.status,
            errorCode: tokenErrCode,
            providerMessage: tokenErrMsg || tokenRaw,
          })
        );
      }

      const accessToken = tokenData.access_token;
      const refreshToken =
        typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
          ? tokenData.refresh_token
          : null;
      const expiresIn = Number(tokenData.expires_in || 86400);
      const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
      const refreshExpiresIn = Number(tokenData.refresh_expires_in || 0);
      const refreshExpiresAt =
        refreshExpiresIn > 0 ? new Date(Date.now() + refreshExpiresIn * 1000).toISOString() : null;

      // Validate the ACTUAL granted scopes returned during token exchange (never fabricate ungranted scopes)
      const scopeAudit = evaluateTikTokScopeCapabilities(tokenData.scope);
      const tokenOpenId =
        typeof tokenData.open_id === 'string' && tokenData.open_id.trim()
          ? tokenData.open_id.trim()
          : null;

      // Fetch basic profile strictly using scope-authorized fields (open_id,union_id,avatar_url,display_name).
      // Never request username/bio/stats unless user.info.profile / user.info.stats was actually granted!
      const profileResult = await fetchTikTokBasicProfile({
        accessToken,
        grantedScopes: scopeAudit.grantedScopes,
        fallbackOpenId: tokenOpenId,
        requireUserInfoSuccess: false,
      });

      if (!profileResult.ok) {
        throw new Error(profileResult.message);
      }

      const profile = profileResult.profile;
      const credentialMode = inferTikTokCredentialMode(clientId);

      await persistConnectedAccountAuthoritative({
        workspaceId: stateRow.workspace_id,
        platform: 'tiktok',
        platformAccountId: profile.openId,
        username: profile.username || profile.displayName || profile.openId,
        displayName: profile.displayName,
        profilePictureUrl: profile.avatarUrl,
        accessToken,
        refreshToken,
        scope: scopeAudit.rawScopeString,
        expiresAt,
        refreshExpiresAt,
        metadata: {
          openId: profile.openId,
          unionId: profile.unionId,
          authFlow: 'tiktok_v2',
          credentialMode,
          grantedScopes: scopeAudit.grantedScopes,
          tiktokCapabilities: scopeAudit.capabilities,
          missingRecommendedScopes: scopeAudit.missingRecommendedScopes,
          profileFetched: profile.profileFetched,
          profileWarning: profile.profileWarning,
          refreshExpiresAt,
        },
        reconnectAccountId: stateRow.reconnect_account_id,
      });
      connectedAccounts = 1;

      await recomputeIntegrationSummaryStatus(stateRow.workspace_id, 'tiktok', {
        lastTestedAt: ts,
        lastError: null,
        overrideStatus: 'Connected',
      });

      const capabilitySummary = buildTikTokCapabilitySummaryIndonesian(scopeAudit);
      return {
        ok: true,
        message: `1 akun TikTok (${profile.displayName}) berhasil dihubungkan dan disimpan ke Supabase. ${capabilitySummary}`,
        accountCount: 1,
      };
    } else {
      // Facebook Reels & Instagram Reels via Meta Graph API (Multi-Tier Page Discovery)
      const metaPlatform = params.platform;
      const initiatedByUserId = decodeMetaOAuthStateUserId(stateRow.code_verifier);

      const { longLivedUserToken, userTokenExpiresAt, usedLongLivedExchange } =
        await exchangeMetaAuthorizationCode({
          platform: metaPlatform,
          workspaceId: stateRow.workspace_id,
          clientId,
          clientSecret,
          redirectUri: stateRow.redirect_uri,
          code: params.code,
        });

      // Step 1: Audit token validity (/debug_token) and granted/declined/expired permissions (/me/permissions)
      const audit = await inspectMetaUserTokenAndPermissions({
        platform: metaPlatform,
        workspaceId: stateRow.workspace_id,
        userToken: longLivedUserToken,
        clientId,
        clientSecret,
      });

      assertMetaRequiredPermissions({
        platform: metaPlatform,
        audit,
      });

      // Step 2: Primary `/me/accounts` + Automatic Granular Scope Fallback
      const includeInstagramFields =
        metaPlatform === 'instagram' || audit.granted.includes('instagram_basic');
      const discovery = await discoverMetaManagedPages({
        platform: metaPlatform,
        workspaceId: stateRow.workspace_id,
        userToken: longLivedUserToken,
        includeInstagramFields,
        granularPageTargetIds: audit.granularPageTargetIds,
        validateDirectPageTokens: true,
      });

      const baseSessionPayload: Omit<MetaDiscoverySessionPayload, 'candidatePages'> = {
        version: 1,
        kind: 'meta_discovery_session',
        workspaceId: stateRow.workspace_id,
        userId: initiatedByUserId,
        platform: metaPlatform,
        longLivedUserToken,
        userTokenExpiresAt,
        usedLongLivedExchange,
        grantedPermissions: audit.granted,
        declinedPermissions: audit.declined,
        expiredPermissions: audit.expired,
        granularPageTargetIds: audit.granularPageTargetIds,
        granularIgTargetIds: audit.granularIgTargetIds,
        reconnectAccountId: stateRow.reconnect_account_id,
        discoverySteps: discovery.discoverySteps,
      };

      // Tier 3 Fallback: If BOTH /me/accounts AND granular_scopes returned 0 Pages, do NOT dead-end!
      // Store an encrypted server-bound temporary session so the user can enter a Facebook Page ID safely.
      if (discovery.pages.length === 0) {
        const metaSessionId = await saveMetaDiscoverySession({
          ...baseSessionPayload,
          candidatePages: [],
        });

        logMetaDiagnostic('info', 'Created temporary Meta discovery session for manual Page ID fallback', {
          stage: 'manual_page_fallback_session',
          platform: metaPlatform,
          workspaceId: stateRow.workspace_id,
          discoveryMethod: 'none',
        });

        return {
          ok: false,
          requiresManualPageId: true,
          metaSessionId,
          candidatePages: [],
          discoverySteps: discovery.discoverySteps,
          discoveryMethod: 'none',
          message: `${META_MESSAGES.AUTO_DISCOVERY_EMPTY} Otorisasi Meta berhasil diverifikasi. Masukkan ID Halaman Facebook melalui "Hubungkan dengan ID Halaman" untuk melanjutkan.`,
        };
      }

      if (metaPlatform === 'facebook') {
        const publishablePages = discovery.pages.filter((p) => Boolean(p.accessToken));
        if (!publishablePages.length) {
          throw new MetaOAuthError({
            message: `${META_MESSAGES.PAGE_TOKEN_MISSING} Ditemukan ${discovery.pages.length} Facebook Page, tetapi Meta tidak mengembalikan Page Access Token. Pastikan akun Facebook Anda memiliki peran Admin / Full Control (CREATE_CONTENT / MANAGE) serta menyetujui izin pages_manage_posts dan pages_read_engagement.`,
            code: 'FACEBOOK_PAGE_TOKEN_MISSING',
            integrationStatus: 'Insufficient Permissions',
            accountStatus: 'Insufficient Permissions',
            httpStatus: 403,
          });
        }

        // If reconnecting a specific account, auto-match & reconnect it directly
        if (stateRow.reconnect_account_id) {
          const existingAcc = db
            .prepare(`SELECT platform_account_id FROM social_accounts WHERE id = ? AND workspace_id = ?`)
            .get(stateRow.reconnect_account_id, stateRow.workspace_id) as
            | { platform_account_id: string }
            | undefined;
          const targetPage =
            (existingAcc && publishablePages.find((p) => p.id === existingAcc.platform_account_id)) ||
            publishablePages[0];
          await persistDiscoveredFacebookPage({
            workspaceId: stateRow.workspace_id,
            page: targetPage,
            longLivedUserToken,
            userTokenExpiresAt,
            usedLongLivedExchange,
            grantedPermissions: audit.granted,
            declinedPermissions: audit.declined,
            reconnectAccountId: stateRow.reconnect_account_id,
          });
          connectedAccounts = 1;
        } else if (publishablePages.length === 1) {
          await persistDiscoveredFacebookPage({
            workspaceId: stateRow.workspace_id,
            page: publishablePages[0],
            longLivedUserToken,
            userTokenExpiresAt,
            usedLongLivedExchange,
            grantedPermissions: audit.granted,
            declinedPermissions: audit.declined,
          });
          connectedAccounts = 1;
        } else {
          // Multiple eligible Pages discovered -> let user select which Page(s) to connect
          const metaSessionId = await saveMetaDiscoverySession({
            ...baseSessionPayload,
            candidatePages: publishablePages,
          });
          return {
            ok: true,
            requiresPageSelection: true,
            metaSessionId,
            candidatePages: publishablePages.map(toSafeMetaPageSummary),
            discoverySteps: discovery.discoverySteps,
            discoveryMethod: discovery.discoveryMethod,
            message: `${
              discovery.discoveryMethod === 'granular_direct_lookup'
                ? `${META_MESSAGES.FOUND_VIA_PERMISSIONS} `
                : ''
            }Ditemukan ${publishablePages.length} Facebook Page. Pilih Halaman yang ingin dihubungkan lalu klik "Hubungkan Akun".`,
          };
        }

        await recomputeIntegrationSummaryStatus(stateRow.workspace_id, 'facebook', {
          lastTestedAt: ts,
          lastError: null,
          overrideStatus: 'Connected',
        });

        const methodPrefix =
          discovery.discoveryMethod === 'granular_direct_lookup'
            ? `${META_MESSAGES.FOUND_VIA_PERMISSIONS} `
            : '';

        return {
          ok: true,
          message: `${methodPrefix}${connectedAccounts} akun Facebook Reels berhasil dihubungkan dan disimpan ke Supabase.`,
          accountCount: connectedAccounts,
          discoverySteps: discovery.discoverySteps,
          discoveryMethod: discovery.discoveryMethod,
        };
      } else {
        // Instagram Reels: discover linked Instagram Professional accounts across discovered Pages
        let linkedAccounts;
        try {
          linkedAccounts = await discoverLinkedInstagramAccounts({
            workspaceId: stateRow.workspace_id,
            pages: discovery.pages,
            audit,
          });
        } catch (err) {
          if (
            err instanceof MetaOAuthError &&
            (err.code === 'META_NO_LINKED_INSTAGRAM_PROFESSIONAL' ||
              err.code === 'META_NO_INSTAGRAM_SELECTED_IN_DIALOG')
          ) {
            // Preserve valid OAuth session so user can inspect another Page ID via "Hubungkan dengan ID Halaman"
            const metaSessionId = await saveMetaDiscoverySession({
              ...baseSessionPayload,
              candidatePages: discovery.pages,
            });
            return {
              ok: false,
              requiresManualPageId: true,
              metaSessionId,
              candidatePages: discovery.pages.map(toSafeMetaPageSummary),
              discoverySteps: discovery.discoverySteps,
              discoveryMethod: discovery.discoveryMethod,
              message: err.message,
            };
          }
          throw err;
        }

        const publishableIg = linkedAccounts.filter((item) => Boolean(item.page.accessToken));
        if (!publishableIg.length) {
          throw new MetaOAuthError({
            message: `${META_MESSAGES.PAGE_TOKEN_MISSING} Ditemukan ${linkedAccounts.length} akun Instagram Profesional, tetapi Facebook Page tertaut tidak mengembalikan Page Access Token.`,
            code: 'INSTAGRAM_PAGE_TOKEN_MISSING',
            integrationStatus: 'Insufficient Permissions',
            accountStatus: 'Insufficient Permissions',
            httpStatus: 403,
          });
        }

        const candidateIgPages: DiscoveredMetaPage[] = publishableIg.map(({ page, instagram }) => ({
          ...page,
          instagramAccount: instagram,
        }));

        if (stateRow.reconnect_account_id) {
          const existingAcc = db
            .prepare(`SELECT platform_account_id FROM social_accounts WHERE id = ? AND workspace_id = ?`)
            .get(stateRow.reconnect_account_id, stateRow.workspace_id) as
            | { platform_account_id: string }
            | undefined;
          const target =
            (existingAcc &&
              candidateIgPages.find((p) => p.instagramAccount?.id === existingAcc.platform_account_id)) ||
            candidateIgPages[0];
          await persistDiscoveredInstagramAccount({
            workspaceId: stateRow.workspace_id,
            page: target,
            longLivedUserToken,
            userTokenExpiresAt,
            usedLongLivedExchange,
            grantedPermissions: audit.granted,
            declinedPermissions: audit.declined,
            reconnectAccountId: stateRow.reconnect_account_id,
          });
          connectedAccounts = 1;
        } else if (candidateIgPages.length === 1) {
          await persistDiscoveredInstagramAccount({
            workspaceId: stateRow.workspace_id,
            page: candidateIgPages[0],
            longLivedUserToken,
            userTokenExpiresAt,
            usedLongLivedExchange,
            grantedPermissions: audit.granted,
            declinedPermissions: audit.declined,
          });
          connectedAccounts = 1;
        } else {
          const metaSessionId = await saveMetaDiscoverySession({
            ...baseSessionPayload,
            candidatePages: candidateIgPages,
          });
          return {
            ok: true,
            requiresPageSelection: true,
            metaSessionId,
            candidatePages: candidateIgPages.map(toSafeMetaPageSummary),
            discoverySteps: discovery.discoverySteps,
            discoveryMethod: discovery.discoveryMethod,
            message: `${
              discovery.discoveryMethod === 'granular_direct_lookup'
                ? `${META_MESSAGES.FOUND_VIA_PERMISSIONS} `
                : ''
            }Ditemukan ${candidateIgPages.length} akun Instagram Profesional tertaut. Pilih akun yang ingin dihubungkan lalu klik "Hubungkan Akun".`,
          };
        }

        await recomputeIntegrationSummaryStatus(stateRow.workspace_id, 'instagram', {
          lastTestedAt: ts,
          lastError: null,
          overrideStatus: 'Connected',
        });

        const methodPrefix =
          discovery.discoveryMethod === 'granular_direct_lookup'
            ? `${META_MESSAGES.FOUND_VIA_PERMISSIONS} `
            : '';

        return {
          ok: true,
          message: `${methodPrefix}${connectedAccounts} akun Instagram Reels berhasil dihubungkan dan disimpan ke Supabase.`,
          accountCount: connectedAccounts,
          discoverySteps: discovery.discoverySteps,
          discoveryMethod: discovery.discoveryMethod,
        };
      }
    }

    await recomputeIntegrationSummaryStatus(stateRow.workspace_id, params.platform, {
      lastTestedAt: ts,
      lastError: null,
      overrideStatus: 'Connected',
    });

    return {
      ok: true,
      message: `${connectedAccounts} akun ${PLATFORM_GUIDES[params.platform].label} berhasil dihubungkan dan disimpan ke Supabase.`,
      accountCount: connectedAccounts,
    };
  } catch (err) {
    const message = sanitizeProviderError(err, 'Pertukaran token OAuth gagal.');
    const errorStatus = err instanceof MetaOAuthError ? err.integrationStatus : 'Error';
    await recomputeIntegrationSummaryStatus(stateRow.workspace_id, params.platform, {
      lastError: message,
      overrideStatus: errorStatus,
    }).catch(() => undefined);
    return { ok: false, message };
  }
}

export interface MetaInspectPageResult {
  ok: true;
  metaSessionId: string;
  page: SafeMetaPageSummary;
  canConnectFacebook: boolean;
  canConnectInstagram: boolean;
  instagramLinked: boolean;
  missingFacebookPermissions: string[];
  missingInstagramPermissions: string[];
  message: string;
}

/**
 * Inspects a manually entered Facebook Page ID strictly on the server using either:
 *  1) An active short-lived server-bound `metaSessionId` from the user's OAuth authorization, OR
 *  2) A verified, still-valid Meta long-lived User token stored for this workspace (reusing
 *     existing Meta OAuth authorization without unnecessary re-prompts when permissions match).
 * Never accepts or exposes any access tokens to/from the browser.
 */
export async function inspectMetaPageById(params: {
  workspaceId: string;
  userId: string;
  platform: MetaPlatform;
  pageId: string;
  metaSessionId?: string | null;
  detectInstagram?: boolean;
}): Promise<MetaInspectPageResult> {
  const safePageId = validateFacebookPageId(params.pageId);

  let sessionPayload: MetaDiscoverySessionPayload;
  let activeSessionId: string | null = null;

  if (params.metaSessionId && params.metaSessionId.trim()) {
    sessionPayload = await loadMetaDiscoverySession({
      sessionId: params.metaSessionId,
      workspaceId: params.workspaceId,
      userId: params.userId,
    });
    activeSessionId = params.metaSessionId.trim();
  } else {
    const existing = await resolveExistingWorkspaceMetaUserToken({
      workspaceId: params.workspaceId,
      platform: params.platform,
    });
    if (!existing) {
      throw new MetaOAuthError({
        message: `${META_MESSAGES.REAUTH_REQUIRED} Belum ada sesi otorisasi Meta aktif. Klik "Hubungkan Akun" terlebih dahulu untuk mengotorisasi Meta, lalu gunakan "Hubungkan dengan ID Halaman" jika deteksi otomatis tidak menemukan Halaman.`,
        code: 'META_AUTH_SESSION_REQUIRED',
        integrationStatus: 'Reconnection Required',
        httpStatus: 401,
      });
    }
    sessionPayload = {
      version: 1,
      kind: 'meta_discovery_session',
      workspaceId: params.workspaceId,
      userId: params.userId,
      platform: params.platform,
      longLivedUserToken: existing.longLivedUserToken,
      userTokenExpiresAt: existing.userTokenExpiresAt,
      usedLongLivedExchange: true,
      grantedPermissions: existing.audit.granted,
      declinedPermissions: existing.audit.declined,
      expiredPermissions: existing.audit.expired,
      granularPageTargetIds: existing.audit.granularPageTargetIds,
      granularIgTargetIds: existing.audit.granularIgTargetIds,
      reconnectAccountId: null,
      discoverySteps: [],
      candidatePages: [],
    };
  }

  const missingFacebookPermissions = META_FACEBOOK_SCOPES.filter(
    (s) => !sessionPayload.grantedPermissions.includes(s)
  );
  const missingInstagramPermissions = META_INSTAGRAM_SCOPES.filter(
    (s) => !sessionPayload.grantedPermissions.includes(s)
  );

  // Enforce required permissions for the target platform before querying
  if (params.platform === 'facebook' && missingFacebookPermissions.length > 0) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.PUBLISH_PERMISSION_MISSING} Izin Facebook belum lengkap (${missingFacebookPermissions.join(', ')}). ${META_MESSAGES.REAUTH_REQUIRED}`,
      code: 'META_INSUFFICIENT_PERMISSIONS',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 403,
    });
  }
  if (params.platform === 'instagram' && missingInstagramPermissions.length > 0) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.PUBLISH_PERMISSION_MISSING} Izin Instagram belum lengkap (${missingInstagramPermissions.join(', ')}). ${META_MESSAGES.REAUTH_REQUIRED}`,
      code: 'META_INSUFFICIENT_PERMISSIONS',
      integrationStatus: 'Insufficient Permissions',
      accountStatus: 'Insufficient Permissions',
      httpStatus: 403,
    });
  }

  const includeInstagramFields =
    params.platform === 'instagram' ||
    Boolean(params.detectInstagram) ||
    sessionPayload.grantedPermissions.includes('instagram_basic');

  const discoveredPage = await discoverSingleMetaPageDirect({
    pageId: safePageId,
    userToken: sessionPayload.longLivedUserToken,
    platform: params.platform,
    workspaceId: params.workspaceId,
    includeInstagramFields,
    discoveryMethod: 'manual_page_id',
    requirePageAccessToken: true,
    validatePageToken: true,
  });

  // Upsert the validated page into the server-bound temporary session so connect uses verified data
  const updatedCandidates = [
    ...sessionPayload.candidatePages.filter((p) => p.id !== discoveredPage.id),
    discoveredPage,
  ];
  const persistedSessionId = await saveMetaDiscoverySession(
    {
      ...sessionPayload,
      candidatePages: updatedCandidates,
    },
    activeSessionId
  );

  const canConnectFacebook =
    Boolean(discoveredPage.accessToken) && missingFacebookPermissions.length === 0;
  const canConnectInstagram =
    Boolean(discoveredPage.accessToken && discoveredPage.instagramAccount?.id) &&
    missingInstagramPermissions.length === 0;

  let message = `Halaman Facebook "${discoveredPage.name}" (ID: ${discoveredPage.id}) berhasil diverifikasi beserta Page Access Token.`;
  if (params.platform === 'instagram' || params.detectInstagram) {
    if (discoveredPage.instagramAccount) {
      const igHandle = discoveredPage.instagramAccount.username
        ? `@${discoveredPage.instagramAccount.username}`
        : discoveredPage.instagramAccount.id;
      message =
        missingInstagramPermissions.length > 0
          ? `Instagram Profesional ${igHandle} terdeteksi pada Halaman "${discoveredPage.name}", tetapi ${META_MESSAGES.PUBLISH_PERMISSION_MISSING} (${missingInstagramPermissions.join(', ')}). ${META_MESSAGES.REAUTH_REQUIRED}`
          : `Halaman "${discoveredPage.name}" dan akun Instagram Profesional ${igHandle} berhasil diverifikasi dan siap dihubungkan.`;
    } else {
      message = `${META_MESSAGES.INSTAGRAM_NOT_LINKED} Halaman "${discoveredPage.name}" berhasil diverifikasi, tetapi belum tertaut ke akun Instagram Profesional (Business/Creator).`;
    }
  }

  return {
    ok: true,
    metaSessionId: persistedSessionId,
    page: toSafeMetaPageSummary(discoveredPage),
    canConnectFacebook,
    canConnectInstagram,
    instagramLinked: Boolean(discoveredPage.instagramAccount?.id),
    missingFacebookPermissions: [...missingFacebookPermissions],
    missingInstagramPermissions: [...missingInstagramPermissions],
    message,
  };
}

export interface MetaConnectPagesResult {
  ok: true;
  facebookConnectedCount: number;
  instagramConnectedCount: number;
  connectedAccounts: Array<{
    platform: MetaPlatform;
    platformAccountId: string;
    displayName: string;
  }>;
  message: string;
}

/**
 * Persists selected Facebook Page(s) and/or linked Instagram Professional account(s) from
 * a verified server-bound temporary Meta discovery session into authoritative Supabase tables.
 * Enforces permission checks, Page Access Token validation, workspace isolation, and duplicate prevention.
 */
export async function connectMetaPagesFromSession(params: {
  workspaceId: string;
  userId: string;
  platform: MetaPlatform;
  metaSessionId: string;
  pageIds: string[];
  connectFacebook?: boolean;
  connectInstagram?: boolean;
}): Promise<MetaConnectPagesResult> {
  const sessionPayload = await loadMetaDiscoverySession({
    sessionId: params.metaSessionId,
    workspaceId: params.workspaceId,
    userId: params.userId,
  });

  const normalizedIds = Array.from(
    new Set((Array.isArray(params.pageIds) ? params.pageIds : []).map((id) => validateFacebookPageId(id)))
  );
  if (normalizedIds.length === 0) {
    throw new MetaOAuthError({
      message: `${META_MESSAGES.INVALID_PAGE_ID} Pilih minimal satu Halaman Facebook untuk dihubungkan.`,
      code: 'META_NO_PAGES_SELECTED',
      integrationStatus: 'Error',
      httpStatus: 400,
    });
  }

  const doFacebook =
    params.connectFacebook !== undefined ? Boolean(params.connectFacebook) : params.platform === 'facebook';
  const doInstagram =
    params.connectInstagram !== undefined ? Boolean(params.connectInstagram) : params.platform === 'instagram';

  if (!doFacebook && !doInstagram) {
    throw new MetaOAuthError({
      message: 'Pilih minimal satu target akun (Facebook Page atau Instagram Profesional) untuk dihubungkan.',
      code: 'META_NO_TARGET_PLATFORM',
      integrationStatus: 'Error',
      httpStatus: 400,
    });
  }

  const auditFromSession: MetaPermissionAndTokenAudit = {
    tokenChecked: true,
    tokenValid: true,
    tokenType: 'USER',
    tokenAppId: null,
    tokenUserId: null,
    tokenExpiresAtIso: sessionPayload.userTokenExpiresAt,
    granted: sessionPayload.grantedPermissions,
    declined: sessionPayload.declinedPermissions,
    expired: sessionPayload.expiredPermissions,
    missingRequired: [],
    granularScopes: [],
    granularPageTargetIds: sessionPayload.granularPageTargetIds,
    granularIgTargetIds: sessionPayload.granularIgTargetIds,
  };

  if (doFacebook) {
    assertMetaRequiredPermissions({ platform: 'facebook', audit: auditFromSession });
  }
  if (doInstagram) {
    assertMetaRequiredPermissions({ platform: 'instagram', audit: auditFromSession });
  }

  const candidateMap = new Map(sessionPayload.candidatePages.map((p) => [p.id, p]));
  const connectedAccounts: MetaConnectPagesResult['connectedAccounts'] = [];
  let facebookConnectedCount = 0;
  let instagramConnectedCount = 0;

  for (const pageId of normalizedIds) {
    let page = candidateMap.get(pageId);
    // If not already inspected in this session (or missing token/IG data when requested), verify directly on Graph API
    if (!page || !page.accessToken || (doInstagram && !page.instagramAccount)) {
      page = await discoverSingleMetaPageDirect({
        pageId,
        userToken: sessionPayload.longLivedUserToken,
        platform: doInstagram ? 'instagram' : 'facebook',
        workspaceId: params.workspaceId,
        includeInstagramFields: doInstagram || sessionPayload.grantedPermissions.includes('instagram_basic'),
        discoveryMethod: page?.discoveryMethod === 'granular_direct_lookup' ? 'granular_direct_lookup' : 'manual_page_id',
        requirePageAccessToken: true,
        validatePageToken: true,
      });
    }

    if (doFacebook) {
      await persistDiscoveredFacebookPage({
        workspaceId: params.workspaceId,
        page,
        longLivedUserToken: sessionPayload.longLivedUserToken,
        userTokenExpiresAt: sessionPayload.userTokenExpiresAt,
        usedLongLivedExchange: sessionPayload.usedLongLivedExchange,
        grantedPermissions: sessionPayload.grantedPermissions,
        declinedPermissions: sessionPayload.declinedPermissions,
        reconnectAccountId:
          sessionPayload.platform === 'facebook' ? sessionPayload.reconnectAccountId : null,
      });
      facebookConnectedCount += 1;
      connectedAccounts.push({
        platform: 'facebook',
        platformAccountId: page.id,
        displayName: page.name,
      });
    }

    if (doInstagram) {
      await persistDiscoveredInstagramAccount({
        workspaceId: params.workspaceId,
        page,
        longLivedUserToken: sessionPayload.longLivedUserToken,
        userTokenExpiresAt: sessionPayload.userTokenExpiresAt,
        usedLongLivedExchange: sessionPayload.usedLongLivedExchange,
        grantedPermissions: sessionPayload.grantedPermissions,
        declinedPermissions: sessionPayload.declinedPermissions,
        reconnectAccountId:
          sessionPayload.platform === 'instagram' ? sessionPayload.reconnectAccountId : null,
      });
      instagramConnectedCount += 1;
      connectedAccounts.push({
        platform: 'instagram',
        platformAccountId: page.instagramAccount!.id,
        displayName:
          page.instagramAccount!.username ||
          page.instagramAccount!.name ||
          'Instagram Professional',
      });
    }
  }

  const ts = nowIso();
  if (facebookConnectedCount > 0) {
    await recomputeIntegrationSummaryStatus(params.workspaceId, 'facebook', {
      lastTestedAt: ts,
      lastError: null,
      overrideStatus: 'Connected',
    });
  }
  if (instagramConnectedCount > 0) {
    await recomputeIntegrationSummaryStatus(params.workspaceId, 'instagram', {
      lastTestedAt: ts,
      lastError: null,
      overrideStatus: 'Connected',
    });
  }

  // Delete single-use temporary session once target connection is completed
  await deleteMetaDiscoverySession(params.metaSessionId);

  const parts: string[] = [];
  if (facebookConnectedCount > 0) parts.push(`${facebookConnectedCount} akun Facebook Reels`);
  if (instagramConnectedCount > 0) parts.push(`${instagramConnectedCount} akun Instagram Reels`);

  return {
    ok: true,
    facebookConnectedCount,
    instagramConnectedCount,
    connectedAccounts,
    message: `${parts.join(' dan ')} berhasil dihubungkan dan disimpan ke Supabase.`,
  };
}

export async function testIntegrationConnection(
  workspaceId: string,
  platform: PlatformType
): Promise<{ ok: boolean; status: string; message: string }> {
  const ts = nowIso();
  try {
    const trustedOrigin = getTrustedProductionUrl(workspaceId);
    if (!trustedOrigin) {
      return {
        ok: false,
        status: 'Disabled',
        message: 'Integrasi OAuth dinonaktifkan hingga URL Produksi yang valid dikonfigurasi di Pengaturan.',
      };
    }

    // Pull authoritative OAuth state from Supabase before testing
    const synced = await syncAuthoritativeOAuthStateFromSupabase(workspaceId);
    const { clientId, clientSecret, config } = await getAuthoritativeDecryptedIntegrationCredentials(
      workspaceId,
      platform
    );

    if (!config.is_enabled) {
      return {
        ok: false,
        status: 'Disabled',
        message: 'Integrasi sedang dinonaktifkan. Aktifkan terlebih dahulu untuk menguji koneksi.',
      };
    }

    // If connected accounts exist, validate real API access (with proactive & reactive token refresh)
    const platformAccounts = synced.accounts.filter((a) => a.platform === platform);
    if (platformAccounts.length > 0) {
      const results = [];
      for (const acc of platformAccounts) {
        results.push(await validateAccountConnection(acc.id));
      }

      const validResults = results.filter((r) => r.ok);
      const failedResults = results.filter((r) => !r.ok);
      const anyRefreshed = validResults.some((r) => r.refreshed);

      const summary = await recomputeIntegrationSummaryStatus(workspaceId, platform, {
        lastTestedAt: ts,
        lastError: failedResults.length > 0 ? failedResults[0].message : null,
      });

      if (validResults.length === results.length) {
        const names = validResults.map((r) => r.accountName).filter(Boolean).join(', ');
        return {
          ok: true,
          status: summary?.status || 'Connected',
          message: anyRefreshed
            ? `Token ${PLATFORM_GUIDES[platform].label} diperbarui otomatis dan ${validResults.length} akun terverifikasi (${names}).`
            : `Koneksi ${PLATFORM_GUIDES[platform].apiName} terverifikasi aktif untuk ${names || `${validResults.length} akun`}.`,
        };
      }

      if (validResults.length > 0) {
        return {
          ok: true,
          status: summary?.status || 'Connected',
          message: `${validResults.length} akun aktif, namun ${failedResults.length} akun memerlukan tindakan: ${failedResults[0].message}`,
        };
      }

      return {
        ok: false,
        status: failedResults[0]?.status || summary?.status || 'Error',
        message: failedResults[0]?.message || `Koneksi akun ${PLATFORM_GUIDES[platform].label} gagal diverifikasi.`,
      };
    }

    // No connected accounts yet — validate OAuth application credentials where supported
    if (platform === 'facebook' || platform === 'instagram') {
      const appTokenResp = await fetch(
        `https://graph.facebook.com/oauth/access_token?client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`,
        { signal: AbortSignal.timeout(15_000) }
      );
      const appTokenData = (await appTokenResp.json()) as { access_token?: string; error?: { message?: string } };
      if (!appTokenResp.ok || !appTokenData.access_token) {
        throw new Error(
          sanitizeProviderError(appTokenData.error?.message, 'Kredensial App ID / App Secret Meta tidak valid.')
        );
      }
      await recomputeIntegrationSummaryStatus(workspaceId, platform, {
        lastTestedAt: ts,
        lastError: null,
        overrideStatus: 'Configured',
      });
      return {
        ok: true,
        status: 'Configured',
        message: 'App ID & App Secret Meta valid. Klik "Hubungkan Akun" untuk mengotorisasi akun via OAuth.',
      };
    }

    if (clientId.length < 8 || clientSecret.length < 8) {
      throw new Error('Panjang Client ID atau Client Secret tampak tidak valid.');
    }

    await recomputeIntegrationSummaryStatus(workspaceId, platform, {
      lastTestedAt: ts,
      lastError: null,
      overrideStatus: 'Configured',
    });
    return {
      ok: true,
      status: 'Configured',
      message:
        'Format kredensial tersimpan valid. Klik "Hubungkan Akun" untuk memverifikasi OAuth 2.0 langsung dengan penyedia.',
    };
  } catch (err) {
    const message = sanitizeProviderError(err, 'Pengujian koneksi gagal.');
    await recomputeIntegrationSummaryStatus(workspaceId, platform, {
      lastTestedAt: ts,
      lastError: message,
      overrideStatus: 'Error',
    }).catch(() => undefined);
    return { ok: false, status: 'Error', message };
  }
}
