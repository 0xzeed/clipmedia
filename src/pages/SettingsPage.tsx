import { useEffect, useState } from 'react';
import { Activity, Check, Copy, Database, ExternalLink, HardDrive, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { apiRequest, formatBytes, formatDateId } from '../api';
import { ApiKeyManager } from '../components/ApiKeyManager';
import type {
  AccountGroup,
  AppSettings,
  CaptionTemplate,
  EncryptionKeyCheckResult,
  InfraStatus,
  InfraTestResponse,
  MediaAssetItem,
  Phase4FeatureFlags,
  R2CorsRule,
  SupabaseSyncResult,
  SyncParityReport,
  UserProfile,
} from '../types';

export function SettingsPage({
  theme,
  onChangeTheme,
  onSettingsUpdated,
}: {
  theme: 'light' | 'dark';
  onChangeTheme: (mode: 'light' | 'dark') => void;
  onSettingsUpdated: (appName: string, timezone: string, productionUrl: string | null) => void;
}) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [infra, setInfra] = useState<InfraStatus | null>(null);
  const [encryptionKeyCheck, setEncryptionKeyCheck] = useState<EncryptionKeyCheckResult | null>(null);
  const [r2CorsPolicy, setR2CorsPolicy] = useState<R2CorsRule[]>([]);
  const [infraTestResult, setInfraTestResult] = useState<InfraTestResponse | null>(null);
  const [testingInfra, setTestingInfra] = useState(false);
  const [syncingDb, setSyncingDb] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [copiedCors, setCopiedCors] = useState(false);
  const [previewOrigin, setPreviewOrigin] = useState<string>('');
  const [previewVideoModal, setPreviewVideoModal] = useState<{ filename: string; url: string } | null>(null);
  const [templates, setTemplates] = useState<CaptionTemplate[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [media, setMedia] = useState<MediaAssetItem[]>([]);
  const [tplName, setTplName] = useState('');
  const [tplCaption, setTplCaption] = useState('');
  const [tplTags, setTplTags] = useState('');
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [phase4Flags, setPhase4Flags] = useState<Phase4FeatureFlags>({
    contentPipeline: true,
    interactiveContentCards: true,
    revisionWorkflow: true,
    batchPublishing: true,
    contentCalendar: true,
  });
  const [savingPhase4Flags, setSavingPhase4Flags] = useState(false);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [setRes, accRes, medRes] = await Promise.allSettled([
        apiRequest<{
          settings: AppSettings;
          templates: CaptionTemplate[];
          profile: UserProfile;
          infra: InfraStatus;
          encryptionKeyCheck?: EncryptionKeyCheckResult;
          r2CorsPolicy?: R2CorsRule[];
          previewOrigin?: string;
        }>('/api/settings'),
        apiRequest<{ groups: AccountGroup[] }>('/api/accounts'),
        apiRequest<{ media: MediaAssetItem[] }>('/api/media'),
      ]);

      if (setRes.status === 'fulfilled' && setRes.value.settings) {
        setSettings(setRes.value.settings);
        setTemplates(Array.isArray(setRes.value.templates) ? setRes.value.templates : []);
        setProfile(setRes.value.profile || null);
        setInfra(setRes.value.infra || null);
        setEncryptionKeyCheck(setRes.value.encryptionKeyCheck ?? null);
        setR2CorsPolicy(Array.isArray(setRes.value.r2CorsPolicy) ? setRes.value.r2CorsPolicy : []);
        setPreviewOrigin(setRes.value.previewOrigin || window.location.origin);
      } else {
        const reason =
          setRes.status === 'rejected'
            ? setRes.reason instanceof Error
              ? setRes.reason.message
              : 'Gagal memuat pengaturan workspace.'
            : 'Data pengaturan workspace tidak tersedia.';
        setError(reason);
      }

      if (accRes.status === 'fulfilled') {
        setGroups(Array.isArray(accRes.value?.groups) ? accRes.value.groups : []);
      }
      if (medRes.status === 'fulfilled') {
        setMedia(Array.isArray(medRes.value?.media) ? medRes.value.media : []);
      }
      apiRequest<{ flags?: Phase4FeatureFlags }>('/api/settings/phase4-flags')
        .then((res) => {
          if (res?.flags) setPhase4Flags(res.flags);
        })
        .catch(() => undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat pengaturan.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; productionUrl?: string | null }>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({
          appName: settings.app_name,
          productionUrl: settings.production_url?.trim() || null,
          timezone: settings.timezone,
          defaultPublishIntervalMinutes: settings.default_publish_interval_minutes,
          defaultAccountGroupId: settings.default_account_group_id || null,
          defaultMaxRetries: settings.default_max_retries,
          retryBackoffSeconds: settings.retry_backoff_seconds,
          defaultRetentionHours: settings.default_retention_hours,
          failedRetentionHours: settings.failed_retention_hours,
          autoCleanupEnabled: Boolean(settings.auto_cleanup_enabled),
          themeMode: theme,
        }),
      });
      const savedProdUrl = res.productionUrl ?? null;
      setSettings({ ...settings, production_url: savedProdUrl });
      onSettingsUpdated(settings.app_name, settings.timezone, savedProdUrl);
      setNotice('Pengaturan workspace berhasil disimpan.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan pengaturan.');
    }
  };

  const handleSavePhase4Flags = async () => {
    setSavingPhase4Flags(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; flags: Phase4FeatureFlags }>('/api/settings/phase4-flags', {
        method: 'PUT',
        body: JSON.stringify(phase4Flags),
      });
      if (res?.flags) setPhase4Flags(res.flags);
      setNotice('Pengaturan fitur Control Center (Phase 4) berhasil disimpan.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan pengaturan Phase 4.');
    } finally {
      setSavingPhase4Flags(false);
    }
  };

  const handleCreateTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tplName.trim()) return;
    setError(null);
    setNotice(null);
    try {
      await apiRequest('/api/templates', {
        method: 'POST',
        body: JSON.stringify({ name: tplName.trim(), captionBody: tplCaption, hashtags: tplTags }),
      });
      setTplName('');
      setTplCaption('');
      setTplTags('');
      setNotice('Template caption berhasil disimpan.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan template caption.');
    }
  };

  const handleCleanupStorage = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ deletedCount: number }>('/api/media/cleanup', { method: 'POST' });
      setNotice(`${res.deletedCount} file video sementara yang tidak lagi terpakai telah dibersihkan.`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membersihkan penyimpanan media.');
    }
  };

  const handleTestInfra = async () => {
    setTestingInfra(true);
    setError(null);
    setSyncMessage(null);
    try {
      const result = await apiRequest<InfraTestResponse>('/api/infra/test', { method: 'POST' });
      setInfraTestResult(result);
      setInfra(result.infra);
      setEncryptionKeyCheck(result.encryptionKey);
      setR2CorsPolicy(result.r2CorsPolicy);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menguji koneksi infrastruktur.');
    } finally {
      setTestingInfra(false);
    }
  };

  const handleSyncToSupabase = async () => {
    setSyncingDb(true);
    setError(null);
    setSyncMessage(null);
    try {
      const res = await apiRequest<{
        syncedAt: string;
        syncResult: SupabaseSyncResult;
        syncParity: SyncParityReport;
      }>('/api/infra/sync', { method: 'POST' });
      setSyncMessage(res.syncResult.message);
      setInfraTestResult((prev) => (prev ? { ...prev, syncParity: res.syncParity } : prev));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyinkronkan data ke Supabase.');
    } finally {
      setSyncingDb(false);
    }
  };

  const handleOpenMediaPreview = async (assetId: string, filename: string) => {
    setError(null);
    try {
      const res = await apiRequest<{ ok: boolean; previewUrl: string | null; message?: string }>(
        `/api/media/${assetId}/preview-url`
      );
      if (!res.ok || !res.previewUrl) {
        setError(res.message || 'Pratinjau media tidak tersedia.');
        return;
      }
      setPreviewVideoModal({ filename, url: res.previewUrl });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengambil signed preview URL.');
    }
  };

  const handleDeleteMediaAsset = async (assetId: string) => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/media/${assetId}`, { method: 'DELETE' });
      setNotice('File media berhasil dihapus dari penyimpanan.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus file media.');
    }
  };

  const handleCopyCors = async () => {
    const json = JSON.stringify(r2CorsPolicy, null, 2);
    await navigator.clipboard.writeText(json);
    setCopiedCors(true);
    setTimeout(() => setCopiedCors(false), 2000);
  };

  if (loading && !settings) {
    return <div className="text-xs text-zinc-500">Memuat pengaturan...</div>;
  }

  if (!settings) {
    return (
      <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3 max-w-lg">
        <h2 className="text-sm font-semibold">Gagal Memuat Pengaturan</h2>
        <p className="text-xs text-red-600 dark:text-red-400">
          {error || 'Terjadi kendala saat mengambil konfigurasi workspace.'}
        </p>
        <button
          type="button"
          onClick={() => void loadAll()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Muat Ulang Pengaturan</span>
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold tracking-tight">Pengaturan Workspace & Penyimpanan</h1>
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Konfigurasikan zona waktu, interval jadwal, kebijakan retry, retensi penyimpanan sementara, serta template caption.
        </p>
      </div>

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

      <form onSubmit={handleSaveSettings} className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <h2 className="text-sm font-semibold">Umum & Tampilan</h2>
          <div>
            <label className="block text-xs font-medium mb-1">Nama Aplikasi</label>
            <input
              type="text"
              value={settings.app_name}
              onChange={(e) => setSettings({ ...settings, app_name: e.target.value })}
              className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">
              URL Produksi (Untuk Callback OAuth & Integrasi Eksternal)
            </label>
            <input
              type="url"
              value={settings.production_url || ''}
              onChange={(e) => setSettings({ ...settings, production_url: e.target.value || null })}
              placeholder="https://clipmedia.domainanda.com (opsional saat preview)"
              className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
            />
            <p className="mt-1 text-[11px] text-zinc-500 leading-relaxed">
              Origin preview terdeteksi otomatis (<span className="font-mono-tabular">{previewOrigin}</span>).
              OAuth 2.0 dan integrasi eksternal dinonaktifkan hingga URL Produksi HTTPS tepercaya diisi di sini.
            </p>
          </div>
          {profile && (
            <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs space-y-1">
              <p className="font-semibold">{profile.full_name}</p>
              <p className="text-zinc-500">
                {profile.email} · Peran: {profile.role === 'super_admin' ? 'Super Admin' : profile.role} · Mode pribadi satu pemilik (pendaftaran publik dinonaktifkan)
              </p>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium mb-1">Zona Waktu Default</label>
              <select
                value={settings.timezone}
                onChange={(e) => setSettings({ ...settings, timezone: e.target.value })}
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="Asia/Jakarta">Asia/Jakarta (WIB)</option>
                <option value="Asia/Makassar">Asia/Makassar (WITA)</option>
                <option value="Asia/Jayapura">Asia/Jayapura (WIT)</option>
                <option value="UTC">UTC</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Tema Antarmuka</label>
              <div className="grid grid-cols-2 gap-1.5">
                {(['light', 'dark'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => onChangeTheme(m)}
                    className={`py-2 text-xs font-medium rounded-lg border ${
                      theme === m
                        ? 'bg-yellow-400/20 border-yellow-400 text-zinc-950 dark:text-yellow-300'
                        : 'border-zinc-200 dark:border-zinc-800'
                    }`}
                  >
                    {m === 'light' ? 'Terang' : 'Gelap'}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium mb-1">Interval Publikasi Default (Menit)</label>
              <input
                type="number"
                min={1}
                max={1440}
                value={settings.default_publish_interval_minutes}
                onChange={(e) =>
                  setSettings({
                    ...settings,
                    default_publish_interval_minutes: Number(e.target.value) || 30,
                  })
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Grup Akun Default</label>
              <select
                value={settings.default_account_group_id || ''}
                onChange={(e) =>
                  setSettings({ ...settings, default_account_group_id: e.target.value || null })
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="">Tidak ada</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <h2 className="text-sm font-semibold">Retry Antrean & Retensi Penyimpanan Sementara</h2>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium mb-1">Maksimal Retry Otomatis</label>
              <input
                type="number"
                min={0}
                max={10}
                value={settings.default_max_retries}
                onChange={(e) =>
                  setSettings({ ...settings, default_max_retries: Number(e.target.value) || 0 })
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Jeda Backoff Awal (Detik)</label>
              <input
                type="number"
                min={10}
                max={3600}
                value={settings.retry_backoff_seconds}
                onChange={(e) =>
                  setSettings({ ...settings, retry_backoff_seconds: Number(e.target.value) || 60 })
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium mb-1">Retensi Standar (Jam)</label>
              <select
                value={[24, 72, 168].includes(settings.default_retention_hours) ? settings.default_retention_hours : 'custom'}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v !== 'custom') {
                    setSettings({ ...settings, default_retention_hours: Number(v) });
                  }
                }}
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value={24}>24 Jam (1 Hari)</option>
                <option value={72}>72 Jam (3 Hari)</option>
                <option value={168}>168 Jam (7 Hari)</option>
                <option value="custom">Kustom ({settings.default_retention_hours} jam)</option>
              </select>
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Retensi Job Gagal (Jam)</label>
              <input
                type="number"
                min={1}
                max={720}
                value={settings.failed_retention_hours}
                onChange={(e) =>
                  setSettings({ ...settings, failed_retention_hours: Number(e.target.value) || 168 })
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs cursor-pointer">
            <input
              type="checkbox"
              checked={Boolean(settings.auto_cleanup_enabled)}
              onChange={(e) =>
                setSettings({ ...settings, auto_cleanup_enabled: e.target.checked ? 1 : 0 })
              }
            />
            <span>Hapus file video sementara otomatis setelah seluruh job target selesai</span>
          </label>

          <button
            type="submit"
            className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
          >
            <Save className="w-3.5 h-3.5" />
            <span>Simpan Pengaturan</span>
          </button>
        </div>
      </form>

      {/* Phase 4 Control Center Feature Flags */}
      <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold">Fitur Control Center Produksi Konten (Phase 4)</h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Aktifkan atau nonaktifkan fitur Phase 4 secara independen tanpa mengganggu workflow Phase 1–3 yang berjalan.
            </p>
          </div>
          <button
            type="button"
            disabled={savingPhase4Flags}
            onClick={() => void handleSavePhase4Flags()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50 shrink-0"
          >
            <Save className="w-3.5 h-3.5" />
            <span>{savingPhase4Flags ? 'Menyimpan...' : 'Simpan Pengaturan Phase 4'}</span>
          </button>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 text-xs">
          {(
            [
              {
                key: 'contentPipeline',
                label: 'Pipeline Konten & Proyek',
                desc: 'Papan Kanban produksi, proyek, dan versi media v1/v2/v3.',
              },
              {
                key: 'interactiveContentCards',
                label: 'Kartu Konten Interaktif Telegram',
                desc: 'Kirim kartu review interaktif + tombol aksi saat agen selesai.',
              },
              {
                key: 'revisionWorkflow',
                label: 'Alur Revisi Terstruktur',
                desc: 'Kirim revisi terhubung versi media ke antrean tugas AI Agent.',
              },
              {
                key: 'batchPublishing',
                label: 'Publikasi Batch & Interval',
                desc: 'Kelompokkan beberapa konten untuk review & jadwal berjeda.',
              },
              {
                key: 'contentCalendar',
                label: 'Kalender Konten & Deteksi Konflik',
                desc: 'Tampilan kalender, drag-reschedule, dan saran slot kosong.',
              },
            ] as Array<{ key: keyof Phase4FeatureFlags; label: string; desc: string }>
          ).map((item) => (
            <label
              key={item.key}
              className="flex items-start gap-2.5 p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 cursor-pointer"
            >
              <input
                type="checkbox"
                checked={phase4Flags[item.key]}
                onChange={(e) => setPhase4Flags((prev) => ({ ...prev, [item.key]: e.target.checked }))}
                className="mt-0.5"
              />
              <span className="space-y-0.5">
                <span className="block font-medium text-zinc-900 dark:text-zinc-100">{item.label}</span>
                <span className="block text-[11px] text-zinc-500">{item.desc}</span>
              </span>
            </label>
          ))}
        </div>
      </div>

      {/* API Key Management */}
      <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
        <ApiKeyManager timezone={settings.timezone} groups={groups} />
      </div>

      {/* Temporary Storage Management */}
      <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <HardDrive className="w-4 h-4 text-zinc-500" />
            <span>Manajemen Penyimpanan Sementara ({media.filter((m) => !m.deleted_at).length} file aktif)</span>
          </h2>
          <button
            type="button"
            onClick={() => void handleCleanupStorage()}
            className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            Bersihkan Penyimpanan Sekarang
          </button>
        </div>

        {media.length === 0 ? (
          <p className="text-xs text-zinc-500">Belum ada file media sementara yang tercatat.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-800 text-zinc-500">
                  <th className="py-2 pr-3">File</th>
                  <th className="py-2 px-3">Ukuran</th>
                  <th className="py-2 px-3">Provider</th>
                  <th className="py-2 px-3">Status</th>
                  <th className="py-2 px-3">Kedaluwarsa</th>
                  <th className="py-2 pl-3 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 font-mono-tabular">
                {media.slice(0, 12).map((m) => (
                  <tr key={m.id}>
                    <td className="py-2 pr-3 font-sans truncate max-w-xs">{m.original_filename}</td>
                    <td className="py-2 px-3">{formatBytes(m.file_size_bytes)}</td>
                    <td className="py-2 px-3">{m.storage_provider}</td>
                    <td className="py-2 px-3">{m.deleted_at ? 'Dihapus' : m.status}</td>
                    <td className="py-2 px-3">{formatDateId(m.expires_at, settings.timezone)}</td>
                    <td className="py-2 pl-3 text-right font-sans">
                      {!m.deleted_at ? (
                        <span className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleOpenMediaPreview(m.id, m.original_filename)}
                            className="inline-flex items-center gap-1 text-amber-700 dark:text-yellow-400 hover:underline"
                          >
                            <ExternalLink className="w-3 h-3" />
                            <span>Pratinjau</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteMediaAsset(m.id)}
                            className="text-red-600 dark:text-red-400 hover:underline"
                          >
                            Hapus
                          </button>
                        </span>
                      ) : (
                        <span className="text-zinc-400">-</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Caption Templates & Infra Status */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <h2 className="text-sm font-semibold">Template Caption & Tagar</h2>
          <form onSubmit={handleCreateTemplate} className="space-y-3">
            <input
              type="text"
              required
              value={tplName}
              onChange={(e) => setTplName(e.target.value)}
              placeholder="Nama template (mis. Klip Podcast Harian)"
              className="w-full px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
            <textarea
              rows={2}
              value={tplCaption}
              onChange={(e) => setTplCaption(e.target.value)}
              placeholder="Isi caption standar..."
              className="w-full px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
            <div className="flex gap-2">
              <input
                type="text"
                value={tplTags}
                onChange={(e) => setTplTags(e.target.value)}
                placeholder="#shorts #podcast"
                className="flex-1 px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
              <button
                type="submit"
                className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-yellow-400 text-white dark:text-zinc-950"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Tambah</span>
              </button>
            </div>
          </form>
          {templates.length > 0 && (
            <div className="divide-y divide-zinc-200 dark:divide-zinc-800 pt-2">
              {templates.map((t) => (
                <div key={t.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <p className="font-semibold truncate">{t.name}</p>
                    <p className="text-zinc-500 truncate">{t.hashtags || t.caption_body}</p>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await apiRequest(`/api/templates/${t.id}`, { method: 'DELETE' });
                      await loadAll();
                    }}
                    className="p-1 text-zinc-500 hover:text-red-500"
                    aria-label="Hapus Template"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {infra && (
          <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold">Audit & Koneksi Infrastruktur Server</h2>
                <p className="text-xs text-zinc-500 mt-0.5">
                  Pengujian langsung Supabase, sinkronisasi tabel, R2 upload/preview/delete, dan kunci enkripsi.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={syncingDb || !infra.supabaseConfigured}
                  onClick={() => void handleSyncToSupabase()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${syncingDb ? 'animate-spin' : ''}`} />
                  <span>{syncingDb ? 'Menyinkronkan...' : 'Sinkronkan ke Supabase'}</span>
                </button>
                <button
                  type="button"
                  disabled={testingInfra}
                  onClick={() => void handleTestInfra()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-yellow-400 text-white dark:text-zinc-950 disabled:opacity-50"
                >
                  <Activity className="w-3.5 h-3.5" />
                  <span>{testingInfra ? 'Menguji...' : 'Uji Koneksi Infrastruktur'}</span>
                </button>
              </div>
            </div>

            {syncMessage && (
              <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
                {syncMessage}
              </div>
            )}

            <div className="divide-y divide-zinc-200 dark:divide-zinc-800 text-xs">
              {[
                { name: 'Supabase PostgreSQL & Auth', ok: infra.supabaseConfigured },
                { name: 'Cloudflare R2 Storage', ok: infra.r2Configured },
                {
                  name: 'TOKEN_ENCRYPTION_KEY (AES-256-GCM)',
                  ok: encryptionKeyCheck ? encryptionKeyCheck.aes256GcmRoundTripOk && encryptionKeyCheck.isHex64 : infra.encryptionKeyConfigured,
                },
                { name: 'CRON_SECRET', ok: infra.cronSecretConfigured },
                { name: 'Otorisasi Super Admin (Supabase Auth + DB)', ok: infra.supabaseConfigured },
              ].map((row) => (
                <div key={row.name} className="py-2 flex items-center justify-between">
                  <span>{row.name}</span>
                  <span
                    className={`font-medium ${
                      row.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-700 dark:text-yellow-400'
                    }`}
                  >
                    {row.ok ? 'Terkonfigurasi' : 'Belum Diatur'}
                  </span>
                </div>
              ))}
            </div>

            {encryptionKeyCheck && (
              <div className="text-[11px] text-zinc-600 dark:text-zinc-400 space-y-0.5">
                <p className="font-medium text-zinc-800 dark:text-zinc-200">Verifikasi Kunci Enkripsi AES-256-GCM</p>
                <p>
                  {encryptionKeyCheck.message} · Format hex 64 karakter:{' '}
                  <span className="font-mono-tabular">{encryptionKeyCheck.isHex64 ? 'Ya' : 'Tidak'}</span> · Panjang kunci:{' '}
                  <span className="font-mono-tabular">{encryptionKeyCheck.decodedByteLength} byte</span>
                </p>
              </div>
            )}

            {infraTestResult && (
              <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-3 text-xs">
                <div className="flex items-center justify-between text-[11px] text-zinc-500">
                  <span>Hasil Audit Infrastruktur Langsung</span>
                  <span className="font-mono-tabular">{formatDateId(infraTestResult.testedAt, settings.timezone)}</span>
                </div>

                {/* 1. Supabase 4-Stage Diagnostics */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">Supabase PostgreSQL & Auth (4 Tahap Audit)</span>
                    <span
                      className={
                        infraTestResult.supabase.ok
                          ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                          : infraTestResult.supabase.dbConnectivity.ok &&
                            infraTestResult.supabase.secretKeyValidation.ok
                          ? 'text-amber-700 dark:text-yellow-400 font-medium'
                          : 'text-red-600 dark:text-red-400 font-medium'
                      }
                    >
                      {infraTestResult.supabase.ok
                        ? `Terhubung${infraTestResult.supabase.latencyMs !== null ? ` · ${infraTestResult.supabase.latencyMs}ms` : ''}`
                        : !infraTestResult.supabase.dbConnectivity.ok
                        ? 'Koneksi Database Gagal'
                        : !infraTestResult.supabase.secretKeyValidation.ok
                        ? 'Secret Key Bermasalah'
                        : !infraTestResult.supabase.authService.ok
                        ? 'Layanan Auth Bermasalah'
                        : 'Perlu Inisialisasi Skema'}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-400">{infraTestResult.supabase.message}</p>
                  {infraTestResult.supabase.url && (
                    <p className="text-[11px] text-zinc-500 font-mono-tabular">
                      Endpoint: {infraTestResult.supabase.url} · Publishable: {infraTestResult.supabase.anonKeyKind} · Secret:{' '}
                      {infraTestResult.supabase.serviceKeyKind}
                      {infraTestResult.supabase.urlNormalizedFromPath
                        ? ` (path '${infraTestResult.supabase.urlNormalizedFromPath}' dinormalisasi)`
                        : ''}
                    </p>
                  )}

                  <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 divide-y divide-zinc-200 dark:divide-zinc-800">
                    {[
                      {
                        label: '1. Koneksi Database (REST API)',
                        status: infraTestResult.supabase.dbConnectivity.status,
                        latency: infraTestResult.supabase.dbConnectivity.latencyMs,
                        detail: infraTestResult.supabase.dbConnectivity.message,
                        passText: 'Terhubung',
                        failText: 'Gagal',
                      },
                      {
                        label: '2. Validasi Secret Key (Server-Only)',
                        status: infraTestResult.supabase.secretKeyValidation.status,
                        latency: infraTestResult.supabase.secretKeyValidation.latencyMs,
                        detail: infraTestResult.supabase.secretKeyValidation.message,
                        passText: 'Valid',
                        failText: 'Gagal',
                      },
                      {
                        label: '3. Ketersediaan Layanan Auth',
                        status: infraTestResult.supabase.authService.status,
                        latency: infraTestResult.supabase.authService.latencyMs,
                        detail: infraTestResult.supabase.authService.message,
                        passText: 'Tersedia',
                        failText: 'Gagal',
                      },
                      {
                        label: `4. Validasi Skema (${infraTestResult.supabase.schemaValidation.totalRequiredTables} Tabel)`,
                        status: infraTestResult.supabase.schemaValidation.status,
                        latency: infraTestResult.supabase.schemaValidation.latencyMs,
                        detail: infraTestResult.supabase.schemaValidation.message,
                        passText: `${infraTestResult.supabase.schemaValidation.verifiedTablesCount}/${infraTestResult.supabase.schemaValidation.totalRequiredTables} Siap`,
                        failText: `${infraTestResult.supabase.schemaValidation.verifiedTablesCount}/${infraTestResult.supabase.schemaValidation.totalRequiredTables} Tabel`,
                      },
                    ].map((stage) => (
                      <div key={stage.label} className="px-3 py-2 space-y-0.5">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-medium text-zinc-800 dark:text-zinc-200">{stage.label}</span>
                          <span
                            className={`font-mono-tabular font-medium ${
                              stage.status === 'passed'
                                ? 'text-emerald-600 dark:text-emerald-400'
                                : stage.status === 'not_tested'
                                ? 'text-zinc-500 dark:text-zinc-400'
                                : 'text-red-600 dark:text-red-400'
                            }`}
                          >
                            {stage.status === 'passed'
                              ? `${stage.passText}${stage.latency !== null ? ` · ${stage.latency}ms` : ''}`
                              : stage.status === 'not_tested'
                              ? 'Belum Diuji'
                              : stage.failText}
                          </span>
                        </div>
                        <p className="text-[11px] text-zinc-600 dark:text-zinc-400 break-words">{stage.detail}</p>
                      </div>
                    ))}
                  </div>

                  {infraTestResult.supabase.schemaValidation.tested &&
                    (infraTestResult.supabase.schemaValidation.missingTables.length > 0 ||
                      infraTestResult.supabase.schemaValidation.missingColumns.length > 0) && (
                      <p className="text-[11px] text-amber-700 dark:text-yellow-400 break-words">
                        Item skema belum sesuai:{' '}
                        {[
                          ...infraTestResult.supabase.schemaValidation.missingTables,
                          ...infraTestResult.supabase.schemaValidation.missingColumns.map((c) => `kolom:${c}`),
                        ].join(', ')}
                      </p>
                    )}
                </div>

                {/* 2. Database Synchronization Parity */}
                {infraTestResult.syncParity && (
                  <div className="space-y-1 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold flex items-center gap-1.5">
                        <Database className="w-3.5 h-3.5 text-zinc-500" />
                        <span>Sinkronisasi Database (SQLite ↔ Supabase)</span>
                      </span>
                      <span
                        className={
                          infraTestResult.syncParity.inSync
                            ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                            : !infraTestResult.supabase.schemaValidation.ok
                            ? 'text-zinc-500 dark:text-zinc-400 font-medium'
                            : 'text-amber-700 dark:text-yellow-400 font-medium'
                        }
                      >
                        {infraTestResult.syncParity.inSync
                          ? 'Sinkron'
                          : !infraTestResult.supabase.schemaValidation.ok
                          ? 'Belum Diuji'
                          : 'Perlu Sinkronisasi'}
                      </span>
                    </div>
                    <p className="text-[11px] text-zinc-600 dark:text-zinc-400">{infraTestResult.syncParity.message}</p>
                    {!infraTestResult.syncParity.inSync && infraTestResult.syncParity.tables.length > 0 && (
                      <p className="text-[11px] text-zinc-500 font-mono-tabular break-words">
                        Perbedaan:{' '}
                        {infraTestResult.syncParity.tables
                          .filter((t) => !t.inSync)
                          .map((t) => `${t.table} (${t.localCount}/${t.remoteCount ?? 'err'})`)
                          .join(', ')}
                      </p>
                    )}
                  </div>
                )}

                {/* 3. Cloudflare R2 End-to-End Probe */}
                <div className="space-y-1 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">Cloudflare R2 Storage (Presign, PUT, Preview GET, Delete)</span>
                    <span
                      className={
                        infraTestResult.r2.ok
                          ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                          : 'text-red-600 dark:text-red-400 font-medium'
                      }
                    >
                      {infraTestResult.r2.ok
                        ? `Terhubung${infraTestResult.r2.latencyMs !== null ? ` · ${infraTestResult.r2.latencyMs}ms` : ''}`
                        : 'Gagal Terhubung'}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-400">{infraTestResult.r2.message}</p>
                  <p className="text-[11px] text-zinc-500 font-mono-tabular">
                    Bucket: {infraTestResult.r2.bucket || '-'} · Presign PUT:{' '}
                    {infraTestResult.r2.presignReady ? 'OK' : 'Gagal'} · Upload Langsung:{' '}
                    {infraTestResult.r2.directUploadOk ? 'OK' : 'Gagal'} · Signed Preview:{' '}
                    {infraTestResult.r2.signedPreviewOk ? 'OK' : 'Gagal'} · Hapus Objek:{' '}
                    {infraTestResult.r2.deleteObjectOk ? 'OK' : 'Gagal'}
                  </p>
                </div>

                {/* 4. Admin Auth, Dashboard Stats & API Key Readiness */}
                <div className="space-y-1 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold">Autentikasi Admin, Statistik Dasbor & API Key</span>
                    <span
                      className={
                        infraTestResult.dashboardProbe?.ok && infraTestResult.apiKeyReadiness?.ok
                          ? 'text-emerald-600 dark:text-emerald-400 font-medium'
                          : 'text-amber-700 dark:text-yellow-400 font-medium'
                      }
                    >
                      {infraTestResult.dashboardProbe?.ok && infraTestResult.apiKeyReadiness?.ok ? 'Siap' : 'Periksa'}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-400">{infraTestResult.auth.note}</p>
                  <p className="text-[11px] text-zinc-500 font-mono-tabular">
                    Admin Lokal: {infraTestResult.auth.localAdminProfiles} · Auth Users:{' '}
                    {infraTestResult.auth.supabaseAuthUsers ?? '-'} · API Key Active:{' '}
                    {infraTestResult.apiKeyReadiness.activeKeysCount} ({infraTestResult.apiKeyReadiness.prefixFormat})
                  </p>
                  {infraTestResult.dashboardProbe && (
                    <p className="text-[11px] text-zinc-500">{infraTestResult.dashboardProbe.message}</p>
                  )}
                </div>
              </div>
            )}

            {r2CorsPolicy.length > 0 && (
              <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-semibold">Konfigurasi CORS Cloudflare R2</p>
                    <p className="text-[11px] text-zinc-500">
                      Tempelkan JSON berikut pada R2 Bucket → Settings → CORS Policy untuk upload langsung dari browser.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleCopyCors()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
                  >
                    {copiedCors ? <Check className="w-3 h-3 text-emerald-600" /> : <Copy className="w-3 h-3" />}
                    <span>{copiedCors ? 'Tersalin' : 'Salin JSON CORS'}</span>
                  </button>
                </div>
                <pre className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-[11px] font-mono-tabular overflow-x-auto leading-relaxed">
                  {JSON.stringify(r2CorsPolicy, null, 2)}
                </pre>
              </div>
            )}
          </div>
        )}
      </div>

      {previewVideoModal && (
        <div className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4">
          <div className="w-full max-w-xl rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm font-semibold truncate">{previewVideoModal.filename}</p>
              <button
                type="button"
                onClick={() => setPreviewVideoModal(null)}
                className="px-2.5 py-1 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Tutup
              </button>
            </div>
            <div className="rounded-lg overflow-hidden bg-zinc-950 max-h-[70vh] flex items-center justify-center">
              <video src={previewVideoModal.url} controls autoPlay className="max-h-[70vh] w-full object-contain" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
