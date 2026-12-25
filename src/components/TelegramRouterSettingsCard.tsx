import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  FlaskConical,
  KeyRound,
  Loader2,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Webhook,
} from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import { useIdleVisibility } from '../hooks/useIdleVisibility';
import type { AgentTaskCounts, AiAgentSummary, TelegramRouterConfig } from '../types';

interface DryRunSimulationResult {
  ok: boolean;
  dryRun?: boolean;
  unauthorized?: boolean;
  reason?: string;
  dryRunResult?: {
    dryRun: true;
    routerEnabled: boolean;
    webhookRegistered: boolean;
    authorized: boolean;
    updateType: string;
    action: string;
    resolvedAgentId: string | null;
    resolvedAgentName: string | null;
    resolutionSource: string;
    taskType: string | null;
    hasActiveSession: boolean;
    wouldCreateTask: boolean;
    wouldResumeWaitingTask: boolean;
    wouldMutateState: false;
    wouldSendTelegram: false;
    previewText: string;
    reason?: string;
  };
}

interface WorkerTestDiagnostics {
  taskId: string;
  agentId: string;
  agentName: string | null;
  taskType: string;
  source: string;
  status: string;
  workerId: string | null;
  leaseStatus: 'active' | 'expired' | 'unclaimed' | 'released';
  leaseVersion: number;
  leaseExpiresAt: string | null;
  hasLeaseToken: boolean;
  claimedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  progressPct: number;
  progressMessage: string | null;
  resultText: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  telegramIsolated: boolean;
  createdAt: string;
  updatedAt: string;
}

const TERMINAL_TEST_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function formatLeaseStatusLabel(status: WorkerTestDiagnostics['leaseStatus']): string {
  switch (status) {
    case 'active':
      return 'Aktif';
    case 'expired':
      return 'Kedaluwarsa';
    case 'released':
      return 'Selesai / Dilepas';
    default:
      return 'Belum Diklaim';
  }
}

function formatResolutionSourceLabel(source: string): string {
  switch (source) {
    case 'override':
      return 'Pilihan Panel Uji';
    case 'reply_to_message':
      return 'Balasan Pesan Agen';
    case 'legacy_command':
      return 'Perintah Legacy';
    case 'chat_state_active_agent':
      return 'Agen Aktif Chat';
    case 'workspace_default_agent':
      return 'Agen Default Workspace';
    case 'deterministic_command':
      return 'Perintah Deterministik (0 Token AI)';
    case 'callback_target':
      return 'Tombol Inline';
    default:
      return 'Belum Dipilih';
  }
}

export function TelegramRouterSettingsCard({ timezone }: { timezone: string }) {
  const [config, setConfig] = useState<TelegramRouterConfig | null>(null);
  const [taskCounts, setTaskCounts] = useState<AgentTaskCounts | null>(null);
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [webhookInfo, setWebhookInfo] = useState<Record<string, unknown> | null>(null);

  const [allowedChatsText, setAllowedChatsText] = useState('');
  const [allowedUsersText, setAllowedUsersText] = useState('');
  const [defaultAgentId, setDefaultAgentId] = useState('');
  const [contextLimit, setContextLimit] = useState(12);
  const [approvalTtl, setApprovalTtl] = useState(60);
  const [taskLease, setTaskLease] = useState(300);
  const [maxAttempts, setMaxAttempts] = useState(3);
  const [webhookUrl, setWebhookUrl] = useState('');

  // Pengujian Koneksi Agen state
  const [testAgentId, setTestAgentId] = useState('');
  const [testMessage, setTestMessage] = useState(
    'Halo, ini tes koneksi worker ClipMedia. Balas singkat untuk mengonfirmasi koneksi aktif.'
  );
  const [testBusy, setTestBusy] = useState<'simulate' | 'worker' | 'poll' | 'cancel' | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [simulationResult, setSimulationResult] = useState<DryRunSimulationResult | null>(null);
  const [workerTest, setWorkerTest] = useState<WorkerTestDiagnostics | null>(null);

  const hydrateForm = (cfg: TelegramRouterConfig) => {
    setConfig(cfg);
    setAllowedChatsText(cfg.allowedChatIds.join(', '));
    setAllowedUsersText(cfg.allowedUserIds.join(', '));
    setDefaultAgentId(cfg.defaultAgentId || '');
    setContextLimit(cfg.contextMessageLimit);
    setApprovalTtl(cfg.approvalTtlMinutes);
    setTaskLease(cfg.taskLeaseSeconds);
    setMaxAttempts(cfg.maxTaskAttempts);
    setWebhookUrl(cfg.webhookUrl || cfg.recommendedWebhookUrl);
  };

  const loadRouter = async () => {
    setLoading(true);
    setError(null);
    try {
      const [routerRes, agentsRes] = await Promise.all([
        apiRequest<{ config: TelegramRouterConfig; taskCounts: AgentTaskCounts }>('/api/telegram/router'),
        apiRequest<{ agents: AiAgentSummary[] }>('/api/agents'),
      ]);
      hydrateForm(routerRes.config);
      setTaskCounts(routerRes.taskCounts);
      const activeAgents = agentsRes.agents.filter((a) => !a.archived_at && a.is_enabled);
      setAgents(activeAgents);
      setTestAgentId((prev) => {
        if (prev && activeAgents.some((a) => a.id === prev)) return prev;
        return routerRes.config.defaultAgentId || activeAgents[0]?.id || '';
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat konfigurasi Telegram Router.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadRouter();
  }, []);

  const isWorkerTestActive = Boolean(workerTest && !TERMINAL_TEST_STATUSES.has(workerTest.status));
  const { shouldPoll: shouldPollWorkerTest } = useIdleVisibility({ enabled: isWorkerTestActive });

  // Poll active isolated worker test every 10 seconds until terminal status (pauses when hidden or idle >5m)
  useEffect(() => {
    if (!workerTest || TERMINAL_TEST_STATUSES.has(workerTest.status) || !shouldPollWorkerTest) return;
    let active = true;
    const timer = window.setInterval(async () => {
      try {
        const res = await apiRequest<{ diagnostics: WorkerTestDiagnostics }>(
          `/api/telegram/router/worker-test/${workerTest.taskId}`
        );
        if (active) {
          setWorkerTest(res.diagnostics);
        }
      } catch {
        // Keep last state on transient polling error
      }
    }, 10000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [workerTest?.taskId, workerTest?.status, shouldPollWorkerTest]);

  const parseIdList = (raw: string): string[] =>
    Array.from(
      new Set(
        raw
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      )
    );

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ config: TelegramRouterConfig }>('/api/telegram/router', {
        method: 'PUT',
        body: JSON.stringify({
          allowedChatIds: parseIdList(allowedChatsText),
          allowedUserIds: parseIdList(allowedUsersText),
          defaultAgentId: defaultAgentId || null,
          contextMessageLimit: Number(contextLimit),
          approvalTtlMinutes: Number(approvalTtl),
          taskLeaseSeconds: Number(taskLease),
          maxTaskAttempts: Number(maxAttempts),
          webhookUrl: webhookUrl.trim() || null,
        }),
      });
      hydrateForm(res.config);
      setNotice('Pengaturan Telegram Multi-Agent Router berhasil disimpan (status webhook tidak diubah).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan pengaturan router.');
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateSecret = async () => {
    setBusyAction('secret');
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ webhookSecretMasked: string; config: TelegramRouterConfig }>(
        '/api/telegram/router/generate-secret',
        { method: 'POST' }
      );
      hydrateForm(res.config);
      setNotice(
        `Webhook secret token baru berhasil dibuat (${res.webhookSecretMasked}). Aktifkan ulang webhook jika sudah terdaftar.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat webhook secret.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCheckWebhookInfo = async () => {
    setBusyAction('info');
    setError(null);
    try {
      const res = await apiRequest<{ info: Record<string, unknown> }>('/api/telegram/router/webhook-info');
      setWebhookInfo(res.info);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memeriksa status webhook Telegram.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleActivateWebhook = async () => {
    const confirmed = window.confirm(
      'KONFIRMASI MIGRASI TELEGRAM:\n\n' +
        '1. Pastikan polling getUpdates pada agen Muse eksisting SUDAH DIJEDA terlebih dahulu.\n' +
        '2. Pastikan kedua agen Muse sudah siap mengambil tugas dari ClipMedia (/api/v1/tasks/claim).\n' +
        '3. Webhook akan didaftarkan dengan drop_pending_updates=false agar pesan tertunda tidak hilang.\n\n' +
        'Lanjutkan aktivasi ClipMedia Telegram Multi-Agent Router?'
    );
    if (!confirmed) return;
    setBusyAction('activate');
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ webhookUrl: string; config: TelegramRouterConfig }>(
        '/api/telegram/router/activate-webhook',
        { method: 'POST' }
      );
      hydrateForm(res.config);
      setNotice(`Telegram Multi-Agent Router AKTIF. Webhook terdaftar di ${res.webhookUrl}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengaktifkan webhook router.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeactivateRollback = async () => {
    const confirmed = window.confirm(
      'ROLLBACK TELEGRAM ROUTER:\n\n' +
        'Webhook ClipMedia akan dinonaktifkan dengan drop_pending_updates=false sehingga pesan tertunda tetap aman dan polling Muse eksisting dapat diaktifkan kembali.\n\n' +
        'Lanjutkan rollback?'
    );
    if (!confirmed) return;
    setBusyAction('deactivate');
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ config: TelegramRouterConfig }>(
        '/api/telegram/router/deactivate-webhook',
        { method: 'POST', body: JSON.stringify({ deleteRemoteWebhook: true }) }
      );
      hydrateForm(res.config);
      setWebhookInfo(null);
      setNotice('Telegram Router dinonaktifkan dan webhook dihapus aman (drop_pending_updates=false).');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menonaktifkan webhook router.');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSimulateRouting = async () => {
    if (!testMessage.trim()) {
      setTestError('Masukkan pesan uji terlebih dahulu.');
      return;
    }
    setTestBusy('simulate');
    setTestError(null);
    try {
      const res = await apiRequest<DryRunSimulationResult>('/api/telegram/router/simulate-update', {
        method: 'POST',
        body: JSON.stringify({
          dryRun: true,
          allowWhenDisabled: true,
          agentId: testAgentId || undefined,
          text: testMessage.trim(),
        }),
      });
      setSimulationResult(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Gagal menjalankan simulasi routing.');
    } finally {
      setTestBusy(null);
    }
  };

  const handleStartWorkerTest = async () => {
    if (!testAgentId) {
      setTestError('Pilih AI Agent aktif terlebih dahulu untuk menjalankan Uji Worker.');
      return;
    }
    setTestBusy('worker');
    setTestError(null);
    try {
      const res = await apiRequest<{ diagnostics: WorkerTestDiagnostics }>(
        '/api/telegram/router/worker-test',
        {
          method: 'POST',
          body: JSON.stringify({
            agentId: testAgentId,
            message: testMessage.trim() || undefined,
          }),
        }
      );
      setWorkerTest(res.diagnostics);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Gagal membuat tugas uji worker.');
    } finally {
      setTestBusy(null);
    }
  };

  const handleRefreshWorkerTest = async () => {
    if (!workerTest) return;
    setTestBusy('poll');
    setTestError(null);
    try {
      const res = await apiRequest<{ diagnostics: WorkerTestDiagnostics }>(
        `/api/telegram/router/worker-test/${workerTest.taskId}`
      );
      setWorkerTest(res.diagnostics);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Gagal memperbarui status uji worker.');
    } finally {
      setTestBusy(null);
    }
  };

  const handleCancelWorkerTest = async () => {
    if (!workerTest) return;
    setTestBusy('cancel');
    setTestError(null);
    try {
      const res = await apiRequest<{ diagnostics: WorkerTestDiagnostics }>(
        `/api/telegram/router/worker-test/${workerTest.taskId}/cancel`,
        { method: 'POST' }
      );
      setWorkerTest(res.diagnostics);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : 'Gagal membatalkan tugas uji worker.');
    } finally {
      setTestBusy(null);
    }
  };

  const handleCopyUrl = async () => {
    if (!webhookUrl) return;
    try {
      await navigator.clipboard.writeText(webhookUrl);
      setCopiedUrl(true);
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // ignore
    }
  };

  if (loading) {
    return (
      <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center gap-2 text-xs text-zinc-500">
        <Loader2 className="w-4 h-4 animate-spin" />
        <span>Memuat pengaturan Telegram Multi-Agent Router...</span>
      </div>
    );
  }

  return (
    <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Bot className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
            <h3 className="text-sm font-bold">Telegram Multi-Agent Router (Phase 3)</h3>
            {config?.isEnabled ? (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded-full bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                <CheckCircle2 className="w-3 h-3" />
                <span>Aktif · Webhook Terdaftar</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-700">
                <ShieldCheck className="w-3 h-3" />
                <span>Nonaktif Default (Aman)</span>
              </span>
            )}
          </div>
          <p className="text-xs text-zinc-500">
            Satu bot Telegram untuk melayani seluruh AI Agent (Muse Clipping, Muse 3D Studio, dan agen masa depan) dengan menu interaktif, chat bahasa alami, sesi terisolasi, dan antrean tugas persisten.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadRouter()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 self-start"
        >
          <RefreshCw className="w-3.5 h-3.5" />
          <span>Segarkan</span>
        </button>
      </div>

      {/* Safety Notice */}
      <div className="p-3 rounded-lg bg-amber-50 dark:bg-yellow-950/20 border border-amber-200 dark:border-yellow-900/60 text-xs text-amber-900 dark:text-yellow-200 flex items-start gap-2.5">
        <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-yellow-400" />
        <div className="space-y-1">
          <p className="font-semibold">Migrasi Terkendali (Webhook vs Polling Muse)</p>
          <p className="text-[11px] leading-relaxed">
            Telegram melarang <span className="font-mono">setWebhook</span> dan <span className="font-mono">getUpdates</span> berjalan bersamaan pada bot yang sama. Router ini sengaja <strong>nonaktif secara default</strong> agar polling Muse Clipping dan notifikasi keluar ClipMedia tetap berjalan tanpa gangguan. Jeda polling Muse terlebih dahulu sebelum menekan tombol <strong>Aktifkan Webhook Router</strong>.
          </p>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}

      {/* Task Queue Quick Counters */}
      {taskCounts && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
          {[
            { label: 'Menunggu', value: taskCounts.pending },
            { label: 'Diproses', value: taskCounts.processing },
            { label: 'Tunggu Input/Izin', value: taskCounts.waiting },
            { label: 'Selesai', value: taskCounts.completed },
            { label: 'Gagal', value: taskCounts.failed },
          ].map((c) => (
            <div
              key={c.label}
              className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
            >
              <p className="text-[11px] text-zinc-500">{c.label}</p>
              <p className="text-base font-bold font-mono-tabular">{c.value}</p>
            </div>
          ))}
        </div>
      )}

      <form onSubmit={handleSave} className="space-y-3.5">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium mb-1">URL Webhook Telegram (HTTPS)</label>
            <div className="flex gap-1.5">
              <input
                type="url"
                value={webhookUrl}
                onChange={(e) => setWebhookUrl(e.target.value)}
                className="flex-1 px-3 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
              <button
                type="button"
                onClick={() => void handleCopyUrl()}
                className="px-2.5 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                title="Salin URL Webhook"
              >
                {copiedUrl ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-medium mb-1">Webhook Secret Token</label>
            <div className="flex items-center gap-2">
              <div className="flex-1 px-3 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-zinc-600 dark:text-zinc-400">
                {config?.hasWebhookSecret
                  ? `Tersimpan terenkripsi (${config.webhookSecretMasked})`
                  : 'Belum dibuat (otomatis dibuat saat aktivasi)'}
              </div>
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleGenerateSecret()}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>{busyAction === 'secret' ? 'Membuat...' : 'Generate'}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs font-medium mb-1">
              Allowlist Chat ID Telegram (pisahkan koma)
            </label>
            <input
              type="text"
              value={allowedChatsText}
              onChange={(e) => setAllowedChatsText(e.target.value)}
              placeholder={
                config?.defaultNotificationChatId
                  ? `Kosongkan = hanya Chat ID notifikasi (${config.defaultNotificationChatId})`
                  : 'Contoh: 123456789'
              }
              className="w-full px-3 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">
              Allowlist User ID Telegram (pisahkan koma)
            </label>
            <input
              type="text"
              value={allowedUsersText}
              onChange={(e) => setAllowedUsersText(e.target.value)}
              placeholder="Contoh: 123456789 (opsional untuk pembatasan user spesifik)"
              className="w-full px-3 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="col-span-2 lg:col-span-1">
            <label className="block text-xs font-medium mb-1">Agen Default</label>
            <select
              value={defaultAgentId}
              onChange={(e) => setDefaultAgentId(e.target.value)}
              className="w-full px-2.5 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            >
              <option value="">Tanya User Dulu</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">Batas Konteks (pesan)</label>
            <input
              type="number"
              min={2}
              max={50}
              value={contextLimit}
              onChange={(e) => setContextLimit(Number(e.target.value))}
              className="w-full px-2.5 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">TTL Approval (menit)</label>
            <input
              type="number"
              min={5}
              max={1440}
              value={approvalTtl}
              onChange={(e) => setApprovalTtl(Number(e.target.value))}
              className="w-full px-2.5 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">Lease Tugas (detik)</label>
            <input
              type="number"
              min={30}
              max={3600}
              value={taskLease}
              onChange={(e) => setTaskLease(Number(e.target.value))}
              className="w-full px-2.5 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">Maks Percobaan</label>
            <input
              type="number"
              min={1}
              max={10}
              value={maxAttempts}
              onChange={(e) => setMaxAttempts(Number(e.target.value))}
              className="w-full px-2.5 py-2 text-xs font-mono-tabular rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={saving}
              className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90 disabled:opacity-50"
            >
              {saving ? 'Menyimpan...' : 'Simpan Pengaturan Router'}
            </button>
            <button
              type="button"
              disabled={busyAction !== null || !config?.botConfigured}
              onClick={() => void handleCheckWebhookInfo()}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
            >
              <Webhook className="w-3.5 h-3.5" />
              <span>{busyAction === 'info' ? 'Memeriksa...' : 'Cek Status Webhook'}</span>
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!config?.isEnabled ? (
              <button
                type="button"
                disabled={busyAction !== null || !config?.botConfigured}
                onClick={() => void handleActivateWebhook()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
              >
                <Power className="w-3.5 h-3.5" />
                <span>{busyAction === 'activate' ? 'Mengaktifkan...' : 'Aktifkan Webhook Router'}</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleDeactivateRollback()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{busyAction === 'deactivate' ? 'Rollback...' : 'Nonaktifkan & Rollback (Aman)'}</span>
              </button>
            )}
          </div>
        </div>
      </form>

      {config?.lastUpdateAt && (
        <p className="text-[11px] text-zinc-500">
          Update Telegram terakhir diterima: {formatDateId(config.lastUpdateAt, timezone)} (update_id: {config.lastUpdateId})
        </p>
      )}

      {webhookInfo && (
        <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-[11px] font-mono-tabular space-y-1">
          <p className="font-sans font-semibold text-xs">Status Live Telegram getWebhookInfo:</p>
          <p>URL Terdaftar: {String(webhookInfo.url || '(kosong — mode getUpdates polling)')}</p>
          <p>Pending Updates: {String(webhookInfo.pending_update_count ?? 0)}</p>
          {Boolean(webhookInfo.last_error_message) && (
            <p className="text-red-500">Error Terakhir: {String(webhookInfo.last_error_message)}</p>
          )}
        </div>
      )}

      {/* Panel Pengujian Koneksi Agen (Aman Sebelum Cutover) */}
      <div className="pt-4 border-t border-zinc-200 dark:border-zinc-800 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <FlaskConical className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
              <h4 className="text-xs font-bold">Pengujian Koneksi Agen</h4>
              <span className="text-[11px] text-zinc-500">
                (Bisa dijalankan saat webhook belum aktif)
              </span>
            </div>
            <p className="text-[11px] text-zinc-500">
              Gunakan <strong>Simulasi Routing</strong> untuk menguji aturan routing tanpa mengubah database atau mengirim Telegram, atau <strong>Uji Worker</strong> untuk memastikan worker Muse benar-benar mengklaim dan menyelesaikan tugas terisolasi.
            </p>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-2.5">
          <div className="lg:col-span-4">
            <label className="block text-[11px] font-medium mb-1 text-zinc-600 dark:text-zinc-400">
              AI Agent Target
            </label>
            <select
              value={testAgentId}
              onChange={(e) => setTestAgentId(e.target.value)}
              className="w-full px-2.5 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            >
              {agents.length === 0 ? (
                <option value="">Tidak ada agen aktif</option>
              ) : (
                agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))
              )}
            </select>
          </div>

          <div className="lg:col-span-8">
            <label className="block text-[11px] font-medium mb-1 text-zinc-600 dark:text-zinc-400">
              Pesan Uji (Simulasi / Uji Worker)
            </label>
            <input
              type="text"
              value={testMessage}
              onChange={(e) => setTestMessage(e.target.value)}
              placeholder="Contoh: /status atau Halo, konfirmasi koneksi worker"
              className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={testBusy !== null || !testMessage.trim()}
            onClick={() => void handleSimulateRouting()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
          >
            {testBusy === 'simulate' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <FlaskConical className="w-3.5 h-3.5" />
            )}
            <span>Simulasi Routing (Dry Run)</span>
          </button>

          <button
            type="button"
            disabled={testBusy !== null || !testAgentId}
            onClick={() => void handleStartWorkerTest()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 hover:opacity-90 disabled:opacity-50"
          >
            {testBusy === 'worker' ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            <span>Uji Worker (Terisolasi)</span>
          </button>
        </div>

        {testError && (
          <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
            {testError}
          </div>
        )}

        {simulationResult?.dryRunResult && (
          <div className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-semibold">Hasil Simulasi Routing (Dry Run)</p>
              <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                Tanpa kirim Telegram · Tanpa ubah sesi · Tanpa buat tugas
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
              <div>
                <p className="text-zinc-500">Otorisasi</p>
                <p className="font-semibold">
                  {simulationResult.dryRunResult.authorized ? 'Diizinkan' : 'Ditolak'}
                </p>
              </div>
              <div>
                <p className="text-zinc-500">Agen Tujuan</p>
                <p className="font-semibold">
                  {simulationResult.dryRunResult.resolvedAgentName || 'Belum dipilih'}
                </p>
              </div>
              <div>
                <p className="text-zinc-500">Sumber Resolusi</p>
                <p className="font-semibold">
                  {formatResolutionSourceLabel(simulationResult.dryRunResult.resolutionSource)}
                </p>
              </div>
              <div>
                <p className="text-zinc-500">Aksi / Jenis Tugas</p>
                <p className="font-mono-tabular font-semibold">
                  {simulationResult.dryRunResult.action}
                  {simulationResult.dryRunResult.taskType
                    ? ` (${simulationResult.dryRunResult.taskType})`
                    : ''}
                </p>
              </div>
            </div>
            <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
              {simulationResult.dryRunResult.previewText}
            </p>
          </div>
        )}

        {workerTest && (
          <div className="p-3.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <p className="font-semibold">
                  Status Uji Worker — {workerTest.agentName || workerTest.agentId.slice(0, 8)}
                </p>
                <p className="text-[11px] text-zinc-500 font-mono-tabular">
                  Task ID: {workerTest.taskId} · Tipe: {workerTest.taskType} · Terisolasi (tanpa Telegram)
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={testBusy !== null}
                  onClick={() => void handleRefreshWorkerTest()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${testBusy === 'poll' ? 'animate-spin' : ''}`} />
                  <span>Segarkan</span>
                </button>
                {!TERMINAL_TEST_STATUSES.has(workerTest.status) && (
                  <button
                    type="button"
                    disabled={testBusy !== null}
                    onClick={() => void handleCancelWorkerTest()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50"
                  >
                    <Square className="w-3 h-3" />
                    <span>Batalkan</span>
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 text-[11px]">
              <div className="p-2 rounded-md bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <p className="text-zinc-500">Status Tugas</p>
                <p className="font-mono-tabular font-semibold uppercase mt-0.5">{workerTest.status}</p>
              </div>
              <div className="p-2 rounded-md bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <p className="text-zinc-500">Worker ID</p>
                <p className="font-mono-tabular font-semibold mt-0.5 truncate" title={workerTest.workerId || '-'}>
                  {workerTest.workerId || 'Menunggu polling...'}
                </p>
              </div>
              <div className="p-2 rounded-md bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <p className="text-zinc-500">Status Lease</p>
                <p className="font-semibold mt-0.5">
                  {formatLeaseStatusLabel(workerTest.leaseStatus)} (v{workerTest.leaseVersion})
                </p>
              </div>
              <div className="p-2 rounded-md bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <p className="text-zinc-500">Waktu Claim</p>
                <p className="font-mono-tabular mt-0.5">
                  {workerTest.claimedAt ? formatDateId(workerTest.claimedAt, timezone) : '-'}
                </p>
              </div>
              <div className="p-2 rounded-md bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
                <p className="text-zinc-500">Waktu Completion</p>
                <p className="font-mono-tabular mt-0.5">
                  {workerTest.completedAt ? formatDateId(workerTest.completedAt, timezone) : '-'}
                </p>
              </div>
            </div>

            {workerTest.progressMessage && !workerTest.resultText && !workerTest.errorMessage && (
              <div className="p-2.5 rounded-md bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-[11px]">
                <p className="text-zinc-500 font-medium">Progres ({workerTest.progressPct}%)</p>
                <p className="mt-0.5">{workerTest.progressMessage}</p>
              </div>
            )}

            {workerTest.resultText && (
              <div className="p-2.5 rounded-md bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-[11px] text-emerald-900 dark:text-emerald-200">
                <p className="font-semibold mb-0.5">Hasil Respons Worker (Result Text):</p>
                <p className="whitespace-pre-wrap break-words">{workerTest.resultText}</p>
              </div>
            )}

            {workerTest.errorMessage && (
              <div className="p-2.5 rounded-md bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-[11px] text-red-700 dark:text-red-300">
                <p className="font-semibold mb-0.5">
                  Pesan Error{workerTest.errorCode ? ` (${workerTest.errorCode})` : ''}:
                </p>
                <p className="whitespace-pre-wrap break-words">{workerTest.errorMessage}</p>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

