import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileVideo,
  History,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDateId } from '../api';
import { PlatformIcon, StatusIndicator } from './PlatformIcons';
import type {
  LegacyJobCandidateItem,
  LegacyMediaCandidateItem,
  LegacyMigrationExecuteResponse,
  LegacyMigrationScanResponse,
  LegacyOwnershipEvidence,
  LegacyPostCandidateItem,
} from '../types';

function EvidenceBadges({ items }: { items: LegacyOwnershipEvidence[] }) {
  return (
    <div className="flex flex-wrap gap-1 mt-1">
      {items.map((ev, i) => (
        <span
          key={`${ev.code}-${i}`}
          className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium border ${
            ev.strength === 'strong'
              ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
              : ev.strength === 'supporting'
                ? 'bg-sky-50 dark:bg-sky-950/40 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-800'
                : 'bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
          }`}
        >
          {ev.label}
        </span>
      ))}
    </div>
  );
}

export function LegacyAgentMigrationPanel({
  agentId,
  agentName,
  timezone,
  onMigrationComplete,
}: {
  agentId: string;
  agentName: string;
  timezone: string;
  onMigrationComplete?: () => void;
}) {
  const [scan, setScan] = useState<LegacyMigrationScanResponse | null>(null);
  const [scanning, setScanning] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<LegacyMigrationExecuteResponse | null>(null);

  const [selectedMediaIds, setSelectedMediaIds] = useState<string[]>([]);
  const [selectedPostIds, setSelectedPostIds] = useState<string[]>([]);
  const [selectedJobIds, setSelectedJobIds] = useState<string[]>([]);
  const [includeRelated, setIncludeRelated] = useState(true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [activeBucketView, setActiveBucketView] = useState<'verified' | 'ambiguous' | 'audit'>('verified');

  const runScan = async () => {
    setScanning(true);
    setError(null);
    setConfirmOpen(false);
    try {
      const data = await apiRequest<LegacyMigrationScanResponse>(
        `/api/agents/${agentId}/legacy-migration/scan`
      );
      setScan(data);
      // Clear previous selection on rescan; never auto-select ambiguous records!
      setSelectedMediaIds([]);
      setSelectedPostIds([]);
      setSelectedJobIds([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memindai data historis.');
    } finally {
      setScanning(false);
    }
  };

  useEffect(() => {
    void runScan();
  }, [agentId]);

  const verifiedMedia = useMemo(
    () => (scan?.media || []).filter((m) => m.bucket === 'verified'),
    [scan]
  );
  const ambiguousMedia = useMemo(
    () => (scan?.media || []).filter((m) => m.bucket === 'ambiguous'),
    [scan]
  );
  const verifiedPosts = useMemo(
    () => (scan?.posts || []).filter((p) => p.bucket === 'verified'),
    [scan]
  );
  const ambiguousPosts = useMemo(
    () => (scan?.posts || []).filter((p) => p.bucket === 'ambiguous'),
    [scan]
  );
  const verifiedJobs = useMemo(
    () => (scan?.jobs || []).filter((j) => j.bucket === 'verified'),
    [scan]
  );
  const ambiguousJobs = useMemo(
    () => (scan?.jobs || []).filter((j) => j.bucket === 'ambiguous'),
    [scan]
  );

  const ambiguousIdSet = useMemo(() => {
    const s = new Set<string>();
    for (const m of ambiguousMedia) s.add(m.id);
    for (const p of ambiguousPosts) s.add(p.id);
    for (const j of ambiguousJobs) s.add(j.id);
    return s;
  }, [ambiguousMedia, ambiguousPosts, ambiguousJobs]);

  const totalSelected = selectedMediaIds.length + selectedPostIds.length + selectedJobIds.length;
  const selectedAmbiguousCount =
    selectedMediaIds.filter((id) => ambiguousIdSet.has(id)).length +
    selectedPostIds.filter((id) => ambiguousIdSet.has(id)).length +
    selectedJobIds.filter((id) => ambiguousIdSet.has(id)).length;

  const toggleId = (list: string[], id: string, setter: (next: string[]) => void) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const handleSelectAllVerified = () => {
    setSelectedMediaIds(Array.from(new Set([...selectedMediaIds, ...verifiedMedia.map((m) => m.id)])));
    setSelectedPostIds(Array.from(new Set([...selectedPostIds, ...verifiedPosts.map((p) => p.id)])));
    setSelectedJobIds(Array.from(new Set([...selectedJobIds, ...verifiedJobs.map((j) => j.id)])));
  };

  const handleClearSelection = () => {
    setSelectedMediaIds([]);
    setSelectedPostIds([]);
    setSelectedJobIds([]);
    setConfirmOpen(false);
  };

  const handleExecuteMigration = async () => {
    if (totalSelected === 0) return;
    setExecuting(true);
    setError(null);
    try {
      const res = await apiRequest<LegacyMigrationExecuteResponse>(
        `/api/agents/${agentId}/legacy-migration/execute`,
        {
          method: 'POST',
          body: JSON.stringify({
            mediaAssetIds: selectedMediaIds,
            postIds: selectedPostIds,
            publishJobIds: selectedJobIds,
            includeRelatedRecords: includeRelated,
            allowAmbiguous: selectedAmbiguousCount > 0,
          }),
        }
      );
      setResult(res);
      setConfirmOpen(false);
      await runScan();
      onMigrationComplete?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menjalankan migrasi data lama.');
    } finally {
      setExecuting(false);
    }
  };

  const renderMediaRow = (m: LegacyMediaCandidateItem) => (
    <label
      key={m.id}
      className="flex items-start gap-2.5 p-2.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs cursor-pointer hover:border-yellow-400/60"
    >
      <input
        type="checkbox"
        className="mt-1"
        checked={selectedMediaIds.includes(m.id)}
        onChange={() => toggleId(selectedMediaIds, m.id, setSelectedMediaIds)}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <FileVideo className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
          <span className="font-semibold truncate">{m.original_filename}</span>
          <span className="text-[11px] text-zinc-500 font-mono">{m.id.slice(0, 8)}</span>
          <span className="text-[11px] text-zinc-500">
            {formatBytes(m.file_size_bytes)} · {m.relatedPostCount} post · {m.relatedJobCount} job
          </span>
        </div>
        {m.caption && <p className="text-[11px] text-zinc-600 dark:text-zinc-400 truncate mt-0.5">{m.caption}</p>}
        <p className="text-[10px] text-zinc-500 mt-0.5">
          Dibuat: {formatDateId(m.created_at, timezone)}
          {m.targetAccountNames.length > 0 ? ` · Akun: ${m.targetAccountNames.join(', ')}` : ''}
        </p>
        <EvidenceBadges items={m.evidence} />
      </div>
    </label>
  );

  const renderPostRow = (p: LegacyPostCandidateItem) => (
    <label
      key={p.id}
      className="flex items-start gap-2.5 p-2.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs cursor-pointer hover:border-yellow-400/60"
    >
      <input
        type="checkbox"
        className="mt-1"
        checked={selectedPostIds.includes(p.id)}
        onChange={() => toggleId(selectedPostIds, p.id, setSelectedPostIds)}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold truncate">{p.universal_caption || p.title || 'Tanpa caption'}</span>
          <span className="text-[11px] text-zinc-500 font-mono">Post {p.id.slice(0, 8)}</span>
          <span className="text-[11px] text-zinc-500">{p.jobCount} job</span>
        </div>
        <p className="text-[10px] text-zinc-500 mt-0.5">
          Dibuat: {formatDateId(p.created_at, timezone)} · Mode: {p.schedule_mode}
          {p.targetAccounts.length > 0
            ? ` · Tujuan: ${p.targetAccounts.map((t) => `${t.display_name} (${t.platform})`).join(', ')}`
            : ''}
        </p>
        <EvidenceBadges items={p.evidence} />
      </div>
    </label>
  );

  const renderJobRow = (j: LegacyJobCandidateItem) => (
    <label
      key={j.id}
      className="flex items-start gap-2.5 p-2.5 rounded-lg bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs cursor-pointer hover:border-yellow-400/60"
    >
      <input
        type="checkbox"
        className="mt-1"
        checked={selectedJobIds.includes(j.id)}
        onChange={() => toggleId(selectedJobIds, j.id, setSelectedJobIds)}
      />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <PlatformIcon platform={j.platform} className="w-3.5 h-3.5 shrink-0" />
          <span className="font-semibold truncate">{j.account_name}</span>
          <StatusIndicator status={j.status} />
          <span className="text-[11px] text-zinc-500 font-mono">Job {j.id.slice(0, 8)}</span>
        </div>
        <p className="text-[11px] text-zinc-600 dark:text-zinc-400 truncate mt-0.5">{j.post_title}</p>
        <p className="text-[10px] text-zinc-500 mt-0.5">
          Dibuat: {formatDateId(j.created_at, timezone)} · Jadwal: {formatDateId(j.scheduled_for, timezone)}
        </p>
        <EvidenceBadges items={j.evidence} />
      </div>
    </label>
  );

  return (
    <div className="space-y-4">
      {/* Header & Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-bold flex items-center gap-1.5">
            <Database className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
            <span>Migrasi Data Lama ke {agentName}</span>
          </h4>
          <p className="text-[11px] text-zinc-500">
            Menautkan kepemilikan media, post, dan publish job historis (pra-upgrade Multi-Agent) tanpa menduplikasi file R2, tanpa mengubah ID, dan tanpa menyentuh Upload Manual.
          </p>
        </div>
        <button
          type="button"
          disabled={scanning}
          onClick={() => void runScan()}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 self-start"
        >
          {scanning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
          <span>{scanning ? 'Memindai...' : 'Pindai Data Lama'}</span>
        </button>
      </div>

      {error && (
        <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {result && (
        <div className="p-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs text-emerald-800 dark:text-emerald-200 space-y-1">
          <div className="flex items-center gap-1.5 font-semibold">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
            <span>Migrasi Data Lama Selesai (Idempoten & Tercatat di Audit Log)</span>
          </div>
          <p>{result.summary}</p>
          <p className="text-[11px] font-mono">
            Dimigrasikan: {result.migrated.mediaCount} media, {result.migrated.postsCount} post, {result.migrated.jobsCount} job ·
            Audit ID: {result.auditLogId.slice(0, 8)}
          </p>
        </div>
      )}

      {scanning && !scan ? (
        <div className="py-8 text-center text-xs text-zinc-500 flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Memindai media_assets, posts, publish_jobs, dan api_activity_logs...</span>
        </div>
      ) : scan ? (
        <>
          {/* Summary Stats */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
            <div className="p-2.5 rounded-lg bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900/50">
              <p className="text-[11px] text-emerald-700 dark:text-emerald-300">Terverifikasi (Siap)</p>
              <p className="text-sm font-bold font-mono">
                {scan.summary.verifiedMediaCount} media · {scan.summary.verifiedJobsCount} job
              </p>
            </div>
            <div className="p-2.5 rounded-lg bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/50">
              <p className="text-[11px] text-amber-800 dark:text-amber-300">Ambigu (Tinjauan Manual)</p>
              <p className="text-sm font-bold font-mono">
                {scan.summary.ambiguousMediaCount} media · {scan.summary.ambiguousJobsCount} job
              </p>
            </div>
            <div className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
              <p className="text-[11px] text-zinc-500">Upload Manual (Terlindungi)</p>
              <p className="text-sm font-bold font-mono">
                {scan.summary.protectedManualMediaCount} media · {scan.summary.protectedManualJobsCount} job
              </p>
            </div>
            <div className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
              <p className="text-[11px] text-zinc-500">Sudah Dimiliki Agen Ini</p>
              <p className="text-sm font-bold font-mono">
                {scan.summary.alreadyAssignedMediaCount} media · {scan.summary.alreadyAssignedJobsCount} job
              </p>
            </div>
          </div>

          {/* Selection Action Bar */}
          <div className="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={verifiedMedia.length + verifiedPosts.length + verifiedJobs.length === 0}
                onClick={handleSelectAllVerified}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold disabled:opacity-40"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Pilih Semua Terverifikasi</span>
              </button>
              <button
                type="button"
                disabled={totalSelected === 0}
                onClick={handleClearSelection}
                className="px-2.5 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40"
              >
                Bersihkan Pilihan ({totalSelected})
              </button>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-zinc-600 dark:text-zinc-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeRelated}
                  onChange={(e) => setIncludeRelated(e.target.checked)}
                />
                <span>Sertakan post/job non-manual terkait otomatis</span>
              </label>
            </div>
            <button
              type="button"
              disabled={totalSelected === 0 || executing}
              onClick={() => setConfirmOpen(true)}
              className="px-3.5 py-1.5 rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 font-semibold disabled:opacity-40"
            >
              Migrasikan Terpilih ({totalSelected})
            </button>
          </div>

          {/* Confirmation Dialog Box */}
          {confirmOpen && (
            <div className="p-4 rounded-xl bg-amber-50 dark:bg-yellow-950/30 border border-amber-300 dark:border-yellow-700 space-y-2.5 text-xs">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-yellow-400 shrink-0 mt-0.5" />
                <div className="space-y-1">
                  <p className="font-bold">Konfirmasi Migrasi Kepemilikan ke {agentName}</p>
                  <p>
                    Anda akan menautkan <strong>{selectedMediaIds.length} media</strong>,{' '}
                    <strong>{selectedPostIds.length} post</strong>, dan{' '}
                    <strong>{selectedJobIds.length} publish job</strong> ke agen <strong>{agentName}</strong>.
                  </p>
                  {selectedAmbiguousCount > 0 && (
                    <p className="text-amber-900 dark:text-yellow-300 font-medium">
                      Perhatian: {selectedAmbiguousCount} rekord di antaranya berstatus Ambigu dan dipilih secara manual oleh Anda.
                    </p>
                  )}
                  <p className="text-[11px] text-zinc-600 dark:text-zinc-400">
                    Jaminan keamanan: ID aset, object key R2, timestamp asli, riwayat publikasi, jadwal aktif, kredensial OAuth, API Key, serta Upload Manual tidak akan diubah atau diduplikasi.
                  </p>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  disabled={executing}
                  onClick={() => setConfirmOpen(false)}
                  className="px-3 py-1.5 rounded-lg border border-zinc-300 dark:border-zinc-700"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={executing}
                  onClick={() => void handleExecuteMigration()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 font-semibold disabled:opacity-50"
                >
                  {executing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>{executing ? 'Memigrasikan...' : 'Ya, Jalankan Migrasi'}</span>
                </button>
              </div>
            </div>
          )}

          {/* Sub-tabs: Verified / Ambiguous / Audit Log */}
          <div className="flex flex-wrap gap-1.5 border-b border-zinc-200 dark:border-zinc-800 pb-2">
            {[
              {
                id: 'verified',
                label: `Terverifikasi (${verifiedMedia.length + verifiedPosts.length + verifiedJobs.length})`,
                Icon: ShieldCheck,
              },
              {
                id: 'ambiguous',
                label: `Ambigu / Tinjauan Manual (${ambiguousMedia.length + ambiguousPosts.length + ambiguousJobs.length})`,
                Icon: ShieldAlert,
              },
              {
                id: 'audit',
                label: `Audit Log Migrasi (${scan.auditLogs.length})`,
                Icon: History,
              },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveBucketView(t.id as typeof activeBucketView)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg ${
                  activeBucketView === t.id
                    ? 'bg-yellow-400/20 text-zinc-950 dark:text-yellow-300 border border-yellow-400/50'
                    : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800 border border-transparent'
                }`}
              >
                <t.Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            ))}
          </div>

          {activeBucketView === 'verified' && (
            <div className="space-y-3">
              {verifiedMedia.length + verifiedPosts.length + verifiedJobs.length === 0 ? (
                <p className="text-xs text-zinc-500 py-5 text-center">
                  Tidak ada rekord historis terverifikasi yang belum ditetapkan untuk agen ini. Periksa tab Ambigu jika ada rekord lama tanpa api_key_id.
                </p>
              ) : (
                <>
                  {verifiedMedia.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                        Media Assets Terverifikasi ({verifiedMedia.length})
                      </p>
                      <div className="space-y-1.5 max-h-60 overflow-y-auto">{verifiedMedia.map(renderMediaRow)}</div>
                    </div>
                  )}
                  {verifiedPosts.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                        Posts Terverifikasi ({verifiedPosts.length})
                      </p>
                      <div className="space-y-1.5 max-h-48 overflow-y-auto">{verifiedPosts.map(renderPostRow)}</div>
                    </div>
                  )}
                  {verifiedJobs.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                        Publish Jobs Terverifikasi ({verifiedJobs.length})
                      </p>
                      <div className="space-y-1.5 max-h-60 overflow-y-auto">{verifiedJobs.map(renderJobRow)}</div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {activeBucketView === 'ambiguous' && (
            <div className="space-y-3">
              <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/60 text-[11px] text-amber-800 dark:text-amber-300">
                Rekord di bawah tidak memiliki bukti langsung <span className="font-mono">api_key_id</span> atau memiliki akun tujuan yang tumpang tindih. Rekord ini tetap tidak ditetapkan sampai Anda meninjaunya dan mencentangnya secara eksplisit.
              </div>
              {ambiguousMedia.length + ambiguousPosts.length + ambiguousJobs.length === 0 ? (
                <p className="text-xs text-zinc-500 py-5 text-center">Tidak ada rekord historis ambigu.</p>
              ) : (
                <>
                  {ambiguousMedia.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                        Media Assets Ambigu ({ambiguousMedia.length})
                      </p>
                      <div className="space-y-1.5 max-h-60 overflow-y-auto">{ambiguousMedia.map(renderMediaRow)}</div>
                    </div>
                  )}
                  {ambiguousPosts.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                        Posts Ambigu ({ambiguousPosts.length})
                      </p>
                      <div className="space-y-1.5 max-h-48 overflow-y-auto">{ambiguousPosts.map(renderPostRow)}</div>
                    </div>
                  )}
                  {ambiguousJobs.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                        Publish Jobs Ambigu ({ambiguousJobs.length})
                      </p>
                      <div className="space-y-1.5 max-h-60 overflow-y-auto">{ambiguousJobs.map(renderJobRow)}</div>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {activeBucketView === 'audit' && (
            <div className="space-y-2">
              {scan.auditLogs.length === 0 ? (
                <p className="text-xs text-zinc-500 py-5 text-center">Belum ada riwayat migrasi data lama.</p>
              ) : (
                scan.auditLogs.map((log) => (
                  <div
                    key={log.id}
                    className="p-2.5 rounded-lg bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-emerald-700 dark:text-emerald-400 inline-flex items-center gap-1">
                        <RefreshCw className="w-3 h-3" />
                        <span>Audit Migrasi</span>
                      </span>
                      <span className="text-[11px] text-zinc-500">{formatDateId(log.created_at, timezone)}</span>
                    </div>
                    <p className="text-[11px]">{log.summary}</p>
                  </div>
                ))
              )}
            </div>
          )}
        </>
      ) : null}
    </div>
  );
}
