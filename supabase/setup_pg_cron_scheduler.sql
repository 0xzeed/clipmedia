-- ============================================================================
-- ClipMedia — Supabase pg_cron + pg_net Serverless Queue Scheduler Setup
-- ============================================================================
-- WHY THIS IS REQUIRED:
--   Vercel Hobby plan limits vercel.json crons to ONCE PER DAY (0 0 * * *).
--   Scheduled jobs, overdue retries, and asynchronous Instagram container
--   status checks require 1-minute worker execution.
--
--   Using Supabase pg_cron + pg_net invokes your authenticated Vercel endpoint
--   POST https://<YOUR_VERCEL_DOMAIN>/api/cron/process-queue every 1 minute
--   without needing any external VPS or exposing CRON_SECRET in source code.
--
-- SECURITY:
--   Secrets are stored in Supabase Vault (vault.secrets), NEVER hardcoded in
--   application code or git repositories.
-- ============================================================================

-- STEP 1: Check whether pg_cron, pg_net, and supabase_vault extensions are available/enabled
SELECT extname, extversion
FROM pg_extension
WHERE extname IN ('pg_cron', 'pg_net', 'supabase_vault')
ORDER BY extname;

-- STEP 2: Enable required extensions (run in Supabase SQL Editor as postgres)
-- Note: In Supabase Dashboard you can also enable pg_cron and pg_net under
-- Database -> Extensions if SQL CREATE EXTENSION requires dashboard toggle.
CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

-- STEP 3: Store your production ClipMedia URL and CRON_SECRET securely in Supabase Vault
-- Replace the two placeholder values below BEFORE running this block.
-- The CRON_SECRET value MUST match the CRON_SECRET environment variable in Vercel.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'clipmedia_worker_url') THEN
    PERFORM vault.create_secret(
      'https://YOUR-CLIPMEDIA-DOMAIN.vercel.app/api/cron/process-queue?batchSize=6',
      'clipmedia_worker_url',
      'Authenticated ClipMedia serverless queue worker endpoint'
    );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'clipmedia_cron_secret') THEN
    PERFORM vault.create_secret(
      'REPLACE_WITH_YOUR_VERCEL_CRON_SECRET',
      'clipmedia_cron_secret',
      'Bearer token matching CRON_SECRET in Vercel environment variables'
    );
  END IF;
END $$;

-- Optional: If you ever rotate CRON_SECRET or change your Vercel domain, update Vault:
-- UPDATE vault.secrets SET secret = 'https://new-domain.vercel.app/api/cron/process-queue?batchSize=6' WHERE name = 'clipmedia_worker_url';
-- UPDATE vault.secrets SET secret = 'NEW_CRON_SECRET_VALUE' WHERE name = 'clipmedia_cron_secret';

-- STEP 4: Create an idempotent helper function that invokes the worker cleanly
-- and prevents duplicate overlapping pg_net invocations using a PostgreSQL advisory lock.
CREATE OR REPLACE FUNCTION public.trigger_clipmedia_queue_worker()
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, vault
AS $$
DECLARE
  v_url text;
  v_secret text;
  v_req_id bigint;
BEGIN
  -- Prevent overlapping scheduler triggers inside PostgreSQL
  IF NOT pg_try_advisory_xact_lock(742901183) THEN
    RETURN NULL;
  END IF;

  SELECT decrypted_secret INTO v_url
  FROM vault.decrypted_secrets
  WHERE name = 'clipmedia_worker_url'
  LIMIT 1;

  SELECT decrypted_secret INTO v_secret
  FROM vault.decrypted_secrets
  WHERE name = 'clipmedia_cron_secret'
  LIMIT 1;

  IF v_url IS NULL OR v_url LIKE '%YOUR-CLIPMEDIA-DOMAIN%' OR v_secret IS NULL OR v_secret LIKE 'REPLACE_WITH%' THEN
    RAISE NOTICE 'ClipMedia pg_cron skipped: update vault secrets clipmedia_worker_url and clipmedia_cron_secret first.';
    RETURN NULL;
  END IF;

  SELECT net.http_post(
    url := v_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || v_secret,
      'x-trigger-source', 'supabase-pg-cron'
    ),
    body := jsonb_build_object(
      'source', 'supabase-pg-cron',
      'triggeredAt', now()
    ),
    timeout_milliseconds := 55000
  ) INTO v_req_id;

  RETURN v_req_id;
END;
$$;

REVOKE ALL ON FUNCTION public.trigger_clipmedia_queue_worker() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trigger_clipmedia_queue_worker() TO service_role;

-- STEP 5: Schedule the 1-minute cron job (idempotent: removes any prior job with same name first)
DO $$
DECLARE
  v_existing_job_id bigint;
BEGIN
  SELECT jobid INTO v_existing_job_id
  FROM cron.job
  WHERE jobname = 'clipmedia-process-queue-every-minute'
  LIMIT 1;

  IF v_existing_job_id IS NOT NULL THEN
    PERFORM cron.unschedule(v_existing_job_id);
  END IF;

  PERFORM cron.schedule(
    'clipmedia-process-queue-every-minute',
    '* * * * *',
    $cmd$SELECT public.trigger_clipmedia_queue_worker();$cmd$
  );
END $$;

-- ============================================================================
-- VERIFICATION QUERIES (run after setup to confirm live execution)
-- ============================================================================

-- 1. Verify the pg_cron job is registered and active:
-- SELECT jobid, jobname, schedule, command, active FROM cron.job WHERE jobname = 'clipmedia-process-queue-every-minute';

-- 2. Verify recent pg_cron runs (wait 1-2 minutes after scheduling):
-- SELECT runid, status, return_message, start_time, end_time
-- FROM cron.job_run_details
-- WHERE jobid = (SELECT jobid FROM cron.job WHERE jobname = 'clipmedia-process-queue-every-minute')
-- ORDER BY start_time DESC
-- LIMIT 10;

-- 3. Verify HTTP responses received by pg_net from Vercel /api/cron/process-queue:
-- SELECT id, status_code, content, error_msg, created
-- FROM net._http_response
-- ORDER BY created DESC
-- LIMIT 10;

-- 4. Verify ClipMedia recorded worker runs in public.queue_worker_runs:
-- SELECT started_at, trigger_source, status, duration_ms, claimed_count, published_count, processing_count, failed_count, recovered_count, error_message
-- FROM public.queue_worker_runs
-- ORDER BY started_at DESC
-- LIMIT 10;
