import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Download,
  ExternalLink,
  Film,
  History,
  Loader2,
  Lock,
  Save,
  Send,
  ShieldAlert,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateId, formatDurationSec } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from './PlatformIcons';
import { PublishingTextPreview } from './PublishingTextPreview';
import type { MediaDetailResponse, MediaLibraryItem } from '../types';

export function MediaDetailModal({
  mediaId,
  timezone,
  onClose,
  onUpdated,
  onOpenPublish,
  onRequestDelete,
}: {
  mediaId: string;
  timezone: string;
  onClose: () => void;
  onUpdated: () => void;
  onOpenPublish: (item: MediaLibraryItem) => void;
  onRequestDelete: (item: MediaLibraryItem) => void;
}) {
  const [detail, setDetail] = useState<MediaDetailResponse | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewNote, setPreviewNote] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'metadata' | 'history' | 'audit'>('metadata');

  // Editable fields (simplified: Caption + Hashtags only)
  const [caption, setCaption] = useState('');
  const [hashtags, setHashtags] = useState('');
  const [protectFromAutoDelete, setProtectFromAutoDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadDetail = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [detailRes, prevRes] = await Promise.all([
        apiRequest<MediaDetailResponse>(`/api/media/${mediaId}/detail`),
        apiRequest<{ ok: boolean; previewUrl: string | null; message?: string }>(
          `/api/media/${mediaId}/preview-url`
        ).catch(() => ({ ok: false, previewUrl: null, message: 'Gagal memuat URL pratinjau.' })),
      ]);

      setDetail(detailRes);
      setCaption(detailRes.item.caption || '');
      setHashtags(detailRes.item.hashtags || '');
      setProtectFromAutoDelete(detailRes.item.protectFromAutoDelete);
      setPreviewUrl(prevRes.previewUrl || null);
      setPreviewNote(prevRes.ok ? null : prevRes.message || 'Pratinjau video tidak tersedia.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat detail media.');
    } finally {
      setLoading(false);
    }
  }, [mediaId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const handleSaveMetadata = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setNotice(null);
    try {
      await apiRequest(`/api/media/${mediaId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          caption,
          hashtags,
          protectFromAutoDelete,
        }),
      });
      setNotice({ type: 'success', text: 'Metadata media berhasil diperbarui.' });
      await loadDetail();
      onUpdated();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal memperbarui metadata media.',
      });
    } finally {
      setSaving(false);
    }
  };

  const handleDownload = async () => {
    setDownloading(true);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; downloadUrl: string; filename: string }>(
        `/api/media/${mediaId}/download-url`
      );
      const anchor = document.createElement('a');
      anchor.href = res.downloadUrl;
      anchor.download = res.filename || detail?.item.originalFilename || 'video.mp4';
      anchor.rel = 'noopener noreferrer';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (err) {
      setNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal membuat tautan unduhan.',
      });
    } finally {
      setDownloading(false);
    }
  };

  const item = detail?.item || null;
  const isDeletedOrMissing =
    !item || item.storageStatus === 'deleted' || item.storageStatus === 'missing_in_storage';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/75 backdrop-blur-xs">
      <div className="relative w-full max-w-5xl max-h-[92vh] rounded-2xl bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-bold tracking-tight truncate">
              {item ? item.title : 'Detail Media'}
            </h2>
            {item && (
              <p className="text-xs text-zinc-500 dark:text-zinc-400 truncate font-mono-tabular">
                {item.originalFilename} · {formatBytes(item.fileSizeBytes)}
                {item.durationSeconds ? ` · ${formatDurationSec(item.durationSeconds)}` : ''}
                {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
                {item.aspectRatio ? ` (${item.aspectRatio})` : ''}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup detail media"
            className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        {loading ? (
          <div className="flex-1 flex items-center justify-center py-20 gap-2 text-sm text-zinc-500">
            <Loader2 className="w-5 h-5 animate-spin text-amber-600 dark:text-yellow-400" />
            <span>Memuat pratinjau dan detail media...</span>
          </div>
        ) : error || !detail || !item ? (
          <div className="flex-1 p-8 text-center space-y-3">
            <p className="text-sm text-red-600 dark:text-red-400">{error || 'Media tidak ditemukan.'}</p>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700"
            >
              Tutup
            </button>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-zinc-200 dark:divide-zinc-800">
            {/* Left: Video Preview & Quick Actions */}
            <div className="lg:col-span-5 p-5 flex flex-col gap-4 bg-zinc-50/70 dark:bg-zinc-900/40">
              <div className="aspect-[9/14] max-h-[420px] w-full rounded-xl overflow-hidden bg-black border border-zinc-800 flex items-center justify-center">
                {previewUrl ? (
                  <video
                    src={previewUrl}
                    controls
                    playsInline
                    preload="metadata"
                    poster={item.thumbnailUrl || undefined}
                    className="w-full h-full object-contain bg-black"
                  />
                ) : (
                  <div className="p-6 text-center space-y-2 text-zinc-400">
                    <Film className="w-8 h-8 mx-auto opacity-60" />
                    <p className="text-xs">{previewNote || 'Pratinjau video tidak tersedia.'}</p>
                  </div>
                )}
              </div>

              {/* Action Buttons */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isDeletedOrMissing}
                  onClick={() => onOpenPublish(item)}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Publikasikan / Jadwalkan</span>
                </button>
                <button
                  type="button"
                  disabled={isDeletedOrMissing || downloading}
                  onClick={() => void handleDownload()}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                >
                  {downloading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Download className="w-3.5 h-3.5" />
                  )}
                  <span>Unduh Asli</span>
                </button>
              </div>

              {/* Specs Card */}
              <div className="p-3.5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <span className="text-zinc-500">Sumber</span>
                  <span className="font-medium">{item.sourceLabel}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-zinc-500">Penyimpanan</span>
                  <span className="font-medium">
                    {item.storageProvider === 'r2' ? 'Cloudflare R2' : 'Lokal Preview'} ({item.storageStatus})
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-zinc-500">Status Publikasi</span>
                  <span className="font-medium">{item.publicationStatusLabel}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-zinc-500">Diunggah</span>
                  <span className="font-mono-tabular">{formatDateId(item.createdAt, timezone)}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-zinc-500">Retensi / Kedaluwarsa</span>
                  <span className="font-mono-tabular">
                    {item.protectFromAutoDelete
                      ? 'Dilindungi permanen'
                      : item.expiresAt
                        ? formatDateId(item.expiresAt, timezone)
                        : 'Disimpan selamanya'}
                  </span>
                </div>
                {item.projectName && (
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">Proyek Produksi</span>
                    <span className="font-medium truncate">{item.projectName}</span>
                  </div>
                )}
                {item.batchName && (
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">Batch Konten</span>
                    <span className="font-medium truncate">{item.batchName}</span>
                  </div>
                )}
                {item.versionNumber != null && (
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">Versi Media</span>
                    <span className="font-mono-tabular font-medium">
                      v{item.versionNumber}
                      {item.versionCount && item.versionCount > 1 ? ` dari ${item.versionCount}` : ''}{' '}
                      {item.isCurrentVersion === false ? '(Versi Lama)' : '(Versi Aktif)'}
                    </span>
                  </div>
                )}
                {item.reviewStatus && (
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">Status Review</span>
                    <span className="font-medium">
                      {item.reviewStatus === 'approved'
                        ? 'Review Disetujui'
                        : item.reviewStatus === 'changes_requested'
                          ? 'Perlu Revisi'
                          : 'Menunggu Review'}
                    </span>
                  </div>
                )}
                {item.isDuplicate && (
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">Deteksi Duplikat</span>
                    <span className="font-medium text-amber-700 dark:text-amber-400">
                      {item.duplicateGroupCount || 2} salinan SHA-256 identik
                    </span>
                  </div>
                )}
                {item.protectedReasons && item.protectedReasons.length > 0 && (
                  <div className="pt-1.5 border-t border-zinc-200 dark:border-zinc-800 space-y-1">
                    <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400">
                      Alasan Perlindungan Hapus:
                    </span>
                    <ul className="list-disc pl-4 text-[11px] text-zinc-600 dark:text-zinc-400 space-y-0.5">
                      {item.protectedReasons.map((r, idx) => (
                        <li key={idx}>{r}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {item.sha256Hash && (
                  <div className="flex justify-between gap-2">
                    <span className="text-zinc-500">SHA-256</span>
                    <span className="font-mono-tabular text-[11px] text-zinc-400">
                      {item.sha256Hash.slice(0, 14)}...
                    </span>
                  </div>
                )}
              </div>

              {/* Active Jobs Guard or Delete Button */}
              {detail.activeJobs.length > 0 ? (
                <div className="p-3 rounded-xl bg-amber-50 dark:bg-yellow-950/20 border border-amber-200 dark:border-yellow-900/50 space-y-1.5 text-xs">
                  <p className="font-semibold text-amber-800 dark:text-yellow-300 flex items-center gap-1.5">
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                    <span>Dilindungi dari penghapusan ({detail.activeJobs.length} tugas aktif)</span>
                  </p>
                  <ul className="space-y-1 text-[11px] text-zinc-600 dark:text-zinc-400">
                    {detail.activeJobs.map((aj) => (
                      <li key={aj.jobId} className="flex items-center justify-between gap-2">
                        <span className="truncate">
                          {platformLabel(aj.platform)} · {aj.accountName}
                        </span>
                        <span className="font-mono-tabular shrink-0">{aj.status}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : item.storageStatus !== 'deleted' ? (
                <button
                  type="button"
                  onClick={() => onRequestDelete(item)}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900/60 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Hapus Video dari Penyimpanan</span>
                </button>
              ) : null}
            </div>

            {/* Right: Tabs for Metadata, Publication History, Audit Logs */}
            <div className="lg:col-span-7 p-5 flex flex-col gap-4">
              <div className="flex items-center gap-1.5 border-b border-zinc-200 dark:border-zinc-800 pb-2.5">
                <button
                  type="button"
                  onClick={() => setTab('metadata')}
                  className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                    tab === 'metadata'
                      ? 'bg-yellow-400/15 text-zinc-950 dark:text-yellow-300 border border-yellow-400/40'
                      : 'text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  Edit Metadata
                </button>
                <button
                  type="button"
                  onClick={() => setTab('history')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                    tab === 'history'
                      ? 'bg-yellow-400/15 text-zinc-950 dark:text-yellow-300 border border-yellow-400/40'
                      : 'text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  <History className="w-3.5 h-3.5" />
                  <span>Riwayat Publikasi ({detail.publicationHistory.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setTab('audit')}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition-colors ${
                    tab === 'audit'
                      ? 'bg-yellow-400/15 text-zinc-950 dark:text-yellow-300 border border-yellow-400/40'
                      : 'text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  <ClipboardList className="w-3.5 h-3.5" />
                  <span>Log Audit ({detail.auditLogs.length})</span>
                </button>
              </div>

              {notice && (
                <div
                  className={`p-3 rounded-lg text-xs flex items-start gap-2 border ${
                    notice.type === 'success'
                      ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900/60 text-emerald-700 dark:text-emerald-300'
                      : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300'
                  }`}
                >
                  {notice.type === 'success' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  )}
                  <span>{notice.text}</span>
                </div>
              )}

              {tab === 'metadata' && (
                <form onSubmit={(e) => void handleSaveMetadata(e)} className="space-y-4">
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      Caption
                    </label>
                    <textarea
                      rows={4}
                      value={caption}
                      disabled={item.storageStatus === 'deleted'}
                      onChange={(e) => setCaption(e.target.value)}
                      placeholder="Tulis caption untuk digunakan saat publikasi ke semua platform..."
                      className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 disabled:opacity-60"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                      Tagar (Hashtags)
                    </label>
                    <input
                      type="text"
                      value={hashtags}
                      disabled={item.storageStatus === 'deleted'}
                      onChange={(e) => setHashtags(e.target.value)}
                      placeholder="#reels #shorts #tiktok"
                      className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 disabled:opacity-60"
                    />
                  </div>

                  <PublishingTextPreview
                    caption={caption}
                    hashtags={hashtags}
                    fallbackLabel={item.originalFilename}
                  />

                  <label className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/60 flex items-start gap-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={protectFromAutoDelete}
                      disabled={item.storageStatus === 'deleted'}
                      onChange={(e) => setProtectFromAutoDelete(e.target.checked)}
                      className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700 text-yellow-400 focus:ring-yellow-400"
                    />
                    <div className="space-y-0.5">
                      <p className="text-xs font-semibold flex items-center gap-1.5">
                        {protectFromAutoDelete ? (
                          <Lock className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                        ) : (
                          <Unlock className="w-3.5 h-3.5 text-zinc-400" />
                        )}
                        <span>Lindungi dari penghapusan otomatis</span>
                      </p>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        Jika aktif, file tidak akan masuk daftar pembersihan otomatis maupun pembersihan retensi.
                      </p>
                    </div>
                  </label>

                  {item.storageStatus !== 'deleted' && (
                    <div className="flex justify-end">
                      <button
                        type="submit"
                        disabled={saving}
                        className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
                      >
                        {saving ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Save className="w-3.5 h-3.5" />
                        )}
                        <span>Simpan Metadata</span>
                      </button>
                    </div>
                  )}
                </form>
              )}

              {tab === 'history' && (
                <div className="space-y-2.5">
                  {detail.publicationHistory.length === 0 ? (
                    <div className="py-12 text-center text-xs text-zinc-500">
                      Video ini belum pernah dipublikasikan ke platform mana pun.
                    </div>
                  ) : (
                    detail.publicationHistory.map((job) => (
                      <div
                        key={job.id}
                        className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <PlatformIcon platform={job.platform} className="w-4 h-4 shrink-0" />
                            <span className="text-xs font-semibold truncate">
                              {job.account_name || platformLabel(job.platform)}
                            </span>
                            {job.post_source_type && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-200 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400">
                                {job.post_source_type === 'muse_agent' ? 'Muse AI' : 'Manual'}
                              </span>
                            )}
                          </div>
                          <StatusIndicator status={job.status} />
                        </div>
                        <p className="text-xs text-zinc-600 dark:text-zinc-300 truncate">
                          {job.post_title || item.title}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                          <span className="font-mono-tabular">
                            {job.completed_at
                              ? `Selesai: ${formatDateId(job.completed_at, timezone)}`
                              : job.scheduled_for
                                ? `Jadwal: ${formatDateId(job.scheduled_for, timezone)}`
                                : `Dibuat: ${formatDateId(job.created_at, timezone)}`}
                          </span>
                          {job.published_url && (
                            <a
                              href={job.published_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                            >
                              <span>Buka Tautan Publikasi</span>
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                        {job.error_message && (
                          <p className="text-[11px] text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 px-2.5 py-1.5 rounded-md">
                            {job.error_code ? `[${job.error_code}] ` : ''}
                            {job.error_message}
                          </p>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}

              {tab === 'audit' && (
                <div className="space-y-2">
                  {detail.auditLogs.length === 0 ? (
                    <div className="py-12 text-center text-xs text-zinc-500">
                      Belum ada log audit tercatat untuk media ini.
                    </div>
                  ) : (
                    detail.auditLogs.map((log) => (
                      <div
                        key={log.id}
                        className="p-3 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/50 space-y-1 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono-tabular text-[11px] font-semibold uppercase tracking-wide text-zinc-600 dark:text-zinc-300">
                            {log.action}
                          </span>
                          <span className="text-[11px] text-zinc-500 font-mono-tabular">
                            {formatDateId(log.createdAt, timezone)}
                          </span>
                        </div>
                        <p className="text-zinc-700 dark:text-zinc-300">{log.summary}</p>
                        <p className="text-[10px] text-zinc-500">
                          Aktor: {log.actorType} · Status: {log.status}
                        </p>
                      </div>
                    ))
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
