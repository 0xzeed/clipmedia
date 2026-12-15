import crypto from 'node:crypto';
import path from 'node:path';
import { db, newId, nowIso } from './db.ts';
import { getInfraStatus, getSessionSecret } from './config.ts';
import {
  deleteStoredObjectVerified,
  getTemporaryDownloadUrlWithMeta,
  isValidWorkspaceObjectKey,
  listStoredObjectsPaginated,
} from './storage.ts';
import {
  insertMediaAuditLogAuthoritative,
  refreshMediaAssetsFromSupabase,
  refreshSingleMediaAssetFromSupabase,
  upsertMediaAssetAuthoritative,
} from './sync.ts';

export const BLOCKING_MEDIA_JOB_STATUSES = [
  'Queued',
  'Scheduled',
  'Uploading',
  'Creating Container',
  'Processing',
  'Ready to Publish',
  'Publishing',
  'Retry Scheduled',
] as const;

export const BLOCKING_MEDIA_JOB_STATUS_SET = new Set<string>(BLOCKING_MEDIA_JOB_STATUSES);

export type MediaRetentionMode = 'indefinite' | '7d' | '14d' | '30d' | 'custom';

export interface MediaRetentionPolicy {
  mode: MediaRetentionMode;
  customDays: number | null;
  retentionHours: number;
  autoCleanupEnabled: boolean;
}

export interface ActiveMediaJobRef {
  jobId: string;
  postId: string;
  title: string;
  platform: 'youtube' | 'tiktok' | 'facebook' | 'instagram';
  accountName: string;
  status: string;
  processingStage: string | null;
  scheduledFor: string | null;
  nextRetryAt: string | null;
  externalContainerId: string | null;
  externalContainerStatus: string | null;
}

export interface MediaAuditEntry {
  id: string;
  mediaAssetId: string | null;
  actorId: string | null;
  actorType: 'super_admin' | 'muse_agent' | 'system';
  action: string;
  status: 'success' | 'blocked' | 'failed' | 'warning';
  summary: string;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface SafeDeleteMediaResult {
  ok: boolean;
  deleted: boolean;
  alreadyDeleted: boolean;
  blocked: boolean;
  partialFailure: boolean;
  pendingReconciliation?: boolean;
  verifiedInStorage?: boolean;
  verifiedInDatabase?: boolean;
  mediaAssetId: string;
  message: string;
  blockingJobs: ActiveMediaJobRef[];
}

export interface MediaLibraryQueryOptions {
  search?: string;
  source?: 'all' | 'muse_agent' | 'manual';
  agentId?: string;
  accountGroupId?: string;
  accountId?: string;
  platform?: string;
  publicationStatus?:
    | 'all'
    | 'unpublished'
    | 'scheduled'
    | 'processing'
    | 'published'
    | 'partial_failed'
    | 'failed';
  storageStatus?: 'active' | 'available' | 'missing_in_storage' | 'delete_failed' | 'deleted' | 'all';
  dateFrom?: string;
  dateTo?: string;
  sizeFilter?: 'all' | 'small' | 'medium' | 'large';
  sortBy?: 'created_desc' | 'created_asc' | 'size_desc' | 'size_asc' | 'title_asc';
  projectId?: string;
  batchId?: string;
  versionFilter?: 'all' | 'latest_only' | 'old_versions';
  reviewStatus?: 'all' | 'pending' | 'approved' | 'changes_requested';
  duplicatesOnly?: boolean;
  page?: number;
  pageSize?: number;
}

export interface MediaLibraryPlatformSummary {
  platform: 'youtube' | 'tiktok' | 'facebook' | 'instagram';
  accountId: string;
  accountName: string;
  latestJobId: string;
  latestStatus: string;
  publishedUrl: string | null;
  scheduledFor: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface MediaLibraryItemDTO {
  id: string;
  title: string;
  originalFilename: string;
  caption: string;
  hashtags: string;
  tags: string;
  mimeType: string;
  fileSizeBytes: number;
  sha256Hash: string;
  durationSeconds: number | null;
  width: number | null;
  height: number | null;
  aspectRatio: string | null;
  sourceType: 'manual' | 'muse_agent' | 'ai_agent' | 'remote_url';
  sourceLabel: string;
  agentId: string | null;
  agentName: string | null;
  storageProvider: string;
  objectKey: string;
  status: string;
  storageStatus: 'available' | 'pending_upload' | 'missing_in_storage' | 'delete_failed' | 'deleted';
  storageVerifiedAt: string | null;
  protectFromAutoDelete: boolean;
  retentionHours: number;
  expiresAt: string | null;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
  thumbnailUrl: string | null;
  hasThumbnail: boolean;
  publicationStatus:
    | 'unpublished'
    | 'scheduled'
    | 'processing'
    | 'published'
    | 'partial_failed'
    | 'failed';
  publicationStatusLabel: string;
  publishedPlatforms: Array<'youtube' | 'tiktok' | 'facebook' | 'instagram'>;
  failedPlatforms: Array<'youtube' | 'tiktok' | 'facebook' | 'instagram'>;
  activeJobCount: number;
  scheduledJobCount: number;
  nextScheduledAt: string | null;
  totalJobCount: number;
  publishedJobCount: number;
  canDelete: boolean;
  deleteBlockedReason: string | null;
  eligibleForCleanup: boolean;
  platformSummaries: MediaLibraryPlatformSummary[];
  // Phase 4 Smart Media Library fields
  projectId?: string | null;
  projectName?: string | null;
  batchId?: string | null;
  batchName?: string | null;
  contentItemId?: string | null;
  contentItemTitle?: string | null;
  reviewStatus?: 'pending' | 'approved' | 'changes_requested' | null;
  versionNumber?: number | null;
  versionCount?: number;
  isCurrentVersion?: boolean;
  isDuplicate?: boolean;
  duplicateGroupCount?: number;
  protectedReasons?: string[];
}

export interface MediaStorageStatsDTO {
  storageProvider: 'r2' | 'local_preview';
  r2Configured: boolean;
  totalBytes: number;
  totalActiveFiles: number;
  museBytes: number;
  museFiles: number;
  manualBytes: number;
  manualFiles: number;
  eligibleCleanupBytes: number;
  eligibleCleanupFiles: number;
  protectedActiveJobBytes: number;
  protectedActiveJobFiles: number;
  manuallyProtectedBytes: number;
  manuallyProtectedFiles: number;
  missingOrErrorFiles: number;
  retentionPolicy: MediaRetentionPolicy;
}

export interface StorageCleanupCandidate {
  id: string;
  title: string;
  originalFilename: string;
  sourceLabel: string;
  fileSizeBytes: number;
  createdAt: string;
  expiresAt: string | null;
  reason: string;
  publishedPlatforms: string[];
}

export interface StorageReconciliationReport {
  ranAt: string;
  storageProvider: 'r2' | 'local_preview';
  prefix: string;
  pagesScanned: number;
  truncated: boolean;
  totals: {
    dbActiveRecords: number;
    storageObjects: number;
    missingR2Objects: number;
    orphanedR2Objects: number;
    incompleteUploads: number;
    expiredPendingUploads: number;
    incorrectFileSizes: number;
    duplicateRecordGroups: number;
    deletedDbWithRemainingR2Objects: number;
    failedDeletions: number;
    missingThumbnails: number;
  };
  missingR2Objects: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    objectKey: string;
    fileSizeBytes: number;
    sourceType: string;
    createdAt: string;
    pendingSupabaseDelete?: boolean;
  }>;
  orphanedR2Objects: Array<{
    objectKey: string;
    sizeBytes: number;
    lastModified: string | null;
    isThumbnail: boolean;
  }>;
  incompleteUploads: Array<{
    mediaAssetId: string;
    originalFilename: string;
    objectKey: string;
    createdAt: string;
    objectExistsInStorage: boolean;
    storageSizeBytes: number | null;
  }>;
  expiredPendingUploads: Array<{
    mediaAssetId: string;
    originalFilename: string;
    objectKey: string;
    createdAt: string;
    ageHours: number;
  }>;
  incorrectFileSizes: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    dbSizeBytes: number;
    storageSizeBytes: number;
  }>;
  duplicateRecordGroups: Array<{
    sha256Hash: string;
    count: number;
    items: Array<{
      mediaAssetId: string;
      title: string;
      originalFilename: string;
      fileSizeBytes: number;
      createdAt: string;
    }>;
  }>;
  deletedDbWithRemainingR2Objects: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    objectKey: string;
    storageSizeBytes: number;
    deletedAt: string | null;
  }>;
  failedDeletions: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    objectKey: string;
    pendingSupabaseDelete: boolean;
    lastDeleteError: string | null;
    updatedAt: string;
  }>;
  missingThumbnails: Array<{
    mediaAssetId: string;
    title: string;
    originalFilename: string;
    thumbnailObjectKey: string;
  }>;
  appliedActions: string[];
  failedActions: string[];
}

type PlatformKey = 'youtube' | 'tiktok' | 'facebook' | 'instagram';

function isValidPlatform(val: string): val is PlatformKey {
  return val === 'youtube' || val === 'tiktok' || val === 'facebook' || val === 'instagram';
}

export function cleanDefaultTitle(filename: string): string {
  const base = path.basename(filename || 'video');
  const withoutExt = base.replace(/\.[^.]+$/, '');
  const cleaned = withoutExt.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || 'Video Tanpa Judul').slice(0, 180);
}

export function computeAspectRatioLabel(width: number | null, height: number | null): string | null {
  if (!width || !height || width <= 0 || height <= 0) return null;
  const r = width / height;
  if (Math.abs(r - 9 / 16) < 0.04) return '9:16';
  if (Math.abs(r - 16 / 9) < 0.04) return '16:9';
  if (Math.abs(r - 1) < 0.04) return '1:1';
  if (Math.abs(r - 4 / 5) < 0.04) return '4:5';
  if (Math.abs(r - 3 / 4) < 0.04) return '3:4';
  if (Math.abs(r - 4 / 3) < 0.04) return '4:3';
  return `${r.toFixed(2)}:1`;
}

export function createSignedLocalMediaQuery(
  kind: 'preview' | 'download' | 'thumbnail',
  mediaAssetId: string,
  ttlSeconds = 1800
): string {
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.min(86_400, ttlSeconds));
  const payload = `media:${kind}:${mediaAssetId}:${exp}`;
  const sig = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  return `?exp=${exp}&sig=${encodeURIComponent(sig)}`;
}

export function verifySignedLocalMediaQuery(
  kind: 'preview' | 'download' | 'thumbnail',
  mediaAssetId: string,
  expRaw: unknown,
  sigRaw: unknown
): boolean {
  const exp = Number(expRaw);
  const sig = typeof sigRaw === 'string' ? sigRaw : '';
  if (!Number.isFinite(exp) || !sig) return false;
  if (exp < Math.floor(Date.now() / 1000)) return false;
  const payload = `media:${kind}:${mediaAssetId}:${exp}`;
  const expected = crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

export function getWorkspaceRetentionPolicy(workspaceId: string): MediaRetentionPolicy {
  const row = db
    .prepare(
      `SELECT media_retention_mode, media_retention_days, default_retention_hours, auto_cleanup_enabled
       FROM app_settings
       WHERE workspace_id = ?`
    )
    .get(workspaceId) as
    | {
        media_retention_mode?: string | null;
        media_retention_days?: number | null;
        default_retention_hours?: number | null;
        auto_cleanup_enabled?: number | null;
      }
    | undefined;

  const rawMode = row?.media_retention_mode || 'indefinite';
  const mode: MediaRetentionMode =
    rawMode === '7d' || rawMode === '14d' || rawMode === '30d' || rawMode === 'custom'
      ? rawMode
      : 'indefinite';

  const customDays =
    mode === 'custom'
      ? Math.max(1, Math.min(3650, Number(row?.media_retention_days || 14) || 14))
      : row?.media_retention_days ?? null;

  let retentionHours = 0;
  if (mode === '7d') retentionHours = 7 * 24;
  else if (mode === '14d') retentionHours = 14 * 24;
  else if (mode === '30d') retentionHours = 30 * 24;
  else if (mode === 'custom') retentionHours = (customDays || 14) * 24;

  const autoCleanupEnabled = mode === 'indefinite' ? false : Boolean(row?.auto_cleanup_enabled);

  return {
    mode,
    customDays,
    retentionHours,
    autoCleanupEnabled,
  };
}

export function computeExpirationForRetention(
  policy: MediaRetentionPolicy,
  fromMs = Date.now()
): { retentionHours: number; expiresAt: string | null } {
  if (policy.mode === 'indefinite' || policy.retentionHours <= 0) {
    return { retentionHours: 0, expiresAt: null };
  }
  const safeFromMs = Number.isFinite(fromMs) ? fromMs : Date.now();
  return {
    retentionHours: policy.retentionHours,
    expiresAt: new Date(safeFromMs + policy.retentionHours * 3600 * 1000).toISOString(),
  };
}

export async function recordMediaAuditLog(params: {
  workspaceId: string;
  mediaAssetId?: string | null;
  actorId?: string | null;
  actorType?: 'super_admin' | 'muse_agent' | 'system';
  action: string;
  status?: 'success' | 'blocked' | 'failed' | 'warning';
  summary: string;
  details?: Record<string, unknown>;
}): Promise<MediaAuditEntry> {
  const id = newId();
  const createdAt = nowIso();
  const actorType = params.actorType || 'super_admin';
  const status = params.status || 'success';
  const details = params.details || {};
  const mediaAssetId = params.mediaAssetId ?? null;
  const actorId = params.actorId ?? null;

  try {
    db.prepare(
      `INSERT INTO media_audit_logs (
        id, workspace_id, media_asset_id, actor_id, actor_type, action, status, summary, details_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      params.workspaceId,
      mediaAssetId,
      actorId,
      actorType,
      params.action,
      status,
      params.summary,
      JSON.stringify(details),
      createdAt
    );
  } catch {
    // Best-effort local audit persistence
  }

  await insertMediaAuditLogAuthoritative({
    id,
    workspace_id: params.workspaceId,
    media_asset_id: mediaAssetId,
    actor_id: actorId,
    actor_type: actorType,
    action: params.action,
    status,
    summary: params.summary,
    details,
    created_at: createdAt,
  }).catch(() => undefined);

  return {
    id,
    mediaAssetId,
    actorId,
    actorType,
    action: params.action,
    status,
    summary: params.summary,
    details,
    createdAt,
  };
}

export function getActiveMediaJobReferences(
  workspaceId: string,
  mediaAssetId: string
): ActiveMediaJobRef[] {
  const placeholders = BLOCKING_MEDIA_JOB_STATUSES.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT j.id AS job_id, j.post_id, j.platform, j.status, j.processing_stage,
              j.scheduled_for, j.next_retry_at, j.external_container_id, j.external_container_status,
              p.title AS post_title, sa.display_name AS account_name
       FROM publish_jobs j
       LEFT JOIN posts p ON p.id = j.post_id
       LEFT JOIN social_accounts sa ON sa.id = j.social_account_id
       WHERE j.workspace_id = ?
         AND j.media_asset_id = ?
         AND (
           j.status IN (${placeholders})
           OR (
             j.platform = 'instagram'
             AND j.external_container_id IS NOT NULL
             AND COALESCE(j.external_container_status, '') NOT IN ('PUBLISHED', 'ERROR', 'EXPIRED')
             AND j.status NOT IN ('Published', 'Failed', 'Cancelled', 'Action Required')
           )
         )
       ORDER BY j.created_at DESC`
    )
    .all(workspaceId, mediaAssetId, ...BLOCKING_MEDIA_JOB_STATUSES) as Array<{
    job_id: string;
    post_id: string;
    platform: string;
    status: string;
    processing_stage: string | null;
    scheduled_for: string | null;
    next_retry_at: string | null;
    external_container_id: string | null;
    external_container_status: string | null;
    post_title: string | null;
    account_name: string | null;
  }>;

  return rows.map((r) => ({
    jobId: r.job_id,
    postId: r.post_id,
    title: r.post_title || 'Publikasi Video',
    platform: isValidPlatform(r.platform) ? r.platform : 'youtube',
    accountName: r.account_name || r.platform,
    status: r.status,
    processingStage: r.processing_stage,
    scheduledFor: r.scheduled_for,
    nextRetryAt: r.next_retry_at,
    externalContainerId: r.external_container_id,
    externalContainerStatus: r.external_container_status,
  }));
}

function parseMetadataObj(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function safeDeleteMediaAsset(params: {
  workspaceId: string;
  mediaAssetId: string;
  actorId?: string | null;
  actorType?: 'super_admin' | 'muse_agent' | 'system';
  reason?: string;
}): Promise<SafeDeleteMediaResult> {
  const { workspaceId, mediaAssetId, actorId = null, actorType = 'super_admin', reason = 'manual_delete' } = params;

  // Always consult authoritative Supabase state first when configured so serverless containers
  // never act on stale SQLite or miss active jobs created on another instance.
  if (getInfraStatus().supabaseConfigured) {
    const refresh = await refreshSingleMediaAssetFromSupabase(workspaceId, mediaAssetId);
    if (refresh.fetchError) {
      const localCheck = db
        .prepare(`SELECT id FROM media_assets WHERE id = ? AND workspace_id = ?`)
        .get(mediaAssetId, workspaceId);
      if (!localCheck) {
        return {
          ok: false,
          deleted: false,
          alreadyDeleted: false,
          blocked: false,
          partialFailure: true,
          pendingReconciliation: true,
          verifiedInStorage: false,
          verifiedInDatabase: false,
          mediaAssetId,
          message: `Gagal memeriksa status media di Supabase sebelum menghapus: ${refresh.fetchError}`,
          blockingJobs: [],
        };
      }
    }
  }

  const asset = db
    .prepare(
      `SELECT id, workspace_id, storage_provider, object_key, thumbnail_object_key,
              original_filename, title, status, storage_status, metadata_json, deleted_at
       FROM media_assets
       WHERE id = ? AND workspace_id = ?`
    )
    .get(mediaAssetId, workspaceId) as
    | {
        id: string;
        workspace_id: string;
        storage_provider: string;
        object_key: string;
        thumbnail_object_key: string | null;
        original_filename: string;
        title: string | null;
        status: string;
        storage_status: string | null;
        metadata_json: string | null;
        deleted_at: string | null;
      }
    | undefined;

  if (!asset) {
    return {
      ok: false,
      deleted: false,
      alreadyDeleted: false,
      blocked: false,
      partialFailure: false,
      mediaAssetId,
      message: 'Aset media tidak ditemukan di workspace ini.',
      blockingJobs: [],
    };
  }

  if (asset.deleted_at && asset.status === 'deleted' && asset.storage_status === 'deleted') {
    // Ensure lingering R2 object (if any) is cleaned up idempotently
    if (isValidWorkspaceObjectKey(workspaceId, asset.object_key)) {
      await deleteStoredObjectVerified({
        storageProvider: asset.storage_provider,
        objectKey: asset.object_key,
      }).catch(() => undefined);
    }
    return {
      ok: true,
      deleted: false,
      alreadyDeleted: true,
      blocked: false,
      partialFailure: false,
      pendingReconciliation: false,
      verifiedInStorage: true,
      verifiedInDatabase: true,
      mediaAssetId,
      message: 'Media ini sudah dihapus sebelumnya.',
      blockingJobs: [],
    };
  }

  if (!isValidWorkspaceObjectKey(workspaceId, asset.object_key)) {
    await recordMediaAuditLog({
      workspaceId,
      mediaAssetId,
      actorId,
      actorType,
      action: 'delete_blocked',
      status: 'blocked',
      summary: `Penghapusan "${asset.title || asset.original_filename}" ditolak karena object key tidak valid.`,
      details: { reason, objectKey: asset.object_key },
    });
    return {
      ok: false,
      deleted: false,
      alreadyDeleted: false,
      blocked: true,
      partialFailure: false,
      mediaAssetId,
      message: 'Object key media tidak berada dalam namespace workspace yang sah.',
      blockingJobs: [],
    };
  }

  // Block deletion if ANY active publishing job or Instagram container references this asset
  const blockingJobs = getActiveMediaJobReferences(workspaceId, mediaAssetId);
  if (blockingJobs.length > 0) {
    const summaryList = blockingJobs
      .slice(0, 3)
      .map((j) => `${j.accountName} (${j.status})`)
      .join(', ');
    const message = `Video "${asset.title || asset.original_filename}" tidak dapat dihapus karena masih dipakai oleh ${blockingJobs.length} tugas publikasi aktif: ${summaryList}${blockingJobs.length > 3 ? ', ...' : ''}.`;

    await recordMediaAuditLog({
      workspaceId,
      mediaAssetId,
      actorId,
      actorType,
      action: 'delete_blocked',
      status: 'blocked',
      summary: message,
      details: { reason, blockingJobCount: blockingJobs.length, blockingJobIds: blockingJobs.map((j) => j.jobId) },
    });

    return {
      ok: false,
      deleted: false,
      alreadyDeleted: false,
      blocked: true,
      partialFailure: false,
      mediaAssetId,
      message,
      blockingJobs,
    };
  }

  // Phase 4 protection guards: block deletion if referenced by pending approval, active revision, or active pipeline item
  const phase4BlockReasons: string[] = [];
  try {
    const pendingApproval = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM telegram_publishing_approvals
         WHERE workspace_id = ? AND media_asset_id = ? AND status IN ('pending', 'processing')`
      )
      .get(workspaceId, mediaAssetId) as { cnt: number } | undefined;
    if ((pendingApproval?.cnt || 0) > 0) {
      phase4BlockReasons.push('menunggu persetujuan publikasi Telegram');
    }
  } catch {
    // Table may not exist yet
  }
  try {
    const activeRevision = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM content_revisions
         WHERE workspace_id = ? AND source_media_asset_id = ? AND status IN ('requested', 'queued', 'in_progress')`
      )
      .get(workspaceId, mediaAssetId) as { cnt: number } | undefined;
    if ((activeRevision?.cnt || 0) > 0) {
      phase4BlockReasons.push('sedang dalam proses revisi AI Agent');
    }
  } catch {
    // Table may not exist yet
  }
  try {
    const activeContent = db
      .prepare(
        `SELECT title, pipeline_stage FROM content_items
         WHERE workspace_id = ? AND current_media_asset_id = ? AND archived_at IS NULL
           AND pipeline_stage IN ('in_review', 'revision_requested', 'approved', 'scheduled', 'publishing')
         LIMIT 1`
      )
      .get(workspaceId, mediaAssetId) as { title: string; pipeline_stage: string } | undefined;
    if (activeContent) {
      phase4BlockReasons.push(`menjadi versi aktif item konten "${activeContent.title}" (${activeContent.pipeline_stage})`);
    }
  } catch {
    // Table may not exist yet
  }

  if (phase4BlockReasons.length > 0) {
    const message = `Video "${asset.title || asset.original_filename}" dilindungi dan tidak dapat dihapus karena ${phase4BlockReasons.join('; ')}.`;
    await recordMediaAuditLog({
      workspaceId,
      mediaAssetId,
      actorId,
      actorType,
      action: 'delete_blocked',
      status: 'blocked',
      summary: message,
      details: { reason, phase4BlockReasons },
    });
    return {
      ok: false,
      deleted: false,
      alreadyDeleted: false,
      blocked: true,
      partialFailure: false,
      mediaAssetId,
      message,
      blockingJobs: [],
    };
  }

  const prevMeta = parseMetadataObj(asset.metadata_json);

  // Step 1: Verify deletion from Cloudflare R2 / local storage BEFORE marking database as deleted
  const deleteCheck = await deleteStoredObjectVerified({
    storageProvider: asset.storage_provider,
    objectKey: asset.object_key,
  });

  const ts = nowIso();

  if (!deleteCheck.deleted) {
    const r2ErrMsg =
      deleteCheck.error ||
      `Gagal memverifikasi penghapusan objek penyimpanan untuk "${asset.title || asset.original_filename}". Metadata database tetap dipertahankan agar dapat dicoba lagi.`;
    const failedMeta = {
      ...prevMeta,
      lastDeleteError: r2ErrMsg,
      lastDeleteAttemptAt: ts,
      pendingSupabaseDelete: false,
    };

    db.prepare(
      `UPDATE media_assets
       SET storage_status = 'delete_failed', metadata_json = ?, updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(JSON.stringify(failedMeta), ts, asset.id, workspaceId);

    let dbSyncNote = '';
    try {
      await upsertMediaAssetAuthoritative(asset.id);
    } catch (syncErr) {
      dbSyncNote = ` (Status delete_failed juga gagal disinkronkan ke Supabase: ${syncErr instanceof Error ? syncErr.message : 'kesalahan database'})`;
    }

    await recordMediaAuditLog({
      workspaceId,
      mediaAssetId: asset.id,
      actorId,
      actorType,
      action: 'delete_failed',
      status: 'failed',
      summary: `${r2ErrMsg}${dbSyncNote}`,
      details: { reason, objectKey: asset.object_key, storageProvider: asset.storage_provider },
    });

    return {
      ok: false,
      deleted: false,
      alreadyDeleted: false,
      blocked: false,
      partialFailure: true,
      pendingReconciliation: true,
      verifiedInStorage: false,
      verifiedInDatabase: false,
      mediaAssetId: asset.id,
      message: `${r2ErrMsg}${dbSyncNote}`,
      blockingJobs: [],
    };
  }

  // Best-effort thumbnail deletion
  if (asset.thumbnail_object_key && isValidWorkspaceObjectKey(workspaceId, asset.thumbnail_object_key)) {
    await deleteStoredObjectVerified({
      storageProvider: asset.storage_provider,
      objectKey: asset.thumbnail_object_key,
    }).catch(() => undefined);
  }

  // Step 2: Persist permanent soft-delete to Supabase and VERIFY persisted state before reporting success
  const prevStatus = asset.status || 'ready';
  const prevMetaJson = asset.metadata_json || '{}';
  const deletedMeta: Record<string, unknown> = {
    ...prevMeta,
    r2DeletedAt: ts,
    r2AlreadyMissing: deleteCheck.alreadyMissing,
  };
  delete deletedMeta.pendingSupabaseDelete;
  delete deletedMeta.lastDeleteError;

  db.prepare(
    `UPDATE media_assets
     SET status = 'deleted',
         storage_status = 'deleted',
         deleted_at = ?,
         metadata_json = ?,
         updated_at = ?
     WHERE id = ? AND workspace_id = ?`
  ).run(ts, JSON.stringify(deletedMeta), ts, asset.id, workspaceId);

  try {
    await upsertMediaAssetAuthoritative(asset.id, { verifyDeleted: true });
  } catch (persistErr) {
    // Recoverable partial failure: R2 object is verified deleted, but Supabase update/verification failed!
    // NEVER report success — mark recoverable delete_failed with pendingSupabaseDelete flag.
    const persistErrMsg =
      persistErr instanceof Error
        ? persistErr.message
        : 'Gagal menyimpan atau memverifikasi status penghapusan di Supabase.';
    const recoverableMeta = {
      ...parseMetadataObj(prevMetaJson),
      pendingSupabaseDelete: true,
      r2DeletedAt: ts,
      r2AlreadyMissing: deleteCheck.alreadyMissing,
      lastDeleteError: persistErrMsg,
      lastDeleteAttemptAt: ts,
    };
    const fallbackStatus = prevStatus === 'deleted' ? 'ready' : prevStatus;

    db.prepare(
      `UPDATE media_assets
       SET status = ?,
           storage_status = 'delete_failed',
           deleted_at = NULL,
           metadata_json = ?,
           updated_at = ?
       WHERE id = ? AND workspace_id = ?`
    ).run(fallbackStatus, JSON.stringify(recoverableMeta), ts, asset.id, workspaceId);

    const partialMsg = `File "${asset.title || asset.original_filename}" sudah terhapus di penyimpanan, tetapi pembaruan database Supabase gagal diverifikasi (${persistErrMsg}). Klik "Coba Hapus Ulang" atau jalankan Rekonsiliasi Penyimpanan untuk menuntaskannya.`;

    await recordMediaAuditLog({
      workspaceId,
      mediaAssetId: asset.id,
      actorId,
      actorType,
      action: 'delete_partial_failure',
      status: 'failed',
      summary: partialMsg,
      details: {
        reason,
        objectKey: asset.object_key,
        storageProvider: asset.storage_provider,
        r2Deleted: true,
        r2AlreadyMissing: deleteCheck.alreadyMissing,
        supabasePersisted: false,
        error: persistErrMsg,
      },
    });

    return {
      ok: false,
      deleted: false,
      alreadyDeleted: false,
      blocked: false,
      partialFailure: true,
      pendingReconciliation: true,
      verifiedInStorage: true,
      verifiedInDatabase: false,
      mediaAssetId: asset.id,
      message: partialMsg,
      blockingJobs: [],
    };
  }

  const okMsg = deleteCheck.alreadyMissing
    ? `File "${asset.title || asset.original_filename}" sudah tidak ada di penyimpanan; status penghapusan telah diverifikasi di Supabase dan riwayat publikasi tetap terjaga.`
    : `File "${asset.title || asset.original_filename}" berhasil dihapus permanen dari penyimpanan dan diverifikasi di Supabase; riwayat publikasi tetap terjaga.`;

  await recordMediaAuditLog({
    workspaceId,
    mediaAssetId: asset.id,
    actorId,
    actorType,
    action: 'media_deleted',
    status: 'success',
    summary: okMsg,
    details: {
      reason,
      objectKey: asset.object_key,
      storageProvider: asset.storage_provider,
      alreadyMissingInStorage: deleteCheck.alreadyMissing,
      verifiedInStorage: true,
      verifiedInDatabase: true,
    },
  });

  return {
    ok: true,
    deleted: true,
    alreadyDeleted: false,
    blocked: false,
    partialFailure: false,
    pendingReconciliation: false,
    verifiedInStorage: true,
    verifiedInDatabase: true,
    mediaAssetId: asset.id,
    message: okMsg,
    blockingJobs: [],
  };
}

function getPublicationStatusLabel(status: MediaLibraryItemDTO['publicationStatus']): string {
  switch (status) {
    case 'published':
      return 'Terpublikasi';
    case 'partial_failed':
      return 'Sebagian Gagal';
    case 'failed':
      return 'Gagal';
    case 'processing':
      return 'Diproses';
    case 'scheduled':
      return 'Terjadwal';
    default:
      return 'Belum Dipublikasikan';
  }
}

export async function getMediaLibraryData(params: {
  workspaceId: string;
  baseUrl: string;
  query: MediaLibraryQueryOptions;
}): Promise<{
  items: MediaLibraryItemDTO[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  stats: MediaStorageStatsDTO;
}> {
  const { workspaceId, baseUrl, query } = params;
  const infra = getInfraStatus();
  const retentionPolicy = getWorkspaceRetentionPolicy(workspaceId);
  const nowStr = nowIso();

  const assetRows = db
    .prepare(
      `SELECT ma.id, ma.workspace_id, ma.storage_provider, ma.object_key, ma.original_filename, ma.title, ma.caption,
              ma.hashtags, ma.tags, ma.thumbnail_object_key, ma.mime_type, ma.file_size_bytes, ma.sha256_hash,
              ma.duration_seconds, ma.width, ma.height, ma.source_type, ma.agent_id, ag.name AS agent_name,
              ma.retention_hours, ma.expires_at,
              ma.protect_from_auto_delete, ma.status, ma.storage_status, ma.storage_verified_at,
              ma.deleted_at, ma.created_at, ma.updated_at
       FROM media_assets ma
       LEFT JOIN ai_agents ag ON ag.id = ma.agent_id
       WHERE ma.workspace_id = ?
         AND ma.status != 'aborted'
       ORDER BY ma.created_at DESC`
    )
    .all(workspaceId) as Array<{
    id: string;
    workspace_id: string;
    storage_provider: string;
    object_key: string;
    original_filename: string;
    title: string | null;
    caption: string | null;
    hashtags: string | null;
    tags: string | null;
    thumbnail_object_key: string | null;
    mime_type: string;
    file_size_bytes: number;
    sha256_hash: string;
    duration_seconds: number | null;
    width: number | null;
    height: number | null;
    source_type: string;
    agent_id: string | null;
    agent_name: string | null;
    retention_hours: number;
    expires_at: string | null;
    protect_from_auto_delete: number | null;
    status: string;
    storage_status: string | null;
    storage_verified_at: string | null;
    deleted_at: string | null;
    created_at: string;
    updated_at: string;
  }>;

  const jobRows = db
    .prepare(
      `SELECT j.id, j.media_asset_id, j.social_account_id, j.platform, j.status,
              j.published_url, j.scheduled_for, j.error_message, j.external_container_id,
              j.external_container_status, j.updated_at, j.created_at,
              sa.display_name AS account_name
       FROM publish_jobs j
       LEFT JOIN social_accounts sa ON sa.id = j.social_account_id
       WHERE j.workspace_id = ?
       ORDER BY j.created_at DESC`
    )
    .all(workspaceId) as Array<{
    id: string;
    media_asset_id: string;
    social_account_id: string;
    platform: string;
    status: string;
    published_url: string | null;
    scheduled_for: string | null;
    error_message: string | null;
    external_container_id: string | null;
    external_container_status: string | null;
    updated_at: string;
    created_at: string;
    account_name: string | null;
  }>;

  const jobsByAsset = new Map<string, typeof jobRows>();
  for (const j of jobRows) {
    const list = jobsByAsset.get(j.media_asset_id) || [];
    list.push(j);
    jobsByAsset.set(j.media_asset_id, list);
  }

  // Phase 4 enrichment maps: content items, versions, pending approvals, active revisions, SHA-256 duplicates
  const duplicateHashCounts = new Map<string, number>();
  for (const row of assetRows) {
    const isDel = Boolean(row.deleted_at || row.status === 'deleted' || row.storage_status === 'deleted');
    const hash = (row.sha256_hash || '').trim();
    if (!isDel && hash) {
      duplicateHashCounts.set(hash, (duplicateHashCounts.get(hash) || 0) + 1);
    }
  }

  interface Phase4AssetLink {
    contentItemId: string;
    contentItemTitle: string;
    projectId: string | null;
    projectName: string | null;
    batchId: string | null;
    batchName: string | null;
    reviewStatus: 'pending' | 'approved' | 'changes_requested' | null;
    pipelineStage: string;
    versionNumber: number | null;
    versionCount: number;
    isCurrentVersion: boolean;
  }

  const phase4LinkByAsset = new Map<string, Phase4AssetLink>();
  const pendingApprovalAssetSet = new Set<string>();
  const activeRevisionAssetSet = new Set<string>();

  try {
    const versionCounts = new Map<string, number>();
    const mvRows = db
      .prepare(
        `SELECT mv.media_asset_id, mv.content_item_id, mv.version_number, mv.is_current,
                ci.title AS content_title, ci.project_id, ci.batch_id, ci.review_status, ci.pipeline_stage,
                ci.archived_at AS ci_archived_at,
                cp.name AS project_name, cb.name AS batch_name
         FROM media_versions mv
         JOIN content_items ci ON ci.id = mv.content_item_id
         LEFT JOIN content_projects cp ON cp.id = ci.project_id
         LEFT JOIN content_batches cb ON cb.id = ci.batch_id
         WHERE mv.workspace_id = ?
         ORDER BY mv.is_current DESC, mv.version_number DESC`
      )
      .all(workspaceId) as Array<{
      media_asset_id: string;
      content_item_id: string;
      version_number: number;
      is_current: number;
      content_title: string;
      project_id: string | null;
      batch_id: string | null;
      review_status: string | null;
      pipeline_stage: string;
      ci_archived_at: string | null;
      project_name: string | null;
      batch_name: string | null;
    }>;

    for (const r of mvRows) {
      versionCounts.set(r.content_item_id, (versionCounts.get(r.content_item_id) || 0) + 1);
    }
    for (const r of mvRows) {
      if (!phase4LinkByAsset.has(r.media_asset_id)) {
        phase4LinkByAsset.set(r.media_asset_id, {
          contentItemId: r.content_item_id,
          contentItemTitle: r.content_title,
          projectId: r.project_id,
          projectName: r.project_name,
          batchId: r.batch_id,
          batchName: r.batch_name,
          reviewStatus:
            r.review_status === 'approved' || r.review_status === 'changes_requested' || r.review_status === 'pending'
              ? r.review_status
              : null,
          pipelineStage: r.ci_archived_at ? 'archived' : r.pipeline_stage,
          versionNumber: Number(r.version_number || 1),
          versionCount: versionCounts.get(r.content_item_id) || 1,
          isCurrentVersion: Boolean(r.is_current),
        });
      }
    }

    // Fallback for content_items referencing current_media_asset_id without media_versions row
    const ciRows = db
      .prepare(
        `SELECT ci.id, ci.title, ci.current_media_asset_id, ci.current_version_number,
                ci.project_id, ci.batch_id, ci.review_status, ci.pipeline_stage, ci.archived_at,
                cp.name AS project_name, cb.name AS batch_name
         FROM content_items ci
         LEFT JOIN content_projects cp ON cp.id = ci.project_id
         LEFT JOIN content_batches cb ON cb.id = ci.batch_id
         WHERE ci.workspace_id = ? AND ci.current_media_asset_id IS NOT NULL`
      )
      .all(workspaceId) as Array<{
      id: string;
      title: string;
      current_media_asset_id: string;
      current_version_number: number;
      project_id: string | null;
      batch_id: string | null;
      review_status: string | null;
      pipeline_stage: string;
      archived_at: string | null;
      project_name: string | null;
      batch_name: string | null;
    }>;
    for (const ci of ciRows) {
      if (!phase4LinkByAsset.has(ci.current_media_asset_id)) {
        phase4LinkByAsset.set(ci.current_media_asset_id, {
          contentItemId: ci.id,
          contentItemTitle: ci.title,
          projectId: ci.project_id,
          projectName: ci.project_name,
          batchId: ci.batch_id,
          batchName: ci.batch_name,
          reviewStatus:
            ci.review_status === 'approved' || ci.review_status === 'changes_requested' || ci.review_status === 'pending'
              ? ci.review_status
              : null,
          pipelineStage: ci.archived_at ? 'archived' : ci.pipeline_stage,
          versionNumber: Number(ci.current_version_number || 1),
          versionCount: versionCounts.get(ci.id) || 1,
          isCurrentVersion: true,
        });
      }
    }
  } catch {
    // Phase 4 tables may not be hydrated yet
  }

  try {
    const appRows = db
      .prepare(
        `SELECT DISTINCT media_asset_id FROM telegram_publishing_approvals
         WHERE workspace_id = ? AND status IN ('pending', 'processing')`
      )
      .all(workspaceId) as Array<{ media_asset_id: string }>;
    for (const r of appRows) pendingApprovalAssetSet.add(r.media_asset_id);
  } catch {
    // ignore
  }

  try {
    const revRows = db
      .prepare(
        `SELECT DISTINCT source_media_asset_id FROM content_revisions
         WHERE workspace_id = ? AND source_media_asset_id IS NOT NULL AND status IN ('requested', 'queued', 'in_progress')`
      )
      .all(workspaceId) as Array<{ source_media_asset_id: string }>;
    for (const r of revRows) activeRevisionAssetSet.add(r.source_media_asset_id);
  } catch {
    // ignore
  }

  let totalBytes = 0;
  let totalActiveFiles = 0;
  let museBytes = 0;
  let museFiles = 0;
  let manualBytes = 0;
  let manualFiles = 0;
  let eligibleCleanupBytes = 0;
  let eligibleCleanupFiles = 0;
  let protectedActiveJobBytes = 0;
  let protectedActiveJobFiles = 0;
  let manuallyProtectedBytes = 0;
  let manuallyProtectedFiles = 0;
  let missingOrErrorFiles = 0;

  const allItems: MediaLibraryItemDTO[] = [];

  for (const row of assetRows) {
    const jobs = jobsByAsset.get(row.id) || [];
    const storageStatus: MediaLibraryItemDTO['storageStatus'] =
      row.deleted_at || row.status === 'deleted' || row.storage_status === 'deleted'
        ? 'deleted'
        : row.storage_status === 'missing_in_storage'
          ? 'missing_in_storage'
          : row.storage_status === 'delete_failed'
            ? 'delete_failed'
            : row.status === 'pending_upload' || row.storage_status === 'pending_upload'
              ? 'pending_upload'
              : 'available';

    const isActiveInStorage = !row.deleted_at && storageStatus !== 'deleted' && storageStatus !== 'pending_upload';
    const isMuse =
      row.source_type === 'muse_agent' ||
      row.source_type === 'ai_agent' ||
      row.source_type === 'remote_url' ||
      Boolean(row.agent_id);
    const sourceType: MediaLibraryItemDTO['sourceType'] =
      row.source_type === 'ai_agent'
        ? 'ai_agent'
        : row.source_type === 'muse_agent'
          ? 'muse_agent'
          : row.source_type === 'remote_url'
            ? 'remote_url'
            : 'manual';
    const sourceLabel = row.agent_name
      ? row.agent_name
      : isMuse
        ? 'Muse AI (Legacy)'
        : 'Manual Upload';

    // Aggregate per-account latest status (jobs are ordered created_at DESC)
    const latestByAccount = new Map<string, MediaLibraryPlatformSummary>();
    const publishedPlatformSet = new Set<PlatformKey>();
    const failedPlatformSet = new Set<PlatformKey>();
    let activeJobCount = 0;
    let scheduledJobCount = 0;
    let publishedJobCount = 0;
    let failedJobCount = 0;
    let processingJobCount = 0;
    let nextScheduledAt: string | null = null;

    for (const j of jobs) {
      const plat: PlatformKey = isValidPlatform(j.platform) ? j.platform : 'youtube';
      const isIgActiveContainer =
        j.platform === 'instagram' &&
        Boolean(j.external_container_id) &&
        !['PUBLISHED', 'ERROR', 'EXPIRED'].includes(j.external_container_status || '') &&
        !['Published', 'Failed', 'Cancelled', 'Action Required'].includes(j.status);

      const isBlocking = BLOCKING_MEDIA_JOB_STATUS_SET.has(j.status) || isIgActiveContainer;
      if (isBlocking) activeJobCount += 1;
      if (j.status === 'Scheduled') {
        scheduledJobCount += 1;
        if (j.scheduled_for && (!nextScheduledAt || j.scheduled_for < nextScheduledAt)) {
          nextScheduledAt = j.scheduled_for;
        }
      }
      if (
        j.status === 'Queued' ||
        j.status === 'Uploading' ||
        j.status === 'Creating Container' ||
        j.status === 'Processing' ||
        j.status === 'Ready to Publish' ||
        j.status === 'Publishing' ||
        j.status === 'Retry Scheduled' ||
        isIgActiveContainer
      ) {
        processingJobCount += 1;
      }
      if (j.status === 'Published') {
        publishedJobCount += 1;
        publishedPlatformSet.add(plat);
      }
      if (j.status === 'Failed' || j.status === 'Action Required') {
        failedJobCount += 1;
      }

      if (!latestByAccount.has(j.social_account_id)) {
        latestByAccount.set(j.social_account_id, {
          platform: plat,
          accountId: j.social_account_id,
          accountName: j.account_name || plat,
          latestJobId: j.id,
          latestStatus: j.status,
          publishedUrl: j.published_url,
          scheduledFor: j.scheduled_for,
          errorMessage: j.error_message,
          updatedAt: j.updated_at,
        });
      }
    }

    for (const summary of latestByAccount.values()) {
      if (
        (summary.latestStatus === 'Failed' || summary.latestStatus === 'Action Required') &&
        !publishedPlatformSet.has(summary.platform)
      ) {
        failedPlatformSet.add(summary.platform);
      }
    }

    let publicationStatus: MediaLibraryItemDTO['publicationStatus'] = 'unpublished';
    if (processingJobCount > 0) {
      publicationStatus = 'processing';
    } else if (scheduledJobCount > 0) {
      publicationStatus = 'scheduled';
    } else if (publishedJobCount > 0 && failedPlatformSet.size > 0) {
      publicationStatus = 'partial_failed';
    } else if (publishedJobCount > 0) {
      publicationStatus = 'published';
    } else if (failedJobCount > 0) {
      publicationStatus = 'failed';
    }

    const phase4Link = phase4LinkByAsset.get(row.id) || null;
    const protectedReasons: string[] = [];
    if (activeJobCount > 0) {
      protectedReasons.push(`Dipakai ${activeJobCount} tugas publikasi aktif/terjadwal`);
    }
    if (pendingApprovalAssetSet.has(row.id)) {
      protectedReasons.push('Menunggu persetujuan publikasi Telegram');
    }
    if (activeRevisionAssetSet.has(row.id)) {
      protectedReasons.push('Dalam proses revisi AI Agent');
    }
    if (
      phase4Link &&
      phase4Link.isCurrentVersion &&
      ['in_review', 'revision_requested', 'approved', 'scheduled', 'publishing'].includes(phase4Link.pipelineStage)
    ) {
      protectedReasons.push(`Versi aktif konten "${phase4Link.contentItemTitle}"`);
    }

    const dupCount = (row.sha256_hash || '').trim() ? duplicateHashCounts.get(row.sha256_hash.trim()) || 1 : 1;
    const isDuplicate = dupCount > 1;

    const protectFromAutoDelete = Boolean(row.protect_from_auto_delete);
    const canDelete = storageStatus !== 'deleted' && protectedReasons.length === 0;
    const deleteBlockedReason =
      storageStatus === 'deleted'
        ? 'File sudah dihapus dari penyimpanan.'
        : protectedReasons.length > 0
          ? protectedReasons.join(' • ')
          : null;

    const isExpiredByRetention = Boolean(row.expires_at && row.expires_at <= nowStr);
    const allPublishedNoFailures =
      publishedJobCount > 0 && activeJobCount === 0 && failedPlatformSet.size === 0;
    const eligibleForCleanup =
      isActiveInStorage &&
      storageStatus === 'available' &&
      !protectFromAutoDelete &&
      protectedReasons.length === 0 &&
      (isExpiredByRetention || allPublishedNoFailures);

    if (isActiveInStorage) {
      const sz = Number(row.file_size_bytes || 0);
      totalBytes += sz;
      totalActiveFiles += 1;
      if (isMuse) {
        museBytes += sz;
        museFiles += 1;
      } else {
        manualBytes += sz;
        manualFiles += 1;
      }
      if (activeJobCount > 0) {
        protectedActiveJobBytes += sz;
        protectedActiveJobFiles += 1;
      }
      if (protectFromAutoDelete) {
        manuallyProtectedBytes += sz;
        manuallyProtectedFiles += 1;
      }
      if (eligibleForCleanup) {
        eligibleCleanupBytes += sz;
        eligibleCleanupFiles += 1;
      }
      if (storageStatus === 'missing_in_storage' || storageStatus === 'delete_failed') {
        missingOrErrorFiles += 1;
      }
    }

    let thumbnailUrl: string | null = null;
    if (row.thumbnail_object_key && !row.deleted_at) {
      const q = createSignedLocalMediaQuery('thumbnail', row.id, 1800);
      thumbnailUrl = `${baseUrl}/api/media/thumbnail/${encodeURIComponent(row.id)}${q}`;
    }

    allItems.push({
      id: row.id,
      title: (row.title || '').trim() || cleanDefaultTitle(row.original_filename),
      originalFilename: row.original_filename,
      caption: row.caption || '',
      hashtags: row.hashtags || '',
      tags: row.tags || '',
      mimeType: row.mime_type || 'video/mp4',
      fileSizeBytes: Number(row.file_size_bytes || 0),
      sha256Hash: row.sha256_hash || '',
      durationSeconds: row.duration_seconds !== null ? Number(row.duration_seconds) : null,
      width: row.width !== null ? Number(row.width) : null,
      height: row.height !== null ? Number(row.height) : null,
      aspectRatio: computeAspectRatioLabel(
        row.width !== null ? Number(row.width) : null,
        row.height !== null ? Number(row.height) : null
      ),
      sourceType,
      sourceLabel,
      agentId: row.agent_id ?? null,
      agentName: row.agent_name ?? null,
      storageProvider: row.storage_provider || (infra.r2Configured ? 'r2' : 'local_preview'),
      objectKey: row.object_key,
      status: row.status,
      storageStatus,
      storageVerifiedAt: row.storage_verified_at,
      protectFromAutoDelete,
      retentionHours: Number(row.retention_hours || 0),
      expiresAt: row.expires_at,
      deletedAt: row.deleted_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      thumbnailUrl,
      hasThumbnail: Boolean(row.thumbnail_object_key && !row.deleted_at),
      publicationStatus,
      publicationStatusLabel: getPublicationStatusLabel(publicationStatus),
      publishedPlatforms: Array.from(publishedPlatformSet),
      failedPlatforms: Array.from(failedPlatformSet),
      activeJobCount,
      scheduledJobCount,
      nextScheduledAt,
      totalJobCount: jobs.length,
      publishedJobCount,
      canDelete,
      deleteBlockedReason,
      eligibleForCleanup,
      platformSummaries: Array.from(latestByAccount.values()),
      projectId: phase4Link?.projectId ?? null,
      projectName: phase4Link?.projectName ?? null,
      batchId: phase4Link?.batchId ?? null,
      batchName: phase4Link?.batchName ?? null,
      contentItemId: phase4Link?.contentItemId ?? null,
      contentItemTitle: phase4Link?.contentItemTitle ?? null,
      reviewStatus: phase4Link?.reviewStatus ?? null,
      versionNumber: phase4Link?.versionNumber ?? null,
      versionCount: phase4Link?.versionCount ?? 0,
      isCurrentVersion: phase4Link ? phase4Link.isCurrentVersion : true,
      isDuplicate,
      duplicateGroupCount: dupCount,
      protectedReasons,
    });
  }

  // Apply query filters
  let filtered = allItems;

  const storageFilter = query.storageStatus || 'active';
  if (storageFilter === 'active') {
    filtered = filtered.filter((i) => i.storageStatus !== 'deleted' && i.storageStatus !== 'pending_upload');
  } else if (storageFilter !== 'all') {
    filtered = filtered.filter((i) => i.storageStatus === storageFilter);
  }

  if (query.source === 'muse_agent') {
    filtered = filtered.filter(
      (i) => i.sourceType === 'muse_agent' || i.sourceType === 'ai_agent' || i.sourceType === 'remote_url' || Boolean(i.agentId)
    );
  } else if (query.source === 'manual') {
    filtered = filtered.filter((i) => i.sourceType === 'manual' && !i.agentId);
  }

  if (query.agentId && query.agentId !== 'all') {
    if (query.agentId === 'manual') {
      filtered = filtered.filter((i) => i.sourceType === 'manual' && !i.agentId);
    } else if (query.agentId === 'legacy_muse') {
      filtered = filtered.filter(
        (i) => !i.agentId && (i.sourceType === 'muse_agent' || i.sourceType === 'remote_url' || i.sourceType === 'ai_agent')
      );
    } else {
      filtered = filtered.filter((i) => i.agentId === query.agentId);
    }
  }

  if (query.accountGroupId && query.accountGroupId !== 'all') {
    const memberRows = db
      .prepare(`SELECT social_account_id FROM account_group_members WHERE group_id = ?`)
      .all(query.accountGroupId) as Array<{ social_account_id: string }>;
    const memberSet = new Set(memberRows.map((m) => m.social_account_id));
    filtered = filtered.filter((i) => i.platformSummaries.some((s) => memberSet.has(s.accountId)));
  }

  if (query.accountId && query.accountId !== 'all') {
    filtered = filtered.filter((i) => i.platformSummaries.some((s) => s.accountId === query.accountId));
  }

  if (query.platform && query.platform !== 'all') {
    filtered = filtered.filter((i) => i.platformSummaries.some((s) => s.platform === query.platform));
  }

  if (query.publicationStatus && query.publicationStatus !== 'all') {
    filtered = filtered.filter((i) => i.publicationStatus === query.publicationStatus);
  }

  if (query.search && query.search.trim()) {
    const qLower = query.search.trim().toLowerCase();
    filtered = filtered.filter(
      (i) =>
        i.title.toLowerCase().includes(qLower) ||
        i.originalFilename.toLowerCase().includes(qLower) ||
        i.caption.toLowerCase().includes(qLower) ||
        i.hashtags.toLowerCase().includes(qLower) ||
        i.tags.toLowerCase().includes(qLower)
    );
  }

  if (query.dateFrom) {
    const fromMs = new Date(query.dateFrom).getTime();
    if (Number.isFinite(fromMs)) {
      filtered = filtered.filter((i) => new Date(i.createdAt).getTime() >= fromMs);
    }
  }
  if (query.dateTo) {
    const toDate = new Date(query.dateTo);
    if (Number.isFinite(toDate.getTime())) {
      // If YYYY-MM-DD, include the entire day
      const toMs = query.dateTo.length <= 10 ? toDate.getTime() + 86_400_000 - 1 : toDate.getTime();
      filtered = filtered.filter((i) => new Date(i.createdAt).getTime() <= toMs);
    }
  }

  if (query.sizeFilter === 'small') {
    filtered = filtered.filter((i) => i.fileSizeBytes < 25 * 1024 * 1024);
  } else if (query.sizeFilter === 'medium') {
    filtered = filtered.filter(
      (i) => i.fileSizeBytes >= 25 * 1024 * 1024 && i.fileSizeBytes <= 100 * 1024 * 1024
    );
  } else if (query.sizeFilter === 'large') {
    filtered = filtered.filter((i) => i.fileSizeBytes > 100 * 1024 * 1024);
  }

  // Phase 4 Smart Media Library filters
  if (query.projectId && query.projectId !== 'all') {
    if (query.projectId === 'unassigned') {
      filtered = filtered.filter((i) => !i.projectId);
    } else {
      filtered = filtered.filter((i) => i.projectId === query.projectId);
    }
  }
  if (query.batchId && query.batchId !== 'all') {
    if (query.batchId === 'unassigned') {
      filtered = filtered.filter((i) => !i.batchId);
    } else {
      filtered = filtered.filter((i) => i.batchId === query.batchId);
    }
  }
  if (query.versionFilter === 'latest_only') {
    filtered = filtered.filter((i) => i.isCurrentVersion !== false);
  } else if (query.versionFilter === 'old_versions') {
    filtered = filtered.filter((i) => Boolean(i.contentItemId) && i.isCurrentVersion === false);
  }
  if (query.reviewStatus && query.reviewStatus !== 'all') {
    filtered = filtered.filter((i) => i.reviewStatus === query.reviewStatus);
  }
  if (query.duplicatesOnly) {
    filtered = filtered.filter((i) => Boolean(i.isDuplicate));
  }

  // Sort
  const sortBy = query.sortBy || 'created_desc';
  filtered = [...filtered].sort((a, b) => {
    switch (sortBy) {
      case 'created_asc':
        return a.createdAt.localeCompare(b.createdAt);
      case 'size_desc':
        return b.fileSizeBytes - a.fileSizeBytes;
      case 'size_asc':
        return a.fileSizeBytes - b.fileSizeBytes;
      case 'title_asc':
        return a.title.localeCompare(b.title, 'id');
      default:
        return b.createdAt.localeCompare(a.createdAt);
    }
  });

  const pageSize = Math.max(1, Math.min(500, Number(query.pageSize || 24) || 24));
  const totalItems = filtered.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const page = Math.max(1, Math.min(totalPages, Number(query.page || 1) || 1));
  const startIdx = (page - 1) * pageSize;
  const pagedItems = filtered.slice(startIdx, startIdx + pageSize);

  return {
    items: pagedItems,
    pagination: {
      page,
      pageSize,
      totalItems,
      totalPages,
    },
    stats: {
      storageProvider: infra.r2Configured ? 'r2' : 'local_preview',
      r2Configured: infra.r2Configured,
      totalBytes,
      totalActiveFiles,
      museBytes,
      museFiles,
      manualBytes,
      manualFiles,
      eligibleCleanupBytes,
      eligibleCleanupFiles,
      protectedActiveJobBytes,
      protectedActiveJobFiles,
      manuallyProtectedBytes,
      manuallyProtectedFiles,
      missingOrErrorFiles,
      retentionPolicy,
    },
  };
}

export async function previewManualStorageCleanup(
  workspaceId: string,
  baseUrl: string
): Promise<{
  candidates: StorageCleanupCandidate[];
  totalCount: number;
  totalBytes: number;
  protectedCount: number;
}> {
  const lib = await getMediaLibraryData({
    workspaceId,
    baseUrl,
    query: { storageStatus: 'active', page: 1, pageSize: 500 },
  });

  const nowStr = nowIso();
  const candidates: StorageCleanupCandidate[] = [];
  let totalBytes = 0;
  let protectedCount = 0;

  for (const item of lib.items) {
    if (item.eligibleForCleanup) {
      const expired = Boolean(item.expiresAt && item.expiresAt <= nowStr);
      const reason = expired
        ? 'Masa retensi berakhir dan tidak ada tugas aktif'
        : 'Sudah dipublikasikan tanpa kegagalan & tanpa tugas aktif';
      candidates.push({
        id: item.id,
        title: item.title,
        originalFilename: item.originalFilename,
        sourceLabel: item.sourceLabel,
        fileSizeBytes: item.fileSizeBytes,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        reason,
        publishedPlatforms: item.publishedPlatforms,
      });
      totalBytes += item.fileSizeBytes;
    } else if (item.protectFromAutoDelete || item.activeJobCount > 0) {
      protectedCount += 1;
    }
  }

  return {
    candidates,
    totalCount: candidates.length,
    totalBytes,
    protectedCount,
  };
}

export async function reconcileWorkspaceStorage(params: {
  workspaceId: string;
  actorId: string;
  actions?: {
    fixIncorrectSizes?: boolean;
    markMissingInStorage?: boolean;
    markExpiredPendingAborted?: boolean;
    completeVerifiedPending?: boolean;
    importOrphanedVideos?: boolean;
    cleanDeletedDbRemainingR2?: boolean;
    retryFailedDeletions?: boolean;
    clearMissingThumbnails?: boolean;
  };
}): Promise<StorageReconciliationReport> {
  const { workspaceId, actorId, actions = {} } = params;
  const ranAt = nowIso();

  // Pull authoritative Supabase state BEFORE reconciling so stale SQLite never resurrects deleted rows
  if (getInfraStatus().supabaseConfigured) {
    await refreshMediaAssetsFromSupabase(workspaceId);
  }

  const listing = await listStoredObjectsPaginated({ workspaceId, maxObjects: 5000 });
  const storageMap = new Map(listing.objects.map((o) => [o.key, o]));

  const dbRows = db
    .prepare(
      `SELECT id, storage_provider, object_key, thumbnail_object_key, original_filename, title, file_size_bytes,
              sha256_hash, source_type, status, storage_status, metadata_json, deleted_at, created_at, updated_at
       FROM media_assets
       WHERE workspace_id = ?`
    )
    .all(workspaceId) as Array<{
    id: string;
    storage_provider: string;
    object_key: string;
    thumbnail_object_key: string | null;
    original_filename: string;
    title: string | null;
    file_size_bytes: number;
    sha256_hash: string;
    source_type: string;
    status: string;
    storage_status: string | null;
    metadata_json: string | null;
    deleted_at: string | null;
    created_at: string;
    updated_at: string;
  }>;

  const knownObjectKeys = new Set<string>();
  for (const r of dbRows) {
    if (r.object_key) knownObjectKeys.add(r.object_key);
    if (r.thumbnail_object_key) knownObjectKeys.add(r.thumbnail_object_key);
  }

  const activeDbRows = dbRows.filter((r) => !r.deleted_at && r.status !== 'deleted' && r.status !== 'aborted');
  const deletedDbRows = dbRows.filter((r) => Boolean(r.deleted_at) || r.status === 'deleted');

  const missingR2Objects: StorageReconciliationReport['missingR2Objects'] = [];
  const incompleteUploads: StorageReconciliationReport['incompleteUploads'] = [];
  const expiredPendingUploads: StorageReconciliationReport['expiredPendingUploads'] = [];
  const incorrectFileSizes: StorageReconciliationReport['incorrectFileSizes'] = [];
  const deletedDbWithRemainingR2Objects: StorageReconciliationReport['deletedDbWithRemainingR2Objects'] = [];
  const failedDeletions: StorageReconciliationReport['failedDeletions'] = [];
  const missingThumbnails: StorageReconciliationReport['missingThumbnails'] = [];
  const appliedActions: string[] = [];
  const failedActions: string[] = [];

  const nowMs = Date.now();
  const expiredPendingCutoffHours = 24;

  // 1. Inspect deleted DB rows whose R2 objects still remain in storage (never auto-deleted on dry scan!)
  for (const r of deletedDbRows) {
    const stored = storageMap.get(r.object_key);
    if (!stored) continue;
    deletedDbWithRemainingR2Objects.push({
      mediaAssetId: r.id,
      title: r.title || cleanDefaultTitle(r.original_filename),
      originalFilename: r.original_filename,
      objectKey: r.object_key,
      storageSizeBytes: stored.sizeBytes,
      deletedAt: r.deleted_at,
    });
    if (actions.cleanDeletedDbRemainingR2 && isValidWorkspaceObjectKey(workspaceId, r.object_key)) {
      const del = await deleteStoredObjectVerified({
        storageProvider: r.storage_provider || listing.storageProvider,
        objectKey: r.object_key,
      });
      if (del.deleted) {
        storageMap.delete(r.object_key);
        appliedActions.push(`Membersihkan objek R2 sisa dari media yang sudah dihapus: ${r.original_filename}`);
      } else {
        failedActions.push(`Gagal menghapus sisa objek R2 ${r.original_filename}: ${del.error || 'verifikasi gagal'}`);
      }
    }
  }

  // 2. Inspect active DB rows (pending uploads, failed deletions, missing objects, missing thumbnails, size drift)
  for (const r of activeDbRows) {
    const stored = storageMap.get(r.object_key);
    const meta = parseMetadataObj(r.metadata_json);
    const pendingSupabaseDelete = Boolean(meta.pendingSupabaseDelete);

    if (r.storage_status === 'delete_failed' || pendingSupabaseDelete) {
      failedDeletions.push({
        mediaAssetId: r.id,
        title: r.title || cleanDefaultTitle(r.original_filename),
        originalFilename: r.original_filename,
        objectKey: r.object_key,
        pendingSupabaseDelete,
        lastDeleteError: typeof meta.lastDeleteError === 'string' ? meta.lastDeleteError : null,
        updatedAt: r.updated_at,
      });

      if (actions.retryFailedDeletions) {
        const retryRes = await safeDeleteMediaAsset({
          workspaceId,
          mediaAssetId: r.id,
          actorId,
          actorType: 'super_admin',
          reason: 'reconciliation_retry_delete',
        });
        if (retryRes.deleted || retryRes.alreadyDeleted) {
          appliedActions.push(`Menuntaskan penghapusan tertunda: ${r.original_filename}`);
          continue;
        } else {
          failedActions.push(`Gagal menuntaskan penghapusan ${r.original_filename}: ${retryRes.message}`);
        }
      }
    }

    if (r.status === 'pending_upload') {
      const ageHours = Math.max(0, Number(((nowMs - new Date(r.created_at).getTime()) / 3_600_000).toFixed(1)));
      incompleteUploads.push({
        mediaAssetId: r.id,
        originalFilename: r.original_filename,
        objectKey: r.object_key,
        createdAt: r.created_at,
        objectExistsInStorage: Boolean(stored),
        storageSizeBytes: stored ? stored.sizeBytes : null,
      });

      if (stored && actions.completeVerifiedPending) {
        db.prepare(
          `UPDATE media_assets
           SET status = 'ready', storage_status = 'available', storage_verified_at = ?,
               file_size_bytes = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`
        ).run(ranAt, stored.sizeBytes, ranAt, r.id, workspaceId);
        try {
          await upsertMediaAssetAuthoritative(r.id);
          appliedActions.push(`Menyelesaikan unggahan tertunda yang sudah ada di penyimpanan: ${r.original_filename}`);
        } catch (err) {
          failedActions.push(
            `Gagal menyinkronkan penyelesaian pending ${r.original_filename} ke Supabase: ${err instanceof Error ? err.message : 'kesalahan database'}`
          );
        }
      } else if (!stored && ageHours >= expiredPendingCutoffHours) {
        expiredPendingUploads.push({
          mediaAssetId: r.id,
          originalFilename: r.original_filename,
          objectKey: r.object_key,
          createdAt: r.created_at,
          ageHours,
        });
        if (actions.markExpiredPendingAborted) {
          db.prepare(
            `UPDATE media_assets
             SET status = 'aborted', storage_status = 'deleted', deleted_at = ?, updated_at = ?
             WHERE id = ? AND workspace_id = ?`
          ).run(ranAt, ranAt, r.id, workspaceId);
          try {
            await upsertMediaAssetAuthoritative(r.id, { verifyDeleted: true });
            appliedActions.push(`Menandai unggahan tertunda kedaluwarsa sebagai dibatalkan: ${r.original_filename}`);
          } catch (err) {
            failedActions.push(
              `Gagal menyimpan status aborted ${r.original_filename} ke Supabase: ${err instanceof Error ? err.message : 'kesalahan database'}`
            );
          }
        }
      }
      continue;
    }

    // Check missing thumbnail on active rows
    if (r.thumbnail_object_key && !storageMap.has(r.thumbnail_object_key)) {
      missingThumbnails.push({
        mediaAssetId: r.id,
        title: r.title || cleanDefaultTitle(r.original_filename),
        originalFilename: r.original_filename,
        thumbnailObjectKey: r.thumbnail_object_key,
      });
      if (actions.clearMissingThumbnails) {
        db.prepare(
          `UPDATE media_assets SET thumbnail_object_key = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?`
        ).run(ranAt, r.id, workspaceId);
        try {
          await upsertMediaAssetAuthoritative(r.id);
          appliedActions.push(`Membersihkan referensi thumbnail hilang: ${r.original_filename}`);
        } catch (err) {
          failedActions.push(
            `Gagal membersihkan referensi thumbnail ${r.original_filename} di Supabase: ${err instanceof Error ? err.message : 'kesalahan database'}`
          );
        }
      }
    }

    if (!stored) {
      missingR2Objects.push({
        mediaAssetId: r.id,
        title: r.title || cleanDefaultTitle(r.original_filename),
        originalFilename: r.original_filename,
        objectKey: r.object_key,
        fileSizeBytes: Number(r.file_size_bytes || 0),
        sourceType: r.source_type,
        createdAt: r.created_at,
        pendingSupabaseDelete,
      });
      if (actions.markMissingInStorage) {
        if (pendingSupabaseDelete) {
          const fin = await safeDeleteMediaAsset({
            workspaceId,
            mediaAssetId: r.id,
            actorId,
            actorType: 'super_admin',
            reason: 'reconciliation_finalize_deleted',
          });
          if (fin.deleted || fin.alreadyDeleted) {
            appliedActions.push(`Menuntaskan penghapusan DB untuk objek yang sudah terhapus di R2: ${r.original_filename}`);
          } else {
            failedActions.push(`Gagal menuntaskan penghapusan ${r.original_filename}: ${fin.message}`);
          }
        } else if (r.storage_status !== 'missing_in_storage') {
          db.prepare(
            `UPDATE media_assets
             SET storage_status = 'missing_in_storage', updated_at = ?
             WHERE id = ? AND workspace_id = ?`
          ).run(ranAt, r.id, workspaceId);
          try {
            await upsertMediaAssetAuthoritative(r.id);
            appliedActions.push(`Menandai media hilang di penyimpanan: ${r.original_filename}`);
          } catch (err) {
            failedActions.push(
              `Gagal menyimpan status missing_in_storage ${r.original_filename} ke Supabase: ${err instanceof Error ? err.message : 'kesalahan database'}`
            );
          }
        }
      }
    } else if (stored.sizeBytes > 0 && Number(r.file_size_bytes || 0) !== stored.sizeBytes) {
      incorrectFileSizes.push({
        mediaAssetId: r.id,
        title: r.title || cleanDefaultTitle(r.original_filename),
        originalFilename: r.original_filename,
        dbSizeBytes: Number(r.file_size_bytes || 0),
        storageSizeBytes: stored.sizeBytes,
      });
      if (actions.fixIncorrectSizes) {
        db.prepare(
          `UPDATE media_assets
           SET file_size_bytes = ?, storage_status = 'available', storage_verified_at = ?, updated_at = ?
           WHERE id = ? AND workspace_id = ?`
        ).run(stored.sizeBytes, ranAt, ranAt, r.id, workspaceId);
        try {
          await upsertMediaAssetAuthoritative(r.id);
          appliedActions.push(
            `Menyesuaikan ukuran berkas ${r.original_filename} (${r.file_size_bytes} -> ${stored.sizeBytes} byte)`
          );
        } catch (err) {
          failedActions.push(
            `Gagal menyimpan ukuran berkas ${r.original_filename} ke Supabase: ${err instanceof Error ? err.message : 'kesalahan database'}`
          );
        }
      }
    }
  }

  // 3. Detect orphaned objects in R2 / local storage — NEVER auto-delete them!
  const orphanedR2Objects: StorageReconciliationReport['orphanedR2Objects'] = [];
  const policy = getWorkspaceRetentionPolicy(workspaceId);
  const { retentionHours, expiresAt } = computeExpirationForRetention(policy);

  for (const obj of listing.objects) {
    if (knownObjectKeys.has(obj.key)) continue;
    const isThumbnail = obj.key.includes('/thumbnails/') || path.basename(obj.key).startsWith('thumb_');
    orphanedR2Objects.push({
      objectKey: obj.key,
      sizeBytes: obj.sizeBytes,
      lastModified: obj.lastModified,
      isThumbnail,
    });

    if (actions.importOrphanedVideos && !isThumbnail && isValidWorkspaceObjectKey(workspaceId, obj.key)) {
      const ext = path.extname(obj.key).toLowerCase();
      const isVideoExt = ['.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi'].includes(ext);
      if (isVideoExt) {
        const importId = newId();
        const fname = path.basename(obj.key);
        const title = cleanDefaultTitle(fname);
        const mime =
          ext === '.mov'
            ? 'video/quicktime'
            : ext === '.webm'
              ? 'video/webm'
              : 'video/mp4';
        const syntheticHash = `r2-import-${crypto.createHash('sha256').update(obj.key).digest('hex').slice(0, 32)}`;
        db.prepare(
          `INSERT INTO media_assets (
            id, workspace_id, storage_provider, object_key, original_filename, title, caption,
            hashtags, tags, mime_type, file_size_bytes, sha256_hash, source_type,
            retention_hours, expires_at, protect_from_auto_delete, status, storage_status,
            storage_verified_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, '', '', '', ?, ?, ?, 'manual', ?, ?, 0, 'ready', 'available', ?, ?, ?)`
        ).run(
          importId,
          workspaceId,
          listing.storageProvider,
          obj.key,
          fname,
          title,
          mime,
          obj.sizeBytes,
          syntheticHash,
          retentionHours,
          expiresAt,
          ranAt,
          obj.lastModified || ranAt,
          ranAt
        );
        try {
          await upsertMediaAssetAuthoritative(importId);
          appliedActions.push(`Mengimpor objek video yatim ke Pustaka Media: ${fname}`);
        } catch (err) {
          db.prepare(`DELETE FROM media_assets WHERE id = ?`).run(importId);
          failedActions.push(
            `Gagal menyimpan video yatim ${fname} ke Supabase: ${err instanceof Error ? err.message : 'kesalahan database'}`
          );
        }
      }
    }
  }

  // 4. Detect duplicate active records by SHA-256 hash
  const byHash = new Map<string, typeof activeDbRows>();
  for (const r of activeDbRows) {
    if (!r.sha256_hash || r.status === 'pending_upload') continue;
    const group = byHash.get(r.sha256_hash) || [];
    group.push(r);
    byHash.set(r.sha256_hash, group);
  }

  const duplicateRecordGroups: StorageReconciliationReport['duplicateRecordGroups'] = [];
  for (const [sha256Hash, group] of byHash.entries()) {
    if (group.length < 2) continue;
    duplicateRecordGroups.push({
      sha256Hash,
      count: group.length,
      items: group.map((g) => ({
        mediaAssetId: g.id,
        title: g.title || cleanDefaultTitle(g.original_filename),
        originalFilename: g.original_filename,
        fileSizeBytes: Number(g.file_size_bytes || 0),
        createdAt: g.created_at,
      })),
    });
  }

  await recordMediaAuditLog({
    workspaceId,
    mediaAssetId: null,
    actorId,
    actorType: 'super_admin',
    action: 'storage_reconciled',
    status: failedActions.length > 0 ? 'warning' : 'success',
    summary: `Rekonsiliasi penyimpanan selesai (${listing.objects.length} objek dipindai, ${missingR2Objects.length} hilang, ${orphanedR2Objects.length} yatim, ${failedDeletions.length} gagal hapus, ${deletedDbWithRemainingR2Objects.length} sisa R2, ${appliedActions.length} diterapkan${failedActions.length > 0 ? `, ${failedActions.length} gagal` : ''}).`,
    details: {
      storageProvider: listing.storageProvider,
      pagesScanned: listing.pagesScanned,
      missingCount: missingR2Objects.length,
      orphanedCount: orphanedR2Objects.length,
      incompleteCount: incompleteUploads.length,
      incorrectSizeCount: incorrectFileSizes.length,
      deletedDbWithRemainingR2Count: deletedDbWithRemainingR2Objects.length,
      failedDeletionsCount: failedDeletions.length,
      missingThumbnailsCount: missingThumbnails.length,
      appliedActionsCount: appliedActions.length,
      failedActionsCount: failedActions.length,
    },
  });

  return {
    ranAt,
    storageProvider: listing.storageProvider,
    prefix: listing.prefix,
    pagesScanned: listing.pagesScanned,
    truncated: listing.truncated,
    totals: {
      dbActiveRecords: activeDbRows.length,
      storageObjects: listing.objects.length,
      missingR2Objects: missingR2Objects.length,
      orphanedR2Objects: orphanedR2Objects.length,
      incompleteUploads: incompleteUploads.length,
      expiredPendingUploads: expiredPendingUploads.length,
      incorrectFileSizes: incorrectFileSizes.length,
      duplicateRecordGroups: duplicateRecordGroups.length,
      deletedDbWithRemainingR2Objects: deletedDbWithRemainingR2Objects.length,
      failedDeletions: failedDeletions.length,
      missingThumbnails: missingThumbnails.length,
    },
    missingR2Objects,
    orphanedR2Objects,
    incompleteUploads,
    expiredPendingUploads,
    incorrectFileSizes,
    duplicateRecordGroups,
    deletedDbWithRemainingR2Objects,
    failedDeletions,
    missingThumbnails,
    appliedActions,
    failedActions,
  };
}

// Re-export helper so callers don't need to import storage directly when checking preview signatures
export { getTemporaryDownloadUrlWithMeta };
