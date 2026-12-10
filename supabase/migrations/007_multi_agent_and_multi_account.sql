-- ============================================================================
-- ClipMedia V2 — Migration 007: Multi-Agent Management & Multi-Account Support
-- ============================================================================
-- Non-destructive, idempotent migration (safe to re-run multiple times).
-- Preserves ALL existing workspaces, profiles, OAuth credentials, social
-- accounts, account groups, API keys, media assets, posts, publish jobs,
-- scheduled queues, publishing history, and Telegram configurations.
--
-- Features enabled by this migration:
--   1. public.ai_agents table for unlimited autonomous AI agents (Muse AI,
--      Custom Agent, External Automation) + future Multi-Agent Telegram Router
--      metadata (telegram_routing_metadata, inactive until Phase 3).
--   2. Safe agent attribution columns (agent_id, api_key_id, agent_name) on
--      api_keys, api_activity_logs, media_assets, posts, and publish_jobs.
--   3. Non-destructive archiving (archived_at) on social_accounts and
--      account_groups so disconnecting an account or archiving a group NEVER
--      deletes historical publishing records.
--   4. Row Level Security (RLS), GRANTs, triggers, and performance indexes
--      aligned with the Single-Owner Super Admin security model.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. CREATE public.ai_agents TABLE
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.ai_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  slug text NOT NULL CHECK (char_length(btrim(slug)) BETWEEN 1 AND 80),
  description text NOT NULL DEFAULT '',
  agent_type text NOT NULL DEFAULT 'muse_ai' CHECK (
    agent_type IN ('muse_ai', 'custom_agent', 'external_automation')
  ),
  avatar_icon text NOT NULL DEFAULT 'bot',
  is_enabled boolean NOT NULL DEFAULT true,
  allowed_group_ids uuid[] NOT NULL DEFAULT '{}',
  allowed_account_ids uuid[] NOT NULL DEFAULT '{}',
  permissions text[] NOT NULL DEFAULT '{media:write,publish:write,accounts:read,jobs:read,history:read}',
  approval_required boolean NOT NULL DEFAULT true,
  last_activity_at timestamptz,
  last_heartbeat_at timestamptz,
  telegram_routing_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_ai_agents_ws_active
  ON public.ai_agents (workspace_id, archived_at, is_enabled, created_at DESC);

DROP TRIGGER IF EXISTS trg_ai_agents_updated_at ON public.ai_agents;
CREATE TRIGGER trg_ai_agents_updated_at
  BEFORE UPDATE ON public.ai_agents
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ============================================================================
-- 2. EXTEND EXISTING TABLES NON-DESTRUCTIVELY
-- ============================================================================

-- 2A. Non-destructive archiving for social_accounts & account_groups
ALTER TABLE public.social_accounts
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

ALTER TABLE public.account_groups
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE INDEX IF NOT EXISTS idx_social_accounts_ws_active
  ON public.social_accounts (workspace_id, platform, archived_at)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_account_groups_ws_active
  ON public.account_groups (workspace_id, archived_at)
  WHERE archived_at IS NULL;

-- 2B. Associate API keys & activity logs with AI agents
ALTER TABLE public.api_keys
  ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL;

ALTER TABLE public.api_activity_logs
  ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS agent_name text;

CREATE INDEX IF NOT EXISTS idx_api_keys_agent
  ON public.api_keys (workspace_id, agent_id)
  WHERE agent_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_api_activity_logs_agent
  ON public.api_activity_logs (workspace_id, agent_id, created_at DESC)
  WHERE agent_id IS NOT NULL;

-- 2C. Associate media_assets, posts, and publish_jobs with authenticated AI agent
ALTER TABLE public.media_assets
  ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS api_key_id uuid REFERENCES public.api_keys(id) ON DELETE SET NULL;

ALTER TABLE public.posts
  ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS api_key_id uuid REFERENCES public.api_keys(id) ON DELETE SET NULL;

ALTER TABLE public.publish_jobs
  ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES public.ai_agents(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_media_assets_ws_agent
  ON public.media_assets (workspace_id, agent_id, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_posts_ws_agent
  ON public.posts (workspace_id, agent_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_publish_jobs_ws_agent
  ON public.publish_jobs (workspace_id, agent_id, created_at DESC);

-- 2D. Expand source_type & actor_type CHECK constraints safely (preserving legacy 'muse_agent')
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
      AND rel.relname = 'media_assets'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~* '\msource_type\M'
  LOOP
    EXECUTE format('ALTER TABLE public.media_assets DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE public.media_assets
  ADD CONSTRAINT media_assets_source_type_check CHECK (
    source_type IN ('manual', 'muse_agent', 'ai_agent', 'remote_url')
  );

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
      AND rel.relname = 'posts'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~* '\msource_type\M'
  LOOP
    EXECUTE format('ALTER TABLE public.posts DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE public.posts
  ADD CONSTRAINT posts_source_type_check CHECK (
    source_type IN ('manual', 'muse_agent', 'ai_agent')
  );

DO $$
DECLARE
  constraint_rec RECORD;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'media_audit_logs'
  ) THEN
    FOR constraint_rec IN
      SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
      WHERE nsp.nspname = 'public'
        AND rel.relname = 'media_audit_logs'
        AND con.contype = 'c'
        AND pg_get_constraintdef(con.oid) ~* '\mactor_type\M'
    LOOP
      EXECUTE format('ALTER TABLE public.media_audit_logs DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
    END LOOP;

    ALTER TABLE public.media_audit_logs
      ADD CONSTRAINT media_audit_logs_actor_type_check CHECK (
        actor_type IN ('super_admin', 'muse_agent', 'ai_agent', 'system')
      );
  END IF;
END $$;

-- ============================================================================
-- 3. AUDIT SNAPSHOT PRESERVATION TRIGGER FOR ai_agents
-- ============================================================================
CREATE OR REPLACE FUNCTION public.preserve_agent_audit_snapshot()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.api_activity_logs
  SET agent_name = COALESCE(agent_name, old.name)
  WHERE agent_id = old.id;
  RETURN old;
END;
$$;

DROP TRIGGER IF EXISTS trg_ai_agents_preserve_audit_snapshot ON public.ai_agents;
CREATE TRIGGER trg_ai_agents_preserve_audit_snapshot
  BEFORE DELETE ON public.ai_agents
  FOR EACH ROW EXECUTE FUNCTION public.preserve_agent_audit_snapshot();

-- ============================================================================
-- 4. GRANTS & ROW LEVEL SECURITY (SUPER ADMIN WORKSPACE ISOLATION)
-- ============================================================================
REVOKE ALL ON TABLE public.ai_agents FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.ai_agents TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.ai_agents TO authenticated;

ALTER TABLE public.ai_agents ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Workspace scoped ai_agents" ON public.ai_agents;
CREATE POLICY "Workspace scoped ai_agents" ON public.ai_agents
  FOR ALL TO authenticated
  USING (public.is_super_admin() AND workspace_id = public.current_workspace_id())
  WITH CHECK (public.is_super_admin() AND workspace_id = public.current_workspace_id());

REVOKE ALL ON FUNCTION public.preserve_agent_audit_snapshot() FROM PUBLIC, anon, authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- ============================================================================
-- VERIFICATION QUERIES (READ-ONLY — run after executing migration 007)
-- ============================================================================
-- 1. Verify ai_agents table & RLS:
-- SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'ai_agents';
--
-- 2. Verify new columns exist across all extended tables:
-- SELECT table_name, column_name, data_type
-- FROM information_schema.columns
-- WHERE table_schema = 'public'
--   AND (
--     (table_name = 'ai_agents')
--     OR (table_name IN ('api_keys', 'api_activity_logs', 'media_assets', 'posts', 'publish_jobs') AND column_name IN ('agent_id', 'api_key_id', 'agent_name'))
--     OR (table_name IN ('social_accounts', 'account_groups') AND column_name = 'archived_at')
--   )
-- ORDER BY table_name, column_name;
--
-- 3. Verify existing OAuth credentials, API keys, and publishing history remain intact:
-- SELECT
--   (SELECT count(*) FROM public.social_accounts) AS social_accounts,
--   (SELECT count(*) FROM public.oauth_credentials) AS oauth_credentials,
--   (SELECT count(*) FROM public.api_keys) AS api_keys,
--   (SELECT count(*) FROM public.media_assets) AS media_assets,
--   (SELECT count(*) FROM public.publish_jobs) AS publish_jobs;
