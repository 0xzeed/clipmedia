-- ============================================================================
-- ClipMedia V2 — Migration 008: Telegram Multi-Agent Router & Agent Task Queue
-- ============================================================================
-- Non-destructive, idempotent migration (safe to re-run multiple times).
-- Preserves ALL existing workspaces, profiles, OAuth credentials, social
-- accounts, account groups, AI agents, API keys, media assets, posts, publish
-- jobs, scheduled queues, publishing history, and outgoing Telegram settings.
--
-- IMPORTANT MIGRATION SAFETY:
--   - public.telegram_router_configs defaults to is_enabled = false and
--     webhook_registered = false.
--   - Running this migration does NOT activate a Telegram webhook, does NOT
--     alter existing Muse getUpdates polling, and does NOT disrupt outgoing
--     ClipMedia Telegram notifications.
--
-- Tables added:
--   1. public.telegram_router_configs       (per-workspace router config, inactive by default)
--   2. public.telegram_update_dedup         (idempotent Telegram update_id deduplication)
--   3. public.telegram_conversation_sessions (independent per-agent conversation sessions)
--   4. public.telegram_chat_states          (selected active agent per chat/user)
--   5. public.telegram_conversation_messages (isolated message history + reply resolution)
--   6. public.agent_tasks                   (persistent AI agent task queue, separate from publish_jobs)
--   7. public.telegram_publishing_approvals (cryptographically bound publishing approval records)
--
-- Functions added:
--   - public.claim_next_agent_task(...)     (atomic FOR UPDATE SKIP LOCKED task claiming)
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. TELEGRAM MULTI-AGENT ROUTER CONFIG (INACTIVE BY DEFAULT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_router_configs (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspaces(id) ON DELETE CASCADE,
  is_enabled boolean NOT NULL DEFAULT false,
  webhook_secret_encrypted text,
  webhook_secret_masked text,
  webhook_secret_hash text,
  webhook_url text,
  webhook_registered boolean NOT NULL DEFAULT false,
  webhook_registered_at timestamptz,
  allowed_chat_ids text[] NOT NULL DEFAULT '{}',
  allowed_user_ids text[] NOT NULL DEFAULT '{}',
  default_agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  context_message_limit integer NOT NULL DEFAULT 12 CHECK (context_message_limit BETWEEN 2 AND 50),
  approval_ttl_minutes integer NOT NULL DEFAULT 60 CHECK (approval_ttl_minutes BETWEEN 5 AND 1440),
  task_lease_seconds integer NOT NULL DEFAULT 300 CHECK (task_lease_seconds BETWEEN 30 AND 3600),
  max_task_attempts integer NOT NULL DEFAULT 3 CHECK (max_task_attempts BETWEEN 1 AND 10),
  last_update_id bigint,
  last_update_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DROP TRIGGER IF EXISTS trg_telegram_router_configs_updated_at ON public.telegram_router_configs;
CREATE TRIGGER trg_telegram_router_configs_updated_at
  BEFORE UPDATE ON public.telegram_router_configs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 2. TELEGRAM UPDATE DEDUPLICATION (update_id)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_update_dedup (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  update_id bigint NOT NULL,
  chat_id text,
  telegram_user_id text,
  update_type text NOT NULL DEFAULT 'message',
  processed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, update_id)
);

CREATE INDEX IF NOT EXISTS idx_telegram_update_dedup_processed
  ON public.telegram_update_dedup (workspace_id, processed_at DESC);

-- ============================================================================
-- 3. INDEPENDENT PER-AGENT CONVERSATION SESSIONS
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_conversation_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  telegram_chat_id text NOT NULL,
  telegram_user_id text NOT NULL,
  agent_id uuid NOT NULL REFERENCES public.ai_agents(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reset', 'archived')),
  summary text NOT NULL DEFAULT '',
  message_count integer NOT NULL DEFAULT 0,
  last_message_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_tg_conv_session_active
  ON public.telegram_conversation_sessions (workspace_id, telegram_chat_id, telegram_user_id, agent_id)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_tg_conv_sessions_agent
  ON public.telegram_conversation_sessions (workspace_id, agent_id, status, updated_at DESC);

DROP TRIGGER IF EXISTS trg_tg_conv_sessions_updated_at ON public.telegram_conversation_sessions;
CREATE TRIGGER trg_tg_conv_sessions_updated_at
  BEFORE UPDATE ON public.telegram_conversation_sessions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 4. TELEGRAM ACTIVE AGENT SELECTION STATE PER CHAT/USER
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_chat_states (
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  telegram_chat_id text NOT NULL,
  telegram_user_id text NOT NULL,
  active_agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  active_session_id uuid REFERENCES public.telegram_conversation_sessions(id) ON DELETE SET NULL,
  pending_action text,
  last_menu_message_id bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, telegram_chat_id, telegram_user_id)
);

-- ============================================================================
-- 5. ISOLATED CONVERSATION MESSAGE HISTORY
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_conversation_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES public.telegram_conversation_sessions(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES public.ai_agents(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'agent', 'system')),
  content text NOT NULL DEFAULT '',
  telegram_chat_id text,
  telegram_message_id bigint,
  reply_to_message_id bigint,
  task_id uuid,
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tg_conv_msgs_session
  ON public.telegram_conversation_messages (session_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tg_conv_msgs_reply_lookup
  ON public.telegram_conversation_messages (workspace_id, telegram_chat_id, telegram_message_id)
  WHERE telegram_message_id IS NOT NULL;

-- ============================================================================
-- 6. PERSISTENT AI AGENT TASK QUEUE (SEPARATE FROM publish_jobs)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.agent_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES public.ai_agents(id) ON DELETE CASCADE,
  session_id uuid REFERENCES public.telegram_conversation_sessions(id) ON DELETE SET NULL,
  source text NOT NULL DEFAULT 'telegram' CHECK (source IN ('telegram', 'admin_ui', 'api', 'system')),
  task_type text NOT NULL DEFAULT 'chat',
  telegram_chat_id text,
  telegram_user_id text,
  telegram_message_id bigint,
  telegram_progress_message_id bigint,
  instruction text NOT NULL,
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
  context_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN (
      'pending',
      'claimed',
      'processing',
      'waiting_for_input',
      'waiting_for_approval',
      'completed',
      'failed',
      'cancelled'
    )
  ),
  priority integer NOT NULL DEFAULT 50 CHECK (priority BETWEEN 1 AND 100),
  attempt_count integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  claimed_by text,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  progress_pct integer NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
  progress_message text,
  result_text text,
  result_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code text,
  error_message text,
  idempotency_key text,
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_agent_tasks_idempotency
  ON public.agent_tasks (workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_tasks_claim_queue
  ON public.agent_tasks (workspace_id, agent_id, status, priority DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_agent_tasks_lease_expiry
  ON public.agent_tasks (workspace_id, agent_id, lease_expires_at)
  WHERE status IN ('claimed', 'processing');

CREATE INDEX IF NOT EXISTS idx_agent_tasks_session
  ON public.agent_tasks (session_id, created_at DESC)
  WHERE session_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_agent_tasks_updated_at ON public.agent_tasks;
CREATE TRIGGER trg_agent_tasks_updated_at
  BEFORE UPDATE ON public.agent_tasks
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 7. CRYPTOGRAPHICALLY BOUND TELEGRAM PUBLISHING APPROVALS
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.telegram_publishing_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES public.ai_agents(id) ON DELETE CASCADE,
  task_id uuid REFERENCES public.agent_tasks(id) ON DELETE SET NULL,
  media_asset_id uuid NOT NULL REFERENCES public.media_assets(id) ON DELETE RESTRICT,
  telegram_chat_id text NOT NULL,
  telegram_user_id text,
  telegram_message_id bigint,
  caption text NOT NULL DEFAULT '',
  hashtags text NOT NULL DEFAULT '',
  account_ids uuid[] NOT NULL DEFAULT '{}',
  schedule_mode text NOT NULL DEFAULT 'now' CHECK (schedule_mode IN ('now', 'scheduled')),
  scheduled_at timestamptz,
  privacy_status text NOT NULL DEFAULT 'public',
  payload_hash text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected', 'expired', 'failed')
  ),
  expires_at timestamptz NOT NULL,
  decided_by_telegram_user_id text,
  decided_at timestamptz,
  post_id uuid REFERENCES public.posts(id) ON DELETE SET NULL,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tg_approvals_ws_status
  ON public.telegram_publishing_approvals (workspace_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_tg_approvals_agent
  ON public.telegram_publishing_approvals (workspace_id, agent_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_tg_approvals_updated_at ON public.telegram_publishing_approvals;
CREATE TRIGGER trg_tg_approvals_updated_at
  BEFORE UPDATE ON public.telegram_publishing_approvals
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 8. ATOMIC TASK CLAIM RPC (FOR UPDATE SKIP LOCKED)
-- ============================================================================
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
    attempt_count = attempt_count + 1,
    updated_at = now()
  WHERE id = v_task_id
  RETURNING *;
END;
$$;

-- ============================================================================
-- 9. GRANTS & ROW LEVEL SECURITY (SUPER ADMIN WORKSPACE ISOLATION)
-- ============================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'telegram_router_configs',
      'telegram_update_dedup',
      'telegram_conversation_sessions',
      'telegram_chat_states',
      'telegram_conversation_messages',
      'agent_tasks',
      'telegram_publishing_approvals'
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

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- VERIFICATION QUERIES (READ-ONLY — run after executing migration 008)
-- ============================================================================
-- 1. Verify all 7 tables exist and have RLS enabled:
-- SELECT tablename, rowsecurity
-- FROM pg_tables
-- WHERE schemaname = 'public'
--   AND tablename IN (
--     'telegram_router_configs',
--     'telegram_update_dedup',
--     'telegram_conversation_sessions',
--     'telegram_chat_states',
--     'telegram_conversation_messages',
--     'agent_tasks',
--     'telegram_publishing_approvals'
--   )
-- ORDER BY tablename;
--
-- 2. Verify atomic task claim function exists:
-- SELECT proname, pg_get_function_arguments(oid)
-- FROM pg_proc
-- WHERE pronamespace = 'public'::regnamespace
--   AND proname = 'claim_next_agent_task';
--
-- 3. Verify existing data & telegram_configs remain completely untouched:
-- SELECT
--   (SELECT count(*) FROM public.ai_agents) AS ai_agents,
--   (SELECT count(*) FROM public.telegram_configs) AS telegram_configs,
--   (SELECT count(*) FROM public.telegram_router_configs) AS telegram_router_configs,
--   (SELECT count(*) FROM public.social_accounts) AS social_accounts,
--   (SELECT count(*) FROM public.publish_jobs) AS publish_jobs;
