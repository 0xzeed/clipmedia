-- ============================================================================
-- ClipMedia — Migration 006: Media Library, Cloudflare R2 Storage Management,
-- Retention Policies, and Media Audit Logs (Backward-Compatible & Safe)
-- ============================================================================
-- Properties:
--   * Runs atomically inside a single transaction (BEGIN ... COMMIT).
--   * Non-destructive & idempotent: safe to re-run multiple times.
--   * Preserves ALL existing media_assets IDs, R2 object keys, metadata,
--     posts, publish_jobs, scheduled jobs, pending retries, and history.
--   * Backward-compatible with legacy status values ('in_use', 'failed', etc.)
--     written by Muse AI (/api/v1/publish) and ClipMedia manual publishing.
--   * Normalizes and validates every existing row BEFORE applying any CHECK
--     constraint to guarantee zero 23514 violations.
--   * Relaxes legacy retention_hours >= 1 to >= 0 to support 'indefinite' mode.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. EXTEND public.media_assets COLUMNS (NON-DESTRUCTIVE)
-- ============================================================================
ALTER TABLE public.media_assets
  ADD COLUMN IF NOT EXISTS title text,
  ADD COLUMN IF NOT EXISTS caption text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS hashtags text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS tags text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS thumbnail_object_key text,
  ADD COLUMN IF NOT EXISTS protect_from_auto_delete boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS storage_status text NOT NULL DEFAULT 'available',
  ADD COLUMN IF NOT EXISTS storage_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT '{}'::jsonb;

-- If an earlier partial migration added metadata_json, merge it non-destructively into metadata
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'media_assets'
      AND column_name = 'metadata_json'
  ) THEN
    EXECUTE $sql$
      UPDATE public.media_assets
      SET metadata = COALESCE(metadata_json, '{}'::jsonb)
      WHERE (metadata IS NULL OR metadata = '{}'::jsonb)
        AND metadata_json IS NOT NULL
        AND metadata_json <> '{}'::jsonb
    $sql$;
  END IF;
END $$;

-- ============================================================================
-- 2. SAFELY NORMALIZE EXISTING public.media_assets ROWS BEFORE CHECK CONSTRAINTS
-- ============================================================================

-- 2A. Drop any existing CHECK constraints on media_assets.status, storage_status,
--     and retention_hours so normalization updates can execute cleanly.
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
      AND (
        pg_get_constraintdef(con.oid) ~* '\mstatus\M'
        OR pg_get_constraintdef(con.oid) ~* '\mstorage_status\M'
        OR pg_get_constraintdef(con.oid) ~* '\mretention_hours\M'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.media_assets DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

-- 2B. Ensure metadata is never NULL
UPDATE public.media_assets
SET metadata = '{}'::jsonb
WHERE metadata IS NULL;

-- 2C. Preserve any unrecognized legacy status value inside metadata before normalizing
UPDATE public.media_assets
SET metadata = jsonb_set(
      COALESCE(metadata, '{}'::jsonb),
      '{legacy_status_before_006}',
      to_jsonb(status),
      true
    )
WHERE status IS NOT NULL
  AND lower(btrim(status)) NOT IN (
    'pending_upload',
    'ready',
    'in_use',
    'published',
    'deleted',
    'expired',
    'failed',
    'aborted'
  )
  AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'legacy_status_before_006');

-- 2D. Normalize media_assets.status without losing semantic meaning:
--     * Preserves 'pending_upload', 'ready', 'in_use', 'published', 'deleted',
--       'expired', 'failed', and 'aborted' (case/whitespace normalized).
--     * Maps any unexpected legacy synonyms cleanly.
UPDATE public.media_assets
SET status = CASE
  WHEN status IS NULL OR btrim(status) = '' THEN
    CASE WHEN deleted_at IS NOT NULL THEN 'deleted' ELSE 'ready' END
  WHEN lower(btrim(status)) IN (
    'pending_upload',
    'ready',
    'in_use',
    'published',
    'deleted',
    'expired',
    'failed',
    'aborted'
  ) THEN lower(btrim(status))
  WHEN lower(btrim(status)) IN ('pending', 'uploading', 'init', 'initialized') THEN 'pending_upload'
  WHEN lower(btrim(status)) IN ('uploaded', 'available', 'active', 'completed', 'complete', 'stored', 'verified') THEN 'ready'
  WHEN lower(btrim(status)) IN ('processing', 'queued', 'scheduled', 'publishing', 'assigned') THEN 'in_use'
  WHEN lower(btrim(status)) IN ('removed', 'purged', 'cleaned', 'archived') THEN 'deleted'
  WHEN lower(btrim(status)) IN ('cancelled', 'canceled') THEN 'aborted'
  WHEN lower(btrim(status)) IN ('error', 'errored', 'upload_failed') THEN 'failed'
  WHEN deleted_at IS NOT NULL THEN 'deleted'
  ELSE 'ready'
END
WHERE status IS NULL
   OR status <> lower(btrim(status))
   OR lower(btrim(status)) NOT IN (
     'pending_upload',
     'ready',
     'in_use',
     'published',
     'deleted',
     'expired',
     'failed',
     'aborted'
   );

-- 2E. Normalize media_assets.storage_status safely from existing row state
UPDATE public.media_assets
SET storage_status = CASE
  WHEN deleted_at IS NOT NULL OR status IN ('deleted', 'aborted') THEN 'deleted'
  WHEN status = 'pending_upload' THEN 'pending_upload'
  WHEN storage_status IS NOT NULL
       AND lower(btrim(storage_status)) IN (
         'available',
         'pending_upload',
         'missing_in_storage',
         'delete_failed',
         'deleted'
       ) THEN lower(btrim(storage_status))
  ELSE 'available'
END
WHERE storage_status IS NULL
   OR btrim(storage_status) = ''
   OR storage_status <> lower(btrim(storage_status))
   OR lower(btrim(storage_status)) NOT IN (
     'available',
     'pending_upload',
     'missing_in_storage',
     'delete_failed',
     'deleted'
   )
   OR ((deleted_at IS NOT NULL OR status IN ('deleted', 'aborted')) AND storage_status <> 'deleted')
   OR (status = 'pending_upload' AND deleted_at IS NULL AND storage_status <> 'pending_upload');

-- 2F. Normalize retention_hours (allow 0 for 'indefinite' retention policy)
UPDATE public.media_assets
SET retention_hours = 0
WHERE retention_hours IS NULL OR retention_hours < 0;

ALTER TABLE public.media_assets
  ALTER COLUMN retention_hours SET DEFAULT 0;

-- 2G. Backfill human-friendly title for existing Muse AI / manual videos lacking one
UPDATE public.media_assets
SET title = NULLIF(
  btrim(regexp_replace(regexp_replace(original_filename, '\.[^.]+$', ''), '[_-]+', ' ', 'g')),
  ''
)
WHERE (title IS NULL OR btrim(title) = '')
  AND original_filename IS NOT NULL
  AND btrim(original_filename) <> '';

-- 2H. Re-apply strict, backward-compatible CHECK constraints on public.media_assets
ALTER TABLE public.media_assets
  ADD CONSTRAINT media_assets_status_check CHECK (
    status IN (
      'pending_upload',
      'ready',
      'in_use',
      'published',
      'deleted',
      'expired',
      'failed',
      'aborted'
    )
  );

ALTER TABLE public.media_assets
  ADD CONSTRAINT media_assets_storage_status_check CHECK (
    storage_status IN (
      'available',
      'pending_upload',
      'missing_in_storage',
      'delete_failed',
      'deleted'
    )
  );

ALTER TABLE public.media_assets
  ADD CONSTRAINT media_assets_retention_hours_check CHECK (
    retention_hours >= 0
  );

-- ============================================================================
-- 3. EXTEND public.app_settings WITH RETENTION POLICY COLUMNS & CONSTRAINTS
-- ============================================================================
ALTER TABLE public.app_settings
  ADD COLUMN IF NOT EXISTS media_retention_mode text NOT NULL DEFAULT 'indefinite',
  ADD COLUMN IF NOT EXISTS media_retention_days integer;

-- Drop any pre-existing CHECK constraints on media_retention_mode, media_retention_days,
-- or default_retention_hours before normalizing rows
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
      AND rel.relname = 'app_settings'
      AND con.contype = 'c'
      AND (
        pg_get_constraintdef(con.oid) ~* '\mmedia_retention_mode\M'
        OR pg_get_constraintdef(con.oid) ~* '\mmedia_retention_days\M'
        OR pg_get_constraintdef(con.oid) ~* '\mdefault_retention_hours\M'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.app_settings DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

-- Normalize existing app_settings rows
UPDATE public.app_settings
SET media_retention_mode = CASE
  WHEN media_retention_mode IS NOT NULL
       AND lower(btrim(media_retention_mode)) IN ('indefinite', '7d', '14d', '30d', 'custom')
    THEN lower(btrim(media_retention_mode))
  ELSE 'indefinite'
END
WHERE media_retention_mode IS NULL
   OR media_retention_mode <> lower(btrim(media_retention_mode))
   OR lower(btrim(media_retention_mode)) NOT IN ('indefinite', '7d', '14d', '30d', 'custom');

UPDATE public.app_settings
SET media_retention_days = CASE
  WHEN media_retention_mode = 'custom' THEN
    GREATEST(1, LEAST(3650, COALESCE(media_retention_days, 14)))
  WHEN media_retention_days IS NOT NULL AND (media_retention_days < 1 OR media_retention_days > 3650) THEN
    NULL
  ELSE media_retention_days
END
WHERE (media_retention_mode = 'custom' AND (media_retention_days IS NULL OR media_retention_days < 1 OR media_retention_days > 3650))
   OR (media_retention_days IS NOT NULL AND (media_retention_days < 1 OR media_retention_days > 3650));

UPDATE public.app_settings
SET default_retention_hours = 0
WHERE default_retention_hours IS NULL OR default_retention_hours < 0;

-- Apply validated CHECK constraints on public.app_settings
ALTER TABLE public.app_settings
  ADD CONSTRAINT app_settings_media_retention_mode_check CHECK (
    media_retention_mode IN ('indefinite', '7d', '14d', '30d', 'custom')
  );

ALTER TABLE public.app_settings
  ADD CONSTRAINT app_settings_media_retention_days_check CHECK (
    media_retention_days IS NULL OR (media_retention_days >= 1 AND media_retention_days <= 3650)
  );

ALTER TABLE public.app_settings
  ADD CONSTRAINT app_settings_default_retention_hours_check CHECK (
    default_retention_hours >= 0
  );

-- ============================================================================
-- 4. CREATE public.media_audit_logs TABLE (IDEMPOTENT)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.media_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
  media_asset_id uuid REFERENCES public.media_assets(id) ON DELETE SET NULL,
  actor_id uuid,
  actor_type text NOT NULL DEFAULT 'super_admin',
  action text NOT NULL,
  status text NOT NULL DEFAULT 'success',
  summary text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Safely normalize and enforce CHECK constraints on media_audit_logs (safe on re-run)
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
      AND rel.relname = 'media_audit_logs'
      AND con.contype = 'c'
      AND (
        pg_get_constraintdef(con.oid) ~* '\mactor_type\M'
        OR pg_get_constraintdef(con.oid) ~* '\mstatus\M'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.media_audit_logs DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

UPDATE public.media_audit_logs
SET actor_type = 'system'
WHERE actor_type IS NULL
   OR lower(btrim(actor_type)) NOT IN ('super_admin', 'muse_agent', 'system');

UPDATE public.media_audit_logs
SET status = 'success'
WHERE status IS NULL
   OR lower(btrim(status)) NOT IN ('success', 'blocked', 'failed', 'warning');

ALTER TABLE public.media_audit_logs
  ADD CONSTRAINT media_audit_logs_actor_type_check CHECK (
    actor_type IN ('super_admin', 'muse_agent', 'system')
  );

ALTER TABLE public.media_audit_logs
  ADD CONSTRAINT media_audit_logs_status_check CHECK (
    status IN ('success', 'blocked', 'failed', 'warning')
  );

-- ============================================================================
-- 5. INDEXES FOR FAST MEDIA LIBRARY BROWSING, CLEANUP & AUDIT QUERIES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_media_assets_ws_library
  ON public.media_assets (workspace_id, deleted_at, storage_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_media_assets_ws_source
  ON public.media_assets (workspace_id, source_type, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_media_assets_ws_cleanup
  ON public.media_assets (workspace_id, protect_from_auto_delete, expires_at)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_media_audit_logs_ws_created
  ON public.media_audit_logs (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_media_audit_logs_asset
  ON public.media_audit_logs (media_asset_id, created_at DESC)
  WHERE media_asset_id IS NOT NULL;

-- ============================================================================
-- 6. PERMISSIONS & ROW LEVEL SECURITY (MATCHING MIGRATION 003 SUPER ADMIN MODEL)
-- ============================================================================
REVOKE ALL ON TABLE public.media_audit_logs FROM public, anon, authenticated;
GRANT ALL ON TABLE public.media_audit_logs TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.media_audit_logs TO authenticated;

ALTER TABLE public.media_audit_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS media_audit_logs_owner_select ON public.media_audit_logs;
DROP POLICY IF EXISTS media_audit_logs_owner_insert ON public.media_audit_logs;
DROP POLICY IF EXISTS media_audit_logs_owner_delete ON public.media_audit_logs;
DROP POLICY IF EXISTS "Workspace scoped media_audit_logs" ON public.media_audit_logs;

CREATE POLICY "Workspace scoped media_audit_logs" ON public.media_audit_logs
  FOR ALL TO authenticated
  USING (public.is_super_admin() AND workspace_id = public.current_workspace_id())
  WITH CHECK (public.is_super_admin() AND workspace_id = public.current_workspace_id());

COMMIT;
