import { useState } from 'react';
import { Lock, Moon, Play, Sun, AlertTriangle } from 'lucide-react';
import { ApiError, setAuthToken } from '../api';
import {
  fetchVerifiedSuperAdminProfileDirect,
  getBrowserSupabaseClient,
  initBrowserSupabaseClient,
} from '../lib/supabaseClient';
import type { InfraStatus, UserProfile } from '../types';

interface AuthGateProps {
  supabaseUrl?: string | null;
  supabaseAnonKey?: string | null;
  supabaseAuthConfigured?: boolean;
  supabaseProjectHost?: string | null;
  supabaseUrlError?: string | null;
  sessionNotice?: string | null;
  infra: InfraStatus;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onAuthenticated: (profile: UserProfile, productionUrl?: string | null) => void;
  onNavigatePublic?: (path: '/terms' | '/privacy') => void;
}

const ERROR_CATEGORY_LABELS: Record<string, string> = {
  auth: 'Autentikasi Gagal',
  rls: 'Kebijakan RLS Supabase',
  schema: 'Kesalahan Skema Database',
  database: 'Kesalahan Database Supabase',
  network: 'Kesalahan Jaringan / Proxy',
  config: 'Konfigurasi Supabase',
  missing_profile: 'Profil Tidak Ditemukan',
  unauthorized_role: 'Akses Super Admin Ditolak',
  inactive_workspace: 'Workspace Tidak Aktif',
};

const ERROR_SOURCE_LABELS: Record<string, string> = {
  supabase: 'Supabase',
  backend: 'Backend ClipMedia',
  hosting: 'Lingkungan Hosting / Proxy',
};

function classifySupabaseClientAuthError(err: { message?: string; status?: number; code?: string }): {
  message: string;
  code: string;
  category: string;
  status: number;
} {
  const msg = (err.message || '').trim();
  const lower = msg.toLowerCase();
  const codeLower = (err.code || '').toLowerCase();

  if (lower.includes('failed to fetch') || lower.includes('network') || lower.includes('fetch failed')) {
    return {
      message: `Gagal menghubungi layanan Supabase Auth: ${msg || 'Koneksi jaringan terputus.'}`,
      code: 'SUPABASE_NETWORK_ERROR',
      category: 'network',
      status: err.status || 503,
    };
  }
  if (codeLower === 'email_not_confirmed' || lower.includes('email not confirmed')) {
    return {
      message: 'Email akun Super Admin belum dikonfirmasi di Supabase Authentication.',
      code: 'EMAIL_NOT_CONFIRMED',
      category: 'auth',
      status: 403,
    };
  }
  if (
    codeLower === 'invalid_credentials' ||
    lower.includes('invalid login credentials') ||
    lower.includes('invalid email or password')
  ) {
    return {
      message: 'Email atau kata sandi Super Admin salah.',
      code: 'INVALID_CREDENTIALS',
      category: 'auth',
      status: 401,
    };
  }
  if (lower.includes('invalid api key') || lower.includes('no api key')) {
    return {
      message: `Konfigurasi kunci publik Supabase ditolak: ${msg}`,
      code: 'SUPABASE_CONFIG_ERROR',
      category: 'config',
      status: err.status || 503,
    };
  }
  return {
    message: msg || 'Autentikasi Supabase gagal.',
    code: err.code ? String(err.code).toUpperCase() : 'SUPABASE_AUTH_ERROR',
    category: 'auth',
    status: err.status || 401,
  };
}

export function AuthGate({
  supabaseUrl,
  supabaseAnonKey,
  supabaseAuthConfigured,
  supabaseProjectHost,
  supabaseUrlError,
  sessionNotice,
  infra,
  theme,
  onToggleTheme,
  onAuthenticated,
  onNavigatePublic,
}: AuthGateProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorState, setErrorState] = useState<{
    message: string;
    status?: number;
    errorCode?: string;
    endpoint?: string;
    source?: string;
    category?: string;
    projectHost?: string | null;
  } | null>(null);
  const [showInfraDetails, setShowInfraDetails] = useState(false);

  const authReady = Boolean(
    (supabaseAuthConfigured ?? infra.supabaseConfigured) &&
      supabaseUrl &&
      supabaseAnonKey &&
      !supabaseUrlError
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorState(null);
    setLoading(true);
    try {
      const supabase =
        getBrowserSupabaseClient() || initBrowserSupabaseClient(supabaseUrl, supabaseAnonKey);
      if (!supabase) {
        setErrorState({
          message:
            supabaseUrlError ||
            'Konfigurasi Supabase Auth belum lengkap (NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY).',
          status: 503,
          errorCode: 'SUPABASE_CONFIG_ERROR',
          endpoint: 'supabase.auth.signInWithPassword',
          source: 'backend',
          category: 'config',
          projectHost: supabaseProjectHost,
        });
        return;
      }

      // 1. Authenticate directly against Supabase Auth using signInWithPassword
      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
        email: email.trim().toLowerCase(),
        password,
      });

      if (authError || !authData.session?.access_token || !authData.user) {
        const classified = classifySupabaseClientAuthError(
          authError || { message: 'Sesi Supabase Auth tidak dikembalikan.' }
        );
        setErrorState({
          message: classified.message,
          status: classified.status,
          errorCode: classified.code,
          endpoint: 'supabase.auth.signInWithPassword',
          source: 'supabase',
          category: classified.category,
          projectHost: supabaseProjectHost,
        });
        return;
      }

      // 2. Retrieve & verify Super Admin profile and active primary workspace directly via Supabase SDK under RLS
      const directResult = await fetchVerifiedSuperAdminProfileDirect(supabase, authData.user.id);
      if (!directResult.ok) {
        setAuthToken(null);
        await supabase.auth.signOut().catch(() => undefined);
        setErrorState({
          message: directResult.message,
          status: directResult.status,
          errorCode: directResult.errorCode,
          endpoint: directResult.endpoint,
          source: 'supabase',
          category: directResult.errorCategory,
          projectHost: supabaseProjectHost,
        });
        return;
      }

      setAuthToken(authData.session.access_token);
      onAuthenticated(directResult.profile, null);
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorState({
          message: err.message,
          status: err.status,
          errorCode: err.errorCode,
          endpoint: err.endpoint,
          source: err.errorSource,
          category: err.errorCategory,
          projectHost: err.supabaseProjectHost,
        });
      } else {
        setErrorState({
          message: err instanceof Error ? err.message : 'Autentikasi gagal.',
          endpoint: 'supabase.auth.signInWithPassword',
          source: 'supabase',
          category: 'auth',
        });
      }
    } finally {
      setLoading(false);
    }
  };

  const infraItems = [
    { label: 'Supabase PostgreSQL & Auth', ok: infra.supabaseConfigured && !supabaseUrlError },
    { label: 'Cloudflare R2 Storage', ok: infra.r2Configured },
    { label: 'Enkripsi AES-256-GCM (TOKEN_ENCRYPTION_KEY)', ok: infra.encryptionKeyConfigured },
    { label: 'Otorisasi Cron Antrean (CRON_SECRET)', ok: infra.cronSecretConfigured },
  ];

  const activeCategoryLabel = errorState?.category
    ? ERROR_CATEGORY_LABELS[errorState.category] || 'Autentikasi Gagal'
    : null;

  return (
    <div className="min-h-screen bg-zinc-50 dark:bg-zinc-950 text-zinc-900 dark:text-zinc-100 flex flex-col">
      <header className="flex items-center justify-between px-6 py-4 border-b border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/60">
        <div className="flex items-center gap-2.5">
          <div className="w-7 h-7 rounded-md bg-yellow-400 text-zinc-950 flex items-center justify-center">
            <Play className="w-3.5 h-3.5 fill-current" />
          </div>
          <span className="text-base font-bold tracking-tight">ClipMedia</span>
        </div>
        <button
          type="button"
          onClick={onToggleTheme}
          className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-md border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
        >
          {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          <span>{theme === 'dark' ? 'Mode Terang' : 'Mode Gelap'}</span>
        </button>
      </header>

      <main className="flex-1 flex items-center justify-center p-6">
        <div className="w-full max-w-md space-y-5">
          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl p-6 space-y-5">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-xs font-medium text-amber-700 dark:text-yellow-400">
                <Lock className="w-3.5 h-3.5" />
                <span>Akses Pribadi Super Admin</span>
              </div>
              <h1 className="text-xl font-bold tracking-tight text-balance">Masuk ke ClipMedia</h1>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">
                Masuk menggunakan akun Super Admin Supabase Auth Anda. Pendaftaran publik dan pembuatan akun otomatis dinonaktifkan secara permanen.
              </p>
            </div>

            {!authReady && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  {supabaseUrlError || (
                    <>
                      Supabase Auth belum dikonfigurasi pada environment server. Pasang{' '}
                      <code className="font-mono">NEXT_PUBLIC_SUPABASE_URL</code> dan{' '}
                      <code className="font-mono">NEXT_PUBLIC_SUPABASE_ANON_KEY</code> untuk mengaktifkan login Super Admin.
                    </>
                  )}
                </span>
              </div>
            )}

            {(errorState || sessionNotice) && (
              <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 space-y-1.5">
                {activeCategoryLabel && (
                  <p className="font-semibold text-red-800 dark:text-red-200">{activeCategoryLabel}</p>
                )}
                <p className="break-words">{errorState?.message || sessionNotice}</p>
                {errorState && (errorState.errorCode || errorState.endpoint || errorState.source) && (
                  <p className="text-[11px] font-mono text-red-700/80 dark:text-red-300/80 break-all">
                    {[
                      errorState.source ? `Sumber: ${ERROR_SOURCE_LABELS[errorState.source] || errorState.source}` : null,
                      errorState.status ? `HTTP ${errorState.status}` : null,
                      errorState.errorCode || null,
                      errorState.endpoint || null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                )}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1.5">
                  Email Super Admin
                </label>
                <input
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="owner@domain.com"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 focus:outline-none focus:ring-2 focus:ring-yellow-400"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1.5">
                  Kata Sandi
                </label>
                <input
                  type="password"
                  required
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Masukkan kata sandi akun Supabase Auth"
                  className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 focus:outline-none focus:ring-2 focus:ring-yellow-400"
                />
              </div>

              <button
                type="submit"
                disabled={loading || !authReady}
                className="w-full py-2.5 px-4 text-sm font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 transition-colors disabled:opacity-50"
              >
                {loading ? 'Memverifikasi...' : 'Masuk sebagai Super Admin'}
              </button>
            </form>

            {supabaseProjectHost && (
              <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 flex items-center justify-between text-[11px] text-zinc-500">
                <span>Project Supabase</span>
                <span className="font-mono-tabular truncate max-w-[240px]" title={supabaseProjectHost}>
                  {supabaseProjectHost}
                </span>
              </div>
            )}
          </div>

          {infra.missingMandatoryVars.length > 0 && (
            <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-xl p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 text-xs font-medium text-amber-700 dark:text-yellow-400">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                  <span>Konfigurasi Infrastruktur Belum Lengkap</span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowInfraDetails((v) => !v)}
                  className="text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 underline"
                >
                  {showInfraDetails ? 'Sembunyikan' : 'Lihat Detail'}
                </button>
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400">
                {infra.missingMandatoryVars.length} variabel infrastruktur wajib belum diisi pada environment server.
              </p>
              {showInfraDetails && (
                <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-1.5">
                  {infraItems.map((item) => (
                    <div key={item.label} className="flex items-center justify-between text-xs">
                      <span className="text-zinc-600 dark:text-zinc-400">{item.label}</span>
                      <span
                        className={
                          item.ok
                            ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                            : 'text-amber-700 dark:text-yellow-400 font-medium'
                        }
                      >
                        {item.ok ? 'Siap' : 'Belum Diatur'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </main>

      <footer className="border-t border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/40 px-6 py-4">
        <div className="max-w-5xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-zinc-500 dark:text-zinc-400">
          <span>ClipMedia</span>
          <nav className="flex items-center gap-4" aria-label="Legal">
            <a
              href="/terms"
              onClick={(e) => {
                if (!onNavigatePublic || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                  return;
                }
                e.preventDefault();
                onNavigatePublic('/terms');
              }}
              className="hover:text-zinc-900 dark:hover:text-zinc-100 hover:underline underline-offset-4 transition-colors"
            >
              Terms of Service
            </a>
            <span aria-hidden="true">·</span>
            <a
              href="/privacy"
              onClick={(e) => {
                if (!onNavigatePublic || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
                  return;
                }
                e.preventDefault();
                onNavigatePublic('/privacy');
              }}
              className="hover:text-zinc-900 dark:hover:text-zinc-100 hover:underline underline-offset-4 transition-colors"
            >
              Privacy Policy
            </a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
