import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Check,
  Copy,
  KeyRound,
  RefreshCw,
  Shield,
  Trash2,
  X,
} from 'lucide-react';
import { apiRequest, formatDateId } from '../api';
import type {
  AccountGroup,
  ApiActivityLog,
  ApiKeyCounts,
  ApiKeyFilterStatus,
  ApiKeyItem,
  ApiKeyStatus,
  ApiKeysResponse,
} from '../types';

const API_PERMISSIONS = [
  { id: 'media:write', label: 'Unggah Media (Presign & Complete)' },
  { id: 'publish:write', label: 'Publikasi, Jadwal & Retry' },
  { id: 'accounts:read', label: 'Baca Daftar Akun & Grup' },
  { id: 'jobs:read', label: 'Pantau Status Antrean' },
  { id: 'history:read', label: 'Baca Riwayat Publikasi' },
] as const;

function parseStringArray(arr?: string[], rawJson?: string): string[] {
  if (Array.isArray(arr)) return arr;
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function resolveKeyStatus(item: ApiKeyItem): ApiKeyStatus {
  if (item.status === 'active' || item.status === 'revoked' || item.status === 'expired') {
    return item.status;
  }
  if (item.revoked_at) return 'revoked';
  if (item.expires_at) {
    const expMs = new Date(item.expires_at).getTime();
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return 'expired';
    }
  }
  return 'active';
}

function StatusLabel({ status }: { status: ApiKeyStatus }) {
  if (status === 'active') {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
        <span>Aktif</span>
      </span>
    );
  }
  if (status === 'revoked') {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-red-600 dark:text-red-400">
        <span className="w-1.5 h-1.5 rounded-full bg-red-500" />
        <span>Dicabut</span>
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-amber-700 dark:text-yellow-400">
      <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
      <span>Kedaluwarsa</span>
    </span>
  );
}

type ConfirmDialogState =
  | {
      mode: 'single';
      keyItem: ApiKeyItem;
      status: ApiKeyStatus;
    }
  | {
      mode: 'bulk';
      targetKeys: ApiKeyItem[];
      explicitIds?: string[];
      targetStatus: 'inactive' | 'revoked' | 'expired';
      label: string;
    };

export function ApiKeyManager({
  timezone,
  groups,
  title = 'Manajemen API Key (Super Admin)',
  subtitle = 'Kelola API Key untuk integrasi Muse REST API. Kunci mentah tidak pernah disimpan di database dan hanya ditampilkan satu kali saat dibuat.',
  onKeysChanged,
}: {
  timezone: string;
  groups: AccountGroup[];
  title?: string;
  subtitle?: string;
  onKeysChanged?: () => void;
}) {
  const [allKeys, setAllKeys] = useState<ApiKeyItem[]>([]);
  const [counts, setCounts] = useState<ApiKeyCounts>({ all: 0, active: 0, revoked: 0, expired: 0 });
  const [activityLogs, setActivityLogs] = useState<ApiActivityLog[]>([]);
  const [filterStatus, setFilterStatus] = useState<ApiKeyFilterStatus>('all');
  const [selectedInactiveIds, setSelectedInactiveIds] = useState<string[]>([]);

  // Create API key form state
  const [keyName, setKeyName] = useState('');
  const [keyPerms, setKeyPerms] = useState<string[]>(API_PERMISSIONS.map((p) => p.id));
  const [keyGroupIds, setKeyGroupIds] = useState<string[]>([]);
  const [keyRateLimit, setKeyRateLimit] = useState(60);
  const [keyExpiryDays, setKeyExpiryDays] = useState<string>('90');

  // One-time plain key banner (set ONLY after confirmed DB insert)
  const [createdKeyOnce, setCreatedKeyOnce] = useState<{ name: string; secret: string } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  // Loading & action states
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<ConfirmDialogState | null>(null);

  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const safeGroups = useMemo(() => (Array.isArray(groups) ? groups : []), [groups]);

  const loadApiKeys = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await apiRequest<ApiKeysResponse>('/api/api-keys');
      const keys = Array.isArray(res?.apiKeys) ? res.apiKeys : [];
      setAllKeys(keys);
      if (res?.counts && typeof res.counts === 'object') {
        setCounts({
          all: Number(res.counts.all) || keys.length,
          active: Number(res.counts.active) || 0,
          revoked: Number(res.counts.revoked) || 0,
          expired: Number(res.counts.expired) || 0,
        });
      } else {
        let active = 0;
        let revoked = 0;
        let expired = 0;
        for (const k of keys) {
          const st = resolveKeyStatus(k);
          if (st === 'active') active += 1;
          else if (st === 'revoked') revoked += 1;
          else expired += 1;
        }
        setCounts({ all: keys.length, active, revoked, expired });
      }
      setActivityLogs(Array.isArray(res?.activityLogs) ? res.activityLogs : []);

      // Drop stale selections for keys that no longer exist or are not inactive
      const validInactiveSet = new Set(
        keys.filter((k) => resolveKeyStatus(k) !== 'active').map((k) => k.id)
      );
      setSelectedInactiveIds((prev) => prev.filter((id) => validInactiveSet.has(id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat daftar API Key dari database.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadApiKeys();
  }, [loadApiKeys]);

  const filteredKeys = useMemo(() => {
    if (filterStatus === 'all') return allKeys;
    return allKeys.filter((k) => resolveKeyStatus(k) === filterStatus);
  }, [allKeys, filterStatus]);

  const allInactiveKeys = useMemo(
    () => allKeys.filter((k) => resolveKeyStatus(k) !== 'active'),
    [allKeys]
  );

  const visibleInactiveKeys = useMemo(
    () => filteredKeys.filter((k) => resolveKeyStatus(k) !== 'active'),
    [filteredKeys]
  );

  const allVisibleInactiveSelected =
    visibleInactiveKeys.length > 0 &&
    visibleInactiveKeys.every((k) => selectedInactiveIds.includes(k.id));

  const groupNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of safeGroups) map.set(g.id, g.name);
    return map;
  }, [safeGroups]);

  const toggleSelectInactive = (id: string) => {
    setSelectedInactiveIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const toggleSelectAllVisibleInactive = () => {
    if (allVisibleInactiveSelected) {
      const visibleSet = new Set(visibleInactiveKeys.map((k) => k.id));
      setSelectedInactiveIds((prev) => prev.filter((id) => !visibleSet.has(id)));
    } else {
      const next = new Set(selectedInactiveIds);
      for (const k of visibleInactiveKeys) next.add(k.id);
      setSelectedInactiveIds(Array.from(next));
    }
  };

  const handleGenerateApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = keyName.trim();
    if (trimmedName.length < 2 || keyPerms.length === 0) return;

    setCreating(true);
    setError(null);
    setNotice(null);
    setCreatedKeyOnce(null);

    try {
      const parsedDays = keyExpiryDays.trim() ? Number(keyExpiryDays.trim()) : null;
      const res = await apiRequest<{
        id: string;
        name: string;
        keyPrefix: string;
        apiKey?: ApiKeyItem;
        plainTextKeyOnce: string;
        persistedToSupabase?: boolean;
      }>('/api/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          name: trimmedName,
          permissions: keyPerms,
          allowedGroupIds: keyGroupIds,
          rateLimitPerMin: keyRateLimit,
          expiresInDays: parsedDays && Number.isFinite(parsedDays) ? parsedDays : null,
        }),
      });

      if (!res.id || !res.plainTextKeyOnce) {
        throw new Error('Server tidak mengonfirmasi penyimpanan API Key baru.');
      }

      // Refresh authoritative list from database BEFORE showing success notice
      await loadApiKeys(true);
      onKeysChanged?.();

      setCreatedKeyOnce({ name: res.name || trimmedName, secret: res.plainTextKeyOnce });
      setKeyName('');
      setKeyGroupIds([]);
      setNotice(
        `API Key "${res.name || trimmedName}" berhasil dibuat dan tersimpan di database. Salin kunci lengkap di bawah sekarang karena hanya ditampilkan satu kali.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat dan menyimpan API Key.');
    } finally {
      setCreating(false);
    }
  };

  const handleRevokeKey = async (item: ApiKeyItem) => {
    setRevokingId(item.id);
    setError(null);
    setNotice(null);
    try {
      const res = await apiRequest<{ ok: boolean; apiKey?: ApiKeyItem; alreadyRevoked?: boolean }>(
        `/api/api-keys/${item.id}/revoke`,
        { method: 'POST' }
      );
      if (!res.ok) {
        throw new Error('Pencabutan API Key tidak dikonfirmasi oleh database.');
      }
      await loadApiKeys(true);
      onKeysChanged?.();
      setNotice(
        res.alreadyRevoked
          ? `API Key "${item.name}" sudah berstatus dicabut.`
          : `API Key "${item.name}" berhasil dicabut dan tidak lagi dapat digunakan untuk autentikasi REST API.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal mencabut API Key.');
    } finally {
      setRevokingId(null);
    }
  };

  const openBulkDeleteDialog = () => {
    if (selectedInactiveIds.length > 0) {
      const selectedItems = allInactiveKeys.filter((k) => selectedInactiveIds.includes(k.id));
      if (selectedItems.length === 0) return;
      setConfirmDialog({
        mode: 'bulk',
        targetKeys: selectedItems,
        explicitIds: selectedItems.map((k) => k.id),
        targetStatus: 'inactive',
        label: `${selectedItems.length} API Key tidak aktif terpilih`,
      });
      return;
    }

    const scopedTargets =
      filterStatus === 'revoked'
        ? allInactiveKeys.filter((k) => resolveKeyStatus(k) === 'revoked')
        : filterStatus === 'expired'
        ? allInactiveKeys.filter((k) => resolveKeyStatus(k) === 'expired')
        : allInactiveKeys;

    if (scopedTargets.length === 0) return;

    const targetStatus: 'inactive' | 'revoked' | 'expired' =
      filterStatus === 'revoked'
        ? 'revoked'
        : filterStatus === 'expired'
        ? 'expired'
        : 'inactive';

    const label =
      targetStatus === 'revoked'
        ? `seluruh ${scopedTargets.length} API Key berstatus Dicabut`
        : targetStatus === 'expired'
        ? `seluruh ${scopedTargets.length} API Key berstatus Kedaluwarsa`
        : `seluruh ${scopedTargets.length} API Key tidak aktif (Dicabut & Kedaluwarsa)`;

    setConfirmDialog({
      mode: 'bulk',
      targetKeys: scopedTargets,
      targetStatus,
      label,
    });
  };

  const handleConfirmPermanentDelete = async () => {
    if (!confirmDialog) return;
    setDeleting(true);
    setError(null);
    setNotice(null);

    try {
      if (confirmDialog.mode === 'single') {
        const res = await apiRequest<{ ok: boolean; deletedId: string; name: string }>(
          `/api/api-keys/${confirmDialog.keyItem.id}`,
          { method: 'DELETE' }
        );
        if (!res.ok) {
          throw new Error('Penghapusan permanen API Key tidak dikonfirmasi oleh database.');
        }
        setConfirmDialog(null);
        await loadApiKeys(true);
        onKeysChanged?.();
        setNotice(
          `API Key "${confirmDialog.keyItem.name}" telah dihapus permanen. Riwayat audit penggunaan API tetap dipertahankan.`
        );
      } else {
        const payload = confirmDialog.explicitIds
          ? { ids: confirmDialog.explicitIds, targetStatus: 'inactive' as const }
          : { targetStatus: confirmDialog.targetStatus };

        const res = await apiRequest<{
          ok: boolean;
          deletedCount: number;
          deletedIds: string[];
        }>('/api/api-keys/bulk-delete', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          throw new Error('Penghapusan massal API Key tidak dikonfirmasi oleh database.');
        }
        setConfirmDialog(null);
        setSelectedInactiveIds([]);
        await loadApiKeys(true);
        onKeysChanged?.();
        setNotice(
          `${res.deletedCount} API Key tidak aktif telah dihapus permanen. API Key aktif dan riwayat audit penggunaan tetap aman.`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus permanen API Key di database.');
      setConfirmDialog(null);
    } finally {
      setDeleting(false);
    }
  };

  const handleCopySecret = async () => {
    if (!createdKeyOnce) return;
    await navigator.clipboard.writeText(createdKeyOnce.secret);
    setCopiedSecret(true);
    setTimeout(() => setCopiedSecret(false), 2000);
  };

  const filterTabs: Array<{ id: ApiKeyFilterStatus; label: string; count: number }> = [
    { id: 'all', label: 'Semua', count: counts.all },
    { id: 'active', label: 'Aktif', count: counts.active },
    { id: 'revoked', label: 'Dicabut', count: counts.revoked },
    { id: 'expired', label: 'Kedaluwarsa', count: counts.expired },
  ];

  const bulkActionCount =
    selectedInactiveIds.length > 0
      ? selectedInactiveIds.length
      : filterStatus === 'revoked'
      ? counts.revoked
      : filterStatus === 'expired'
      ? counts.expired
      : counts.revoked + counts.expired;

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-zinc-500" />
            <span>{title}</span>
          </h2>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">{subtitle}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-[11px] text-zinc-500 inline-flex items-center gap-1">
            <Shield className="w-3.5 h-3.5" />
            <span>Hash SHA-256 · RLS Super Admin</span>
          </span>
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadApiKeys()}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Muat Ulang</span>
          </button>
        </div>
      </div>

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

      {createdKeyOnce && (
        <div className="p-4 rounded-xl bg-amber-50 dark:bg-yellow-950/30 border border-amber-300 dark:border-yellow-800 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-amber-900 dark:text-yellow-300">
                API Key "{createdKeyOnce.name}" Berhasil Dibuat — Salin Sekarang (Hanya Ditampilkan Satu Kali)
              </p>
              <p className="text-[11px] text-amber-800 dark:text-yellow-200/80">
                ClipMedia hanya menyimpan hash SHA-256 di database. Setelah ditutup, kunci lengkap ini tidak dapat ditampilkan kembali.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCreatedKeyOnce(null)}
              className="p-1 text-amber-800 dark:text-yellow-300 hover:opacity-75"
              aria-label="Tutup banner API Key"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 p-2.5 rounded-lg bg-white/80 dark:bg-zinc-950 border border-amber-200 dark:border-yellow-900">
            <code className="text-xs font-mono-tabular break-all select-all">{createdKeyOnce.secret}</code>
            <button
              type="button"
              onClick={() => void handleCopySecret()}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 shrink-0"
            >
              {copiedSecret ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copiedSecret ? 'Tersalin' : 'Salin API Key'}</span>
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left column: Create API Key Form */}
        <form
          onSubmit={handleGenerateApiKey}
          className="lg:col-span-4 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4 self-start"
        >
          <h3 className="text-xs font-semibold flex items-center gap-2">
            <KeyRound className="w-3.5 h-3.5 text-zinc-500" />
            <span>Buat API Key Baru</span>
          </h3>

          <div>
            <label className="block text-xs font-medium mb-1">Nama API Key</label>
            <input
              type="text"
              required
              minLength={2}
              maxLength={80}
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
              placeholder="Contoh: Muse Production Agent"
              className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
            />
          </div>

          <div>
            <label className="block text-xs font-medium mb-1.5">Izin (Scopes)</label>
            <div className="space-y-1.5">
              {API_PERMISSIONS.map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    type="checkbox"
                    checked={keyPerms.includes(p.id)}
                    onChange={() =>
                      setKeyPerms((prev) =>
                        prev.includes(p.id) ? prev.filter((x) => x !== p.id) : [...prev, p.id]
                      )
                    }
                  />
                  <span>{p.label}</span>
                </label>
              ))}
            </div>
          </div>

          {safeGroups.length > 0 && (
            <div>
              <label className="block text-xs font-medium mb-1">Batasi ke Grup Akun (Opsional)</label>
              <div className="flex flex-wrap gap-1.5">
                {safeGroups.map((g) => {
                  const active = keyGroupIds.includes(g.id);
                  return (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() =>
                        setKeyGroupIds((prev) =>
                          prev.includes(g.id) ? prev.filter((x) => x !== g.id) : [...prev, g.id]
                        )
                      }
                      className={`px-2.5 py-1 text-[11px] rounded border ${
                        active
                          ? 'bg-yellow-400/20 border-yellow-400 text-zinc-950 dark:text-yellow-300'
                          : 'border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400'
                      }`}
                    >
                      {g.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium mb-1">Rate Limit / Menit</label>
              <input
                type="number"
                min={5}
                max={600}
                value={keyRateLimit}
                onChange={(e) => setKeyRateLimit(Number(e.target.value) || 60)}
                className="w-full px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-xs font-medium mb-1">Kedaluwarsa (Hari)</label>
              <input
                type="number"
                min={1}
                max={3650}
                value={keyExpiryDays}
                onChange={(e) => setKeyExpiryDays(e.target.value)}
                placeholder="Kosong = permanen"
                className="w-full px-3 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={creating || keyName.trim().length < 2 || keyPerms.length === 0}
            className="w-full py-2 px-3 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
          >
            {creating ? 'Menyimpan ke Database...' : 'Generate API Key'}
          </button>
        </form>

        {/* Right column: Filterable API Key List + Bulk Actions + Audit History */}
        <div className="lg:col-span-8 p-5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-4">
          {/* Filter bar & Bulk Delete action */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {filterTabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setFilterStatus(tab.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-lg border transition-colors ${
                    filterStatus === tab.id
                      ? 'bg-yellow-400/20 border-yellow-400 text-zinc-950 dark:text-yellow-300'
                      : 'border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  <span>{tab.label}</span>
                  <span className="ml-1.5 font-mono-tabular opacity-75">({tab.count})</span>
                </button>
              ))}
            </div>

            {bulkActionCount > 0 && (
              <button
                type="button"
                disabled={deleting}
                onClick={openBulkDeleteDialog}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/40 disabled:opacity-50 shrink-0"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>
                  {selectedInactiveIds.length > 0
                    ? `Hapus Terpilih (${selectedInactiveIds.length})`
                    : `Hapus Massal Tidak Aktif (${bulkActionCount})`}
                </span>
              </button>
            )}
          </div>

          {visibleInactiveKeys.length > 0 && (
            <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500 pb-1 border-b border-zinc-200 dark:border-zinc-800">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allVisibleInactiveSelected}
                  onChange={toggleSelectAllVisibleInactive}
                />
                <span>
                  Pilih semua API Key tidak aktif pada filter ini ({visibleInactiveKeys.length})
                </span>
              </label>
              {selectedInactiveIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedInactiveIds([])}
                  className="text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 underline"
                >
                  Batalkan pilihan
                </button>
              )}
            </div>
          )}

          {/* API Keys List */}
          {loading && allKeys.length === 0 ? (
            <p className="text-xs text-zinc-500 py-6">Memuat daftar API Key dari database...</p>
          ) : filteredKeys.length === 0 ? (
            <p className="text-xs text-zinc-500 py-6">
              {allKeys.length === 0
                ? 'Belum ada API Key yang dibuat. Buat API Key baru saat Anda siap menghubungkan agen eksternal seperti Muse.'
                : `Tidak ada API Key dengan status "${
                    filterTabs.find((t) => t.id === filterStatus)?.label || filterStatus
                  }".`}
            </p>
          ) : (
            <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
              {filteredKeys.map((item) => {
                const status = resolveKeyStatus(item);
                const scopes = parseStringArray(item.permissions, item.permissions_json);
                const groupIds = parseStringArray(item.allowed_group_ids, item.allowed_group_ids_json);
                const isInactive = status !== 'active';
                const isSelected = selectedInactiveIds.includes(item.id);

                return (
                  <div key={item.id} className="py-3.5 first:pt-1 space-y-2.5">
                    <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0">
                        {isInactive ? (
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleSelectInactive(item.id)}
                            aria-label={`Pilih API Key ${item.name}`}
                            className="mt-1 shrink-0"
                          />
                        ) : (
                          <span className="w-3.5 shrink-0" />
                        )}
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2.5">
                            <p className="text-xs font-semibold truncate">{item.name}</p>
                            <StatusLabel status={status} />
                          </div>
                          <p className="text-[11px] font-mono-tabular text-zinc-600 dark:text-zinc-400">
                            Prefix: <span className="text-zinc-900 dark:text-zinc-200">{item.key_prefix}••••</span> ·
                            Rate Limit: <span className="text-zinc-900 dark:text-zinc-200">{item.rate_limit_per_min} req/menit</span>
                          </p>
                        </div>
                      </div>

                      {/* Management Actions */}
                      <div className="flex items-center gap-2 shrink-0 pl-6 sm:pl-0">
                        {status === 'active' ? (
                          <button
                            type="button"
                            disabled={revokingId === item.id}
                            onClick={() => void handleRevokeKey(item)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50"
                          >
                            <Ban className="w-3 h-3" />
                            <span>{revokingId === item.id ? 'Mencabut...' : 'Cabut'}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={deleting}
                            onClick={() =>
                              setConfirmDialog({
                                mode: 'single',
                                keyItem: item,
                                status,
                              })
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-lg border border-red-200 dark:border-red-900 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50"
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>Hapus Permanen</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Metadata Grid */}
                    <div className="pl-6 grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] text-zinc-600 dark:text-zinc-400">
                      <div>
                        <span className="text-zinc-500 block">Dibuat</span>
                        <span className="font-mono-tabular text-zinc-800 dark:text-zinc-200">
                          {formatDateId(item.created_at, timezone)}
                        </span>
                      </div>
                      <div>
                        <span className="text-zinc-500 block">Kedaluwarsa</span>
                        <span className="font-mono-tabular text-zinc-800 dark:text-zinc-200">
                          {item.expires_at ? formatDateId(item.expires_at, timezone) : 'Tidak kedaluwarsa'}
                        </span>
                      </div>
                      <div>
                        <span className="text-zinc-500 block">Terakhir Digunakan</span>
                        <span className="font-mono-tabular text-zinc-800 dark:text-zinc-200">
                          {item.last_used_at ? formatDateId(item.last_used_at, timezone) : 'Belum pernah'}
                        </span>
                      </div>
                    </div>

                    {/* Scopes & Optional Group Restriction & Revoked Timestamp */}
                    <div className="pl-6 space-y-1 text-[11px]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-zinc-500">Scopes:</span>
                        {scopes.length > 0 ? (
                          scopes.map((scope) => (
                            <span
                              key={scope}
                              className="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-800 font-mono-tabular text-[10px] text-zinc-700 dark:text-zinc-300"
                            >
                              {scope}
                            </span>
                          ))
                        ) : (
                          <span className="text-zinc-400">-</span>
                        )}
                      </div>
                      {groupIds.length > 0 && (
                        <p className="text-zinc-500">
                          Grup akun terbatas:{' '}
                          <span className="text-zinc-700 dark:text-zinc-300">
                            {groupIds.map((gid) => groupNameMap.get(gid) || gid).join(', ')}
                          </span>
                        </p>
                      )}
                      {item.revoked_at && (
                        <p className="text-red-600/90 dark:text-red-400/90 font-mono-tabular">
                          Dicabut pada: {formatDateId(item.revoked_at, timezone)}
                        </p>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Preserved API Usage Audit History */}
          <div className="pt-3 border-t border-zinc-200 dark:border-zinc-800 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold">Riwayat Audit Penggunaan API Terbaru</p>
              <span className="text-[11px] text-zinc-500">Dipertahankan meskipun API Key dihapus</span>
            </div>
            {activityLogs.length === 0 ? (
              <p className="text-xs text-zinc-500">Belum ada permintaan masuk dari agen eksternal.</p>
            ) : (
              <div className="max-h-48 overflow-y-auto divide-y divide-zinc-200 dark:divide-zinc-800 text-[11px] font-mono-tabular">
                {activityLogs.map((log) => (
                  <div key={log.id} className="py-1.5 flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-zinc-800 dark:text-zinc-200">
                        {log.method} {log.path}
                      </p>
                      <p className="text-[10px] text-zinc-500 font-sans truncate">
                        {log.key_name || 'API Key'}
                        {log.key_prefix ? ` (${log.key_prefix}••••)` : ''}
                        {log.key_deleted ? ' · kunci telah dihapus' : ''}
                        {' · '}
                        {formatDateId(log.created_at, timezone)}
                        {log.error_message ? ` · ${log.error_message}` : ''}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 ${
                        log.status_code >= 400 ? 'text-red-500' : 'text-emerald-600 dark:text-emerald-400'
                      }`}
                    >
                      {log.status_code} · {log.duration_ms ?? 0}ms
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Permanent Delete Confirmation Modal */}
      {confirmDialog && (
        <div
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="apikey-delete-dialog-title"
        >
          <div className="w-full max-w-md rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 p-5 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-4 h-4 text-red-600 dark:text-red-400" />
              </div>
              <div className="space-y-1 min-w-0">
                <h3 id="apikey-delete-dialog-title" className="text-sm font-semibold">
                  {confirmDialog.mode === 'single'
                    ? 'Hapus Permanen API Key?'
                    : 'Hapus Massal API Key Tidak Aktif?'}
                </h3>
                <p className="text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
                  {confirmDialog.mode === 'single' ? (
                    <>
                      Anda akan menghapus permanen API Key{' '}
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">
                        "{confirmDialog.keyItem.name}"
                      </span>{' '}
                      (<span className="font-mono-tabular">{confirmDialog.keyItem.key_prefix}••••</span> ·{' '}
                      {confirmDialog.status === 'revoked' ? 'Dicabut' : 'Kedaluwarsa'}). Tindakan ini tidak dapat
                      dibatalkan.
                    </>
                  ) : (
                    <>
                      Anda akan menghapus permanen{' '}
                      <span className="font-semibold text-zinc-900 dark:text-zinc-100">{confirmDialog.label}</span>.
                      API Key yang masih aktif tidak akan tersentuh. Tindakan ini tidak dapat dibatalkan.
                    </>
                  )}
                </p>
              </div>
            </div>

            {confirmDialog.mode === 'bulk' && confirmDialog.targetKeys.length > 0 && (
              <div className="max-h-36 overflow-y-auto rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-200 dark:divide-zinc-800 text-[11px]">
                {confirmDialog.targetKeys.map((k) => {
                  const st = resolveKeyStatus(k);
                  return (
                    <div key={k.id} className="px-3 py-1.5 flex items-center justify-between gap-2">
                      <span className="truncate font-medium">{k.name}</span>
                      <span className="font-mono-tabular text-zinc-500 shrink-0">
                        {k.key_prefix}•••• · {st === 'revoked' ? 'Dicabut' : 'Kedaluwarsa'}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            <p className="text-[11px] text-zinc-500 bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-lg p-2.5">
              Riwayat audit penggunaan REST API pada <span className="font-mono-tabular">api_activity_logs</span> tetap
              dipertahankan secara utuh setelah kunci dihapus.
            </p>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setConfirmDialog(null)}
                className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleConfirmPermanentDelete()}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{deleting ? 'Menghapus...' : 'Ya, Hapus Permanen'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
