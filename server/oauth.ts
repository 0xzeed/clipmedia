import crypto from 'node:crypto';
import { db, getTrustedProductionUrl, nowIso } from './db.ts';
import type { PlatformType } from './db.ts';
import { decryptSecret, generatePkcePair } from './crypto.ts';
import { normalizeTrustedProductionUrl } from './config.ts';
import {
  consumeOAuthStateRemote,
  deleteRemoteRecordSafe,
  persistOAuthStateRemote,
} from './sync.ts';
import {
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
  buildEmptyMetaPagesError,
  buildMetaAuthorizationUrl,
  discoverLinkedInstagramAccounts,
  discoverMetaManagedPages,
  exchangeMetaAuthorizationCode,
  inspectMetaUserTokenAndPermissions,
  logMetaDiagnostic,
  META_FACEBOOK_SCOPES,
  META_INSTAGRAM_SCOPES,
  MetaOAuthError,
} from './metaOAuth.ts';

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
    requiredScopes: ['user.info.basic', 'video.publish', 'video.upload'],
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
  const redirectUri = `${trustedOrigin}/api/oauth/callback/${params.platform}`;
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  // Persist strictly to Supabase FIRST (when configured) so cross-instance serverless callbacks always find the state
  await persistOAuthStateRemote({
    state,
    workspace_id: params.workspaceId,
    platform: params.platform,
    code_verifier: codeVerifier,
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
    codeVerifier,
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
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`;
  } else if (params.platform === 'tiktok') {
    const q = new URLSearchParams({
      client_key: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: guide.requiredScopes.join(','),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });
    authUrl = `https://www.tiktok.com/v2/auth/authorize/?${q.toString()}`;
  } else {
    // Facebook Reels & Instagram Reels via Meta Graph API (Facebook Login for Business)
    // Always pass auth_type=rerequest & return_scopes=true so revoked Business Integration
    // permissions or Page/Instagram granular asset selections are re-prompted cleanly.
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

export async function exchangeOAuthCallback(params: {
  platform: PlatformType;
  code?: string;
  state?: string;
  error?: string;
  errorDescription?: string;
}): Promise<{ ok: boolean; message: string; accountCount?: number }> {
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
      const tokenResp = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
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
      const tokenData = (await tokenResp.json()) as Record<string, unknown>;
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(
          sanitizeProviderError(
            tokenData.error_description || tokenData.message,
            'Gagal menukar token TikTok.'
          )
        );
      }
      const accessToken = String(tokenData.access_token);
      const refreshToken = typeof tokenData.refresh_token === 'string' && tokenData.refresh_token
        ? tokenData.refresh_token
        : null;
      const expiresIn = Number(tokenData.expires_in || 86400);
      const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
      const refreshExpiresIn = Number(tokenData.refresh_expires_in || 0);
      const refreshExpiresAt =
        refreshExpiresIn > 0 ? new Date(Date.now() + refreshExpiresIn * 1000).toISOString() : null;
      const grantedScope = String(tokenData.scope || PLATFORM_GUIDES.tiktok.requiredScopes.join(','));

      const userResp = await fetch(
        'https://open.tiktokapis.com/v2/user/info/?fields=open_id,union_id,avatar_url,display_name,username',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(15_000),
        }
      );
      const userData = (await userResp.json()) as {
        data?: { user?: { open_id?: string; display_name?: string; username?: string; avatar_url?: string } };
        error?: { code?: string; message?: string };
      };
      const user = userData.data?.user;
      if (!userResp.ok || !user?.open_id) {
        throw new Error(
          sanitizeProviderError(userData.error?.message, 'Gagal mengambil profil pengguna TikTok.')
        );
      }

      await persistConnectedAccountAuthoritative({
        workspaceId: stateRow.workspace_id,
        platform: 'tiktok',
        platformAccountId: user.open_id,
        username: user.username || user.open_id,
        displayName: user.display_name || user.username || 'Akun TikTok',
        profilePictureUrl: user.avatar_url || null,
        accessToken,
        refreshToken,
        scope: grantedScope,
        expiresAt,
        refreshExpiresAt,
        metadata: {
          openId: user.open_id,
          authFlow: 'tiktok_v2',
          refreshExpiresAt,
        },
        reconnectAccountId: stateRow.reconnect_account_id,
      });
      connectedAccounts = 1;
    } else {
      // Facebook Reels & Instagram Reels via Meta Graph API (Facebook Login for Business)
      const metaPlatform = params.platform;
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
      // BEFORE attempting /me/accounts so missing permissions or revoked assets are reported accurately.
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

      // Step 2: Paginated Facebook Page discovery (/me/accounts?limit=100 + paging.next + granular fallback).
      // Only request instagram_business_account / connected_instagram_account on Instagram OAuth
      // (or when instagram_basic is explicitly granted) so Facebook OAuth never fails on IG fields.
      const includeInstagramFields =
        metaPlatform === 'instagram' || audit.granted.includes('instagram_basic');
      const { pages } = await discoverMetaManagedPages({
        platform: metaPlatform,
        workspaceId: stateRow.workspace_id,
        userToken: longLivedUserToken,
        includeInstagramFields,
        granularPageTargetIds: audit.granularPageTargetIds,
      });

      if (!pages.length) {
        throw buildEmptyMetaPagesError({
          platform: metaPlatform,
          audit,
        });
      }

      if (metaPlatform === 'facebook') {
        const publishablePages = pages.filter((p) => Boolean(p.accessToken));
        if (!publishablePages.length) {
          throw new MetaOAuthError({
            message: `Ditemukan ${pages.length} Facebook Page, tetapi Meta tidak mengembalikan Page Access Token. Pastikan akun Facebook Anda memiliki peran Admin / Full Control (CREATE_CONTENT / MANAGE) pada Page tersebut serta menyetujui izin pages_manage_posts dan pages_read_engagement.`,
            code: 'FACEBOOK_PAGE_TOKEN_MISSING',
            integrationStatus: 'Insufficient Permissions',
            accountStatus: 'Insufficient Permissions',
            httpStatus: 403,
          });
        }

        const scopeStr =
          audit.granted.length > 0
            ? audit.granted.join(',')
            : META_FACEBOOK_SCOPES.join(',');

        for (const page of publishablePages) {
          await persistConnectedAccountAuthoritative({
            workspaceId: stateRow.workspace_id,
            platform: 'facebook',
            platformAccountId: page.id,
            username: page.name,
            displayName: page.name,
            profilePictureUrl: page.profilePictureUrl,
            // Store genuine Page Access Token in access_token_encrypted AND encrypted long-lived User token in refresh_token_encrypted
            accessToken: page.accessToken!,
            refreshToken: longLivedUserToken,
            scope: scopeStr,
            expiresAt: userTokenExpiresAt,
            refreshExpiresAt: userTokenExpiresAt,
            metadata: {
              pageId: page.id,
              pageName: page.name,
              pageTasks: page.tasks,
              tokenKind: 'page_access_token',
              authFlow: 'meta_graph_business',
              usedLongLivedExchange,
              userTokenExpiresAt,
              grantedPermissions: audit.granted,
              declinedPermissions: audit.declined,
            },
            reconnectAccountId: stateRow.reconnect_account_id,
          });
          connectedAccounts++;
        }
      } else {
        // Instagram Reels: discover linked Instagram Professional (Business/Creator) accounts
        // across authorized Pages (inline + connected_instagram_account + direct Page-token fallback)
        const linkedAccounts = await discoverLinkedInstagramAccounts({
          workspaceId: stateRow.workspace_id,
          pages,
          audit,
        });

        const publishableIg = linkedAccounts.filter((item) => Boolean(item.page.accessToken));
        if (!publishableIg.length) {
          throw new MetaOAuthError({
            message: `Ditemukan ${linkedAccounts.length} akun Instagram Profesional, tetapi Facebook Page tertaut tidak mengembalikan Page Access Token. Pastikan Anda memiliki akses Admin / Full Control pada Facebook Page tertaut dan hubungkan ulang.`,
            code: 'INSTAGRAM_PAGE_TOKEN_MISSING',
            integrationStatus: 'Insufficient Permissions',
            accountStatus: 'Insufficient Permissions',
            httpStatus: 403,
          });
        }

        const scopeStr =
          audit.granted.length > 0
            ? audit.granted.join(',')
            : META_INSTAGRAM_SCOPES.join(',');

        for (const { page, instagram } of publishableIg) {
          await persistConnectedAccountAuthoritative({
            workspaceId: stateRow.workspace_id,
            platform: 'instagram',
            platformAccountId: instagram.id,
            username: instagram.username || instagram.id,
            displayName: instagram.name || instagram.username || 'Instagram Professional',
            profilePictureUrl: instagram.profilePictureUrl,
            accessToken: page.accessToken!,
            refreshToken: longLivedUserToken,
            scope: scopeStr,
            expiresAt: userTokenExpiresAt,
            refreshExpiresAt: userTokenExpiresAt,
            metadata: {
              igUserId: instagram.id,
              linkedPageId: page.id,
              linkedPageName: page.name,
              discoverySource: instagram.source,
              tokenKind: 'page_access_token',
              authFlow: 'meta_instagram_graph',
              usedLongLivedExchange,
              userTokenExpiresAt,
              grantedPermissions: audit.granted,
              declinedPermissions: audit.declined,
            },
            reconnectAccountId: stateRow.reconnect_account_id,
          });
          connectedAccounts++;
        }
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
