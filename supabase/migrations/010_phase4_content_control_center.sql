-- ============================================================================
-- ClipMedia V2 — Migration 010: Phase 4 Content Production & Publishing Control Center
-- ============================================================================
-- Additive, idempotent, non-destructive migration designed to run cleanly
-- AFTER already-applied Migration 009 (009_phase3_production_readiness.sql).
--
-- GUARANTEES:
--   - Preserves ALL existing workspaces, profiles, OAuth credentials, social accounts,
--     account groups, AI agents, API keys, media assets, posts, publish jobs,
--     Telegram router configs, sessions, messages, approvals, and agent tasks.
--   - ZERO destructive DDL, ZERO mass backfill of existing rows.
--   - Strict agent isolation: projects with agent_id IS NULL belong exclusively
--     to Super Admin and are NEVER auto-accessible to AI agents.
--   - Strict separation between Content Review Approval (review_status) and
--     Publishing Approval (telegram_publishing_approvals).
--   - Safe to re-run multiple times (IF NOT EXISTS / CREATE OR REPLACE / guarded DDL).
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. NEW TABLE: public.content_projects
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.content_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL,
  slug text NOT NULL,
  description text NOT NULL DEFAULT '',
  agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  default_account_group_id uuid REFERENCES public.account_groups(id) ON DELETE SET NULL,
  default_account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  default_hashtags text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'archived')),
  is_auto_project boolean NOT NULL DEFAULT false,
  auto_project_key text,
  workspace_type text NOT NULL DEFAULT 'generic',
  production_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_content_projects_auto_key
  ON public.content_projects (workspace_id, auto_project_key)
  WHERE auto_project_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_content_projects_ws_agent
  ON public.content_projects (workspace_id, agent_id, status, updated_at DESC);

DROP TRIGGER IF EXISTS trg_content_projects_updated_at ON public.content_projects;
CREATE TRIGGER trg_content_projects_updated_at
  BEFORE UPDATE ON public.content_projects
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 2. NEW TABLE: public.content_batches
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.content_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  project_id uuid REFERENCES public.content_projects(id) ON DELETE SET NULL,
  agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'draft' CHECK (
    status IN (
      'draft',
      'in_review',
      'revision_requested',
      'approved',
      'scheduled',
      'publishing',
      'published',
      'partially_published',
      'failed',
      'cancelled'
    )
  ),
  default_account_group_id uuid REFERENCES public.account_groups(id) ON DELETE SET NULL,
  target_account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  schedule_mode text NOT NULL DEFAULT 'draft' CHECK (schedule_mode IN ('now', 'scheduled', 'interval', 'draft')),
  schedule_start_at timestamptz,
  interval_minutes integer NOT NULL DEFAULT 30 CHECK (interval_minutes BETWEEN 0 AND 10080),
  approval_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_content_batches_ws_status
  ON public.content_batches (workspace_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_content_batches_project
  ON public.content_batches (workspace_id, project_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_content_batches_updated_at ON public.content_batches;
CREATE TRIGGER trg_content_batches_updated_at
  BEFORE UPDATE ON public.content_batches
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 3. NEW TABLE: public.content_items
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.content_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  project_id uuid REFERENCES public.content_projects(id) ON DELETE SET NULL,
  batch_id uuid REFERENCES public.content_batches(id) ON DELETE SET NULL,
  agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  source_task_id uuid REFERENCES public.agent_tasks(id) ON DELETE SET NULL,
  current_media_asset_id uuid REFERENCES public.media_assets(id) ON DELETE SET NULL,
  current_version_number integer NOT NULL DEFAULT 0,
  title text NOT NULL,
  caption text NOT NULL DEFAULT '',
  hashtags text NOT NULL DEFAULT '',
  platform_captions jsonb NOT NULL DEFAULT '{}'::jsonb,
  target_account_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  privacy_status text NOT NULL DEFAULT 'public',
  pipeline_stage text NOT NULL DEFAULT 'idea' CHECK (
    pipeline_stage IN (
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
      'archived'
    )
  ),
  review_status text NOT NULL DEFAULT 'pending' CHECK (
    review_status IN ('pending', 'approved', 'changes_requested')
  ),
  reviewed_by text,
  reviewed_at timestamptz,
  review_notes text,
  latest_approval_id uuid,
  latest_post_id uuid REFERENCES public.posts(id) ON DELETE SET NULL,
  scheduled_at timestamptz,
  production_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  telegram_card_chat_id text,
  telegram_card_message_id bigint,
  idempotency_key text,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_content_items_idempotency
  ON public.content_items (workspace_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_content_items_ws_stage
  ON public.content_items (workspace_id, pipeline_stage, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_content_items_ws_project_batch
  ON public.content_items (workspace_id, project_id, batch_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_content_items_ws_agent
  ON public.content_items (workspace_id, agent_id, pipeline_stage, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_content_items_ws_scheduled
  ON public.content_items (workspace_id, scheduled_at)
  WHERE scheduled_at IS NOT NULL AND archived_at IS NULL;

DROP TRIGGER IF EXISTS trg_content_items_updated_at ON public.content_items;
CREATE TRIGGER trg_content_items_updated_at
  BEFORE UPDATE ON public.content_items
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 4. NEW TABLE: public.media_versions
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.media_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  content_item_id uuid NOT NULL REFERENCES public.content_items(id) ON DELETE CASCADE,
  media_asset_id uuid NOT NULL REFERENCES public.media_assets(id) ON DELETE RESTRICT,
  version_number integer NOT NULL CHECK (version_number >= 1),
  is_current boolean NOT NULL DEFAULT false,
  change_summary text NOT NULL DEFAULT '',
  source_task_id uuid REFERENCES public.agent_tasks(id) ON DELETE SET NULL,
  revision_id uuid,
  created_by_type text NOT NULL DEFAULT 'agent' CHECK (created_by_type IN ('agent', 'super_admin', 'system')),
  created_by_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (content_item_id, version_number)
);

CREATE INDEX IF NOT EXISTS idx_media_versions_content_item
  ON public.media_versions (workspace_id, content_item_id, version_number DESC);

CREATE INDEX IF NOT EXISTS idx_media_versions_media_asset
  ON public.media_versions (workspace_id, media_asset_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_media_versions_single_current
  ON public.media_versions (content_item_id)
  WHERE is_current = true;

-- ============================================================================
-- 5. NEW TABLE: public.content_revisions
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.content_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  content_item_id uuid NOT NULL REFERENCES public.content_items(id) ON DELETE CASCADE,
  agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  source_version_number integer NOT NULL DEFAULT 1,
  target_version_number integer,
  source_media_asset_id uuid REFERENCES public.media_assets(id) ON DELETE SET NULL,
  result_media_asset_id uuid REFERENCES public.media_assets(id) ON DELETE SET NULL,
  task_id uuid REFERENCES public.agent_tasks(id) ON DELETE SET NULL,
  instructions text NOT NULL,
  references_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  requested_by_type text NOT NULL DEFAULT 'super_admin' CHECK (requested_by_type IN ('super_admin', 'telegram', 'system')),
  requested_by_id text,
  status text NOT NULL DEFAULT 'requested' CHECK (
    status IN ('requested', 'queued', 'in_progress', 'completed', 'accepted', 'rejected', 'cancelled', 'failed')
  ),
  resolution_notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_content_revisions_item
  ON public.content_revisions (workspace_id, content_item_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_content_revisions_task
  ON public.content_revisions (task_id)
  WHERE task_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_content_revisions_updated_at ON public.content_revisions;
CREATE TRIGGER trg_content_revisions_updated_at
  BEFORE UPDATE ON public.content_revisions
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 6. DEFERRED CROSS-TABLE FOREIGN KEYS (ZERO CIRCULAR CREATION DEPENDENCIES)
-- ============================================================================
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_content_items_latest_approval'
  ) THEN
    ALTER TABLE public.content_items
      ADD CONSTRAINT fk_content_items_latest_approval
      FOREIGN KEY (latest_approval_id)
      REFERENCES public.telegram_publishing_approvals(id)
      ON DELETE SET NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_media_versions_revision'
  ) THEN
    ALTER TABLE public.media_versions
      ADD CONSTRAINT fk_media_versions_revision
      FOREIGN KEY (revision_id)
      REFERENCES public.content_revisions(id)
      ON DELETE SET NULL;
  END IF;
END $$;

-- ============================================================================
-- 7. NON-DESTRUCTIVE EXTENSIONS TO EXISTING TABLES
-- ============================================================================

-- 7a. ai_agents: Pause/Resume + Capabilities metadata
ALTER TABLE public.ai_agents
  ADD COLUMN IF NOT EXISTS is_paused boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS paused_at timestamptz,
  ADD COLUMN IF NOT EXISTS pause_reason text,
  ADD COLUMN IF NOT EXISTS capabilities jsonb NOT NULL DEFAULT '{"chat":true,"media_upload":true,"publish_approval":true,"revision":false,"batch":false,"usage_metrics":false,"workspace_schema":"generic"}'::jsonb;

-- 7b. media_assets: Project, Batch, Content Item, Version references
ALTER TABLE public.media_assets
  ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.content_projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS batch_id uuid REFERENCES public.content_batches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS content_item_id uuid REFERENCES public.content_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS version_number integer;

CREATE INDEX IF NOT EXISTS idx_media_assets_ws_project
  ON public.media_assets (workspace_id, project_id, created_at DESC)
  WHERE project_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_media_assets_ws_content_item
  ON public.media_assets (workspace_id, content_item_id, version_number DESC)
  WHERE content_item_id IS NOT NULL;

-- 7c. agent_tasks: Project, Batch, Content Item, Revision, and Worker Usage Metrics
ALTER TABLE public.agent_tasks
  ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.content_projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS batch_id uuid REFERENCES public.content_batches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS content_item_id uuid REFERENCES public.content_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS revision_id uuid REFERENCES public.content_revisions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS usage_metrics jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_agent_tasks_content_item
  ON public.agent_tasks (workspace_id, content_item_id, created_at DESC)
  WHERE content_item_id IS NOT NULL;

-- 7d. telegram_chat_states: Persistent multi-step payload & expiry
ALTER TABLE public.telegram_chat_states
  ADD COLUMN IF NOT EXISTS pending_payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS pending_expires_at timestamptz;

-- 7e. telegram_publishing_approvals: Content item / batch / version / platform captions + 'superseded' status
ALTER TABLE public.telegram_publishing_approvals
  ADD COLUMN IF NOT EXISTS content_item_id uuid REFERENCES public.content_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS batch_id uuid REFERENCES public.content_batches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS media_version_number integer,
  ADD COLUMN IF NOT EXISTS platform_captions jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS title text;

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
    status IN ('pending', 'processing', 'approved', 'rejected', 'expired', 'failed', 'superseded')
  );

CREATE INDEX IF NOT EXISTS idx_tg_approvals_content_item
  ON public.telegram_publishing_approvals (workspace_id, content_item_id, status)
  WHERE content_item_id IS NOT NULL;

-- 7f. posts: Link back to Project, Batch, Content Item
ALTER TABLE public.posts
  ADD COLUMN IF NOT EXISTS project_id uuid REFERENCES public.content_projects(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS batch_id uuid REFERENCES public.content_batches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS content_item_id uuid REFERENCES public.content_items(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_posts_content_item
  ON public.posts (workspace_id, content_item_id, created_at DESC)
  WHERE content_item_id IS NOT NULL;

-- 7g. app_settings: Per-workspace Phase 4 Feature Flags
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS phase4_flags jsonb NOT NULL DEFAULT '{"interactiveContentCards":true,"autoProject":true,"revisionTasks":true,"batchPublishing":true,"smartScheduling":true}'::jsonb;

-- 7h. telegram_outbound_outbox: Support sendVideo / sendPhoto / editMessageCaption / editMessageReplyMarkup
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
      AND rel.relname = 'telegram_outbound_outbox'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~* '\mmethod\M'
  LOOP
    EXECUTE format('ALTER TABLE public.telegram_outbound_outbox DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE public.telegram_outbound_outbox
  ADD CONSTRAINT telegram_outbound_outbox_method_check CHECK (
    method IN ('sendMessage', 'editMessageText', 'sendVideo', 'sendPhoto', 'editMessageCaption', 'editMessageReplyMarkup')
  );

-- ============================================================================
-- 8. UPDATED ATOMIC RPC: public.claim_next_agent_task (WITH PAUSE GUARD)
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
  v_agent_claimable boolean := false;
  v_lease_secs integer := GREATEST(30, LEAST(COALESCE(p_lease_seconds, 300), 3600));
BEGIN
  -- Atomic pause/enabled guard: paused, disabled, or archived agents receive no tasks.
  SELECT true
  INTO v_agent_claimable
  FROM public.ai_agents a
  WHERE a.id = p_agent_id
    AND a.workspace_id = p_workspace_id
    AND a.is_enabled = true
    AND COALESCE(a.is_paused, false) = false
    AND a.archived_at IS NULL
  LIMIT 1;

  IF NOT COALESCE(v_agent_claimable, false) THEN
    RETURN;
  END IF;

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
-- 9. ATOMIC RPC: public.create_media_version_atomic
-- ============================================================================
CREATE OR REPLACE FUNCTION public.create_media_version_atomic(
  p_workspace_id uuid,
  p_content_item_id uuid,
  p_media_asset_id uuid,
  p_change_summary text DEFAULT '',
  p_source_task_id uuid DEFAULT NULL,
  p_revision_id uuid DEFAULT NULL,
  p_created_by_type text DEFAULT 'agent',
  p_created_by_id text DEFAULT NULL,
  p_metadata jsonb DEFAULT '{}'::jsonb
)
RETURNS public.media_versions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.content_items;
  v_next_version integer;
  v_inserted public.media_versions;
BEGIN
  SELECT *
  INTO v_item
  FROM public.content_items
  WHERE id = p_content_item_id
    AND workspace_id = p_workspace_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Content item not found for workspace';
  END IF;

  SELECT COALESCE(MAX(version_number), 0) + 1
  INTO v_next_version
  FROM public.media_versions
  WHERE content_item_id = p_content_item_id;

  UPDATE public.media_versions
  SET is_current = false
  WHERE content_item_id = p_content_item_id
    AND is_current = true;

  INSERT INTO public.media_versions (
    workspace_id,
    content_item_id,
    media_asset_id,
    version_number,
    is_current,
    change_summary,
    source_task_id,
    revision_id,
    created_by_type,
    created_by_id,
    metadata
  ) VALUES (
    p_workspace_id,
    p_content_item_id,
    p_media_asset_id,
    v_next_version,
    true,
    COALESCE(p_change_summary, ''),
    p_source_task_id,
    p_revision_id,
    COALESCE(NULLIF(btrim(p_created_by_type), ''), 'agent'),
    p_created_by_id,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  RETURNING * INTO v_inserted;

  UPDATE public.content_items
  SET
    current_media_asset_id = p_media_asset_id,
    current_version_number = v_next_version,
    review_status = 'pending',
    pipeline_stage = CASE
      WHEN pipeline_stage IN ('idea', 'queued', 'producing', 'revision_requested', 'approved', 'failed') THEN 'in_review'
      ELSE pipeline_stage
    END,
    updated_at = now()
  WHERE id = p_content_item_id;

  UPDATE public.media_assets
  SET
    content_item_id = p_content_item_id,
    project_id = COALESCE(project_id, v_item.project_id),
    batch_id = COALESCE(batch_id, v_item.batch_id),
    version_number = v_next_version,
    updated_at = now()
  WHERE id = p_media_asset_id
    AND workspace_id = p_workspace_id;

  -- Invalidate any unexecuted pending publishing approvals for this content item
  UPDATE public.telegram_publishing_approvals
  SET
    status = 'superseded',
    error_message = 'Media versi baru (v' || v_next_version || ') diunggah; persetujuan lama dibatalkan otomatis.',
    updated_at = now()
  WHERE workspace_id = p_workspace_id
    AND content_item_id = p_content_item_id
    AND status = 'pending';

  RETURN v_inserted;
END;
$$;

-- ============================================================================
-- 10. ATOMIC RPC: public.switch_content_media_version_atomic
-- ============================================================================
CREATE OR REPLACE FUNCTION public.switch_content_media_version_atomic(
  p_workspace_id uuid,
  p_content_item_id uuid,
  p_version_number integer
)
RETURNS public.media_versions
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_item public.content_items;
  v_target public.media_versions;
BEGIN
  SELECT *
  INTO v_item
  FROM public.content_items
  WHERE id = p_content_item_id
    AND workspace_id = p_workspace_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Content item not found for workspace';
  END IF;

  SELECT *
  INTO v_target
  FROM public.media_versions
  WHERE content_item_id = p_content_item_id
    AND workspace_id = p_workspace_id
    AND version_number = p_version_number
  LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Target media version not found';
  END IF;

  UPDATE public.media_versions
  SET is_current = false
  WHERE content_item_id = p_content_item_id
    AND is_current = true
    AND id <> v_target.id;

  UPDATE public.media_versions
  SET is_current = true
  WHERE id = v_target.id
  RETURNING * INTO v_target;

  UPDATE public.content_items
  SET
    current_media_asset_id = v_target.media_asset_id,
    current_version_number = v_target.version_number,
    review_status = 'pending',
    pipeline_stage = CASE
      WHEN pipeline_stage IN ('approved', 'revision_requested', 'failed') THEN 'in_review'
      ELSE pipeline_stage
    END,
    updated_at = now()
  WHERE id = p_content_item_id;

  -- Invalidate any unexecuted pending publishing approvals for this content item
  UPDATE public.telegram_publishing_approvals
  SET
    status = 'superseded',
    error_message = 'Versi media diubah ke v' || v_target.version_number || '; persetujuan lama dibatalkan otomatis.',
    updated_at = now()
  WHERE workspace_id = p_workspace_id
    AND content_item_id = p_content_item_id
    AND status = 'pending';

  RETURN v_target;
END;
$$;

-- ============================================================================
-- 11. GRANTS & ROW LEVEL SECURITY FOR PHASE 4 TABLES & FUNCTIONS
-- ============================================================================
DO $$
DECLARE
  tbl text;
BEGIN
  FOR tbl IN
    SELECT unnest(ARRAY[
      'content_projects',
      'content_batches',
      'content_items',
      'media_versions',
      'content_revisions'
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

REVOKE ALL ON FUNCTION public.create_media_version_atomic(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_media_version_atomic(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb) TO service_role;

REVOKE ALL ON FUNCTION public.switch_content_media_version_atomic(uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.switch_content_media_version_atomic(uuid, uuid, integer) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- VERIFICATION QUERIES (READ-ONLY — run after executing Migration 010)
-- ============================================================================
-- 1. Verify all 5 new Phase 4 tables exist with RLS enabled:
-- SELECT tablename, rowsecurity
-- FROM pg_tables
-- WHERE schemaname = 'public'
--   AND tablename IN ('content_projects', 'content_batches', 'content_items', 'media_versions', 'content_revisions')
-- ORDER BY tablename;
--
-- 2. Verify non-destructive new columns on existing tables:
-- SELECT table_name, column_name, data_type
-- FROM information_schema.columns
-- WHERE table_schema = 'public'
--   AND (
--     (table_name = 'ai_agents' AND column_name IN ('is_paused', 'paused_at', 'pause_reason', 'capabilities'))
--     OR (table_name = 'media_assets' AND column_name IN ('project_id', 'batch_id', 'content_item_id', 'version_number'))
--     OR (table_name = 'agent_tasks' AND column_name IN ('project_id', 'batch_id', 'content_item_id', 'revision_id', 'usage_metrics'))
--     OR (table_name = 'telegram_chat_states' AND column_name IN ('pending_payload', 'pending_expires_at'))
--     OR (table_name = 'telegram_publishing_approvals' AND column_name IN ('content_item_id', 'batch_id', 'media_version_number', 'platform_captions', 'title'))
--     OR (table_name = 'posts' AND column_name IN ('project_id', 'batch_id', 'content_item_id'))
--     OR (table_name = 'app_settings' AND column_name = 'phase4_flags')
--   )
-- ORDER BY table_name, column_name;
--
-- 3. Verify atomic Phase 4 RPC functions exist:
-- SELECT proname
-- FROM pg_proc
-- WHERE pronamespace = 'public'::regnamespace
--   AND proname IN ('claim_next_agent_task', 'create_media_version_atomic', 'switch_content_media_version_atomic')
-- ORDER BY proname;
--
-- 4. Verify Phase 1–3 existing data remains intact:
-- SELECT
--   (SELECT count(*) FROM public.ai_agents) AS ai_agents_count,
--   (SELECT count(*) FROM public.api_keys) AS api_keys_count,
--   (SELECT count(*) FROM public.social_accounts) AS social_accounts_count,
--   (SELECT count(*) FROM public.media_assets) AS media_assets_count,
--   (SELECT count(*) FROM public.publish_jobs) AS publish_jobs_count,
--   (SELECT count(*) FROM public.agent_tasks) AS agent_tasks_count;
--
-- ============================================================================
-- SAFE ROLLBACK STRATEGY (ONLY IF ROLLING BACK PHASE 4 BEFORE PRODUCTION DATA)
-- ============================================================================
-- NOTE: Non-destructive rollback — prefer disabling Phase 4 feature flags in
-- app_settings.phase4_flags first so Phase 1–3 continues with zero data loss:
--   UPDATE public.app_settings
--   SET phase4_flags = '{"interactiveContentCards":false,"autoProject":false,"revisionTasks":false,"batchPublishing":false,"smartScheduling":false}'::jsonb;
--
-- If full schema rollback is strictly required on a fresh environment:
--   BEGIN;
--   DROP FUNCTION IF EXISTS public.switch_content_media_version_atomic(uuid, uuid, integer);
--   DROP FUNCTION IF EXISTS public.create_media_version_atomic(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb);
--   ALTER TABLE public.content_items DROP CONSTRAINT IF EXISTS fk_content_items_latest_approval;
--   ALTER TABLE public.media_versions DROP CONSTRAINT IF EXISTS fk_media_versions_revision;
--   ALTER TABLE public.posts DROP COLUMN IF EXISTS content_item_id, DROP COLUMN IF EXISTS batch_id, DROP COLUMN IF EXISTS project_id;
--   ALTER TABLE public.telegram_publishing_approvals DROP COLUMN IF EXISTS title, DROP COLUMN IF EXISTS platform_captions, DROP COLUMN IF EXISTS media_version_number, DROP COLUMN IF EXISTS batch_id, DROP COLUMN IF EXISTS content_item_id;
--   ALTER TABLE public.telegram_chat_states DROP COLUMN IF EXISTS pending_expires_at, DROP COLUMN IF EXISTS pending_payload;
--   ALTER TABLE public.agent_tasks DROP COLUMN IF EXISTS usage_metrics, DROP COLUMN IF EXISTS revision_id, DROP COLUMN IF EXISTS content_item_id, DROP COLUMN IF EXISTS batch_id, DROP COLUMN IF EXISTS project_id;
--   ALTER TABLE public.media_assets DROP COLUMN IF EXISTS version_number, DROP COLUMN IF EXISTS content_item_id, DROP COLUMN IF EXISTS batch_id, DROP COLUMN IF EXISTS project_id;
--   ALTER TABLE public.ai_agents DROP COLUMN IF EXISTS capabilities, DROP COLUMN IF EXISTS pause_reason, DROP COLUMN IF EXISTS paused_at, DROP COLUMN IF EXISTS is_paused;
--   ALTER TABLE public.app_settings DROP COLUMN IF EXISTS phase4_flags;
--   DROP TABLE IF EXISTS public.content_revisions;
--   DROP TABLE IF EXISTS public.media_versions;
--   DROP TABLE IF EXISTS public.content_items;
--   DROP TABLE IF EXISTS public.content_batches;
--   DROP TABLE IF EXISTS public.content_projects;
--   COMMIT;
--   -- Then re-run Migration 009's claim_next_agent_task definition if needed.
