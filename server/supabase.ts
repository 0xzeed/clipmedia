import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';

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
] as const;

const CRITICAL_COLUMN_CHECKS: Array<{ table: string; column: string }> = [
  { table: 'profiles', column: 'password_hash' },
  { table: 'app_settings', column: 'production_url' },
  { table: 'webhook_endpoints', column: 'secret_masked' },
  { table: 'posts', column: 'source_type' },
  { table: 'media_assets', column: 'source_type' },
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
function createSupabaseAwareFetch(apiKey: string): typeof fetch {
  const opaqueNewKey = isNewOpaqueSupabaseKey(apiKey);
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has('apikey')) {
      headers.set('apikey', apiKey);
    }

    if (opaqueNewKey) {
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

    return fetch(input, {
      ...init,
      headers,
    });
  };
}

export function createSupabaseAnonClient(): SupabaseClient | null {
  const parsedUrl = parseAndNormalizeSupabaseUrl(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const anonKey = cleanEnvValue(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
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

export function createSupabaseAdminClient(): SupabaseClient | null {
  if (typeof window !== 'undefined') {
    throw new Error('createSupabaseAdminClient() hanya boleh dijalankan di server.');
  }

  const parsedUrl = parseAndNormalizeSupabaseUrl(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const serviceKey = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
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

  const parsedUrl = parseAndNormalizeSupabaseUrl(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const anonKey = cleanEnvValue(process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
  const serviceKey = cleanEnvValue(process.env.SUPABASE_SERVICE_ROLE_KEY);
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
  // STAGE 4: SCHEMA VALIDATION (ALL 20 TABLES — ONLY RUNS IF CONNECTED & AUTHENTICATED)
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
      // Check all 20 required tables in small batches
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
