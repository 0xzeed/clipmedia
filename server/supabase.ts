import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAnonKeyEnv, getSupabaseSecretKeyEnv, getSupabaseUrlEnv } from './config.ts';
import { recordSupabaseEgressSample } from './egressMonitor.ts';

export type SupabaseKeyKind = 'publishable' | 'secret' | 'jwt' | 'unknown' | 'missing';
export type SupabaseCheckStatus = 'passed' | 'failed' | 'not_tested';

export interface SupabaseStageResult {
  status: SupabaseCheckStatus;
  ok: boolean;
  latencyMs: number | null;
  message: string;
}

export interface SupabaseSecretValidationResult extends SupabaseStageResult {
  keyKind: SupabaseKeyKind;
  serverOnly: boolean;
  notTreatedAsUserJwt: boolean;
}

export interface SupabaseAuthServiceResult extends SupabaseStageResult {
  publishableKeyKind: SupabaseKeyKind;
  publishableKeyAccepted: boolean;
  adminApiReady: boolean;
  userCount: number | null;
}

export interface SupabaseSchemaValidationResult extends SupabaseStageResult {
  tested: boolean;
  verifiedTablesCount: number;
  totalRequiredTables: number;
  missingTables: string[];
  missingColumns: string[];
}

export interface SupabaseTestResult {
  configured: boolean;
  ok: boolean;
  reachable: boolean;
  authReady: boolean;
  schemaReady: boolean;
  latencyMs: number | null;
  url: string | null;
  urlNormalizedFromPath: string | null;
  anonKeyKind: SupabaseKeyKind;
  serviceKeyKind: SupabaseKeyKind;
  missingTables: string[];
  message: string;
  dbConnectivity: SupabaseStageResult;
  secretKeyValidation: SupabaseSecretValidationResult;
  authService: SupabaseAuthServiceResult;
  schemaValidation: SupabaseSchemaValidationResult;
}

export const REQUIRED_SUPABASE_TABLES = [
  'workspaces',
  'profiles',
  'integration_configs',
  'social_accounts',
  'oauth_credentials',
  'oauth_states',
  'account_groups',
  'account_group_members',
  'media_assets',
  'posts',
  'post_targets',
  'publish_jobs',
  'publish_attempts',
  'publish_logs',
  'api_keys',
  'api_activity_logs',
  'webhook_endpoints',
  'webhook_deliveries',
  'caption_templates',
  'app_settings',
  'telegram_configs',
  'telegram_notification_logs',
] as const;

const CRITICAL_COLUMN_CHECKS: Array<{ table: string; column: string }> = [
  { table: 'workspaces', column: 'is_primary' },
  { table: 'workspaces', column: 'archived_at' },
  { table: 'profiles', column: 'password_hash' },
  { table: 'profiles', column: 'is_super_admin' },
  { table: 'profiles', column: 'archived_at' },
  { table: 'app_settings', column: 'production_url' },
  { table: 'webhook_endpoints', column: 'secret_masked' },
  { table: 'webhook_deliveries', column: 'attempt_count' },
  { table: 'posts', column: 'source_type' },
  { table: 'posts', column: 'tags' },
  { table: 'posts', column: 'instructions' },
  { table: 'media_assets', column: 'source_type' },
  { table: 'api_activity_logs', column: 'api_key_name' },
  { table: 'api_activity_logs', column: 'api_key_prefix' },
  { table: 'telegram_configs', column: 'bot_token_encrypted' },
  { table: 'telegram_configs', column: 'notifications' },
  { table: 'telegram_notification_logs', column: 'telegram_message_id' },
];

const KNOWN_SUPABASE_API_PATH_RE = /^\/(?:rest|auth|storage|functions|realtime|graphql)\/v1(?:\/.*)?$/i;

export function cleanEnvValue(raw: string | undefined | null): string {
  let v = (raw || '').trim();
  if (
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
  ) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

export function sanitizeSupabaseErrorMessage(raw: string | undefined | null, fallback = 'Kesalahan Supabase tidak diketahui.'): string {
  const input = (raw || '').trim();
  if (!input) return fallback;
  const sanitized = input
    .replace(/sb_secret_[A-Za-z0-9._-]+/gi, 'sb_secret_[REDACTED]')
    .replace(/sb_publishable_[A-Za-z0-9._-]+/gi, 'sb_publishable_[REDACTED]')
    .replace(/sb_temp_[A-Za-z0-9._-]+/gi, 'sb_temp_[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g, '[JWT_REDACTED]')
    .replace(/(Authorization\s*[:=]\s*Bearer\s+)\S+/gi, '$1[REDACTED]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/(apikey\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
    .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, 'postgresql://[REDACTED]')
    .replace(/(https?:\/\/)[^:@/\s]+:[^@/\s]+@/gi, '$1[REDACTED]@')
    .replace(/\s+/g, ' ')
    .trim();

  if (!sanitized) return fallback;
  return sanitized.length > 360 ? `${sanitized.slice(0, 357)}...` : sanitized;
}

export function classifySupabaseKey(raw: string | undefined | null): SupabaseKeyKind {
  const v = cleanEnvValue(raw);
  if (!v) return 'missing';
  if (v.startsWith('sb_publishable_')) return 'publishable';
  if (v.startsWith('sb_secret_')) return 'secret';
  if (v.startsWith('eyJ') && v.split('.').length === 3) return 'jwt';
  return 'unknown';
}

export function isNewOpaqueSupabaseKey(key: string): boolean {
  return key.startsWith('sb_publishable_') || key.startsWith('sb_secret_');
}

export type ParsedSupabaseUrl =
  | {
      ok: true;
      origin: string;
      host: string;
      normalizedFromPath: string | null;
    }
  | {
      ok: false;
      error: string;
      host: string | null;
    };

export function parseAndNormalizeSupabaseUrl(raw: string | undefined | null): ParsedSupabaseUrl {
  const cleaned = cleanEnvValue(raw);
  if (!cleaned) {
    return { ok: false, error: 'Variabel NEXT_PUBLIC_SUPABASE_URL belum diisi.', host: null };
  }

  if (/^postgres(?:ql)?:\/\//i.test(cleaned)) {
    return {
      ok: false,
      error:
        'NEXT_PUBLIC_SUPABASE_URL berisi string koneksi PostgreSQL, bukan URL HTTPS API Supabase (contoh: https://<project-ref>.supabase.co).',
      host: null,
    };
  }

  if (!/^https?:\/\//i.test(cleaned)) {
    return {
      ok: false,
      error:
        'NEXT_PUBLIC_SUPABASE_URL harus diawali https:// (contoh: https://<project-ref>.supabase.co).',
      host: null,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return {
      ok: false,
      error: 'Format NEXT_PUBLIC_SUPABASE_URL tidak valid.',
      host: null,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      error: 'NEXT_PUBLIC_SUPABASE_URL tidak boleh mengandung username atau password.',
      host: parsed.host || null,
    };
  }

  const hostLower = parsed.hostname.toLowerCase();
  const isLocalHost = hostLower === 'localhost' || hostLower === '127.0.0.1' || hostLower === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalHost)) {
    return {
      ok: false,
      error: 'NEXT_PUBLIC_SUPABASE_URL harus menggunakan protokol HTTPS.',
      host: parsed.host || null,
    };
  }

  if ((hostLower === 'supabase.com' || hostLower.endsWith('.supabase.com')) && parsed.pathname.includes('/dashboard')) {
    return {
      ok: false,
      error:
        'NEXT_PUBLIC_SUPABASE_URL mengarah ke URL Dashboard Supabase, bukan Project API URL (https://<project-ref>.supabase.co).',
      host: parsed.host || null,
    };
  }

  const hasPath = Boolean(parsed.pathname && parsed.pathname !== '/');
  const hasQueryOrHash = Boolean(parsed.search || parsed.hash);
  const extraSegment = hasPath || hasQueryOrHash ? `${parsed.pathname}${parsed.search}${parsed.hash}` : null;
  const isStandardSupabaseHost = hostLower.endsWith('.supabase.co') || hostLower.endsWith('.supabase.in');

  if (hasPath && !isStandardSupabaseHost && !isLocalHost && !KNOWN_SUPABASE_API_PATH_RE.test(parsed.pathname)) {
    return {
      ok: false,
      error:
        'NEXT_PUBLIC_SUPABASE_URL mengandung path yang tidak valid. Gunakan root Project API URL tanpa path tambahan (contoh: https://<project-ref>.supabase.co).',
      host: parsed.host || null,
    };
  }

  return {
    ok: true,
    origin: parsed.origin,
    host: parsed.host,
    normalizedFromPath: extraSegment,
  };
}

/**
 * Custom fetch wrapper for @supabase/supabase-js that strictly enforces Supabase's new API key rules:
 * - Always attaches `apikey` header.
 * - Never sends `sb_publishable_...` or `sb_secret_...` inside `Authorization: Bearer ...` (they are not user JWTs).
 * - Preserves genuine user session JWTs when present.
 */
function createSupabaseAwareFetch(apiKey: string, userAccessToken?: string): typeof fetch {
  const opaqueNewKey = isNewOpaqueSupabaseKey(apiKey);
  const pinnedUserToken = userAccessToken?.trim() || '';
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('apikey', apiKey);

    if (pinnedUserToken) {
      // Strictly bind the authenticated user's session access token (never an opaque API key)
      headers.set('Authorization', `Bearer ${pinnedUserToken}`);
    } else if (opaqueNewKey) {
      const authHeader = headers.get('Authorization');
      if (authHeader) {
        const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
        const bearerToken = bearerMatch?.[1]?.trim() || '';
        if (
          !bearerToken ||
          bearerToken === apiKey ||
          bearerToken.startsWith('sb_publishable_') ||
          bearerToken.startsWith('sb_secret_')
        ) {
          headers.delete('Authorization');
        }
      }
    }

    const method = (init?.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let requestBytes = 0;
    if (typeof init?.body === 'string') {
      requestBytes = Buffer.byteLength(init.body, 'utf8');
    } else if (init?.body instanceof Uint8Array) {
      requestBytes = init.body.byteLength;
    } else if (init?.body instanceof ArrayBuffer) {
      requestBytes = init.body.byteLength;
    }

    const res = await fetch(input, {
      ...init,
      headers,
    });

    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (method !== 'HEAD' && res.status !== 204 && res.status !== 304) {
      const contentLenHeader = res.headers.get('content-length');
      const parsedLen = contentLenHeader ? Number(contentLenHeader) : NaN;
      if (Number.isFinite(parsedLen) && parsedLen >= 0) {
        recordSupabaseEgressSample({
          url: urlStr,
          method,
          status: res.status,
          responseBytes: parsedLen,
          requestBytes,
        });
      } else {
        // Measure uncompressed body size cleanly via clone without blocking/consuming caller stream
        void res
          .clone()
          .arrayBuffer()
          .then((buf) => {
            recordSupabaseEgressSample({
              url: urlStr,
              method,
              status: res.status,
              responseBytes: buf.byteLength,
              requestBytes,
            });
          })
          .catch(() => {
            recordSupabaseEgressSample({
              url: urlStr,
              method,
              status: res.status,
              responseBytes: 0,
              requestBytes,
            });
          });
      }
    } else {
      recordSupabaseEgressSample({
        url: urlStr,
        method,
        status: res.status,
        responseBytes: 0,
        requestBytes,
      });
    }

    return res;
  };
}

export function createSupabaseAnonClient(): SupabaseClient | null {
  const parsedUrl = parseAndNormalizeSupabaseUrl(getSupabaseUrlEnv());
  const anonKey = cleanEnvValue(getSupabaseAnonKeyEnv());
  const anonKind = classifySupabaseKey(anonKey);

  if (!parsedUrl.ok || anonKind === 'missing' || anonKind === 'secret') {
    return null;
  }

  return createClient(parsedUrl.origin, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: createSupabaseAwareFetch(anonKey),
    },
  });
}

export interface SupabaseProjectInfo {
  configured: boolean;
  authConfigured: boolean;
  origin: string | null;
  host: string | null;
  projectRef: string | null;
  anonKeyKind: SupabaseKeyKind;
  serviceKeyKind: SupabaseKeyKind;
  urlError: string | null;
}

export function getSupabaseProjectInfo(): SupabaseProjectInfo {
  const parsedUrl = parseAndNormalizeSupabaseUrl(getSupabaseUrlEnv());
  const anonKeyKind = classifySupabaseKey(getSupabaseAnonKeyEnv());
  const serviceKeyKind = classifySupabaseKey(getSupabaseSecretKeyEnv());

  if (!parsedUrl.ok) {
    return {
      configured: false,
      authConfigured: false,
      origin: null,
      host: parsedUrl.host,
      projectRef: null,
      anonKeyKind,
      serviceKeyKind,
      urlError: parsedUrl.error,
    };
  }

  const hostLower = parsedUrl.host.toLowerCase();
  const refMatch = hostLower.match(/^([a-z0-9-]+)\.supabase\.(?:co|in)$/);
  const projectRef = refMatch ? refMatch[1] : null;
  const authConfigured = anonKeyKind !== 'missing' && anonKeyKind !== 'secret' && anonKeyKind !== 'unknown';
  const adminConfigured = serviceKeyKind !== 'missing' && serviceKeyKind !== 'publishable' && serviceKeyKind !== 'unknown';

  return {
    configured: authConfigured && adminConfigured,
    authConfigured,
    origin: parsedUrl.origin,
    host: parsedUrl.host,
    projectRef,
    anonKeyKind,
    serviceKeyKind,
    urlError: null,
  };
}

export interface SupabasePublicConfig {
  supabaseUrl: string | null;
  supabaseAnonKey: string | null;
  projectHost: string | null;
  authConfigured: boolean;
  urlError: string | null;
}

/**
 * Returns strictly public Supabase browser config (URL + publishable/anon key).
 * NEVER exposes SUPABASE_SERVICE_ROLE_KEY / sb_secret_* keys to clients.
 */
export function getSupabasePublicConfig(): SupabasePublicConfig {
  const parsedUrl = parseAndNormalizeSupabaseUrl(getSupabaseUrlEnv());
  const anonKey = cleanEnvValue(getSupabaseAnonKeyEnv());
  const anonKeyKind = classifySupabaseKey(anonKey);

  if (!parsedUrl.ok) {
    return {
      supabaseUrl: null,
      supabaseAnonKey: null,
      projectHost: parsedUrl.host,
      authConfigured: false,
      urlError: parsedUrl.error,
    };
  }

  const safePublicKey =
    anonKeyKind === 'publishable' || anonKeyKind === 'jwt'
      ? anonKey
      : null;

  return {
    supabaseUrl: parsedUrl.origin,
    supabaseAnonKey: safePublicKey,
    projectHost: parsedUrl.host,
    authConfigured: Boolean(safePublicKey),
    urlError: null,
  };
}

export function createSupabaseUserClient(accessToken: string): SupabaseClient | null {
  const parsedUrl = parseAndNormalizeSupabaseUrl(getSupabaseUrlEnv());
  const anonKey = cleanEnvValue(getSupabaseAnonKeyEnv());
  const anonKind = classifySupabaseKey(anonKey);
  const token = (accessToken || '').trim();

  // Never confuse an opaque Supabase API key (sb_publishable_* / sb_secret_*) with a user session access token
  if (
    !parsedUrl.ok ||
    !token ||
    isNewOpaqueSupabaseKey(token) ||
    token === anonKey ||
    anonKind === 'missing' ||
    anonKind === 'secret' ||
    anonKind === 'unknown'
  ) {
    return null;
  }

  return createClient(parsedUrl.origin, anonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${token}`,
      },
      fetch: createSupabaseAwareFetch(anonKey, token),
    },
  });
}

export function createSupabaseAdminClient(): SupabaseClient | null {
  if (typeof window !== 'undefined') {
    throw new Error('createSupabaseAdminClient() hanya boleh dijalankan di server.');
  }

  const parsedUrl = parseAndNormalizeSupabaseUrl(getSupabaseUrlEnv());
  const serviceKey = cleanEnvValue(getSupabaseSecretKeyEnv());
  const serviceKind = classifySupabaseKey(serviceKey);

  if (!parsedUrl.ok || serviceKind === 'missing' || serviceKind === 'publishable' || serviceKind === 'unknown') {
    return null;
  }

  return createClient(parsedUrl.origin, serviceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: createSupabaseAwareFetch(serviceKey),
    },
  });
}

export type SupabaseAuthErrorCategory =
  | 'auth'
  | 'rls'
  | 'schema'
  | 'database'
  | 'network'
  | 'config'
  | 'missing_profile'
  | 'unauthorized_role'
  | 'inactive_workspace';

export interface SupabaseVerifiedProfileRow {
  id: string;
  workspace_id: string;
  full_name: string;
  email: string;
  role: string;
  is_super_admin: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SupabaseVerifiedWorkspaceRow {
  id: string;
  name: string;
  slug: string;
  owner_id: string;
  is_primary: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export type SupabaseSuperAdminVerificationResult =
  | {
      ok: true;
      profile: SupabaseVerifiedProfileRow;
      workspace: SupabaseVerifiedWorkspaceRow;
      rlsVerified: true;
      projectHost: string | null;
    }
  | {
      ok: false;
      httpStatus: number;
      errorCode: string;
      errorCategory: SupabaseAuthErrorCategory;
      error: string;
      projectHost: string | null;
    };

export function isNetworkLikeError(err: unknown): boolean {
  const msg = (
    err instanceof Error
      ? `${err.name} ${err.message}`
      : typeof err === 'object' && err !== null && 'message' in err
      ? String((err as { message?: unknown }).message || '')
      : String(err || '')
  ).toLowerCase();

  return (
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('econnrefused') ||
    msg.includes('enotfound') ||
    msg.includes('etimedout') ||
    msg.includes('econnreset') ||
    msg.includes('socket hang up') ||
    msg.includes('failed to fetch') ||
    msg.includes('abort') ||
    msg.includes('dns') ||
    msg.includes('certificate')
  );
}

export function classifyPostgrestError(
  err: { code?: string; message?: string; details?: string; hint?: string } | null | undefined,
  projectHost: string | null,
  contextLabel: string
): { httpStatus: number; errorCode: string; errorCategory: SupabaseAuthErrorCategory; error: string } {
  const code = (err?.code || '').toUpperCase();
  const rawCombined = `${err?.message || ''} ${err?.details || ''} ${err?.hint || ''}`.trim();
  const lower = rawCombined.toLowerCase();
  const cleanMsg = sanitizeSupabaseErrorMessage(err?.message || rawCombined, 'Kesalahan database Supabase.');
  const hostSuffix = projectHost ? ` (Project: ${projectHost})` : '';

  if (isNetworkLikeError(err)) {
    return {
      httpStatus: 503,
      errorCode: 'SUPABASE_NETWORK_ERROR',
      errorCategory: 'network',
      error: `Koneksi jaringan ke Supabase gagal saat ${contextLabel}${hostSuffix}: ${cleanMsg}`,
    };
  }

  if (
    code === '42501' ||
    code === 'PGRST301' ||
    lower.includes('row-level security') ||
    lower.includes('permission denied') ||
    lower.includes('insufficient_privilege') ||
    lower.includes('new row violates') ||
    lower.includes('policy')
  ) {
    return {
      httpStatus: 403,
      errorCode: 'SUPABASE_RLS_ERROR',
      errorCategory: 'rls',
      error: `Kebijakan RLS Supabase menolak akses saat ${contextLabel}${hostSuffix}: ${cleanMsg}`,
    };
  }

  if (
    code === '42P01' ||
    code === '42703' ||
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    lower.includes('could not find the table') ||
    lower.includes('does not exist') ||
    lower.includes('schema cache')
  ) {
    return {
      httpStatus: 500,
      errorCode: 'SUPABASE_SCHEMA_ERROR',
      errorCategory: 'schema',
      error: `Skema database Supabase tidak sesuai saat ${contextLabel}${hostSuffix}: ${cleanMsg}`,
    };
  }

  if (lower.includes('invalid api key') || lower.includes('apikey') || lower.includes('no api key')) {
    return {
      httpStatus: 503,
      errorCode: 'SUPABASE_CONFIG_ERROR',
      errorCategory: 'config',
      error: `API key Supabase tidak valid saat ${contextLabel}${hostSuffix}: ${cleanMsg}`,
    };
  }

  if (lower.includes('jwt') || lower.includes('token') || code === 'PGRST302' || code === 'PGRST303') {
    return {
      httpStatus: 401,
      errorCode: 'SUPABASE_SESSION_ERROR',
      errorCategory: 'auth',
      error: `Sesi Supabase Auth tidak valid atau kedaluwarsa saat ${contextLabel}${hostSuffix}: ${cleanMsg}`,
    };
  }

  return {
    httpStatus: 503,
    errorCode: 'SUPABASE_DB_ERROR',
    errorCategory: 'database',
    error: `Kesalahan database Supabase saat ${contextLabel}${hostSuffix}: ${cleanMsg}`,
  };
}

export function classifySignInError(
  err: { status?: number; code?: string; message?: string } | unknown,
  projectHost: string | null
): { httpStatus: number; errorCode: string; errorCategory: SupabaseAuthErrorCategory; error: string } {
  const hostSuffix = projectHost ? ` (Project: ${projectHost})` : '';
  if (isNetworkLikeError(err)) {
    const raw = err instanceof Error ? err.message : String(err || '');
    return {
      httpStatus: 503,
      errorCode: 'SUPABASE_NETWORK_ERROR',
      errorCategory: 'network',
      error: `Gagal menghubungi layanan Supabase Auth${hostSuffix}: ${sanitizeSupabaseErrorMessage(raw, 'Koneksi jaringan gagal.')}`,
    };
  }

  const obj = (typeof err === 'object' && err !== null ? err : {}) as {
    status?: number;
    code?: string;
    message?: string;
  };
  const msgLower = (obj.message || '').toLowerCase();
  const codeLower = (obj.code || '').toLowerCase();
  const cleanMsg = sanitizeSupabaseErrorMessage(obj.message, 'Autentikasi Supabase gagal.');

  if (msgLower.includes('invalid api key') || msgLower.includes('no api key') || obj.status === 401 && msgLower.includes('apikey')) {
    return {
      httpStatus: 503,
      errorCode: 'SUPABASE_CONFIG_ERROR',
      errorCategory: 'config',
      error: `NEXT_PUBLIC_SUPABASE_ANON_KEY ditolak oleh Supabase Auth${hostSuffix}: ${cleanMsg}`,
    };
  }

  if (codeLower === 'email_not_confirmed' || msgLower.includes('email not confirmed')) {
    return {
      httpStatus: 403,
      errorCode: 'EMAIL_NOT_CONFIRMED',
      errorCategory: 'auth',
      error: 'Email akun Super Admin belum dikonfirmasi di Supabase Authentication. Aktifkan konfirmasi email pada Supabase Dashboard → Authentication → Users.',
    };
  }

  if (
    codeLower === 'invalid_credentials' ||
    msgLower.includes('invalid login credentials') ||
    msgLower.includes('invalid email or password') ||
    obj.status === 400
  ) {
    return {
      httpStatus: 401,
      errorCode: 'INVALID_CREDENTIALS',
      errorCategory: 'auth',
      error: 'Email atau kata sandi Super Admin salah.',
    };
  }

  if (typeof obj.status === 'number' && obj.status >= 500) {
    return {
      httpStatus: 503,
      errorCode: 'SUPABASE_AUTH_UNAVAILABLE',
      errorCategory: 'network',
      error: `Layanan Supabase Auth sedang tidak tersedia${hostSuffix}: ${cleanMsg}`,
    };
  }

  return {
    httpStatus: 401,
    errorCode: 'SUPABASE_AUTH_ERROR',
    errorCategory: 'auth',
    error: `Autentikasi Supabase Auth gagal${hostSuffix}: ${cleanMsg}`,
  };
}

/**
 * Verifies an already-authenticated Supabase Auth user against public.profiles and
 * public.workspaces using the user's authenticated Supabase session first (validating RLS),
 * and uses the server-only admin client strictly to distinguish missing profiles vs RLS denials
 * vs role/workspace issues when 0 rows are returned. Never creates users, profiles, or workspaces.
 */
export async function fetchAuthenticatedSuperAdminFromSupabase(
  accessToken: string,
  userId: string
): Promise<SupabaseSuperAdminVerificationResult> {
  const projectInfo = getSupabaseProjectInfo();
  const projectHost = projectInfo.host;
  const hostSuffix = projectHost ? ` (${projectHost})` : '';

  const userClient = createSupabaseUserClient(accessToken);
  if (!userClient) {
    return {
      ok: false,
      httpStatus: 503,
      errorCode: 'SUPABASE_CONFIG_ERROR',
      errorCategory: 'config',
      error:
        projectInfo.urlError ||
        'Konfigurasi NEXT_PUBLIC_SUPABASE_URL atau NEXT_PUBLIC_SUPABASE_ANON_KEY tidak valid.',
      projectHost,
    };
  }

  // 0. Validate the user access token directly with Supabase Auth when a userId wasn't already verified,
  //    ensuring the Bearer token maps to a real authenticated Supabase Auth user.
  let verifiedUserId = (userId || '').trim();
  try {
    const { data: userData, error: userErr } = await userClient.auth.getUser(accessToken);
    if (userErr) {
      // Only fail hard on genuine auth/network/config errors; if the endpoint returned a user, prefer its ID
      if (!verifiedUserId) {
        const classified = classifySignInError(userErr, projectHost);
        return { ok: false, ...classified, projectHost };
      }
    } else if (userData?.user?.id) {
      if (verifiedUserId && userData.user.id !== verifiedUserId) {
        return {
          ok: false,
          httpStatus: 401,
          errorCode: 'SUPABASE_USER_MISMATCH',
          errorCategory: 'auth',
          error: 'Token sesi Supabase Auth tidak cocok dengan ID pengguna yang terautentikasi.',
          projectHost,
        };
      }
      verifiedUserId = userData.user.id;
    }
  } catch (err) {
    if (!verifiedUserId) {
      const classified = classifySignInError(err, projectHost);
      return { ok: false, ...classified, projectHost };
    }
  }

  if (!verifiedUserId) {
    return {
      ok: false,
      httpStatus: 401,
      errorCode: 'SUPABASE_SESSION_ERROR',
      errorCategory: 'auth',
      error: 'ID pengguna Supabase Auth tidak valid atau sesi sudah kedaluwarsa.',
      projectHost,
    };
  }

  // 1. Query public.profiles using the authenticated user's Supabase JWT (enforces RLS!)
  let userProfile: Record<string, unknown> | null = null;
  try {
    const { data, error } = await userClient
      .from('profiles')
      .select('id, workspace_id, full_name, email, role, is_super_admin, archived_at, created_at, updated_at')
      .eq('id', verifiedUserId)
      .maybeSingle();

    if (error) {
      const classified = classifyPostgrestError(error, projectHost, 'membaca profil Super Admin');
      return { ok: false, ...classified, projectHost };
    }
    userProfile = (data as Record<string, unknown> | null) ?? null;
  } catch (err) {
    const classified = classifyPostgrestError(
      { message: err instanceof Error ? err.message : String(err) },
      projectHost,
      'membaca profil Super Admin'
    );
    return { ok: false, ...classified, projectHost };
  }

  // 2. If RLS returned the profile, validate role, archival status, and active workspace under RLS
  if (userProfile) {
    if (userProfile.archived_at) {
      return {
        ok: false,
        httpStatus: 403,
        errorCode: 'PROFILE_ARCHIVED',
        errorCategory: 'unauthorized_role',
        error: 'Profil akun ini telah diarsipkan (archived_at tidak NULL) dan tidak dapat mengakses ClipMedia.',
        projectHost,
      };
    }

    const role = String(userProfile.role || '').trim();
    const isSuper = role === 'super_admin' || Boolean(userProfile.is_super_admin);
    if (!isSuper) {
      return {
        ok: false,
        httpStatus: 403,
        errorCode: 'NOT_SUPER_ADMIN',
        errorCategory: 'unauthorized_role',
        error: `Akses ditolak. Akun ini memiliki role '${role || 'unknown'}' dan bukan Super Admin aktif.`,
        projectHost,
      };
    }

    const workspaceId = typeof userProfile.workspace_id === 'string' ? userProfile.workspace_id.trim() : '';
    if (!workspaceId) {
      return {
        ok: false,
        httpStatus: 403,
        errorCode: 'WORKSPACE_UNASSIGNED',
        errorCategory: 'inactive_workspace',
        error: 'Profil Super Admin belum dihubungkan ke workspace_id aktif di tabel public.profiles.',
        projectHost,
      };
    }

    let userWorkspace: Record<string, unknown> | null = null;
    try {
      const { data, error } = await userClient
        .from('workspaces')
        .select('id, name, slug, owner_id, is_primary, archived_at, created_at, updated_at')
        .eq('id', workspaceId)
        .maybeSingle();

      if (error) {
        const classified = classifyPostgrestError(error, projectHost, 'membaca workspace utama');
        return { ok: false, ...classified, projectHost };
      }
      userWorkspace = (data as Record<string, unknown> | null) ?? null;
    } catch (err) {
      const classified = classifyPostgrestError(
        { message: err instanceof Error ? err.message : String(err) },
        projectHost,
        'membaca workspace utama'
      );
      return { ok: false, ...classified, projectHost };
    }

    if (userWorkspace) {
      if (userWorkspace.archived_at) {
        return {
          ok: false,
          httpStatus: 403,
          errorCode: 'WORKSPACE_ARCHIVED',
          errorCategory: 'inactive_workspace',
          error: 'Workspace yang terhubung dengan profil Super Admin sedang diarsipkan (archived_at tidak NULL).',
          projectHost,
        };
      }
      if (!Boolean(userWorkspace.is_primary)) {
        return {
          ok: false,
          httpStatus: 403,
          errorCode: 'WORKSPACE_NOT_PRIMARY',
          errorCategory: 'inactive_workspace',
          error: 'Workspace yang terhubung dengan profil Super Admin bukan workspace utama aktif (is_primary = false).',
          projectHost,
        };
      }

      const now = new Date().toISOString();
      return {
        ok: true,
        rlsVerified: true,
        projectHost,
        profile: {
          id: String(userProfile.id),
          workspace_id: workspaceId,
          full_name: String(userProfile.full_name || userProfile.email || 'Super Admin'),
          email: String(userProfile.email || ''),
          role: 'super_admin',
          is_super_admin: true,
          archived_at: null,
          created_at: String(userProfile.created_at || now),
          updated_at: String(userProfile.updated_at || now),
        },
        workspace: {
          id: String(userWorkspace.id),
          name: String(userWorkspace.name || 'ClipMedia Studio'),
          slug: String(userWorkspace.slug || `ws-${String(userWorkspace.id).slice(0, 8)}`),
          owner_id: String(userWorkspace.owner_id || userProfile.id),
          is_primary: Boolean(userWorkspace.is_primary),
          archived_at: null,
          created_at: String(userWorkspace.created_at || now),
          updated_at: String(userWorkspace.updated_at || now),
        },
      };
    }

    // Authenticated user saw profile, but got 0 rows on workspaces — distinguish missing/archived vs RLS block
    const adminClient = createSupabaseAdminClient();
    if (adminClient) {
      const { data: adminWs, error: adminWsErr } = await adminClient
        .from('workspaces')
        .select('id, archived_at, is_primary')
        .eq('id', workspaceId)
        .maybeSingle();

      if (adminWsErr) {
        const classified = classifyPostgrestError(adminWsErr, projectHost, 'memverifikasi workspace utama');
        return { ok: false, ...classified, projectHost };
      }
      if (!adminWs) {
        return {
          ok: false,
          httpStatus: 403,
          errorCode: 'WORKSPACE_NOT_FOUND',
          errorCategory: 'inactive_workspace',
          error: `Workspace (${workspaceId}) yang dirujuk oleh profil Super Admin tidak ditemukan di database${hostSuffix}.`,
          projectHost,
        };
      }
      if (adminWs.archived_at) {
        return {
          ok: false,
          httpStatus: 403,
          errorCode: 'WORKSPACE_ARCHIVED',
          errorCategory: 'inactive_workspace',
          error: 'Workspace yang terhubung dengan profil Super Admin sedang diarsipkan (archived_at tidak NULL).',
          projectHost,
        };
      }
      return {
        ok: false,
        httpStatus: 403,
        errorCode: 'SUPABASE_RLS_ERROR',
        errorCategory: 'rls',
        error: `Workspace aktif ditemukan di database${hostSuffix}, namun kebijakan RLS pada public.workspaces memblokir sesi terautentikasi. Periksa fungsi public.current_workspace_id() dan kebijakan RLS workspaces.`,
        projectHost,
      };
    }

    return {
      ok: false,
      httpStatus: 403,
      errorCode: 'WORKSPACE_NOT_ACCESSIBLE',
      errorCategory: 'rls',
      error: `Workspace (${workspaceId}) tidak dapat dibaca oleh sesi terautentikasi${hostSuffix}. Periksa data workspace dan kebijakan RLS.`,
      projectHost,
    };
  }

  // 3. Authenticated userClient returned 0 rows with NO error on public.profiles.
  // Use server-only admin client strictly to distinguish:
  //   (a) genuine missing profile / wrong Supabase project
  //   (b) profile exists with non-super_admin role or archived_at != NULL
  //   (c) profile exists with valid super_admin + active workspace, but RLS policy blocked SELECT!
  const adminClient = createSupabaseAdminClient();
  if (!adminClient) {
    return {
      ok: false,
      httpStatus: 503,
      errorCode: 'SUPABASE_CONFIG_ERROR',
      errorCategory: 'config',
      error: `Sesi Supabase Auth berhasil, namun profil tidak terbaca melalui RLS dan SUPABASE_SERVICE_ROLE_KEY tidak valid untuk verifikasi server${hostSuffix}.`,
      projectHost,
    };
  }

  let adminProfile: Record<string, unknown> | null = null;
  try {
    const { data, error } = await adminClient
      .from('profiles')
      .select('id, workspace_id, full_name, email, role, is_super_admin, archived_at, created_at, updated_at')
      .eq('id', verifiedUserId)
      .maybeSingle();

    if (error) {
      const classified = classifyPostgrestError(error, projectHost, 'memverifikasi profil di server');
      return { ok: false, ...classified, projectHost };
    }
    adminProfile = (data as Record<string, unknown> | null) ?? null;
  } catch (err) {
    const classified = classifyPostgrestError(
      { message: err instanceof Error ? err.message : String(err) },
      projectHost,
      'memverifikasi profil di server'
    );
    return { ok: false, ...classified, projectHost };
  }

  if (!adminProfile) {
    return {
      ok: false,
      httpStatus: 403,
      errorCode: 'PROFILE_NOT_FOUND',
      errorCategory: 'missing_profile',
      error: `Autentikasi Supabase berhasil, namun baris profil untuk user ID ${verifiedUserId} tidak ditemukan di tabel public.profiles pada project ${projectHost || 'Supabase'}. Pastikan NEXT_PUBLIC_SUPABASE_URL mengarah ke project yang benar dan skrip SQL penetapan Super Admin sudah dijalankan.`,
      projectHost,
    };
  }

  if (adminProfile.archived_at) {
    return {
      ok: false,
      httpStatus: 403,
      errorCode: 'PROFILE_ARCHIVED',
      errorCategory: 'unauthorized_role',
      error: 'Profil akun ini telah dinonaktifkan/diarsipkan (archived_at tidak NULL).',
      projectHost,
    };
  }

  const adminRole = String(adminProfile.role || '').trim();
  const adminIsSuper = adminRole === 'super_admin' || Boolean(adminProfile.is_super_admin);
  if (!adminIsSuper) {
    return {
      ok: false,
      httpStatus: 403,
      errorCode: 'NOT_SUPER_ADMIN',
      errorCategory: 'unauthorized_role',
      error: `Akses ditolak. Akun ini terdaftar di public.profiles dengan role '${adminRole || 'unknown'}' (is_super_admin = false), bukan Super Admin.`,
      projectHost,
    };
  }

  const adminWorkspaceId = typeof adminProfile.workspace_id === 'string' ? adminProfile.workspace_id.trim() : '';
  if (!adminWorkspaceId) {
    return {
      ok: false,
      httpStatus: 403,
      errorCode: 'WORKSPACE_UNASSIGNED',
      errorCategory: 'inactive_workspace',
      error: 'Profil Super Admin ditemukan, namun kolom workspace_id masih kosong (NULL).',
      projectHost,
    };
  }

  const { data: adminWorkspace, error: adminWsErr } = await adminClient
    .from('workspaces')
    .select('id, name, slug, owner_id, is_primary, archived_at, created_at, updated_at')
    .eq('id', adminWorkspaceId)
    .maybeSingle();

  if (adminWsErr) {
    const classified = classifyPostgrestError(adminWsErr, projectHost, 'memverifikasi workspace Super Admin');
    return { ok: false, ...classified, projectHost };
  }

  if (!adminWorkspace) {
    return {
      ok: false,
      httpStatus: 403,
      errorCode: 'WORKSPACE_NOT_FOUND',
      errorCategory: 'inactive_workspace',
      error: `Profil Super Admin menunjuk workspace_id ${adminWorkspaceId}, tetapi baris tersebut tidak ditemukan di tabel public.workspaces${hostSuffix}.`,
      projectHost,
    };
  }

  if (adminWorkspace.archived_at) {
    return {
      ok: false,
      httpStatus: 403,
      errorCode: 'WORKSPACE_ARCHIVED',
      errorCategory: 'inactive_workspace',
      error: 'Workspace yang terhubung dengan profil Super Admin sedang diarsipkan (archived_at tidak NULL).',
      projectHost,
    };
  }

  if (!Boolean(adminWorkspace.is_primary)) {
    return {
      ok: false,
      httpStatus: 403,
      errorCode: 'WORKSPACE_NOT_PRIMARY',
      errorCategory: 'inactive_workspace',
      error: 'Workspace yang terhubung dengan profil Super Admin bukan workspace utama aktif (is_primary = false).',
      projectHost,
    };
  }

  // Both valid Super Admin profile AND active workspace exist in Supabase, yet userClient got 0 rows!
  return {
    ok: false,
    httpStatus: 403,
    errorCode: 'SUPABASE_RLS_ERROR',
    errorCategory: 'rls',
    error: `Profil Super Admin aktif dan workspace utama ditemukan di database${hostSuffix}, tetapi kebijakan RLS pada public.profiles memblokir sesi Supabase Auth Anda saat membaca baris profil sendiri. Pastikan fungsi public.is_super_admin() dan policy "Profile self access" mengizinkan akses untuk auth.uid().`,
    projectHost,
  };
}

function isMissingRelationError(err: { code?: string; message?: string; details?: string } | null | undefined): boolean {
  if (!err) return false;
  const code = (err.code || '').toUpperCase();
  const msg = `${err.message || ''} ${err.details || ''}`.toLowerCase();
  return (
    code === 'PGRST205' ||
    code === '42P01' ||
    msg.includes('could not find the table') ||
    msg.includes('does not exist') ||
    msg.includes('schema cache')
  );
}

function isInvalidPathError(message: string | undefined | null): boolean {
  const msg = (message || '').toLowerCase();
  return msg.includes('invalid path specified in request url') || msg.includes('pgrst125') || msg.includes('requested path is invalid');
}

export async function testSupabaseConnection(): Promise<SupabaseTestResult> {
  if (typeof window !== 'undefined') {
    throw new Error('testSupabaseConnection() hanya boleh dijalankan di server.');
  }

  const parsedUrl = parseAndNormalizeSupabaseUrl(getSupabaseUrlEnv());
  const anonKey = cleanEnvValue(getSupabaseAnonKeyEnv());
  const serviceKey = cleanEnvValue(getSupabaseSecretKeyEnv());
  const anonKeyKind = classifySupabaseKey(anonKey);
  const serviceKeyKind = classifySupabaseKey(serviceKey);

  const notTestedSchema = (message: string): SupabaseSchemaValidationResult => ({
    status: 'not_tested',
    ok: false,
    tested: false,
    latencyMs: null,
    verifiedTablesCount: 0,
    totalRequiredTables: REQUIRED_SUPABASE_TABLES.length,
    missingTables: [],
    missingColumns: [],
    message,
  });

  // Pre-check: Project URL validity
  if (!parsedUrl.ok) {
    const configured = Boolean(cleanEnvValue(process.env.NEXT_PUBLIC_SUPABASE_URL) || anonKey || serviceKey);
    const dbConnectivity: SupabaseStageResult = {
      status: 'failed',
      ok: false,
      latencyMs: null,
      message: parsedUrl.error,
    };
    const secretKeyValidation: SupabaseSecretValidationResult = {
      status: serviceKeyKind === 'missing' || serviceKeyKind === 'publishable' || serviceKeyKind === 'unknown' ? 'failed' : 'not_tested',
      ok: false,
      latencyMs: null,
      keyKind: serviceKeyKind,
      serverOnly: true,
      notTreatedAsUserJwt: serviceKeyKind === 'secret',
      message:
        serviceKeyKind === 'missing'
          ? 'SUPABASE_SERVICE_ROLE_KEY belum diatur.'
          : serviceKeyKind === 'publishable'
          ? 'SUPABASE_SERVICE_ROLE_KEY berisi kunci publishable (sb_publishable_...), bukan secret key (sb_secret_...).'
          : serviceKeyKind === 'unknown'
          ? 'Format SUPABASE_SERVICE_ROLE_KEY tidak valid.'
          : 'Validasi remote secret key belum diuji karena URL Project Supabase tidak valid.',
    };
    const authService: SupabaseAuthServiceResult = {
      status: 'not_tested',
      ok: false,
      latencyMs: null,
      publishableKeyKind: anonKeyKind,
      publishableKeyAccepted: false,
      adminApiReady: false,
      userCount: null,
      message: 'Layanan Auth belum diuji karena URL Project Supabase tidak valid.',
    };
    const schemaValidation = notTestedSchema('Validasi skema belum diuji karena koneksi ke database gagal.');

    return {
      configured,
      ok: false,
      reachable: false,
      authReady: false,
      schemaReady: false,
      latencyMs: null,
      url: parsedUrl.host ? `https://${parsedUrl.host}` : null,
      urlNormalizedFromPath: null,
      anonKeyKind,
      serviceKeyKind,
      missingTables: [],
      message: parsedUrl.error,
      dbConnectivity,
      secretKeyValidation,
      authService,
      schemaValidation,
    };
  }

  const origin = parsedUrl.origin;
  const startedAt = Date.now();
  const anonClient = createSupabaseAnonClient();
  const adminClient = createSupabaseAdminClient();

  // =========================================================================
  // STAGE 1: DATABASE CONNECTIVITY (PostgREST / REST API reachability)
  // =========================================================================
  let dbConnectivity: SupabaseStageResult;
  const connStart = Date.now();
  try {
    const probeClient = anonClient ?? adminClient;
    if (!probeClient) {
      dbConnectivity = {
        status: 'failed',
        ok: false,
        latencyMs: Date.now() - connStart,
        message: 'Tidak ada API key Supabase yang valid (NEXT_PUBLIC_SUPABASE_ANON_KEY atau SUPABASE_SERVICE_ROLE_KEY) untuk menguji koneksi database.',
      };
    } else {
      const openApiRes = await probeClient.getOpenApiSpec();
      if (openApiRes.success) {
        dbConnectivity = {
          status: 'passed',
          ok: true,
          latencyMs: Date.now() - connStart,
          message: parsedUrl.normalizedFromPath
            ? `Terhubung ke REST API database (${origin}). Catatan: path tambahan '${parsedUrl.normalizedFromPath}' pada NEXT_PUBLIC_SUPABASE_URL dinormalisasi otomatis.`
            : `Terhubung ke REST API database (${origin}).`,
        };
      } else {
        const errMsg = sanitizeSupabaseErrorMessage(
          openApiRes.error?.message || openApiRes.statusText,
          `HTTP ${openApiRes.status}`
        );
        // Handle PostgREST instances where OpenAPI root is restricted/404 by probing a read-only table route
        if (!isInvalidPathError(errMsg) && openApiRes.status !== 0 && openApiRes.status < 500) {
          const tableProbe = await probeClient.from('workspaces').select('id', { head: true, count: 'exact' });
          const probeErrMsg = sanitizeSupabaseErrorMessage(tableProbe.error?.message || '', '');
          if (!tableProbe.error || isMissingRelationError(tableProbe.error)) {
            dbConnectivity = {
              status: 'passed',
              ok: true,
              latencyMs: Date.now() - connStart,
              message: `Terhubung ke REST API database (${origin}).`,
            };
          } else if (isInvalidPathError(probeErrMsg)) {
            dbConnectivity = {
              status: 'failed',
              ok: false,
              latencyMs: Date.now() - connStart,
              message: `Path URL API Supabase tidak valid: ${probeErrMsg}`,
            };
          } else if (tableProbe.status === 401 || tableProbe.status === 403) {
            // Try admin client as connectivity fallback if anon key was rejected
            if (adminClient && probeClient !== adminClient) {
              const adminOpenApi = await adminClient.getOpenApiSpec();
              if (adminOpenApi.success) {
                dbConnectivity = {
                  status: 'passed',
                  ok: true,
                  latencyMs: Date.now() - connStart,
                  message: `Endpoint database (${origin}) terjangkau, namun publishable/anon key gagal otorisasi.`,
                };
              } else {
                dbConnectivity = {
                  status: 'failed',
                  ok: false,
                  latencyMs: Date.now() - connStart,
                  message: `Endpoint database menolak API key: ${sanitizeSupabaseErrorMessage(adminOpenApi.error?.message || errMsg)}`,
                };
              }
            } else {
              dbConnectivity = {
                status: 'failed',
                ok: false,
                latencyMs: Date.now() - connStart,
                message: `Endpoint database menolak API key: ${probeErrMsg || errMsg}`,
              };
            }
          } else {
            dbConnectivity = {
              status: 'failed',
              ok: false,
              latencyMs: Date.now() - connStart,
              message: `Gagal terhubung ke endpoint database: ${probeErrMsg || errMsg}`,
            };
          }
        } else {
          dbConnectivity = {
            status: 'failed',
            ok: false,
            latencyMs: Date.now() - connStart,
            message: isInvalidPathError(errMsg)
              ? `Path URL API Supabase tidak valid (${errMsg}). Pastikan NEXT_PUBLIC_SUPABASE_URL hanya berisi root URL seperti https://<project-ref>.supabase.co.`
              : `Gagal terhubung ke endpoint REST database: ${errMsg}`,
          };
        }
      }
    }
  } catch (err) {
    dbConnectivity = {
      status: 'failed',
      ok: false,
      latencyMs: Date.now() - connStart,
      message: `Koneksi jaringan ke database Supabase gagal: ${sanitizeSupabaseErrorMessage(
        err instanceof Error ? err.message : String(err)
      )}`,
    };
  }

  // =========================================================================
  // STAGE 2: SECRET KEY VALIDATION (server-only, never sent as user JWT)
  // =========================================================================
  let secretKeyValidation: SupabaseSecretValidationResult;
  const secretStart = Date.now();
  if (serviceKeyKind === 'missing') {
    secretKeyValidation = {
      status: 'failed',
      ok: false,
      latencyMs: null,
      keyKind: serviceKeyKind,
      serverOnly: true,
      notTreatedAsUserJwt: false,
      message: 'SUPABASE_SERVICE_ROLE_KEY belum diatur.',
    };
  } else if (serviceKeyKind === 'publishable') {
    secretKeyValidation = {
      status: 'failed',
      ok: false,
      latencyMs: null,
      keyKind: serviceKeyKind,
      serverOnly: true,
      notTreatedAsUserJwt: false,
      message:
        'SUPABASE_SERVICE_ROLE_KEY berisi kunci publishable (sb_publishable_...). Masukkan secret key (sb_secret_...) untuk akses server.',
    };
  } else if (serviceKeyKind === 'unknown' || !adminClient) {
    secretKeyValidation = {
      status: 'failed',
      ok: false,
      latencyMs: null,
      keyKind: serviceKeyKind,
      serverOnly: true,
      notTreatedAsUserJwt: false,
      message: 'Format SUPABASE_SERVICE_ROLE_KEY tidak dikenali (gunakan sb_secret_... atau service_role JWT).',
    };
  } else if (!dbConnectivity.ok) {
    secretKeyValidation = {
      status: 'not_tested',
      ok: false,
      latencyMs: null,
      keyKind: serviceKeyKind,
      serverOnly: true,
      notTreatedAsUserJwt: serviceKeyKind === 'secret',
      message: 'Validasi remote secret key belum diuji karena koneksi ke database gagal.',
    };
  } else {
    try {
      const adminSpec = await adminClient.getOpenApiSpec();
      if (adminSpec.success) {
        secretKeyValidation = {
          status: 'passed',
          ok: true,
          latencyMs: Date.now() - secretStart,
          keyKind: serviceKeyKind,
          serverOnly: true,
          notTreatedAsUserJwt: serviceKeyKind === 'secret',
          message:
            serviceKeyKind === 'secret'
              ? 'Secret key (sb_secret_...) valid, hanya digunakan di server melalui header apikey (tidak dikirim sebagai Bearer JWT).'
              : 'Service role key JWT valid dan hanya digunakan di server.',
        };
      } else {
        const tableRes = await adminClient.from('workspaces').select('id', { head: true, count: 'exact' });
        if (!tableRes.error || isMissingRelationError(tableRes.error)) {
          secretKeyValidation = {
            status: 'passed',
            ok: true,
            latencyMs: Date.now() - secretStart,
            keyKind: serviceKeyKind,
            serverOnly: true,
            notTreatedAsUserJwt: serviceKeyKind === 'secret',
            message:
              serviceKeyKind === 'secret'
                ? 'Secret key (sb_secret_...) valid dan aktif di server via header apikey.'
                : 'Service role key valid dan aktif di server.',
          };
        } else {
          secretKeyValidation = {
            status: 'failed',
            ok: false,
            latencyMs: Date.now() - secretStart,
            keyKind: serviceKeyKind,
            serverOnly: true,
            notTreatedAsUserJwt: serviceKeyKind === 'secret',
            message: `Secret key ditolak oleh server Supabase: ${sanitizeSupabaseErrorMessage(
              tableRes.error.message || adminSpec.error?.message,
              `HTTP ${tableRes.status}`
            )}`,
          };
        }
      }
    } catch (err) {
      secretKeyValidation = {
        status: 'failed',
        ok: false,
        latencyMs: Date.now() - secretStart,
        keyKind: serviceKeyKind,
        serverOnly: true,
        notTreatedAsUserJwt: serviceKeyKind === 'secret',
        message: `Gagal memverifikasi secret key: ${sanitizeSupabaseErrorMessage(
          err instanceof Error ? err.message : String(err)
        )}`,
      };
    }
  }

  // =========================================================================
  // STAGE 3: AUTH SERVICE AVAILABILITY
  // =========================================================================
  let authService: SupabaseAuthServiceResult;
  const authStart = Date.now();
  if (!dbConnectivity.ok) {
    authService = {
      status: 'not_tested',
      ok: false,
      latencyMs: null,
      publishableKeyKind: anonKeyKind,
      publishableKeyAccepted: false,
      adminApiReady: false,
      userCount: null,
      message: 'Layanan Auth belum diuji karena koneksi ke database gagal.',
    };
  } else {
    let publishableAccepted = false;
    let publishableErrorMsg = '';

    if (anonKeyKind === 'missing') {
      publishableErrorMsg = 'NEXT_PUBLIC_SUPABASE_ANON_KEY belum diatur.';
    } else if (anonKeyKind === 'secret') {
      publishableErrorMsg =
        'NEXT_PUBLIC_SUPABASE_ANON_KEY berisi secret key (sb_secret_...). Ganti dengan publishable key (sb_publishable_...).';
    } else if (anonKeyKind === 'unknown') {
      publishableErrorMsg = 'Format NEXT_PUBLIC_SUPABASE_ANON_KEY tidak dikenali.';
    } else {
      try {
        const settingsResp = await fetch(`${origin}/auth/v1/settings`, {
          headers: {
            apikey: anonKey,
          },
        });
        if (settingsResp.ok) {
          publishableAccepted = true;
        } else {
          let detail = `HTTP ${settingsResp.status}`;
          try {
            const bodyText = await settingsResp.text();
            if (bodyText) {
              const parsed = JSON.parse(bodyText) as { message?: string; msg?: string; error?: string };
              detail = sanitizeSupabaseErrorMessage(parsed.message || parsed.msg || parsed.error || bodyText, detail);
            }
          } catch {
            // keep HTTP status fallback
          }
          publishableErrorMsg = `Endpoint Auth menolak publishable/anon key (${detail}).`;
        }
      } catch (err) {
        publishableErrorMsg = `Gagal menghubungi endpoint Auth: ${sanitizeSupabaseErrorMessage(
          err instanceof Error ? err.message : String(err)
        )}`;
      }
    }

    let adminApiReady = false;
    let userCount: number | null = null;
    let adminAuthErrorMsg = '';

    if (adminClient && secretKeyValidation.ok) {
      try {
        const listRes = await adminClient.auth.admin.listUsers({ page: 1, perPage: 50 });
        if (!listRes.error) {
          adminApiReady = true;
          const total = (listRes.data as { total?: number; users?: unknown[] } | null)?.total;
          userCount = typeof total === 'number' ? total : listRes.data?.users?.length ?? 0;
        } else {
          adminAuthErrorMsg = `Auth Admin API gagal: ${sanitizeSupabaseErrorMessage(listRes.error.message)}`;
        }
      } catch (err) {
        adminAuthErrorMsg = `Auth Admin API gagal: ${sanitizeSupabaseErrorMessage(
          err instanceof Error ? err.message : String(err)
        )}`;
      }
    } else if (!secretKeyValidation.ok) {
      adminAuthErrorMsg = 'Auth Admin API belum diuji karena validasi secret key gagal.';
    }

    const authOk = publishableAccepted && adminApiReady;
    const authLatency = Date.now() - authStart;
    let authMessage = '';
    if (authOk) {
      authMessage = `Layanan Supabase Auth & Admin API tersedia (${userCount ?? 0} user terdaftar).`;
    } else if (!publishableAccepted && adminApiReady) {
      authMessage = `Auth Admin API siap, namun publishable key gagal: ${publishableErrorMsg}`;
    } else if (publishableAccepted && !adminApiReady) {
      authMessage = `Endpoint Auth publik siap (${anonKeyKind}), namun ${adminAuthErrorMsg}`;
    } else {
      authMessage = [publishableErrorMsg, adminAuthErrorMsg].filter(Boolean).join(' ');
    }

    authService = {
      status: authOk ? 'passed' : 'failed',
      ok: authOk,
      latencyMs: authLatency,
      publishableKeyKind: anonKeyKind,
      publishableKeyAccepted: publishableAccepted,
      adminApiReady,
      userCount,
      message: authMessage,
    };
  }

  // =========================================================================
  // STAGE 4: SCHEMA VALIDATION (ALL 22 TABLES — ONLY RUNS IF CONNECTED & AUTHENTICATED)
  // =========================================================================
  let schemaValidation: SupabaseSchemaValidationResult;
  if (!dbConnectivity.ok) {
    schemaValidation = notTestedSchema('Validasi skema belum diuji karena koneksi ke database gagal.');
  } else if (!secretKeyValidation.ok || !adminClient) {
    schemaValidation = notTestedSchema('Validasi skema belum diuji karena validasi secret key gagal.');
  } else {
    const schemaStart = Date.now();
    const missingTables: string[] = [];
    const missingColumns: string[] = [];
    let unexpectedSchemaError: string | null = null;

    try {
      // Check all 22 required tables in small batches
      const batchSize = 5;
      for (let i = 0; i < REQUIRED_SUPABASE_TABLES.length; i += batchSize) {
        const batch = REQUIRED_SUPABASE_TABLES.slice(i, i + batchSize);
        const results = await Promise.all(
          batch.map(async (table) => {
            const res = await adminClient.from(table).select('*', { count: 'exact', head: true });
            return { table, error: res.error };
          })
        );
        for (const r of results) {
          if (r.error) {
            if (isMissingRelationError(r.error)) {
              missingTables.push(r.table);
            } else {
              unexpectedSchemaError = sanitizeSupabaseErrorMessage(r.error.message);
              missingTables.push(r.table);
            }
          }
        }
      }

      if (missingTables.length === 0) {
        const colResults = await Promise.all(
          CRITICAL_COLUMN_CHECKS.map(async (check) => {
            const { error: colErr } = await adminClient
              .from(check.table)
              .select(check.column, { head: true, count: 'exact' });
            return { check, error: colErr };
          })
        );
        for (const c of colResults) {
          if (c.error) {
            missingColumns.push(`${c.check.table}.${c.check.column}`);
          }
        }
      }

      const verifiedTablesCount = REQUIRED_SUPABASE_TABLES.length - missingTables.length;
      const schemaOk = missingTables.length === 0 && missingColumns.length === 0 && !unexpectedSchemaError;

      schemaValidation = {
        status: schemaOk ? 'passed' : 'failed',
        ok: schemaOk,
        tested: true,
        latencyMs: Date.now() - schemaStart,
        verifiedTablesCount,
        totalRequiredTables: REQUIRED_SUPABASE_TABLES.length,
        missingTables,
        missingColumns,
        message: schemaOk
          ? `Semua ${REQUIRED_SUPABASE_TABLES.length} tabel wajib dan kolom kunci terverifikasi.`
          : unexpectedSchemaError
          ? `Pemeriksaan skema mengalami kendala pada ${missingTables.length} tabel: ${unexpectedSchemaError}`
          : missingTables.length > 0
          ? `${verifiedTablesCount}/${REQUIRED_SUPABASE_TABLES.length} tabel ditemukan; ${missingTables.length} tabel belum dibuat. Jalankan SETUP_DATABASE.sql di Supabase SQL Editor.`
          : `Semua ${REQUIRED_SUPABASE_TABLES.length} tabel ditemukan, namun kolom berikut belum sesuai skema: ${missingColumns.join(', ')}. Jalankan ulang SETUP_DATABASE.sql.`,
      };
    } catch (err) {
      schemaValidation = {
        status: 'failed',
        ok: false,
        tested: true,
        latencyMs: Date.now() - schemaStart,
        verifiedTablesCount: 0,
        totalRequiredTables: REQUIRED_SUPABASE_TABLES.length,
        missingTables: [],
        missingColumns: [],
        message: `Gagal memvalidasi skema database: ${sanitizeSupabaseErrorMessage(
          err instanceof Error ? err.message : String(err)
        )}`,
      };
    }
  }

  const totalLatency = Date.now() - startedAt;
  const allOk =
    dbConnectivity.ok && secretKeyValidation.ok && authService.ok && schemaValidation.ok;
  const topMissing = schemaValidation.tested
    ? [
        ...schemaValidation.missingTables,
        ...schemaValidation.missingColumns.map((c) => `kolom:${c}`),
      ]
    : [];

  let summaryMessage = '';
  if (allOk) {
    summaryMessage = `Koneksi Supabase PostgreSQL & Auth aktif (${REQUIRED_SUPABASE_TABLES.length}/${REQUIRED_SUPABASE_TABLES.length} tabel terverifikasi, ${totalLatency}ms).`;
  } else if (!dbConnectivity.ok) {
    summaryMessage = dbConnectivity.message;
  } else if (!secretKeyValidation.ok) {
    summaryMessage = secretKeyValidation.message;
  } else if (!authService.ok) {
    summaryMessage = authService.message;
  } else {
    summaryMessage = schemaValidation.message;
  }

  return {
    configured: Boolean(origin && anonKeyKind !== 'missing' && serviceKeyKind !== 'missing'),
    ok: allOk,
    reachable: dbConnectivity.ok,
    authReady: authService.ok,
    schemaReady: schemaValidation.ok,
    latencyMs: totalLatency,
    url: origin,
    urlNormalizedFromPath: parsedUrl.normalizedFromPath,
    anonKeyKind,
    serviceKeyKind,
    missingTables: topMissing,
    message: summaryMessage,
    dbConnectivity,
    secretKeyValidation,
    authService,
    schemaValidation,
  };
}
