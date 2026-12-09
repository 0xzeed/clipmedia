-- ============================================================================
-- ClipMedia — Migration 005: Async Publishing Queue, Persistent Instagram
-- Container Lifecycle, Atomic Job Claiming, and Worker Diagnostics
-- ============================================================================
-- Non-destructive, idempotent migration. Safe to re-run multiple times.
-- Does NOT drop, reset, or alter existing data or OAuth connections.
-- ============================================================================

-- 1. Expand public.publish_jobs with persistent async processing & IG container columns
ALTER TABLE public.publish_jobs
  ADD COLUMN IF NOT EXISTS processing_stage text NOT NULL DEFAULT 'Queued',
  ADD COLUMN IF NOT EXISTS external_container_id text,
  ADD COLUMN IF NOT EXISTS external_container_status text,
  ADD COLUMN IF NOT EXISTS processing_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_checked_at timestamptz,
  ADD COLUMN IF NOT EXISTS next_check_at timestamptz,
  ADD COLUMN IF NOT EXISTS processing_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS publish_submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS worker_lock_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS provider_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS telegram_notified_events jsonb NOT NULL DEFAULT '[]'::jsonb;

-- 2. Expand public.publish_jobs.status CHECK constraint non-destructively
DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  FOR constraint_rec IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'publish_jobs'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~* '\mstatus\M'
  LOOP
    EXECUTE format('ALTER TABLE public.publish_jobs DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE public.publish_jobs
  ADD CONSTRAINT publish_jobs_status_check CHECK (
    status IN (
      'Draft',
      'Queued',
      'Scheduled',
      'Creating Container',
      'Uploading',
      'Processing',
      'Ready to Publish',
      'Publishing',
      'Retry Scheduled',
      'Published',
      'Failed',
      'Cancelled',
      'Action Required'
    )
  );

-- 3. Expand public.publish_attempts.status CHECK constraint to support async stages
DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  FOR constraint_rec IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = 'public'
      AND rel.relname = 'publish_attempts'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~* '\mstatus\M'
  LOOP
    EXECUTE format('ALTER TABLE public.publish_attempts DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE public.publish_attempts
  ADD CONSTRAINT publish_attempts_status_check CHECK (
    status IN (
      'Creating Container',
      'Uploading',
      'Processing',
      'Ready to Publish',
      'Publishing',
      'Retry Scheduled',
      'Published',
      'Failed',
      'Action Required'
    )
  );

-- 4. Indexes for fast global worker claiming, IG container checks, and overdue retry monitoring
CREATE INDEX IF NOT EXISTS idx_publish_jobs_global_due
  ON public.publish_jobs (status, scheduled_for, next_retry_at)
  WHERE status IN ('Queued', 'Scheduled', 'Retry Scheduled');

CREATE INDEX IF NOT EXISTS idx_publish_jobs_ig_processing
  ON public.publish_jobs (platform, status, next_check_at)
  WHERE external_container_id IS NOT NULL AND status IN ('Processing', 'Ready to Publish', 'Publishing');

CREATE INDEX IF NOT EXISTS idx_publish_jobs_worker_locks
  ON public.publish_jobs (locked_at, worker_lock_expires_at)
  WHERE locked_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_publish_jobs_post_account_active
  ON public.publish_jobs (workspace_id, media_asset_id, social_account_id, status);

-- 5. Worker execution diagnostics & scheduler telemetry table
CREATE TABLE IF NOT EXISTS public.queue_worker_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id text NOT NULL,
  trigger_source text NOT NULL DEFAULT 'cron',
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  duration_ms integer,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'skipped')),
  claimed_count integer NOT NULL DEFAULT 0,
  published_count integer NOT NULL DEFAULT 0,
  processing_count integer NOT NULL DEFAULT 0,
  retried_count integer NOT NULL DEFAULT 0,
  failed_count integer NOT NULL DEFAULT 0,
  recovered_count integer NOT NULL DEFAULT 0,
  cleaned_media_count integer NOT NULL DEFAULT 0,
  error_message text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_queue_worker_runs_started_at
  ON public.queue_worker_runs (started_at DESC);

ALTER TABLE public.queue_worker_runs ENABLE ROW LEVEL SECURITY;

-- Allow service_role full access; allow authenticated Super Admins read-only access for Queue diagnostics
REVOKE ALL ON public.queue_worker_runs FROM anon;
GRANT SELECT ON public.queue_worker_runs TO authenticated;
GRANT ALL ON public.queue_worker_runs TO service_role;

DROP POLICY IF EXISTS queue_worker_runs_select_authenticated ON public.queue_worker_runs;
CREATE POLICY queue_worker_runs_select_authenticated
  ON public.queue_worker_runs
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.profiles p
      WHERE p.id = auth.uid()
        AND (p.is_super_admin = true OR p.role IN ('super_admin', 'admin'))
        AND p.archived_at IS NULL
    )
  );

-- 6. Atomic stale-lock recovery + multi-platform job claiming RPC (FOR UPDATE SKIP LOCKED)
-- Uses PostgreSQL authoritative timestamptz now() to eliminate UTC vs Asia/Jakarta drift
-- and guarantees concurrent serverless workers never claim the same job twice.
CREATE OR REPLACE FUNCTION public.claim_publish_jobs(
  p_worker_id text,
  p_batch_size integer DEFAULT 6,
  p_lock_seconds integer DEFAULT 150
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
  v_lock_until timestamptz := v_now + make_interval(secs => GREATEST(30, LEAST(COALESCE(p_lock_seconds, 150), 600)));
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_batch_size, 6), 25));
  v_stale_ig integer := 0;
  v_stale_other integer := 0;
  v_total_recovered integer := 0;
BEGIN
  -- 6a. Recover abandoned Instagram jobs that ALREADY have a persisted container_id:
  --     Release the worker lock and schedule an immediate container status/reconciliation check
  --     WITHOUT incrementing retry_count or losing external_container_id.
  UPDATE public.publish_jobs pj
  SET
    status = 'Processing',
    processing_stage = CASE
      WHEN pj.publish_submitted_at IS NOT NULL THEN 'Publishing'
      ELSE 'Processing'
    END,
    locked_at = NULL,
    locked_by = NULL,
    worker_lock_expires_at = NULL,
    next_check_at = v_now,
    updated_at = v_now
  WHERE pj.platform = 'instagram'
    AND pj.external_container_id IS NOT NULL
    AND pj.status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')
    AND pj.locked_at IS NOT NULL
    AND (
      (pj.worker_lock_expires_at IS NOT NULL AND pj.worker_lock_expires_at < v_now)
      OR (pj.worker_lock_expires_at IS NULL AND pj.locked_at < v_now - interval '3 minutes')
    );
  GET DIAGNOSTICS v_stale_ig = ROW_COUNT;

  -- 6b. Recover other abandoned worker-locked jobs (e.g., serverless timeout during upload)
  UPDATE public.publish_jobs pj
  SET
    status = CASE WHEN pj.retry_count < pj.max_retries THEN 'Retry Scheduled' ELSE 'Failed' END,
    processing_stage = CASE WHEN pj.retry_count < pj.max_retries THEN 'Retry Scheduled' ELSE 'Failed' END,
    retry_count = CASE WHEN pj.retry_count < pj.max_retries THEN pj.retry_count + 1 ELSE pj.retry_count END,
    locked_at = NULL,
    locked_by = NULL,
    worker_lock_expires_at = NULL,
    error_code = 'STALE_WORKER_LOCK',
    error_message = 'Eksekusi worker sebelumnya terhenti sebelum selesai dan dipulihkan otomatis.',
    next_retry_at = CASE WHEN pj.retry_count < pj.max_retries THEN v_now + interval '30 seconds' ELSE NULL END,
    completed_at = CASE WHEN pj.retry_count < pj.max_retries THEN NULL ELSE v_now END,
    updated_at = v_now
  WHERE pj.status IN ('Creating Container', 'Uploading', 'Processing', 'Ready to Publish', 'Publishing')
    AND NOT (pj.platform = 'instagram' AND pj.external_container_id IS NOT NULL)
    AND pj.locked_at IS NOT NULL
    AND (
      (pj.worker_lock_expires_at IS NOT NULL AND pj.worker_lock_expires_at < v_now)
      OR (pj.worker_lock_expires_at IS NULL AND pj.locked_at < v_now - interval '3 minutes')
    );
  GET DIAGNOSTICS v_stale_other = ROW_COUNT;

  v_total_recovered := v_stale_ig + v_stale_other;

  -- 6c. Atomically claim up to v_limit due jobs across ALL platforms using FOR UPDATE SKIP LOCKED
  RETURN QUERY
  WITH due_candidates AS (
    SELECT pj.id
    FROM public.publish_jobs pj
    WHERE
      (
        pj.locked_at IS NULL
        OR (pj.worker_lock_expires_at IS NOT NULL AND pj.worker_lock_expires_at < v_now)
        OR (pj.worker_lock_expires_at IS NULL AND pj.locked_at < v_now - interval '3 minutes')
      )
      AND (
        (
          pj.status IN ('Queued', 'Scheduled', 'Retry Scheduled')
          AND pj.scheduled_for <= v_now
          AND (pj.next_retry_at IS NULL OR pj.next_retry_at <= v_now)
        )
        OR (
          pj.platform = 'instagram'
          AND pj.external_container_id IS NOT NULL
          AND pj.status IN ('Processing', 'Ready to Publish', 'Publishing')
          AND (pj.next_check_at IS NULL OR pj.next_check_at <= v_now)
        )
      )
    ORDER BY
      -- Prioritize fast Instagram container status checks and overdue retries, then FIFO by schedule
      CASE
        WHEN pj.platform = 'instagram' AND pj.external_container_id IS NOT NULL THEN 0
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

-- 7. Backfill processing_stage for existing rows non-destructively
UPDATE public.publish_jobs
SET processing_stage = status
WHERE processing_stage IS NULL OR (processing_stage = 'Queued' AND status <> 'Queued');
