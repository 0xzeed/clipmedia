import { useEffect, useMemo, useState } from 'react';
import { Download, ExternalLink, RefreshCw, Search } from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from '../components/PlatformIcons';
import type { HistoryItem, PlatformId } from '../types';

export function HistoryPage({ timezone }: { timezone: string }) {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [platformFilter, setPlatformFilter] = useState('all');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiRequest<{ history: HistoryItem[] }>('/api/history');
      setItems(Array.isArray(res?.history) ? res.history : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat riwayat publikasi.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const filtered = useMemo(() => {
    return items.filter((item) => {
      if (platformFilter !== 'all' && item.platform !== platformFilter) return false;
      if (sourceFilter !== 'all' && item.source_type !== sourceFilter) return false;
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        const hit =
          item.title.toLowerCase().includes(q) ||
          item.account_name.toLowerCase().includes(q) ||
          (item.universal_caption || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    });
  }, [items, platformFilter, sourceFilter, statusFilter, search]);

  const exportCsv = () => {
    const headers = [
      'ID',
      'Judul',
      'Sumber',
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
        r.source_type === 'muse_agent' ? 'Muse Agent' : 'Manual',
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
            Catatan permanen hasil publikasi, tautan postingan, durasi, dan sumber permintaan.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={load}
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

      {/* Filters */}
      <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-4 gap-3">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Cari judul, caption, akun..."
            className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
          />
        </div>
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
          value={sourceFilter}
          onChange={(e) => setSourceFilter(e.target.value)}
          className="px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
        >
          <option value="all">Semua Sumber</option>
          <option value="manual">Manual</option>
          <option value="muse_agent">Muse Agent</option>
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
            <p className="text-sm font-medium">Belum ada riwayat publikasi</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Riwayat akan tercatat otomatis setelah video selesai diproses oleh mesin publikasi.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-zinc-200 dark:border-zinc-800 text-[11px] font-semibold text-zinc-500 dark:text-zinc-400">
                  <th className="py-3 px-4">Konten & Sumber</th>
                  <th className="py-3 px-3">Platform & Akun</th>
                  <th className="py-3 px-3">Tanggal</th>
                  <th className="py-3 px-3">Durasi</th>
                  <th className="py-3 px-3">Status</th>
                  <th className="py-3 px-4 text-right">Hasil</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800 text-xs">
                {filtered.map((item) => (
                  <tr key={item.id} className="hover:bg-zinc-50/70 dark:hover:bg-zinc-800/30">
                    <td className="py-3 px-4 align-top max-w-xs">
                      <p className="font-semibold text-sm truncate">{item.title}</p>
                      <p className="text-zinc-500 truncate">
                        {item.source_type === 'muse_agent' ? 'Muse Agent' : 'Manual'}
                        {item.universal_caption ? ` · ${item.universal_caption}` : ''}
                      </p>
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
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
