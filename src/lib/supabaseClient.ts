import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { UserProfile } from '../types';

let browserSupabaseClient: SupabaseClient | null = null;
let initializedKeySignature = '';

function isModernOpaquePublishableKey(key: string): boolean {
  return key.startsWith('sb_publishable_');
}

/**
 * Browser fetch wrapper that supports both modern `sb_publishable_*` keys and legacy anon JWTs:
 * - Always sends the `apikey` header.
 * - Never sends `sb_publishable_*` inside `Authorization: Bearer ...` (it is not a user JWT).
 * - Always preserves real authenticated user JWTs in `Authorization: Bearer ...`.
 */
function createBrowserSupabaseFetch(anonKey: string): typeof fetch {
  const opaquePublishable = isModernOpaquePublishableKey(anonKey);
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has('apikey')) {
      headers.set('apikey', anonKey);
    }

    if (opaquePublishable) {
      const authHeader = headers.get('Authorization');
      if (authHeader) {
        const match = authHeader.match(/^Bearer\s+(.+)$/i);
        const token = match?.[1]?.trim() || '';
        if (
          !token ||
          token === anonKey ||
          token.startsWith('sb_publishable_') ||
          token.startsWith('sb_secret_')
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

export function initBrowserSupabaseClient(
  supabaseUrl: string | null | undefined,
  supabaseAnonKey: string | null | undefined
): SupabaseClient | null {
  const url = (supabaseUrl || '').trim();
  const anonKey = (supabaseAnonKey || '').trim();

  // Strictly reject missing values or accidental server secret keys in the browser
  if (!url || !anonKey || anonKey.startsWith('sb_secret_')) {
    return null;
  }

  const signature = `${url}|${anonKey}`;
  if (browserSupabaseClient && initializedKeySignature === signature) {
    return browserSupabaseClient;
  }

  browserSupabaseClient = createClient(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
      storageKey: 'clipmedia-supabase-auth',
    },
    global: {
      fetch: createBrowserSupabaseFetch(anonKey),
    },
  });
  initializedKeySignature = signature;
  return browserSupabaseClient;
}

export function getBrowserSupabaseClient(): SupabaseClient | null {
  return browserSupabaseClient;
}

export async function getActiveSupabaseAccessToken(): Promise<string | null> {
  if (!browserSupabaseClient) return null;
  try {
    const { data, error } = await browserSupabaseClient.auth.getSession();
    if (error || !data.session?.access_token) {
      return null;
    }
    return data.session.access_token;
  } catch {
    return null;
  }
}

export type DirectProfileVerificationResult =
  | {
      ok: true;
      profile: UserProfile;
      workspace: { id: string; name: string; slug: string; is_primary: boolean };
    }
  | {
      ok: false;
      status: number;
      errorCode: string;
      errorCategory: string;
      message: string;
      endpoint: string;
    };

function classifyBrowserPostgrestError(
  err: { code?: string; message?: string; details?: string; hint?: string },
  table: string
): { status: number; errorCode: string; errorCategory: string; message: string; endpoint: string } {
  const code = (err.code || '').toUpperCase();
  const msg = (err.message || '').trim();
  const lower = `${msg} ${err.details || ''} ${err.hint || ''}`.toLowerCase();

  if (lower.includes('failed to fetch') || lower.includes('network') || lower.includes('fetch failed')) {
    return {
      status: 503,
      errorCode: 'SUPABASE_NETWORK_ERROR',
      errorCategory: 'network',
      message: `Koneksi jaringan ke Supabase gagal saat membaca ${table}: ${msg || 'Koneksi terputus.'}`,
      endpoint: `supabase.from('${table}')`,
    };
  }
  if (
    code === '42501' ||
    code === 'PGRST301' ||
    lower.includes('row-level security') ||
    lower.includes('permission denied') ||
    lower.includes('policy')
  ) {
    return {
      status: 403,
      errorCode: 'SUPABASE_RLS_ERROR',
      errorCategory: 'rls',
      message: `Kebijakan RLS Supabase menolak akses pada public.${table}: ${msg}`,
      endpoint: `supabase.from('${table}')`,
    };
  }
  if (code === '42P01' || code === '42703' || code === 'PGRST204' || code === 'PGRST205') {
    return {
      status: 500,
      errorCode: 'SUPABASE_SCHEMA_ERROR',
      errorCategory: 'schema',
      message: `Skema database Supabase tidak sesuai pada public.${table}: ${msg}`,
      endpoint: `supabase.from('${table}')`,
    };
  }
  return {
    status: 503,
    errorCode: code || 'SUPABASE_DB_ERROR',
    errorCategory: 'database',
    message: `Kesalahan database Supabase saat membaca public.${table}: ${msg || 'Tidak diketahui.'}`,
    endpoint: `supabase.from('${table}')`,
  };
}

/**
 * Retrieves and validates the authenticated Super Admin profile & active primary workspace
 * directly through the Supabase browser SDK under RLS (does not depend on /api/auth/me).
 */
export async function fetchVerifiedSuperAdminProfileDirect(
  supabase: SupabaseClient,
  userId: string
): Promise<DirectProfileVerificationResult> {
  // 1. Retrieve authenticated user's profile directly under RLS
  const { data: profileRow, error: profileErr } = await supabase
    .from('profiles')
    .select('id, workspace_id, full_name, email, role, is_super_admin, archived_at, created_at')
    .eq('id', userId)
    .maybeSingle();

  if (profileErr) {
    return { ok: false, ...classifyBrowserPostgrestError(profileErr, 'profiles') };
  }

  if (!profileRow) {
    return {
      ok: false,
      status: 403,
      errorCode: 'PROFILE_NOT_FOUND_OR_RLS',
      errorCategory: 'rls',
      message:
        'Autentikasi Supabase berhasil, namun baris profil Anda tidak terbaca dari public.profiles melalui RLS. Pastikan baris profil Super Admin ada untuk akun ini dan kebijakan RLS mengizinkan akses auth.uid().',
      endpoint: "supabase.from('profiles')",
    };
  }

  if (profileRow.archived_at) {
    return {
      ok: false,
      status: 403,
      errorCode: 'PROFILE_ARCHIVED',
      errorCategory: 'unauthorized_role',
      message: 'Profil akun ini telah diarsipkan (archived_at tidak NULL) dan tidak dapat mengakses ClipMedia.',
      endpoint: "supabase.from('profiles')",
    };
  }

  const role = String(profileRow.role || '').trim();
  const isSuper = role === 'super_admin' || Boolean(profileRow.is_super_admin);
  if (!isSuper) {
    return {
      ok: false,
      status: 403,
      errorCode: 'NOT_SUPER_ADMIN',
      errorCategory: 'unauthorized_role',
      message: `Akses ditolak. Akun ini memiliki role '${role || 'unknown'}' dan bukan Super Admin aktif.`,
      endpoint: "supabase.from('profiles')",
    };
  }

  const workspaceId = typeof profileRow.workspace_id === 'string' ? profileRow.workspace_id.trim() : '';
  if (!workspaceId) {
    return {
      ok: false,
      status: 403,
      errorCode: 'WORKSPACE_UNASSIGNED',
      errorCategory: 'inactive_workspace',
      message: 'Profil Super Admin belum dihubungkan ke workspace_id aktif di tabel public.profiles.',
      endpoint: "supabase.from('profiles')",
    };
  }

  // 2. Retrieve primary active workspace directly under RLS
  const { data: wsRow, error: wsErr } = await supabase
    .from('workspaces')
    .select('id, name, slug, is_primary, archived_at')
    .eq('id', workspaceId)
    .maybeSingle();

  if (wsErr) {
    return { ok: false, ...classifyBrowserPostgrestError(wsErr, 'workspaces') };
  }

  if (!wsRow) {
    return {
      ok: false,
      status: 403,
      errorCode: 'WORKSPACE_NOT_ACCESSIBLE',
      errorCategory: 'rls',
      message:
        'Workspace yang terhubung dengan profil Super Admin tidak terbaca melalui RLS pada public.workspaces.',
      endpoint: "supabase.from('workspaces')",
    };
  }

  if (wsRow.archived_at) {
    return {
      ok: false,
      status: 403,
      errorCode: 'WORKSPACE_ARCHIVED',
      errorCategory: 'inactive_workspace',
      message: 'Workspace yang terhubung dengan profil Super Admin sedang diarsipkan (archived_at tidak NULL).',
      endpoint: "supabase.from('workspaces')",
    };
  }

  if (!Boolean(wsRow.is_primary)) {
    return {
      ok: false,
      status: 403,
      errorCode: 'WORKSPACE_NOT_PRIMARY',
      errorCategory: 'inactive_workspace',
      message: 'Workspace yang terhubung dengan profil Super Admin bukan workspace utama aktif (is_primary = false).',
      endpoint: "supabase.from('workspaces')",
    };
  }

  return {
    ok: true,
    profile: {
      id: String(profileRow.id),
      workspace_id: workspaceId,
      full_name: String(profileRow.full_name || profileRow.email || 'Super Admin'),
      email: String(profileRow.email || ''),
      role: 'super_admin',
      created_at: profileRow.created_at ? String(profileRow.created_at) : undefined,
    },
    workspace: {
      id: String(wsRow.id),
      name: String(wsRow.name || 'ClipMedia Studio'),
      slug: String(wsRow.slug || ''),
      is_primary: Boolean(wsRow.is_primary),
    },
  };
}
