import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  HardDrive,
  Loader2,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateId } from '../api';
import type {
  MediaAuditLogEntry,
  MediaRetentionMode,
  MediaStorageStats,
  StorageCleanupPreview,
  StorageReconciliationReport,
} from '../types';

const RETENTION_OPTIONS: Array<{
  mode: MediaRetentionMode;
  title: string;
  desc: string;
}> = [
  {
    mode: 'indefinite',
    title: 'Simpan selamanya (Default)',
    desc: 'Video tetap tersimpan di Cloudflare R2 hingga dihapus secara manual oleh Super Admin.',
  },
  {
    mode: '7d',
    title: 'Hapus otomatis setelah 7 hari',
    desc: 'File tanpa tugas aktif dan tidak dikunci akan memenuhi syarat pembersihan setelah 7 hari.',
  },
  {
    mode: '14d',
    title: 'Hapus otomatis setelah 14 hari',
    desc: 'Keseimbangan ideal untuk arsip jangka pendek dan penghematan penyimpanan R2.',
  },
  {
    mode: '30d',
    title: 'Hapus otomatis setelah 30 hari',
    desc: 'Menyimpan file selama satu bulan penuh untuk publikasi ulang lintas platform.',
  },
  {
    mode: 'custom',
    title: 'Kustom (Jumlah Hari)',
    desc: 'Tentukan sendiri masa retensi antara 1 hingga 3650 hari.',
  },
];

export function StorageManagementModal({
  timezone,
  onClose,
  onChanged,
}: {
  timezone: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [tab, setTab] = useState<'retention' | 'cleanup' | 'reconcile' | 'audit'>('retention');
  const [stats, setStats] = useState<MediaStorageStats | null>(null);
  const [loadingStats, setLoadingStats] = useState(true);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Tab 1: Retention state
  const [mode, setMode] = useState<MediaRetentionMode>('indefinite');
  const [customDays, setCustomDays] = useState(14);
  const [autoCleanupEnabled, setAutoCleanupEnabled] = useState(false);
  const [applyToExisting, setApplyToExisting] = useState(false);
  const [savingRetention, setSavingRetention] = useState(false);

  // Tab 2: Manual cleanup state
  const [cleanupPreview, setCleanupPreview] = useState<StorageCleanupPreview | null>(null);
  const [loadingCleanup, setLoadingCleanup] = useState(false);
  const [cleanupConfirmed, setCleanupConfirmed] = useState(false);
  const [executingCleanup, setExecutingCleanup] = useState(false);

  // Tab 3: Reconciliation state
  const [reconcileReport, setReconcileReport] = useState<StorageReconciliationReport | null>(null);
  const [runningReconcile, setRunningReconcile] = useState(false);

  // Tab 4: Audit logs state
  const [auditLogs, setAuditLogs] = useState<MediaAuditLogEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);

  const loadStats = useCallback(async () => {
    setLoadingStats(true);
    try {
      const res = await apiRequest<{ stats: MediaStorageStats }>('/api/media/storage-stats');
      setStats(res.stats);
      setMode(res.stats.retentionPolicy.mode);
      setCustomDays(res.stats.retentionPolicy.customDays || 14);
      setAutoCleanupEnabled(res.stats.retentionPolicy.autoCleanupEnabled);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal memuat statistik penyimpanan.',
      });
    } finally {
      setLoadingStats(false);
    }
  }, []);

  const loadCleanupPreview = useCallback(async () => {
    setLoadingCleanup(true);
    setCleanupConfirmed(false);
    try {
      const res = await apiRequest<StorageCleanupPreview>('/api/media/cleanup/preview');
      setCleanupPreview(res);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal memuat pratinjau pembersihan.',
      });
    } finally {
      setLoadingCleanup(false);
    }
  }, []);

  const loadAuditLogs = useCallback(async () => {
    setLoadingAudit(true);
    try {
      const res = await apiRequest<{ logs: MediaAuditLogEntry[] }>('/api/media/audit-logs?limit=80');
      setAuditLogs(res.logs || []);
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal memuat log audit media.',
      });
    } finally {
      setLoadingAudit(false);
    }
  }, []);

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  useEffect(() => {
    if (tab === 'cleanup') void loadCleanupPreview();
    if (tab === 'audit') void loadAuditLogs();
  }, [tab, loadCleanupPreview, loadAuditLogs]);

  const handleSaveRetention = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingRetention(true);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; updatedExistingCount: number }>(
        '/api/media/retention-policy',
        {
          method: 'PUT',
          body: JSON.stringify({
            mode,
            customDays: mode === 'custom' ? Math.max(1, Math.min(3650, Number(customDays) || 14)) : null,
            autoCleanupEnabled: mode === 'indefinite' ? false : autoCleanupEnabled,
            applyToExisting,
          }),
        }
      );
      setNotice({
        type: 'success',
        text: `Kebijakan retensi berhasil disimpan${
          applyToExisting ? ` dan diterapkan ke ${res.updatedExistingCount} file aktif` : ''
        }.`,
      });
      setApplyToExisting(false);
      await loadStats();
      onChanged();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal menyimpan kebijakan retensi.',
      });
    } finally {
      setSavingRetention(false);
    }
  };

  const handleExecuteCleanup = async () => {
    if (!cleanupConfirmed) return;
    setExecutingCleanup(true);
    setNotice(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        deletedCount: number;
        blockedCount: number;
        failedCount: number;
      }>('/api/media/cleanup/execute', {
        method: 'POST',
        body: JSON.stringify({ confirmed: true }),
      });
      setNotice({
        type: res.failedCount > 0 ? 'error' : 'success',
        text: `Pembersihan manual selesai: ${res.deletedCount} file dihapus terverifikasi${
          res.blockedCount > 0 ? `, ${res.blockedCount} dilindungi` : ''
        }${res.failedCount > 0 ? `, ${res.failedCount} gagal` : ''}.`,
      });
      await Promise.all([loadStats(), loadCleanupPreview()]);
      onChanged();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Pembersihan manual gagal dijalankan.',
      });
    } finally {
      setExecutingCleanup(false);
    }
  };

  const runReconcile = async (actions?: {
    fixIncorrectSizes?: boolean;
    markMissingInStorage?: boolean;
    markExpiredPendingAborted?: boolean;
    completeVerifiedPending?: boolean;
    importOrphanedVideos?: boolean;
    cleanDeletedDbRemainingR2?: boolean;
    retryFailedDeletions?: boolean;
    clearMissingThumbnails?: boolean;
  }) => {
    setRunningReconcile(true);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; report: StorageReconciliationReport }>(
        '/api/media/reconcile',
        {
          method: 'POST',
          body: JSON.stringify({ actions }),
        }
      );
      setReconcileReport(res.report);
      const failedCount = res.report.failedActions?.length || 0;
      if (actions && (res.report.appliedActions.length > 0 || failedCount > 0)) {
        setNotice({
          type: failedCount > 0 ? 'error' : 'success',
          text:
            failedCount > 0
              ? `Sebagian rekonsiliasi gagal: ${(res.report.failedActions || []).join(' · ')}`
              : `Rekonsiliasi selesai: ${res.report.appliedActions.join(' · ')}`,
        });
        await loadStats();
        onChanged();
      }
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal menjalankan rekonsiliasi penyimpanan R2.',
      });
    } finally {
      setRunningReconcile(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-xs p-0 sm:p-4">
      <div className="w-full sm:max-w-4xl max-h-[92vh] bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-t-2xl sm:rounded-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold tracking-tight flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
              <span>Manajemen Penyimpanan & Rekonsiliasi R2</span>
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Khusus Super Admin · Atur retensi, pembersihan terverifikasi, dan audit konsistensi Cloudflare R2 ↔ Supabase.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup manajemen penyimpanan"
            className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-5 pt-2 border-b border-zinc-200 dark:border-zinc-800 flex items-center gap-4 text-xs font-medium overflow-x-auto">
          {[
            { id: 'retention', label: 'Kebijakan Retensi', icon: ShieldCheck },
            { id: 'cleanup', label: 'Pembersihan Manual', icon: Trash2 },
            { id: 'reconcile', label: 'Rekonsiliasi R2 ↔ Supabase', icon: Wrench },
            { id: 'audit', label: 'Log Audit Media', icon: ClipboardList },
          ].map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id as typeof tab)}
                className={`inline-flex items-center gap-1.5 pb-2.5 border-b-2 transition-colors whitespace-nowrap ${
                  active
                    ? 'border-yellow-400 text-zinc-950 dark:text-yellow-300'
                    : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {notice && (
            <div
              className={`p-3 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                notice.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                  : 'bg-red-50 dark:bg-red-950/20 border-red-200 dark:border-red-900/60 text-red-600 dark:text-red-400'
              }`}
            >
              <span>{notice.text}</span>
              <button type="button" onClick={() => setNotice(null)} className="underline shrink-0">
                Tutup
              </button>
            </div>
          )}

          {tab === 'retention' && (
            <form onSubmit={(e) => void handleSaveRetention(e)} className="space-y-4">
              {loadingStats ? (
                <div className="py-10 flex items-center justify-center gap-2 text-xs text-zinc-500">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Memuat kebijakan retensi...</span>
                </div>
              ) : (
                <>
                  {stats && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                      <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                        <p className="text-[11px] text-zinc-500">Total Aktif</p>
                        <p className="font-bold font-mono-tabular text-sm mt-0.5">
                          {formatBytes(stats.totalBytes)}
                        </p>
                        <p className="text-[11px] text-zinc-500">{stats.totalActiveFiles} file</p>
                      </div>
                      <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                        <p className="text-[11px] text-zinc-500">Dilindungi Job Aktif</p>
                        <p className="font-bold font-mono-tabular text-sm mt-0.5">
                          {stats.protectedActiveJobFiles} file
                        </p>
                        <p className="text-[11px] text-zinc-500">
                          {formatBytes(stats.protectedActiveJobBytes)}
                        </p>
                      </div>
                      <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                        <p className="text-[11px] text-zinc-500">Dikunci Manual</p>
                        <p className="font-bold font-mono-tabular text-sm mt-0.5">
                          {stats.manuallyProtectedFiles} file
                        </p>
                        <p className="text-[11px] text-zinc-500">
                          {formatBytes(stats.manuallyProtectedBytes)}
                        </p>
                      </div>
                      <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                        <p className="text-[11px] text-zinc-500">Siap Dibersihkan</p>
                        <p className="font-bold font-mono-tabular text-sm mt-0.5">
                          {stats.eligibleCleanupFiles} file
                        </p>
                        <p className="text-[11px] text-zinc-500">
                          {formatBytes(stats.eligibleCleanupBytes)}
                        </p>
                      </div>
                    </div>
                  )}

                  <div className="space-y-2">
                    <label className="block text-xs font-semibold">
                      Pilih Kebijakan Retensi Penyimpanan
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {RETENTION_OPTIONS.map((opt) => (
                        <label
                          key={opt.mode}
                          className={`p-3.5 rounded-xl border cursor-pointer transition-colors flex items-start gap-2.5 text-xs ${
                            mode === opt.mode
                              ? 'border-yellow-400 bg-yellow-400/10'
                              : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                          }`}
                        >
                          <input
                            type="radio"
                            name="retentionMode"
                            checked={mode === opt.mode}
                            onChange={() => {
                              setMode(opt.mode);
                              setAutoCleanupEnabled(opt.mode !== 'indefinite');
                            }}
                            className="mt-0.5 text-yellow-400 focus:ring-yellow-400"
                          />
                          <div className="space-y-0.5">
                            <p className="font-semibold">{opt.title}</p>
                            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{opt.desc}</p>
                          </div>
                        </label>
                      ))}
                    </div>
                  </div>

                  {mode === 'custom' && (
                    <div className="max-w-xs">
                      <label className="block text-xs font-medium mb-1">
                        Jumlah Hari Retensi (1–3650 hari)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={3650}
                        value={customDays}
                        onChange={(e) => setCustomDays(Number(e.target.value))}
                        className="w-full px-3 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950"
                      />
                    </div>
                  )}

                  {mode !== 'indefinite' && (
                    <label className="flex items-start gap-2.5 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={autoCleanupEnabled}
                        onChange={(e) => setAutoCleanupEnabled(e.target.checked)}
                        className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700 text-yellow-400 focus:ring-yellow-400"
                      />
                      <span>
                        Aktifkan pembersihan otomatis terjadwal untuk file kedaluwarsa (file yang dipakai tugas aktif, terjadwal, sedang diproses, atau dikunci manual tidak pernah dihapus otomatis).
                      </span>
                    </label>
                  )}

                  <label className="flex items-start gap-2.5 p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={applyToExisting}
                      onChange={(e) => setApplyToExisting(e.target.checked)}
                      className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700 text-yellow-400 focus:ring-yellow-400"
                    />
                    <span>
                      Terapkan kebijakan masa kedaluwarsa ini ke seluruh file aktif yang tidak dikunci manual saat ini.
                    </span>
                  </label>

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={savingRetention}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
                    >
                      {savingRetention ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Save className="w-3.5 h-3.5" />
                      )}
                      <span>Simpan Kebijakan Retensi</span>
                    </button>
                  </div>
                </>
              )}
            </form>
          )}

          {tab === 'cleanup' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-semibold">Pratinjau Pembersihan Penyimpanan Manual</h3>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    Menampilkan file yang sudah selesai dipublikasikan tanpa kegagalan atau melewati batas retensi. File yang dipakai tugas aktif atau dikunci manual selalu dilindungi.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void loadCleanupPreview()}
                  disabled={loadingCleanup}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingCleanup ? 'animate-spin' : ''}`} />
                  <span>Pindai Ulang</span>
                </button>
              </div>

              {loadingCleanup || !cleanupPreview ? (
                <div className="py-10 flex items-center justify-center gap-2 text-xs text-zinc-500">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Memeriksa kandidat pembersihan...</span>
                </div>
              ) : cleanupPreview.totalCount === 0 ? (
                <div className="p-8 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-center space-y-1.5">
                  <CheckCircle2 className="w-7 h-7 mx-auto text-emerald-500" />
                  <p className="text-sm font-semibold">Tidak ada file yang perlu dibersihkan</p>
                  <p className="text-xs text-zinc-500">
                    {cleanupPreview.protectedCount} file saat ini dilindungi oleh kebijakan kunci manual atau antrean aktif.
                  </p>
                </div>
              ) : (
                <>
                  <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-yellow-950/20 border border-amber-200 dark:border-yellow-900/60 text-xs flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <strong>{cleanupPreview.totalCount}</strong> file memenuhi syarat · Estimasi ruang pulih:{' '}
                      <strong className="font-mono-tabular">
                        {formatBytes(cleanupPreview.totalBytes)}
                      </strong>
                    </span>
                    <span className="text-zinc-600 dark:text-zinc-400">
                      {cleanupPreview.protectedCount} file dilindungi (tidak disentuh)
                    </span>
                  </div>

                  <div className="max-h-64 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs">
                    {cleanupPreview.candidates.map((c) => (
                      <div key={c.id} className="p-3 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-semibold truncate">{c.title}</p>
                          <p className="text-[11px] text-zinc-500 truncate">
                            {c.originalFilename} · {c.sourceLabel} · {c.reason}
                          </p>
                        </div>
                        <span className="font-mono-tabular text-zinc-600 dark:text-zinc-300 shrink-0">
                          {formatBytes(c.fileSizeBytes)}
                        </span>
                      </div>
                    ))}
                  </div>

                  <label className="flex items-start gap-2.5 text-xs cursor-pointer">
                    <input
                      type="checkbox"
                      checked={cleanupConfirmed}
                      onChange={(e) => setCleanupConfirmed(e.target.checked)}
                      className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700 text-red-600 focus:ring-red-500"
                    />
                    <span>
                      Saya telah meninjau daftar di atas dan mengonfirmasi penghapusan terverifikasi dari Cloudflare R2. Riwayat publikasi dan tautan postingan tetap dipertahankan.
                    </span>
                  </label>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => void handleExecuteCleanup()}
                      disabled={!cleanupConfirmed || executingCleanup}
                      className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
                    >
                      {executingCleanup ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                      <span>Jalankan Pembersihan ({cleanupPreview.totalCount} File)</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {tab === 'reconcile' && (
            <div className="space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <h3 className="text-sm font-semibold">
                    Audit & Rekonsiliasi Penyimpanan Cloudflare R2 ↔ Supabase
                  </h3>
                  <p className="text-xs text-zinc-500 dark:text-zinc-400">
                    Memindai bucket R2 secara berhalaman untuk mendeteksi objek hilang, objek yatim, unggahan tidak lengkap, ukuran tidak cocok, dan duplikat SHA-256. Objek yatim <strong>tidak pernah dihapus otomatis</strong>.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void runReconcile()}
                  disabled={runningReconcile}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50 shrink-0"
                >
                  {runningReconcile ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  <span>{reconcileReport ? 'Pindai Ulang Audit' : 'Jalankan Audit R2'}</span>
                </button>
              </div>

              {reconcileReport && (
                <div className="space-y-4">
                  {/* Totals grid */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                    <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                      <p className="text-[11px] text-zinc-500">Rekord DB / Objek R2</p>
                      <p className="font-bold font-mono-tabular text-sm mt-0.5">
                        {reconcileReport.totals.dbActiveRecords} / {reconcileReport.totals.storageObjects}
                      </p>
                      <p className="text-[10px] text-zinc-500">
                        {reconcileReport.pagesScanned} halaman dipindai
                      </p>
                    </div>
                    <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                      <p className="text-[11px] text-zinc-500">Hilang di R2 / Yatim di R2</p>
                      <p className="font-bold font-mono-tabular text-sm mt-0.5">
                        {reconcileReport.totals.missingR2Objects} / {reconcileReport.totals.orphanedR2Objects}
                      </p>
                    </div>
                    <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                      <p className="text-[11px] text-zinc-500">Pending / Kedaluwarsa</p>
                      <p className="font-bold font-mono-tabular text-sm mt-0.5">
                        {reconcileReport.totals.incompleteUploads} / {reconcileReport.totals.expiredPendingUploads}
                      </p>
                    </div>
                    <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                      <p className="text-[11px] text-zinc-500">Ukuran Beda / Grup Duplikat</p>
                      <p className="font-bold font-mono-tabular text-sm mt-0.5">
                        {reconcileReport.totals.incorrectFileSizes} / {reconcileReport.totals.duplicateRecordGroups}
                      </p>
                    </div>
                  </div>

                  {/* Safe Non-Destructive Repair Buttons */}
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {reconcileReport.totals.incorrectFileSizes > 0 && (
                      <button
                        type="button"
                        disabled={runningReconcile}
                        onClick={() => void runReconcile({ fixIncorrectSizes: true })}
                        className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:border-yellow-400 font-medium"
                      >
                        Selaraskan Ukuran File ({reconcileReport.totals.incorrectFileSizes})
                      </button>
                    )}
                    {reconcileReport.totals.missingR2Objects > 0 && (
                      <button
                        type="button"
                        disabled={runningReconcile}
                        onClick={() => void runReconcile({ markMissingInStorage: true })}
                        className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:border-yellow-400 font-medium"
                      >
                        Tandai Objek Hilang ({reconcileReport.totals.missingR2Objects})
                      </button>
                    )}
                    {reconcileReport.totals.expiredPendingUploads > 0 && (
                      <button
                        type="button"
                        disabled={runningReconcile}
                        onClick={() => void runReconcile({ markExpiredPendingAborted: true })}
                        className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:border-yellow-400 font-medium"
                      >
                        Tandai Pending Kedaluwarsa ({reconcileReport.totals.expiredPendingUploads})
                      </button>
                    )}
                    {reconcileReport.incompleteUploads.some((u) => u.objectExistsInStorage) && (
                      <button
                        type="button"
                        disabled={runningReconcile}
                        onClick={() => void runReconcile({ completeVerifiedPending: true })}
                        className="px-3 py-1.5 rounded-lg border border-emerald-400/60 text-emerald-700 dark:text-emerald-400 font-medium"
                      >
                        Selesaikan Pending Terverifikasi
                      </button>
                    )}
                    {reconcileReport.orphanedR2Objects.some((o) => !o.isThumbnail) && (
                      <button
                        type="button"
                        disabled={runningReconcile}
                        onClick={() => void runReconcile({ importOrphanedVideos: true })}
                        className="px-3 py-1.5 rounded-lg border border-amber-400/70 text-amber-700 dark:text-yellow-400 font-medium"
                      >
                        Indeks Video Yatim ke Pustaka (Aman, Non-Destruktif)
                      </button>
                    )}
                    {(reconcileReport.totals.failedDeletions || 0) > 0 && (
                      <button
                        type="button"
                        disabled={runningReconcile}
                        onClick={() => void runReconcile({ retryFailedDeletions: true })}
                        className="px-3 py-1.5 rounded-lg border border-red-400/70 text-red-700 dark:text-red-400 font-medium"
                      >
                        Tuntaskan Penghapusan Gagal ({reconcileReport.totals.failedDeletions})
                      </button>
                    )}
                    {(reconcileReport.totals.deletedDbWithRemainingR2Objects || 0) > 0 && (
                      <button
                        type="button"
                        disabled={runningReconcile}
                        onClick={() => void runReconcile({ cleanDeletedDbRemainingR2: true })}
                        className="px-3 py-1.5 rounded-lg border border-red-400/60 text-red-700 dark:text-red-400 font-medium"
                      >
                        Bersihkan Sisa R2 Media Terhapus ({reconcileReport.totals.deletedDbWithRemainingR2Objects})
                      </button>
                    )}
                    {(reconcileReport.totals.missingThumbnails || 0) > 0 && (
                      <button
                        type="button"
                        disabled={runningReconcile}
                        onClick={() => void runReconcile({ clearMissingThumbnails: true })}
                        className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:border-yellow-400 font-medium"
                      >
                        Bersihkan Ref Thumbnail Hilang ({reconcileReport.totals.missingThumbnails})
                      </button>
                    )}
                  </div>

                  {/* Detailed Findings */}
                  {(reconcileReport.failedDeletions?.length || 0) > 0 && (
                    <div className="p-3.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50/50 dark:bg-red-950/10 space-y-1.5 text-xs">
                      <p className="font-semibold text-red-700 dark:text-red-400 flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>Penghapusan Gagal / Menunggu Rekonsiliasi ({reconcileReport.failedDeletions!.length})</span>
                      </p>
                      <div className="space-y-1 max-h-36 overflow-y-auto font-mono-tabular text-[11px]">
                        {reconcileReport.failedDeletions!.map((f) => (
                          <p key={f.mediaAssetId} className="truncate">
                            {f.title} — {f.pendingSupabaseDelete ? '[R2 terhapus, DB menunggu sinkron]' : '[Gagal hapus R2]'}
                            {f.lastDeleteError ? ` (${f.lastDeleteError})` : ''}
                          </p>
                        ))}
                      </div>
                    </div>
                  )}

                  {(reconcileReport.deletedDbWithRemainingR2Objects?.length || 0) > 0 && (
                    <div className="p-3.5 rounded-xl border border-amber-200 dark:border-yellow-900/60 bg-amber-50/50 dark:bg-yellow-950/10 space-y-1.5 text-xs">
                      <p className="font-semibold text-amber-800 dark:text-yellow-300 flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>Media Terhapus di DB tetapi Objek R2 Masih Tersisa ({reconcileReport.deletedDbWithRemainingR2Objects!.length})</span>
                      </p>
                      <div className="space-y-1 max-h-36 overflow-y-auto font-mono-tabular text-[11px]">
                        {reconcileReport.deletedDbWithRemainingR2Objects!.map((d) => (
                          <p key={d.mediaAssetId} className="truncate">
                            {d.title} — {d.objectKey} ({formatBytes(d.storageSizeBytes)})
                          </p>
                        ))}
                      </div>
                    </div>
                  )}

                  {reconcileReport.missingR2Objects.length > 0 && (
                    <div className="p-3.5 rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50/50 dark:bg-red-950/10 space-y-1.5 text-xs">
                      <p className="font-semibold text-red-700 dark:text-red-400 flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5" />
                        <span>Objek Hilang di R2 ({reconcileReport.missingR2Objects.length})</span>
                      </p>
                      <div className="space-y-1 max-h-36 overflow-y-auto font-mono-tabular text-[11px]">
                        {reconcileReport.missingR2Objects.map((m) => (
                          <p key={m.mediaAssetId} className="truncate">
                            {m.title} — {m.objectKey}
                          </p>
                        ))}
                      </div>
                    </div>
                  )}

                  {reconcileReport.orphanedR2Objects.length > 0 && (
                    <div className="p-3.5 rounded-xl border border-amber-200 dark:border-yellow-900/60 bg-amber-50/50 dark:bg-yellow-950/10 space-y-1.5 text-xs">
                      <p className="font-semibold text-amber-800 dark:text-yellow-300">
                        Objek Yatim di Penyimpanan ({reconcileReport.orphanedR2Objects.length}) — Tidak Dihapus Otomatis
                      </p>
                      <div className="space-y-1 max-h-36 overflow-y-auto font-mono-tabular text-[11px]">
                        {reconcileReport.orphanedR2Objects.map((o) => (
                          <p key={o.objectKey} className="truncate">
                            {o.objectKey} ({formatBytes(o.sizeBytes)})
                            {o.isThumbnail ? ' [thumbnail]' : ''}
                          </p>
                        ))}
                      </div>
                    </div>
                  )}

                  {reconcileReport.incorrectFileSizes.length > 0 && (
                    <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-1.5 text-xs">
                      <p className="font-semibold">
                        Ketidaksesuaian Ukuran File ({reconcileReport.incorrectFileSizes.length})
                      </p>
                      <div className="space-y-1 max-h-32 overflow-y-auto font-mono-tabular text-[11px]">
                        {reconcileReport.incorrectFileSizes.map((s) => (
                          <p key={s.mediaAssetId} className="truncate">
                            {s.title}: DB {formatBytes(s.dbSizeBytes)} vs R2 {formatBytes(s.storageSizeBytes)}
                          </p>
                        ))}
                      </div>
                    </div>
                  )}

                  {reconcileReport.duplicateRecordGroups.length > 0 && (
                    <div className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 space-y-1.5 text-xs">
                      <p className="font-semibold">
                        Grup Duplikat SHA-256 ({reconcileReport.duplicateRecordGroups.length})
                      </p>
                      <div className="space-y-1 max-h-32 overflow-y-auto text-[11px]">
                        {reconcileReport.duplicateRecordGroups.map((g) => (
                          <p key={g.sha256Hash} className="truncate">
                            {g.count} file identik: {g.items.map((x) => x.title).join(', ')}
                          </p>
                        ))}
                      </div>
                    </div>
                  )}

                  {reconcileReport.totals.missingR2Objects === 0 &&
                    reconcileReport.totals.orphanedR2Objects === 0 &&
                    reconcileReport.totals.incompleteUploads === 0 &&
                    reconcileReport.totals.expiredPendingUploads === 0 &&
                    reconcileReport.totals.incorrectFileSizes === 0 &&
                    (reconcileReport.totals.deletedDbWithRemainingR2Objects || 0) === 0 &&
                    (reconcileReport.totals.failedDeletions || 0) === 0 &&
                    (reconcileReport.totals.missingThumbnails || 0) === 0 && (
                      <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900/60 text-xs text-emerald-700 dark:text-emerald-300 flex items-center gap-2">
                        <CheckCircle2 className="w-4 h-4 shrink-0" />
                        <span>
                          Penyimpanan Cloudflare R2 dan database Supabase sepenuhnya sinkron pada{' '}
                          {formatDateId(reconcileReport.ranAt, timezone)}.
                        </span>
                      </div>
                    )}
                </div>
              )}
            </div>
          )}

          {tab === 'audit' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold">Log Audit Pustaka Media & Penyimpanan</h3>
                <button
                  type="button"
                  onClick={() => void loadAuditLogs()}
                  disabled={loadingAudit}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingAudit ? 'animate-spin' : ''}`} />
                  <span>Muat Ulang</span>
                </button>
              </div>
              {loadingAudit ? (
                <div className="py-10 flex items-center justify-center gap-2 text-xs text-zinc-500">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Memuat log audit...</span>
                </div>
              ) : auditLogs.length === 0 ? (
                <p className="text-xs text-zinc-500 py-8 text-center">
                  Belum ada catatan audit media.
                </p>
              ) : (
                <div className="divide-y divide-zinc-200 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs">
                  {auditLogs.map((log) => (
                    <div
                      key={log.id}
                      className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-zinc-900 dark:text-zinc-100">{log.summary}</p>
                        <p className="text-[11px] text-zinc-500 font-mono-tabular">
                          {log.action} · {log.actorType} · status: {log.status}
                        </p>
                      </div>
                      <span className="text-[11px] text-zinc-500 font-mono-tabular whitespace-nowrap shrink-0">
                        {formatDateId(log.createdAt, timezone)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
