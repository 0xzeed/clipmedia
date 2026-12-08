import { sanitizeProviderError } from './tokenManager.ts';

export const TIKTOK_OAUTH_TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
export const TIKTOK_USER_INFO_URL = 'https://open.tiktokapis.com/v2/user/info/';
export const TIKTOK_DIRECT_PUBLISH_INIT_URL = 'https://open.tiktokapis.com/v2/post/publish/video/init/';
export const TIKTOK_INBOX_UPLOAD_INIT_URL = 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/';
export const TIKTOK_PUBLISH_STATUS_URL = 'https://open.tiktokapis.com/v2/post/publish/status/fetch/';

export const TIKTOK_BASIC_USER_INFO_FIELDS = [
  'open_id',
  'union_id',
  'avatar_url',
  'display_name',
] as const;

export const TIKTOK_REQUESTED_SCOPES = [
  'user.info.basic',
  'video.publish',
  'video.upload',
] as const;

export interface TikTokCapabilities {
  canConnectAccount: boolean;
  canReadBasicProfile: boolean;
  canReadExtendedProfile: boolean;
  canReadStats: boolean;
  canUploadToTikTok: boolean;
  canDirectPublish: boolean;
}

export interface TikTokScopeAudit {
  grantedScopes: string[];
  rawScopeString: string;
  capabilities: TikTokCapabilities;
  missingRecommendedScopes: string[];
}

export interface TikTokUserProfile {
  openId: string;
  unionId: string | null;
  displayName: string;
  username: string | null;
  avatarUrl: string | null;
  profileFetched: boolean;
  profileWarning: string | null;
}

/**
 * Parses TikTok's returned `scope` string (supports both comma-separated and space-separated formats).
 * Never fabricates scopes that TikTok did not return.
 */
export function parseTikTokScopes(rawScope: unknown): string[] {
  if (Array.isArray(rawScope)) {
    return Array.from(
      new Set(
        rawScope
          .map((item) => (typeof item === 'string' ? item.trim() : ''))
          .filter(Boolean)
      )
    );
  }
  if (typeof rawScope !== 'string' || !rawScope.trim()) {
    return [];
  }
  return Array.from(
    new Set(
      rawScope
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

/**
 * Evaluates separate TikTok capabilities from the actual granted scopes returned during OAuth / token refresh:
 * - Account connection & basic profile (`user.info.basic`)
 * - Extended profile (`user.info.profile` — required for `username`, `bio_description`, `profile_deep_link`, `is_verified`)
 * - Stats (`user.info.stats` — required for follower/likes/video counts)
 * - Upload-to-TikTok / Draft Inbox (`video.upload`)
 * - Direct Publishing (`video.publish`)
 */
export function evaluateTikTokScopeCapabilities(rawScope: unknown): TikTokScopeAudit {
  const grantedScopes = parseTikTokScopes(rawScope);
  const scopeSet = new Set(grantedScopes);

  const capabilities: TikTokCapabilities = {
    canConnectAccount: true,
    canReadBasicProfile: scopeSet.has('user.info.basic'),
    canReadExtendedProfile: scopeSet.has('user.info.profile'),
    canReadStats: scopeSet.has('user.info.stats'),
    canUploadToTikTok: scopeSet.has('video.upload'),
    canDirectPublish: scopeSet.has('video.publish'),
  };

  const missingRecommendedScopes = TIKTOK_REQUESTED_SCOPES.filter((s) => !scopeSet.has(s));

  return {
    grantedScopes,
    rawScopeString: grantedScopes.join(','),
    capabilities,
    missingRecommendedScopes,
  };
}

/**
 * Builds the exact allowed `fields` query parameter for `GET /v2/user/info/`.
 * Strictly uses `open_id,union_id,avatar_url,display_name` for basic profile discovery.
 * Never requests `username`, `bio_description`, `profile_deep_link`, `is_verified`, or statistics
 * unless their corresponding scope (`user.info.profile` / `user.info.stats`) was actually granted.
 */
export function buildTikTokUserInfoFields(grantedScopes: readonly string[]): string[] {
  const fields: string[] = [...TIKTOK_BASIC_USER_INFO_FIELDS];
  if (grantedScopes.includes('user.info.profile')) {
    fields.push('username');
  }
  return fields;
}

export function inferTikTokCredentialMode(clientKey: string): 'sandbox' | 'production' {
  return clientKey.trim().toLowerCase().startsWith('sb') ? 'sandbox' : 'production';
}

export function formatTikTokEndpointError(params: {
  endpoint: string;
  httpStatus?: number;
  errorCode?: string | null;
  providerMessage?: string | null;
  expectedScopes?: readonly string[];
  grantedScopes?: readonly string[];
}): string {
  const code = (params.errorCode || '').trim().toLowerCase();
  const providerMsg = sanitizeProviderError(params.providerMessage || '', '');
  const expected = params.expectedScopes?.filter(Boolean) || [];
  const granted = params.grantedScopes?.filter(Boolean) || [];
  const missing =
    expected.length > 0 && granted.length > 0
      ? expected.filter((s) => !granted.includes(s))
      : expected;

  if (
    code === 'scope_not_authorized' ||
    code === 'permission_denied' ||
    /scope_not_authorized|did not authorize the scope|missing.*scope/i.test(providerMsg)
  ) {
    const scopeHint =
      missing.length > 0
        ? `Scope yang dibutuhkan belum diberikan: ${missing.join(', ')}.`
        : 'Scope yang dibutuhkan untuk endpoint ini belum disetujui pada aplikasi TikTok.';
    return `Endpoint TikTok ${params.endpoint} ditolak (${code || `HTTP ${params.httpStatus || 401}`}): ${scopeHint}${
      providerMsg ? ` Detail TikTok: ${providerMsg}` : ''
    }`;
  }

  if (
    code === 'access_token_invalid' ||
    code === 'token_expired' ||
    params.httpStatus === 401
  ) {
    return `Endpoint TikTok ${params.endpoint} gagal autentikasi (${code || `HTTP ${params.httpStatus || 401}`}): Token akses TikTok kedaluwarsa atau tidak valid.${
      providerMsg ? ` Detail TikTok: ${providerMsg}` : ''
    }`;
  }

  return `Permintaan ke endpoint TikTok ${params.endpoint} gagal (${
    code || `HTTP ${params.httpStatus || 400}`
  }): ${providerMsg || 'Respons tidak valid dari TikTok API.'}`;
}

export function buildTikTokCapabilitySummaryIndonesian(audit: TikTokScopeAudit): string {
  const parts: string[] = [];
  if (audit.capabilities.canDirectPublish) {
    parts.push('Publikasi langsung (video.publish)');
  }
  if (audit.capabilities.canUploadToTikTok) {
    parts.push('Unggah ke draf/inbox TikTok (video.upload)');
  }
  if (parts.length === 0) {
    return 'Akun terhubung (profil dasar saja; izin video.publish dan video.upload belum diberikan).';
  }
  return `Kemampuan aktif: ${parts.join(' & ')}.`;
}

function safeParseJson(raw: string): Record<string, unknown> {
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

/**
 * Fetches basic TikTok user profile via `GET https://open.tiktokapis.com/v2/user/info/`
 * requesting ONLY fields authorized by granted scopes (`open_id,union_id,avatar_url,display_name`
 * for `user.info.basic`, and `username` ONLY if `user.info.profile` is explicitly granted).
 *
 * If an optional extended field fails or `user.info.basic` was not granted while `fallbackOpenId`
 * was returned by `/v2/oauth/token/`, this degrades gracefully instead of failing account connection.
 */
export async function fetchTikTokBasicProfile(params: {
  accessToken: string;
  grantedScopes: readonly string[];
  fallbackOpenId?: string | null;
  fallbackDisplayName?: string | null;
  requireUserInfoSuccess?: boolean;
}): Promise<{
  ok: true;
  profile: TikTokUserProfile;
} | {
  ok: false;
  httpStatus: number;
  errorCode: string;
  rawBody: string;
  parsedBody: Record<string, unknown>;
  message: string;
}> {
  const fallbackOpenId = params.fallbackOpenId?.trim() || null;
  const hasBasicScope =
    params.grantedScopes.length === 0 || params.grantedScopes.includes('user.info.basic');

  // If user.info.basic was explicitly NOT granted by the user, do not fail connection if open_id is already known
  if (!hasBasicScope && fallbackOpenId && !params.requireUserInfoSuccess) {
    return {
      ok: true,
      profile: {
        openId: fallbackOpenId,
        unionId: null,
        displayName: params.fallbackDisplayName?.trim() || `Akun TikTok (${fallbackOpenId.slice(0, 8)})`,
        username: null,
        avatarUrl: null,
        profileFetched: false,
        profileWarning:
          'Scope user.info.basic tidak diberikan; akun tetap dihubungkan menggunakan open_id dari token OAuth.',
      },
    };
  }

  const attemptFieldSets: string[][] = [];
  const primaryFields = buildTikTokUserInfoFields(params.grantedScopes);
  attemptFieldSets.push(primaryFields);
  // If extended profile field (`username`) was included, allow automatic fallback to strictly basic fields
  if (primaryFields.includes('username')) {
    attemptFieldSets.push([...TIKTOK_BASIC_USER_INFO_FIELDS]);
  }
  // Minimal basic fallback in case union_id or avatar_url is restricted
  attemptFieldSets.push(['open_id', 'display_name']);

  let lastFailure: {
    httpStatus: number;
    errorCode: string;
    rawBody: string;
    parsedBody: Record<string, unknown>;
    message: string;
  } | null = null;

  for (let i = 0; i < attemptFieldSets.length; i++) {
    const fields = attemptFieldSets[i];
    const url = `${TIKTOK_USER_INFO_URL}?fields=${encodeURIComponent(fields.join(','))}`;

    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${params.accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    const rawBody = await resp.text();
    const parsedBody = safeParseJson(rawBody);
    const errObj =
      parsedBody.error && typeof parsedBody.error === 'object'
        ? (parsedBody.error as Record<string, unknown>)
        : null;
    const errCode = typeof errObj?.code === 'string' ? errObj.code.toLowerCase() : '';
    const errMessage = typeof errObj?.message === 'string' ? errObj.message : '';

    if (resp.ok && (!errCode || errCode === 'ok')) {
      const dataObj =
        parsedBody.data && typeof parsedBody.data === 'object'
          ? (parsedBody.data as Record<string, unknown>)
          : {};
      const userObj =
        dataObj.user && typeof dataObj.user === 'object'
          ? (dataObj.user as Record<string, unknown>)
          : {};

      const openId =
        (typeof userObj.open_id === 'string' && userObj.open_id.trim()) || fallbackOpenId || '';
      if (openId) {
        const displayName =
          (typeof userObj.display_name === 'string' && userObj.display_name.trim()) ||
          params.fallbackDisplayName?.trim() ||
          `Akun TikTok (${openId.slice(0, 8)})`;
        const username =
          typeof userObj.username === 'string' && userObj.username.trim()
            ? userObj.username.trim()
            : null;
        const unionId =
          typeof userObj.union_id === 'string' && userObj.union_id.trim()
            ? userObj.union_id.trim()
            : null;
        const avatarUrl =
          typeof userObj.avatar_url === 'string' && userObj.avatar_url.trim()
            ? userObj.avatar_url.trim()
            : null;

        return {
          ok: true,
          profile: {
            openId,
            unionId,
            displayName,
            username,
            avatarUrl,
            profileFetched: true,
            profileWarning: null,
          },
        };
      }
    }

    const expectedScopes = fields.includes('username')
      ? ['user.info.basic', 'user.info.profile']
      : ['user.info.basic'];

    lastFailure = {
      httpStatus: resp.status,
      errorCode: errCode || `http_${resp.status}`,
      rawBody,
      parsedBody,
      message: formatTikTokEndpointError({
        endpoint: `GET /v2/user/info/ (fields=${fields.join(',')})`,
        httpStatus: resp.status,
        errorCode: errCode || null,
        providerMessage: errMessage || rawBody,
        expectedScopes,
        grantedScopes: params.grantedScopes,
      }),
    };

    // Only retry narrower field sets if the error looks like a scope/field restriction
    const isFieldOrScopeError =
      errCode === 'scope_not_authorized' ||
      errCode === 'invalid_params' ||
      errCode === 'permission_denied' ||
      /scope|field/i.test(errMessage);
    if (!isFieldOrScopeError) {
      break;
    }
  }

  // Graceful fallback during account connection if token exchange ALREADY provided a valid open_id
  // and /v2/user/info/ only failed due to optional profile scope restrictions (never mask invalid/expired tokens!)
  if (
    fallbackOpenId &&
    !params.requireUserInfoSuccess &&
    lastFailure &&
    (lastFailure.errorCode === 'scope_not_authorized' || lastFailure.errorCode === 'permission_denied')
  ) {
    return {
      ok: true,
      profile: {
        openId: fallbackOpenId,
        unionId: null,
        displayName: params.fallbackDisplayName?.trim() || `Akun TikTok (${fallbackOpenId.slice(0, 8)})`,
        username: null,
        avatarUrl: null,
        profileFetched: false,
        profileWarning: lastFailure.message,
      },
    };
  }

  return {
    ok: false,
    httpStatus: lastFailure?.httpStatus || 400,
    errorCode: lastFailure?.errorCode || 'tiktok_user_info_failed',
    rawBody: lastFailure?.rawBody || '',
    parsedBody: lastFailure?.parsedBody || {},
    message:
      lastFailure?.message ||
      'Permintaan ke endpoint TikTok GET /v2/user/info/ gagal. Pastikan scope user.info.basic telah disetujui.',
  };
}
