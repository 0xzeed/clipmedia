import { db, newId, nowIso } from './db.ts';
import { createSupabaseAdminClient, sanitizeSupabaseErrorMessage } from './supabase.ts';
import {
  insertMediaAuditLogAuthoritative,
  refreshAccountGroupsFromSupabase,
  refreshAgentsFromSupabase,
  refreshMediaAssetsFromSupabase,
} from './sync.ts';
import {
  getLocalAgentById,
  listLocalWorkspaceAgents,
  resolveAgentAllowedAccounts,
} from './agents.ts';

export type LegacyEvidenceStrength = 'strong' | 'supporting' | 'warning';
export type LegacyEligibilityBucket = 'verified' | 'ambiguous';

export interface OwnershipEvidenceItem {
  code: string;
  label: string;
  strength: LegacyEvidenceStrength;
}

export interface LegacyMediaCandidate {
  id: string;
  original_filename: string;
  title: string | null;
  caption: string;
  hashtags: string;
  source_type: string;
  api_key_id: string | null;
  file_size_bytes: number;
  status: string;
  storage_status: string;
  created_at: string;
  relatedPostCount: number;
  relatedJobCount: number;
  targetAccountNames: string[];
  bucket: LegacyEligibilityBucket;
  evidence: OwnershipEvidenceItem[];
}

export interface LegacyPostCandidate {
  id: string;
  media_asset_id: string;
  title: string;
  universal_caption: string;
  hashtags: string;
  source_type: string;
  api_key_id: string | null;
  schedule_mode: string;
  scheduled_at: string | null;
  created_at: string;
  jobCount: number;
  targetAccounts: Array<{ id: string; platform: string; display_name: string }>;
  bucket: LegacyEligibilityBucket;
  evidence: OwnershipEvidenceItem[];
}

export interface LegacyJobCandidate {
  id: string;
  post_id: string;
  media_asset_id: string;
  social_account_id: string;
  platform: string;
  account_name: string;
  status: string;
  scheduled_for: string;
  published_url: string | null;
  completed_at: string | null;
  created_at: string;
  post_title: string;
  source_type: string;
  api_key_id: string | null;
  bucket: LegacyEligibilityBucket;
  evidence: OwnershipEvidenceItem[];
}

export interface LegacyMigrationAuditEntry {
  id: string;
  actor_id: string | null;
  status: string;
  summary: string;
  details: Record<string, unknown>;
  created_at: string;
}

export interface LegacyMigrationScanResult {
  agent: {
    id: string;
    name: string;
    slug: string;
    linkedApiKeys: Array<{ id: string; name: string; key_prefix: string; created_at: string }>;
    allowedAccountCount: number;
  };
  scannedAt: string;
  summary: {
    verifiedMediaCount: number;
    ambiguousMediaCount: number;
    verifiedPostsCount: number;
    ambiguousPostsCount: number;
    verifiedJobsCount: number;
    ambiguousJobsCount: number;
    protectedManualMediaCount: number;
    protectedManualPostsCount: number;
    protectedManualJobsCount: number;
    alreadyAssignedMediaCount: number;
    alreadyAssignedJobsCount: number;
  };
  media: LegacyMediaCandidate[];
  posts: LegacyPostCandidate[];
  jobs: LegacyJobCandidate[];
  auditLogs: LegacyMigrationAuditEntry[];
}

export interface LegacyMigrationExecuteInput {
  workspaceId: string;
  agentId: string;
  actorId: string | null;
  mediaAssetIds?: string[];
  postIds?: string[];
  publishJobIds?: string[];
  includeRelatedRecords?: boolean;
  allowAmbiguous?: boolean;
}

export interface LegacyMigrationExecuteResult {
  ok: true;
  agentId: string;
  agentName: string;
  migrated: {
    mediaCount: number;
    postsCount: number;
    jobsCount: number;
    mediaIds: string[];
    postIds: string[];
    jobIds: string[];
  };
  alreadyAssigned: {
    mediaCount: number;
    postsCount: number;
    jobsCount: number;
  };
  skipped: {
    manualProtectedCount: number;
    otherAgentOwnedCount: number;
    ambiguousUnconfirmedCount: number;
    notFoundCount: number;
  };
  auditLogId: string;
  summary: string;
}

const ACTIVITY_WINDOW_MS = 120 * 1000; // ±2 minutes window for correlating API activity logs

function toMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

function hasActivityNear(timestamps: number[], targetMs: number): boolean {
  if (!targetMs || timestamps.length === 0) return false;
  for (const t of timestamps) {
    if (Math.abs(t - targetMs) <= ACTIVITY_WINDOW_MS) return true;
  }
  return false;
}

function isNonManualLegacySource(sourceType: string | null | undefined): boolean {
  const s = String(sourceType || 'manual').toLowerCase();
  return s !== 'manual';
}

export async function listLegacyMigrationAuditLogs(
  workspaceId: string,
  agentId?: string,
  limit = 20
): Promise<LegacyMigrationAuditEntry[]> {
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      const { data } = await admin
        .from('media_audit_logs')
        .select('id, actor_id, status, summary, details, created_at')
        .eq('workspace_id', workspaceId)
        .eq('action', 'legacy_agent_migration')
        .order('created_at', { ascending: false })
        .limit(50);
      if (Array.isArray(data) && data.length > 0) {
        const mapped = (data as Array<Record<string, unknown>>).map((r) => ({
          id: String(r.id),
          actor_id: r.actor_id ? String(r.actor_id) : null,
          status: String(r.status || 'success'),
          summary: String(r.summary || ''),
          details:
            r.details && typeof r.details === 'object' && !Array.isArray(r.details)
              ? (r.details as Record<string, unknown>)
              : {},
          created_at: String(r.created_at || nowIso()),
        }));
        return (agentId
          ? mapped.filter((e) => !e.details.targetAgentId || e.details.targetAgentId === agentId)
          : mapped
        ).slice(0, limit);
      }
    } catch {
      // fallback to local SQLite
    }
  }

  const rows = db
    .prepare(
      `SELECT id, actor_id, status, summary, details_json, created_at
       FROM media_audit_logs
       WHERE workspace_id = ? AND action = 'legacy_agent_migration'
       ORDER BY created_at DESC
       LIMIT 50`
    )
    .all(workspaceId) as Array<{
    id: string;
    actor_id: string | null;
    status: string;
    summary: string;
    details_json: string;
    created_at: string;
  }>;

  const parsed = rows.map((r) => {
    let details: Record<string, unknown> = {};
    try {
      const p = JSON.parse(r.details_json || '{}');
      if (p && typeof p === 'object' && !Array.isArray(p)) details = p as Record<string, unknown>;
    } catch {
      details = {};
    }
    return {
      id: r.id,
      actor_id: r.actor_id,
      status: r.status,
      summary: r.summary,
      details,
      created_at: r.created_at,
    };
  });

  return (agentId
    ? parsed.filter((e) => !e.details.targetAgentId || e.details.targetAgentId === agentId)
    : parsed
  ).slice(0, limit);
}

/**
 * Scans workspace historical records (agent_id IS NULL) and evaluates concrete
 * ownership evidence linking them to the target AI Agent WITHOUT blindly assuming
 * all NULL rows belong to the agent.
 */
export async function scanLegacyRecordsForAgent(params: {
  workspaceId: string;
  agentId: string;
}): Promise<
  | { ok: true; scan: LegacyMigrationScanResult }
  | { ok: false; httpStatus: number; error: string; errorCode: string }
> {
  const { workspaceId, agentId } = params;

  await Promise.all([
    refreshAgentsFromSupabase(workspaceId),
    refreshAccountGroupsFromSupabase(workspaceId),
    refreshMediaAssetsFromSupabase(workspaceId),
  ]).catch(() => undefined);

  const agent = getLocalAgentById(workspaceId, agentId);
  if (!agent) {
    return {
      ok: false,
      httpStatus: 404,
      error: 'AI Agent tidak ditemukan pada workspace ini.',
      errorCode: 'AGENT_NOT_FOUND',
    };
  }

  // Gather API keys bound to this agent vs other agents
  const allKeys = db
    .prepare(
      `SELECT id, name, key_prefix, agent_id, created_at
       FROM api_keys
       WHERE workspace_id = ?
       ORDER BY created_at ASC`
    )
    .all(workspaceId) as Array<{
    id: string;
    name: string;
    key_prefix: string;
    agent_id: string | null;
    created_at: string;
  }>;

  const agentKeys = allKeys.filter((k) => k.agent_id === agentId);
  const agentKeyIdSet = new Set(agentKeys.map((k) => k.id));
  const otherAgentKeyIdSet = new Set(
    allKeys.filter((k) => k.agent_id && k.agent_id !== agentId).map((k) => k.id)
  );
  const earliestAgentKeyMs =
    agentKeys.length > 0 ? Math.min(...agentKeys.map((k) => toMs(k.created_at) || Number.MAX_SAFE_INTEGER)) : 0;

  // Resolve allowed accounts for this agent vs other active agents (to detect overlap/ambiguity)
  const agentAllowedAccountIds = new Set(resolveAgentAllowedAccounts(workspaceId, agent));
  const otherAgents = listLocalWorkspaceAgents(workspaceId, { includeArchived: false }).filter(
    (a) => a.id !== agentId
  );
  const otherAgentAccountIds = new Set<string>();
  for (const oa of otherAgents) {
    for (const accId of resolveAgentAllowedAccounts(workspaceId, oa)) {
      otherAgentAccountIds.add(accId);
    }
  }

  // Load API activity logs for this agent's API keys to correlate upload/publish timestamps
  const mediaActivityMs: number[] = [];
  const publishActivityMs: number[] = [];
  if (agentKeys.length > 0) {
    const placeholders = agentKeys.map(() => '?').join(',');
    const logs = db
      .prepare(
        `SELECT method, path, status_code, created_at
         FROM api_activity_logs
         WHERE workspace_id = ? AND api_key_id IN (${placeholders}) AND status_code < 400`
      )
      .all(workspaceId, ...agentKeys.map((k) => k.id)) as Array<{
      method: string;
      path: string;
      status_code: number;
      created_at: string;
    }>;

    for (const l of logs) {
      const m = toMs(l.created_at);
      if (!m) continue;
      if (l.method === 'POST' && /\/media\/(presign|complete|from-url)/i.test(l.path)) {
        mediaActivityMs.push(m);
      } else if (l.method === 'POST' && /\/(publish|schedule)/i.test(l.path)) {
        publishActivityMs.push(m);
      }
    }
  }

  // Protected manual counts & already-assigned counts
  const protectedManualMediaCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM media_assets
           WHERE workspace_id = ? AND agent_id IS NULL AND source_type = 'manual' AND deleted_at IS NULL`
        )
        .get(workspaceId) as { cnt: number }
    ).cnt || 0
  );
  const protectedManualPostsCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM posts
           WHERE workspace_id = ? AND agent_id IS NULL AND source_type = 'manual'`
        )
        .get(workspaceId) as { cnt: number }
    ).cnt || 0
  );
  const protectedManualJobsCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM publish_jobs j
           JOIN posts p ON p.id = j.post_id
           WHERE j.workspace_id = ? AND j.agent_id IS NULL AND p.source_type = 'manual'`
        )
        .get(workspaceId) as { cnt: number }
    ).cnt || 0
  );

  const alreadyAssignedMediaCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM media_assets
           WHERE workspace_id = ? AND agent_id = ? AND deleted_at IS NULL`
        )
        .get(workspaceId, agentId) as { cnt: number }
    ).cnt || 0
  );
  const alreadyAssignedJobsCount = Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM publish_jobs
           WHERE workspace_id = ? AND agent_id = ?`
        )
        .get(workspaceId, agentId) as { cnt: number }
    ).cnt || 0
  );

  // Preload post_targets & social account display info for workspace
  const targetRows = db
    .prepare(
      `SELECT pt.post_id, pt.social_account_id, sa.platform, sa.display_name
       FROM post_targets pt
       JOIN posts p ON p.id = pt.post_id
       JOIN social_accounts sa ON sa.id = pt.social_account_id
       WHERE p.workspace_id = ?`
    )
    .all(workspaceId) as Array<{
    post_id: string;
    social_account_id: string;
    platform: string;
    display_name: string;
  }>;
  const targetsByPost = new Map<string, Array<{ id: string; platform: string; display_name: string }>>();
  for (const t of targetRows) {
    const list = targetsByPost.get(t.post_id) || [];
    list.push({ id: t.social_account_id, platform: t.platform, display_name: t.display_name });
    targetsByPost.set(t.post_id, list);
  }

  // Preload all non-manual posts (including already assigned) to correlate media_assets <-> posts
  const allWorkspacePosts = db
    .prepare(
      `SELECT id, media_asset_id, title, universal_caption, hashtags, source_type, agent_id, api_key_id,
              schedule_mode, scheduled_at, created_at
       FROM posts
       WHERE workspace_id = ?`
    )
    .all(workspaceId) as Array<{
    id: string;
    media_asset_id: string;
    title: string;
    universal_caption: string;
    hashtags: string;
    source_type: string;
    agent_id: string | null;
    api_key_id: string | null;
    schedule_mode: string;
    scheduled_at: string | null;
    created_at: string;
  }>;

  const postsByMedia = new Map<string, typeof allWorkspacePosts>();
  for (const p of allWorkspacePosts) {
    const arr = postsByMedia.get(p.media_asset_id) || [];
    arr.push(p);
    postsByMedia.set(p.media_asset_id, arr);
  }

  // Preload job counts per post & media
  const allJobs = db
    .prepare(
      `SELECT j.id, j.post_id, j.media_asset_id, j.social_account_id, j.platform, j.status,
              j.agent_id, j.scheduled_for, j.published_url, j.completed_at, j.created_at,
              sa.display_name AS account_name,
              p.title AS post_title, p.source_type AS post_source_type, p.agent_id AS post_agent_id,
              p.api_key_id AS post_api_key_id,
              ma.agent_id AS media_agent_id, ma.api_key_id AS media_api_key_id, ma.source_type AS media_source_type
       FROM publish_jobs j
       JOIN posts p ON p.id = j.post_id
       JOIN media_assets ma ON ma.id = j.media_asset_id
       JOIN social_accounts sa ON sa.id = j.social_account_id
       WHERE j.workspace_id = ?
       ORDER BY j.created_at DESC`
    )
    .all(workspaceId) as Array<{
    id: string;
    post_id: string;
    media_asset_id: string;
    social_account_id: string;
    platform: string;
    status: string;
    agent_id: string | null;
    scheduled_for: string;
    published_url: string | null;
    completed_at: string | null;
    created_at: string;
    account_name: string;
    post_title: string;
    post_source_type: string;
    post_agent_id: string | null;
    post_api_key_id: string | null;
    media_agent_id: string | null;
    media_api_key_id: string | null;
    media_source_type: string;
  }>;

  const jobCountByPost = new Map<string, number>();
  const jobCountByMedia = new Map<string, number>();
  for (const j of allJobs) {
    jobCountByPost.set(j.post_id, (jobCountByPost.get(j.post_id) || 0) + 1);
    jobCountByMedia.set(j.media_asset_id, (jobCountByMedia.get(j.media_asset_id) || 0) + 1);
  }

  // Helper to evaluate target account exclusivity
  const evaluateAccountScope = (accountIds: string[]): {
    allInAgent: boolean;
    anyOutsideAgent: boolean;
    anyOverlapOtherAgent: boolean;
  } => {
    if (accountIds.length === 0) {
      return { allInAgent: false, anyOutsideAgent: false, anyOverlapOtherAgent: false };
    }
    const allInAgent = accountIds.every((id) => agentAllowedAccountIds.has(id));
    const anyOutsideAgent = accountIds.some((id) => !agentAllowedAccountIds.has(id));
    const anyOverlapOtherAgent = accountIds.some((id) => otherAgentAccountIds.has(id));
    return { allInAgent, anyOutsideAgent, anyOverlapOtherAgent };
  };

  // -------------------------------------------------------------------------
  // 1. Evaluate Legacy Media Assets (agent_id IS NULL, non-manual)
  // -------------------------------------------------------------------------
  const legacyMediaRows = db
    .prepare(
      `SELECT id, original_filename, title, caption, hashtags, source_type, api_key_id,
              file_size_bytes, status, storage_status, created_at
       FROM media_assets
       WHERE workspace_id = ?
         AND agent_id IS NULL
         AND deleted_at IS NULL
         AND status != 'aborted'
         AND source_type != 'manual'
       ORDER BY created_at DESC`
    )
    .all(workspaceId) as Array<{
    id: string;
    original_filename: string;
    title: string | null;
    caption: string;
    hashtags: string;
    source_type: string;
    api_key_id: string | null;
    file_size_bytes: number;
    status: string;
    storage_status: string;
    created_at: string;
  }>;

  const mediaCandidates: LegacyMediaCandidate[] = [];
  for (const m of legacyMediaRows) {
    // Skip if api_key_id explicitly belongs to a DIFFERENT agent
    if (m.api_key_id && otherAgentKeyIdSet.has(m.api_key_id)) continue;

    const evidence: OwnershipEvidenceItem[] = [];
    const linkedPosts = postsByMedia.get(m.id) || [];

    // Skip if any linked post is explicitly owned by a DIFFERENT agent
    if (linkedPosts.some((p) => p.agent_id && p.agent_id !== agentId)) continue;

    const targetAccountMap = new Map<string, string>();
    for (const p of linkedPosts) {
      for (const t of targetsByPost.get(p.id) || []) {
        targetAccountMap.set(t.id, `${t.display_name} (${t.platform})`);
      }
    }
    const targetIds = Array.from(targetAccountMap.keys());
    const scope = evaluateAccountScope(targetIds);

    if (m.api_key_id && agentKeyIdSet.has(m.api_key_id)) {
      evidence.push({
        code: 'DIRECT_API_KEY_MATCH',
        label: 'api_key_id cocok langsung dengan API Key milik agen ini',
        strength: 'strong',
      });
    }

    if (linkedPosts.some((p) => p.agent_id === agentId || (p.api_key_id && agentKeyIdSet.has(p.api_key_id)))) {
      evidence.push({
        code: 'LINKED_POST_OWNER_MATCH',
        label: 'Direferensikan oleh post milik agen/API Key ini',
        strength: 'strong',
      });
    }

    const createdMs = toMs(m.created_at);
    if (hasActivityNear(mediaActivityMs, createdMs)) {
      evidence.push({
        code: 'ACTIVITY_LOG_CORRELATION',
        label: 'Waktu unggah berkorelasi dengan log API Key agen ini',
        strength: 'strong',
      });
    }

    if (
      m.source_type === 'muse_agent' &&
      targetIds.length > 0 &&
      scope.allInAgent &&
      !scope.anyOverlapOtherAgent &&
      agentKeys.length > 0 &&
      (!earliestAgentKeyMs || createdMs >= earliestAgentKeyMs - 60_000)
    ) {
      evidence.push({
        code: 'EXCLUSIVE_TARGET_ACCOUNTS_MATCH',
        label: `100% akun tujuan (${targetIds.length}) eksklusif milik cakupan agen ini`,
        strength: 'strong',
      });
    }

    if (m.source_type === 'muse_agent') {
      evidence.push({
        code: 'SOURCE_TYPE_MUSE',
        label: 'source_type = muse_agent (riwayat pra-upgrade)',
        strength: 'supporting',
      });
    }

    if (scope.anyOutsideAgent) {
      evidence.push({
        code: 'TARGET_ACCOUNT_OUTSIDE_AGENT',
        label: 'Sebagian akun tujuan berada di luar izin agen ini — butuh tinjauan manual',
        strength: 'warning',
      });
    }
    if (scope.anyOverlapOtherAgent) {
      evidence.push({
        code: 'OVERLAPPING_AGENT_ACCOUNTS',
        label: 'Akun tujuan juga dimiliki agen lain — status ambigu',
        strength: 'warning',
      });
    }

    const hasStrong = evidence.some((e) => e.strength === 'strong');
    const hasWarning = evidence.some((e) => e.strength === 'warning');
    if (!hasStrong) {
      evidence.push({
        code: 'NO_DIRECT_KEY_EVIDENCE',
        label: 'Tidak ada bukti api_key_id / log aktivitas langsung — butuh konfirmasi manual Super Admin',
        strength: 'warning',
      });
    }

    mediaCandidates.push({
      id: m.id,
      original_filename: m.original_filename,
      title: m.title,
      caption: m.caption,
      hashtags: m.hashtags,
      source_type: m.source_type,
      api_key_id: m.api_key_id,
      file_size_bytes: Number(m.file_size_bytes || 0),
      status: m.status,
      storage_status: m.storage_status,
      created_at: m.created_at,
      relatedPostCount: linkedPosts.length,
      relatedJobCount: jobCountByMedia.get(m.id) || 0,
      targetAccountNames: Array.from(targetAccountMap.values()),
      bucket: hasStrong && !hasWarning ? 'verified' : 'ambiguous',
      evidence,
    });
  }

  const mediaBucketMap = new Map<string, LegacyEligibilityBucket>(
    mediaCandidates.map((m) => [m.id, m.bucket])
  );
  const mediaAssignedOwnerMap = new Map<string, string | null>(
    (
      db
        .prepare(`SELECT id, agent_id FROM media_assets WHERE workspace_id = ?`)
        .all(workspaceId) as Array<{ id: string; agent_id: string | null }>
    ).map((r) => [r.id, r.agent_id])
  );

  // -------------------------------------------------------------------------
  // 2. Evaluate Legacy Posts (agent_id IS NULL, non-manual)
  // -------------------------------------------------------------------------
  const postCandidates: LegacyPostCandidate[] = [];
  for (const p of allWorkspacePosts) {
    if (p.agent_id !== null) continue;
    if (!isNonManualLegacySource(p.source_type)) continue;
    if (p.api_key_id && otherAgentKeyIdSet.has(p.api_key_id)) continue;

    const mediaOwner = mediaAssignedOwnerMap.get(p.media_asset_id) ?? null;
    if (mediaOwner && mediaOwner !== agentId) continue;

    const evidence: OwnershipEvidenceItem[] = [];
    const targets = targetsByPost.get(p.id) || [];
    const targetIds = targets.map((t) => t.id);
    const scope = evaluateAccountScope(targetIds);
    const createdMs = toMs(p.created_at);

    if (p.api_key_id && agentKeyIdSet.has(p.api_key_id)) {
      evidence.push({
        code: 'DIRECT_API_KEY_MATCH',
        label: 'api_key_id cocok langsung dengan API Key milik agen ini',
        strength: 'strong',
      });
    }
    if (mediaOwner === agentId) {
      evidence.push({
        code: 'LINKED_MEDIA_ALREADY_ASSIGNED',
        label: 'Media asset terkait sudah dimiliki agen ini',
        strength: 'strong',
      });
    } else if (mediaBucketMap.get(p.media_asset_id) === 'verified') {
      evidence.push({
        code: 'LINKED_MEDIA_VERIFIED',
        label: 'Media asset terkait terverifikasi milik agen ini',
        strength: 'strong',
      });
    }
    if (hasActivityNear(publishActivityMs, createdMs)) {
      evidence.push({
        code: 'ACTIVITY_LOG_CORRELATION',
        label: 'Waktu publikasi berkorelasi dengan log API Key agen ini',
        strength: 'strong',
      });
    }
    if (
      p.source_type === 'muse_agent' &&
      targetIds.length > 0 &&
      scope.allInAgent &&
      !scope.anyOverlapOtherAgent &&
      agentKeys.length > 0 &&
      (!earliestAgentKeyMs || createdMs >= earliestAgentKeyMs - 60_000)
    ) {
      evidence.push({
        code: 'EXCLUSIVE_TARGET_ACCOUNTS_MATCH',
        label: `100% akun tujuan (${targetIds.length}) eksklusif milik cakupan agen ini`,
        strength: 'strong',
      });
    }
    if (p.source_type === 'muse_agent') {
      evidence.push({
        code: 'SOURCE_TYPE_MUSE',
        label: 'source_type = muse_agent',
        strength: 'supporting',
      });
    }
    if (scope.anyOutsideAgent) {
      evidence.push({
        code: 'TARGET_ACCOUNT_OUTSIDE_AGENT',
        label: 'Menargetkan akun di luar izin agen ini — butuh tinjauan manual',
        strength: 'warning',
      });
    }
    if (scope.anyOverlapOtherAgent) {
      evidence.push({
        code: 'OVERLAPPING_AGENT_ACCOUNTS',
        label: 'Akun tujuan juga digunakan agen lain — status ambigu',
        strength: 'warning',
      });
    }

    const hasStrong = evidence.some((e) => e.strength === 'strong');
    const hasWarning = evidence.some((e) => e.strength === 'warning');
    if (!hasStrong) {
      evidence.push({
        code: 'NO_DIRECT_KEY_EVIDENCE',
        label: 'Belum ada bukti langsung API Key/log — butuh konfirmasi manual Super Admin',
        strength: 'warning',
      });
    }

    postCandidates.push({
      id: p.id,
      media_asset_id: p.media_asset_id,
      title: p.title,
      universal_caption: p.universal_caption,
      hashtags: p.hashtags,
      source_type: p.source_type,
      api_key_id: p.api_key_id,
      schedule_mode: p.schedule_mode,
      scheduled_at: p.scheduled_at,
      created_at: p.created_at,
      jobCount: jobCountByPost.get(p.id) || 0,
      targetAccounts: targets,
      bucket: hasStrong && !hasWarning ? 'verified' : 'ambiguous',
      evidence,
    });
  }

  const postBucketMap = new Map<string, LegacyEligibilityBucket>(
    postCandidates.map((p) => [p.id, p.bucket])
  );

  // -------------------------------------------------------------------------
  // 3. Evaluate Legacy Publish Jobs (agent_id IS NULL, non-manual parent post)
  // -------------------------------------------------------------------------
  const jobCandidates: LegacyJobCandidate[] = [];
  for (const j of allJobs) {
    if (j.agent_id !== null) continue;
    if (!isNonManualLegacySource(j.post_source_type)) continue;
    if (j.post_agent_id && j.post_agent_id !== agentId) continue;
    if (j.media_agent_id && j.media_agent_id !== agentId) continue;
    if (j.post_api_key_id && otherAgentKeyIdSet.has(j.post_api_key_id)) continue;

    const evidence: OwnershipEvidenceItem[] = [];
    const scope = evaluateAccountScope([j.social_account_id]);
    const createdMs = toMs(j.created_at);

    if (j.post_api_key_id && agentKeyIdSet.has(j.post_api_key_id)) {
      evidence.push({
        code: 'DIRECT_API_KEY_MATCH',
        label: 'Parent post memiliki api_key_id milik agen ini',
        strength: 'strong',
      });
    }
    if (j.post_agent_id === agentId || j.media_agent_id === agentId) {
      evidence.push({
        code: 'LINKED_PARENT_ASSIGNED',
        label: 'Post atau media induk sudah ditautkan ke agen ini',
        strength: 'strong',
      });
    } else if (postBucketMap.get(j.post_id) === 'verified' || mediaBucketMap.get(j.media_asset_id) === 'verified') {
      evidence.push({
        code: 'LINKED_PARENT_VERIFIED',
        label: 'Post/media induk terverifikasi milik agen ini',
        strength: 'strong',
      });
    }
    if (hasActivityNear(publishActivityMs, createdMs)) {
      evidence.push({
        code: 'ACTIVITY_LOG_CORRELATION',
        label: 'Waktu job berkorelasi dengan log API Key agen ini',
        strength: 'strong',
      });
    }
    if (
      j.post_source_type === 'muse_agent' &&
      scope.allInAgent &&
      !scope.anyOverlapOtherAgent &&
      agentKeys.length > 0 &&
      (!earliestAgentKeyMs || createdMs >= earliestAgentKeyMs - 60_000)
    ) {
      evidence.push({
        code: 'EXCLUSIVE_TARGET_ACCOUNT_MATCH',
        label: `Akun tujuan (${j.account_name}) eksklusif milik cakupan agen ini`,
        strength: 'strong',
      });
    }
    if (scope.anyOutsideAgent) {
      evidence.push({
        code: 'TARGET_ACCOUNT_OUTSIDE_AGENT',
        label: `Akun ${j.account_name} di luar cakupan agen ini — butuh tinjauan manual`,
        strength: 'warning',
      });
    }
    if (scope.anyOverlapOtherAgent) {
      evidence.push({
        code: 'OVERLAPPING_AGENT_ACCOUNTS',
        label: 'Akun tujuan juga diizinkan pada agen lain — status ambigu',
        strength: 'warning',
      });
    }

    const hasStrong = evidence.some((e) => e.strength === 'strong');
    const hasWarning = evidence.some((e) => e.strength === 'warning');
    if (!hasStrong) {
      evidence.push({
        code: 'NO_DIRECT_KEY_EVIDENCE',
        label: 'Tidak ada bukti langsung API Key/log — butuh konfirmasi manual Super Admin',
        strength: 'warning',
      });
    }

    jobCandidates.push({
      id: j.id,
      post_id: j.post_id,
      media_asset_id: j.media_asset_id,
      social_account_id: j.social_account_id,
      platform: j.platform,
      account_name: j.account_name,
      status: j.status,
      scheduled_for: j.scheduled_for,
      published_url: j.published_url,
      completed_at: j.completed_at,
      created_at: j.created_at,
      post_title: j.post_title,
      source_type: j.post_source_type,
      api_key_id: j.post_api_key_id,
      bucket: hasStrong && !hasWarning ? 'verified' : 'ambiguous',
      evidence,
    });
  }

  const auditLogs = await listLegacyMigrationAuditLogs(workspaceId, agentId, 20);

  return {
    ok: true,
    scan: {
      agent: {
        id: agent.id,
        name: agent.name,
        slug: agent.slug,
        linkedApiKeys: agentKeys.map((k) => ({
          id: k.id,
          name: k.name,
          key_prefix: k.key_prefix,
          created_at: k.created_at,
        })),
        allowedAccountCount: agentAllowedAccountIds.size,
      },
      scannedAt: nowIso(),
      summary: {
        verifiedMediaCount: mediaCandidates.filter((m) => m.bucket === 'verified').length,
        ambiguousMediaCount: mediaCandidates.filter((m) => m.bucket === 'ambiguous').length,
        verifiedPostsCount: postCandidates.filter((p) => p.bucket === 'verified').length,
        ambiguousPostsCount: postCandidates.filter((p) => p.bucket === 'ambiguous').length,
        verifiedJobsCount: jobCandidates.filter((j) => j.bucket === 'verified').length,
        ambiguousJobsCount: jobCandidates.filter((j) => j.bucket === 'ambiguous').length,
        protectedManualMediaCount,
        protectedManualPostsCount,
        protectedManualJobsCount,
        alreadyAssignedMediaCount,
        alreadyAssignedJobsCount,
      },
      media: mediaCandidates,
      posts: postCandidates,
      jobs: jobCandidates,
      auditLogs,
    },
  };
}

/**
 * Safely, transactionally, and idempotently migrates selected historical records
 * to the target AI Agent. Preserves ALL IDs, R2 keys, timestamps, history, OAuth,
 * and API keys. Never mutates manual uploads or records owned by another agent.
 */
export async function executeLegacyAgentMigration(
  input: LegacyMigrationExecuteInput
): Promise<
  | LegacyMigrationExecuteResult
  | { ok: false; httpStatus: number; error: string; errorCode: string }
> {
  const { workspaceId, agentId, actorId } = input;
  const includeRelated = input.includeRelatedRecords !== false;
  const allowAmbiguous = Boolean(input.allowAmbiguous);

  const scanRes = await scanLegacyRecordsForAgent({ workspaceId, agentId });
  if (!scanRes.ok) return scanRes;
  const scan = scanRes.scan;

  const mediaBucketById = new Map(scan.media.map((m) => [m.id, m.bucket]));
  const postBucketById = new Map(scan.posts.map((p) => [p.id, p.bucket]));
  const jobBucketById = new Map(scan.jobs.map((j) => [j.id, j.bucket]));

  const singleAgentKeyId =
    scan.agent.linkedApiKeys.length === 1 ? scan.agent.linkedApiKeys[0].id : null;

  const reqMediaIds = Array.from(new Set(input.mediaAssetIds || []));
  const reqPostIds = Array.from(new Set(input.postIds || []));
  const reqJobIds = Array.from(new Set(input.publishJobIds || []));

  if (reqMediaIds.length === 0 && reqPostIds.length === 0 && reqJobIds.length === 0) {
    return {
      ok: false,
      httpStatus: 400,
      error: 'Pilih minimal satu aset media, post, atau publish job untuk dimigrasikan.',
      errorCode: 'NO_RECORDS_SELECTED',
    };
  }

  const finalMediaIds = new Set<string>();
  const finalPostIds = new Set<string>();
  const finalJobIds = new Set<string>();

  const alreadyAssigned = { mediaCount: 0, postsCount: 0, jobsCount: 0 };
  const skipped = {
    manualProtectedCount: 0,
    otherAgentOwnedCount: 0,
    ambiguousUnconfirmedCount: 0,
    notFoundCount: 0,
  };

  // 1. Validate requested media assets
  for (const id of reqMediaIds) {
    const row = db
      .prepare(`SELECT id, source_type, agent_id, deleted_at FROM media_assets WHERE workspace_id = ? AND id = ?`)
      .get(workspaceId, id) as
      | { id: string; source_type: string; agent_id: string | null; deleted_at: string | null }
      | undefined;
    if (!row || row.deleted_at) {
      skipped.notFoundCount++;
      continue;
    }
    if (row.source_type === 'manual') {
      skipped.manualProtectedCount++;
      continue;
    }
    if (row.agent_id === agentId) {
      alreadyAssigned.mediaCount++;
      continue;
    }
    if (row.agent_id && row.agent_id !== agentId) {
      skipped.otherAgentOwnedCount++;
      continue;
    }
    const bucket = mediaBucketById.get(id) || 'ambiguous';
    if (bucket === 'ambiguous' && !allowAmbiguous) {
      skipped.ambiguousUnconfirmedCount++;
      continue;
    }
    finalMediaIds.add(id);

    if (includeRelated) {
      const relPosts = db
        .prepare(
          `SELECT id, source_type, agent_id FROM posts
           WHERE workspace_id = ? AND media_asset_id = ? AND agent_id IS NULL AND source_type != 'manual'`
        )
        .all(workspaceId, id) as Array<{ id: string; source_type: string; agent_id: string | null }>;
      for (const rp of relPosts) finalPostIds.add(rp.id);

      const relJobs = db
        .prepare(
          `SELECT j.id FROM publish_jobs j
           JOIN posts p ON p.id = j.post_id
           WHERE j.workspace_id = ? AND j.media_asset_id = ? AND j.agent_id IS NULL AND p.source_type != 'manual'`
        )
        .all(workspaceId, id) as Array<{ id: string }>;
      for (const rj of relJobs) finalJobIds.add(rj.id);
    }
  }

  // 2. Validate requested posts
  for (const id of reqPostIds) {
    const row = db
      .prepare(`SELECT id, media_asset_id, source_type, agent_id FROM posts WHERE workspace_id = ? AND id = ?`)
      .get(workspaceId, id) as
      | { id: string; media_asset_id: string; source_type: string; agent_id: string | null }
      | undefined;
    if (!row) {
      skipped.notFoundCount++;
      continue;
    }
    if (row.source_type === 'manual') {
      skipped.manualProtectedCount++;
      continue;
    }
    if (row.agent_id === agentId) {
      alreadyAssigned.postsCount++;
      continue;
    }
    if (row.agent_id && row.agent_id !== agentId) {
      skipped.otherAgentOwnedCount++;
      continue;
    }
    const bucket = postBucketById.get(id) || 'ambiguous';
    if (bucket === 'ambiguous' && !allowAmbiguous) {
      skipped.ambiguousUnconfirmedCount++;
      continue;
    }
    finalPostIds.add(id);

    if (includeRelated) {
      // Also attach parent non-manual media_asset if still NULL
      const parentMedia = db
        .prepare(
          `SELECT id FROM media_assets
           WHERE workspace_id = ? AND id = ? AND agent_id IS NULL AND deleted_at IS NULL AND source_type != 'manual'`
        )
        .get(workspaceId, row.media_asset_id) as { id: string } | undefined;
      if (parentMedia) finalMediaIds.add(parentMedia.id);

      const childJobs = db
        .prepare(
          `SELECT id FROM publish_jobs WHERE workspace_id = ? AND post_id = ? AND agent_id IS NULL`
        )
        .all(workspaceId, id) as Array<{ id: string }>;
      for (const cj of childJobs) finalJobIds.add(cj.id);
    }
  }

  // 3. Validate requested publish jobs
  for (const id of reqJobIds) {
    const row = db
      .prepare(
        `SELECT j.id, j.post_id, j.media_asset_id, j.agent_id, p.source_type AS post_source_type, p.agent_id AS post_agent_id
         FROM publish_jobs j
         JOIN posts p ON p.id = j.post_id
         WHERE j.workspace_id = ? AND j.id = ?`
      )
      .get(workspaceId, id) as
      | {
          id: string;
          post_id: string;
          media_asset_id: string;
          agent_id: string | null;
          post_source_type: string;
          post_agent_id: string | null;
        }
      | undefined;
    if (!row) {
      skipped.notFoundCount++;
      continue;
    }
    if (row.post_source_type === 'manual') {
      skipped.manualProtectedCount++;
      continue;
    }
    if (row.agent_id === agentId) {
      alreadyAssigned.jobsCount++;
      continue;
    }
    if ((row.agent_id && row.agent_id !== agentId) || (row.post_agent_id && row.post_agent_id !== agentId)) {
      skipped.otherAgentOwnedCount++;
      continue;
    }
    const bucket = jobBucketById.get(id) || 'ambiguous';
    if (bucket === 'ambiguous' && !allowAmbiguous) {
      skipped.ambiguousUnconfirmedCount++;
      continue;
    }
    finalJobIds.add(id);

    if (includeRelated) {
      if (row.post_agent_id === null) finalPostIds.add(row.post_id);
      const parentMedia = db
        .prepare(
          `SELECT id FROM media_assets
           WHERE workspace_id = ? AND id = ? AND agent_id IS NULL AND deleted_at IS NULL AND source_type != 'manual'`
        )
        .get(workspaceId, row.media_asset_id) as { id: string } | undefined;
      if (parentMedia) finalMediaIds.add(parentMedia.id);
    }
  }

  const mediaIdsArr = Array.from(finalMediaIds);
  const postIdsArr = Array.from(finalPostIds);
  const jobIdsArr = Array.from(finalJobIds);

  // 4. Persist authoritatively to Supabase first (only where agent_id IS NULL -> idempotent!)
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      if (mediaIdsArr.length > 0) {
        const patch: Record<string, unknown> = { agent_id: agentId };
        if (singleAgentKeyId) patch.api_key_id = singleAgentKeyId;
        const { error } = await admin
          .from('media_assets')
          .update(patch)
          .eq('workspace_id', workspaceId)
          .in('id', mediaIdsArr)
          .is('agent_id', null)
          .neq('source_type', 'manual');
        if (error) {
          return {
            ok: false,
            httpStatus: 502,
            error: `Gagal memperbarui media_assets di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
            errorCode: 'SUPABASE_MIGRATION_FAILED',
          };
        }
      }

      if (postIdsArr.length > 0) {
        const patch: Record<string, unknown> = { agent_id: agentId };
        if (singleAgentKeyId) patch.api_key_id = singleAgentKeyId;
        const { error } = await admin
          .from('posts')
          .update(patch)
          .eq('workspace_id', workspaceId)
          .in('id', postIdsArr)
          .is('agent_id', null)
          .neq('source_type', 'manual');
        if (error) {
          return {
            ok: false,
            httpStatus: 502,
            error: `Gagal memperbarui posts di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
            errorCode: 'SUPABASE_MIGRATION_FAILED',
          };
        }
      }

      if (jobIdsArr.length > 0) {
        const { error } = await admin
          .from('publish_jobs')
          .update({ agent_id: agentId })
          .eq('workspace_id', workspaceId)
          .in('id', jobIdsArr)
          .is('agent_id', null);
        if (error) {
          return {
            ok: false,
            httpStatus: 502,
            error: `Gagal memperbarui publish_jobs di Supabase: ${sanitizeSupabaseErrorMessage(error.message)}`,
            errorCode: 'SUPABASE_MIGRATION_FAILED',
          };
        }
      }
    } catch (err) {
      return {
        ok: false,
        httpStatus: 502,
        error: `Gagal menyimpan migrasi data lama ke Supabase: ${sanitizeSupabaseErrorMessage(err instanceof Error ? err.message : '')}`,
        errorCode: 'SUPABASE_MIGRATION_FAILED',
      };
    }
  }

  // 5. Transactional local SQLite update (preserving original created_at & updated_at!)
  db.exec('BEGIN IMMEDIATE;');
  try {
    if (mediaIdsArr.length > 0) {
      const stmt = db.prepare(
        `UPDATE media_assets
         SET agent_id = ?, api_key_id = COALESCE(api_key_id, ?)
         WHERE workspace_id = ? AND id = ? AND agent_id IS NULL AND source_type != 'manual'`
      );
      for (const id of mediaIdsArr) {
        stmt.run(agentId, singleAgentKeyId, workspaceId, id);
      }
    }

    if (postIdsArr.length > 0) {
      const stmt = db.prepare(
        `UPDATE posts
         SET agent_id = ?, api_key_id = COALESCE(api_key_id, ?)
         WHERE workspace_id = ? AND id = ? AND agent_id IS NULL AND source_type != 'manual'`
      );
      for (const id of postIdsArr) {
        stmt.run(agentId, singleAgentKeyId, workspaceId, id);
      }
    }

    if (jobIdsArr.length > 0) {
      const stmt = db.prepare(
        `UPDATE publish_jobs
         SET agent_id = ?
         WHERE workspace_id = ? AND id = ? AND agent_id IS NULL`
      );
      for (const id of jobIdsArr) {
        stmt.run(agentId, workspaceId, id);
      }
    }

    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }

  // 6. Write persistent audit log entry
  const auditLogId = newId();
  const ts = nowIso();
  const summary = `Migrasi data lama ke ${scan.agent.name}: ${mediaIdsArr.length} media, ${postIdsArr.length} post, ${jobIdsArr.length} publish job ditetapkan (sudah ditetapkan: ${alreadyAssigned.mediaCount + alreadyAssigned.postsCount + alreadyAssigned.jobsCount}, dilewati manual/agen lain: ${skipped.manualProtectedCount + skipped.otherAgentOwnedCount}).`;

  const auditDetails = {
    targetAgentId: agentId,
    targetAgentName: scan.agent.name,
    allowAmbiguous,
    includeRelatedRecords: includeRelated,
    migratedMediaIds: mediaIdsArr,
    migratedPostIds: postIdsArr,
    migratedJobIds: jobIdsArr,
    alreadyAssigned,
    skipped,
  };

  db.prepare(
    `INSERT INTO media_audit_logs (
      id, workspace_id, media_asset_id, actor_id, actor_type, action, status, summary, details_json, created_at
    ) VALUES (?, ?, NULL, ?, 'super_admin', 'legacy_agent_migration', 'success', ?, ?, ?)`
  ).run(auditLogId, workspaceId, actorId, summary, JSON.stringify(auditDetails), ts);

  await insertMediaAuditLogAuthoritative({
    id: auditLogId,
    workspace_id: workspaceId,
    media_asset_id: null,
    actor_id: actorId,
    actor_type: 'super_admin',
    action: 'legacy_agent_migration',
    status: 'success',
    summary,
    details: auditDetails,
    created_at: ts,
  });

  return {
    ok: true,
    agentId,
    agentName: scan.agent.name,
    migrated: {
      mediaCount: mediaIdsArr.length,
      postsCount: postIdsArr.length,
      jobsCount: jobIdsArr.length,
      mediaIds: mediaIdsArr,
      postIds: postIdsArr,
      jobIds: jobIdsArr,
    },
    alreadyAssigned,
    skipped,
    auditLogId,
    summary,
  };
}
