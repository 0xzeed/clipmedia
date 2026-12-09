import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileVideo,
  Loader2,
  Lock,
  RotateCcw,
  Send,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  apiRequest,
  computeFileSha256,
  extractVideoMetadataAndThumbnail,
  formatBytes,
  formatDurationSec,
  uploadBlobWithProgress,
} from '../api';

const MAX_VIDEO_BYTES = 500 * 1024 * 1024;

interface UploadQueueItem {
  localId: string;
  file: File;
  title: string;
  caption: string;
  hashtags: string;
  tags: string;
  protectFromAutoDelete: boolean;
  durationSeconds: number;
  width: number;
  height: number;
  aspectRatio: string | null;
  sha256Hash: string;
  thumbnailBlob: Blob | null;
  thumbnailPreviewUrl: string | null;
  previewUrl: string;
  status: 'ready' | 'presigning' | 'uploading' | 'completing' | 'completed' | 'error' | 'cancelled';
  progressPct: number;
  loadedBytes: number;
  mediaAssetId: string | null;
  duplicateWarning: string | null;
  errorMessage: string | null;
}

export function MediaUploadDrawer({
  open,
  onClose,
  onUploaded,
  onPublishAfterUpload,
}: {
  open: boolean;
  onClose: () => void;
  onUploaded: () => void;
  onPublishAfterUpload?: (mediaAssetId: string) => void;
}) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const [items, setItems] = useState<UploadQueueItem[]>([]);
  const [dragging, setDragging] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);

  useEffect(() => {
    return () => {
      for (const ctrl of abortControllersRef.current.values()) {
        ctrl.abort();
      }
      abortControllersRef.current.clear();
    };
  }, []);

  if (!open) return null;

  const revokeItemUrls = (item: UploadQueueItem) => {
    if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    if (item.thumbnailPreviewUrl) URL.revokeObjectURL(item.thumbnailPreviewUrl);
  };

  const handleClose = () => {
    const anyUploading = items.some(
      (i) => i.status === 'presigning' || i.status === 'uploading' || i.status === 'completing'
    );
    if (anyUploading) {
      setGlobalError('Masih ada unggahan yang sedang berlangsung. Batalkan unggahan terlebih dahulu sebelum menutup.');
      return;
    }
    items.forEach(revokeItemUrls);
    setItems([]);
    setGlobalError(null);
    onClose();
  };

  const addFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setGlobalError(null);
    setPreparing(true);

    const prepared: UploadQueueItem[] = [];
    const validationErrors: string[] = [];

    for (const file of Array.from(fileList)) {
      const isVideo =
        file.type.startsWith('video/') || /\.(mp4|mov|webm|m4v|mkv|avi)$/i.test(file.name);
      if (!isVideo) {
        validationErrors.push(`"${file.name}" bukan format video yang didukung.`);
        continue;
      }
      if (file.size <= 0) {
        validationErrors.push(`"${file.name}" kosong (0 byte).`);
        continue;
      }
      if (file.size > MAX_VIDEO_BYTES) {
        validationErrors.push(`"${file.name}" melebihi batas maksimal 500 MB.`);
        continue;
      }

      const [meta, sha256Hash] = await Promise.all([
        extractVideoMetadataAndThumbnail(file),
        computeFileSha256(file),
      ]);

      const defaultTitle = file.name
        .replace(/\.[^.]+$/, '')
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);

      prepared.push({
        localId: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        file,
        title: defaultTitle || 'Video Baru',
        caption: '',
        hashtags: '',
        tags: '',
        protectFromAutoDelete: false,
        durationSeconds: meta.durationSeconds,
        width: meta.width,
        height: meta.height,
        aspectRatio: meta.aspectRatio,
        sha256Hash,
        thumbnailBlob: meta.thumbnailBlob,
        thumbnailPreviewUrl: meta.thumbnailPreviewUrl,
        previewUrl: meta.previewUrl,
        status: 'ready',
        progressPct: 0,
        loadedBytes: 0,
        mediaAssetId: null,
        duplicateWarning: null,
        errorMessage: null,
      });
    }

    if (validationErrors.length > 0) {
      setGlobalError(validationErrors.join(' '));
    }
    if (prepared.length > 0) {
      setItems((prev) => [...prev, ...prepared]);
    }
    setPreparing(false);
  };

  const updateItem = (localId: string, patch: Partial<UploadQueueItem>) => {
    setItems((prev) => prev.map((it) => (it.localId === localId ? { ...it, ...patch } : it)));
  };

  const removeItem = (localId: string) => {
    const ctrl = abortControllersRef.current.get(localId);
    if (ctrl) {
      ctrl.abort();
      abortControllersRef.current.delete(localId);
    }
    setItems((prev) => {
      const target = prev.find((i) => i.localId === localId);
      if (target) revokeItemUrls(target);
      return prev.filter((i) => i.localId !== localId);
    });
  };

  const uploadSingleItem = async (item: UploadQueueItem) => {
    const controller = new AbortController();
    abortControllersRef.current.set(item.localId, controller);

    updateItem(item.localId, {
      status: 'presigning',
      progressPct: 0,
      loadedBytes: 0,
      errorMessage: null,
      duplicateWarning: null,
    });

    let createdMediaId: string | null = null;
    try {
      const contentType = item.file.type && item.file.type.startsWith('video/') ? item.file.type : 'video/mp4';
      const presignRes = await apiRequest<{
        mediaAssetId: string;
        uploadUrl: string;
        thumbnailUploadUrl: string | null;
        storageProvider: string;
        duplicateWarning: { id: string; title?: string; original_filename?: string } | null;
      }>('/api/media/presign', {
        method: 'POST',
        body: JSON.stringify({
          filename: item.file.name,
          contentType,
          fileSizeBytes: item.file.size,
          sha256Hash: item.sha256Hash,
          durationSeconds: item.durationSeconds > 0 ? item.durationSeconds : undefined,
          width: item.width > 0 ? item.width : undefined,
          height: item.height > 0 ? item.height : undefined,
          title: item.title.trim() || undefined,
          caption: item.caption,
          hashtags: item.hashtags,
          tags: item.tags,
          protectFromAutoDelete: item.protectFromAutoDelete,
          thumbnailContentType: item.thumbnailBlob ? 'image/jpeg' : undefined,
          thumbnailSizeBytes: item.thumbnailBlob ? item.thumbnailBlob.size : undefined,
        }),
      });

      createdMediaId = presignRes.mediaAssetId;
      const dupMsg = presignRes.duplicateWarning
        ? `File serupa sudah ada di Pustaka Media ("${
            presignRes.duplicateWarning.title || presignRes.duplicateWarning.original_filename || 'Video'
          }"). Unggahan tetap dilanjutkan sebagai salinan baru.`
        : null;

      updateItem(item.localId, {
        mediaAssetId: createdMediaId,
        duplicateWarning: dupMsg,
        status: 'uploading',
      });

      await uploadBlobWithProgress({
        url: presignRes.uploadUrl,
        blob: item.file,
        contentType,
        signal: controller.signal,
        onProgress: (loadedBytes, _totalBytes, pct) => {
          updateItem(item.localId, { loadedBytes, progressPct: pct });
        },
      });

      // Upload thumbnail best-effort
      if (presignRes.thumbnailUploadUrl && item.thumbnailBlob && !controller.signal.aborted) {
        await uploadBlobWithProgress({
          url: presignRes.thumbnailUploadUrl,
          blob: item.thumbnailBlob,
          contentType: 'image/jpeg',
          signal: controller.signal,
        }).catch(() => undefined);
      }

      updateItem(item.localId, { status: 'completing', progressPct: 100 });

      await apiRequest(`/api/media/${createdMediaId}/complete`, {
        method: 'POST',
        body: JSON.stringify({
          durationSeconds: item.durationSeconds > 0 ? item.durationSeconds : undefined,
          width: item.width > 0 ? item.width : undefined,
          height: item.height > 0 ? item.height : undefined,
          title: item.title.trim() || undefined,
        }),
      });

      abortControllersRef.current.delete(item.localId);
      updateItem(item.localId, {
        status: 'completed',
        progressPct: 100,
        loadedBytes: item.file.size,
      });
      onUploaded();
    } catch (err) {
      abortControllersRef.current.delete(item.localId);
      const isAbort = err instanceof DOMException && err.name === 'AbortError';
      if (createdMediaId) {
        await apiRequest(`/api/media/${createdMediaId}/abort`, { method: 'POST' }).catch(() => undefined);
      }
      if (isAbort) {
        updateItem(item.localId, {
          status: 'cancelled',
          errorMessage: 'Unggahan dibatalkan oleh pengguna.',
          mediaAssetId: null,
        });
      } else {
        updateItem(item.localId, {
          status: 'error',
          errorMessage: err instanceof Error ? err.message : 'Unggahan video gagal.',
          mediaAssetId: null,
        });
      }
    }
  };

  const cancelUpload = (localId: string) => {
    const ctrl = abortControllersRef.current.get(localId);
    if (ctrl) {
      ctrl.abort();
    }
  };

  const startAllPending = async () => {
    setGlobalError(null);
    const pending = items.filter(
      (i) => i.status === 'ready' || i.status === 'error' || i.status === 'cancelled'
    );
    for (const item of pending) {
      await uploadSingleItem(item);
    }
  };

  const pendingCount = items.filter(
    (i) => i.status === 'ready' || i.status === 'error' || i.status === 'cancelled'
  ).length;
  const activeCount = items.filter(
    (i) => i.status === 'presigning' || i.status === 'uploading' || i.status === 'completing'
  ).length;
  const completedCount = items.filter((i) => i.status === 'completed').length;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs">
      <div className="relative w-full max-w-2xl bg-white dark:bg-zinc-950 border-l border-zinc-200 dark:border-zinc-800 h-full flex flex-col shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3 shrink-0">
          <div>
            <h2 className="text-base font-bold tracking-tight flex items-center gap-2">
              <UploadCloud className="w-4 h-4 text-amber-600 dark:text-yellow-400" />
              <span>Unggah Video ke Pustaka Media</span>
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
              Unggahan langsung ke Cloudflare R2 hingga 500 MB per file dengan ekstraksi metadata & thumbnail otomatis.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Tutup panel unggah"
            className="p-1.5 rounded-lg text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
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
              void addFiles(e.dataTransfer.files);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`cursor-pointer rounded-xl border-2 border-dashed p-6 text-center transition-colors ${
              dragging
                ? 'border-yellow-400 bg-yellow-400/10'
                : 'border-zinc-300 dark:border-zinc-700 hover:border-yellow-400/70 bg-zinc-50 dark:bg-zinc-900/50'
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*"
              multiple
              className="hidden"
              onChange={(e) => {
                void addFiles(e.target.files);
                e.target.value = '';
              }}
            />
            <UploadCloud className="w-8 h-8 mx-auto text-amber-600 dark:text-yellow-400 mb-2" />
            <p className="text-sm font-semibold">
              Seret & lepas video di sini, atau klik untuk memilih berkas
            </p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
              Mendukung banyak video sekaligus (MP4, MOV, WebM) · Maksimal 500 MB per file
            </p>
          </div>

          {preparing && (
            <div className="p-3 rounded-lg bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300">
              <Loader2 className="w-4 h-4 animate-spin text-amber-600 dark:text-yellow-400" />
              <span>Memeriksa metadata video, membuat thumbnail, dan menghitung sidik jari SHA-256...</span>
            </div>
          )}

          {globalError && (
            <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{globalError}</span>
            </div>
          )}

          {items.length === 0 ? (
            <div className="py-10 text-center text-xs text-zinc-500 dark:text-zinc-400">
              Belum ada video dipilih. Video yang diunggah akan tersimpan di Pustaka Media dan siap dipublikasikan kapan saja.
            </div>
          ) : (
            <div className="space-y-3">
              {items.map((item) => {
                const isLocked =
                  item.status === 'presigning' ||
                  item.status === 'uploading' ||
                  item.status === 'completing' ||
                  item.status === 'completed';

                return (
                  <div
                    key={item.localId}
                    className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 space-y-3"
                  >
                    <div className="flex items-start gap-3">
                      <div className="w-20 h-28 rounded-lg overflow-hidden bg-zinc-900 border border-zinc-800 shrink-0 flex items-center justify-center relative">
                        {item.thumbnailPreviewUrl ? (
                          <img
                            src={item.thumbnailPreviewUrl}
                            alt={item.title}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <FileVideo className="w-6 h-6 text-zinc-500" />
                        )}
                        {item.durationSeconds > 0 && (
                          <span className="absolute bottom-1 right-1 px-1.5 py-0.5 rounded bg-black/80 text-[10px] font-mono-tabular text-white">
                            {formatDurationSec(item.durationSeconds)}
                          </span>
                        )}
                      </div>

                      <div className="flex-1 min-w-0 space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="text-xs font-mono-tabular text-zinc-500 truncate">
                              {item.file.name}
                            </p>
                            <p className="text-[11px] text-zinc-500 dark:text-zinc-400 font-mono-tabular">
                              {formatBytes(item.file.size)}
                              {item.width > 0 && item.height > 0 ? ` · ${item.width}×${item.height}` : ''}
                              {item.aspectRatio ? ` (${item.aspectRatio})` : ''}
                            </p>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            {item.status === 'uploading' && (
                              <button
                                type="button"
                                onClick={() => cancelUpload(item.localId)}
                                className="px-2 py-1 text-[11px] font-medium rounded-md border border-red-300 dark:border-red-800 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30"
                              >
                                Batalkan
                              </button>
                            )}
                            {(item.status === 'error' || item.status === 'cancelled') && (
                              <button
                                type="button"
                                onClick={() => void uploadSingleItem(item)}
                                className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border border-amber-300 dark:border-yellow-700 text-amber-700 dark:text-yellow-300 hover:bg-amber-50 dark:hover:bg-yellow-950/30"
                              >
                                <RotateCcw className="w-3 h-3" />
                                <span>Coba Lagi</span>
                              </button>
                            )}
                            {item.status !== 'uploading' &&
                              item.status !== 'presigning' &&
                              item.status !== 'completing' && (
                                <button
                                  type="button"
                                  onClick={() => removeItem(item.localId)}
                                  title="Hapus dari daftar"
                                  className="p-1 rounded-md text-zinc-500 hover:text-red-500 hover:bg-zinc-200/70 dark:hover:bg-zinc-800"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                          </div>
                        </div>

                        {/* Metadata Inputs */}
                        <div className="grid grid-cols-1 gap-2">
                          <input
                            type="text"
                            value={item.title}
                            disabled={isLocked}
                            onChange={(e) => updateItem(item.localId, { title: e.target.value })}
                            placeholder="Judul video"
                            className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 disabled:opacity-60"
                          />
                          <textarea
                            rows={2}
                            value={item.caption}
                            disabled={isLocked}
                            onChange={(e) => updateItem(item.localId, { caption: e.target.value })}
                            placeholder="Caption default (opsional)"
                            className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 disabled:opacity-60 resize-none"
                          />
                          <div className="grid grid-cols-2 gap-2">
                            <input
                              type="text"
                              value={item.hashtags}
                              disabled={isLocked}
                              onChange={(e) => updateItem(item.localId, { hashtags: e.target.value })}
                              placeholder="#reels #shorts"
                              className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 disabled:opacity-60"
                            />
                            <input
                              type="text"
                              value={item.tags}
                              disabled={isLocked}
                              onChange={(e) => updateItem(item.localId, { tags: e.target.value })}
                              placeholder="Tag (pisahkan koma)"
                              className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 disabled:opacity-60"
                            />
                          </div>
                          <label className="inline-flex items-center gap-2 text-xs text-zinc-600 dark:text-zinc-300 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={item.protectFromAutoDelete}
                              disabled={isLocked}
                              onChange={(e) =>
                                updateItem(item.localId, { protectFromAutoDelete: e.target.checked })
                              }
                              className="rounded border-zinc-300 dark:border-zinc-700 text-yellow-400 focus:ring-yellow-400"
                            />
                            <Lock className="w-3 h-3 text-zinc-400" />
                            <span>Lindungi dari penghapusan otomatis</span>
                          </label>
                        </div>
                      </div>
                    </div>

                    {/* Progress & Status */}
                    {(item.status === 'presigning' ||
                      item.status === 'uploading' ||
                      item.status === 'completing') && (
                      <div className="space-y-1">
                        <div className="flex items-center justify-between text-[11px]">
                          <span className="text-zinc-600 dark:text-zinc-300 flex items-center gap-1.5">
                            <Loader2 className="w-3 h-3 animate-spin text-amber-600 dark:text-yellow-400" />
                            {item.status === 'presigning'
                              ? 'Menyiapkan tautan unggah R2...'
                              : item.status === 'completing'
                                ? 'Memverifikasi berkas di penyimpanan...'
                                : `Mengunggah ${formatBytes(item.loadedBytes)} / ${formatBytes(item.file.size)}`}
                          </span>
                          <span className="font-mono-tabular font-semibold">{item.progressPct}%</span>
                        </div>
                        <div className="w-full h-1.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                          <div
                            className="h-full bg-yellow-400 transition-all duration-150"
                            style={{ width: `${item.progressPct}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {item.duplicateWarning && (
                      <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-yellow-950/30 border border-amber-200 dark:border-yellow-900/50 text-[11px] text-amber-800 dark:text-yellow-300 flex items-start gap-2">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{item.duplicateWarning}</span>
                      </div>
                    )}

                    {item.errorMessage && (
                      <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 text-[11px] text-red-700 dark:text-red-300 flex items-start gap-2">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{item.errorMessage}</span>
                      </div>
                    )}

                    {item.status === 'completed' && (
                      <div className="flex items-center justify-between gap-2 pt-1 text-xs text-emerald-700 dark:text-emerald-400">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <CheckCircle2 className="w-4 h-4" />
                          <span>Tersimpan & terverifikasi di Pustaka Media</span>
                        </span>
                        {onPublishAfterUpload && item.mediaAssetId && (
                          <button
                            type="button"
                            onClick={() => {
                              const targetId = item.mediaAssetId!;
                              handleClose();
                              onPublishAfterUpload(targetId);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-yellow-400 hover:bg-yellow-300 text-zinc-950 text-[11px] font-semibold"
                          >
                            <Send className="w-3 h-3" />
                            <span>Publikasikan Sekarang</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-3 shrink-0 bg-zinc-50 dark:bg-zinc-900/60">
          <div className="text-xs text-zinc-500 dark:text-zinc-400 font-mono-tabular">
            {items.length} file · {completedCount} selesai
            {activeCount > 0 ? ` · ${activeCount} mengunggah` : ''}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleClose}
              disabled={activeCount > 0}
              className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50"
            >
              Tutup
            </button>
            <button
              type="button"
              disabled={pendingCount === 0 || activeCount > 0 || preparing}
              onClick={() => void startAllPending()}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-lg bg-yellow-400 hover:bg-yellow-300 text-zinc-950 disabled:opacity-50"
            >
              {activeCount > 0 ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span>Mengunggah...</span>
                </>
              ) : (
                <>
                  <UploadCloud className="w-3.5 h-3.5" />
                  <span>Mulai Unggah ({pendingCount})</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
