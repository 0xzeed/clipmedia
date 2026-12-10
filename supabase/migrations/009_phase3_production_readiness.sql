-- ============================================================================
-- ClipMedia V2 — Migration 009: Phase 3 Production Readiness
-- ============================================================================
-- Incremental, non-destructive, idempotent migration designed to run cleanly
-- AFTER already-applied Migration 008 (008_telegram_multi_agent_router.sql).
-- Preserves ALL existing workspaces, OAuth credentials, social accounts,
-- AI agents, API keys, media assets, publish jobs, sessions, and agent tasks.
--
-- IMPORTANT:
--   - Does NOT modify Migration 008 or alter existing telegram_router_configs
--     (router remains disabled by default until explicit Super Admin action).
--   - Adds:
--       1. Lease fencing columns (lease_token, lease_version) on agent_tasks +
--          updated atomic claim_next_agent_task RPC.
--       2. Atomic 'processing' lock state on telegram_publishing_approvals.
--       3. public.telegram_attachment_cache (deduplicated R2/temp cache + TTL).
--       4. public.telegram_outbound_outbox (recoverable outgoing Telegram delivery).
--       5. public.enqueue_telegram_task_atomic(...) RPC (atomic dedup + task insert).
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. TASK LEASE FENCING TOKENS ON public.agent_tasks
-- ============================================================================
ALTER TABLE public.agent_tasks
  ADD COLUMN IF NOT EXISTS lease_token uuid,
  ADD COLUMN IF NOT EXISTS lease_version integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_agent_tasks_lease_token
  ON public.agent_tasks (id, lease_token)
  WHERE lease_token IS NOT NULL;

CREATE OR REPLACE FUNCTION public.claim_next_agent_task(
  p_workspace_id uuid,
  p_agent_id uuid,
  p_worker_id text,
  p_lease_seconds integer DEFAULT 300
)
RETURNS SETOF public.agent_tasks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_task_id uuid;
  v_lease_secs integer := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 300), 3600));
BEGIN
  SELECT t.id
  INTO v_task_id
  FROM public.agent_tasks t
  WHERE t.workspace_id = p_workspace_id
    AND t.agent_id = p_agent_id
    AND (
      t.status = 'pending'
      OR (
        t.status IN ('claimed', 'processing')
        AND t.lease_expires_at IS NOT NULL
        AND t.lease_expires_at <= now()
        AND t.attempt_count < t.max_attempts
      )
    )
  ORDER BY t.priority DESC, t.created_at ASC
  FOR UPDATE SKIP LOCKED
  LIMIT 1;

  IF v_task_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  UPDATE public.agent_tasks
  SET
    status = 'claimed',
    claimed_by = COALESCE(NULLIF(btrim(p_worker_id), ''), 'agent-worker'),
    claimed_at = now(),
    started_at = COALESCE(started_at, now()),
    lease_expires_at = now() + make_interval(secs => v_lease_secs),
    lease_token = gen_random_uuid(),
    lease_version = COALESCE(lease_version, 0) + 1,
    attempt_count = attempt_count + 1,
    updated_at = now()
  WHERE id = v_task_id
  RETURNING *;
END;
$$;

-- ============================================================================
-- 2. ATOMIC CONSUMPTION STATUS ON public.telegram_publishing_approvals
-- ============================================================================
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
      AND rel.relname = 'telegram_publishing_approvals'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~* '\mstatus\M'
  LOOP
    EXECUTE format('ALTER TABLE public.telegram_publishing_approvals DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE public.telegram_publishing_approvals
  ADD CONSTRAINT telegram_publishing_approvals_status_check CHECK (
    status IN ('pending', 'processing', 'approved', 'rejected', 'expired', 'failed')
  );

-- ============================================================================
-- 3. SECURE TELEGRAM ATTACHMENT CACHE (DEDUPLICATED + TTL CLEANUP)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_attachment_cache (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  telegram_file_id text NOT NULL,
  telegram_file_unique_id text,
  telegram_file_path text,
  storage_provider text NOT NULL DEFAULT 'r2' CHECK (storage_provider IN ('r2', 'local')),
  object_key text NOT NULL,
  original_filename text NOT NULL,
  mime_type text NOT NULL,
  file_size_bytes bigint NOT NULL CHECK (file_size_bytes >= 0),
  sha256_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, telegram_file_id)
);

CREATE INDEX IF NOT EXISTS idx_tg_attachment_cache_expiry
  ON public.telegram_attachment_cache (expires_at)
  WHERE deleted_at IS NULL;

DROP TRIGGER IF EXISTS trg_tg_attachment_cache_updated_at ON public.telegram_attachment_cache;
CREATE TRIGGER trg_tg_attachment_cache_updated_at
  BEFORE UPDATE ON public.telegram_attachment_cache
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 4. RECOVERABLE OUTGOING TELEGRAM DELIVERY OUTBOX
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_outbound_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  task_id uuid REFERENCES public.agent_tasks(id) ON DELETE SET NULL,
  chat_id text NOT NULL,
  method text NOT NULL DEFAULT 'sendMessage' CHECK (method IN ('sendMessage', 'editMessageText')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed')),
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  telegram_message_id bigint,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tg_outbound_outbox_due
  ON public.telegram_outbound_outbox (status, next_retry_at)
  WHERE status = 'pending';

DROP TRIGGER IF EXISTS trg_tg_outbound_outbox_updated_at ON public.telegram_outbound_outbox;
CREATE TRIGGER trg_tg_outbound_outbox_updated_at
  BEFORE UPDATE ON public.telegram_outbound_outbox
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 5. ATOMIC WEBHOOK DEDUP + AGENT TASK ENQUEUE RPC
-- ============================================================================
CREATE OR REPLACE FUNCTION public.enqueue_telegram_task_atomic(
  p_workspace_id uuid,
  p_update_id bigint,
  p_chat_id text,
  p_user_id text,
  p_update_type text,
  p_task_id uuid,
  p_agent_id uuid,
  p_session_id uuid,
  p_task_type text,
  p_telegram_message_id bigint,
  p_instruction text,
  p_attachments jsonb,
  p_context_snapshot jsonb,
  p_max_attempts integer DEFAULT 3,
  p_idempotency_key text DEFAULT NULL
)
RETURNS TABLE(deduplicated boolean, task_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inserted_update bigint;
  v_existing_task_id uuid;
BEGIN
  INSERT INTO public.telegram_update_dedup (
    workspace_id, update_id, chat_id, telegram_user_id, update_type, processed_at
  ) VALUES (
    p_workspace_id, p_update_id, p_chat_id, p_user_id, COALESCE(NULLIF(btrim(p_update_type), ''), 'message'), now()
  )
  ON CONFLICT (workspace_id, update_id) DO NOTHING
  RETURNING update_id INTO v_inserted_update;

  IF v_inserted_update IS NULL THEN
    RETURN QUERY SELECT true, NULL::uuid;
    RETURN;
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    SELECT id INTO v_existing_task_id
    FROM public.agent_tasks
    WHERE workspace_id = p_workspace_id AND idempotency_key = p_idempotency_key
    LIMIT 1;
    IF v_existing_task_id IS NOT NULL THEN
      RETURN QUERY SELECT false, v_existing_task_id;
      RETURN;
    END IF;
  END IF;

  INSERT INTO public.agent_tasks (
    id, workspace_id, agent_id, session_id, source, task_type,
    telegram_chat_id, telegram_user_id, telegram_message_id,
    instruction, attachments, context_snapshot, status, priority,
    attempt_count, max_attempts, progress_pct, result_payload, idempotency_key,
    created_at, updated_at
  ) VALUES (
    p_task_id, p_workspace_id, p_agent_id, p_session_id, 'telegram', COALESCE(NULLIF(btrim(p_task_type), ''), 'chat'),
    p_chat_id, p_user_id, p_telegram_message_id,
    p_instruction, COALESCE(p_attachments, '[]'::jsonb), COALESCE(p_context_snapshot, '[]'::jsonb),
    'pending', 50, 0, GREATEST(1, LEAST(COALESCE(p_max_attempts, 3), 10)), 0, '{}'::jsonb, p_idempotency_key,
    now(), now()
  );

  UPDATE public.telegram_router_configs
  SET last_update_id = p_update_id, last_update_at = now(), updated_at = now()
  WHERE workspace_id = p_workspace_id;

  RETURN QUERY SELECT false, p_task_id;
END;
$$;

-- ============================================================================
-- 6. GRANTS & ROW LEVEL SECURITY
-- ============================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'telegram_attachment_cache',
      'telegram_outbound_outbox'
    ])
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', tbl);
    EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', tbl);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.%I TO authenticated', tbl);
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "Workspace scoped %s" ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY "Workspace scoped %s" ON public.%I FOR ALL TO authenticated ' ||
      'USING (public.is_super_admin() AND workspace_id = public.current_workspace_id()) ' ||
      'WITH CHECK (public.is_super_admin() AND workspace_id = public.current_workspace_id())',
      tbl, tbl
    );
  END LOOP;
END $$;

REVOKE ALL ON FUNCTION public.claim_next_agent_task(uuid, uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_next_agent_task(uuid, uuid, text, integer) TO service_role;

REVOKE ALL ON FUNCTION public.enqueue_telegram_task_atomic(uuid, bigint, text, text, text, uuid, uuid, uuid, text, bigint, text, jsonb, jsonb, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enqueue_telegram_task_atomic(uuid, bigint, text, text, text, uuid, uuid, uuid, text, bigint, text, jsonb, jsonb, integer, text) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- VERIFICATION QUERIES (READ-ONLY — run after executing migration 009)
-- ============================================================================
-- 1. Verify new columns on agent_tasks:
-- SELECT column_name, data_type FROM information_schema.columns
-- WHERE table_schema = 'public' AND table_name = 'agent_tasks'
--   AND column_name IN ('lease_token', 'lease_version');
--
-- 2. Verify new tables & RLS:
-- SELECT tablename, rowsecurity FROM pg_tables
-- WHERE schemaname = 'public'
--   AND tablename IN ('telegram_attachment_cache', 'telegram_outbound_outbox');
--
-- 3. Verify updated RPC functions:
-- SELECT proname FROM pg_proc
-- WHERE pronamespace = 'public'::regnamespace
--   AND proname IN ('claim_next_agent_task', 'enqueue_telegram_task_atomic');
--
-- 4. OPTIONAL (Admin-only, run separately if Vercel Hobby 1x/day cron is insufficient):
--    Schedule 1-minute publishing queue + Telegram outbox worker via Supabase pg_cron + pg_net:
--    CREATE EXTENSION IF NOT EXISTS pg_cron;
--    CREATE EXTENSION IF NOT EXISTS pg_net;
--    SELECT cron.schedule(
--      'clipmedia-process-queue-every-minute',
--      '* * * * *',
--      $$
--      SELECT net.http_post(
--        url := 'https://clipmedia-delta.vercel.app/api/cron/process-queue',
--        headers := jsonb_build_object(
--          'Authorization', 'Bearer <YOUR_CRON_SECRET>',
--          'Content-Type', 'application/json'
--        ),
--        body := '{}'::jsonb
--      );
--      $$
--    );
