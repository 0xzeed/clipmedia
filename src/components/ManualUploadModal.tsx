import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileVideo,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  apiRequest,
  computeFileSha256,
  extractVideoMetadata,
  formatBytes,
  formatDurationSec,
} from '../api';
import { PlatformIcon, platformLabel, StatusIndicator } from './PlatformIcons';
import { PublishingTextPreview } from './PublishingTextPreview';
import type {
  AccountGroup,
  CaptionTemplate,
  PageId,
  PlatformId,
  SocialAccount,
} from '../types';

interface DraftVideoItem {
  localId: string;
  file: File;
  previewUrl: string;
  universalCaption: string;
  hashtags: string;
  platformCaptions: Partial<Record<PlatformId, string>>;
  useCustomPlatformCaptions: boolean;
  durationSeconds: number;
  width: number;
  height: number;
  sha256Hash: string;
  duplicateWarning: string | null;
  uploadProgress: number;
  mediaAssetId: string | null;
}

export function ManualUploadModal({
  open,
  onClose,
  onUploaded,
  onNavigate,
}: {
  open: boolean;
  onClose: () => void;
  onUploaded: (message: string) => void;
  onNavigate: (page: PageId) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [videos, setVideos] = useState<DraftVideoItem[]>([]);
  const [accounts, setAccounts] = useState<SocialAccount[]>([]);
  const [groups, setGroups] = useState<AccountGroup[]>([]);
  const [templates, setTemplates] = useState<CaptionTemplate[]>([]);
  const [selectedAccountIds, setSelectedAccountIds] = useState<string[]>([]);
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [privacyStatus, setPrivacyStatus] = useState<'public' | 'unlisted' | 'private' | 'followers_only'>('public');
  const [scheduleMode, setScheduleMode] = useState<'now' | 'scheduled' | 'bulk' | 'draft'>('now');
  const [scheduledAtLocal, setScheduledAtLocal] = useState(() => {
    const dt = new Date(Date.now() + 3600 * 1000);
    dt.setMinutes(0, 0, 0);
    return new Date(dt.getTime() - dt.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  });
  const [intervalMinutes, setIntervalMinutes] = useState(30);
  const [dragging, setDragging] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const load = async () => {
      try {
        const [accRes, setRes] = await Promise.all([
          apiRequest<{ accounts: SocialAccount[]; groups: AccountGroup[] }>('/api/accounts'),
          apiRequest<{ templates: CaptionTemplate[]; settings: { default_publish_interval_minutes?: number } }>('/api/settings'),
        ]);
        setAccounts(accRes.accounts);
        setGroups(accRes.groups);
        setTemplates(setRes.templates);
        if (setRes.settings?.default_publish_interval_minutes) {
          setIntervalMinutes(setRes.settings.default_publish_interval_minutes);
        }
        const defaultAccs = accRes.accounts.filter((a) => a.is_default).map((a) => a.id);
        if (defaultAccs.length) setSelectedAccountIds(defaultAccs);
      } catch {
        // Ignore initial load error
      }
    };
    void load();
  }, [open]);

  if (!open) return null;

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setError(null);
    setSuccessMsg(null);

    const newItems: DraftVideoItem[] = [];
    for (const file of Array.from(fileList)) {
      if (!file.type.startsWith('video/')) {
        setError(`File "${file.name}" bukan format video yang didukung.`);
        continue;
      }
      if (file.size > 500 * 1024 * 1024) {
        setError(`File "${file.name}" melebihi batas ukuran 500 MB.`);
        continue;
      }

      const [meta, sha256Hash] = await Promise.all([
        extractVideoMetadata(file),
        computeFileSha256(file),
      ]);

      newItems.push({
        localId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        file,
        previewUrl: meta.previewUrl,
        universalCaption: '',
        hashtags: '',
        platformCaptions: {},
        useCustomPlatformCaptions: false,
        durationSeconds: meta.durationSeconds,
        width: meta.width,
        height: meta.height,
        sha256Hash,
        duplicateWarning: null,
        uploadProgress: 0,
        mediaAssetId: null,
      });
    }

    setVideos((prev) => {
      const merged = [...prev, ...newItems];
      if (merged.length > 1 && scheduleMode === 'now') {
        setScheduleMode('bulk');
      }
      return merged;
    });
  };

  const removeVideo = (localId: string) => {
    setVideos((prev) => {
      const target = prev.find((v) => v.localId === localId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((v) => v.localId !== localId);
    });
  };

  const updateVideo = (localId: string, patch: Partial<DraftVideoItem>) => {
    setVideos((prev) => prev.map((v) => (v.localId === localId ? { ...v, ...patch } : v)));
  };

  const toggleAccount = (id: string) => {
    setSelectedAccountIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const toggleGroup = (id: string) => {
    setSelectedGroupIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  // Deduplicated destination accounts across selected groups + individual accounts
  const effectiveDestinationIds = Array.from(
    new Set([
      ...selectedAccountIds,
      ...groups
        .filter((g) => selectedGroupIds.includes(g.id))
        .flatMap((g) => g.memberIds || []),
    ])
  ).filter((id) => accounts.some((a) => a.id === id));

  const selectAllAccounts = () => {
    setSelectedAccountIds(accounts.map((a) => a.id));
  };

  const clearAccountSelection = () => {
    setSelectedAccountIds([]);
    setSelectedGroupIds([]);
  };

  const applyTemplate = (localId: string, templateId: string) => {
    const tpl = templates.find((t) => t.id === templateId);
    if (!tpl) return;
    updateVideo(localId, {
      universalCaption: tpl.caption_body,
      hashtags: tpl.hashtags,
    });
  };

  const uploadSingleFile = async (item: DraftVideoItem): Promise<string> => {
    if (item.mediaAssetId) return item.mediaAssetId;

    const presign = await apiRequest<{
      mediaAssetId: string;
      uploadUrl: string;
      duplicateWarning: { original_filename: string; created_at: string } | null;
    }>('/api/media/presign', {
      method: 'POST',
      body: JSON.stringify({
        filename: item.file.name,
        contentType: item.file.type || 'video/mp4',
        fileSizeBytes: item.file.size,
        sha256Hash: item.sha256Hash,
        durationSeconds: item.durationSeconds,
        width: item.width,
        height: item.height,
      }),
    });

    if (presign.duplicateWarning) {
      updateVideo(item.localId, {
        duplicateWarning: `Video identik pernah diunggah (${presign.duplicateWarning.original_filename}).`,
      });
    }

    updateVideo(item.localId, { uploadProgress: 25 });

    const putRes = await fetch(presign.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': item.file.type || 'video/mp4' },
      body: item.file,
    });
    if (!putRes.ok) {
      throw new Error(`Gagal mengunggah biner video "${item.file.name}" (${putRes.status}).`);
    }

    updateVideo(item.localId, { uploadProgress: 85 });

    await apiRequest(`/api/media/${presign.mediaAssetId}/complete`, {
      method: 'POST',
    });

    updateVideo(item.localId, { uploadProgress: 100, mediaAssetId: presign.mediaAssetId });
    return presign.mediaAssetId;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);

    if (videos.length === 0) {
      setError('Tambahkan minimal satu file video terlebih dahulu.');
      return;
    }
    if (selectedAccountIds.length === 0 && selectedGroupIds.length === 0) {
      setError('Pilih minimal satu akun atau grup akun media sosial.');
      return;
    }

    setSubmitting(true);
    try {
      const uploadedIds: Array<{ item: DraftVideoItem; mediaAssetId: string }> = [];
      for (const v of videos) {
        const mediaAssetId = await uploadSingleFile(v);
        uploadedIds.push({ item: v, mediaAssetId });
      }

      const scheduledIso =
        scheduleMode === 'scheduled' || scheduleMode === 'bulk'
          ? new Date(scheduledAtLocal).toISOString()
          : undefined;

      await apiRequest('/api/posts', {
        method: 'POST',
        body: JSON.stringify({
          scheduleMode,
          scheduledAt: scheduledIso,
          intervalMinutes,
          items: uploadedIds.map(({ item, mediaAssetId }) => ({
            mediaAssetId,
            universalCaption: item.universalCaption,
            hashtags: item.hashtags,
            platformCaptions: item.useCustomPlatformCaptions ? item.platformCaptions : {},
            accountIds: selectedAccountIds,
            accountGroupIds: selectedGroupIds,
            privacyStatus,
          })),
        }),
      });

      const msg =
        scheduleMode === 'draft'
          ? 'Video manual berhasil disimpan sebagai draf.'
          : scheduleMode === 'now'
          ? 'Video manual berhasil diunggah dan langsung dikirim ke antrean publikasi.'
          : 'Video manual berhasil diunggah dan dijadwalkan.';

      for (const v of videos) {
        URL.revokeObjectURL(v.previewUrl);
      }
      setVideos([]);
      setSuccessMsg(msg);
      onUploaded(msg);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal membuat tugas publikasi.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-3 sm:p-5">
      <div className="w-full max-w-5xl max-h-[92vh] overflow-y-auto rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 shadow-xl">
        <div className="sticky top-0 z-10 px-5 py-3.5 bg-white dark:bg-zinc-900 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold">Unggah Manual & Distribusi Video</h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Mode sekunder untuk mengunggah satu atau banyak video langsung dari perangkat Anda.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-800 text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100"
            aria-label="Tutup"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-5">
          {error && (
            <div className="p-3.5 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-xs text-red-700 dark:text-red-300">
              {error}
            </div>
          )}
          {successMsg && (
            <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900 flex items-center justify-between gap-3">
              <span className="text-xs font-medium text-emerald-800 dark:text-emerald-300 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                {successMsg}
              </span>
            </div>
          )}

          {/* Dropzone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              void handleFiles(e.dataTransfer.files);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`cursor-pointer rounded-xl border-2 border-dashed p-7 text-center transition-colors ${
              dragging
                ? 'border-yellow-400 bg-yellow-400/10'
                : 'border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:border-zinc-400 dark:hover:border-zinc-600'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="video/mp4,video/quicktime,video/webm"
              multiple
              className="hidden"
              onChange={(e) => void handleFiles(e.target.files)}
            />
            <div className="mx-auto w-10 h-10 rounded-lg bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center mb-2.5">
              <UploadCloud className="w-5 h-5 text-zinc-700 dark:text-zinc-300" />
            </div>
            <p className="text-sm font-semibold">Seret & lepas video di sini, atau klik untuk memilih file</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
              Mendukung unggahan tunggal & massal · MP4, MOV, WebM · Maksimal 500 MB per file
            </p>
          </div>

          {/* Video List */}
          {videos.length > 0 && (
            <div className="space-y-4">
              {videos.map((v, idx) => (
                <div
                  key={v.localId}
                  className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 grid grid-cols-1 lg:grid-cols-12 gap-5"
                >
                  <div className="lg:col-span-4 space-y-2">
                    <div className="aspect-[9/16] max-h-64 mx-auto rounded-lg overflow-hidden bg-zinc-950 border border-zinc-200 dark:border-zinc-800">
                      <video src={v.previewUrl} controls className="w-full h-full object-contain" />
                    </div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400 flex flex-wrap items-center justify-between gap-2 font-mono-tabular">
                      <span className="truncate flex items-center gap-1.5">
                        <FileVideo className="w-3.5 h-3.5 shrink-0" />
                        {v.file.name}
                      </span>
                      <span>
                        {formatBytes(v.file.size)} · {formatDurationSec(v.durationSeconds)} · {v.width}×{v.height}
                      </span>
                    </div>
                    {v.uploadProgress > 0 && (
                      <div className="space-y-1">
                        <div className="h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                          <div
                            className="h-full bg-yellow-400 transition-all"
                            style={{ width: `${v.uploadProgress}%` }}
                          />
                        </div>
                        <p className="text-[11px] text-zinc-500 font-mono-tabular">Unggah: {v.uploadProgress}%</p>
                      </div>
                    )}
                    {v.duplicateWarning && (
                      <div className="p-2 rounded-lg bg-amber-50 dark:bg-yellow-950/30 border border-amber-200 dark:border-yellow-900 text-[11px] text-amber-800 dark:text-yellow-300 flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{v.duplicateWarning}</span>
                      </div>
                    )}
                  </div>

                  <div className="lg:col-span-8 space-y-3.5">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 font-mono-tabular">
                        Video #{idx + 1}
                      </span>
                      <button
                        type="button"
                        onClick={() => removeVideo(v.localId)}
                        className="inline-flex items-center gap-1 text-xs text-red-600 dark:text-red-400 hover:underline"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Hapus</span>
                      </button>
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-medium">Caption</label>
                        {templates.length > 0 && (
                          <select
                            defaultValue=""
                            onChange={(e) => {
                              if (e.target.value) applyTemplate(v.localId, e.target.value);
                            }}
                            className="text-xs px-2 py-1 rounded border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950"
                          >
                            <option value="">Terapkan Template...</option>
                            {templates.map((t) => (
                              <option key={t.id} value={t.id}>
                                {t.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                      <textarea
                        rows={3}
                        value={v.universalCaption}
                        onChange={(e) => updateVideo(v.localId, { universalCaption: e.target.value })}
                        placeholder="Tulis caption untuk semua platform..."
                        className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 focus:outline-none focus:ring-2 focus:ring-yellow-400"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-medium mb-1">Tagar (Hashtags)</label>
                      <input
                        type="text"
                        value={v.hashtags}
                        onChange={(e) => updateVideo(v.localId, { hashtags: e.target.value })}
                        placeholder="#shorts #reels #kontenkreator"
                        className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 focus:outline-none focus:ring-2 focus:ring-yellow-400"
                      />
                    </div>

                    <PublishingTextPreview
                      caption={v.universalCaption}
                      hashtags={v.hashtags}
                      fallbackLabel={v.file.name}
                      compact
                    />

                    <div className="space-y-2">
                      <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
                        <input
                          type="checkbox"
                          checked={v.useCustomPlatformCaptions}
                          onChange={(e) =>
                            updateVideo(v.localId, { useCustomPlatformCaptions: e.target.checked })
                          }
                          className="rounded border-zinc-300 text-yellow-400 focus:ring-yellow-400"
                        />
                        <span>Gunakan caption khusus per platform</span>
                      </label>

                      {v.useCustomPlatformCaptions && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                          {(['youtube', 'tiktok', 'facebook', 'instagram'] as PlatformId[]).map((p) => (
                            <div key={p}>
                              <label className="flex items-center gap-1.5 text-xs font-medium mb-1">
                                <PlatformIcon platform={p} className="w-3.5 h-3.5" />
                                <span>{platformLabel(p)}</span>
                              </label>
                              <textarea
                                rows={2}
                                value={v.platformCaptions[p] || ''}
                                onChange={(e) =>
                                  updateVideo(v.localId, {
                                    platformCaptions: { ...v.platformCaptions, [p]: e.target.value },
                                  })
                                }
                                placeholder={`Opsional: caption khusus ${platformLabel(p)}`}
                                className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
                              />
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Target Accounts & Scheduling */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold">Target Akun &amp; Account Groups</h3>
                  <span className="px-2 py-0.5 text-[11px] font-semibold rounded-full bg-yellow-400/20 text-amber-800 dark:text-yellow-300 font-mono-tabular">
                    {effectiveDestinationIds.length} akun tujuan
                  </span>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  {accounts.length > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={selectAllAccounts}
                        className="text-amber-700 dark:text-yellow-400 hover:underline"
                      >
                        Pilih Semua
                      </button>
                      <span className="text-zinc-300 dark:text-zinc-700">|</span>
                      <button
                        type="button"
                        onClick={clearAccountSelection}
                        className="text-zinc-500 hover:underline"
                      >
                        Bersihkan
                      </button>
                      <span className="text-zinc-300 dark:text-zinc-700">|</span>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onNavigate('accounts');
                    }}
                    className="text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:underline"
                  >
                    Kelola Akun
                  </button>
                </div>
              </div>

              {accounts.length === 0 ? (
                <div className="py-5 text-center space-y-2 border border-dashed border-zinc-200 dark:border-zinc-800 rounded-lg">
                  <p className="text-xs font-medium text-zinc-600 dark:text-zinc-400">
                    Belum ada akun media sosial yang terhubung.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onNavigate('integrations');
                    }}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  >
                    Hubungkan via Integrasi
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  {groups.length > 0 && (
                    <div className="space-y-1.5">
                      <p className="text-xs font-medium text-zinc-500">Pilih Account Group (multi-grup dideduplikasi otomatis)</p>
                      <div className="flex flex-wrap gap-2">
                        {groups.map((g) => {
                          const active = selectedGroupIds.includes(g.id);
                          return (
                            <button
                              key={g.id}
                              type="button"
                              onClick={() => toggleGroup(g.id)}
                              className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                                active
                                  ? 'bg-yellow-400/20 border-yellow-400 text-zinc-950 dark:text-yellow-300'
                                  : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                              }`}
                            >
                              {g.name} ({g.memberIds.length})
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-zinc-500">Akun Media Sosial Individual</p>
                    <div className="divide-y divide-zinc-200 dark:divide-zinc-800 border border-zinc-200 dark:border-zinc-800 rounded-lg max-h-56 overflow-y-auto">
                      {accounts.map((acc) => {
                        const includedViaGroup = groups.some(
                          (g) => selectedGroupIds.includes(g.id) && (g.memberIds || []).includes(acc.id)
                        );
                        const checked = selectedAccountIds.includes(acc.id) || includedViaGroup;
                        return (
                          <label
                            key={acc.id}
                            className={`px-3 py-2 flex items-center justify-between gap-3 cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800/40 ${
                              checked ? 'bg-yellow-400/5' : ''
                            }`}
                          >
                            <span className="flex items-start gap-2.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleAccount(acc.id)}
                                className="rounded border-zinc-300 mt-0.5"
                              />
                              <PlatformIcon platform={acc.platform} className="w-4 h-4 shrink-0 mt-0.5" />
                              <span className="min-w-0">
                                <span className="block text-xs font-medium truncate">
                                  {acc.display_name}
                                  {acc.username ? <span className="text-zinc-500"> · @{acc.username}</span> : null}
                                </span>
                                <span className="flex flex-wrap items-center gap-1 mt-0.5">
                                  {(acc.groupNames || []).map((gn, gi) => (
                                    <span
                                      key={`${acc.id}-gn-${gi}`}
                                      className="px-1.5 py-0.5 text-[10px] rounded bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400"
                                    >
                                      {gn}
                                    </span>
                                  ))}
                                  {includedViaGroup && (
                                    <span className="text-[10px] text-amber-700 dark:text-yellow-400">via grup</span>
                                  )}
                                </span>
                              </span>
                            </span>
                            <StatusIndicator status={acc.connection_status} />
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="p-4 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3.5">
              <h3 className="text-sm font-semibold">Penjadwalan & Privasi</h3>

              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { id: 'now', label: 'Publikasikan Sekarang' },
                    { id: 'scheduled', label: 'Jadwalkan Waktu' },
                    { id: 'bulk', label: 'Jadwal Massal Berinterval' },
                    { id: 'draft', label: 'Simpan sebagai Draf' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setScheduleMode(opt.id)}
                    className={`px-3 py-2 text-xs font-medium rounded-lg border text-left transition-colors ${
                      scheduleMode === opt.id
                        ? 'bg-yellow-400/20 border-yellow-400 text-zinc-950 dark:text-yellow-300'
                        : 'border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {(scheduleMode === 'scheduled' || scheduleMode === 'bulk') && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium mb-1">Waktu Mulai</label>
                    <input
                      type="datetime-local"
                      value={scheduledAtLocal}
                      onChange={(e) => setScheduledAtLocal(e.target.value)}
                      className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
                    />
                  </div>
                  {scheduleMode === 'bulk' && (
                    <div>
                      <label className="block text-xs font-medium mb-1">Interval Antar Video (Menit)</label>
                      <input
                        type="number"
                        min={1}
                        max={10080}
                        value={intervalMinutes}
                        onChange={(e) => setIntervalMinutes(Number(e.target.value) || 30)}
                        className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950 font-mono-tabular"
                      />
                    </div>
                  )}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium mb-1">Visibilitas / Privasi Publikasi</label>
                <select
                  value={privacyStatus}
                  onChange={(e) =>
                    setPrivacyStatus(e.target.value as 'public' | 'unlisted' | 'private' | 'followers_only')
                  }
                  className="w-full px-3 py-2 text-xs rounded-lg border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950"
                >
                  <option value="public">Publik (Semua Orang)</option>
                  <option value="followers_only">Pengikut Saja (TikTok)</option>
                  <option value="unlisted">Tidak Tercantum (YouTube Unlisted)</option>
                  <option value="private">Privat (Hanya Saya)</option>
                </select>
              </div>

              <div className="pt-1 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={submitting || videos.length === 0}
                  className="px-4 py-2 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 transition-colors disabled:opacity-50"
                >
                  {submitting
                    ? 'Mengunggah & Memproses...'
                    : scheduleMode === 'draft'
                    ? 'Simpan Draf'
                    : scheduleMode === 'now'
                    ? 'Unggah & Publikasikan Sekarang'
                    : 'Unggah & Jadwalkan Publikasi'}
                </button>
              </div>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
