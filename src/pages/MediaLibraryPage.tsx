import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CalendarClock,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  Film,
  HardDrive,
  LayoutGrid,
  List,
  Loader2,
  Lock,
  Pencil,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UploadCloud,
  User,
  X,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateId, formatDurationSec } from '../api';
import { PlatformIcon, platformLabel } from '../components/PlatformIcons';
import { MediaDetailModal } from '../components/MediaDetailModal';
import { MediaReusePublishModal } from '../components/MediaReusePublishModal';
import { MediaUploadDrawer } from '../components/MediaUploadDrawer';
import { StorageManagementModal } from '../components/StorageManagementModal';
import type {
  AccountGroup,
  AiAgentSummary,
  ContentBatch,
  ContentProject,
  MediaLibraryItem,
  MediaLibraryResponse,
  MediaStorageStats,
  PageId,
  PlatformId,
  SocialAccount,
} from '../types';

function publicationBadgeClass(status: MediaLibraryItem['publicationStatus']): string {
  switch (status) {
    case 'published':
      return 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30';
    case 'partial_failed':
      return 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30';
    case 'failed':
      return 'bg-red-500/15 text-red-700 dark:text-red-300 border-red-500/30';
    case 'processing':
      return 'bg-sky-500/15 text-sky-700 dark:text-sky-300 border-sky-500/30';
    case 'scheduled':
      return 'bg-violet-500/15 text-violet-700 dark:text-violet-300 border-violet-500/30';
    default:
      return 'bg-zinc-500/15 text-zinc-700 dark:text-zinc-300 border-zinc-500/30';
  }
}

function storageBadgeLabel(status: MediaLibraryItem['storageStatus']): {
  label: string;
  cls: string;
} {
  switch (status) {
    case 'available':
      return {
        label: 'Tersedia',
        cls: 'text-emerald-700 dark:text-emerald-400',
      };
    case 'missing_in_storage':
      return {
        label: 'Hilang di R2',
        cls: 'text-red-600 dark:text-red-400',
      };
    case 'delete_failed':
      return {
        label: 'Gagal Hapus',
        cls: 'text-amber-700 dark:text-yellow-400',
      };
    case 'deleted':
      return {
        label: 'Dihapus',
        cls: 'text-zinc-500',
      };
    default:
      return {
        label: 'Tertunda',
        cls: 'text-sky-600 dark:text-sky-400',
      };
  }
}

export function MediaLibraryPage({
  onNavigate,
  timezone,
}: {
  onNavigate: (page: PageId) => void;
  timezone: string;
}) {
  const [items, setItems] = useState<MediaLibraryItem[]>([]);
  const [stats, setStats] = useState<MediaStorageStats | null>(null);
  const [pagination, setPagination] = useState({
    page: 1,
    pageSize: 24,
    totalItems: 0,
    totalPages: 1,
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Filters & view state
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'muse_agent' | 'manual'>('all');
  const [agentFilter, setAgentFilter] = useState<string>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [accountFilter, setAccountFilter] = useState<string>('all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [projects, setProjects] = useState<ContentProject[]>([]);
  const [batches, setBatches] = useState<ContentBatch[]>([]);
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [batchFilter, setBatchFilter] = useState<string>('all');
  const [versionFilter, setVersionFilter] = useState<'all' | 'latest_only' | 'old_versions'>('all');
  const [reviewFilter, setReviewFilter] = useState<'all' | 'pending' | 'approved' | 'changes_requested'>('all');
  const [duplicatesOnly, setDuplicatesOnly] = useState(false);
  const [pubFilter, setPubFilter] = useState<string>('all');
  const [storageFilter, setStorageFilter] = useState<string>('active');
  const [sizeFilter, setSizeFilter] = useState<'all' | 'small' | 'medium' | 'large'>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sortBy, setSortBy] = useState<
    'created_desc' | 'created_asc' | 'size_desc' | 'size_asc' | 'title_asc'
  >('created_desc');
  const [showAdvancedFilters, setShowAdvancedFilters] = useState(false);
  const [page, setPage] = useState(1);

  // Modals & Drawers
  const [uploadOpen, setUploadOpen] = useState(false);
  const [storageModalOpen, setStorageModalOpen] = useState(false);
  const [detailMediaId, setDetailMediaId] = useState<string | null>(null);
  const [publishItem, setPublishItem] = useState<MediaLibraryItem | null>(null);

  // Selection & Delete confirmations
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [singleDeleteTarget, setSingleDeleteTarget] = useState<MediaLibraryItem | null>(null);
  const [singleDeleteConfirmed, setSingleDeleteConfirmed] = useState(false);
  const [singleDeleting, setSingleDeleting] = useState(false);
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [bulkDeleteConfirmed, setBulkDeleteConfirmed] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 280);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    Promise.all([
      apiRequest<{ agents: AiAgentSummary[] }>('/api/agents?includeArchived=1').catch(() => ({ agents: [] })),
      apiRequest<{ accounts: SocialAccount[]; groups: AccountGroup[] }>('/api/accounts').catch(() => ({
        accounts: [],
        groups: [],
      })),
      apiRequest<{ projects: ContentProject[] }>('/api/projects').catch(() => ({ projects: [] })),
      apiRequest<{ batches: ContentBatch[] }>('/api/batches').catch(() => ({ batches: [] })),
    ])
      .then(([agRes, accRes, projRes, batchRes]) => {
        setAgents(Array.isArray(agRes?.agents) ? agRes.agents : []);
        setAccounts(Array.isArray(accRes?.accounts) ? accRes.accounts : []);
        setGroups(Array.isArray(accRes?.groups) ? accRes.groups : []);
        setProjects(Array.isArray(projRes?.projects) ? projRes.projects : []);
        setBatches(Array.isArray(batchRes?.batches) ? batchRes.batches : []);
      })
      .catch(() => undefined);
  }, []);

  const loadLibrary = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (debouncedSearch) qs.set('search', debouncedSearch);
      if (sourceFilter !== 'all') qs.set('source', sourceFilter);
      if (agentFilter !== 'all') qs.set('agentId', agentFilter);
      if (groupFilter !== 'all') qs.set('accountGroupId', groupFilter);
      if (accountFilter !== 'all') qs.set('accountId', accountFilter);
      if (platformFilter !== 'all') qs.set('platform', platformFilter);
      if (pubFilter !== 'all') qs.set('publicationStatus', pubFilter);
      if (storageFilter) qs.set('storageStatus', storageFilter);
      if (sizeFilter !== 'all') qs.set('sizeFilter', sizeFilter);
      if (projectFilter !== 'all') qs.set('projectId', projectFilter);
      if (batchFilter !== 'all') qs.set('batchId', batchFilter);
      if (versionFilter !== 'all') qs.set('versionFilter', versionFilter);
      if (reviewFilter !== 'all') qs.set('reviewStatus', reviewFilter);
      if (duplicatesOnly) qs.set('duplicatesOnly', '1');
      if (dateFrom) qs.set('dateFrom', dateFrom);
      if (dateTo) qs.set('dateTo', dateTo);
      qs.set('sortBy', sortBy);
      qs.set('page', String(page));
      qs.set('pageSize', '24');

      const res = await apiRequest<MediaLibraryResponse>(`/api/media/library?${qs.toString()}`);
      setItems(Array.isArray(res.items) ? res.items : []);
      setStats(res.stats || null);
      setPagination(
        res.pagination || { page: 1, pageSize: 24, totalItems: 0, totalPages: 1 }
      );
      setSelectedIds((prev) => prev.filter((id) => (res.items || []).some((it) => it.id === id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat Pustaka Media.');
    } finally {
      setLoading(false);
    }
  }, [debouncedSearch, sourceFilter, agentFilter, groupFilter, accountFilter, platformFilter, pubFilter, storageFilter, sizeFilter, projectFilter, batchFilter, versionFilter, reviewFilter, duplicatesOnly, dateFrom, dateTo, sortBy, page]);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  const selectableItems = useMemo(
    () => items.filter((i) => i.storageStatus !== 'deleted'),
    [items]
  );

  const selectedItems = useMemo(
    () => items.filter((i) => selectedIds.includes(i.id)),
    [items, selectedIds]
  );

  const selectedBytes = useMemo(
    () => selectedItems.reduce((acc, i) => acc + i.fileSizeBytes, 0),
    [selectedItems]
  );

  const allSelectableSelected =
    selectableItems.length > 0 && selectableItems.every((i) => selectedIds.includes(i.id));

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((itemId) => itemId !== id) : [...prev, id]
    );
  };

  const toggleSelectAll = () => {
    if (allSelectableSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(selectableItems.map((i) => i.id));
    }
  };

  const handleDownload = async (item: MediaLibraryItem) => {
    setDownloadingId(item.id);
    setBanner(null);
    try {
      const res = await apiRequest<{ ok: boolean; downloadUrl: string; filename: string }>(
        `/api/media/${item.id}/download-url`
      );
      const anchor = document.createElement('a');
      anchor.href = res.downloadUrl;
      anchor.download = res.filename || item.originalFilename || 'video.mp4';
      anchor.rel = 'noopener noreferrer';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Gagal mengunduh file video.',
      });
    } finally {
      setDownloadingId(null);
    }
  };

  const handleConfirmSingleDelete = async () => {
    if (!singleDeleteTarget || !singleDeleteConfirmed) return;
    const target = singleDeleteTarget;
    setSingleDeleting(true);
    setBanner(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        deleted?: boolean;
        alreadyDeleted?: boolean;
        message: string;
      }>(`/api/media/${target.id}`, { method: 'DELETE' });
      setBanner({
        type: 'success',
        text: res.message || `Video "${target.title}" berhasil dihapus permanen.`,
      });
      if (detailMediaId === target.id) setDetailMediaId(null);
      if (storageFilter !== 'deleted' && storageFilter !== 'all') {
        setItems((prev) => prev.filter((it) => it.id !== target.id));
      }
      setSelectedIds((prev) => prev.filter((id) => id !== target.id));
      setSingleDeleteTarget(null);
      setSingleDeleteConfirmed(false);
      await loadLibrary();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Penghapusan video gagal.',
      });
      setSingleDeleteTarget(null);
      setSingleDeleteConfirmed(false);
      await loadLibrary();
    } finally {
      setSingleDeleting(false);
    }
  };

  const handleConfirmBulkDelete = async () => {
    if (selectedIds.length === 0 || !bulkDeleteConfirmed) return;
    setBulkDeleting(true);
    setBanner(null);
    try {
      const res = await apiRequest<{
        ok: boolean;
        deletedCount: number;
        alreadyDeletedCount?: number;
        blockedCount: number;
        failedCount: number;
        pendingReconciliationCount?: number;
        results?: Array<{ mediaAssetId: string; deleted?: boolean; alreadyDeleted?: boolean }>;
      }>('/api/media/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({
          mediaAssetIds: selectedIds,
          confirmed: true,
        }),
      });
      const removedIds = new Set(
        (res.results || [])
          .filter((r) => r.deleted || r.alreadyDeleted)
          .map((r) => r.mediaAssetId)
      );
      if (removedIds.size > 0 && storageFilter !== 'deleted' && storageFilter !== 'all') {
        setItems((prev) => prev.filter((it) => !removedIds.has(it.id)));
      }
      const parts = [
        `${res.deletedCount} dihapus permanen`,
        ...(res.alreadyDeletedCount ? [`${res.alreadyDeletedCount} sudah terhapus sebelumnya`] : []),
        `${res.blockedCount} dilindungi tugas aktif`,
        `${res.failedCount} gagal`,
        ...(res.pendingReconciliationCount
          ? [`${res.pendingReconciliationCount} perlu coba ulang / rekonsiliasi`]
          : []),
      ];
      setBanner({
        type: res.failedCount > 0 ? 'error' : 'success',
        text: `Hapus massal selesai: ${parts.join(', ')}.`,
      });
      setBulkDeleteOpen(false);
      setBulkDeleteConfirmed(false);
      setSelectedIds([]);
      await loadLibrary();
    } catch (err) {
      setBanner({
        type: 'error',
        text: err instanceof Error ? err.message : 'Hapus massal gagal dijalankan.',
      });
      await loadLibrary();
    } finally {
      setBulkDeleting(false);
    }
  };

  const openPublishById = async (mediaAssetId: string) => {
    const existing = items.find((i) => i.id === mediaAssetId);
    if (existing) {
      setPublishItem(existing);
      return;
    }
    try {
      const res = await apiRequest<{ item: MediaLibraryItem }>(`/api/media/${mediaAssetId}/detail`);
      if (res.item) setPublishItem(res.item);
    } catch {
      // Ignore if not loaded yet
    }
  };

  const resetFilters = () => {
    setSearchInput('');
    setDebouncedSearch('');
    setSourceFilter('all');
    setPubFilter('all');
    setStorageFilter('active');
    setSizeFilter('all');
    setDateFrom('');
    setDateTo('');
    setSortBy('created_desc');
    setPage(1);
  };

  const hasActiveFilters =
    Boolean(debouncedSearch) ||
    sourceFilter !== 'all' ||
    pubFilter !== 'all' ||
    storageFilter !== 'active' ||
    sizeFilter !== 'all' ||
    Boolean(dateFrom) ||
    Boolean(dateTo);

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Pustaka Media</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Kelola video Muse AI dan unggahan manual di Cloudflare R2, pratinjau, publikasikan ulang, dan kendalikan retensi penyimpanan.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadLibrary()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Segarkan</span>
          </button>
          <button
            type="button"
            onClick={() => setStorageModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <HardDrive className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
            <span>Manajemen Penyimpanan</span>
          </button>
          <button
            type="button"
            onClick={() => setUploadOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
          >
            <UploadCloud className="w-3.5 h-3.5" />
            <span>Unggah Video</span>
          </button>
        </div>
      </div>

      {/* Storage Stats Cards */}
      {stats && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-1">
            <div className="flex items-center justify-between text-xs text-zinc-500">
              <span>Total Penyimpanan Aktif</span>
              <span className="font-mono-tabular">
                {stats.r2Configured ? 'Cloudflare R2' : 'Lokal Preview'}
              </span>
            </div>
            <p className="text-xl font-bold font-mono-tabular">{formatBytes(stats.totalBytes)}</p>
            <p className="text-[11px] text-zinc-500 font-mono-tabular">
              {stats.totalActiveFiles} file aktif
              {stats.missingOrErrorFiles > 0 ? ` · ${stats.missingOrErrorFiles} perlu perhatian` : ''}
            </p>
          </div>

          <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-1">
            <p className="text-xs text-zinc-500">Sumber Media</p>
            <p className="text-sm font-semibold font-mono-tabular">
              Muse AI: {stats.museFiles} ({formatBytes(stats.museBytes)})
            </p>
            <p className="text-xs text-zinc-500 font-mono-tabular">
              Manual: {stats.manualFiles} ({formatBytes(stats.manualBytes)})
            </p>
          </div>

          <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-1">
            <p className="text-xs text-zinc-500">Dilindungi (Tugas Aktif / Kunci)</p>
            <p className="text-xl font-bold font-mono-tabular">
              {stats.protectedActiveJobFiles + stats.manuallyProtectedFiles} file
            </p>
            <p className="text-[11px] text-zinc-500 font-mono-tabular">
              {stats.protectedActiveJobFiles} tugas aktif · {stats.manuallyProtectedFiles} dikunci
            </p>
          </div>

          <button
            type="button"
            onClick={() => setStorageModalOpen(true)}
            className="text-left p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:border-yellow-400/60 transition-colors space-y-1"
          >
            <div className="flex items-center justify-between text-xs text-zinc-500">
              <span>Dapat Dibersihkan</span>
              <ShieldCheck className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
            </div>
            <p className="text-xl font-bold font-mono-tabular">
              {formatBytes(stats.eligibleCleanupBytes)}
            </p>
            <p className="text-[11px] text-amber-700 dark:text-yellow-400 font-mono-tabular">
              {stats.eligibleCleanupFiles} file · Retensi:{' '}
              {stats.retentionPolicy.mode === 'indefinite'
                ? 'Selamanya'
                : stats.retentionPolicy.mode === 'custom'
                  ? `${stats.retentionPolicy.customDays} hari`
                  : stats.retentionPolicy.mode.replace('d', ' hari')}
            </p>
          </button>
        </div>
      )}

      {/* Banner Notification */}
      {banner && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            banner.type === 'success'
              ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900/60 text-emerald-800 dark:text-emerald-300'
              : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900/60 text-red-700 dark:text-red-300'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            {banner.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{banner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="p-1 rounded hover:bg-black/10 shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
          <div className="relative flex-1 min-w-0">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Cari judul, nama berkas, caption, atau hashtag..."
              className="w-full pl-9 pr-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={agentFilter}
              onChange={(e) => {
                const v = e.target.value;
                setAgentFilter(v);
                setSourceFilter('all');
                setPage(1);
              }}
              className="px-2.5 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            >
              <option value="all">Semua Sumber / Agent</option>
              <option value="manual">Manual Upload</option>
              <option value="legacy_muse">Muse AI (Legacy)</option>
              {agents.map((ag) => (
                <option key={ag.id} value={ag.id}>
                  Agent: {ag.name}
                </option>
              ))}
            </select>

            <select
              value={pubFilter}
              onChange={(e) => {
                setPubFilter(e.target.value);
                setPage(1);
              }}
              className="px-2.5 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            >
              <option value="all">Semua Status Publikasi</option>
              <option value="unpublished">Belum Dipublikasikan</option>
              <option value="scheduled">Terjadwal</option>
              <option value="processing">Diproses</option>
              <option value="published">Terpublikasi</option>
              <option value="partial_failed">Sebagian Gagal</option>
              <option value="failed">Gagal</option>
            </select>

            <select
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value as typeof sortBy);
                setPage(1);
              }}
              className="px-2.5 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            >
              <option value="created_desc">Terbaru</option>
              <option value="created_asc">Terlama</option>
              <option value="size_desc">Ukuran Terbesar</option>
              <option value="size_asc">Ukuran Terkecil</option>
              <option value="title_asc">Judul A–Z</option>
            </select>

            <button
              type="button"
              onClick={() => setShowAdvancedFilters((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-2 text-xs font-medium rounded-lg border transition-colors ${
                showAdvancedFilters
                  ? 'border-yellow-400 bg-yellow-400/15 text-zinc-950 dark:text-yellow-300'
                  : 'border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950'
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
              <span>Filter Lanjutan</span>
            </button>

            <div className="inline-flex rounded-lg border border-zinc-200 dark:border-zinc-800 overflow-hidden">
              <button
                type="button"
                onClick={() => setViewMode('grid')}
                title="Tampilan Grid"
                aria-label="Tampilan Grid"
                className={`p-2 ${
                  viewMode === 'grid'
                    ? 'bg-yellow-400 text-zinc-950'
                    : 'bg-zinc-50 dark:bg-zinc-950 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
                }`}
              >
                <LayoutGrid className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setViewMode('list')}
                title="Tampilan Daftar"
                aria-label="Tampilan Daftar"
                className={`p-2 ${
                  viewMode === 'list'
                    ? 'bg-yellow-400 text-zinc-950'
                    : 'bg-zinc-50 dark:bg-zinc-950 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100'
                }`}
              >
                <List className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {showAdvancedFilters && (
          <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Account Group</label>
              <select
                value={groupFilter}
                onChange={(e) => {
                  setGroupFilter(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="all">Semua Account Group</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Akun Sosial</label>
              <select
                value={accountFilter}
                onChange={(e) => {
                  setAccountFilter(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="all">Semua Akun Sosial</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.display_name} ({platformLabel(a.platform)})
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Platform</label>
              <select
                value={platformFilter}
                onChange={(e) => {
                  setPlatformFilter(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="all">Semua Platform</option>
                {(['youtube', 'tiktok', 'facebook', 'instagram'] as PlatformId[]).map((p) => (
                  <option key={p} value={p}>
                    {platformLabel(p)}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Status Penyimpanan</label>
              <select
                value={storageFilter}
                onChange={(e) => {
                  setStorageFilter(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="active">Aktif (Belum Dihapus)</option>
                <option value="available">Tersedia di Penyimpanan</option>
                <option value="missing_in_storage">Hilang di R2</option>
                <option value="delete_failed">Gagal Hapus</option>
                <option value="deleted">Sudah Dihapus (Arsip)</option>
                <option value="all">Semua</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Ukuran Berkas</label>
              <select
                value={sizeFilter}
                onChange={(e) => {
                  setSizeFilter(e.target.value as typeof sizeFilter);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="all">Semua Ukuran</option>
                <option value="small">Kecil (&lt; 25 MB)</option>
                <option value="medium">Sedang (25–100 MB)</option>
                <option value="large">Besar (&gt; 100 MB)</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Dari Tanggal</label>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Sampai Tanggal</label>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Proyek Produksi</label>
              <select
                value={projectFilter}
                onChange={(e) => {
                  setProjectFilter(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="all">Semua Proyek</option>
                <option value="unassigned">Tanpa Proyek</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Batch Konten</label>
              <select
                value={batchFilter}
                onChange={(e) => {
                  setBatchFilter(e.target.value);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="all">Semua Batch</option>
                <option value="unassigned">Tanpa Batch</option>
                {batches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Versi Media</label>
              <select
                value={versionFilter}
                onChange={(e) => {
                  setVersionFilter(e.target.value as typeof versionFilter);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="all">Semua Versi</option>
                <option value="latest_only">Versi Terbaru Saja</option>
                <option value="old_versions">Versi Lama / Riwayat</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-zinc-500">Status Review</label>
              <select
                value={reviewFilter}
                onChange={(e) => {
                  setReviewFilter(e.target.value as typeof reviewFilter);
                  setPage(1);
                }}
                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              >
                <option value="all">Semua Review</option>
                <option value="pending">Menunggu Review</option>
                <option value="approved">Disetujui (Review)</option>
                <option value="changes_requested">Perlu Revisi</option>
              </select>
            </div>

            <div className="flex items-end pb-1">
              <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={duplicatesOnly}
                  onChange={(e) => {
                    setDuplicatesOnly(e.target.checked);
                    setPage(1);
                  }}
                />
                <span>Hanya Duplikat SHA-256</span>
              </label>
            </div>
          </div>
        )}

        {/* Bulk Selection Bar */}
        <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-2 cursor-pointer text-zinc-600 dark:text-zinc-300">
              <input
                type="checkbox"
                checked={allSelectableSelected}
                disabled={selectableItems.length === 0}
                onChange={toggleSelectAll}
                className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
              />
              <span>Pilih Semua di Halaman ({selectableItems.length})</span>
            </label>
            <span className="text-zinc-400 font-mono-tabular">
              Menampilkan {items.length} dari {pagination.totalItems} media
            </span>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                className="text-amber-700 dark:text-yellow-400 hover:underline font-medium"
              >
                Reset Filter
              </button>
            )}
          </div>

          {selectedIds.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="font-mono-tabular text-zinc-600 dark:text-zinc-300">
                {selectedIds.length} dipilih ({formatBytes(selectedBytes)})
              </span>
              <button
                type="button"
                onClick={() => {
                  setBulkDeleteConfirmed(false);
                  setBulkDeleteOpen(true);
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-md bg-red-600 hover:bg-red-500 text-white"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Hapus Terpilih</span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Main Content */}
      {loading && items.length === 0 ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 animate-pulse">
          {Array.from({ length: 8 }).map((_, i) => (
            <div
              key={i}
              className="h-72 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
            />
          ))}
        </div>
      ) : error ? (
        <div className="p-6 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-center space-y-3">
          <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
          <button
            type="button"
            onClick={() => void loadLibrary()}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700"
          >
            Muat Ulang
          </button>
        </div>
      ) : items.length === 0 ? (
        <div className="p-12 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-center space-y-3">
          <Film className="w-9 h-9 mx-auto text-zinc-400" />
          <div className="space-y-1">
            <p className="text-sm font-semibold">
              {hasActiveFilters ? 'Tidak ada media yang cocok dengan filter' : 'Pustaka Media masih kosong'}
            </p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-md mx-auto">
              {hasActiveFilters
                ? 'Coba ubah kata kunci pencarian atau reset filter untuk melihat seluruh video yang tersimpan.'
                : 'Unggah video secara manual ke Cloudflare R2 atau kirim konten dari Muse AI untuk mulai mengelola aset media Anda.'}
            </p>
          </div>
          <div className="flex items-center justify-center gap-2 pt-1">
            {hasActiveFilters ? (
              <button
                type="button"
                onClick={resetFilters}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700"
              >
                Reset Filter
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setUploadOpen(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
              >
                <UploadCloud className="w-3.5 h-3.5" />
                <span>Unggah Video Pertama</span>
              </button>
            )}
          </div>
        </div>
      ) : viewMode === 'grid' ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {items.map((item) => {
            const isSelected = selectedIds.includes(item.id);
            const storageBadge = storageBadgeLabel(item.storageStatus);
            const unavailable =
              item.storageStatus === 'deleted' || item.storageStatus === 'missing_in_storage';

            return (
              <div
                key={item.id}
                className={`rounded-xl bg-white dark:bg-zinc-900 border transition-colors flex flex-col overflow-hidden ${
                  isSelected
                    ? 'border-yellow-400 ring-1 ring-yellow-400/50'
                    : 'border-zinc-200 dark:border-zinc-800 hover:border-zinc-300 dark:hover:border-zinc-700'
                }`}
              >
                {/* Thumbnail Area */}
                <div className="relative aspect-[16/10] bg-zinc-950 overflow-hidden group">
                  {item.thumbnailUrl ? (
                    <img
                      src={item.thumbnailUrl}
                      alt={item.title}
                      loading="lazy"
                      className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center text-zinc-500 gap-1">
                      <Film className="w-7 h-7 opacity-60" />
                      <span className="text-[10px] font-mono-tabular uppercase">
                        {item.aspectRatio || 'VIDEO'}
                      </span>
                    </div>
                  )}

                  {/* Top-left Checkbox & Source */}
                  <div className="absolute top-2 left-2 flex items-center gap-1.5">
                    {item.storageStatus !== 'deleted' && (
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleSelect(item.id)}
                        aria-label={`Pilih ${item.title}`}
                        className="w-4 h-4 rounded border-white/40 bg-black/60 text-yellow-400 cursor-pointer"
                      />
                    )}
                    <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-black/75 text-white text-[10px] font-medium">
                      {item.sourceLabel === 'Muse AI' ? (
                        <Bot className="w-3 h-3 text-yellow-400" />
                      ) : (
                        <User className="w-3 h-3 text-zinc-300" />
                      )}
                      <span>{item.sourceLabel}</span>
                    </span>
                  </div>

                  {/* Top-right Lock */}
                  {item.protectFromAutoDelete && (
                    <span
                      title="Dilindungi dari penghapusan otomatis"
                      className="absolute top-2 right-2 p-1 rounded bg-black/75 text-yellow-400"
                    >
                      <Lock className="w-3 h-3" />
                    </span>
                  )}

                  {/* Bottom Duration & Aspect Ratio */}
                  <div className="absolute bottom-2 left-2 right-2 flex items-center justify-between gap-1">
                    {item.aspectRatio ? (
                      <span className="px-1.5 py-0.5 rounded bg-black/75 text-zinc-200 text-[10px] font-mono-tabular">
                        {item.aspectRatio}
                      </span>
                    ) : (
                      <span />
                    )}
                    <span className="px-1.5 py-0.5 rounded bg-black/80 text-white text-[10px] font-mono-tabular">
                      {item.durationSeconds ? formatDurationSec(item.durationSeconds) : formatBytes(item.fileSizeBytes)}
                    </span>
                  </div>

                  {/* Quick Preview Overlay */}
                  <button
                    type="button"
                    onClick={() => setDetailMediaId(item.id)}
                    aria-label={`Pratinjau ${item.title}`}
                    className="absolute inset-0 bg-black/0 group-hover:bg-black/35 transition-colors flex items-center justify-center opacity-0 group-hover:opacity-100"
                  >
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-950/90 text-white text-xs font-medium border border-white/15">
                      <Eye className="w-3.5 h-3.5" />
                      <span>Pratinjau</span>
                    </span>
                  </button>
                </div>

                {/* Card Details */}
                <div className="p-3.5 flex-1 flex flex-col justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex items-start justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setDetailMediaId(item.id)}
                        className="text-left text-sm font-semibold leading-snug line-clamp-2 hover:text-amber-700 dark:hover:text-yellow-400"
                      >
                        {item.title}
                      </button>
                    </div>
                    <p className="text-[11px] text-zinc-500 truncate font-mono-tabular">
                      {item.originalFilename}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-500 font-mono-tabular">
                      <span>{formatBytes(item.fileSizeBytes)}</span>
                      {item.width && item.height && (
                        <span>
                          · {item.width}×{item.height}
                        </span>
                      )}
                      <span className={storageBadge.cls}>· {storageBadge.label}</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 pt-1">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 text-[10px] font-medium rounded-md border ${publicationBadgeClass(
                          item.publicationStatus
                        )}`}
                      >
                        {item.publicationStatusLabel}
                      </span>
                      {item.versionNumber != null && (
                        <span
                          className={`inline-flex items-center px-1.5 py-0.5 text-[10px] font-mono-tabular rounded-md border ${
                            item.isCurrentVersion === false
                              ? 'border-zinc-300 dark:border-zinc-700 text-zinc-500'
                              : 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300'
                          }`}
                        >
                          v{item.versionNumber}
                          {item.isCurrentVersion === false ? ' (lama)' : ''}
                        </span>
                      )}
                      {item.projectName && (
                        <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] rounded-md border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 truncate max-w-[130px]">
                          {item.projectName}
                        </span>
                      )}
                      {item.isDuplicate && (
                        <span className="inline-flex items-center px-1.5 py-0.5 text-[10px] rounded-md border border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300">
                          Duplikat ×{item.duplicateGroupCount || 2}
                        </span>
                      )}
                      {item.publishedPlatforms.map((p) => (
                        <span
                          key={p}
                          title={`Terpublikasi di ${platformLabel(p)}`}
                          className="p-1 rounded bg-zinc-100 dark:bg-zinc-800"
                        >
                          <PlatformIcon platform={p} className="w-3 h-3" />
                        </span>
                      ))}
                    </div>

                    {item.nextScheduledAt && (
                      <p className="text-[11px] text-violet-600 dark:text-violet-400 flex items-center gap-1 font-mono-tabular">
                        <CalendarClock className="w-3 h-3 shrink-0" />
                        <span>Jadwal: {formatDateId(item.nextScheduledAt, timezone)}</span>
                      </p>
                    )}

                    <p className="text-[10px] text-zinc-500 font-mono-tabular">
                      Diunggah {formatDateId(item.createdAt, timezone)}
                    </p>
                  </div>

                  {/* Card Actions */}
                  <div className="pt-2.5 border-t border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-1">
                    {item.storageStatus === 'delete_failed' ? (
                      <button
                        type="button"
                        onClick={() => {
                          setSingleDeleteTarget(item);
                          setSingleDeleteConfirmed(false);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Coba Hapus Ulang</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={unavailable}
                        onClick={() => setPublishItem(item)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
                      >
                        <Send className="w-3 h-3" />
                        <span>Publikasikan</span>
                      </button>
                    )}

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setDetailMediaId(item.id)}
                        title="Pratinjau & Edit Metadata"
                        className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={unavailable || downloadingId === item.id}
                        onClick={() => void handleDownload(item)}
                        title="Unduh Video Asli"
                        className="p-1.5 rounded-lg text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                      >
                        {downloadingId === item.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Download className="w-3.5 h-3.5" />
                        )}
                      </button>
                      {item.storageStatus !== 'deleted' && (
                        <button
                          type="button"
                          onClick={() => {
                            setSingleDeleteTarget(item);
                            setSingleDeleteConfirmed(false);
                          }}
                          title={item.deleteBlockedReason || 'Hapus dari penyimpanan'}
                          className={`p-1.5 rounded-lg transition-colors ${
                            item.canDelete
                              ? 'text-zinc-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                              : 'text-amber-600 dark:text-yellow-500 opacity-75 hover:bg-amber-50 dark:hover:bg-yellow-950/30'
                          }`}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        /* List View */
        <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[840px]">
            <thead>
              <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[11px] uppercase tracking-wide text-zinc-500">
                <th className="py-3 px-3 w-8"></th>
                <th className="py-3 px-3">Video</th>
                <th className="py-3 px-3">Sumber</th>
                <th className="py-3 px-3">Spesifikasi</th>
                <th className="py-3 px-3">Publikasi</th>
                <th className="py-3 px-3">Diunggah</th>
                <th className="py-3 px-3 text-right">Aksi</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 text-xs">
              {items.map((item) => {
                const isSelected = selectedIds.includes(item.id);
                const storageBadge = storageBadgeLabel(item.storageStatus);
                const unavailable =
                  item.storageStatus === 'deleted' || item.storageStatus === 'missing_in_storage';

                return (
                  <tr key={item.id} className="hover:bg-zinc-50 dark:hover:bg-zinc-800/40">
                    <td className="py-3 px-3">
                      {item.storageStatus !== 'deleted' && (
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelect(item.id)}
                          aria-label={`Pilih ${item.title}`}
                          className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                        />
                      )}
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <button
                          type="button"
                          onClick={() => setDetailMediaId(item.id)}
                          className="w-16 h-10 rounded-md overflow-hidden bg-zinc-950 border border-zinc-800 shrink-0 flex items-center justify-center"
                        >
                          {item.thumbnailUrl ? (
                            <img src={item.thumbnailUrl} alt={item.title} className="w-full h-full object-cover" />
                          ) : (
                            <Film className="w-4 h-4 text-zinc-500" />
                          )}
                        </button>
                        <div className="min-w-0">
                          <button
                            type="button"
                            onClick={() => setDetailMediaId(item.id)}
                            className="font-semibold hover:text-amber-700 dark:hover:text-yellow-400 flex items-center gap-1.5 text-left"
                          >
                            <span className="truncate max-w-[260px]">{item.title}</span>
                            {item.protectFromAutoDelete && (
                              <Lock className="w-3 h-3 text-amber-600 dark:text-yellow-400 shrink-0" />
                            )}
                          </button>
                          <p className="text-[11px] text-zinc-500 font-mono-tabular truncate max-w-[260px]">
                            {item.originalFilename}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-3 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-[11px] font-medium">
                        {item.sourceLabel === 'Muse AI' ? (
                          <Bot className="w-3 h-3 text-amber-600 dark:text-yellow-400" />
                        ) : (
                          <User className="w-3 h-3 text-zinc-400" />
                        )}
                        <span>{item.sourceLabel}</span>
                      </span>
                    </td>
                    <td className="py-3 px-3 font-mono-tabular whitespace-nowrap text-[11px]">
                      <p>{formatBytes(item.fileSizeBytes)}</p>
                      <p className="text-zinc-500">
                        {item.durationSeconds ? formatDurationSec(item.durationSeconds) : '-'}
                        {item.width && item.height ? ` · ${item.width}×${item.height}` : ''}
                        {item.aspectRatio ? ` (${item.aspectRatio})` : ''}
                      </p>
                      <p className={storageBadge.cls}>{storageBadge.label}</p>
                    </td>
                    <td className="py-3 px-3">
                      <div className="space-y-1">
                        <span
                          className={`inline-flex items-center px-2 py-0.5 text-[10px] font-medium rounded-md border ${publicationBadgeClass(
                            item.publicationStatus
                          )}`}
                        >
                          {item.publicationStatusLabel}
                        </span>
                        {item.publishedPlatforms.length > 0 && (
                          <div className="flex items-center gap-1">
                            {item.publishedPlatforms.map((p) => (
                              <PlatformIcon key={p} platform={p} className="w-3.5 h-3.5" />
                            ))}
                          </div>
                        )}
                        {item.nextScheduledAt && (
                          <p className="text-[10px] text-violet-600 dark:text-violet-400 font-mono-tabular">
                            {formatDateId(item.nextScheduledAt, timezone)}
                          </p>
                        )}
                      </div>
                    </td>
                    <td className="py-3 px-3 font-mono-tabular text-[11px] text-zinc-500 whitespace-nowrap">
                      {formatDateId(item.createdAt, timezone)}
                    </td>
                    <td className="py-3 px-3">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          disabled={unavailable}
                          onClick={() => setPublishItem(item)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold rounded-md bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
                        >
                          <Send className="w-3 h-3" />
                          <span>Publikasikan</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setDetailMediaId(item.id)}
                          title="Pratinjau & Edit"
                          className="p-1.5 rounded-md text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={unavailable || downloadingId === item.id}
                          onClick={() => void handleDownload(item)}
                          title="Unduh Asli"
                          className="p-1.5 rounded-md text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                        >
                          <Download className="w-3.5 h-3.5" />
                        </button>
                        {item.storageStatus !== 'deleted' && (
                          <button
                            type="button"
                            onClick={() => {
                              setSingleDeleteTarget(item);
                              setSingleDeleteConfirmed(false);
                            }}
                            title={item.deleteBlockedReason || 'Hapus'}
                            className="p-1.5 rounded-md text-zinc-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Pagination */}
      {pagination.totalPages > 1 && (
        <div className="flex items-center justify-between pt-2 text-xs">
          <span className="text-zinc-500 font-mono-tabular">
            Halaman {pagination.page} dari {pagination.totalPages} ({pagination.totalItems} media)
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={pagination.page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
              <span>Sebelumnya</span>
            </button>
            <button
              type="button"
              disabled={pagination.page >= pagination.totalPages}
              onClick={() => setPage((p) => Math.min(pagination.totalPages, p + 1))}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 disabled:opacity-40 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <span>Berikutnya</span>
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Single Delete Confirmation Modal */}
      {singleDeleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-base font-bold flex items-center gap-2 text-red-600 dark:text-red-400">
                <Trash2 className="w-4 h-4" />
                <span>Hapus Video dari Penyimpanan</span>
              </h3>
              <button
                type="button"
                onClick={() => setSingleDeleteTarget(null)}
                className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {!singleDeleteTarget.canDelete ? (
              <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-yellow-950/30 border border-amber-200 dark:border-yellow-900/60 text-xs text-amber-800 dark:text-yellow-300 space-y-1.5">
                <p className="font-semibold">Penghapusan Diblokir Sementara</p>
                <p>
                  {singleDeleteTarget.deleteBlockedReason ||
                    'Video ini sedang digunakan oleh tugas publikasi aktif/terjadwal.'}
                </p>
                <p className="text-[11px] opacity-90">
                  Tunggu hingga publikasi selesai atau batalkan tugas di halaman Antrean terlebih dahulu.
                </p>
              </div>
            ) : (
              <>
                <div className="text-xs text-zinc-600 dark:text-zinc-300 space-y-2">
                  <p>
                    Anda akan menghapus berkas <strong>{singleDeleteTarget.title}</strong> (
                    {formatBytes(singleDeleteTarget.fileSizeBytes)}) secara permanen dari{' '}
                    {singleDeleteTarget.storageProvider === 'r2' ? 'Cloudflare R2' : 'penyimpanan lokal'}.
                  </p>
                  <p className="text-zinc-500">
                    Riwayat publikasi, tautan video yang sudah terbit, dan log audit tetap dipertahankan di database.
                  </p>
                </div>

                <label className="flex items-start gap-2 text-xs cursor-pointer p-3 rounded-lg bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                  <input
                    type="checkbox"
                    checked={singleDeleteConfirmed}
                    onChange={(e) => setSingleDeleteConfirmed(e.target.checked)}
                    className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700 text-red-600"
                  />
                  <span>Saya mengonfirmasi penghapusan berkas ini dari penyimpanan secara permanen.</span>
                </label>
              </>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSingleDeleteTarget(null)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700"
              >
                Batal
              </button>
              {singleDeleteTarget.canDelete && (
                <button
                  type="button"
                  disabled={!singleDeleteConfirmed || singleDeleting}
                  onClick={() => void handleConfirmSingleDelete()}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
                >
                  {singleDeleting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>Hapus Permanen</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Bulk Delete Confirmation Modal */}
      {bulkDeleteOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/75 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-2">
              <h3 className="text-base font-bold flex items-center gap-2 text-red-600 dark:text-red-400">
                <Trash2 className="w-4 h-4" />
                <span>Hapus Massal ({selectedIds.length} Video)</span>
              </h3>
              <button
                type="button"
                onClick={() => setBulkDeleteOpen(false)}
                className="p-1 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-xs text-zinc-600 dark:text-zinc-300 space-y-2">
              <p>
                Total ukuran yang akan dibebaskan: <strong>{formatBytes(selectedBytes)}</strong>.
              </p>
              <p className="text-zinc-500">
                Video yang masih digunakan oleh tugas publikasi aktif atau terjadwal akan dilewati secara otomatis demi keamanan. Riwayat publikasi tetap dipertahankan.
              </p>
            </div>

            <label className="flex items-start gap-2 text-xs cursor-pointer p-3 rounded-lg bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <input
                type="checkbox"
                checked={bulkDeleteConfirmed}
                onChange={(e) => setBulkDeleteConfirmed(e.target.checked)}
                className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700 text-red-600"
              />
              <span>Saya mengonfirmasi penghapusan permanen untuk {selectedIds.length} media terpilih.</span>
            </label>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setBulkDeleteOpen(false)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={!bulkDeleteConfirmed || bulkDeleting}
                onClick={() => void handleConfirmBulkDelete()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
              >
                {bulkDeleting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Hapus {selectedIds.length} Video</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Drawers & Modals */}
      <MediaUploadDrawer
        open={uploadOpen}
        onClose={() => setUploadOpen(false)}
        onUploaded={() => {
          void loadLibrary();
        }}
        onPublishAfterUpload={(mediaId) => {
          void openPublishById(mediaId);
        }}
      />

      {detailMediaId && (
        <MediaDetailModal
          mediaId={detailMediaId}
          timezone={timezone}
          onClose={() => setDetailMediaId(null)}
          onUpdated={() => {
            void loadLibrary();
          }}
          onOpenPublish={(target) => {
            setDetailMediaId(null);
            setPublishItem(target);
          }}
          onRequestDelete={(target) => {
            setSingleDeleteTarget(target);
            setSingleDeleteConfirmed(false);
          }}
        />
      )}

      {publishItem && (
        <MediaReusePublishModal
          item={publishItem}
          onClose={() => setPublishItem(null)}
          onPublished={(msg) => {
            setBanner({ type: 'success', text: msg });
            void loadLibrary();
          }}
          onNavigate={onNavigate}
        />
      )}

      {storageModalOpen && (
        <StorageManagementModal
          timezone={timezone}
          onClose={() => setStorageModalOpen(false)}
          onChanged={() => {
            void loadLibrary();
          }}
        />
      )}
    </div>
  );
}
