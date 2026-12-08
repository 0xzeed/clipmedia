-- ============================================================================
-- ClipMedia — Migration 004: OAuth Token Lifecycle & Connection Statuses
-- ============================================================================
-- Non-destructive, idempotent migration expanding status CHECK constraints on
-- public.integration_configs and public.social_accounts to support accurate
-- OAuth token lifecycle states across YouTube, TikTok, Facebook, and Instagram.
--
-- Safe to re-run multiple times. Does NOT delete, reset, or alter existing rows.
-- ============================================================================

-- 1. Expand public.integration_configs.status CHECK constraint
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
      AND rel.relname = 'integration_configs'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~* '\mstatus\M'
  LOOP
    EXECUTE format('ALTER TABLE public.integration_configs DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE public.integration_configs
  ADD CONSTRAINT integration_configs_status_check CHECK (
    status IN (
      'Not Configured',
      'Configured',
      'Authorization Required',
      'Connected',
      'Refreshing Token',
      'Token Expired',
      'Reconnection Required',
      'Insufficient Permissions',
      'Approval Required',
      'Disabled',
      'Error'
    )
  );

-- 2. Expand public.social_accounts.connection_status CHECK constraint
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
      AND rel.relname = 'social_accounts'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ~* '\mconnection_status\M'
  LOOP
    EXECUTE format('ALTER TABLE public.social_accounts DROP CONSTRAINT IF EXISTS %I', constraint_rec.conname);
  END LOOP;
END $$;

ALTER TABLE public.social_accounts
  ADD CONSTRAINT social_accounts_connection_status_check CHECK (
    connection_status IN (
      'Connected',
      'Refreshing Token',
      'Token Expired',
      'Reconnection Required',
      'Insufficient Permissions',
      'Disconnected',
      'Approval Required',
      'Error'
    )
  );

-- 3. Helpful non-destructive indexes for proactive token expiration lookups
CREATE INDEX IF NOT EXISTS idx_oauth_credentials_expires_at
  ON public.oauth_credentials (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_oauth_credentials_social_account
  ON public.oauth_credentials (social_account_id);
