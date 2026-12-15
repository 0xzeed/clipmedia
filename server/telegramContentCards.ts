import { db, getTrustedProductionUrl, nowIso } from './db.ts';
import { createSupabaseAdminClient } from './supabase.ts';
import { getTemporaryDownloadUrl } from './storage.ts';
import {
  getWorkspaceAgent,
  listLocalWorkspaceAgents,
  pauseWorkspaceAgent,
  resumeWorkspaceAgent,
  resolveAgentAllowedAccounts,
  type AiAgentRecord,
} from './agents.ts';
import {
  createTelegramPublishingApproval,
  type TelegramPublishingApprovalRecord,
} from './agentTasks.ts';
import {
  approveContentReview,
  buildBatchApprovalPreview,
  createContentRevision,
  detectScheduleConflicts,
  executeBatchAction,
  getContentCalendarEvents,
  getContentItemDetail,
  getProductionMonitorSnapshot,
  listContentBatches,
  listContentItems,
  switchContentMediaVersion,
  updateContentItem,
  type ContentItemDTO,
} from './contentProduction.ts';
import {
  answerRouterCallbackQuery,
  deliverPublishingApprovalToTelegram,
  editRouterTelegramCaption,
  editRouterTelegramMessage,
  formatAgentBrandHeader,
  sendRouterTelegramMessage,
  sendRouterTelegramPhoto,
  sendRouterTelegramVideo,
  upsertChatState,
  type ChatStateRow,
  type InlineButton,
} from './telegramRouter.ts';

// Telegram Bot API URL-fetch limit is 20 MB; keep a safe margin at 19 MB
// and NEVER buffer video payloads inside Vercel Serverless memory.
export const TELEGRAM_NATIVE_VIDEO_MAX_BYTES = 19 * 1024 * 1024;
export const TELEGRAM_PENDING_STATE_TTL_MS = 15 * 60 * 1000;

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return '-';
  const rounded = Math.round(sec);
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return mins > 0 ? `${mins}m ${String(rem).padStart(2, '0')}d` : `${rem}d`;
}

function formatWibDateTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  try {
    return (
      new Intl.DateTimeFormat('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(d) + ' WIB'
    );
  } catch {
    return d.toISOString();
  }
}

function truncateText(text: string, maxLen: number): string {
  const s = String(text || '').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
}

function formatStageLabel(stage: string): string {
  const map: Record<string, string> = {
    idea: 'Ide',
    queued: 'Antre',
    in_production: 'Produksi',
    ready_for_review: 'Menunggu Review',
    revision_requested: 'Minta Revisi',
    approved: 'Hasil Disetujui',
    scheduled: 'Terjadwal',
    publishing: 'Mempublikasikan',
    published: 'Terpublikasi',
    partially_published: 'Sebagian Berhasil',
    failed: 'Gagal',
    archived: 'Diarsipkan',
  };
  return map[stage] || stage;
}

function formatReviewLabel(status: string): string {
  if (status === 'approved') return '✅ Disetujui (Review)';
  if (status === 'changes_requested') return '✏️ Perlu Revisi';
  return '⏳ Menunggu Review';
}

function parsePendingPayload(raw: string | null | undefined): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

async function resolveMediaUrls(workspaceId: string, mediaAssetId: string | null): Promise<{
  previewUrl: string | null;
  downloadUrl: string | null;
  thumbnailUrl: string | null;
  mimeType: string;
  fileSizeBytes: number;
  filename: string;
  canSendNativeVideo: boolean;
}> {
  if (!mediaAssetId) {
    return {
      previewUrl: null,
      downloadUrl: null,
      thumbnailUrl: null,
      mimeType: '',
      fileSizeBytes: 0,
      filename: '',
      canSendNativeVideo: false,
    };
  }

  const asset = db
    .prepare(
      `SELECT id, storage_provider, object_key, thumbnail_object_key, mime_type, file_size_bytes, original_filename
       FROM media_assets
       WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL`
    )
    .get(workspaceId, mediaAssetId) as
    | {
        id: string;
        storage_provider: string;
        object_key: string;
        thumbnail_object_key: string | null;
        mime_type: string;
        file_size_bytes: number;
        original_filename: string;
      }
    | undefined;

  if (!asset || !asset.object_key) {
    return {
      previewUrl: null,
      downloadUrl: null,
      thumbnailUrl: null,
      mimeType: '',
      fileSizeBytes: 0,
      filename: '',
      canSendNativeVideo: false,
    };
  }

  const baseUrl = getTrustedProductionUrl(workspaceId) || 'https://clipmedia-delta.vercel.app';
  const provider = asset.storage_provider === 'r2' ? 'r2' : 'local';

  let previewUrl: string | null = null;
  let downloadUrl: string | null = null;
  let thumbnailUrl: string | null = null;

  try {
    previewUrl = await getTemporaryDownloadUrl({
      storageProvider: provider,
      objectKey: asset.object_key,
      baseUrl,
      mediaAssetId: asset.id,
      expiresInSeconds: 3600,
    });
  } catch {
    previewUrl = null;
  }

  try {
    downloadUrl = await getTemporaryDownloadUrl({
      storageProvider: provider,
      objectKey: asset.object_key,
      baseUrl,
      mediaAssetId: asset.id,
      expiresInSeconds: 3600,
      downloadFilename: asset.original_filename || 'video.mp4',
    });
  } catch {
    downloadUrl = previewUrl;
  }

  if (asset.thumbnail_object_key) {
    try {
      thumbnailUrl = await getTemporaryDownloadUrl({
        storageProvider: provider,
        objectKey: asset.thumbnail_object_key,
        baseUrl,
        mediaAssetId: asset.id,
        expiresInSeconds: 3600,
      });
    } catch {
      thumbnailUrl = null;
    }
  }

  const mime = String(asset.mime_type || '').toLowerCase();
  const size = Number(asset.file_size_bytes || 0);
  const canSendNativeVideo = Boolean(
    previewUrl &&
      previewUrl.startsWith('https://') &&
      mime === 'video/mp4' &&
      size > 0 &&
      size <= TELEGRAM_NATIVE_VIDEO_MAX_BYTES
  );

  return {
    previewUrl,
    downloadUrl,
    thumbnailUrl,
    mimeType: mime,
    fileSizeBytes: size,
    filename: asset.original_filename || 'media.mp4',
    canSendNativeVideo,
  };
}

function resolveAccountNames(workspaceId: string, accountIds: string[]): string[] {
  if (!accountIds || accountIds.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT id, display_name, platform
       FROM social_accounts
       WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${accountIds.map(() => '?').join(',')})`
    )
    .all(workspaceId, ...accountIds) as Array<{ id: string; display_name: string; platform: string }>;
  const map = new Map(rows.map((r) => [r.id, `${r.display_name} (${r.platform})`]));
  return accountIds.map((id) => map.get(id)).filter((v): v is string => Boolean(v));
}

function getLatestPendingApprovalForItem(
  workspaceId: string,
  contentItemId: string
): TelegramPublishingApprovalRecord | null {
  const row = db
    .prepare(
      `SELECT id, status, expires_at, schedule_mode, scheduled_at
       FROM telegram_publishing_approvals
       WHERE workspace_id = ? AND content_item_id = ? AND status = 'pending'
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(workspaceId, contentItemId) as
    | { id: string; status: string; expires_at: string; schedule_mode: string; scheduled_at: string | null }
    | undefined;
  return (row as unknown as TelegramPublishingApprovalRecord) || null;
}

export function buildInteractiveCardCaption(params: {
  workspaceId: string;
  item: ContentItemDTO;
  agent: AiAgentRecord | null;
  previewUrl?: string | null;
  downloadUrl?: string | null;
  compactForMediaCaption?: boolean;
}): string {
  const { item, agent, compactForMediaCaption } = params;
  const header = agent
    ? formatAgentBrandHeader(agent)
    : `🎬 <b>${escapeHtml(item.agent_name || 'ClipMedia Studio')}</b>`;
  const accountNames = resolveAccountNames(params.workspaceId, item.target_account_ids);
  const pendingApproval = getLatestPendingApprovalForItem(params.workspaceId, item.id);

  const metaParts: string[] = [`v${item.current_version_number || 1}`];
  if (item.media?.duration_seconds) metaParts.push(formatDuration(item.media.duration_seconds));
  if (item.media?.width && item.media?.height) metaParts.push(`${item.media.width}×${item.media.height}`);
  if (item.media?.file_size_bytes) metaParts.push(formatBytes(item.media.file_size_bytes));

  const lines: string[] = [
    header,
    `🎬 <b>${escapeHtml(truncateText(item.title, 100))}</b>`,
    `📌 Stage: <b>${escapeHtml(formatStageLabel(item.pipeline_stage))}</b> | ${formatReviewLabel(item.review_status)}`,
    `🎞️ Versi: <code>${escapeHtml(metaParts.join(' • '))}</code>`,
  ];

  if (item.project_name) {
    lines.push(`📁 Proyek: ${escapeHtml(truncateText(item.project_name, 60))}`);
  }
  if (item.batch_name) {
    lines.push(`📦 Batch: ${escapeHtml(truncateText(item.batch_name, 60))}`);
  }

  const captionPreview = item.caption
    ? truncateText(item.caption, compactForMediaCaption ? 180 : 350)
    : '(Belum ada caption)';
  lines.push(`📝 Caption: ${escapeHtml(captionPreview)}`);

  if (item.hashtags) {
    lines.push(`🏷️ Hashtag: ${escapeHtml(truncateText(item.hashtags, 120))}`);
  }

  lines.push(
    `📣 Akun Tujuan (${accountNames.length}): ${
      accountNames.length > 0 ? escapeHtml(truncateText(accountNames.join(', '), 120)) : '<i>Belum dipilih</i>'
    }`
  );

  if (pendingApproval) {
    lines.push(`🔐 Persetujuan Publikasi: <b>Menunggu konfirmasi</b> (#${pendingApproval.id.slice(0, 8)})`);
  } else if (item.scheduled_at) {
    lines.push(`📅 Jadwal: <b>${escapeHtml(formatWibDateTime(item.scheduled_at))}</b>`);
  }

  if (params.previewUrl && !compactForMediaCaption) {
    lines.push('', `▶️ <a href="${escapeHtml(params.previewUrl)}">Pratinjau Video (tautan aman 1 jam)</a>`);
  }
  if (params.downloadUrl && !compactForMediaCaption) {
    lines.push(`⬇️ <a href="${escapeHtml(params.downloadUrl)}">Unduh File Video</a>`);
  }

  const joined = lines.join('\n');
  return compactForMediaCaption ? truncateText(joined, 980) : truncateText(joined, 3800);
}

export function buildInteractiveCardMainKeyboard(
  item: ContentItemDTO,
  options?: { includeRefreshLink?: boolean }
): InlineButton[][] {
  const id = item.id;
  const ver = item.current_version_number || 1;
  const rows: InlineButton[][] = [
    [
      { text: '🎬 Preview Video', callback_data: `card:preview:${id}:${ver}` },
      {
        text: item.review_status === 'approved' ? '✅ Hasil Disetujui' : '✅ Setujui Hasil',
        callback_data: `card:review_ok:${id}:${ver}`,
      },
    ],
    [
      { text: '✏️ Minta Revisi', callback_data: `card:revise:${id}:${ver}` },
      { text: '📝 Edit Caption/Tag', callback_data: `card:meta:${id}:${ver}` },
    ],
    [
      { text: '📣 Pilih Akun/Grup', callback_data: `card:accts:${id}:${ver}` },
      { text: '🚀 Publikasi & Jadwal', callback_data: `card:pub:${id}:${ver}` },
    ],
    [
      { text: `🕒 Versi (v${ver})`, callback_data: `card:vers:${id}:${ver}` },
      { text: '⬇️ Unduh Video', callback_data: `card:dl:${id}:${ver}` },
    ],
  ];

  const footer: InlineButton[] = [];
  if (options?.includeRefreshLink) {
    footer.push({ text: '🔄 Refresh Link', callback_data: `card:refresh:${id}:${ver}` });
  }
  footer.push({ text: '❌ Batalkan', callback_data: `card:cancel:${id}:${ver}` });
  footer.push({ text: '🏠 Menu', callback_data: 'menu:main' });
  rows.push(footer);
  return rows;
}

async function saveTelegramCardBinding(
  workspaceId: string,
  contentItemId: string,
  chatId: string,
  messageId: number
): Promise<void> {
  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  if (admin) {
    await admin
      .from('content_items')
      .update({
        telegram_card_chat_id: chatId,
        telegram_card_message_id: messageId,
        updated_at: ts,
      })
      .eq('workspace_id', workspaceId)
      .eq('id', contentItemId)
      .then(() => undefined, () => undefined);
  }
  try {
    db.prepare(
      `UPDATE content_items SET telegram_card_chat_id = ?, telegram_card_message_id = ?, updated_at = ?
       WHERE workspace_id = ? AND id = ?`
    ).run(chatId, messageId, ts, workspaceId, contentItemId);
  } catch {
    // non-blocking
  }
}

async function updateCardInPlaceOrSendNew(params: {
  workspaceId: string;
  chatId: string;
  messageId: number | null;
  text: string;
  inlineKeyboard: InlineButton[][];
  isMediaMessageHint?: boolean;
}): Promise<{ ok: boolean; messageId?: number }> {
  if (params.messageId) {
    const first = params.isMediaMessageHint
      ? await editRouterTelegramCaption({
          workspaceId: params.workspaceId,
          chatId: params.chatId,
          messageId: params.messageId,
          caption: params.text.slice(0, 1000),
          inlineKeyboard: params.inlineKeyboard,
        })
      : await editRouterTelegramMessage({
          workspaceId: params.workspaceId,
          chatId: params.chatId,
          messageId: params.messageId,
          text: params.text,
          inlineKeyboard: params.inlineKeyboard,
        });
    if (first.ok) return { ok: true, messageId: params.messageId };

    const second = params.isMediaMessageHint
      ? await editRouterTelegramMessage({
          workspaceId: params.workspaceId,
          chatId: params.chatId,
          messageId: params.messageId,
          text: params.text,
          inlineKeyboard: params.inlineKeyboard,
        })
      : await editRouterTelegramCaption({
          workspaceId: params.workspaceId,
          chatId: params.chatId,
          messageId: params.messageId,
          caption: params.text.slice(0, 1000),
          inlineKeyboard: params.inlineKeyboard,
        });
    if (second.ok) return { ok: true, messageId: params.messageId };
  }

  const sent = await sendRouterTelegramMessage({
    workspaceId: params.workspaceId,
    chatId: params.chatId,
    text: params.text,
    inlineKeyboard: params.inlineKeyboard,
  });
  return { ok: sent.ok, messageId: sent.messageId };
}

/**
 * Sends a rich Interactive Content Card to Telegram with native video preview
 * via presigned R2 URL ONLY for MP4 <= 19 MB (zero serverless memory buffering),
 * with automatic fallback to thumbnail photo or message + presigned links.
 */
export async function sendInteractiveContentCard(params: {
  workspaceId: string;
  contentItemId: string;
  chatId: string;
  replyToMessageId?: number | null;
}): Promise<{
  ok: boolean;
  deliveryMode?: 'video' | 'photo' | 'message';
  messageId?: number;
  error?: string;
}> {
  const detail = await getContentItemDetail(params.workspaceId, params.contentItemId);
  if (!detail) {
    return { ok: false, error: 'Item konten tidak ditemukan.' };
  }
  const { item } = detail;
  const agent = item.agent_id ? getWorkspaceAgent(params.workspaceId, item.agent_id) : null;
  const media = await resolveMediaUrls(params.workspaceId, item.current_media_asset_id);

  // 1. Native sendVideo ONLY when MP4 & <= 19 MB via presigned HTTPS URL (never buffered in serverless)
  if (media.canSendNativeVideo && media.previewUrl) {
    const caption = buildInteractiveCardCaption({
      workspaceId: params.workspaceId,
      item,
      agent,
      compactForMediaCaption: true,
    });
    const keyboard = buildInteractiveCardMainKeyboard(item, { includeRefreshLink: true });
    const sentVideo = await sendRouterTelegramVideo({
      workspaceId: params.workspaceId,
      chatId: params.chatId,
      videoUrl: media.previewUrl,
      caption,
      inlineKeyboard: keyboard,
      replyToMessageId: params.replyToMessageId ?? null,
    });
    if (sentVideo.ok && sentVideo.messageId) {
      await saveTelegramCardBinding(params.workspaceId, item.id, params.chatId, sentVideo.messageId);
      return { ok: true, deliveryMode: 'video', messageId: sentVideo.messageId };
    }
  }

  // 2. Fallback to sendPhoto with thumbnail if available
  if (media.thumbnailUrl && media.thumbnailUrl.startsWith('https://')) {
    const caption = buildInteractiveCardCaption({
      workspaceId: params.workspaceId,
      item,
      agent,
      previewUrl: media.previewUrl,
      downloadUrl: media.downloadUrl,
      compactForMediaCaption: true,
    });
    const keyboard = buildInteractiveCardMainKeyboard(item, { includeRefreshLink: true });
    const sentPhoto = await sendRouterTelegramPhoto({
      workspaceId: params.workspaceId,
      chatId: params.chatId,
      photoUrl: media.thumbnailUrl,
      caption,
      inlineKeyboard: keyboard,
      replyToMessageId: params.replyToMessageId ?? null,
    });
    if (sentPhoto.ok && sentPhoto.messageId) {
      await saveTelegramCardBinding(params.workspaceId, item.id, params.chatId, sentPhoto.messageId);
      return { ok: true, deliveryMode: 'photo', messageId: sentPhoto.messageId };
    }
  }

  // 3. Guaranteed fallback to rich message with presigned preview/download links + Refresh Link
  const text = buildInteractiveCardCaption({
    workspaceId: params.workspaceId,
    item,
    agent,
    previewUrl: media.previewUrl,
    downloadUrl: media.downloadUrl,
    compactForMediaCaption: false,
  });
  const keyboard = buildInteractiveCardMainKeyboard(item, { includeRefreshLink: true });
  const sentMsg = await sendRouterTelegramMessage({
    workspaceId: params.workspaceId,
    chatId: params.chatId,
    text,
    inlineKeyboard: keyboard,
    replyToMessageId: params.replyToMessageId ?? null,
    outboxMeta: { agentId: item.agent_id, taskId: null },
  });
  if (sentMsg.ok && sentMsg.messageId) {
    await saveTelegramCardBinding(params.workspaceId, item.id, params.chatId, sentMsg.messageId);
    return { ok: true, deliveryMode: 'message', messageId: sentMsg.messageId };
  }
  return { ok: false, error: sentMsg.error || 'Gagal mengirim kartu konten Telegram.' };
}

// ============================================================================
// UPGRADED 6-BUTTON MAIN MENU VIEWS (ZERO AI TOKENS)
// ============================================================================

async function buildPipelineMenuView(workspaceId: string): Promise<{ text: string; keyboard: InlineButton[][] }> {
  const items = (await listContentItems(workspaceId)).slice(0, 8);
  const pendingReview = items.filter((i) => i.pipeline_stage === 'in_review' || i.review_status === 'pending');

  const lines: string[] = [
    '🎬 <b>Pipeline & Review Konten</b>',
    `Total terbaru: <b>${items.length}</b> | Menunggu review: <b>${pendingReview.length}</b>`,
    '',
  ];

  const keyboard: InlineButton[][] = [];
  if (items.length === 0) {
    lines.push('Belum ada item konten di pipeline. Minta AI Agent memproduksi video atau buat proyek dari dashboard.');
  } else {
    for (const item of items.slice(0, 6)) {
      lines.push(
        `• <b>${escapeHtml(truncateText(item.title, 42))}</b> (v${item.current_version_number}) — <i>${escapeHtml(
          formatStageLabel(item.pipeline_stage)
        )}</i>`
      );
      keyboard.push([
        {
          text: `🎬 Buka: ${truncateText(item.title, 28)} (v${item.current_version_number})`,
          callback_data: `card:open:${item.id}:${item.current_version_number}`,
        },
      ]);
    }
  }

  keyboard.push([
    { text: '🔄 Segarkan', callback_data: 'menu:pipeline' },
    { text: '📋 Antrean AI', callback_data: 'menu:queue' },
  ]);
  keyboard.push([{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]);

  return { text: lines.join('\n'), keyboard };
}

async function buildBatchesMenuView(workspaceId: string): Promise<{ text: string; keyboard: InlineButton[][] }> {
  const batches = await listContentBatches(workspaceId);
  const lines: string[] = ['📦 <b>Batch Konten</b>', ''];
  const keyboard: InlineButton[][] = [];

  if (batches.length === 0) {
    lines.push('Belum ada batch konten. Buat batch di halaman Pipeline Konten pada dashboard ClipMedia.');
  } else {
    for (const b of batches.slice(0, 6)) {
      lines.push(
        `• <b>${escapeHtml(truncateText(b.name, 42))}</b> — ${b.stats.totalItems} item (<i>${escapeHtml(b.status)}</i>)`
      );
      keyboard.push([
        {
          text: `📦 Preview Batch: ${truncateText(b.name, 26)} (${b.stats.totalItems})`,
          callback_data: `batch:preview:${b.id}`,
        },
      ]);
    }
  }

  keyboard.push([
    { text: '🔄 Segarkan', callback_data: 'menu:batches' },
    { text: '🏠 Menu Utama', callback_data: 'menu:main' },
  ]);
  return { text: lines.join('\n'), keyboard };
}

async function buildCalendarMenuView(workspaceId: string): Promise<{ text: string; keyboard: InlineButton[][] }> {
  const now = new Date();
  const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  const { events } = await getContentCalendarEvents(workspaceId, {
    from: now.toISOString(),
    to: nextWeek.toISOString(),
  });

  const lines: string[] = [
    '📅 <b>Kalender & Jadwal (7 Hari Ke Depan)</b>',
    `Total jadwal terdeteksi: <b>${events.length}</b>`,
    '',
  ];

  if (events.length === 0) {
    lines.push('Tidak ada publikasi terjadwal dalam 7 hari ke depan.');
  } else {
    for (const ev of events.slice(0, 8)) {
      const conflictBadge = ev.hasConflict ? ' ⚠️Konflik' : '';
      lines.push(
        `• <b>${escapeHtml(formatWibDateTime(ev.scheduledAt))}</b> — ${escapeHtml(
          truncateText(ev.title, 36)
        )} (${escapeHtml(ev.platform)})${conflictBadge}`
      );
    }
  }

  return {
    text: lines.join('\n'),
    keyboard: [
      [
        { text: '🔄 Segarkan', callback_data: 'menu:calendar' },
        { text: '📆 Daftar Job', callback_data: 'menu:schedule' },
      ],
      [{ text: '🏠 Menu Utama', callback_data: 'menu:main' }],
    ],
  };
}

async function buildMonitorMenuView(workspaceId: string): Promise<{ text: string; keyboard: InlineButton[][] }> {
  const snap = await getProductionMonitorSnapshot(workspaceId);
  const lines: string[] = [
    '📡 <b>Monitor Produksi AI</b>',
    `Agen: <b>${snap.kpis.totalAgents}</b> (🟢 ${snap.kpis.activeAgents} online | ⏸ ${snap.kpis.pausedAgents} dijeda)`,
    `Tugas: <b>${snap.kpis.runningTasks}</b> berjalan | <b>${snap.kpis.pendingTasks}</b> antre | <b>${snap.kpis.completed24h}</b> selesai (24j) | <b>${snap.kpis.failed24h}</b> gagal (24j)`,
    '',
  ];

  const keyboard: InlineButton[][] = [];
  for (const ag of snap.agents.slice(0, 6)) {
    const connIcon =
      ag.connectivityStatus === 'online'
        ? '🟢'
        : ag.connectivityStatus === 'idle'
          ? '🟡'
          : ag.connectivityStatus === 'disabled'
            ? '⛔'
            : '⚪';
    const pauseTag = ag.isPaused ? ' [DIJEDA]' : '';
    const activeInfo = ag.activeTask
      ? ` — ${ag.activeTask.progressPct}% (${truncateText(ag.activeTask.progressMessage || ag.activeTask.status, 24)})`
      : ` — Antre: ${ag.queueDepth}`;
    lines.push(`${connIcon} <b>${escapeHtml(ag.name)}</b>${pauseTag}${escapeHtml(activeInfo)}`);

    keyboard.push([
      ag.isPaused
        ? { text: `▶️ Lanjutkan ${truncateText(ag.name, 20)}`, callback_data: `monitor:resume:${ag.id}` }
        : { text: `⏸ Jeda ${truncateText(ag.name, 20)}`, callback_data: `monitor:pause:${ag.id}` },
    ]);
  }

  keyboard.push([
    { text: '🔄 Segarkan', callback_data: 'menu:monitor' },
    { text: '📊 Status Detail', callback_data: 'menu:status' },
  ]);
  keyboard.push([
    { text: '⚙️ Pengaturan', callback_data: 'menu:settings' },
    { text: '🏠 Menu Utama', callback_data: 'menu:main' },
  ]);

  return { text: lines.join('\n'), keyboard };
}

// ============================================================================
// CALLBACK HANDLER FOR PHASE 4 (STRICT VALIDATION + STALE CALLBACK GUARD)
// ============================================================================

export async function handlePhase4TelegramCallback(params: {
  workspaceId: string;
  chatId: string;
  userId: string;
  callbackQueryId: string;
  messageId: number | null;
  data: string;
  activeAgent: AiAgentRecord | null;
}): Promise<{ handled: boolean; ok: boolean; action?: string; reason?: string }> {
  const { workspaceId, chatId, userId, callbackQueryId, messageId, data } = params;

  if (data === 'menu:pipeline') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    const view = await buildPipelineMenuView(workspaceId);
    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: view.text,
      inlineKeyboard: view.keyboard,
    });
    return { handled: true, ok: true, action: 'menu:pipeline' };
  }

  if (data === 'menu:batches') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    const view = await buildBatchesMenuView(workspaceId);
    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: view.text,
      inlineKeyboard: view.keyboard,
    });
    return { handled: true, ok: true, action: 'menu:batches' };
  }

  if (data === 'menu:calendar') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    const view = await buildCalendarMenuView(workspaceId);
    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: view.text,
      inlineKeyboard: view.keyboard,
    });
    return { handled: true, ok: true, action: 'menu:calendar' };
  }

  if (data === 'menu:monitor') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    const view = await buildMonitorMenuView(workspaceId);
    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: view.text,
      inlineKeyboard: view.keyboard,
    });
    return { handled: true, ok: true, action: 'menu:monitor' };
  }

  // --- Production Monitor Pause / Resume ---
  if (data.startsWith('monitor:pause:') || data.startsWith('monitor:resume:')) {
    const parts = data.split(':');
    const op = parts[1];
    const agentId = parts[2] || '';
    const agent = getWorkspaceAgent(workspaceId, agentId);
    if (!agent || agent.archived_at) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Agen tidak ditemukan.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: `monitor:${op}:not_found` };
    }
    try {
      if (op === 'pause') {
        const res = await pauseWorkspaceAgent({
          workspaceId,
          agentId,
          reason: `Dijeda via Telegram (${userId})`,
        });
        await answerRouterCallbackQuery({
          workspaceId,
          callbackQueryId,
          text: res.ok
            ? `${agent.name} dijeda. Tugas baru tidak akan diambil sampai dilanjutkan.`
            : res.error,
          showAlert: !res.ok,
        });
      } else {
        const res = await resumeWorkspaceAgent({ workspaceId, agentId });
        await answerRouterCallbackQuery({
          workspaceId,
          callbackQueryId,
          text: res.ok ? `${agent.name} dilanjutkan kembali.` : res.error,
          showAlert: !res.ok,
        });
      }
      const view = await buildMonitorMenuView(workspaceId);
      await updateCardInPlaceOrSendNew({
        workspaceId,
        chatId,
        messageId,
        text: view.text,
        inlineKeyboard: view.keyboard,
      });
      return { handled: true, ok: true, action: `monitor:${op}` };
    } catch (err) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: err instanceof Error ? err.message : 'Gagal memperbarui status jeda agen.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: `monitor:${op}:error` };
    }
  }

  // --- Batch Operations ---
  if (data.startsWith('batch:')) {
    const parts = data.split(':');
    const op = parts[1] || '';
    const batchId = parts[2] || '';

    if (op === 'preview') {
      const preview = await buildBatchApprovalPreview({
        workspaceId,
        batchId,
        mode: 'now',
      });
      if (!preview.ok) {
        await answerRouterCallbackQuery({
          workspaceId,
          callbackQueryId,
          text: preview.error || 'Batch tidak ditemukan.',
          showAlert: true,
        });
        return { handled: true, ok: false, action: 'batch:not_found' };
      }
      await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
      const blockedCount = preview.items.length - preview.readyCount;
      const lines = [
        `📦 <b>Preview Batch: ${escapeHtml(preview.batch.name)}</b>`,
        `Status: <b>${escapeHtml(preview.batch.status)}</b> | Total item: <b>${preview.items.length}</b>`,
        `Siap dipublikasi: <b>${preview.readyCount}</b> | Perlu perbaikan: <b>${blockedCount}</b> | Konflik jadwal: <b>${preview.totalConflicts}</b>`,
        '',
        ...preview.items.slice(0, 8).map((it, idx) => {
          const okIcon = it.ready ? '✅' : '⚠️';
          const acctText = it.accountNames.length > 0 ? it.accountNames.join(', ') : 'Belum ada akun';
          return `${idx + 1}. ${okIcon} <b>${escapeHtml(truncateText(it.title, 36))}</b> (v${it.versionNumber}) → ${escapeHtml(truncateText(acctText, 40))}`;
        }),
      ];
      await updateCardInPlaceOrSendNew({
        workspaceId,
        chatId,
        messageId,
        text: lines.join('\n'),
        inlineKeyboard: [
          [
            { text: '✅ Setujui Review Semua', callback_data: `batch:review:${batchId}` },
            { text: '🚀 Publikasikan Batch', callback_data: `batch:pub:${batchId}` },
          ],
          [
            { text: '🛑 Batalkan Batch', callback_data: `batch:cancel:${batchId}` },
            { text: '⬅️ Daftar Batch', callback_data: 'menu:batches' },
          ],
        ],
      });
      return { handled: true, ok: true, action: 'batch:preview' };
    }

    if (op === 'review' || op === 'cancel' || op === 'pub') {
      const actionMap = op === 'review' ? 'approve_review' : op === 'cancel' ? 'cancel' : 'publish_now';
      const result = await executeBatchAction({
        workspaceId,
        batchId,
        action: actionMap,
        actorName: `telegram:${userId}`,
      });
      if (!result.ok) {
        await answerRouterCallbackQuery({
          workspaceId,
          callbackQueryId,
          text: result.error || 'Aksi batch gagal.',
          showAlert: true,
        });
        return { handled: true, ok: false, action: `batch:${op}:failed` };
      }
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: `Batch diproses: ${result.succeededCount} berhasil, ${result.failedCount} gagal.`,
      });
      const view = await buildBatchesMenuView(workspaceId);
      await updateCardInPlaceOrSendNew({
        workspaceId,
        chatId,
        messageId,
        text: `✅ <b>Batch Selesai Diproses</b> (${result.succeededCount} berhasil, ${result.failedCount} gagal, status: ${escapeHtml(result.batch.status)})\n\n${view.text}`,
        inlineKeyboard: view.keyboard,
      });
      return { handled: true, ok: true, action: `batch:${op}` };
    }
  }

  // --- Interactive Content Card Actions (card:<op>:<contentItemId>[:<version>][:<extra>]) ---
  if (!data.startsWith('card:')) {
    return { handled: false, ok: false };
  }

  const parts = data.split(':');
  const op = parts[1] || '';
  const contentItemId = parts[2] || '';
  const callbackVersion = parts[3] ? Number(parts[3]) : null;
  const extra = parts[4] || '';

  const detail = await getContentItemDetail(workspaceId, contentItemId);
  if (!detail || detail.item.pipeline_stage === 'archived') {
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: 'Konten tidak ditemukan atau sudah diarsipkan. Tombol ini sudah kedaluwarsa.',
      showAlert: true,
    });
    return { handled: true, ok: false, action: `card:${op}:stale_or_missing`, reason: 'item_not_found' };
  }

  const { item, versions } = detail;
  const agent = item.agent_id ? getWorkspaceAgent(workspaceId, item.agent_id) : null;

  const versionSensitiveOps = new Set(['review_ok', 'pub_now', 'sched_preset', 'save_draft']);
  if (
    versionSensitiveOps.has(op) &&
    callbackVersion !== null &&
    Number.isFinite(callbackVersion) &&
    callbackVersion > 0 &&
    callbackVersion !== item.current_version_number
  ) {
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: `Versi konten sudah berubah (sekarang v${item.current_version_number}). Kartu diperbarui terlebih dahulu.`,
      showAlert: true,
    });
    await sendInteractiveContentCard({ workspaceId, contentItemId: item.id, chatId });
    return { handled: true, ok: false, action: `card:${op}:stale_version`, reason: 'stale_version' };
  }

  const rerenderMainCard = async () => {
    const fresh = await getContentItemDetail(workspaceId, item.id);
    if (!fresh) return;
    const media = await resolveMediaUrls(workspaceId, fresh.item.current_media_asset_id);
    const caption = buildInteractiveCardCaption({
      workspaceId,
      item: fresh.item,
      agent,
      previewUrl: media.previewUrl,
      downloadUrl: media.downloadUrl,
      compactForMediaCaption: false,
    });
    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: caption,
      inlineKeyboard: buildInteractiveCardMainKeyboard(fresh.item, { includeRefreshLink: true }),
      isMediaMessageHint: Boolean(
        fresh.item.telegram_card_message_id && fresh.item.telegram_card_message_id === messageId
      ),
    });
  };

  if (op === 'open' || op === 'refresh') {
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: op === 'refresh' ? 'Tautan pratinjau & unduhan diperbarui.' : 'Membuka kartu konten...',
    });
    await upsertChatState({
      workspaceId,
      chatId,
      userId,
      pendingAction: null,
      pendingPayload: null,
      pendingExpiresAt: null,
    });
    await sendInteractiveContentCard({ workspaceId, contentItemId: item.id, chatId });
    return { handled: true, ok: true, action: `card:${op}` };
  }

  if (op === 'back') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await upsertChatState({
      workspaceId,
      chatId,
      userId,
      pendingAction: null,
      pendingPayload: null,
      pendingExpiresAt: null,
    });
    await rerenderMainCard();
    return { handled: true, ok: true, action: 'card:back' };
  }

  if (op === 'preview') {
    const media = await resolveMediaUrls(workspaceId, item.current_media_asset_id);
    if (!media.previewUrl) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Media belum tersedia untuk pratinjau.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: 'card:preview:no_media' };
    }
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: 'Menyiapkan pratinjau video...' });
    if (media.canSendNativeVideo) {
      const sent = await sendRouterTelegramVideo({
        workspaceId,
        chatId,
        videoUrl: media.previewUrl,
        caption: `🎬 <b>${escapeHtml(truncateText(item.title, 100))}</b> (v${item.current_version_number}) — ${formatBytes(media.fileSizeBytes)}`,
        inlineKeyboard: [
          [{ text: '⬅️ Kembali ke Kartu', callback_data: `card:open:${item.id}:${item.current_version_number}` }],
        ],
      });
      if (sent.ok) return { handled: true, ok: true, action: 'card:preview:native_video' };
    }
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: [
        `🎬 <b>Pratinjau Video — ${escapeHtml(item.title)}</b> (v${item.current_version_number})`,
        `Ukuran: <b>${formatBytes(media.fileSizeBytes)}</b> (${
          media.fileSizeBytes > TELEGRAM_NATIVE_VIDEO_MAX_BYTES
            ? 'Melebihi batas video langsung Telegram 19 MB, gunakan tautan aman di bawah'
            : 'Tautan aman sementara 1 jam'
        })`,
        '',
        `▶️ <a href="${escapeHtml(media.previewUrl)}">Buka Pratinjau Video</a>`,
        media.downloadUrl ? `⬇️ <a href="${escapeHtml(media.downloadUrl)}">Unduh Video</a>` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      inlineKeyboard: [
        [
          { text: '🔄 Refresh Link', callback_data: `card:refresh:${item.id}:${item.current_version_number}` },
          { text: '⬅️ Kembali', callback_data: `card:open:${item.id}:${item.current_version_number}` },
        ],
      ],
    });
    return { handled: true, ok: true, action: 'card:preview:link_fallback' };
  }

  if (op === 'dl') {
    const media = await resolveMediaUrls(workspaceId, item.current_media_asset_id);
    if (!media.downloadUrl) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'File video belum tersedia.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: 'card:dl:no_media' };
    }
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: 'Tautan unduhan siap (berlaku 1 jam).' });
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: [
        `⬇️ <b>Unduh Video — ${escapeHtml(item.title)}</b> (v${item.current_version_number})`,
        `File: <code>${escapeHtml(media.filename)}</code> (${formatBytes(media.fileSizeBytes)})`,
        `🔗 <a href="${escapeHtml(media.downloadUrl)}">Klik di sini untuk mengunduh (berlaku 1 jam)</a>`,
      ].join('\n'),
      inlineKeyboard: [
        [
          { text: '🔄 Refresh Link', callback_data: `card:refresh:${item.id}:${item.current_version_number}` },
          { text: '⬅️ Kembali', callback_data: `card:open:${item.id}:${item.current_version_number}` },
        ],
      ],
    });
    return { handled: true, ok: true, action: 'card:dl' };
  }

  // Review Approval ONLY — NEVER triggers publishing!
  if (op === 'review_ok') {
    const res = await approveContentReview({
      workspaceId,
      contentItemId: item.id,
      actorName: `telegram:${userId}`,
    });
    if (!res.ok) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: res.error || 'Gagal menyetujui hasil review.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: 'card:review_ok:failed' };
    }
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: 'Hasil konten disetujui (Review). Publikasi tetap memerlukan persetujuan publikasi terpisah.',
    });
    await rerenderMainCard();
    return { handled: true, ok: true, action: 'card:review_ok' };
  }

  if (op === 'revise') {
    const caps = (agent?.capabilities || {}) as Record<string, unknown>;
    if (agent && caps.revision === false) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: `Agen ${agent.name} tidak mendukung tugas revisi otomatis (capabilities.revision = false).`,
        showAlert: true,
      });
      return { handled: true, ok: false, action: 'card:revise:unsupported' };
    }
    const expiresAt = new Date(Date.now() + TELEGRAM_PENDING_STATE_TTL_MS).toISOString();
    await upsertChatState({
      workspaceId,
      chatId,
      userId,
      pendingAction: 'card:revision_notes',
      pendingPayload: { contentItemId: item.id, versionNumber: item.current_version_number, cardMessageId: messageId },
      pendingExpiresAt: expiresAt,
    });
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: 'Kirim catatan revisi Anda.' });
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: [
        `✏️ <b>Minta Revisi — ${escapeHtml(item.title)}</b> (v${item.current_version_number})`,
        'Balas dengan catatan revisi yang Anda inginkan (contoh: "Potong 5 detik awal, perbesar subtitle, ganti hook").',
        '<i>Berlaku selama 15 menit. Ketik /cancel atau tekan Batal untuk membatalkan.</i>',
      ].join('\n'),
      inlineKeyboard: [[{ text: '❌ Batal', callback_data: `card:cancel:${item.id}:${item.current_version_number}` }]],
    });
    return { handled: true, ok: true, action: 'card:revise:await_input' };
  }

  if (op === 'meta') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: [
        `📝 <b>Edit Metadata — ${escapeHtml(item.title)}</b> (v${item.current_version_number})`,
        `Caption saat ini: ${escapeHtml(truncateText(item.caption || '(kosong)', 260))}`,
        `Hashtag saat ini: ${escapeHtml(truncateText(item.hashtags || '(kosong)', 140))}`,
      ].join('\n'),
      inlineKeyboard: [
        [
          { text: '✏️ Edit Caption', callback_data: `card:edit_cap:${item.id}:${item.current_version_number}` },
          { text: '🏷️ Edit Hashtag', callback_data: `card:edit_tag:${item.id}:${item.current_version_number}` },
        ],
        [
          { text: '💾 Simpan sebagai Draft', callback_data: `card:save_draft:${item.id}:${item.current_version_number}` },
          { text: '⬅️ Kembali', callback_data: `card:back:${item.id}:${item.current_version_number}` },
        ],
      ],
    });
    return { handled: true, ok: true, action: 'card:meta' };
  }

  if (op === 'edit_cap' || op === 'edit_tag') {
    const isCaption = op === 'edit_cap';
    const expiresAt = new Date(Date.now() + TELEGRAM_PENDING_STATE_TTL_MS).toISOString();
    await upsertChatState({
      workspaceId,
      chatId,
      userId,
      pendingAction: isCaption ? 'card:edit_caption' : 'card:edit_hashtag',
      pendingPayload: { contentItemId: item.id, versionNumber: item.current_version_number, cardMessageId: messageId },
      pendingExpiresAt: expiresAt,
    });
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: isCaption ? 'Kirim caption baru.' : 'Kirim hashtag baru.',
    });
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: isCaption
        ? `✏️ <b>Edit Caption — ${escapeHtml(item.title)}</b>\nKirim teks caption baru sekarang.\n<i>Catatan: perubahan metadata otomatis membatalkan persetujuan publikasi yang masih menunggu. Ketik /cancel untuk batal.</i>`
        : `🏷️ <b>Edit Hashtag — ${escapeHtml(item.title)}</b>\nKirim daftar hashtag baru (contoh: <code>#clipmedia #shorts #ai</code>).\n<i>Ketik /cancel untuk batal.</i>`,
      inlineKeyboard: [[{ text: '❌ Batal', callback_data: `card:cancel:${item.id}:${item.current_version_number}` }]],
    });
    return { handled: true, ok: true, action: `card:${op}:await_input` };
  }

  if (op === 'save_draft') {
    const res = await updateContentItem({
      workspaceId,
      contentItemId: item.id,
      actor: 'admin',
      pipelineStage: 'in_review',
    });
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: res.ok ? 'Disimpan sebagai draft (siap review).' : res.error || 'Gagal menyimpan draft.',
      showAlert: !res.ok,
    });
    await rerenderMainCard();
    return { handled: true, ok: res.ok, action: 'card:save_draft' };
  }

  if (op === 'accts' || op === 'tog_acc' || op === 'sel_grp') {
    const allowedIds = agent
      ? resolveAgentAllowedAccounts(workspaceId, agent)
      : (
          db
            .prepare(`SELECT id FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL`)
            .all(workspaceId) as Array<{ id: string }>
        ).map((r) => r.id);

    let selectedSet = new Set(item.target_account_ids);
    if (op === 'tog_acc' && extra) {
      if (!allowedIds.includes(extra)) {
        await answerRouterCallbackQuery({
          workspaceId,
          callbackQueryId,
          text: 'Akun ini di luar izin agen.',
          showAlert: true,
        });
        return { handled: true, ok: false, action: 'card:tog_acc:forbidden' };
      }
      if (selectedSet.has(extra)) selectedSet.delete(extra);
      else selectedSet.add(extra);
      await updateContentItem({
        workspaceId,
        contentItemId: item.id,
        actor: 'admin',
        targetAccountIds: Array.from(selectedSet),
      });
    } else if (op === 'sel_grp' && extra) {
      const grpAccounts = db
        .prepare(`SELECT social_account_id FROM account_group_members WHERE group_id = ?`)
        .all(extra) as Array<{ social_account_id: string }>;
      const allowedSet = new Set(allowedIds);
      const validIds = grpAccounts.map((r) => r.social_account_id).filter((id) => allowedSet.has(id));
      selectedSet = new Set(validIds);
      await updateContentItem({
        workspaceId,
        contentItemId: item.id,
        actor: 'admin',
        targetAccountIds: validIds,
      });
    }

    const accountRows =
      allowedIds.length > 0
        ? (db
            .prepare(
              `SELECT id, display_name, platform FROM social_accounts
               WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${allowedIds.map(() => '?').join(',')})`
            )
            .all(workspaceId, ...allowedIds) as Array<{ id: string; display_name: string; platform: string }>)
        : [];
    const groups = db
      .prepare(`SELECT id, name FROM account_groups WHERE workspace_id = ? AND archived_at IS NULL ORDER BY name ASC LIMIT 4`)
      .all(workspaceId) as Array<{ id: string; name: string }>;

    const keyboard: InlineButton[][] = [];
    for (const acc of accountRows.slice(0, 8)) {
      const checked = selectedSet.has(acc.id) ? '✅ ' : '⬜ ';
      keyboard.push([
        {
          text: `${checked}${truncateText(acc.display_name, 26)} (${acc.platform})`,
          callback_data: `card:tog_acc:${item.id}:${item.current_version_number}:${acc.id}`,
        },
      ]);
    }
    if (groups.length > 0) {
      keyboard.push(
        groups.slice(0, 2).map((g) => ({
          text: `👥 Grup: ${truncateText(g.name, 16)}`,
          callback_data: `card:sel_grp:${item.id}:${item.current_version_number}:${g.id}`,
        }))
      );
    }
    keyboard.push([{ text: '✅ Selesai & Kembali', callback_data: `card:back:${item.id}:${item.current_version_number}` }]);

    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: op === 'accts' ? undefined : `Akun tujuan diperbarui (${selectedSet.size} dipilih).`,
    });
    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: `📣 <b>Pilih Akun / Grup Tujuan — ${escapeHtml(item.title)}</b>\nDipilih: <b>${selectedSet.size}</b> akun (hanya akun yang diizinkan agen).`,
      inlineKeyboard: keyboard,
    });
    return { handled: true, ok: true, action: `card:${op}` };
  }

  if (op === 'pub') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    const accountNames = resolveAccountNames(workspaceId, item.target_account_ids);
    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: [
        `🚀 <b>Publikasi & Jadwal — ${escapeHtml(item.title)}</b> (v${item.current_version_number})`,
        `Status Review: ${formatReviewLabel(item.review_status)}`,
        `Akun Tujuan: ${accountNames.length > 0 ? escapeHtml(accountNames.join(', ')) : '<i>Belum dipilih</i>'}`,
        '',
        '<i>Setiap publikasi dari Telegram memerlukan kartu Persetujuan Publikasi terpisah sebelum dijalankan.</i>',
      ].join('\n'),
      inlineKeyboard: [
        [{ text: '🚀 Publikasikan Sekarang (Ajukan Approval)', callback_data: `card:pub_now:${item.id}:${item.current_version_number}` }],
        [
          { text: '⏰ +1 Jam', callback_data: `card:sched_preset:${item.id}:${item.current_version_number}:1h` },
          { text: '⏰ +3 Jam', callback_data: `card:sched_preset:${item.id}:${item.current_version_number}:3h` },
        ],
        [
          { text: '🌅 Besok 09:00 WIB', callback_data: `card:sched_preset:${item.id}:${item.current_version_number}:tmrw9` },
          { text: '📅 Input Waktu Manual', callback_data: `card:sched_custom:${item.id}:${item.current_version_number}` },
        ],
        [
          { text: '📣 Ubah Akun', callback_data: `card:accts:${item.id}:${item.current_version_number}` },
          { text: '⬅️ Kembali', callback_data: `card:back:${item.id}:${item.current_version_number}` },
        ],
      ],
    });
    return { handled: true, ok: true, action: 'card:pub' };
  }

  if (op === 'pub_now' || op === 'sched_preset') {
    if (!item.current_media_asset_id) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Konten ini belum memiliki file media.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: `card:${op}:no_media` };
    }
    if (!item.target_account_ids || item.target_account_ids.length === 0) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Pilih minimal satu akun tujuan terlebih dahulu.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: `card:${op}:no_accounts` };
    }
    const effectiveAgent =
      agent || listLocalWorkspaceAgents(workspaceId, { includeArchived: false }).find((a) => a.is_enabled) || null;
    if (!effectiveAgent) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Tidak ada AI Agent aktif untuk membuat permintaan persetujuan publikasi.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: `card:${op}:no_agent` };
    }

    let scheduleMode: 'now' | 'scheduled' = 'now';
    let scheduledAt: string | null = null;
    if (op === 'sched_preset') {
      scheduleMode = 'scheduled';
      const now = Date.now();
      if (extra === '1h') scheduledAt = new Date(now + 60 * 60 * 1000).toISOString();
      else if (extra === '3h') scheduledAt = new Date(now + 3 * 60 * 60 * 1000).toISOString();
      else {
        const d = new Date(now + 24 * 60 * 60 * 1000);
        d.setUTCHours(2, 0, 0, 0);
        scheduledAt = d.toISOString();
      }
      const conflicts = detectScheduleConflicts({
        workspaceId,
        accountIds: item.target_account_ids,
        scheduledAt,
        excludeContentItemId: item.id,
      });
      if (conflicts.length > 0) {
        await sendRouterTelegramMessage({
          workspaceId,
          chatId,
          text: `⚠️ <b>Peringatan Konflik Jadwal</b>\nTerdapat ${conflicts.length} jadwal berdekatan dalam ±30 menit pada akun tujuan. Persetujuan publikasi tetap dibuat agar Anda dapat meninjaunya sebelum menyetujui.`,
        });
      }
    }

    const approvalRes = await createTelegramPublishingApproval({
      workspaceId,
      agentId: effectiveAgent.id,
      telegramChatId: chatId,
      telegramUserId: userId,
      mediaAssetId: item.current_media_asset_id,
      accountIds: item.target_account_ids,
      caption: item.caption || '',
      hashtags: item.hashtags || '',
      privacyStatus: 'public',
      scheduleMode,
      scheduledAt,
      contentItemId: item.id,
      batchId: item.batch_id,
      mediaVersionNumber: item.current_version_number,
    });

    if (!approvalRes.ok) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: approvalRes.error,
        showAlert: true,
      });
      return { handled: true, ok: false, action: `card:${op}:approval_failed` };
    }

    await deliverPublishingApprovalToTelegram({
      workspaceId,
      agent: effectiveAgent,
      approval: approvalRes.approval,
      accounts: approvalRes.accounts,
      mediaFilename: item.media?.original_filename || item.title,
    });

    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: 'Kartu Persetujuan Publikasi dikirim. Silakan konfirmasi untuk mengeksekusi.',
    });
    return { handled: true, ok: true, action: `card:${op}:approval_created` };
  }

  if (op === 'sched_custom') {
    const expiresAt = new Date(Date.now() + TELEGRAM_PENDING_STATE_TTL_MS).toISOString();
    await upsertChatState({
      workspaceId,
      chatId,
      userId,
      pendingAction: 'card:custom_schedule',
      pendingPayload: { contentItemId: item.id, versionNumber: item.current_version_number, cardMessageId: messageId },
      pendingExpiresAt: expiresAt,
    });
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: 'Kirim tanggal & jam WIB.' });
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: [
        `📅 <b>Jadwal Manual — ${escapeHtml(item.title)}</b>`,
        'Kirim waktu jadwal dalam format WIB: <code>YYYY-MM-DD HH:mm</code>',
        'Contoh: <code>2026-12-20 19:30</code>',
        '<i>Ketik /cancel untuk membatalkan.</i>',
      ].join('\n'),
      inlineKeyboard: [[{ text: '❌ Batal', callback_data: `card:cancel:${item.id}:${item.current_version_number}` }]],
    });
    return { handled: true, ok: true, action: 'card:sched_custom:await_input' };
  }

  if (op === 'vers') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    const lines = [
      `🕒 <b>Riwayat Versi — ${escapeHtml(item.title)}</b>`,
      `Versi aktif saat ini: <b>v${item.current_version_number}</b>`,
      '',
    ];
    const keyboard: InlineButton[][] = [];
    for (const v of versions.slice(0, 8)) {
      const activeBadge = v.is_current ? ' ✅ (Aktif)' : '';
      lines.push(
        `• <b>v${v.version_number}</b>${activeBadge} — ${escapeHtml(truncateText(v.change_summary || v.created_by_type, 45))} (${formatBytes(v.media?.file_size_bytes)})`
      );
      if (!v.is_current) {
        keyboard.push([
          {
            text: `↩️ Pulihkan ke v${v.version_number}`,
            callback_data: `card:restore_ver:${item.id}:${v.version_number}`,
          },
        ]);
      }
    }
    keyboard.push([{ text: '⬅️ Kembali', callback_data: `card:back:${item.id}:${item.current_version_number}` }]);

    await updateCardInPlaceOrSendNew({
      workspaceId,
      chatId,
      messageId,
      text: lines.join('\n'),
      inlineKeyboard: keyboard,
    });
    return { handled: true, ok: true, action: 'card:vers' };
  }

  if (op === 'restore_ver') {
    const targetVersion = Number(parts[3]);
    if (!Number.isFinite(targetVersion) || targetVersion <= 0) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Nomor versi tidak valid.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: 'card:restore_ver:invalid' };
    }
    const res = await switchContentMediaVersion({
      workspaceId,
      contentItemId: item.id,
      versionNumber: targetVersion,
    });
    if (!res.ok) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: res.error || 'Gagal memulihkan versi.',
        showAlert: true,
      });
      return { handled: true, ok: false, action: 'card:restore_ver:failed' };
    }
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: `Dipulihkan ke v${targetVersion}. Status review direset & approval pending dibatalkan otomatis.`,
    });
    await rerenderMainCard();
    return { handled: true, ok: true, action: 'card:restore_ver' };
  }

  if (op === 'cancel') {
    await upsertChatState({
      workspaceId,
      chatId,
      userId,
      pendingAction: null,
      pendingPayload: null,
      pendingExpiresAt: null,
    });
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: 'Aksi dibatalkan.' });
    await rerenderMainCard();
    return { handled: true, ok: true, action: 'card:cancel' };
  }

  return { handled: false, ok: false };
}

// ============================================================================
// PERSISTENT MULTI-STEP TEXT INPUT HANDLER (AUTO-EXPIRY + SAFE FALLTHROUGH)
// ============================================================================

export async function handlePhase4PendingTextInput(params: {
  workspaceId: string;
  chatId: string;
  userId: string;
  rawText: string;
  state: ChatStateRow | null;
}): Promise<{ handled: boolean; ok: boolean; action?: string }> {
  const { workspaceId, chatId, userId, rawText, state } = params;
  const pendingAction = state?.pending_action || null;
  if (!pendingAction || !pendingAction.startsWith('card:')) {
    return { handled: false, ok: false };
  }

  const trimmed = rawText.trim();
  const clearPending = () =>
    upsertChatState({
      workspaceId,
      chatId,
      userId,
      pendingAction: null,
      pendingPayload: null,
      pendingExpiresAt: null,
    });

  if (trimmed.toLowerCase() === '/cancel' || trimmed.toLowerCase() === 'batal') {
    await clearPending();
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: '❌ Aksi multi-langkah dibatalkan. Anda dapat langsung mengirim pesan biasa ke AI Agent aktif.',
      inlineKeyboard: [[{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]],
    });
    return { handled: true, ok: true, action: 'pending:cancelled' };
  }

  // Automatic expiry check — expired state NEVER hijacks normal conversation!
  if (state?.pending_expires_at) {
    const expMs = new Date(state.pending_expires_at).getTime();
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      await clearPending();
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: '⌛ Sesi input sebelumnya sudah kedaluwarsa (>15 menit) dan dibersihkan otomatis. Pesan Anda diteruskan seperti biasa.',
      });
      return { handled: false, ok: true, action: 'pending:expired' };
    }
  }

  const payload = parsePendingPayload(state?.pending_payload_json);
  const contentItemId = typeof payload.contentItemId === 'string' ? payload.contentItemId : '';
  if (!contentItemId) {
    await clearPending();
    return { handled: false, ok: false };
  }

  const detail = await getContentItemDetail(workspaceId, contentItemId);
  if (!detail) {
    await clearPending();
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: '⚠️ Konten yang sedang diedit tidak lagi ditemukan. Status input dibersihkan.',
    });
    return { handled: true, ok: false, action: 'pending:item_missing' };
  }

  const { item } = detail;

  if (pendingAction === 'card:edit_caption') {
    await clearPending();
    const res = await updateContentItem({
      workspaceId,
      contentItemId: item.id,
      actor: 'admin',
      caption: trimmed,
    });
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: res.ok
        ? `✅ <b>Caption diperbarui</b> untuk <b>${escapeHtml(item.title)}</b>.${
            res.supersededApprovals
              ? `\n<i>${res.supersededApprovals} persetujuan publikasi sebelumnya dibatalkan otomatis karena caption berubah.</i>`
              : ''
          }`
        : `❌ Gagal memperbarui caption: ${escapeHtml(res.error || '')}`,
      inlineKeyboard: [
        [{ text: '🎬 Buka Kartu Konten', callback_data: `card:open:${item.id}:${item.current_version_number}` }],
      ],
    });
    return { handled: true, ok: res.ok, action: 'pending:edit_caption' };
  }

  if (pendingAction === 'card:edit_hashtag') {
    await clearPending();
    const res = await updateContentItem({
      workspaceId,
      contentItemId: item.id,
      actor: 'admin',
      hashtags: trimmed,
    });
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: res.ok
        ? `✅ <b>Hashtag diperbarui</b> untuk <b>${escapeHtml(item.title)}</b>.`
        : `❌ Gagal memperbarui hashtag: ${escapeHtml(res.error || '')}`,
      inlineKeyboard: [
        [{ text: '🎬 Buka Kartu Konten', callback_data: `card:open:${item.id}:${item.current_version_number}` }],
      ],
    });
    return { handled: true, ok: res.ok, action: 'pending:edit_hashtag' };
  }

  if (pendingAction === 'card:revision_notes') {
    await clearPending();
    const revRes = await createContentRevision({
      workspaceId,
      contentItemId: item.id,
      instructions: trimmed,
      requestedByType: 'telegram',
      requestedById: userId,
      telegramChatId: chatId,
      telegramUserId: userId,
    });
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: revRes.ok
        ? [
            `✏️ <b>Permintaan Revisi Dikirim ke AI Agent</b>`,
            `Konten: <b>${escapeHtml(item.title)}</b> (basis v${item.current_version_number})`,
            `Catatan: ${escapeHtml(truncateText(trimmed, 240))}`,
            revRes.taskId ? `Tugas Antrean: <code>#${revRes.taskId.slice(0, 8)}</code>` : '',
          ]
            .filter(Boolean)
            .join('\n')
        : `❌ Gagal mengirim revisi: ${escapeHtml(revRes.error || '')}`,
      inlineKeyboard: [
        [{ text: '🎬 Buka Kartu Konten', callback_data: `card:open:${item.id}:${item.current_version_number}` }],
      ],
    });
    return { handled: true, ok: revRes.ok, action: 'pending:revision_notes' };
  }

  if (pendingAction === 'card:custom_schedule') {
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})[\sT](\d{2}:\d{2})$/);
    if (!match) {
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: '⚠️ Format waktu belum valid. Gunakan format WIB <code>YYYY-MM-DD HH:mm</code> (contoh: <code>2026-12-20 19:30</code>) atau ketik <code>/cancel</code>.',
      });
      return { handled: true, ok: false, action: 'pending:custom_schedule:invalid_format' };
    }
    const isoWib = `${match[1]}T${match[2]}:00+07:00`;
    const parsed = new Date(isoWib);
    if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= Date.now()) {
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: '⚠️ Waktu jadwal harus di masa depan. Kirim ulang format <code>YYYY-MM-DD HH:mm</code> atau ketik <code>/cancel</code>.',
      });
      return { handled: true, ok: false, action: 'pending:custom_schedule:past_time' };
    }

    await clearPending();
    if (!item.current_media_asset_id || item.target_account_ids.length === 0) {
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: '⚠️ Pastikan konten memiliki media dan minimal 1 akun tujuan sebelum menjadwalkan.',
        inlineKeyboard: [
          [{ text: '🎬 Buka Kartu Konten', callback_data: `card:open:${item.id}:${item.current_version_number}` }],
        ],
      });
      return { handled: true, ok: false, action: 'pending:custom_schedule:incomplete' };
    }

    const effectiveAgent =
      (item.agent_id ? getWorkspaceAgent(workspaceId, item.agent_id) : null) ||
      listLocalWorkspaceAgents(workspaceId, { includeArchived: false }).find((a) => a.is_enabled) ||
      null;
    if (!effectiveAgent) {
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: '❌ Tidak ada AI Agent aktif untuk membuat permintaan persetujuan jadwal.',
      });
      return { handled: true, ok: false, action: 'pending:custom_schedule:no_agent' };
    }

    const scheduledIso = parsed.toISOString();
    const conflicts = detectScheduleConflicts({
      workspaceId,
      accountIds: item.target_account_ids,
      scheduledAt: scheduledIso,
      excludeContentItemId: item.id,
    });

    const approvalRes = await createTelegramPublishingApproval({
      workspaceId,
      agentId: effectiveAgent.id,
      telegramChatId: chatId,
      telegramUserId: userId,
      mediaAssetId: item.current_media_asset_id,
      accountIds: item.target_account_ids,
      caption: item.caption || '',
      hashtags: item.hashtags || '',
      privacyStatus: 'public',
      scheduleMode: 'scheduled',
      scheduledAt: scheduledIso,
      contentItemId: item.id,
      batchId: item.batch_id,
      mediaVersionNumber: item.current_version_number,
    });

    if (!approvalRes.ok) {
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: `❌ Gagal membuat persetujuan jadwal: ${escapeHtml(approvalRes.error)}`,
      });
      return { handled: true, ok: false, action: 'pending:custom_schedule:approval_failed' };
    }

    if (conflicts.length > 0) {
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: `⚠️ Terdeteksi ${conflicts.length} konflik jadwal dalam ±30 menit pada akun tujuan. Tinjau sebelum menekan Setujui Publikasi.`,
      });
    }

    await deliverPublishingApprovalToTelegram({
      workspaceId,
      agent: effectiveAgent,
      approval: approvalRes.approval,
      accounts: approvalRes.accounts,
      mediaFilename: item.media?.original_filename || item.title,
    });

    return { handled: true, ok: true, action: 'pending:custom_schedule:approval_created' };
  }

  return { handled: false, ok: false };
}
