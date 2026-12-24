import { useEffect, useMemo, useState } from 'react';
import {
  Bot,
  CalendarClock,
  CheckCircle2,
  Edit3,
  FileVideo,
  Play,
  RefreshCw,
  Search,
  Send,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateId, formatDurationSec } from '../api';
import { useIdleVisibility } from '../hooks/useIdleVisibility';
import { ManualUploadModal } from '../components/ManualUploadModal';
import { PlatformIcon, StatusIndicator } from '../components/PlatformIcons';
import { PublishingTextPreview } from '../components/PublishingTextPreview';
import type { ContentItem, ContentListResponse, PageId } from '../types';

type ContentFilter = 'all' | 'muse_agent' | 'manual' | 'draft' | 'scheduled';

export function UploadPage({
  onNavigate,
  timezone = 'Asia/Jakarta',
}: {
  onNavigate: (page: PageId) => void;
  timezone?: string;
}) {
  const [items, setItems] = useState<ContentItem[]>([]);
  const [museStatus, setMuseStatus] = useState<ContentListResponse['museStatus'] | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<ContentFilter>('all');
  const [search, setSearch] = useState('');
  const [manualModalOpen, setManualModalOpen] = useState(false);

  const [previewItem, setPreviewItem] = useState<{ title: string; url: string } | null>(null);
  const [editingItem, setEditingItem] = useState<ContentItem | null>(null);
  const [editCaption, setEditCaption] = useState('');
  const [editHashtags, setEditHashtags] = useState('');
  const [editPrivacy, setEditPrivacy] = useState<'public' | 'unlisted' | 'private' | 'followers_only'>('public');

  const [rescheduleItem, setRescheduleItem] = useState<ContentItem | null>(null);
  const [rescheduleLocal, setRescheduleLocal] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadContent = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiRequest<ContentListResponse>('/api/content');
      setItems(Array.isArray(res?.items) ? res.items : []);
      setMuseStatus(res?.museStatus ?? null);
    } catch (err) {
      if (!silent) {
        setError(err instanceof Error ? err.message : 'Gagal memuat daftar konten.');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    void loadContent();
  }, []);

  const hasActiveJobs = items.some((i) => i.overallStatus === 'Queued' || i.overallStatus === 'Processing');
  const { shouldPoll } = useIdleVisibility({
    enabled: hasActiveJobs,
    onResume: () => {
      void loadContent(true);
    },
  });

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void loadContent(true);
    }, 30000);
    return () => window.clearInterval(timer);
  }, [shouldPoll]);

  const counts = useMemo(() => {
    const isAgentItem = (i: ContentItem) =>
      i.sourceType === 'muse_agent' || i.sourceType === 'ai_agent' || Boolean(i.agentId);
    return {
      all: items.length,
      muse_agent: items.filter(isAgentItem).length,
      manual: items.filter((i) => !isAgentItem(i)).length,
      draft: items.filter((i) => i.overallStatus === 'Draft').length,
      scheduled: items.filter((i) => i.overallStatus === 'Scheduled' || i.overallStatus === 'Queued').length,
    };
  }, [items]);

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      const isAgentItem =
        item.sourceType === 'muse_agent' || item.sourceType === 'ai_agent' || Boolean(item.agentId);
      if (filter === 'muse_agent' && !isAgentItem) return false;
      if (filter === 'manual' && isAgentItem) return false;
      if (filter === 'draft' && item.overallStatus !== 'Draft') return false;
      if (filter === 'scheduled' && item.overallStatus !== 'Scheduled' && item.overallStatus !== 'Queued') {
        return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.universalCaption.toLowerCase().includes(q) ||
        item.hashtags.toLowerCase().includes(q) ||
        (item.agentName || '').toLowerCase().includes(q) ||
        item.media.filename.toLowerCase().includes(q)
      );
    });
  }, [items, filter, search]);

  const handlePreview = async (item: ContentItem) => {
    setError(null);
    if (item.media.deleted) {
      setError('File video sudah dihapus dari penyimpanan sementara.');
      return;
    }
    if (item.media.previewUrl) {
      setPreviewItem({ title: item.title, url: item.media.previewUrl });
      return;
    }
    try {
      const res = await apiRequest<{ ok: boolean; previewUrl: string | null; message?: string }>(
        `/api/media/${item.media.id}/preview-url`
      );
      if (!res.ok || !res.previewUrl) {
        setError(res.message || 'Signed preview URL video tidak tersedia.');
        return;
      }
      setPreviewItem({ title: item.title, url: res.previewUrl });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat pratinjau video.');
    }
  };

  const openEditModal = (item: ContentItem) => {
    setEditingItem(item);
    setEditCaption(item.universalCaption);
    setEditHashtags(item.hashtags);
    const priv = (item.targets[0]?.privacy_status || 'public') as 'public' | 'unlisted' | 'private' | 'followers_only';
    setEditPrivacy(priv);
    setError(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem) return;
    setBusyId(editingItem.id);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/posts/${editingItem.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          universalCaption: editCaption,
          hashtags: editHashtags,
          privacyStatus: editPrivacy,
        }),
      });
      setEditingItem(null);
      setNotice('Metadata konten berhasil diperbarui.');
      await loadContent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan perubahan metadata.');
    } finally {
      setBusyId(null);
    }
  };

  const openRescheduleModal = (item: ContentItem) => {
    setRescheduleItem(item);
    const base = item.scheduledAt ? new Date(item.scheduledAt) : new Date(Date.now() + 3600 * 1000);
    const localIso = new Date(base.getTime() - base.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    setRescheduleLocal(localIso);
    setError(null);
  };

  const handleConfirmReschedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rescheduleItem || !rescheduleLocal) return;
    setBusyId(rescheduleItem.id);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/posts/${rescheduleItem.id}/reschedule`, {
        method: 'POST',
        body: JSON.stringify({ scheduledAt: new Date(rescheduleLocal).toISOString() }),
      });
      setRescheduleItem(null);
      setNotice('Jadwal publikasi konten diperbarui.');
      await loadContent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menjadwalkan ulang konten.');
    } finally {
      setBusyId(null);
    }
  };

  const handlePublishNow = async (item: ContentItem) => {
    setBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/posts/${item.id}/publish`, { method: 'POST' });
      setNotice(`"${item.title}" dikirim ke antrean untuk segera dipublikasikan.`);
      await loadContent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mempublikasikan konten.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDeletePost = async (item: ContentItem) => {
    setBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; mediaDeleted: boolean }>(`/api/posts/${item.id}`, {
        method: 'DELETE',
      });
      setConfirmDeleteId(null);
      setNotice(
        res.mediaDeleted
          ? `Konten "${item.title}" dan file videonya di penyimpanan telah dihapus.`
          : `Konten "${item.title}" berhasil dihapus.`
      );
      await loadContent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus konten.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Konten & Otomasi Publikasi</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Video yang dikirim otomatis oleh agen AI Muse tampil dan diproses di sini. Unggah manual tersedia sebagai opsi sekunder.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadContent()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Segarkan</span>
          </button>
          <button
            type="button"
            onClick={() => setManualModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
          >
            <UploadCloud className="w-3.5 h-3.5" />
            <span>Unggah Manual</span>
          </button>
        </div>
      </div>

      {/* Muse Agent Status Strip */}
      <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
        <div className="flex items-start sm:items-center gap-2.5 min-w-0">
          <Bot className="w-4 h-4 text-amber-600 dark:text-yellow-400 shrink-0 mt-0.5 sm:mt-0" />
          <div className="min-w-0 space-y-0.5">
            <p className="font-semibold">
              Status Otomasi Agen AI Muse ·{' '}
              <span className="font-mono-tabular">
                {museStatus ? `${museStatus.activeApiKeys} API Key Aktif` : 'Memeriksa...'}
              </span>
            </p>
            <p className="text-zinc-500 dark:text-zinc-400 truncate">
              {museStatus?.lastActivity
                ? `Aktivitas terakhir terverifikasi: ${museStatus.lastActivity.method} ${museStatus.lastActivity.path} (${museStatus.lastActivity.status_code}) · ${formatDateId(museStatus.lastActivity.created_at, timezone)}`
                : 'Belum ada aktivitas REST API dari agen AI Muse yang tercatat.'}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => onNavigate('integrations')}
          className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 whitespace-nowrap shrink-0"
        >
          Kelola Integrasi Muse
        </button>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 flex items-center justify-between gap-3">
          <span className="text-xs font-medium text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            {notice}
          </span>
          <button
            type="button"
            onClick={() => onNavigate('queue')}
            className="text-xs font-semibold underline text-emerald-800 dark:text-emerald-300 whitespace-nowrap"
          >
            Lihat Antrean
          </button>
        </div>
      )}

      {/* Filter Tabs & Search */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: 'all', label: 'Semua Konten', count: counts.all },
              { id: 'muse_agent', label: 'Muse Agent', count: counts.muse_agent },
              { id: 'manual', label: 'Manual', count: counts.manual },
              { id: 'draft', label: 'Draf', count: counts.draft },
              { id: 'scheduled', label: 'Terjadwal', count: counts.scheduled },
            ] as const
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilter(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                  active
                    ? 'bg-yellow-400/15 border-yellow-400 text-zinc-950 dark:text-yellow-300'
                    : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                }`}
              >
                <span>{tab.label}</span>
                <span className="ml-1.5 font-mono-tabular text-[11px] opacity-75">({tab.count})</span>
              </button>
            );
          })}
        </div>

        <div className="relative w-full md:w-64">
          <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Cari judul, caption, tagar..."
            className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 focus:outline-none focus:ring-2 focus:ring-yellow-400"
          />
        </div>
      </div>

      {/* Content List */}
      {loading && items.length === 0 ? (
        <div className="space-y-3 animate-pulse">
          {Array.from({ length: 3 }).map((_, i) => (
            <div
              key={i}
              className="h-36 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
            />
          ))}
        </div>
      ) : filteredItems.length === 0 ? (
        <div className="p-10 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-center space-y-3">
          <div className="mx-auto w-10 h-10 rounded-lg bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center">
            <FileVideo className="w-5 h-5 text-zinc-500" />
          </div>
          <div className="space-y-1 max-w-md mx-auto">
            <p className="text-sm font-semibold">
              {items.length === 0 ? 'Belum ada konten yang masuk' : 'Tidak ada konten yang cocok dengan filter'}
            </p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {items.length === 0
                ? 'Klip video yang dikirim oleh Muse AI Agent melalui REST API (/api/v1/media/presign dan /api/v1/publish) akan tampil otomatis di halaman ini.'
                : 'Coba ubah filter kategori atau kata kunci pencarian Anda.'}
            </p>
          </div>
          {items.length === 0 && (
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => onNavigate('integrations')}
                className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
              >
                Lihat Panduan REST API Muse
              </button>
              <button
                type="button"
                onClick={() => setManualModalOpen(true)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Unggah Manual
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {filteredItems.map((item) => {
            const isProcessing = item.overallStatus === 'Processing';
            const canPublish = item.targets.some(
              (t) =>
                t.job_status === 'Draft' ||
                t.job_status === 'Scheduled' ||
                t.job_status === 'Failed' ||
                t.job_status === 'Action Required'
            );
            const canReschedule =
              !item.media.deleted &&
              !isProcessing &&
              item.targets.some(
                (t) =>
                  t.job_status === 'Draft' ||
                  t.job_status === 'Scheduled' ||
                  t.job_status === 'Queued' ||
                  t.job_status === 'Failed' ||
                  t.job_status === 'Action Required'
              );
            const primarySchedule =
              item.scheduledAt || item.targets.find((t) => t.scheduled_for)?.scheduled_for || null;

            return (
              <article
                key={item.id}
                className="p-4 sm:p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row gap-4"
              >
                {/* Video Thumbnail */}
                <div className="w-full sm:w-32 shrink-0">
                  <div className="aspect-[9/16] max-h-52 sm:max-h-48 mx-auto rounded-lg overflow-hidden bg-zinc-950 border border-zinc-200 dark:border-zinc-800 relative group">
                    {item.media.previewUrl && !item.media.deleted ? (
                      <>
                        <video
                          src={`${item.media.previewUrl}#t=0.5`}
                          preload="metadata"
                          muted
                          playsInline
                          className="w-full h-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => void handlePreview(item)}
                          aria-label={`Putar pratinjau ${item.title}`}
                          className="absolute inset-0 bg-black/35 opacity-90 group-hover:bg-black/50 transition-colors flex items-center justify-center"
                        >
                          <span className="w-9 h-9 rounded-full bg-yellow-400 text-zinc-950 flex items-center justify-center shadow">
                            <Play className="w-4 h-4 fill-current ml-0.5" />
                          </span>
                        </button>
                      </>
                    ) : (
                      <div className="w-full h-full flex flex-col items-center justify-center text-zinc-500 p-2 text-center gap-1">
                        <FileVideo className="w-5 h-5" />
                        <span className="text-[10px]">
                          {item.media.deleted ? 'Media Dihapus' : 'Tidak Tersedia'}
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Content Details */}
                <div className="flex-1 min-w-0 flex flex-col justify-between gap-3">
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <h3 className="text-sm font-bold leading-snug truncate">{item.title}</h3>
                        <p className="text-xs text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="inline-flex items-center gap-1 font-medium text-zinc-700 dark:text-zinc-300">
                            {item.sourceType === 'muse_agent' || item.sourceType === 'ai_agent' || item.agentId ? (
                              <>
                                <Bot className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
                                <span>{item.agentName || 'Muse AI (Legacy)'}</span>
                              </>
                            ) : (
                              <>
                                <UploadCloud className="w-3.5 h-3.5" />
                                <span>Manual Upload</span>
                              </>
                            )}
                          </span>
                          <span>·</span>
                          <span className="font-mono-tabular truncate max-w-[200px]">{item.media.filename}</span>
                          <span>·</span>
                          <span className="font-mono-tabular">
                            {formatBytes(item.media.fileSizeBytes)}
                            {item.media.durationSeconds ? ` · ${formatDurationSec(item.media.durationSeconds)}` : ''}
                          </span>
                        </p>
                      </div>
                      <StatusIndicator status={item.overallStatus} />
                    </div>

                    {(item.universalCaption || item.hashtags) && (
                      <div className="text-xs space-y-1">
                        {item.universalCaption && (
                          <p className="text-zinc-700 dark:text-zinc-300 line-clamp-2">{item.universalCaption}</p>
                        )}
                        {item.hashtags && (
                          <p className="text-zinc-500 font-mono-tabular text-[11px] truncate">{item.hashtags}</p>
                        )}
                      </div>
                    )}

                    {/* Target Accounts */}
                    <div className="pt-1 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
                      {item.targets.map((t) => (
                        <span key={t.id} className="inline-flex items-center gap-1.5">
                          <PlatformIcon platform={t.platform} className="w-3.5 h-3.5 shrink-0" />
                          <span className="font-medium truncate max-w-[140px]">{t.account_name}</span>
                          <span className="text-zinc-400">·</span>
                          <StatusIndicator status={t.job_status || 'Draft'} />
                        </span>
                      ))}
                    </div>

                    <p className="text-[11px] text-zinc-500 font-mono-tabular flex flex-wrap items-center gap-x-2">
                      <span>Dibuat: {formatDateId(item.createdAt, timezone)}</span>
                      {primarySchedule && (
                        <>
                          <span>·</span>
                          <span className="inline-flex items-center gap-1 text-amber-700 dark:text-yellow-400">
                            <CalendarClock className="w-3 h-3" />
                            <span>Jadwal: {formatDateId(primarySchedule, timezone)}</span>
                          </span>
                        </>
                      )}
                    </p>
                  </div>

                  {/* Actions */}
                  <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center gap-2">
                    {!item.media.deleted && (
                      <button
                        type="button"
                        onClick={() => void handlePreview(item)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <Play className="w-3 h-3" />
                        <span>Pratinjau</span>
                      </button>
                    )}

                    {!isProcessing && (
                      <button
                        type="button"
                        onClick={() => openEditModal(item)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <Edit3 className="w-3 h-3" />
                        <span>Edit Metadata</span>
                      </button>
                    )}

                    {canReschedule && (
                      <button
                        type="button"
                        onClick={() => openRescheduleModal(item)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <CalendarClock className="w-3 h-3" />
                        <span>Jadwalkan</span>
                      </button>
                    )}

                    {canPublish && !item.media.deleted && (
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handlePublishNow(item)}
                        className="inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
                      >
                        <Send className="w-3 h-3" />
                        <span>Publikasikan Sekarang</span>
                      </button>
                    )}

                    {!isProcessing &&
                      (confirmDeleteId === item.id ? (
                        <span className="inline-flex items-center gap-1.5 ml-auto">
                          <button
                            type="button"
                            disabled={busyId === item.id}
                            onClick={() => void handleDeletePost(item)}
                            className="px-2.5 py-1 text-xs font-semibold rounded-lg bg-red-600 text-white hover:bg-red-500 disabled:opacity-50"
                          >
                            Konfirmasi Hapus
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-2 py-1 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800"
                          >
                            Batal
                          </button>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(item.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900/70 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 ml-auto"
                        >
                          <Trash2 className="w-3 h-3" />
                          <span>Hapus</span>
                        </button>
                      ))}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Manual Upload Modal (Secondary) */}
      <ManualUploadModal
        open={manualModalOpen}
        onClose={() => setManualModalOpen(false)}
        onUploaded={(msg) => {
          setNotice(msg);
          void loadContent(true);
        }}
        onNavigate={onNavigate}
      />

      {/* Video Preview Modal */}
      {previewItem && (
        <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4">
          <div className="w-full max-w-xl rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-4 space-y-3">
            <div className="flex items-center justify-between gap-3">
              <p className="text-sm font-semibold truncate">{previewItem.title}</p>
              <button
                type="button"
                onClick={() => setPreviewItem(null)}
                className="px-3 py-1 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Tutup
              </button>
            </div>
            <div className="rounded-lg overflow-hidden bg-zinc-950 max-h-[72vh] flex items-center justify-center">
              <video src={previewItem.url} controls autoPlay className="max-h-[72vh] w-full object-contain" />
            </div>
          </div>
        </div>
      )}

      {/* Edit Metadata Modal */}
      {editingItem && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveEdit}
            className="w-full max-w-lg rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4"
          >
            <h3 className="text-base font-bold">Edit Metadata Konten</h3>
            <div>
              <label className="block text-xs font-medium mb-1">Caption</label>
              <textarea
                rows={4}
                value={editCaption}
                onChange={(e) => setEditCaption(e.target.value)}
                placeholder="Tulis caption untuk semua platform..."
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Tagar (Hashtags)</label>
              <input
                type="text"
                value={editHashtags}
                onChange={(e) => setEditHashtags(e.target.value)}
                placeholder="#shorts #reels #tiktok"
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
            </div>
            <PublishingTextPreview
              caption={editCaption}
              hashtags={editHashtags}
              fallbackLabel={editingItem.media.filename}
              compact
            />
            <div>
              <label className="block text-xs font-medium mb-1">Visibilitas</label>
              <select
                value={editPrivacy}
                onChange={(e) =>
                  setEditPrivacy(e.target.value as 'public' | 'unlisted' | 'private' | 'followers_only')
                }
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="public">Publik</option>
                <option value="followers_only">Pengikut Saja</option>
                <option value="unlisted">Tidak Tercantum</option>
                <option value="private">Privat</option>
              </select>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={busyId === editingItem.id}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
              >
                {busyId === editingItem.id ? 'Menyimpan...' : 'Simpan Perubahan'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Reschedule Modal */}
      {rescheduleItem && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmReschedule}
            className="w-full max-w-md rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4"
          >
            <div>
              <h3 className="text-base font-bold">Jadwalkan Publikasi</h3>
              <p className="text-xs text-zinc-500 truncate mt-0.5">{rescheduleItem.title}</p>
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Waktu Publikasi</label>
              <input
                type="datetime-local"
                required
                value={rescheduleLocal}
                onChange={(e) => setRescheduleLocal(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setRescheduleItem(null)}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={busyId === rescheduleItem.id}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
              >
                {busyId === rescheduleItem.id ? 'Menyimpan...' : 'Simpan Jadwal'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
