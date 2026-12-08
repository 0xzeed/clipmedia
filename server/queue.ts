import { db, IS_SERVERLESS, newId, nowIso } from './db.ts';
import { appendJobLog, PublishAdapterError, publishToOfficialPlatform } from './adapters/publisher.ts';
import type { PublishJobRow } from './adapters/publisher.ts';
import { deleteStoredObject } from './storage.ts';
import { dispatchWebhookEvent } from './webhooks.ts';
import { scheduleBackgroundSync, syncAfterWrite } from './sync.ts';
import {
  notifyTelegramBatchSummary,
  notifyTelegramPublishingFailed,
  notifyTelegramPublishingStarted,
  notifyTelegramPublishingSuccess,
} from './telegram.ts';

export async function processPendingQueue(
  workerId = `worker-${process.pid}`,
  batchSize = 5
): Promise<{ claimed: number; published: number; failed: number; recovered: number; cleanedMedia: number }> {
  const ts = nowIso();
  const tenMinsAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();

  // 1. Recover stale locked jobs
  const staleRes = db
    .prepare(
      `UPDATE publish_jobs
       SET status = CASE WHEN retry_count < max_retries THEN 'Queued' ELSE 'Failed' END,
           retry_count = retry_count + 1,
           locked_at = NULL,
           locked_by = NULL,
           error_code = 'STALE_WORKER_LOCK',
           error_message = 'Job melewati batas waktu eksekusi dan dipulihkan otomatis.',
           next_retry_at = ?,
           updated_at = ?
       WHERE status IN ('Uploading', 'Processing') AND locked_at < ?`
    )
    .run(new Date(Date.now() + 60_000).toISOString(), ts, tenMinsAgo);

  // 2. Claim ready jobs atomically
  const candidates = db
    .prepare(
      `SELECT * FROM publish_jobs
       WHERE status IN ('Queued', 'Scheduled')
         AND scheduled_for <= ?
         AND (next_retry_at IS NULL OR next_retry_at <= ?)
         AND (locked_at IS NULL OR locked_at < ?)
       ORDER BY scheduled_for ASC, created_at ASC
       LIMIT ?`
    )
    .all(ts, ts, new Date(Date.now() - 5 * 60 * 1000).toISOString(), batchSize) as unknown as PublishJobRow[];

  let published = 0;
  let failed = 0;

  for (const job of candidates) {
    const startMs = Date.now();
    const startIso = nowIso();

    // Lock job
    const lockResult = db
      .prepare(
        `UPDATE publish_jobs
         SET status = 'Uploading', progress_pct = 20, locked_at = ?, locked_by = ?,
             started_at = COALESCE(started_at, ?), updated_at = ?
         WHERE id = ? AND status IN ('Queued', 'Scheduled')`
      )
      .run(startIso, workerId, startIso, startIso, job.id);

    if (lockResult.changes === 0) continue;

    const attemptId = newId();
    const attemptNum = job.retry_count + 1;
    db.prepare(
      `INSERT INTO publish_attempts (id, publish_job_id, attempt_number, status, started_at)
       VALUES (?, ?, ?, 'Uploading', ?)`
    ).run(attemptId, job.id, attemptNum, startIso);

    const jobMeta = db
      .prepare(
        `SELECT p.title, sa.display_name AS account_name
         FROM posts p
         JOIN social_accounts sa ON sa.id = ?
         WHERE p.id = ?`
      )
      .get(job.social_account_id, job.post_id) as { title?: string; account_name?: string } | undefined;

    await notifyTelegramPublishingStarted(job.workspace_id, {
      jobId: job.id,
      postId: job.post_id,
      title: jobMeta?.title || 'Konten Video',
      platform: job.platform,
      accountName: jobMeta?.account_name || null,
      attemptNumber: attemptNum,
    }).catch(() => {});

    try {
      const result = await publishToOfficialPlatform(job);
      const finishIso = nowIso();
      const durationMs = Date.now() - startMs;

      db.prepare(
        `UPDATE publish_jobs
         SET status = 'Published', progress_pct = 100, locked_at = NULL, locked_by = NULL,
             completed_at = ?, duration_ms = ?, platform_post_id = ?, published_url = ?,
             error_code = NULL, error_message = NULL, updated_at = ?
         WHERE id = ?`
      ).run(finishIso, durationMs, result.platformPostId, result.publishedUrl, finishIso, job.id);

      db.prepare(
        `UPDATE publish_attempts SET status = 'Published', http_status = 200, finished_at = ? WHERE id = ?`
      ).run(finishIso, attemptId);

      appendJobLog(job.workspace_id, job.id, 'info', 'Publikasi dikonfirmasi berhasil oleh platform.', {
        platformPostId: result.platformPostId,
        publishedUrl: result.publishedUrl,
      });

      await notifyTelegramPublishingSuccess(job.workspace_id, {
        jobId: job.id,
        postId: job.post_id,
        title: jobMeta?.title || 'Konten Video',
        platform: job.platform,
        accountName: jobMeta?.account_name || null,
        publishedUrl: result.publishedUrl,
        durationMs,
      }).catch(() => {});

      published++;
      await evaluatePostCompletionAndCleanup(job.workspace_id, job.post_id, job.media_asset_id);
      await syncAfterWrite(job.workspace_id);
    } catch (err) {
      const finishIso = nowIso();
      const durationMs = Date.now() - startMs;
      const isAdapterErr = err instanceof PublishAdapterError;
      const errCode = isAdapterErr ? err.code : 'UNKNOWN_ERROR';
      const errMsg = err instanceof Error ? err.message : 'Kesalahan tidak terduga saat publikasi.';
      const httpStatus = isAdapterErr ? (err.httpStatus ?? null) : null;
      const transient = isAdapterErr ? err.transient : false;
      const actionRequired = isAdapterErr ? err.actionRequired : false;

      const settings = db
        .prepare(`SELECT retry_backoff_seconds, failed_retention_hours FROM app_settings WHERE workspace_id = ?`)
        .get(job.workspace_id) as { retry_backoff_seconds: number; failed_retention_hours: number } | undefined;

      const baseBackoff = settings?.retry_backoff_seconds ?? 60;
      const canRetry = transient && !actionRequired && attemptNum <= job.max_retries;
      const nextStatus = actionRequired ? 'Action Required' : canRetry ? 'Queued' : 'Failed';
      const nextRetryAt = canRetry
        ? new Date(Date.now() + baseBackoff * Math.pow(2, job.retry_count) * 1000).toISOString()
        : null;

      db.prepare(
        `UPDATE publish_jobs
         SET status = ?, progress_pct = 0, retry_count = ?, next_retry_at = ?,
             locked_at = NULL, locked_by = NULL, completed_at = ?, duration_ms = ?,
             error_code = ?, error_message = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        nextStatus,
        canRetry ? attemptNum : job.retry_count,
        nextRetryAt,
        nextStatus === 'Failed' || nextStatus === 'Action Required' ? finishIso : null,
        durationMs,
        errCode,
        errMsg,
        finishIso,
        job.id
      );

      db.prepare(
        `UPDATE publish_attempts
         SET status = ?, http_status = ?, error_code = ?, error_message = ?, finished_at = ?
         WHERE id = ?`
      ).run(nextStatus === 'Queued' ? 'Failed' : nextStatus, httpStatus, errCode, errMsg, finishIso, attemptId);

      appendJobLog(job.workspace_id, job.id, 'error', errMsg, { errCode, nextStatus, nextRetryAt });

      // Preserve media, scheduled posts, and jobs for manual retry after auth recovery/reconnection
      if (nextStatus === 'Failed' || nextStatus === 'Action Required') {
        const failedRetention = settings?.failed_retention_hours ?? 168;
        const newExpiry = new Date(Date.now() + failedRetention * 3600 * 1000).toISOString();
        db.prepare(`UPDATE media_assets SET expires_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL`).run(
          newExpiry,
          finishIso,
          job.media_asset_id
        );
        await notifyTelegramPublishingFailed(job.workspace_id, {
          jobId: job.id,
          postId: job.post_id,
          title: jobMeta?.title || 'Konten Video',
          platform: job.platform,
          accountName: jobMeta?.account_name || null,
          status: nextStatus,
          errorCode: errCode,
          errorMessage: errMsg,
        }).catch(() => {});
        failed++;
        await evaluatePostCompletionAndCleanup(job.workspace_id, job.post_id, job.media_asset_id);
      }
      await syncAfterWrite(job.workspace_id);
    }
  }

  const cleanedMedia = await cleanupExpiredMedia();
  if (Number(staleRes.changes || 0) > 0 || cleanedMedia > 0) {
    if (IS_SERVERLESS) {
      await syncAfterWrite();
    } else {
      scheduleBackgroundSync();
    }
  }
  return {
    claimed: candidates.length,
    published,
    failed,
    recovered: Number(staleRes.changes || 0),
    cleanedMedia,
  };
}

export async function evaluatePostCompletionAndCleanup(
  workspaceId: string,
  postId: string,
  mediaAssetId: string
): Promise<void> {
  const jobs = db
    .prepare(
      `SELECT j.id, j.status, j.platform, j.published_url, j.error_message,
              sa.display_name AS account_name
       FROM publish_jobs j
       LEFT JOIN social_accounts sa ON sa.id = j.social_account_id
       WHERE j.post_id = ?`
    )
    .all(postId) as Array<{
    id: string;
    status: string;
    platform: string;
    published_url: string | null;
    error_message: string | null;
    account_name: string | null;
  }>;

  if (!jobs.length) return;
  const activeStatuses = new Set(['Draft', 'Queued', 'Scheduled', 'Uploading', 'Processing']);
  const stillActive = jobs.some((j) => activeStatuses.has(j.status));
  if (stillActive) return;

  const postRow = db.prepare(`SELECT title FROM posts WHERE id = ?`).get(postId) as { title?: string } | undefined;

  const publishedCount = jobs.filter((j) => j.status === 'Published').length;
  const failedCount = jobs.filter((j) => j.status === 'Failed' || j.status === 'Action Required').length;

  if (publishedCount === jobs.length) {
    await dispatchWebhookEvent(workspaceId, 'publishing.completed', {
      post_id: postId,
      media_asset_id: mediaAssetId,
      jobs,
    });
  } else if (publishedCount > 0 && failedCount > 0) {
    await dispatchWebhookEvent(workspaceId, 'publishing.partially_completed', {
      post_id: postId,
      media_asset_id: mediaAssetId,
      jobs,
    });
  } else if (failedCount > 0) {
    await dispatchWebhookEvent(workspaceId, 'publishing.failed', {
      post_id: postId,
      media_asset_id: mediaAssetId,
      jobs,
    });
  }

  await notifyTelegramBatchSummary(workspaceId, {
    postId,
    title: postRow?.title || 'Konten Video',
    jobs: jobs.map((j) => ({
      platform: j.platform,
      accountName: j.account_name,
      status: j.status,
      publishedUrl: j.published_url,
      errorMessage: j.error_message,
    })),
  }).catch(() => {});

  // Check if ALL jobs referencing this media_asset are completed successfully (no pending, no failed)
  const assetJobs = db
    .prepare(`SELECT status FROM publish_jobs WHERE media_asset_id = ?`)
    .all(mediaAssetId) as Array<{ status: string }>;

  const hasPendingOrFailed = assetJobs.some(
    (j) => activeStatuses.has(j.status) || j.status === 'Failed' || j.status === 'Action Required'
  );

  if (!hasPendingOrFailed && assetJobs.some((j) => j.status === 'Published')) {
    const settings = db
      .prepare(`SELECT auto_cleanup_enabled FROM app_settings WHERE workspace_id = ?`)
      .get(workspaceId) as { auto_cleanup_enabled: number } | undefined;

    if (settings?.auto_cleanup_enabled !== 0) {
      await deleteMediaAssetSafely(mediaAssetId);
    }
  }
}

export async function deleteMediaAssetSafely(mediaAssetId: string): Promise<boolean> {
  const activeCount = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM publish_jobs
       WHERE media_asset_id = ? AND status IN ('Draft', 'Queued', 'Scheduled', 'Uploading', 'Processing')`
    )
    .get(mediaAssetId) as { cnt: number };

  if (activeCount.cnt > 0) {
    return false;
  }

  const asset = db
    .prepare(`SELECT id, workspace_id, storage_provider, object_key, deleted_at FROM media_assets WHERE id = ?`)
    .get(mediaAssetId) as
    | { id: string; workspace_id: string; storage_provider: string; object_key: string; deleted_at: string | null }
    | undefined;

  if (!asset || asset.deleted_at) return false;

  await deleteStoredObject({
    storageProvider: asset.storage_provider,
    objectKey: asset.object_key,
  });

  const ts = nowIso();
  db.prepare(`UPDATE media_assets SET status = 'deleted', deleted_at = ?, updated_at = ? WHERE id = ?`).run(
    ts,
    ts,
    asset.id
  );
  scheduleBackgroundSync(asset.workspace_id);
  return true;
}

export async function cleanupExpiredMedia(): Promise<number> {
  const ts = nowIso();
  const expired = db
    .prepare(
      `SELECT id FROM media_assets
       WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?`
    )
    .all(ts) as Array<{ id: string }>;

  let cleaned = 0;
  for (const row of expired) {
    const deleted = await deleteMediaAssetSafely(row.id);
    if (deleted) cleaned++;
  }
  return cleaned;
}
