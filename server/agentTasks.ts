import crypto from 'node:crypto';
import { db, newId, nowIso, normalizeUtcIso } from './db.ts';
import { createSupabaseAdminClient, sanitizeSupabaseErrorMessage } from './supabase.ts';
import {
  ensureApiKeyRuntimeHydrated,
  ensureApprovalContextHydrated,
  ensureWorkspaceBaselineHydrated,
  hydrateAgentTaskLocally,
  hydrateTelegramConversationMessageLocally,
  hydrateTelegramPublishingApprovalLocally,
  hydrateTelegramSessionLocally,
  persistNewPostAndJobsAuthoritative,
  refreshAgentsFromSupabase,
  refreshAgentTasksFromSupabase,
  refreshSingleMediaAssetFromSupabase,
} from './sync.ts';
import {
  getWorkspaceAgent,
  resolveAgentAllowedAccounts,
  touchAgentActivity,
} from './agents.ts';
import {
  deriveInternalTitle,
  normalizeAndDeduplicateHashtags,
} from '../shared/publishingText.ts';
import { isAccountQueueEligible, resolveEffectiveIntegrationStatus } from './tokenManager.ts';

export type AgentTaskStatus =
  | 'pending'
  | 'claimed'
  | 'processing'
  | 'waiting_for_input'
  | 'waiting_for_approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface TaskAttachment {
  type: 'photo' | 'video' | 'document' | 'audio' | 'voice' | 'url' | 'other';
  file_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  url?: string;
  caption?: string;
}

export interface ContextMessageItem {
  role: 'user' | 'agent' | 'system';
  content: string;
  created_at: string;
}

export interface AgentTaskRecord {
  id: string;
  workspace_id: string;
  agent_id: string;
  agent_name?: string;
  session_id: string | null;
  source: 'telegram' | 'admin_ui' | 'api' | 'system';
  task_type: string;
  telegram_chat_id: string | null;
  telegram_user_id: string | null;
  telegram_message_id: number | null;
  telegram_progress_message_id: number | null;
  instruction: string;
  attachments: TaskAttachment[];
  context_snapshot: ContextMessageItem[];
  status: AgentTaskStatus;
  priority: number;
  attempt_count: number;
  max_attempts: number;
  claimed_by: string | null;
  claimed_at: string | null;
  lease_expires_at: string | null;
  lease_token: string | null;
  lease_version: number;
  progress_pct: number;
  progress_message: string | null;
  result_text: string | null;
  result_payload: Record<string, unknown>;
  error_code: string | null;
  error_message: string | null;
  idempotency_key: string | null;
  project_id: string | null;
  content_item_id: string | null;
  batch_id: string | null;
  revision_id: string | null;
  usage_metrics: Record<string, unknown>;
  started_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface TelegramConversationSessionRecord {
  id: string;
  workspace_id: string;
  telegram_chat_id: string;
  telegram_user_id: string;
  agent_id: string;
  agent_name?: string;
  status: 'active' | 'reset' | 'archived';
  summary: string;
  message_count: number;
  last_message_at: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface TelegramPublishingApprovalRecord {
  id: string;
  workspace_id: string;
  agent_id: string;
  task_id: string | null;
  media_asset_id: string;
  content_item_id?: string | null;
  batch_id?: string | null;
  media_version_number?: number | null;
  telegram_chat_id: string;
  telegram_user_id: string | null;
  telegram_message_id: number | null;
  caption: string;
  hashtags: string;
  account_ids: string[];
  schedule_mode: 'now' | 'scheduled';
  scheduled_at: string | null;
  privacy_status: string;
  payload_hash: string;
  status: 'pending' | 'processing' | 'approved' | 'rejected' | 'expired' | 'failed' | 'superseded';
  expires_at: string;
  decided_by_telegram_user_id: string | null;
  decided_at: string | null;
  post_id: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mapTaskRow(raw: Record<string, unknown>): AgentTaskRecord {
  return {
    id: String(raw.id),
    workspace_id: String(raw.workspace_id),
    agent_id: String(raw.agent_id),
    agent_name: raw.agent_name ? String(raw.agent_name) : undefined,
    session_id: raw.session_id ? String(raw.session_id) : null,
    source: (String(raw.source || 'telegram') as AgentTaskRecord['source']),
    task_type: String(raw.task_type || 'chat'),
    telegram_chat_id: raw.telegram_chat_id ? String(raw.telegram_chat_id) : null,
    telegram_user_id: raw.telegram_user_id ? String(raw.telegram_user_id) : null,
    telegram_message_id:
      raw.telegram_message_id !== null && raw.telegram_message_id !== undefined
        ? Number(raw.telegram_message_id)
        : null,
    telegram_progress_message_id:
      raw.telegram_progress_message_id !== null && raw.telegram_progress_message_id !== undefined
        ? Number(raw.telegram_progress_message_id)
        : null,
    instruction: String(raw.instruction || ''),
    attachments: safeJsonParse<TaskAttachment[]>(raw.attachments ?? raw.attachments_json, []),
    context_snapshot: safeJsonParse<ContextMessageItem[]>(
      raw.context_snapshot ?? raw.context_snapshot_json,
      []
    ),
    status: String(raw.status || 'pending') as AgentTaskStatus,
    priority: Number(raw.priority ?? 50),
    attempt_count: Number(raw.attempt_count ?? 0),
    max_attempts: Number(raw.max_attempts ?? 3),
    claimed_by: raw.claimed_by ? String(raw.claimed_by) : null,
    claimed_at: normalizeUtcIso(raw.claimed_at),
    lease_expires_at: normalizeUtcIso(raw.lease_expires_at),
    lease_token: raw.lease_token ? String(raw.lease_token) : null,
    lease_version: Number(raw.lease_version ?? 0),
    progress_pct: Number(raw.progress_pct ?? 0),
    progress_message: raw.progress_message ? String(raw.progress_message) : null,
    result_text: raw.result_text ? String(raw.result_text) : null,
    result_payload: safeJsonParse<Record<string, unknown>>(
      raw.result_payload ?? raw.result_payload_json,
      {}
    ),
    error_code: raw.error_code ? String(raw.error_code) : null,
    error_message: raw.error_message ? String(raw.error_message) : null,
    idempotency_key: raw.idempotency_key ? String(raw.idempotency_key) : null,
    project_id: raw.project_id ? String(raw.project_id) : null,
    content_item_id: raw.content_item_id ? String(raw.content_item_id) : null,
    batch_id: raw.batch_id ? String(raw.batch_id) : null,
    revision_id: raw.revision_id ? String(raw.revision_id) : null,
    usage_metrics: safeJsonParse<Record<string, unknown>>(
      raw.usage_metrics ?? raw.usage_metrics_json,
      {}
    ),
    started_at: normalizeUtcIso(raw.started_at),
    completed_at: normalizeUtcIso(raw.completed_at),
    cancelled_at: normalizeUtcIso(raw.cancelled_at),
    created_at: normalizeUtcIso(raw.created_at) || nowIso(),
    updated_at: normalizeUtcIso(raw.updated_at) || nowIso(),
  };
}

function mapSessionRow(raw: Record<string, unknown>): TelegramConversationSessionRecord {
  return {
    id: String(raw.id),
    workspace_id: String(raw.workspace_id),
    telegram_chat_id: String(raw.telegram_chat_id),
    telegram_user_id: String(raw.telegram_user_id),
    agent_id: String(raw.agent_id),
    agent_name: raw.agent_name ? String(raw.agent_name) : undefined,
    status: (String(raw.status || 'active') as TelegramConversationSessionRecord['status']),
    summary: String(raw.summary || ''),
    message_count: Number(raw.message_count ?? 0),
    last_message_at: normalizeUtcIso(raw.last_message_at),
    metadata: safeJsonParse<Record<string, unknown>>(raw.metadata ?? raw.metadata_json, {}),
    created_at: normalizeUtcIso(raw.created_at) || nowIso(),
    updated_at: normalizeUtcIso(raw.updated_at) || nowIso(),
  };
}

function mapApprovalRow(raw: Record<string, unknown>): TelegramPublishingApprovalRecord {
  return {
    id: String(raw.id),
    workspace_id: String(raw.workspace_id),
    agent_id: String(raw.agent_id),
    task_id: raw.task_id ? String(raw.task_id) : null,
    media_asset_id: String(raw.media_asset_id),
    telegram_chat_id: String(raw.telegram_chat_id),
    telegram_user_id: raw.telegram_user_id ? String(raw.telegram_user_id) : null,
    telegram_message_id:
      raw.telegram_message_id !== null && raw.telegram_message_id !== undefined
        ? Number(raw.telegram_message_id)
        : null,
    caption: String(raw.caption || ''),
    hashtags: String(raw.hashtags || ''),
    account_ids: safeJsonParse<string[]>(raw.account_ids ?? raw.account_ids_json, []),
    schedule_mode: String(raw.schedule_mode) === 'scheduled' ? 'scheduled' : 'now',
    scheduled_at: normalizeUtcIso(raw.scheduled_at),
    privacy_status: String(raw.privacy_status || 'public'),
    payload_hash: String(raw.payload_hash || ''),
    status: String(raw.status || 'pending') as TelegramPublishingApprovalRecord['status'],
    expires_at: normalizeUtcIso(raw.expires_at) || nowIso(),
    decided_by_telegram_user_id: raw.decided_by_telegram_user_id
      ? String(raw.decided_by_telegram_user_id)
      : null,
    decided_at: normalizeUtcIso(raw.decided_at),
    post_id: raw.post_id ? String(raw.post_id) : null,
    error_message: raw.error_message ? String(raw.error_message) : null,
    created_at: normalizeUtcIso(raw.created_at) || nowIso(),
    updated_at: normalizeUtcIso(raw.updated_at) || nowIso(),
  };
}

function mirrorLocallyWithoutFk(fn: () => void): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    fn();
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function timingSafeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// ============================================================================
// 1. INDEPENDENT PER-AGENT CONVERSATION SESSIONS
// ============================================================================

export async function getOrCreateConversationSession(params: {
  workspaceId: string;
  chatId: string;
  userId: string;
  agentId: string;
}): Promise<TelegramConversationSessionRecord> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('telegram_conversation_sessions')
      .select('*')
      .eq('workspace_id', params.workspaceId)
      .eq('telegram_chat_id', params.chatId)
      .eq('telegram_user_id', params.userId)
      .eq('agent_id', params.agentId)
      .eq('status', 'active')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error && (error as { code?: string }).code !== '42P01') {
      throw new Error(`Gagal membaca sesi percakapan dari Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`);
    }
    if (data) {
      mirrorLocallyWithoutFk(() => hydrateTelegramSessionLocally(data as Record<string, unknown>));
      return mapSessionRow(data as Record<string, unknown>);
    }

    const id = newId();
    const ts = nowIso();
    const remotePayload = {
      id,
      workspace_id: params.workspaceId,
      telegram_chat_id: params.chatId,
      telegram_user_id: params.userId,
      agent_id: params.agentId,
      status: 'active',
      summary: '',
      message_count: 0,
      last_message_at: ts,
      metadata: {},
      created_at: ts,
      updated_at: ts,
    };

    const { data: inserted, error: insertErr } = await admin
      .from('telegram_conversation_sessions')
      .insert(remotePayload)
      .select('*')
      .single();

    if (insertErr) {
      // Handle concurrent session creation across serverless instances (unique active session constraint)
      if ((insertErr as { code?: string }).code === '23505') {
        const { data: raced } = await admin
          .from('telegram_conversation_sessions')
          .select('*')
          .eq('workspace_id', params.workspaceId)
          .eq('telegram_chat_id', params.chatId)
          .eq('telegram_user_id', params.userId)
          .eq('agent_id', params.agentId)
          .eq('status', 'active')
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle();
        if (raced) {
          mirrorLocallyWithoutFk(() => hydrateTelegramSessionLocally(raced as Record<string, unknown>));
          return mapSessionRow(raced as Record<string, unknown>);
        }
      }
      if ((insertErr as { code?: string }).code !== '42P01') {
        throw new Error(`Gagal menyimpan sesi percakapan baru ke Supabase: ${sanitizeSupabaseErrorMessage(insertErr.message)}`);
      }
    } else if (inserted) {
      mirrorLocallyWithoutFk(() => hydrateTelegramSessionLocally(inserted as Record<string, unknown>));
      return mapSessionRow(inserted as Record<string, unknown>);
    }
  }

  const existing = db
    .prepare(
      `SELECT * FROM telegram_conversation_sessions
       WHERE workspace_id = ? AND telegram_chat_id = ? AND telegram_user_id = ? AND agent_id = ? AND status = 'active'
       LIMIT 1`
    )
    .get(params.workspaceId, params.chatId, params.userId, params.agentId) as
    | Record<string, unknown>
    | undefined;

  if (existing) {
    return mapSessionRow(existing);
  }

  const id = newId();
  const ts = nowIso();
  mirrorLocallyWithoutFk(() => {
    db.prepare(
      `INSERT INTO telegram_conversation_sessions (
        id, workspace_id, telegram_chat_id, telegram_user_id, agent_id,
        status, summary, message_count, last_message_at, metadata_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'active', '', 0, ?, '{}', ?, ?)`
    ).run(id, params.workspaceId, params.chatId, params.userId, params.agentId, ts, ts, ts);
  });

  return {
    id,
    workspace_id: params.workspaceId,
    telegram_chat_id: params.chatId,
    telegram_user_id: params.userId,
    agent_id: params.agentId,
    status: 'active',
    summary: '',
    message_count: 0,
    last_message_at: ts,
    metadata: {},
    created_at: ts,
    updated_at: ts,
  };
}

export async function appendConversationMessage(params: {
  workspaceId: string;
  sessionId: string;
  agentId: string;
  role: 'user' | 'agent' | 'system';
  content: string;
  chatId?: string | null;
  telegramMessageId?: number | null;
  replyToMessageId?: number | null;
  taskId?: string | null;
  attachments?: TaskAttachment[];
  metadata?: Record<string, unknown>;
  contextLimit?: number;
}): Promise<{ id: string; created_at: string }> {
  const id = newId();
  const ts = nowIso();
  const attachments = params.attachments || [];
  const metadata = params.metadata || {};
  const limit = Math.max(2, Math.min(50, params.contextLimit ?? 12));

  const admin = createSupabaseAdminClient();
  let nextCount = 1;
  let nextSummary = '';

  if (admin) {
    const { data: remoteSess } = await admin
      .from('telegram_conversation_sessions')
      .select('message_count, summary')
      .eq('id', params.sessionId)
      .maybeSingle();

    const prevCount = Number((remoteSess as { message_count?: number } | null)?.message_count ?? 0);
    nextCount = prevCount + 1;
    nextSummary = String((remoteSess as { summary?: string } | null)?.summary || '');

    const { error: msgErr } = await admin.from('telegram_conversation_messages').upsert(
      [
        {
          id,
          workspace_id: params.workspaceId,
          session_id: params.sessionId,
          agent_id: params.agentId,
          role: params.role,
          content: params.content,
          telegram_chat_id: params.chatId ?? null,
          telegram_message_id: params.telegramMessageId ?? null,
          reply_to_message_id: params.replyToMessageId ?? null,
          task_id: params.taskId ?? null,
          attachments,
          metadata,
          created_at: ts,
        },
      ],
      { onConflict: 'id' }
    );
    if (msgErr && (msgErr as { code?: string }).code !== '42P01') {
      throw new Error(`Gagal menyimpan pesan percakapan ke Supabase: ${sanitizeSupabaseErrorMessage(msgErr.message)}`);
    }

    if (nextCount > limit) {
      const { data: olderMsgs } = await admin
        .from('telegram_conversation_messages')
        .select('role, content')
        .eq('session_id', params.sessionId)
        .order('created_at', { ascending: true })
        .limit(Math.max(1, nextCount - limit));
      if (Array.isArray(olderMsgs) && olderMsgs.length > 0) {
        const condensed = (olderMsgs as Array<{ role: string; content: string }>)
          .slice(-6)
          .map((m) => `${m.role === 'user' ? 'User' : 'Agen'}: ${String(m.content || '').replace(/\s+/g, ' ').slice(0, 120)}`)
          .join(' | ');
        nextSummary = condensed.slice(0, 900);
      }
    }

    const { error: sessErr } = await admin
      .from('telegram_conversation_sessions')
      .update({
        message_count: nextCount,
        summary: nextSummary,
        last_message_at: ts,
        updated_at: ts,
      })
      .eq('id', params.sessionId);
    if (sessErr && (sessErr as { code?: string }).code !== '42P01') {
      throw new Error(`Gagal memperbarui counter sesi percakapan di Supabase: ${sanitizeSupabaseErrorMessage(sessErr.message)}`);
    }
  } else {
    const sessionRow = db
      .prepare(`SELECT message_count, summary FROM telegram_conversation_sessions WHERE id = ?`)
      .get(params.sessionId) as { message_count: number; summary: string } | undefined;
    nextCount = (sessionRow?.message_count ?? 0) + 1;
    nextSummary = sessionRow?.summary || '';
    if (nextCount > limit) {
      const olderMsgs = db
        .prepare(
          `SELECT role, content FROM telegram_conversation_messages
           WHERE session_id = ?
           ORDER BY created_at ASC
           LIMIT ?`
        )
        .all(params.sessionId, Math.max(1, nextCount - limit)) as Array<{ role: string; content: string }>;
      const condensed = olderMsgs
        .slice(-6)
        .map((m) => `${m.role === 'user' ? 'User' : 'Agen'}: ${m.content.replace(/\s+/g, ' ').slice(0, 120)}`)
        .join(' | ');
      nextSummary = condensed.slice(0, 900);
    }
  }

  mirrorLocallyWithoutFk(() => {
    db.prepare(
      `INSERT OR REPLACE INTO telegram_conversation_messages (
        id, workspace_id, session_id, agent_id, role, content,
        telegram_chat_id, telegram_message_id, reply_to_message_id, task_id,
        attachments_json, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      params.workspaceId,
      params.sessionId,
      params.agentId,
      params.role,
      params.content,
      params.chatId ?? null,
      params.telegramMessageId ?? null,
      params.replyToMessageId ?? null,
      params.taskId ?? null,
      JSON.stringify(attachments),
      JSON.stringify(metadata),
      ts
    );

    db.prepare(
      `UPDATE telegram_conversation_sessions
       SET message_count = ?, summary = ?, last_message_at = ?, updated_at = ?
       WHERE id = ?`
    ).run(nextCount, nextSummary, ts, ts, params.sessionId);
  });

  return { id, created_at: ts };
}

export async function getSessionContextSnapshot(
  sessionId: string,
  limit = 12
): Promise<{ summary: string; messages: ContextMessageItem[] }> {
  const safeLimit = Math.max(2, Math.min(50, limit));
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      const [sessRes, msgRes] = await Promise.all([
        admin
          .from('telegram_conversation_sessions')
          .select('summary')
          .eq('id', sessionId)
          .maybeSingle(),
        admin
          .from('telegram_conversation_messages')
          .select('*')
          .eq('session_id', sessionId)
          .order('created_at', { ascending: false })
          .limit(safeLimit),
      ]);
      if (!msgRes.error && Array.isArray(msgRes.data)) {
        const rawMsgs = msgRes.data as Array<Record<string, unknown>>;
        mirrorLocallyWithoutFk(() => {
          for (const m of rawMsgs) hydrateTelegramConversationMessageLocally(m);
        });
        const msgs = rawMsgs
          .slice()
          .reverse()
          .map((m) => ({
            role: String(m.role || 'user') as ContextMessageItem['role'],
            content: String(m.content || ''),
            created_at: normalizeUtcIso(m.created_at) || nowIso(),
          }));
        const summary = String((sessRes.data as { summary?: string } | null)?.summary || '');
        return { summary, messages: msgs };
      }
    } catch {
      // fallback to local
    }
  }

  const sess = db
    .prepare(`SELECT summary FROM telegram_conversation_sessions WHERE id = ?`)
    .get(sessionId) as { summary: string } | undefined;
  const rows = db
    .prepare(
      `SELECT role, content, created_at FROM telegram_conversation_messages
       WHERE session_id = ?
       ORDER BY created_at DESC
       LIMIT ?`
    )
    .all(sessionId, safeLimit) as Array<{ role: string; content: string; created_at: string }>;

  return {
    summary: sess?.summary || '',
    messages: rows.reverse().map((r) => ({
      role: r.role as ContextMessageItem['role'],
      content: r.content,
      created_at: r.created_at,
    })),
  };
}

export async function resolveAgentFromReplyMessage(
  workspaceId: string,
  chatId: string,
  replyToMessageId: number
): Promise<{ agentId: string; sessionId: string } | null> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      const { data } = await admin
        .from('telegram_conversation_messages')
        .select('agent_id, session_id')
        .eq('workspace_id', workspaceId)
        .eq('telegram_chat_id', chatId)
        .eq('telegram_message_id', replyToMessageId)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (data && (data as Record<string, unknown>).agent_id) {
        return {
          agentId: String((data as Record<string, unknown>).agent_id),
          sessionId: String((data as Record<string, unknown>).session_id),
        };
      }
    } catch {
      // fallback to local
    }
  }

  const row = db
    .prepare(
      `SELECT agent_id, session_id FROM telegram_conversation_messages
       WHERE workspace_id = ? AND telegram_chat_id = ? AND telegram_message_id = ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .get(workspaceId, chatId, replyToMessageId) as
    | { agent_id: string; session_id: string }
    | undefined;

  if (!row) return null;
  return { agentId: row.agent_id, sessionId: row.session_id };
}

export async function resetConversationSession(params: {
  workspaceId: string;
  sessionId?: string;
  chatId?: string;
  userId?: string;
  agentId?: string;
}): Promise<{ resetCount: number; newSession: TelegramConversationSessionRecord | null }> {
  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  let targetSessions: Array<{ id: string; telegram_chat_id: string; telegram_user_id: string; agent_id: string }> = [];

  if (admin) {
    let q = admin
      .from('telegram_conversation_sessions')
      .select('id, telegram_chat_id, telegram_user_id, agent_id')
      .eq('workspace_id', params.workspaceId)
      .eq('status', 'active');
    if (params.sessionId) {
      q = q.eq('id', params.sessionId);
    } else if (params.chatId && params.userId && params.agentId) {
      q = q
        .eq('telegram_chat_id', params.chatId)
        .eq('telegram_user_id', params.userId)
        .eq('agent_id', params.agentId);
    } else {
      targetSessions = [];
    }
    if (params.sessionId || (params.chatId && params.userId && params.agentId)) {
      const { data, error } = await q;
      if (error && (error as { code?: string }).code !== '42P01') {
        throw new Error(`Gagal memuat sesi untuk reset di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`);
      }
      if (Array.isArray(data)) {
        targetSessions = (data as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.id),
          telegram_chat_id: String(r.telegram_chat_id),
          telegram_user_id: String(r.telegram_user_id),
          agent_id: String(r.agent_id),
        }));
      }
    }

    for (const s of targetSessions) {
      const { error: updErr } = await admin
        .from('telegram_conversation_sessions')
        .update({ status: 'reset', updated_at: ts })
        .eq('id', s.id);
      if (updErr && (updErr as { code?: string }).code !== '42P01') {
        throw new Error(`Gagal mereset sesi di Supabase: ${sanitizeSupabaseErrorMessage(updErr.message)}`);
      }
    }
  } else {
    if (params.sessionId) {
      const s = db
        .prepare(
          `SELECT id, telegram_chat_id, telegram_user_id, agent_id FROM telegram_conversation_sessions
           WHERE workspace_id = ? AND id = ? AND status = 'active'`
        )
        .get(params.workspaceId, params.sessionId) as
        | { id: string; telegram_chat_id: string; telegram_user_id: string; agent_id: string }
        | undefined;
      if (s) targetSessions = [s];
    } else if (params.chatId && params.userId && params.agentId) {
      targetSessions = db
        .prepare(
          `SELECT id, telegram_chat_id, telegram_user_id, agent_id FROM telegram_conversation_sessions
           WHERE workspace_id = ? AND telegram_chat_id = ? AND telegram_user_id = ? AND agent_id = ? AND status = 'active'`
        )
        .all(params.workspaceId, params.chatId, params.userId, params.agentId) as Array<{
        id: string;
        telegram_chat_id: string;
        telegram_user_id: string;
        agent_id: string;
      }>;
    }
  }

  for (const s of targetSessions) {
    db.prepare(
      `UPDATE telegram_conversation_sessions SET status = 'reset', updated_at = ? WHERE id = ?`
    ).run(ts, s.id);
  }

  let newSession: TelegramConversationSessionRecord | null = null;
  const chatId = params.chatId || targetSessions[0]?.telegram_chat_id;
  const userId = params.userId || targetSessions[0]?.telegram_user_id;
  const agentId = params.agentId || targetSessions[0]?.agent_id;

  if (chatId && userId && agentId) {
    newSession = await getOrCreateConversationSession({
      workspaceId: params.workspaceId,
      chatId,
      userId,
      agentId,
    });
    if (admin) {
      const { error: csErr } = await admin
        .from('telegram_chat_states')
        .update({ active_session_id: newSession.id, updated_at: ts })
        .eq('workspace_id', params.workspaceId)
        .eq('telegram_chat_id', chatId)
        .eq('telegram_user_id', userId)
        .eq('active_agent_id', agentId);
      if (csErr && (csErr as { code?: string }).code !== '42P01') {
        throw new Error(`Gagal memperbarui sesi aktif chat di Supabase: ${sanitizeSupabaseErrorMessage(csErr.message)}`);
      }
    }
    db.prepare(
      `UPDATE telegram_chat_states
       SET active_session_id = ?, updated_at = ?
       WHERE workspace_id = ? AND telegram_chat_id = ? AND telegram_user_id = ? AND active_agent_id = ?`
    ).run(newSession.id, ts, params.workspaceId, chatId, userId, agentId);
  }

  return { resetCount: targetSessions.length, newSession };
}

export async function listAgentConversationSessions(
  workspaceId: string,
  agentId?: string,
  limit = 50
): Promise<Array<TelegramConversationSessionRecord & { recentMessages: ContextMessageItem[] }>> {
  const safeLimit = Math.max(1, Math.min(100, limit));
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      let sq = admin
        .from('telegram_conversation_sessions')
        .select('*')
        .eq('workspace_id', workspaceId)
        .order('updated_at', { ascending: false })
        .limit(safeLimit);
      if (agentId) sq = sq.eq('agent_id', agentId);
      const { data: remoteSessions, error } = await sq;
      if (!error && Array.isArray(remoteSessions)) {
        const sIds = (remoteSessions as Array<Record<string, unknown>>).map((r) => String(r.id)).filter(Boolean);
        let remoteMsgs: Array<Record<string, unknown>> = [];
        if (sIds.length > 0) {
          const { data: mData } = await admin
            .from('telegram_conversation_messages')
            .select('*')
            .in('session_id', sIds)
            .order('created_at', { ascending: false })
            .limit(Math.min(300, sIds.length * 6));
          if (Array.isArray(mData)) remoteMsgs = mData as Array<Record<string, unknown>>;
        }
        mirrorLocallyWithoutFk(() => {
          for (const s of remoteSessions as Array<Record<string, unknown>>) {
            hydrateTelegramSessionLocally(s);
          }
          for (const m of remoteMsgs) {
            hydrateTelegramConversationMessageLocally(m);
          }
        });
      }
    } catch {
      // fallback to local
    }
  }

  const where: string[] = ['s.workspace_id = ?'];
  const bind: Array<string | number | null> = [workspaceId];
  if (agentId) {
    where.push('s.agent_id = ?');
    bind.push(agentId);
  }
  bind.push(safeLimit);

  const rows = db
    .prepare(
      `SELECT s.*, a.name AS agent_name
       FROM telegram_conversation_sessions s
       LEFT JOIN ai_agents a ON a.id = s.agent_id
       WHERE ${where.join(' AND ')}
       ORDER BY s.updated_at DESC
       LIMIT ?`
    )
    .all(...bind) as Array<Record<string, unknown>>;

  return rows.map((row) => {
    const sess = mapSessionRow(row);
    const msgs = db
      .prepare(
        `SELECT role, content, created_at FROM telegram_conversation_messages
         WHERE session_id = ?
         ORDER BY created_at DESC
         LIMIT 6`
      )
      .all(sess.id) as Array<{ role: string; content: string; created_at: string }>;
    return {
      ...sess,
      recentMessages: msgs.reverse().map((m) => ({
        role: m.role as ContextMessageItem['role'],
        content: m.content,
        created_at: m.created_at,
      })),
    };
  });
}

// ============================================================================
// 2. PERSISTENT AGENT TASK QUEUE
// ============================================================================

export async function createAgentTask(params: {
  workspaceId: string;
  agentId: string;
  sessionId?: string | null;
  source?: 'telegram' | 'admin_ui' | 'api' | 'system';
  taskType?: string;
  telegramChatId?: string | null;
  telegramUserId?: string | null;
  telegramMessageId?: number | null;
  instruction: string;
  attachments?: TaskAttachment[];
  contextSnapshot?: ContextMessageItem[];
  resultPayload?: Record<string, unknown>;
  priority?: number;
  maxAttempts?: number;
  idempotencyKey?: string | null;
  projectId?: string | null;
  contentItemId?: string | null;
  batchId?: string | null;
  revisionId?: string | null;
  strictPersistence?: boolean;
}): Promise<{ task: AgentTaskRecord; deduplicated: boolean }> {
  const idempKey = params.idempotencyKey?.trim() || null;
  const strict = params.strictPersistence !== false;
  const admin = createSupabaseAdminClient();

  if (idempKey && admin) {
    const { data: remoteExisting } = await admin
      .from('agent_tasks')
      .select('*')
      .eq('workspace_id', params.workspaceId)
      .eq('idempotency_key', idempKey)
      .maybeSingle();
    if (remoteExisting) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(remoteExisting as Record<string, unknown>));
      return { task: mapTaskRow(remoteExisting as Record<string, unknown>), deduplicated: true };
    }
  } else if (idempKey) {
    const existing = db
      .prepare(`SELECT * FROM agent_tasks WHERE workspace_id = ? AND idempotency_key = ? LIMIT 1`)
      .get(params.workspaceId, idempKey) as Record<string, unknown> | undefined;
    if (existing) {
      return { task: mapTaskRow(existing), deduplicated: true };
    }
  }

  const id = newId();
  const ts = nowIso();
  const source = params.source || 'telegram';
  const taskType = params.taskType || 'chat';
  const priority = Math.max(1, Math.min(100, params.priority ?? 50));
  const maxAttempts = Math.max(1, Math.min(10, params.maxAttempts ?? 3));
  const attachments = params.attachments || [];
  const contextSnapshot = params.contextSnapshot || [];
  const resultPayload = params.resultPayload || {};

  // Authoritative Supabase persistence BEFORE returning (Vercel Serverless safety!)
  if (admin) {
    const insertRow: Record<string, unknown> = {
      id,
      workspace_id: params.workspaceId,
      agent_id: params.agentId,
      session_id: params.sessionId ?? null,
      source,
      task_type: taskType,
      telegram_chat_id: params.telegramChatId ?? null,
      telegram_user_id: params.telegramUserId ?? null,
      telegram_message_id: params.telegramMessageId ?? null,
      instruction: params.instruction,
      attachments,
      context_snapshot: contextSnapshot,
      status: 'pending',
      priority,
      attempt_count: 0,
      max_attempts: maxAttempts,
      progress_pct: 0,
      result_payload: resultPayload,
      idempotency_key: idempKey,
      created_at: ts,
      updated_at: ts,
    };
    if (params.projectId) insertRow.project_id = params.projectId;
    if (params.contentItemId) insertRow.content_item_id = params.contentItemId;
    if (params.batchId) insertRow.batch_id = params.batchId;
    if (params.revisionId) insertRow.revision_id = params.revisionId;

    let { data: inserted, error } = await admin
      .from('agent_tasks')
      .insert(insertRow)
      .select('*')
      .single();

    // Backward compatibility before Migration 010 columns exist in Supabase
    if (error && /project_id|content_item_id|batch_id|revision_id/i.test(error.message || '')) {
      delete insertRow.project_id;
      delete insertRow.content_item_id;
      delete insertRow.batch_id;
      delete insertRow.revision_id;
      const retry = await admin.from('agent_tasks').insert(insertRow).select('*').single();
      inserted = retry.data;
      error = retry.error;
    }

    if (error) {
      // Handle idempotency race condition gracefully
      if (idempKey && (error as { code?: string }).code === '23505') {
        const { data: raced } = await admin
          .from('agent_tasks')
          .select('*')
          .eq('workspace_id', params.workspaceId)
          .eq('idempotency_key', idempKey)
          .maybeSingle();
        if (raced) {
          mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(raced as Record<string, unknown>));
          return { task: mapTaskRow(raced as Record<string, unknown>), deduplicated: true };
        }
      }
      if ((error as { code?: string }).code !== '42P01') {
        const msg = sanitizeSupabaseErrorMessage(error.message);
        if (strict) {
          throw new Error(`Gagal menyimpan tugas agen ke Supabase: ${msg}`);
        }
        console.warn('[AgentTasks] Supabase insert warning:', msg);
      }
    } else if (inserted) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(inserted as Record<string, unknown>));
      return { task: mapTaskRow(inserted as Record<string, unknown>), deduplicated: false };
    }
  }

  mirrorLocallyWithoutFk(() => {
    db.prepare(
      `INSERT OR REPLACE INTO agent_tasks (
        id, workspace_id, agent_id, session_id, source, task_type,
        telegram_chat_id, telegram_user_id, telegram_message_id, telegram_progress_message_id,
        instruction, attachments_json, context_snapshot_json,
        status, priority, attempt_count, max_attempts,
        progress_pct, result_payload_json, idempotency_key,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 'pending', ?, 0, ?, 0, ?, ?, ?, ?)`
    ).run(
      id,
      params.workspaceId,
      params.agentId,
      params.sessionId ?? null,
      source,
      taskType,
      params.telegramChatId ?? null,
      params.telegramUserId ?? null,
      params.telegramMessageId ?? null,
      params.instruction,
      JSON.stringify(attachments),
      JSON.stringify(contextSnapshot),
      priority,
      maxAttempts,
      JSON.stringify(resultPayload),
      idempKey,
      ts,
      ts
    );
  });

  const row = db.prepare(`SELECT * FROM agent_tasks WHERE id = ?`).get(id) as Record<string, unknown>;
  return { task: mapTaskRow(row), deduplicated: false };
}

export async function resumeWaitingTaskWithUserInput(params: {
  workspaceId: string;
  sessionId: string;
  agentId: string;
  userReply: string;
  attachments?: TaskAttachment[];
  contextSnapshot?: ContextMessageItem[];
}): Promise<AgentTaskRecord | null> {
  const admin = createSupabaseAdminClient();
  let waiting: AgentTaskRecord | null = null;

  if (admin) {
    const { data, error } = await admin
      .from('agent_tasks')
      .select('*')
      .eq('workspace_id', params.workspaceId)
      .eq('session_id', params.sessionId)
      .eq('agent_id', params.agentId)
      .eq('status', 'waiting_for_input')
      .order('updated_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error && (error as { code?: string }).code !== '42P01') {
      throw new Error(`Gagal memeriksa tugas waiting_for_input di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`);
    }
    if (data) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(data as Record<string, unknown>));
      waiting = mapTaskRow(data as Record<string, unknown>);
    }
  } else {
    const localWaiting = db
      .prepare(
        `SELECT * FROM agent_tasks
         WHERE workspace_id = ? AND session_id = ? AND agent_id = ? AND status = 'waiting_for_input'
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(params.workspaceId, params.sessionId, params.agentId) as Record<string, unknown> | undefined;
    if (localWaiting) waiting = mapTaskRow(localWaiting);
  }

  if (!waiting) return null;

  const ts = nowIso();
  const mergedAttachments = [...waiting.attachments, ...(params.attachments || [])];
  const updatedInstruction = `${waiting.instruction}\n\n[Balasan Pengguna]: ${params.userReply}`;
  const nextContext = params.contextSnapshot || waiting.context_snapshot;

  if (admin) {
    const { data: updatedRemote, error: updErr } = await admin
      .from('agent_tasks')
      .update({
        status: 'pending',
        instruction: updatedInstruction,
        attachments: mergedAttachments,
        context_snapshot: nextContext,
        claimed_by: null,
        claimed_at: null,
        lease_expires_at: null,
        lease_token: null,
        lease_version: waiting.lease_version + 1,
        progress_message: 'Masukan pengguna diterima, menunggu agen melanjutkan',
        updated_at: ts,
      })
      .eq('id', waiting.id)
      .eq('workspace_id', params.workspaceId)
      .eq('status', 'waiting_for_input')
      .select('*')
      .maybeSingle();
    if (updErr && (updErr as { code?: string }).code !== '42P01') {
      throw new Error(`Gagal melanjutkan tugas waiting_for_input di Supabase: ${sanitizeSupabaseErrorMessage(updErr.message)}`);
    }
    if (!updatedRemote) return null;
    mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(updatedRemote as Record<string, unknown>));
    return mapTaskRow(updatedRemote as Record<string, unknown>);
  }

  db.prepare(
    `UPDATE agent_tasks
     SET status = 'pending',
         instruction = ?,
         attachments_json = ?,
         context_snapshot_json = ?,
         claimed_by = NULL,
         claimed_at = NULL,
         lease_expires_at = NULL,
         lease_token = NULL,
         lease_version = COALESCE(lease_version, 0) + 1,
         progress_message = 'Masukan pengguna diterima, menunggu agen melanjutkan',
         updated_at = ?
     WHERE id = ? AND status = 'waiting_for_input'`
  ).run(
    updatedInstruction,
    JSON.stringify(mergedAttachments),
    JSON.stringify(nextContext),
    ts,
    waiting.id
  );

  const refreshed = db
    .prepare(`SELECT * FROM agent_tasks WHERE id = ?`)
    .get(waiting.id) as Record<string, unknown>;
  return mapTaskRow(refreshed);
}

/**
 * Atomically claims the next eligible pending (or lease-expired) task STRICTLY
 * for the authenticated agent. Never allows cross-agent claiming or duplicate claims.
 */
export async function claimNextAgentTask(params: {
  workspaceId: string;
  agentId: string;
  workerId: string;
  leaseSeconds?: number;
}): Promise<AgentTaskRecord | null> {
  const safeLease = Math.max(30, Math.min(3600, params.leaseSeconds ?? 300));
  const workerId = params.workerId.trim() || `agent-${params.agentId.slice(0, 8)}`;

  await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId, isHeartbeat: true });

  // Phase 4 Pause Guard: paused agents keep heartbeating but NEVER claim new tasks
  const localAgent = getWorkspaceAgent(params.workspaceId, params.agentId);
  if (localAgent?.is_paused) {
    return null;
  }

  // 1. Authoritative Supabase atomic RPC (FOR UPDATE SKIP LOCKED)
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data: agentPauseRow } = await admin
      .from('ai_agents')
      .select('is_paused, is_enabled, archived_at')
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.agentId)
      .maybeSingle();
    if (
      agentPauseRow &&
      ((agentPauseRow as Record<string, unknown>).is_paused === true ||
        (agentPauseRow as Record<string, unknown>).is_enabled === false ||
        Boolean((agentPauseRow as Record<string, unknown>).archived_at))
    ) {
      return null;
    }
    const { data, error } = await admin.rpc('claim_next_agent_task', {
      p_workspace_id: params.workspaceId,
      p_agent_id: params.agentId,
      p_worker_id: workerId,
      p_lease_seconds: safeLease,
    });
    if (!error) {
      if (!Array.isArray(data) || data.length === 0) return null;
      const claimed = data[0] as Record<string, unknown>;
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(claimed));
      return mapTaskRow(claimed);
    }
    const errCode = (error as { code?: string }).code || '';
    // Only fall back to local SQLite if the RPC function is literally not installed yet
    if (errCode !== '42883' && errCode !== 'PGRST202') {
      throw new Error(`Gagal mengklaim tugas dari Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`);
    }
  }

  // 2. Local SQLite atomic CAS transaction (BEGIN IMMEDIATE) — local dev only
  const ts = nowIso();
  const leaseExpiresAt = new Date(Date.now() + safeLease * 1000).toISOString();

  db.exec('BEGIN IMMEDIATE;');
  try {
    const candidate = db
      .prepare(
        `SELECT id FROM agent_tasks
         WHERE workspace_id = ?
           AND agent_id = ?
           AND (
             status = 'pending'
             OR (
               status IN ('claimed', 'processing')
               AND lease_expires_at IS NOT NULL
               AND lease_expires_at <= ?
               AND attempt_count < max_attempts
             )
           )
         ORDER BY priority DESC, created_at ASC
         LIMIT 1`
      )
      .get(params.workspaceId, params.agentId, ts) as { id: string } | undefined;

    if (!candidate) {
      db.exec('COMMIT;');
      return null;
    }

    const nextLeaseToken = newId();
    const upd = db
      .prepare(
        `UPDATE agent_tasks
         SET status = 'claimed',
             claimed_by = ?,
             claimed_at = ?,
             started_at = COALESCE(started_at, ?),
             lease_expires_at = ?,
             lease_token = ?,
             lease_version = COALESCE(lease_version, 0) + 1,
             attempt_count = attempt_count + 1,
             updated_at = ?
         WHERE id = ?
           AND agent_id = ?
           AND (
             status = 'pending'
             OR (
               status IN ('claimed', 'processing')
               AND lease_expires_at IS NOT NULL
               AND lease_expires_at <= ?
               AND attempt_count < max_attempts
             )
           )`
      )
      .run(workerId, ts, ts, leaseExpiresAt, nextLeaseToken, ts, candidate.id, params.agentId, ts);

    db.exec('COMMIT;');

    if (Number(upd.changes) === 0) return null;

    const claimed = db
      .prepare(`SELECT * FROM agent_tasks WHERE id = ?`)
      .get(candidate.id) as Record<string, unknown> | undefined;
    return claimed ? mapTaskRow(claimed) : null;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }
}

export async function getAgentTaskForAgent(
  workspaceId: string,
  agentId: string,
  taskId: string
): Promise<AgentTaskRecord | null> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('agent_tasks')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('id', taskId)
      .eq('agent_id', agentId)
      .maybeSingle();
    if (!error) {
      if (!data) return null;
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(data as Record<string, unknown>));
      return mapTaskRow(data as Record<string, unknown>);
    }
    if ((error as { code?: string }).code !== '42P01') {
      throw new Error(`Gagal membaca tugas agen dari Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`);
    }
  }

  const row = db
    .prepare(`SELECT * FROM agent_tasks WHERE workspace_id = ? AND id = ? AND agent_id = ? LIMIT 1`)
    .get(workspaceId, taskId, agentId) as Record<string, unknown> | undefined;
  return row ? mapTaskRow(row) : null;
}

export async function getAgentTaskByIdWorkspace(
  workspaceId: string,
  taskId: string
): Promise<AgentTaskRecord | null> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('agent_tasks')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('id', taskId)
      .maybeSingle();
    if (!error) {
      if (!data) return null;
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(data as Record<string, unknown>));
      const ag = getWorkspaceAgent(workspaceId, String((data as Record<string, unknown>).agent_id || ''));
      return mapTaskRow({
        ...(data as Record<string, unknown>),
        agent_name: ag?.name,
      });
    }
    if ((error as { code?: string }).code !== '42P01') {
      throw new Error(`Gagal membaca tugas dari Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`);
    }
  }

  const row = db
    .prepare(
      `SELECT t.*, a.name AS agent_name
       FROM agent_tasks t
       LEFT JOIN ai_agents a ON a.id = t.agent_id
       WHERE t.workspace_id = ? AND t.id = ? LIMIT 1`
    )
    .get(workspaceId, taskId) as Record<string, unknown> | undefined;
  return row ? mapTaskRow(row) : null;
}

export function listAgentTasks(params: {
  workspaceId: string;
  agentId?: string;
  status?: string;
  since?: string | null;
  limit?: number;
}): AgentTaskRecord[] {
  const safeLimit = Math.max(1, Math.min(200, params.limit ?? 50));
  const where: string[] = ['t.workspace_id = ?'];
  const bind: Array<string | number | null> = [params.workspaceId];

  if (params.agentId) {
    where.push('t.agent_id = ?');
    bind.push(params.agentId);
  }
  if (params.status && params.status !== 'all') {
    where.push('t.status = ?');
    bind.push(params.status);
  }
  if (params.since) {
    where.push('COALESCE(t.updated_at, t.created_at) > ?');
    bind.push(params.since);
  }
  bind.push(safeLimit);

  const rows = db
    .prepare(
      `SELECT t.*, a.name AS agent_name
       FROM agent_tasks t
       LEFT JOIN ai_agents a ON a.id = t.agent_id
       WHERE ${where.join(' AND ')}
       ORDER BY t.created_at DESC
       LIMIT ?`
    )
    .all(...bind) as Array<Record<string, unknown>>;

  return rows.map(mapTaskRow);
}

export async function listAgentTasksAsync(params: {
  workspaceId: string;
  agentId?: string;
  status?: string;
  since?: string | null;
  limit?: number;
  skipSessions?: boolean;
}): Promise<AgentTaskRecord[]> {
  await refreshAgentTasksFromSupabase(params.workspaceId, params.agentId, {
    skipSessions: params.skipSessions,
    limit: params.limit,
  });
  return listAgentTasks(params);
}

export function getAgentTaskSummaryCounts(
  workspaceId: string,
  agentId?: string
): {
  pending: number;
  processing: number;
  waiting: number;
  completed: number;
  failed: number;
  cancelled: number;
  total: number;
} {
  const where = agentId ? 'workspace_id = ? AND agent_id = ?' : 'workspace_id = ?';
  const bind: Array<string | number | null> = agentId ? [workspaceId, agentId] : [workspaceId];

  const rows = db
    .prepare(`SELECT status, COUNT(*) AS cnt FROM agent_tasks WHERE ${where} GROUP BY status`)
    .all(...bind) as Array<{ status: string; cnt: number }>;

  const counts = {
    pending: 0,
    processing: 0,
    waiting: 0,
    completed: 0,
    failed: 0,
    cancelled: 0,
    total: 0,
  };
  for (const r of rows) {
    const n = Number(r.cnt || 0);
    counts.total += n;
    if (r.status === 'pending') counts.pending += n;
    else if (r.status === 'claimed' || r.status === 'processing') counts.processing += n;
    else if (r.status === 'waiting_for_input' || r.status === 'waiting_for_approval') counts.waiting += n;
    else if (r.status === 'completed') counts.completed += n;
    else if (r.status === 'failed') counts.failed += n;
    else if (r.status === 'cancelled') counts.cancelled += n;
  }
  return counts;
}

export async function getAgentTaskSummaryCountsAsync(
  workspaceId: string,
  agentId?: string
): Promise<ReturnType<typeof getAgentTaskSummaryCounts>> {
  await refreshAgentTasksFromSupabase(workspaceId, agentId);
  return getAgentTaskSummaryCounts(workspaceId, agentId);
}

export function verifyTaskLeaseOwnership(
  task: AgentTaskRecord,
  caller: { leaseToken?: string | null; workerId?: string | null }
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  const providedToken = caller.leaseToken?.trim() || null;
  const providedWorker = caller.workerId?.trim() || null;

  // Strict fencing token verification: never weaken lease security!
  if (task.lease_token) {
    if (!providedToken) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_TASK_LEASE',
        error: 'Lease token wajib disertakan (body leaseToken/lease_token atau header X-Task-Lease-Token) untuk memodifikasi tugas yang diklaim.',
      };
    }
    if (!timingSafeTokenEqual(providedToken, task.lease_token)) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_TASK_LEASE',
        error: 'Lease token sudah kedaluwarsa atau tugas telah dialihkan ke worker lain.',
      };
    }
  }
  if (providedWorker && task.claimed_by && providedWorker !== task.claimed_by) {
    return {
      ok: false,
      status: 409,
      code: 'STALE_TASK_LEASE',
      error: `Tugas ini sedang dimiliki oleh worker lain (${task.claimed_by}).`,
    };
  }
  return { ok: true };
}

export async function updateAgentTaskProgress(params: {
  workspaceId: string;
  agentId: string;
  taskId: string;
  progressPct: number;
  progressMessage: string;
  leaseSeconds?: number;
  leaseToken?: string | null;
  workerId?: string | null;
  telegramProgressMessageId?: number | null;
}): Promise<{ ok: true; task: AgentTaskRecord } | { ok: false; status: number; error: string; code: string }> {
  const existing = await getAgentTaskForAgent(params.workspaceId, params.agentId, params.taskId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Task tidak ditemukan atau bukan milik agen ini.', code: 'TASK_NOT_FOUND' };
  }
  if (existing.status === 'cancelled') {
    return { ok: false, status: 409, error: 'Task telah dibatalkan.', code: 'TASK_CANCELLED' };
  }
  if (existing.status === 'completed' || existing.status === 'failed') {
    return { ok: false, status: 409, error: `Task sudah berstatus terminal (${existing.status}).`, code: 'TASK_TERMINAL' };
  }
  if (existing.status === 'pending') {
    return { ok: false, status: 409, error: 'Task belum diklaim oleh worker.', code: 'STALE_TASK_LEASE' };
  }
  const leaseCheck = verifyTaskLeaseOwnership(existing, params);
  if (!leaseCheck.ok) return leaseCheck;

  const ts = nowIso();
  const safePct = Math.max(0, Math.min(100, Math.round(params.progressPct)));
  const leaseSeconds = Math.max(30, Math.min(3600, params.leaseSeconds ?? 300));
  const nextLease = new Date(Date.now() + leaseSeconds * 1000).toISOString();
  const progressMsgId =
    params.telegramProgressMessageId !== undefined
      ? params.telegramProgressMessageId
      : existing.telegram_progress_message_id;

  const admin = createSupabaseAdminClient();
  if (admin) {
    let q = admin
      .from('agent_tasks')
      .update({
        status: 'processing',
        progress_pct: safePct,
        progress_message: params.progressMessage,
        lease_expires_at: nextLease,
        telegram_progress_message_id: progressMsgId,
        updated_at: ts,
      })
      .eq('id', existing.id)
      .eq('workspace_id', params.workspaceId)
      .eq('agent_id', params.agentId)
      .in('status', ['claimed', 'processing', 'waiting_for_input', 'waiting_for_approval']);
    if (existing.lease_token) {
      q = q.eq('lease_token', existing.lease_token).eq('lease_version', existing.lease_version);
    }
    const { data: updatedRemote, error } = await q.select('*').maybeSingle();
    if (error && (error as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        status: 503,
        code: 'SUPABASE_PERSISTENCE_ERROR',
        error: `Gagal menyimpan progres tugas ke Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
      };
    }
    if (!error && !updatedRemote) {
      const latest = await getAgentTaskForAgent(params.workspaceId, params.agentId, existing.id);
      if (latest?.status === 'cancelled') {
        return { ok: false, status: 409, error: 'Task telah dibatalkan.', code: 'TASK_CANCELLED' };
      }
      return {
        ok: false,
        status: 409,
        code: 'STALE_TASK_LEASE',
        error: 'Lease tugas telah berubah atau tugas tidak lagi dimiliki worker ini.',
      };
    }
    if (updatedRemote) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(updatedRemote as Record<string, unknown>));
      await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId, isHeartbeat: true });
      return { ok: true, task: mapTaskRow(updatedRemote as Record<string, unknown>) };
    }
  }

  const upd = db
    .prepare(
      `UPDATE agent_tasks
       SET status = 'processing',
           progress_pct = ?,
           progress_message = ?,
           lease_expires_at = ?,
           telegram_progress_message_id = ?,
           updated_at = ?
       WHERE id = ? AND agent_id = ?
         AND status IN ('claimed', 'processing', 'waiting_for_input', 'waiting_for_approval')
         AND (? IS NULL OR lease_token = ?)`
    )
    .run(
      safePct,
      params.progressMessage,
      nextLease,
      progressMsgId,
      ts,
      existing.id,
      params.agentId,
      existing.lease_token,
      existing.lease_token
    );
  if (Number(upd.changes) === 0) {
    return { ok: false, status: 409, error: 'Lease tugas sudah kedaluwarsa atau berubah.', code: 'STALE_TASK_LEASE' };
  }

  await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId, isHeartbeat: true });
  const updated = (await getAgentTaskForAgent(params.workspaceId, params.agentId, existing.id))!;
  return { ok: true, task: updated };
}

export async function setTaskProgressMessageId(
  workspaceId: string,
  taskId: string,
  messageId: number
): Promise<void> {
  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      await admin
        .from('agent_tasks')
        .update({ telegram_progress_message_id: messageId, updated_at: ts })
        .eq('workspace_id', workspaceId)
        .eq('id', taskId);
    } catch {
      // non-blocking metadata update
    }
  }
  db.prepare(
    `UPDATE agent_tasks SET telegram_progress_message_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`
  ).run(messageId, ts, workspaceId, taskId);
}

export async function renewAgentTaskLease(params: {
  workspaceId: string;
  agentId: string;
  taskId: string;
  leaseSeconds?: number;
  leaseToken?: string | null;
  workerId?: string | null;
}): Promise<{ ok: true; task: AgentTaskRecord } | { ok: false; status: number; error: string; code: string }> {
  const existing = await getAgentTaskForAgent(params.workspaceId, params.agentId, params.taskId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Task tidak ditemukan atau bukan milik agen ini.', code: 'TASK_NOT_FOUND' };
  }
  if (existing.status === 'cancelled') {
    return { ok: false, status: 409, error: 'Task telah dibatalkan.', code: 'TASK_CANCELLED' };
  }
  if (!['claimed', 'processing', 'waiting_for_input', 'waiting_for_approval'].includes(existing.status)) {
    return { ok: false, status: 409, error: `Lease tidak dapat diperpanjang untuk status ${existing.status}.`, code: 'INVALID_TASK_STATE' };
  }
  const leaseCheck = verifyTaskLeaseOwnership(existing, params);
  if (!leaseCheck.ok) return leaseCheck;

  const ts = nowIso();
  const safeLease = Math.max(30, Math.min(3600, params.leaseSeconds ?? 300));
  const nextLease = new Date(Date.now() + safeLease * 1000).toISOString();

  const admin = createSupabaseAdminClient();
  if (admin) {
    let q = admin
      .from('agent_tasks')
      .update({ lease_expires_at: nextLease, updated_at: ts })
      .eq('id', existing.id)
      .eq('workspace_id', params.workspaceId)
      .eq('agent_id', params.agentId)
      .in('status', ['claimed', 'processing', 'waiting_for_input', 'waiting_for_approval']);
    if (existing.lease_token) {
      q = q.eq('lease_token', existing.lease_token).eq('lease_version', existing.lease_version);
    }
    const { data: updatedRemote, error } = await q.select('*').maybeSingle();
    if (error && (error as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        status: 503,
        code: 'SUPABASE_PERSISTENCE_ERROR',
        error: `Gagal memperpanjang lease tugas di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
      };
    }
    if (!error && !updatedRemote) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_TASK_LEASE',
        error: 'Lease tugas telah berubah atau tugas sudah dialihkan ke worker lain.',
      };
    }
    if (updatedRemote) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(updatedRemote as Record<string, unknown>));
      await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId, isHeartbeat: true });
      return { ok: true, task: mapTaskRow(updatedRemote as Record<string, unknown>) };
    }
  }

  const upd = db
    .prepare(
      `UPDATE agent_tasks
       SET lease_expires_at = ?, updated_at = ?
       WHERE id = ? AND agent_id = ? AND (? IS NULL OR lease_token = ?)`
    )
    .run(nextLease, ts, existing.id, params.agentId, existing.lease_token, existing.lease_token);
  if (Number(upd.changes) === 0) {
    return { ok: false, status: 409, error: 'Lease tugas telah berubah.', code: 'STALE_TASK_LEASE' };
  }

  await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId, isHeartbeat: true });
  const updated = (await getAgentTaskForAgent(params.workspaceId, params.agentId, existing.id))!;
  return { ok: true, task: updated };
}

export async function requestAgentTaskInput(params: {
  workspaceId: string;
  agentId: string;
  taskId: string;
  question: string;
  leaseToken?: string | null;
  workerId?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<{ ok: true; task: AgentTaskRecord } | { ok: false; status: number; error: string; code: string }> {
  const existing = await getAgentTaskForAgent(params.workspaceId, params.agentId, params.taskId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Task tidak ditemukan atau bukan milik agen ini.', code: 'TASK_NOT_FOUND' };
  }
  if (existing.status === 'cancelled') {
    return { ok: false, status: 409, error: 'Task telah dibatalkan.', code: 'TASK_CANCELLED' };
  }
  if (existing.status === 'completed' || existing.status === 'failed') {
    return { ok: false, status: 409, error: `Task sudah berstatus terminal (${existing.status}).`, code: 'TASK_TERMINAL' };
  }
  const leaseCheck = verifyTaskLeaseOwnership(existing, params);
  if (!leaseCheck.ok) return leaseCheck;

  const ts = nowIso();
  const mergedPayload = {
    ...existing.result_payload,
    requested_input_question: params.question,
    ...(params.metadata || {}),
  };

  const admin = createSupabaseAdminClient();
  if (admin) {
    let q = admin
      .from('agent_tasks')
      .update({
        status: 'waiting_for_input',
        progress_message: params.question,
        result_payload: mergedPayload,
        lease_expires_at: null,
        updated_at: ts,
      })
      .eq('id', existing.id)
      .eq('workspace_id', params.workspaceId)
      .eq('agent_id', params.agentId)
      .in('status', ['claimed', 'processing', 'waiting_for_input']);
    if (existing.lease_token) {
      q = q.eq('lease_token', existing.lease_token).eq('lease_version', existing.lease_version);
    }
    const { data: updatedRemote, error } = await q.select('*').maybeSingle();
    if (error && (error as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        status: 503,
        code: 'SUPABASE_PERSISTENCE_ERROR',
        error: `Gagal menyimpan permintaan input di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
      };
    }
    if (!error && !updatedRemote) {
      return { ok: false, status: 409, error: 'Lease tugas telah berubah atau tugas dibatalkan.', code: 'STALE_TASK_LEASE' };
    }
    if (updatedRemote) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(updatedRemote as Record<string, unknown>));
      await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId });
      return { ok: true, task: mapTaskRow(updatedRemote as Record<string, unknown>) };
    }
  }

  db.prepare(
    `UPDATE agent_tasks
     SET status = 'waiting_for_input',
         progress_message = ?,
         result_payload_json = ?,
         lease_expires_at = NULL,
         updated_at = ?
     WHERE id = ? AND agent_id = ?`
  ).run(params.question, JSON.stringify(mergedPayload), ts, existing.id, params.agentId);

  await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId });
  const updated = (await getAgentTaskForAgent(params.workspaceId, params.agentId, existing.id))!;
  return { ok: true, task: updated };
}

export async function completeAgentTask(params: {
  workspaceId: string;
  agentId: string;
  taskId: string;
  resultText: string;
  resultPayload?: Record<string, unknown>;
  usageMetrics?: Record<string, unknown> | null;
  leaseToken?: string | null;
  workerId?: string | null;
}): Promise<{ ok: true; task: AgentTaskRecord; alreadyCompleted?: boolean } | { ok: false; status: number; error: string; code: string }> {
  const existing = await getAgentTaskForAgent(params.workspaceId, params.agentId, params.taskId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Task tidak ditemukan atau bukan milik agen ini.', code: 'TASK_NOT_FOUND' };
  }
  if (existing.status === 'completed') {
    // Allow idempotent replay only for the owning worker/lease (reject stale worker with different lease token)
    if (existing.lease_token && params.leaseToken && !timingSafeTokenEqual(params.leaseToken.trim(), existing.lease_token)) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_TASK_LEASE',
        error: 'Tugas sudah diselesaikan oleh lease/worker lain.',
      };
    }
    return { ok: true, task: existing, alreadyCompleted: true };
  }
  if (existing.status === 'cancelled') {
    return { ok: false, status: 409, error: 'Task telah dibatalkan.', code: 'TASK_CANCELLED' };
  }
  if (existing.status === 'pending') {
    return { ok: false, status: 409, error: 'Task belum diklaim oleh worker.', code: 'STALE_TASK_LEASE' };
  }
  const leaseCheck = verifyTaskLeaseOwnership(existing, params);
  if (!leaseCheck.ok) return leaseCheck;

  const ts = nowIso();
  const payload = {
    ...existing.result_payload,
    ...(params.resultPayload || {}),
  };
  const usageMetrics =
    params.usageMetrics && typeof params.usageMetrics === 'object'
      ? { ...existing.usage_metrics, ...params.usageMetrics }
      : existing.usage_metrics;

  const admin = createSupabaseAdminClient();
  if (admin) {
    const updatePatch: Record<string, unknown> = {
      status: 'completed',
      progress_pct: 100,
      progress_message: 'Selesai',
      result_text: params.resultText,
      result_payload: payload,
      lease_expires_at: null,
      completed_at: ts,
      updated_at: ts,
    };
    if (params.usageMetrics && typeof params.usageMetrics === 'object') {
      updatePatch.usage_metrics = usageMetrics;
    }
    const buildQuery = (patchObj: Record<string, unknown>) => {
      let q = admin
        .from('agent_tasks')
        .update(patchObj)
        .eq('id', existing.id)
        .eq('workspace_id', params.workspaceId)
        .eq('agent_id', params.agentId)
        .in('status', ['claimed', 'processing', 'waiting_for_input', 'waiting_for_approval']);
      if (existing.lease_token) {
        q = q.eq('lease_token', existing.lease_token).eq('lease_version', existing.lease_version);
      }
      return q;
    };
    let { data: updatedRemote, error } = await buildQuery(updatePatch).select('*').maybeSingle();
    if (error && /usage_metrics/i.test(error.message || '')) {
      delete updatePatch.usage_metrics;
      const retry = await buildQuery(updatePatch).select('*').maybeSingle();
      updatedRemote = retry.data;
      error = retry.error;
    }
    if (error && (error as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        status: 503,
        code: 'SUPABASE_PERSISTENCE_ERROR',
        error: `Gagal menyimpan penyelesaian tugas ke Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
      };
    }
    if (!error && !updatedRemote) {
      const latest = await getAgentTaskForAgent(params.workspaceId, params.agentId, existing.id);
      if (latest?.status === 'completed') {
        if (latest.lease_token && params.leaseToken && !timingSafeTokenEqual(params.leaseToken.trim(), latest.lease_token)) {
          return { ok: false, status: 409, code: 'STALE_TASK_LEASE', error: 'Tugas sudah diselesaikan oleh worker lain.' };
        }
        return { ok: true, task: latest, alreadyCompleted: true };
      }
      if (latest?.status === 'cancelled') {
        return { ok: false, status: 409, error: 'Task telah dibatalkan.', code: 'TASK_CANCELLED' };
      }
      return {
        ok: false,
        status: 409,
        code: 'STALE_TASK_LEASE',
        error: 'Lease tugas sudah kedaluwarsa atau diambil alih oleh worker lain.',
      };
    }
    if (updatedRemote) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(updatedRemote as Record<string, unknown>));
      await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId });
      return { ok: true, task: mapTaskRow(updatedRemote as Record<string, unknown>) };
    }
  }

  const upd = db
    .prepare(
      `UPDATE agent_tasks
       SET status = 'completed',
           progress_pct = 100,
           progress_message = 'Selesai',
           result_text = ?,
           result_payload_json = ?,
           lease_expires_at = NULL,
           completed_at = ?,
           updated_at = ?
       WHERE id = ? AND agent_id = ?
         AND status IN ('claimed', 'processing', 'waiting_for_input', 'waiting_for_approval')
         AND (? IS NULL OR lease_token = ?)`
    )
    .run(
      params.resultText,
      JSON.stringify(payload),
      ts,
      ts,
      existing.id,
      params.agentId,
      existing.lease_token,
      existing.lease_token
    );
  if (Number(upd.changes) === 0) {
    return { ok: false, status: 409, error: 'Lease tugas telah berubah atau sudah diselesaikan.', code: 'STALE_TASK_LEASE' };
  }

  await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId });
  const updated = (await getAgentTaskForAgent(params.workspaceId, params.agentId, existing.id))!;
  return { ok: true, task: updated };
}

export async function failAgentTask(params: {
  workspaceId: string;
  agentId: string;
  taskId: string;
  errorCode?: string;
  errorMessage: string;
  retryable?: boolean;
  leaseToken?: string | null;
  workerId?: string | null;
}): Promise<{ ok: true; task: AgentTaskRecord; requeued: boolean } | { ok: false; status: number; error: string; code: string }> {
  const existing = await getAgentTaskForAgent(params.workspaceId, params.agentId, params.taskId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Task tidak ditemukan atau bukan milik agen ini.', code: 'TASK_NOT_FOUND' };
  }
  if (existing.status === 'cancelled' || existing.status === 'completed') {
    return { ok: false, status: 409, error: `Task sudah berstatus ${existing.status}.`, code: 'TASK_TERMINAL' };
  }
  const leaseCheck = verifyTaskLeaseOwnership(existing, params);
  if (!leaseCheck.ok) return leaseCheck;

  const ts = nowIso();
  const shouldRequeue = Boolean(params.retryable) && existing.attempt_count < existing.max_attempts;
  const nextStatus: AgentTaskStatus = shouldRequeue ? 'pending' : 'failed';
  const errCode = params.errorCode || 'AGENT_TASK_ERROR';

  const admin = createSupabaseAdminClient();
  if (admin) {
    let q = admin
      .from('agent_tasks')
      .update({
        status: nextStatus,
        error_code: errCode,
        error_message: params.errorMessage,
        claimed_by: null,
        lease_expires_at: null,
        lease_token: null,
        lease_version: existing.lease_version + 1,
        completed_at: shouldRequeue ? null : ts,
        updated_at: ts,
      })
      .eq('id', existing.id)
      .eq('workspace_id', params.workspaceId)
      .eq('agent_id', params.agentId)
      .not('status', 'in', '("completed","cancelled")');
    if (existing.lease_token) {
      q = q.eq('lease_token', existing.lease_token).eq('lease_version', existing.lease_version);
    }
    const { data: updatedRemote, error } = await q.select('*').maybeSingle();
    if (error && (error as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        status: 503,
        code: 'SUPABASE_PERSISTENCE_ERROR',
        error: `Gagal menyimpan status gagal tugas ke Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
      };
    }
    if (!error && !updatedRemote) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_TASK_LEASE',
        error: 'Lease tugas telah berubah atau sudah diambil worker lain.',
      };
    }
    if (updatedRemote) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(updatedRemote as Record<string, unknown>));
      await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId });
      return { ok: true, task: mapTaskRow(updatedRemote as Record<string, unknown>), requeued: shouldRequeue };
    }
  }

  db.prepare(
    `UPDATE agent_tasks
     SET status = ?,
         error_code = ?,
         error_message = ?,
         claimed_by = NULL,
         lease_expires_at = NULL,
         lease_token = NULL,
         lease_version = COALESCE(lease_version, 0) + 1,
         completed_at = ?,
         updated_at = ?
     WHERE id = ? AND agent_id = ?`
  ).run(
    nextStatus,
    errCode,
    params.errorMessage,
    shouldRequeue ? null : ts,
    ts,
    existing.id,
    params.agentId
  );

  await touchAgentActivity({ workspaceId: params.workspaceId, agentId: params.agentId });
  const updated = (await getAgentTaskForAgent(params.workspaceId, params.agentId, existing.id))!;
  return { ok: true, task: updated, requeued: shouldRequeue };
}

export async function cancelAgentTask(params: {
  workspaceId: string;
  taskId: string;
  agentId?: string;
  reason?: string;
}): Promise<{ ok: true; task: AgentTaskRecord } | { ok: false; status: number; error: string }> {
  const existing = params.agentId
    ? await getAgentTaskForAgent(params.workspaceId, params.agentId, params.taskId)
    : await getAgentTaskByIdWorkspace(params.workspaceId, params.taskId);

  if (!existing) {
    return { ok: false, status: 404, error: 'Task tidak ditemukan.' };
  }
  if (existing.status === 'completed' || existing.status === 'cancelled') {
    return { ok: true, task: existing };
  }

  const ts = nowIso();
  const reason = params.reason || 'Dibatalkan oleh administrator.';
  const admin = createSupabaseAdminClient();

  if (admin) {
    const { data: updatedRemote, error } = await admin
      .from('agent_tasks')
      .update({
        status: 'cancelled',
        error_code: 'CANCELLED',
        error_message: reason,
        lease_expires_at: null,
        lease_token: null,
        lease_version: existing.lease_version + 1,
        cancelled_at: ts,
        updated_at: ts,
      })
      .eq('id', existing.id)
      .eq('workspace_id', params.workspaceId)
      .not('status', 'in', '("completed","cancelled")')
      .select('*')
      .maybeSingle();

    if (error && (error as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        status: 503,
        error: `Gagal membatalkan tugas di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
      };
    }
    if (updatedRemote) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(updatedRemote as Record<string, unknown>));
      return { ok: true, task: mapTaskRow(updatedRemote as Record<string, unknown>) };
    }
    const latest = await getAgentTaskByIdWorkspace(params.workspaceId, existing.id);
    if (latest) return { ok: true, task: latest };
  }

  db.prepare(
    `UPDATE agent_tasks
     SET status = 'cancelled',
         error_code = 'CANCELLED',
         error_message = ?,
         lease_expires_at = NULL,
         lease_token = NULL,
         lease_version = COALESCE(lease_version, 0) + 1,
         cancelled_at = ?,
         updated_at = ?
     WHERE id = ? AND workspace_id = ? AND status NOT IN ('completed', 'cancelled')`
  ).run(reason, ts, ts, existing.id, params.workspaceId);

  const updated = (await getAgentTaskByIdWorkspace(params.workspaceId, existing.id))!;
  return { ok: true, task: updated };
}

export async function retryAgentTaskAdmin(params: {
  workspaceId: string;
  taskId: string;
}): Promise<{ ok: true; task: AgentTaskRecord } | { ok: false; status: number; error: string }> {
  const existing = await getAgentTaskByIdWorkspace(params.workspaceId, params.taskId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Task tidak ditemukan.' };
  }
  if (!['failed', 'cancelled', 'waiting_for_input'].includes(existing.status)) {
    return { ok: false, status: 409, error: `Task dengan status ${existing.status} tidak dapat diulang.` };
  }

  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data: updatedRemote, error } = await admin
      .from('agent_tasks')
      .update({
        status: 'pending',
        attempt_count: 0,
        claimed_by: null,
        claimed_at: null,
        lease_expires_at: null,
        lease_token: null,
        lease_version: existing.lease_version + 1,
        progress_pct: 0,
        progress_message: 'Diantrekan ulang oleh admin',
        error_code: null,
        error_message: null,
        completed_at: null,
        cancelled_at: null,
        updated_at: ts,
      })
      .eq('id', existing.id)
      .eq('workspace_id', params.workspaceId)
      .in('status', ['failed', 'cancelled', 'waiting_for_input'])
      .select('*')
      .maybeSingle();

    if (error && (error as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        status: 503,
        error: `Gagal mengantrekan ulang tugas di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
      };
    }
    if (!error && !updatedRemote) {
      return { ok: false, status: 409, error: 'Status tugas sudah berubah sehingga tidak dapat diulang bersamaan.' };
    }
    if (updatedRemote) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(updatedRemote as Record<string, unknown>));
      return { ok: true, task: mapTaskRow(updatedRemote as Record<string, unknown>) };
    }
  }

  const upd = db
    .prepare(
      `UPDATE agent_tasks
       SET status = 'pending',
           attempt_count = 0,
           claimed_by = NULL,
           claimed_at = NULL,
           lease_expires_at = NULL,
           lease_token = NULL,
           lease_version = COALESCE(lease_version, 0) + 1,
           progress_pct = 0,
           progress_message = 'Diantrekan ulang oleh admin',
           error_code = NULL,
           error_message = NULL,
           completed_at = NULL,
           cancelled_at = NULL,
           updated_at = ?
       WHERE id = ? AND workspace_id = ? AND status IN ('failed', 'cancelled', 'waiting_for_input')`
    )
    .run(ts, existing.id, params.workspaceId);

  if (Number(upd.changes) === 0) {
    return { ok: false, status: 409, error: 'Task tidak lagi dalam status yang dapat diulang.' };
  }

  const updated = (await getAgentTaskByIdWorkspace(params.workspaceId, existing.id))!;
  return { ok: true, task: updated };
}

// ============================================================================
// 3. CRYPTOGRAPHICALLY BOUND PUBLISHING APPROVALS
// ============================================================================

export function computeApprovalPayloadHash(params: {
  workspaceId: string;
  agentId: string;
  mediaAssetId: string;
  caption: string;
  hashtags: string;
  accountIds: string[];
  scheduleMode: 'now' | 'scheduled';
  scheduledAt: string | null;
  privacyStatus: string;
}): string {
  const canonical = JSON.stringify({
    workspaceId: params.workspaceId,
    agentId: params.agentId,
    mediaAssetId: params.mediaAssetId,
    caption: params.caption.trim(),
    hashtags: normalizeAndDeduplicateHashtags(params.hashtags).normalizedString,
    accountIds: Array.from(new Set(params.accountIds)).sort(),
    scheduleMode: params.scheduleMode,
    scheduledAt: params.scheduledAt ? normalizeUtcIso(params.scheduledAt) : null,
    privacyStatus: params.privacyStatus || 'public',
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export async function createTelegramPublishingApproval(params: {
  workspaceId: string;
  agentId: string;
  taskId?: string | null;
  mediaAssetId: string;
  contentItemId?: string | null;
  batchId?: string | null;
  mediaVersionNumber?: number | null;
  telegramChatId: string;
  telegramUserId?: string | null;
  caption: string;
  hashtags: string;
  accountIds?: string[];
  accountGroupIds?: string[];
  scheduleMode?: 'now' | 'scheduled';
  scheduledAt?: string | null;
  privacyStatus?: string;
  ttlMinutes?: number;
}): Promise<
  | {
      ok: true;
      approval: TelegramPublishingApprovalRecord;
      media: { id: string; original_filename: string; title: string | null };
      accounts: Array<{ id: string; platform: string; display_name: string }>;
    }
  | { ok: false; status: number; error: string; code: string }
> {
  // Authoritative cold-start hydration of workspace, agent, groups, accounts, OAuth creds, and target media asset
  await Promise.all([
    ensureApiKeyRuntimeHydrated(params.workspaceId),
    refreshSingleMediaAssetFromSupabase(params.workspaceId, params.mediaAssetId).catch(() => undefined),
  ]);

  const agent = getWorkspaceAgent(params.workspaceId, params.agentId);
  if (!agent || !agent.is_enabled || agent.archived_at) {
    return { ok: false, status: 403, error: 'Agen tidak aktif atau tidak ditemukan.', code: 'AGENT_INACTIVE' };
  }

  // Validate media asset belongs to workspace & agent (if tagged to another agent, deny)
  const asset = db
    .prepare(
      `SELECT id, original_filename, title, agent_id, status, storage_status, deleted_at
       FROM media_assets WHERE workspace_id = ? AND id = ? LIMIT 1`
    )
    .get(params.workspaceId, params.mediaAssetId) as
    | {
        id: string;
        original_filename: string;
        title: string | null;
        agent_id: string | null;
        status: string;
        storage_status: string;
        deleted_at: string | null;
      }
    | undefined;

  if (!asset || asset.deleted_at || asset.storage_status === 'deleted') {
    return { ok: false, status: 404, error: 'Media asset tidak ditemukan atau telah dihapus.', code: 'MEDIA_NOT_FOUND' };
  }
  if (asset.agent_id && asset.agent_id !== params.agentId) {
    return { ok: false, status: 403, error: 'Agen tidak memiliki akses ke media asset milik agen lain.', code: 'MEDIA_FORBIDDEN' };
  }

  // Resolve requested accounts from accountIds + accountGroupIds and enforce agent permissions strictly
  const requestedSet = new Set<string>(params.accountIds || []);
  for (const grpId of params.accountGroupIds || []) {
    const members = db
      .prepare(
        `SELECT m.social_account_id
         FROM account_group_members m
         JOIN account_groups g ON g.id = m.group_id
         WHERE g.workspace_id = ? AND g.id = ? AND g.archived_at IS NULL`
      )
      .all(params.workspaceId, grpId) as Array<{ social_account_id: string }>;
    for (const m of members) requestedSet.add(m.social_account_id);
  }

  const allowedSet = new Set(resolveAgentAllowedAccounts(params.workspaceId, agent));
  if (requestedSet.size === 0) {
    for (const id of allowedSet) requestedSet.add(id);
  }

  const requestedIds = Array.from(requestedSet);
  if (requestedIds.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'Tidak ada akun tujuan yang diizinkan untuk agen ini.',
      code: 'NO_TARGET_ACCOUNTS',
    };
  }

  const unauthorized = requestedIds.filter((id) => !allowedSet.has(id));
  if (unauthorized.length > 0) {
    return {
      ok: false,
      status: 403,
      error: 'Agen tidak memiliki izin untuk menerbitkan ke salah satu atau lebih akun tujuan yang diminta.',
      code: 'ACCOUNT_FORBIDDEN',
    };
  }

  const accounts = db
    .prepare(
      `SELECT id, platform, display_name FROM social_accounts
       WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${requestedIds.map(() => '?').join(',')})`
    )
    .all(params.workspaceId, ...requestedIds) as Array<{
    id: string;
    platform: string;
    display_name: string;
  }>;

  if (accounts.length === 0) {
    return { ok: false, status: 400, error: 'Akun sosial target tidak valid.', code: 'INVALID_ACCOUNTS' };
  }

  const scheduleMode: 'now' | 'scheduled' = params.scheduleMode === 'scheduled' ? 'scheduled' : 'now';
  const normalizedScheduledAt =
    scheduleMode === 'scheduled' && params.scheduledAt ? normalizeUtcIso(params.scheduledAt) : null;
  if (scheduleMode === 'scheduled' && !normalizedScheduledAt) {
    return { ok: false, status: 400, error: 'scheduledAt wajib diisi dalam format ISO-8601 untuk mode scheduled.', code: 'INVALID_SCHEDULE' };
  }

  const caption = (params.caption || '').trim();
  const hashtags = normalizeAndDeduplicateHashtags(params.hashtags || '').normalizedString;
  const privacyStatus = params.privacyStatus || 'public';
  const dedupAccountIds = accounts.map((a) => a.id).sort();

  const payloadHash = computeApprovalPayloadHash({
    workspaceId: params.workspaceId,
    agentId: params.agentId,
    mediaAssetId: asset.id,
    caption,
    hashtags,
    accountIds: dedupAccountIds,
    scheduleMode,
    scheduledAt: normalizedScheduledAt,
    privacyStatus,
  });

  const id = newId();
  const ts = nowIso();
  const ttlMins = Math.max(5, Math.min(1440, params.ttlMinutes ?? 60));
  const expiresAt = new Date(Date.now() + ttlMins * 60 * 1000).toISOString();

  const remotePayload: Record<string, unknown> = {
    id,
    workspace_id: params.workspaceId,
    agent_id: params.agentId,
    task_id: params.taskId ?? null,
    media_asset_id: asset.id,
    telegram_chat_id: params.telegramChatId,
    telegram_user_id: params.telegramUserId ?? null,
    caption,
    hashtags,
    account_ids: dedupAccountIds,
    schedule_mode: scheduleMode,
    scheduled_at: normalizedScheduledAt,
    privacy_status: privacyStatus,
    payload_hash: payloadHash,
    status: 'pending',
    expires_at: expiresAt,
    created_at: ts,
    updated_at: ts,
  };
  if (params.contentItemId) remotePayload.content_item_id = params.contentItemId;
  if (params.batchId) remotePayload.batch_id = params.batchId;
  if (params.mediaVersionNumber !== undefined && params.mediaVersionNumber !== null) {
    remotePayload.media_version_number = params.mediaVersionNumber;
  }

  // Persist authoritatively to Supabase BEFORE reporting success (works across Vercel instances)
  const admin = createSupabaseAdminClient();
  if (admin) {
    let { data: insertedApproval, error: insErr } = await admin
      .from('telegram_publishing_approvals')
      .insert(remotePayload)
      .select('*')
      .single();
    if (insErr && /content_item_id|batch_id|media_version_number/i.test(insErr.message || '')) {
      delete remotePayload.content_item_id;
      delete remotePayload.batch_id;
      delete remotePayload.media_version_number;
      const retry = await admin.from('telegram_publishing_approvals').insert(remotePayload).select('*').single();
      insertedApproval = retry.data;
      insErr = retry.error;
    }
    if (insErr && (insErr as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        status: 503,
        code: 'SUPABASE_PERSISTENCE_ERROR',
        error: `Gagal menyimpan permintaan persetujuan ke Supabase: ${sanitizeSupabaseErrorMessage(insErr.message)}`,
      };
    }
    if (insertedApproval) {
      mirrorLocallyWithoutFk(() =>
        hydrateTelegramPublishingApprovalLocally(insertedApproval as Record<string, unknown>)
      );
    }

    if (params.taskId) {
      const { error: taskErr } = await admin
        .from('agent_tasks')
        .update({
          status: 'waiting_for_approval',
          progress_message: 'Menunggu persetujuan publikasi di Telegram',
          lease_expires_at: null,
          updated_at: ts,
        })
        .eq('id', params.taskId)
        .eq('workspace_id', params.workspaceId)
        .eq('agent_id', params.agentId);
      if (taskErr && (taskErr as { code?: string }).code !== '42P01') {
        console.warn('[AgentTasks] Failed to update task status to waiting_for_approval:', taskErr.message);
      }
    }
  } else {
    mirrorLocallyWithoutFk(() => {
      db.prepare(
        `INSERT INTO telegram_publishing_approvals (
          id, workspace_id, agent_id, task_id, media_asset_id,
          telegram_chat_id, telegram_user_id, telegram_message_id,
          caption, hashtags, account_ids_json, schedule_mode, scheduled_at,
          privacy_status, payload_hash, status, expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
      ).run(
        id,
        params.workspaceId,
        params.agentId,
        params.taskId ?? null,
        asset.id,
        params.telegramChatId,
        params.telegramUserId ?? null,
        caption,
        hashtags,
        JSON.stringify(dedupAccountIds),
        scheduleMode,
        normalizedScheduledAt,
        privacyStatus,
        payloadHash,
        expiresAt,
        ts,
        ts
      );
    });
  }

  if (params.taskId) {
    db.prepare(
      `UPDATE agent_tasks
       SET status = 'waiting_for_approval',
           progress_message = 'Menunggu persetujuan publikasi di Telegram',
           lease_expires_at = NULL,
           updated_at = ?
       WHERE id = ? AND agent_id = ?`
    ).run(ts, params.taskId, params.agentId);
  }

  const row = db
    .prepare(`SELECT * FROM telegram_publishing_approvals WHERE id = ?`)
    .get(id) as Record<string, unknown>;

  return {
    ok: true,
    approval: mapApprovalRow(row),
    media: { id: asset.id, original_filename: asset.original_filename, title: asset.title },
    accounts,
  };
}

export async function setApprovalTelegramMessageId(
  approvalId: string,
  messageId: number
): Promise<void> {
  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      await admin
        .from('telegram_publishing_approvals')
        .update({ telegram_message_id: messageId, updated_at: ts })
        .eq('id', approvalId);
    } catch {
      // non-blocking metadata update
    }
  }
  db.prepare(
    `UPDATE telegram_publishing_approvals SET telegram_message_id = ?, updated_at = ? WHERE id = ?`
  ).run(messageId, ts, approvalId);
}

export async function decideTelegramPublishingApproval(params: {
  workspaceId: string;
  approvalId: string;
  decision: 'approve' | 'reject';
  telegramChatId: string;
  telegramUserId: string;
}): Promise<
  | {
      ok: true;
      status: 'approved' | 'rejected';
      approval: TelegramPublishingApprovalRecord;
      postId?: string;
      jobCount?: number;
      accountNames?: string[];
    }
  | { ok: false; code: string; error: string }
> {
  // CRITICAL SERVERLESS FIX: Hydrate authoritative approval + all dependencies directly from Supabase
  // so approval cards created on Instance A work reliably when clicked on Instance B!
  const hydrated = await ensureApprovalContextHydrated(params.workspaceId, params.approvalId);
  if (hydrated.fetchError) {
    return {
      ok: false,
      code: 'SUPABASE_READ_ERROR',
      error: `Gagal memuat permintaan persetujuan dari Supabase: ${hydrated.fetchError}`,
    };
  }
  if (hydrated.checked && !hydrated.found) {
    return { ok: false, code: 'APPROVAL_NOT_FOUND', error: 'Permintaan persetujuan tidak ditemukan.' };
  }

  const row = db
    .prepare(`SELECT * FROM telegram_publishing_approvals WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.approvalId) as Record<string, unknown> | undefined;

  if (!row) {
    return { ok: false, code: 'APPROVAL_NOT_FOUND', error: 'Permintaan persetujuan tidak ditemukan.' };
  }

  const approval = mapApprovalRow(row);
  const ts = nowIso();
  const admin = createSupabaseAdminClient();

  // Ownership check: callback must come from the same Telegram chat (and user if bound)
  if (approval.telegram_chat_id !== params.telegramChatId) {
    return { ok: false, code: 'APPROVAL_CHAT_MISMATCH', error: 'Persetujuan ini tidak berlaku untuk chat ini.' };
  }
  if (approval.telegram_user_id && approval.telegram_user_id !== params.telegramUserId) {
    return { ok: false, code: 'APPROVAL_USER_MISMATCH', error: 'Hanya pengguna yang berwenang yang dapat menyetujui publikasi ini.' };
  }

  if (approval.status !== 'pending') {
    return {
      ok: false,
      code: 'APPROVAL_ALREADY_DECIDED',
      error: `Permintaan persetujuan ini sudah diproses (status: ${approval.status}).`,
    };
  }

  // Expiry check
  if (new Date(approval.expires_at).getTime() <= Date.now()) {
    if (admin) {
      await admin
        .from('telegram_publishing_approvals')
        .update({ status: 'expired', updated_at: ts })
        .eq('id', approval.id)
        .eq('workspace_id', params.workspaceId)
        .eq('status', 'pending');
    }
    db.prepare(
      `UPDATE telegram_publishing_approvals SET status = 'expired', updated_at = ? WHERE id = ?`
    ).run(ts, approval.id);
    return { ok: false, code: 'APPROVAL_EXPIRED', error: 'Tombol persetujuan sudah kedaluwarsa. Minta agen membuat persetujuan baru.' };
  }

  // Cryptographic payload binding check (blocks modified/tampered approval records)
  const expectedHash = computeApprovalPayloadHash({
    workspaceId: approval.workspace_id,
    agentId: approval.agent_id,
    mediaAssetId: approval.media_asset_id,
    caption: approval.caption,
    hashtags: approval.hashtags,
    accountIds: approval.account_ids,
    scheduleMode: approval.schedule_mode,
    scheduledAt: approval.scheduled_at,
    privacyStatus: approval.privacy_status,
  });

  if (!timingSafeTokenEqual(approval.payload_hash, expectedHash)) {
    return {
      ok: false,
      code: 'APPROVAL_PAYLOAD_TAMPERED',
      error: 'Integritas payload persetujuan tidak valid (konten berubah setelah permintaan dibuat). Publikasi dibatalkan.',
    };
  }

  if (params.decision === 'reject') {
    if (admin) {
      const { data: rejectedRemote, error: rejErr } = await admin
        .from('telegram_publishing_approvals')
        .update({
          status: 'rejected',
          decided_by_telegram_user_id: params.telegramUserId,
          decided_at: ts,
          updated_at: ts,
        })
        .eq('id', approval.id)
        .eq('workspace_id', params.workspaceId)
        .eq('status', 'pending')
        .select('*')
        .maybeSingle();

      if (rejErr && (rejErr as { code?: string }).code !== '42P01') {
        return {
          ok: false,
          code: 'SUPABASE_PERSISTENCE_ERROR',
          error: `Gagal menyimpan penolakan persetujuan di Supabase: ${sanitizeSupabaseErrorMessage(rejErr.message)}`,
        };
      }
      if (!rejErr && !rejectedRemote) {
        return {
          ok: false,
          code: 'APPROVAL_ALREADY_DECIDED',
          error: 'Permintaan persetujuan ini sudah diproses sebelumnya.',
        };
      }
      if (rejectedRemote) {
        mirrorLocallyWithoutFk(() =>
          hydrateTelegramPublishingApprovalLocally(rejectedRemote as Record<string, unknown>)
        );
      }
    } else {
      const rejUpd = db
        .prepare(
          `UPDATE telegram_publishing_approvals
           SET status = 'rejected', decided_by_telegram_user_id = ?, decided_at = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ? AND status = 'pending'`
        )
        .run(params.telegramUserId, ts, ts, approval.id, params.workspaceId);
      if (Number(rejUpd.changes) === 0) {
        return {
          ok: false,
          code: 'APPROVAL_ALREADY_DECIDED',
          error: 'Permintaan persetujuan ini sudah diproses sebelumnya.',
        };
      }
    }

    if (approval.task_id) {
      if (admin) {
        await admin
          .from('agent_tasks')
          .update({
            status: 'cancelled',
            error_code: 'APPROVAL_REJECTED',
            error_message: 'Publikasi ditolak pengguna di Telegram',
            lease_expires_at: null,
            lease_token: null,
            cancelled_at: ts,
            updated_at: ts,
          })
          .eq('id', approval.task_id)
          .eq('workspace_id', params.workspaceId);
      }
      db.prepare(
        `UPDATE agent_tasks SET status = 'cancelled', error_code = 'APPROVAL_REJECTED', error_message = 'Publikasi ditolak pengguna di Telegram', lease_expires_at = NULL, lease_token = NULL, cancelled_at = ?, updated_at = ? WHERE id = ?`
      ).run(ts, ts, approval.task_id);
    }

    const updated = mapApprovalRow(
      db.prepare(`SELECT * FROM telegram_publishing_approvals WHERE id = ?`).get(approval.id) as Record<string, unknown>
    );
    return { ok: true, status: 'rejected', approval: updated };
  }

  // Authoritative atomic single-use CAS lock in Supabase FIRST ('pending' -> 'processing')
  // Prevents duplicate concurrent Telegram callbacks across Instance A & Instance B from EVER creating duplicate publish jobs!
  if (admin) {
    const { data: lockedRemote, error: lockErr } = await admin
      .from('telegram_publishing_approvals')
      .update({
        status: 'processing',
        decided_by_telegram_user_id: params.telegramUserId,
        updated_at: ts,
      })
      .eq('id', approval.id)
      .eq('workspace_id', params.workspaceId)
      .eq('status', 'pending')
      .gt('expires_at', ts)
      .select('*')
      .maybeSingle();

    if (lockErr && (lockErr as { code?: string }).code !== '42P01') {
      return {
        ok: false,
        code: 'SUPABASE_PERSISTENCE_ERROR',
        error: `Gagal mengunci persetujuan publikasi di Supabase: ${sanitizeSupabaseErrorMessage(lockErr.message)}`,
      };
    }
    if (!lockErr && !lockedRemote) {
      return {
        ok: false,
        code: 'APPROVAL_ALREADY_DECIDED',
        error: 'Permintaan persetujuan ini sudah dikonsumsi oleh klik sebelumnya atau sudah kedaluwarsa.',
      };
    }
    if (lockedRemote) {
      mirrorLocallyWithoutFk(() =>
        hydrateTelegramPublishingApprovalLocally(lockedRemote as Record<string, unknown>)
      );
    }
  } else {
    const lockUpd = db
      .prepare(
        `UPDATE telegram_publishing_approvals
         SET status = 'processing', decided_by_telegram_user_id = ?, updated_at = ?
         WHERE id = ? AND workspace_id = ? AND status = 'pending' AND expires_at > ?`
      )
      .run(params.telegramUserId, ts, approval.id, params.workspaceId, ts);

    if (Number(lockUpd.changes) === 0) {
      return {
        ok: false,
        code: 'APPROVAL_ALREADY_DECIDED',
        error: 'Permintaan persetujuan ini sudah diproses atau sedang diproses oleh klik sebelumnya.',
      };
    }
  }

  const markApprovalFailed = async (msg: string) => {
    const failTs = nowIso();
    if (admin) {
      await admin
        .from('telegram_publishing_approvals')
        .update({ status: 'failed', error_message: msg, updated_at: failTs })
        .eq('id', approval.id)
        .eq('workspace_id', params.workspaceId);
    }
    db.prepare(
      `UPDATE telegram_publishing_approvals SET status = 'failed', error_message = ?, updated_at = ? WHERE id = ?`
    ).run(msg, failTs, approval.id);
  };

  // Re-validate agent & account permissions right before creating real publish jobs
  const agent = getWorkspaceAgent(params.workspaceId, approval.agent_id);
  if (!agent || !agent.is_enabled || agent.archived_at) {
    await markApprovalFailed('Agen tidak aktif saat persetujuan diproses.');
    return { ok: false, code: 'AGENT_INACTIVE', error: 'Agen tidak aktif saat persetujuan diproses.' };
  }

  const allowedSet = new Set(resolveAgentAllowedAccounts(params.workspaceId, agent));
  if (approval.account_ids.some((id) => !allowedSet.has(id))) {
    await markApprovalFailed('Izin akun agen telah berubah; publikasi dibatalkan demi keamanan.');
    return {
      ok: false,
      code: 'ACCOUNT_FORBIDDEN',
      error: 'Izin akun agen telah berubah; publikasi dibatalkan demi keamanan.',
    };
  }

  const accounts = db
    .prepare(
      `SELECT id, platform, display_name, connection_status, metadata_json
       FROM social_accounts
       WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${approval.account_ids.map(() => '?').join(',')})`
    )
    .all(params.workspaceId, ...approval.account_ids) as Array<{
    id: string;
    platform: string;
    display_name: string;
    connection_status: string;
    metadata_json: string;
  }>;

  if (accounts.length === 0) {
    await markApprovalFailed('Akun sosial tujuan tidak lagi tersedia.');
    return { ok: false, code: 'ACCOUNTS_UNAVAILABLE', error: 'Akun sosial tujuan tidak lagi tersedia.' };
  }

  for (const acc of accounts) {
    const cfg = db
      .prepare(`SELECT is_enabled, status, config_metadata_json FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
      .get(params.workspaceId, acc.platform) as { is_enabled: number; status: string; config_metadata_json: string } | undefined;
    const effCfg = cfg ? resolveEffectiveIntegrationStatus(cfg.status, cfg.config_metadata_json) : 'Not Configured';
    if (!cfg || effCfg === 'Not Configured' || !cfg.is_enabled) {
      await markApprovalFailed(`Integrasi ${acc.platform} belum aktif.`);
      return { ok: false, code: 'INTEGRATION_DISABLED', error: `Integrasi ${acc.platform} belum aktif.` };
    }
    const elig = isAccountQueueEligible(acc.connection_status, acc.metadata_json);
    if (!elig.eligible) {
      await markApprovalFailed(`Akun ${acc.display_name} (${acc.platform}) berstatus ${elig.effectiveStatus}.`);
      return {
        ok: false,
        code: 'ACCOUNT_DISCONNECTED',
        error: `Akun ${acc.display_name} (${acc.platform}) berstatus ${elig.effectiveStatus}.`,
      };
    }
  }

  const asset = db
    .prepare(`SELECT id, title, original_filename FROM media_assets WHERE workspace_id = ? AND id = ? AND deleted_at IS NULL`)
    .get(params.workspaceId, approval.media_asset_id) as
    | { id: string; title: string | null; original_filename: string }
    | undefined;
  if (!asset) {
    await markApprovalFailed('Media asset tidak lagi tersedia.');
    return { ok: false, code: 'MEDIA_NOT_FOUND', error: 'Media asset tidak lagi tersedia.' };
  }

  const settings = db
    .prepare(`SELECT default_max_retries FROM app_settings WHERE workspace_id = ?`)
    .get(params.workspaceId) as { default_max_retries: number } | undefined;
  const maxRetries = settings?.default_max_retries ?? 3;

  const postId = newId();
  const baseTime =
    approval.schedule_mode === 'scheduled' && approval.scheduled_at
      ? new Date(approval.scheduled_at).getTime()
      : Date.now();
  const scheduledForIso = new Date(baseTime).toISOString();
  const resolvedTitle = deriveInternalTitle(
    approval.caption,
    approval.hashtags,
    asset.title || asset.original_filename
  );
  const postSourceType = agent.agent_type === 'muse_ai' ? 'muse_agent' : 'ai_agent';

  mirrorLocallyWithoutFk(() => {
    db.prepare(
      `INSERT INTO posts (
        id, workspace_id, media_asset_id, title, universal_caption, hashtags, tags, instructions_json,
        source_type, agent_id, api_key_id, schedule_mode, scheduled_at, idempotency_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, NULL, ?, ?, ?, ?, ?)`
    ).run(
      postId,
      params.workspaceId,
      asset.id,
      resolvedTitle,
      approval.caption,
      approval.hashtags,
      JSON.stringify({ approved_via: 'telegram', approval_id: approval.id, approved_by: params.telegramUserId }),
      postSourceType,
      approval.agent_id,
      approval.schedule_mode,
      approval.schedule_mode === 'scheduled' ? scheduledForIso : null,
      `tg-approval:${approval.id}`,
      ts,
      ts
    );

    for (const acc of accounts) {
      const targetId = newId();
      const jobId = newId();
      const jobStatus = approval.schedule_mode === 'scheduled' ? 'Scheduled' : 'Queued';

      db.prepare(
        `INSERT INTO post_targets (
          id, post_id, social_account_id, platform, custom_caption, privacy_status, created_at
        ) VALUES (?, ?, ?, ?, NULL, ?, ?)`
      ).run(targetId, postId, acc.id, acc.platform, approval.privacy_status, ts);

      db.prepare(
        `INSERT INTO publish_jobs (
          id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
          platform, agent_id, status, processing_stage, progress_pct, idempotency_key, retry_count, max_retries,
          scheduled_for, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, ?, ?)`
      ).run(
        jobId,
        params.workspaceId,
        postId,
        targetId,
        asset.id,
        acc.id,
        acc.platform,
        approval.agent_id,
        jobStatus,
        jobStatus,
        `tg-approval:${approval.id}:${acc.id}`,
        maxRetries,
        scheduledForIso,
        ts,
        ts
      );
    }

    db.prepare(`UPDATE media_assets SET status = 'in_use', updated_at = ? WHERE id = ?`).run(ts, asset.id);
  });

  // Authoritative persistence of post + targets + publish_jobs to Supabase BEFORE confirming approval!
  try {
    await persistNewPostAndJobsAuthoritative({
      workspaceId: params.workspaceId,
      postId,
      mediaAssetId: asset.id,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Gagal menyimpan job publikasi ke Supabase.';
    try {
      db.prepare(`DELETE FROM posts WHERE id = ?`).run(postId);
    } catch {
      // best-effort local rollback
    }
    await markApprovalFailed(errMsg);
    return {
      ok: false,
      code: 'PERSISTENCE_ERROR',
      error: `Gagal menyimpan antrean publikasi ke Supabase: ${errMsg}`,
    };
  }

  if (admin) {
    const { error: finErr } = await admin
      .from('telegram_publishing_approvals')
      .update({
        status: 'approved',
        decided_by_telegram_user_id: params.telegramUserId,
        decided_at: ts,
        post_id: postId,
        updated_at: ts,
      })
      .eq('id', approval.id)
      .eq('workspace_id', params.workspaceId);
    if (finErr && (finErr as { code?: string }).code !== '42P01') {
      console.warn('[AgentTasks] Approval final status update warning:', finErr.message);
    }
  }

  db.prepare(
    `UPDATE telegram_publishing_approvals
     SET status = 'approved', decided_by_telegram_user_id = ?, decided_at = ?, post_id = ?, updated_at = ?
     WHERE id = ?`
  ).run(params.telegramUserId, ts, postId, ts, approval.id);

  if (approval.task_id) {
    if (admin) {
      await admin
        .from('agent_tasks')
        .update({
          status: 'completed',
          progress_pct: 100,
          progress_message: 'Publikasi disetujui dan masuk antrean',
          lease_expires_at: null,
          completed_at: ts,
          updated_at: ts,
        })
        .eq('id', approval.task_id)
        .eq('workspace_id', params.workspaceId);
    }
    db.prepare(
      `UPDATE agent_tasks SET status = 'completed', progress_pct = 100, progress_message = 'Publikasi disetujui dan masuk antrean', lease_expires_at = NULL, completed_at = ?, updated_at = ? WHERE id = ?`
    ).run(ts, ts, approval.task_id);
  }

  const updated = mapApprovalRow(
    db.prepare(`SELECT * FROM telegram_publishing_approvals WHERE id = ?`).get(approval.id) as Record<string, unknown>
  );

  return {
    ok: true,
    status: 'approved',
    approval: updated,
    postId,
    jobCount: accounts.length,
    accountNames: accounts.map((a) => `${a.display_name} (${a.platform})`),
  };
}
