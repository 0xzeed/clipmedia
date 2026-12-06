import crypto from 'node:crypto';
import { db, getTrustedProductionUrl, newId, nowIso } from './db.ts';
import type { PlatformType } from './db.ts';
import { decryptSecret, encryptSecret, generatePkcePair } from './crypto.ts';
import { normalizeTrustedProductionUrl } from './config.ts';
import {
  consumeOAuthStateRemote,
  deleteRemoteRecordSafe,
  persistOAuthStateRemote,
  scheduleBackgroundSync,
} from './sync.ts';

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
    requiredScopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
    approvalNote:
      'Memerlukan Halaman Facebook (Page) yang dikelola pengguna serta lolos Meta App Review untuk pengguna non-developer.',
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
    requiredScopes: ['instagram_basic', 'instagram_content_publish', 'pages_show_list'],
    approvalNote:
      'Akun Instagram wajib bertipe Business atau Creator dan tertaut ke Facebook Page. Memerlukan Meta App Review untuk akses publik.',
    setupSteps: [
      'Pastikan akun Instagram adalah akun Profesional (Business/Creator) yang tertaut ke Facebook Page.',
      'Aktifkan Instagram Graph API di Meta for Developers.',
      'Daftarkan Valid OAuth Redirect URI dari ClipMedia.',
      'Masukkan App ID dan App Secret di bawah.',
    ],
  },
};

export interface IntegrationConfigRow {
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

  const { clientId, config } = getDecryptedIntegrationCredentials(params.workspaceId, params.platform);
  if (!config.is_enabled) {
    throw new Error(`Integrasi ${PLATFORM_GUIDES[params.platform].label} sedang dinonaktifkan.`);
  }

  const state = crypto.randomBytes(24).toString('hex');
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const redirectUri = `${trustedOrigin}/api/oauth/callback/${params.platform}`;
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  db.prepare(
    `INSERT INTO oauth_states (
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
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: guide.requiredScopes.join(','),
      state,
    });
    authUrl = `https://www.facebook.com/v21.0/dialog/oauth?${q.toString()}`;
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
    return {
      ok: false,
      message: params.errorDescription || `Otorisasi ditolak oleh penyedia (${params.error}).`,
    };
  }
  if (!params.code || !params.state) {
    return { ok: false, message: 'Parameter code atau state OAuth tidak lengkap.' };
  }

  let stateRow = db
    .prepare(`SELECT * FROM oauth_states WHERE state = ? AND platform = ?`)
    .get(params.state, params.platform) as unknown as OAuthStateRow | undefined;

  if (stateRow) {
    // Single-use state deletion in both local SQLite and Supabase
    db.prepare(`DELETE FROM oauth_states WHERE state = ?`).run(params.state);
    await deleteRemoteRecordSafe('oauth_states', 'state', params.state);
  } else {
    const remoteState = await consumeOAuthStateRemote(params.state, params.platform);
    if (remoteState) {
      stateRow = {
        state: remoteState.state,
        workspace_id: remoteState.workspace_id,
        platform: remoteState.platform as PlatformType,
        code_verifier: remoteState.code_verifier,
        redirect_uri: remoteState.redirect_uri,
        reconnect_account_id: remoteState.reconnect_account_id,
        expires_at: remoteState.expires_at,
      };
    }
  }

  if (!stateRow) {
    return { ok: false, message: 'State OAuth tidak valid atau sudah digunakan.' };
  }

  if (new Date(stateRow.expires_at).getTime() < Date.now()) {
    return { ok: false, message: 'Sesi otorisasi OAuth telah kedaluwarsa. Silakan coba lagi.' };
  }

  try {
    const { clientId, clientSecret } = getDecryptedIntegrationCredentials(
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
      });
      const tokenData = (await tokenResp.json()) as Record<string, unknown>;
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(String(tokenData.error_description || tokenData.error || 'Gagal menukar token Google.'));
      }
      const accessToken = String(tokenData.access_token);
      const refreshToken = tokenData.refresh_token ? String(tokenData.refresh_token) : null;
      const expiresIn = Number(tokenData.expires_in || 3600);
      const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

      const chResp = await fetch(
        'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const chData = (await chResp.json()) as {
        items?: Array<{
          id: string;
          snippet?: { title?: string; customUrl?: string; thumbnails?: { default?: { url?: string } } };
        }>;
        error?: { message?: string };
      };
      if (!chResp.ok) {
        throw new Error(chData.error?.message || 'Gagal mengambil profil channel YouTube.');
      }
      const items = chData.items || [];
      if (!items.length) {
        throw new Error('Tidak ada channel YouTube pada akun Google ini.');
      }

      for (const ch of items) {
        upsertConnectedAccount({
          workspaceId: stateRow.workspace_id,
          platform: 'youtube',
          platformAccountId: ch.id,
          username: ch.snippet?.customUrl || ch.id,
          displayName: ch.snippet?.title || 'YouTube Channel',
          profilePictureUrl: ch.snippet?.thumbnails?.default?.url || null,
          accessToken,
          refreshToken,
          scope: String(tokenData.scope || ''),
          expiresAt,
          metadata: { channelId: ch.id },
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
      });
      const tokenData = (await tokenResp.json()) as Record<string, unknown>;
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(String(tokenData.error_description || tokenData.message || 'Gagal menukar token TikTok.'));
      }
      const accessToken = String(tokenData.access_token);
      const refreshToken = tokenData.refresh_token ? String(tokenData.refresh_token) : null;
      const expiresAt = new Date(Date.now() + Number(tokenData.expires_in || 86400) * 1000).toISOString();

      const userResp = await fetch(
        'https://open.tiktokapis.com/v2/user/info/?fields=open_id,union_id,avatar_url,display_name,username',
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const userData = (await userResp.json()) as {
        data?: { user?: { open_id?: string; display_name?: string; username?: string; avatar_url?: string } };
        error?: { message?: string };
      };
      const user = userData.data?.user;
      if (!user?.open_id) {
        throw new Error(userData.error?.message || 'Gagal mengambil profil pengguna TikTok.');
      }

      upsertConnectedAccount({
        workspaceId: stateRow.workspace_id,
        platform: 'tiktok',
        platformAccountId: user.open_id,
        username: user.username || user.open_id,
        displayName: user.display_name || user.username || 'Akun TikTok',
        profilePictureUrl: user.avatar_url || null,
        accessToken,
        refreshToken,
        scope: String(tokenData.scope || ''),
        expiresAt,
        metadata: { openId: user.open_id },
      });
      connectedAccounts = 1;
    } else {
      // Facebook & Instagram via Meta Graph API
      const tokenUrl = new URL('https://graph.facebook.com/v21.0/oauth/access_token');
      tokenUrl.searchParams.set('client_id', clientId);
      tokenUrl.searchParams.set('client_secret', clientSecret);
      tokenUrl.searchParams.set('redirect_uri', stateRow.redirect_uri);
      tokenUrl.searchParams.set('code', params.code);

      const tokenResp = await fetch(tokenUrl.toString());
      const tokenData = (await tokenResp.json()) as {
        access_token?: string;
        expires_in?: number;
        error?: { message?: string };
      };
      if (!tokenResp.ok || !tokenData.access_token) {
        throw new Error(tokenData.error?.message || 'Gagal menukar token Meta Graph API.');
      }

      // Exchange for long-lived user token
      const llUrl = new URL('https://graph.facebook.com/v21.0/oauth/access_token');
      llUrl.searchParams.set('grant_type', 'fb_exchange_token');
      llUrl.searchParams.set('client_id', clientId);
      llUrl.searchParams.set('client_secret', clientSecret);
      llUrl.searchParams.set('fb_exchange_token', tokenData.access_token);
      const llResp = await fetch(llUrl.toString());
      const llData = (await llResp.json()) as { access_token?: string; expires_in?: number };
      const userToken = llData.access_token || tokenData.access_token;
      const expiresIn = llData.expires_in || tokenData.expires_in || 5184000;
      const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

      const pagesResp = await fetch(
        `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,access_token,picture{url},instagram_business_account{id,username,name,profile_picture_url}&access_token=${encodeURIComponent(userToken)}`
      );
      const pagesData = (await pagesResp.json()) as {
        data?: Array<{
          id: string;
          name: string;
          access_token: string;
          picture?: { data?: { url?: string } };
          instagram_business_account?: {
            id: string;
            username?: string;
            name?: string;
            profile_picture_url?: string;
          };
        }>;
        error?: { message?: string };
      };
      if (!pagesResp.ok) {
        throw new Error(pagesData.error?.message || 'Gagal mengambil daftar Facebook Page.');
      }

      const pages = pagesData.data || [];
      if (params.platform === 'facebook') {
        if (!pages.length) {
          throw new Error('Tidak ditemukan Facebook Page yang dikelola akun ini.');
        }
        for (const page of pages) {
          upsertConnectedAccount({
            workspaceId: stateRow.workspace_id,
            platform: 'facebook',
            platformAccountId: page.id,
            username: page.name,
            displayName: page.name,
            profilePictureUrl: page.picture?.data?.url || null,
            accessToken: page.access_token || userToken,
            refreshToken: null,
            scope: PLATFORM_GUIDES.facebook.requiredScopes.join(','),
            expiresAt,
            metadata: { pageId: page.id },
          });
          connectedAccounts++;
        }
      } else {
        const igPages = pages.filter((p) => Boolean(p.instagram_business_account?.id));
        if (!igPages.length) {
          throw new Error(
            'Tidak ditemukan akun Instagram Business/Creator yang tertaut ke Facebook Page.'
          );
        }
        for (const page of igPages) {
          const ig = page.instagram_business_account!;
          upsertConnectedAccount({
            workspaceId: stateRow.workspace_id,
            platform: 'instagram',
            platformAccountId: ig.id,
            username: ig.username || ig.id,
            displayName: ig.name || ig.username || 'Instagram Business',
            profilePictureUrl: ig.profile_picture_url || null,
            accessToken: page.access_token || userToken,
            refreshToken: null,
            scope: PLATFORM_GUIDES.instagram.requiredScopes.join(','),
            expiresAt,
            metadata: { igUserId: ig.id, linkedPageId: page.id },
          });
          connectedAccounts++;
        }
      }
    }

    db.prepare(
      `UPDATE integration_configs
       SET status = 'Connected', last_error = NULL, last_tested_at = ?, updated_at = ?
       WHERE workspace_id = ? AND platform = ?`
    ).run(ts, ts, stateRow.workspace_id, params.platform);
    scheduleBackgroundSync(stateRow.workspace_id);

    return {
      ok: true,
      message: `${connectedAccounts} akun ${PLATFORM_GUIDES[params.platform].label} berhasil dihubungkan.`,
      accountCount: connectedAccounts,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Pertukaran token OAuth gagal.';
    db.prepare(
      `UPDATE integration_configs SET status = 'Error', last_error = ?, updated_at = ? WHERE workspace_id = ? AND platform = ?`
    ).run(message, nowIso(), stateRow.workspace_id, params.platform);
    scheduleBackgroundSync(stateRow.workspace_id);
    return { ok: false, message };
  }
}

function upsertConnectedAccount(input: {
  workspaceId: string;
  platform: PlatformType;
  platformAccountId: string;
  username: string;
  displayName: string;
  profilePictureUrl: string | null;
  accessToken: string;
  refreshToken: string | null;
  scope: string;
  expiresAt: string;
  metadata: Record<string, unknown>;
}): void {
  const ts = nowIso();
  const existing = db
    .prepare(
      `SELECT id FROM social_accounts WHERE workspace_id = ? AND platform = ? AND platform_account_id = ?`
    )
    .get(input.workspaceId, input.platform, input.platformAccountId) as { id: string } | undefined;

  const accountId = existing?.id || newId();
  if (existing) {
    db.prepare(
      `UPDATE social_accounts
       SET username = ?, display_name = ?, profile_picture_url = ?, connection_status = 'Connected',
           token_expires_at = ?, last_synced_at = ?, last_error = NULL, metadata_json = ?, updated_at = ?
       WHERE id = ?`
    ).run(
      input.username,
      input.displayName,
      input.profilePictureUrl,
      input.expiresAt,
      ts,
      JSON.stringify(input.metadata),
      ts,
      accountId
    );
  } else {
    db.prepare(
      `INSERT INTO social_accounts (
        id, workspace_id, platform, platform_account_id, username, display_name,
        profile_picture_url, connection_status, is_default, token_expires_at,
        last_synced_at, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'Connected', 0, ?, ?, ?, ?, ?)`
    ).run(
      accountId,
      input.workspaceId,
      input.platform,
      input.platformAccountId,
      input.username,
      input.displayName,
      input.profilePictureUrl,
      input.expiresAt,
      ts,
      JSON.stringify(input.metadata),
      ts,
      ts
    );
  }

  const accessEnc = encryptSecret(input.accessToken);
  const refreshEnc = input.refreshToken ? encryptSecret(input.refreshToken) : null;
  const existingCred = db
    .prepare(`SELECT id FROM oauth_credentials WHERE social_account_id = ?`)
    .get(accountId) as { id: string } | undefined;

  if (existingCred) {
    db.prepare(
      `UPDATE oauth_credentials
       SET access_token_encrypted = ?,
           refresh_token_encrypted = COALESCE(?, refresh_token_encrypted),
           scope = ?,
           expires_at = ?,
           rotated_at = ?,
           updated_at = ?
       WHERE social_account_id = ?`
    ).run(accessEnc, refreshEnc, input.scope, input.expiresAt, ts, ts, accountId);
  } else {
    db.prepare(
      `INSERT INTO oauth_credentials (
        id, workspace_id, social_account_id, access_token_encrypted, refresh_token_encrypted,
        token_type, scope, expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'Bearer', ?, ?, ?, ?)`
    ).run(newId(), input.workspaceId, accountId, accessEnc, refreshEnc, input.scope, input.expiresAt, ts, ts);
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

    const { clientId, clientSecret, config } = getDecryptedIntegrationCredentials(workspaceId, platform);
    if (!config.is_enabled) {
      return {
        ok: false,
        status: 'Disabled',
        message: 'Integrasi sedang dinonaktifkan. Aktifkan terlebih dahulu untuk menguji koneksi.',
      };
    }

    // Check if there are connected social accounts for this platform to test real token validity
    const accounts = db
      .prepare(`SELECT * FROM social_accounts WHERE workspace_id = ? AND platform = ?`)
      .all(workspaceId, platform) as Array<{ id: string; display_name: string }>;

    if (accounts.length > 0) {
      const cred = db
        .prepare(`SELECT access_token_encrypted FROM oauth_credentials WHERE social_account_id = ?`)
        .get(accounts[0].id) as { access_token_encrypted: string } | undefined;

      if (cred) {
        const accessToken = decryptSecret(cred.access_token_encrypted);
        if (platform === 'youtube') {
          const r = await fetch(
            'https://www.googleapis.com/youtube/v3/channels?part=id&mine=true',
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          if (!r.ok) {
            const body = await r.text();
            throw new Error(`YouTube API merespons ${r.status}: ${body.slice(0, 160)}`);
          }
          db.prepare(
            `UPDATE integration_configs SET status = 'Connected', last_tested_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`
          ).run(ts, ts, config.id);
          return {
            ok: true,
            status: 'Connected',
            message: `Koneksi YouTube Data API v3 terverifikasi untuk ${accounts[0].display_name}.`,
          };
        }

        if (platform === 'tiktok') {
          const r = await fetch(
            'https://open.tiktokapis.com/v2/user/info/?fields=open_id',
            { headers: { Authorization: `Bearer ${accessToken}` } }
          );
          if (!r.ok) {
            const body = await r.text();
            throw new Error(`TikTok API merespons ${r.status}: ${body.slice(0, 160)}`);
          }
          db.prepare(
            `UPDATE integration_configs SET status = 'Connected', last_tested_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`
          ).run(ts, ts, config.id);
          return {
            ok: true,
            status: 'Connected',
            message: `Koneksi TikTok Content Posting API terverifikasi untuk ${accounts[0].display_name}.`,
          };
        }

        const r = await fetch(
          `https://graph.facebook.com/v21.0/me?access_token=${encodeURIComponent(accessToken)}`
        );
        if (!r.ok) {
          const body = await r.text();
          throw new Error(`Meta Graph API merespons ${r.status}: ${body.slice(0, 160)}`);
        }
        db.prepare(
          `UPDATE integration_configs SET status = 'Connected', last_tested_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`
        ).run(ts, ts, config.id);
        return {
          ok: true,
          status: 'Connected',
          message: `Koneksi Meta Graph API terverifikasi untuk ${accounts[0].display_name}.`,
        };
      }
    }

    // No connected account yet — validate credentials against provider endpoint where supported
    if (platform === 'facebook' || platform === 'instagram') {
      const appTokenResp = await fetch(
        `https://graph.facebook.com/oauth/access_token?client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`
      );
      const appTokenData = (await appTokenResp.json()) as { access_token?: string; error?: { message?: string } };
      if (!appTokenResp.ok || !appTokenData.access_token) {
        throw new Error(appTokenData.error?.message || 'Kredensial App ID / App Secret Meta tidak valid.');
      }
      db.prepare(
        `UPDATE integration_configs SET status = 'Authorization Required', last_tested_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`
      ).run(ts, ts, config.id);
      return {
        ok: true,
        status: 'Authorization Required',
        message: 'App ID & App Secret Meta valid. Silakan hubungkan akun melalui tombol Hubungkan Akun.',
      };
    }

    // For YouTube & TikTok, client credentials are verified during interactive OAuth; validate format cleanly
    if (clientId.length < 8 || clientSecret.length < 8) {
      throw new Error('Panjang Client ID atau Client Secret tampak tidak valid.');
    }

    db.prepare(
      `UPDATE integration_configs SET status = 'Authorization Required', last_tested_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`
    ).run(ts, ts, config.id);
    return {
      ok: true,
      status: 'Authorization Required',
      message:
        'Format kredensial tersimpan valid. Klik Hubungkan Akun untuk memverifikasi OAuth 2.0 langsung dengan penyedia.',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Pengujian koneksi gagal.';
    db.prepare(
      `UPDATE integration_configs SET status = 'Error', last_tested_at = ?, last_error = ?, updated_at = ? WHERE workspace_id = ? AND platform = ?`
    ).run(ts, message, ts, workspaceId, platform);
    return { ok: false, status: 'Error', message };
  }
}
