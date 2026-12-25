import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Timer,
  X,
  XCircle,
} from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import { useIdleVisibility } from '../hooks/useIdleVisibility';
import type { PageId, ProductionMonitorSnapshot } from '../types';

interface Props {
  timezone: string;
  onNavigate?: (page: PageId) => void;
}

function formatSeconds(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '-';
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}j ${m}m ${r}d`;
  if (m > 0) return `${m}m ${r}d`;
  return `${r}d`;
}

function connectivityLabel(status: string): { label: string; tone: string } {
  switch (status) {
    case 'online':
      return { label: 'Terhubung (Heartbeat Aktif)', tone: 'text-emerald-600 dark:text-emerald-400' };
    case 'idle':
      return { label: 'Siaga (Idle)', tone: 'text-amber-600 dark:text-amber-400' };
    case 'disabled':
      return { label: 'Dinonaktifkan', tone: 'text-zinc-500 dark:text-zinc-400' };
    default:
      return { label: 'Belum Pernah Terhubung', tone: 'text-zinc-500 dark:text-zinc-400' };
  }
}

function taskStateLabel(status: string): { label: string; cls: string } {
  switch (status) {
    case 'working':
      return { label: 'Sedang Mengerjakan Tugas', cls: 'text-blue-600 dark:text-blue-400' };
    case 'queued':
      return { label: 'Menunggu Pengambilan Antrean', cls: 'text-amber-600 dark:text-amber-400' };
    case 'paused':
      return { label: 'Dijeda (Tidak Mengambil Tugas Baru)', cls: 'text-orange-600 dark:text-orange-400' };
    default:
      return { label: 'Tidak Ada Tugas Aktif', cls: 'text-zinc-500 dark:text-zinc-400' };
  }
}

function rawTaskStatusMeta(status: string): { label: string; cls: string } {
  const map: Record<string, { label: string; cls: string }> = {
    pending: { label: 'Antre', cls: 'text-amber-600 dark:text-amber-400' },
    claimed: { label: 'Diklaim', cls: 'text-sky-600 dark:text-sky-400' },
    processing: { label: 'Diproses', cls: 'text-blue-600 dark:text-blue-400' },
    waiting_for_input: { label: 'Tunggu Masukan', cls: 'text-purple-600 dark:text-purple-400' },
    waiting_for_approval: { label: 'Tunggu Persetujuan', cls: 'text-yellow-600 dark:text-yellow-400' },
    completed: { label: 'Selesai', cls: 'text-emerald-600 dark:text-emerald-400' },
    failed: { label: 'Gagal', cls: 'text-red-600 dark:text-red-400' },
    cancelled: { label: 'Dibatalkan', cls: 'text-zinc-500 dark:text-zinc-400' },
  };
  return map[status] || { label: status, cls: 'text-zinc-500' };
}

export function ProductionMonitorPage({ timezone, onNavigate }: Props) {
  const [snapshot, setSnapshot] = useState<ProductionMonitorSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [agentFilter, setAgentFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [selectedTask, setSelectedTask] = useState<ProductionMonitorSnapshot['recentTasks'][number] | null>(null);

  const loadSnapshot = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    else setRefreshing(true);
    setError(null);
    try {
      const data = await apiRequest<ProductionMonitorSnapshot>('/api/production/monitor');
      setSnapshot(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat data Production Monitor.');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadSnapshot(false);
  }, [loadSnapshot]);

  const { shouldPoll } = useIdleVisibility({
    enabled: autoRefresh,
    onResume: () => {
      void loadSnapshot(true);
    },
  });

  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => {
      void loadSnapshot(true);
    }, 45000);
    return () => window.clearInterval(timer);
  }, [shouldPoll, loadSnapshot]);

  const handleTogglePause = async (agent: ProductionMonitorSnapshot['agents'][number]) => {
    setBusyAgentId(agent.id);
    setNotice(null);
    setError(null);
    try {
      if (agent.isPaused) {
        await apiRequest(`/api/agents/${agent.id}/resume`, { method: 'POST' });
        setNotice(`${agent.name} dilanjutkan kembali dan dapat mengambil tugas dari antrean.`);
      } else {
        await apiRequest(`/api/agents/${agent.id}/pause`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Dijeda dari Production Monitor' }),
        });
        setNotice(
          `${agent.name} dijeda. Tugas yang sedang berjalan tetap diselesaikan/dikelola lease-nya, namun agen tidak akan mengambil tugas baru.`
        );
      }
      await loadSnapshot(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status jeda agen.');
    } finally {
      setBusyAgentId(null);
    }
  };

  const handleTaskAction = async (
    task: ProductionMonitorSnapshot['recentTasks'][number],
    action: 'retry' | 'cancel'
  ) => {
    setBusyTaskId(task.id);
    setNotice(null);
    setError(null);
    try {
      await apiRequest(`/api/agents/${task.agentId}/tasks/${task.id}/${action}`, {
        method: 'POST',
        body: JSON.stringify(action === 'cancel' ? { reason: 'Dibatalkan dari Production Monitor' } : {}),
      });
      setNotice(action === 'retry' ? 'Tugas dimasukkan kembali ke antrean.' : 'Tugas berhasil dibatalkan.');
      setSelectedTask(null);
      await loadSnapshot(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Gagal menjalankan aksi ${action}.`);
    } finally {
      setBusyTaskId(null);
    }
  };

  const filteredTasks = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.recentTasks.filter((t) => {
      if (agentFilter !== 'all' && t.agentId !== agentFilter) return false;
      if (statusFilter !== 'all' && t.status !== statusFilter) return false;
      return true;
    });
  }, [snapshot, agentFilter, statusFilter]);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-zinc-900 dark:text-zinc-100">
            Monitor Produksi AI
          </h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            Pemantauan langsung status konektivitas heartbeat agen, tugas berjalan, lease worker, dan penggunaan API.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setAutoRefresh((v) => !v)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
              autoRefresh
                ? 'bg-zinc-900 text-white border-zinc-900 dark:bg-yellow-400 dark:text-zinc-950 dark:border-yellow-400'
                : 'bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-300 border-zinc-200 dark:border-zinc-800'
            }`}
          >
            Auto-Refresh 45d: {autoRefresh ? 'Aktif' : 'Nonaktif'}
          </button>
          <button
            type="button"
            onClick={() => void loadSnapshot(true)}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Segarkan
          </button>
          {onNavigate && (
            <button
              type="button"
              onClick={() => onNavigate('pipeline')}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
            >
              Buka Pipeline Konten
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="text-red-600 dark:text-red-400">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {notice && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-3">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-emerald-600 dark:text-emerald-400">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* KPI Strip */}
      {loading && !snapshot ? (
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          {Array.from({ length: 5 }).map((_, idx) => (
            <div
              key={idx}
              className="h-24 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 animate-pulse"
            />
          ))}
        </div>
      ) : snapshot ? (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">Agen Aktif / Total</div>
              <div className="mt-1.5 text-2xl font-bold tabular-nums text-zinc-900 dark:text-zinc-100">
                {snapshot.kpis.activeAgents}
                <span className="text-sm font-normal text-zinc-400"> / {snapshot.kpis.totalAgents}</span>
              </div>
              <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                {snapshot.kpis.idleAgents} siaga · {snapshot.kpis.pausedAgents} dijeda
              </div>
            </div>

            <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">Tugas Berjalan</div>
              <div className="mt-1.5 text-2xl font-bold tabular-nums text-blue-600 dark:text-blue-400">
                {snapshot.kpis.runningTasks}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                Antrean menunggu: {snapshot.kpis.pendingTasks}
              </div>
            </div>

            <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">Selesai (24 Jam)</div>
              <div className="mt-1.5 text-2xl font-bold tabular-nums text-emerald-600 dark:text-emerald-400">
                {snapshot.kpis.completed24h}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                Pembaruan {formatDateId(snapshot.generatedAt, timezone)}
              </div>
            </div>

            <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">Gagal (24 Jam)</div>
              <div className="mt-1.5 text-2xl font-bold tabular-nums text-red-600 dark:text-red-400">
                {snapshot.kpis.failed24h}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                Periksa diagnostik di tabel bawah
              </div>
            </div>

            <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">Permintaan API (24 Jam)</div>
              <div className="mt-1.5 text-2xl font-bold tabular-nums text-zinc-900 dark:text-zinc-100">
                {snapshot.kpis.apiRequests24h.toLocaleString('id-ID')}
              </div>
              <div className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                Tercatat dari log API v1 aktual
              </div>
            </div>
          </div>

          {/* Agent Cards */}
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
                <Bot className="w-4 h-4 text-yellow-500" />
                Status Real-Time AI Agent
              </h2>
              <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                Jeda berlaku di tingkat agen (mencegah pengambilan tugas baru secara atomik)
              </span>
            </div>

            {snapshot.agents.length === 0 ? (
              <div className="p-8 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-center text-xs text-zinc-500">
                Belum ada AI Agent terdaftar. Tambahkan agen melalui halaman AI Agents.
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {snapshot.agents.map((ag) => {
                  const conn = connectivityLabel(ag.connectivityStatus);
                  const tState = taskStateLabel(ag.taskStatus);
                  const revSupported = ag.capabilities?.revision !== false;
                  return (
                    <div
                      key={ag.id}
                      className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100 truncate">
                              {ag.name}
                            </h3>
                            <span className="text-[11px] font-mono text-zinc-400">{ag.slug}</span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                            <span className={`font-medium ${conn.tone}`}>Koneksi: {conn.label}</span>
                            <span className="text-zinc-300 dark:text-zinc-700">|</span>
                            <span className={`font-medium ${tState.cls}`}>Tugas: {tState.label}</span>
                          </div>
                        </div>

                        <button
                          type="button"
                          disabled={!ag.isEnabled || busyAgentId === ag.id}
                          onClick={() => void handleTogglePause(ag)}
                          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors disabled:opacity-50 ${
                            ag.isPaused
                              ? 'bg-emerald-500 hover:bg-emerald-400 text-zinc-950 border-emerald-500'
                              : 'bg-white dark:bg-zinc-950 text-zinc-700 dark:text-zinc-200 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                          }`}
                        >
                          {ag.isPaused ? (
                            <>
                              <Play className="w-3.5 h-3.5" /> Lanjutkan Agen
                            </>
                          ) : (
                            <>
                              <Pause className="w-3.5 h-3.5" /> Jeda Agen
                            </>
                          )}
                        </button>
                      </div>

                      {ag.isPaused && (
                        <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-300">
                          Agen sedang dijeda{ag.pausedAt ? ` sejak ${formatDateId(ag.pausedAt, timezone)}` : ''}.
                          {ag.pauseReason ? ` Alasan: ${ag.pauseReason}` : ''}
                        </div>
                      )}

                      {/* Active Task Panel */}
                      {ag.activeTask ? (
                        <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                              Tugas Aktif #{ag.activeTask.id.slice(0, 8)} ({ag.activeTask.taskType})
                            </span>
                            <span className="font-mono font-semibold tabular-nums text-blue-600 dark:text-blue-400">
                              {ag.activeTask.progressPct}%
                            </span>
                          </div>
                          <div className="w-full h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                            <div
                              className="h-full bg-yellow-400 transition-all"
                              style={{ width: `${Math.max(4, Math.min(100, ag.activeTask.progressPct))}%` }}
                            />
                          </div>
                          <p className="text-xs text-zinc-600 dark:text-zinc-400 line-clamp-2">
                            {ag.activeTask.progressMessage || ag.activeTask.instruction}
                          </p>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                            <span className="inline-flex items-center gap-1">
                              <Clock className="w-3 h-3" /> Berjalan: {formatSeconds(ag.activeTask.elapsedSeconds)}
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <Timer className="w-3 h-3" /> Sisa Lease:{' '}
                              {ag.activeTask.leaseRemainingSeconds !== null
                                ? formatSeconds(ag.activeTask.leaseRemainingSeconds)
                                : '-'}
                            </span>
                            {ag.activeTask.claimedBy && <span>Worker: {ag.activeTask.claimedBy}</span>}
                          </div>
                        </div>
                      ) : (
                        <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200/70 dark:border-zinc-800/70 text-xs text-zinc-500 dark:text-zinc-400 flex items-center justify-between">
                          <span>Tidak ada tugas yang sedang dikerjakan saat ini.</span>
                          <span className="tabular-nums">Antrean: {ag.queueDepth}</span>
                        </div>
                      )}

                      {/* Honest Metrics Grid */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-1 border-t border-zinc-100 dark:border-zinc-800 text-xs">
                        <div>
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">Heartbeat Terakhir</div>
                          <div className="font-medium text-zinc-800 dark:text-zinc-200 mt-0.5 tabular-nums">
                            {ag.lastHeartbeatAt ? formatDateId(ag.lastHeartbeatAt, timezone) : 'Belum pernah'}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">Selesai / Gagal</div>
                          <div className="font-medium text-zinc-800 dark:text-zinc-200 mt-0.5 tabular-nums">
                            <span className="text-emerald-600 dark:text-emerald-400">{ag.stats.completedTasks}</span>
                            {' / '}
                            <span className="text-red-600 dark:text-red-400">{ag.stats.failedTasks}</span>
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">API Requests (24j)</div>
                          <div className="font-medium text-zinc-800 dark:text-zinc-200 mt-0.5 tabular-nums">
                            {ag.stats.apiRequests24h.toLocaleString('id-ID')}
                          </div>
                        </div>
                        <div>
                          <div className="text-[11px] text-zinc-500 dark:text-zinc-400">Penggunaan Token AI</div>
                          <div className="font-medium text-zinc-800 dark:text-zinc-200 mt-0.5 tabular-nums">
                            {ag.stats.hasReportedTokenUsage && ag.stats.reportedTokensTotal !== null ? (
                              <span>
                                {ag.stats.reportedTokensTotal.toLocaleString('id-ID')} token
                                {ag.stats.reportedModelName ? ` (${ag.stats.reportedModelName})` : ''}
                              </span>
                            ) : (
                              <span className="text-zinc-400 font-normal">Belum dilaporkan oleh worker</span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500 dark:text-zinc-400 pt-1 border-t border-zinc-100 dark:border-zinc-800">
                        <span>
                          Kapabilitas revisi: <strong className="text-zinc-700 dark:text-zinc-200">{revSupported ? 'Didukung' : 'Nonaktif'}</strong>
                        </span>
                        <span className="tabular-nums">Kedalaman antrean: {ag.queueDepth}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Live Task Queue & Error Diagnostics */}
          <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 overflow-hidden">
            <div className="p-4 border-b border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 flex items-center gap-2">
                  <Activity className="w-4 h-4 text-yellow-500" />
                  Antrean Tugas & Diagnostik Error
                </h2>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5">
                  Klik baris tugas untuk melihat instruksi lengkap, informasi lease, metrik worker, dan detail error.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={agentFilter}
                  onChange={(e) => setAgentFilter(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-zinc-800 dark:text-zinc-200"
                >
                  <option value="all">Semua Agen</option>
                  {snapshot.agents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
                <select
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg text-xs bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-zinc-800 dark:text-zinc-200"
                >
                  <option value="all">Semua Status</option>
                  <option value="pending">Antre</option>
                  <option value="claimed">Diklaim</option>
                  <option value="processing">Diproses</option>
                  <option value="waiting_for_approval">Tunggu Persetujuan</option>
                  <option value="completed">Selesai</option>
                  <option value="failed">Gagal</option>
                  <option value="cancelled">Dibatalkan</option>
                </select>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-[11px] text-zinc-500 dark:text-zinc-400">
                    <th className="py-2.5 px-4 font-semibold">Tugas / Instruksi</th>
                    <th className="py-2.5 px-3 font-semibold">Agen</th>
                    <th className="py-2.5 px-3 font-semibold">Status</th>
                    <th className="py-2.5 px-3 font-semibold">Progres</th>
                    <th className="py-2.5 px-3 font-semibold">Durasi</th>
                    <th className="py-2.5 px-3 font-semibold">Percobaan</th>
                    <th className="py-2.5 px-4 font-semibold text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
                  {filteredTasks.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-8 text-center text-zinc-500">
                        Tidak ada tugas yang cocok dengan filter saat ini.
                      </td>
                    </tr>
                  ) : (
                    filteredTasks.map((t) => {
                      const sm = rawTaskStatusMeta(t.status);
                      return (
                        <tr
                          key={t.id}
                          onClick={() => setSelectedTask(t)}
                          className="hover:bg-zinc-50 dark:hover:bg-zinc-800/40 cursor-pointer"
                        >
                          <td className="py-3 px-4 max-w-md">
                            <div className="font-medium text-zinc-900 dark:text-zinc-100 truncate">
                              {t.instruction}
                            </div>
                            <div className="text-[11px] text-zinc-500 dark:text-zinc-400 mt-0.5 flex items-center gap-2">
                              <span className="font-mono">#{t.id.slice(0, 8)}</span>
                              <span>· {t.taskType}</span>
                              <span>· {t.source}</span>
                            </div>
                            {t.errorMessage && (
                              <div className="mt-1 text-[11px] text-red-600 dark:text-red-400 flex items-center gap-1 truncate">
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                <span className="truncate">{t.errorMessage}</span>
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-3 font-medium text-zinc-700 dark:text-zinc-200 whitespace-nowrap">
                            {t.agentName}
                          </td>
                          <td className={`py-3 px-3 font-semibold whitespace-nowrap ${sm.cls}`}>
                            {sm.label}
                          </td>
                          <td className="py-3 px-3 tabular-nums whitespace-nowrap text-zinc-700 dark:text-zinc-300">
                            {t.progressPct}%
                          </td>
                          <td className="py-3 px-3 tabular-nums whitespace-nowrap text-zinc-600 dark:text-zinc-400">
                            {formatSeconds(t.elapsedSeconds)}
                          </td>
                          <td className="py-3 px-3 tabular-nums whitespace-nowrap text-zinc-600 dark:text-zinc-400">
                            {t.attemptCount}/{t.maxAttempts}
                          </td>
                          <td
                            className="py-3 px-4 text-right whitespace-nowrap"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="inline-flex items-center gap-1.5">
                              {(t.status === 'failed' || t.status === 'cancelled') && (
                                <button
                                  type="button"
                                  disabled={busyTaskId === t.id}
                                  onClick={() => void handleTaskAction(t, 'retry')}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-zinc-200 dark:border-zinc-700 text-[11px] font-medium hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                >
                                  <RotateCcw className="w-3 h-3" /> Ulangi
                                </button>
                              )}
                              {['pending', 'claimed', 'processing', 'waiting_for_input', 'waiting_for_approval'].includes(
                                t.status
                              ) && (
                                <button
                                  type="button"
                                  disabled={busyTaskId === t.id}
                                  onClick={() => void handleTaskAction(t, 'cancel')}
                                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 text-[11px] font-medium hover:bg-red-50 dark:hover:bg-red-950/40"
                                >
                                  <XCircle className="w-3 h-3" /> Batalkan
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : null}

      {/* Task Detail Drawer */}
      {selectedTask && (
        <div
          className="fixed inset-0 z-50 bg-black/60 flex justify-end"
          onClick={() => setSelectedTask(null)}
        >
          <div
            className="w-full max-w-lg bg-white dark:bg-zinc-900 h-full overflow-y-auto border-l border-zinc-200 dark:border-zinc-800 p-5 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-zinc-200 dark:border-zinc-800 pb-3">
              <div>
                <div className="text-[11px] font-mono text-zinc-400">Tugas #{selectedTask.id}</div>
                <h3 className="text-sm font-bold text-zinc-900 dark:text-zinc-100 mt-0.5">
                  {selectedTask.agentName} · {selectedTask.taskType}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedTask(null)}
                className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Instruksi</div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap">
                {selectedTask.instruction}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <div className="text-[11px] text-zinc-500">Status & Progres</div>
                <div className="font-semibold text-zinc-900 dark:text-zinc-100 mt-0.5">
                  {rawTaskStatusMeta(selectedTask.status).label} ({selectedTask.progressPct}%)
                </div>
              </div>
              <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                <div className="text-[11px] text-zinc-500">Worker & Lease</div>
                <div className="font-semibold text-zinc-900 dark:text-zinc-100 mt-0.5 truncate">
                  {selectedTask.claimedBy || '-'}
                </div>
                <div className="text-[11px] text-zinc-500 mt-0.5">
                  Berakhir: {selectedTask.leaseExpiresAt ? formatDateId(selectedTask.leaseExpiresAt, timezone) : '-'}
                </div>
              </div>
            </div>

            {selectedTask.errorMessage && (
              <div className="p-3.5 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 space-y-1">
                <div className="text-xs font-semibold text-red-700 dark:text-red-300 flex items-center gap-1.5">
                  <ShieldAlert className="w-4 h-4" /> Diagnostik Error ({selectedTask.errorCode || 'ERROR'})
                </div>
                <div className="text-xs text-red-700 dark:text-red-300 whitespace-pre-wrap">
                  {selectedTask.errorMessage}
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">
                Metrik Penggunaan Worker (Dilaporkan Opsional)
              </div>
              {selectedTask.usageMetrics && Object.keys(selectedTask.usageMetrics).length > 0 ? (
                <pre className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-[11px] font-mono text-zinc-700 dark:text-zinc-300 overflow-x-auto">
                  {JSON.stringify(selectedTask.usageMetrics, null, 2)}
                </pre>
              ) : (
                <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-500">
                  Belum dilaporkan oleh worker.
                </div>
              )}
            </div>

            <div className="flex items-center justify-between pt-3 border-t border-zinc-200 dark:border-zinc-800 text-[11px] text-zinc-500">
              <span>Dibuat: {formatDateId(selectedTask.createdAt, timezone)}</span>
              {selectedTask.completedAt && (
                <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 className="w-3.5 h-3.5" /> {formatDateId(selectedTask.completedAt, timezone)}
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
