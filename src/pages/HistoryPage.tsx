import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Bot, Download, ExternalLink, RefreshCw, RotateCcw, Search } from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from '../components/PlatformIcons';
import type { AccountGroup, AiAgentSummary, HistoryItem, PlatformId, SocialAccount } from '../types';

function formatSourceLabel(item: { agent_name?: string | null; source_type: string }): string {
  if (item.agent_name) return item.agent_name;
  if (item.source_type === 'manual') return 'Manual Upload';
  return 'Muse AI (Legacy)';
}

export function HistoryPage({
  timezone,
  initialAccountId = 'all',
}: {
  timezone: string;
  initialAccountId?: string;
}) {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [agents, setAgents] = useState<AiAgentSummary[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [platformFilter, setPlatformFilter] = useState('all');
  const [agentFilter, setAgentFilter] = useState('all');
  const [groupFilter, setGroupFilter] = useState('all');
  const [accountFilter, setAccountFilter] = useState(initialAccountId || 'all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [retryingPostId, setRetryingPostId] = useState<string | null>(null);

  useEffect(() => {
    if (initialAccountId) {
      setAccountFilter(initialAccountId);
    }
  }, [initialAccountId]);

  const loadMeta = async () => {
    try {
      const [agRes, accRes] = await Promise.all([
        apiRequest<{ agents: AiAgentSummary[] }>('/api/agents?includeArchived=1').catch(() => ({ agents: [] })),
        apiRequest<{ accounts: SocialAccount[]; groups: AccountGroup[] }>('/api/accounts').catch(() => ({
          accounts: [],
          groups: [],
        })),
      ]);
      setAgents(Array.isArray(agRes?.agents) ? agRes.agents : []);
      setAccounts(Array.isArray(accRes?.accounts) ? accRes.accounts : []);
      setGroups(Array.isArray(accRes?.groups) ? accRes.groups : []);
    } catch {
      // Non-fatal metadata load
    }
  };

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams();
      if (agentFilter !== 'all') qs.set('agentId', agentFilter);
      if (groupFilter !== 'all') qs.set('accountGroupId', groupFilter);
      if (accountFilter !== 'all') qs.set('accountId', accountFilter);
      if (platformFilter !== 'all') qs.set('platform', platformFilter);
      const url = qs.toString() ? `/api/history?${qs.toString()}` : '/api/history';
      const res = await apiRequest<{ history: HistoryItem[] }>(url);
      setItems(Array.isArray(res?.history) ? res.history : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat riwayat publikasi.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadMeta();
  }, []);

  useEffect(() => {
    void load();
  }, [agentFilter, groupFilter, accountFilter, platformFilter]);

  const filtered = useMemo(() => {
    return items.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        const hit =
          item.title.toLowerCase().includes(q) ||
          item.account_name.toLowerCase().includes(q) ||
          (item.agent_name || '').toLowerCase().includes(q) ||
          (item.universal_caption || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [items, statusFilter, search]);

  const partialPosts = useMemo(() => {
    const map = new Map<
      string,
      { postId: string; title: string; publishedCount: number; failedCount: number; totalCount: number }
    >();
    for (const item of items) {
      if (!item.post_id) continue;
      const cur = map.get(item.post_id) || {
        postId: item.post_id,
        title: item.title,
        publishedCount: 0,
        failedCount: 0,
        totalCount: 0,
      };
      cur.totalCount += 1;
      if (item.status === 'Published') cur.publishedCount += 1;
      if (item.status === 'Failed' || item.status === 'Action Required') cur.failedCount += 1;
      map.set(item.post_id, cur);
    }
    return Array.from(map.values()).filter((p) => p.publishedCount > 0 && p.failedCount > 0);
  }, [items]);

  const handleRetryFailedTargetsOnly = async (postId: string, title: string) => {
    setRetryingPostId(postId);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; retriedCount: number; skippedPublishedCount: number }>(
        `/api/posts/${postId}/retry-failed`,
        { method: 'POST' }
      );
      setNotice(
        `"${title}": ${res.retriedCount} target gagal dijadwalkan ulang ke antrean (${res.skippedPublishedCount} target yang sudah terbit tetap aman).`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menjadwalkan ulang target yang gagal.');
    } finally {
      setRetryingPostId(null);
    }
  };

  const exportCsv = () => {
    const headers = [
      'ID',
      'Judul',
      'Sumber / AI Agent',
      'Platform',
      'Akun',
      'Status',
      'URL Publikasi',
      'Durasi (ms)',
      'Pesan Galat',
      'Tanggal Selesai',
    ];
    const escapeCell = (val: string | number | null | undefined) => {
      const raw = String(val ?? '');
      const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
      return `"${safe.replace(/"/g, '""')}"`;
    };

    const rows = filtered.map((r) =>
      [
        r.id,
        r.title,
        formatSourceLabel(r),
        platformLabel(r.platform),
        r.account_name,
        r.status,
        r.published_url || '',
        r.duration_ms ?? '',
        r.error_message || '',
        r.completed_at || r.created_at,
      ]
        .map(escapeCell)
        .join(',')
    );

    const csv = [headers.join(','), ...rows].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `clipmedia-riwayat-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight">Riwayat Publikasi</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Catatan permanen hasil publikasi, tautan postingan, durasi, akun tujuan, dan AI Agent pengirim.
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
            onClick={exportCsv}
            disabled={filtered.length === 0}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Ekspor CSV</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}
      {notice && (
        <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-900 text-xs text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      )}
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
                  disabled={retryingPostId === p.postId}
                  onClick={() => void handleRetryFailedTargetsOnly(p.postId, p.title)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-amber-600 hover:bg-amber-500 text-white disabled:opacity-50 shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>{retryingPostId === p.postId ? 'Menjadwalkan...' : 'Ulangi Gagal Saja'}</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Multi-Dimension Filters */}
      <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2.5">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Cari caption, akun, agent..."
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
          value={accountFilter}
          onChange={(e) => setAccountFilter(e.target.value)}
          className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
        >
          <option value="all">Semua Akun Sosial</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.display_name} ({platformLabel(a.platform)})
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
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
        >
          <option value="all">Semua Status Akhir</option>
          <option value="Published">Terpublikasi</option>
          <option value="Failed">Gagal</option>
          <option value="Action Required">Perlu Tindakan</option>
          <option value="Cancelled">Dibatalkan</option>
        </select>
      </div>

      {/* Table */}
      <div className="rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 overflow-hidden">
        {loading && items.length === 0 ? (
          <div className="p-8 text-center text-xs text-zinc-500">Memuat riwayat...</div>
        ) : filtered.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-medium">Tidak ada riwayat publikasi yang cocok</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Riwayat akan tercatat otomatis setelah video selesai diproses oleh mesin publikasi.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                  <th className="py-3 px-4">Konten &amp; Sumber</th>
                  <th className="py-3 px-3">Platform &amp; Akun</th>
                  <th className="py-3 px-3">Tanggal</th>
                  <th className="py-3 px-3">Durasi</th>
                  <th className="py-3 px-3">Status</th>
                  <th className="py-3 px-4 text-right">Hasil</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 text-xs">
                {filtered.map((item) => {
                  const sourceText = formatSourceLabel(item);
                  const isAgent = item.source_type !== 'manual' || Boolean(item.agent_id);
                  return (
                    <tr key={item.id} className="hover:bg-zinc-50/70 dark:hover:bg-zinc-800/30">
                      <td className="py-3 px-4 align-top max-w-xs">
                        <p className="font-semibold text-sm truncate">{item.title}</p>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span
                            className={`inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded ${
                              isAgent
                                ? 'bg-yellow-400/15 text-amber-800 dark:text-yellow-300'
                                : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300'
                            }`}
                          >
                            {isAgent && <Bot className="w-2.5 h-2.5" />}
                            <span>{sourceText}</span>
                          </span>
                          {item.universal_caption && (
                            <span className="text-zinc-500 truncate">{item.universal_caption}</span>
                          )}
                        </div>
                        {item.error_message && (
                          <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                            {item.error_message}
                          </p>
                        )}
                      </td>
                      <td className="py-3 px-3 align-top">
                        <div className="flex items-center gap-2">
                          <PlatformIcon platform={item.platform} className="w-4 h-4 shrink-0" />
                          <div>
                            <p className="font-medium">{platformLabel(item.platform)}</p>
                            <p className="text-zinc-500">{item.account_name}</p>
                          </div>
                        </div>
                      </td>
                      <td className="py-3 px-3 align-top font-mono-tabular text-zinc-600 dark:text-zinc-400 whitespace-nowrap">
                        {formatDateId(item.completed_at || item.created_at, timezone)}
                      </td>
                      <td className="py-3 px-3 align-top font-mono-tabular text-zinc-600 dark:text-zinc-400">
                        {item.duration_ms ? `${(item.duration_ms / 1000).toFixed(1)}s` : '-'}
                      </td>
                      <td className="py-3 px-3 align-top">
                        <StatusIndicator status={item.status} />
                      </td>
                      <td className="py-3 px-4 align-top text-right whitespace-nowrap">
                        {item.published_url && /^https:\/\//i.test(item.published_url) ? (
                          <a
                            href={item.published_url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-amber-700 dark:text-yellow-400 hover:underline font-medium"
                          >
                            <span>Buka Post</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        ) : (
                          <span className="text-zinc-400">-</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
