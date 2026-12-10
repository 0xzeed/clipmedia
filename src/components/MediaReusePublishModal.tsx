import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Film,
  Info,
  Loader2,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import { apiRequest, formatBytes, formatDurationSec } from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from './PlatformIcons';
import { PublishingTextPreview } from './PublishingTextPreview';
import type {
  AccountGroup,
  CaptionTemplate,
  MediaLibraryItem,
  PageId,
  PlatformId,
  SocialAccount,
} from '../types';

export function MediaReusePublishModal({
  item,
  onClose,
  onPublished,
  onNavigate,
}: {
  item: MediaLibraryItem;
  onClose: () => void;
  onPublished: (message: string) => void;
  onNavigate: (page: PageId) => void;
}) {
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [templates, setTemplates] = useState<CaptionTemplate[]>([]);
  const [loading, setLoading] = useState(true);

  // Content fields (simplified: Caption + Hashtags only)
  const [universalCaption, setUniversalCaption] = useState(item.caption || '');
  const [hashtags, setHashtags] = useState(item.hashtags || '');
  const [useCustomCaptions, setUseCustomCaptions] = useState(false);
  const [platformCaptions, setPlatformCaptions] = useState<Partial<Record<PlatformId, string>>>({});

  // Target selection
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const [onlyFailedMode, setOnlyFailedMode] = useState(false);

  // Privacy & Schedule
  const [privacyStatus, setPrivacyStatus] = useState<'public' | 'unlisted' | 'private' | 'followers_only'>('public');
  const [scheduleMode, setScheduleMode] = useState<'now' | 'scheduled'>('now');
  const [scheduledAtLocal, setScheduledAtLocal] = useState(() => {
    const dt = new Date(Date.now() + 3600 * 1000);
    dt.setMinutes(0, 0, 0);
    return new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });

  // Platform-specific options
  const [ytMadeForKids, setYtMadeForKids] = useState(false);
  const [igShareToFeed, setIgShareToFeed] = useState(true);
  const [ttDisableComment, setTtDisableComment] = useState(false);
  const [ttDisableDuet, setTtDisableDuet] = useState(false);
  const [ttDisableStitch, setTtDisableStitch] = useState(false);

  // Guards & confirmation
  const [confirmRepublish, setConfirmRepublish] = useState(false);
  const [finalConfirmed, setFinalConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successInfo, setSuccessInfo] = useState<{ message: string; jobCount: number } | null>(null);

  useEffect(() => {
    const load = async () => {
      setLoading(true);
      try {
        const [accRes, setRes] = await Promise.all([
          apiRequest<{ accounts: SocialAccount[]; groups: AccountGroup[] }>('/api/accounts'),
          apiRequest<{ templates: CaptionTemplate[] }>('/api/settings'),
        ]);
        const accList = Array.isArray(accRes.accounts) ? accRes.accounts : [];
        setAccounts(accList);
        setGroups(Array.isArray(accRes.groups) ? accRes.groups : []);
        setTemplates(Array.isArray(setRes.templates) ? setRes.templates : []);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Gagal memuat daftar akun sosial media.');
      } finally {
        setLoading(false);
      }
    };
    void load();
  }, []);

  // Derive per-account historical status from item.platformSummaries
  const summaryByAccount = useMemo(() => {
    const map = new Map<string, (typeof item.platformSummaries)[number]>();
    for (const s of item.platformSummaries || []) {
      map.set(s.accountId, s);
    }
    return map;
  }, [item.platformSummaries]);

  const activeAccountIds = useMemo(() => {
    const activeStatuses = new Set([
      'Queued',
      'Scheduled',
      'Uploading',
      'Creating Container',
      'Processing',
      'Ready to Publish',
      'Publishing',
      'Retry Scheduled',
    ]);
    const set = new Set<string>();
    for (const s of item.platformSummaries || []) {
      if (activeStatuses.has(s.latestStatus)) set.add(s.accountId);
    }
    return set;
  }, [item.platformSummaries]);

  const failedAccountIds = useMemo(() => {
    const ids: string[] = [];
    for (const s of item.platformSummaries || []) {
      if (s.latestStatus === 'Failed' || s.latestStatus === 'Action Required') {
        ids.push(s.accountId);
      }
    }
    return ids;
  }, [item.platformSummaries]);

  const publishedAccountIds = useMemo(() => {
    const set = new Set<string>();
    for (const s of item.platformSummaries || []) {
      if (s.latestStatus === 'Published') set.add(s.accountId);
    }
    return set;
  }, [item.platformSummaries]);

  const selectedAccounts = useMemo(
    () => accounts.filter((a) => selectedAccountIds.includes(a.id)),
    [accounts, selectedAccountIds]
  );

  const selectedAlreadyPublished = useMemo(
    () => selectedAccounts.filter((a) => publishedAccountIds.has(a.id)),
    [selectedAccounts, publishedAccountIds]
  );

  const selectedPlatforms = useMemo(
    () => Array.from(new Set(selectedAccounts.map((a) => a.platform))),
    [selectedAccounts]
  );

  const hasTikTokSelected = selectedPlatforms.includes('tiktok');

  const toggleAccount = (accId: string) => {
    if (activeAccountIds.has(accId)) return;
    setOnlyFailedMode(false);
    setFinalConfirmed(false);
    setSelectedAccountIds((prev) =>
      prev.includes(accId) ? prev.filter((id) => id !== accId) : [...prev, accId]
    );
  };

  const selectFailedOnly = () => {
    const eligibleFailed = failedAccountIds.filter(
      (id) => !activeAccountIds.has(id) && accounts.some((a) => a.id === id)
    );
    setSelectedAccountIds(eligibleFailed);
    setOnlyFailedMode(true);
    setConfirmRepublish(false);
    setFinalConfirmed(false);
  };

  const toggleGroup = (group: AccountGroup) => {
    const memberIds = (group.memberIds || []).filter((id) => !activeAccountIds.has(id));
    if (memberIds.length === 0) return;
    setOnlyFailedMode(false);
    setFinalConfirmed(false);
    const allSelected = memberIds.every((id) => selectedAccountIds.includes(id));
    if (allSelected) {
      setSelectedAccountIds((prev) => prev.filter((id) => !memberIds.includes(id)));
    } else {
      setSelectedAccountIds((prev) => Array.from(new Set([...prev, ...memberIds])));
    }
  };

  const applyTemplate = (tpl: CaptionTemplate) => {
    setUniversalCaption(tpl.caption_body || '');
    if (tpl.hashtags) setHashtags(tpl.hashtags);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (selectedAccountIds.length === 0) {
      setError('Pilih minimal satu akun media sosial tujuan.');
      return;
    }
    if (selectedAlreadyPublished.length > 0 && !confirmRepublish) {
      setError('Centang konfirmasi publikasi ulang untuk akun yang sudah pernah mempublikasikan video ini.');
      return;
    }
    if (!finalConfirmed) {
      setError('Centang konfirmasi akhir sebelum mengirim tugas ke antrean publikasi.');
      return;
    }

    let scheduledAtIso: string | undefined;
    if (scheduleMode === 'scheduled') {
      const dt = new Date(scheduledAtLocal);
      if (Number.isNaN(dt.getTime())) {
        setError('Format waktu jadwal tidak valid.');
        return;
      }
      scheduledAtIso = dt.toISOString();
    }

    const platformOptions: Record<string, Record<string, unknown>> = {
      youtube: { madeForKids: ytMadeForKids },
      instagram: { shareToFeed: igShareToFeed },
      tiktok: {
        disableComment: ttDisableComment,
        disableDuet: ttDisableDuet,
        disableStitch: ttDisableStitch,
      },
      facebook: {},
    };

    const cleanedCustomCaptions: Record<string, string> = {};
    if (useCustomCaptions) {
      for (const [p, val] of Object.entries(platformCaptions)) {
        if (val && val.trim()) cleanedCustomCaptions[p] = val.trim();
      }
    }

    setSubmitting(true);
    try {
      const res = await apiRequest<{
        ok: boolean;
        message: string;
        jobs: Array<{ id: string }>;
      }>(`/api/media/${item.id}/publish`, {
        method: 'POST',
        body: JSON.stringify({
          universalCaption,
          hashtags,
          platformCaptions: cleanedCustomCaptions,
          platformOptions,
          accountIds: selectedAccountIds,
          onlyFailedPlatforms: onlyFailedMode,
          privacyStatus,
          scheduleMode,
          scheduledAt: scheduledAtIso,
          confirmRepublish,
        }),
      });

      const msg =
        res.message ||
        `Berhasil membuat ${res.jobs?.length || selectedAccountIds.length} tugas publikasi tanpa mengunggah ulang.`;
      setSuccessInfo({ message: msg, jobCount: res.jobs?.length || selectedAccountIds.length });
      onPublished(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat tugas publikasi.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/75 backdrop-blur-xs">
      <div className="relative w-full max-w-3xl max-h-[92vh] rounded-2xl bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="text-base font-bold tracking-tight flex items-center gap-2">
              <Send className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
              <span>Publikasikan / Jadwalkan Video Tersimpan</span>
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Menggunakan ulang file langsung dari {item.storageProvider === 'r2' ? 'Cloudflare R2' : 'penyimpanan lokal'} tanpa unggah ulang.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup modal publikasi"
            className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        {successInfo ? (
          <div className="p-8 text-center space-y-4">
            <div className="w-12 h-12 rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <h3 className="text-base font-bold">Tugas Publikasi Dibuat</h3>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">{successInfo.message}</p>
            </div>
            <div className="flex items-center justify-center gap-2 pt-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Kembali ke Pustaka Media
              </button>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onNavigate('queue');
                }}
                className="px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950"
              >
                Buka Antrean Publikasi
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="flex-1 flex flex-col min-h-0">
            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {/* Selected Media Card */}
              <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center gap-3.5">
                <div className="w-14 h-20 rounded-lg overflow-hidden bg-zinc-950 border border-zinc-800 flex items-center justify-center shrink-0">
                  {item.thumbnailUrl ? (
                    <img src={item.thumbnailUrl} alt={item.title} className="w-full h-full object-cover" />
                  ) : (
                    <Film className="w-5 h-5 text-zinc-500" />
                  )}
                </div>
                <div className="min-w-0 flex-1 space-y-1">
                  <p className="text-sm font-semibold truncate">{item.title}</p>
                  <p className="text-xs text-zinc-500 font-mono-tabular truncate">
                    {item.originalFilename} · {formatBytes(item.fileSizeBytes)}
                    {item.durationSeconds ? ` · ${formatDurationSec(item.durationSeconds)}` : ''}
                    {item.aspectRatio ? ` · ${item.aspectRatio}` : ''}
                  </p>
                  <p className="text-[11px] text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                    <Sparkles className="w-3 h-3" />
                    <span>Siap dipakai ulang dari penyimpanan tanpa re-upload</span>
                  </p>
                </div>
              </div>

              {error && (
                <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              {/* Target Accounts */}
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <label className="text-xs font-semibold">
                      Pilih Akun Media Sosial Tujuan
                    </label>
                    <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-yellow-400/20 text-amber-800 dark:text-yellow-300 font-mono-tabular">
                      {selectedAccountIds.length} akun dipilih
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {accounts.length > 0 && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setOnlyFailedMode(false);
                            setFinalConfirmed(false);
                            setSelectedAccountIds(
                              accounts.filter((a) => !activeAccountIds.has(a.id)).map((a) => a.id)
                            );
                          }}
                          className="text-[11px] font-medium text-amber-700 dark:text-yellow-400 hover:underline"
                        >
                          Pilih Semua
                        </button>
                        <span className="text-zinc-300 dark:text-zinc-700">|</span>
                        <button
                          type="button"
                          onClick={() => {
                            setOnlyFailedMode(false);
                            setFinalConfirmed(false);
                            setSelectedAccountIds([]);
                          }}
                          className="text-[11px] text-zinc-500 hover:underline"
                        >
                          Bersihkan
                        </button>
                      </>
                    )}
                    {failedAccountIds.length > 0 && (
                      <button
                        type="button"
                        onClick={selectFailedOnly}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium rounded-md border border-amber-300 dark:border-yellow-700 bg-amber-50 dark:bg-yellow-950/30 text-amber-800 dark:text-yellow-300 hover:bg-amber-100 dark:hover:bg-yellow-900/40"
                      >
                        <RefreshCw className="w-3 h-3" />
                        <span>Hanya Gagal ({failedAccountIds.length})</span>
                      </button>
                    )}
                  </div>
                </div>

                {groups.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-zinc-500 mr-1">Grup:</span>
                    {groups.map((g) => (
                      <button
                        key={g.id}
                        type="button"
                        onClick={() => toggleGroup(g)}
                        className="px-2 py-1 text-[11px] rounded-md border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-900 hover:border-yellow-400"
                      >
                        {g.name} ({g.memberIds?.length || 0})
                      </button>
                    ))}
                  </div>
                )}

                {loading ? (
                  <div className="py-6 text-center text-xs text-zinc-500 flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Memuat akun terhubung...</span>
                  </div>
                ) : accounts.length === 0 ? (
                  <div className="p-4 rounded-xl border border-zinc-200 dark:border-zinc-800 text-center space-y-2">
                    <p className="text-xs text-zinc-500">Belum ada akun media sosial yang terhubung.</p>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onNavigate('accounts');
                      }}
                      className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700"
                    >
                      Hubungkan Akun Sosial
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {accounts.map((acc) => {
                      const summary = summaryByAccount.get(acc.id);
                      const isActive = activeAccountIds.has(acc.id);
                      const isPublished = publishedAccountIds.has(acc.id);
                      const isFailed =
                        summary?.latestStatus === 'Failed' || summary?.latestStatus === 'Action Required';
                      const checked = selectedAccountIds.includes(acc.id);

                      return (
                        <button
                          key={acc.id}
                          type="button"
                          disabled={isActive}
                          onClick={() => toggleAccount(acc.id)}
                          className={`p-3 rounded-xl border text-left transition-colors flex items-start justify-between gap-2 ${
                            isActive
                              ? 'opacity-50 cursor-not-allowed border-zinc-200 dark:border-zinc-800 bg-zinc-100 dark:bg-zinc-900/40'
                              : checked
                                ? 'border-yellow-400 bg-yellow-400/10'
                                : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:border-zinc-400 dark:hover:border-zinc-600'
                          }`}
                        >
                          <div className="flex items-start gap-2.5 min-w-0">
                            <PlatformIcon platform={acc.platform} className="w-4 h-4 shrink-0 mt-0.5" />
                            <div className="min-w-0">
                              <p className="text-xs font-semibold truncate">{acc.display_name}</p>
                              <p className="text-[11px] text-zinc-500 truncate">
                                {platformLabel(acc.platform)}
                                {acc.username ? ` · @${acc.username}` : ''}
                              </p>
                              <div className="flex flex-wrap items-center gap-1 mt-1">
                                <StatusIndicator status={acc.connection_status} />
                                {(acc.groupNames || []).map((gn, idx) => (
                                  <span
                                    key={`${acc.id}-rg-${idx}`}
                                    className="px-1.5 py-0.5 text-[10px] rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400"
                                  >
                                    {gn}
                                  </span>
                                ))}
                              </div>
                              {isActive && (
                                <p className="text-[10px] text-amber-600 dark:text-yellow-400 mt-0.5">
                                  Sedang diproses/terjadwal ({summary?.latestStatus})
                                </p>
                              )}
                              {!isActive && isPublished && (
                                <p className="text-[10px] text-emerald-600 dark:text-emerald-400 mt-0.5">
                                  Sudah pernah terpublikasi
                                </p>
                              )}
                              {!isActive && isFailed && (
                                <p className="text-[10px] text-red-600 dark:text-red-400 mt-0.5">
                                  Gagal sebelumnya — siap dicoba ulang
                                </p>
                              )}
                            </div>
                          </div>
                          <input
                            type="checkbox"
                            readOnly
                            checked={checked}
                            disabled={isActive}
                            className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                          />
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Metadata & Caption */}
              <div className="space-y-3 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-semibold">Caption & Tagar (Hashtags)</label>
                  {templates.length > 0 && (
                    <select
                      defaultValue=""
                      onChange={(e) => {
                        const found = templates.find((t) => t.id === e.target.value);
                        if (found) applyTemplate(found);
                      }}
                      className="px-2 py-1 text-[11px] rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                    >
                      <option value="">Terapkan Template Caption...</option>
                      {templates.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-zinc-600 dark:text-zinc-400">Caption</label>
                  <textarea
                    rows={3}
                    value={universalCaption}
                    onChange={(e) => setUniversalCaption(e.target.value)}
                    placeholder="Tulis caption untuk semua platform..."
                    className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
                  />
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-zinc-600 dark:text-zinc-400">Tagar (Hashtags)</label>
                  <input
                    type="text"
                    value={hashtags}
                    onChange={(e) => setHashtags(e.target.value)}
                    placeholder="#shorts #reels #tiktok"
                    className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
                  />
                </div>

                <PublishingTextPreview
                  caption={universalCaption}
                  hashtags={hashtags}
                  fallbackLabel={item.originalFilename}
                  showYouTubeTitle={selectedPlatforms.length === 0 || selectedPlatforms.includes('youtube')}
                />

                {selectedPlatforms.length > 0 && (
                  <div className="space-y-2">
                    <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={useCustomCaptions}
                        onChange={(e) => setUseCustomCaptions(e.target.checked)}
                        className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                      />
                      <span>Gunakan caption khusus per platform</span>
                    </label>
                    {useCustomCaptions && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        {selectedPlatforms.map((plat) => (
                          <div key={plat} className="space-y-1">
                            <span className="text-[11px] font-medium text-zinc-500">
                              Caption {platformLabel(plat)}
                            </span>
                            <textarea
                              rows={2}
                              value={platformCaptions[plat] || ''}
                              onChange={(e) =>
                                setPlatformCaptions((prev) => ({ ...prev, [plat]: e.target.value }))
                              }
                              placeholder="Kosongkan untuk memakai caption utama"
                              className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
                            />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Privacy, Schedule & Platform Options */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 border-t border-zinc-200 dark:border-zinc-800">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold">Privasi Publikasi</label>
                  <select
                    value={privacyStatus}
                    onChange={(e) =>
                      setPrivacyStatus(
                        e.target.value as 'public' | 'unlisted' | 'private' | 'followers_only'
                      )
                    }
                    className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900"
                  >
                    <option value="public">Publik (Semua orang)</option>
                    <option value="unlisted">Tidak Terdaftar (YouTube Unlisted)</option>
                    <option value="followers_only">Hanya Pengikut (TikTok)</option>
                    <option value="private">Privat (Hanya Saya)</option>
                  </select>
                </div>

                <div className="space-y-1.5">
                  <label className="text-xs font-semibold">Waktu Publikasi</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setScheduleMode('now')}
                      className={`px-3 py-2 text-xs font-medium rounded-lg border ${
                        scheduleMode === 'now'
                          ? 'border-yellow-400 bg-yellow-400/15 text-zinc-950 dark:text-yellow-300'
                          : 'border-zinc-200 dark:border-zinc-800'
                      }`}
                    >
                      Publikasikan Sekarang
                    </button>
                    <button
                      type="button"
                      onClick={() => setScheduleMode('scheduled')}
                      className={`inline-flex items-center justify-center gap-1 px-3 py-2 text-xs font-medium rounded-lg border ${
                        scheduleMode === 'scheduled'
                          ? 'border-yellow-400 bg-yellow-400/15 text-zinc-950 dark:text-yellow-300'
                          : 'border-zinc-200 dark:border-zinc-800'
                      }`}
                    >
                      <CalendarClock className="w-3.5 h-3.5" />
                      <span>Jadwalkan</span>
                    </button>
                  </div>
                  {scheduleMode === 'scheduled' && (
                    <input
                      type="datetime-local"
                      value={scheduledAtLocal}
                      onChange={(e) => setScheduledAtLocal(e.target.value)}
                      className="w-full mt-2 px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 font-mono-tabular"
                    />
                  )}
                </div>
              </div>

              {/* Platform-specific options */}
              {selectedPlatforms.length > 0 && (
                <div className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-900/60 border border-zinc-200 dark:border-zinc-800 space-y-2.5 text-xs">
                  <p className="font-semibold text-zinc-700 dark:text-zinc-200">Opsi Khusus Platform</p>
                  <div className="flex flex-wrap gap-4">
                    {selectedPlatforms.includes('youtube') && (
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={ytMadeForKids}
                          onChange={(e) => setYtMadeForKids(e.target.checked)}
                          className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                        />
                        <span>YouTube: Dibuat untuk Anak-anak</span>
                      </label>
                    )}
                    {selectedPlatforms.includes('instagram') && (
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={igShareToFeed}
                          onChange={(e) => setIgShareToFeed(e.target.checked)}
                          className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                        />
                        <span>Instagram Reels: Bagikan juga ke Feed</span>
                      </label>
                    )}
                    {hasTikTokSelected && (
                      <>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={ttDisableComment}
                            onChange={(e) => setTtDisableComment(e.target.checked)}
                            className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                          />
                          <span>TikTok: Nonaktifkan Komentar</span>
                        </label>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={ttDisableDuet}
                            onChange={(e) => setTtDisableDuet(e.target.checked)}
                            className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                          />
                          <span>TikTok: Nonaktifkan Duet</span>
                        </label>
                        <label className="inline-flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={ttDisableStitch}
                            onChange={(e) => setTtDisableStitch(e.target.checked)}
                            className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                          />
                          <span>TikTok: Nonaktifkan Stitch</span>
                        </label>
                      </>
                    )}
                  </div>
                  {hasTikTokSelected && (
                    <div className="p-2.5 rounded-lg bg-sky-50 dark:bg-sky-950/30 border border-sky-200 dark:border-sky-900/50 text-[11px] text-sky-800 dark:text-sky-300 flex items-start gap-2">
                      <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>
                        Catatan TikTok Sandbox / Aplikasi Belum Diaudit: publikasi langsung mungkin dibatasi ke mode privat (SELF_ONLY) atau dikirim ke Inbox Draft sesuai kebijakan aplikasi TikTok Anda.
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Republish Warning Guard */}
              {selectedAlreadyPublished.length > 0 && (
                <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-yellow-950/30 border border-amber-300 dark:border-yellow-800 space-y-2 text-xs">
                  <p className="font-semibold text-amber-900 dark:text-yellow-300 flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4 shrink-0" />
                    <span>Peringatan Publikasi Ulang</span>
                  </p>
                  <p className="text-amber-800 dark:text-yellow-200/80">
                    Video ini sudah pernah dipublikasikan ke:{' '}
                    <strong>
                      {selectedAlreadyPublished
                        .map((a) => `${a.display_name} (${platformLabel(a.platform)})`)
                        .join(', ')}
                    </strong>
                    .
                  </p>
                  <label className="inline-flex items-center gap-2 font-medium cursor-pointer text-amber-950 dark:text-yellow-200">
                    <input
                      type="checkbox"
                      checked={confirmRepublish}
                      onChange={(e) => setConfirmRepublish(e.target.checked)}
                      className="rounded border-amber-400 text-yellow-400"
                    />
                    <span>Saya memahami dan ingin mempublikasikan ulang ke akun tersebut</span>
                  </label>
                </div>
              )}

              {/* Final Confirmation */}
              <label className="p-3.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/70 flex items-start gap-2.5 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={finalConfirmed}
                  onChange={(e) => setFinalConfirmed(e.target.checked)}
                  className="mt-0.5 rounded border-zinc-300 dark:border-zinc-700 text-yellow-400"
                />
                <span>
                  Saya mengonfirmasi untuk {scheduleMode === 'scheduled' ? 'menjadwalkan' : 'mempublikasikan'}{' '}
                  <strong>{item.originalFilename}</strong> ke{' '}
                  <strong>{selectedAccountIds.length} akun</strong> menggunakan file yang sudah ada di penyimpanan.
                </span>
              </label>
            </div>

            {/* Footer */}
            <div className="px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 flex items-center justify-end gap-2 shrink-0 bg-zinc-50 dark:bg-zinc-900/60">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="px-3.5 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={
                  submitting ||
                  selectedAccountIds.length === 0 ||
                  !finalConfirmed ||
                  (selectedAlreadyPublished.length > 0 && !confirmRepublish)
                }
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span>Mengirim ke Antrean...</span>
                  </>
                ) : (
                  <>
                    <Send className="w-3.5 h-3.5" />
                    <span>
                      {scheduleMode === 'scheduled'
                        ? `Jadwalkan (${selectedAccountIds.length})`
                        : `Publikasikan Sekarang (${selectedAccountIds.length})`}
                    </span>
                  </>
                )}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
