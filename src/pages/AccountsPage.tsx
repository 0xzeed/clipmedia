import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  FolderPlus,
  Link2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Star,
  Trash2,
  Unlink,
} from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from '../components/PlatformIcons';
import type { AccountGroup, PageId, PlatformId, SocialAccount } from '../types';

export function AccountsPage({
  onNavigate,
  timezone,
}: {
  onNavigate: (page: PageId) => void;
  timezone: string;
}) {
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [oauthReady, setOauthReady] = useState(false);
  const [loading, setLoading] = useState(true);
  const [groupName, setGroupName] = useState('');
  const [groupDesc, setGroupDesc] = useState('');
  const [groupMemberIds, setGroupMemberIds] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testingAccountId, setTestingAccountId] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{
        accounts: SocialAccount[];
        groups: AccountGroup[];
        oauthReady?: boolean;
      }>('/api/accounts');
      setAccounts(Array.isArray(res?.accounts) ? res.accounts : []);
      setGroups(Array.isArray(res?.groups) ? res.groups : []);
      setOauthReady(Boolean(res?.oauthReady));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat daftar akun.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) {
        return;
      }
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        setNotice(event.data.message || 'Akun berhasil dihubungkan ulang.');
        void load();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        setError(event.data.message || 'Otorisasi OAuth gagal.');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const handleReconnect = async (platform: PlatformId, accountId: string) => {
    setError(null);
    try {
      const res = await apiRequest<{ url: string }>(
        `/api/integrations/${platform}/oauth-url?reconnectAccountId=${encodeURIComponent(accountId)}`
      );
      const win = window.open(res.url, 'clipmedia_oauth', 'width=600,height=720');
      if (!win) {
        setError('Popup diblokir browser. Izinkan popup untuk melanjutkan otorisasi.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memulai OAuth.');
    }
  };

  const handleToggleDefault = async (accountId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/accounts/${accountId}/default`, { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status akun default.');
    }
  };

  const handleTestAccount = async (accountId: string) => {
    setError(null);
    setNotice(null);
    setTestingAccountId(accountId);
    try {
      const res = await apiRequest<{ ok: boolean; status: string; message: string; refreshed?: boolean }>(
        `/api/accounts/${accountId}/test`,
        { method: 'POST' }
      );
      if (res.ok) {
        setNotice(res.message || 'Koneksi akun terverifikasi aktif.');
      } else {
        setError(res.message || 'Verifikasi koneksi akun gagal.');
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memeriksa koneksi akun.');
    } finally {
      setTestingAccountId(null);
    }
  };

  const handleDisconnect = async (accountId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/accounts/${accountId}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memutuskan akun.');
    }
  };

  const handleCreateGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim()) return;
    setError(null);
    try {
      await apiRequest('/api/account-groups', {
        method: 'POST',
        body: JSON.stringify({
          name: groupName.trim(),
          description: groupDesc.trim(),
          accountIds: groupMemberIds,
        }),
      });
      setGroupName('');
      setGroupDesc('');
      setGroupMemberIds([]);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat grup akun.');
    }
  };

  const handleDeleteGroup = async (groupId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/account-groups/${groupId}`, { method: 'DELETE' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus grup akun.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Akun Media Sosial & Grup</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Kelola akun terhubung per platform serta buat grup akun untuk distribusi otomatis.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={load}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Segarkan</span>
          </button>
          <button
            type="button"
            disabled={!oauthReady}
            onClick={() => onNavigate('integrations')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
          >
            <Link2 className="w-3.5 h-3.5" />
            <span>Hubungkan Akun Baru</span>
          </button>
        </div>
      </div>

      {!oauthReady && !loading && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-yellow-950/30 border border-amber-300 dark:border-yellow-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs">
            <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-yellow-400 shrink-0 mt-0.5" />
            <span>
              Koneksi akun OAuth dinonaktifkan hingga URL Produksi HTTPS tepercaya dikonfigurasi di Pengaturan.
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('settings')}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 shrink-0"
          >
            Atur URL Produksi
          </button>
        </div>
      )}

      {error && (
        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}

      {/* Connected Accounts */}
      <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
        <h2 className="text-sm font-semibold">Akun Terhubung ({accounts.length})</h2>

        {loading && accounts.length === 0 ? (
          <p className="text-xs text-zinc-500">Memuat daftar akun...</p>
        ) : accounts.length === 0 ? (
          <div className="py-10 text-center space-y-3 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-lg">
            <p className="text-sm font-medium">Belum ada akun media sosial yang terhubung</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
              Konfigurasikan Client ID & Client Secret di halaman Integrasi terlebih dahulu, lalu hubungkan akun YouTube, TikTok, Facebook, atau Instagram Anda melalui OAuth resmi.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('integrations')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
            >
              <span>Buka Halaman Integrasi</span>
            </button>
          </div>
        ) : (
          <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {accounts.map((acc) => (
              <div
                key={acc.id}
                className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-9 h-9 rounded-lg bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0">
                    <PlatformIcon platform={acc.platform} className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold truncate">{acc.display_name}</p>
                      {acc.is_default === 1 && (
                        <span className="text-[11px] font-medium text-amber-700 dark:text-yellow-400">
                          · Default
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
                      {platformLabel(acc.platform)} · @{acc.username || acc.platform_account_id} · Kedaluwarsa:{' '}
                      {acc.token_expires_at ? formatDateId(acc.token_expires_at, timezone) : 'Tidak dibatasi / jangka panjang'}
                    </p>
                    {acc.last_error && acc.connection_status !== 'Connected' && (
                      <p className="text-xs text-orange-700 dark:text-orange-400 mt-0.5 line-clamp-2">
                        {acc.last_error}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <StatusIndicator status={acc.connection_status} />
                  <button
                    type="button"
                    disabled={testingAccountId === acc.id}
                    onClick={() => void handleTestAccount(acc.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                  >
                    {testingAccountId === acc.id ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <ShieldCheck className="w-3 h-3" />
                    )}
                    <span>Periksa</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleToggleDefault(acc.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <Star className={`w-3 h-3 ${acc.is_default ? 'text-yellow-500 fill-current' : ''}`} />
                    <span>{acc.is_default ? 'Default' : 'Jadikan Default'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!oauthReady}
                    onClick={() => void handleReconnect(acc.platform, acc.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                  >
                    <RefreshCw className="w-3 h-3" />
                    <span>Hubungkan Ulang</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDisconnect(acc.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                  >
                    <Unlink className="w-3 h-3" />
                    <span>Putuskan</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Account Groups */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <form
          onSubmit={handleCreateGroup}
          className="lg:col-span-5 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4"
        >
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <FolderPlus className="w-4 h-4 text-zinc-500" />
            <span>Buat Grup Akun</span>
          </h2>
          <div>
            <label className="block text-xs font-medium mb-1">Nama Grup</label>
            <input
              type="text"
              required
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="Contoh: Channel Podcast Utama"
              className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">Deskripsi (Opsional)</label>
            <input
              type="text"
              value={groupDesc}
              onChange={(e) => setGroupDesc(e.target.value)}
              placeholder="Kumpulan akun untuk distribusi klip harian"
              className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1.5">Anggota Akun</label>
            {accounts.length === 0 ? (
              <p className="text-xs text-zinc-500">Hubungkan akun terlebih dahulu untuk ditambahkan ke grup.</p>
            ) : (
              <div className="space-y-1.5 max-h-44 overflow-y-auto border border-zinc-200 dark:border-zinc-800 rounded-lg p-2">
                {accounts.map((acc) => (
                  <label key={acc.id} className="flex items-center gap-2 text-xs cursor-pointer py-1">
                    <input
                      type="checkbox"
                      checked={groupMemberIds.includes(acc.id)}
                      onChange={() =>
                        setGroupMemberIds((prev) =>
                          prev.includes(acc.id) ? prev.filter((x) => x !== acc.id) : [...prev, acc.id]
                        )
                      }
                    />
                    <PlatformIcon platform={acc.platform} className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{acc.display_name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <button
            type="submit"
            disabled={!groupName.trim()}
            className="w-full py-2 px-3 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-yellow-400 text-white dark:text-zinc-950 disabled:opacity-50"
          >
            Simpan Grup Akun
          </button>
        </form>

        <div className="lg:col-span-7 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <h2 className="text-sm font-semibold">Daftar Grup Akun ({groups.length})</h2>
          {groups.length === 0 ? (
            <p className="text-xs text-zinc-500 py-8 text-center">
              Belum ada grup akun. Grup memudahkan agen Muse atau Anda memilih banyak channel sekaligus.
            </p>
          ) : (
            <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {groups.map((g) => (
                <div key={g.id} className="py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold truncate">{g.name}</p>
                    <p className="text-xs text-zinc-500 truncate">
                      {g.memberIds.length} akun anggota {g.description ? `· ${g.description}` : ''}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleDeleteGroup(g.id)}
                    className="p-1.5 rounded-lg text-zinc-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    aria-label="Hapus Grup"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
