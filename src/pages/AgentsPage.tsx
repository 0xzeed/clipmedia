import { useEffect, useState } from 'react';
import {
  Activity,
  Archive,
  Bot,
  Check,
  CheckCircle2,
  Clapperboard,
  Clock,
  Copy,
  Cpu,
  Database,
  Edit3,
  ExternalLink,
  Film,
  FolderOpen,
  KeyRound,
  Link2,
  ListTodo,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  Plus,
  Power,
  RefreshCw,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Wand2,
  X,
  XCircle,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateId } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from '../components/PlatformIcons';
import { LegacyAgentMigrationPanel } from '../components/LegacyAgentMigrationPanel';
import type {
  AccountGroup,
  AgentConnectionStatus,
  AgentTaskCounts,
  AgentTaskItem,
  AiAgentDetailResponse,
  AiAgentSummary,
  AiAgentType,
  PageId,
  SocialAccount,
  TelegramConversationSessionItem,
  UnassignedApiKeySummary,
} from '../types';

const ALL_SCOPES: Array<{ id: string; label: string; desc: string }> = [
  { id: 'accounts:read', label: 'accounts:read', desc: 'Baca akun & Account Group yang diizinkan' },
  { id: 'media:write', label: 'media:write', desc: 'Upload video & kelola media milik agent' },
  { id: 'publish:write', label: 'publish:write', desc: 'Publikasi, jadwal, retry & batal job' },
  { id: 'jobs:read', label: 'jobs:read', desc: 'Pantau status antrean & konten agent' },
  { id: 'history:read', label: 'history:read', desc: 'Baca riwayat publikasi agent' },
];

const AGENT_TYPES: Array<{ value: AiAgentType; label: string }> = [
  { value: 'muse_ai', label: 'Muse AI' },
  { value: 'custom_agent', label: 'Custom Agent' },
  { value: 'external_automation', label: 'External Automation' },
];

const AVATAR_ICONS: Array<{ id: string; label: string; Icon: typeof Bot }> = [
  { id: 'bot', label: 'Bot', Icon: Bot },
  { id: 'sparkles', label: 'Sparkles', Icon: Sparkles },
  { id: 'clapperboard', label: 'Clipping', Icon: Clapperboard },
  { id: 'film', label: '3D Studio', Icon: Film },
  { id: 'wand', label: 'Creative', Icon: Wand2 },
  { id: 'cpu', label: 'Automation', Icon: Cpu },
];

function AgentAvatar({ icon, className = 'w-5 h-5' }: { icon?: string; className?: string }) {
  const found = AVATAR_ICONS.find((a) => a.id === icon) || AVATAR_ICONS[0];
  const Icon = found.Icon;
  return <Icon className={className} />;
}

function AgentConnectionBadge({ status }: { status: AgentConnectionStatus }) {
  const map: Record<AgentConnectionStatus, { label: string; cls: string; dot: string }> = {
    active: {
      label: 'Aktif (Baru Terhubung)',
      cls: 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
      dot: 'bg-emerald-500',
    },
    idle: {
      label: 'Terhubung (Idle)',
      cls: 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800',
      dot: 'bg-sky-500',
    },
    never_connected: {
      label: 'Belum Pernah Terhubung',
      cls: 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border-zinc-200 dark:border-zinc-700',
      dot: 'bg-zinc-400',
    },
    disabled: {
      label: 'Dinonaktifkan',
      cls: 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800',
      dot: 'bg-amber-500',
    },
    archived: {
      label: 'Diarsipkan',
      cls: 'bg-zinc-100 dark:bg-zinc-900 text-zinc-500 border-zinc-200 dark:border-zinc-800',
      dot: 'bg-zinc-500',
    },
  };
  const cfg = map[status] || map.never_connected;
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-[11px] font-medium rounded-full border ${cfg.cls}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${cfg.dot}`} />
      <span>{cfg.label}</span>
    </span>
  );
}

function agentTypeLabel(t: AiAgentType): string {
  return AGENT_TYPES.find((x) => x.value === t)?.label || t;
}

export function AgentsPage({
  timezone,
  onNavigate,
}: {
  timezone: string;
  onNavigate: (page: PageId) => void;
}) {
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [unassignedKeys, setUnassignedKeys] = useState<UnassignedApiKeySummary[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Create / Edit modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AiAgentSummary | null>(null);
  const [formName, setFormName] = useState('');
  const [formSlug, setFormSlug] = useState('');
  const [formDesc, setFormDesc] = useState('');
  const [formType, setFormType] = useState<AiAgentType>('muse_ai');
  const [formIcon, setFormIcon] = useState('bot');
  const [formEnabled, setFormEnabled] = useState(true);
  const [formApproval, setFormApproval] = useState(true);
  const [formGroupIds, setFormGroupIds] = useState<string[]>([]);
  const [formAccountIds, setFormAccountIds] = useState<string[]>([]);
  const [formPermissions, setFormPermissions] = useState<string[]>(ALL_SCOPES.map((s) => s.id));
  const [formTgEmoji, setFormTgEmoji] = useState('');
  const [formTgPreset, setFormTgPreset] = useState<'auto' | 'clipping' | 'studio_3d' | 'generic'>('auto');
  const [saving, setSaving] = useState(false);

  // Selected agent detail & monitoring
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AiAgentDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailTab, setDetailTab] = useState<
    'tasks' | 'sessions' | 'activity' | 'media' | 'history' | 'scheduled' | 'failed' | 'legacy_migration' | 'guide'
  >('tasks');
  const [agentTasks, setAgentTasks] = useState<AgentTaskItem[]>([]);
  const [agentTaskCounts, setAgentTaskCounts] = useState<AgentTaskCounts | null>(null);
  const [agentSessions, setAgentSessions] = useState<TelegramConversationSessionItem[]>([]);
  const [copiedConnectorId, setCopiedConnectorId] = useState<string | null>(null);

  // Key generation / linking
  const [newKeyName, setNewKeyName] = useState('');
  const [generatingKey, setGeneratingKey] = useState(false);
  const [createdKeyOnce, setCreatedKeyOnce] = useState<{ agentName: string; key: string } | null>(null);
  const [linkKeyId, setLinkKeyId] = useState('');
  const [linkingKey, setLinkingKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedGuideAgentId, setCopiedGuideAgentId] = useState<string | null>(null);

  const loadAll = async () => {
    setLoading(true);
    setError(null);
    try {
      const [agentsRes, accRes] = await Promise.all([
        apiRequest<{
          agents: AiAgentSummary[];
          unassignedApiKeys: UnassignedApiKeySummary[];
        }>(`/api/agents?includeArchived=${includeArchived ? '1' : '0'}`),
        apiRequest<{ accounts: SocialAccount[]; groups: AccountGroup[] }>('/api/accounts'),
      ]);
      setAgents(Array.isArray(agentsRes?.agents) ? agentsRes.agents : []);
      setUnassignedKeys(Array.isArray(agentsRes?.unassignedApiKeys) ? agentsRes.unassignedApiKeys : []);
      setAccounts(Array.isArray(accRes?.accounts) ? accRes.accounts : []);
      setGroups(Array.isArray(accRes?.groups) ? accRes.groups : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat daftar AI Agents.');
    } finally {
      setLoading(false);
    }
  };

  const loadDetail = async (agentId: string) => {
    setDetailLoading(true);
    try {
      const [res, tasksRes, sessionsRes] = await Promise.all([
        apiRequest<AiAgentDetailResponse>(`/api/agents/${agentId}`),
        apiRequest<{ tasks: AgentTaskItem[]; counts: AgentTaskCounts }>(`/api/agents/${agentId}/tasks`).catch(
          () => ({ tasks: [], counts: { pending: 0, processing: 0, waiting: 0, completed: 0, failed: 0, cancelled: 0, total: 0 } })
        ),
        apiRequest<{ sessions: TelegramConversationSessionItem[] }>(`/api/agents/${agentId}/sessions`).catch(
          () => ({ sessions: [] })
        ),
      ]);
      setDetail(res);
      setAgentTasks(Array.isArray(tasksRes.tasks) ? tasksRes.tasks : []);
      setAgentTaskCounts(tasksRes.counts || null);
      setAgentSessions(Array.isArray(sessionsRes.sessions) ? sessionsRes.sessions : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat detail AI Agent.');
    } finally {
      setDetailLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, [includeArchived]);

  useEffect(() => {
    if (selectedAgentId) {
      void loadDetail(selectedAgentId);
    } else {
      setDetail(null);
      setAgentTasks([]);
      setAgentTaskCounts(null);
      setAgentSessions([]);
    }
  }, [selectedAgentId]);

  const handleTogglePauseAgent = async (ag: AiAgentSummary) => {
    setError(null);
    setNotice(null);
    try {
      if (ag.is_paused) {
        await apiRequest(`/api/agents/${ag.id}/resume`, { method: 'POST' });
        setNotice(`${ag.name} dilanjutkan kembali dan dapat mengambil tugas baru.`);
      } else {
        await apiRequest(`/api/agents/${ag.id}/pause`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Dijeda dari halaman AI Agents' }),
        });
        setNotice(`${ag.name} dijeda — tidak akan mengambil tugas baru hingga dilanjutkan.`);
      }
      await loadAll();
      if (selectedAgentId === ag.id) await loadDetail(ag.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status jeda agen.');
    }
  };

  const handleToggleAgentCapability = async (ag: AiAgentSummary, key: string, nextVal: boolean) => {
    setError(null);
    setNotice(null);
    try {
      await apiRequest(`/api/agents/${ag.id}/capabilities`, {
        method: 'PATCH',
        body: JSON.stringify({
          capabilities: { ...(ag.capabilities || {}), [key]: nextVal },
        }),
      });
      setNotice(`Kapabilitas "${key}" untuk ${ag.name} diperbarui.`);
      await loadAll();
      if (selectedAgentId === ag.id) await loadDetail(ag.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memperbarui kapabilitas agen.');
    }
  };

  const openCreateModal = (preset?: 'muse_clipping' | 'muse_3d') => {
    setEditingAgent(null);
    if (preset === 'muse_clipping') {
      setFormName('Muse Clipping');
      setFormSlug('muse-clipping');
      setFormDesc('Agen klip video YouTube, subtitle vertikal, caption & hashtags (Grup Alam Bercerita).');
      setFormType('muse_ai');
      setFormIcon('clapperboard');
      setFormTgEmoji('✂️');
      setFormTgPreset('clipping');
      const alamGroup = groups.find((g) => g.name.toLowerCase().includes('alam bercerita'));
      setFormGroupIds(alamGroup ? [alamGroup.id] : []);
    } else if (preset === 'muse_3d') {
      setFormName('Muse 3D Studio');
      setFormSlug('muse-3d-studio');
      setFormDesc('Agen riset cerita original, storyboard, arahan kreatif & distribusi video 3D.');
      setFormType('muse_ai');
      setFormIcon('film');
      setFormTgEmoji('🎬');
      setFormTgPreset('studio_3d');
      setFormGroupIds([]);
    } else {
      setFormName('');
      setFormSlug('');
      setFormDesc('');
      setFormType('muse_ai');
      setFormIcon('bot');
      setFormTgEmoji('🤖');
      setFormTgPreset('auto');
      setFormGroupIds([]);
    }
    setFormAccountIds([]);
    setFormPermissions(ALL_SCOPES.map((s) => s.id));
    setFormEnabled(true);
    setFormApproval(true);
    setModalOpen(true);
  };

  const openEditModal = (ag: AiAgentSummary) => {
    setEditingAgent(ag);
    setFormName(ag.name);
    setFormSlug(ag.slug);
    setFormDesc(ag.description || '');
    setFormType(ag.agent_type);
    setFormIcon(ag.avatar_icon || 'bot');
    setFormEnabled(ag.is_enabled);
    setFormApproval(ag.approval_required);
    setFormGroupIds(ag.allowed_group_ids || []);
    setFormAccountIds(ag.allowed_account_ids || []);
    setFormPermissions(ag.permissions.length ? ag.permissions : ALL_SCOPES.map((s) => s.id));
    const tgMeta = (ag.telegram_routing_metadata || {}) as Record<string, unknown>;
    setFormTgEmoji(typeof tgMeta.emoji === 'string' ? tgMeta.emoji : '');
    const presetRaw = String(tgMeta.menu_preset || 'auto');
    setFormTgPreset(
      presetRaw === 'clipping' || presetRaw === 'studio_3d' || presetRaw === 'generic'
        ? presetRaw
        : 'auto'
    );
    setModalOpen(true);
  };

  const handleSaveAgent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const telegramRoutingMetadata: Record<string, unknown> = {
        ...((editingAgent?.telegram_routing_metadata || {}) as Record<string, unknown>),
      };
      if (formTgEmoji.trim()) telegramRoutingMetadata.emoji = formTgEmoji.trim();
      else delete telegramRoutingMetadata.emoji;
      if (formTgPreset !== 'auto') telegramRoutingMetadata.menu_preset = formTgPreset;
      else delete telegramRoutingMetadata.menu_preset;

      const payload = {
        name: formName.trim(),
        slug: formSlug.trim() || undefined,
        description: formDesc.trim(),
        agentType: formType,
        avatarIcon: formIcon,
        isEnabled: formEnabled,
        approvalRequired: formApproval,
        allowedGroupIds: formGroupIds,
        allowedAccountIds: formAccountIds,
        permissions: formPermissions,
        telegramRoutingMetadata,
      };
      if (editingAgent) {
        await apiRequest(`/api/agents/${editingAgent.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setNotice(`Konfigurasi AI Agent "${formName.trim()}" berhasil diperbarui.`);
      } else {
        const res = await apiRequest<{ agent: AiAgentSummary }>('/api/agents', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setNotice(`AI Agent "${res.agent.name}" berhasil didaftarkan.`);
        setSelectedAgentId(res.agent.id);
      }
      setModalOpen(false);
      await loadAll();
      if (editingAgent && selectedAgentId === editingAgent.id) {
        await loadDetail(editingAgent.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan AI Agent.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleAgent = async (ag: AiAgentSummary) => {
    setError(null);
    try {
      await apiRequest(`/api/agents/${ag.id}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ isEnabled: !ag.is_enabled }),
      });
      setNotice(`AI Agent "${ag.name}" ${!ag.is_enabled ? 'diaktifkan' : 'dinonaktifkan'}.`);
      await loadAll();
      if (selectedAgentId === ag.id) await loadDetail(ag.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status AI Agent.');
    }
  };

  const handleArchiveToggle = async (ag: AiAgentSummary) => {
    setError(null);
    const isArchived = Boolean(ag.archived_at);
    try {
      await apiRequest(`/api/agents/${ag.id}/${isArchived ? 'restore' : 'archive'}`, { method: 'POST' });
      setNotice(`AI Agent "${ag.name}" ${isArchived ? 'dipulihkan' : 'diarsipkan'}.`);
      await loadAll();
      if (selectedAgentId === ag.id) {
        if (!isArchived && !includeArchived) {
          setSelectedAgentId(null);
        } else {
          await loadDetail(ag.id);
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status arsip AI Agent.');
    }
  };

  const handleCopyGuide = async (agentId: string) => {
    setError(null);
    try {
      const res = await apiRequest<{ setupGuide: string }>(`/api/agents/${agentId}/setup-guide`);
      await navigator.clipboard.writeText(res.setupGuide);
      setCopiedGuideAgentId(agentId);
      setNotice('Panduan setup agent berhasil disalin ke clipboard (tanpa rahasia token/API key).');
      setTimeout(() => setCopiedGuideAgentId((prev) => (prev === agentId ? null : prev)), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyalin panduan setup.');
    }
  };

  const handleCopyConnectorGuide = async (agentId: string) => {
    setError(null);
    try {
      const res = await apiRequest<{ connectorGuide: string }>(`/api/agents/${agentId}/connector-guide`);
      await navigator.clipboard.writeText(res.connectorGuide);
      setCopiedConnectorId(agentId);
      setNotice('Panduan Muse Connector (Telegram Router) berhasil disalin ke clipboard.');
      setTimeout(() => setCopiedConnectorId((prev) => (prev === agentId ? null : prev)), 2500);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyalin panduan Muse Connector.');
    }
  };

  const handleRetryTask = async (agentId: string, taskId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/agents/${agentId}/tasks/${taskId}/retry`, { method: 'POST' });
      setNotice('Tugas AI berhasil diantrekan ulang.');
      await loadDetail(agentId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengulang tugas AI.');
    }
  };

  const handleCancelTask = async (agentId: string, taskId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/agents/${agentId}/tasks/${taskId}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Dibatalkan oleh Super Admin melalui dashboard' }),
      });
      setNotice('Tugas AI berhasil dibatalkan.');
      await loadDetail(agentId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membatalkan tugas AI.');
    }
  };

  const handleResetSession = async (agentId: string, sessionId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/agents/${agentId}/sessions/${sessionId}/reset`, { method: 'POST' });
      setNotice('Sesi percakapan Telegram untuk agen ini berhasil direset.');
      await loadDetail(agentId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mereset sesi percakapan.');
    }
  };

  const handleGenerateAgentKey = async (agent: AiAgentSummary) => {
    setGeneratingKey(true);
    setError(null);
    try {
      const res = await apiRequest<{ plainTextKeyOnce: string }>(`/api/agents/${agent.id}/api-keys`, {
        method: 'POST',
        body: JSON.stringify({
          name: newKeyName.trim() || `${agent.name} Key`,
        }),
      });
      setCreatedKeyOnce({ agentName: agent.name, key: res.plainTextKeyOnce });
      setNewKeyName('');
      await Promise.all([loadAll(), loadDetail(agent.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat API Key untuk agent ini.');
    } finally {
      setGeneratingKey(false);
    }
  };

  const handleLinkLegacyKey = async (agent: AiAgentSummary) => {
    if (!linkKeyId) return;
    setLinkingKey(true);
    setError(null);
    try {
      await apiRequest(`/api/agents/${agent.id}/assign-api-key`, {
        method: 'POST',
        body: JSON.stringify({ apiKeyId: linkKeyId }),
      });
      setNotice(
        `API Key eksisting berhasil ditautkan ke "${agent.name}" tanpa merotasi atau membatalkan kunci yang sedang berjalan.`
      );
      setLinkKeyId('');
      await Promise.all([loadAll(), loadDetail(agent.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menautkan API Key eksisting.');
    } finally {
      setLinkingKey(false);
    }
  };

  const handleRevokeKey = async (keyId: string, agentId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/api-keys/${keyId}/revoke`, { method: 'POST' });
      setNotice('API Key berhasil dicabut.');
      await Promise.all([loadAll(), loadDetail(agentId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mencabut API Key.');
    }
  };

  const toggleArr = (list: string[], val: string, setter: (v: string[]) => void) => {
    setter(list.includes(val) ? list.filter((x) => x !== val) : [...list, val]);
  };

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight flex items-center gap-2">
            <Bot className="w-5 h-5 text-amber-500 dark:text-yellow-400" />
            <span>AI Agents</span>
          </h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Kelola beberapa agen AI otonom (Muse Clipping, Muse 3D Studio, Custom Agent) dengan API Key, Account Group, dan pemantauan terpisah.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <label className="inline-flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-400 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 cursor-pointer">
            <input
              type="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
            />
            <span>Tampilkan Arsip</span>
          </label>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Segarkan</span>
          </button>
          <button
            type="button"
            onClick={() => openCreateModal()}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Tambah AI Agent</span>
          </button>
        </div>
      </div>

      {/* Legacy Muse Migration Guidance */}
      {unassignedKeys.length > 0 && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-yellow-950/25 border border-amber-300/80 dark:border-yellow-800/70 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs">
            <KeyRound className="w-4 h-4 text-amber-700 dark:text-yellow-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-semibold text-amber-900 dark:text-yellow-200">
                Terdapat {unassignedKeys.length} API Key Legacy Aktif yang Belum Ditautkan ke AI Agent
              </p>
              <p className="text-amber-800/90 dark:text-yellow-300/80">
                API Key Muse produksi Anda tetap berjalan normal. Untuk mengisolasi akses multi-agent tanpa mengganti kunci, daftarkan agent <strong>Muse Clipping</strong> lalu klik <strong>Detail &amp; Monitor → Tautkan API Key Legacy</strong>.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => openCreateModal('muse_clipping')}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
            >
              + Daftarkan Muse Clipping
            </button>
            <button
              type="button"
              onClick={() => openCreateModal('muse_3d')}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-amber-400/70 dark:border-yellow-700 bg-white dark:bg-zinc-900 text-amber-900 dark:text-yellow-200"
            >
              + Muse 3D Studio
            </button>
          </div>
        </div>
      )}

      {/* Newly Created Plaintext Key Once Banner */}
      {createdKeyOnce && (
        <div className="p-4 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-800 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold text-emerald-800 dark:text-emerald-200 flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4" />
              <span>API Key Baru untuk {createdKeyOnce.agentName} (Tampil Sekali Saja)</span>
            </p>
            <button
              type="button"
              onClick={() => setCreatedKeyOnce(null)}
              className="p-1 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900 rounded"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <code className="flex-1 px-3 py-2 text-xs font-mono rounded-lg bg-white dark:bg-zinc-950 border border-emerald-200 dark:border-emerald-800 break-all">
              {createdKeyOnce.key}
            </code>
            <button
              type="button"
              onClick={() => {
                void navigator.clipboard.writeText(createdKeyOnce.key);
                setCopiedKey(true);
                setTimeout(() => setCopiedKey(false), 2000);
              }}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white shrink-0"
            >
              {copiedKey ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedKey ? 'Disalin' : 'Salin API Key'}</span>
            </button>
          </div>
          <p className="text-[11px] text-emerald-700 dark:text-emerald-300">
            Simpan kunci ini sekarang. Setelah banner ini ditutup, nilai plaintext tidak dapat dilihat kembali.
          </p>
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

      {/* Agent Cards Grid */}
      {loading && agents.length === 0 ? (
        <div className="p-10 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-center text-xs text-zinc-500 flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Memuat daftar AI Agents...</span>
        </div>
      ) : agents.length === 0 ? (
        <div className="p-10 rounded-xl bg-white dark:bg-zinc-900 border border-dashed border-zinc-300 dark:border-zinc-800 text-center space-y-3">
          <div className="w-11 h-11 rounded-xl bg-yellow-400/15 text-amber-600 dark:text-yellow-400 flex items-center justify-center mx-auto">
            <Bot className="w-6 h-6" />
          </div>
          <h2 className="text-sm font-semibold">Belum ada AI Agent terdaftar</h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 max-w-lg mx-auto">
            Daftarkan agen AI seperti <strong>Muse Clipping</strong> atau <strong>Muse 3D Studio</strong> untuk mengatur API Key terpisah, Account Group tujuan, izin publikasi, dan pemantauan aktivitas.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => openCreateModal('muse_clipping')}
              className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
            >
              + Daftarkan Muse Clipping
            </button>
            <button
              type="button"
              onClick={() => openCreateModal('muse_3d')}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              + Daftarkan Muse 3D Studio
            </button>
            <button
              type="button"
              onClick={() => openCreateModal()}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              + Custom Agent
            </button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          {agents.map((ag) => {
            const isSelected = selectedAgentId === ag.id;
            return (
              <div
                key={ag.id}
                className={`p-5 rounded-xl bg-white dark:bg-zinc-900 border transition-colors space-y-4 ${
                  isSelected
                    ? 'border-yellow-400 dark:border-yellow-400/70 ring-1 ring-yellow-400/30'
                    : 'border-zinc-200 dark:border-zinc-800'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-start gap-3 min-w-0">
                    <div
                      className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
                        ag.is_enabled && !ag.archived_at
                          ? 'bg-yellow-400/15 text-amber-600 dark:text-yellow-400'
                          : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-500'
                      }`}
                    >
                      <AgentAvatar icon={ag.avatar_icon} className="w-5 h-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-bold truncate">{ag.name}</h3>
                        <span className="px-2 py-0.5 text-[10px] font-medium rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                          {agentTypeLabel(ag.agent_type)}
                        </span>
                      </div>
                      <p className="text-[11px] font-mono text-zinc-500 truncate">{ag.slug}</p>
                      {ag.description && (
                        <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1 line-clamp-2">{ag.description}</p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 justify-end">
                    {ag.is_paused && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full border bg-orange-50 dark:bg-orange-950/40 text-orange-700 dark:text-orange-300 border-orange-200 dark:border-orange-800">
                        <Pause className="w-3 h-3" />
                        <span>Dijeda</span>
                      </span>
                    )}
                    <AgentConnectionBadge status={ag.connection_status} />
                  </div>
                </div>

                {/* Stats Grid */}
                <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
                  {[
                    { label: 'Akun', value: ag.stats.effectiveAccountCount },
                    { label: 'API Key', value: ag.stats.activeApiKeysCount },
                    { label: 'Media', value: ag.stats.uploadedMediaCount },
                    { label: 'Terjadwal', value: ag.stats.scheduledJobsCount },
                    { label: 'Sukses', value: ag.stats.publishedJobsCount },
                    { label: 'Gagal', value: ag.stats.failedJobsCount },
                  ].map((s) => (
                    <div
                      key={s.label}
                      className="p-2 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200/70 dark:border-zinc-800/80 text-center"
                    >
                      <p className="text-sm font-bold font-mono-tabular">{s.value}</p>
                      <p className="text-[10px] text-zinc-500">{s.label}</p>
                    </div>
                  ))}
                </div>

                {/* Groups & Permissions Summary */}
                <div className="space-y-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-zinc-500">Account Groups:</span>
                    {ag.allowedGroups.length === 0 ? (
                      <span className="text-[11px] text-amber-600 dark:text-amber-400">Belum ada grup</span>
                    ) : (
                      ag.allowedGroups.map((g) => (
                        <span
                          key={g.id}
                          className="px-2 py-0.5 text-[11px] rounded-md bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
                        >
                          {g.name} ({g.accountCount})
                        </span>
                      ))
                    )}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                    <span>
                      Aktivitas terakhir:{' '}
                      <strong className="text-zinc-700 dark:text-zinc-300">
                        {ag.last_activity_at ? formatDateId(ag.last_activity_at, timezone) : 'Belum ada'}
                      </strong>
                    </span>
                    <span className="inline-flex items-center gap-1">
                      <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
                      {ag.approval_required ? 'Persetujuan User Wajib' : 'Auto-Approve'}
                    </span>
                  </div>
                </div>

                {/* Actions */}
                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                  <button
                    type="button"
                    onClick={() => setSelectedAgentId(isSelected ? null : ag.id)}
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg ${
                      isSelected
                        ? 'bg-yellow-400 text-zinc-950'
                        : 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950'
                    }`}
                  >
                    <Activity className="w-3.5 h-3.5" />
                    <span>{isSelected ? 'Tutup Monitor' : 'Detail & Monitor'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyGuide(ag.id)}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    {copiedGuideAgentId === ag.id ? (
                      <Check className="w-3.5 h-3.5 text-emerald-500" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>Salin Panduan Setup</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openEditModal(ag)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                    <span>Edit</span>
                  </button>
                  {!ag.archived_at && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleTogglePauseAgent(ag)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border ${
                          ag.is_paused
                            ? 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/30'
                            : 'border-orange-300 dark:border-orange-800 text-orange-700 dark:text-orange-300 hover:bg-orange-50 dark:hover:bg-orange-950/30'
                        }`}
                      >
                        {ag.is_paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                        <span>{ag.is_paused ? 'Lanjutkan' : 'Jeda'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleToggleAgent(ag)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <Power className="w-3.5 h-3.5" />
                        <span>{ag.is_enabled ? 'Nonaktifkan' : 'Aktifkan'}</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleArchiveToggle(ag)}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 ml-auto"
                  >
                    {ag.archived_at ? <RotateCcw className="w-3.5 h-3.5" /> : <Archive className="w-3.5 h-3.5" />}
                    <span>{ag.archived_at ? 'Pulihkan' : 'Arsipkan'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Selected Agent Monitoring & Detail Panel */}
      {selectedAgentId && (
        <div className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-yellow-400/50 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-zinc-200 dark:border-zinc-800 pb-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-yellow-400/15 text-amber-600 dark:text-yellow-400 flex items-center justify-center shrink-0">
                <AgentAvatar icon={detail?.agent.avatar_icon} className="w-5 h-5" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-base font-bold truncate">
                    Monitor Agent: {detail?.agent.name || 'Memuat...'}
                  </h2>
                  {detail && <AgentConnectionBadge status={detail.agent.connection_status} />}
                </div>
                <p className="text-xs text-zinc-500">
                  Aktivitas API:{' '}
                  {detail?.agent.last_activity_at ? formatDateId(detail.agent.last_activity_at, timezone) : 'Belum ada'} ·
                  Heartbeat:{' '}
                  {detail?.agent.last_heartbeat_at ? formatDateId(detail.agent.last_heartbeat_at, timezone) : 'Belum ada'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setSelectedAgentId(null)}
              className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 self-start sm:self-center"
              aria-label="Tutup Panel Detail"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {detailLoading || !detail ? (
            <div className="py-10 text-center text-xs text-zinc-500 flex items-center justify-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Memuat telemetri dan konfigurasi agent...</span>
            </div>
          ) : (
            <div className="space-y-5">
              {/* Phase 4 Worker Capabilities */}
              <div className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-xs font-semibold">Kapabilitas Worker (Phase 4)</h3>
                    <p className="text-[11px] text-zinc-500">
                      Tentukan fitur terstruktur yang didukung worker agen ini. Jika revisi belum aktif, permintaan revisi otomatis dikirim sebagai pesan chat standar.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleTogglePauseAgent(detail.agent)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded-lg border ${
                      detail.agent.is_paused
                        ? 'border-emerald-300 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300'
                        : 'border-orange-300 dark:border-orange-800 text-orange-700 dark:text-orange-300'
                    }`}
                  >
                    {detail.agent.is_paused ? <Play className="w-3 h-3" /> : <Pause className="w-3 h-3" />}
                    <span>{detail.agent.is_paused ? 'Lanjutkan Worker' : 'Jeda Worker'}</span>
                  </button>
                </div>
                <div className="flex flex-wrap gap-2 text-xs">
                  {(
                    [
                      { key: 'content_pipeline', label: 'Content Pipeline' },
                      { key: 'revision', label: 'Revisi Terstruktur' },
                      { key: 'batch_production', label: 'Produksi Batch' },
                      { key: 'interactive_cards', label: 'Kartu Interaktif' },
                      { key: 'usage_reporting', label: 'Laporan Token Aktual' },
                    ] as Array<{ key: string; label: string }>
                  ).map((cap) => {
                    const checked = Boolean(detail.agent.capabilities?.[cap.key]);
                    return (
                      <label
                        key={cap.key}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) =>
                            void handleToggleAgentCapability(detail.agent, cap.key, e.target.checked)
                          }
                        />
                        <span>{cap.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* Effective Accounts & API Keys 2-column grid */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {/* API Keys for this Agent */}
                <div className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500 flex items-center gap-1.5">
                      <KeyRound className="w-3.5 h-3.5" />
                      <span>API Key Milik Agent ({detail.agent.apiKeys.length})</span>
                    </h3>
                  </div>

                  {detail.agent.apiKeys.length === 0 ? (
                    <p className="text-xs text-zinc-500">
                      Belum ada API Key terhubung ke agent ini. Buat API Key baru atau tautkan kunci legacy di bawah.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {detail.agent.apiKeys.map((k) => (
                        <div
                          key={k.id}
                          className="p-2.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-semibold truncate">{k.name}</p>
                            <p className="text-[11px] font-mono text-zinc-500">
                              {k.key_prefix}... · Status:{' '}
                              <span
                                className={
                                  k.status === 'active'
                                    ? 'text-emerald-600 dark:text-emerald-400 font-semibold'
                                    : 'text-red-500'
                                }
                              >
                                {k.status}
                              </span>
                            </p>
                          </div>
                          {k.status === 'active' && (
                            <button
                              type="button"
                              onClick={() => void handleRevokeKey(k.id, detail.agent.id)}
                              className="px-2.5 py-1 text-[11px] font-medium rounded border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 shrink-0"
                            >
                              Cabut
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Generate new scoped key */}
                  <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
                    <p className="text-[11px] font-medium text-zinc-600 dark:text-zinc-400">
                      Buat API Key Baru Khusus Agent Ini
                    </p>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={newKeyName}
                        onChange={(e) => setNewKeyName(e.target.value)}
                        placeholder={`Contoh: ${detail.agent.name} Prod Key`}
                        className="flex-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
                      />
                      <button
                        type="button"
                        disabled={generatingKey}
                        onClick={() => void handleGenerateAgentKey(detail.agent)}
                        className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50 shrink-0"
                      >
                        {generatingKey ? 'Membuat...' : 'Generate Key'}
                      </button>
                    </div>
                  </div>

                  {/* Link existing legacy key without rotating */}
                  {unassignedKeys.length > 0 && (
                    <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
                      <p className="text-[11px] font-medium text-amber-700 dark:text-yellow-400 flex items-center gap-1">
                        <Link2 className="w-3 h-3" />
                        <span>Tautkan API Key Legacy Eksisting (Tanpa Rotasi)</span>
                      </p>
                      <div className="flex gap-2">
                        <select
                          value={linkKeyId}
                          onChange={(e) => setLinkKeyId(e.target.value)}
                          className="flex-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
                        >
                          <option value="">-- Pilih API Key Legacy --</option>
                          {unassignedKeys.map((uk) => (
                            <option key={uk.id} value={uk.id}>
                              {uk.name} ({uk.key_prefix}...)
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={!linkKeyId || linkingKey}
                          onClick={() => void handleLinkLegacyKey(detail.agent)}
                          className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-950 disabled:opacity-40 shrink-0"
                        >
                          {linkingKey ? 'Menautkan...' : 'Tautkan'}
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Allowed Destinations */}
                <div className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-500">
                      Destinasi Akun yang Diizinkan ({detail.agent.effectiveAccounts.length})
                    </h3>
                    <button
                      type="button"
                      onClick={() => openEditModal(detail.agent)}
                      className="text-[11px] font-medium text-amber-700 dark:text-yellow-400 hover:underline"
                    >
                      Ubah Cakupan
                    </button>
                  </div>
                  {detail.agent.effectiveAccounts.length === 0 ? (
                    <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-300 flex items-start gap-2">
                      <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                      <span>
                        Agent ini belum memiliki akun tujuan. Demi keamanan, backend menolak publikasi sampai Anda menetapkan Account Group atau akun sosial yang diizinkan.
                      </span>
                    </div>
                  ) : (
                    <div className="space-y-1.5 max-h-56 overflow-y-auto">
                      {detail.agent.effectiveAccounts.map((acc) => (
                        <div
                          key={acc.id}
                          className="p-2 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <PlatformIcon platform={acc.platform} className="w-4 h-4 shrink-0" />
                            <div className="min-w-0">
                              <p className="font-medium truncate">{acc.display_name}</p>
                              <p className="text-[10px] text-zinc-500 font-mono truncate">{acc.id}</p>
                            </div>
                          </div>
                          <StatusIndicator status={acc.connection_status} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Monitoring Tabs */}
              <div className="space-y-3">
                <div className="flex flex-wrap gap-1.5 border-b border-zinc-200 dark:border-zinc-800 pb-2">
                  {[
                    { id: 'tasks', label: `Antrean Tugas AI (${agentTasks.length})`, Icon: ListTodo },
                    { id: 'sessions', label: `Sesi Telegram (${agentSessions.length})`, Icon: MessageSquare },
                    { id: 'activity', label: `Aktivitas API (${detail.recentActivityLogs.length})`, Icon: Terminal },
                    { id: 'media', label: `Media Agent (${detail.recentMedia.length})`, Icon: FolderOpen },
                    { id: 'history', label: `Riwayat Job (${detail.recentJobs.length})`, Icon: CheckCircle2 },
                    { id: 'scheduled', label: `Terjadwal (${detail.scheduledJobs.length})`, Icon: Clock },
                    { id: 'failed', label: `Gagal (${detail.failedJobs.length})`, Icon: XCircle },
                    { id: 'legacy_migration', label: 'Migrasi Data Lama', Icon: Database },
                    { id: 'guide', label: 'Panduan & Connector', Icon: Send },
                  ].map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setDetailTab(t.id as typeof detailTab)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg ${
                        detailTab === t.id
                          ? 'bg-yellow-400/20 text-zinc-950 dark:text-yellow-300 border border-yellow-400/50'
                          : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-transparent'
                      }`}
                    >
                      <t.Icon className="w-3.5 h-3.5" />
                      <span>{t.label}</span>
                    </button>
                  ))}
                </div>

                {detailTab === 'tasks' && (
                  <div className="space-y-3">
                    {agentTaskCounts && (
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
                        {[
                          { label: 'Menunggu', value: agentTaskCounts.pending },
                          { label: 'Diproses', value: agentTaskCounts.processing },
                          { label: 'Tunggu Input/Izin', value: agentTaskCounts.waiting },
                          { label: 'Selesai', value: agentTaskCounts.completed },
                          { label: 'Gagal', value: agentTaskCounts.failed },
                        ].map((c) => (
                          <div
                            key={c.label}
                            className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                          >
                            <p className="text-[11px] text-zinc-500">{c.label}</p>
                            <p className="text-base font-bold font-mono">{c.value}</p>
                          </div>
                        ))}
                      </div>
                    )}
                    {agentTasks.length === 0 ? (
                      <p className="text-xs text-zinc-500 py-6 text-center">
                        Belum ada tugas AI yang masuk dari Telegram Router untuk agen ini.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {agentTasks.map((t) => (
                          <div
                            key={t.id}
                            className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-mono text-[11px] text-zinc-500">#{t.id.slice(0, 8)}</span>
                                <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-zinc-200/70 dark:bg-zinc-800">
                                  {t.status}
                                </span>
                                <span className="text-[11px] text-zinc-500">
                                  {t.task_type} · percobaan {t.attempt_count}/{t.max_attempts}
                                </span>
                                {t.progress_pct > 0 && t.progress_pct < 100 && (
                                  <span className="text-[11px] font-mono text-amber-600 dark:text-yellow-400">
                                    {t.progress_pct}%
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5">
                                {['failed', 'cancelled', 'waiting_for_input'].includes(t.status) && (
                                  <button
                                    type="button"
                                    onClick={() => void handleRetryTask(detail.agent.id, t.id)}
                                    className="px-2.5 py-1 text-[11px] font-medium rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                                  >
                                    Ulangi
                                  </button>
                                )}
                                {!['completed', 'cancelled', 'failed'].includes(t.status) && (
                                  <button
                                    type="button"
                                    onClick={() => void handleCancelTask(detail.agent.id, t.id)}
                                    className="px-2.5 py-1 text-[11px] font-medium rounded border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                                  >
                                    Batalkan
                                  </button>
                                )}
                              </div>
                            </div>
                            <p className="font-medium whitespace-pre-wrap">{t.instruction}</p>
                            {t.progress_message && (
                              <p className="text-[11px] text-zinc-500">Progres: {t.progress_message}</p>
                            )}
                            {t.result_text && (
                              <div className="p-2.5 rounded bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-[11px] whitespace-pre-wrap">
                                <span className="font-semibold text-emerald-600 dark:text-emerald-400 block mb-0.5">
                                  Respon Agen:
                                </span>
                                {t.result_text}
                              </div>
                            )}
                            {t.error_message && (
                              <p className="text-[11px] text-red-600 dark:text-red-400">
                                Error{t.error_code ? ` (${t.error_code})` : ''}: {t.error_message}
                              </p>
                            )}
                            <p className="text-[10px] text-zinc-500">
                              Dibuat: {formatDateId(t.created_at, timezone)}
                              {t.completed_at ? ` · Selesai: ${formatDateId(t.completed_at, timezone)}` : ''}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {detailTab === 'sessions' && (
                  <div className="space-y-2.5">
                    {agentSessions.length === 0 ? (
                      <p className="text-xs text-zinc-500 py-6 text-center">
                        Belum ada sesi percakapan Telegram untuk agen ini.
                      </p>
                    ) : (
                      agentSessions.map((s) => (
                        <div
                          key={s.id}
                          className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-2 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-[11px]">
                                Chat {s.telegram_chat_id} · User {s.telegram_user_id}
                              </span>
                              <span
                                className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                                  s.status === 'active'
                                    ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                                    : 'bg-zinc-200 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400'
                                }`}
                              >
                                {s.status}
                              </span>
                              <span className="text-[11px] text-zinc-500">{s.message_count} pesan</span>
                            </div>
                            {s.status === 'active' && (
                              <button
                                type="button"
                                onClick={() => void handleResetSession(detail.agent.id, s.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                              >
                                <RotateCcw className="w-3 h-3" />
                                <span>Reset Sesi</span>
                              </button>
                            )}
                          </div>
                          {s.summary && (
                            <p className="text-[11px] text-zinc-500 italic">Ringkasan: {s.summary}</p>
                          )}
                          {s.recentMessages.length > 0 && (
                            <div className="space-y-1 pt-1 border-t border-zinc-200 dark:border-zinc-800">
                              {s.recentMessages.map((m, idx) => (
                                <p key={idx} className="text-[11px] text-zinc-700 dark:text-zinc-300 truncate">
                                  <strong className="uppercase text-[10px] mr-1.5 text-zinc-500">{m.role}:</strong>
                                  {m.content}
                                </p>
                              ))}
                            </div>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}

                {detailTab === 'activity' && (
                  <div className="overflow-x-auto">
                    {detail.recentActivityLogs.length === 0 ? (
                      <p className="text-xs text-zinc-500 py-6 text-center">Belum ada permintaan API tercatat untuk agent ini.</p>
                    ) : (
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-left text-zinc-500 border-b border-zinc-200 dark:border-zinc-800">
                            <th className="py-2 pr-3">Waktu</th>
                            <th className="py-2 pr-3">Endpoint</th>
                            <th className="py-2 pr-3">Status</th>
                            <th className="py-2 pr-3">Durasi</th>
                            <th className="py-2">Kunci</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
                          {detail.recentActivityLogs.map((l) => (
                            <tr key={l.id}>
                              <td className="py-2 pr-3 whitespace-nowrap text-zinc-500">
                                {formatDateId(l.created_at, timezone)}
                              </td>
                              <td className="py-2 pr-3 font-mono">
                                <span className="font-semibold">{l.method}</span> {l.path}
                              </td>
                              <td className="py-2 pr-3">
                                <span
                                  className={`px-1.5 py-0.5 rounded font-mono text-[11px] ${
                                    l.status_code < 400
                                      ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300'
                                      : 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300'
                                  }`}
                                >
                                  {l.status_code}
                                </span>
                              </td>
                              <td className="py-2 pr-3 text-zinc-500">
                                {l.duration_ms !== null ? `${l.duration_ms} ms` : '-'}
                              </td>
                              <td className="py-2 text-zinc-500 font-mono">
                                {l.key_prefix ? `${l.key_prefix}...` : '-'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}

                {detailTab === 'media' && (
                  <div className="space-y-2">
                    {detail.recentMedia.length === 0 ? (
                      <p className="text-xs text-zinc-500 py-6 text-center">Belum ada media yang diunggah oleh agent ini.</p>
                    ) : (
                      detail.recentMedia.map((m) => (
                        <div
                          key={m.id}
                          className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3 text-xs"
                        >
                          <div className="min-w-0">
                            <p className="font-semibold truncate">{m.title || m.original_filename}</p>
                            <p className="text-[11px] text-zinc-500 truncate">
                              {m.original_filename} · {formatBytes(m.file_size_bytes)} · {formatDateId(m.created_at, timezone)}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => onNavigate('media')}
                            className="px-2.5 py-1 text-[11px] rounded border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 shrink-0"
                          >
                            Buka Pustaka
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {(detailTab === 'history' || detailTab === 'scheduled' || detailTab === 'failed') && (
                  <div className="space-y-2">
                    {(detailTab === 'history'
                      ? detail.recentJobs
                      : detailTab === 'scheduled'
                        ? detail.scheduledJobs
                        : detail.failedJobs
                    ).length === 0 ? (
                      <p className="text-xs text-zinc-500 py-6 text-center">Tidak ada data publikasi pada kategori ini.</p>
                    ) : (
                      (detailTab === 'history'
                        ? detail.recentJobs
                        : detailTab === 'scheduled'
                          ? detail.scheduledJobs
                          : detail.failedJobs
                      ).map((j) => (
                        <div
                          key={j.id}
                          className="p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                        >
                          <div className="flex items-start gap-2.5 min-w-0">
                            <PlatformIcon platform={j.platform} className="w-4 h-4 mt-0.5 shrink-0" />
                            <div className="min-w-0">
                              <p className="font-semibold truncate">
                                {j.account_name} · {j.post_title || 'Publikasi Video'}
                              </p>
                              <p className="text-[11px] text-zinc-500 truncate">
                                {platformLabel(j.platform)} · Jadwal: {formatDateId(j.scheduled_for, timezone)}
                              </p>
                              {j.error_message && (
                                <p className="text-[11px] text-red-600 dark:text-red-400 mt-0.5">{j.error_message}</p>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <StatusIndicator status={j.status} />
                            {j.published_url && (
                              <a
                                href={j.published_url}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-yellow-400 hover:underline"
                              >
                                <ExternalLink className="w-3 h-3" />
                                <span>Lihat</span>
                              </a>
                            )}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                )}

                {detailTab === 'legacy_migration' && (
                  <LegacyAgentMigrationPanel
                    agentId={detail.agent.id}
                    agentName={detail.agent.name}
                    timezone={timezone}
                    onMigrationComplete={() => {
                      void loadAll();
                      void loadDetail(detail.agent.id);
                    }}
                  />
                )}

                {detailTab === 'guide' && (
                  <div className="space-y-4">
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold">Panduan Muse Connector (Telegram Multi-Agent Router)</p>
                          <p className="text-[11px] text-zinc-500">
                            Salin prompt ini untuk menghubungkan agen ke ClipMedia Task Queue (tanpa Bot Token Telegram).
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleCopyConnectorGuide(detail.agent.id)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
                        >
                          {copiedConnectorId === detail.agent.id ? (
                            <Check className="w-3.5 h-3.5" />
                          ) : (
                            <Send className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {copiedConnectorId === detail.agent.id
                              ? 'Panduan Connector Tersalin'
                              : 'Salin Panduan Connector Muse'}
                          </span>
                        </button>
                      </div>
                      <pre className="p-4 rounded-xl bg-zinc-950 text-zinc-100 text-[11px] font-mono overflow-x-auto max-h-80 whitespace-pre-wrap border border-zinc-800">
                        {detail.connectorGuide || 'Memuat panduan connector...'}
                      </pre>
                    </div>

                    <div className="space-y-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold">Panduan REST API Publikasi (Upload & Publish)</p>
                          <p className="text-[11px] text-zinc-500">
                            Referensi endpoint upload R2, publish, schedule, dan monitoring job.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleCopyGuide(detail.agent.id)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        >
                          <Copy className="w-3.5 h-3.5" />
                          <span>Salin Panduan REST API</span>
                        </button>
                      </div>
                      <pre className="p-4 rounded-xl bg-zinc-950 text-zinc-100 text-[11px] font-mono overflow-x-auto max-h-80 whitespace-pre-wrap border border-zinc-800">
                        {detail.setupGuide}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Agent Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <form
            onSubmit={handleSaveAgent}
            className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 pb-3">
              <div>
                <h2 className="text-base font-bold">
                  {editingAgent ? `Edit AI Agent: ${editingAgent.name}` : 'Tambah AI Agent Baru'}
                </h2>
                <p className="text-xs text-zinc-500">
                  Tetapkan identitas, izin API, Account Group, dan akun sosial yang boleh diakses agent.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="p-1.5 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium mb-1">Nama AI Agent *</label>
                <input
                  type="text"
                  required
                  value={formName}
                  onChange={(e) => setFormName(e.target.value)}
                  placeholder="Contoh: Muse Clipping / Muse 3D Studio"
                  className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Slug (Opsional)</label>
                <input
                  type="text"
                  value={formSlug}
                  onChange={(e) => setFormSlug(e.target.value)}
                  placeholder="otomatis-dari-nama"
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium mb-1">Tipe Agent</label>
                <select
                  value={formType}
                  onChange={(e) => setFormType(e.target.value as AiAgentType)}
                  className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
                >
                  {AGENT_TYPES.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Ikon Avatar</label>
                <div className="flex flex-wrap gap-1.5">
                  {AVATAR_ICONS.map(({ id, label, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setFormIcon(id)}
                      title={label}
                      className={`p-2 rounded-lg border ${
                        formIcon === id
                          ? 'bg-yellow-400/20 border-yellow-400 text-amber-600 dark:text-yellow-400'
                          : 'border-zinc-200 dark:border-zinc-800 text-zinc-500'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium mb-1">Deskripsi</label>
              <textarea
                rows={2}
                value={formDesc}
                onChange={(e) => setFormDesc(e.target.value)}
                placeholder="Peran dan tanggung jawab agent ini..."
                className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
              <div>
                <label className="block text-xs font-medium mb-1">Emoji Identitas Telegram</label>
                <input
                  type="text"
                  maxLength={8}
                  value={formTgEmoji}
                  onChange={(e) => setFormTgEmoji(e.target.value)}
                  placeholder="Contoh: ✂️ atau 🎬 atau 🤖"
                  className="w-full px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Preset Submenu Telegram</label>
                <select
                  value={formTgPreset}
                  onChange={(e) => setFormTgPreset(e.target.value as typeof formTgPreset)}
                  className="w-full px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
                >
                  <option value="auto">Otomatis dari Nama/Slug</option>
                  <option value="clipping">Muse Clipping (YouTube & Klip)</option>
                  <option value="studio_3d">Muse 3D Studio (Cerita, Storyboard & 3D)</option>
                  <option value="generic">Umum (Custom Agent)</option>
                </select>
              </div>
            </div>

            <div className="flex flex-wrap gap-4 text-xs">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={formEnabled}
                  onChange={(e) => setFormEnabled(e.target.checked)}
                />
                <span>Agent Aktif (izinkan akses REST API)</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={formApproval}
                  onChange={(e) => setFormApproval(e.target.checked)}
                />
                <span>Wajib Persetujuan User sebelum Publikasi</span>
              </label>
            </div>

            {/* Permissions */}
            <div>
              <label className="block text-xs font-medium mb-1.5">Izin API (Permissions)</label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                {ALL_SCOPES.map((sc) => (
                  <label
                    key={sc.id}
                    className="flex items-start gap-2 p-2 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-xs cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={formPermissions.includes(sc.id)}
                      onChange={() => toggleArr(formPermissions, sc.id, setFormPermissions)}
                    />
                    <span>
                      <strong className="font-mono">{sc.label}</strong>
                      <span className="block text-[11px] text-zinc-500">{sc.desc}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>

            {/* Account Groups */}
            <div>
              <label className="block text-xs font-medium mb-1.5">
                Account Groups yang Diizinkan ({formGroupIds.length} dipilih)
              </label>
              {groups.length === 0 ? (
                <p className="text-xs text-zinc-500">Belum ada Account Group. Buat di halaman Akun.</p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-36 overflow-y-auto">
                  {groups.map((g) => (
                    <label
                      key={g.id}
                      className="flex items-center gap-2 p-2 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-xs cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={formGroupIds.includes(g.id)}
                        onChange={() => toggleArr(formGroupIds, g.id, setFormGroupIds)}
                      />
                      <span className="truncate font-medium">{g.name}</span>
                      <span className="text-[11px] text-zinc-500 ml-auto">{g.memberIds.length} akun</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            {/* Individual Accounts */}
            <div>
              <label className="block text-xs font-medium mb-1.5">
                Akun Media Sosial Individual Tambahan ({formAccountIds.length} dipilih)
              </label>
              {accounts.length === 0 ? (
                <p className="text-xs text-zinc-500">Belum ada akun media sosial terhubung.</p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-y-auto">
                  {accounts.map((acc) => (
                    <label
                      key={acc.id}
                      className="flex items-center gap-2 p-2 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-xs cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={formAccountIds.includes(acc.id)}
                        onChange={() => toggleArr(formAccountIds, acc.id, setFormAccountIds)}
                      />
                      <PlatformIcon platform={acc.platform} className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{acc.display_name}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={saving || !formName.trim() || formPermissions.length === 0}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
              >
                {saving ? 'Menyimpan...' : editingAgent ? 'Simpan Perubahan' : 'Daftarkan AI Agent'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
