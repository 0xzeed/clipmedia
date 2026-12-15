import { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  ExternalLink,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  XCircle,
} from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator, translateStatus } from '../components/PlatformIcons';
import type { AccountGroup, AiAgentSummary, PlatformId, PublishJob, QueueDiagnostics, QueueRunSummary } from '../types';

const STATUS_TABS = [
  'Semua',
  'Scheduled',
  'Queued',
  'Processing',
  'Publishing',
  'Retry Scheduled',
  'Uploading',
  'Published',
  'Failed',
  'Cancelled',
  'Action Required',
  'Draft',
] as const;

export function QueuePage({ timezone }: { timezone: string }) {
  const [jobs, setJobs] = useState<PublishJob[]>([]);
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [diagnostics, setDiagnostics] = useState<QueueDiagnostics | null>(null);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<string>('Semua');
  const [agentFilter, setAgentFilter] = useState<string>('all');
  const [groupFilter, setGroupFilter] = useState<string>('all');
  const [platformFilter, setPlatformFilter] = useState<string>('all');
  const [accountFilter, setAccountFilter] = useState<string>('all');
  const [dateFilter, setDateFilter] = useState<string>('');
  const [search, setSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [rescheduleJob, setRescheduleJob] = useState<PublishJob | null>(null);
  const [rescheduleTime, setRescheduleTime] = useState('');
  const [busyMsg, setBusyMsg] = useState<string | null>(null);
  const [runResultMsg, setRunResultMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadMeta = async () => {
    try {
      const [agRes, accRes] = await Promise.all([
        apiRequest<{ agents: AiAgentSummary[] }>('/api/agents?includeArchived=1').catch(() => ({ agents: [] })),
        apiRequest<{ groups: AccountGroup[] }>('/api/accounts').catch(() => ({ groups: [] })),
      ]);
      setAgents(Array.isArray(agRes?.agents) ? agRes.agents : []);
      setGroups(Array.isArray(accRes?.groups) ? accRes.groups : []);
    } catch {
      // Non-fatal
    }
  };

  const loadJobs = async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (agentFilter !== 'all') qs.set('agentId', agentFilter);
      if (groupFilter !== 'all') qs.set('accountGroupId', groupFilter);
      if (accountFilter !== 'all') qs.set('accountId', accountFilter);
      if (platformFilter !== 'all') qs.set('platform', platformFilter);
      const url = qs.toString() ? `/api/queue?${qs.toString()}` : '/api/queue';
      const res = await apiRequest<{ jobs: PublishJob[]; diagnostics?: QueueDiagnostics | null }>(url);
      setJobs(Array.isArray(res?.jobs) ? res.jobs : []);
      if (res?.diagnostics !== undefined) {
        setDiagnostics(res.diagnostics);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat antrean.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMeta();
  }, []);

  useEffect(() => {
    void loadJobs();
  }, [agentFilter, groupFilter, accountFilter, platformFilter]);

  const uniqueAccounts = useMemo(() => {
    const map = new Map<string, string>();
    for (const j of jobs) {
      map.set(j.social_account_id, j.account_name);
    }
    return Array.from(map.entries());
  }, [jobs]);

  const filtered = useMemo(() => {
    return jobs.filter((j) => {
      if (statusFilter !== 'Semua' && j.status !== statusFilter) return false;
      if (platformFilter !== 'all' && j.platform !== platformFilter) return false;
      if (accountFilter !== 'all' && j.social_account_id !== accountFilter) return false;
      if (dateFilter && !j.scheduled_for.startsWith(dateFilter)) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        const hit =
          j.title.toLowerCase().includes(q) ||
          j.account_name.toLowerCase().includes(q) ||
          (j.error_message || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [jobs, statusFilter, platformFilter, accountFilter, dateFilter, search]);

  const partialPosts = useMemo(() => {
    const map = new Map<
      string,
      { postId: string; title: string; publishedCount: number; failedCount: number; totalCount: number }
    >();
    for (const j of jobs) {
      if (!j.post_id) continue;
      const cur = map.get(j.post_id) || {
        postId: j.post_id,
        title: j.title,
        publishedCount: 0,
        failedCount: 0,
        totalCount: 0,
      };
      cur.totalCount += 1;
      if (j.status === 'Published') cur.publishedCount += 1;
      if (j.status === 'Failed' || j.status === 'Action Required') cur.failedCount += 1;
      map.set(j.post_id, cur);
    }
    return Array.from(map.values()).filter((p) => p.publishedCount > 0 && p.failedCount > 0);
  }, [jobs]);

  const handleRetryFailedTargetsOnly = (postId: string, title: string) => {
    void runAction(async () => {
      const res = await apiRequest<{ ok: boolean; retriedCount: number; skippedPublishedCount: number }>(
        `/api/posts/${postId}/retry-failed`,
        { method: 'POST' }
      );
      setRunResultMsg(
        `"${title}": ${res.retriedCount} target gagal dijadwalkan ulang (${res.skippedPublishedCount} target yang sudah terbit tetap aman dan tidak diulang).`
      );
    }, `Mengulang target gagal untuk "${title}"...`);
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleSelectAll = () => {
    if (selectedIds.length === filtered.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(filtered.map((j) => j.id));
    }
  };

  const runAction = async (fn: () => Promise<void>, message: string) => {
    setBusyMsg(message);
    setError(null);
    try {
      await fn();
      await loadJobs();
      setSelectedIds([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Aksi gagal.');
    } finally {
      setBusyMsg(null);
    }
  };

  const handleBulk = (action: 'retry' | 'cancel') => {
    if (selectedIds.length === 0) return;
    void runAction(
      () =>
        apiRequest('/api/queue/bulk', {
          method: 'POST',
          body: JSON.stringify({ jobIds: selectedIds, action }),
        }).then(() => undefined),
      action === 'retry' ? 'Mengulangi job terpilih...' : 'Membatalkan job terpilih...'
    );
  };

  const handleRescheduleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!rescheduleJob || !rescheduleTime) return;
    const iso = new Date(rescheduleTime).toISOString();
    void runAction(async () => {
      await apiRequest(`/api/queue/${rescheduleJob.id}/reschedule`, {
        method: 'POST',
        body: JSON.stringify({ scheduledFor: iso }),
      });
      setRescheduleJob(null);
    }, 'Menyimpan jadwal baru...');
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Antrean Publikasi</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Pantau status setiap platform secara independen, ulangi kegagalan, atau atur ulang jadwal.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={Boolean(busyMsg)}
            onClick={() =>
              void runAction(async () => {
                setRunResultMsg(null);
                const res = await apiRequest<{
                  ok: boolean;
                  summary: QueueRunSummary;
                  diagnostics?: QueueDiagnostics | null;
                }>('/api/queue/run-now', { method: 'POST' });
                if (res?.diagnostics) {
                  setDiagnostics(res.diagnostics);
                }
                if (res?.summary) {
                  const s = res.summary;
                  setRunResultMsg(
                    `Worker selesai (${s.durationMs} md): ${s.claimed} diklaim, ${s.published} terbit, ${s.processing} diproses, ${s.retried} retry, ${s.failed} gagal${s.recovered > 0 ? `, ${s.recovered} lock dipulihkan` : ''}.`
                  );
                }
              }, 'Menjalankan worker antrean (Super Admin)...')
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 disabled:opacity-50 text-zinc-950 transition-colors"
          >
            <Play className="w-3.5 h-3.5" />
            <span>Jalankan Antrean Sekarang</span>
          </button>
          <button
            type="button"
            onClick={loadJobs}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Segarkan</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {busyMsg && (
        <div className="p-3 rounded-xl bg-amber-50 dark:bg-yellow-950/20 border border-amber-200 dark:border-yellow-900 text-xs text-amber-800 dark:text-yellow-300">
          {busyMsg}
        </div>
      )}
      {runResultMsg && !busyMsg && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-800 dark:text-emerald-300 flex items-center justify-between gap-2">
          <span>{runResultMsg}</span>
          <button
            type="button"
            onClick={() => setRunResultMsg(null)}
            className="text-[11px] opacity-70 hover:opacity-100"
          >
            Tutup
          </button>
        </div>
      )}

      {/* Queue Worker Diagnostics Strip */}
      {diagnostics && (
        <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-2">
            <div className="flex items-start gap-2.5">
              {diagnostics.workerHealth === 'healthy' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5" />
              ) : diagnostics.workerHealth === 'delayed' ? (
                <Clock className="w-4 h-4 text-amber-600 dark:text-yellow-400 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
              )}
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-semibold">
                    Kesehatan Worker:{' '}
                    {diagnostics.workerHealth === 'healthy'
                      ? 'Sehat'
                      : diagnostics.workerHealth === 'delayed'
                        ? 'Tertunda'
                        : diagnostics.workerHealth === 'stale'
                          ? 'Terhenti / Perlu Perhatian'
                          : 'Belum Pernah Berjalan'}
                  </span>
                  {diagnostics.lastWorkerRun && (
                    <span className="text-[11px] font-mono-tabular text-zinc-500">
                      ({diagnostics.lastWorkerRun.trigger_source} · {diagnostics.lastWorkerRun.duration_ms ?? 0} md)
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                  {diagnostics.healthMessage}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono-tabular text-zinc-600 dark:text-zinc-400 shrink-0">
              <span className="inline-flex items-center gap-1">
                <Activity className="w-3.5 h-3.5 text-zinc-400" />
                Eksekusi Terakhir:{' '}
                <strong className="text-zinc-900 dark:text-zinc-200">
                  {diagnostics.lastWorkerRun?.started_at
                    ? formatDateId(diagnostics.lastWorkerRun.started_at, timezone)
                    : 'Belum ada'}
                </strong>
              </span>
              <span>
                Perkiraan Berikutnya:{' '}
                <strong className="text-zinc-900 dark:text-zinc-200">
                  {diagnostics.nextExpectedRunAt
                    ? formatDateId(diagnostics.nextExpectedRunAt, timezone)
                    : '-'}
                </strong>
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2 border-t border-zinc-200/70 dark:border-zinc-800">
            <div className="px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200/70 dark:border-zinc-800/80">
              <p className="text-[11px] text-zinc-500">Antrean & Terjadwal</p>
              <p className="text-sm font-bold font-mono-tabular mt-0.5">
                {diagnostics.counts.queued + diagnostics.counts.scheduled}
                <span className="text-[11px] font-normal text-zinc-500 ml-1.5">
                  ({diagnostics.counts.queued} antre · {diagnostics.counts.scheduled} jadwal)
                </span>
              </p>
            </div>
            <div className="px-3 py-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200/70 dark:border-zinc-800/80">
              <p className="text-[11px] text-zinc-500">Sedang Diproses</p>
              <p className="text-sm font-bold font-mono-tabular mt-0.5 text-amber-700 dark:text-yellow-400">
                {diagnostics.counts.processing}
              </p>
            </div>
            <div
              className={`px-3 py-2 rounded-lg border ${
                diagnostics.counts.overdueRetries > 0
                  ? 'bg-red-50/70 dark:bg-red-950/30 border-red-200 dark:border-red-900'
                  : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200/70 dark:border-zinc-800/80'
              }`}
            >
              <p className="text-[11px] text-zinc-500">Retry Terlambat</p>
              <p
                className={`text-sm font-bold font-mono-tabular mt-0.5 ${
                  diagnostics.counts.overdueRetries > 0 ? 'text-red-600 dark:text-red-400' : ''
                }`}
              >
                {diagnostics.counts.overdueRetries}
                {diagnostics.counts.retryScheduled > 0 && (
                  <span className="text-[11px] font-normal text-zinc-500 ml-1.5">
                    / {diagnostics.counts.retryScheduled} retry
                  </span>
                )}
              </p>
            </div>
            <div
              className={`px-3 py-2 rounded-lg border ${
                diagnostics.counts.staleJobs > 0
                  ? 'bg-red-50/70 dark:bg-red-950/30 border-red-200 dark:border-red-900'
                  : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200/70 dark:border-zinc-800/80'
              }`}
            >
              <p className="text-[11px] text-zinc-500">Job Stale / Tertahan</p>
              <p
                className={`text-sm font-bold font-mono-tabular mt-0.5 ${
                  diagnostics.counts.staleJobs > 0 ? 'text-red-600 dark:text-red-400' : ''
                }`}
              >
                {diagnostics.counts.staleJobs}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* Status Segmented Tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
        {STATUS_TABS.map((tab) => {
          const active = statusFilter === tab;
          return (
            <button
              key={tab}
              type="button"
              onClick={() => setStatusFilter(tab)}
              className={`px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap shrink-0 transition-colors ${
                active
                  ? 'bg-zinc-900 text-white dark:bg-yellow-400 dark:text-zinc-950'
                  : 'bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100'
              }`}
            >
              {tab === 'Semua' ? 'Semua' : translateStatus(tab)}
            </button>
          );
        })}
      </div>

      {/* Filters & Bulk Actions */}
      <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5 flex-1">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Cari judul atau pesan galat..."
              className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <select
            value={agentFilter}
            onChange={(e) => setAgentFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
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
            value={groupFilter}
            onChange={(e) => setGroupFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
          >
            <option value="all">Semua Account Group</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                Grup: {g.name}
              </option>
            ))}
          </select>
          <select
            value={platformFilter}
            onChange={(e) => setPlatformFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
          >
            <option value="all">Semua Platform</option>
            {(['youtube', 'tiktok', 'facebook', 'instagram'] as PlatformId[]).map((p) => (
              <option key={p} value={p}>
                {platformLabel(p)}
              </option>
            ))}
          </select>
          <select
            value={accountFilter}
            onChange={(e) => setAccountFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
          >
            <option value="all">Semua Akun</option>
            {uniqueAccounts.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <input
            type="date"
            value={dateFilter}
            onChange={(e) => setDateFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
          />
        </div>

        {selectedIds.length > 0 && (
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-xs font-mono-tabular text-zinc-500">
              {selectedIds.length} dipilih
            </span>
            <button
              type="button"
              onClick={() => handleBulk('retry')}
              className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              Ulangi Terpilih
            </button>
            <button
              type="button"
              onClick={() => handleBulk('cancel')}
              className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
            >
              Batalkan Terpilih
            </button>
          </div>
        )}
      </div>

      {/* Phase 4: Partially Published Post Summary & Safe Retry Failed Only */}
      {partialPosts.length > 0 && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-amber-950/20 border border-amber-300/80 dark:border-amber-800/70 space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>{partialPosts.length} Konten Berstatus Terbit Sebagian (Partially Published)</span>
          </div>
          <div className="divide-y divide-amber-200/70 dark:divide-amber-900/50">
            {partialPosts.map((p) => (
              <div key={p.postId} className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <p className="font-semibold text-zinc-900 dark:text-zinc-100 truncate">{p.title}</p>
                  <p className="text-[11px] text-amber-800 dark:text-amber-300 font-mono-tabular">
                    {p.publishedCount} terbit · {p.failedCount} gagal · {p.totalCount} total target
                  </p>
                </div>
                <button
                  type="button"
                  disabled={Boolean(busyMsg)}
                  onClick={() => handleRetryFailedTargetsOnly(p.postId, p.title)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50 shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Ulangi Gagal Saja</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Table */}
      <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 overflow-hidden">
        {loading && jobs.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-500">Memuat antrean...</div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-medium">Antrean publikasi kosong</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Belum ada job publikasi yang cocok dengan filter saat ini.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                  <th className="py-3 px-4 w-8">
                    <input
                      type="checkbox"
                      checked={selectedIds.length === filtered.length && filtered.length > 0}
                      onChange={toggleSelectAll}
                    />
                  </th>
                  <th className="py-3 px-3">Video</th>
                  <th className="py-3 px-3">Platform & Akun</th>
                  <th className="py-3 px-3">Jadwal</th>
                  <th className="py-3 px-3">Status & Progres</th>
                  <th className="py-3 px-4 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 text-xs">
                {filtered.map((job) => (
                  <tr key={job.id} className="hover:bg-zinc-50/70 dark:hover:bg-zinc-800/30">
                    <td className="py-3 px-4 align-top">
                      <input
                        type="checkbox"
                        checked={selectedIds.includes(job.id)}
                        onChange={() => toggleSelect(job.id)}
                      />
                    </td>
                    <td className="py-3 px-3 align-top max-w-xs">
                      <p className="font-semibold text-sm truncate">{job.title}</p>
                      <p className="text-zinc-500 truncate">
                        {job.original_filename} ·{' '}
                        {job.agent_name || (job.source_type === 'manual' ? 'Manual Upload' : 'Muse AI (Legacy)')}
                      </p>
                      {job.error_message && (
                        <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                          {job.error_code ? `${job.error_code}: ` : ''}
                          {job.error_message}
                        </p>
                      )}
                    </td>
                    <td className="py-3 px-3 align-top">
                      <div className="flex items-center gap-2">
                        <PlatformIcon platform={job.platform} className="w-4 h-4 shrink-0" />
                        <div>
                          <p className="font-medium">{platformLabel(job.platform)}</p>
                          <p className="text-zinc-500">{job.account_name}</p>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-3 align-top font-mono-tabular text-zinc-600 dark:text-zinc-400 whitespace-nowrap space-y-1">
                      <div>{formatDateId(job.scheduled_for, timezone)}</div>
                      {job.status === 'Retry Scheduled' && job.next_retry_at && (
                        <div
                          className={`text-[11px] ${
                            new Date(job.next_retry_at).getTime() < Date.now() - 60_000
                              ? 'text-red-600 dark:text-red-400 font-semibold'
                              : 'text-amber-700 dark:text-yellow-400'
                          }`}
                        >
                          Retry: {formatDateId(job.next_retry_at, timezone)}
                          {new Date(job.next_retry_at).getTime() < Date.now() - 60_000 ? ' (Terlambat)' : ''}
                        </div>
                      )}
                      {job.status === 'Processing' && job.next_check_at && (
                        <div className="text-[11px] text-amber-700 dark:text-amber-400">
                          Cek IG: {formatDateId(job.next_check_at, timezone)}
                        </div>
                      )}
                    </td>
                    <td className="py-3 px-3 align-top space-y-1">
                      <StatusIndicator status={job.status} />
                      <div className="flex items-center gap-2 text-[11px] font-mono-tabular text-zinc-500">
                        <span>{job.progress_pct}%</span>
                        <span>·</span>
                        <span>
                          Percobaan {job.retry_count}/{job.max_retries}
                        </span>
                      </div>
                      {job.platform === 'instagram' &&
                        (job.external_container_id || job.external_container_status) && (
                          <div className="text-[11px] font-mono-tabular text-zinc-500 dark:text-zinc-400">
                            IG Container: {job.external_container_status || 'IN_PROGRESS'}
                            {job.external_container_id
                              ? ` · …${job.external_container_id.slice(-8)}`
                              : ''}
                            {typeof job.processing_attempts === 'number' && job.processing_attempts > 0
                              ? ` (${job.processing_attempts}x cek)`
                              : ''}
                          </div>
                        )}
                    </td>
                    <td className="py-3 px-4 align-top text-right whitespace-nowrap space-x-2">
                      {job.published_url && /^https:\/\//i.test(job.published_url) && (
                        <a
                          href={job.published_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                        >
                          <span>Lihat</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                      {['Failed', 'Action Required', 'Retry Scheduled', 'Draft'].includes(job.status) && (
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(
                              () =>
                                apiRequest(`/api/queue/${job.id}/retry`, { method: 'POST' }).then(
                                  () => undefined
                                ),
                              'Menjadwalkan ulang job...'
                            )
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Ulangi</span>
                        </button>
                      )}
                      {['Draft', 'Queued', 'Scheduled', 'Retry Scheduled', 'Failed'].includes(job.status) && (
                        <button
                          type="button"
                          onClick={() => {
                            setRescheduleJob(job);
                            const d = new Date(job.scheduled_for);
                            setRescheduleTime(
                              new Date(d.getTime() - d.getTimezoneOffset() * 60000)
                                .toISOString()
                                .slice(0, 16)
                            );
                          }}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        >
                          <Calendar className="w-3 h-3" />
                          <span>Jadwal</span>
                        </button>
                      )}
                      {['Draft', 'Queued', 'Scheduled', 'Retry Scheduled'].includes(job.status) && (
                        <button
                          type="button"
                          onClick={() =>
                            void runAction(
                              () =>
                                apiRequest(`/api/queue/${job.id}/cancel`, { method: 'POST' }).then(
                                  () => undefined
                                ),
                              'Membatalkan job...'
                            )
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 rounded border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                        >
                          <XCircle className="w-3 h-3" />
                          <span>Batal</span>
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Reschedule Modal */}
      {rescheduleJob && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <form
            onSubmit={handleRescheduleSubmit}
            className="w-full max-w-sm rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4"
          >
            <h3 className="text-sm font-bold">Jadwalkan Ulang Publikasi</h3>
            <p className="text-xs text-zinc-500 truncate">{rescheduleJob.title}</p>
            <div>
              <label className="block text-xs font-medium mb-1">Waktu Publikasi Baru</label>
              <input
                type="datetime-local"
                required
                value={rescheduleTime}
                onChange={(e) => setRescheduleTime(e.target.value)}
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setRescheduleJob(null)}
                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800"
              >
                Batal
              </button>
              <button
                type="submit"
                className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
              >
                Simpan Jadwal
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
