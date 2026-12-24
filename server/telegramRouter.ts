import crypto from 'node:crypto';
import { db, getTrustedProductionUrl, newId, nowIso, normalizeUtcIso } from './db.ts';
import { decryptSecret, encryptSecret, maskSecret } from './crypto.ts';
import { createSupabaseAdminClient, sanitizeSupabaseErrorMessage } from './supabase.ts';
import {
  ensureTelegramRouterContextHydrated,
  ensureWorkspaceBaselineHydrated,
  hydrateTelegramChatStateLocally,
  hydrateTelegramOutboxRowLocally,
  hydrateTelegramRouterConfigLocally,
  refreshAgentTasksFromSupabase,
  refreshMediaAssetsFromSupabase,
  refreshPublishJobsFromSupabase,
  refreshTelegramOutboxFromSupabase,
  refreshTelegramRouterFromSupabase,
} from './sync.ts';
import {
  getWorkspaceAgent,
  listLocalWorkspaceAgents,
  resolveAgentAllowedAccounts,
  type AiAgentRecord,
} from './agents.ts';
import {
  appendConversationMessage,
  cancelAgentTask,
  createAgentTask,
  decideTelegramPublishingApproval,
  getAgentTaskSummaryCounts,
  getOrCreateConversationSession,
  getSessionContextSnapshot,
  listAgentTasks,
  resetConversationSession,
  resolveAgentFromReplyMessage,
  resumeWaitingTaskWithUserInput,
  setApprovalTelegramMessageId,
  setTaskProgressMessageId,
  type AgentTaskRecord,
  type TaskAttachment,
  type TelegramPublishingApprovalRecord,
} from './agentTasks.ts';
import { getTemporaryDownloadUrl } from './storage.ts';
import {
  handlePhase4PendingTextInput,
  handlePhase4TelegramCallback,
} from './telegramContentCards.ts';

type RouterTelegramMethod =
  | 'sendMessage'
  | 'editMessageText'
  | 'editMessageCaption'
  | 'sendVideo'
  | 'sendPhoto'
  | 'answerCallbackQuery'
  | 'setWebhook'
  | 'deleteWebhook'
  | 'getWebhookInfo';

export interface TelegramRouterConfigRow {
  workspace_id: string;
  is_enabled: number;
  webhook_secret_encrypted: string | null;
  webhook_secret_masked: string | null;
  webhook_secret_hash: string | null;
  webhook_url: string | null;
  webhook_registered: number;
  webhook_registered_at: string | null;
  allowed_chat_ids_json: string;
  allowed_user_ids_json: string;
  default_agent_id: string | null;
  context_message_limit: number;
  approval_ttl_minutes: number;
  task_lease_seconds: number;
  max_task_attempts: number;
  last_update_id: number | null;
  last_update_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TelegramRouterPublicConfig {
  workspaceId: string;
  isEnabled: boolean;
  hasWebhookSecret: boolean;
  webhookSecretMasked: string;
  webhookUrl: string;
  recommendedWebhookUrl: string;
  webhookRegistered: boolean;
  webhookRegisteredAt: string | null;
  allowedChatIds: string[];
  allowedUserIds: string[];
  defaultAgentId: string | null;
  contextMessageLimit: number;
  approvalTtlMinutes: number;
  taskLeaseSeconds: number;
  maxTaskAttempts: number;
  lastUpdateId: number | null;
  lastUpdateAt: string | null;
  botConfigured: boolean;
  botUsername: string | null;
  defaultNotificationChatId: string | null;
  updatedAt: string | null;
}

export interface InlineButton {
  text: string;
  callback_data?: string;
  url?: string;
}

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    from?: { id: number; username?: string; first_name?: string; last_name?: string; is_bot?: boolean };
    chat: { id: number; type?: string; title?: string };
    date?: number;
    text?: string;
    caption?: string;
    reply_to_message?: { message_id: number; text?: string; from?: { id: number; is_bot?: boolean } };
    document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    video?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    photo?: Array<{ file_id: string; file_size?: number; width?: number; height?: number }>;
    audio?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    voice?: { file_id: string; mime_type?: string; file_size?: number };
  };
  callback_query?: {
    id: string;
    from: { id: number; username?: string; first_name?: string; last_name?: string };
    message?: { message_id: number; chat: { id: number; type?: string } };
    data?: string;
  };
}

export type TelegramWebhookUpdate = TelegramUpdate;

function runWithoutFk<T>(fn: () => T): T {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    return fn();
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function safeJsonArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.map((v) => String(v).trim()).filter(Boolean)));
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return Array.from(new Set(parsed.map((v) => String(v).trim()).filter(Boolean)));
      }
    } catch {
      return raw
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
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

function hashSecret(secret: string): string {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

export function getAgentEmoji(agent: Pick<AiAgentRecord, 'name' | 'slug' | 'avatar_icon' | 'telegram_routing_metadata'>): string {
  const metaEmoji = agent.telegram_routing_metadata?.emoji;
  if (typeof metaEmoji === 'string' && metaEmoji.trim()) return metaEmoji.trim();
  const key = `${agent.slug} ${agent.name}`.toLowerCase();
  if (key.includes('clip') || key.includes('klip')) return '✂️';
  if (key.includes('3d') || key.includes('studio')) return '🎬';
  if (agent.avatar_icon === 'scissors') return '✂️';
  if (agent.avatar_icon === 'film' || agent.avatar_icon === 'clapperboard') return '🎬';
  if (agent.avatar_icon === 'sparkles') return '✨';
  return '🤖';
}

export function getAgentMenuPreset(agent: Pick<AiAgentRecord, 'name' | 'slug' | 'telegram_routing_metadata'>): 'clipping' | 'studio_3d' | 'generic' {
  const explicit = String(agent.telegram_routing_metadata?.menu_preset || '').toLowerCase();
  if (explicit === 'clipping' || explicit === 'studio_3d' || explicit === 'generic') {
    return explicit;
  }
  const key = `${agent.slug} ${agent.name}`.toLowerCase();
  if (key.includes('3d') || key.includes('studio')) return 'studio_3d';
  if (key.includes('clip') || key.includes('klip')) return 'clipping';
  return 'generic';
}

export function formatAgentBrandHeader(agent: Pick<AiAgentRecord, 'name' | 'slug' | 'avatar_icon' | 'telegram_routing_metadata'>): string {
  return `${getAgentEmoji(agent)} <b>${escapeHtml(agent.name)}</b>`;
}

// ============================================================================
// 1. ROUTER CONFIG & SAFE WEBHOOK LIFECYCLE
// ============================================================================

export function getTelegramRouterConfigRow(workspaceId: string): TelegramRouterConfigRow | null {
  const row = db
    .prepare(`SELECT * FROM telegram_router_configs WHERE workspace_id = ?`)
    .get(workspaceId) as TelegramRouterConfigRow | undefined;
  return row || null;
}

function getWorkspaceTelegramBotToken(workspaceId: string): {
  botToken: string | null;
  chatId: string | null;
  botUsername: string | null;
} {
  const row = db
    .prepare(`SELECT bot_token_encrypted, chat_id, bot_username FROM telegram_configs WHERE workspace_id = ?`)
    .get(workspaceId) as
    | { bot_token_encrypted: string | null; chat_id: string | null; bot_username: string | null }
    | undefined;
  if (!row?.bot_token_encrypted) {
    return { botToken: null, chatId: row?.chat_id ?? null, botUsername: row?.bot_username ?? null };
  }
  try {
    return {
      botToken: decryptSecret(row.bot_token_encrypted),
      chatId: row.chat_id ?? null,
      botUsername: row.bot_username ?? null,
    };
  } catch {
    return { botToken: null, chatId: row.chat_id ?? null, botUsername: row.bot_username ?? null };
  }
}

async function getWorkspaceTelegramBotTokenAuthoritative(workspaceId: string): Promise<{
  botToken: string | null;
  chatId: string | null;
  botUsername: string | null;
}> {
  let bot = getWorkspaceTelegramBotToken(workspaceId);
  if (!bot.botToken) {
    await ensureWorkspaceBaselineHydrated(workspaceId);
    bot = getWorkspaceTelegramBotToken(workspaceId);
  }
  return bot;
}

export function buildRecommendedWebhookUrl(workspaceId: string, originFallback?: string): string {
  const trusted = getTrustedProductionUrl(workspaceId);
  const base = (trusted || originFallback || 'https://clipmedia-delta.vercel.app').replace(/\/+$/, '');
  return `${base}/api/telegram/webhook/${workspaceId}`;
}

export async function getTelegramRouterPublicConfig(
  workspaceId: string,
  originFallback?: string
): Promise<TelegramRouterPublicConfig> {
  await ensureTelegramRouterContextHydrated(workspaceId, { includeAccounts: false });
  const row = getTelegramRouterConfigRow(workspaceId);
  const bot = getWorkspaceTelegramBotToken(workspaceId);
  const recommendedUrl = buildRecommendedWebhookUrl(workspaceId, originFallback);

  return {
    workspaceId,
    isEnabled: row ? Boolean(row.is_enabled) : false,
    hasWebhookSecret: Boolean(row?.webhook_secret_hash),
    webhookSecretMasked: row?.webhook_secret_masked || '',
    webhookUrl: row?.webhook_url || recommendedUrl,
    recommendedWebhookUrl: recommendedUrl,
    webhookRegistered: row ? Boolean(row.webhook_registered) : false,
    webhookRegisteredAt: row?.webhook_registered_at ?? null,
    allowedChatIds: safeJsonArray(row?.allowed_chat_ids_json),
    allowedUserIds: safeJsonArray(row?.allowed_user_ids_json),
    defaultAgentId: row?.default_agent_id ?? null,
    contextMessageLimit: row?.context_message_limit ?? 12,
    approvalTtlMinutes: row?.approval_ttl_minutes ?? 60,
    taskLeaseSeconds: row?.task_lease_seconds ?? 300,
    maxTaskAttempts: row?.max_task_attempts ?? 3,
    lastUpdateId: row?.last_update_id ?? null,
    lastUpdateAt: row?.last_update_at ?? null,
    botConfigured: Boolean(bot.botToken),
    botUsername: bot.botUsername,
    defaultNotificationChatId: bot.chatId,
    updatedAt: row?.updated_at ?? null,
  };
}

export async function saveTelegramRouterConfig(
  workspaceId: string,
  input: {
    isEnabled?: boolean;
    allowedChatIds?: string[];
    allowedUserIds?: string[];
    defaultAgentId?: string | null;
    contextMessageLimit?: number;
    approvalTtlMinutes?: number;
    taskLeaseSeconds?: number;
    maxTaskAttempts?: number;
    webhookUrl?: string | null;
    webhookSecretPlain?: string;
    webhookRegistered?: boolean;
    webhookRegisteredAt?: string | null;
  }
): Promise<TelegramRouterPublicConfig> {
  await ensureWorkspaceBaselineHydrated(workspaceId);
  const refresh = await refreshTelegramRouterFromSupabase(workspaceId);
  if (refresh.fetchError) {
    throw new Error(`Gagal memuat konfigurasi Telegram Router dari Supabase: ${refresh.fetchError}`);
  }
  const existing = getTelegramRouterConfigRow(workspaceId);
  const ts = nowIso();

  let secretEnc = existing?.webhook_secret_encrypted ?? null;
  let secretMasked = existing?.webhook_secret_masked ?? null;
  let secretHash = existing?.webhook_secret_hash ?? null;

  if (input.webhookSecretPlain && input.webhookSecretPlain.trim()) {
    const clean = input.webhookSecretPlain.trim();
    secretEnc = encryptSecret(clean);
    secretMasked = maskSecret(clean);
    secretHash = hashSecret(clean);
  }

  const isEnabled = input.isEnabled !== undefined ? (input.isEnabled ? 1 : 0) : existing?.is_enabled ?? 0;
  const allowedChatIds =
    input.allowedChatIds !== undefined
      ? safeJsonArray(input.allowedChatIds)
      : safeJsonArray(existing?.allowed_chat_ids_json);
  const allowedUserIds =
    input.allowedUserIds !== undefined
      ? safeJsonArray(input.allowedUserIds)
      : safeJsonArray(existing?.allowed_user_ids_json);
  const defaultAgentId =
    input.defaultAgentId !== undefined ? input.defaultAgentId || null : existing?.default_agent_id ?? null;
  const contextLimit = Math.max(
    2,
    Math.min(50, Number(input.contextMessageLimit ?? existing?.context_message_limit ?? 12))
  );
  const approvalTtl = Math.max(
    5,
    Math.min(1440, Number(input.approvalTtlMinutes ?? existing?.approval_ttl_minutes ?? 60))
  );
  const taskLease = Math.max(
    30,
    Math.min(3600, Number(input.taskLeaseSeconds ?? existing?.task_lease_seconds ?? 300))
  );
  const maxAttempts = Math.max(
    1,
    Math.min(10, Number(input.maxTaskAttempts ?? existing?.max_task_attempts ?? 3))
  );
  const webhookUrl =
    input.webhookUrl !== undefined
      ? input.webhookUrl || null
      : existing?.webhook_url || buildRecommendedWebhookUrl(workspaceId);
  const webhookRegistered =
    input.webhookRegistered !== undefined
      ? input.webhookRegistered
        ? 1
        : 0
      : existing?.webhook_registered ?? 0;
  const webhookRegisteredAt =
    input.webhookRegisteredAt !== undefined
      ? input.webhookRegisteredAt
      : existing?.webhook_registered_at ?? null;

  const createdAt = existing?.created_at || ts;

  const supabaseRow = {
    workspace_id: workspaceId,
    is_enabled: Boolean(isEnabled),
    webhook_secret_encrypted: secretEnc,
    webhook_secret_masked: secretMasked,
    webhook_secret_hash: secretHash,
    webhook_url: webhookUrl,
    webhook_registered: Boolean(webhookRegistered),
    webhook_registered_at: webhookRegisteredAt,
    allowed_chat_ids: allowedChatIds,
    allowed_user_ids: allowedUserIds,
    default_agent_id: defaultAgentId,
    context_message_limit: contextLimit,
    approval_ttl_minutes: approvalTtl,
    task_lease_seconds: taskLease,
    max_task_attempts: maxAttempts,
    last_update_id: existing?.last_update_id ?? null,
    last_update_at: existing?.last_update_at ?? null,
    created_at: createdAt,
    updated_at: ts,
  };

  // Authoritative Supabase write FIRST so production serverless never silently diverges
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { error } = await admin
      .from('telegram_router_configs')
      .upsert([supabaseRow], { onConflict: 'workspace_id' });
    if (error) {
      throw new Error(
        `Gagal menyimpan konfigurasi Telegram Router ke Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`
      );
    }
  }

  runWithoutFk(() => {
    hydrateTelegramRouterConfigLocally(supabaseRow as unknown as Record<string, unknown>);
  });

  return getTelegramRouterPublicConfig(workspaceId);
}

export async function generateTelegramWebhookSecret(workspaceId: string): Promise<{
  webhookSecretMasked: string;
  config: TelegramRouterPublicConfig;
}> {
  // Telegram secret_token allows [A-Za-z0-9_-] up to 256 chars
  const plain = crypto.randomBytes(24).toString('base64url');
  const config = await saveTelegramRouterConfig(workspaceId, { webhookSecretPlain: plain });
  return { webhookSecretMasked: config.webhookSecretMasked, config };
}

// ============================================================================
// 2. TELEGRAM BOT API TRANSPORT (NO getUpdates EVER!)
// ============================================================================

async function callRouterTelegramApi<T = unknown>(
  botToken: string,
  method: RouterTelegramMethod,
  payload?: Record<string, unknown>
): Promise<{ ok: boolean; status: number; result?: T; description?: string }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload || {}),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: T;
      description?: string;
    };
    return {
      ok: Boolean(res.ok && body.ok),
      status: res.status,
      result: body.result,
      description: body.description,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      description: err instanceof Error ? err.message : 'Gagal menghubungi Telegram Bot API',
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function getTelegramWebhookInfo(workspaceId: string): Promise<{
  ok: boolean;
  info?: Record<string, unknown>;
  error?: string;
}> {
  const bot = await getWorkspaceTelegramBotTokenAuthoritative(workspaceId);
  if (!bot.botToken) {
    return { ok: false, error: 'Bot Token Telegram belum dikonfigurasi pada Integrasi Telegram.' };
  }
  const res = await callRouterTelegramApi<Record<string, unknown>>(bot.botToken, 'getWebhookInfo');
  if (!res.ok) {
    return { ok: false, error: res.description || 'Gagal memeriksa status webhook Telegram.' };
  }
  return { ok: true, info: res.result || {} };
}

/**
 * Controlled admin-only webhook activation.
 * ALWAYS uses drop_pending_updates: false so NO queued Telegram messages are lost!
 */
export async function activateTelegramRouterWebhook(
  workspaceId: string,
  originFallback?: string
): Promise<{ ok: boolean; webhookUrl?: string; config?: TelegramRouterPublicConfig; error?: string }> {
  await ensureTelegramRouterContextHydrated(workspaceId, { includeAccounts: false });
  const bot = getWorkspaceTelegramBotToken(workspaceId);
  if (!bot.botToken) {
    return { ok: false, error: 'Bot Token Telegram belum dikonfigurasi.' };
  }

  let row = getTelegramRouterConfigRow(workspaceId);
  let secretPlain = '';
  if (row?.webhook_secret_encrypted) {
    try {
      secretPlain = decryptSecret(row.webhook_secret_encrypted);
    } catch {
      secretPlain = '';
    }
  }
  if (!secretPlain) {
    secretPlain = crypto.randomBytes(24).toString('base64url');
    await saveTelegramRouterConfig(workspaceId, { webhookSecretPlain: secretPlain });
    row = getTelegramRouterConfigRow(workspaceId);
  }

  const webhookUrl = row?.webhook_url || buildRecommendedWebhookUrl(workspaceId, originFallback);
  if (!webhookUrl.startsWith('https://')) {
    return {
      ok: false,
      error: 'Webhook Telegram memerlukan URL produksi HTTPS yang valid.',
    };
  }

  const res = await callRouterTelegramApi<boolean>(bot.botToken, 'setWebhook', {
    url: webhookUrl,
    secret_token: secretPlain,
    allowed_updates: ['message', 'callback_query'],
    drop_pending_updates: false,
  });

  if (!res.ok) {
    return {
      ok: false,
      error: res.description || 'Gagal mendaftarkan webhook di Telegram Bot API.',
    };
  }

  const ts = nowIso();
  const config = await saveTelegramRouterConfig(workspaceId, {
    isEnabled: true,
    webhookUrl,
    webhookRegistered: true,
    webhookRegisteredAt: ts,
  });

  return { ok: true, webhookUrl, config };
}

/**
 * Controlled rollback: disables router & removes webhook with drop_pending_updates: false
 * so existing Muse getUpdates polling can resume without losing any pending messages!
 */
export async function deactivateTelegramRouterWebhook(
  workspaceId: string,
  options?: { deleteRemoteWebhook?: boolean }
): Promise<{ ok: boolean; config?: TelegramRouterPublicConfig; error?: string }> {
  const deleteRemote = options?.deleteRemoteWebhook !== false;
  if (deleteRemote) {
    const bot = await getWorkspaceTelegramBotTokenAuthoritative(workspaceId);
    if (bot.botToken) {
      const res = await callRouterTelegramApi<boolean>(bot.botToken, 'deleteWebhook', {
        drop_pending_updates: false,
      });
      if (!res.ok) {
        return {
          ok: false,
          error: res.description || 'Gagal menonaktifkan webhook di Telegram Bot API.',
        };
      }
    }
  }

  const config = await saveTelegramRouterConfig(workspaceId, {
    isEnabled: false,
    webhookRegistered: false,
  });

  return { ok: true, config };
}

function splitTelegramChunks(text: string, maxLen = 3900): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitIdx = remaining.lastIndexOf('\n', maxLen);
    if (splitIdx < maxLen * 0.4) splitIdx = maxLen;
    chunks.push(remaining.slice(0, splitIdx));
    remaining = remaining.slice(splitIdx).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

async function enqueueTelegramOutbox(params: {
  workspaceId: string;
  agentId?: string | null;
  taskId?: string | null;
  chatId: string;
  method: 'sendMessage' | 'editMessageText';
  payload: Record<string, unknown>;
  lastError: string;
}): Promise<string> {
  const id = newId();
  const ts = nowIso();
  const nextRetry = new Date(Date.now() + 30_000).toISOString();

  const outboxRow = {
    id,
    workspace_id: params.workspaceId,
    agent_id: params.agentId ?? null,
    task_id: params.taskId ?? null,
    chat_id: params.chatId,
    method: params.method,
    payload: params.payload,
    status: 'pending',
    attempt_count: 1,
    max_attempts: 5,
    next_retry_at: nextRetry,
    last_error: params.lastError,
    telegram_message_id: null,
    created_at: ts,
    updated_at: ts,
  };

  // Authoritative Supabase insert FIRST so another Vercel/Cron instance can retry reliably
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { error } = await admin.from('telegram_outbound_outbox').insert(outboxRow);
    if (error) {
      console.error(
        '[ClipMedia] Gagal menyimpan telegram_outbound_outbox ke Supabase:',
        sanitizeSupabaseErrorMessage(error.message)
      );
    }
  }

  runWithoutFk(() => {
    hydrateTelegramOutboxRowLocally(outboxRow as unknown as Record<string, unknown>);
  });

  return id;
}

/**
 * Safely replays transiently failed outgoing Telegram Router messages (e.g. after 429 or network timeout).
 * Always pulls pending outbox items from authoritative Supabase first for cross-instance Cron reliability.
 */
export async function processPendingTelegramOutbox(workspaceId?: string): Promise<{
  processed: number;
  sent: number;
  failed: number;
}> {
  await refreshTelegramOutboxFromSupabase(workspaceId);

  const ts = nowIso();
  const rows = (
    workspaceId
      ? db
          .prepare(
            `SELECT * FROM telegram_outbound_outbox
             WHERE workspace_id = ? AND status = 'pending' AND next_retry_at <= ?
             ORDER BY next_retry_at ASC LIMIT 20`
          )
          .all(workspaceId, ts)
      : db
          .prepare(
            `SELECT * FROM telegram_outbound_outbox
             WHERE status = 'pending' AND next_retry_at <= ?
             ORDER BY next_retry_at ASC LIMIT 20`
          )
          .all(ts)
  ) as Array<{
    id: string;
    workspace_id: string;
    chat_id: string;
    method: 'sendMessage' | 'editMessageText';
    payload_json: string;
    attempt_count: number;
    max_attempts: number;
  }>;

  let sent = 0;
  let failed = 0;
  const admin = createSupabaseAdminClient();

  for (const row of rows) {
    const bot = await getWorkspaceTelegramBotTokenAuthoritative(row.workspace_id);
    if (!bot.botToken) continue;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(row.payload_json || '{}') as Record<string, unknown>;
    } catch {
      payload = {};
    }
    const res = await callRouterTelegramApi<{ message_id?: number }>(
      bot.botToken,
      row.method,
      payload
    );
    const now = nowIso();
    if (res.ok) {
      const msgId = res.result?.message_id ? Number(res.result.message_id) : null;
      if (admin) {
        const { error } = await admin
          .from('telegram_outbound_outbox')
          .update({ status: 'sent', telegram_message_id: msgId, last_error: null, updated_at: now })
          .eq('id', row.id);
        if (error) {
          console.error('[ClipMedia] Gagal update outbox sent di Supabase:', sanitizeSupabaseErrorMessage(error.message));
        }
      }
      db.prepare(
        `UPDATE telegram_outbound_outbox
         SET status = 'sent', telegram_message_id = ?, last_error = NULL, updated_at = ?
         WHERE id = ?`
      ).run(msgId, now, row.id);
      sent += 1;
    } else {
      const nextAttempt = row.attempt_count + 1;
      const exhausted = nextAttempt >= row.max_attempts;
      const backoffSec = Math.min(900, 30 * Math.pow(2, nextAttempt - 1));
      const nextRetryAt = new Date(Date.now() + backoffSec * 1000).toISOString();
      const errText = res.description || `HTTP ${res.status}`;
      if (admin) {
        const { error } = await admin
          .from('telegram_outbound_outbox')
          .update({
            status: exhausted ? 'failed' : 'pending',
            attempt_count: nextAttempt,
            next_retry_at: nextRetryAt,
            last_error: errText,
            updated_at: now,
          })
          .eq('id', row.id);
        if (error) {
          console.error('[ClipMedia] Gagal update outbox retry di Supabase:', sanitizeSupabaseErrorMessage(error.message));
        }
      }
      db.prepare(
        `UPDATE telegram_outbound_outbox
         SET status = ?, attempt_count = ?, next_retry_at = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      ).run(exhausted ? 'failed' : 'pending', nextAttempt, nextRetryAt, errText, now, row.id);
      failed += 1;
    }
  }

  return { processed: rows.length, sent, failed };
}

export async function sendRouterTelegramMessage(params: {
  workspaceId: string;
  chatId: string;
  text: string;
  inlineKeyboard?: InlineButton[][];
  replyToMessageId?: number | null;
  parseMode?: 'HTML' | null;
  outboxMeta?: { agentId?: string | null; taskId?: string | null };
}): Promise<{ ok: boolean; messageId?: number; outboxId?: string; error?: string }> {
  const bot = await getWorkspaceTelegramBotTokenAuthoritative(params.workspaceId);
  if (!bot.botToken) {
    return { ok: false, error: 'Bot Token Telegram belum dikonfigurasi.' };
  }

  const chunks = splitTelegramChunks(params.text, 3900);
  let lastMessageId: number | undefined;

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const payload: Record<string, unknown> = {
      chat_id: params.chatId,
      text: chunks[i],
      disable_web_page_preview: true,
    };
    if (params.parseMode !== null) {
      payload.parse_mode = params.parseMode || 'HTML';
    }
    if (i === 0 && params.replyToMessageId) {
      payload.reply_to_message_id = params.replyToMessageId;
    }
    if (isLast && params.inlineKeyboard && params.inlineKeyboard.length > 0) {
      payload.reply_markup = { inline_keyboard: params.inlineKeyboard };
    }

    const res = await callRouterTelegramApi<{ message_id?: number }>(
      bot.botToken,
      'sendMessage',
      payload
    );
    if (!res.ok) {
      const errMsg = res.description || 'Gagal mengirim pesan Telegram.';
      let outboxId: string | undefined;
      if (params.outboxMeta) {
        outboxId = await enqueueTelegramOutbox({
          workspaceId: params.workspaceId,
          agentId: params.outboxMeta.agentId,
          taskId: params.outboxMeta.taskId,
          chatId: params.chatId,
          method: 'sendMessage',
          payload,
          lastError: errMsg,
        });
      }
      return { ok: false, outboxId, error: errMsg };
    }
    if (res.result?.message_id) {
      lastMessageId = Number(res.result.message_id);
    }
  }

  return { ok: true, messageId: lastMessageId };
}

export async function editRouterTelegramMessage(params: {
  workspaceId: string;
  chatId: string;
  messageId: number;
  text: string;
  inlineKeyboard?: InlineButton[][];
}): Promise<{ ok: boolean; error?: string }> {
  const bot = await getWorkspaceTelegramBotTokenAuthoritative(params.workspaceId);
  if (!bot.botToken) return { ok: false, error: 'Bot Token Telegram belum dikonfigurasi.' };

  const payload: Record<string, unknown> = {
    chat_id: params.chatId,
    message_id: params.messageId,
    text: params.text.slice(0, 4050),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (params.inlineKeyboard) {
    payload.reply_markup = { inline_keyboard: params.inlineKeyboard };
  }

  const res = await callRouterTelegramApi(bot.botToken, 'editMessageText', payload);
  if (!res.ok && res.description && /message is not modified/i.test(res.description)) {
    return { ok: true };
  }
  return { ok: res.ok, error: res.description };
}

export async function editRouterTelegramCaption(params: {
  workspaceId: string;
  chatId: string;
  messageId: number;
  caption: string;
  inlineKeyboard?: InlineButton[][];
}): Promise<{ ok: boolean; error?: string }> {
  const bot = await getWorkspaceTelegramBotTokenAuthoritative(params.workspaceId);
  if (!bot.botToken) return { ok: false, error: 'Bot Token Telegram belum dikonfigurasi.' };

  const payload: Record<string, unknown> = {
    chat_id: params.chatId,
    message_id: params.messageId,
    caption: params.caption.slice(0, 1020),
    parse_mode: 'HTML',
  };
  if (params.inlineKeyboard) {
    payload.reply_markup = { inline_keyboard: params.inlineKeyboard };
  }
  const res = await callRouterTelegramApi(bot.botToken, 'editMessageCaption', payload);
  if (!res.ok && res.description && /message is not modified/i.test(res.description)) {
    return { ok: true };
  }
  return { ok: res.ok, error: res.description };
}

export async function sendRouterTelegramVideo(params: {
  workspaceId: string;
  chatId: string;
  videoUrl: string;
  caption?: string;
  inlineKeyboard?: InlineButton[][];
  replyToMessageId?: number | null;
}): Promise<{ ok: boolean; messageId?: number; error?: string }> {
  const bot = await getWorkspaceTelegramBotTokenAuthoritative(params.workspaceId);
  if (!bot.botToken) return { ok: false, error: 'Bot Token Telegram belum dikonfigurasi.' };

  const payload: Record<string, unknown> = {
    chat_id: params.chatId,
    video: params.videoUrl,
    supports_streaming: true,
    parse_mode: 'HTML',
  };
  if (params.caption) payload.caption = params.caption.slice(0, 1020);
  if (params.replyToMessageId) payload.reply_to_message_id = params.replyToMessageId;
  if (params.inlineKeyboard && params.inlineKeyboard.length > 0) {
    payload.reply_markup = { inline_keyboard: params.inlineKeyboard };
  }

  const res = await callRouterTelegramApi<{ message_id?: number }>(bot.botToken, 'sendVideo', payload);
  if (!res.ok) {
    return { ok: false, error: res.description || 'Gagal mengirim pratinjau video ke Telegram.' };
  }
  return { ok: true, messageId: res.result?.message_id ? Number(res.result.message_id) : undefined };
}

export async function sendRouterTelegramPhoto(params: {
  workspaceId: string;
  chatId: string;
  photoUrl: string;
  caption?: string;
  inlineKeyboard?: InlineButton[][];
  replyToMessageId?: number | null;
}): Promise<{ ok: boolean; messageId?: number; error?: string }> {
  const bot = await getWorkspaceTelegramBotTokenAuthoritative(params.workspaceId);
  if (!bot.botToken) return { ok: false, error: 'Bot Token Telegram belum dikonfigurasi.' };

  const payload: Record<string, unknown> = {
    chat_id: params.chatId,
    photo: params.photoUrl,
    parse_mode: 'HTML',
  };
  if (params.caption) payload.caption = params.caption.slice(0, 1020);
  if (params.replyToMessageId) payload.reply_to_message_id = params.replyToMessageId;
  if (params.inlineKeyboard && params.inlineKeyboard.length > 0) {
    payload.reply_markup = { inline_keyboard: params.inlineKeyboard };
  }

  const res = await callRouterTelegramApi<{ message_id?: number }>(bot.botToken, 'sendPhoto', payload);
  if (!res.ok) {
    return { ok: false, error: res.description || 'Gagal mengirim thumbnail foto ke Telegram.' };
  }
  return { ok: true, messageId: res.result?.message_id ? Number(res.result.message_id) : undefined };
}

export async function answerRouterCallbackQuery(params: {
  workspaceId: string;
  callbackQueryId: string;
  text?: string;
  showAlert?: boolean;
}): Promise<void> {
  const bot = await getWorkspaceTelegramBotTokenAuthoritative(params.workspaceId);
  if (!bot.botToken) return;
  await callRouterTelegramApi(bot.botToken, 'answerCallbackQuery', {
    callback_query_id: params.callbackQueryId,
    text: params.text ? params.text.slice(0, 180) : undefined,
    show_alert: Boolean(params.showAlert),
  });
}

// ============================================================================
// 3. AGENT RESPONSE DELIVERY TO TELEGRAM (CALLED BY REST API v1)
// ============================================================================

export async function deliverAgentProgressToTelegram(params: {
  workspaceId: string;
  agent: AiAgentRecord;
  task: AgentTaskRecord;
  progressPct: number;
  progressMessage: string;
}): Promise<void> {
  if (!params.task.telegram_chat_id) return;
  const header = formatAgentBrandHeader(params.agent);
  const barFilled = Math.round(Math.max(0, Math.min(100, params.progressPct)) / 10);
  const bar = '█'.repeat(barFilled) + '░'.repeat(10 - barFilled);
  const text = [
    header,
    `⏳ <b>Progres Tugas</b> (${params.progressPct}%)`,
    `<code>[${bar}]</code>`,
    escapeHtml(params.progressMessage || 'Sedang diproses...'),
    `<i>ID Tugas: #${params.task.id.slice(0, 8)}</i>`,
  ].join('\n');

  const keyboard: InlineButton[][] = [
    [{ text: '🛑 Batalkan Tugas', callback_data: `task:cancel:${params.task.id}` }],
  ];

  // Edit existing progress message in-place to avoid duplicate spam messages!
  if (params.task.telegram_progress_message_id) {
    const edited = await editRouterTelegramMessage({
      workspaceId: params.workspaceId,
      chatId: params.task.telegram_chat_id,
      messageId: params.task.telegram_progress_message_id,
      text,
      inlineKeyboard: keyboard,
    });
    if (edited.ok) return;
  }

  const sent = await sendRouterTelegramMessage({
    workspaceId: params.workspaceId,
    chatId: params.task.telegram_chat_id,
    text,
    inlineKeyboard: keyboard,
    replyToMessageId: params.task.telegram_message_id,
  });
  if (sent.ok && sent.messageId) {
    await setTaskProgressMessageId(params.workspaceId, params.task.id, sent.messageId);
  }
}

export async function deliverAgentInputRequestToTelegram(params: {
  workspaceId: string;
  agent: AiAgentRecord;
  task: AgentTaskRecord;
  question: string;
}): Promise<{ messageId?: number }> {
  if (!params.task.telegram_chat_id) return {};
  const header = formatAgentBrandHeader(params.agent);
  const text = [
    header,
    `❓ <b>Membutuhkan Masukan Anda</b>`,
    '',
    escapeHtml(params.question),
    '',
    `<i>Balas langsung pesan ini untuk melanjutkan tugas #${params.task.id.slice(0, 8)}.</i>`,
  ].join('\n');

  const sent = await sendRouterTelegramMessage({
    workspaceId: params.workspaceId,
    chatId: params.task.telegram_chat_id,
    text,
    replyToMessageId: params.task.telegram_message_id,
    outboxMeta: { agentId: params.agent.id, taskId: params.task.id },
    inlineKeyboard: [[{ text: '🛑 Batalkan Tugas', callback_data: `task:cancel:${params.task.id}` }]],
  });

  if (params.task.session_id) {
    await appendConversationMessage({
      workspaceId: params.workspaceId,
      sessionId: params.task.session_id,
      agentId: params.agent.id,
      role: 'agent',
      content: params.question,
      chatId: params.task.telegram_chat_id,
      telegramMessageId: sent.messageId ?? null,
      taskId: params.task.id,
    });
  }

  return { messageId: sent.messageId };
}

export async function deliverAgentResultToTelegram(params: {
  workspaceId: string;
  agent: AiAgentRecord;
  task: AgentTaskRecord;
  resultText: string;
  resultPayload?: Record<string, unknown>;
}): Promise<{ messageId?: number }> {
  if (!params.task.telegram_chat_id) return {};
  const header = formatAgentBrandHeader(params.agent);
  const lines: string[] = [header, '', escapeHtml(params.resultText)];

  const payload = params.resultPayload || {};
  const mediaAssetId = typeof payload.mediaAssetId === 'string' ? payload.mediaAssetId : null;
  if (mediaAssetId) {
    let asset = db
      .prepare(`SELECT id, storage_provider, object_key, original_filename FROM media_assets WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL`)
      .get(params.workspaceId, mediaAssetId) as
      | { id: string; storage_provider: string; object_key: string; original_filename: string }
      | undefined;
    if (!asset) {
      await refreshMediaAssetsFromSupabase(params.workspaceId).catch(() => undefined);
      asset = db
        .prepare(`SELECT id, storage_provider, object_key, original_filename FROM media_assets WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL`)
        .get(params.workspaceId, mediaAssetId) as
        | { id: string; storage_provider: string; object_key: string; original_filename: string }
        | undefined;
    }
    if (asset?.object_key) {
      try {
        const baseUrl = getTrustedProductionUrl(params.workspaceId) || 'https://clipmedia-delta.vercel.app';
        const signed = await getTemporaryDownloadUrl({
          storageProvider: asset.storage_provider === 'r2' ? 'r2' : 'local',
          objectKey: asset.object_key,
          baseUrl,
          mediaAssetId: asset.id,
          expiresInSeconds: 3600,
        });
        if (signed) {
          lines.push('', `🎞️ <b>Pratinjau Media</b> (tautan aman 1 jam): <a href="${escapeHtml(signed)}">${escapeHtml(asset.original_filename)}</a>`);
        }
      } catch {
        // non-blocking if R2 not configured
      }
    }
  }

  const publishedLinks = Array.isArray(payload.publishedUrls)
    ? payload.publishedUrls.filter((u): u is string => typeof u === 'string' && u.startsWith('http'))
    : [];
  if (publishedLinks.length > 0) {
    lines.push('', '🔗 <b>Tautan Publikasi:</b>');
    for (const url of publishedLinks.slice(0, 6)) {
      lines.push(`• <a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
    }
  }

  const sent = await sendRouterTelegramMessage({
    workspaceId: params.workspaceId,
    chatId: params.task.telegram_chat_id,
    text: lines.join('\n'),
    replyToMessageId: params.task.telegram_message_id,
    outboxMeta: { agentId: params.agent.id, taskId: params.task.id },
    inlineKeyboard: [
      [
        { text: `📌 Menu ${params.agent.name}`, callback_data: `agent:menu:${params.agent.id}` },
        { text: '🏠 Menu Utama', callback_data: 'menu:main' },
      ],
    ],
  });

  if (params.task.session_id) {
    await appendConversationMessage({
      workspaceId: params.workspaceId,
      sessionId: params.task.session_id,
      agentId: params.agent.id,
      role: 'agent',
      content: params.resultText,
      chatId: params.task.telegram_chat_id,
      telegramMessageId: sent.messageId ?? null,
      taskId: params.task.id,
    });
  }

  return { messageId: sent.messageId };
}

export async function deliverAgentErrorToTelegram(params: {
  workspaceId: string;
  agent: AiAgentRecord;
  task: AgentTaskRecord;
  errorMessage: string;
  requeued: boolean;
}): Promise<void> {
  if (!params.task.telegram_chat_id) return;
  const header = formatAgentBrandHeader(params.agent);
  const text = [
    header,
    params.requeued
      ? `⚠️ <b>Kendala Sementara — Mengulang Otomatis</b>`
      : `❌ <b>Tugas Gagal Diproses</b>`,
    escapeHtml(params.errorMessage),
    `<i>ID Tugas: #${params.task.id.slice(0, 8)}</i>`,
  ].join('\n');

  await sendRouterTelegramMessage({
    workspaceId: params.workspaceId,
    chatId: params.task.telegram_chat_id,
    text,
    replyToMessageId: params.task.telegram_message_id,
    outboxMeta: { agentId: params.agent.id, taskId: params.task.id },
    inlineKeyboard: [[{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]],
  });
}

export async function deliverPublishingApprovalToTelegram(params: {
  workspaceId: string;
  agent: AiAgentRecord;
  approval: TelegramPublishingApprovalRecord;
  mediaFilename: string;
  accounts: Array<{ id: string; platform: string; display_name: string }>;
}): Promise<{ messageId?: number }> {
  if (!params.approval.telegram_chat_id) return {};
  const header = formatAgentBrandHeader(params.agent);
  const accountLines = params.accounts
    .map((a) => `• <b>${escapeHtml(a.platform.toUpperCase())}</b> — ${escapeHtml(a.display_name)}`)
    .join('\n');

  const scheduleText =
    params.approval.schedule_mode === 'scheduled' && params.approval.scheduled_at
      ? `Dijadwalkan: ${formatWibDateTime(params.approval.scheduled_at)}`
      : 'Publikasi Segera';

  const text = [
    header,
    `🛡️ <b>Permintaan Persetujuan Publikasi</b>`,
    '',
    `🎬 <b>Media:</b> ${escapeHtml(params.mediaFilename)}`,
    `📝 <b>Caption:</b> ${escapeHtml(params.approval.caption || '(kosong)')}`,
    `🏷️ <b>Hashtag:</b> ${escapeHtml(params.approval.hashtags || '(kosong)')}`,
    '',
    `📣 <b>Akun Tujuan (${params.accounts.length}):</b>`,
    accountLines,
    '',
    `🕒 <b>Waktu:</b> ${escapeHtml(scheduleText)}`,
    `⏳ <b>Berlaku Hingga:</b> ${escapeHtml(formatWibDateTime(params.approval.expires_at))}`,
  ].join('\n');

  const sent = await sendRouterTelegramMessage({
    workspaceId: params.workspaceId,
    chatId: params.approval.telegram_chat_id,
    text,
    outboxMeta: { agentId: params.agent.id, taskId: params.approval.task_id },
    inlineKeyboard: [
      [
        { text: '✅ Setujui Publikasi', callback_data: `approval:approve:${params.approval.id}` },
        { text: '❌ Tolak', callback_data: `approval:reject:${params.approval.id}` },
      ],
    ],
  });

  if (sent.ok && sent.messageId) {
    await setApprovalTelegramMessageId(params.approval.id, sent.messageId);
  }
  return { messageId: sent.messageId };
}

// ============================================================================
// 4. CHAT STATE & DYNAMIC MENUS (ZERO AI TOKENS!)
// ============================================================================

export interface ChatStateRow {
  workspace_id: string;
  telegram_chat_id: string;
  telegram_user_id: string;
  active_agent_id: string | null;
  active_session_id: string | null;
  pending_action: string | null;
  pending_input_type?: string | null;
  pending_input_payload_json?: string | null;
  pending_input_expires_at?: string | null;
  pending_payload_json?: string | null;
  pending_expires_at?: string | null;
  last_menu_message_id: number | null;
  updated_at: string;
}

function normalizeChatStateRow(row: ChatStateRow | undefined): ChatStateRow | null {
  if (!row) return null;
  return {
    ...row,
    pending_payload_json: row.pending_input_payload_json ?? row.pending_payload_json ?? null,
    pending_expires_at: row.pending_input_expires_at ?? row.pending_expires_at ?? null,
  };
}

function getChatState(workspaceId: string, chatId: string, userId: string): ChatStateRow | null {
  const row = db
    .prepare(
      `SELECT * FROM telegram_chat_states
       WHERE workspace_id = ? AND telegram_chat_id = ? AND telegram_user_id = ?`
    )
    .get(workspaceId, chatId, userId) as ChatStateRow | undefined;
  return normalizeChatStateRow(row);
}

async function getChatStateAuthoritative(
  workspaceId: string,
  chatId: string,
  userId: string
): Promise<ChatStateRow | null> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('telegram_chat_states')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('telegram_chat_id', chatId)
      .eq('telegram_user_id', userId)
      .maybeSingle();
    if (error) {
      throw new Error(
        `Gagal membaca status percakapan Telegram dari Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`
      );
    }
    if (data) {
      runWithoutFk(() => {
        hydrateTelegramChatStateLocally(data as Record<string, unknown>);
      });
      return getChatState(workspaceId, chatId, userId);
    }
    return null;
  }
  return getChatState(workspaceId, chatId, userId);
}

export async function upsertChatState(params: {
  workspaceId: string;
  chatId: string;
  userId: string;
  activeAgentId?: string | null;
  activeSessionId?: string | null;
  pendingAction?: string | null;
  pendingPayload?: Record<string, unknown> | null;
  pendingExpiresAt?: string | null;
  lastMenuMessageId?: number | null;
}): Promise<void> {
  const existing = await getChatStateAuthoritative(params.workspaceId, params.chatId, params.userId);
  const ts = nowIso();
  const nextAgentId =
    params.activeAgentId !== undefined ? params.activeAgentId : existing?.active_agent_id ?? null;
  const nextSessionId =
    params.activeSessionId !== undefined ? params.activeSessionId : existing?.active_session_id ?? null;
  const nextPending =
    params.pendingAction !== undefined ? params.pendingAction : existing?.pending_action ?? null;
  const nextPendingPayload =
    params.pendingPayload !== undefined
      ? params.pendingPayload || {}
      : existing?.pending_input_payload_json
        ? (() => {
            try {
              return JSON.parse(existing.pending_input_payload_json);
            } catch {
              return {};
            }
          })()
        : {};
  const nextPendingExpiresAt =
    params.pendingExpiresAt !== undefined
      ? params.pendingExpiresAt
      : existing?.pending_input_expires_at ?? null;
  const nextMenuId =
    params.lastMenuMessageId !== undefined
      ? params.lastMenuMessageId
      : existing?.last_menu_message_id ?? null;

  const stateRow: Record<string, unknown> = {
    workspace_id: params.workspaceId,
    telegram_chat_id: params.chatId,
    telegram_user_id: params.userId,
    active_agent_id: nextAgentId,
    active_session_id: nextSessionId,
    pending_action: nextPending,
    pending_input_type: nextPending,
    pending_input_payload: nextPendingPayload,
    pending_input_expires_at: nextPendingExpiresAt,
    last_menu_message_id: nextMenuId,
    updated_at: ts,
  };

  // Authoritative Supabase write FIRST — never swallow so active-agent switching is consistent across instances
  const admin = createSupabaseAdminClient();
  if (admin) {
    let { error } = await admin
      .from('telegram_chat_states')
      .upsert([stateRow], { onConflict: 'workspace_id,telegram_chat_id,telegram_user_id' });
    if (error && /pending_input_/i.test(error.message || '')) {
      const legacyRow = { ...stateRow };
      delete legacyRow.pending_input_type;
      delete legacyRow.pending_input_payload;
      delete legacyRow.pending_input_expires_at;
      const retry = await admin
        .from('telegram_chat_states')
        .upsert([legacyRow], { onConflict: 'workspace_id,telegram_chat_id,telegram_user_id' });
      error = retry.error;
    }
    if (error) {
      throw new Error(
        `Gagal menyimpan status agen aktif Telegram ke Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`
      );
    }
  }

  runWithoutFk(() => {
    hydrateTelegramChatStateLocally(stateRow);
  });
}

function getActiveWorkspaceAgents(workspaceId: string): AiAgentRecord[] {
  return listLocalWorkspaceAgents(workspaceId, { includeArchived: false }).filter((a) => a.is_enabled);
}

function buildMainMenuView(workspaceId: string, activeAgent: AiAgentRecord | null): {
  text: string;
  keyboard: InlineButton[][];
} {
  const agents = getActiveWorkspaceAgents(workspaceId);
  const activeLine = activeAgent
    ? `🎯 <b>Agen Aktif:</b> ${getAgentEmoji(activeAgent)} ${escapeHtml(activeAgent.name)}\n<i>Kirim pesan biasa langsung untuk berbicara dengan agen ini.</i>`
    : `🎯 <b>Agen Aktif:</b> Belum dipilih\n<i>Pilih AI Agent di bawah untuk mulai mengobrol dengan bahasa alami.</i>`;

  const text = [
    `⚡ <b>ClipMedia Control Center</b>`,
    '',
    activeLine,
    '',
    `🤖 Agen aktif tersedia: <b>${agents.length}</b>`,
    `Pilih menu di bawah ini:`,
  ].join('\n');

  const keyboard: InlineButton[][] = [
    [
      { text: '🤖 AI Agents', callback_data: 'menu:agents' },
      { text: '🎬 Pipeline & Review', callback_data: 'menu:pipeline' },
    ],
    [
      { text: '📦 Batch Konten', callback_data: 'menu:batches' },
      { text: '📅 Kalender Konten', callback_data: 'menu:calendar' },
    ],
    [
      { text: '📊 Monitor Produksi', callback_data: 'menu:monitor' },
      { text: '🎬 Pustaka Media', callback_data: 'menu:media' },
    ],
    [
      { text: '📋 Antrean Kerja', callback_data: 'menu:queue' },
      { text: '⚙️ Pengaturan', callback_data: 'menu:settings' },
    ],
  ];

  if (activeAgent) {
    keyboard.unshift([
      {
        text: `${getAgentEmoji(activeAgent)} Buka Menu ${activeAgent.name}`,
        callback_data: `agent:menu:${activeAgent.id}`,
      },
    ]);
  }

  return { text, keyboard };
}

function buildAgentPickerView(workspaceId: string, activeAgentId: string | null): {
  text: string;
  keyboard: InlineButton[][];
} {
  const agents = getActiveWorkspaceAgents(workspaceId);
  if (agents.length === 0) {
    return {
      text: '🤖 <b>AI Agents</b>\n\nBelum ada AI Agent aktif di ClipMedia. Tambahkan agen di halaman AI Agents pada dashboard ClipMedia.',
      keyboard: [[{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]],
    };
  }

  const lines = [
    '🤖 <b>Pilih AI Agent</b>',
    '',
    'Setiap agen memiliki riwayat percakapan independen dan izin akun sosial sendiri.',
    'Setelah memilih agen, Anda cukup mengetik pesan biasa tanpa perlu perintah khusus.',
  ];

  const keyboard: InlineButton[][] = agents.map((ag) => {
    const isSelected = ag.id === activeAgentId;
    const prefix = isSelected ? '✅ ' : '';
    return [
      {
        text: `${prefix}${getAgentEmoji(ag)} ${ag.name}`,
        callback_data: `agent:select:${ag.id}`,
      },
    ];
  });
  keyboard.push([{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]);

  return { text: lines.join('\n'), keyboard };
}

function buildAgentSubmenuView(workspaceId: string, agent: AiAgentRecord): {
  text: string;
  keyboard: InlineButton[][];
} {
  const preset = getAgentMenuPreset(agent);
  const taskCounts = getAgentTaskSummaryCounts(workspaceId, agent.id);
  const allowedCount = resolveAgentAllowedAccounts(workspaceId, agent).length;

  const lines = [
    formatAgentBrandHeader(agent),
    agent.description ? `<i>${escapeHtml(agent.description)}</i>` : '',
    '',
    `✅ <b>Mode Chat Aktif</b> — Kirim pesan teks, tautan YouTube, brief, atau lampiran langsung untuk agen ini.`,
    `📣 Akun diizinkan: <b>${allowedCount}</b> | 📋 Tugas aktif: <b>${taskCounts.pending + taskCounts.processing}</b>`,
  ].filter(Boolean);

  let actionRows: InlineButton[][];
  if (preset === 'clipping') {
    actionRows = [
      [
        { text: '💬 Chat dengan Muse', callback_data: `agent:action:${agent.id}:chat` },
        { text: '🔍 Analisis YouTube', callback_data: `agent:action:${agent.id}:analyze_youtube` },
      ],
      [
        { text: '✂️ Buat Klip', callback_data: `agent:action:${agent.id}:create_clip` },
        { text: '📋 Antrean Pekerjaan', callback_data: `agent:queue:${agent.id}` },
      ],
      [
        { text: '🚀 Publikasi Video', callback_data: `agent:action:${agent.id}:publish_video` },
        { text: '🔄 Reset Percakapan', callback_data: `agent:reset:${agent.id}` },
      ],
    ];
  } else if (preset === 'studio_3d') {
    actionRows = [
      [
        { text: '💬 Chat dengan Muse', callback_data: `agent:action:${agent.id}:chat` },
        { text: '🔎 Riset Konten', callback_data: `agent:action:${agent.id}:content_research` },
      ],
      [
        { text: '📖 Buat Cerita', callback_data: `agent:action:${agent.id}:create_story` },
        { text: '🎞️ Buat Storyboard', callback_data: `agent:action:${agent.id}:create_storyboard` },
      ],
      [
        { text: '🎬 Produksi Video 3D', callback_data: `agent:action:${agent.id}:produce_3d` },
        { text: '📈 Progres Produksi', callback_data: `agent:queue:${agent.id}` },
      ],
      [
        { text: '🚀 Publikasi Video', callback_data: `agent:action:${agent.id}:publish_video` },
        { text: '🔄 Reset Percakapan', callback_data: `agent:reset:${agent.id}` },
      ],
    ];
  } else {
    actionRows = [
      [
        { text: '💬 Chat dengan Agen', callback_data: `agent:action:${agent.id}:chat` },
        { text: '📋 Antrean Pekerjaan', callback_data: `agent:queue:${agent.id}` },
      ],
      [
        { text: '🚀 Publikasi Video', callback_data: `agent:action:${agent.id}:publish_video` },
        { text: '🔄 Reset Percakapan', callback_data: `agent:reset:${agent.id}` },
      ],
    ];
  }

  actionRows.push([
    { text: '🤖 Pilih Agen', callback_data: 'menu:agents' },
    { text: '🏠 Menu Utama', callback_data: 'menu:main' },
  ]);

  return { text: lines.join('\n'), keyboard: actionRows };
}

function buildAllAgentsStatusView(workspaceId: string): {
  text: string;
  keyboard: InlineButton[][];
} {
  const agents = listLocalWorkspaceAgents(workspaceId, { includeArchived: false });
  if (agents.length === 0) {
    return {
      text: '📊 <b>Status Semua Agen</b>\n\nBelum ada agen terdaftar.',
      keyboard: [[{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]],
    };
  }

  const lines = ['📊 <b>Status Semua AI Agent</b>', ''];
  for (const ag of agents) {
    const counts = getAgentTaskSummaryCounts(workspaceId, ag.id);
    const statusIcon =
      ag.connection_status === 'active'
        ? '🟢'
        : ag.connection_status === 'idle'
          ? '🟡'
          : ag.connection_status === 'disabled'
            ? '⛔'
            : '⚪';
    const hb = ag.last_heartbeat_at ? formatWibDateTime(ag.last_heartbeat_at) : 'Belum pernah';
    lines.push(
      `${statusIcon} ${getAgentEmoji(ag)} <b>${escapeHtml(ag.name)}</b> (${ag.connection_status})`,
      `   • Antre: ${counts.pending} | Proses: ${counts.processing} | Selesai: ${counts.completed} | Gagal: ${counts.failed}`,
      `   • Heartbeat terakhir: ${escapeHtml(hb)}`,
      ''
    );
  }

  return {
    text: lines.join('\n').trim(),
    keyboard: [
      [
        { text: '🔄 Segarkan', callback_data: 'menu:status' },
        { text: '🤖 Pilih Agen', callback_data: 'menu:agents' },
      ],
      [{ text: '🏠 Menu Utama', callback_data: 'menu:main' }],
    ],
  };
}

function buildQueueView(workspaceId: string, agentId?: string): {
  text: string;
  keyboard: InlineButton[][];
} {
  const tasks = listAgentTasks({ workspaceId, agentId, limit: 8 });
  const agent = agentId ? getWorkspaceAgent(workspaceId, agentId) : null;
  const title = agent
    ? `📋 <b>Antrean Pekerjaan — ${escapeHtml(agent.name)}</b>`
    : `📋 <b>Antrean Pekerjaan AI Agent</b>`;

  const lines: string[] = [title, ''];
  if (tasks.length === 0) {
    lines.push('Belum ada tugas AI di antrean.');
  } else {
    for (const t of tasks) {
      const icon =
        t.status === 'completed'
          ? '✅'
          : t.status === 'failed'
            ? '❌'
            : t.status === 'cancelled'
              ? '🛑'
              : t.status === 'processing' || t.status === 'claimed'
                ? '⚙️'
                : t.status === 'waiting_for_approval'
                  ? '🛡️'
                  : t.status === 'waiting_for_input'
                    ? '❓'
                    : '⏳';
      const label = t.agent_name ? `[${t.agent_name}] ` : '';
      lines.push(
        `${icon} <b>#${t.id.slice(0, 8)}</b> ${escapeHtml(label)}(${t.status}${t.progress_pct > 0 && t.progress_pct < 100 ? ` ${t.progress_pct}%` : ''})`,
        `   ${escapeHtml(t.instruction.replace(/\s+/g, ' ').slice(0, 90))}`
      );
    }
  }

  const keyboard: InlineButton[][] = [
    [{ text: '🔄 Segarkan Antrean', callback_data: agentId ? `agent:queue:${agentId}` : 'menu:queue' }],
  ];
  if (agentId) {
    keyboard.push([
      { text: '⬅️ Menu Agen', callback_data: `agent:menu:${agentId}` },
      { text: '🏠 Menu Utama', callback_data: 'menu:main' },
    ]);
  } else {
    keyboard.push([
      { text: '🤖 Pilih Agen', callback_data: 'menu:agents' },
      { text: '🏠 Menu Utama', callback_data: 'menu:main' },
    ]);
  }

  return { text: lines.join('\n'), keyboard };
}

function buildScheduleView(workspaceId: string): {
  text: string;
  keyboard: InlineButton[][];
} {
  const rows = db
    .prepare(
      `SELECT j.id, j.platform, j.status, j.scheduled_for, sa.display_name AS account_name, p.universal_caption, p.title
       FROM publish_jobs j
       JOIN social_accounts sa ON sa.id = j.social_account_id
       JOIN posts p ON p.id = j.post_id
       WHERE j.workspace_id = ? AND j.status IN ('Scheduled', 'Queued', 'Processing', 'Retry Scheduled')
       ORDER BY j.scheduled_for ASC
       LIMIT 8`
    )
    .all(workspaceId) as Array<{
    id: string;
    platform: string;
    status: string;
    scheduled_for: string;
    account_name: string;
    universal_caption: string;
    title: string;
  }>;

  const lines = ['📅 <b>Jadwal Publikasi Aktif</b>', ''];
  if (rows.length === 0) {
    lines.push('Tidak ada publikasi terjadwal atau antrean aktif saat ini.');
  } else {
    for (const r of rows) {
      const preview = (r.universal_caption || r.title || 'Tanpa caption').replace(/\s+/g, ' ').slice(0, 70);
      lines.push(
        `• <b>${escapeHtml(r.platform.toUpperCase())}</b> (${escapeHtml(r.account_name)}) — <i>${escapeHtml(r.status)}</i>`,
        `  🕒 ${escapeHtml(formatWibDateTime(r.scheduled_for))}`,
        `  📝 ${escapeHtml(preview)}`
      );
    }
  }

  return {
    text: lines.join('\n'),
    keyboard: [
      [
        { text: '🔄 Segarkan', callback_data: 'menu:schedule' },
        { text: '🏠 Menu Utama', callback_data: 'menu:main' },
      ],
    ],
  };
}

function buildMediaLibraryView(workspaceId: string): {
  text: string;
  keyboard: InlineButton[][];
} {
  const rows = db
    .prepare(
      `SELECT m.id, m.original_filename, m.caption, m.file_size_bytes, m.created_at, a.name AS agent_name
       FROM media_assets m
       LEFT JOIN ai_agents a ON a.id = m.agent_id
       WHERE m.workspace_id = ? AND m.deleted_at IS NULL AND m.storage_status != 'deleted'
       ORDER BY m.created_at DESC
       LIMIT 6`
    )
    .all(workspaceId) as Array<{
    id: string;
    original_filename: string;
    caption: string;
    file_size_bytes: number;
    created_at: string;
    agent_name: string | null;
  }>;

  const lines = ['🎬 <b>Pustaka Media Terbaru</b>', ''];
  if (rows.length === 0) {
    lines.push('Belum ada aset video di Pustaka Media.');
  } else {
    for (const m of rows) {
      const mb = (Number(m.file_size_bytes || 0) / (1024 * 1024)).toFixed(1);
      const src = m.agent_name || 'Upload Manual';
      lines.push(
        `• <b>${escapeHtml(m.original_filename)}</b> (${mb} MB)`,
        `  Sumber: ${escapeHtml(src)} | ID: <code>${m.id.slice(0, 8)}</code>`
      );
    }
  }

  return {
    text: lines.join('\n'),
    keyboard: [
      [
        { text: '🔄 Segarkan', callback_data: 'menu:media' },
        { text: '🏠 Menu Utama', callback_data: 'menu:main' },
      ],
    ],
  };
}

function buildSettingsView(workspaceId: string, activeAgent: AiAgentRecord | null): {
  text: string;
  keyboard: InlineButton[][];
} {
  const accounts = db
    .prepare(`SELECT platform, connection_status FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL`)
    .all(workspaceId) as Array<{ platform: string; connection_status: string }>;
  const connected = accounts.filter((a) => a.connection_status === 'Connected').length;
  const routerRow = getTelegramRouterConfigRow(workspaceId);

  const lines = [
    '⚙️ <b>Pengaturan Router Telegram</b>',
    '',
    `• Akun Sosial Terhubung: <b>${connected}/${accounts.length}</b>`,
    `• Agen Aktif Saat Ini: <b>${activeAgent ? escapeHtml(activeAgent.name) : 'Belum dipilih'}</b>`,
    `• Batas Konteks Percakapan: <b>${routerRow?.context_message_limit ?? 12} pesan</b>`,
    `• Masa Berlaku Persetujuan: <b>${routerRow?.approval_ttl_minutes ?? 60} menit</b>`,
    '',
    'Perintah cepat: /menu, /agents, /switch, /status, /queue, /schedule, /media, /reset, /help',
  ];

  const keyboard: InlineButton[][] = [];
  if (activeAgent) {
    keyboard.push([
      { text: `🔄 Reset Sesi ${activeAgent.name}`, callback_data: `agent:reset:${activeAgent.id}` },
    ]);
  }
  keyboard.push([
    { text: '🤖 Ganti Agen', callback_data: 'menu:agents' },
    { text: '🏠 Menu Utama', callback_data: 'menu:main' },
  ]);

  return { text: lines.join('\n'), keyboard };
}

function buildHelpText(): string {
  return [
    '📖 <b>Panduan ClipMedia Multi-Agent Bot</b>',
    '',
    '<b>Cara Chat Alami:</b>',
    '1. Pilih AI Agent melalui /agents atau tombol <b>🤖 AI Agents</b>.',
    '2. Setelah dipilih, kirim pesan biasa dalam Bahasa Indonesia atau Inggris (brief, link YouTube, instruksi lanjutan, atau lampiran).',
    '3. Anda dapat membalas (Reply) langsung pesan dari agen mana pun untuk melanjutkan percakapan dengan agen tersebut.',
    '4. Setiap agen menyimpan riwayat percakapan terpisah.',
    '',
    '<b>Perintah Cepat (Tanpa Token AI):</b>',
    '• /start atau /menu — Menu utama interaktif',
    '• /agents atau /switch — Pilih atau ganti AI Agent aktif',
    '• /status — Status koneksi & antrean semua agen',
    '• /queue — Lihat antrean tugas aktif',
    '• /schedule — Lihat jadwal publikasi',
    '• /media — Lihat media terbaru di Pustaka Media',
    '• /reset — Reset percakapan agen aktif saja',
  ].join('\n');
}

// ============================================================================
// 5. DEDUPLICATION & AUTHORIZATION
// ============================================================================

async function recordTelegramUpdateDedup(params: {
  workspaceId: string;
  updateId: number;
  chatId: string | null;
  userId: string | null;
  updateType: string;
}): Promise<boolean> {
  const ts = nowIso();

  // Authoritative multi-instance dedup in Supabase FIRST
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { error } = await admin.from('telegram_update_dedup').insert({
      workspace_id: params.workspaceId,
      update_id: params.updateId,
      chat_id: params.chatId,
      telegram_user_id: params.userId,
      update_type: params.updateType,
      processed_at: ts,
    });
    if (error) {
      if ((error as { code?: string }).code === '23505') {
        return false; // Duplicate update_id across instances
      }
      throw new Error(
        `Gagal mencatat deduplikasi Telegram update di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`
      );
    }

    await admin
      .from('telegram_router_configs')
      .update({ last_update_id: params.updateId, last_update_at: ts, updated_at: ts })
      .eq('workspace_id', params.workspaceId)
      .then(() => undefined, () => undefined);
  }

  let localInserted = true;
  runWithoutFk(() => {
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO telegram_update_dedup (
          workspace_id, update_id, chat_id, telegram_user_id, update_type, processed_at
        ) VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(params.workspaceId, params.updateId, params.chatId, params.userId, params.updateType, ts);
    if (!admin && Number(res.changes) === 0) {
      localInserted = false;
      return;
    }
    db.prepare(
      `UPDATE telegram_router_configs SET last_update_id = ?, last_update_at = ?, updated_at = ? WHERE workspace_id = ?`
    ).run(params.updateId, ts, ts, params.workspaceId);
  });

  return localInserted;
}

function isTelegramSenderAuthorized(params: {
  routerRow: TelegramRouterConfigRow;
  defaultNotificationChatId: string | null;
  chatId: string;
  userId: string;
}): boolean {
  const allowedChats = safeJsonArray(params.routerRow.allowed_chat_ids_json);
  const allowedUsers = safeJsonArray(params.routerRow.allowed_user_ids_json);

  // Fail-closed: if neither allowlist is configured, allow ONLY the workspace's configured notification chat_id
  if (allowedChats.length === 0 && allowedUsers.length === 0) {
    if (!params.defaultNotificationChatId) return false;
    return params.chatId === params.defaultNotificationChatId;
  }

  if (allowedChats.length > 0 && !allowedChats.includes(params.chatId)) {
    return false;
  }
  if (allowedUsers.length > 0 && !allowedUsers.includes(params.userId)) {
    return false;
  }
  return true;
}

function extractAttachmentsFromMessage(msg: NonNullable<TelegramUpdate['message']>): TaskAttachment[] {
  const list: TaskAttachment[] = [];
  if (msg.document) {
    list.push({
      type: 'document',
      file_id: msg.document.file_id,
      file_name: msg.document.file_name,
      mime_type: msg.document.mime_type,
      file_size: msg.document.file_size,
      caption: msg.caption,
    });
  }
  if (msg.video) {
    list.push({
      type: 'video',
      file_id: msg.video.file_id,
      file_name: msg.video.file_name,
      mime_type: msg.video.mime_type,
      file_size: msg.video.file_size,
      caption: msg.caption,
    });
  }
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    list.push({
      type: 'photo',
      file_id: largest.file_id,
      file_size: largest.file_size,
      caption: msg.caption,
    });
  }
  if (msg.audio) {
    list.push({
      type: 'audio',
      file_id: msg.audio.file_id,
      file_name: msg.audio.file_name,
      mime_type: msg.audio.mime_type,
      file_size: msg.audio.file_size,
    });
  }
  if (msg.voice) {
    list.push({
      type: 'voice',
      file_id: msg.voice.file_id,
      mime_type: msg.voice.mime_type,
      file_size: msg.voice.file_size,
    });
  }
  const text = msg.text || msg.caption || '';
  const urlMatches = text.match(/https?:\/\/[^\s]+/gi) || [];
  for (const url of urlMatches.slice(0, 5)) {
    list.push({ type: 'url', url });
  }
  return list;
}

const ACTION_PROMPTS: Record<string, { label: string; prompt: string }> = {
  chat: {
    label: 'Chat Alami',
    prompt: 'Mode chat aktif! Silakan ketik pesan, pertanyaan, atau instruksi Anda langsung.',
  },
  analyze_youtube: {
    label: 'Analisis YouTube',
    prompt: 'Kirimkan tautan (URL) video YouTube yang ingin dianalisis beserta fokus highlight yang Anda inginkan.',
  },
  create_clip: {
    label: 'Buat Klip',
    prompt: 'Kirimkan tautan YouTube atau instruksi klip (durasi, gaya subtitle, dan topik yang diinginkan).',
  },
  content_research: {
    label: 'Riset Konten',
    prompt: 'Tuliskan topik, niche, atau target audiens yang ingin Anda riset.',
  },
  create_story: {
    label: 'Buat Cerita',
    prompt: 'Tuliskan ide cerita, karakter, atau suasana yang ingin dikembangkan.',
  },
  create_storyboard: {
    label: 'Buat Storyboard',
    prompt: 'Tuliskan ringkasan cerita atau jumlah adegan untuk pembuatan storyboard.',
  },
  produce_3d: {
    label: 'Produksi Video 3D',
    prompt: 'Tuliskan brief produksi video 3D, storyboard terpilih, atau instruksi render yang diinginkan.',
  },
  publish_video: {
    label: 'Publikasi Video',
    prompt: 'Sebutkan video yang ingin dipublikasikan, caption/hashtag yang diinginkan, serta jadwal (sekarang atau waktu tertentu).',
  },
};

// ============================================================================
// 6. MAIN INCOMING WEBHOOK HANDLER
// ============================================================================

export interface DryRunSimulationDetails {
  dryRun: true;
  routerEnabled: boolean;
  webhookRegistered: boolean;
  authorized: boolean;
  updateType: 'message' | 'callback_query' | 'unsupported';
  action: string;
  resolvedAgentId: string | null;
  resolvedAgentName: string | null;
  resolutionSource:
    | 'override'
    | 'reply_to_message'
    | 'legacy_command'
    | 'chat_state_active_agent'
    | 'workspace_default_agent'
    | 'callback_target'
    | 'deterministic_command'
    | 'none';
  taskType: string | null;
  hasActiveSession: boolean;
  wouldCreateTask: boolean;
  wouldResumeWaitingTask: boolean;
  wouldMutateState: false;
  wouldSendTelegram: false;
  chatId: string | null;
  userId: string | null;
  previewText: string;
  reason?: string;
}

export interface WebhookHandleResult {
  httpStatus: number;
  ok: boolean;
  handled: boolean;
  ignored?: boolean;
  deduplicated?: boolean;
  unauthorized?: boolean;
  dryRun?: boolean;
  dryRunResult?: DryRunSimulationDetails;
  reason?: string;
  taskId?: string;
  agentId?: string;
  sessionId?: string;
  action?: string;
}

async function simulateTelegramUpdateDryRun(params: {
  workspaceId: string;
  routerRow: TelegramRouterConfigRow | null;
  defaultNotificationChatId: string | null;
  update: TelegramUpdate;
  chatId: string;
  userId: string;
  overrideAgentId?: string | null;
}): Promise<WebhookHandleResult> {
  const { workspaceId, routerRow, defaultNotificationChatId, update, chatId, userId, overrideAgentId } = params;
  const routerEnabled = Boolean(routerRow?.is_enabled);
  const webhookRegistered = Boolean(routerRow?.webhook_registered);
  const cb = update.callback_query;
  const msg = update.message;
  const updateType: 'message' | 'callback_query' | 'unsupported' = cb
    ? 'callback_query'
    : msg
      ? 'message'
      : 'unsupported';

  const authorized = routerRow
    ? isTelegramSenderAuthorized({
        routerRow,
        defaultNotificationChatId,
        chatId,
        userId,
      })
    : Boolean(defaultNotificationChatId && chatId === defaultNotificationChatId);

  if (!authorized) {
    return {
      httpStatus: 200,
      ok: true,
      handled: false,
      dryRun: true,
      unauthorized: true,
      reason: 'telegram_user_or_chat_not_allowed',
      dryRunResult: {
        dryRun: true,
        routerEnabled,
        webhookRegistered,
        authorized: false,
        updateType,
        action: 'blocked_unauthorized',
        resolvedAgentId: null,
        resolvedAgentName: null,
        resolutionSource: 'none',
        taskType: null,
        hasActiveSession: false,
        wouldCreateTask: false,
        wouldResumeWaitingTask: false,
        wouldMutateState: false,
        wouldSendTelegram: false,
        chatId,
        userId,
        previewText: 'Pengirim Telegram tidak termasuk dalam daftar allowlist (chat_id / user_id).',
        reason: 'telegram_user_or_chat_not_allowed',
      },
    };
  }

  const state = getChatState(workspaceId, chatId, userId);

  if (cb) {
    const data = String(cb.data || '');
    let targetAgent: AiAgentRecord | null = null;
    if (data.startsWith('agent:')) {
      const targetId = data.split(':')[2] || '';
      targetAgent = targetId ? getWorkspaceAgent(workspaceId, targetId) : null;
    } else if (state?.active_agent_id) {
      targetAgent = getWorkspaceAgent(workspaceId, state.active_agent_id);
    }

    return {
      httpStatus: 200,
      ok: true,
      handled: true,
      dryRun: true,
      action: `dry_run:callback:${data || 'unknown'}`,
      agentId: targetAgent?.id,
      dryRunResult: {
        dryRun: true,
        routerEnabled,
        webhookRegistered,
        authorized: true,
        updateType: 'callback_query',
        action: data || 'unknown_callback',
        resolvedAgentId: targetAgent?.id ?? null,
        resolvedAgentName: targetAgent?.name ?? null,
        resolutionSource: data.startsWith('agent:') ? 'callback_target' : 'deterministic_command',
        taskType: null,
        hasActiveSession: Boolean(state?.active_session_id),
        wouldCreateTask: false,
        wouldResumeWaitingTask: false,
        wouldMutateState: false,
        wouldSendTelegram: false,
        chatId,
        userId,
        previewText: `Callback "${data}" akan diproses secara deterministik tanpa token AI.`,
      },
    };
  }

  if (msg) {
    const rawText = (msg.text || msg.caption || '').trim();
    const attachments = extractAttachmentsFromMessage(msg);
    if (!rawText && attachments.length === 0) {
      return {
        httpStatus: 200,
        ok: true,
        handled: false,
        ignored: true,
        dryRun: true,
        reason: 'empty_message',
        dryRunResult: {
          dryRun: true,
          routerEnabled,
          webhookRegistered,
          authorized: true,
          updateType: 'message',
          action: 'ignored_empty_message',
          resolvedAgentId: null,
          resolvedAgentName: null,
          resolutionSource: 'none',
          taskType: null,
          hasActiveSession: Boolean(state?.active_session_id),
          wouldCreateTask: false,
          wouldResumeWaitingTask: false,
          wouldMutateState: false,
          wouldSendTelegram: false,
          chatId,
          userId,
          previewText: 'Pesan kosong tanpa teks atau lampiran akan diabaikan.',
          reason: 'empty_message',
        },
      };
    }

    if (rawText.startsWith('/')) {
      const [cmdToken, ...restArgs] = rawText.split(/\s+/);
      const cmd = cmdToken.toLowerCase().split('@')[0];
      const deterministicCmds = ['/start', '/menu', '/agents', '/switch', '/status', '/queue', '/schedule', '/media', '/reset', '/help'];
      if (deterministicCmds.includes(cmd)) {
        let matched: AiAgentRecord | null = null;
        if ((cmd === '/agents' || cmd === '/switch') && restArgs.length > 0) {
          const query = restArgs.join(' ').trim().toLowerCase();
          matched =
            getActiveWorkspaceAgents(workspaceId).find(
              (a) =>
                a.slug.toLowerCase() === query ||
                a.name.toLowerCase() === query ||
                a.name.toLowerCase().includes(query) ||
                a.slug.toLowerCase().includes(query)
            ) || null;
        }
        return {
          httpStatus: 200,
          ok: true,
          handled: true,
          dryRun: true,
          action: `dry_run:${cmd}`,
          agentId: matched?.id,
          dryRunResult: {
            dryRun: true,
            routerEnabled,
            webhookRegistered,
            authorized: true,
            updateType: 'message',
            action: cmd,
            resolvedAgentId: matched?.id ?? null,
            resolvedAgentName: matched?.name ?? null,
            resolutionSource: 'deterministic_command',
            taskType: null,
            hasActiveSession: Boolean(state?.active_session_id),
            wouldCreateTask: false,
            wouldResumeWaitingTask: false,
            wouldMutateState: false,
            wouldSendTelegram: false,
            chatId,
            userId,
            previewText: matched
              ? `Perintah ${cmd} akan beralih ke agen ${matched.name} (tanpa token AI).`
              : `Perintah deterministik ${cmd} akan merender menu ClipMedia tanpa membuat tugas agen.`,
          },
        };
      }
    }

    // Natural language resolution (identical priority order to live router, completely read-only)
    let targetAgent: AiAgentRecord | null = null;
    let resolutionSource: DryRunSimulationDetails['resolutionSource'] = 'none';

    if (overrideAgentId) {
      const candidate = getWorkspaceAgent(workspaceId, overrideAgentId);
      if (candidate && candidate.is_enabled && !candidate.archived_at) {
        targetAgent = candidate;
        resolutionSource = 'override';
      }
    }

    if (!targetAgent && msg.reply_to_message?.message_id) {
      const replied = await resolveAgentFromReplyMessage(
        workspaceId,
        chatId,
        msg.reply_to_message.message_id
      );
      if (replied) {
        const candidate = getWorkspaceAgent(workspaceId, replied.agentId);
        if (candidate && candidate.is_enabled && !candidate.archived_at) {
          targetAgent = candidate;
          resolutionSource = 'reply_to_message';
        }
      }
    }

    if (!targetAgent && rawText.startsWith('/')) {
      const cmd = rawText.split(/\s+/)[0].toLowerCase().split('@')[0];
      const agents = getActiveWorkspaceAgents(workspaceId);
      if (['/clip', '/klip', '/analyze', '/youtube'].includes(cmd)) {
        targetAgent = agents.find((a) => getAgentMenuPreset(a) === 'clipping') || null;
        if (targetAgent) resolutionSource = 'legacy_command';
      } else if (['/3d', '/story', '/storyboard', '/studio'].includes(cmd)) {
        targetAgent = agents.find((a) => getAgentMenuPreset(a) === 'studio_3d') || null;
        if (targetAgent) resolutionSource = 'legacy_command';
      }
    }

    const currentActiveAgent = state?.active_agent_id
      ? getWorkspaceAgent(workspaceId, state.active_agent_id)
      : null;

    if (!targetAgent && currentActiveAgent && currentActiveAgent.is_enabled && !currentActiveAgent.archived_at) {
      targetAgent = currentActiveAgent;
      resolutionSource = 'chat_state_active_agent';
    }

    if (!targetAgent && routerRow?.default_agent_id) {
      const def = getWorkspaceAgent(workspaceId, routerRow.default_agent_id);
      if (def && def.is_enabled && !def.archived_at) {
        targetAgent = def;
        resolutionSource = 'workspace_default_agent';
      }
    }

    if (!targetAgent) {
      return {
        httpStatus: 200,
        ok: true,
        handled: true,
        dryRun: true,
        action: 'dry_run:prompt_agent_selection',
        dryRunResult: {
          dryRun: true,
          routerEnabled,
          webhookRegistered,
          authorized: true,
          updateType: 'message',
          action: 'prompt_agent_selection',
          resolvedAgentId: null,
          resolvedAgentName: null,
          resolutionSource: 'none',
          taskType: null,
          hasActiveSession: false,
          wouldCreateTask: false,
          wouldResumeWaitingTask: false,
          wouldMutateState: false,
          wouldSendTelegram: false,
          chatId,
          userId,
          previewText:
            'Belum ada agen aktif atau agen default; router akan menampilkan tombol pemilih AI Agent kepada pengguna.',
        },
      };
    }

    const existingSession = db
      .prepare(
        `SELECT id FROM telegram_conversation_sessions
         WHERE workspace_id = ? AND telegram_chat_id = ? AND telegram_user_id = ? AND agent_id = ? AND status = 'active'
         LIMIT 1`
      )
      .get(workspaceId, chatId, userId, targetAgent.id) as { id: string } | undefined;

    const waitingTask = existingSession
      ? (db
          .prepare(
            `SELECT id FROM agent_tasks
             WHERE workspace_id = ? AND session_id = ? AND agent_id = ? AND status = 'waiting_for_input'
             LIMIT 1`
          )
          .get(workspaceId, existingSession.id, targetAgent.id) as { id: string } | undefined)
      : undefined;

    const taskType =
      state?.pending_action ||
      (rawText.includes('youtu.be') || rawText.includes('youtube.com') ? 'analyze_youtube' : 'chat');

    return {
      httpStatus: 200,
      ok: true,
      handled: true,
      dryRun: true,
      action: waitingTask ? 'dry_run:task_resumed' : 'dry_run:task_enqueued',
      agentId: targetAgent.id,
      sessionId: existingSession?.id,
      dryRunResult: {
        dryRun: true,
        routerEnabled,
        webhookRegistered,
        authorized: true,
        updateType: 'message',
        action: waitingTask ? 'task_resumed' : 'task_enqueued',
        resolvedAgentId: targetAgent.id,
        resolvedAgentName: targetAgent.name,
        resolutionSource,
        taskType,
        hasActiveSession: Boolean(existingSession),
        wouldCreateTask: !waitingTask,
        wouldResumeWaitingTask: Boolean(waitingTask),
        wouldMutateState: false,
        wouldSendTelegram: false,
        chatId,
        userId,
        previewText: waitingTask
          ? `Pesan akan melanjutkan tugas yang menunggu input pada agen ${targetAgent.name} (Dry Run: tidak ada perubahan database maupun pesan Telegram).`
          : `Pesan akan diarahkan ke ${targetAgent.name} sebagai tugas "${taskType}" (Dry Run: tidak ada tugas dibuat, sesi tidak diubah, dan tidak ada pesan Telegram dikirim).`,
      },
    };
  }

  return {
    httpStatus: 200,
    ok: true,
    handled: false,
    ignored: true,
    dryRun: true,
    reason: 'empty_update',
  };
}

export async function handleIncomingTelegramWebhookUpdate(params: {
  workspaceId: string;
  secretTokenHeader: string | undefined;
  update: TelegramUpdate;
  skipSecretCheck?: boolean; // ONLY for authenticated Super Admin local simulation endpoint
  dryRun?: boolean; // ONLY honored when skipSecretCheck === true
  allowWhenDisabled?: boolean; // ONLY honored when skipSecretCheck === true
  overrideAgentId?: string | null; // ONLY honored when dryRun && skipSecretCheck === true
}): Promise<WebhookHandleResult> {
  const isDryRun = Boolean(params.dryRun && params.skipSecretCheck);
  const allowWhenDisabled = Boolean(params.allowWhenDisabled && params.skipSecretCheck);

  const update = params.update;
  if (!update || typeof update.update_id !== 'number') {
    return { httpStatus: 400, ok: false, handled: false, reason: 'invalid_update_payload' };
  }

  const cb = update.callback_query;
  const msg = update.message;
  const chatId = cb?.message?.chat?.id !== undefined
    ? String(cb.message.chat.id)
    : msg?.chat?.id !== undefined
      ? String(msg.chat.id)
      : null;
  const userId = cb?.from?.id !== undefined
    ? String(cb.from.id)
    : msg?.from?.id !== undefined
      ? String(msg.from.id)
      : null;

  // 0. Fast payload-only rejections BEFORE touching Supabase
  if (!chatId || !userId) {
    return {
      httpStatus: 200,
      ok: true,
      handled: false,
      ignored: true,
      dryRun: isDryRun || undefined,
      reason: 'unsupported_update_type',
    };
  }

  if (msg?.from?.is_bot) {
    return {
      httpStatus: 200,
      ok: true,
      handled: false,
      ignored: true,
      dryRun: isDryRun || undefined,
      reason: 'bot_message_ignored',
    };
  }

  // 1. Lightweight cached router/baseline check BEFORE running full 11-query context hydration
  try {
    await Promise.all([
      refreshTelegramRouterFromSupabase(params.workspaceId),
      ensureWorkspaceBaselineHydrated(params.workspaceId),
    ]);
  } catch (err) {
    return {
      httpStatus: 503,
      ok: false,
      handled: false,
      reason: err instanceof Error ? err.message : 'supabase_hydration_failed',
    };
  }

  const routerRow = getTelegramRouterConfigRow(params.workspaceId);

  // 2. Inactive router mode check (default state before controlled migration)
  if ((!routerRow || !routerRow.is_enabled) && !(isDryRun && allowWhenDisabled)) {
    return {
      httpStatus: 200,
      ok: true,
      handled: false,
      ignored: true,
      dryRun: isDryRun || undefined,
      reason: 'router_disabled',
    };
  }

  // 3. Timing-safe webhook secret verification (before hydrating accounts/groups/messages)
  if (!params.skipSecretCheck) {
    if (!routerRow?.webhook_secret_hash || !params.secretTokenHeader) {
      return {
        httpStatus: 401,
        ok: false,
        handled: false,
        unauthorized: true,
        reason: 'invalid_webhook_secret',
      };
    }
    const incomingHash = hashSecret(params.secretTokenHeader);
    const a = Buffer.from(incomingHash, 'utf8');
    const b = Buffer.from(routerRow.webhook_secret_hash, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return {
        httpStatus: 401,
        ok: false,
        handled: false,
        unauthorized: true,
        reason: 'invalid_webhook_secret',
      };
    }
  }

  // 4. Full targeted context hydration ONLY for authorized, actionable updates
  try {
    await ensureTelegramRouterContextHydrated(params.workspaceId, {
      chatId,
      userId,
      includeAccounts: true,
    });
  } catch (err) {
    return {
      httpStatus: 503,
      ok: false,
      handled: false,
      reason: err instanceof Error ? err.message : 'supabase_hydration_failed',
    };
  }

  const botInfo = getWorkspaceTelegramBotToken(params.workspaceId);

  // Dry-run path: zero DB mutations, zero dedup records, zero Telegram Bot API calls
  if (isDryRun) {
    return simulateTelegramUpdateDryRun({
      workspaceId: params.workspaceId,
      routerRow,
      defaultNotificationChatId: botInfo.chatId,
      update,
      chatId,
      userId,
      overrideAgentId: params.overrideAgentId ?? null,
    });
  }

  // 3. Enforce Telegram user & chat allowlists
  if (
    !routerRow ||
    !isTelegramSenderAuthorized({
      routerRow,
      defaultNotificationChatId: botInfo.chatId,
      chatId,
      userId,
    })
  ) {
    if (cb?.id) {
      await answerRouterCallbackQuery({
        workspaceId: params.workspaceId,
        callbackQueryId: cb.id,
        text: 'Akses ditolak: akun Telegram ini tidak terdaftar.',
        showAlert: true,
      });
    }
    return {
      httpStatus: 403,
      ok: false,
      handled: false,
      unauthorized: true,
      reason: 'telegram_user_or_chat_not_allowed',
    };
  }

  // 4. Deduplicate update_id authoritatively in Supabase (return 503 if Supabase dedup write fails so Telegram retries)
  let isNewUpdate = false;
  try {
    isNewUpdate = await recordTelegramUpdateDedup({
      workspaceId: params.workspaceId,
      updateId: update.update_id,
      chatId,
      userId,
      updateType: cb ? 'callback_query' : 'message',
    });
  } catch (err) {
    return {
      httpStatus: 503,
      ok: false,
      handled: false,
      reason: err instanceof Error ? err.message : 'dedup_persistence_failed',
    };
  }

  if (!isNewUpdate) {
    return {
      httpStatus: 200,
      ok: true,
      handled: false,
      deduplicated: true,
      reason: 'duplicate_update_id',
    };
  }

  // 5 & 6. Process update; if persistent DB write fails, rollback update_id dedup and return 503
  // so Telegram retries automatically without silently losing the user's message!
  try {
    if (cb) {
      return await handleCallbackQuery({
        workspaceId: params.workspaceId,
        chatId,
        userId,
        callbackQueryId: cb.id,
        messageId: cb.message?.message_id ?? null,
        data: String(cb.data || ''),
      });
    }

    if (msg) {
      return await handleIncomingMessage({
        workspaceId: params.workspaceId,
        routerRow,
        chatId,
        userId,
        message: msg,
      });
    }
  } catch (err) {
    // Rollback dedup entry so Telegram retry is NOT dropped as duplicate
    db.prepare(`DELETE FROM telegram_update_dedup WHERE workspace_id = ? AND update_id = ?`).run(
      params.workspaceId,
      update.update_id
    );
    const admin = createSupabaseAdminClient();
    if (admin) {
      await admin
        .from('telegram_update_dedup')
        .delete()
        .eq('workspace_id', params.workspaceId)
        .eq('update_id', update.update_id)
        .then(() => undefined, () => undefined);
    }
    return {
      httpStatus: 503,
      ok: false,
      handled: false,
      reason: err instanceof Error ? err.message : 'persistence_failed_retry_later',
    };
  }

  return { httpStatus: 200, ok: true, handled: false, ignored: true, reason: 'empty_update' };
}

async function handleCallbackQuery(params: {
  workspaceId: string;
  chatId: string;
  userId: string;
  callbackQueryId: string;
  messageId: number | null;
  data: string;
}): Promise<WebhookHandleResult> {
  const { workspaceId, chatId, userId, callbackQueryId, messageId, data } = params;
  const state = getChatState(workspaceId, chatId, userId);
  const activeAgent = state?.active_agent_id
    ? getWorkspaceAgent(workspaceId, state.active_agent_id)
    : null;

  const renderView = async (view: { text: string; keyboard: InlineButton[][] }) => {
    if (messageId) {
      const edited = await editRouterTelegramMessage({
        workspaceId,
        chatId,
        messageId,
        text: view.text,
        inlineKeyboard: view.keyboard,
      });
      if (edited.ok) return;
    }
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: view.text,
      inlineKeyboard: view.keyboard,
    });
  };

  if (data === 'menu:main') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await upsertChatState({ workspaceId, chatId, userId, pendingAction: null, pendingPayload: null, pendingExpiresAt: null });
    await renderView(buildMainMenuView(workspaceId, activeAgent));
    return { httpStatus: 200, ok: true, handled: true, action: 'menu:main' };
  }

  // Phase 4 Interactive Content Cards & Control Center Callbacks
  if (
    data === 'menu:pipeline' ||
    data === 'menu:batches' ||
    data === 'menu:calendar' ||
    data === 'menu:monitor' ||
    data.startsWith('card:') ||
    data.startsWith('batch:') ||
    data.startsWith('mon:')
  ) {
    const phase4Cb = await handlePhase4TelegramCallback({
      workspaceId,
      chatId,
      userId,
      callbackQueryId,
      messageId,
      data,
      activeAgent,
    });
    if (phase4Cb.handled) {
      return {
        httpStatus: 200,
        ok: phase4Cb.ok,
        handled: true,
        action: phase4Cb.action || data,
        reason: phase4Cb.reason,
      };
    }
  }

  if (data === 'menu:agents') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await renderView(buildAgentPickerView(workspaceId, activeAgent?.id ?? null));
    return { httpStatus: 200, ok: true, handled: true, action: 'menu:agents' };
  }

  if (data === 'menu:status') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: 'Memuat status agen...' });
    await refreshAgentTasksFromSupabase(workspaceId).catch(() => undefined);
    await renderView(buildAllAgentsStatusView(workspaceId));
    return { httpStatus: 200, ok: true, handled: true, action: 'menu:status' };
  }

  if (data === 'menu:queue') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await refreshAgentTasksFromSupabase(workspaceId).catch(() => undefined);
    await renderView(buildQueueView(workspaceId));
    return { httpStatus: 200, ok: true, handled: true, action: 'menu:queue' };
  }

  if (data === 'menu:schedule') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
    await renderView(buildScheduleView(workspaceId));
    return { httpStatus: 200, ok: true, handled: true, action: 'menu:schedule' };
  }

  if (data === 'menu:media') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await refreshMediaAssetsFromSupabase(workspaceId).catch(() => undefined);
    await renderView(buildMediaLibraryView(workspaceId));
    return { httpStatus: 200, ok: true, handled: true, action: 'menu:media' };
  }

  if (data === 'menu:settings') {
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await renderView(buildSettingsView(workspaceId, activeAgent));
    return { httpStatus: 200, ok: true, handled: true, action: 'menu:settings' };
  }

  if (data.startsWith('agent:select:') || data.startsWith('agent:menu:')) {
    const targetAgentId = data.split(':')[2] || '';
    const targetAgent = getWorkspaceAgent(workspaceId, targetAgentId);
    if (!targetAgent || !targetAgent.is_enabled || targetAgent.archived_at) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Agen tidak aktif atau tidak ditemukan.',
        showAlert: true,
      });
      return { httpStatus: 200, ok: true, handled: true, action: 'agent_not_found' };
    }

    const session = await getOrCreateConversationSession({
      workspaceId,
      chatId,
      userId,
      agentId: targetAgent.id,
    });
    await upsertChatState({
      workspaceId,
      chatId,
      userId,
      activeAgentId: targetAgent.id,
      activeSessionId: session.id,
      pendingAction: null,
      lastMenuMessageId: messageId,
    });

    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: `Agen aktif: ${targetAgent.name}`,
    });
    await renderView(buildAgentSubmenuView(workspaceId, targetAgent));
    return {
      httpStatus: 200,
      ok: true,
      handled: true,
      action: 'agent:select',
      agentId: targetAgent.id,
      sessionId: session.id,
    };
  }

  if (data.startsWith('agent:queue:')) {
    const targetAgentId = data.split(':')[2] || '';
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId });
    await refreshAgentTasksFromSupabase(workspaceId).catch(() => undefined);
    await renderView(buildQueueView(workspaceId, targetAgentId));
    return { httpStatus: 200, ok: true, handled: true, action: 'agent:queue', agentId: targetAgentId };
  }

  if (data.startsWith('agent:action:')) {
    const parts = data.split(':');
    const targetAgentId = parts[2] || '';
    const actionKey = parts[3] || 'chat';
    const targetAgent = getWorkspaceAgent(workspaceId, targetAgentId);
    if (!targetAgent || !targetAgent.is_enabled) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Agen tidak aktif.',
        showAlert: true,
      });
      return { httpStatus: 200, ok: true, handled: true, action: 'agent_not_found' };
    }

    const session = await getOrCreateConversationSession({
      workspaceId,
      chatId,
      userId,
      agentId: targetAgent.id,
    });
    await upsertChatState({
      workspaceId,
      chatId,
      userId,
      activeAgentId: targetAgent.id,
      activeSessionId: session.id,
      pendingAction: actionKey,
    });

    const info = ACTION_PROMPTS[actionKey] || ACTION_PROMPTS.chat;
    await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: info.label });
    await renderView({
      text: `${formatAgentBrandHeader(targetAgent)}\n\n📌 <b>${escapeHtml(info.label)}</b>\n${escapeHtml(info.prompt)}`,
      keyboard: [
        [
          { text: `⬅️ Menu ${targetAgent.name}`, callback_data: `agent:menu:${targetAgent.id}` },
          { text: '🏠 Menu Utama', callback_data: 'menu:main' },
        ],
      ],
    });
    return {
      httpStatus: 200,
      ok: true,
      handled: true,
      action: `agent:action:${actionKey}`,
      agentId: targetAgent.id,
      sessionId: session.id,
    };
  }

  if (data.startsWith('agent:reset:')) {
    const targetAgentId = data.split(':')[2] || '';
    const targetAgent = getWorkspaceAgent(workspaceId, targetAgentId);
    if (!targetAgent) {
      await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: 'Agen tidak ditemukan.' });
      return { httpStatus: 200, ok: true, handled: true, action: 'agent_not_found' };
    }
    const { newSession } = await resetConversationSession({
      workspaceId,
      chatId,
      userId,
      agentId: targetAgent.id,
    });
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: `Percakapan ${targetAgent.name} berhasil direset.`,
    });
    await renderView({
      text: `${formatAgentBrandHeader(targetAgent)}\n\n🔄 Riwayat percakapan untuk agen ini telah direset. Sesi agen lain tetap aman dan tidak berubah.`,
      keyboard: [
        [
          { text: `📌 Menu ${targetAgent.name}`, callback_data: `agent:menu:${targetAgent.id}` },
          { text: '🏠 Menu Utama', callback_data: 'menu:main' },
        ],
      ],
    });
    return {
      httpStatus: 200,
      ok: true,
      handled: true,
      action: 'agent:reset',
      agentId: targetAgent.id,
      sessionId: newSession?.id,
    };
  }

  if (data.startsWith('task:cancel:')) {
    const taskId = data.split(':')[2] || '';
    const res = await cancelAgentTask({
      workspaceId,
      taskId,
      reason: `Dibatalkan pengguna Telegram (${userId})`,
    });
    await answerRouterCallbackQuery({
      workspaceId,
      callbackQueryId,
      text: res.ok ? 'Tugas dibatalkan.' : res.error,
      showAlert: !res.ok,
    });
    if (res.ok && messageId) {
      await editRouterTelegramMessage({
        workspaceId,
        chatId,
        messageId,
        text: `🛑 Tugas <b>#${taskId.slice(0, 8)}</b> telah dibatalkan.`,
        inlineKeyboard: [[{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]],
      });
    }
    return { httpStatus: 200, ok: true, handled: true, action: 'task:cancel', taskId };
  }

  if (data.startsWith('approval:approve:') || data.startsWith('approval:reject:')) {
    const parts = data.split(':');
    const decision = parts[1] === 'approve' ? 'approve' : 'reject';
    const approvalId = parts[2] || '';

    const result = await decideTelegramPublishingApproval({
      workspaceId,
      approvalId,
      decision,
      telegramChatId: chatId,
      telegramUserId: userId,
    });

    if (!result.ok) {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: result.error,
        showAlert: true,
      });
      return {
        httpStatus: 200,
        ok: false,
        handled: true,
        action: `approval:${decision}:failed`,
        reason: result.code,
      };
    }

    if (result.status === 'approved') {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Publikasi disetujui & masuk antrean!',
      });
      const summaryText = [
        `✅ <b>Publikasi Disetujui</b>`,
        `Post ID: <code>${result.postId}</code>`,
        `Jumlah akun: <b>${result.jobCount ?? 0}</b>`,
        ...(result.accountNames || []).map((n) => `• ${escapeHtml(n)}`),
      ].join('\n');
      if (messageId) {
        await editRouterTelegramMessage({
          workspaceId,
          chatId,
          messageId,
          text: summaryText,
          inlineKeyboard: [[{ text: '📅 Lihat Jadwal', callback_data: 'menu:schedule' }]],
        });
      }
    } else {
      await answerRouterCallbackQuery({
        workspaceId,
        callbackQueryId,
        text: 'Publikasi ditolak.',
      });
      if (messageId) {
        await editRouterTelegramMessage({
          workspaceId,
          chatId,
          messageId,
          text: `❌ <b>Publikasi Ditolak</b>\nPermintaan publikasi tidak dijalankan.`,
          inlineKeyboard: [[{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]],
        });
      }
    }

    return {
      httpStatus: 200,
      ok: true,
      handled: true,
      action: `approval:${result.status}`,
    };
  }

  await answerRouterCallbackQuery({ workspaceId, callbackQueryId, text: 'Aksi tidak dikenali.' });
  return { httpStatus: 200, ok: true, handled: false, reason: 'unknown_callback' };
}

async function handleIncomingMessage(params: {
  workspaceId: string;
  routerRow: TelegramRouterConfigRow;
  chatId: string;
  userId: string;
  message: NonNullable<TelegramUpdate['message']>;
}): Promise<WebhookHandleResult> {
  const { workspaceId, routerRow, chatId, userId, message } = params;
  const rawText = (message.text || message.caption || '').trim();
  const attachments = extractAttachmentsFromMessage(message);

  if (!rawText && attachments.length === 0) {
    return { httpStatus: 200, ok: true, handled: false, ignored: true, reason: 'empty_message' };
  }

  const state = getChatState(workspaceId, chatId, userId);
  const currentActiveAgent = state?.active_agent_id
    ? getWorkspaceAgent(workspaceId, state.active_agent_id)
    : null;

  // Phase 4 persistent multi-step text input handler (auto-expires after 15 min, never hijacks normal chat)
  if (state?.pending_action && state.pending_action.startsWith('card:')) {
    const phase4Text = await handlePhase4PendingTextInput({
      workspaceId,
      chatId,
      userId,
      rawText,
      state,
    });
    if (phase4Text.handled) {
      return {
        httpStatus: 200,
        ok: phase4Text.ok,
        handled: true,
        action: phase4Text.action || 'phase4_pending_input',
      };
    }
  }

  // Deterministic commands (ZERO AI tokens spent!)
  if (rawText.startsWith('/')) {
    const [cmdToken, ...restArgs] = rawText.split(/\s+/);
    const cmd = cmdToken.toLowerCase().split('@')[0];
    const argText = restArgs.join(' ').trim();

    if (cmd === '/start' || cmd === '/menu') {
      await upsertChatState({ workspaceId, chatId, userId, pendingAction: null });
      const view = buildMainMenuView(workspaceId, currentActiveAgent);
      const sent = await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: view.text,
        inlineKeyboard: view.keyboard,
      });
      if (sent.messageId) {
        await upsertChatState({ workspaceId, chatId, userId, lastMenuMessageId: sent.messageId });
      }
      return { httpStatus: 200, ok: true, handled: true, action: cmd };
    }

    if (cmd === '/agents' || cmd === '/switch') {
      if (argText) {
        const agents = getActiveWorkspaceAgents(workspaceId);
        const query = argText.toLowerCase();
        const matched = agents.find(
          (a) =>
            a.slug.toLowerCase() === query ||
            a.name.toLowerCase() === query ||
            a.name.toLowerCase().includes(query) ||
            a.slug.toLowerCase().includes(query)
        );
        if (matched) {
          const session = await getOrCreateConversationSession({
            workspaceId,
            chatId,
            userId,
            agentId: matched.id,
          });
          await upsertChatState({
            workspaceId,
            chatId,
            userId,
            activeAgentId: matched.id,
            activeSessionId: session.id,
            pendingAction: null,
          });
          const view = buildAgentSubmenuView(workspaceId, matched);
          await sendRouterTelegramMessage({
            workspaceId,
            chatId,
            text: view.text,
            inlineKeyboard: view.keyboard,
          });
          return {
            httpStatus: 200,
            ok: true,
            handled: true,
            action: '/switch',
            agentId: matched.id,
            sessionId: session.id,
          };
        }
      }
      const view = buildAgentPickerView(workspaceId, currentActiveAgent?.id ?? null);
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: view.text,
        inlineKeyboard: view.keyboard,
      });
      return { httpStatus: 200, ok: true, handled: true, action: cmd };
    }

    if (cmd === '/status') {
      await refreshAgentTasksFromSupabase(workspaceId).catch(() => undefined);
      const view = buildAllAgentsStatusView(workspaceId);
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: view.text,
        inlineKeyboard: view.keyboard,
      });
      return { httpStatus: 200, ok: true, handled: true, action: '/status' };
    }

    if (cmd === '/queue') {
      await refreshAgentTasksFromSupabase(workspaceId).catch(() => undefined);
      const view = buildQueueView(workspaceId);
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: view.text,
        inlineKeyboard: view.keyboard,
      });
      return { httpStatus: 200, ok: true, handled: true, action: '/queue' };
    }

    if (cmd === '/schedule') {
      await refreshPublishJobsFromSupabase(workspaceId).catch(() => undefined);
      const view = buildScheduleView(workspaceId);
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: view.text,
        inlineKeyboard: view.keyboard,
      });
      return { httpStatus: 200, ok: true, handled: true, action: '/schedule' };
    }

    if (cmd === '/media') {
      await refreshMediaAssetsFromSupabase(workspaceId).catch(() => undefined);
      const view = buildMediaLibraryView(workspaceId);
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: view.text,
        inlineKeyboard: view.keyboard,
      });
      return { httpStatus: 200, ok: true, handled: true, action: '/media' };
    }

    if (cmd === '/reset') {
      if (!currentActiveAgent) {
        const view = buildAgentPickerView(workspaceId, null);
        await sendRouterTelegramMessage({
          workspaceId,
          chatId,
          text: 'Pilih agen terlebih dahulu sebelum mereset percakapan:\n\n' + view.text,
          inlineKeyboard: view.keyboard,
        });
        return { httpStatus: 200, ok: true, handled: true, action: '/reset:no_agent' };
      }
      const { newSession } = await resetConversationSession({
        workspaceId,
        chatId,
        userId,
        agentId: currentActiveAgent.id,
      });
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: `${formatAgentBrandHeader(currentActiveAgent)}\n\n🔄 Percakapan agen ini telah direset. Sesi agen lain tetap terjaga.`,
        inlineKeyboard: [[{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]],
      });
      return {
        httpStatus: 200,
        ok: true,
        handled: true,
        action: '/reset',
        agentId: currentActiveAgent.id,
        sessionId: newSession?.id,
      };
    }

    if (cmd === '/help') {
      await sendRouterTelegramMessage({
        workspaceId,
        chatId,
        text: buildHelpText(),
        inlineKeyboard: [[{ text: '🏠 Menu Utama', callback_data: 'menu:main' }]],
      });
      return { httpStatus: 200, ok: true, handled: true, action: '/help' };
    }

    // Legacy Muse commands fall through to natural language / agent task routing below!
  }

  // NATURAL LANGUAGE ROUTING:
  // Priority 1: Reply to a specific agent message resolves to that EXACT original agent
  let targetAgent: AiAgentRecord | null = null;
  if (message.reply_to_message?.message_id) {
    const replied = await resolveAgentFromReplyMessage(
      workspaceId,
      chatId,
      message.reply_to_message.message_id
    );
    if (replied) {
      const candidate = getWorkspaceAgent(workspaceId, replied.agentId);
      if (candidate && candidate.is_enabled && !candidate.archived_at) {
        targetAgent = candidate;
      }
    }
  }

  // Priority 2: Legacy command hint (e.g., /clip -> clipping preset, /3d or /storyboard -> 3D studio preset)
  if (!targetAgent && rawText.startsWith('/')) {
    const cmd = rawText.split(/\s+/)[0].toLowerCase().split('@')[0];
    const agents = getActiveWorkspaceAgents(workspaceId);
    if (['/clip', '/klip', '/analyze', '/youtube'].includes(cmd)) {
      targetAgent = agents.find((a) => getAgentMenuPreset(a) === 'clipping') || null;
    } else if (['/3d', '/story', '/storyboard', '/studio'].includes(cmd)) {
      targetAgent = agents.find((a) => getAgentMenuPreset(a) === 'studio_3d') || null;
    }
  }

  // Priority 3: Active selected agent in telegram_chat_states
  if (!targetAgent && currentActiveAgent && currentActiveAgent.is_enabled && !currentActiveAgent.archived_at) {
    targetAgent = currentActiveAgent;
  }

  // Priority 4: Workspace default agent
  if (!targetAgent && routerRow.default_agent_id) {
    const def = getWorkspaceAgent(workspaceId, routerRow.default_agent_id);
    if (def && def.is_enabled && !def.archived_at) {
      targetAgent = def;
    }
  }

  // If still no agent selected, prompt the user once with Dynamic Agent Picker
  if (!targetAgent) {
    const view = buildAgentPickerView(workspaceId, null);
    await sendRouterTelegramMessage({
      workspaceId,
      chatId,
      text: '👋 Pilih AI Agent yang ingin Anda ajak bicara terlebih dahulu:\n\n' + view.text,
      inlineKeyboard: view.keyboard,
    });
    return { httpStatus: 200, ok: true, handled: true, action: 'prompt_agent_selection' };
  }

  // Get or create isolated session for (workspace, chat, user, targetAgent)
  const session = await getOrCreateConversationSession({
    workspaceId,
    chatId,
    userId,
    agentId: targetAgent.id,
  });

  const instructionText = rawText || `[Lampiran media: ${attachments.map((a) => a.file_name || a.type).join(', ')}]`;
  const contextLimit = routerRow.context_message_limit || 12;

  await appendConversationMessage({
    workspaceId,
    sessionId: session.id,
    agentId: targetAgent.id,
    role: 'user',
    content: instructionText,
    chatId,
    telegramMessageId: message.message_id,
    replyToMessageId: message.reply_to_message?.message_id ?? null,
    attachments,
    contextLimit,
  });

  const snapshot = await getSessionContextSnapshot(session.id, contextLimit);
  const contextMessages = snapshot.summary
    ? [{ role: 'system' as const, content: `Ringkasan percakapan sebelumnya: ${snapshot.summary}`, created_at: nowIso() }, ...snapshot.messages]
    : snapshot.messages;

  // Check if this session has a task waiting_for_input -> resume it cleanly
  const resumed = await resumeWaitingTaskWithUserInput({
    workspaceId,
    sessionId: session.id,
    agentId: targetAgent.id,
    userReply: instructionText,
    attachments,
    contextSnapshot: contextMessages,
  });

  let task: AgentTaskRecord;
  if (resumed) {
    task = resumed;
  } else {
    const taskType = state?.pending_action || (rawText.includes('youtu.be') || rawText.includes('youtube.com') ? 'analyze_youtube' : 'chat');
    const created = await createAgentTask({
      workspaceId,
      agentId: targetAgent.id,
      sessionId: session.id,
      source: 'telegram',
      taskType,
      telegramChatId: chatId,
      telegramUserId: userId,
      telegramMessageId: message.message_id,
      instruction: instructionText,
      attachments,
      contextSnapshot: contextMessages,
      maxAttempts: routerRow.max_task_attempts || 3,
      idempotencyKey: `tg-msg:${chatId}:${message.message_id}`,
      strictPersistence: true,
    });
    task = created.task;
  }

  // Keep active agent state updated & clear one-shot pending_action
  await upsertChatState({
    workspaceId,
    chatId,
    userId,
    activeAgentId: targetAgent.id,
    activeSessionId: session.id,
    pendingAction: null,
  });

  // Send concise branded acknowledgment and record its message_id for future reply resolution
  const ack = await sendRouterTelegramMessage({
    workspaceId,
    chatId,
    text: `${formatAgentBrandHeader(targetAgent)}\n📥 Pesan diterima dan masuk antrean tugas <code>#${task.id.slice(0, 8)}</code>. Agen akan segera membalas.`,
    replyToMessageId: message.message_id,
    inlineKeyboard: [
      [
        { text: '📋 Lihat Antrean', callback_data: `agent:queue:${targetAgent.id}` },
        { text: '🛑 Batalkan', callback_data: `task:cancel:${task.id}` },
      ],
    ],
  });

  if (ack.ok && ack.messageId) {
    await appendConversationMessage({
      workspaceId,
      sessionId: session.id,
      agentId: targetAgent.id,
      role: 'system',
      content: `[Tugas #${task.id.slice(0, 8)} diantrekan]`,
      chatId,
      telegramMessageId: ack.messageId,
      taskId: task.id,
      contextLimit,
    });
  }

  return {
    httpStatus: 200,
    ok: true,
    handled: true,
    action: resumed ? 'task_resumed' : 'task_enqueued',
    taskId: task.id,
    agentId: targetAgent.id,
    sessionId: session.id,
  };
}
