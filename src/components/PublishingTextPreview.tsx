import { Eye, Youtube } from 'lucide-react';
import { composePublishingText, generateYouTubeTitle } from '../../shared/publishingText';

export function PublishingTextPreview({
  caption,
  hashtags,
  fallbackLabel,
  showYouTubeTitle = true,
  compact = false,
}: {
  caption: string;
  hashtags: string;
  fallbackLabel?: string;
  showYouTubeTitle?: boolean;
  compact?: boolean;
}) {
  const composed = composePublishingText(caption, hashtags);
  const ytTitle = generateYouTubeTitle(caption, hashtags, fallbackLabel, 100);
  const hasContent = Boolean(composed.text);

  return (
    <div
      className={`rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-900/70 ${
        compact ? 'p-2.5 space-y-2' : 'p-3.5 space-y-2.5'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-zinc-700 dark:text-zinc-200">
          <Eye className="w-3.5 h-3.5 text-amber-600 dark:text-yellow-400" />
          <span>Pratinjau Teks Publikasi Akhir</span>
        </span>
        <div className="flex items-center gap-2 text-[10px] font-mono-tabular text-zinc-500 dark:text-zinc-400">
          {composed.duplicateCountRemoved > 0 && (
            <span className="text-amber-700 dark:text-yellow-400">
              {composed.duplicateCountRemoved} tagar duplikat dihapus otomatis
            </span>
          )}
          <span>{composed.text.length} karakter</span>
        </div>
      </div>

      <div className="rounded-lg bg-white dark:bg-zinc-950 border border-zinc-200/80 dark:border-zinc-800/80 px-3 py-2 text-xs text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap break-words min-h-[44px]">
        {hasContent ? (
          composed.text
        ) : (
          <span className="text-zinc-400 dark:text-zinc-500 italic">
            Tulis caption dan/atau tagar untuk melihat pratinjau teks akhir yang akan dipublikasikan ke Instagram, Facebook, TikTok, dan deskripsi YouTube.
          </span>
        )}
      </div>

      {showYouTubeTitle && (
        <div className="pt-1.5 border-t border-zinc-200/80 dark:border-zinc-800/80 flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-600 dark:text-zinc-300">
              <Youtube className="w-3.5 h-3.5 text-red-500" />
              <span>Judul YouTube Shorts Otomatis</span>
            </span>
            <span className="font-mono-tabular text-[10px] text-zinc-500 dark:text-zinc-400">
              {ytTitle.length} / 100 karakter
            </span>
          </div>
          <p className="text-xs font-medium text-zinc-800 dark:text-zinc-100 truncate" title={ytTitle}>
            {ytTitle}
          </p>
        </div>
      )}
    </div>
  );
}
