import { db, newId, nowIso } from './db.ts';
import { decryptSecret, encryptSecret, maskSecret } from './crypto.ts';
import { deleteRemoteRecord, scheduleBackgroundSync } from './sync.ts';

export type TelegramNotificationKey =
  | 'video_received'
  | 'publishing_scheduled'
  | 'publishing_started'
  | 'publishing_successful'
  | 'publishing_failed'
  | 'published_post_links'
  | 'batch_summary';

export type TelegramNotificationPrefs = Record<TelegramNotificationKey, boolean>;

export const TELEGRAM_NOTIFICATION_KEYS: TelegramNotificationKey[] = [
  'video_received',
  'publishing_scheduled',
  'publishing_started',
  'publishing_successful',
  'publishing_failed',
  'published_post_links',
  'batch_summary',
];

export const DEFAULT_TELEGRAM_NOTIFICATIONS: TelegramNotificationPrefs = {
  video_received: true,
  publishing_scheduled: true,
  publishing_started: true,
  publishing_successful: true,
  publishing_failed: true,
  published_post_links: true,
  batch_summary: true,
};

export interface TelegramConfigRow {
  workspace_id: string;
  bot_token_encrypted: string | null;
  bot_token_masked: string | null;
  chat_id: string | null;
  bot_username: string | null;
  bot_name: string | null;
  chat_title: string | null;
  is_enabled: number;
  connection_status: string;
  notifications_json: string;
  last_tested_at: string | null;
  last_notified_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface TelegramPublicConfig {
  configured: boolean;
  hasBotToken: boolean;
  botTokenMasked: string;
  chatId: string;
  botUsername: string | null;
  botName: string | null;
  chatTitle: string | null;
  isEnabled: boolean;
  connectionStatus: string;
  notifications: TelegramNotificationPrefs;
  lastTestedAt: string | null;
  lastNotifiedAt: string | null;
  lastError: string | null;
  updatedAt: string | null;
}

export interface TelegramLogRow {
  id: string;
  workspace_id: string;
  event_type: string;
  chat_id: string | null;
  message_preview: string;
  status: 'success' | 'failed' | 'skipped';
  telegram_message_id: string | null;
  http_status: number | null;
  error_message: string | null;
  created_at: string;
}

export interface TelegramTestResult {
  ok: boolean;
  testedAt: string;
  connectionStatus: string;
  botUsername: string | null;
  botName: string | null;
  chatTitle: string | null;
  message: string;
}

export interface TelegramSendMessageResult {
  ok: boolean;
  sentAt: string;
  telegramMessageId: string | null;
  httpStatus: number | null;
  connectionStatus: string;
  message: string;
}

const BOT_TOKEN_REGEX = /^\d{5,16}:[A-Za-z0-9_-]{20,120}$/;
const CHAT_ID_REGEX = /^(?:-?\d{4,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

export function isValidTelegramBotToken(token: string): boolean {
  return BOT_TOKEN_REGEX.test(token.trim());
}

export function isValidTelegramChatId(chatId: string): boolean {
  return CHAT_ID_REGEX.test(chatId.trim());
}

export function sanitizeTelegramError(message: string, rawToken?: string | null): string {
  let out = String(message || 'Kesalahan komunikasi Telegram Bot API.');
  if (rawToken && rawToken.trim()) {
    out = out.split(rawToken.trim()).join('[REDACTED_BOT_TOKEN]');
  }
  out = out.replace(/bot\d{5,16}:[A-Za-z0-9_-]{10,120}/gi, 'bot[REDACTED]');
  out = out.replace(/\b\d{5,16}:[A-Za-z0-9_-]{20,120}\b/g, '[REDACTED_BOT_TOKEN]');
  return out.slice(0, 400);
}

export function escapeTelegramHtml(input: string | number | null | undefined): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function parseTelegramNotifications(raw?: string | null): TelegramNotificationPrefs {
  const result: TelegramNotificationPrefs = { ...DEFAULT_TELEGRAM_NOTIFICATIONS };
  if (!raw) return result;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const key of TELEGRAM_NOTIFICATION_KEYS) {
      if (typeof parsed[key] === 'boolean') {
        result[key] = parsed[key] as boolean;
      }
    }
  } catch {
    // fallback to defaults
  }
  return result;
}

function toPublicConfig(row?: TelegramConfigRow): TelegramPublicConfig {
  if (!row) {
    return {
      configured: false,
      hasBotToken: false,
      botTokenMasked: '',
      chatId: '',
      botUsername: null,
      botName: null,
      chatTitle: null,
      isEnabled: false,
      connectionStatus: 'Not Configured',
      notifications: { ...DEFAULT_TELEGRAM_NOTIFICATIONS },
      lastTestedAt: null,
      lastNotifiedAt: null,
      lastError: null,
      updatedAt: null,
    };
  }
  const hasBotToken = Boolean(row.bot_token_encrypted);
  const configured = hasBotToken && Boolean(row.chat_id);
  return {
    configured,
    hasBotToken,
    botTokenMasked: row.bot_token_masked || '',
    chatId: row.chat_id || '',
    botUsername: row.bot_username || null,
    botName: row.bot_name || null,
    chatTitle: row.chat_title || null,
    isEnabled: Boolean(row.is_enabled),
    connectionStatus: row.connection_status || 'Not Configured',
    notifications: parseTelegramNotifications(row.notifications_json),
    lastTestedAt: row.last_tested_at || null,
    lastNotifiedAt: row.last_notified_at || null,
    lastError: row.last_error || null,
    updatedAt: row.updated_at || null,
  };
}

/**
 * Outgoing-only Telegram Bot API transport.
 * Intentionally restricted to read-only verification (`getMe`, `getChat`) and
 * outgoing `sendMessage` notifications — NEVER modifies or deletes webhooks.
 */
async function callTelegramBotApi<T>(
  botToken: string,
  method: 'getMe' | 'getChat' | 'sendMessage',
  payload?: Record<string, unknown>
): Promise<{ ok: boolean; status: number; result?: T; description?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const endpoint = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/${method}`;
    const resp = await fetch(endpoint, {
      method: payload ? 'POST' : 'GET',
      headers: payload ? { 'Content-Type': 'application/json; charset=utf-8' } : undefined,
      body: payload ? JSON.stringify(payload) : undefined,
      signal: controller.signal,
    });
    const json = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: T;
      description?: string;
      error_code?: number;
    };
    return {
      ok: Boolean(resp.ok && json.ok),
      status: resp.status || Number(json.error_code || 0),
      result: json.result,
      description: json.description ? sanitizeTelegramError(json.description, botToken) : undefined,
    };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.name === 'AbortError'
          ? 'Permintaan ke Telegram Bot API timeout (10 detik).'
          : sanitizeTelegramError(err.message, botToken)
        : 'Gagal menghubungi server Telegram Bot API.';
    return {
      ok: false,
      status: 0,
      description: msg,
    };
  } finally {
    clearTimeout(timer);
  }
}

function appendTelegramLog(entry: {
  workspaceId: string;
  eventType: string;
  chatId: string | null;
  messagePreview: string;
  status: 'success' | 'failed' | 'skipped';
  telegramMessageId?: string | null;
  httpStatus?: number | null;
  errorMessage?: string | null;
}): void {
  try {
    db.prepare(
      `INSERT INTO telegram_notification_logs (
        id, workspace_id, event_type, chat_id, message_preview, status,
        telegram_message_id, http_status, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      newId(),
      entry.workspaceId,
      entry.eventType,
      entry.chatId,
      entry.messagePreview.slice(0, 500),
      entry.status,
      entry.telegramMessageId ?? null,
      entry.httpStatus ?? null,
      entry.errorMessage ? entry.errorMessage.slice(0, 400) : null,
      nowIso()
    );
  } catch {
    // Non-blocking audit log
  }
}

export function getTelegramIntegrationState(workspaceId: string): {
  config: TelegramPublicConfig;
  logs: TelegramLogRow[];
} {
  const row = db
    .prepare(`SELECT * FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as TelegramConfigRow | undefined;

  const logs = db
    .prepare(
      `SELECT id, workspace_id, event_type, chat_id, message_preview, status,
              telegram_message_id, http_status, error_message, created_at
       FROM telegram_notification_logs
       WHERE workspace_id = ?
       ORDER BY created_at DESC
       LIMIT 40`
    )
    .all(workspaceId) as unknown as TelegramLogRow[];

  return {
    config: toPublicConfig(row),
    logs,
  };
}

export function saveTelegramConfig(
  workspaceId: string,
  input: {
    botToken?: string;
    chatId?: string;
    isEnabled?: boolean;
    notifications?: Partial<TelegramNotificationPrefs>;
  }
): TelegramPublicConfig {
  const existing = db
    .prepare(`SELECT * FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as TelegramConfigRow | undefined;

  const ts = nowIso();
  const nextTokenRaw = input.botToken?.trim();
  if (nextTokenRaw && !isValidTelegramBotToken(nextTokenRaw)) {
    throw new Error('Format Telegram Bot Token tidak valid. Contoh format: 123456789:AAH...');
  }

  const nextChatRaw = input.chatId !== undefined ? input.chatId.trim() : existing?.chat_id || '';
  if (nextChatRaw && !isValidTelegramChatId(nextChatRaw)) {
    throw new Error('Format Chat ID tidak valid. Gunakan ID numerik (mis. -1001234567890) atau @username.');
  }

  const botTokenEncrypted = nextTokenRaw
    ? encryptSecret(nextTokenRaw)
    : existing?.bot_token_encrypted || null;
  const botTokenMasked = nextTokenRaw
    ? maskSecret(nextTokenRaw)
    : existing?.bot_token_masked || null;
  const chatId = nextChatRaw || null;

  const currentPrefs = parseTelegramNotifications(existing?.notifications_json);
  const nextPrefs: TelegramNotificationPrefs = { ...currentPrefs };
  if (input.notifications) {
    for (const key of TELEGRAM_NOTIFICATION_KEYS) {
      if (typeof input.notifications[key] === 'boolean') {
        nextPrefs[key] = input.notifications[key] as boolean;
      }
    }
  }

  const credentialsChanged = Boolean(nextTokenRaw) || (input.chatId !== undefined && chatId !== (existing?.chat_id || null));
  const hasCreds = Boolean(botTokenEncrypted && chatId);
  const isEnabled =
    input.isEnabled !== undefined
      ? input.isEnabled
        ? 1
        : 0
      : existing
      ? existing.is_enabled
      : hasCreds
      ? 1
      : 0;

  let connectionStatus = 'Not Configured';
  if (!hasCreds) {
    connectionStatus = 'Not Configured';
  } else if (!isEnabled) {
    connectionStatus = 'Disabled';
  } else if (credentialsChanged) {
    // Require genuine Bot API test before marking Connected
    connectionStatus = 'Configured';
  } else if (existing?.connection_status === 'Connected') {
    connectionStatus = 'Connected';
  } else {
    connectionStatus = 'Configured';
  }

  const botUsername = credentialsChanged ? null : existing?.bot_username || null;
  const botName = credentialsChanged ? null : existing?.bot_name || null;
  const chatTitle = credentialsChanged ? null : existing?.chat_title || null;
  const lastError = credentialsChanged ? null : existing?.last_error || null;

  db.prepare(
    `INSERT INTO telegram_configs (
      workspace_id, bot_token_encrypted, bot_token_masked, chat_id,
      bot_username, bot_name, chat_title, is_enabled, connection_status,
      notifications_json, last_tested_at, last_notified_at, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id) DO UPDATE SET
      bot_token_encrypted = excluded.bot_token_encrypted,
      bot_token_masked = excluded.bot_token_masked,
      chat_id = excluded.chat_id,
      bot_username = excluded.bot_username,
      bot_name = excluded.bot_name,
      chat_title = excluded.chat_title,
      is_enabled = excluded.is_enabled,
      connection_status = excluded.connection_status,
      notifications_json = excluded.notifications_json,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at`
  ).run(
    workspaceId,
    botTokenEncrypted,
    botTokenMasked,
    chatId,
    botUsername,
    botName,
    chatTitle,
    isEnabled,
    connectionStatus,
    JSON.stringify(nextPrefs),
    existing?.last_tested_at || null,
    existing?.last_notified_at || null,
    lastError,
    existing?.created_at || ts,
    ts
  );

  scheduleBackgroundSync(workspaceId);
  return getTelegramIntegrationState(workspaceId).config;
}

export function deleteTelegramConfig(workspaceId: string): void {
  db.prepare(`DELETE FROM telegram_configs WHERE workspace_id = ?`).run(workspaceId);
  void deleteRemoteRecord('telegram_configs', 'workspace_id', workspaceId);
  scheduleBackgroundSync(workspaceId);
}

export async function testTelegramConnection(workspaceId: string): Promise<TelegramTestResult> {
  const testedAt = nowIso();
  const row = db
    .prepare(`SELECT * FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as TelegramConfigRow | undefined;

  if (!row || !row.bot_token_encrypted || !row.chat_id) {
    return {
      ok: false,
      testedAt,
      connectionStatus: 'Not Configured',
      botUsername: null,
      botName: null,
      chatTitle: null,
      message: 'Bot Token dan Chat ID Telegram belum dikonfigurasi.',
    };
  }

  let botToken: string;
  try {
    botToken = decryptSecret(row.bot_token_encrypted);
  } catch {
    const errMsg = 'Token bot tersimpan tidak dapat didekripsi. Masukkan ulang Bot Token.';
    db.prepare(
      `UPDATE telegram_configs SET connection_status = 'Error', last_tested_at = ?, last_error = ?, updated_at = ? WHERE workspace_id = ?`
    ).run(testedAt, errMsg, testedAt, workspaceId);
    appendTelegramLog({
      workspaceId,
      eventType: 'connection_test',
      chatId: row.chat_id,
      messagePreview: 'Uji koneksi Bot Telegram',
      status: 'failed',
      errorMessage: errMsg,
    });
    return {
      ok: false,
      testedAt,
      connectionStatus: 'Error',
      botUsername: null,
      botName: null,
      chatTitle: null,
      message: errMsg,
    };
  }

  const meRes = await callTelegramBotApi<{ id: number; username?: string; first_name?: string }>(
    botToken,
    'getMe'
  );
  if (!meRes.ok || !meRes.result) {
    const errMsg = meRes.description || `Bot Token ditolak oleh Telegram API (HTTP ${meRes.status || 'jaringan'}).`;
    db.prepare(
      `UPDATE telegram_configs SET connection_status = 'Error', last_tested_at = ?, last_error = ?, updated_at = ? WHERE workspace_id = ?`
    ).run(testedAt, errMsg, testedAt, workspaceId);
    appendTelegramLog({
      workspaceId,
      eventType: 'connection_test',
      chatId: row.chat_id,
      messagePreview: 'Verifikasi Bot Token (getMe)',
      status: 'failed',
      httpStatus: meRes.status || null,
      errorMessage: errMsg,
    });
    scheduleBackgroundSync(workspaceId);
    return {
      ok: false,
      testedAt,
      connectionStatus: 'Error',
      botUsername: null,
      botName: null,
      chatTitle: null,
      message: errMsg,
    };
  }

  const botUsername = meRes.result.username ? `@${meRes.result.username}` : null;
  const botName = meRes.result.first_name || null;

  const chatRes = await callTelegramBotApi<{
    id: number;
    title?: string;
    username?: string;
    first_name?: string;
    type?: string;
  }>(botToken, 'getChat', { chat_id: row.chat_id });

  if (!chatRes.ok || !chatRes.result) {
    const errMsg =
      chatRes.description ||
      `Bot ${botUsername || ''} aktif, tetapi Chat ID ${row.chat_id} tidak ditemukan atau bot belum memulai chat/diundang ke grup.`;
    db.prepare(
      `UPDATE telegram_configs
       SET bot_username = ?, bot_name = ?, connection_status = 'Error', last_tested_at = ?, last_error = ?, updated_at = ?
       WHERE workspace_id = ?`
    ).run(botUsername, botName, testedAt, errMsg, testedAt, workspaceId);
    appendTelegramLog({
      workspaceId,
      eventType: 'connection_test',
      chatId: row.chat_id,
      messagePreview: `Verifikasi target chat (${botUsername || 'bot'})`,
      status: 'failed',
      httpStatus: chatRes.status || null,
      errorMessage: errMsg,
    });
    scheduleBackgroundSync(workspaceId);
    return {
      ok: false,
      testedAt,
      connectionStatus: 'Error',
      botUsername,
      botName,
      chatTitle: null,
      message: errMsg,
    };
  }

  const chatTitle =
    chatRes.result.title ||
    (chatRes.result.username ? `@${chatRes.result.username}` : chatRes.result.first_name) ||
    row.chat_id;

  const nextStatus = row.is_enabled ? 'Connected' : 'Disabled';
  db.prepare(
    `UPDATE telegram_configs
     SET bot_username = ?, bot_name = ?, chat_title = ?, connection_status = ?,
         last_tested_at = ?, last_error = NULL, updated_at = ?
     WHERE workspace_id = ?`
  ).run(botUsername, botName, chatTitle, nextStatus, testedAt, testedAt, workspaceId);

  appendTelegramLog({
    workspaceId,
    eventType: 'connection_test',
    chatId: row.chat_id,
    messagePreview: `Koneksi berhasil: ${botUsername || botName || 'Bot'} -> ${chatTitle}`,
    status: 'success',
    httpStatus: chatRes.status || 200,
  });
  scheduleBackgroundSync(workspaceId);

  return {
    ok: true,
    testedAt,
    connectionStatus: nextStatus,
    botUsername,
    botName,
    chatTitle,
    message: row.is_enabled
      ? `Terhubung ke ${botUsername || botName || 'Bot Telegram'} dan target chat "${chatTitle}". Webhook Telegram Muse tidak diubah.`
      : `Bot ${botUsername || botName || 'Telegram'} dan target "${chatTitle}" valid, namun pengiriman notifikasi sedang dinonaktifkan.`,
  };
}

async function dispatchRawTelegramMessage(
  workspaceId: string,
  eventType: string,
  htmlText: string,
  previewText: string,
  options: { requireEnabled: boolean }
): Promise<{
  ok: boolean;
  telegramMessageId: string | null;
  httpStatus: number | null;
  connectionStatus: string;
  errorMessage: string | null;
}> {
  const row = db
    .prepare(`SELECT * FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as TelegramConfigRow | undefined;

  if (!row || !row.bot_token_encrypted || !row.chat_id) {
    return {
      ok: false,
      telegramMessageId: null,
      httpStatus: null,
      connectionStatus: 'Not Configured',
      errorMessage: 'Konfigurasi Bot Token dan Chat ID Telegram belum lengkap.',
    };
  }

  if (options.requireEnabled && !row.is_enabled) {
    return {
      ok: false,
      telegramMessageId: null,
      httpStatus: null,
      connectionStatus: 'Disabled',
      errorMessage: 'Notifikasi Telegram sedang dinonaktifkan.',
    };
  }

  let botToken: string;
  try {
    botToken = decryptSecret(row.bot_token_encrypted);
  } catch {
    const errMsg = 'Token bot tersimpan tidak dapat didekripsi.';
    appendTelegramLog({
      workspaceId,
      eventType,
      chatId: row.chat_id,
      messagePreview: previewText,
      status: 'failed',
      errorMessage: errMsg,
    });
    return {
      ok: false,
      telegramMessageId: null,
      httpStatus: null,
      connectionStatus: 'Error',
      errorMessage: errMsg,
    };
  }

  const sendRes = await callTelegramBotApi<{ message_id?: number }>(botToken, 'sendMessage', {
    chat_id: row.chat_id,
    text: htmlText,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });

  const ts = nowIso();
  if (!sendRes.ok) {
    const errMsg = sendRes.description || `Gagal mengirim pesan Telegram (HTTP ${sendRes.status || 'jaringan'}).`;
    db.prepare(
      `UPDATE telegram_configs SET connection_status = 'Error', last_error = ?, updated_at = ? WHERE workspace_id = ?`
    ).run(errMsg, ts, workspaceId);
    appendTelegramLog({
      workspaceId,
      eventType,
      chatId: row.chat_id,
      messagePreview: previewText,
      status: 'failed',
      httpStatus: sendRes.status || null,
      errorMessage: errMsg,
    });
    scheduleBackgroundSync(workspaceId);
    return {
      ok: false,
      telegramMessageId: null,
      httpStatus: sendRes.status || null,
      connectionStatus: 'Error',
      errorMessage: errMsg,
    };
  }

  const msgId = sendRes.result?.message_id ? String(sendRes.result.message_id) : null;
  const nextStatus = row.is_enabled ? 'Connected' : 'Disabled';
  db.prepare(
    `UPDATE telegram_configs SET connection_status = ?, last_notified_at = ?, last_error = NULL, updated_at = ? WHERE workspace_id = ?`
  ).run(nextStatus, ts, ts, workspaceId);

  appendTelegramLog({
    workspaceId,
    eventType,
    chatId: row.chat_id,
    messagePreview: previewText,
    status: 'success',
    telegramMessageId: msgId,
    httpStatus: sendRes.status || 200,
  });
  scheduleBackgroundSync(workspaceId);

  return {
    ok: true,
    telegramMessageId: msgId,
    httpStatus: sendRes.status || 200,
    connectionStatus: nextStatus,
    errorMessage: null,
  };
}

export async function sendTelegramTestMessage(workspaceId: string): Promise<TelegramSendMessageResult> {
  const sentAt = nowIso();
  const row = db
    .prepare(`SELECT chat_id, bot_username FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as { chat_id: string | null; bot_username: string | null } | undefined;

  const html = [
    `<b>ClipMedia — Uji Notifikasi Telegram</b>`,
    ``,
    `Notifikasi keluar dari <b>ClipMedia</b> ke bot bersama agen <b>Muse</b> berhasil dikirim.`,
    `• Waktu: <code>${escapeTelegramHtml(sentAt)}</code>`,
    row?.bot_username ? `• Bot: ${escapeTelegramHtml(row.bot_username)}` : '',
    `• Mode: Outgoing notification only (webhook Telegram Muse tidak diubah)`,
  ]
    .filter(Boolean)
    .join('\n');

  const res = await dispatchRawTelegramMessage(
    workspaceId,
    'test_message',
    html,
    'Uji kirim pesan notifikasi ClipMedia ke Telegram',
    { requireEnabled: false }
  );

  return {
    ok: res.ok,
    sentAt,
    telegramMessageId: res.telegramMessageId,
    httpStatus: res.httpStatus,
    connectionStatus: res.connectionStatus,
    message: res.ok
      ? `Pesan uji berhasil dikirim ke Telegram (message_id: ${res.telegramMessageId || '-'}).`
      : res.errorMessage || 'Gagal mengirim pesan uji Telegram.',
  };
}

const PLATFORM_NAMES: Record<string, string> = {
  youtube: 'YouTube Shorts',
  tiktok: 'TikTok',
  facebook: 'Facebook Reels',
  instagram: 'Instagram Reels',
};

function labelPlatform(platform: string): string {
  return PLATFORM_NAMES[platform] || platform;
}

export async function notifyTelegramVideoReceived(
  workspaceId: string,
  data: {
    mediaAssetId: string;
    filename: string;
    sourceType: string;
    fileSizeBytes?: number | null;
    durationSeconds?: number | null;
  }
): Promise<void> {
  const row = db
    .prepare(`SELECT is_enabled, notifications_json FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as { is_enabled: number; notifications_json: string } | undefined;
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.video_received) return;

  const sizeMb = data.fileSizeBytes ? `${(data.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB` : '-';
  const durStr = data.durationSeconds ? `${Math.round(data.durationSeconds)} dtk` : null;
  const sourceLabel =
    data.sourceType === 'muse_agent' || data.sourceType === 'remote_url'
      ? 'Muse AI Agent'
      : 'Unggahan Manual';

  const html = [
    `📥 <b>Video Diterima ClipMedia</b>`,
    `• Berkas: <code>${escapeTelegramHtml(data.filename)}</code>`,
    `• Sumber: ${escapeTelegramHtml(sourceLabel)}`,
    `• Ukuran: ${escapeTelegramHtml(sizeMb)}${durStr ? ` · Durasi: ${escapeTelegramHtml(durStr)}` : ''}`,
    `• ID Media: <code>${escapeTelegramHtml(data.mediaAssetId)}</code>`,
  ].join('\n');

  await dispatchRawTelegramMessage(
    workspaceId,
    'video_received',
    html,
    `Video diterima: ${data.filename} (${sourceLabel})`,
    { requireEnabled: true }
  );
}

export async function notifyTelegramPublishingScheduled(
  workspaceId: string,
  data: {
    postId: string;
    title: string;
    scheduledFor: string;
    sourceType?: string;
    targets: Array<{ platform: string; accountName?: string | null; scheduledFor?: string }>;
  }
): Promise<void> {
  const row = db
    .prepare(`SELECT is_enabled, notifications_json FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as { is_enabled: number; notifications_json: string } | undefined;
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.publishing_scheduled) return;

  const targetList = data.targets
    .slice(0, 8)
    .map((t) => `${labelPlatform(t.platform)}${t.accountName ? ` (${t.accountName})` : ''}`)
    .join(', ');

  const html = [
    `🗓️ <b>Publikasi Dijadwalkan</b>`,
    `• Judul: <b>${escapeTelegramHtml(data.title)}</b>`,
    `• Jadwal Mulai: <code>${escapeTelegramHtml(data.scheduledFor)}</code>`,
    `• Target (${data.targets.length}): ${escapeTelegramHtml(targetList || '-')}`,
    data.sourceType === 'muse_agent' ? `• Sumber: Muse AI Agent` : '',
  ]
    .filter(Boolean)
    .join('\n');

  await dispatchRawTelegramMessage(
    workspaceId,
    'publishing_scheduled',
    html,
    `Dijadwalkan: ${data.title} (${data.targets.length} target)`,
    { requireEnabled: true }
  );
}

export async function notifyTelegramPublishingStarted(
  workspaceId: string,
  data: {
    jobId: string;
    postId: string;
    title: string;
    platform: string;
    accountName?: string | null;
    attemptNumber?: number;
  }
): Promise<void> {
  const row = db
    .prepare(`SELECT is_enabled, notifications_json FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as { is_enabled: number; notifications_json: string } | undefined;
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.publishing_started) return;

  const html = [
    `🚀 <b>Publikasi Dimulai</b>`,
    `• Judul: <b>${escapeTelegramHtml(data.title)}</b>`,
    `• Platform: ${escapeTelegramHtml(labelPlatform(data.platform))}${
      data.accountName ? ` (${escapeTelegramHtml(data.accountName)})` : ''
    }`,
    data.attemptNumber && data.attemptNumber > 1 ? `• Percobaan ke-${data.attemptNumber}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  await dispatchRawTelegramMessage(
    workspaceId,
    'publishing_started',
    html,
    `Mulai terbit ke ${labelPlatform(data.platform)}: ${data.title}`,
    { requireEnabled: true }
  );
}

export async function notifyTelegramPublishingSuccess(
  workspaceId: string,
  data: {
    jobId: string;
    postId: string;
    title: string;
    platform: string;
    accountName?: string | null;
    publishedUrl?: string | null;
    durationMs?: number | null;
  }
): Promise<void> {
  const row = db
    .prepare(`SELECT is_enabled, notifications_json FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as { is_enabled: number; notifications_json: string } | undefined;
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);

  const includeLink = prefs.published_post_links && Boolean(data.publishedUrl);
  if (!prefs.publishing_successful && !includeLink) return;

  const durText = data.durationMs ? `${(data.durationMs / 1000).toFixed(1)} dtk` : null;

  if (prefs.publishing_successful) {
    const html = [
      `✅ <b>Publikasi Berhasil</b>`,
      `• Judul: <b>${escapeTelegramHtml(data.title)}</b>`,
      `• Platform: ${escapeTelegramHtml(labelPlatform(data.platform))}${
        data.accountName ? ` (${escapeTelegramHtml(data.accountName)})` : ''
      }`,
      durText ? `• Durasi unggah: ${escapeTelegramHtml(durText)}` : '',
      includeLink && data.publishedUrl
        ? `• Link: <a href="${escapeTelegramHtml(data.publishedUrl)}">${escapeTelegramHtml(data.publishedUrl)}</a>`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    await dispatchRawTelegramMessage(
      workspaceId,
      'publishing_successful',
      html,
      `Berhasil terbit di ${labelPlatform(data.platform)}: ${data.title}`,
      { requireEnabled: true }
    );
    return;
  }

  // publishing_successful is OFF, but published_post_links is ON
  if (includeLink && data.publishedUrl) {
    const html = [
      `🔗 <b>Link Postingan Terbit</b>`,
      `• Judul: <b>${escapeTelegramHtml(data.title)}</b>`,
      `• Platform: ${escapeTelegramHtml(labelPlatform(data.platform))}${
        data.accountName ? ` (${escapeTelegramHtml(data.accountName)})` : ''
      }`,
      `• URL: <a href="${escapeTelegramHtml(data.publishedUrl)}">${escapeTelegramHtml(data.publishedUrl)}</a>`,
    ].join('\n');

    await dispatchRawTelegramMessage(
      workspaceId,
      'published_post_links',
      html,
      `Link terbit (${labelPlatform(data.platform)}): ${data.publishedUrl}`,
      { requireEnabled: true }
    );
  }
}

export async function notifyTelegramPublishingFailed(
  workspaceId: string,
  data: {
    jobId: string;
    postId: string;
    title: string;
    platform: string;
    accountName?: string | null;
    status: string;
    errorCode?: string | null;
    errorMessage: string;
  }
): Promise<void> {
  const row = db
    .prepare(`SELECT is_enabled, notifications_json FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as { is_enabled: number; notifications_json: string } | undefined;
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.publishing_failed) return;

  const html = [
    `❌ <b>Publikasi Gagal (${escapeTelegramHtml(data.status)})</b>`,
    `• Judul: <b>${escapeTelegramHtml(data.title)}</b>`,
    `• Platform: ${escapeTelegramHtml(labelPlatform(data.platform))}${
      data.accountName ? ` (${escapeTelegramHtml(data.accountName)})` : ''
    }`,
    data.errorCode ? `• Kode: <code>${escapeTelegramHtml(data.errorCode)}</code>` : '',
    `• Alasan: ${escapeTelegramHtml(sanitizeTelegramError(data.errorMessage))}`,
  ]
    .filter(Boolean)
    .join('\n');

  await dispatchRawTelegramMessage(
    workspaceId,
    'publishing_failed',
    html,
    `Gagal di ${labelPlatform(data.platform)}: ${data.title}`,
    { requireEnabled: true }
  );
}

export async function notifyTelegramBatchSummary(
  workspaceId: string,
  data: {
    postId: string;
    title: string;
    jobs: Array<{
      platform: string;
      accountName?: string | null;
      status: string;
      publishedUrl: string | null;
      errorMessage: string | null;
    }>;
  }
): Promise<void> {
  const row = db
    .prepare(`SELECT is_enabled, notifications_json FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as { is_enabled: number; notifications_json: string } | undefined;
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.batch_summary) return;

  const publishedJobs = data.jobs.filter((j) => j.status === 'Published');
  const failedJobs = data.jobs.filter((j) => j.status === 'Failed' || j.status === 'Action Required');
  const cancelledJobs = data.jobs.filter((j) => j.status === 'Cancelled');

  const lines: string[] = [
    `📊 <b>Ringkasan Batch Publikasi</b>`,
    `• Judul: <b>${escapeTelegramHtml(data.title)}</b>`,
    `• Total Target: ${data.jobs.length} · Berhasil: ${publishedJobs.length} · Gagal: ${failedJobs.length}${
      cancelledJobs.length > 0 ? ` · Batal: ${cancelledJobs.length}` : ''
    }`,
    ``,
  ];

  for (const job of data.jobs.slice(0, 10)) {
    const icon = job.status === 'Published' ? '✅' : job.status === 'Cancelled' ? '⚪' : '❌';
    const targetName = `${labelPlatform(job.platform)}${job.accountName ? ` (${job.accountName})` : ''}`;
    if (job.status === 'Published' && prefs.published_post_links && job.publishedUrl) {
      lines.push(
        `${icon} ${escapeTelegramHtml(targetName)}: <a href="${escapeTelegramHtml(job.publishedUrl)}">${escapeTelegramHtml(
          job.publishedUrl
        )}</a>`
      );
    } else if (job.status !== 'Published' && job.errorMessage) {
      lines.push(
        `${icon} ${escapeTelegramHtml(targetName)}: ${escapeTelegramHtml(
          sanitizeTelegramError(job.errorMessage).slice(0, 120)
        )}`
      );
    } else {
      lines.push(`${icon} ${escapeTelegramHtml(targetName)}: ${escapeTelegramHtml(job.status)}`);
    }
  }

  await dispatchRawTelegramMessage(
    workspaceId,
    'batch_summary',
    lines.join('\n'),
    `Ringkasan batch "${data.title}": ${publishedJobs.length}/${data.jobs.length} berhasil`,
    { requireEnabled: true }
  );
}
