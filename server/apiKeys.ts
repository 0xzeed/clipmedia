import crypto from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { db, newId, nowIso } from './db.ts';
import { sha256Hex } from './crypto.ts';
import { getInfraStatus } from './config.ts';
import {
  classifyPostgrestError,
  createSupabaseAdminClient,
  createSupabaseUserClient,
  getSupabasePublicConfig,
  sanitizeSupabaseErrorMessage,
} from './supabase.ts';

export type ApiKeyStatus = 'active' | 'revoked' | 'expired';
export type ApiKeyFilterStatus = 'all' | ApiKeyStatus;

export const ALLOWED_API_KEY_SCOPES = [
  'media:write',
  'publish:write',
  'accounts:read',
  'jobs:read',
  'history:read',
] as const;

export interface ApiKeyRecord {
  id: string;
  workspace_id: string;
  agent_id: string | null;
  agent_name?: string | null;
  name: string;
  key_prefix: string;
  permissions_json: string;
  permissions: string[];
  allowed_group_ids_json: string;
  allowed_group_ids: string[];
  rate_limit_per_min: number;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
  status: ApiKeyStatus;
}

export interface ApiKeyCounts {
  all: number;
  active: number;
  revoked: number;
  expired: number;
}

export interface ApiActivityLogRecord {
  id: string;
  api_key_id: string | null;
  agent_id: string | null;
  agent_name: string | null;
  method: string;
  path: string;
  status_code: number;
  duration_ms: number | null;
  error_message: string | null;
  created_at: string;
  key_name: string | null;
  key_prefix: string | null;
  key_deleted: boolean;
}

export interface ApiKeyOperationError {
  ok: false;
  httpStatus: number;
  error: string;
  errorCode: string;
  errorCategory: string;
  errorSource: 'supabase' | 'backend';
}

export type ApiKeyOperationResult<T> = ({ ok: true } & T) | ApiKeyOperationError;

function safeJsonParseArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string');
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === 'string');
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return [];
}

export function computeApiKeyStatus(
  revokedAt: string | null | undefined,
  expiresAt: string | null | undefined,
  nowMs = Date.now()
): ApiKeyStatus {
  if (revokedAt) {
    return 'revoked';
  }
  if (expiresAt) {
    const expMs = new Date(expiresAt).getTime();
    if (Number.isFinite(expMs) && expMs <= nowMs) {
      return 'expired';
    }
  }
  return 'active';
}

function normalizeKeyRecord(raw: Record<string, unknown>, nowMs = Date.now()): ApiKeyRecord {
  const permissions = safeJsonParseArray(raw.permissions ?? raw.permissions_json);
  const allowedGroupIds = safeJsonParseArray(raw.allowed_group_ids ?? raw.allowed_group_ids_json);
  const revokedAt = typeof raw.revoked_at === 'string' && raw.revoked_at ? raw.revoked_at : null;
  const expiresAt = typeof raw.expires_at === 'string' && raw.expires_at ? raw.expires_at : null;
  const lastUsedAt = typeof raw.last_used_at === 'string' && raw.last_used_at ? raw.last_used_at : null;
  const agentId = typeof raw.agent_id === 'string' && raw.agent_id ? raw.agent_id : null;

  return {
    id: String(raw.id),
    workspace_id: String(raw.workspace_id),
    agent_id: agentId,
    agent_name: typeof raw.agent_name === 'string' ? raw.agent_name : null,
    name: String(raw.name || ''),
    key_prefix: String(raw.key_prefix || ''),
    permissions_json: JSON.stringify(permissions),
    permissions,
    allowed_group_ids_json: JSON.stringify(allowedGroupIds),
    allowed_group_ids: allowedGroupIds,
    rate_limit_per_min: Number(raw.rate_limit_per_min ?? 60),
    expires_at: expiresAt,
    last_used_at: lastUsedAt,
    revoked_at: revokedAt,
    created_at: String(raw.created_at || nowIso()),
    status: computeApiKeyStatus(revokedAt, expiresAt, nowMs),
  };
}

function computeCounts(keys: ApiKeyRecord[]): ApiKeyCounts {
  let active = 0;
  let revoked = 0;
  let expired = 0;
  for (const k of keys) {
    if (k.status === 'active') active += 1;
    else if (k.status === 'revoked') revoked += 1;
    else expired += 1;
  }
  return { all: keys.length, active, revoked, expired };
}

function isSupabasePrimaryStorageActive(): boolean {
  const infra = getInfraStatus();
  if (infra.supabaseConfigured) return true;
  const pub = getSupabasePublicConfig();
  return Boolean(pub.supabaseUrl && pub.supabaseAnonKey && pub.authConfigured);
}

/**
 * Resolves the Supabase client for Super Admin API key CRUD.
 * Prefers the authenticated user's JWT client so PostgreSQL GRANT & RLS policies
 * are actively enforced; falls back to server admin client only when the caller
 * authenticated via signed server cookie without a Supabase JWT header.
 */
function resolveSupabaseClientForApiKeys(userAccessToken?: string | null): {
  supabaseConfigured: boolean;
  client: SupabaseClient | null;
  mode: 'user_rls' | 'service_role' | 'local_only';
} {
  if (!isSupabasePrimaryStorageActive()) {
    return { supabaseConfigured: false, client: null, mode: 'local_only' };
  }

  const trimmedToken = (userAccessToken || '').trim();
  if (trimmedToken && trimmedToken.split('.').length === 3 && !trimmedToken.startsWith('sb_')) {
    const userClient = createSupabaseUserClient(trimmedToken);
    if (userClient) {
      return { supabaseConfigured: true, client: userClient, mode: 'user_rls' };
    }
  }

  const adminClient = createSupabaseAdminClient();
  if (adminClient) {
    return { supabaseConfigured: true, client: adminClient, mode: 'service_role' };
  }

  return { supabaseConfigured: true, client: null, mode: 'local_only' };
}

function mapSupabaseWriteError(
  error: { code?: string; message?: string; details?: string; hint?: string },
  table: string,
  operation: string
): ApiKeyOperationError {
  const pub = getSupabasePublicConfig();
  const classified = classifyPostgrestError(error, pub.projectHost, `${operation} pada tabel public.${table}`);
  const hint =
    classified.errorCategory === 'rls'
      ? ' Pastikan Anda login sebagai Super Admin aktif dan migrasi SQL 003_complete_database_schema_and_permissions.sql (GRANT & RLS) telah dijalankan di Supabase.'
      : '';
  return {
    ok: false,
    httpStatus: classified.httpStatus,
    error: `${classified.error}${hint}`,
    errorCode: classified.errorCode,
    errorCategory: classified.errorCategory,
    errorSource: 'supabase',
  };
}

function upsertKeyIntoLocalMirror(row: {
  id: string;
  workspace_id: string;
  agent_id?: string | null;
  name: string;
  key_prefix: string;
  key_hash?: string | null;
  permissions: string[];
  allowed_group_ids: string[];
  rate_limit_per_min: number;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}): void {
  const existing = db
    .prepare(`SELECT key_hash, agent_id FROM api_keys WHERE id = ?`)
    .get(row.id) as { key_hash: string; agent_id: string | null } | undefined;
  const resolvedHash = row.key_hash || existing?.key_hash || `remote-${row.id}`;
  const resolvedAgentId = row.agent_id !== undefined ? row.agent_id : (existing?.agent_id ?? null);

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.prepare(
      `INSERT OR REPLACE INTO api_keys (
        id, workspace_id, agent_id, name, key_prefix, key_hash, permissions_json,
        allowed_group_ids_json, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      row.id,
      row.workspace_id,
      resolvedAgentId,
      row.name,
      row.key_prefix,
      resolvedHash,
      JSON.stringify(row.permissions),
      JSON.stringify(row.allowed_group_ids),
      row.rate_limit_per_min,
      row.expires_at,
      row.last_used_at,
      row.revoked_at,
      row.created_at
    );
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function preserveLocalAuditSnapshotsBeforeDelete(workspaceId: string, keyIds: string[]): void {
  if (!keyIds.length) return;
  for (const keyId of keyIds) {
    const keyInfo = db
      .prepare(`SELECT name, key_prefix FROM api_keys WHERE id = ? AND workspace_id = ?`)
      .get(keyId, workspaceId) as { name: string; key_prefix: string } | undefined;
    if (keyInfo) {
      db.prepare(
        `UPDATE api_activity_logs
         SET api_key_name = COALESCE(api_key_name, ?),
             api_key_prefix = COALESCE(api_key_prefix, ?),
             api_key_id = NULL
         WHERE workspace_id = ? AND api_key_id = ?`
      ).run(keyInfo.name, keyInfo.key_prefix, workspaceId, keyId);
    } else {
      db.prepare(
        `UPDATE api_activity_logs
         SET api_key_id = NULL
         WHERE workspace_id = ? AND api_key_id = ?`
      ).run(workspaceId, keyId);
    }
  }
}

function reconcileLocalKeysFromRemote(workspaceId: string, remoteRows: Record<string, unknown>[]): void {
  const remoteIds = new Set(remoteRows.map((r) => String(r.id)));
  const localRows = db
    .prepare(`SELECT id FROM api_keys WHERE workspace_id = ?`)
    .all(workspaceId) as Array<{ id: string }>;

  const removedIds = localRows.map((r) => r.id).filter((id) => !remoteIds.has(id));
  if (removedIds.length > 0) {
    preserveLocalAuditSnapshotsBeforeDelete(workspaceId, removedIds);
    const placeholders = removedIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM api_keys WHERE workspace_id = ? AND id IN (${placeholders})`).run(
      workspaceId,
      ...removedIds
    );
  }

  for (const r of remoteRows) {
    upsertKeyIntoLocalMirror({
      id: String(r.id),
      workspace_id: String(r.workspace_id || workspaceId),
      agent_id: typeof r.agent_id === 'string' ? r.agent_id : null,
      name: String(r.name || ''),
      key_prefix: String(r.key_prefix || ''),
      key_hash: typeof r.key_hash === 'string' ? r.key_hash : null,
      permissions: safeJsonParseArray(r.permissions),
      allowed_group_ids: safeJsonParseArray(r.allowed_group_ids),
      rate_limit_per_min: Number(r.rate_limit_per_min ?? 60),
      expires_at: (r.expires_at as string) ?? null,
      last_used_at: (r.last_used_at as string) ?? null,
      revoked_at: (r.revoked_at as string) ?? null,
      created_at: String(r.created_at || nowIso()),
    });
  }
}

function reconcileLocalActivityLogsFromRemote(
  workspaceId: string,
  remoteLogs: Record<string, unknown>[]
): void {
  if (!remoteLogs.length) return;
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    for (const al of remoteLogs) {
      db.prepare(
        `INSERT OR REPLACE INTO api_activity_logs (
          id, workspace_id, api_key_id, api_key_name, api_key_prefix, agent_id, agent_name, method, path,
          status_code, ip_address, duration_ms, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        String(al.id),
        String(al.workspace_id || workspaceId),
        (al.api_key_id as string) ?? null,
        (al.api_key_name as string) ?? null,
        (al.api_key_prefix as string) ?? null,
        (al.agent_id as string) ?? null,
        (al.agent_name as string) ?? null,
        String(al.method || 'GET'),
        String(al.path || ''),
        Number(al.status_code ?? 0),
        (al.ip_address as string) ?? null,
        al.duration_ms !== null && al.duration_ms !== undefined ? Number(al.duration_ms) : null,
        (al.error_message as string) ?? null,
        String(al.created_at || nowIso())
      );
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function readLocalActivityLogs(workspaceId: string, limit = 50): ApiActivityLogRecord[] {
  const rows = db
    .prepare(
      `SELECT l.id, l.api_key_id, COALESCE(l.agent_id, k.agent_id) AS agent_id,
              COALESCE(ag.name, l.agent_name) AS agent_name,
              l.method, l.path, l.status_code, l.duration_ms, l.error_message, l.created_at,
              COALESCE(k.name, l.api_key_name) AS key_name,
              COALESCE(k.key_prefix, l.api_key_prefix) AS key_prefix,
              CASE WHEN k.id IS NULL AND (l.api_key_name IS NOT NULL OR l.api_key_prefix IS NOT NULL OR l.api_key_id IS NULL) THEN 1 ELSE 0 END AS key_deleted
       FROM api_activity_logs l
       LEFT JOIN api_keys k ON k.id = l.api_key_id
       LEFT JOIN ai_agents ag ON ag.id = COALESCE(l.agent_id, k.agent_id)
       WHERE l.workspace_id = ?
       ORDER BY l.created_at DESC
       LIMIT ?`
    )
    .all(workspaceId, limit) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id),
    api_key_id: (r.api_key_id as string) ?? null,
    agent_id: (r.agent_id as string) ?? null,
    agent_name: (r.agent_name as string) ?? null,
    method: String(r.method),
    path: String(r.path),
    status_code: Number(r.status_code),
    duration_ms: r.duration_ms !== null && r.duration_ms !== undefined ? Number(r.duration_ms) : null,
    error_message: (r.error_message as string) ?? null,
    created_at: String(r.created_at),
    key_name: (r.key_name as string) ?? null,
    key_prefix: (r.key_prefix as string) ?? null,
    key_deleted: Boolean(r.key_deleted),
  }));
}

async function fetchRemoteActivityLogs(
  client: SupabaseClient,
  workspaceId: string,
  limit = 50
): Promise<Record<string, unknown>[] | null> {
  const primary = await client
    .from('api_activity_logs')
    .select(
      'id, workspace_id, api_key_id, api_key_name, api_key_prefix, agent_id, agent_name, method, path, status_code, ip_address, duration_ms, error_message, created_at'
    )
    .eq('workspace_id', workspaceId)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (!primary.error) {
    return (primary.data || []) as Record<string, unknown>[];
  }

  const errCode = (primary.error as { code?: string }).code || '';
  const errMsg = primary.error.message || '';
  if (errCode === '42703' || errCode === 'PGRST204' || /api_key_name|api_key_prefix|agent_id|agent_name/i.test(errMsg)) {
    const legacy = await client
      .from('api_activity_logs')
      .select('id, workspace_id, api_key_id, method, path, status_code, ip_address, duration_ms, error_message, created_at')
      .eq('workspace_id', workspaceId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (!legacy.error) {
      return (legacy.data || []) as Record<string, unknown>[];
    }
  }

  return null;
}

export async function listWorkspaceApiKeys(params: {
  workspaceId: string;
  userAccessToken?: string | null;
  statusFilter?: ApiKeyFilterStatus;
}): Promise<
  ApiKeyOperationResult<{
    apiKeys: ApiKeyRecord[];
    counts: ApiKeyCounts;
    activityLogs: ApiActivityLogRecord[];
    syncedWithSupabase: boolean;
  }>
> {
  const { workspaceId, userAccessToken, statusFilter = 'all' } = params;
  const { supabaseConfigured, client } = resolveSupabaseClientForApiKeys(userAccessToken);

  let allKeys: ApiKeyRecord[] = [];
  let syncedWithSupabase = false;

  if (supabaseConfigured) {
    if (!client) {
      return {
        ok: false,
        httpStatus: 503,
        error: 'Koneksi Supabase untuk membaca API Key tidak tersedia. Periksa konfigurasi Supabase dan sesi Super Admin Anda.',
        errorCode: 'SUPABASE_CLIENT_UNAVAILABLE',
        errorCategory: 'config',
        errorSource: 'supabase',
      };
    }

    let remoteKeys: Record<string, unknown>[] | null = null;
    const primaryKeys = await client
      .from('api_keys')
      .select(
        'id, workspace_id, agent_id, name, key_prefix, key_hash, permissions, allowed_group_ids, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at'
      )
      .eq('workspace_id', workspaceId)
      .order('created_at', { ascending: false });

    if (primaryKeys.error) {
      const errCode = (primaryKeys.error as { code?: string }).code || '';
      const errMsg = primaryKeys.error.message || '';
      if (errCode === '42703' || errCode === 'PGRST204' || /agent_id/i.test(errMsg)) {
        const legacyKeys = await client
          .from('api_keys')
          .select(
            'id, workspace_id, name, key_prefix, key_hash, permissions, allowed_group_ids, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at'
          )
          .eq('workspace_id', workspaceId)
          .order('created_at', { ascending: false });
        if (legacyKeys.error) {
          return mapSupabaseWriteError(legacyKeys.error, 'api_keys', 'membaca daftar API Key');
        }
        remoteKeys = (legacyKeys.data || []) as Record<string, unknown>[];
      } else {
        return mapSupabaseWriteError(primaryKeys.error, 'api_keys', 'membaca daftar API Key');
      }
    } else {
      remoteKeys = (primaryKeys.data || []) as Record<string, unknown>[];
    }

    const rows = remoteKeys || [];
    reconcileLocalKeysFromRemote(workspaceId, rows);
    const agentNameRows = db
      .prepare(`SELECT id, name FROM ai_agents WHERE workspace_id = ?`)
      .all(workspaceId) as Array<{ id: string; name: string }>;
    const agentNameMap = new Map(agentNameRows.map((a) => [a.id, a.name]));
    const nowMs = Date.now();
    allKeys = rows.map((r) =>
      normalizeKeyRecord(
        {
          ...r,
          agent_name: typeof r.agent_id === 'string' ? (agentNameMap.get(r.agent_id) ?? null) : null,
        },
        nowMs
      )
    );
    syncedWithSupabase = true;

    const remoteLogs = await fetchRemoteActivityLogs(client, workspaceId, 50);
    if (remoteLogs) {
      reconcileLocalActivityLogsFromRemote(workspaceId, remoteLogs);
    }
  } else {
    const localRows = db
      .prepare(
        `SELECT k.id, k.workspace_id, k.agent_id, ag.name AS agent_name, k.name, k.key_prefix, k.permissions_json, k.allowed_group_ids_json,
                k.rate_limit_per_min, k.expires_at, k.last_used_at, k.revoked_at, k.created_at
         FROM api_keys k
         LEFT JOIN ai_agents ag ON ag.id = k.agent_id
         WHERE k.workspace_id = ? ORDER BY k.created_at DESC`
      )
      .all(workspaceId) as Array<Record<string, unknown>>;
    const nowMs = Date.now();
    allKeys = localRows.map((r) => normalizeKeyRecord(r, nowMs));
  }

  const counts = computeCounts(allKeys);
  const filteredKeys =
    statusFilter === 'all' ? allKeys : allKeys.filter((k) => k.status === statusFilter);
  const activityLogs = readLocalActivityLogs(workspaceId, 50);

  return {
    ok: true,
    apiKeys: filteredKeys,
    counts,
    activityLogs,
    syncedWithSupabase,
  };
}

export async function createWorkspaceApiKey(params: {
  workspaceId: string;
  userAccessToken?: string | null;
  agentId?: string | null;
  name: string;
  permissions: string[];
  allowedGroupIds: string[];
  rateLimitPerMin: number;
  expiresInDays?: number | null;
}): Promise<
  ApiKeyOperationResult<{
    apiKey: ApiKeyRecord;
    plainTextKeyOnce: string;
    persistedToSupabase: boolean;
  }>
> {
  const { workspaceId, userAccessToken, agentId = null, name, permissions, allowedGroupIds, rateLimitPerMin, expiresInDays } = params;

  const allowedScopeSet = new Set<string>(ALLOWED_API_KEY_SCOPES);
  const normalizedPermissions = Array.from(new Set(permissions.filter((p) => allowedScopeSet.has(p))));
  if (normalizedPermissions.length === 0) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'Pilih minimal satu scope izin API Key yang valid.',
      errorCode: 'INVALID_API_KEY_SCOPES',
      errorCategory: 'validation',
      errorSource: 'backend',
    };
  }

  let resolvedAgentName: string | null = null;
  if (agentId) {
    const agentRow = db
      .prepare(`SELECT id, name FROM ai_agents WHERE id = ? AND workspace_id = ?`)
      .get(agentId, workspaceId) as { id: string; name: string } | undefined;
    if (!agentRow) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'AI Agent yang dipilih tidak valid atau tidak dimiliki workspace ini.',
        errorCode: 'INVALID_AGENT',
        errorCategory: 'validation',
        errorSource: 'backend',
      };
    }
    resolvedAgentName = agentRow.name;
  }

  // Validate that all specified allowedGroupIds belong to this workspace
  const cleanGroupIds = Array.from(new Set(allowedGroupIds));
  if (cleanGroupIds.length > 0) {
    const placeholders = cleanGroupIds.map(() => '?').join(',');
    const validGroups = db
      .prepare(`SELECT id FROM account_groups WHERE workspace_id = ? AND id IN (${placeholders})`)
      .all(workspaceId, ...cleanGroupIds) as Array<{ id: string }>;
    if (validGroups.length !== cleanGroupIds.length) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Salah satu grup akun yang dipilih tidak valid atau tidak dimiliki workspace ini.',
        errorCode: 'INVALID_ACCOUNT_GROUP',
        errorCategory: 'validation',
        errorSource: 'backend',
      };
    }
  }

  const rawSecret = `cf_live_${crypto.randomBytes(24).toString('hex')}`;
  const keyHash = sha256Hex(rawSecret);
  const keyPrefix = rawSecret.slice(0, 14);
  const id = newId();
  const createdAt = nowIso();
  const expiresAt = expiresInDays
    ? new Date(Date.now() + expiresInDays * 86400 * 1000).toISOString()
    : null;

  const { supabaseConfigured, client } = resolveSupabaseClientForApiKeys(userAccessToken);
  let persistedToSupabase = false;
  let savedRecord: ApiKeyRecord;

  if (supabaseConfigured) {
    if (!client) {
      return {
        ok: false,
        httpStatus: 503,
        error: 'Koneksi Supabase tidak tersedia. API Key tidak dibuat karena tidak dapat diverifikasi tersimpan ke database.',
        errorCode: 'SUPABASE_CLIENT_UNAVAILABLE',
        errorCategory: 'config',
        errorSource: 'supabase',
      };
    }

    const baseInsert = {
      id,
      workspace_id: workspaceId,
      name,
      key_prefix: keyPrefix,
      key_hash: keyHash,
      permissions: normalizedPermissions,
      allowed_group_ids: cleanGroupIds,
      rate_limit_per_min: rateLimitPerMin,
      expires_at: expiresAt,
      created_at: createdAt,
    };

    const primaryRes = await client
      .from('api_keys')
      .insert({ ...baseInsert, agent_id: agentId })
      .select(
        'id, workspace_id, agent_id, name, key_prefix, permissions, allowed_group_ids, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at'
      )
      .single();

    let insertedRow = primaryRes.data as Record<string, unknown> | null;
    if (primaryRes.error) {
      const code = (primaryRes.error as { code?: string }).code || '';
      const msg = primaryRes.error.message || '';
      if (code === '42703' || code === 'PGRST204' || /agent_id/i.test(msg)) {
        const legacyRes = await client
          .from('api_keys')
          .insert(baseInsert)
          .select(
            'id, workspace_id, name, key_prefix, permissions, allowed_group_ids, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at'
          )
          .single();
        if (legacyRes.error || !legacyRes.data) {
          return mapSupabaseWriteError(
            legacyRes.error || { message: 'Database tidak mengembalikan baris API Key yang baru dibuat.' },
            'api_keys',
            'menyimpan API Key baru'
          );
        }
        insertedRow = { ...(legacyRes.data as Record<string, unknown>), agent_id: agentId };
      } else {
        return mapSupabaseWriteError(primaryRes.error, 'api_keys', 'menyimpan API Key baru');
      }
    }

    if (!insertedRow) {
      return mapSupabaseWriteError(
        { message: 'Database tidak mengembalikan baris API Key yang baru dibuat.' },
        'api_keys',
        'menyimpan API Key baru'
      );
    }

    persistedToSupabase = true;
    savedRecord = normalizeKeyRecord({ ...insertedRow, agent_name: resolvedAgentName });
  } else {
    savedRecord = normalizeKeyRecord({
      id,
      workspace_id: workspaceId,
      agent_id: agentId,
      agent_name: resolvedAgentName,
      name,
      key_prefix: keyPrefix,
      permissions: normalizedPermissions,
      allowed_group_ids: cleanGroupIds,
      rate_limit_per_min: rateLimitPerMin,
      expires_at: expiresAt,
      last_used_at: null,
      revoked_at: null,
      created_at: createdAt,
    });
  }

  // Only mirror to local SQLite AFTER authoritative database persistence succeeded
  upsertKeyIntoLocalMirror({
    id: savedRecord.id,
    workspace_id: savedRecord.workspace_id,
    agent_id: savedRecord.agent_id,
    name: savedRecord.name,
    key_prefix: savedRecord.key_prefix,
    key_hash: keyHash,
    permissions: savedRecord.permissions,
    allowed_group_ids: savedRecord.allowed_group_ids,
    rate_limit_per_min: savedRecord.rate_limit_per_min,
    expires_at: savedRecord.expires_at,
    last_used_at: savedRecord.last_used_at,
    revoked_at: savedRecord.revoked_at,
    created_at: savedRecord.created_at,
  });

  return {
    ok: true,
    apiKey: savedRecord,
    plainTextKeyOnce: rawSecret,
    persistedToSupabase,
  };
}

/**
 * Safely associates or unlinks an existing API Key (including the legacy production Muse API key)
 * with an AI Agent record WITHOUT rotating, re-hashing, or invalidating the secret key.
 */
export async function assignApiKeyToAgent(params: {
  workspaceId: string;
  keyId: string;
  agentId: string | null;
  userAccessToken?: string | null;
}): Promise<ApiKeyOperationResult<{ apiKey: ApiKeyRecord }>> {
  const { workspaceId, keyId, agentId, userAccessToken } = params;
  let resolvedAgentName: string | null = null;
  if (agentId) {
    const ag = db
      .prepare(`SELECT id, name FROM ai_agents WHERE id = ? AND workspace_id = ?`)
      .get(agentId, workspaceId) as { id: string; name: string } | undefined;
    if (!ag) {
      return {
        ok: false,
        httpStatus: 404,
        error: 'AI Agent tidak ditemukan pada workspace ini.',
        errorCode: 'AGENT_NOT_FOUND',
        errorCategory: 'not_found',
        errorSource: 'backend',
      };
    }
    resolvedAgentName = ag.name;
  }

  const { supabaseConfigured, client } = resolveSupabaseClientForApiKeys(userAccessToken);
  if (supabaseConfigured) {
    if (!client) {
      return {
        ok: false,
        httpStatus: 503,
        error: 'Koneksi Supabase tidak tersedia untuk menautkan API Key ke AI Agent.',
        errorCode: 'SUPABASE_CLIENT_UNAVAILABLE',
        errorCategory: 'config',
        errorSource: 'supabase',
      };
    }

    const { data: updated, error: updateErr } = await client
      .from('api_keys')
      .update({ agent_id: agentId })
      .eq('id', keyId)
      .eq('workspace_id', workspaceId)
      .select(
        'id, workspace_id, agent_id, name, key_prefix, key_hash, permissions, allowed_group_ids, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at'
      )
      .maybeSingle();

    if (updateErr) {
      const code = (updateErr as { code?: string }).code || '';
      const msg = updateErr.message || '';
      if (code === '42703' || code === 'PGRST204' || /agent_id/i.test(msg)) {
        return {
          ok: false,
          httpStatus: 409,
          error: 'Kolom api_keys.agent_id belum tersedia di Supabase. Jalankan migrasi 007_multi_agent_and_multi_account.sql terlebih dahulu.',
          errorCode: 'MIGRATION_007_REQUIRED',
          errorCategory: 'schema',
          errorSource: 'supabase',
        };
      }
      return mapSupabaseWriteError(updateErr, 'api_keys', 'menautkan API Key ke AI Agent');
    }

    if (!updated) {
      return {
        ok: false,
        httpStatus: 404,
        error: 'API Key tidak ditemukan pada workspace ini.',
        errorCode: 'API_KEY_NOT_FOUND',
        errorCategory: 'not_found',
        errorSource: 'backend',
      };
    }

    const normalized = normalizeKeyRecord({ ...(updated as Record<string, unknown>), agent_name: resolvedAgentName });
    upsertKeyIntoLocalMirror({
      ...normalized,
      key_hash: typeof (updated as Record<string, unknown>).key_hash === 'string'
        ? String((updated as Record<string, unknown>).key_hash)
        : null,
    });
    return { ok: true, apiKey: normalized };
  }

  const existing = db
    .prepare(
      `SELECT id, workspace_id, agent_id, name, key_prefix, permissions_json, allowed_group_ids_json,
              rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at
       FROM api_keys WHERE id = ? AND workspace_id = ?`
    )
    .get(keyId, workspaceId) as Record<string, unknown> | undefined;

  if (!existing) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'API Key tidak ditemukan pada workspace ini.',
      errorCode: 'API_KEY_NOT_FOUND',
      errorCategory: 'not_found',
      errorSource: 'backend',
    };
  }

  db.prepare(`UPDATE api_keys SET agent_id = ? WHERE id = ? AND workspace_id = ?`).run(agentId, keyId, workspaceId);
  return {
    ok: true,
    apiKey: normalizeKeyRecord({ ...existing, agent_id: agentId, agent_name: resolvedAgentName }),
  };
}

export async function revokeWorkspaceApiKey(params: {
  workspaceId: string;
  keyId: string;
  userAccessToken?: string | null;
}): Promise<
  ApiKeyOperationResult<{
    apiKey: ApiKeyRecord;
    alreadyRevoked: boolean;
  }>
> {
  const { workspaceId, keyId, userAccessToken } = params;
  const { supabaseConfigured, client } = resolveSupabaseClientForApiKeys(userAccessToken);
  const revokedAt = nowIso();

  if (supabaseConfigured) {
    if (!client) {
      return {
        ok: false,
        httpStatus: 503,
        error: 'Koneksi Supabase tidak tersedia untuk mencabut API Key.',
        errorCode: 'SUPABASE_CLIENT_UNAVAILABLE',
        errorCategory: 'config',
        errorSource: 'supabase',
      };
    }

    const { data: existing, error: fetchErr } = await client
      .from('api_keys')
      .select(
        'id, workspace_id, name, key_prefix, key_hash, permissions, allowed_group_ids, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at'
      )
      .eq('id', keyId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    if (fetchErr) {
      return mapSupabaseWriteError(fetchErr, 'api_keys', 'memeriksa API Key sebelum pencabutan');
    }

    if (!existing) {
      return {
        ok: false,
        httpStatus: 404,
        error: 'API Key tidak ditemukan pada workspace ini.',
        errorCode: 'API_KEY_NOT_FOUND',
        errorCategory: 'not_found',
        errorSource: 'backend',
      };
    }

    if (existing.revoked_at) {
      const normalized = normalizeKeyRecord(existing as Record<string, unknown>);
      upsertKeyIntoLocalMirror({
        ...normalized,
        key_hash: typeof existing.key_hash === 'string' ? existing.key_hash : null,
      });
      return { ok: true, apiKey: normalized, alreadyRevoked: true };
    }

    const { data: updated, error: updateErr } = await client
      .from('api_keys')
      .update({ revoked_at: revokedAt })
      .eq('id', keyId)
      .eq('workspace_id', workspaceId)
      .is('revoked_at', null)
      .select(
        'id, workspace_id, name, key_prefix, key_hash, permissions, allowed_group_ids, rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at'
      )
      .single();

    if (updateErr || !updated) {
      return mapSupabaseWriteError(
        updateErr || { message: 'Database gagal mengonfirmasi pencabutan API Key.' },
        'api_keys',
        'mencabut API Key'
      );
    }

    const normalized = normalizeKeyRecord(updated as Record<string, unknown>);
    upsertKeyIntoLocalMirror({
      ...normalized,
      key_hash: typeof updated.key_hash === 'string' ? updated.key_hash : null,
    });
    return { ok: true, apiKey: normalized, alreadyRevoked: false };
  }

  // Local SQLite fallback
  const existing = db
    .prepare(
      `SELECT id, workspace_id, name, key_prefix, permissions_json, allowed_group_ids_json,
              rate_limit_per_min, expires_at, last_used_at, revoked_at, created_at
       FROM api_keys WHERE id = ? AND workspace_id = ?`
    )
    .get(keyId, workspaceId) as Record<string, unknown> | undefined;

  if (!existing) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'API Key tidak ditemukan pada workspace ini.',
      errorCode: 'API_KEY_NOT_FOUND',
      errorCategory: 'not_found',
      errorSource: 'backend',
    };
  }

  if (existing.revoked_at) {
    return { ok: true, apiKey: normalizeKeyRecord(existing), alreadyRevoked: true };
  }

  db.prepare(`UPDATE api_keys SET revoked_at = ? WHERE id = ? AND workspace_id = ?`).run(
    revokedAt,
    keyId,
    workspaceId
  );

  return {
    ok: true,
    apiKey: normalizeKeyRecord({ ...existing, revoked_at: revokedAt }),
    alreadyRevoked: false,
  };
}

export async function deleteInactiveWorkspaceApiKey(params: {
  workspaceId: string;
  keyId: string;
  userAccessToken?: string | null;
}): Promise<ApiKeyOperationResult<{ deletedId: string; name: string }>> {
  const { workspaceId, keyId, userAccessToken } = params;
  const { supabaseConfigured, client } = resolveSupabaseClientForApiKeys(userAccessToken);

  if (supabaseConfigured) {
    if (!client) {
      return {
        ok: false,
        httpStatus: 503,
        error: 'Koneksi Supabase tidak tersedia untuk menghapus API Key.',
        errorCode: 'SUPABASE_CLIENT_UNAVAILABLE',
        errorCategory: 'config',
        errorSource: 'supabase',
      };
    }

    const { data: existing, error: fetchErr } = await client
      .from('api_keys')
      .select('id, workspace_id, name, key_prefix, expires_at, revoked_at')
      .eq('id', keyId)
      .eq('workspace_id', workspaceId)
      .maybeSingle();

    if (fetchErr) {
      return mapSupabaseWriteError(fetchErr, 'api_keys', 'memeriksa API Key sebelum penghapusan');
    }

    if (!existing) {
      return {
        ok: false,
        httpStatus: 404,
        error: 'API Key tidak ditemukan atau sudah dihapus.',
        errorCode: 'API_KEY_NOT_FOUND',
        errorCategory: 'not_found',
        errorSource: 'backend',
      };
    }

    const status = computeApiKeyStatus(existing.revoked_at as string | null, existing.expires_at as string | null);
    if (status === 'active') {
      return {
        ok: false,
        httpStatus: 409,
        error: 'API Key yang masih aktif tidak dapat dihapus permanen. Cabut API Key terlebih dahulu.',
        errorCode: 'API_KEY_STILL_ACTIVE',
        errorCategory: 'validation',
        errorSource: 'backend',
      };
    }

    // Best-effort snapshot on remote audit logs before delete (trigger in Migration 003 also handles this automatically)
    const adminClient = createSupabaseAdminClient();
    if (adminClient) {
      await adminClient
        .from('api_activity_logs')
        .update({
          api_key_name: existing.name as string,
          api_key_prefix: existing.key_prefix as string,
        })
        .eq('workspace_id', workspaceId)
        .eq('api_key_id', keyId)
        .is('api_key_name', null)
        .then(() => undefined, () => undefined);
    }

    const { data: deletedRows, error: delErr } = await client
      .from('api_keys')
      .delete()
      .eq('id', keyId)
      .eq('workspace_id', workspaceId)
      .select('id');

    if (delErr) {
      return mapSupabaseWriteError(delErr, 'api_keys', 'menghapus permanen API Key');
    }

    if (!deletedRows || deletedRows.length === 0) {
      return {
        ok: false,
        httpStatus: 403,
        error:
          'Database menolak penghapusan permanen API Key (tidak ada baris terhapus). Pastikan kebijakan RLS dan GRANT DELETE pada public.api_keys telah diterapkan.',
        errorCode: 'SUPABASE_DELETE_NOT_APPLIED',
        errorCategory: 'rls',
        errorSource: 'supabase',
      };
    }

    preserveLocalAuditSnapshotsBeforeDelete(workspaceId, [keyId]);
    db.prepare(`DELETE FROM api_keys WHERE id = ? AND workspace_id = ?`).run(keyId, workspaceId);

    return { ok: true, deletedId: keyId, name: String(existing.name || '') };
  }

  // Local SQLite fallback
  const existing = db
    .prepare(`SELECT id, name, key_prefix, expires_at, revoked_at FROM api_keys WHERE id = ? AND workspace_id = ?`)
    .get(keyId, workspaceId) as
    | { id: string; name: string; key_prefix: string; expires_at: string | null; revoked_at: string | null }
    | undefined;

  if (!existing) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'API Key tidak ditemukan atau sudah dihapus.',
      errorCode: 'API_KEY_NOT_FOUND',
      errorCategory: 'not_found',
      errorSource: 'backend',
    };
  }

  if (computeApiKeyStatus(existing.revoked_at, existing.expires_at) === 'active') {
    return {
      ok: false,
      httpStatus: 409,
      error: 'API Key yang masih aktif tidak dapat dihapus permanen. Cabut API Key terlebih dahulu.',
      errorCode: 'API_KEY_STILL_ACTIVE',
      errorCategory: 'validation',
      errorSource: 'backend',
    };
  }

  preserveLocalAuditSnapshotsBeforeDelete(workspaceId, [keyId]);
  db.prepare(`DELETE FROM api_keys WHERE id = ? AND workspace_id = ?`).run(keyId, workspaceId);

  return { ok: true, deletedId: keyId, name: existing.name };
}

export async function bulkDeleteInactiveWorkspaceApiKeys(params: {
  workspaceId: string;
  userAccessToken?: string | null;
  requestedIds?: string[];
  targetStatus?: 'inactive' | 'revoked' | 'expired';
}): Promise<
  ApiKeyOperationResult<{
    deletedCount: number;
    deletedIds: string[];
    skippedActiveCount: number;
  }>
> {
  const { workspaceId, userAccessToken, requestedIds, targetStatus = 'inactive' } = params;
  const { supabaseConfigured, client } = resolveSupabaseClientForApiKeys(userAccessToken);

  const listResult = await listWorkspaceApiKeys({
    workspaceId,
    userAccessToken,
    statusFilter: 'all',
  });
  if (!listResult.ok) {
    return listResult;
  }

  const requestedSet = requestedIds && requestedIds.length > 0 ? new Set(requestedIds) : null;
  const candidatePool = requestedSet
    ? listResult.apiKeys.filter((k) => requestedSet.has(k.id))
    : listResult.apiKeys;

  const skippedActiveCount = candidatePool.filter((k) => k.status === 'active').length;
  const toDelete = candidatePool.filter((k) => {
    if (k.status === 'active') return false;
    if (targetStatus === 'revoked') return k.status === 'revoked';
    if (targetStatus === 'expired') return k.status === 'expired';
    return k.status === 'revoked' || k.status === 'expired';
  });

  if (toDelete.length === 0) {
    return {
      ok: true,
      deletedCount: 0,
      deletedIds: [],
      skippedActiveCount,
    };
  }

  const targetIds = toDelete.map((k) => k.id);

  if (supabaseConfigured) {
    if (!client) {
      return {
        ok: false,
        httpStatus: 503,
        error: 'Koneksi Supabase tidak tersedia untuk penghapusan massal API Key.',
        errorCode: 'SUPABASE_CLIENT_UNAVAILABLE',
        errorCategory: 'config',
        errorSource: 'supabase',
      };
    }

    // Best-effort snapshot on remote audit logs before delete
    const adminClient = createSupabaseAdminClient();
    if (adminClient) {
      for (const k of toDelete) {
        await adminClient
          .from('api_activity_logs')
          .update({ api_key_name: k.name, api_key_prefix: k.key_prefix })
          .eq('workspace_id', workspaceId)
          .eq('api_key_id', k.id)
          .is('api_key_name', null)
          .then(() => undefined, () => undefined);
      }
    }

    const { data: deletedRows, error: delErr } = await client
      .from('api_keys')
      .delete()
      .eq('workspace_id', workspaceId)
      .in('id', targetIds)
      .select('id');

    if (delErr) {
      return mapSupabaseWriteError(delErr, 'api_keys', 'menghapus massal API Key tidak aktif');
    }

    const confirmedIds = ((deletedRows || []) as Array<{ id: string }>).map((r) => String(r.id));
    if (confirmedIds.length === 0) {
      return {
        ok: false,
        httpStatus: 403,
        error:
          'Database menolak penghapusan massal API Key tidak aktif. Pastikan migrasi SQL 003_complete_database_schema_and_permissions.sql (GRANT & RLS DELETE) telah dijalankan di Supabase.',
        errorCode: 'SUPABASE_BULK_DELETE_NOT_APPLIED',
        errorCategory: 'rls',
        errorSource: 'supabase',
      };
    }

    preserveLocalAuditSnapshotsBeforeDelete(workspaceId, confirmedIds);
    const placeholders = confirmedIds.map(() => '?').join(',');
    db.prepare(`DELETE FROM api_keys WHERE workspace_id = ? AND id IN (${placeholders})`).run(
      workspaceId,
      ...confirmedIds
    );

    return {
      ok: true,
      deletedCount: confirmedIds.length,
      deletedIds: confirmedIds,
      skippedActiveCount,
    };
  }

  // Local SQLite fallback
  preserveLocalAuditSnapshotsBeforeDelete(workspaceId, targetIds);
  const placeholders = targetIds.map(() => '?').join(',');
  db.prepare(`DELETE FROM api_keys WHERE workspace_id = ? AND id IN (${placeholders})`).run(
    workspaceId,
    ...targetIds
  );

  return {
    ok: true,
    deletedCount: targetIds.length,
    deletedIds: targetIds,
    skippedActiveCount,
  };
}

export function sanitizeApiKeyError(err: unknown, fallback: string): string {
  return sanitizeSupabaseErrorMessage(err instanceof Error ? err.message : fallback, fallback);
}
