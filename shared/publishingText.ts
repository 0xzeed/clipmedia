/**
 * ClipMedia — Unified Publishing Text & YouTube Shorts Title Formatter
 *
 * Shared between backend adapters/routes and frontend live previews so the
 * exact text shown in the UI matches what is published to Instagram Reels,
 * Facebook Reels, TikTok, and YouTube Shorts.
 *
 * Rules:
 * - Publishing metadata consists strictly of Caption + Hashtags (no manual Title prepending).
 * - Caption and deduplicated hashtags are joined by a single blank line ("\n\n").
 * - Duplicate hashtags (within the hashtags field or already inside caption) are removed case-insensitively.
 * - YouTube Shorts titles are automatically generated (<= 100 chars) without cutting words or hashtags mid-token.
 */

export interface DeduplicatedHashtagsResult {
  hashtags: string[];
  normalizedString: string;
  duplicateCountRemoved: number;
}

export interface ComposedPublishingText {
  text: string;
  caption: string;
  deduplicatedHashtags: string[];
  hashtagsLine: string;
  duplicateCountRemoved: number;
}

/**
 * Extracts normalized lowercase hashtag keys (e.g. "#reels") already present inside a caption.
 */
export function extractHashtagKeysFromText(text: string | null | undefined): Set<string> {
  const keys = new Set<string>();
  if (!text) return keys;
  const matches = text.match(/#[\p{L}\p{N}_]+/gu);
  if (!matches) return keys;
  for (const m of matches) {
    keys.add(m.toLowerCase());
  }
  return keys;
}

/**
 * Parses a hashtag string or string array, normalizes tokens to `#tag`, and removes
 * case-insensitive duplicates (both within the hashtags input and against `existingCaption`).
 */
export function normalizeAndDeduplicateHashtags(
  hashtagsInput: string | string[] | null | undefined,
  existingCaption?: string | null
): DeduplicatedHashtagsResult {
  const rawTokens: string[] = [];

  if (Array.isArray(hashtagsInput)) {
    for (const item of hashtagsInput) {
      if (typeof item !== 'string') continue;
      for (const piece of item.split(/[\s,;]+/)) {
        const cleaned = piece.trim();
        if (cleaned) rawTokens.push(cleaned);
      }
    }
  } else if (typeof hashtagsInput === 'string') {
    for (const piece of hashtagsInput.split(/[\s,;]+/)) {
      const cleaned = piece.trim();
      if (cleaned) rawTokens.push(cleaned);
    }
  }

  const seenKeys = extractHashtagKeysFromText(existingCaption);
  const uniqueHashtags: string[] = [];
  let duplicateCountRemoved = 0;

  for (const raw of rawTokens) {
    // Strip leading/trailing punctuation while keeping hashtag body intact
    const stripped = raw.replace(/^#+/, '').replace(/[^\p{L}\p{N}_]+$/gu, '').trim();
    if (!stripped) continue;
    // Keep only valid hashtag characters
    const safeBody = stripped.replace(/[^\p{L}\p{N}_]/gu, '');
    if (!safeBody) continue;

    const formatted = `#${safeBody}`;
    const key = formatted.toLowerCase();
    if (seenKeys.has(key)) {
      duplicateCountRemoved += 1;
      continue;
    }
    seenKeys.add(key);
    uniqueHashtags.push(formatted);
  }

  return {
    hashtags: uniqueHashtags,
    normalizedString: uniqueHashtags.join(' '),
    duplicateCountRemoved,
  };
}

/**
 * Combines caption and deduplicated hashtags separated by a blank line ("\n\n").
 * If only caption or only hashtags is present, returns that non-empty part cleanly.
 */
export function composePublishingText(
  captionInput: string | null | undefined,
  hashtagsInput: string | string[] | null | undefined
): ComposedPublishingText {
  const caption = (captionInput || '').replace(/\r\n/g, '\n').trim();
  const { hashtags, normalizedString, duplicateCountRemoved } = normalizeAndDeduplicateHashtags(
    hashtagsInput,
    caption
  );

  const text = [caption, normalizedString].filter(Boolean).join('\n\n');
  return {
    text,
    caption,
    deduplicatedHashtags: hashtags,
    hashtagsLine: normalizedString,
    duplicateCountRemoved,
  };
}

/**
 * Truncates text to at most `maxLength` characters strictly at whitespace token boundaries
 * so words and `#hashtags` are never cut mid-token.
 */
export function truncateAtTokenBoundary(input: string, maxLength: number): string {
  const collapsed = input.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxLength) return collapsed;

  const tokens = collapsed.split(' ').filter(Boolean);
  let acc = '';
  for (const token of tokens) {
    const candidate = acc ? `${acc} ${token}` : token;
    if (candidate.length <= maxLength) {
      acc = candidate;
    } else {
      break;
    }
  }

  if (acc) {
    // Remove dangling punctuation if truncation landed right after a comma/dash/colon
    const cleaned = acc.replace(/[\s,;:–—-]+$/u, '').trim();
    return cleaned || acc;
  }

  // Fallback only if a single unbroken token exceeds maxLength (no whitespace at all)
  return collapsed.slice(0, maxLength).trim();
}

/**
 * Cleans a raw filename into a human-readable fallback label.
 */
export function cleanFallbackFilenameLabel(filename: string | null | undefined): string {
  const cleaned = (filename || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'Video Shorts';
}

/**
 * Automatically generates a YouTube Shorts title (max 100 chars) from caption + hashtags
 * without requiring a manual Title field and without cutting words or hashtags mid-token.
 */
export function generateYouTubeTitle(
  captionInput: string | null | undefined,
  hashtagsInput: string | string[] | null | undefined,
  fallbackLabel?: string | null,
  maxLength = 100
): string {
  const composed = composePublishingText(captionInput, hashtagsInput);

  // Prefer the first non-empty line of the caption; if caption has multiple lines and first line is short,
  // merge lines naturally until maxLength on token boundaries.
  const captionLines = composed.caption
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  let baseTitle = '';
  if (captionLines.length > 0) {
    baseTitle = truncateAtTokenBoundary(captionLines[0], maxLength);
    // If first line is very short and there are additional caption lines, try adding next tokens cleanly
    if (baseTitle.length < Math.floor(maxLength * 0.65) && captionLines.length > 1) {
      const mergedCaption = captionLines.join(' ');
      const expanded = truncateAtTokenBoundary(mergedCaption, maxLength);
      if (expanded.length > baseTitle.length) {
        baseTitle = expanded;
      }
    }
  }

  // Collect hashtags not already present in baseTitle
  const titleExistingTags = extractHashtagKeysFromText(baseTitle);
  const remainingHashtags = composed.deduplicatedHashtags.filter(
    (tag) => !titleExistingTags.has(tag.toLowerCase())
  );

  // If caption was empty, build title from deduplicated hashtags
  if (!baseTitle && remainingHashtags.length > 0) {
    let tagAcc = '';
    for (const tag of remainingHashtags) {
      const candidate = tagAcc ? `${tagAcc} ${tag}` : tag;
      if (candidate.length <= maxLength) {
        tagAcc = candidate;
      } else {
        break;
      }
    }
    if (tagAcc) return tagAcc;
  }

  // Append deduplicated hashtags to baseTitle only if each complete hashtag fits within maxLength
  if (baseTitle) {
    let result = baseTitle;
    for (const tag of remainingHashtags) {
      const candidate = `${result} ${tag}`;
      if (candidate.length <= maxLength) {
        result = candidate;
      }
    }
    return result;
  }

  // Final fallback if both caption and hashtags are empty
  const fallback = truncateAtTokenBoundary(cleanFallbackFilenameLabel(fallbackLabel), maxLength);
  return fallback || 'Video Shorts';
}

/**
 * Derives an internal display title for DB storage (`posts.title`, `media_assets.title`),
 * queue listing, search, and Telegram notifications — NEVER prepended to published captions.
 */
export function deriveInternalTitle(
  captionInput: string | null | undefined,
  hashtagsInput: string | string[] | null | undefined,
  fallbackLabel?: string | null,
  maxLength = 120
): string {
  const composed = composePublishingText(captionInput, hashtagsInput);
  const firstLine = composed.caption
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .find(Boolean);

  if (firstLine) {
    return truncateAtTokenBoundary(firstLine, maxLength);
  }
  if (composed.hashtagsLine) {
    return truncateAtTokenBoundary(composed.hashtagsLine, maxLength);
  }
  return truncateAtTokenBoundary(cleanFallbackFilenameLabel(fallbackLabel), maxLength) || 'Video Baru';
}
