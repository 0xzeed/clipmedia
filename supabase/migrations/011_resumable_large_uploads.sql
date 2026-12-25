-- ============================================================================
-- ClipMedia — Migration 011: Resumable Large Uploads & 10-Min Lock Threshold
-- ============================================================================
-- Non-destructive, idempotent migration. Safe to re-run multiple times.
-- Does NOT drop, reset, or alter existing data, jobs, or OAuth connections.
--
-- Changes:
-- 1. Raises stale worker lock cutoff from 3 minutes to 10 minutes (600 seconds)
--    so multi-chunk uploads (100+ MB videos) never loop on STALE_WORKER_LOCK.
-- 2. Preserves ALL resumable jobs (Instagram, YouTube, Facebook where
--    external_container_id IS NOT NULL) during stale recovery and claiming.
-- 3. Caps automatic stale-lock recoveries at 5 attempts; after 5 recoveries,
--    transitions the job to 'Action Required' (error_code='MAX_RECOVERY_EXCEEDED').
-- 4. Claims due resumable YouTube, Facebook, and Instagram jobs atomically via
--    FOR UPDATE SKIP LOCKED without ever reclaiming Published jobs.
-- ============================================================================

CREATE INDEX IF NOT EXISTS idx_publish_jobs_resumable_processing
  ON public.publish_jobs (status, next_check_at)
  WHERE external_container_id IS NOT NULL AND status IN ('Processing', 'Ready to Publish', 'Publishing');

CREATE OR REPLACE FUNCTION public.claim_publish_jobs(
  p_worker_id text,
  p_batch_size integer DEFAULT 6,
  p_lock_seconds integer DEFAULT 600
)
RETURNS TABLE (
  id uuid,
  workspace_id uuid,
  post_id uuid,
  post_target_id uuid,
  media_asset_id uuid,
  social_account_id uuid,
  platform text,
  status text,
  processing_stage text,
  progress_pct integer,
  idempotency_key text,
  retry_count integer,
  max_retries integer,
  scheduled_for timestamptz,
  next_retry_at timestamptz,
  external_container_id text,
  external_container_status text,
  processing_started_at timestamptz,
  last_checked_at timestamptz,
  next_check_at timestamptz,
  processing_attempts integer,
  publish_submitted_at timestamptz,
  locked_at timestamptz,
  locked_by text,
  worker_lock_expires_at timestamptz,
  started_at timestamptz,
  completed_at timestamptz,
  duration_ms integer,
  platform_post_id text,
  published_url text,
  error_code text,
  error_message text,
  provider_metadata jsonb,
  telegram_notified_events jsonb,
  created_at timestamptz,
  updated_at timestamptz,
  recovered_stale_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now timestamptz := now();
  v_stale_interval interval := interval '10 minutes';
  v_lock_until timestamptz := v_now + make_interval(secs => GREATEST(60, LEAST(COALESCE(p_lock_seconds, 600), 900)));
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_batch_size, 6), 25));
  v_max_recoveries integer := 5;
  v_stale_resumable integer := 0;
  v_stale_other integer := 0;
  v_total_recovered integer := 0;
BEGIN
  -- 1. Recover abandoned resumable jobs (Instagram container, YouTube/Facebook resumable sessions)
  --    without losing external_container_id, uploadUrl, videoId, or confirmed byte offset.
  --    Increment provider_metadata->resumable->recoveryCount; cap non-IG jobs at 5 -> Action Required.
  UPDATE public.publish_jobs pj
  SET
    status = CASE
      WHEN pj.platform <> 'instagram'
        AND COALESCE((pj.provider_metadata -> 'resumable' ->> 'recoveryCount')::integer, 0) + 1 >= v_max_recoveries
      THEN 'Action Required'
      ELSE 'Processing'
    END,
    processing_stage = CASE
      WHEN pj.platform <> 'instagram'
        AND COALESCE((pj.provider_metadata -> 'resumable' ->> 'recoveryCount')::integer, 0) + 1 >= v_max_recoveries
      THEN 'Action Required'
      WHEN pj.platform = 'instagram' THEN
        CASE WHEN pj.publish_submitted_at IS NOT NULL THEN 'Publishing' ELSE 'Processing' END
      ELSE COALESCE(NULLIF(pj.processing_stage, ''), 'Processing')
    END,
    locked_at = NULL,
    locked_by = NULL,
    worker_lock_expires_at = NULL,
    next_check_at = CASE
      WHEN pj.platform <> 'instagram'
        AND COALESCE((pj.provider_metadata -> 'resumable' ->> 'recoveryCount')::integer, 0) + 1 >= v_max_recoveries
      THEN NULL
      ELSE v_now
    END,
    completed_at = CASE
      WHEN pj.platform <> 'instagram'
        AND COALESCE((pj.provider_metadata -> 'resumable' ->> 'recoveryCount')::integer, 0) + 1 >= v_max_recoveries
      THEN v_now
      ELSE NULL
    END,
    error_code = CASE
      WHEN pj.platform <> 'instagram'
        AND COALESCE((pj.provider_metadata -> 'resumable' ->> 'recoveryCount')::integer, 0) + 1 >= v_max_recoveries
      THEN 'MAX_RECOVERY_EXCEEDED'
      ELSE pj.error_code
    END,
    error_message = CASE
      WHEN pj.platform <> 'instagram'
        AND COALESCE((pj.provider_metadata -> 'resumable' ->> 'recoveryCount')::integer, 0) + 1 >= v_max_recoveries
      THEN 'Unggahan terhenti berulang kali (5x pemulihan otomatis setelah >10 menit tanpa progres). Periksa file video atau ulangi publikasi secara manual.'
      ELSE pj.error_message
    END,
    provider_metadata = CASE
      WHEN pj.provider_metadata ? 'resumable'
        AND jsonb_typeof(pj.provider_metadata -> 'resumable') = 'object'
      THEN jsonb_set(
        pj.provider_metadata,
        '{resumable,recoveryCount}',
        to_jsonb(COALESCE((pj.provider_metadata -> 'resumable' ->> 'recoveryCount')::integer, 0) + 1),
        true
      )
      ELSE pj.provider_metadata
    END,
    updated_at = v_now
  WHERE pj.external_container_id IS NOT NULL
    AND pj.status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')
    AND pj.locked_at IS NOT NULL
    AND (
      (pj.worker_lock_expires_at IS NOT NULL AND pj.worker_lock_expires_at < v_now)
      OR (pj.worker_lock_expires_at IS NULL AND pj.locked_at < v_now - v_stale_interval)
    );
  GET DIAGNOSTICS v_stale_resumable = ROW_COUNT;

  -- 2. Recover other abandoned worker-locked jobs (no resumable session yet),
  --    with 10-minute stale threshold and 5x cap -> Action Required.
  UPDATE public.publish_jobs pj
  SET
    status = CASE
      WHEN pj.retry_count < pj.max_retries AND pj.retry_count + 1 < v_max_recoveries THEN 'Retry Scheduled'
      ELSE 'Action Required'
    END,
    processing_stage = CASE
      WHEN pj.retry_count < pj.max_retries AND pj.retry_count + 1 < v_max_recoveries THEN 'Retry Scheduled'
      ELSE 'Action Required'
    END,
    retry_count = CASE
      WHEN pj.retry_count < pj.max_retries AND pj.retry_count + 1 < v_max_recoveries THEN pj.retry_count + 1
      ELSE pj.retry_count
    END,
    locked_at = NULL,
    locked_by = NULL,
    worker_lock_expires_at = NULL,
    error_code = CASE
      WHEN pj.retry_count < pj.max_retries AND pj.retry_count + 1 < v_max_recoveries THEN 'STALE_WORKER_LOCK'
      ELSE 'MAX_RECOVERY_EXCEEDED'
    END,
    error_message = CASE
      WHEN pj.retry_count < pj.max_retries AND pj.retry_count + 1 < v_max_recoveries
      THEN 'Eksekusi worker sebelumnya terhenti lebih dari 10 menit dan dipulihkan otomatis.'
      ELSE 'Eksekusi worker terhenti berulang kali tanpa selesai. Silakan periksa file video dan ulangi publikasi secara manual.'
    END,
    next_retry_at = CASE
      WHEN pj.retry_count < pj.max_retries AND pj.retry_count + 1 < v_max_recoveries THEN v_now + interval '30 seconds'
      ELSE NULL
    END,
    completed_at = CASE
      WHEN pj.retry_count < pj.max_retries AND pj.retry_count + 1 < v_max_recoveries THEN NULL
      ELSE v_now
    END,
    updated_at = v_now
  WHERE pj.status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')
    AND pj.external_container_id IS NULL
    AND pj.locked_at IS NOT NULL
    AND (
      (pj.worker_lock_expires_at IS NOT NULL AND pj.worker_lock_expires_at < v_now)
      OR (pj.worker_lock_expires_at IS NULL AND pj.locked_at < v_now - v_stale_interval)
    );
  GET DIAGNOSTICS v_stale_other = ROW_COUNT;

  v_total_recovered := v_stale_resumable + v_stale_other;

  -- 3. Atomically claim up to v_limit due jobs across ALL platforms using FOR UPDATE SKIP LOCKED
  RETURN QUERY
  WITH due_candidates AS (
    SELECT pj.id
    FROM public.publish_jobs pj
    WHERE
      (
        pj.locked_at IS NULL
        OR (pj.worker_lock_expires_at IS NOT NULL AND pj.worker_lock_expires_at < v_now)
        OR (pj.worker_lock_expires_at IS NULL AND pj.locked_at < v_now - v_stale_interval)
      )
      AND (
        (
          pj.status IN ('Queued', 'Scheduled', 'Retry Scheduled')
          AND pj.scheduled_for <= v_now
          AND (pj.next_retry_at IS NULL OR pj.next_retry_at <= v_now)
        )
        OR (
          pj.external_container_id IS NOT NULL
          AND pj.status IN ('Processing', 'Ready to Publish', 'Publishing')
          AND (pj.next_check_at IS NULL OR pj.next_check_at <= v_now)
        )
      )
    ORDER BY
      CASE
        WHEN pj.external_container_id IS NOT NULL AND pj.status IN ('Processing', 'Ready to Publish', 'Publishing') THEN 0
        WHEN pj.status = 'Retry Scheduled' THEN 1
        ELSE 2
      END ASC,
      COALESCE(pj.next_check_at, pj.next_retry_at, pj.scheduled_for, pj.created_at) ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  ),
  claimed AS (
    UPDATE public.publish_jobs pj
    SET
      locked_at = v_now,
      locked_by = p_worker_id,
      worker_lock_expires_at = v_lock_until,
      started_at = COALESCE(pj.started_at, v_now),
      updated_at = v_now
    FROM due_candidates dc
    WHERE pj.id = dc.id
    RETURNING pj.*
  )
  SELECT
    c.id,
    c.workspace_id,
    c.post_id,
    c.post_target_id,
    c.media_asset_id,
    c.social_account_id,
    c.platform,
    c.status,
    c.processing_stage,
    c.progress_pct,
    c.idempotency_key,
    c.retry_count,
    c.max_retries,
    c.scheduled_for,
    c.next_retry_at,
    c.external_container_id,
    c.external_container_status,
    c.processing_started_at,
    c.last_checked_at,
    c.next_check_at,
    c.processing_attempts,
    c.publish_submitted_at,
    c.locked_at,
    c.locked_by,
    c.worker_lock_expires_at,
    c.started_at,
    c.completed_at,
    c.duration_ms,
    c.platform_post_id,
    c.published_url,
    c.error_code,
    c.error_message,
    c.provider_metadata,
    c.telegram_notified_events,
    c.created_at,
    c.updated_at,
    v_total_recovered AS recovered_stale_count
  FROM claimed c;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_publish_jobs(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_publish_jobs(text, integer, integer) TO service_role;
