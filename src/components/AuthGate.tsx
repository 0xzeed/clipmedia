import { useState } from 'react';
import { Lock, Moon, Play, Sun, AlertTriangle, Info } from 'lucide-react';
import { apiRequest, setAuthToken } from '../api';
import type { InfraStatus, UserProfile } from '../types';

interface AuthGateProps {
  initialized: boolean;
  sessionNotice?: string | null;
  infra: InfraStatus;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onAuthenticated: (profile: UserProfile) => void;
}

export function AuthGate({
  initialized,
  sessionNotice,
  infra,
  theme,
  onToggleTheme,
  onAuthenticated,
}: AuthGateProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showInfraDetails, setShowInfraDetails] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res = await apiRequest<{ token: string; profile: UserProfile }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      setAuthToken(res.token);
      onAuthenticated(res.profile);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Autentikasi gagal.');
    } finally {
      setLoading(false);
    }
  };

  const infraItems = [
    { label: 'Supabase PostgreSQL & Auth', ok: infra.supabaseConfigured },
    { label: 'Cloudflare R2 Storage', ok: infra.r2Configured },
    { label: 'Enkripsi AES-256-GCM (TOKEN_ENCRYPTION_KEY)', ok: infra.encryptionKeyConfigured },
    { label: 'Otorisasi Cron Antrean (CRON_SECRET)', ok: infra.cronSecretConfigured },
  ];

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
                Masuk menggunakan akun Super Admin Supabase Auth yang telah diberi akses di database. Pendaftaran publik dan pembuatan akun otomatis dinonaktifkan secara permanen.
              </p>
            </div>

            {infra.supabaseConfigured && !initialized && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                <Info className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  Belum ada profil Super Admin aktif yang terdeteksi di database. Buat akun di Supabase Authentication lalu jalankan skrip SQL penetapan Super Admin terlebih dahulu.
                </span>
              </div>
            )}

            {!infra.supabaseConfigured && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  Supabase belum dikonfigurasi pada environment server. Pasang{' '}
                  <code className="font-mono">NEXT_PUBLIC_SUPABASE_URL</code>,{' '}
                  <code className="font-mono">NEXT_PUBLIC_SUPABASE_ANON_KEY</code>, dan{' '}
                  <code className="font-mono">SUPABASE_SERVICE_ROLE_KEY</code> untuk mengaktifkan login Super Admin.
                </span>
              </div>
            )}

            {(error || sessionNotice) && (
              <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
                {error || sessionNotice}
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
                disabled={loading || !infra.supabaseConfigured}
                className="w-full py-2.5 px-4 text-sm font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 transition-colors disabled:opacity-50"
              >
                {loading ? 'Memverifikasi...' : 'Masuk sebagai Super Admin'}
              </button>
            </form>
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
    </div>
  );
}
