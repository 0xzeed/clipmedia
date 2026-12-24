import { db, newId, nowIso, normalizeUtcIso } from './db.ts';
import { getInfraStatus } from './config.ts';
import {
  classifyPostgrestError,
  createSupabaseAdminClient,
  getSupabasePublicConfig,
  sanitizeSupabaseErrorMessage,
} from './supabase.ts';
import { hydrateAiAgentRowLocally, refreshAccountGroupsFromSupabase, refreshAgentsFromSupabase } from './sync.ts';
import { ALLOWED_API_KEY_SCOPES, computeApiKeyStatus } from './apiKeys.ts';
import { shouldRunThrottledWrite } from './httpUtils.ts';

export type AiAgentType = 'muse_ai' | 'custom_agent' | 'external_automation';
export type AgentConnectionStatus = 'active' | 'idle' | 'never_connected' | 'disabled' | 'archived';

export const ALLOWED_AGENT_TYPES: readonly AiAgentType[] = [
  'muse_ai',
  'custom_agent',
  'external_automation',
] as const;

export const DEFAULT_AGENT_PERMISSIONS: string[] = [...ALLOWED_API_KEY_SCOPES];

export interface AiAgentRecord {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string;
  agent_type: AiAgentType;
  avatar_icon: string;
  is_enabled: boolean;
  is_paused: boolean;
  paused_at: string | null;
  pause_reason: string | null;
  capabilities: Record<string, boolean>;
  connection_status: AgentConnectionStatus;
  allowed_group_ids: string[];
  allowed_account_ids: string[];
  permissions: string[];
  approval_required: boolean;
  last_activity_at: string | null;
  last_heartbeat_at: string | null;
  telegram_routing_metadata: Record<string, unknown>;
  metadata: Record<string, unknown>;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AiAgentStats {
  uploadedMediaCount: number;
  activeJobsCount: number;
  scheduledJobsCount: number;
  publishedJobsCount: number;
  failedJobsCount: number;
  totalApiRequests: number;
  activeApiKeysCount: number;
  effectiveAccountCount: number;
}

export interface AiAgentSummaryDTO extends AiAgentRecord {
  stats: AiAgentStats;
  allowedGroups: Array<{ id: string; name: string; accountCount: number }>;
  effectiveAccounts: Array<{
    id: string;
    platform: string;
    display_name: string;
    username: string | null;
    connection_status: string;
  }>;
  apiKeys: Array<{
    id: string;
    name: string;
    key_prefix: string;
    status: string;
    last_used_at: string | null;
    created_at: string;
  }>;
}

export interface AgentOperationError {
  ok: false;
  httpStatus: number;
  error: string;
  errorCode: string;
  errorCategory: string;
}

export type AgentOperationResult<T> = ({ ok: true } & T) | AgentOperationError;

export interface ResolvedAgentAuthContext {
  ok: true;
  agent: AiAgentRecord | null;
  effectivePermissions: string[];
  allowedGroupIds: string[];
  allowedAccountIds: string[];
  allowedAccountSet: Set<string>;
  isLegacyUnscoped: boolean;
  approvalRequired: boolean;
}

export type ResolvedAgentAuthResult = ResolvedAgentAuthContext | AgentOperationError;

function safeJsonArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return Array.from(new Set(raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)));
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return Array.from(new Set(parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)));
      }
    } catch {
      // ignore malformed json
    }
  }
  return [];
}

function safeJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore malformed json
    }
  }
  return {};
}

export function slugifyAgentName(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `agent-${Date.now().toString(36)}`;
}

export function computeAgentConnectionStatus(params: {
  isEnabled: boolean;
  archivedAt: string | null;
  lastActivityAt: string | null;
  lastHeartbeatAt: string | null;
  nowMs?: number;
}): AgentConnectionStatus {
  if (params.archivedAt) return 'archived';
  if (!params.isEnabled) return 'disabled';
  const actMs = params.lastActivityAt ? new Date(params.lastActivityAt).getTime() : NaN;
  const hbMs = params.lastHeartbeatAt ? new Date(params.lastHeartbeatAt).getTime() : NaN;
  const latestMs = Math.max(Number.isFinite(actMs) ? actMs : 0, Number.isFinite(hbMs) ? hbMs : 0);
  if (latestMs <= 0) return 'never_connected';
  const now = params.nowMs ?? Date.now();
  // Considered actively connected when real API activity or heartbeat occurred within the last 30 minutes
  if (now - latestMs <= 30 * 60 * 1000) return 'active';
  return 'idle';
}

function normalizeAgentRow(raw: Record<string, unknown>): AiAgentRecord {
  const isEnabled = raw.is_enabled === false || raw.is_enabled === 0 ? false : true;
  const archivedAt = normalizeUtcIso(raw.archived_at);
  const lastActivityAt = normalizeUtcIso(raw.last_activity_at);
  const lastHeartbeatAt = normalizeUtcIso(raw.last_heartbeat_at);
  const rawType = String(raw.agent_type || 'muse_ai');
  const agentType: AiAgentType = ALLOWED_AGENT_TYPES.includes(rawType as AiAgentType)
    ? (rawType as AiAgentType)
    : 'custom_agent';

  const rawCaps = safeJsonObject(raw.capabilities ?? raw.capabilities_json);
  const capabilities: Record<string, boolean> = {
    revision: Boolean(rawCaps.revision),
    batch: Boolean(rawCaps.batch),
    usage_metrics: Boolean(rawCaps.usage_metrics),
  };
  for (const [k, v] of Object.entries(rawCaps)) {
    if (typeof v === 'boolean') capabilities[k] = v;
  }

  return {
    id: String(raw.id),
    workspace_id: String(raw.workspace_id),
    name: String(raw.name || 'AI Agent'),
    slug: String(raw.slug || slugifyAgentName(String(raw.name || 'agent'))),
    description: String(raw.description || ''),
    agent_type: agentType,
    avatar_icon: String(raw.avatar_icon || 'bot'),
    is_enabled: isEnabled,
    is_paused: raw.is_paused === true || raw.is_paused === 1,
    paused_at: normalizeUtcIso(raw.paused_at),
    pause_reason: typeof raw.pause_reason === 'string' && raw.pause_reason.trim() ? raw.pause_reason : null,
    capabilities,
    connection_status: computeAgentConnectionStatus({
      isEnabled,
      archivedAt,
      lastActivityAt,
      lastHeartbeatAt,
    }),
    allowed_group_ids: safeJsonArray(raw.allowed_group_ids ?? raw.allowed_group_ids_json),
    allowed_account_ids: safeJsonArray(raw.allowed_account_ids ?? raw.allowed_account_ids_json),
    permissions: safeJsonArray(raw.permissions ?? raw.permissions_json),
    approval_required: raw.approval_required === false || raw.approval_required === 0 ? false : true,
    last_activity_at: lastActivityAt,
    last_heartbeat_at: lastHeartbeatAt,
    telegram_routing_metadata: safeJsonObject(
      raw.telegram_routing_metadata ?? raw.telegram_routing_metadata_json
    ),
    metadata: safeJsonObject(raw.metadata ?? raw.metadata_json),
    archived_at: archivedAt,
    created_at: normalizeUtcIso(raw.created_at) || nowIso(),
    updated_at: normalizeUtcIso(raw.updated_at) || nowIso(),
  };
}

export function resolveEffectiveAccountsForScope(
  workspaceId: string,
  allowedGroupIds: string[],
  allowedAccountIds: string[]
): Array<{
  id: string;
  platform: string;
  display_name: string;
  username: string | null;
  connection_status: string;
}> {
  const effectiveIds = new Set<string>();

  if (allowedGroupIds.length > 0) {
    const placeholders = allowedGroupIds.map(() => '?').join(',');
    const groupMembers = db
      .prepare(
        `SELECT DISTINCT m.social_account_id
         FROM account_group_members m
         JOIN account_groups g ON g.id = m.group_id
         WHERE g.workspace_id = ? AND g.archived_at IS NULL AND g.id IN (${placeholders})`
      )
      .all(workspaceId, ...allowedGroupIds) as Array<{ social_account_id: string }>;
    for (const gm of groupMembers) {
      effectiveIds.add(gm.social_account_id);
    }
  }

  for (const accId of allowedAccountIds) {
    effectiveIds.add(accId);
  }

  if (effectiveIds.size === 0) return [];

  const idList = Array.from(effectiveIds);
  const accPlaceholders = idList.map(() => '?').join(',');
  return db
    .prepare(
      `SELECT id, platform, display_name, username, connection_status
       FROM social_accounts
       WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${accPlaceholders})
       ORDER BY platform ASC, display_name ASC`
    )
    .all(workspaceId, ...idList) as Array<{
    id: string;
    platform: string;
    display_name: string;
    username: string | null;
    connection_status: string;
  }>;
}

function buildAgentStats(workspaceId: string, agentId: string, effectiveAccountCount: number): AiAgentStats {
  const uploadedMediaCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM media_assets
         WHERE workspace_id = ? AND agent_id = ? AND deleted_at IS NULL AND status != 'deleted'`
      )
      .get(workspaceId, agentId) as { cnt: number }
  ).cnt;

  const jobCounts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN COALESCE(pj.agent_id, p.agent_id) = ? AND pj.status IN ('Queued', 'Uploading', 'Creating Container', 'Processing', 'Ready to Publish', 'Publishing', 'Retry Scheduled') THEN 1 ELSE 0 END) AS active_cnt,
         SUM(CASE WHEN COALESCE(pj.agent_id, p.agent_id) = ? AND pj.status = 'Scheduled' THEN 1 ELSE 0 END) AS scheduled_cnt,
         SUM(CASE WHEN COALESCE(pj.agent_id, p.agent_id) = ? AND pj.status = 'Published' THEN 1 ELSE 0 END) AS published_cnt,
         SUM(CASE WHEN COALESCE(pj.agent_id, p.agent_id) = ? AND pj.status = 'Failed' THEN 1 ELSE 0 END) AS failed_cnt
       FROM publish_jobs pj
       LEFT JOIN posts p ON p.id = pj.post_id
       WHERE pj.workspace_id = ?`
    )
    .get(agentId, agentId, agentId, agentId, workspaceId) as {
    active_cnt: number | null;
    scheduled_cnt: number | null;
    published_cnt: number | null;
    failed_cnt: number | null;
  };

  const totalApiRequests = (
    db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM api_activity_logs l
         LEFT JOIN api_keys k ON k.id = l.api_key_id
         WHERE l.workspace_id = ? AND COALESCE(l.agent_id, k.agent_id) = ?`
      )
      .get(workspaceId, agentId) as { cnt: number }
  ).cnt;

  const nowMs = Date.now();
  const keyRows = db
    .prepare(`SELECT revoked_at, expires_at FROM api_keys WHERE workspace_id = ? AND agent_id = ?`)
    .all(workspaceId, agentId) as Array<{ revoked_at: string | null; expires_at: string | null }>;
  const activeApiKeysCount = keyRows.filter((k) => computeApiKeyStatus(k.revoked_at, k.expires_at, nowMs) === 'active').length;

  return {
    uploadedMediaCount,
    activeJobsCount: Number(jobCounts?.active_cnt ?? 0),
    scheduledJobsCount: Number(jobCounts?.scheduled_cnt ?? 0),
    publishedJobsCount: Number(jobCounts?.published_cnt ?? 0),
    failedJobsCount: Number(jobCounts?.failed_cnt ?? 0),
    totalApiRequests,
    activeApiKeysCount,
    effectiveAccountCount,
  };
}

function enrichAgentSummary(workspaceId: string, agent: AiAgentRecord): AiAgentSummaryDTO {
  const effectiveAccounts = resolveEffectiveAccountsForScope(
    workspaceId,
    agent.allowed_group_ids,
    agent.allowed_account_ids
  );

  let allowedGroups: Array<{ id: string; name: string; accountCount: number }> = [];
  if (agent.allowed_group_ids.length > 0) {
    const placeholders = agent.allowed_group_ids.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT g.id, g.name,
                (SELECT COUNT(*) FROM account_group_members m
                 JOIN social_accounts sa ON sa.id = m.social_account_id
                 WHERE m.group_id = g.id AND sa.archived_at IS NULL) AS account_count
         FROM account_groups g
         WHERE g.workspace_id = ? AND g.id IN (${placeholders})
         ORDER BY g.name ASC`
      )
      .all(workspaceId, ...agent.allowed_group_ids) as Array<{
      id: string;
      name: string;
      account_count: number;
    }>;
    allowedGroups = rows.map((r) => ({
      id: r.id,
      name: r.name,
      accountCount: Number(r.account_count ?? 0),
    }));
  }

  const nowMs = Date.now();
  const keyRows = db
    .prepare(
      `SELECT id, name, key_prefix, revoked_at, expires_at, last_used_at, created_at
       FROM api_keys
       WHERE workspace_id = ? AND agent_id = ?
       ORDER BY created_at DESC`
    )
    .all(workspaceId, agent.id) as Array<{
    id: string;
    name: string;
    key_prefix: string;
    revoked_at: string | null;
    expires_at: string | null;
    last_used_at: string | null;
    created_at: string;
  }>;

  const apiKeys = keyRows.map((k) => ({
    id: k.id,
    name: k.name,
    key_prefix: k.key_prefix,
    status: computeApiKeyStatus(k.revoked_at, k.expires_at, nowMs),
    last_used_at: k.last_used_at,
    created_at: k.created_at,
  }));

  return {
    ...agent,
    stats: buildAgentStats(workspaceId, agent.id, effectiveAccounts.length),
    allowedGroups,
    effectiveAccounts,
    apiKeys,
  };
}

export async function listWorkspaceAgents(params: {
  workspaceId: string;
  includeArchived?: boolean;
}): Promise<AiAgentSummaryDTO[]> {
  await Promise.all([
    refreshAgentsFromSupabase(params.workspaceId),
    refreshAccountGroupsFromSupabase(params.workspaceId),
  ]);

  const rows = db
    .prepare(
      `SELECT * FROM ai_agents
       WHERE workspace_id = ? ${params.includeArchived ? '' : 'AND archived_at IS NULL'}
       ORDER BY archived_at IS NOT NULL ASC, is_enabled DESC, created_at ASC`
    )
    .all(params.workspaceId) as Array<Record<string, unknown>>;

  return rows.map((r) => enrichAgentSummary(params.workspaceId, normalizeAgentRow(r)));
}

export function getLocalAgentById(workspaceId: string, agentId: string): AiAgentRecord | null {
  const row = db
    .prepare(`SELECT * FROM ai_agents WHERE id = ? AND workspace_id = ?`)
    .get(agentId, workspaceId) as Record<string, unknown> | undefined;
  return row ? normalizeAgentRow(row) : null;
}

export function getWorkspaceAgent(workspaceId: string, agentId: string): AiAgentRecord | null {
  return getLocalAgentById(workspaceId, agentId);
}

export function listLocalWorkspaceAgents(
  workspaceId: string,
  options?: { includeArchived?: boolean }
): AiAgentRecord[] {
  const rows = db
    .prepare(
      `SELECT * FROM ai_agents
       WHERE workspace_id = ? ${options?.includeArchived ? '' : 'AND archived_at IS NULL'}
       ORDER BY archived_at IS NOT NULL ASC, is_enabled DESC, created_at ASC`
    )
    .all(workspaceId) as Array<Record<string, unknown>>;
  return rows.map(normalizeAgentRow);
}

export function resolveAgentAllowedAccounts(
  workspaceId: string,
  agent: Pick<AiAgentRecord, 'allowed_group_ids' | 'allowed_account_ids'>
): string[] {
  return resolveEffectiveAccountsForScope(
    workspaceId,
    agent.allowed_group_ids,
    agent.allowed_account_ids
  ).map((a) => a.id);
}

export async function resolveAgentAuthContext(params: {
  workspaceId: string;
  apiKeyRow: {
    id: string;
    agent_id?: string | null;
    permissions_json: string;
    allowed_group_ids_json: string;
  };
}): Promise<ResolvedAgentAuthResult> {
  const { workspaceId, apiKeyRow } = params;
  const keyPermissions = safeJsonArray(apiKeyRow.permissions_json);
  const keyAllowedGroupIds = safeJsonArray(apiKeyRow.allowed_group_ids_json);
  const agentId = apiKeyRow.agent_id || null;

  if (agentId) {
    let agent = getLocalAgentById(workspaceId, agentId);
    if (!agent) {
      await refreshAgentsFromSupabase(workspaceId);
      agent = getLocalAgentById(workspaceId, agentId);
    }
    if (!agent) {
      return {
        ok: false,
        httpStatus: 403,
        error: 'AI Agent yang terhubung dengan API Key ini tidak ditemukan.',
        errorCode: 'AGENT_NOT_FOUND',
        errorCategory: 'authorization',
      };
    }
    if (agent.archived_at) {
      return {
        ok: false,
        httpStatus: 403,
        error: `AI Agent "${agent.name}" telah diarsipkan dan tidak dapat mengakses API.`,
        errorCode: 'AGENT_ARCHIVED',
        errorCategory: 'authorization',
      };
    }
    if (!agent.is_enabled) {
      return {
        ok: false,
        httpStatus: 403,
        error: `AI Agent "${agent.name}" sedang dinonaktifkan oleh Super Admin.`,
        errorCode: 'AGENT_DISABLED',
        errorCategory: 'authorization',
      };
    }

    await refreshAccountGroupsFromSupabase(workspaceId);

    const agentPermSet = new Set(agent.permissions);
    const effectivePermissions = keyPermissions.filter((p) => agentPermSet.has(p));

    // Key cannot widen scope beyond the agent's allowed groups
    const agentGroupSet = new Set(agent.allowed_group_ids);
    const effectiveGroupIds =
      keyAllowedGroupIds.length > 0
        ? keyAllowedGroupIds.filter((g) => agentGroupSet.has(g))
        : agent.allowed_group_ids;

    // If API key was explicitly scoped to specific groups, only accounts from those groups + agent's allowed accounts
    const effectiveAccounts = resolveEffectiveAccountsForScope(
      workspaceId,
      effectiveGroupIds,
      keyAllowedGroupIds.length > 0 ? [] : agent.allowed_account_ids
    );
    const allowedAccountIds = effectiveAccounts.map((a) => a.id);

    return {
      ok: true,
      agent,
      effectivePermissions,
      allowedGroupIds: effectiveGroupIds,
      allowedAccountIds,
      allowedAccountSet: new Set(allowedAccountIds),
      isLegacyUnscoped: false,
      approvalRequired: agent.approval_required,
    };
  }

  // No agent linked yet (legacy API key or standalone key)
  if (keyAllowedGroupIds.length > 0) {
    await refreshAccountGroupsFromSupabase(workspaceId);
    const effectiveAccounts = resolveEffectiveAccountsForScope(workspaceId, keyAllowedGroupIds, []);
    const allowedAccountIds = effectiveAccounts.map((a) => a.id);
    return {
      ok: true,
      agent: null,
      effectivePermissions: keyPermissions,
      allowedGroupIds: keyAllowedGroupIds,
      allowedAccountIds,
      allowedAccountSet: new Set(allowedAccountIds),
      isLegacyUnscoped: false,
      approvalRequired: true,
    };
  }

  // Backward-compatible legacy unscoped API key (e.g. existing production Muse API key before linking to an agent)
  const allActiveAccounts = db
    .prepare(`SELECT id FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL`)
    .all(workspaceId) as Array<{ id: string }>;
  const allActiveGroups = db
    .prepare(`SELECT id FROM account_groups WHERE workspace_id = ? AND archived_at IS NULL`)
    .all(workspaceId) as Array<{ id: string }>;
  const allowedAccountIds = allActiveAccounts.map((a) => a.id);

  return {
    ok: true,
    agent: null,
    effectivePermissions: keyPermissions,
    allowedGroupIds: allActiveGroups.map((g) => g.id),
    allowedAccountIds,
    allowedAccountSet: new Set(allowedAccountIds),
    isLegacyUnscoped: true,
    approvalRequired: true,
  };
}

function validateWorkspaceGroupAndAccountIds(
  workspaceId: string,
  allowedGroupIds: string[],
  allowedAccountIds: string[]
): AgentOperationError | null {
  const cleanGroups = Array.from(new Set(allowedGroupIds));
  if (cleanGroups.length > 0) {
    const placeholders = cleanGroups.map(() => '?').join(',');
    const found = db
      .prepare(`SELECT id FROM account_groups WHERE workspace_id = ? AND id IN (${placeholders})`)
      .all(workspaceId, ...cleanGroups) as Array<{ id: string }>;
    if (found.length !== cleanGroups.length) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Salah satu Account Group yang dipilih tidak valid atau bukan milik workspace ini.',
        errorCode: 'INVALID_ACCOUNT_GROUP',
        errorCategory: 'validation',
      };
    }
  }

  const cleanAccounts = Array.from(new Set(allowedAccountIds));
  if (cleanAccounts.length > 0) {
    const placeholders = cleanAccounts.map(() => '?').join(',');
    const found = db
      .prepare(`SELECT id FROM social_accounts WHERE workspace_id = ? AND id IN (${placeholders})`)
      .all(workspaceId, ...cleanAccounts) as Array<{ id: string }>;
    if (found.length !== cleanAccounts.length) {
      return {
        ok: false,
        httpStatus: 400,
        error: 'Salah satu akun media sosial yang dipilih tidak valid atau bukan milik workspace ini.',
        errorCode: 'INVALID_SOCIAL_ACCOUNT',
        errorCategory: 'validation',
      };
    }
  }
  return null;
}

async function persistAgentToSupabase(agent: AiAgentRecord): Promise<AgentOperationError | null> {
  if (!getInfraStatus().supabaseConfigured) return null;
  const admin = createSupabaseAdminClient();
  if (!admin) {
    return {
      ok: false,
      httpStatus: 503,
      error: 'Koneksi Supabase Admin tidak tersedia untuk menyimpan konfigurasi AI Agent.',
      errorCode: 'SUPABASE_CLIENT_UNAVAILABLE',
      errorCategory: 'config',
    };
  }

  const { error } = await admin.from('ai_agents').upsert(
    [
      {
        id: agent.id,
        workspace_id: agent.workspace_id,
        name: agent.name,
        slug: agent.slug,
        description: agent.description,
        agent_type: agent.agent_type,
        avatar_icon: agent.avatar_icon,
        is_enabled: agent.is_enabled,
        allowed_group_ids: agent.allowed_group_ids,
        allowed_account_ids: agent.allowed_account_ids,
        permissions: agent.permissions,
        approval_required: agent.approval_required,
        last_activity_at: agent.last_activity_at,
        last_heartbeat_at: agent.last_heartbeat_at,
        telegram_routing_metadata: agent.telegram_routing_metadata,
        metadata: agent.metadata,
        archived_at: agent.archived_at,
        created_at: agent.created_at,
        updated_at: agent.updated_at,
      },
    ],
    { onConflict: 'id' }
  );

  if (error) {
    const code = (error as { code?: string }).code || '';
    if (code === '42P01' || code === 'PGRST205') {
      return {
        ok: false,
        httpStatus: 409,
        error:
          'Tabel public.ai_agents belum tersedia di Supabase. Jalankan migrasi supabase/migrations/007_multi_agent_and_multi_account.sql terlebih dahulu.',
        errorCode: 'MIGRATION_007_REQUIRED',
        errorCategory: 'schema',
      };
    }
    const pub = getSupabasePublicConfig();
    const classified = classifyPostgrestError(error, pub.projectHost, 'menyimpan data AI Agent ke public.ai_agents');
    return {
      ok: false,
      httpStatus: classified.httpStatus,
      error: classified.error,
      errorCode: classified.errorCode,
      errorCategory: classified.errorCategory,
    };
  }

  return null;
}

export async function createWorkspaceAgent(params: {
  workspaceId: string;
  name: string;
  slug?: string;
  description?: string;
  agentType?: AiAgentType;
  avatarIcon?: string;
  isEnabled?: boolean;
  allowedGroupIds?: string[];
  allowedAccountIds?: string[];
  permissions?: string[];
  approvalRequired?: boolean;
  telegramRoutingMetadata?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}): Promise<AgentOperationResult<{ agent: AiAgentSummaryDTO }>> {
  const name = params.name.trim();
  if (name.length < 2) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'Nama AI Agent minimal 2 karakter.',
      errorCode: 'INVALID_AGENT_NAME',
      errorCategory: 'validation',
    };
  }

  const allowedScopeSet = new Set<string>(ALLOWED_API_KEY_SCOPES);
  const rawPerms = params.permissions && params.permissions.length > 0 ? params.permissions : DEFAULT_AGENT_PERMISSIONS;
  const permissions = Array.from(new Set(rawPerms.filter((p) => allowedScopeSet.has(p))));
  if (permissions.length === 0) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'Pilih minimal satu izin (permission) untuk AI Agent.',
      errorCode: 'INVALID_AGENT_PERMISSIONS',
      errorCategory: 'validation',
    };
  }

  const allowedGroupIds = Array.from(new Set(params.allowedGroupIds || []));
  const allowedAccountIds = Array.from(new Set(params.allowedAccountIds || []));
  const validationErr = validateWorkspaceGroupAndAccountIds(params.workspaceId, allowedGroupIds, allowedAccountIds);
  if (validationErr) return validationErr;

  const baseSlug = slugifyAgentName(params.slug?.trim() || name);
  let slug = baseSlug;
  let suffix = 2;
  while (
    db
      .prepare(`SELECT id FROM ai_agents WHERE workspace_id = ? AND LOWER(slug) = LOWER(?)`)
      .get(params.workspaceId, slug)
  ) {
    slug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }

  const now = nowIso();
  const agentType: AiAgentType =
    params.agentType && ALLOWED_AGENT_TYPES.includes(params.agentType) ? params.agentType : 'muse_ai';

  const record: AiAgentRecord = {
    id: newId(),
    workspace_id: params.workspaceId,
    name,
    slug,
    description: (params.description || '').trim(),
    agent_type: agentType,
    avatar_icon: (params.avatarIcon || 'bot').trim() || 'bot',
    is_enabled: params.isEnabled !== false,
    is_paused: false,
    paused_at: null,
    pause_reason: null,
    capabilities: {},
    connection_status: params.isEnabled === false ? 'disabled' : 'never_connected',
    allowed_group_ids: allowedGroupIds,
    allowed_account_ids: allowedAccountIds,
    permissions,
    approval_required: params.approvalRequired !== false,
    last_activity_at: null,
    last_heartbeat_at: null,
    telegram_routing_metadata: params.telegramRoutingMetadata || {},
    metadata: params.metadata || {},
    archived_at: null,
    created_at: now,
    updated_at: now,
  };

  const remoteErr = await persistAgentToSupabase(record);
  if (remoteErr) return remoteErr;

  hydrateAiAgentRowLocally(record as unknown as Record<string, unknown>, now);
  return { ok: true, agent: enrichAgentSummary(params.workspaceId, record) };
}

export async function updateWorkspaceAgent(params: {
  workspaceId: string;
  agentId: string;
  name?: string;
  slug?: string;
  description?: string;
  agentType?: AiAgentType;
  avatarIcon?: string;
  isEnabled?: boolean;
  allowedGroupIds?: string[];
  allowedAccountIds?: string[];
  permissions?: string[];
  approvalRequired?: boolean;
  telegramRoutingMetadata?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}): Promise<AgentOperationResult<{ agent: AiAgentSummaryDTO }>> {
  const existing = getLocalAgentById(params.workspaceId, params.agentId);
  if (!existing) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'AI Agent tidak ditemukan pada workspace ini.',
      errorCode: 'AGENT_NOT_FOUND',
      errorCategory: 'not_found',
    };
  }

  const nextName = params.name !== undefined ? params.name.trim() : existing.name;
  if (nextName.length < 2) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'Nama AI Agent minimal 2 karakter.',
      errorCode: 'INVALID_AGENT_NAME',
      errorCategory: 'validation',
    };
  }

  let nextSlug = existing.slug;
  if (params.slug !== undefined && params.slug.trim()) {
    nextSlug = slugifyAgentName(params.slug);
    const conflict = db
      .prepare(`SELECT id FROM ai_agents WHERE workspace_id = ? AND LOWER(slug) = LOWER(?) AND id != ?`)
      .get(params.workspaceId, nextSlug, params.agentId);
    if (conflict) {
      return {
        ok: false,
        httpStatus: 409,
        error: `Slug "${nextSlug}" sudah digunakan oleh AI Agent lain.`,
        errorCode: 'AGENT_SLUG_CONFLICT',
        errorCategory: 'validation',
      };
    }
  }

  const allowedScopeSet = new Set<string>(ALLOWED_API_KEY_SCOPES);
  const nextPermissions =
    params.permissions !== undefined
      ? Array.from(new Set(params.permissions.filter((p) => allowedScopeSet.has(p))))
      : existing.permissions;
  if (nextPermissions.length === 0) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'Pilih minimal satu izin (permission) untuk AI Agent.',
      errorCode: 'INVALID_AGENT_PERMISSIONS',
      errorCategory: 'validation',
    };
  }

  const nextGroupIds =
    params.allowedGroupIds !== undefined ? Array.from(new Set(params.allowedGroupIds)) : existing.allowed_group_ids;
  const nextAccountIds =
    params.allowedAccountIds !== undefined
      ? Array.from(new Set(params.allowedAccountIds))
      : existing.allowed_account_ids;

  const validationErr = validateWorkspaceGroupAndAccountIds(params.workspaceId, nextGroupIds, nextAccountIds);
  if (validationErr) return validationErr;

  const nextEnabled = params.isEnabled !== undefined ? params.isEnabled : existing.is_enabled;
  const now = nowIso();
  const updated: AiAgentRecord = {
    ...existing,
    name: nextName,
    slug: nextSlug,
    description: params.description !== undefined ? params.description.trim() : existing.description,
    agent_type:
      params.agentType && ALLOWED_AGENT_TYPES.includes(params.agentType) ? params.agentType : existing.agent_type,
    avatar_icon: params.avatarIcon !== undefined ? params.avatarIcon.trim() || 'bot' : existing.avatar_icon,
    is_enabled: nextEnabled,
    allowed_group_ids: nextGroupIds,
    allowed_account_ids: nextAccountIds,
    permissions: nextPermissions,
    approval_required: params.approvalRequired !== undefined ? params.approvalRequired : existing.approval_required,
    telegram_routing_metadata:
      params.telegramRoutingMetadata !== undefined
        ? params.telegramRoutingMetadata
        : existing.telegram_routing_metadata,
    metadata: params.metadata !== undefined ? params.metadata : existing.metadata,
    connection_status: computeAgentConnectionStatus({
      isEnabled: nextEnabled,
      archivedAt: existing.archived_at,
      lastActivityAt: existing.last_activity_at,
      lastHeartbeatAt: existing.last_heartbeat_at,
    }),
    updated_at: now,
  };

  const remoteErr = await persistAgentToSupabase(updated);
  if (remoteErr) return remoteErr;

  hydrateAiAgentRowLocally(updated as unknown as Record<string, unknown>, now);
  return { ok: true, agent: enrichAgentSummary(params.workspaceId, updated) };
}

export async function archiveWorkspaceAgent(params: {
  workspaceId: string;
  agentId: string;
  archived: boolean;
}): Promise<AgentOperationResult<{ agent: AiAgentSummaryDTO }>> {
  const existing = getLocalAgentById(params.workspaceId, params.agentId);
  if (!existing) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'AI Agent tidak ditemukan pada workspace ini.',
      errorCode: 'AGENT_NOT_FOUND',
      errorCategory: 'not_found',
    };
  }

  const now = nowIso();
  const nextArchivedAt = params.archived ? now : null;
  const nextEnabled = params.archived ? false : existing.is_enabled;

  const updated: AiAgentRecord = {
    ...existing,
    is_enabled: nextEnabled,
    archived_at: nextArchivedAt,
    connection_status: computeAgentConnectionStatus({
      isEnabled: nextEnabled,
      archivedAt: nextArchivedAt,
      lastActivityAt: existing.last_activity_at,
      lastHeartbeatAt: existing.last_heartbeat_at,
    }),
    updated_at: now,
  };

  const remoteErr = await persistAgentToSupabase(updated);
  if (remoteErr) return remoteErr;

  hydrateAiAgentRowLocally(updated as unknown as Record<string, unknown>, now);
  return { ok: true, agent: enrichAgentSummary(params.workspaceId, updated) };
}

export async function touchAgentActivity(params: {
  workspaceId: string;
  agentId: string;
  isHeartbeat?: boolean;
  timestampIso?: string;
}): Promise<void> {
  const ts = params.timestampIso || nowIso();
  try {
    if (params.isHeartbeat) {
      db.prepare(
        `UPDATE ai_agents SET last_activity_at = ?, last_heartbeat_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`
      ).run(ts, ts, ts, params.agentId, params.workspaceId);
    } else {
      db.prepare(
        `UPDATE ai_agents SET last_activity_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?`
      ).run(ts, ts, params.agentId, params.workspaceId);
    }
  } catch {
    // Non-blocking local mirror
  }

  const throttleSeconds = 15 * 60;
  const throttleKey = `agent_activity:${params.agentId}:${params.isHeartbeat ? 'hb' : 'req'}`;
  const { acquireSharedThrottleSlot } = await import('./sharedCache.ts');
  if (!(await acquireSharedThrottleSlot(throttleKey, throttleSeconds))) {
    return;
  }

  const admin = createSupabaseAdminClient();
  if (!admin) return;
  try {
    const patch = params.isHeartbeat
      ? { last_activity_at: ts, last_heartbeat_at: ts, updated_at: ts }
      : { last_activity_at: ts, updated_at: ts };
    await admin.from('ai_agents').update(patch).eq('id', params.agentId).eq('workspace_id', params.workspaceId);
  } catch {
    // Non-blocking remote mirror
  }
}

export function generateAgentSetupGuide(params: {
  agent: AiAgentSummaryDTO;
  apiBaseUrl: string;
}): string {
  const { agent, apiBaseUrl } = params;
  const base = apiBaseUrl.replace(/\/+$/, '');
  const groupLines =
    agent.allowedGroups.length > 0
      ? agent.allowedGroups.map((g) => `- **${g.name}** (\`${g.id}\`) — ${g.accountCount} akun`).join('\n')
      : '- *(Belum ada Account Group yang ditautkan — tambahkan di menu AI Agents terlebih dahulu)*';

  const accountLines =
    agent.effectiveAccounts.length > 0
      ? agent.effectiveAccounts
          .map(
            (a) =>
              `- [${a.platform.toUpperCase()}] **${a.display_name}**${a.username ? ` (${a.username})` : ''} — Account ID: \`${a.id}\` (${a.connection_status})`
          )
          .join('\n')
      : '- *(Belum ada akun sosial yang diizinkan — tautkan Account Group atau Akun Sosial terlebih dahulu)*';

  const keyPrefixNote =
    agent.apiKeys.filter((k) => k.status === 'active').length > 0
      ? agent.apiKeys
          .filter((k) => k.status === 'active')
          .map((k) => `\`${k.key_prefix}...\``)
          .join(', ')
      : '*(Belum ada API Key aktif — buat atau tautkan API Key di halaman AI Agents)*';

  const sampleAccountIds =
    agent.effectiveAccounts.length > 0
      ? agent.effectiveAccounts.slice(0, 2).map((a) => `"${a.id}"`).join(', ')
      : '"<SOCIAL_ACCOUNT_ID>"';

  return `# ClipMedia AI Agent Integration Guide — ${agent.name}

Gunakan konfigurasi ini untuk menghubungkan **${agent.name}** ke ClipMedia REST API v1.
> **Keamanan:** Jangan pernah menempelkan token OAuth atau menyebarkan API Key plaintext di tempat publik. Ganti \`<CLIPMEDIA_AGENT_API_KEY>\` dengan API Key milik agent ini (prefix aktif: ${keyPrefixNote}).

## 1. Identitas Agent & Endpoint
- **Agent Name:** ${agent.name}
- **Agent Slug:** \`${agent.slug}\`
- **Agent ID:** \`${agent.id}\`
- **Agent Type:** \`${agent.agent_type}\`
- **REST API Base URL:** \`${base}\`
- **Authorization Header:** \`Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>\`
- **Permissions:** ${agent.permissions.map((p) => `\`${p}\``).join(', ')}
- **Persetujuan User (Approval Required):** ${agent.approval_required ? 'WAJIB — selalu minta konfirmasi eksplisit user sebelum memanggil `/publish` atau `/schedule`.' : 'Opsional sesuai instruksi workflow.'}

## 2. Destinasi Akun yang Diizinkan
### Account Groups
${groupLines}

### Social Accounts (Gunakan \`accountIds\`, bukan sekadar nama platform)
${accountLines}

## 3. Alur Kerja API Lengkap

### A. Verifikasi Koneksi & Heartbeat
\`\`\`bash
curl -s -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" "${base}/agent/me"
curl -s -X POST -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" -H "Content-Type: application/json" -d '{"status":"online"}' "${base}/agent/heartbeat"
\`\`\`

### B. Ambil Daftar Akun & Grup yang Diizinkan
\`\`\`bash
curl -s -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" "${base}/accounts"
curl -s -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" "${base}/account-groups"
\`\`\`

### C. Upload Video ke Cloudflare R2 (Presigned Flow)
1. **Minta URL Presigned Upload:**
\`\`\`bash
curl -s -X POST "${base}/media/presign" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "filename": "clip-01.mp4",
    "mimeType": "video/mp4",
    "fileSizeBytes": 12500000,
    "caption": "Caption video singkat & menarik",
    "hashtags": "#shorts #clipmedia"
  }'
\`\`\`
2. **Upload file biner langsung ke \`uploadUrl\`** (Cloudflare R2 PUT) menggunakan header \`Content-Type: video/mp4\`.
3. **Konfirmasi upload selesai:**
\`\`\`bash
curl -s -X POST "${base}/media/complete" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{ "mediaAssetId": "<MEDIA_ASSET_ID>", "sha256": "<OPTIONAL_SHA256>" }'
\`\`\`

### D. Publikasikan Sekarang (\`POST /publish\`)
> Hanya panggil endpoint ini setelah user menyetujui caption, hashtags, dan daftar akun tujuan.
> Cukup kirim \`caption\` dan \`hashtags\`. Judul YouTube dibuat otomatis oleh ClipMedia jika \`title\` tidak dikirim.
\`\`\`bash
curl -s -X POST "${base}/publish" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: <UNIQUE_REQUEST_ID>" \\
  -d '{
    "mediaAssetId": "<MEDIA_ASSET_ID>",
    "caption": "Caption publikasi",
    "hashtags": "#clipmedia #video",
    "accountIds": [${sampleAccountIds}]
  }'
\`\`\`

### E. Jadwalkan Publikasi (\`POST /schedule\`)
\`\`\`bash
curl -s -X POST "${base}/schedule" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: <UNIQUE_SCHEDULE_ID>" \\
  -d '{
    "mediaAssetId": "<MEDIA_ASSET_ID>",
    "caption": "Caption terjadwal",
    "hashtags": "#clipmedia",
    "accountIds": [${sampleAccountIds}],
    "scheduledAt": "2026-12-15T19:00:00+07:00"
  }'
\`\`\`

### F. Pantau Status, Riwayat, Retry, dan Pembatalan
- Cek status job: \`GET ${base}/jobs/<JOB_ID>\` atau \`GET ${base}/jobs\`
- Riwayat publikasi agent: \`GET ${base}/history\`
- Retry job gagal: \`POST ${base}/jobs/<JOB_ID>/retry\`
- Batalkan job aktif/terjadwal: \`POST ${base}/jobs/<JOB_ID>/cancel\`

## 4. Penanganan Error Penting
- \`401 Unauthorized\`: API Key tidak valid, kedaluwarsa, atau sudah dicabut.
- \`403 Forbidden\`: Agent nonaktif, scope izin kurang, atau mencoba mengakses/memublikasikan ke akun di luar izin agent.
- \`TIKTOK_SANDBOX_OR_POLICY\`: Pembatasan kebijakan TikTok unaudited client — **jangan** melakukan retry berulang.
`;
}

export function generateMuseConnectorGuide(params: {
  agent: AiAgentSummaryDTO;
  apiBaseUrl: string;
}): string {
  const { agent } = params;
  const base = params.apiBaseUrl.replace(/\/+$/, '');
  const keyHint =
    agent.apiKeys.find((k) => k.status === 'active')?.key_prefix || 'cf_live_...';

  const groupLines =
    agent.allowedGroups.length > 0
      ? agent.allowedGroups.map((g) => `- ${g.name} (\`${g.id}\`) — ${g.accountCount} akun`).join('\n')
      : '- (Belum ada grup akun ditetapkan)';

  const accountLines =
    agent.effectiveAccounts.length > 0
      ? agent.effectiveAccounts
          .map(
            (a) =>
              `- [${a.platform.toUpperCase()}] ${a.display_name}${a.username ? ` (${a.username})` : ''} — \`${a.id}\` (${a.connection_status})`
          )
          .join('\n')
      : '- (Belum ada akun sosial diizinkan — tetapkan di ClipMedia > AI Agents)';

  const keyStr = `${agent.slug} ${agent.name}`.toLowerCase();
  const is3d = keyStr.includes('3d') || keyStr.includes('studio');
  const isClipping = !is3d && (keyStr.includes('clip') || keyStr.includes('klip'));

  const roleNotes = is3d
    ? `### Peran Khusus — Muse 3D Studio
- Pertahankan seluruh knowledge & skill riset konten, storytelling orisinal, creative direction, storyboard, prompt produksi, dan delegasi produksi video 3D ke Google Antigravity.
- Fokus melayani tugas bertipe \`chat\`, \`content_research\`, \`create_story\`, \`create_storyboard\`, \`produce_3d\`, dan \`publish_video\` yang datang dari antrean tugas ClipMedia.
- Setelah video 3D selesai dan diverifikasi, unggah ke ClipMedia (\`/media/presign\` -> R2 PUT -> \`/media/complete\`), lalu minta persetujuan publikasi Telegram melalui \`POST /tasks/<TASK_ID>/approval\`.`
    : isClipping
      ? `### Peran Khusus — Muse Clipping
- Pertahankan seluruh knowledge & skill analisis YouTube, seleksi highlight, video clipping vertikal, subtitle, caption, dan hashtag.
- **PENTING MIGRASI TELEGRAM**: JANGAN memanggil Telegram \`getUpdates\` secara langsung dan JANGAN membutuhkan Bot Token Telegram lagi setelah ClipMedia Telegram Router diaktifkan. Semua pesan Telegram untuk Muse Clipping kini masuk melalui ClipMedia Agent Task Queue.
- Fokus melayani tugas bertipe \`chat\`, \`analyze_youtube\`, \`create_clip\`, dan \`publish_video\` dari ClipMedia.`
      : `### Peran Khusus — ${agent.name}
- Layani seluruh instruksi pengguna dari antrean tugas ClipMedia sesuai spesialisasi agen ini tanpa membutuhkan Bot Token Telegram secara langsung.`;

  return `# Panduan Connector ClipMedia Telegram Router — ${agent.name}

> **Penting Keamanan & Arsitektur**:
> 1. Agen ini **TIDAK** boleh memanggil Telegram \`getUpdates\` dan **TIDAK** membutuhkan Bot Token Telegram.
> 2. ClipMedia menjadi satu-satunya penerima pesan Telegram dan menyalurkan instruksi ke agen ini melalui **Persistent Agent Task Queue** berbasis REST API.
> 3. Gunakan API Key khusus agen ini (\`${keyHint}...\`). Jangan pernah mencetak atau membagikan API Key penuh di dalam balasan chat.

## 1. Identitas & Cakupan Agen
- **Nama Agen**: ${agent.name}
- **Slug**: \`${agent.slug}\`
- **Agent ID**: \`${agent.id}\`
- **Base URL REST API**: \`${base}\`
- **Header Autentikasi**: \`Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>\`
- **Persetujuan Publikasi Telegram**: ${agent.approval_required ? '**WAJIB** (gunakan \`POST /tasks/<TASK_ID>/approval\` sebelum publish)' : 'Opsional sesuai instruksi pengguna'}

### Grup Akun Diizinkan
${groupLines}

### Akun Tujuan Diizinkan
${accountLines}

${roleNotes}

## 2. Siklus Kerja Polling & Eksekusi Tugas (Outbound REST)

### Langkah 1 — Verifikasi Identitas Agen (\`GET /agent/me\`)
\`\`\`bash
curl -s "${base}/agent/me" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>"
\`\`\`

### Langkah 2 — Klaim Tugas Berikutnya Secara Atomik (\`POST /tasks/claim\`)
Panggil secara berkala pada scheduled task Muse (disarankan interval polling efisien; \`POST /tasks/claim\` otomatis mencatat heartbeat di Supabase sehingga tidak perlu memanggil \`/agent/heartbeat\` berlebihan saat sudah melakukan polling). Jika tidak ada tugas baru, respons berisi \`{"claimed": false, "task": null}\` — lewati penalaran LLM bila runtime Muse mendukung eksekusi deterministik.
\`\`\`bash
curl -s -X POST "${base}/tasks/claim" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "workerId": "${agent.slug}-worker-1",
    "leaseSeconds": 300
  }'
\`\`\`
Respons jika ada tugas berisi \`task.id\`, \`task.lease_token\` (**fencing token** wajib disimpan selama memproses tugas), \`task.lease_version\`, \`task.claimed_by\`, \`task.instruction\`, \`task.task_type\`, \`task.attachments\`, \`task.result_payload\`, dan \`task.context_snapshot\` (riwayat percakapan terisolasi milik agen ini saja).

### Langkah 2A — Penanganan Tugas Uji Koneksi Terisolasi (\`connectivity_test\`)
Jika \`task.task_type === "connectivity_test"\` atau \`task.result_payload?.is_connectivity_test === true\`:
- Tugas ini berasal dari panel **Pengujian Koneksi Agen** di dashboard ClipMedia (\`telegram_chat_id = null\`, tanpa pengiriman Telegram).
- **WAJIB**: Langsung balas dengan respons teks singkat melalui \`POST /tasks/<TASK_ID>/complete\` dengan menyertakan \`leaseToken\` dan \`workerId\`.
- **DILARANG**: Jangan kirim pesan Telegram, jangan produksi video, jangan unggah media, dan jangan memublikasikan atau menjadwalkan konten apa pun untuk tugas \`connectivity_test\`.

### Langkah 2B — Mengunduh Lampiran Telegram Secara Aman (Tanpa Bot Token)
Jika \`task.attachments\` memiliki berkas (gambar, video, dokumen, audio, voice, atau file referensi 3D seperti \`.blend/.obj/.fbx/.glb/.stl/.pdf/.zip\`, maks 20 MB sesuai batas Telegram):
- Daftar lampiran: \`GET ${base}/tasks/<TASK_ID>/attachments\`
- Ambil URL unduhan aman sementara (Cloudflare R2 presigned URL 15 menit, deduplikasi otomatis):
\`\`\`bash
curl -s "${base}/tasks/<TASK_ID>/attachments/0" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>"
\`\`\`
Gunakan \`attachment.downloadUrl\` untuk mengunduh berkas secara langsung (atau tambahkan \`?download=1\` untuk stream langsung berkas ≤ 4 MB). **Jangan** mencoba mengakses URL Telegram mentah secara langsung.

### Langkah 3 — Perbarui Progres & Perpanjang Lease (Wajib Sertakan \`leaseToken\` & \`workerId\`)
Sertakan \`leaseToken\` (atau alias \`lease_token\`) di JSON body **atau** melalui header \`X-Task-Lease-Token: <TASK_LEASE_TOKEN>\` pada setiap pembaruan (\`/progress\`, \`/lease\`, \`/request-input\`, \`/complete\`, \`/fail\`, \`/approval\`). Worker lama yang lease-nya sudah kedaluwarsa/diambil ulang akan ditolak secara atomik dengan \`HTTP 409 STALE_TASK_LEASE\` — segera hentikan pemrosesan lokal jika menerima \`409\`.
- Laporkan progres (mengedit 1 pesan progres Telegram secara *in-place* tanpa spam):
\`\`\`bash
curl -s -X POST "${base}/tasks/<TASK_ID>/progress" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "X-Task-Lease-Token: <TASK_LEASE_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "leaseToken": "<TASK_LEASE_TOKEN>",
    "workerId": "${agent.slug}-worker-1",
    "progressPct": 45,
    "progressMessage": "Sedang memproses video dan menyusun subtitle...",
    "leaseSeconds": 300
  }'
\`\`\`
- Perpanjang lease (sebelum masa sewa berakhir untuk tugas produksi video panjang — aman lintas instance Vercel):
\`\`\`bash
curl -s -X POST "${base}/tasks/<TASK_ID>/lease" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "X-Task-Lease-Token: <TASK_LEASE_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "leaseToken": "<TASK_LEASE_TOKEN>",
    "workerId": "${agent.slug}-worker-1",
    "leaseSeconds": 300
  }'
\`\`\`
- Cek apakah tugas dibatalkan oleh pengguna (\`GET /tasks/<TASK_ID>\`): jika \`cancelled === true\`, segera hentikan pemrosesan.

### Langkah 4 — Minta Masukan Tambahan Pengguna (Opsional)
\`\`\`bash
curl -s -X POST "${base}/tasks/<TASK_ID>/request-input" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "X-Task-Lease-Token: <TASK_LEASE_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "leaseToken": "<TASK_LEASE_TOKEN>",
    "workerId": "${agent.slug}-worker-1",
    "question": "Durasi klip yang Anda inginkan 30 detik atau 60 detik?"
  }'
\`\`\`

### Langkah 5 — Kirim Hasil Akhir ke Telegram (\`POST /tasks/<TASK_ID>/complete\`)
\`\`\`bash
curl -s -X POST "${base}/tasks/<TASK_ID>/complete" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "X-Task-Lease-Token: <TASK_LEASE_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "leaseToken": "<TASK_LEASE_TOKEN>",
    "workerId": "${agent.slug}-worker-1",
    "resultText": "Ringkasan hasil lengkap untuk pengguna dalam Bahasa Indonesia.",
    "resultPayload": {
      "mediaAssetId": "<OPSIONAL_MEDIA_ASSET_ID>",
      "publishedUrls": []
    }
  }'
\`\`\`

### Langkah 6 — Laporkan Kegagalan (\`POST /tasks/<TASK_ID>/fail\`)
\`\`\`bash
curl -s -X POST "${base}/tasks/<TASK_ID>/fail" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "X-Task-Lease-Token: <TASK_LEASE_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "leaseToken": "<TASK_LEASE_TOKEN>",
    "workerId": "${agent.slug}-worker-1",
    "errorCode": "PROCESSING_FAILED",
    "errorMessage": "Penjelasan kendala yang jelas untuk pengguna.",
    "retryable": false
  }'
\`\`\`

## 3. Alur Publikasi & Persetujuan Telegram (Wajib & Tidak Dapat Di-Bypass)
1. Unggah video menggunakan \`POST ${base}/media/presign\` -> PUT ke Cloudflare R2 -> \`POST ${base}/media/complete\`.
2. **Saat Telegram Router aktif dan \`approval_required = true\`, pemanggilan langsung \`POST /publish\` atau \`POST /schedule\` akan ditolak secara otoritatif dengan \`403 TELEGRAM_APPROVAL_REQUIRED\`**. Kirim kartu persetujuan interaktif ke Telegram melalui \`POST ${base}/tasks/<TASK_ID>/approval\` (atau \`POST ${base}/approvals\`):
\`\`\`bash
curl -s -X POST "${base}/tasks/<TASK_ID>/approval" \\
  -H "Authorization: Bearer <CLIPMEDIA_AGENT_API_KEY>" \\
  -H "X-Task-Lease-Token: <TASK_LEASE_TOKEN>" \\
  -H "Content-Type: application/json" \\
  -d '{
    "leaseToken": "<TASK_LEASE_TOKEN>",
    "workerId": "${agent.slug}-worker-1",
    "mediaAssetId": "<MEDIA_ASSET_ID>",
    "caption": "Caption publikasi (tanpa judul manual wajib)",
    "hashtags": "#shorts #clipmedia",
    "accountIds": [],
    "scheduleMode": "now"
  }'
\`\`\`
3. Pengguna akan melihat tombol **✅ Setujui Publikasi** dan **❌ Tolak** di Telegram. Persetujuan bersifat sekali pakai (*single-use* atomik di Supabase lintas instance), memiliki batas waktu kedaluwarsa, terikat hash SHA-256, dan memvalidasi ulang izin akun agen sebelum memasukkan job publikasi ke antrean.
`;
}

export async function getWorkspaceAgentDetail(params: {
  workspaceId: string;
  agentId: string;
  apiBaseUrl: string;
}): Promise<
  AgentOperationResult<{
    agent: AiAgentSummaryDTO;
    recentMedia: Array<Record<string, unknown>>;
    recentJobs: Array<Record<string, unknown>>;
    scheduledJobs: Array<Record<string, unknown>>;
    failedJobs: Array<Record<string, unknown>>;
    recentActivityLogs: Array<Record<string, unknown>>;
    setupGuide: string;
    connectorGuide: string;
  }>
> {
  await Promise.all([
    refreshAgentsFromSupabase(params.workspaceId),
    refreshAccountGroupsFromSupabase(params.workspaceId),
  ]);

  const raw = getLocalAgentById(params.workspaceId, params.agentId);
  if (!raw) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'AI Agent tidak ditemukan pada workspace ini.',
      errorCode: 'AGENT_NOT_FOUND',
      errorCategory: 'not_found',
    };
  }

  const agent = enrichAgentSummary(params.workspaceId, raw);

  const recentMedia = db
    .prepare(
      `SELECT id, original_filename, title, caption, hashtags, file_size_bytes, status, storage_status, created_at
       FROM media_assets
       WHERE workspace_id = ? AND agent_id = ? AND deleted_at IS NULL AND status != 'deleted'
       ORDER BY created_at DESC LIMIT 30`
    )
    .all(params.workspaceId, params.agentId) as Array<Record<string, unknown>>;

  const jobSelect = `
    SELECT pj.id, pj.post_id, pj.media_asset_id, pj.social_account_id, pj.platform, pj.status,
           pj.progress_pct, pj.retry_count, pj.max_retries, pj.scheduled_for, pj.completed_at,
           pj.published_url, pj.error_code, pj.error_message, pj.created_at, pj.updated_at,
           p.title AS post_title, p.universal_caption, p.hashtags,
           sa.display_name AS account_name, sa.username AS account_username
    FROM publish_jobs pj
    JOIN posts p ON p.id = pj.post_id
    JOIN social_accounts sa ON sa.id = pj.social_account_id
    WHERE pj.workspace_id = ? AND COALESCE(pj.agent_id, p.agent_id) = ?
  `;

  const recentJobs = db
    .prepare(`${jobSelect} ORDER BY pj.created_at DESC LIMIT 40`)
    .all(params.workspaceId, params.agentId) as Array<Record<string, unknown>>;

  const scheduledJobs = db
    .prepare(`${jobSelect} AND pj.status = 'Scheduled' ORDER BY pj.scheduled_for ASC LIMIT 30`)
    .all(params.workspaceId, params.agentId) as Array<Record<string, unknown>>;

  const failedJobs = db
    .prepare(`${jobSelect} AND pj.status = 'Failed' ORDER BY pj.updated_at DESC LIMIT 30`)
    .all(params.workspaceId, params.agentId) as Array<Record<string, unknown>>;

  const recentActivityLogs = db
    .prepare(
      `SELECT l.id, l.api_key_id, l.method, l.path, l.status_code, l.duration_ms, l.error_message, l.created_at,
              COALESCE(k.name, l.api_key_name) AS key_name,
              COALESCE(k.key_prefix, l.api_key_prefix) AS key_prefix
       FROM api_activity_logs l
       LEFT JOIN api_keys k ON k.id = l.api_key_id
       WHERE l.workspace_id = ? AND COALESCE(l.agent_id, k.agent_id) = ?
       ORDER BY l.created_at DESC LIMIT 50`
    )
    .all(params.workspaceId, params.agentId) as Array<Record<string, unknown>>;

  const setupGuide = generateAgentSetupGuide({ agent, apiBaseUrl: params.apiBaseUrl });
  const connectorGuide = generateMuseConnectorGuide({ agent, apiBaseUrl: params.apiBaseUrl });

  return {
    ok: true,
    agent,
    recentMedia,
    recentJobs,
    scheduledJobs,
    failedJobs,
    recentActivityLogs,
    setupGuide,
    connectorGuide,
  };
}

export function sanitizeAgentError(err: unknown, fallback: string): string {
  return sanitizeSupabaseErrorMessage(err instanceof Error ? err.message : fallback, fallback);
}

export async function pauseWorkspaceAgent(params: {
  workspaceId: string;
  agentId: string;
  reason?: string | null;
}): Promise<AgentOperationResult<{ agent: AiAgentSummaryDTO }>> {
  await refreshAgentsFromSupabase(params.workspaceId).catch(() => undefined);
  const existing = getLocalAgentById(params.workspaceId, params.agentId);
  if (!existing || existing.archived_at) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'AI Agent tidak ditemukan pada workspace ini.',
      errorCode: 'AGENT_NOT_FOUND',
      errorCategory: 'not_found',
    };
  }
  const ts = nowIso();
  const reason = (params.reason || '').trim() || 'Dijeda sementara oleh Super Admin';
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('ai_agents')
      .update({
        is_paused: true,
        paused_at: ts,
        pause_reason: reason,
        updated_at: ts,
      })
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.agentId)
      .select('*')
      .maybeSingle();
    if (error && !/is_paused|pause_reason/i.test(error.message || '')) {
      return {
        ok: false,
        httpStatus: 503,
        error: `Gagal menjeda AI Agent di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
        errorCode: 'SUPABASE_PERSISTENCE_ERROR',
        errorCategory: 'database',
      };
    }
    if (data) {
      db.exec('PRAGMA foreign_keys = OFF;');
      try {
        hydrateAiAgentRowLocally(data as Record<string, unknown>, ts);
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }
  db.prepare(
    `UPDATE ai_agents SET is_paused = 1, paused_at = ?, pause_reason = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`
  ).run(ts, reason, ts, params.workspaceId, params.agentId);

  const updated = getLocalAgentById(params.workspaceId, params.agentId)!;
  return { ok: true, agent: enrichAgentSummary(params.workspaceId, updated) };
}

export async function resumeWorkspaceAgent(params: {
  workspaceId: string;
  agentId: string;
}): Promise<AgentOperationResult<{ agent: AiAgentSummaryDTO }>> {
  await refreshAgentsFromSupabase(params.workspaceId).catch(() => undefined);
  const existing = getLocalAgentById(params.workspaceId, params.agentId);
  if (!existing || existing.archived_at) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'AI Agent tidak ditemukan pada workspace ini.',
      errorCode: 'AGENT_NOT_FOUND',
      errorCategory: 'not_found',
    };
  }
  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('ai_agents')
      .update({
        is_paused: false,
        paused_at: null,
        pause_reason: null,
        updated_at: ts,
      })
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.agentId)
      .select('*')
      .maybeSingle();
    if (error && !/is_paused|pause_reason/i.test(error.message || '')) {
      return {
        ok: false,
        httpStatus: 503,
        error: `Gagal melanjutkan AI Agent di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
        errorCode: 'SUPABASE_PERSISTENCE_ERROR',
        errorCategory: 'database',
      };
    }
    if (data) {
      db.exec('PRAGMA foreign_keys = OFF;');
      try {
        hydrateAiAgentRowLocally(data as Record<string, unknown>, ts);
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }
  db.prepare(
    `UPDATE ai_agents SET is_paused = 0, paused_at = NULL, pause_reason = NULL, updated_at = ? WHERE workspace_id = ? AND id = ?`
  ).run(ts, params.workspaceId, params.agentId);

  const updated = getLocalAgentById(params.workspaceId, params.agentId)!;
  return { ok: true, agent: enrichAgentSummary(params.workspaceId, updated) };
}

export async function updateAgentCapabilities(params: {
  workspaceId: string;
  agentId: string;
  capabilities: Record<string, boolean>;
}): Promise<AgentOperationResult<{ agent: AiAgentSummaryDTO }>> {
  await refreshAgentsFromSupabase(params.workspaceId).catch(() => undefined);
  const existing = getLocalAgentById(params.workspaceId, params.agentId);
  if (!existing || existing.archived_at) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'AI Agent tidak ditemukan pada workspace ini.',
      errorCode: 'AGENT_NOT_FOUND',
      errorCategory: 'not_found',
    };
  }
  const merged: Record<string, boolean> = {
    ...existing.capabilities,
  };
  for (const [k, v] of Object.entries(params.capabilities)) {
    if (typeof v === 'boolean') merged[k] = v;
  }
  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('ai_agents')
      .update({
        capabilities: merged,
        updated_at: ts,
      })
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.agentId)
      .select('*')
      .maybeSingle();
    if (error && !/capabilities/i.test(error.message || '')) {
      return {
        ok: false,
        httpStatus: 503,
        error: `Gagal memperbarui kapabilitas AI Agent di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
        errorCode: 'SUPABASE_PERSISTENCE_ERROR',
        errorCategory: 'database',
      };
    }
    if (data) {
      db.exec('PRAGMA foreign_keys = OFF;');
      try {
        hydrateAiAgentRowLocally(data as Record<string, unknown>, ts);
      } finally {
        db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }
  db.prepare(
    `UPDATE ai_agents SET capabilities_json = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`
  ).run(JSON.stringify(merged), ts, params.workspaceId, params.agentId);

  const updated = getLocalAgentById(params.workspaceId, params.agentId)!;
  return { ok: true, agent: enrichAgentSummary(params.workspaceId, updated) };
}

