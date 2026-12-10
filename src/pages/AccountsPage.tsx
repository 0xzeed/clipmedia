import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  Bot,
  Check,
  Edit3,
  FolderPlus,
  History,
  Link2,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  Star,
  Trash2,
  Unlink,
  X,
} from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from '../components/PlatformIcons';
import type {
  AccountGroup,
  AiAgentSummary,
  IntegrationItem,
  PageId,
  PlatformId,
  SocialAccount,
} from '../types';

const PLATFORMS_ORDER: PlatformId[] = ['youtube', 'facebook', 'instagram', 'tiktok'];

interface MetaCandidatePage {
  pageId: string;
  pageName: string;
  category?: string;
  pictureUrl?: string | null;
  hasInstagramBusinessAccount?: boolean;
  instagramAccount?: {
    id: string;
    username: string;
    name?: string;
    profilePictureUrl?: string | null;
  } | null;
}

export function AccountsPage({
  onNavigate,
  onViewAccountHistory,
  timezone,
}: {
  onNavigate: (page: PageId) => void;
  onViewAccountHistory?: (accountId: string) => void;
  timezone: string;
}) {
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [integrations, setIntegrations] = useState<IntegrationItem[]>([]);
  const [oauthReady, setOauthReady] = useState(false);
  const [includeArchivedGroups, setIncludeArchivedGroups] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testingAccountId, setTestingAccountId] = useState<string | null>(null);
  const [connectingPlatform, setConnectingPlatform] = useState<PlatformId | null>(null);

  // Create / Edit Group state
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [groupName, setGroupName] = useState('');
  const [groupDesc, setGroupDesc] = useState('');
  const [groupMemberIds, setGroupMemberIds] = useState<string[]>([]);
  const [groupSaving, setGroupSaving] = useState(false);

  // Assign Groups & Agents modal for a single account
  const [assignAccount, setAssignAccount] = useState<SocialAccount | null>(null);
  const [assignGroupIds, setAssignGroupIds] = useState<string[]>([]);
  const [assignAgentIds, setAssignAgentIds] = useState<string[]>([]);
  const [assignSaving, setAssignSaving] = useState(false);

  // Disconnect confirmation dialog
  const [disconnectTarget, setDisconnectTarget] = useState<SocialAccount | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);

  // Meta Page Selection / Manual Page ID modal when adding Facebook/Instagram accounts directly
  const [metaModal, setMetaModal] = useState<{
    platform: 'facebook' | 'instagram';
    mode: 'select' | 'manual';
    metaSessionId: string;
    message: string;
    candidatePages: MetaCandidatePage[];
  } | null>(null);
  const [selectedMetaPageIds, setSelectedMetaPageIds] = useState<string[]>([]);
  const [manualPageIdInput, setManualPageIdInput] = useState('');
  const [metaSubmitting, setMetaSubmitting] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [accRes, intRes, agRes] = await Promise.all([
        apiRequest<{
          accounts: SocialAccount[];
          groups: AccountGroup[];
          oauthReady?: boolean;
        }>(`/api/accounts?includeArchivedGroups=${includeArchivedGroups ? '1' : '0'}`),
        apiRequest<{ integrations: IntegrationItem[] }>('/api/integrations').catch(() => ({ integrations: [] })),
        apiRequest<{ agents: AiAgentSummary[] }>('/api/agents').catch(() => ({ agents: [] })),
      ]);
      setAccounts(Array.isArray(accRes?.accounts) ? accRes.accounts : []);
      setGroups(Array.isArray(accRes?.groups) ? accRes.groups : []);
      setOauthReady(Boolean(accRes?.oauthReady));
      setIntegrations(Array.isArray(intRes?.integrations) ? intRes.integrations : []);
      setAgents(Array.isArray(agRes?.agents) ? agRes.agents : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat daftar akun.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [includeArchivedGroups]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        setNotice(event.data.message || 'Akun berhasil dihubungkan.');
        void load();
      } else if (event.data?.type === 'OAUTH_AUTH_ERROR') {
        setError(event.data.message || 'Otorisasi OAuth gagal.');
      } else if (event.data?.type === 'OAUTH_META_SELECTION_REQUIRED' && event.data?.metaSessionId) {
        const pages = Array.isArray(event.data.candidatePages) ? (event.data.candidatePages as MetaCandidatePage[]) : [];
        setMetaModal({
          platform: event.data.platform === 'instagram' ? 'instagram' : 'facebook',
          mode: 'select',
          metaSessionId: String(event.data.metaSessionId),
          message: String(event.data.message || 'Pilih Facebook Page / Instagram yang ingin dihubungkan.'),
          candidatePages: pages,
        });
        setSelectedMetaPageIds(pages.slice(0, 1).map((p) => p.pageId));
      } else if (event.data?.type === 'OAUTH_META_MANUAL_PAGE_REQUIRED' && event.data?.metaSessionId) {
        setMetaModal({
          platform: event.data.platform === 'instagram' ? 'instagram' : 'facebook',
          mode: 'manual',
          metaSessionId: String(event.data.metaSessionId),
          message: String(event.data.message || 'Masukkan Facebook Page ID secara langsung.'),
          candidatePages: [],
        });
        setManualPageIdInput('');
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  const launchOAuth = async (platform: PlatformId, reconnectAccountId?: string) => {
    setError(null);
    setNotice(null);
    setConnectingPlatform(platform);
    try {
      const qs = reconnectAccountId ? `?reconnectAccountId=${encodeURIComponent(reconnectAccountId)}` : '';
      const res = await apiRequest<{ url: string }>(`/api/integrations/${platform}/oauth-url${qs}`);
      const win = window.open(res.url, 'clipmedia_oauth', 'width=620,height=740');
      if (!win) {
        setError('Popup diblokir browser. Izinkan popup untuk melanjutkan otorisasi.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memulai OAuth.');
    } finally {
      setConnectingPlatform(null);
    }
  };

  const handleConfirmMetaSelection = async () => {
    if (!metaModal) return;
    setMetaSubmitting(true);
    setError(null);
    try {
      if (metaModal.mode === 'manual') {
        const cleanPageId = manualPageIdInput.trim();
        if (!cleanPageId) return;
        const inspect = await apiRequest<{ ok: boolean; page?: MetaCandidatePage }>(
          `/api/integrations/${metaModal.platform}/meta/inspect-page`,
          {
            method: 'POST',
            body: JSON.stringify({ metaSessionId: metaModal.metaSessionId, pageId: cleanPageId }),
          }
        );
        if (!inspect.ok) throw new Error('Gagal memeriksa Facebook Page ID.');
        await apiRequest(`/api/integrations/${metaModal.platform}/meta/connect-pages`, {
          method: 'POST',
          body: JSON.stringify({ metaSessionId: metaModal.metaSessionId, pageIds: [cleanPageId] }),
        });
      } else {
        if (selectedMetaPageIds.length === 0) return;
        await apiRequest(`/api/integrations/${metaModal.platform}/meta/connect-pages`, {
          method: 'POST',
          body: JSON.stringify({ metaSessionId: metaModal.metaSessionId, pageIds: selectedMetaPageIds }),
        });
      }
      setNotice(`Akun ${platformLabel(metaModal.platform)} berhasil ditambahkan.`);
      setMetaModal(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghubungkan halaman Meta.');
    } finally {
      setMetaSubmitting(false);
    }
  };

  const handleToggleDefault = async (accountId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/accounts/${accountId}/default`, { method: 'POST' });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status akun default.');
    }
  };

  const handleTestAccount = async (accountId: string) => {
    setError(null);
    setNotice(null);
    setTestingAccountId(accountId);
    try {
      const res = await apiRequest<{ ok: boolean; status: string; message: string; refreshed?: boolean }>(
        `/api/accounts/${accountId}/test`,
        { method: 'POST' }
      );
      if (res.ok) {
        setNotice(res.message || 'Koneksi akun terverifikasi aktif.');
      } else {
        setError(res.message || 'Verifikasi koneksi akun gagal.');
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memeriksa koneksi akun.');
    } finally {
      setTestingAccountId(null);
    }
  };

  const handleConfirmDisconnect = async () => {
    if (!disconnectTarget) return;
    setDisconnecting(true);
    setError(null);
    try {
      await apiRequest(`/api/accounts/${disconnectTarget.id}`, { method: 'DELETE' });
      setNotice(
        `Koneksi "${disconnectTarget.display_name}" diputus. Kredensial OAuth telah dicabut dan seluruh riwayat publikasi tetap aman tersimpan.`
      );
      setDisconnectTarget(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memutuskan akun.');
    } finally {
      setDisconnecting(false);
    }
  };

  const openAssignModal = (acc: SocialAccount) => {
    setAssignAccount(acc);
    setAssignGroupIds(acc.groupIds || []);
    setAssignAgentIds(acc.directAgentIds || []);
  };

  const handleSaveAssignments = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assignAccount) return;
    setAssignSaving(true);
    setError(null);
    try {
      await apiRequest(`/api/accounts/${assignAccount.id}/assignments`, {
        method: 'PUT',
        body: JSON.stringify({
          groupIds: assignGroupIds,
          directAgentIds: assignAgentIds,
        }),
      });
      setNotice(`Penugasan Account Group & AI Agent untuk "${assignAccount.display_name}" berhasil disimpan.`);
      setAssignAccount(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan penugasan akun.');
    } finally {
      setAssignSaving(false);
    }
  };

  const startEditGroup = (g: AccountGroup) => {
    setEditingGroupId(g.id);
    setGroupName(g.name);
    setGroupDesc(g.description || '');
    setGroupMemberIds(g.memberIds || []);
  };

  const resetGroupForm = () => {
    setEditingGroupId(null);
    setGroupName('');
    setGroupDesc('');
    setGroupMemberIds([]);
  };

  const handleSaveGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!groupName.trim()) return;
    setGroupSaving(true);
    setError(null);
    try {
      const payload = {
        name: groupName.trim(),
        description: groupDesc.trim(),
        accountIds: groupMemberIds,
      };
      if (editingGroupId) {
        await apiRequest(`/api/account-groups/${editingGroupId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        setNotice(`Account Group "${groupName.trim()}" berhasil diperbarui.`);
      } else {
        await apiRequest('/api/account-groups', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setNotice(`Account Group "${groupName.trim()}" berhasil dibuat.`);
      }
      resetGroupForm();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menyimpan Account Group.');
    } finally {
      setGroupSaving(false);
    }
  };

  const handleArchiveGroup = async (g: AccountGroup) => {
    setError(null);
    const isArchived = Boolean(g.archived_at);
    try {
      await apiRequest(`/api/account-groups/${g.id}/${isArchived ? 'restore' : 'archive'}`, { method: 'POST' });
      setNotice(`Account Group "${g.name}" ${isArchived ? 'dipulihkan' : 'diarsipkan'}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mengubah status arsip Account Group.');
    }
  };

  const handleDeleteGroup = async (groupId: string) => {
    setError(null);
    try {
      await apiRequest(`/api/account-groups/${groupId}`, { method: 'DELETE' });
      if (editingGroupId === groupId) resetGroupForm();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus grup akun.');
    }
  };

  const integrationByPlatform = new Map(integrations.map((i) => [i.platform, i]));
  const activeGroups = groups.filter((g) => !g.archived_at);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Akun Media Sosial &amp; Account Groups</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Hubungkan banyak akun secara independen di setiap platform (YouTube, Facebook, Instagram, TikTok) dan kelompokkan ke Account Groups.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Segarkan</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('integrations')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <Link2 className="w-3.5 h-3.5" />
            <span>Kredensial OAuth</span>
          </button>
        </div>
      </div>

      {!oauthReady && !loading && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-yellow-950/30 border border-amber-300 dark:border-yellow-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs">
            <AlertTriangle className="w-4 h-4 text-amber-700 dark:text-yellow-400 shrink-0 mt-0.5" />
            <span>
              Koneksi akun OAuth dinonaktifkan hingga URL Produksi HTTPS tepercaya dikonfigurasi di Pengaturan.
            </span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('settings')}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 shrink-0"
          >
            Atur URL Produksi
          </button>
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

      {/* Connected Accounts Grouped by Platform — ALWAYS shows "+ Tambah Akun" per platform */}
      <div className="space-y-4">
        {PLATFORMS_ORDER.map((platform) => {
          const platformAccounts = accounts.filter((a) => a.platform === platform);
          const integ = integrationByPlatform.get(platform);
          const canAddAccount = oauthReady && Boolean(integ?.hasCredentials && integ?.isEnabled);

          return (
            <div
              key={platform}
              className="p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3"
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-zinc-200 dark:border-zinc-800">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0">
                    <PlatformIcon platform={platform} className="w-4.5 h-4.5" />
                  </div>
                  <div>
                    <h2 className="text-sm font-bold flex items-center gap-2">
                      <span>{platformLabel(platform)}</span>
                      <span className="px-2 py-0.5 text-[11px] font-medium rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                        {platformAccounts.length} akun
                      </span>
                    </h2>
                    <p className="text-[11px] text-zinc-500">
                      {integ?.hasCredentials
                        ? integ.isEnabled
                          ? 'OAuth aktif — Anda dapat menghubungkan lebih dari satu akun secara independen.'
                          : 'Integrasi platform ini sedang dinonaktifkan di halaman Integrasi.'
                        : 'Kredensial OAuth belum dikonfigurasi di halaman Integrasi.'}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {!integ?.hasCredentials ? (
                    <button
                      type="button"
                      onClick={() => onNavigate('integrations')}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <Link2 className="w-3.5 h-3.5" />
                      <span>Konfigurasi OAuth</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!canAddAccount || connectingPlatform === platform}
                      onClick={() => void launchOAuth(platform)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-40"
                    >
                      {connectingPlatform === platform ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Plus className="w-3.5 h-3.5" />
                      )}
                      <span>Tambah Akun {platformLabel(platform)}</span>
                    </button>
                  )}
                </div>
              </div>

              {loading && accounts.length === 0 ? (
                <p className="text-xs text-zinc-500 py-3">Memuat daftar akun...</p>
              ) : platformAccounts.length === 0 ? (
                <p className="text-xs text-zinc-500 py-3">
                  Belum ada akun {platformLabel(platform)} yang terhubung. Klik tombol <strong>Tambah Akun {platformLabel(platform)}</strong> di atas untuk menghubungkan.
                </p>
              ) : (
                <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
                  {platformAccounts.map((acc) => (
                    <div
                      key={acc.id}
                      className="py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        {acc.profile_picture_url ? (
                          <img
                            src={acc.profile_picture_url}
                            alt={acc.display_name}
                            className="w-9 h-9 rounded-full object-cover border border-zinc-200 dark:border-zinc-700 shrink-0"
                          />
                        ) : (
                          <div className="w-9 h-9 rounded-full bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center shrink-0">
                            <PlatformIcon platform={acc.platform} className="w-4.5 h-4.5" />
                          </div>
                        )}
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-sm font-semibold truncate">{acc.display_name}</p>
                            {acc.token_health ? (
                              <span
                                title={acc.token_health.policyNote || acc.token_health.lastError || acc.token_health.label}
                                className={`inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded-full border ${
                                  acc.token_health.state === 'connected_valid'
                                    ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                                    : acc.token_health.state === 'expired_refreshable'
                                      ? 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                                      : acc.token_health.state === 'policy_restricted'
                                        ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                                        : 'bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800'
                                }`}
                              >
                                <span>{acc.token_health.label}</span>
                              </span>
                            ) : (
                              <StatusIndicator status={acc.connection_status} />
                            )}
                            {acc.is_default === 1 && (
                              <span className="text-[11px] font-medium text-amber-700 dark:text-yellow-400">
                                · Default
                              </span>
                            )}
                          </div>
                          {acc.token_health?.policyRestricted && acc.token_health.policyNote && (
                            <p className="text-[11px] text-amber-700 dark:text-amber-300">
                              {acc.token_health.policyNote}
                            </p>
                          )}
                          <p className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
                            @{acc.username || acc.platform_account_id} · ID: <span className="font-mono">{acc.platform_account_id}</span> · Kedaluwarsa:{' '}
                            {acc.token_expires_at ? formatDateId(acc.token_expires_at, timezone) : 'Jangka panjang'}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            {(acc.groupNames || []).map((gn, idx) => (
                              <span
                                key={`${acc.id}-g-${idx}`}
                                className="px-2 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
                              >
                                Grup: {gn}
                              </span>
                            ))}
                            {(acc.agentNames || []).map((an, idx) => (
                              <span
                                key={`${acc.id}-a-${idx}`}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-yellow-400/15 text-amber-800 dark:text-yellow-300"
                              >
                                <Bot className="w-3 h-3" />
                                {an}
                              </span>
                            ))}
                            <span className="text-zinc-500">
                              · {acc.publishedCount ?? 0} terpublikasi
                              {(acc.scheduledJobsCount ?? 0) > 0 ? ` · ${acc.scheduledJobsCount} terjadwal` : ''}
                              {(acc.activeJobsCount ?? 0) > 0 ? ` · ${acc.activeJobsCount} aktif` : ''}
                            </span>
                          </div>
                          {acc.last_error && acc.connection_status !== 'Connected' && (
                            <p className="text-xs text-orange-700 dark:text-orange-400 line-clamp-2">
                              {acc.last_error}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={testingAccountId === acc.id}
                          onClick={() => void handleTestAccount(acc.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
                        >
                          {testingAccountId === acc.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <ShieldCheck className="w-3 h-3" />
                          )}
                          <span>Periksa</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openAssignModal(acc)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        >
                          <SlidersHorizontal className="w-3 h-3" />
                          <span>Grup &amp; Agent</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            if (onViewAccountHistory) {
                              onViewAccountHistory(acc.id);
                            } else {
                              onNavigate('history');
                            }
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        >
                          <History className="w-3 h-3" />
                          <span>Riwayat</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleToggleDefault(acc.id)}
                          title="Jadikan akun default"
                          className="inline-flex items-center gap-1 px-2 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                        >
                          <Star className={`w-3 h-3 ${acc.is_default ? 'text-yellow-500 fill-current' : ''}`} />
                        </button>
                        <button
                          type="button"
                          disabled={!oauthReady}
                          onClick={() => void launchOAuth(acc.platform, acc.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>Reconnect</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setDisconnectTarget(acc)}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                        >
                          <Unlink className="w-3 h-3" />
                          <span>Putuskan</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Account Groups Section */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <form
          onSubmit={handleSaveGroup}
          className="lg:col-span-5 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold flex items-center gap-2">
              <FolderPlus className="w-4 h-4 text-zinc-500" />
              <span>{editingGroupId ? 'Edit Account Group' : 'Buat Account Group Baru'}</span>
            </h2>
            {editingGroupId && (
              <button
                type="button"
                onClick={resetGroupForm}
                className="text-xs text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
              >
                Batal Edit
              </button>
            )}
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">Nama Grup</label>
            <input
              type="text"
              required
              value={groupName}
              onChange={(e) => setGroupName(e.target.value)}
              placeholder="Contoh: Alam Bercerita / 3D Studio Channels"
              className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <label className="block text-xs font-medium mb-1">Deskripsi (Opsional)</label>
            <input
              type="text"
              value={groupDesc}
              onChange={(e) => setGroupDesc(e.target.value)}
              placeholder="Kumpulan akun untuk distribusi konten grup ini"
              className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-medium">Anggota Akun ({groupMemberIds.length} dipilih)</label>
              {accounts.length > 0 && (
                <div className="flex gap-2 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setGroupMemberIds(accounts.map((a) => a.id))}
                    className="text-amber-700 dark:text-yellow-400 hover:underline"
                  >
                    Pilih Semua
                  </button>
                  <button
                    type="button"
                    onClick={() => setGroupMemberIds([])}
                    className="text-zinc-500 hover:underline"
                  >
                    Bersihkan
                  </button>
                </div>
              )}
            </div>
            {accounts.length === 0 ? (
              <p className="text-xs text-zinc-500">Hubungkan akun terlebih dahulu untuk ditambahkan ke grup.</p>
            ) : (
              <div className="space-y-1.5 max-h-52 overflow-y-auto border border-zinc-200 dark:border-zinc-800 rounded-lg p-2">
                {accounts.map((acc) => (
                  <label key={acc.id} className="flex items-center gap-2 text-xs cursor-pointer py-1">
                    <input
                      type="checkbox"
                      checked={groupMemberIds.includes(acc.id)}
                      onChange={() =>
                        setGroupMemberIds((prev) =>
                          prev.includes(acc.id) ? prev.filter((x) => x !== acc.id) : [...prev, acc.id]
                        )
                      }
                    />
                    <PlatformIcon platform={acc.platform} className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate font-medium">{acc.display_name}</span>
                    <span className="text-[10px] text-zinc-500 ml-auto">{platformLabel(acc.platform)}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <button
            type="submit"
            disabled={!groupName.trim() || groupSaving}
            className="w-full py-2 px-3 text-xs font-semibold rounded-lg bg-zinc-900 dark:bg-yellow-400 text-white dark:text-zinc-950 disabled:opacity-50"
          >
            {groupSaving ? 'Menyimpan...' : editingGroupId ? 'Simpan Perubahan Grup' : 'Simpan Account Group'}
          </button>
        </form>

        <div className="lg:col-span-7 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Daftar Account Groups ({groups.length})</h2>
            <label className="inline-flex items-center gap-1.5 text-xs text-zinc-500 cursor-pointer">
              <input
                type="checkbox"
                checked={includeArchivedGroups}
                onChange={(e) => setIncludeArchivedGroups(e.target.checked)}
              />
              <span>Tampilkan Arsip</span>
            </label>
          </div>
          {groups.length === 0 ? (
            <p className="text-xs text-zinc-500 py-8 text-center">
              Belum ada Account Group. Grup memudahkan Anda dan setiap AI Agent menargetkan kumpulan channel secara terisolasi.
            </p>
          ) : (
            <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {groups.map((g) => (
                <div key={g.id} className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-sm font-semibold truncate">{g.name}</p>
                      {g.archived_at && (
                        <span className="px-2 py-0.5 text-[10px] rounded bg-zinc-200 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400">
                          Diarsipkan
                        </span>
                      )}
                      <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                        {g.connectedAccountCount ?? g.memberIds.length}/{g.memberIds.length} akun terhubung
                      </span>
                    </div>
                    {g.description && <p className="text-xs text-zinc-500 truncate">{g.description}</p>}
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      {(g.associatedAgents || []).length === 0 ? (
                        <span className="text-zinc-500">Belum ditautkan ke AI Agent</span>
                      ) : (
                        (g.associatedAgents || []).map((ag) => (
                          <span
                            key={ag.id}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-yellow-400/15 text-amber-800 dark:text-yellow-300"
                          >
                            <Bot className="w-3 h-3" />
                            {ag.name}
                          </span>
                        ))
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!g.archived_at && (
                      <button
                        type="button"
                        onClick={() => startEditGroup(g)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>Edit</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleArchiveGroup(g)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      {g.archived_at ? <RotateCcw className="w-3.5 h-3.5" /> : <Archive className="w-3.5 h-3.5" />}
                      <span>{g.archived_at ? 'Pulihkan' : 'Arsipkan'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteGroup(g.id)}
                      className="p-1.5 rounded-lg text-zinc-500 hover:text-red-600 dark:hover:text-red-400 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                      aria-label="Hapus Grup"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Assign Groups & Agents Modal */}
      {assignAccount && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <form
            onSubmit={handleSaveAssignments}
            className="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 pb-3">
              <div className="flex items-center gap-2">
                <PlatformIcon platform={assignAccount.platform} className="w-4.5 h-4.5" />
                <h3 className="text-sm font-bold">Penugasan Akun: {assignAccount.display_name}</h3>
              </div>
              <button
                type="button"
                onClick={() => setAssignAccount(null)}
                className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-semibold">Keanggotaan Account Group</label>
              {activeGroups.length === 0 ? (
                <p className="text-xs text-zinc-500">Belum ada Account Group aktif.</p>
              ) : (
                <div className="space-y-1.5 max-h-40 overflow-y-auto">
                  {activeGroups.map((g) => (
                    <label
                      key={g.id}
                      className="flex items-center gap-2 p-2 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-xs cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={assignGroupIds.includes(g.id)}
                        onChange={() =>
                          setAssignGroupIds((prev) =>
                            prev.includes(g.id) ? prev.filter((x) => x !== g.id) : [...prev, g.id]
                          )
                        }
                      />
                      <span className="font-medium">{g.name}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-semibold">Izin Langsung ke AI Agent (di luar grup)</label>
              {agents.length === 0 ? (
                <p className="text-xs text-zinc-500">Belum ada AI Agent terdaftar. Kelola di menu AI Agents.</p>
              ) : (
                <div className="space-y-1.5 max-h-40 overflow-y-auto">
                  {agents.map((ag) => (
                    <label
                      key={ag.id}
                      className="flex items-center gap-2 p-2 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-xs cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={assignAgentIds.includes(ag.id)}
                        onChange={() =>
                          setAssignAgentIds((prev) =>
                            prev.includes(ag.id) ? prev.filter((x) => x !== ag.id) : [...prev, ag.id]
                          )
                        }
                      />
                      <Bot className="w-3.5 h-3.5 text-amber-500" />
                      <span className="font-medium">{ag.name}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setAssignAccount(null)}
                className="px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={assignSaving}
                className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
              >
                {assignSaving ? 'Menyimpan...' : 'Simpan Penugasan'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Disconnect Confirmation Dialog */}
      {disconnectTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4 shadow-xl">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-full bg-red-100 dark:bg-red-950/50 text-red-600 dark:text-red-400 flex items-center justify-center shrink-0">
                <Unlink className="w-4.5 h-4.5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-bold">Putuskan Koneksi Akun?</h3>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">
                  Anda akan memutus koneksi <strong>{disconnectTarget.display_name}</strong> ({platformLabel(disconnectTarget.platform)}). Token OAuth akan dihapus dan akun dikeluarkan dari Account Groups.
                </p>
              </div>
            </div>

            {((disconnectTarget.activeJobsCount ?? 0) > 0 || (disconnectTarget.scheduledJobsCount ?? 0) > 0) && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 text-xs text-amber-900 dark:text-amber-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
                <span>
                  Peringatan: Akun ini masih dirujuk oleh{' '}
                  <strong>{disconnectTarget.activeJobsCount ?? 0} job aktif</strong> dan{' '}
                  <strong>{disconnectTarget.scheduledJobsCount ?? 0} job terjadwal</strong>. Job tersebut akan gagal saat dieksekusi jika akun tidak dihubungkan kembali.
                </span>
              </div>
            )}

            <p className="text-[11px] text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
              <Check className="w-3.5 h-3.5" />
              <span>Seluruh riwayat publikasi historis akun ini tetap dipertahankan.</span>
            </p>

            <div className="flex justify-end gap-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setDisconnectTarget(null)}
                className="px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={disconnecting}
                onClick={() => void handleConfirmDisconnect()}
                className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
              >
                {disconnecting ? 'Memutuskan...' : 'Ya, Putuskan Akun'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Meta Page Selection / Direct Page ID Modal */}
      {metaModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between border-b border-zinc-200 dark:border-zinc-800 pb-3">
              <h3 className="text-sm font-bold">
                Pilih Akun {platformLabel(metaModal.platform)}
              </h3>
              <button
                type="button"
                onClick={() => setMetaModal(null)}
                className="p-1 rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-zinc-600 dark:text-zinc-400">{metaModal.message}</p>

            {metaModal.mode === 'manual' ? (
              <div>
                <label className="block text-xs font-medium mb-1">Facebook Page ID</label>
                <input
                  type="text"
                  value={manualPageIdInput}
                  onChange={(e) => setManualPageIdInput(e.target.value)}
                  placeholder="Contoh: 123456789012345"
                  className="w-full px-3 py-2 text-xs font-mono rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
                />
              </div>
            ) : (
              <div className="space-y-2 max-h-60 overflow-y-auto">
                {metaModal.candidatePages.map((p) => (
                  <label
                    key={p.pageId}
                    className="flex items-center gap-2.5 p-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 text-xs cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={selectedMetaPageIds.includes(p.pageId)}
                      onChange={() =>
                        setSelectedMetaPageIds((prev) =>
                          prev.includes(p.pageId) ? prev.filter((x) => x !== p.pageId) : [...prev, p.pageId]
                        )
                      }
                    />
                    <div className="min-w-0">
                      <p className="font-semibold truncate">{p.pageName}</p>
                      <p className="text-[11px] text-zinc-500">
                        Page ID: {p.pageId}
                        {p.instagramAccount ? ` · IG: @${p.instagramAccount.username}` : ''}
                      </p>
                    </div>
                  </label>
                ))}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-3 border-t border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setMetaModal(null)}
                className="px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={metaSubmitting}
                onClick={() => void handleConfirmMetaSelection()}
                className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
              >
                {metaSubmitting ? 'Menghubungkan...' : 'Hubungkan Akun Terpilih'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
