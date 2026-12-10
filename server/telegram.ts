import { db, newId, nowIso } from './db.ts';
import { decryptSecret, encryptSecret, maskSecret } from './crypto.ts';
import {
  classifyPostgrestError,
  getSupabasePublicConfig,
} from './supabase.ts';
import {
  deleteRemoteRecordStrict,
  requireSupabaseAdminIfConfigured,
  SupabasePersistenceError,
  updatePublishJobAuthoritative,
  upsertRemoteRecordStrict,
} from './sync.ts';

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

export class TelegramValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TelegramValidationError';
  }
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

export function parseTelegramNotifications(
  raw?: string | Record<string, unknown> | null
): TelegramNotificationPrefs {
  const result: TelegramNotificationPrefs = { ...DEFAULT_TELEGRAM_NOTIFICATIONS };
  if (!raw) return result;
  try {
    const parsed =
      typeof raw === 'string'
        ? (JSON.parse(raw) as Record<string, unknown>)
        : (raw as Record<string, unknown>);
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

function toPublicConfig(row?: TelegramConfigRow | null): TelegramPublicConfig {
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

function mapRemoteTelegramConfig(raw: Record<string, unknown>): TelegramConfigRow {
  const prefs = parseTelegramNotifications(
    (raw.notifications as Record<string, unknown> | undefined) ?? null
  );
  const ts = nowIso();
  return {
    workspace_id: String(raw.workspace_id),
    bot_token_encrypted: (raw.bot_token_encrypted as string) ?? null,
    bot_token_masked: (raw.bot_token_masked as string) ?? null,
    chat_id: (raw.chat_id as string) ?? null,
    bot_username: (raw.bot_username as string) ?? null,
    bot_name: (raw.bot_name as string) ?? null,
    chat_title: (raw.chat_title as string) ?? null,
    is_enabled: raw.is_enabled ? 1 : 0,
    connection_status: String(raw.connection_status || 'Not Configured'),
    notifications_json: JSON.stringify(prefs),
    last_tested_at: (raw.last_tested_at as string) ?? null,
    last_notified_at: (raw.last_notified_at as string) ?? null,
    last_error: (raw.last_error as string) ?? null,
    created_at: String(raw.created_at || ts),
    updated_at: String(raw.updated_at || ts),
  };
}

function toRemoteTelegramConfigPayload(row: TelegramConfigRow): Record<string, unknown> {
  return {
    workspace_id: row.workspace_id,
    bot_token_encrypted: row.bot_token_encrypted,
    bot_token_masked: row.bot_token_masked,
    chat_id: row.chat_id,
    bot_username: row.bot_username,
    bot_name: row.bot_name,
    chat_title: row.chat_title,
    is_enabled: Boolean(row.is_enabled),
    connection_status: row.connection_status,
    notifications: parseTelegramNotifications(row.notifications_json),
    last_tested_at: row.last_tested_at,
    last_notified_at: row.last_notified_at,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function upsertLocalTelegramConfig(row: TelegramConfigRow): void {
  db.prepare(
    `INSERT OR REPLACE INTO telegram_configs (
      workspace_id, bot_token_encrypted, bot_token_masked, chat_id,
      bot_username, bot_name, chat_title, is_enabled, connection_status,
      notifications_json, last_tested_at, last_notified_at, last_error, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.workspace_id,
    row.bot_token_encrypted,
    row.bot_token_masked,
    row.chat_id,
    row.bot_username,
    row.bot_name,
    row.chat_title,
    row.is_enabled,
    row.connection_status,
    row.notifications_json,
    row.last_tested_at,
    row.last_notified_at,
    row.last_error,
    row.created_at,
    row.updated_at
  );
}

function mirrorRemoteLogsLocally(workspaceId: string, logs: TelegramLogRow[]): void {
  for (const log of logs) {
    db.prepare(
      `INSERT OR REPLACE INTO telegram_notification_logs (
        id, workspace_id, event_type, chat_id, message_preview, status,
        telegram_message_id, http_status, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      log.id,
      workspaceId,
      log.event_type,
      log.chat_id,
      log.message_preview,
      log.status,
      log.telegram_message_id,
      log.http_status,
      log.error_message,
      log.created_at
    );
  }
}

async function fetchTelegramConfigAuthoritative(workspaceId: string): Promise<TelegramConfigRow | null> {
  const admin = requireSupabaseAdminIfConfigured();
  if (!admin) {
    const row = db
      .prepare(`SELECT * FROM telegram_configs WHERE workspace_id = ?`)
      .get(workspaceId) as TelegramConfigRow | undefined;
    return row ?? null;
  }

  const { data, error } = await admin
    .from('telegram_configs')
    .select('*')
    .eq('workspace_id', workspaceId)
    .maybeSingle();

  if (error) {
    const pub = getSupabasePublicConfig();
    const classified = classifyPostgrestError(
      error,
      pub.projectHost,
      'membaca konfigurasi Bot Telegram dari tabel public.telegram_configs'
    );
    throw new SupabasePersistenceError({
      httpStatus: classified.httpStatus,
      errorCode: classified.errorCode,
      errorCategory: classified.errorCategory,
      message: classified.error,
    });
  }

  if (!data) {
    db.prepare(`DELETE FROM telegram_configs WHERE workspace_id = ?`).run(workspaceId);
    return null;
  }

  const mapped = mapRemoteTelegramConfig(data as Record<string, unknown>);
  upsertLocalTelegramConfig(mapped);
  return mapped;
}

async function fetchTelegramConfigForBackground(workspaceId: string): Promise<TelegramConfigRow | null> {
  try {
    return await fetchTelegramConfigAuthoritative(workspaceId);
  } catch {
    const row = db
      .prepare(`SELECT * FROM telegram_configs WHERE workspace_id = ?`)
      .get(workspaceId) as TelegramConfigRow | undefined;
    return row ?? null;
  }
}

async function persistTelegramConfigAuthoritative(row: TelegramConfigRow): Promise<TelegramConfigRow> {
  const admin = requireSupabaseAdminIfConfigured();
  if (admin) {
    const { data, error } = await admin
      .from('telegram_configs')
      .upsert([toRemoteTelegramConfigPayload(row)], { onConflict: 'workspace_id' })
      .select('*')
      .single();

    if (error) {
      const pub = getSupabasePublicConfig();
      const classified = classifyPostgrestError(
        error,
        pub.projectHost,
        'menyimpan konfigurasi Bot Telegram ke tabel public.telegram_configs'
      );
      throw new SupabasePersistenceError({
        httpStatus: classified.httpStatus,
        errorCode: classified.errorCode,
        errorCategory: classified.errorCategory,
        message: classified.error,
      });
    }

    const confirmed = mapRemoteTelegramConfig(data as Record<string, unknown>);
    upsertLocalTelegramConfig(confirmed);
    return confirmed;
  }

  upsertLocalTelegramConfig(row);
  return row;
}

/**
 * Outgoing-only Telegram Bot API transport.
 * Intentionally restricted to read-only verification (`getMe`, `getChat`) and
 * outgoing `sendMessage` notifications — NEVER calls setWebhook, deleteWebhook, or getUpdates.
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

async function appendTelegramLog(
  entry: {
    workspaceId: string;
    eventType: string;
    chatId: string | null;
    messagePreview: string;
    status: 'success' | 'failed' | 'skipped';
    telegramMessageId?: string | null;
    httpStatus?: number | null;
    errorMessage?: string | null;
  },
  strictPersistence = false
): Promise<void> {
  const logRow: TelegramLogRow = {
    id: newId(),
    workspace_id: entry.workspaceId,
    event_type: entry.eventType,
    chat_id: entry.chatId,
    message_preview: entry.messagePreview.slice(0, 500),
    status: entry.status,
    telegram_message_id: entry.telegramMessageId ?? null,
    http_status: entry.httpStatus ?? null,
    error_message: entry.errorMessage ? entry.errorMessage.slice(0, 400) : null,
    created_at: nowIso(),
  };

  if (strictPersistence) {
    await upsertRemoteRecordStrict(
      'telegram_notification_logs',
      [logRow as unknown as Record<string, unknown>],
      'id',
      'mencatat log notifikasi Telegram ke tabel public.telegram_notification_logs'
    );
  } else {
    try {
      await upsertRemoteRecordStrict(
        'telegram_notification_logs',
        [logRow as unknown as Record<string, unknown>],
        'id'
      );
    } catch {
      // Non-blocking audit log during background job execution
    }
  }

  try {
    db.prepare(
      `INSERT INTO telegram_notification_logs (
        id, workspace_id, event_type, chat_id, message_preview, status,
        telegram_message_id, http_status, error_message, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      logRow.id,
      logRow.workspace_id,
      logRow.event_type,
      logRow.chat_id,
      logRow.message_preview,
      logRow.status,
      logRow.telegram_message_id,
      logRow.http_status,
      logRow.error_message,
      logRow.created_at
    );
  } catch {
    // Non-blocking local mirror
  }
}

export async function getTelegramIntegrationState(workspaceId: string): Promise<{
  config: TelegramPublicConfig;
  logs: TelegramLogRow[];
}> {
  const admin = requireSupabaseAdminIfConfigured();
  if (admin) {
    const [configRow, logsRes] = await Promise.all([
      fetchTelegramConfigAuthoritative(workspaceId),
      admin
        .from('telegram_notification_logs')
        .select(
          'id, workspace_id, event_type, chat_id, message_preview, status, telegram_message_id, http_status, error_message, created_at'
        )
        .eq('workspace_id', workspaceId)
        .order('created_at', { ascending: false })
        .limit(40),
    ]);

    if (logsRes.error) {
      const pub = getSupabasePublicConfig();
      const classified = classifyPostgrestError(
        logsRes.error,
        pub.projectHost,
        'membaca riwayat notifikasi Telegram dari tabel public.telegram_notification_logs'
      );
      throw new SupabasePersistenceError({
        httpStatus: classified.httpStatus,
        errorCode: classified.errorCode,
        errorCategory: classified.errorCategory,
        message: classified.error,
      });
    }

    const logs = ((logsRes.data || []) as Array<Record<string, unknown>>).map((l) => ({
      id: String(l.id),
      workspace_id: String(l.workspace_id),
      event_type: String(l.event_type),
      chat_id: (l.chat_id as string) ?? null,
      message_preview: String(l.message_preview || ''),
      status: ((l.status as string) || 'success') as 'success' | 'failed' | 'skipped',
      telegram_message_id: (l.telegram_message_id as string) ?? null,
      http_status:
        l.http_status !== null && l.http_status !== undefined ? Number(l.http_status) : null,
      error_message: (l.error_message as string) ?? null,
      created_at: String(l.created_at),
    }));

    mirrorRemoteLogsLocally(workspaceId, logs);
    return {
      config: toPublicConfig(configRow),
      logs,
    };
  }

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

export async function saveTelegramConfig(
  workspaceId: string,
  input: {
    botToken?: string;
    chatId?: string;
    isEnabled?: boolean;
    notifications?: Partial<TelegramNotificationPrefs>;
  }
): Promise<TelegramPublicConfig> {
  const existing = await fetchTelegramConfigAuthoritative(workspaceId);

  const ts = nowIso();
  const nextTokenRaw = input.botToken?.trim();
  if (nextTokenRaw && !isValidTelegramBotToken(nextTokenRaw)) {
    throw new TelegramValidationError(
      'Format Telegram Bot Token tidak valid. Contoh format: 123456789:AAH...'
    );
  }

  const nextChatRaw = input.chatId !== undefined ? input.chatId.trim() : existing?.chat_id || '';
  if (nextChatRaw && !isValidTelegramChatId(nextChatRaw)) {
    throw new TelegramValidationError(
      'Format Chat ID tidak valid. Gunakan ID numerik (mis. -1001234567890) atau @username.'
    );
  }

  const botTokenEncrypted = nextTokenRaw
    ? encryptSecret(nextTokenRaw)
    : existing?.bot_token_encrypted || null;
  const botTokenMasked = nextTokenRaw
    ? maskSecret(nextTokenRaw)
    : existing?.bot_token_masked || null;
  const chatId = nextChatRaw || null;

  if (!botTokenEncrypted) {
    throw new TelegramValidationError('Bot Token Telegram wajib diisi.');
  }
  if (!chatId) {
    throw new TelegramValidationError('Chat ID target notifikasi Telegram wajib diisi.');
  }

  const currentPrefs = parseTelegramNotifications(existing?.notifications_json);
  const nextPrefs: TelegramNotificationPrefs = { ...currentPrefs };
  if (input.notifications) {
    for (const key of TELEGRAM_NOTIFICATION_KEYS) {
      if (typeof input.notifications[key] === 'boolean') {
        nextPrefs[key] = input.notifications[key] as boolean;
      }
    }
  }

  const credentialsChanged =
    Boolean(nextTokenRaw) || (input.chatId !== undefined && chatId !== (existing?.chat_id || null));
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

  const nextRow: TelegramConfigRow = {
    workspace_id: workspaceId,
    bot_token_encrypted: botTokenEncrypted,
    bot_token_masked: botTokenMasked,
    chat_id: chatId,
    bot_username: credentialsChanged ? null : existing?.bot_username || null,
    bot_name: credentialsChanged ? null : existing?.bot_name || null,
    chat_title: credentialsChanged ? null : existing?.chat_title || null,
    is_enabled: isEnabled,
    connection_status: connectionStatus,
    notifications_json: JSON.stringify(nextPrefs),
    last_tested_at: existing?.last_tested_at || null,
    last_notified_at: existing?.last_notified_at || null,
    last_error: credentialsChanged ? null : existing?.last_error || null,
    created_at: existing?.created_at || ts,
    updated_at: ts,
  };

  const saved = await persistTelegramConfigAuthoritative(nextRow);
  return toPublicConfig(saved);
}

export async function deleteTelegramConfig(workspaceId: string): Promise<void> {
  await deleteRemoteRecordStrict(
    'telegram_configs',
    'workspace_id',
    workspaceId,
    undefined,
    'menghapus konfigurasi Bot Telegram dari tabel public.telegram_configs'
  );
  db.prepare(`DELETE FROM telegram_configs WHERE workspace_id = ?`).run(workspaceId);
}

export async function testTelegramConnection(workspaceId: string): Promise<TelegramTestResult> {
  const testedAt = nowIso();
  const row = await fetchTelegramConfigAuthoritative(workspaceId);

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
    await persistTelegramConfigAuthoritative({
      ...row,
      connection_status: 'Error',
      last_tested_at: testedAt,
      last_error: errMsg,
      updated_at: testedAt,
    });
    await appendTelegramLog(
      {
        workspaceId,
        eventType: 'connection_test',
        chatId: row.chat_id,
        messagePreview: 'Uji koneksi Bot Telegram',
        status: 'failed',
        errorMessage: errMsg,
      },
      true
    );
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
    const errMsg =
      meRes.description || `Bot Token ditolak oleh Telegram API (HTTP ${meRes.status || 'jaringan'}).`;
    await persistTelegramConfigAuthoritative({
      ...row,
      connection_status: 'Error',
      last_tested_at: testedAt,
      last_error: errMsg,
      updated_at: testedAt,
    });
    await appendTelegramLog(
      {
        workspaceId,
        eventType: 'connection_test',
        chatId: row.chat_id,
        messagePreview: 'Verifikasi Bot Token (getMe)',
        status: 'failed',
        httpStatus: meRes.status || null,
        errorMessage: errMsg,
      },
      true
    );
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
    await persistTelegramConfigAuthoritative({
      ...row,
      bot_username: botUsername,
      bot_name: botName,
      connection_status: 'Error',
      last_tested_at: testedAt,
      last_error: errMsg,
      updated_at: testedAt,
    });
    await appendTelegramLog(
      {
        workspaceId,
        eventType: 'connection_test',
        chatId: row.chat_id,
        messagePreview: `Verifikasi target chat (${botUsername || 'bot'})`,
        status: 'failed',
        httpStatus: chatRes.status || null,
        errorMessage: errMsg,
      },
      true
    );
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
  await persistTelegramConfigAuthoritative({
    ...row,
    bot_username: botUsername,
    bot_name: botName,
    chat_title: chatTitle,
    connection_status: nextStatus,
    last_tested_at: testedAt,
    last_error: null,
    updated_at: testedAt,
  });

  await appendTelegramLog(
    {
      workspaceId,
      eventType: 'connection_test',
      chatId: row.chat_id,
      messagePreview: `Koneksi berhasil: ${botUsername || botName || 'Bot'} -> ${chatTitle}`,
      status: 'success',
      httpStatus: chatRes.status || 200,
    },
    true
  );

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
  options: { requireEnabled: boolean; strictPersistence?: boolean; prefetchedRow?: TelegramConfigRow | null }
): Promise<{
  ok: boolean;
  telegramMessageId: string | null;
  httpStatus: number | null;
  connectionStatus: string;
  errorMessage: string | null;
}> {
  const strict = Boolean(options.strictPersistence);
  const row =
    options.prefetchedRow !== undefined
      ? options.prefetchedRow
      : strict
      ? await fetchTelegramConfigAuthoritative(workspaceId)
      : await fetchTelegramConfigForBackground(workspaceId);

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
    await appendTelegramLog(
      {
        workspaceId,
        eventType,
        chatId: row.chat_id,
        messagePreview: previewText,
        status: 'failed',
        errorMessage: errMsg,
      },
      strict
    );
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
    const errMsg =
      sendRes.description || `Gagal mengirim pesan Telegram (HTTP ${sendRes.status || 'jaringan'}).`;
    const nextRow: TelegramConfigRow = {
      ...row,
      connection_status: 'Error',
      last_error: errMsg,
      updated_at: ts,
    };
    if (strict) {
      await persistTelegramConfigAuthoritative(nextRow);
    } else {
      await persistTelegramConfigAuthoritative(nextRow).catch(() => upsertLocalTelegramConfig(nextRow));
    }
    await appendTelegramLog(
      {
        workspaceId,
        eventType,
        chatId: row.chat_id,
        messagePreview: previewText,
        status: 'failed',
        httpStatus: sendRes.status || null,
        errorMessage: errMsg,
      },
      strict
    );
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
  const nextRow: TelegramConfigRow = {
    ...row,
    connection_status: nextStatus,
    last_notified_at: ts,
    last_error: null,
    updated_at: ts,
  };
  if (strict) {
    await persistTelegramConfigAuthoritative(nextRow);
  } else {
    await persistTelegramConfigAuthoritative(nextRow).catch(() => upsertLocalTelegramConfig(nextRow));
  }

  await appendTelegramLog(
    {
      workspaceId,
      eventType,
      chatId: row.chat_id,
      messagePreview: previewText,
      status: 'success',
      telegramMessageId: msgId,
      httpStatus: sendRes.status || 200,
    },
    strict
  );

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
  const row = await fetchTelegramConfigAuthoritative(workspaceId);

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
    { requireEnabled: false, strictPersistence: true, prefetchedRow: row }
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

/**
 * Claims a one-time notification event key on a publish_job (persisted in SQLite & Supabase)
 * so retries, multi-tick Instagram container status checks, and concurrent workers never
 * emit duplicate Telegram notifications for the same milestone.
 */
async function claimJobTelegramNotificationKey(jobId: string, eventKey: string): Promise<boolean> {
  if (!jobId || !eventKey) return true;
  try {
    const row = db
      .prepare(`SELECT telegram_notified_events_json FROM publish_jobs WHERE id = ?`)
      .get(jobId) as { telegram_notified_events_json?: string | null } | undefined;
    let existing: string[] = [];
    if (row?.telegram_notified_events_json) {
      try {
        const parsed = JSON.parse(row.telegram_notified_events_json);
        if (Array.isArray(parsed)) existing = parsed.map(String);
      } catch {
        existing = [];
      }
    }
    if (existing.includes(eventKey)) {
      return false;
    }
    const next = [...existing, eventKey];
    const ts = nowIso();
    db.prepare(`UPDATE publish_jobs SET telegram_notified_events_json = ?, updated_at = ? WHERE id = ?`).run(
      JSON.stringify(next),
      ts,
      jobId
    );
    await updatePublishJobAuthoritative(jobId, {
      telegram_notified_events: next,
      updated_at: ts,
    }).catch(() => undefined);
    return true;
  } catch {
    return true;
  }
}

/**
 * Claims a one-time batch_summary notification key across all jobs of a post so
 * concurrent platform completions do not send duplicate batch summaries.
 */
async function claimPostBatchSummaryKey(postId: string, summarySignature: string): Promise<boolean> {
  if (!postId) return true;
  const key = `batch_summary:${summarySignature}`;
  try {
    const jobs = db
      .prepare(`SELECT id, telegram_notified_events_json FROM publish_jobs WHERE post_id = ? ORDER BY id ASC`)
      .all(postId) as Array<{ id: string; telegram_notified_events_json?: string | null }>;
    if (!jobs.length) return true;

    for (const j of jobs) {
      try {
        const parsed = JSON.parse(j.telegram_notified_events_json || '[]');
        if (Array.isArray(parsed) && parsed.includes(key)) {
          return false;
        }
      } catch {
        // ignore parse error
      }
    }

    // Record on the deterministic first job row of this post
    const anchorJobId = jobs[0].id;
    return await claimJobTelegramNotificationKey(anchorJobId, key);
  } catch {
    return true;
  }
}

export async function notifyTelegramVideoReceived(
  workspaceId: string,
  data: {
    mediaAssetId: string;
    filename: string;
    sourceType: string;
    agentName?: string | null;
    fileSizeBytes?: number | null;
    durationSeconds?: number | null;
  }
): Promise<void> {
  const row = await fetchTelegramConfigForBackground(workspaceId);
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.video_received) return;

  const sizeMb = data.fileSizeBytes ? `${(data.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB` : '-';
  const durStr = data.durationSeconds ? `${Math.round(data.durationSeconds)} dtk` : null;
  const sourceLabel = data.agentName
    ? data.agentName
    : data.sourceType === 'muse_agent' || data.sourceType === 'ai_agent' || data.sourceType === 'remote_url'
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
    { requireEnabled: true, prefetchedRow: row }
  );
}

export async function notifyTelegramPublishingScheduled(
  workspaceId: string,
  data: {
    postId: string;
    title: string;
    scheduledFor: string;
    sourceType?: string;
    agentName?: string | null;
    targets: Array<{ platform: string; accountName?: string | null; scheduledFor?: string }>;
  }
): Promise<void> {
  const row = await fetchTelegramConfigForBackground(workspaceId);
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.publishing_scheduled) return;

  const targetList = data.targets
    .slice(0, 8)
    .map((t) => `${labelPlatform(t.platform)}${t.accountName ? ` (${t.accountName})` : ''}`)
    .join(', ');

  const sourceLine = data.agentName
    ? `• Sumber: ${escapeTelegramHtml(data.agentName)}`
    : data.sourceType === 'muse_agent' || data.sourceType === 'ai_agent'
      ? `• Sumber: Muse AI Agent`
      : '';

  const html = [
    `🗓️ <b>Publikasi Dijadwalkan</b>`,
    `• Judul: <b>${escapeTelegramHtml(data.title)}</b>`,
    `• Jadwal Mulai: <code>${escapeTelegramHtml(data.scheduledFor)}</code>`,
    `• Target (${data.targets.length}): ${escapeTelegramHtml(targetList || '-')}`,
    sourceLine,
  ]
    .filter(Boolean)
    .join('\n');

  await dispatchRawTelegramMessage(
    workspaceId,
    'publishing_scheduled',
    html,
    `Dijadwalkan: ${data.title} (${data.targets.length} target)`,
    { requireEnabled: true, prefetchedRow: row }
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
  const row = await fetchTelegramConfigForBackground(workspaceId);
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.publishing_started) return;

  const dedupeKey = `publishing_started:attempt_${data.attemptNumber || 1}`;
  if (!(await claimJobTelegramNotificationKey(data.jobId, dedupeKey))) return;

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
    { requireEnabled: true, prefetchedRow: row }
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
  const row = await fetchTelegramConfigForBackground(workspaceId);
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);

  const includeLink = prefs.published_post_links && Boolean(data.publishedUrl);
  if (!prefs.publishing_successful && !includeLink) return;

  if (!(await claimJobTelegramNotificationKey(data.jobId, 'publishing_successful'))) return;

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
      { requireEnabled: true, prefetchedRow: row }
    );
    return;
  }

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
      { requireEnabled: true, prefetchedRow: row }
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
  const row = await fetchTelegramConfigForBackground(workspaceId);
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.publishing_failed) return;

  const failKey = `publishing_failed:${data.status}:${data.errorCode || 'ERR'}`;
  if (!(await claimJobTelegramNotificationKey(data.jobId, failKey))) return;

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
    { requireEnabled: true, prefetchedRow: row }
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
  const row = await fetchTelegramConfigForBackground(workspaceId);
  if (!row || !row.is_enabled) return;
  const prefs = parseTelegramNotifications(row.notifications_json);
  if (!prefs.batch_summary) return;

  const publishedJobs = data.jobs.filter((j) => j.status === 'Published');
  const failedJobs = data.jobs.filter((j) => j.status === 'Failed' || j.status === 'Action Required');
  const cancelledJobs = data.jobs.filter((j) => j.status === 'Cancelled');
  const summarySig = `${data.jobs.length}_${publishedJobs.length}_${failedJobs.length}_${cancelledJobs.length}`;
  if (!(await claimPostBatchSummaryKey(data.postId, summarySig))) return;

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
    { requireEnabled: true, prefetchedRow: row }
  );
}
