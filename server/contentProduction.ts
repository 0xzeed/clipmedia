import { db, newId, nowIso, normalizeUtcIso, PLATFORMS, type PlatformType } from './db.ts';
import { createSupabaseAdminClient, sanitizeSupabaseErrorMessage } from './supabase.ts';
import { runWithTtlDedup, truncatePreview } from './httpUtils.ts';
import {
  ensurePhase4ProductionHydrated,
  ensureSingleContentItemHydrated,
  getPhase4FeatureFlags,
  hydrateAgentTaskLocally,
  hydrateContentBatchLocally,
  hydrateContentItemLocally,
  hydrateContentProjectLocally,
  hydrateContentRevisionLocally,
  hydrateMediaVersionLocally,
  persistNewPostAndJobsAuthoritative,
  refreshSingleMediaAssetFromSupabase,
} from './sync.ts';
import {
  getWorkspaceAgent,
  listWorkspaceAgents,
  resolveAgentAllowedAccounts,
  type AiAgentRecord,
} from './agents.ts';
import {
  computeApprovalPayloadHash,
  createTelegramPublishingApproval,
  type AgentTaskRecord,
} from './agentTasks.ts';
import {
  composePublishingText,
  deriveInternalTitle,
  generateYouTubeTitle,
  normalizeAndDeduplicateHashtags,
} from '../shared/publishingText.ts';
import { isAccountQueueEligible, resolveEffectiveIntegrationStatus } from './tokenManager.ts';

// ============================================================================
// TYPES & CONSTANTS
// ============================================================================

export const PIPELINE_STAGES = [
  'idea',
  'queued',
  'producing',
  'in_review',
  'revision_requested',
  'approved',
  'scheduled',
  'publishing',
  'published',
  'failed',
  'archived',
] as const;

export type PipelineStage = (typeof PIPELINE_STAGES)[number];
export type ReviewStatus = 'pending' | 'approved' | 'changes_requested';

export type BatchStatus =
  | 'draft'
  | 'in_review'
  | 'revision_requested'
  | 'approved'
  | 'scheduled'
  | 'publishing'
  | 'published'
  | 'partially_published'
  | 'failed'
  | 'cancelled';

export interface WorkspaceSectionSpec {
  key: string;
  label: string;
  type: 'url' | 'text' | 'textarea' | 'list' | 'checklist' | 'media_refs';
  placeholder?: string;
}

export interface AgentWorkspaceSchema {
  schemaKey: string;
  title: string;
  subtitle: string;
  sections: WorkspaceSectionSpec[];
}

export interface ContentProjectDTO {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string;
  agent_id: string | null;
  agent_name: string | null;
  default_account_group_id: string | null;
  default_account_ids: string[];
  default_hashtags: string;
  status: 'active' | 'paused' | 'completed' | 'archived';
  is_auto_project: boolean;
  auto_project_key: string | null;
  workspace_type: string;
  production_metadata: Record<string, unknown>;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  stats: {
    totalItems: number;
    inReviewCount: number;
    approvedCount: number;
    scheduledCount: number;
    publishedCount: number;
    failedCount: number;
    batchCount: number;
  };
}

export interface MediaVersionDTO {
  id: string;
  workspace_id: string;
  content_item_id: string;
  media_asset_id: string;
  version_number: number;
  is_current: boolean;
  change_summary: string;
  source_task_id: string | null;
  revision_id: string | null;
  created_by_type: 'agent' | 'super_admin' | 'system';
  created_by_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
  media?: {
    id: string;
    title: string | null;
    original_filename: string;
    mime_type: string;
    file_size_bytes: number;
    duration_seconds: number | null;
    width: number | null;
    height: number | null;
    storage_status: string;
    thumbnail_object_key: string | null;
  } | null;
}

export interface ContentRevisionDTO {
  id: string;
  workspace_id: string;
  content_item_id: string;
  agent_id: string | null;
  source_version_number: number;
  target_version_number: number | null;
  source_media_asset_id: string | null;
  result_media_asset_id: string | null;
  task_id: string | null;
  instructions: string;
  references: Array<{ label?: string; url?: string; note?: string }>;
  requested_by_type: 'super_admin' | 'telegram' | 'system';
  requested_by_id: string | null;
  status: 'requested' | 'queued' | 'in_progress' | 'completed' | 'accepted' | 'rejected' | 'cancelled' | 'failed';
  resolution_notes: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface AggregatedPublishSummary {
  status: 'Unpublished' | 'Draft' | 'Scheduled' | 'Publishing' | 'Published' | 'Partially Published' | 'Failed';
  totalTargets: number;
  publishedCount: number;
  failedCount: number;
  activeCount: number;
  scheduledCount: number;
  canRetryFailedOnly: boolean;
  targets: Array<{
    jobId: string;
    postId: string;
    accountId: string;
    accountName: string;
    platform: string;
    status: string;
    scheduledFor: string | null;
    publishedUrl: string | null;
    errorMessage: string | null;
  }>;
}

export interface ContentItemDTO {
  id: string;
  workspace_id: string;
  project_id: string | null;
  project_name: string | null;
  batch_id: string | null;
  batch_name: string | null;
  agent_id: string | null;
  agent_name: string | null;
  source_task_id: string | null;
  current_media_asset_id: string | null;
  current_version_number: number;
  title: string;
  caption: string;
  hashtags: string;
  platform_captions: Record<string, string>;
  target_account_ids: string[];
  privacy_status: string;
  pipeline_stage: PipelineStage;
  review_status: ReviewStatus;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_notes: string | null;
  latest_approval_id: string | null;
  latest_approval_status: string | null;
  latest_post_id: string | null;
  scheduled_at: string | null;
  production_metadata: Record<string, unknown>;
  telegram_card_chat_id: string | null;
  telegram_card_message_id: number | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  media: {
    id: string;
    title: string | null;
    original_filename: string;
    mime_type: string;
    file_size_bytes: number;
    duration_seconds: number | null;
    width: number | null;
    height: number | null;
    storage_status: string;
    deleted?: boolean;
    thumbnail_object_key: string | null;
  } | null;
  media_deleted: boolean;
  version_count: number;
  revision_count: number;
  publish_summary: AggregatedPublishSummary;
}

export interface ContentBatchDTO {
  id: string;
  workspace_id: string;
  project_id: string | null;
  project_name: string | null;
  agent_id: string | null;
  agent_name: string | null;
  name: string;
  description: string;
  status: BatchStatus;
  default_account_group_id: string | null;
  target_account_ids: string[];
  schedule_mode: 'now' | 'scheduled' | 'interval' | 'draft';
  schedule_start_at: string | null;
  interval_minutes: number;
  approval_snapshot: Record<string, unknown>;
  metadata: Record<string, unknown>;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  stats: {
    totalItems: number;
    readyForReview: number;
    approvedItems: number;
    scheduledItems: number;
    publishedItems: number;
    partiallyPublishedItems: number;
    failedItems: number;
  };
}

export interface ScheduleConflict {
  accountId: string;
  accountName: string;
  platform: string;
  conflictingAt: string;
  conflictSource: 'publish_job' | 'content_item';
  referenceId: string;
  title: string;
  diffMinutes: number;
}

export interface PublishingProvider {
  readonly id: string;
  readonly name: string;
  readonly supportedPlatforms: readonly PlatformType[];
  isConfigured(workspaceId: string, platform: PlatformType): boolean;
}

export const NATIVE_CLIPMEDIA_PUBLISHING_PROVIDER: PublishingProvider = {
  id: 'clipmedia_native',
  name: 'ClipMedia Native OAuth Adapters',
  supportedPlatforms: PLATFORMS,
  isConfigured(workspaceId: string, platform: PlatformType): boolean {
    const row = db
      .prepare(
        `SELECT is_enabled, status, client_id_encrypted, client_secret_encrypted
         FROM integration_configs WHERE workspace_id = ? AND platform = ? LIMIT 1`
      )
      .get(workspaceId, platform) as Record<string, unknown> | undefined;
    if (!row) return false;
    return Boolean(row.is_enabled) && Boolean(row.client_id_encrypted && row.client_secret_encrypted);
  },
};

const publishingProviders = new Map<string, PublishingProvider>([
  [NATIVE_CLIPMEDIA_PUBLISHING_PROVIDER.id, NATIVE_CLIPMEDIA_PUBLISHING_PROVIDER],
]);

export function registerPublishingProvider(provider: PublishingProvider): void {
  publishingProviders.set(provider.id, provider);
}

export function listPublishingProviders(): Array<{
  id: string;
  name: string;
  supportedPlatforms: readonly PlatformType[];
}> {
  return Array.from(publishingProviders.values()).map((p) => ({
    id: p.id,
    name: p.name,
    supportedPlatforms: p.supportedPlatforms,
  }));
}

// ============================================================================
// INTERNAL HELPERS
// ============================================================================

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (raw === null || raw === undefined) return fallback;
  if (typeof raw !== 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function mirrorLocallyWithoutFk(fn: () => void): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    fn();
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function slugifyProjectName(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `project-${Date.now().toString(36)}`;
}

function isMissingPhase4SchemaError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code || '';
  const msg = String((err as { message?: string }).message || '');
  return (
    code === '42P01' ||
    code === 'PGRST204' ||
    code === 'PGRST205' ||
    code === '42883' ||
    code === 'PGRST202' ||
    /does not exist|Could not find the table|Could not find the function/i.test(msg)
  );
}

// ============================================================================
// DYNAMIC AGENT WORKSPACE SCHEMAS (CAPABILITY & METADATA DRIVEN)
// ============================================================================

const BUILTIN_WORKSPACE_SCHEMAS: Record<string, AgentWorkspaceSchema> = {
  muse_clipping: {
    schemaKey: 'muse_clipping',
    title: 'Workspace Produksi Klip Video',
    subtitle: 'Alur produksi video pendek dari sumber URL, deteksi highlight, hingga render klip.',
    sections: [
      { key: 'source_video_url', label: 'URL / Video Sumber', type: 'url', placeholder: 'https://youtube.com/watch?v=...' },
      { key: 'analysis_notes', label: 'Analisis & Ringkasan Konten', type: 'textarea', placeholder: 'Catatan topik utama, audiens, dan hook...' },
      { key: 'highlights', label: 'Daftar Highlight / Timestamp', type: 'list', placeholder: '00:45-01:30 — Poin utama...' },
      { key: 'editing_notes', label: 'Progres Editing & Subtitle', type: 'textarea', placeholder: 'Gaya subtitle, rasio 9:16, B-roll...' },
    ],
  },
  muse_3d_studio: {
    schemaKey: 'muse_3d_studio',
    title: 'Workspace Produksi Animasi 3D',
    subtitle: 'Alur produksi cerita, script, storyboard, referensi karakter/scene, dan render 3D.',
    sections: [
      { key: 'story_idea', label: 'Ide Cerita & Konsep', type: 'textarea', placeholder: 'Premis cerita, pesan utama, target durasi...' },
      { key: 'script', label: 'Script & Narasi', type: 'textarea', placeholder: 'Dialog / voice-over per adegan...' },
      { key: 'storyboard', label: 'Storyboard / Urutan Adegan', type: 'list', placeholder: 'Scene 1: Establishing shot...' },
      { key: 'character_scene_refs', label: 'Referensi Karakter & Scene', type: 'media_refs', placeholder: 'URL atau deskripsi karakter/lighting...' },
      { key: 'render_settings', label: 'Catatan Aset 3D & Render', type: 'textarea', placeholder: 'Engine render, FPS, resolusi, audio...' },
    ],
  },
  generic: {
    schemaKey: 'generic',
    title: 'Workspace Produksi Konten',
    subtitle: 'Struktur metadata produksi dinamis untuk agen AI dan produksi manual.',
    sections: [
      { key: 'creative_brief', label: 'Brief Produksi', type: 'textarea', placeholder: 'Tujuan konten, pesan utama, gaya visual...' },
      { key: 'references', label: 'Aset & Referensi', type: 'list', placeholder: 'Tautan referensi atau catatan aset...' },
      { key: 'production_notes', label: 'Catatan Produksi', type: 'textarea', placeholder: 'Instruksi teknis atau catatan hasil...' },
    ],
  },
};

export function inferAgentWorkspaceSchemaKey(agent: Pick<AiAgentRecord, 'name' | 'slug' | 'metadata'> & { capabilities?: Record<string, unknown> }): string {
  const explicit =
    typeof agent.capabilities?.workspace_schema === 'string'
      ? agent.capabilities.workspace_schema.trim()
      : typeof agent.metadata?.workspace_schema === 'string'
        ? String(agent.metadata.workspace_schema).trim()
        : '';
  if (explicit && BUILTIN_WORKSPACE_SCHEMAS[explicit]) return explicit;
  const hay = `${agent.slug} ${agent.name}`.toLowerCase();
  if (hay.includes('3d') || hay.includes('studio') || hay.includes('anim')) return 'muse_3d_studio';
  if (hay.includes('clip') || hay.includes('klip')) return 'muse_clipping';
  return 'generic';
}

export function getAgentWorkspaceSchema(agent?: (Pick<AiAgentRecord, 'name' | 'slug' | 'metadata'> & { capabilities?: Record<string, unknown> }) | null): AgentWorkspaceSchema {
  if (!agent) return BUILTIN_WORKSPACE_SCHEMAS.generic;
  const customSections = Array.isArray(agent.metadata?.workspace_sections)
    ? (agent.metadata.workspace_sections as WorkspaceSectionSpec[]).filter(
        (s) => s && typeof s.key === 'string' && typeof s.label === 'string'
      )
    : [];
  const key = inferAgentWorkspaceSchemaKey(agent);
  const base = BUILTIN_WORKSPACE_SCHEMAS[key] || BUILTIN_WORKSPACE_SCHEMAS.generic;
  if (customSections.length > 0) {
    return {
      schemaKey: key,
      title: typeof agent.metadata?.workspace_title === 'string' ? String(agent.metadata.workspace_title) : base.title,
      subtitle: typeof agent.metadata?.workspace_subtitle === 'string' ? String(agent.metadata.workspace_subtitle) : base.subtitle,
      sections: customSections,
    };
  }
  return base;
}

// ============================================================================
// PARTIAL PUBLICATION STATUS AGGREGATION & FAILED-ONLY RETRY
// ============================================================================

const ACTIVE_JOB_STATUSES = new Set([
  'Queued',
  'Uploading',
  'Creating Container',
  'Processing',
  'Ready to Publish',
  'Publishing',
  'Retry Scheduled',
]);

export function computeAggregatedPublishStatus(
  jobs: Array<{
    id: string;
    post_id: string;
    social_account_id: string;
    account_name?: string | null;
    platform: string;
    status: string;
    scheduled_for?: string | null;
    published_url?: string | null;
    error_message?: string | null;
  }>
): AggregatedPublishSummary {
  if (!jobs.length) {
    return {
      status: 'Unpublished',
      totalTargets: 0,
      publishedCount: 0,
      failedCount: 0,
      activeCount: 0,
      scheduledCount: 0,
      canRetryFailedOnly: false,
      targets: [],
    };
  }

  let publishedCount = 0;
  let failedCount = 0;
  let activeCount = 0;
  let scheduledCount = 0;

  const targets = jobs.map((j) => {
    if (j.status === 'Published') publishedCount += 1;
    else if (j.status === 'Failed' || j.status === 'Action Required') failedCount += 1;
    else if (j.status === 'Scheduled') scheduledCount += 1;
    else if (ACTIVE_JOB_STATUSES.has(j.status)) activeCount += 1;

    return {
      jobId: j.id,
      postId: j.post_id,
      accountId: j.social_account_id,
      accountName: j.account_name || j.platform,
      platform: j.platform,
      status: j.status,
      scheduledFor: j.scheduled_for ?? null,
      publishedUrl: j.published_url ?? null,
      errorMessage: j.error_message ?? null,
    };
  });

  let status: AggregatedPublishSummary['status'] = 'Draft';
  if (activeCount > 0) {
    status = 'Publishing';
  } else if (publishedCount === jobs.length) {
    status = 'Published';
  } else if (publishedCount > 0 && (failedCount > 0 || scheduledCount > 0)) {
    status = 'Partially Published';
  } else if (scheduledCount > 0) {
    status = 'Scheduled';
  } else if (failedCount > 0) {
    status = 'Failed';
  } else {
    status = 'Draft';
  }

  return {
    status,
    totalTargets: jobs.length,
    publishedCount,
    failedCount,
    activeCount,
    scheduledCount,
    canRetryFailedOnly: failedCount > 0,
    targets,
  };
}

export async function retryFailedTargetsOnly(params: {
  workspaceId: string;
  postId: string;
}): Promise<{ ok: true; retriedJobIds: string[]; skippedPublishedCount: number } | { ok: false; error: string }> {
  const jobs = db
    .prepare(
      `SELECT id, status FROM publish_jobs WHERE workspace_id = ? AND post_id = ?`
    )
    .all(params.workspaceId, params.postId) as Array<{ id: string; status: string }>;

  if (!jobs.length) {
    return { ok: false, error: 'Tidak ada tugas publikasi untuk post ini.' };
  }

  const failedJobs = jobs.filter((j) => j.status === 'Failed' || j.status === 'Action Required');
  const skippedPublishedCount = jobs.filter((j) => j.status === 'Published').length;
  if (!failedJobs.length) {
    return { ok: false, error: 'Tidak ada target yang gagal untuk dicoba ulang.' };
  }

  const ts = nowIso();
  const retriedJobIds = failedJobs.map((j) => j.id);
  const admin = createSupabaseAdminClient();

  if (admin) {
    const { error } = await admin
      .from('publish_jobs')
      .update({
        status: 'Queued',
        processing_stage: 'Queued',
        progress_pct: 0,
        next_retry_at: null,
        scheduled_for: ts,
        error_code: null,
        error_message: null,
        locked_at: null,
        locked_by: null,
        worker_lock_expires_at: null,
        updated_at: ts,
      })
      .eq('workspace_id', params.workspaceId)
      .in('id', retriedJobIds)
      .in('status', ['Failed', 'Action Required']);

    if (error) {
      return { ok: false, error: sanitizeSupabaseErrorMessage(error.message) };
    }
  }

  const placeholders = retriedJobIds.map(() => '?').join(',');
  db.prepare(
    `UPDATE publish_jobs
     SET status = 'Queued',
         processing_stage = 'Queued',
         progress_pct = 0,
         next_retry_at = NULL,
         scheduled_for = ?,
         error_code = NULL,
         error_message = NULL,
         locked_at = NULL,
         locked_by = NULL,
         worker_lock_expires_at = NULL,
         updated_at = ?
     WHERE workspace_id = ? AND id IN (${placeholders}) AND status IN ('Failed', 'Action Required')`
  ).run(ts, ts, params.workspaceId, ...retriedJobIds);

  // Sync linked content item back to publishing
  const linkedItem = db
    .prepare(`SELECT id FROM content_items WHERE workspace_id = ? AND latest_post_id = ? LIMIT 1`)
    .get(params.workspaceId, params.postId) as { id: string } | undefined;
  if (linkedItem) {
    await updateContentItemStageInternal(params.workspaceId, linkedItem.id, 'publishing');
  }

  return { ok: true, retriedJobIds, skippedPublishedCount };
}

// ============================================================================
// APPROVAL SUPERSEDING (FAIL-CLOSED MUTATION INVALIDATION)
// ============================================================================

export async function supersedePendingApprovalsForContent(
  workspaceId: string,
  contentItemId: string,
  reason: string
): Promise<number> {
  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      await admin
        .from('telegram_publishing_approvals')
        .update({
          status: 'superseded',
          error_message: reason,
          updated_at: ts,
        })
        .eq('workspace_id', workspaceId)
        .eq('content_item_id', contentItemId)
        .eq('status', 'pending');
    } catch {
      // Ignore if column not yet migrated on remote
    }
  }
  const res = db
    .prepare(
      `UPDATE telegram_publishing_approvals
       SET status = 'superseded', error_message = ?, updated_at = ?
       WHERE workspace_id = ? AND content_item_id = ? AND status = 'pending'`
    )
    .run(reason, ts, workspaceId, contentItemId);
  return Number(res.changes || 0);
}

// ============================================================================
// PROJECTS CRUD + STRICT ISOLATION + IDEMPOTENT AUTO PROJECT
// ============================================================================

function mapProjectRow(workspaceId: string, row: Record<string, unknown>): ContentProjectDTO {
  const id = String(row.id);
  const agentId = row.agent_id ? String(row.agent_id) : null;
  let agentName: string | null = null;
  if (agentId) {
    const ag = db
      .prepare(`SELECT name FROM ai_agents WHERE workspace_id = ? AND id = ? LIMIT 1`)
      .get(workspaceId, agentId) as { name: string } | undefined;
    agentName = ag?.name || null;
  }

  const itemStats = db
    .prepare(
      `SELECT
         COUNT(*) AS total_items,
         SUM(CASE WHEN pipeline_stage = 'in_review' THEN 1 ELSE 0 END) AS in_review_count,
         SUM(CASE WHEN pipeline_stage = 'approved' THEN 1 ELSE 0 END) AS approved_count,
         SUM(CASE WHEN pipeline_stage = 'scheduled' THEN 1 ELSE 0 END) AS scheduled_count,
         SUM(CASE WHEN pipeline_stage = 'published' THEN 1 ELSE 0 END) AS published_count,
         SUM(CASE WHEN pipeline_stage = 'failed' THEN 1 ELSE 0 END) AS failed_count
       FROM content_items
       WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL`
    )
    .get(workspaceId, id) as Record<string, number | null> | undefined;

  const batchCountRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM content_batches WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL`
    )
    .get(workspaceId, id) as { cnt: number } | undefined;

  return {
    id,
    workspace_id: String(row.workspace_id),
    name: String(row.name || 'Untitled Project'),
    slug: String(row.slug || ''),
    description: String(row.description || ''),
    agent_id: agentId,
    agent_name: agentName,
    default_account_group_id: row.default_account_group_id ? String(row.default_account_group_id) : null,
    default_account_ids: safeJsonParse<string[]>(row.default_account_ids ?? row.default_account_ids_json, []),
    default_hashtags: String(row.default_hashtags || ''),
    status: (String(row.status || 'active') as ContentProjectDTO['status']),
    is_auto_project: Boolean(row.is_auto_project),
    auto_project_key: row.auto_project_key ? String(row.auto_project_key) : null,
    workspace_type: String(row.workspace_type || 'generic'),
    production_metadata: safeJsonParse<Record<string, unknown>>(
      row.production_metadata ?? row.production_metadata_json,
      {}
    ),
    archived_at: normalizeUtcIso(row.archived_at),
    created_at: normalizeUtcIso(row.created_at) || nowIso(),
    updated_at: normalizeUtcIso(row.updated_at) || nowIso(),
    stats: {
      totalItems: Number(itemStats?.total_items || 0),
      inReviewCount: Number(itemStats?.in_review_count || 0),
      approvedCount: Number(itemStats?.approved_count || 0),
      scheduledCount: Number(itemStats?.scheduled_count || 0),
      publishedCount: Number(itemStats?.published_count || 0),
      failedCount: Number(itemStats?.failed_count || 0),
      batchCount: Number(batchCountRow?.cnt || 0),
    },
  };
}

export async function listContentProjects(
  workspaceId: string,
  options?: {
    agentId?: string | null;
    strictAgentIsolation?: boolean;
    includeArchived?: boolean;
    skipHydrate?: boolean;
  }
): Promise<ContentProjectDTO[]> {
  if (!options?.skipHydrate) {
    await ensurePhase4ProductionHydrated(workspaceId, {
      includeProjects: true,
      includeBatches: true,
      includeItems: true,
      includeVersions: false,
      includeRevisions: false,
      includeMedia: false,
      includeJobs: false,
    });
  }

  const conditions = ['workspace_id = ?'];
  const args: Array<string | number | null> = [workspaceId];

  if (!options?.includeArchived) {
    conditions.push('archived_at IS NULL');
  }

  if (options?.strictAgentIsolation) {
    // STRICT ISOLATION: agents ONLY see projects explicitly assigned to their own agent_id (NEVER agent_id IS NULL!)
    if (!options.agentId) return [];
    conditions.push('agent_id = ?');
    args.push(options.agentId);
  } else if (options?.agentId && options.agentId !== 'all') {
    if (options.agentId === 'unassigned') {
      conditions.push('agent_id IS NULL');
    } else {
      conditions.push('agent_id = ?');
      args.push(options.agentId);
    }
  }

  const rows = db
    .prepare(`SELECT * FROM content_projects WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC`)
    .all(...args) as Array<Record<string, unknown>>;

  return rows.map((r) => mapProjectRow(workspaceId, r));
}

export function getContentProjectLocal(
  workspaceId: string,
  projectId: string,
  options?: { strictAgentId?: string | null }
): ContentProjectDTO | null {
  const row = db
    .prepare(`SELECT * FROM content_projects WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(workspaceId, projectId) as Record<string, unknown> | undefined;
  if (!row) return null;
  if (options?.strictAgentId !== undefined && options.strictAgentId !== null) {
    // Strict agent isolation: agent_id must match strictly (agent_id IS NULL is DENIED to agents)
    if (!row.agent_id || String(row.agent_id) !== options.strictAgentId) {
      return null;
    }
  }
  return mapProjectRow(workspaceId, row);
}

export async function createContentProject(params: {
  workspaceId: string;
  name: string;
  description?: string;
  agentId?: string | null;
  defaultAccountGroupId?: string | null;
  defaultAccountIds?: string[];
  defaultHashtags?: string;
  workspaceType?: string;
  productionMetadata?: Record<string, unknown>;
  isAutoProject?: boolean;
  autoProjectKey?: string | null;
}): Promise<{ ok: true; project: ContentProjectDTO } | { ok: false; status: number; error: string }> {
  const name = params.name.trim();
  if (!name) return { ok: false, status: 400, error: 'Nama proyek wajib diisi.' };

  let workspaceType = (params.workspaceType || '').trim();
  if (params.agentId) {
    const agent = getWorkspaceAgent(params.workspaceId, params.agentId);
    if (!agent || agent.archived_at) {
      return { ok: false, status: 404, error: 'AI Agent pemilik proyek tidak ditemukan.' };
    }
    if (!workspaceType) {
      workspaceType = inferAgentWorkspaceSchemaKey(agent);
    }
  }
  if (!workspaceType) workspaceType = 'generic';

  const id = newId();
  const ts = nowIso();
  const baseSlug = slugifyProjectName(name);
  let slug = baseSlug;
  const existingSlug = db
    .prepare(`SELECT id FROM content_projects WHERE workspace_id = ? AND slug = ? LIMIT 1`)
    .get(params.workspaceId, slug);
  if (existingSlug) {
    slug = `${baseSlug}-${id.slice(0, 6)}`;
  }

  const normalizedHashtags = normalizeAndDeduplicateHashtags(params.defaultHashtags || '').normalizedString;
  const defaultAccountIds = Array.from(new Set((params.defaultAccountIds || []).filter(Boolean)));
  const remoteRow = {
    id,
    workspace_id: params.workspaceId,
    name,
    slug,
    description: (params.description || '').trim(),
    agent_id: params.agentId ?? null,
    default_account_group_id: params.defaultAccountGroupId ?? null,
    default_account_ids: defaultAccountIds,
    default_hashtags: normalizedHashtags,
    status: 'active',
    is_auto_project: Boolean(params.isAutoProject),
    auto_project_key: params.autoProjectKey ?? null,
    workspace_type: workspaceType,
    production_metadata: params.productionMetadata || {},
    archived_at: null,
    created_at: ts,
    updated_at: ts,
  };

  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('content_projects')
      .insert(remoteRow)
      .select('*')
      .single();
    if (error && !isMissingPhase4SchemaError(error)) {
      return { ok: false, status: 503, error: sanitizeSupabaseErrorMessage(error.message) };
    }
    if (data) {
      mirrorLocallyWithoutFk(() => hydrateContentProjectLocally(data as Record<string, unknown>, ts));
      return { ok: true, project: mapProjectRow(params.workspaceId, data as Record<string, unknown>) };
    }
  }

  mirrorLocallyWithoutFk(() => hydrateContentProjectLocally(remoteRow, ts));
  return { ok: true, project: mapProjectRow(params.workspaceId, remoteRow) };
}

export async function updateContentProject(params: {
  workspaceId: string;
  projectId: string;
  name?: string;
  description?: string;
  agentId?: string | null;
  defaultAccountGroupId?: string | null;
  defaultAccountIds?: string[];
  defaultHashtags?: string;
  status?: 'active' | 'paused' | 'completed' | 'archived';
  workspaceType?: string;
  productionMetadata?: Record<string, unknown>;
}): Promise<{ ok: true; project: ContentProjectDTO } | { ok: false; status: number; error: string }> {
  const existing = db
    .prepare(`SELECT * FROM content_projects WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.projectId) as Record<string, unknown> | undefined;
  if (!existing) {
    return { ok: false, status: 404, error: 'Proyek tidak ditemukan.' };
  }

  const ts = nowIso();
  const nextStatus = params.status ?? (String(existing.status || 'active') as ContentProjectDTO['status']);
  const nextArchivedAt = nextStatus === 'archived' ? (existing.archived_at ? String(existing.archived_at) : ts) : null;
  const nextHashtags =
    params.defaultHashtags !== undefined
      ? normalizeAndDeduplicateHashtags(params.defaultHashtags).normalizedString
      : String(existing.default_hashtags || '');

  const patch: Record<string, unknown> = {
    name: params.name !== undefined ? params.name.trim() || String(existing.name) : String(existing.name),
    description: params.description !== undefined ? params.description.trim() : String(existing.description || ''),
    agent_id: params.agentId !== undefined ? params.agentId : (existing.agent_id ?? null),
    default_account_group_id:
      params.defaultAccountGroupId !== undefined
        ? params.defaultAccountGroupId
        : (existing.default_account_group_id ?? null),
    default_account_ids:
      params.defaultAccountIds !== undefined
        ? Array.from(new Set(params.defaultAccountIds.filter(Boolean)))
        : safeJsonParse<string[]>(existing.default_account_ids_json, []),
    default_hashtags: nextHashtags,
    status: nextStatus,
    workspace_type: params.workspaceType !== undefined ? params.workspaceType : String(existing.workspace_type || 'generic'),
    production_metadata:
      params.productionMetadata !== undefined
        ? params.productionMetadata
        : safeJsonParse<Record<string, unknown>>(existing.production_metadata_json, {}),
    archived_at: nextArchivedAt,
    updated_at: ts,
  };

  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('content_projects')
      .update(patch)
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.projectId)
      .select('*')
      .maybeSingle();
    if (error && !isMissingPhase4SchemaError(error)) {
      return { ok: false, status: 503, error: sanitizeSupabaseErrorMessage(error.message) };
    }
    if (data) {
      mirrorLocallyWithoutFk(() => hydrateContentProjectLocally(data as Record<string, unknown>, ts));
      return { ok: true, project: mapProjectRow(params.workspaceId, data as Record<string, unknown>) };
    }
  }

  const merged = { ...existing, ...patch };
  mirrorLocallyWithoutFk(() => hydrateContentProjectLocally(merged, ts));
  return { ok: true, project: mapProjectRow(params.workspaceId, merged) };
}

/**
 * Stable, idempotent Auto Project creation per AI Agent.
 * Uses deterministic `auto_project_key = "auto-agent:<agentId>"` so concurrent
 * or retried agent submissions NEVER create duplicate Auto Projects.
 */
export async function ensureAutoProjectForAgent(
  workspaceId: string,
  agentId: string
): Promise<ContentProjectDTO | null> {
  const flags = getPhase4FeatureFlags(workspaceId);
  if (!flags.autoProject) return null;

  const agent = getWorkspaceAgent(workspaceId, agentId);
  if (!agent || agent.archived_at) return null;

  const autoKey = `auto-agent:${agent.id}`;
  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data: existingRemote, error } = await admin
      .from('content_projects')
      .select('*')
      .eq('workspace_id', workspaceId)
      .eq('auto_project_key', autoKey)
      .maybeSingle();
    if (!error && existingRemote) {
      mirrorLocallyWithoutFk(() => hydrateContentProjectLocally(existingRemote as Record<string, unknown>));
      return mapProjectRow(workspaceId, existingRemote as Record<string, unknown>);
    }
  }

  const localExisting = db
    .prepare(
      `SELECT * FROM content_projects WHERE workspace_id = ? AND auto_project_key = ? LIMIT 1`
    )
    .get(workspaceId, autoKey) as Record<string, unknown> | undefined;
  if (localExisting) {
    return mapProjectRow(workspaceId, localExisting);
  }

  const created = await createContentProject({
    workspaceId,
    name: `${agent.name} — Auto Produksi`,
    description: `Proyek otomatis untuk hasil produksi ${agent.name} yang dikirim tanpa proyek eksplisit.`,
    agentId: agent.id,
    defaultAccountGroupId: agent.allowed_group_ids[0] ?? null,
    defaultAccountIds: agent.allowed_account_ids,
    workspaceType: inferAgentWorkspaceSchemaKey(agent),
    isAutoProject: true,
    autoProjectKey: autoKey,
  });

  if (created.ok) return created.project;

  // Race-condition fallback: re-read if unique index caught concurrent insert
  const raced = db
    .prepare(`SELECT * FROM content_projects WHERE workspace_id = ? AND auto_project_key = ? LIMIT 1`)
    .get(workspaceId, autoKey) as Record<string, unknown> | undefined;
  return raced ? mapProjectRow(workspaceId, raced) : null;
}

// ============================================================================
// CONTENT PIPELINE — STATE MACHINE & STRICT TRANSITION VALIDATION
// ============================================================================

const ADMIN_MANUAL_DISALLOWED_TARGETS = new Set<PipelineStage>(['publishing', 'published']);

export function validatePipelineTransition(params: {
  fromStage: PipelineStage;
  toStage: PipelineStage;
  actor: 'admin' | 'system' | 'agent';
  hasMediaAsset: boolean;
  reviewStatus: ReviewStatus;
}): { ok: true } | { ok: false; error: string; code: string } {
  if (!PIPELINE_STAGES.includes(params.toStage)) {
    return { ok: false, code: 'INVALID_STAGE', error: `Status pipeline "${params.toStage}" tidak valid.` };
  }
  if (params.fromStage === params.toStage) {
    return { ok: true };
  }

  if (params.actor !== 'system' && ADMIN_MANUAL_DISALLOWED_TARGETS.has(params.toStage)) {
    return {
      ok: false,
      code: 'PUBLISHING_ENGINE_ONLY',
      error: `Status "${params.toStage}" hanya boleh diatur oleh mesin publikasi setelah persetujuan publikasi resmi.`,
    };
  }

  if (params.actor !== 'system' && params.toStage === 'scheduled') {
    return {
      ok: false,
      code: 'USE_SCHEDULE_ACTION',
      error: 'Untuk menjadwalkan konten, gunakan aksi Jadwalkan / Persetujuan Publikasi agar jadwal tervalidasi di mesin publikasi.',
    };
  }

  if (params.toStage === 'approved' && !params.hasMediaAsset) {
    return {
      ok: false,
      code: 'MEDIA_REQUIRED_FOR_APPROVAL',
      error: 'Konten belum memiliki file video/media sehingga belum dapat disetujui.',
    };
  }

  if (params.fromStage === 'published' && params.actor !== 'system' && params.toStage !== 'archived') {
    return {
      ok: false,
      code: 'PUBLISHED_IMMUTABLE',
      error: 'Konten yang sudah dipublikasikan hanya dapat diarsipkan.',
    };
  }

  if (params.fromStage === 'publishing' && params.actor !== 'system') {
    return {
      ok: false,
      code: 'PUBLISHING_IN_PROGRESS',
      error: 'Konten sedang dalam proses publikasi aktif dan tidak dapat dipindahkan secara manual.',
    };
  }

  return { ok: true };
}

async function updateContentItemStageInternal(
  workspaceId: string,
  contentItemId: string,
  stage: PipelineStage,
  extra?: Partial<{
    latest_post_id: string | null;
    scheduled_at: string | null;
    latest_approval_id: string | null;
  }>
): Promise<void> {
  const ts = nowIso();
  const patch: Record<string, unknown> = {
    pipeline_stage: stage,
    updated_at: ts,
    ...(extra || {}),
  };
  const admin = createSupabaseAdminClient();
  if (admin) {
    try {
      await admin
        .from('content_items')
        .update(patch)
        .eq('workspace_id', workspaceId)
        .eq('id', contentItemId);
    } catch {
      // ignore if schema not migrated
    }
  }
  const sets = ['pipeline_stage = ?', 'updated_at = ?'];
  const vals: Array<string | number | null> = [stage, ts];
  if (extra?.latest_post_id !== undefined) {
    sets.push('latest_post_id = ?');
    vals.push(extra.latest_post_id);
  }
  if (extra?.scheduled_at !== undefined) {
    sets.push('scheduled_at = ?');
    vals.push(extra.scheduled_at);
  }
  if (extra?.latest_approval_id !== undefined) {
    sets.push('latest_approval_id = ?');
    vals.push(extra.latest_approval_id);
  }
  vals.push(workspaceId, contentItemId);
  db.prepare(`UPDATE content_items SET ${sets.join(', ')} WHERE workspace_id = ? AND id = ?`).run(...vals);
}

// ============================================================================
// CONTENT ITEMS CRUD, DETAIL, REVIEW APPROVAL & PUBLISHING
// ============================================================================

function mapContentItemRow(workspaceId: string, row: Record<string, unknown>): ContentItemDTO {
  const id = String(row.id);
  const projectId = row.project_id ? String(row.project_id) : null;
  const batchId = row.batch_id ? String(row.batch_id) : null;
  const agentId = row.agent_id ? String(row.agent_id) : null;
  const currentMediaId = row.current_media_asset_id ? String(row.current_media_asset_id) : null;
  const latestApprovalId = row.latest_approval_id ? String(row.latest_approval_id) : null;
  const latestPostId = row.latest_post_id ? String(row.latest_post_id) : null;

  const project = projectId
    ? (db.prepare(`SELECT name FROM content_projects WHERE workspace_id = ? AND id = ?`).get(workspaceId, projectId) as { name: string } | undefined)
    : undefined;
  const batch = batchId
    ? (db.prepare(`SELECT name FROM content_batches WHERE workspace_id = ? AND id = ?`).get(workspaceId, batchId) as { name: string } | undefined)
    : undefined;
  const agent = agentId
    ? (db.prepare(`SELECT name FROM ai_agents WHERE workspace_id = ? AND id = ?`).get(workspaceId, agentId) as { name: string } | undefined)
    : undefined;

  const mediaRow = currentMediaId
    ? (db
        .prepare(
          `SELECT id, title, original_filename, mime_type, file_size_bytes, duration_seconds, width, height, status, storage_status, deleted_at, thumbnail_object_key
           FROM media_assets WHERE workspace_id = ? AND id = ? LIMIT 1`
        )
        .get(workspaceId, currentMediaId) as Record<string, unknown> | undefined)
    : undefined;

  const mediaDeleted = Boolean(
    mediaRow
      ? mediaRow.deleted_at ||
          String(mediaRow.status || '') === 'deleted' ||
          String(mediaRow.storage_status || '') === 'deleted'
      : currentMediaId
  );

  const versionCountRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM media_versions WHERE workspace_id = ? AND content_item_id = ?`)
    .get(workspaceId, id) as { cnt: number } | undefined;
  const revisionCountRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM content_revisions WHERE workspace_id = ? AND content_item_id = ?`)
    .get(workspaceId, id) as { cnt: number } | undefined;

  const approvalRow = latestApprovalId
    ? (db
        .prepare(`SELECT status FROM telegram_publishing_approvals WHERE workspace_id = ? AND id = ? LIMIT 1`)
        .get(workspaceId, latestApprovalId) as { status: string } | undefined)
    : (db
        .prepare(
          `SELECT status FROM telegram_publishing_approvals
           WHERE workspace_id = ? AND content_item_id = ?
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(workspaceId, id) as { status: string } | undefined);

  // Aggregate publish jobs for latest_post_id (or any post linked to this content_item_id)
  const postIds = new Set<string>();
  if (latestPostId) postIds.add(latestPostId);
  const linkedPosts = db
    .prepare(`SELECT id FROM posts WHERE workspace_id = ? AND content_item_id = ? ORDER BY created_at DESC LIMIT 1`)
    .all(workspaceId, id) as Array<{ id: string }>;
  for (const p of linkedPosts) postIds.add(p.id);

  let publishJobs: Array<{
    id: string;
    post_id: string;
    social_account_id: string;
    account_name: string | null;
    platform: string;
    status: string;
    scheduled_for: string | null;
    published_url: string | null;
    error_message: string | null;
  }> = [];

  if (postIds.size > 0) {
    const pid = latestPostId || Array.from(postIds)[0];
    publishJobs = db
      .prepare(
        `SELECT j.id, j.post_id, j.social_account_id, sa.display_name AS account_name,
                j.platform, j.status, j.scheduled_for, j.published_url, j.error_message
         FROM publish_jobs j
         LEFT JOIN social_accounts sa ON sa.id = j.social_account_id
         WHERE j.workspace_id = ? AND j.post_id = ?
         ORDER BY j.created_at ASC`
      )
      .all(workspaceId, pid) as typeof publishJobs;
  }

  const publishSummary = computeAggregatedPublishStatus(publishJobs);

  // Derive live stage reflection when linked publish_jobs have progressed in background cron
  let pipelineStage = String(row.pipeline_stage || 'idea') as PipelineStage;
  if (pipelineStage !== 'archived' && publishJobs.length > 0) {
    if (publishSummary.status === 'Published') pipelineStage = 'published';
    else if (publishSummary.status === 'Publishing') pipelineStage = 'publishing';
    else if (publishSummary.status === 'Partially Published') pipelineStage = 'published';
    else if (publishSummary.status === 'Scheduled') pipelineStage = 'scheduled';
    else if (publishSummary.status === 'Failed' && (pipelineStage === 'publishing' || pipelineStage === 'scheduled')) {
      pipelineStage = 'failed';
    }
  }

  return {
    id,
    workspace_id: String(row.workspace_id),
    project_id: projectId,
    project_name: project?.name ?? null,
    batch_id: batchId,
    batch_name: batch?.name ?? null,
    agent_id: agentId,
    agent_name: agent?.name ?? null,
    source_task_id: row.source_task_id ? String(row.source_task_id) : null,
    current_media_asset_id: currentMediaId,
    current_version_number: Number(row.current_version_number || 0),
    title: String(row.title || 'Untitled Content'),
    caption: String(row.caption || ''),
    hashtags: String(row.hashtags || ''),
    platform_captions: safeJsonParse<Record<string, string>>(row.platform_captions ?? row.platform_captions_json, {}),
    target_account_ids: safeJsonParse<string[]>(row.target_account_ids ?? row.target_account_ids_json, []),
    privacy_status: String(row.privacy_status || 'public'),
    pipeline_stage: pipelineStage,
    review_status: String(row.review_status || 'pending') as ReviewStatus,
    reviewed_by: row.reviewed_by ? String(row.reviewed_by) : null,
    reviewed_at: normalizeUtcIso(row.reviewed_at),
    review_notes: row.review_notes ? String(row.review_notes) : null,
    latest_approval_id: latestApprovalId,
    latest_approval_status: approvalRow?.status ?? null,
    latest_post_id: latestPostId,
    scheduled_at: normalizeUtcIso(row.scheduled_at),
    production_metadata: safeJsonParse<Record<string, unknown>>(
      row.production_metadata ?? row.production_metadata_json,
      {}
    ),
    telegram_card_chat_id: row.telegram_card_chat_id ? String(row.telegram_card_chat_id) : null,
    telegram_card_message_id:
      row.telegram_card_message_id !== null && row.telegram_card_message_id !== undefined
        ? Number(row.telegram_card_message_id)
        : null,
    archived_at: normalizeUtcIso(row.archived_at),
    created_at: normalizeUtcIso(row.created_at) || nowIso(),
    updated_at: normalizeUtcIso(row.updated_at) || nowIso(),
    media: mediaRow
      ? {
          id: String(mediaRow.id),
          title: (mediaRow.title as string) ?? null,
          original_filename: String(mediaRow.original_filename || ''),
          mime_type: String(mediaRow.mime_type || 'video/mp4'),
          file_size_bytes: Number(mediaRow.file_size_bytes || 0),
          duration_seconds:
            mediaRow.duration_seconds !== null && mediaRow.duration_seconds !== undefined
              ? Number(mediaRow.duration_seconds)
              : null,
          width: mediaRow.width !== null && mediaRow.width !== undefined ? Number(mediaRow.width) : null,
          height: mediaRow.height !== null && mediaRow.height !== undefined ? Number(mediaRow.height) : null,
          storage_status: String(mediaRow.storage_status || (mediaDeleted ? 'deleted' : 'available')),
          deleted: mediaDeleted,
          thumbnail_object_key: (mediaRow.thumbnail_object_key as string) ?? null,
        }
      : null,
    media_deleted: mediaDeleted,
    version_count: Number(versionCountRow?.cnt || 0),
    revision_count: Number(revisionCountRow?.cnt || 0),
    publish_summary: publishSummary,
  };
}

export async function listContentItems(
  workspaceId: string,
  filters?: {
    search?: string;
    agentId?: string;
    projectId?: string;
    batchId?: string;
    stage?: string;
    reviewStatus?: string;
    includeArchived?: boolean;
    strictAgentIsolation?: boolean;
    skipHydrate?: boolean;
  }
): Promise<ContentItemDTO[]> {
  if (!filters?.skipHydrate) {
    await ensurePhase4ProductionHydrated(workspaceId, {
      includeProjects: true,
      includeBatches: true,
      includeItems: true,
      includeVersions: true,
      includeRevisions: false,
      includeMedia: false,
      includeJobs: false,
    });
  }

  const conditions = ['workspace_id = ?'];
  const args: Array<string | number | null> = [workspaceId];

  if (!filters?.includeArchived && filters?.stage !== 'archived') {
    conditions.push(`pipeline_stage != 'archived' AND archived_at IS NULL`);
  }

  if (filters?.strictAgentIsolation) {
    if (!filters.agentId) return [];
    conditions.push('agent_id = ?');
    args.push(filters.agentId);
  } else if (filters?.agentId && filters.agentId !== 'all') {
    if (filters.agentId === 'manual') {
      conditions.push('agent_id IS NULL');
    } else {
      conditions.push('agent_id = ?');
      args.push(filters.agentId);
    }
  }

  if (filters?.projectId && filters.projectId !== 'all') {
    conditions.push('project_id = ?');
    args.push(filters.projectId);
  }

  if (filters?.batchId && filters.batchId !== 'all') {
    conditions.push('batch_id = ?');
    args.push(filters.batchId);
  }

  if (filters?.reviewStatus && filters.reviewStatus !== 'all') {
    conditions.push('review_status = ?');
    args.push(filters.reviewStatus);
  }

  const rows = db
    .prepare(`SELECT * FROM content_items WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC`)
    .all(...args) as Array<Record<string, unknown>>;

  let items = rows.map((r) => mapContentItemRow(workspaceId, r));

  if (filters?.stage && filters.stage !== 'all') {
    items = items.filter((i) => i.pipeline_stage === filters.stage);
  }

  if (filters?.search && filters.search.trim()) {
    const q = filters.search.trim().toLowerCase();
    items = items.filter(
      (i) =>
        i.title.toLowerCase().includes(q) ||
        i.caption.toLowerCase().includes(q) ||
        i.hashtags.toLowerCase().includes(q) ||
        (i.project_name || '').toLowerCase().includes(q) ||
        (i.agent_name || '').toLowerCase().includes(q)
    );
  }

  return items;
}

export async function getContentItemDetail(
  workspaceId: string,
  contentItemId: string,
  options?: { strictAgentId?: string | null; skipHydrate?: boolean }
): Promise<{
  item: ContentItemDTO;
  versions: MediaVersionDTO[];
  revisions: ContentRevisionDTO[];
  workspaceSchema: AgentWorkspaceSchema;
} | null> {
  if (!options?.skipHydrate) {
    await ensureSingleContentItemHydrated(workspaceId, contentItemId);
  }
  const row = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(workspaceId, contentItemId) as Record<string, unknown> | undefined;
  if (!row) return null;

  if (options?.strictAgentId !== undefined && options.strictAgentId !== null) {
    if (!row.agent_id || String(row.agent_id) !== options.strictAgentId) return null;
  }

  const item = mapContentItemRow(workspaceId, row);
  const versionRows = db
    .prepare(
      `SELECT mv.*, m.title AS m_title, m.original_filename AS m_filename, m.mime_type AS m_mime,
              m.file_size_bytes AS m_size, m.duration_seconds AS m_duration, m.width AS m_width,
              m.height AS m_height, m.storage_status AS m_storage_status, m.thumbnail_object_key AS m_thumb
       FROM media_versions mv
       LEFT JOIN media_assets m ON m.id = mv.media_asset_id
       WHERE mv.workspace_id = ? AND mv.content_item_id = ?
       ORDER BY mv.version_number DESC`
    )
    .all(workspaceId, contentItemId) as Array<Record<string, unknown>>;

  const versions: MediaVersionDTO[] = versionRows.map((v) => ({
    id: String(v.id),
    workspace_id: String(v.workspace_id),
    content_item_id: String(v.content_item_id),
    media_asset_id: String(v.media_asset_id),
    version_number: Number(v.version_number),
    is_current: Boolean(v.is_current),
    change_summary: String(v.change_summary || ''),
    source_task_id: v.source_task_id ? String(v.source_task_id) : null,
    revision_id: v.revision_id ? String(v.revision_id) : null,
    created_by_type: (String(v.created_by_type || 'agent') as MediaVersionDTO['created_by_type']),
    created_by_id: v.created_by_id ? String(v.created_by_id) : null,
    metadata: safeJsonParse<Record<string, unknown>>(v.metadata_json, {}),
    created_at: normalizeUtcIso(v.created_at) || nowIso(),
    media: v.m_filename
      ? {
          id: String(v.media_asset_id),
          title: (v.m_title as string) ?? null,
          original_filename: String(v.m_filename),
          mime_type: String(v.m_mime || 'video/mp4'),
          file_size_bytes: Number(v.m_size || 0),
          duration_seconds: v.m_duration !== null && v.m_duration !== undefined ? Number(v.m_duration) : null,
          width: v.m_width !== null && v.m_width !== undefined ? Number(v.m_width) : null,
          height: v.m_height !== null && v.m_height !== undefined ? Number(v.m_height) : null,
          storage_status: String(v.m_storage_status || 'available'),
          thumbnail_object_key: (v.m_thumb as string) ?? null,
        }
      : null,
  }));

  const revRows = db
    .prepare(
      `SELECT * FROM content_revisions
       WHERE workspace_id = ? AND content_item_id = ?
       ORDER BY created_at DESC`
    )
    .all(workspaceId, contentItemId) as Array<Record<string, unknown>>;

  const revisions: ContentRevisionDTO[] = revRows.map((r) => ({
    id: String(r.id),
    workspace_id: String(r.workspace_id),
    content_item_id: String(r.content_item_id),
    agent_id: r.agent_id ? String(r.agent_id) : null,
    source_version_number: Number(r.source_version_number || 1),
    target_version_number:
      r.target_version_number !== null && r.target_version_number !== undefined
        ? Number(r.target_version_number)
        : null,
    source_media_asset_id: r.source_media_asset_id ? String(r.source_media_asset_id) : null,
    result_media_asset_id: r.result_media_asset_id ? String(r.result_media_asset_id) : null,
    task_id: r.task_id ? String(r.task_id) : null,
    instructions: String(r.instructions || ''),
    references: safeJsonParse<ContentRevisionDTO['references']>(r.references_json, []),
    requested_by_type: (String(r.requested_by_type || 'super_admin') as ContentRevisionDTO['requested_by_type']),
    requested_by_id: r.requested_by_id ? String(r.requested_by_id) : null,
    status: String(r.status || 'requested') as ContentRevisionDTO['status'],
    resolution_notes: r.resolution_notes ? String(r.resolution_notes) : null,
    created_at: normalizeUtcIso(r.created_at) || nowIso(),
    updated_at: normalizeUtcIso(r.updated_at) || nowIso(),
    completed_at: normalizeUtcIso(r.completed_at),
  }));

  const agent = item.agent_id ? getWorkspaceAgent(workspaceId, item.agent_id) : null;
  const workspaceSchema = getAgentWorkspaceSchema(agent);

  return { item, versions, revisions, workspaceSchema };
}

export async function createContentItem(params: {
  workspaceId: string;
  title: string;
  projectId?: string | null;
  batchId?: string | null;
  agentId?: string | null;
  sourceTaskId?: string | null;
  mediaAssetId?: string | null;
  caption?: string;
  hashtags?: string;
  platformCaptions?: Record<string, string>;
  targetAccountIds?: string[];
  privacyStatus?: string;
  pipelineStage?: PipelineStage;
  productionMetadata?: Record<string, unknown>;
  changeSummary?: string;
  createdByType?: 'agent' | 'super_admin' | 'system';
  createdById?: string | null;
  idempotencyKey?: string | null;
  strictAgentIsolation?: boolean;
}): Promise<{ ok: true; item: ContentItemDTO } | { ok: false; status: number; error: string; code?: string }> {
  const title = (params.title || '').trim();
  if (!title) return { ok: false, status: 400, error: 'Judul konten wajib diisi.' };

  // Idempotency check
  if (params.idempotencyKey) {
    const existingIdem = db
      .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND idempotency_key = ? LIMIT 1`)
      .get(params.workspaceId, params.idempotencyKey) as Record<string, unknown> | undefined;
    if (existingIdem) {
      return { ok: true, item: mapContentItemRow(params.workspaceId, existingIdem) };
    }
  }

  let resolvedProjectId = params.projectId ?? null;
  if (resolvedProjectId) {
    const proj = getContentProjectLocal(params.workspaceId, resolvedProjectId, {
      strictAgentId: params.strictAgentIsolation ? params.agentId : undefined,
    });
    if (!proj) {
      return {
        ok: false,
        status: params.strictAgentIsolation ? 403 : 404,
        code: 'PROJECT_FORBIDDEN_OR_NOT_FOUND',
        error: 'Proyek tidak ditemukan atau bukan milik agen ini.',
      };
    }
  } else if (params.agentId) {
    // Auto Project when agent submits work without specifying a project
    const autoProj = await ensureAutoProjectForAgent(params.workspaceId, params.agentId);
    if (autoProj) resolvedProjectId = autoProj.id;
  }

  // Inherit defaults from project if not explicitly provided
  const project = resolvedProjectId ? getContentProjectLocal(params.workspaceId, resolvedProjectId) : null;
  const targetAccountIds =
    params.targetAccountIds && params.targetAccountIds.length > 0
      ? Array.from(new Set(params.targetAccountIds))
      : project?.default_account_ids || [];
  const hashtags = normalizeAndDeduplicateHashtags(
    params.hashtags !== undefined ? params.hashtags : project?.default_hashtags || ''
  ).normalizedString;

  const initialStage: PipelineStage = params.pipelineStage
    ? params.pipelineStage
    : params.mediaAssetId
      ? 'in_review'
      : 'idea';

  const id = newId();
  const ts = nowIso();
  const remoteRow = {
    id,
    workspace_id: params.workspaceId,
    project_id: resolvedProjectId,
    batch_id: params.batchId ?? null,
    agent_id: params.agentId ?? project?.agent_id ?? null,
    source_task_id: params.sourceTaskId ?? null,
    current_media_asset_id: null as string | null,
    current_version_number: 0,
    title,
    caption: (params.caption || '').trim(),
    hashtags,
    platform_captions: params.platformCaptions || {},
    target_account_ids: targetAccountIds,
    privacy_status: params.privacyStatus || 'public',
    pipeline_stage: initialStage,
    review_status: 'pending' as ReviewStatus,
    production_metadata: params.productionMetadata || {},
    idempotency_key: params.idempotencyKey ?? null,
    archived_at: null,
    created_at: ts,
    updated_at: ts,
  };

  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin.from('content_items').insert(remoteRow).select('*').single();
    if (error && !isMissingPhase4SchemaError(error)) {
      return { ok: false, status: 503, error: sanitizeSupabaseErrorMessage(error.message) };
    }
    if (data) {
      mirrorLocallyWithoutFk(() => hydrateContentItemLocally(data as Record<string, unknown>, ts));
    } else {
      mirrorLocallyWithoutFk(() => hydrateContentItemLocally(remoteRow, ts));
    }
  } else {
    mirrorLocallyWithoutFk(() => hydrateContentItemLocally(remoteRow, ts));
  }

  if (params.mediaAssetId) {
    const verRes = await registerMediaVersion({
      workspaceId: params.workspaceId,
      contentItemId: id,
      mediaAssetId: params.mediaAssetId,
      changeSummary: params.changeSummary || 'Versi awal (v1)',
      sourceTaskId: params.sourceTaskId ?? null,
      createdByType: params.createdByType || (params.agentId ? 'agent' : 'super_admin'),
      createdById: params.createdById ?? params.agentId ?? null,
    });
    if (!verRes.ok) {
      return { ok: false, status: verRes.status, error: verRes.error };
    }
  }

  const saved = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, id) as Record<string, unknown>;
  return { ok: true, item: mapContentItemRow(params.workspaceId, saved) };
}

export async function updateContentItem(params: {
  workspaceId: string;
  contentItemId: string;
  actor: 'admin' | 'system' | 'agent';
  strictAgentId?: string | null;
  title?: string;
  caption?: string;
  hashtags?: string;
  platformCaptions?: Record<string, string>;
  targetAccountIds?: string[];
  privacyStatus?: string;
  projectId?: string | null;
  batchId?: string | null;
  pipelineStage?: PipelineStage;
  productionMetadata?: Record<string, unknown>;
  scheduledAt?: string | null;
}): Promise<{ ok: true; item: ContentItemDTO; supersededApprovals: number } | { ok: false; status: number; error: string; code?: string }> {
  await ensureSingleContentItemHydrated(params.workspaceId, params.contentItemId);
  const existing = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.contentItemId) as Record<string, unknown> | undefined;

  if (!existing) {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Item konten tidak ditemukan.' };
  }
  if (params.strictAgentId && (!existing.agent_id || String(existing.agent_id) !== params.strictAgentId)) {
    return { ok: false, status: 403, code: 'FORBIDDEN', error: 'Agen tidak memiliki akses ke item konten ini.' };
  }

  const currentStage = String(existing.pipeline_stage || 'idea') as PipelineStage;
  const currentReviewStatus = String(existing.review_status || 'pending') as ReviewStatus;
  let nextStage = currentStage;
  let nextReviewStatus = currentReviewStatus;

  if (params.pipelineStage && params.pipelineStage !== currentStage) {
    const check = validatePipelineTransition({
      fromStage: currentStage,
      toStage: params.pipelineStage,
      actor: params.actor,
      hasMediaAsset: Boolean(existing.current_media_asset_id),
      reviewStatus: currentReviewStatus,
    });
    if (!check.ok) {
      return { ok: false, status: 400, code: check.code, error: check.error };
    }
    nextStage = params.pipelineStage;
    if (nextStage === 'approved') nextReviewStatus = 'approved';
    else if (nextStage === 'revision_requested') nextReviewStatus = 'changes_requested';
  }

  // Validate project ownership when moving between projects
  if (params.projectId !== undefined && params.projectId !== null) {
    const targetProj = getContentProjectLocal(params.workspaceId, params.projectId, {
      strictAgentId: params.strictAgentId ?? undefined,
    });
    if (!targetProj) {
      return { ok: false, status: 403, code: 'PROJECT_FORBIDDEN', error: 'Proyek tujuan tidak ditemukan atau tidak diizinkan.' };
    }
  }

  const ts = nowIso();
  const nextCaption = params.caption !== undefined ? params.caption.trim() : String(existing.caption || '');
  const nextHashtags =
    params.hashtags !== undefined
      ? normalizeAndDeduplicateHashtags(params.hashtags).normalizedString
      : String(existing.hashtags || '');
  const nextPlatformCaptions =
    params.platformCaptions !== undefined
      ? params.platformCaptions
      : safeJsonParse<Record<string, string>>(existing.platform_captions_json, {});
  const nextAccounts =
    params.targetAccountIds !== undefined
      ? Array.from(new Set(params.targetAccountIds.filter(Boolean)))
      : safeJsonParse<string[]>(existing.target_account_ids_json, []);
  const nextPrivacy = params.privacyStatus !== undefined ? params.privacyStatus : String(existing.privacy_status || 'public');
  const nextScheduledAt =
    params.scheduledAt !== undefined ? normalizeUtcIso(params.scheduledAt) : normalizeUtcIso(existing.scheduled_at);

  const publishPayloadMutated =
    nextCaption !== String(existing.caption || '') ||
    nextHashtags !== String(existing.hashtags || '') ||
    JSON.stringify(nextPlatformCaptions) !== JSON.stringify(safeJsonParse(existing.platform_captions_json, {})) ||
    JSON.stringify([...nextAccounts].sort()) !==
      JSON.stringify([...safeJsonParse<string[]>(existing.target_account_ids_json, [])].sort()) ||
    nextPrivacy !== String(existing.privacy_status || 'public') ||
    nextScheduledAt !== normalizeUtcIso(existing.scheduled_at);

  const patch: Record<string, unknown> = {
    title: params.title !== undefined ? params.title.trim() || String(existing.title) : String(existing.title),
    caption: nextCaption,
    hashtags: nextHashtags,
    platform_captions: nextPlatformCaptions,
    target_account_ids: nextAccounts,
    privacy_status: nextPrivacy,
    project_id: params.projectId !== undefined ? params.projectId : (existing.project_id ?? null),
    batch_id: params.batchId !== undefined ? params.batchId : (existing.batch_id ?? null),
    pipeline_stage: nextStage,
    review_status: nextReviewStatus,
    scheduled_at: nextScheduledAt,
    production_metadata:
      params.productionMetadata !== undefined
        ? params.productionMetadata
        : safeJsonParse<Record<string, unknown>>(existing.production_metadata_json, {}),
    archived_at: nextStage === 'archived' ? (existing.archived_at ? String(existing.archived_at) : ts) : null,
    updated_at: ts,
  };

  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('content_items')
      .update(patch)
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.contentItemId)
      .select('*')
      .maybeSingle();
    if (error && !isMissingPhase4SchemaError(error)) {
      return { ok: false, status: 503, error: sanitizeSupabaseErrorMessage(error.message) };
    }
    if (data) {
      mirrorLocallyWithoutFk(() => hydrateContentItemLocally(data as Record<string, unknown>, ts));
    } else {
      mirrorLocallyWithoutFk(() => hydrateContentItemLocally({ ...existing, ...patch }, ts));
    }
  } else {
    mirrorLocallyWithoutFk(() => hydrateContentItemLocally({ ...existing, ...patch }, ts));
  }

  let supersededApprovals = 0;
  if (publishPayloadMutated) {
    supersededApprovals = await supersedePendingApprovalsForContent(
      params.workspaceId,
      params.contentItemId,
      'Metadata/target publikasi diubah setelah permintaan persetujuan dibuat; diperlukan persetujuan ulang.'
    );
  }

  const updated = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.contentItemId) as Record<string, unknown>;
  return { ok: true, item: mapContentItemRow(params.workspaceId, updated), supersededApprovals };
}

/**
 * STRICT SEPARATION: Content Review Approval ONLY approves production quality.
 * It NEVER creates posts or publish_jobs and NEVER bypasses Publishing Approval!
 */
export async function approveContentReview(params: {
  workspaceId: string;
  contentItemId: string;
  actorName: string;
  notes?: string;
}): Promise<{ ok: true; item: ContentItemDTO } | { ok: false; status: number; error: string }> {
  await ensureSingleContentItemHydrated(params.workspaceId, params.contentItemId);
  const existing = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.contentItemId) as Record<string, unknown> | undefined;
  if (!existing) return { ok: false, status: 404, error: 'Item konten tidak ditemukan.' };
  if (!existing.current_media_asset_id) {
    return { ok: false, status: 400, error: 'Konten belum memiliki media/video sehingga belum bisa disetujui.' };
  }

  const ts = nowIso();
  const patch = {
    review_status: 'approved',
    pipeline_stage:
      existing.pipeline_stage === 'published' || existing.pipeline_stage === 'publishing' || existing.pipeline_stage === 'scheduled'
        ? String(existing.pipeline_stage)
        : 'approved',
    reviewed_by: params.actorName,
    reviewed_at: ts,
    review_notes: (params.notes || '').trim() || null,
    updated_at: ts,
  };

  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin
      .from('content_items')
      .update(patch)
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.contentItemId)
      .select('*')
      .maybeSingle();
    if (error && !isMissingPhase4SchemaError(error)) {
      return { ok: false, status: 503, error: sanitizeSupabaseErrorMessage(error.message) };
    }
    if (data) {
      mirrorLocallyWithoutFk(() => hydrateContentItemLocally(data as Record<string, unknown>, ts));
    } else {
      mirrorLocallyWithoutFk(() => hydrateContentItemLocally({ ...existing, ...patch }, ts));
    }
  } else {
    mirrorLocallyWithoutFk(() => hydrateContentItemLocally({ ...existing, ...patch }, ts));
  }

  // Mark any completed revisions for this item as accepted
  db.prepare(
    `UPDATE content_revisions SET status = 'accepted', updated_at = ?
     WHERE workspace_id = ? AND content_item_id = ? AND status = 'completed'`
  ).run(ts, params.workspaceId, params.contentItemId);

  const saved = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.contentItemId) as Record<string, unknown>;
  return { ok: true, item: mapContentItemRow(params.workspaceId, saved) };
}

// ============================================================================
// ATOMIC MEDIA VERSIONING & RESTORE
// ============================================================================

export async function registerMediaVersion(params: {
  workspaceId: string;
  contentItemId: string;
  mediaAssetId: string;
  changeSummary?: string;
  sourceTaskId?: string | null;
  revisionId?: string | null;
  createdByType?: 'agent' | 'super_admin' | 'system';
  createdById?: string | null;
  metadata?: Record<string, unknown>;
}): Promise<{ ok: true; version: MediaVersionDTO; supersededApprovals: number } | { ok: false; status: number; error: string }> {
  await refreshSingleMediaAssetFromSupabase(params.workspaceId, params.mediaAssetId).catch(() => false);
  const media = db
    .prepare(`SELECT id, deleted_at, storage_status FROM media_assets WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.mediaAssetId) as { id: string; deleted_at: string | null; storage_status: string } | undefined;
  if (!media || media.deleted_at || media.storage_status === 'deleted') {
    return { ok: false, status: 404, error: 'Aset media tidak ditemukan atau sudah dihapus.' };
  }

  const item = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.contentItemId) as Record<string, unknown> | undefined;
  if (!item) {
    return { ok: false, status: 404, error: 'Item konten tidak ditemukan.' };
  }

  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin.rpc('create_media_version_atomic', {
      p_workspace_id: params.workspaceId,
      p_content_item_id: params.contentItemId,
      p_media_asset_id: params.mediaAssetId,
      p_change_summary: params.changeSummary || '',
      p_source_task_id: params.sourceTaskId ?? null,
      p_revision_id: params.revisionId ?? null,
      p_created_by_type: params.createdByType || 'agent',
      p_created_by_id: params.createdById ?? null,
      p_metadata: params.metadata || {},
    });
    if (!error && data) {
      const verRow = Array.isArray(data) ? (data[0] as Record<string, unknown>) : (data as Record<string, unknown>);
      await ensureSingleContentItemHydrated(params.workspaceId, params.contentItemId);
      const superseded = await supersedePendingApprovalsForContent(
        params.workspaceId,
        params.contentItemId,
        `Media versi baru (v${verRow.version_number}) ditambahkan.`
      );
      return {
        ok: true,
        version: {
          id: String(verRow.id),
          workspace_id: String(verRow.workspace_id),
          content_item_id: String(verRow.content_item_id),
          media_asset_id: String(verRow.media_asset_id),
          version_number: Number(verRow.version_number),
          is_current: true,
          change_summary: String(verRow.change_summary || ''),
          source_task_id: verRow.source_task_id ? String(verRow.source_task_id) : null,
          revision_id: verRow.revision_id ? String(verRow.revision_id) : null,
          created_by_type: String(verRow.created_by_type || 'agent') as MediaVersionDTO['created_by_type'],
          created_by_id: verRow.created_by_id ? String(verRow.created_by_id) : null,
          metadata: safeJsonParse<Record<string, unknown>>(verRow.metadata, {}),
          created_at: normalizeUtcIso(verRow.created_at) || nowIso(),
        },
        supersededApprovals: superseded,
      };
    }
    if (error && !isMissingPhase4SchemaError(error)) {
      return { ok: false, status: 503, error: sanitizeSupabaseErrorMessage(error.message) };
    }
  }

  // Local SQLite atomic fallback
  const ts = nowIso();
  const verId = newId();
  let nextVer = 1;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const maxRow = db
      .prepare(`SELECT COALESCE(MAX(version_number), 0) AS max_v FROM media_versions WHERE content_item_id = ?`)
      .get(params.contentItemId) as { max_v: number };
    nextVer = Number(maxRow?.max_v || 0) + 1;

    db.prepare(`UPDATE media_versions SET is_current = 0 WHERE content_item_id = ? AND is_current = 1`).run(
      params.contentItemId
    );
    db.prepare(
      `INSERT INTO media_versions (
        id, workspace_id, content_item_id, media_asset_id, version_number, is_current,
        change_summary, source_task_id, revision_id, created_by_type, created_by_id, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      verId,
      params.workspaceId,
      params.contentItemId,
      params.mediaAssetId,
      nextVer,
      params.changeSummary || '',
      params.sourceTaskId ?? null,
      params.revisionId ?? null,
      params.createdByType || 'agent',
      params.createdById ?? null,
      JSON.stringify(params.metadata || {}),
      ts
    );

    const curStage = String(item.pipeline_stage || 'idea');
    const nextStage = ['idea', 'queued', 'producing', 'revision_requested', 'approved', 'failed'].includes(curStage)
      ? 'in_review'
      : curStage;
    db.prepare(
      `UPDATE content_items
       SET current_media_asset_id = ?, current_version_number = ?, review_status = 'pending',
           pipeline_stage = ?, updated_at = ?
       WHERE workspace_id = ? AND id = ?`
    ).run(params.mediaAssetId, nextVer, nextStage, ts, params.workspaceId, params.contentItemId);

    db.prepare(
      `UPDATE media_assets
       SET content_item_id = ?, project_id = COALESCE(project_id, ?), batch_id = COALESCE(batch_id, ?),
           version_number = ?, updated_at = ?
       WHERE workspace_id = ? AND id = ?`
    ).run(
      params.contentItemId,
      (item.project_id as string) ?? null,
      (item.batch_id as string) ?? null,
      nextVer,
      ts,
      params.workspaceId,
      params.mediaAssetId
    );
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }

  const supersededApprovals = await supersedePendingApprovalsForContent(
    params.workspaceId,
    params.contentItemId,
    `Media versi baru (v${nextVer}) ditambahkan; persetujuan publikasi lama dibatalkan otomatis.`
  );

  return {
    ok: true,
    version: {
      id: verId,
      workspace_id: params.workspaceId,
      content_item_id: params.contentItemId,
      media_asset_id: params.mediaAssetId,
      version_number: nextVer,
      is_current: true,
      change_summary: params.changeSummary || '',
      source_task_id: params.sourceTaskId ?? null,
      revision_id: params.revisionId ?? null,
      created_by_type: params.createdByType || 'agent',
      created_by_id: params.createdById ?? null,
      metadata: params.metadata || {},
      created_at: ts,
    },
    supersededApprovals,
  };
}

export async function switchContentMediaVersion(params: {
  workspaceId: string;
  contentItemId: string;
  versionNumber: number;
}): Promise<{ ok: true; version: MediaVersionDTO; supersededApprovals: number } | { ok: false; status: number; error: string }> {
  await ensureSingleContentItemHydrated(params.workspaceId, params.contentItemId);

  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin.rpc('switch_content_media_version_atomic', {
      p_workspace_id: params.workspaceId,
      p_content_item_id: params.contentItemId,
      p_version_number: params.versionNumber,
    });
    if (!error && data) {
      const verRow = Array.isArray(data) ? (data[0] as Record<string, unknown>) : (data as Record<string, unknown>);
      await ensureSingleContentItemHydrated(params.workspaceId, params.contentItemId);
      const superseded = await supersedePendingApprovalsForContent(
        params.workspaceId,
        params.contentItemId,
        `Versi media dipulihkan ke v${params.versionNumber}; persetujuan lama dibatalkan otomatis.`
      );
      return {
        ok: true,
        version: {
          id: String(verRow.id),
          workspace_id: String(verRow.workspace_id),
          content_item_id: String(verRow.content_item_id),
          media_asset_id: String(verRow.media_asset_id),
          version_number: Number(verRow.version_number),
          is_current: true,
          change_summary: String(verRow.change_summary || ''),
          source_task_id: verRow.source_task_id ? String(verRow.source_task_id) : null,
          revision_id: verRow.revision_id ? String(verRow.revision_id) : null,
          created_by_type: String(verRow.created_by_type || 'agent') as MediaVersionDTO['created_by_type'],
          created_by_id: verRow.created_by_id ? String(verRow.created_by_id) : null,
          metadata: safeJsonParse<Record<string, unknown>>(verRow.metadata, {}),
          created_at: normalizeUtcIso(verRow.created_at) || nowIso(),
        },
        supersededApprovals: superseded,
      };
    }
    if (error && !isMissingPhase4SchemaError(error)) {
      return { ok: false, status: 400, error: sanitizeSupabaseErrorMessage(error.message) };
    }
  }

  const target = db
    .prepare(
      `SELECT * FROM media_versions
       WHERE workspace_id = ? AND content_item_id = ? AND version_number = ? LIMIT 1`
    )
    .get(params.workspaceId, params.contentItemId, params.versionNumber) as Record<string, unknown> | undefined;
  if (!target) {
    return { ok: false, status: 404, error: `Versi v${params.versionNumber} tidak ditemukan.` };
  }

  const ts = nowIso();
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(`UPDATE media_versions SET is_current = 0 WHERE content_item_id = ?`).run(params.contentItemId);
    db.prepare(`UPDATE media_versions SET is_current = 1 WHERE id = ?`).run(String(target.id));
    db.prepare(
      `UPDATE content_items
       SET current_media_asset_id = ?, current_version_number = ?, review_status = 'pending',
           pipeline_stage = CASE WHEN pipeline_stage IN ('approved', 'revision_requested', 'failed') THEN 'in_review' ELSE pipeline_stage END,
           updated_at = ?
       WHERE workspace_id = ? AND id = ?`
    ).run(String(target.media_asset_id), Number(target.version_number), ts, params.workspaceId, params.contentItemId);
    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    throw err;
  }

  const supersededApprovals = await supersedePendingApprovalsForContent(
    params.workspaceId,
    params.contentItemId,
    `Versi media dipulihkan ke v${params.versionNumber}; persetujuan lama dibatalkan otomatis.`
  );

  return {
    ok: true,
    version: {
      id: String(target.id),
      workspace_id: String(target.workspace_id),
      content_item_id: String(target.content_item_id),
      media_asset_id: String(target.media_asset_id),
      version_number: Number(target.version_number),
      is_current: true,
      change_summary: String(target.change_summary || ''),
      source_task_id: target.source_task_id ? String(target.source_task_id) : null,
      revision_id: target.revision_id ? String(target.revision_id) : null,
      created_by_type: String(target.created_by_type || 'agent') as MediaVersionDTO['created_by_type'],
      created_by_id: target.created_by_id ? String(target.created_by_id) : null,
      metadata: safeJsonParse<Record<string, unknown>>(target.metadata_json, {}),
      created_at: normalizeUtcIso(target.created_at) || nowIso(),
    },
    supersededApprovals,
  };
}

// ============================================================================
// REVISION SYSTEM (CAPABILITY-CHECKED + FULL CONTEXT PRESERVATION)
// ============================================================================

export async function createContentRevision(params: {
  workspaceId: string;
  contentItemId: string;
  instructions: string;
  sourceVersionNumber?: number;
  references?: Array<{ label?: string; url?: string; note?: string }>;
  requestedByType: 'super_admin' | 'telegram' | 'system';
  requestedById?: string | null;
  telegramChatId?: string | null;
  telegramUserId?: string | null;
  forceLegacyChatDispatch?: boolean;
}): Promise<
  | { ok: true; revision: ContentRevisionDTO; taskId: string | null; warning?: string }
  | { ok: false; status: number; code: string; error: string }
> {
  const flags = getPhase4FeatureFlags(params.workspaceId);
  if (!flags.revisionTasks) {
    return {
      ok: false,
      status: 403,
      code: 'FEATURE_DISABLED',
      error: 'Fitur Revision Tasks sedang dinonaktifkan di Pengaturan Phase 4.',
    };
  }

  const instructions = (params.instructions || '').trim();
  if (!instructions) {
    return { ok: false, status: 400, code: 'INSTRUCTIONS_REQUIRED', error: 'Instruksi revisi wajib diisi.' };
  }

  await ensureSingleContentItemHydrated(params.workspaceId, params.contentItemId);
  const item = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.contentItemId) as Record<string, unknown> | undefined;
  if (!item) {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Item konten tidak ditemukan.' };
  }

  const agentId = item.agent_id ? String(item.agent_id) : null;
  if (!agentId) {
    return {
      ok: false,
      status: 400,
      code: 'NO_OWNER_AGENT',
      error: 'Konten ini tidak memiliki AI Agent pemilik sehingga tidak dapat dikirim ke antrean revisi otomatis.',
    };
  }

  const agent = getWorkspaceAgent(params.workspaceId, agentId);
  if (!agent || !agent.is_enabled || agent.archived_at) {
    return {
      ok: false,
      status: 400,
      code: 'AGENT_UNAVAILABLE',
      error: 'AI Agent pemilik konten sedang tidak aktif atau diarsipkan.',
    };
  }

  const caps = (agent.capabilities || {}) as Record<string, unknown>;
  const supportsRevision = caps.revision === true;
  if (!supportsRevision && !params.forceLegacyChatDispatch) {
    return {
      ok: false,
      status: 422,
      code: 'AGENT_REVISION_UNSUPPORTED',
      error: `Agen "${agent.name}" belum melaporkan dukungan task revisi terstruktur (capabilities.revision = false). Upgrade konektor Muse ke Phase 4 atau aktifkan opsi fallback chat revisi.`,
    };
  }

  const sourceVersionNumber = params.sourceVersionNumber || Number(item.current_version_number || 1);
  const verRow = db
    .prepare(
      `SELECT media_asset_id FROM media_versions
       WHERE workspace_id = ? AND content_item_id = ? AND version_number = ? LIMIT 1`
    )
    .get(params.workspaceId, params.contentItemId, sourceVersionNumber) as { media_asset_id: string } | undefined;
  const sourceMediaAssetId = verRow?.media_asset_id || (item.current_media_asset_id ? String(item.current_media_asset_id) : null);

  const revisionId = newId();
  const taskId = newId();
  const ts = nowIso();
  const refs = Array.isArray(params.references) ? params.references : [];
  const taskType = supportsRevision ? 'revision' : 'chat';

  const productionContext = {
    projectId: item.project_id ?? null,
    batchId: item.batch_id ?? null,
    contentItemId: params.contentItemId,
    revisionId,
    previousMediaAssetId: sourceMediaAssetId,
    versionNumber: sourceVersionNumber,
    revisionNotes: instructions,
    references: refs,
    title: String(item.title || ''),
    caption: String(item.caption || ''),
    hashtags: String(item.hashtags || ''),
    productionMetadata: safeJsonParse<Record<string, unknown>>(item.production_metadata_json, {}),
  };

  const formattedInstruction = [
    `[REVISI KONTEN v${sourceVersionNumber} → v${sourceVersionNumber + 1}]`,
    `Judul: ${String(item.title || '')}`,
    `Instruksi Revisi: ${instructions}`,
    refs.length > 0 ? `Referensi: ${refs.map((r) => r.url || r.label || r.note).filter(Boolean).join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const revisionRow = {
    id: revisionId,
    workspace_id: params.workspaceId,
    content_item_id: params.contentItemId,
    agent_id: agent.id,
    source_version_number: sourceVersionNumber,
    target_version_number: null as number | null,
    source_media_asset_id: sourceMediaAssetId,
    result_media_asset_id: null as string | null,
    task_id: taskId,
    instructions,
    references_json: refs,
    requested_by_type: params.requestedByType,
    requested_by_id: params.requestedById ?? null,
    status: 'queued' as ContentRevisionDTO['status'],
    resolution_notes: null as string | null,
    created_at: ts,
    updated_at: ts,
    completed_at: null as string | null,
  };

  const taskRow = {
    id: taskId,
    workspace_id: params.workspaceId,
    agent_id: agent.id,
    session_id: null,
    source: params.requestedByType === 'telegram' ? 'telegram' : 'admin_ui',
    task_type: taskType,
    project_id: item.project_id ?? null,
    batch_id: item.batch_id ?? null,
    content_item_id: params.contentItemId,
    revision_id: revisionId,
    usage_metrics: {},
    telegram_chat_id: params.telegramChatId ?? (item.telegram_card_chat_id ? String(item.telegram_card_chat_id) : null),
    telegram_user_id: params.telegramUserId ?? null,
    telegram_message_id: null,
    instruction: formattedInstruction,
    attachments: refs.filter((r) => r.url).map((r) => ({ type: 'url', url: r.url, caption: r.label || r.note })),
    context_snapshot: [
      {
        role: 'system',
        content: `Revision Context: ${JSON.stringify(productionContext)}`,
        created_at: ts,
      },
    ],
    status: 'pending',
    priority: 75,
    attempt_count: 0,
    max_attempts: 3,
    progress_pct: 0,
    result_payload: { revisionContext: productionContext },
    idempotency_key: `revision:${revisionId}`,
    created_at: ts,
    updated_at: ts,
  };

  const admin = createSupabaseAdminClient();
  if (admin) {
    // 1. Insert revision first (task_id null initially to avoid FK ordering issue, then link)
    const { error: revErr } = await admin
      .from('content_revisions')
      .insert({ ...revisionRow, task_id: null });
    if (revErr && !isMissingPhase4SchemaError(revErr)) {
      return {
        ok: false,
        status: 503,
        code: 'SUPABASE_ERROR',
        error: sanitizeSupabaseErrorMessage(revErr.message),
      };
    }

    // 2. Insert agent_task
    const { data: insertedTask, error: taskErr } = await admin
      .from('agent_tasks')
      .insert(taskRow)
      .select('*')
      .single();
    if (taskErr && !isMissingPhase4SchemaError(taskErr)) {
      return {
        ok: false,
        status: 503,
        code: 'SUPABASE_ERROR',
        error: sanitizeSupabaseErrorMessage(taskErr.message),
      };
    }
    if (insertedTask) {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(insertedTask as Record<string, unknown>, ts));
    } else {
      mirrorLocallyWithoutFk(() => hydrateAgentTaskLocally(taskRow, ts));
    }

    // 3. Link task_id back onto content_revisions
    await admin.from('content_revisions').update({ task_id: taskId, updated_at: ts }).eq('id', revisionId);
    await admin
      .from('content_items')
      .update({ pipeline_stage: 'revision_requested', review_status: 'changes_requested', updated_at: ts })
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.contentItemId);
  } else {
    mirrorLocallyWithoutFk(() => {
      hydrateAgentTaskLocally(taskRow, ts);
    });
  }

  mirrorLocallyWithoutFk(() => {
    hydrateContentRevisionLocally(revisionRow, ts);
    db.prepare(
      `UPDATE content_items
       SET pipeline_stage = 'revision_requested', review_status = 'changes_requested', updated_at = ?
       WHERE workspace_id = ? AND id = ?`
    ).run(ts, params.workspaceId, params.contentItemId);
  });

  await supersedePendingApprovalsForContent(
    params.workspaceId,
    params.contentItemId,
    'Permintaan revisi dikirim ke AI Agent; persetujuan publikasi sebelumnya dibatalkan.'
  );

  return {
    ok: true,
    revision: {
      ...revisionRow,
      references: refs,
    },
    taskId,
    warning: supportsRevision
      ? undefined
      : `Dikirim sebagai chat fallback karena "${agent.name}" belum mengaktifkan capabilities.revision.`,
  };
}

/**
 * Called automatically when an agent completes a task with a mediaAssetId (normal production or revision).
 * Respects strict lease fencing (invoked ONLY after completeAgentTask validates the lease!).
 */
export async function linkCompletedTaskToContentProduction(params: {
  workspaceId: string;
  agentId: string;
  task: AgentTaskRecord;
  mediaAssetId: string;
  title?: string;
  caption?: string;
  hashtags?: string;
  platformCaptions?: Record<string, string>;
  projectId?: string | null;
  batchId?: string | null;
  contentItemId?: string | null;
  changeSummary?: string;
  productionMetadata?: Record<string, unknown>;
}): Promise<{ contentItem: ContentItemDTO; version: MediaVersionDTO; isRevisionResult: boolean } | null> {
  const existingItemId = params.contentItemId || params.task.content_item_id || null;
  const revisionId = params.task.revision_id || null;

  if (existingItemId) {
    await ensureSingleContentItemHydrated(params.workspaceId, existingItemId);
    const verRes = await registerMediaVersion({
      workspaceId: params.workspaceId,
      contentItemId: existingItemId,
      mediaAssetId: params.mediaAssetId,
      changeSummary:
        params.changeSummary ||
        (revisionId ? 'Hasil revisi dari AI Agent' : 'Versi baru dari AI Agent'),
      sourceTaskId: params.task.id,
      revisionId,
      createdByType: 'agent',
      createdById: params.agentId,
    });
    if (!verRes.ok) return null;

    if (params.caption || params.hashtags || params.platformCaptions || params.productionMetadata) {
      await updateContentItem({
        workspaceId: params.workspaceId,
        contentItemId: existingItemId,
        actor: 'system',
        caption: params.caption,
        hashtags: params.hashtags,
        platformCaptions: params.platformCaptions,
        productionMetadata: params.productionMetadata,
      });
    }

    if (revisionId) {
      const ts = nowIso();
      const admin = createSupabaseAdminClient();
      if (admin) {
        await admin
          .from('content_revisions')
          .update({
            status: 'completed',
            target_version_number: verRes.version.version_number,
            result_media_asset_id: params.mediaAssetId,
            completed_at: ts,
            updated_at: ts,
          })
          .eq('workspace_id', params.workspaceId)
          .eq('id', revisionId);
      }
      db.prepare(
        `UPDATE content_revisions
         SET status = 'completed', target_version_number = ?, result_media_asset_id = ?, completed_at = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ?`
      ).run(verRes.version.version_number, params.mediaAssetId, ts, ts, params.workspaceId, revisionId);
    }

    const row = db
      .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
      .get(params.workspaceId, existingItemId) as Record<string, unknown>;
    return {
      contentItem: mapContentItemRow(params.workspaceId, row),
      version: verRes.version,
      isRevisionResult: Boolean(revisionId),
    };
  }

  // Create new Content Item (with Auto Project if no projectId supplied)
  const mediaRow = db
    .prepare(`SELECT title, original_filename, caption, hashtags FROM media_assets WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.mediaAssetId) as
    | { title: string | null; original_filename: string; caption: string; hashtags: string }
    | undefined;

  const derivedTitle =
    (params.title || '').trim() ||
    (mediaRow?.title || '').trim() ||
    deriveInternalTitle(params.caption || mediaRow?.caption || '', mediaRow?.original_filename || 'Konten AI');

  const created = await createContentItem({
    workspaceId: params.workspaceId,
    title: derivedTitle,
    projectId: params.projectId ?? params.task.project_id ?? null,
    batchId: params.batchId ?? params.task.batch_id ?? null,
    agentId: params.agentId,
    sourceTaskId: params.task.id,
    mediaAssetId: params.mediaAssetId,
    caption: params.caption ?? mediaRow?.caption ?? '',
    hashtags: params.hashtags ?? mediaRow?.hashtags ?? '',
    platformCaptions: params.platformCaptions,
    productionMetadata: params.productionMetadata,
    changeSummary: params.changeSummary || 'Render awal (v1)',
    createdByType: 'agent',
    createdById: params.agentId,
    idempotencyKey: `task-media:${params.task.id}:${params.mediaAssetId}`,
  });
  if (!created.ok) return null;

  const verRow = db
    .prepare(
      `SELECT * FROM media_versions WHERE workspace_id = ? AND content_item_id = ? ORDER BY version_number DESC LIMIT 1`
    )
    .get(params.workspaceId, created.item.id) as Record<string, unknown> | undefined;

  return {
    contentItem: created.item,
    version: verRow
      ? {
          id: String(verRow.id),
          workspace_id: String(verRow.workspace_id),
          content_item_id: String(verRow.content_item_id),
          media_asset_id: String(verRow.media_asset_id),
          version_number: Number(verRow.version_number || 1),
          is_current: Boolean(verRow.is_current),
          change_summary: String(verRow.change_summary || ''),
          source_task_id: verRow.source_task_id ? String(verRow.source_task_id) : null,
          revision_id: verRow.revision_id ? String(verRow.revision_id) : null,
          created_by_type: String(verRow.created_by_type || 'agent') as MediaVersionDTO['created_by_type'],
          created_by_id: verRow.created_by_id ? String(verRow.created_by_id) : null,
          metadata: safeJsonParse<Record<string, unknown>>(verRow.metadata_json, {}),
          created_at: normalizeUtcIso(verRow.created_at) || nowIso(),
        }
      : {
          id: newId(),
          workspace_id: params.workspaceId,
          content_item_id: created.item.id,
          media_asset_id: params.mediaAssetId,
          version_number: 1,
          is_current: true,
          change_summary: 'Render awal (v1)',
          source_task_id: params.task.id,
          revision_id: null,
          created_by_type: 'agent',
          created_by_id: params.agentId,
          metadata: {},
          created_at: nowIso(),
        },
    isRevisionResult: false,
  };
}

// ============================================================================
// PUBLISHING ENGINE BRIDGE FOR CONTENT ITEMS (STRICT APPROVAL SEPARATION)
// ============================================================================

export async function publishOrScheduleContentItem(params: {
  workspaceId: string;
  contentItemId: string;
  mode: 'now' | 'scheduled' | 'draft';
  scheduledAt?: string | null;
  accountIds?: string[];
  caption?: string;
  hashtags?: string;
  platformCaptions?: Record<string, string>;
  privacyStatus?: string;
  actorType: 'super_admin' | 'telegram_approval';
  actorId?: string | null;
  approvalId?: string | null;
}): Promise<
  | {
      ok: true;
      postId: string;
      jobCount: number;
      scheduledAt: string | null;
      conflicts: ScheduleConflict[];
      accountNames: string[];
    }
  | { ok: false; status: number; code: string; error: string }
> {
  await ensureSingleContentItemHydrated(params.workspaceId, params.contentItemId);
  const itemRow = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.contentItemId) as Record<string, unknown> | undefined;
  if (!itemRow) {
    return { ok: false, status: 404, code: 'NOT_FOUND', error: 'Item konten tidak ditemukan.' };
  }

  const item = mapContentItemRow(params.workspaceId, itemRow);
  if (!item.current_media_asset_id) {
    return { ok: false, status: 400, code: 'NO_MEDIA', error: 'Konten belum memiliki media/video untuk dipublikasikan.' };
  }

  const targetAccountIds = Array.from(
    new Set((params.accountIds && params.accountIds.length > 0 ? params.accountIds : item.target_account_ids).filter(Boolean))
  );
  if (targetAccountIds.length === 0) {
    return { ok: false, status: 400, code: 'NO_TARGET_ACCOUNTS', error: 'Pilih minimal satu akun sosial media tujuan.' };
  }

  // Enforce agent isolation if content belongs to an agent
  if (item.agent_id) {
    const agent = getWorkspaceAgent(params.workspaceId, item.agent_id);
    if (agent) {
      const allowedSet = new Set(resolveAgentAllowedAccounts(params.workspaceId, agent));
      if (allowedSet.size > 0 && params.actorType === 'telegram_approval') {
        const forbidden = targetAccountIds.filter((id) => !allowedSet.has(id));
        if (forbidden.length > 0) {
          return {
            ok: false,
            status: 403,
            code: 'ACCOUNT_FORBIDDEN',
            error: 'Salah satu akun tujuan berada di luar izin AI Agent pemilik konten.',
          };
        }
      }
    }
  }

  const placeholders = targetAccountIds.map(() => '?').join(',');
  const accounts = db
    .prepare(
      `SELECT id, platform, display_name, connection_status, metadata_json FROM social_accounts
       WHERE workspace_id = ? AND archived_at IS NULL AND id IN (${placeholders})`
    )
    .all(params.workspaceId, ...targetAccountIds) as Array<{
    id: string;
    platform: PlatformType;
    display_name: string;
    connection_status: string;
    metadata_json: string | null;
  }>;

  if (accounts.length === 0) {
    return { ok: false, status: 400, code: 'INVALID_ACCOUNTS', error: 'Akun sosial tujuan tidak ditemukan.' };
  }

  // Verify OAuth readiness before enqueuing
  const eligibleAccounts: typeof accounts = [];
  const blockedAccountMessages: string[] = [];
  for (const acc of accounts) {
    const cfg = db
      .prepare(`SELECT is_enabled, status, config_metadata_json FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
      .get(params.workspaceId, acc.platform) as { is_enabled: number; status: string; config_metadata_json: string } | undefined;
    const effCfg = cfg ? resolveEffectiveIntegrationStatus(cfg.status, cfg.config_metadata_json) : 'Not Configured';
    if (!cfg || effCfg === 'Not Configured' || !cfg.is_enabled) {
      blockedAccountMessages.push(`${acc.display_name} (${acc.platform}): integrasi belum aktif`);
      continue;
    }
    const eligibility = isAccountQueueEligible(acc.connection_status, acc.metadata_json || '{}');
    if (!eligibility.eligible) {
      blockedAccountMessages.push(`${acc.display_name} (${acc.platform}): ${eligibility.effectiveStatus}`);
    } else {
      eligibleAccounts.push(acc);
    }
  }

  if (eligibleAccounts.length === 0) {
    return {
      ok: false,
      status: 400,
      code: 'ACCOUNTS_NOT_READY',
      error: `Tidak ada akun siap publikasi: ${blockedAccountMessages.join('; ')}`,
    };
  }

  const ts = nowIso();
  const normalizedScheduledAt =
    params.mode === 'scheduled' && params.scheduledAt ? normalizeUtcIso(params.scheduledAt) : null;
  if (params.mode === 'scheduled' && !normalizedScheduledAt) {
    return { ok: false, status: 400, code: 'INVALID_SCHEDULE', error: 'Waktu jadwal wajib diisi dalam format ISO-8601.' };
  }

  const conflicts =
    params.mode === 'scheduled' && normalizedScheduledAt
      ? detectScheduleConflicts({
          workspaceId: params.workspaceId,
          accountIds: eligibleAccounts.map((a) => a.id),
          scheduledAt: normalizedScheduledAt,
          excludeContentItemId: item.id,
        })
      : [];

  const caption = params.caption !== undefined ? params.caption.trim() : item.caption;
  const hashtags = normalizeAndDeduplicateHashtags(
    params.hashtags !== undefined ? params.hashtags : item.hashtags
  ).normalizedString;
  const platformCaptions = {
    ...item.platform_captions,
    ...(params.platformCaptions || {}),
  };
  const privacyStatus = params.privacyStatus || item.privacy_status || 'public';
  const postId = newId();
  const scheduledFor = params.mode === 'scheduled' && normalizedScheduledAt ? normalizedScheduledAt : ts;
  const jobStatus = params.mode === 'draft' ? 'Draft' : params.mode === 'scheduled' ? 'Scheduled' : 'Queued';

  const postTitle = item.title || deriveInternalTitle(caption, item.media?.original_filename || 'Video');

  // Insert post, post_targets, publish_jobs locally then persist authoritatively to Supabase
  const createdJobIds: string[] = [];
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(
      `INSERT INTO posts (
        id, workspace_id, media_asset_id, title, universal_caption, hashtags, tags,
        instructions_json, source_type, agent_id, project_id, batch_id, content_item_id,
        schedule_mode, scheduled_at, idempotency_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      postId,
      params.workspaceId,
      item.current_media_asset_id,
      postTitle,
      caption,
      hashtags,
      JSON.stringify({
        contentItemId: item.id,
        mediaVersionNumber: item.current_version_number,
        approvalId: params.approvalId ?? null,
        platformCaptions,
      }),
      item.agent_id ? 'ai_agent' : 'manual',
      item.agent_id,
      item.project_id,
      item.batch_id,
      item.id,
      params.mode,
      normalizedScheduledAt,
      `content-publish:${item.id}:${postId}`,
      ts,
      ts
    );

    const settingsRow = db
      .prepare(`SELECT default_max_retries FROM app_settings WHERE workspace_id = ?`)
      .get(params.workspaceId) as { default_max_retries?: number } | undefined;
    const maxRetries = Math.max(1, Number(settingsRow?.default_max_retries ?? 3));

    for (const acc of eligibleAccounts) {
      const targetId = newId();
      const jobId = newId();
      const customCaptionRaw = platformCaptions[acc.platform] ?? caption;
      const composed = composePublishingText(customCaptionRaw, hashtags);
      const customTitle =
        acc.platform === 'youtube'
          ? generateYouTubeTitle(customCaptionRaw, hashtags, postTitle)
          : postTitle;

      db.prepare(
        `INSERT INTO post_targets (
          id, post_id, social_account_id, platform, custom_caption, custom_title, privacy_status, platform_options_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?)`
      ).run(targetId, postId, acc.id, acc.platform, composed.text, customTitle, privacyStatus, ts);

      db.prepare(
        `INSERT INTO publish_jobs (
          id, workspace_id, post_id, post_target_id, media_asset_id, social_account_id,
          agent_id, platform, status, processing_stage, progress_pct, idempotency_key,
          retry_count, max_retries, scheduled_for, provider_metadata_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, ?, '{}', ?, ?)`
      ).run(
        jobId,
        params.workspaceId,
        postId,
        targetId,
        item.current_media_asset_id,
        acc.id,
        item.agent_id,
        acc.platform,
        jobStatus,
        jobStatus,
        `job:${postId}:${acc.id}`,
        maxRetries,
        scheduledFor,
        ts,
        ts
      );
      createdJobIds.push(jobId);
    }

    db.exec('COMMIT;');
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // ignore
    }
    return {
      ok: false,
      status: 500,
      code: 'DB_ERROR',
      error: err instanceof Error ? err.message : 'Gagal membuat tugas publikasi.',
    };
  }

  try {
    await persistNewPostAndJobsAuthoritative({
      workspaceId: params.workspaceId,
      postId,
      mediaAssetId: item.current_media_asset_id,
    });
    const admin = createSupabaseAdminClient();
    if (admin) {
      await admin
        .from('posts')
        .update({
          project_id: item.project_id,
          batch_id: item.batch_id,
          content_item_id: item.id,
        })
        .eq('id', postId)
        .eq('workspace_id', params.workspaceId);
    }
  } catch (err) {
    return {
      ok: false,
      status: 503,
      code: 'SUPABASE_PERSISTENCE_ERROR',
      error: err instanceof Error ? err.message : 'Gagal menyimpan tugas publikasi ke Supabase.',
    };
  }

  const nextStage: PipelineStage =
    params.mode === 'draft' ? item.pipeline_stage : params.mode === 'scheduled' ? 'scheduled' : 'publishing';
  await updateContentItemStageInternal(params.workspaceId, item.id, nextStage, {
    latest_post_id: postId,
    scheduled_at: normalizedScheduledAt,
    latest_approval_id: params.approvalId ?? item.latest_approval_id,
  });

  return {
    ok: true,
    postId,
    jobCount: createdJobIds.length,
    scheduledAt: normalizedScheduledAt,
    conflicts,
    accountNames: eligibleAccounts.map((a) => `${a.display_name} (${a.platform})`),
  };
}

// ============================================================================
// BATCH CONTENT MANAGEMENT (BUILDER, REVIEW, APPROVAL, SCHEDULING, PARTIAL SUCCESS)
// ============================================================================

function mapBatchRow(workspaceId: string, row: Record<string, unknown>): ContentBatchDTO {
  const id = String(row.id);
  const projectId = row.project_id ? String(row.project_id) : null;
  const agentId = row.agent_id ? String(row.agent_id) : null;

  const project = projectId
    ? (db.prepare(`SELECT name FROM content_projects WHERE workspace_id = ? AND id = ?`).get(workspaceId, projectId) as { name: string } | undefined)
    : undefined;
  const agent = agentId
    ? (db.prepare(`SELECT name FROM ai_agents WHERE workspace_id = ? AND id = ?`).get(workspaceId, agentId) as { name: string } | undefined)
    : undefined;

  const itemRows = db
    .prepare(`SELECT * FROM content_items WHERE workspace_id = ? AND batch_id = ? AND archived_at IS NULL`)
    .all(workspaceId, id) as Array<Record<string, unknown>>;
  const items = itemRows.map((ir) => mapContentItemRow(workspaceId, ir));

  let readyForReview = 0;
  let approvedItems = 0;
  let scheduledItems = 0;
  let publishedItems = 0;
  let partiallyPublishedItems = 0;
  let failedItems = 0;

  for (const it of items) {
    if (it.pipeline_stage === 'in_review') readyForReview += 1;
    if (it.review_status === 'approved' || it.pipeline_stage === 'approved') approvedItems += 1;
    if (it.pipeline_stage === 'scheduled') scheduledItems += 1;
    if (it.publish_summary.status === 'Partially Published') partiallyPublishedItems += 1;
    else if (it.pipeline_stage === 'published' || it.publish_summary.status === 'Published') publishedItems += 1;
    if (it.pipeline_stage === 'failed' || it.publish_summary.status === 'Failed') failedItems += 1;
  }

  let status = String(row.status || 'draft') as BatchStatus;
  if (status !== 'cancelled' && items.length > 0) {
    if (publishedItems === items.length) status = 'published';
    else if (publishedItems > 0 || partiallyPublishedItems > 0) status = 'partially_published';
    else if (failedItems === items.length) status = 'failed';
  }

  return {
    id,
    workspace_id: String(row.workspace_id),
    project_id: projectId,
    project_name: project?.name ?? null,
    agent_id: agentId,
    agent_name: agent?.name ?? null,
    name: String(row.name || 'Untitled Batch'),
    description: String(row.description || ''),
    status,
    default_account_group_id: row.default_account_group_id ? String(row.default_account_group_id) : null,
    target_account_ids: safeJsonParse<string[]>(row.target_account_ids ?? row.target_account_ids_json, []),
    schedule_mode: (String(row.schedule_mode || 'draft') as ContentBatchDTO['schedule_mode']),
    schedule_start_at: normalizeUtcIso(row.schedule_start_at),
    interval_minutes: Number(row.interval_minutes ?? 30),
    approval_snapshot: safeJsonParse<Record<string, unknown>>(row.approval_snapshot ?? row.approval_snapshot_json, {}),
    metadata: safeJsonParse<Record<string, unknown>>(row.metadata ?? row.metadata_json, {}),
    archived_at: normalizeUtcIso(row.archived_at),
    created_at: normalizeUtcIso(row.created_at) || nowIso(),
    updated_at: normalizeUtcIso(row.updated_at) || nowIso(),
    stats: {
      totalItems: items.length,
      readyForReview,
      approvedItems,
      scheduledItems,
      publishedItems,
      partiallyPublishedItems,
      failedItems,
    },
  };
}

export async function listContentBatches(
  workspaceId: string,
  options?: { projectId?: string; agentId?: string; skipHydrate?: boolean }
): Promise<ContentBatchDTO[]> {
  if (!options?.skipHydrate) {
    await ensurePhase4ProductionHydrated(workspaceId, {
      includeProjects: true,
      includeBatches: true,
      includeItems: true,
      includeVersions: false,
      includeRevisions: false,
      includeMedia: false,
      includeJobs: false,
    });
  }
  const conds = ['workspace_id = ?', 'archived_at IS NULL'];
  const args: Array<string | number | null> = [workspaceId];
  if (options?.projectId && options.projectId !== 'all') {
    conds.push('project_id = ?');
    args.push(options.projectId);
  }
  if (options?.agentId && options.agentId !== 'all') {
    conds.push('agent_id = ?');
    args.push(options.agentId);
  }
  const rows = db
    .prepare(`SELECT * FROM content_batches WHERE ${conds.join(' AND ')} ORDER BY updated_at DESC`)
    .all(...args) as Array<Record<string, unknown>>;
  return rows.map((r) => mapBatchRow(workspaceId, r));
}

export async function createContentBatch(params: {
  workspaceId: string;
  name: string;
  description?: string;
  projectId?: string | null;
  agentId?: string | null;
  defaultAccountGroupId?: string | null;
  targetAccountIds?: string[];
  scheduleMode?: 'now' | 'scheduled' | 'interval' | 'draft';
  scheduleStartAt?: string | null;
  intervalMinutes?: number;
  contentItemIds?: string[];
}): Promise<{ ok: true; batch: ContentBatchDTO } | { ok: false; status: number; error: string }> {
  const name = (params.name || '').trim();
  if (!name) return { ok: false, status: 400, error: 'Nama batch wajib diisi.' };

  const id = newId();
  const ts = nowIso();
  const targetAccountIds = Array.from(new Set((params.targetAccountIds || []).filter(Boolean)));
  const intervalMinutes = Math.max(0, Math.min(10080, Number(params.intervalMinutes ?? 30)));

  const row = {
    id,
    workspace_id: params.workspaceId,
    project_id: params.projectId ?? null,
    agent_id: params.agentId ?? null,
    name,
    description: (params.description || '').trim(),
    status: 'draft' as BatchStatus,
    default_account_group_id: params.defaultAccountGroupId ?? null,
    target_account_ids: targetAccountIds,
    schedule_mode: params.scheduleMode || 'draft',
    schedule_start_at: params.scheduleStartAt ? normalizeUtcIso(params.scheduleStartAt) : null,
    interval_minutes: intervalMinutes,
    approval_snapshot: {},
    metadata: {},
    archived_at: null,
    created_at: ts,
    updated_at: ts,
  };

  const admin = createSupabaseAdminClient();
  if (admin) {
    const { data, error } = await admin.from('content_batches').insert(row).select('*').single();
    if (error && !isMissingPhase4SchemaError(error)) {
      return { ok: false, status: 503, error: sanitizeSupabaseErrorMessage(error.message) };
    }
    mirrorLocallyWithoutFk(() => hydrateContentBatchLocally((data as Record<string, unknown>) || row, ts));
  } else {
    mirrorLocallyWithoutFk(() => hydrateContentBatchLocally(row, ts));
  }

  if (params.contentItemIds && params.contentItemIds.length > 0) {
    await assignItemsToBatch(params.workspaceId, id, params.contentItemIds);
  }

  const saved = db
    .prepare(`SELECT * FROM content_batches WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, id) as Record<string, unknown>;
  return { ok: true, batch: mapBatchRow(params.workspaceId, saved) };
}

export async function assignItemsToBatch(
  workspaceId: string,
  batchId: string,
  contentItemIds: string[]
): Promise<number> {
  const uniqueIds = Array.from(new Set(contentItemIds.filter(Boolean)));
  if (!uniqueIds.length) return 0;
  const ts = nowIso();
  const admin = createSupabaseAdminClient();
  if (admin) {
    await admin
      .from('content_items')
      .update({ batch_id: batchId, updated_at: ts })
      .eq('workspace_id', workspaceId)
      .in('id', uniqueIds);
  }
  const placeholders = uniqueIds.map(() => '?').join(',');
  const res = db
    .prepare(`UPDATE content_items SET batch_id = ?, updated_at = ? WHERE workspace_id = ? AND id IN (${placeholders})`)
    .run(batchId, ts, workspaceId, ...uniqueIds);
  return Number(res.changes || 0);
}

export async function buildBatchApprovalPreview(params: {
  workspaceId: string;
  batchId: string;
  mode: 'now' | 'scheduled' | 'interval';
  scheduleStartAt?: string | null;
  intervalMinutes?: number;
  targetAccountIds?: string[];
}): Promise<{
  ok: true;
  batch: ContentBatchDTO;
  items: Array<{
    contentItemId: string;
    title: string;
    versionNumber: number;
    mediaAssetId: string | null;
    caption: string;
    hashtags: string;
    accountIds: string[];
    accountNames: string[];
    scheduledAt: string | null;
    conflicts: ScheduleConflict[];
    reviewStatus: ReviewStatus;
    ready: boolean;
    blockingReason: string | null;
  }>;
  totalConflicts: number;
  readyCount: number;
} | { ok: false; status: number; error: string }> {
  await ensurePhase4ProductionHydrated(params.workspaceId);
  const batchRow = db
    .prepare(`SELECT * FROM content_batches WHERE workspace_id = ? AND id = ? LIMIT 1`)
    .get(params.workspaceId, params.batchId) as Record<string, unknown> | undefined;
  if (!batchRow) return { ok: false, status: 404, error: 'Batch konten tidak ditemukan.' };

  const batch = mapBatchRow(params.workspaceId, batchRow);
  const itemRows = db
    .prepare(
      `SELECT * FROM content_items
       WHERE workspace_id = ? AND batch_id = ? AND archived_at IS NULL
       ORDER BY created_at ASC`
    )
    .all(params.workspaceId, params.batchId) as Array<Record<string, unknown>>;

  const intervalMins = Math.max(0, Number(params.intervalMinutes ?? batch.interval_minutes ?? 30));
  const startMs =
    params.scheduleStartAt || batch.schedule_start_at
      ? new Date(String(params.scheduleStartAt || batch.schedule_start_at)).getTime()
      : Date.now() + 10 * 60 * 1000;

  const accountLookup = new Map<string, string>();
  const allAccounts = db
    .prepare(`SELECT id, display_name, platform FROM social_accounts WHERE workspace_id = ? AND archived_at IS NULL`)
    .all(params.workspaceId) as Array<{ id: string; display_name: string; platform: string }>;
  for (const a of allAccounts) {
    accountLookup.set(a.id, `${a.display_name} (${a.platform})`);
  }

  let totalConflicts = 0;
  let readyCount = 0;
  const previewItems = itemRows.map((row, idx) => {
    const it = mapContentItemRow(params.workspaceId, row);
    const accIds =
      params.targetAccountIds && params.targetAccountIds.length > 0
        ? params.targetAccountIds
        : it.target_account_ids.length > 0
          ? it.target_account_ids
          : batch.target_account_ids;

    const scheduledAt =
      params.mode === 'now'
        ? null
        : new Date(startMs + (params.mode === 'interval' ? idx * intervalMins * 60_000 : 0)).toISOString();

    const conflicts = scheduledAt
      ? detectScheduleConflicts({
          workspaceId: params.workspaceId,
          accountIds: accIds,
          scheduledAt,
          excludeContentItemId: it.id,
        })
      : [];
    totalConflicts += conflicts.length;

    let blockingReason: string | null = null;
    if (!it.current_media_asset_id) blockingReason = 'Belum memiliki media/video.';
    else if (accIds.length === 0) blockingReason = 'Belum ada akun tujuan.';
    else readyCount += 1;

    return {
      contentItemId: it.id,
      title: it.title,
      versionNumber: it.current_version_number,
      mediaAssetId: it.current_media_asset_id,
      caption: it.caption,
      hashtags: it.hashtags,
      accountIds: accIds,
      accountNames: accIds.map((id) => accountLookup.get(id) || id),
      scheduledAt,
      conflicts,
      reviewStatus: it.review_status,
      ready: !blockingReason,
      blockingReason,
    };
  });

  return { ok: true, batch, items: previewItems, totalConflicts, readyCount };
}

export async function executeBatchAction(params: {
  workspaceId: string;
  batchId: string;
  action: 'approve_review' | 'publish_now' | 'schedule_interval' | 'cancel';
  actorName: string;
  scheduleStartAt?: string | null;
  intervalMinutes?: number;
  targetAccountIds?: string[];
}): Promise<
  | {
      ok: true;
      batch: ContentBatchDTO;
      succeededCount: number;
      failedCount: number;
      results: Array<{ contentItemId: string; title: string; ok: boolean; error?: string; postId?: string; scheduledAt?: string | null }>;
    }
  | { ok: false; status: number; error: string }
> {
  const flags = getPhase4FeatureFlags(params.workspaceId);
  if ((params.action === 'publish_now' || params.action === 'schedule_interval') && !flags.batchPublishing) {
    return { ok: false, status: 403, error: 'Fitur Batch Publishing sedang dinonaktifkan di Pengaturan Phase 4.' };
  }

  const preview = await buildBatchApprovalPreview({
    workspaceId: params.workspaceId,
    batchId: params.batchId,
    mode: params.action === 'schedule_interval' ? 'interval' : 'now',
    scheduleStartAt: params.scheduleStartAt,
    intervalMinutes: params.intervalMinutes,
    targetAccountIds: params.targetAccountIds,
  });
  if (!preview.ok) return preview;

  const ts = nowIso();
  const admin = createSupabaseAdminClient();

  if (params.action === 'cancel') {
    const patch = { status: 'cancelled', updated_at: ts };
    if (admin) {
      await admin.from('content_batches').update(patch).eq('workspace_id', params.workspaceId).eq('id', params.batchId);
    }
    db.prepare(`UPDATE content_batches SET status = 'cancelled', updated_at = ? WHERE workspace_id = ? AND id = ?`).run(
      ts,
      params.workspaceId,
      params.batchId
    );
    const updated = db
      .prepare(`SELECT * FROM content_batches WHERE workspace_id = ? AND id = ?`)
      .get(params.workspaceId, params.batchId) as Record<string, unknown>;
    return { ok: true, batch: mapBatchRow(params.workspaceId, updated), succeededCount: 0, failedCount: 0, results: [] };
  }

  const results: Array<{ contentItemId: string; title: string; ok: boolean; error?: string; postId?: string; scheduledAt?: string | null }> = [];
  let succeededCount = 0;
  let failedCount = 0;

  for (const item of preview.items) {
    if (params.action === 'approve_review') {
      const res = await approveContentReview({
        workspaceId: params.workspaceId,
        contentItemId: item.contentItemId,
        actorName: params.actorName,
        notes: `Disetujui dalam review batch "${preview.batch.name}"`,
      });
      if (res.ok) {
        succeededCount += 1;
        results.push({ contentItemId: item.contentItemId, title: item.title, ok: true });
      } else {
        failedCount += 1;
        results.push({ contentItemId: item.contentItemId, title: item.title, ok: false, error: res.error });
      }
      continue;
    }

    // Publish or schedule each item independently — NEVER claim full success on partial failures!
    if (!item.ready) {
      failedCount += 1;
      results.push({
        contentItemId: item.contentItemId,
        title: item.title,
        ok: false,
        error: item.blockingReason || 'Item belum siap dipublikasikan.',
      });
      continue;
    }

    const pubRes = await publishOrScheduleContentItem({
      workspaceId: params.workspaceId,
      contentItemId: item.contentItemId,
      mode: params.action === 'schedule_interval' ? 'scheduled' : 'now',
      scheduledAt: item.scheduledAt,
      accountIds: item.accountIds,
      actorType: 'super_admin',
      actorId: params.actorName,
    });
    if (pubRes.ok) {
      succeededCount += 1;
      results.push({
        contentItemId: item.contentItemId,
        title: item.title,
        ok: true,
        postId: pubRes.postId,
        scheduledAt: pubRes.scheduledAt,
      });
    } else {
      failedCount += 1;
      results.push({
        contentItemId: item.contentItemId,
        title: item.title,
        ok: false,
        error: pubRes.error,
      });
    }
  }

  // Accurate batch status: NEVER mark entire batch succeeded when only some items succeeded!
  let nextBatchStatus: BatchStatus = 'draft';
  if (params.action === 'approve_review') {
    nextBatchStatus = succeededCount > 0 && failedCount === 0 ? 'approved' : 'in_review';
  } else if (succeededCount > 0 && failedCount > 0) {
    nextBatchStatus = 'partially_published';
  } else if (succeededCount > 0 && failedCount === 0) {
    nextBatchStatus = params.action === 'schedule_interval' ? 'scheduled' : 'publishing';
  } else {
    nextBatchStatus = 'failed';
  }

  const approvalSnapshot = {
    action: params.action,
    approvedBy: params.actorName,
    executedAt: ts,
    succeededCount,
    failedCount,
    items: preview.items.map((i) => ({
      contentItemId: i.contentItemId,
      versionNumber: i.versionNumber,
      accountIds: i.accountIds,
      scheduledAt: i.scheduledAt,
    })),
  };

  if (admin) {
    await admin
      .from('content_batches')
      .update({
        status: nextBatchStatus,
        schedule_mode: params.action === 'schedule_interval' ? 'interval' : params.action === 'publish_now' ? 'now' : preview.batch.schedule_mode,
        schedule_start_at: params.scheduleStartAt ? normalizeUtcIso(params.scheduleStartAt) : preview.batch.schedule_start_at,
        interval_minutes: params.intervalMinutes ?? preview.batch.interval_minutes,
        approval_snapshot: approvalSnapshot,
        updated_at: ts,
      })
      .eq('workspace_id', params.workspaceId)
      .eq('id', params.batchId);
  }
  db.prepare(
    `UPDATE content_batches
     SET status = ?, schedule_mode = ?, schedule_start_at = ?, interval_minutes = ?,
         approval_snapshot_json = ?, updated_at = ?
     WHERE workspace_id = ? AND id = ?`
  ).run(
    nextBatchStatus,
    params.action === 'schedule_interval' ? 'interval' : params.action === 'publish_now' ? 'now' : preview.batch.schedule_mode,
    params.scheduleStartAt ? normalizeUtcIso(params.scheduleStartAt) : preview.batch.schedule_start_at,
    params.intervalMinutes ?? preview.batch.interval_minutes,
    JSON.stringify(approvalSnapshot),
    ts,
    params.workspaceId,
    params.batchId
  );

  const updated = db
    .prepare(`SELECT * FROM content_batches WHERE workspace_id = ? AND id = ?`)
    .get(params.workspaceId, params.batchId) as Record<string, unknown>;
  return {
    ok: true,
    batch: mapBatchRow(params.workspaceId, updated),
    succeededCount,
    failedCount,
    results,
  };
}

// ============================================================================
// CONTENT CALENDAR, CONFLICT DETECTION & RULE-BASED SMART SLOTS
// ============================================================================

export function detectScheduleConflicts(params: {
  workspaceId: string;
  accountIds: string[];
  scheduledAt: string;
  windowMinutes?: number;
  excludePostId?: string | null;
  excludeContentItemId?: string | null;
}): ScheduleConflict[] {
  if (!params.accountIds.length) return [];
  const targetMs = new Date(params.scheduledAt).getTime();
  if (!Number.isFinite(targetMs)) return [];
  const windowMin = Math.max(5, params.windowMinutes ?? 15);
  const windowMs = windowMin * 60_000;
  const fromIso = new Date(targetMs - windowMs).toISOString();
  const toIso = new Date(targetMs + windowMs).toISOString();

  const placeholders = params.accountIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT j.id, j.post_id, j.social_account_id, j.platform, j.scheduled_for,
              p.title, sa.display_name AS account_name
       FROM publish_jobs j
       JOIN posts p ON p.id = j.post_id
       LEFT JOIN social_accounts sa ON sa.id = j.social_account_id
       WHERE j.workspace_id = ?
         AND j.social_account_id IN (${placeholders})
         AND j.status IN ('Scheduled', 'Queued', 'Uploading', 'Processing', 'Publishing', 'Retry Scheduled')
         AND j.scheduled_for >= ?
         AND j.scheduled_for <= ?`
    )
    .all(params.workspaceId, ...params.accountIds, fromIso, toIso) as Array<{
    id: string;
    post_id: string;
    social_account_id: string;
    platform: string;
    scheduled_for: string;
    title: string;
    account_name: string | null;
  }>;

  const conflicts: ScheduleConflict[] = [];
  for (const r of rows) {
    if (params.excludePostId && r.post_id === params.excludePostId) continue;
    const ms = new Date(r.scheduled_for).getTime();
    conflicts.push({
      accountId: r.social_account_id,
      accountName: r.account_name || r.platform,
      platform: r.platform,
      conflictingAt: r.scheduled_for,
      conflictSource: 'publish_job',
      referenceId: r.id,
      title: r.title,
      diffMinutes: Math.round(Math.abs(ms - targetMs) / 60_000),
    });
  }

  return conflicts;
}

/**
 * Deterministic rule/schedule-based open slot suggestions (avoids existing conflicts).
 * Explicitly NEVER claims analytics-based "best engagement time".
 */
export function suggestSmartSlots(params: {
  workspaceId: string;
  accountIds: string[];
  count?: number;
  intervalMinutes?: number;
  startFromIso?: string;
  timezone?: string;
}): Array<{
  scheduledAt: string;
  label: string;
  basis: 'schedule_availability_rule';
  conflictFree: boolean;
}> {
  const count = Math.max(1, Math.min(20, params.count ?? 5));
  const intervalMin = Math.max(15, Math.min(1440, params.intervalMinutes ?? 60));
  const baseMs = params.startFromIso ? new Date(params.startFromIso).getTime() : Date.now() + 30 * 60_000;
  // Round up to next 15-minute mark
  let cursorMs = Math.ceil(baseMs / (15 * 60_000)) * (15 * 60_000);

  const slots: Array<{
    scheduledAt: string;
    label: string;
    basis: 'schedule_availability_rule';
    conflictFree: boolean;
  }> = [];

  let guard = 0;
  while (slots.length < count && guard < 200) {
    guard += 1;
    const candidateIso = new Date(cursorMs).toISOString();
    const conflicts = detectScheduleConflicts({
      workspaceId: params.workspaceId,
      accountIds: params.accountIds,
      scheduledAt: candidateIso,
      windowMinutes: 15,
    });
    if (conflicts.length === 0) {
      slots.push({
        scheduledAt: candidateIso,
        label: `Slot bebas konflik (+${intervalMin}m interval)`,
        basis: 'schedule_availability_rule',
        conflictFree: true,
      });
      cursorMs += intervalMin * 60_000;
    } else {
      cursorMs += 15 * 60_000;
    }
  }

  return slots;
}

export interface CalendarEventDTO {
  id: string;
  source: 'publish_job' | 'content_item';
  jobId: string | null;
  postId: string | null;
  contentItemId: string | null;
  mediaAssetId: string | null;
  title: string;
  caption: string;
  platform: string;
  accountId: string | null;
  accountName: string | null;
  agentId: string | null;
  agentName: string | null;
  projectId: string | null;
  projectName: string | null;
  batchId: string | null;
  batchName: string | null;
  status: string;
  scheduledAt: string;
  publishedUrl: string | null;
  errorMessage: string | null;
  hasConflict: boolean;
}

export async function getContentCalendarEvents(
  workspaceId: string,
  filters?: {
    from?: string;
    to?: string;
    agentId?: string;
    projectId?: string;
    batchId?: string;
    platform?: string;
    accountId?: string;
    accountGroupId?: string;
    status?: string;
  }
): Promise<{ timezone: string; events: CalendarEventDTO[]; conflictCount: number }> {
  await ensurePhase4ProductionHydrated(workspaceId, {
    includeProjects: true,
    includeBatches: true,
    includeItems: true,
    includeVersions: false,
    includeRevisions: false,
  });

  const settingsRow = db
    .prepare(`SELECT timezone FROM app_settings WHERE workspace_id = ?`)
    .get(workspaceId) as { timezone?: string } | undefined;
  const timezone = settingsRow?.timezone || 'Asia/Jakarta';

  let groupAccountSet: Set<string> | null = null;
  if (filters?.accountGroupId && filters.accountGroupId !== 'all') {
    const members = db
      .prepare(`SELECT social_account_id FROM account_group_members WHERE group_id = ?`)
      .all(filters.accountGroupId) as Array<{ social_account_id: string }>;
    groupAccountSet = new Set(members.map((m) => m.social_account_id));
  }

  const jobWhere: string[] = ['j.workspace_id = ?'];
  const jobParams: Array<string | number> = [workspaceId];
  if (filters?.from) {
    jobWhere.push('j.scheduled_for >= ?');
    jobParams.push(filters.from);
  }
  if (filters?.to) {
    jobWhere.push('j.scheduled_for <= ?');
    jobParams.push(filters.to);
  }
  const jobRows = db
    .prepare(
      `SELECT j.id AS job_id, j.post_id, j.media_asset_id, j.social_account_id, j.agent_id,
              j.platform, j.status, j.scheduled_for, j.published_url, j.error_message,
              p.title, p.universal_caption, p.project_id, p.batch_id, p.content_item_id,
              sa.display_name AS account_name,
              ag.name AS agent_name,
              cp.name AS project_name,
              cb.name AS batch_name
       FROM publish_jobs j
       JOIN posts p ON p.id = j.post_id
       LEFT JOIN social_accounts sa ON sa.id = j.social_account_id
       LEFT JOIN ai_agents ag ON ag.id = COALESCE(j.agent_id, p.agent_id)
       LEFT JOIN content_projects cp ON cp.id = p.project_id
       LEFT JOIN content_batches cb ON cb.id = p.batch_id
       WHERE ${jobWhere.join(' AND ')}
       ORDER BY j.scheduled_for DESC
       LIMIT 250`
    )
    .all(...jobParams) as Array<Record<string, unknown>>;

  const events: CalendarEventDTO[] = [];
  const seenContentItemsWithJobs = new Set<string>();

  for (const r of jobRows) {
    const scheduledAt = normalizeUtcIso(r.scheduled_for) || nowIso();
    if (r.content_item_id) seenContentItemsWithJobs.add(String(r.content_item_id));
    events.push({
      id: `job:${String(r.job_id)}`,
      source: 'publish_job',
      jobId: String(r.job_id),
      postId: String(r.post_id),
      contentItemId: r.content_item_id ? String(r.content_item_id) : null,
      mediaAssetId: r.media_asset_id ? String(r.media_asset_id) : null,
      title: truncatePreview(String(r.title || 'Publikasi'), 140),
      caption: truncatePreview(String(r.universal_caption || ''), 180),
      platform: String(r.platform || 'youtube'),
      accountId: r.social_account_id ? String(r.social_account_id) : null,
      accountName: r.account_name ? String(r.account_name) : null,
      agentId: r.agent_id ? String(r.agent_id) : null,
      agentName: r.agent_name ? String(r.agent_name) : null,
      projectId: r.project_id ? String(r.project_id) : null,
      projectName: r.project_name ? String(r.project_name) : null,
      batchId: r.batch_id ? String(r.batch_id) : null,
      batchName: r.batch_name ? String(r.batch_name) : null,
      status: String(r.status || 'Scheduled'),
      scheduledAt,
      publishedUrl: r.published_url ? String(r.published_url) : null,
      errorMessage: r.error_message ? truncatePreview(String(r.error_message), 200) : null,
      hasConflict: false,
    });
  }

  // Include scheduled content_items that don't yet have publish_jobs (e.g. planned drafts)
  const plannedWhere: string[] = ['ci.workspace_id = ?', 'ci.scheduled_at IS NOT NULL', 'ci.archived_at IS NULL'];
  const plannedParams: Array<string | number> = [workspaceId];
  if (filters?.from) {
    plannedWhere.push('ci.scheduled_at >= ?');
    plannedParams.push(filters.from);
  }
  if (filters?.to) {
    plannedWhere.push('ci.scheduled_at <= ?');
    plannedParams.push(filters.to);
  }
  const plannedItems = db
    .prepare(
      `SELECT ci.id, ci.latest_post_id, ci.current_media_asset_id, ci.title, ci.caption,
              ci.agent_id, ci.project_id, ci.batch_id, ci.pipeline_stage, ci.scheduled_at,
              ag.name AS agent_name, cp.name AS project_name, cb.name AS batch_name
       FROM content_items ci
       LEFT JOIN ai_agents ag ON ag.id = ci.agent_id
       LEFT JOIN content_projects cp ON cp.id = ci.project_id
       LEFT JOIN content_batches cb ON cb.id = ci.batch_id
       WHERE ${plannedWhere.join(' AND ')}
       ORDER BY ci.scheduled_at DESC
       LIMIT 150`
    )
    .all(...plannedParams) as Array<Record<string, unknown>>;

  for (const ci of plannedItems) {
    if (seenContentItemsWithJobs.has(String(ci.id))) continue;
    events.push({
      id: `item:${String(ci.id)}`,
      source: 'content_item',
      jobId: null,
      postId: ci.latest_post_id ? String(ci.latest_post_id) : null,
      contentItemId: String(ci.id),
      mediaAssetId: ci.current_media_asset_id ? String(ci.current_media_asset_id) : null,
      title: truncatePreview(String(ci.title || 'Rencana Konten'), 140),
      caption: truncatePreview(String(ci.caption || ''), 180),
      platform: 'multi',
      accountId: null,
      accountName: null,
      agentId: ci.agent_id ? String(ci.agent_id) : null,
      agentName: ci.agent_name ? String(ci.agent_name) : null,
      projectId: ci.project_id ? String(ci.project_id) : null,
      projectName: ci.project_name ? String(ci.project_name) : null,
      batchId: ci.batch_id ? String(ci.batch_id) : null,
      batchName: ci.batch_name ? String(ci.batch_name) : null,
      status: String(ci.pipeline_stage || 'scheduled'),
      scheduledAt: normalizeUtcIso(ci.scheduled_at) || nowIso(),
      publishedUrl: null,
      errorMessage: null,
      hasConflict: false,
    });
  }

  // Mark conflicts on same account within ±15 min
  let conflictCount = 0;
  for (let i = 0; i < events.length; i++) {
    const a = events[i];
    if (!a.accountId) continue;
    const aMs = new Date(a.scheduledAt).getTime();
    for (let j = i + 1; j < events.length; j++) {
      const b = events[j];
      if (b.accountId !== a.accountId) continue;
      if (a.postId && b.postId && a.postId === b.postId) continue;
      const bMs = new Date(b.scheduledAt).getTime();
      if (Math.abs(aMs - bMs) <= 15 * 60_000) {
        if (!a.hasConflict) conflictCount += 1;
        a.hasConflict = true;
        b.hasConflict = true;
      }
    }
  }

  // Apply all 7 filters + date window
  const filtered = events.filter((e) => {
    if (filters?.from && e.scheduledAt < filters.from) return false;
    if (filters?.to && e.scheduledAt > filters.to) return false;
    if (filters?.agentId && filters.agentId !== 'all' && e.agentId !== filters.agentId) return false;
    if (filters?.projectId && filters.projectId !== 'all' && e.projectId !== filters.projectId) return false;
    if (filters?.batchId && filters.batchId !== 'all' && e.batchId !== filters.batchId) return false;
    if (filters?.platform && filters.platform !== 'all' && e.platform !== filters.platform) return false;
    if (filters?.accountId && filters.accountId !== 'all' && e.accountId !== filters.accountId) return false;
    if (groupAccountSet && (!e.accountId || !groupAccountSet.has(e.accountId))) return false;
    if (filters?.status && filters.status !== 'all' && e.status.toLowerCase() !== filters.status.toLowerCase()) return false;
    return true;
  });

  return { timezone, events: filtered, conflictCount };
}

// ============================================================================
// PRODUCTION MONITOR (LIVE TELEMETRY, HEARTBEAT VS TASK, HONEST USAGE METRICS)
// ============================================================================

export interface ProductionMonitorSnapshot {
  generatedAt: string;
  kpis: {
    totalAgents: number;
    activeAgents: number;
    idleAgents: number;
    pausedAgents: number;
    disabledAgents: number;
    pendingTasks: number;
    runningTasks: number;
    completed24h: number;
    failed24h: number;
    apiRequests24h: number;
  };
  agents: Array<{
    id: string;
    name: string;
    slug: string;
    agentType: string;
    isEnabled: boolean;
    isPaused: boolean;
    pausedAt: string | null;
    pauseReason: string | null;
    connectivityStatus: 'online' | 'idle' | 'never_connected' | 'disabled';
    taskStatus: 'working' | 'queued' | 'paused' | 'idle';
    lastHeartbeatAt: string | null;
    lastActivityAt: string | null;
    capabilities: Record<string, unknown>;
    queueDepth: number;
    activeTask: {
      id: string;
      taskType: string;
      status: string;
      instruction: string;
      progressPct: number;
      progressMessage: string | null;
      startedAt: string | null;
      elapsedSeconds: number;
      leaseExpiresAt: string | null;
      leaseRemainingSeconds: number | null;
      claimedBy: string | null;
    } | null;
    stats: {
      completedTasks: number;
      failedTasks: number;
      apiRequests24h: number;
      reportedTokensTotal: number | null;
      reportedPromptTokens: number | null;
      reportedCompletionTokens: number | null;
      reportedModelName: string | null;
      hasReportedTokenUsage: boolean;
    };
  }>;
  recentTasks: Array<{
    id: string;
    agentId: string;
    agentName: string;
    taskType: string;
    source: string;
    status: string;
    instruction: string;
    progressPct: number;
    progressMessage: string | null;
    attemptCount: number;
    maxAttempts: number;
    claimedBy: string | null;
    leaseExpiresAt: string | null;
    startedAt: string | null;
    completedAt: string | null;
    elapsedSeconds: number | null;
    errorCode: string | null;
    errorMessage: string | null;
    contentItemId: string | null;
    projectId: string | null;
    usageMetrics: Record<string, unknown> | null;
    createdAt: string;
    updatedAt: string;
  }>;
}

export async function getProductionMonitorSnapshot(
  workspaceId: string,
  options?: { agentId?: string; status?: string }
): Promise<ProductionMonitorSnapshot> {
  const nowMs = Date.now();
  const since24h = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();

  // Lightweight targeted pull of agents + recent agent_tasks from Supabase with 30s TTL dedup + marker check
  const admin = createSupabaseAdminClient();
  if (admin) {
    await runWithTtlDedup(
      `prod_monitor_pull:${workspaceId}`,
      30_000,
      async () => {
        try {
          const { data: markerRows, error: markerErr } = await admin
            .from('agent_tasks')
            .select('updated_at')
            .eq('workspace_id', workspaceId)
            .order('updated_at', { ascending: false })
            .limit(1);
          const remoteTaskMarker =
            !markerErr && Array.isArray(markerRows) && markerRows[0]?.updated_at
              ? String(markerRows[0].updated_at)
              : 'EMPTY';
          const localAgentsCount = Number(
            (
              db
                .prepare(`SELECT COUNT(*) AS cnt FROM ai_agents WHERE workspace_id = ? AND archived_at IS NULL`)
                .get(workspaceId) as { cnt?: number } | undefined
            )?.cnt || 0
          );
          const localMaxTaskUpdated = (
            db
              .prepare(`SELECT MAX(updated_at) AS max_u FROM agent_tasks WHERE workspace_id = ?`)
              .get(workspaceId) as { max_u?: string | null } | undefined
          )?.max_u;
          const shouldPullTasks =
            remoteTaskMarker !== 'EMPTY' &&
            (!localMaxTaskUpdated || remoteTaskMarker > localMaxTaskUpdated);

          const [agRes, taskRes] = await Promise.all([
            localAgentsCount > 0
              ? admin
                  .from('ai_agents')
                  .select('id,is_enabled,is_paused,pause_reason,last_activity_at,last_heartbeat_at,updated_at,archived_at')
                  .eq('workspace_id', workspaceId)
                  .is('archived_at', null)
              : admin.from('ai_agents').select('*').eq('workspace_id', workspaceId).is('archived_at', null),
            shouldPullTasks
              ? admin
                  .from('agent_tasks')
                  .select('*')
                  .eq('workspace_id', workspaceId)
                  .order('created_at', { ascending: false })
                  .limit(30)
              : Promise.resolve({ data: null, error: null }),
          ]);
          if (!agRes.error && Array.isArray(agRes.data)) {
            if (localAgentsCount > 0) {
              mirrorLocallyWithoutFk(() => {
                const upd = db.prepare(
                  `UPDATE ai_agents
                   SET is_enabled = ?, is_paused = ?, pause_reason = ?,
                       last_activity_at = ?, last_heartbeat_at = ?, updated_at = COALESCE(?, updated_at)
                   WHERE id = ? AND workspace_id = ?`
                );
                for (const a of agRes.data as Array<Record<string, unknown>>) {
                  upd.run(
                    a.is_enabled === false || a.is_enabled === 0 ? 0 : 1,
                    a.is_paused === true || a.is_paused === 1 ? 1 : 0,
                    (a.pause_reason as string) ?? null,
                    (a.last_activity_at as string) ?? null,
                    (a.last_heartbeat_at as string) ?? null,
                    (a.updated_at as string) ?? null,
                    String(a.id),
                    workspaceId
                  );
                }
              });
            } else {
              const { hydrateAiAgentRowLocally } = await import('./sync.ts');
              mirrorLocallyWithoutFk(() => {
                for (const a of agRes.data as Array<Record<string, unknown>>) {
                  hydrateAiAgentRowLocally(a);
                }
              });
            }
          }
          if (!taskRes.error && Array.isArray(taskRes.data)) {
            mirrorLocallyWithoutFk(() => {
              for (const t of taskRes.data as Array<Record<string, unknown>>) {
                hydrateAgentTaskLocally(t);
              }
            });
          }
        } catch {
          // fall through to local SQLite snapshot
        }
      }
    );
  }

  const agents = (await listWorkspaceAgents({ workspaceId })).filter((a) => !a.archived_at);
  const allTasks = db
    .prepare(
      `SELECT t.*, a.name AS agent_name
       FROM agent_tasks t
       LEFT JOIN ai_agents a ON a.id = t.agent_id
       WHERE t.workspace_id = ?
       ORDER BY t.created_at DESC
       LIMIT 60`
    )
    .all(workspaceId) as Array<Record<string, unknown>>;

  const apiReq24hRows = db
    .prepare(
      `SELECT agent_id, COUNT(*) AS cnt
       FROM api_activity_logs
       WHERE workspace_id = ? AND created_at >= ?
       GROUP BY agent_id`
    )
    .all(workspaceId, since24h) as Array<{ agent_id: string | null; cnt: number }>;
  const apiReqMap = new Map<string, number>();
  let totalApiRequests24h = 0;
  for (const r of apiReq24hRows) {
    totalApiRequests24h += Number(r.cnt || 0);
    if (r.agent_id) apiReqMap.set(r.agent_id, Number(r.cnt || 0));
  }

  let activeAgents = 0;
  let idleAgents = 0;
  let pausedAgents = 0;
  let disabledAgents = 0;

  const agentSnapshots = agents.map((ag) => {
    const isPaused = Boolean(ag.is_paused);
    const hbMs = ag.last_heartbeat_at ? new Date(ag.last_heartbeat_at).getTime() : 0;
    const actMs = ag.last_activity_at ? new Date(ag.last_activity_at).getTime() : 0;
    const latestMs = Math.max(Number.isFinite(hbMs) ? hbMs : 0, Number.isFinite(actMs) ? actMs : 0);

    // Strictly separate connectivity (real heartbeat/activity) from enabled toggle!
    let connectivityStatus: 'online' | 'idle' | 'never_connected' | 'disabled' = 'never_connected';
    if (!ag.is_enabled) {
      connectivityStatus = 'disabled';
      disabledAgents += 1;
    } else if (latestMs <= 0) {
      connectivityStatus = 'never_connected';
      idleAgents += 1;
    } else if (nowMs - latestMs <= 5 * 60 * 1000) {
      connectivityStatus = 'online';
      activeAgents += 1;
    } else {
      connectivityStatus = 'idle';
      idleAgents += 1;
    }
    if (isPaused && ag.is_enabled) pausedAgents += 1;

    const agTasks = allTasks.filter((t) => String(t.agent_id) === ag.id);
    const queueDepth = agTasks.filter((t) => String(t.status) === 'pending').length;
    const runningTask = agTasks.find((t) =>
      ['claimed', 'processing', 'waiting_for_input', 'waiting_for_approval'].includes(String(t.status))
    );

    let taskStatus: 'working' | 'queued' | 'paused' | 'idle' = 'idle';
    if (runningTask) taskStatus = 'working';
    else if (isPaused) taskStatus = 'paused';
    else if (queueDepth > 0) taskStatus = 'queued';

    // Aggregate ONLY real worker-reported usageMetrics (NEVER fabricate tokens or costs!)
    let hasReportedTokenUsage = false;
    let totalTokens = 0;
    let promptTokens = 0;
    let completionTokens = 0;
    let lastModelName: string | null = null;

    for (const t of agTasks) {
      const um = safeJsonParse<Record<string, unknown>>(t.usage_metrics_json, {});
      const tt = Number(um.total_tokens ?? um.totalTokens ?? NaN);
      const pt = Number(um.prompt_tokens ?? um.promptTokens ?? NaN);
      const ct = Number(um.completion_tokens ?? um.completionTokens ?? NaN);
      if (Number.isFinite(tt) || Number.isFinite(pt) || Number.isFinite(ct)) {
        hasReportedTokenUsage = true;
        if (Number.isFinite(pt)) promptTokens += pt;
        if (Number.isFinite(ct)) completionTokens += ct;
        totalTokens += Number.isFinite(tt) ? tt : (Number.isFinite(pt) ? pt : 0) + (Number.isFinite(ct) ? ct : 0);
      }
      if (!lastModelName && typeof (um.model ?? um.modelName) === 'string') {
        lastModelName = String(um.model ?? um.modelName);
      }
    }

    const startedMs = runningTask?.started_at ? new Date(String(runningTask.started_at)).getTime() : NaN;
    const leaseMs = runningTask?.lease_expires_at ? new Date(String(runningTask.lease_expires_at)).getTime() : NaN;

    return {
      id: ag.id,
      name: ag.name,
      slug: ag.slug,
      agentType: ag.agent_type,
      isEnabled: ag.is_enabled,
      isPaused,
      pausedAt: ag.paused_at ?? null,
      pauseReason: ag.pause_reason ?? null,
      connectivityStatus,
      taskStatus,
      lastHeartbeatAt: ag.last_heartbeat_at,
      lastActivityAt: ag.last_activity_at,
      capabilities: ag.capabilities || {},
      queueDepth,
      activeTask: runningTask
        ? {
            id: String(runningTask.id),
            taskType: String(runningTask.task_type || 'chat'),
            status: String(runningTask.status),
            instruction: truncatePreview(String(runningTask.instruction || ''), 200),
            progressPct: Number(runningTask.progress_pct || 0),
            progressMessage: runningTask.progress_message
              ? truncatePreview(String(runningTask.progress_message), 160)
              : null,
            startedAt: normalizeUtcIso(runningTask.started_at),
            elapsedSeconds: Number.isFinite(startedMs) ? Math.max(0, Math.round((nowMs - startedMs) / 1000)) : 0,
            leaseExpiresAt: normalizeUtcIso(runningTask.lease_expires_at),
            leaseRemainingSeconds: Number.isFinite(leaseMs) ? Math.max(0, Math.round((leaseMs - nowMs) / 1000)) : null,
            claimedBy: runningTask.claimed_by ? String(runningTask.claimed_by) : null,
          }
        : null,
      stats: {
        completedTasks: agTasks.filter((t) => String(t.status) === 'completed').length,
        failedTasks: agTasks.filter((t) => String(t.status) === 'failed').length,
        apiRequests24h: apiReqMap.get(ag.id) || 0,
        reportedTokensTotal: hasReportedTokenUsage ? totalTokens : null,
        reportedPromptTokens: hasReportedTokenUsage ? promptTokens : null,
        reportedCompletionTokens: hasReportedTokenUsage ? completionTokens : null,
        reportedModelName: lastModelName,
        hasReportedTokenUsage,
      },
    };
  });

  const pendingTasks = allTasks.filter((t) => String(t.status) === 'pending').length;
  const runningTasks = allTasks.filter((t) =>
    ['claimed', 'processing', 'waiting_for_input', 'waiting_for_approval'].includes(String(t.status))
  ).length;
  const completed24h = allTasks.filter(
    (t) => String(t.status) === 'completed' && String(t.completed_at || t.updated_at || '') >= since24h
  ).length;
  const failed24h = allTasks.filter(
    (t) => String(t.status) === 'failed' && String(t.updated_at || '') >= since24h
  ).length;

  let filteredTasks = allTasks;
  if (options?.agentId && options.agentId !== 'all') {
    filteredTasks = filteredTasks.filter((t) => String(t.agent_id) === options.agentId);
  }
  if (options?.status && options.status !== 'all') {
    filteredTasks = filteredTasks.filter((t) => String(t.status) === options.status);
  }

  const recentTasks = filteredTasks.slice(0, 30).map((t) => {
    const startMs = t.started_at ? new Date(String(t.started_at)).getTime() : NaN;
    const endMs = t.completed_at ? new Date(String(t.completed_at)).getTime() : nowMs;
    const um = safeJsonParse<Record<string, unknown>>(t.usage_metrics_json, {});
    const hasUm = Object.keys(um).length > 0;
    return {
      id: String(t.id),
      agentId: String(t.agent_id),
      agentName: String(t.agent_name || 'AI Agent'),
      taskType: String(t.task_type || 'chat'),
      source: String(t.source || 'telegram'),
      status: String(t.status || 'pending'),
      instruction: truncatePreview(String(t.instruction || ''), 200),
      progressPct: Number(t.progress_pct || 0),
      progressMessage: t.progress_message ? truncatePreview(String(t.progress_message), 160) : null,
      attemptCount: Number(t.attempt_count || 0),
      maxAttempts: Number(t.max_attempts || 3),
      claimedBy: t.claimed_by ? String(t.claimed_by) : null,
      leaseExpiresAt: normalizeUtcIso(t.lease_expires_at),
      startedAt: normalizeUtcIso(t.started_at),
      completedAt: normalizeUtcIso(t.completed_at),
      elapsedSeconds: Number.isFinite(startMs) ? Math.max(0, Math.round((endMs - startMs) / 1000)) : null,
      errorCode: t.error_code ? String(t.error_code) : null,
      errorMessage: t.error_message ? truncatePreview(String(t.error_message), 200) : null,
      contentItemId: t.content_item_id ? String(t.content_item_id) : null,
      projectId: t.project_id ? String(t.project_id) : null,
      usageMetrics: hasUm ? um : null,
      createdAt: normalizeUtcIso(t.created_at) || nowIso(),
      updatedAt: normalizeUtcIso(t.updated_at) || nowIso(),
    };
  });

  return {
    generatedAt: nowIso(),
    kpis: {
      totalAgents: agents.length,
      activeAgents,
      idleAgents,
      pausedAgents,
      disabledAgents,
      pendingTasks,
      runningTasks,
      completed24h,
      failed24h,
      apiRequests24h: totalApiRequests24h,
    },
    agents: agentSnapshots,
    recentTasks,
  };
}
