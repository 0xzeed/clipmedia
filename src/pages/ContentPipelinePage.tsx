import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  Clock,
  FolderKanban,
  GitBranch,
  History,
  Kanban,
  Layers,
  List,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateId, formatDurationSec } from '../api';
import type {
  AiAgentSummary,
  BatchApprovalPreview,
  ContentBatch,
  ContentItemDetailResponse,
  ContentProject,
  PageId,
  PipelineContentItem,
  PipelineStage,
  SocialAccount,
} from '../types';

interface Props {
  timezone: string;
  onNavigate?: (page: PageId) => void;
}

type PipelineTab = 'kanban' | 'list' | 'projects' | 'batches';

const KANBAN_GROUPS: Array<{
  groupLabel: string;
  columns: Array<{ stage: PipelineStage; label: string }>;
}> = [
  {
    groupLabel: 'Produksi',
    columns: [
      { stage: 'idea', label: 'Ide' },
      { stage: 'queued', label: 'Antre' },
      { stage: 'producing', label: 'Produksi' },
    ],
  },
  {
    groupLabel: 'Review & Persetujuan',
    columns: [
      { stage: 'in_review', label: 'Menunggu Review' },
      { stage: 'revision_requested', label: 'Minta Revisi' },
      { stage: 'approved', label: 'Disetujui (Review)' },
    ],
  },
  {
    groupLabel: 'Publikasi',
    columns: [
      { stage: 'scheduled', label: 'Terjadwal' },
      { stage: 'publishing', label: 'Publikasi' },
      { stage: 'published', label: 'Terpublikasi' },
      { stage: 'failed', label: 'Gagal' },
    ],
  },
];

const STAGE_LABEL_MAP: Record<PipelineStage, string> = {
  idea: 'Ide',
  queued: 'Antre',
  producing: 'Produksi',
  in_review: 'Menunggu Review',
  revision_requested: 'Minta Revisi',
  approved: 'Disetujui (Review)',
  scheduled: 'Terjadwal',
  publishing: 'Mempublikasikan',
  published: 'Terpublikasi',
  failed: 'Gagal',
  archived: 'Diarsipkan',
};

function reviewBadge(status: string): { text: string; cls: string } {
  if (status === 'approved') return { text: 'Review Disetujui', cls: 'text-emerald-600 dark:text-emerald-400' };
  if (status === 'changes_requested') return { text: 'Perlu Revisi', cls: 'text-amber-600 dark:text-amber-400' };
  return { text: 'Menunggu Review', cls: 'text-zinc-500 dark:text-zinc-400' };
}

export function ContentPipelinePage({ timezone, onNavigate }: Props) {
  const [tab, setTab] = useState<PipelineTab>('kanban');
  const [items, setItems] = useState<PipelineContentItem[]>([]);
  const [projects, setProjects] = useState<ContentProject[]>([]);
  const [batches, setBatches] = useState<ContentBatch[]>([]);
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const [agentFilter, setAgentFilter] = useState('all');
  const [projectFilter, setProjectFilter] = useState('all');
  const [batchFilter, setBatchFilter] = useState('all');

  // Multi-select for Batch Builder
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [draggingId, setDraggingId] = useState<string | null>(null);

  // Detail Drawer
  const [detail, setDetail] = useState<ContentItemDetailResponse | null>(null);
  const [detailTab, setDetailTab] = useState<'overview' | 'versions' | 'revisions' | 'publish'>('overview');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [editCaption, setEditCaption] = useState('');
  const [editHashtags, setEditHashtags] = useState('');
  const [editTitle, setEditTitle] = useState('');
  const [editAccountIds, setEditAccountIds] = useState<string[]>([]);
  const [revisionNotes, setRevisionNotes] = useState('');
  const [publishMode, setPublishMode] = useState<'now' | 'scheduled' | 'draft'>('now');
  const [publishScheduledAt, setPublishScheduledAt] = useState('');
  const [busyAction, setBusyAction] = useState(false);

  // Modals: New Project, New Content Item, New Batch, Batch Approval Preview
  const [showNewProject, setShowNewProject] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newProjDesc, setNewProjDesc] = useState('');
  const [newProjAgentId, setNewProjAgentId] = useState('');
  const [newProjHashtags, setNewProjHashtags] = useState('');

  const [showNewItem, setShowNewItem] = useState(false);
  const [newItemTitle, setNewItemTitle] = useState('');
  const [newItemProjectId, setNewItemProjectId] = useState('');
  const [newItemAgentId, setNewItemAgentId] = useState('');
  const [newItemCaption, setNewItemCaption] = useState('');

  const [showNewBatch, setShowNewBatch] = useState(false);
  const [newBatchName, setNewBatchName] = useState('');
  const [newBatchProjectId, setNewBatchProjectId] = useState('');
  const [newBatchInterval, setNewBatchInterval] = useState(60);

  const [batchPreview, setBatchPreview] = useState<BatchApprovalPreview | null>(null);
  const [batchExecMode, setBatchExecMode] = useState<'publish_now' | 'schedule_interval'>('schedule_interval');
  const [batchStartAt, setBatchStartAt] = useState('');
  const [batchIntervalMin, setBatchIntervalMin] = useState(60);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (agentFilter !== 'all') qs.set('agentId', agentFilter);
      if (projectFilter !== 'all') qs.set('projectId', projectFilter);
      if (batchFilter !== 'all') qs.set('batchId', batchFilter);
      if (search.trim()) qs.set('search', search.trim());

      const [itemsRes, projRes, batchRes, agRes, accRes] = await Promise.all([
        apiRequest<{ items: PipelineContentItem[] }>(`/api/content-items?${qs.toString()}`),
        apiRequest<{ projects: ContentProject[] }>('/api/projects'),
        apiRequest<{ batches: ContentBatch[] }>('/api/batches'),
        apiRequest<{ agents: AiAgentSummary[] }>('/api/agents').catch(() => ({ agents: [] })),
        apiRequest<{ accounts: SocialAccount[] }>('/api/accounts').catch(() => ({ accounts: [] })),
      ]);

      setItems(itemsRes.items || []);
      setProjects(projRes.projects || []);
      setBatches(batchRes.batches || []);
      setAgents(agRes.agents || []);
      setAccounts(accRes.accounts || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat Pipeline Konten.');
    } finally {
      setLoading(false);
    }
  }, [agentFilter, projectFilter, batchFilter, search]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const openDetail = async (id: string) => {
    setError(null);
    setPreviewUrl(null);
    try {
      const res = await apiRequest<ContentItemDetailResponse>(`/api/content-items/${id}`);
      setDetail(res);
      setDetailTab('overview');
      setEditTitle(res.item.title);
      setEditCaption(res.item.caption || '');
      setEditHashtags(res.item.hashtags || '');
      setEditAccountIds(res.item.target_account_ids || []);
      setRevisionNotes('');

      if (res.item.current_media_asset_id) {
        apiRequest<{ previewUrl?: string | null }>(`/api/media/${res.item.current_media_asset_id}/preview-url`)
          .then((p) => setPreviewUrl(p.previewUrl || null))
          .catch(() => setPreviewUrl(null));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat detail konten.');
    }
  };

  const handleStageDrop = async (itemId: string, nextStage: PipelineStage) => {
    setDraggingId(null);
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/content-items/${itemId}`, {
        method: 'PATCH',
        body: JSON.stringify({ pipelineStage: nextStage }),
      });
      setNotice(`Item dipindahkan ke tahap "${STAGE_LABEL_MAP[nextStage]}".`);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Transisi tahap tidak diizinkan oleh server.');
    }
  };

  const handleSaveDetailMetadata = async () => {
    if (!detail) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await apiRequest<{ ok: boolean; supersededApprovals?: number }>(
        `/api/content-items/${detail.item.id}`,
        {
          method: 'PATCH',
          body: JSON.stringify({
            title: editTitle.trim(),
            caption: editCaption,
            hashtags: editHashtags,
            targetAccountIds: editAccountIds,
          }),
        }
      );
      setNotice(
        `Metadata disimpan.${
          res.supersededApprovals
            ? ` ${res.supersededApprovals} persetujuan publikasi menunggu dibatalkan otomatis karena perubahan metadata.`
            : ''
        }`
      );
      await openDetail(detail.item.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan metadata.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleReviewApprove = async () => {
    if (!detail) return;
    setBusyAction(true);
    setError(null);
    try {
      await apiRequest(`/api/content-items/${detail.item.id}/review-approve`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      setNotice(
        'Hasil produksi disetujui (Review Approval). Tindakan ini TIDAK otomatis mempublikasikan video — lanjutkan ke tab Publikasi jika siap.'
      );
      await openDetail(detail.item.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyetujui review konten.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRequestRevision = async () => {
    if (!detail || revisionNotes.trim().length < 3) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await apiRequest<{ ok: boolean; taskId?: string | null; warning?: string }>(
        `/api/content-items/${detail.item.id}/revisions`,
        {
          method: 'POST',
          body: JSON.stringify({
            instructions: revisionNotes.trim(),
            sourceVersionNumber: detail.item.current_version_number,
          }),
        }
      );
      setRevisionNotes('');
      setNotice(
        res.warning ||
          `Permintaan revisi dikirim ke AI Agent${res.taskId ? ` (Tugas #${res.taskId.slice(0, 8)})` : ''}.`
      );
      await openDetail(detail.item.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengirim permintaan revisi.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRestoreVersion = async (versionNumber: number) => {
    if (!detail) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await apiRequest<{ ok: boolean; supersededApprovals?: number }>(
        `/api/content-items/${detail.item.id}/versions/${versionNumber}/restore`,
        { method: 'POST' }
      );
      setNotice(
        `Berhasil beralih ke versi v${versionNumber}. Status review direset${
          res.supersededApprovals ? ` & ${res.supersededApprovals} persetujuan publikasi menunggu dibatalkan.` : '.'
        }`
      );
      await openDetail(detail.item.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memulihkan versi.');
    } finally {
      setBusyAction(false);
    }
  };

  const handlePublishItem = async () => {
    if (!detail) return;
    setBusyAction(true);
    setError(null);
    try {
      const scheduledIso =
        publishMode === 'scheduled' && publishScheduledAt
          ? new Date(publishScheduledAt).toISOString()
          : null;
      await apiRequest(`/api/content-items/${detail.item.id}/publish`, {
        method: 'POST',
        body: JSON.stringify({
          mode: publishMode,
          scheduledAt: scheduledIso,
          accountIds: editAccountIds,
          caption: editCaption,
          hashtags: editHashtags,
        }),
      });
      setNotice(
        publishMode === 'draft'
          ? 'Disimpan sebagai draft.'
          : publishMode === 'scheduled'
            ? 'Konten dijadwalkan ke antrean publikasi.'
            : 'Konten dikirim ke antrean publikasi sekarang.'
      );
      await openDetail(detail.item.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mempublikasikan konten.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleSendTelegramCard = async () => {
    if (!detail) return;
    setBusyAction(true);
    setError(null);
    try {
      const res = await apiRequest<{ ok: boolean; deliveryMode?: string }>(
        `/api/content-items/${detail.item.id}/send-telegram-card`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      setNotice(`Kartu Konten Interaktif berhasil dikirim ke Telegram (mode: ${res.deliveryMode || 'message'}).`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengirim kartu Telegram.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleRetryFailedTargets = async (postId: string) => {
    setBusyAction(true);
    setError(null);
    try {
      const res = await apiRequest<{ retriedCount: number }>(`/api/posts/${postId}/retry-failed`, {
        method: 'POST',
      });
      setNotice(`${res.retriedCount} target gagal dijadwalkan ulang tanpa mengulang target yang sudah terpublikasi.`);
      if (detail) await openDetail(detail.item.id);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengulang target yang gagal.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleCreateProject = async () => {
    if (!newProjName.trim()) return;
    setBusyAction(true);
    setError(null);
    try {
      await apiRequest('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          name: newProjName.trim(),
          description: newProjDesc.trim(),
          agentId: newProjAgentId || null,
          defaultHashtags: newProjHashtags.trim(),
        }),
      });
      setShowNewProject(false);
      setNewProjName('');
      setNewProjDesc('');
      setNewProjAgentId('');
      setNewProjHashtags('');
      setNotice('Proyek produksi baru berhasil dibuat.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat proyek.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleCreateItem = async () => {
    if (!newItemTitle.trim()) return;
    setBusyAction(true);
    setError(null);
    try {
      await apiRequest('/api/content-items', {
        method: 'POST',
        body: JSON.stringify({
          title: newItemTitle.trim(),
          projectId: newItemProjectId || null,
          agentId: newItemAgentId || null,
          caption: newItemCaption,
        }),
      });
      setShowNewItem(false);
      setNewItemTitle('');
      setNewItemCaption('');
      setNotice('Item konten baru ditambahkan ke pipeline.');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat item konten.');
    } finally {
      setBusyAction(false);
    }
  };

  const handleCreateBatch = async () => {
    if (!newBatchName.trim()) return;
    setBusyAction(true);
    setError(null);
    try {
      await apiRequest('/api/batches', {
        method: 'POST',
        body: JSON.stringify({
          name: newBatchName.trim(),
          projectId: newBatchProjectId || null,
          intervalMinutes: newBatchInterval,
          contentItemIds: selectedIds,
        }),
      });
      setShowNewBatch(false);
      setNewBatchName('');
      setSelectedIds([]);
      setNotice('Batch konten berhasil dibuat.');
      setTab('batches');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat batch konten.');
    } finally {
      setBusyAction(false);
    }
  };

  const openBatchPreview = async (batch: ContentBatch) => {
    setError(null);
    try {
      const startIso = batch.schedule_start_at || new Date(Date.now() + 30 * 60 * 1000).toISOString();
      setBatchStartAt(startIso.slice(0, 16));
      setBatchIntervalMin(batch.interval_minutes || 60);
      const preview = await apiRequest<BatchApprovalPreview>(`/api/batches/${batch.id}/approval-preview`, {
        method: 'POST',
        body: JSON.stringify({
          mode: 'interval',
          scheduleStartAt: startIso,
          intervalMinutes: batch.interval_minutes || 60,
        }),
      });
      setBatchPreview(preview);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat preview persetujuan batch.');
    }
  };

  const handleExecuteBatch = async (
    batchId: string,
    action: 'approve_review' | 'publish_now' | 'schedule_interval' | 'cancel'
  ) => {
    setBusyAction(true);
    setError(null);
    try {
      const res = await apiRequest<{ succeededCount: number; failedCount: number; batch: ContentBatch }>(
        `/api/batches/${batchId}/action`,
        {
          method: 'POST',
          body: JSON.stringify({
            action,
            scheduleStartAt: batchStartAt ? new Date(batchStartAt).toISOString() : undefined,
            intervalMinutes: batchIntervalMin,
          }),
        }
      );
      setNotice(
        `Aksi batch selesai: ${res.succeededCount} berhasil, ${res.failedCount} gagal (status batch: ${res.batch.status}).`
      );
      setBatchPreview(null);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menjalankan aksi batch.');
    } finally {
      setBusyAction(false);
    }
  };

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const itemsByStage = useMemo(() => {
    const map = new Map<PipelineStage, PipelineContentItem[]>();
    for (const it of items) {
      const list = map.get(it.pipeline_stage) || [];
      list.push(it);
      map.set(it.pipeline_stage, list);
    }
    return map;
  }, [items]);

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">
            Pipeline Konten & Proyek
          </h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            Kelola produksi dari ide hingga publikasi multi-platform, versioning media, revisi AI Agent, dan eksekusi batch.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={() => setShowNewBatch(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-950"
            >
              <Layers className="w-3.5 h-3.5" /> Buat Batch ({selectedIds.length})
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowNewProject(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <FolderKanban className="w-3.5 h-3.5" /> Proyek Baru
          </button>
          <button
            type="button"
            onClick={() => setShowNewItem(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
          >
            <Plus className="w-3.5 h-3.5" /> Konten Baru
          </button>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            title="Segarkan"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)}><X className="w-4 h-4" /></button>
        </div>
      )}

      {notice && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-between">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)}><X className="w-4 h-4" /></button>
        </div>
      )}

      {/* Tabs + Filters */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="inline-flex rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-0.5 text-xs">
          {(
            [
              { id: 'kanban', label: 'Papan Kanban', icon: Kanban },
              { id: 'list', label: 'Daftar', icon: List },
              { id: 'projects', label: `Proyek (${projects.length})`, icon: FolderKanban },
              { id: 'batches', label: `Batch (${batches.length})`, icon: Layers },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-medium transition-colors ${
                  tab === t.id
                    ? 'bg-zinc-900 text-white dark:bg-yellow-400 dark:text-zinc-950'
                    : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
                }`}
              >
                <Icon className="w-3.5 h-3.5" /> {t.label}
              </button>
            );
          })}
        </div>

        {(tab === 'kanban' || tab === 'list') && (
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Cari judul / caption..."
              className="px-3 py-1.5 rounded-lg text-xs bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 w-44"
            />
            <select
              value={agentFilter}
              onChange={(e) => setAgentFilter(e.target.value)}
              className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
            >
              <option value="all">Semua Agen</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </select>
            <select
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
            >
              <option value="all">Semua Proyek</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <select
              value={batchFilter}
              onChange={(e) => setBatchFilter(e.target.value)}
              className="px-2.5 py-1.5 rounded-lg text-xs bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
            >
              <option value="all">Semua Batch</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>{b.name}</option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* TAB 1: KANBAN BOARD WITH VISUAL STAGE GROUPING */}
      {tab === 'kanban' && (
        <div className="space-y-5">
          {KANBAN_GROUPS.map((grp) => (
            <div key={grp.groupLabel} className="space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                {grp.groupLabel}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 xl:grid-cols-5 gap-3">
                {grp.columns.map((col) => {
                  const colItems = itemsByStage.get(col.stage) || [];
                  return (
                    <div
                      key={col.stage}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => {
                        if (draggingId) void handleStageDrop(draggingId, col.stage);
                      }}
                      className="rounded-xl bg-zinc-100/70 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 p-2.5 min-h-[180px] flex flex-col gap-2"
                    >
                      <div className="flex items-center justify-between px-1 pb-1 border-b border-zinc-200/80 dark:border-zinc-800">
                        <span className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                          {col.label}
                        </span>
                        <span className="text-[11px] font-mono tabular-nums text-zinc-500">
                          {colItems.length}
                        </span>
                      </div>

                      {colItems.length === 0 ? (
                        <div className="flex-1 flex items-center justify-center text-[11px] text-zinc-400 py-6">
                          Kosong
                        </div>
                      ) : (
                        colItems.map((it) => {
                          const rev = reviewBadge(it.review_status);
                          const isChecked = selectedIds.includes(it.id);
                          return (
                            <div
                              key={it.id}
                              draggable
                              onDragStart={() => setDraggingId(it.id)}
                              onClick={() => void openDetail(it.id)}
                              className="p-3 rounded-lg bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 hover:border-yellow-400/70 cursor-pointer space-y-2 transition-colors"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 line-clamp-2">
                                  {it.title}
                                </div>
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={() => toggleSelectId(it.id)}
                                  className="mt-0.5 accent-yellow-400 shrink-0"
                                />
                              </div>

                              <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                <span className="font-mono font-semibold text-zinc-700 dark:text-zinc-300">
                                  v{it.current_version_number}
                                </span>
                                {it.agent_name && <span>· {it.agent_name}</span>}
                                {it.project_name && <span className="truncate">· {it.project_name}</span>}
                              </div>

                              <div className="flex items-center justify-between text-[11px] pt-1 border-t border-zinc-100 dark:border-zinc-800">
                                <span className={`font-medium ${rev.cls}`}>{rev.text}</span>
                                <span className="text-zinc-400 tabular-nums">
                                  {it.target_account_ids.length} akun
                                </span>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* TAB 2: LIST VIEW */}
      {tab === 'list' && (
        <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-[11px] text-zinc-500">
                  <th className="py-2.5 px-3 w-8"></th>
                  <th className="py-2.5 px-3 font-semibold">Judul & Proyek</th>
                  <th className="py-2.5 px-3 font-semibold">AI Agent</th>
                  <th className="py-2.5 px-3 font-semibold">Versi</th>
                  <th className="py-2.5 px-3 font-semibold">Tahap</th>
                  <th className="py-2.5 px-3 font-semibold">Review</th>
                  <th className="py-2.5 px-3 font-semibold">Publikasi</th>
                  <th className="py-2.5 px-3 font-semibold">Diperbarui</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-zinc-500">
                      Belum ada item konten sesuai filter saat ini.
                    </td>
                  </tr>
                ) : (
                  items.map((it) => {
                    const rev = reviewBadge(it.review_status);
                    return (
                      <tr
                        key={it.id}
                        onClick={() => void openDetail(it.id)}
                        className="hover:bg-zinc-50 dark:hover:bg-zinc-800/40 cursor-pointer"
                      >
                        <td className="py-2.5 px-3" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={selectedIds.includes(it.id)}
                            onChange={() => toggleSelectId(it.id)}
                            className="accent-yellow-400"
                          />
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="font-semibold text-zinc-900 dark:text-zinc-100">{it.title}</div>
                          <div className="text-[11px] text-zinc-500">
                            {it.project_name || 'Tanpa Proyek'}
                            {it.batch_name ? ` · Batch: ${it.batch_name}` : ''}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-zinc-700 dark:text-zinc-300">{it.agent_name || '-'}</td>
                        <td className="py-2.5 px-3 font-mono tabular-nums">
                          v{it.current_version_number} ({it.version_count})
                        </td>
                        <td className="py-2.5 px-3 font-medium text-zinc-800 dark:text-zinc-200">
                          {STAGE_LABEL_MAP[it.pipeline_stage]}
                        </td>
                        <td className={`py-2.5 px-3 font-medium ${rev.cls}`}>{rev.text}</td>
                        <td className="py-2.5 px-3 text-zinc-600 dark:text-zinc-300">
                          {it.publish_summary.status}
                          {it.publish_summary.totalTargets > 0 && (
                            <span className="text-[11px] text-zinc-400 ml-1 tabular-nums">
                              ({it.publish_summary.publishedCount}/{it.publish_summary.totalTargets})
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-zinc-500 tabular-nums whitespace-nowrap">
                          {formatDateId(it.updated_at, timezone)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: PROJECTS & DYNAMIC AGENT WORKSPACES */}
      {tab === 'projects' && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {projects.length === 0 ? (
            <div className="col-span-full p-8 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-center text-xs text-zinc-500">
              Belum ada proyek. Proyek otomatis akan dibuat saat AI Agent memproduksi konten, atau klik "Proyek Baru".
            </div>
          ) : (
            projects.map((p) => (
              <div
                key={p.id}
                className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">{p.name}</h3>
                      {p.is_auto_project && (
                        <span className="text-[10px] font-semibold uppercase tracking-wide text-yellow-600 dark:text-yellow-400">
                          Auto Project
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                      Agen: {p.agent_name || 'Super Admin (Workspace)'} · Workspace: {p.workspace_type}
                    </div>
                  </div>
                  <span className="text-[11px] font-medium capitalize text-zinc-500">{p.status}</span>
                </div>

                {p.description && (
                  <p className="text-xs text-zinc-600 dark:text-zinc-400 line-clamp-2">{p.description}</p>
                )}

                <div className="grid grid-cols-4 gap-2 pt-2 border-t border-zinc-100 dark:border-zinc-800 text-center text-[11px] tabular-nums">
                  <div>
                    <div className="font-bold text-zinc-900 dark:text-zinc-100">{p.stats.totalItems}</div>
                    <div className="text-zinc-500">Total</div>
                  </div>
                  <div>
                    <div className="font-bold text-amber-600 dark:text-amber-400">{p.stats.inReviewCount}</div>
                    <div className="text-zinc-500">Review</div>
                  </div>
                  <div>
                    <div className="font-bold text-blue-600 dark:text-blue-400">{p.stats.scheduledCount}</div>
                    <div className="text-zinc-500">Jadwal</div>
                  </div>
                  <div>
                    <div className="font-bold text-emerald-600 dark:text-emerald-400">{p.stats.publishedCount}</div>
                    <div className="text-zinc-500">Terbit</div>
                  </div>
                </div>

                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setProjectFilter(p.id);
                      setTab('kanban');
                    }}
                    className="text-xs font-semibold text-yellow-600 dark:text-yellow-400 hover:underline"
                  >
                    Filter di Pipeline →
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {/* TAB 4: BATCH CONTENT MANAGEMENT */}
      {tab === 'batches' && (
        <div className="space-y-3">
          {batches.length === 0 ? (
            <div className="p-8 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-center text-xs text-zinc-500">
              Belum ada batch konten. Centang beberapa item pada Papan Kanban / Daftar lalu klik "Buat Batch".
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {batches.map((b) => (
                <div
                  key={b.id}
                  className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">{b.name}</h3>
                      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                        Status: <strong className="text-zinc-700 dark:text-zinc-200">{b.status}</strong> · Interval:{' '}
                        {b.interval_minutes} menit · Total: {b.stats.totalItems} item
                      </div>
                    </div>
                  </div>

                  <div className="grid grid-cols-4 gap-2 text-center text-[11px] tabular-nums pt-2 border-t border-zinc-100 dark:border-zinc-800">
                    <div>
                      <div className="font-bold text-zinc-900 dark:text-zinc-100">{b.stats.approvedItems}</div>
                      <div className="text-zinc-500">Disetujui</div>
                    </div>
                    <div>
                      <div className="font-bold text-blue-600 dark:text-blue-400">{b.stats.scheduledItems}</div>
                      <div className="text-zinc-500">Terjadwal</div>
                    </div>
                    <div>
                      <div className="font-bold text-emerald-600 dark:text-emerald-400">{b.stats.publishedItems}</div>
                      <div className="text-zinc-500">Terbit</div>
                    </div>
                    <div>
                      <div className="font-bold text-amber-600 dark:text-amber-400">
                        {b.stats.partiallyPublishedItems + b.stats.failedItems}
                      </div>
                      <div className="text-zinc-500">Parsial/Gagal</div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-zinc-100 dark:border-zinc-800">
                    <button
                      type="button"
                      onClick={() => void handleExecuteBatch(b.id, 'approve_review')}
                      className="px-2.5 py-1 rounded-md text-xs border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      Setujui Review Semua
                    </button>
                    <button
                      type="button"
                      onClick={() => void openBatchPreview(b)}
                      className="px-3 py-1 rounded-md text-xs font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
                    >
                      Tinjau & Eksekusi Batch
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleExecuteBatch(b.id, 'cancel')}
                      className="px-2.5 py-1 rounded-md text-xs text-red-600 dark:text-red-400 border border-red-200 dark:border-red-900 hover:bg-red-50 dark:hover:bg-red-950/30"
                    >
                      Batalkan
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* CONTENT DETAIL DRAWER */}
      {detail && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex justify-end"
          onClick={() => setDetail(null)}
        >
          <div
            className="w-full max-w-2xl bg-white dark:bg-zinc-900 h-full overflow-y-auto border-l border-zinc-200 dark:border-zinc-800 p-5 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-zinc-200 dark:border-zinc-800 pb-3">
              <div className="min-w-0">
                <div className="text-[11px] text-zinc-500 flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                    v{detail.item.current_version_number}
                  </span>
                  <span>· {STAGE_LABEL_MAP[detail.item.pipeline_stage]}</span>
                  <span>· {detail.item.agent_name || 'Workspace'}</span>
                  {detail.item.project_name && <span>· {detail.item.project_name}</span>}
                </div>
                <h2 className="text-base font-bold text-zinc-900 dark:text-zinc-100 mt-1">
                  {detail.item.title}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setDetail(null)}
                className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Video Preview */}
            {previewUrl && (
              <div className="rounded-xl overflow-hidden bg-black border border-zinc-200 dark:border-zinc-800">
                <video
                  src={previewUrl}
                  controls
                  className="w-full max-h-64 object-contain"
                />
              </div>
            )}

            {/* Strict Two-Step Review vs Telegram Card Action Bar */}
            <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs">
                <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                  {reviewBadge(detail.item.review_status).text}
                </span>
                <p className="text-[11px] text-zinc-500">
                  Persetujuan Review hanya menilai kualitas hasil dan tidak pernah memicu publikasi otomatis.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={busyAction || !detail.item.current_media_asset_id}
                  onClick={() => void handleReviewApprove()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500 hover:bg-emerald-400 text-zinc-950 disabled:opacity-50"
                >
                  <ShieldCheck className="w-3.5 h-3.5" /> Setujui Hasil (Review)
                </button>
                <button
                  type="button"
                  disabled={busyAction}
                  onClick={() => void handleSendTelegramCard()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  <Send className="w-3.5 h-3.5" /> Kirim Kartu Telegram
                </button>
              </div>
            </div>

            {/* Sub-tabs */}
            <div className="flex items-center gap-1 border-b border-zinc-200 dark:border-zinc-800 text-xs">
              {(
                [
                  { id: 'overview', label: 'Metadata & Akun' },
                  { id: 'versions', label: `Versi (${detail.versions.length})` },
                  { id: 'revisions', label: `Revisi (${detail.revisions.length})` },
                  { id: 'publish', label: 'Publikasi & Jadwal' },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setDetailTab(t.id)}
                  className={`px-3 py-2 font-medium border-b-2 transition-colors ${
                    detailTab === t.id
                      ? 'border-yellow-400 text-zinc-900 dark:text-zinc-100'
                      : 'border-transparent text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* Drawer Tab 1: Overview & Metadata */}
            {detailTab === 'overview' && (
              <div className="space-y-4 text-xs">
                <div>
                  <label className="block font-semibold text-zinc-700 dark:text-zinc-300 mb-1">Judul</label>
                  <input
                    type="text"
                    value={editTitle}
                    onChange={(e) => setEditTitle(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-zinc-700 dark:text-zinc-300 mb-1">Caption</label>
                  <textarea
                    rows={4}
                    value={editCaption}
                    onChange={(e) => setEditCaption(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-zinc-700 dark:text-zinc-300 mb-1">Hashtag</label>
                  <input
                    type="text"
                    value={editHashtags}
                    onChange={(e) => setEditHashtags(e.target.value)}
                    className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-zinc-700 dark:text-zinc-300 mb-1.5">
                    Akun Tujuan ({editAccountIds.length} dipilih)
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-y-auto p-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                    {accounts.map((acc) => {
                      const checked = editAccountIds.includes(acc.id);
                      return (
                        <label
                          key={acc.id}
                          className="flex items-center gap-2 p-1.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-900 cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setEditAccountIds((prev) =>
                                prev.includes(acc.id) ? prev.filter((x) => x !== acc.id) : [...prev, acc.id]
                              )
                            }
                            className="accent-yellow-400"
                          />
                          <span className="truncate">
                            {acc.display_name} <span className="text-zinc-400">({acc.platform})</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>

                {/* Dynamic Agent Workspace Schema Display */}
                {detail.workspaceSchema && (
                  <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2">
                    <div className="font-semibold text-zinc-800 dark:text-zinc-200 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-yellow-500" />
                      Workspace Dinamis: {detail.workspaceSchema.title}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      {detail.workspaceSchema.sections.map((sec) => {
                        const val = detail.item.production_metadata?.[sec.key];
                        return (
                          <div key={sec.key} className="p-2 rounded bg-white dark:bg-zinc-900 border border-zinc-200/70 dark:border-zinc-800">
                            <div className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">{sec.label}</div>
                            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 break-words">
                              {val ? (typeof val === 'string' ? val : JSON.stringify(val)) : 'Belum diisi'}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="flex justify-between items-center pt-2">
                  <button
                    type="button"
                    onClick={() => void handleStageDrop(detail.item.id, 'archived')}
                    className="inline-flex items-center gap-1 text-xs text-zinc-500 hover:text-red-500"
                  >
                    <Archive className="w-3.5 h-3.5" /> Arsipkan
                  </button>
                  <button
                    type="button"
                    disabled={busyAction}
                    onClick={() => void handleSaveDetailMetadata()}
                    className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
                  >
                    Simpan Metadata
                  </button>
                </div>
              </div>
            )}

            {/* Drawer Tab 2: Media Versions */}
            {detailTab === 'versions' && (
              <div className="space-y-3 text-xs">
                {detail.versions.length === 0 ? (
                  <div className="p-6 text-center text-zinc-500 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-xl">
                    Belum ada versi media yang terdaftar.
                  </div>
                ) : (
                  detail.versions.map((v) => (
                    <div
                      key={v.id}
                      className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-start justify-between gap-3"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-bold text-zinc-900 dark:text-zinc-100">
                            v{v.version_number}
                          </span>
                          {v.is_current && (
                            <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                              Versi Aktif
                            </span>
                          )}
                          <span className="text-[11px] text-zinc-400">{v.created_by_type}</span>
                        </div>
                        <div className="text-zinc-700 dark:text-zinc-300">
                          {v.change_summary || 'Unggahan awal / pembaruan media'}
                        </div>
                        {v.media && (
                          <div className="text-[11px] text-zinc-500 tabular-nums">
                            {v.media.original_filename} · {formatBytes(v.media.file_size_bytes)} ·{' '}
                            {formatDurationSec(v.media.duration_seconds)}
                          </div>
                        )}
                        <div className="text-[11px] text-zinc-400">{formatDateId(v.created_at, timezone)}</div>
                      </div>

                      {!v.is_current && (
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={() => void handleRestoreVersion(v.version_number)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 font-medium shrink-0"
                        >
                          <History className="w-3.5 h-3.5" /> Pulihkan v{v.version_number}
                        </button>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {/* Drawer Tab 3: Revisions */}
            {detailTab === 'revisions' && (
              <div className="space-y-4 text-xs">
                <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2.5">
                  <div className="font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5">
                    <GitBranch className="w-3.5 h-3.5 text-yellow-500" /> Minta Revisi ke AI Agent (Basis v{detail.item.current_version_number})
                  </div>
                  <textarea
                    rows={3}
                    value={revisionNotes}
                    onChange={(e) => setRevisionNotes(e.target.value)}
                    placeholder="Contoh: Potong 4 detik awal, perbesar subtitle kuning, ubah hook pembuka agar lebih cepat..."
                    className="w-full px-3 py-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={busyAction || revisionNotes.trim().length < 3}
                      onClick={() => void handleRequestRevision()}
                      className="px-3.5 py-1.5 rounded-lg font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
                    >
                      Kirim Tugas Revisi
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  {detail.revisions.length === 0 ? (
                    <div className="p-5 text-center text-zinc-500 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-xl">
                      Belum ada riwayat revisi untuk konten ini.
                    </div>
                  ) : (
                    detail.revisions.map((r) => (
                      <div
                        key={r.id}
                        className="p-3 rounded-xl bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-1"
                      >
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="font-mono font-semibold text-zinc-800 dark:text-zinc-200">
                            v{r.source_version_number} → {r.target_version_number ? `v${r.target_version_number}` : 'Menunggu'}
                          </span>
                          <span className="font-semibold text-zinc-500">{r.status}</span>
                        </div>
                        <p className="text-zinc-700 dark:text-zinc-300">{r.instructions}</p>
                        <div className="text-[11px] text-zinc-400">{formatDateId(r.created_at, timezone)}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* Drawer Tab 4: Publish & Aggregated Target Status */}
            {detailTab === 'publish' && (
              <div className="space-y-4 text-xs">
                <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-3">
                  <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                    Publikasikan / Jadwalkan Versi v{detail.item.current_version_number}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {(
                      [
                        { id: 'now', label: 'Publikasi Sekarang' },
                        { id: 'scheduled', label: 'Jadwalkan' },
                        { id: 'draft', label: 'Simpan Draft' },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setPublishMode(m.id)}
                        className={`px-3 py-1.5 rounded-lg border font-medium ${
                          publishMode === m.id
                            ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-yellow-400 dark:text-zinc-950 dark:border-yellow-400'
                            : 'bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-800'
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  {publishMode === 'scheduled' && (
                    <input
                      type="datetime-local"
                      value={publishScheduledAt}
                      onChange={(e) => setPublishScheduledAt(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800"
                    />
                  )}
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={busyAction || !detail.item.current_media_asset_id}
                      onClick={() => void handlePublishItem()}
                      className="px-4 py-1.5 rounded-lg font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
                    >
                      Jalankan Publikasi
                    </button>
                  </div>
                </div>

                {/* Aggregated Publish Summary + Retry Failed Targets Only */}
                {detail.item.publish_summary.totalTargets > 0 && (
                  <div className="p-3.5 rounded-xl bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="font-semibold text-zinc-900 dark:text-zinc-100">
                          Status Publikasi Teragregasi: {detail.item.publish_summary.status}
                        </div>
                        <div className="text-[11px] text-zinc-500 tabular-nums">
                          Berhasil: {detail.item.publish_summary.publishedCount} · Gagal:{' '}
                          {detail.item.publish_summary.failedCount} · Total: {detail.item.publish_summary.totalTargets}
                        </div>
                      </div>
                      {detail.item.publish_summary.canRetryFailedOnly && detail.item.latest_post_id && (
                        <button
                          type="button"
                          disabled={busyAction}
                          onClick={() => void handleRetryFailedTargets(detail.item.latest_post_id!)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-zinc-950"
                        >
                          <RotateCcw className="w-3.5 h-3.5" /> Coba Ulang Target Gagal Saja
                        </button>
                      )}
                    </div>

                    <div className="divide-y divide-zinc-100 dark:divide-zinc-800">
                      {detail.item.publish_summary.targets.map((t) => (
                        <div key={t.jobId} className="py-2 flex items-center justify-between gap-2">
                          <div>
                            <div className="font-medium text-zinc-800 dark:text-zinc-200">
                              {t.accountName} <span className="text-zinc-400">({t.platform})</span>
                            </div>
                            {t.errorMessage && (
                              <div className="text-[11px] text-red-600 dark:text-red-400">{t.errorMessage}</div>
                            )}
                          </div>
                          <span className="font-semibold text-zinc-600 dark:text-zinc-300">{t.status}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {onNavigate && (
                  <button
                    type="button"
                    onClick={() => onNavigate('calendar')}
                    className="text-xs font-semibold text-yellow-600 dark:text-yellow-400 hover:underline inline-flex items-center gap-1"
                  >
                    <Clock className="w-3.5 h-3.5" /> Lihat di Kalender Konten →
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* MODAL: NEW PROJECT */}
      {showNewProject && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setShowNewProject(false)}>
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">Buat Proyek Produksi Baru</h3>
            <input
              type="text"
              value={newProjName}
              onChange={(e) => setNewProjName(e.target.value)}
              placeholder="Nama proyek (mis. Serial Animasi 3D Episode 1)"
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            />
            <textarea
              rows={2}
              value={newProjDesc}
              onChange={(e) => setNewProjDesc(e.target.value)}
              placeholder="Deskripsi singkat..."
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            />
            <select
              value={newProjAgentId}
              onChange={(e) => setNewProjAgentId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            >
              <option value="">Workspace Super Admin (Tanpa Agen Spesifik)</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </select>
            <input
              type="text"
              value={newProjHashtags}
              onChange={(e) => setNewProjHashtags(e.target.value)}
              placeholder="Default hashtag (opsional)"
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            />
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowNewProject(false)} className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700">Batal</button>
              <button type="button" disabled={busyAction || !newProjName.trim()} onClick={() => void handleCreateProject()} className="px-3.5 py-1.5 rounded-lg font-semibold bg-yellow-400 text-zinc-950">Simpan Proyek</button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: NEW CONTENT ITEM */}
      {showNewItem && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setShowNewItem(false)}>
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">Tambah Item Konten Baru</h3>
            <input
              type="text"
              value={newItemTitle}
              onChange={(e) => setNewItemTitle(e.target.value)}
              placeholder="Judul konten"
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            />
            <select
              value={newItemProjectId}
              onChange={(e) => setNewItemProjectId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            >
              <option value="">Tanpa Proyek</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <select
              value={newItemAgentId}
              onChange={(e) => setNewItemAgentId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            >
              <option value="">Tanpa Agen</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </select>
            <textarea
              rows={3}
              value={newItemCaption}
              onChange={(e) => setNewItemCaption(e.target.value)}
              placeholder="Brief atau caption awal..."
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            />
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowNewItem(false)} className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700">Batal</button>
              <button type="button" disabled={busyAction || !newItemTitle.trim()} onClick={() => void handleCreateItem()} className="px-3.5 py-1.5 rounded-lg font-semibold bg-yellow-400 text-zinc-950">Tambah</button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: NEW BATCH */}
      {showNewBatch && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setShowNewBatch(false)}>
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-3 text-xs" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">Buat Batch Konten ({selectedIds.length} Item Dipilih)</h3>
            <input
              type="text"
              value={newBatchName}
              onChange={(e) => setNewBatchName(e.target.value)}
              placeholder="Nama batch (mis. Batch Reels Minggu Ini)"
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            />
            <select
              value={newBatchProjectId}
              onChange={(e) => setNewBatchProjectId(e.target.value)}
              className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            >
              <option value="">Tanpa Proyek Spesifik</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <div>
              <label className="block text-zinc-500 mb-1">Interval Antar Publikasi (Menit)</label>
              <input
                type="number"
                min={0}
                max={10080}
                value={newBatchInterval}
                onChange={(e) => setNewBatchInterval(Number(e.target.value) || 0)}
                className="w-full px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setShowNewBatch(false)} className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700">Batal</button>
              <button type="button" disabled={busyAction || !newBatchName.trim()} onClick={() => void handleCreateBatch()} className="px-3.5 py-1.5 rounded-lg font-semibold bg-yellow-400 text-zinc-950">Buat Batch</button>
            </div>
          </div>
        </div>
      )}

      {/* MODAL: BATCH APPROVAL PREVIEW (EXACT ITEMS, VERSIONS, ACCOUNTS, SCHEDULES & CONFLICTS) */}
      {batchPreview && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={() => setBatchPreview(null)}>
          <div className="w-full max-w-2xl max-h-[85vh] overflow-y-auto rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4 text-xs" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-2 border-b border-zinc-200 dark:border-zinc-800 pb-3">
              <div>
                <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100">
                  Preview Persetujuan Batch: {batchPreview.batch.name}
                </h3>
                <p className="text-[11px] text-zinc-500 mt-0.5">
                  Siap: <strong>{batchPreview.readyCount}</strong>/{batchPreview.items.length} item · Konflik jadwal:{' '}
                  <strong>{batchPreview.totalConflicts}</strong>
                </p>
              </div>
              <button type="button" onClick={() => setBatchPreview(null)}><X className="w-4 h-4 text-zinc-400" /></button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <select
                value={batchExecMode}
                onChange={(e) => setBatchExecMode(e.target.value as 'publish_now' | 'schedule_interval')}
                className="px-2.5 py-1.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
              >
                <option value="schedule_interval">Jadwal Berinterval</option>
                <option value="publish_now">Publikasi Sekarang</option>
              </select>
              {batchExecMode === 'schedule_interval' && (
                <>
                  <input
                    type="datetime-local"
                    value={batchStartAt}
                    onChange={(e) => setBatchStartAt(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                  />
                  <input
                    type="number"
                    min={5}
                    max={1440}
                    value={batchIntervalMin}
                    onChange={(e) => setBatchIntervalMin(Number(e.target.value) || 60)}
                    placeholder="Interval menit"
                    className="px-2.5 py-1.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                  />
                </>
              )}
            </div>

            <div className="divide-y divide-zinc-100 dark:divide-zinc-800 border border-zinc-200 dark:border-zinc-800 rounded-lg">
              {batchPreview.items.map((it) => (
                <div key={it.contentItemId} className="p-3 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <div className="font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-1.5">
                      {it.ready ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                      )}
                      {it.title} <span className="font-mono text-zinc-400">v{it.versionNumber}</span>
                    </div>
                    {it.scheduledAt && (
                      <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                        {formatDateId(it.scheduledAt, timezone)}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-zinc-500">
                    Akun: {it.accountNames.length > 0 ? it.accountNames.join(', ') : 'Belum dipilih'}
                  </div>
                  {it.blockingReason && (
                    <div className="text-[11px] text-red-600 dark:text-red-400">{it.blockingReason}</div>
                  )}
                  {it.conflicts.length > 0 && (
                    <div className="text-[11px] text-amber-600 dark:text-amber-400">
                      ⚠ {it.conflicts.length} konflik jadwal dalam ±30 menit
                    </div>
                  )}
                </div>
              ))}
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setBatchPreview(null)} className="px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700">Batal</button>
              <button
                type="button"
                disabled={busyAction || batchPreview.readyCount === 0}
                onClick={() => void handleExecuteBatch(batchPreview.batch.id, batchExecMode)}
                className="px-4 py-1.5 rounded-lg font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
              >
                Konfirmasi & Jalankan Batch
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
