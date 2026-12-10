-- ============================================================================
-- ClipMedia — SETUP_DATABASE.sql
-- ============================================================================
-- Skrip inisialisasi lengkap untuk Supabase PostgreSQL.
-- Aman dijalankan berulang kali (idempotent) tanpa menghapus data yang ada.
-- Kompatibel dengan Supabase Publishable / Secret API Keys serta Legacy JWT Keys.
-- Tidak menyisipkan data demo atau kredensial media sosial apa pun.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 0. EXTENSIONS
-- ----------------------------------------------------------------------------
create extension if not exists "pgcrypto";
create extension if not exists "uuid-ossp";

-- ----------------------------------------------------------------------------
-- 1. WORKSPACES & PROFILES
-- ----------------------------------------------------------------------------
create table if not exists public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  slug text not null unique,
  owner_id uuid not null,
  is_primary boolean not null default false,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.workspaces add column if not exists is_primary boolean not null default false;
alter table public.workspaces add column if not exists archived_at timestamptz;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  workspace_id uuid references public.workspaces(id) on delete set null,
  full_name text not null check (char_length(full_name) between 1 and 120),
  email text not null unique,
  password_hash text,
  role text not null default 'super_admin' check (role in ('super_admin', 'admin', 'operator', 'disabled')),
  is_super_admin boolean not null default false,
  archived_at timestamptz,
  avatar_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.profiles add column if not exists password_hash text;
alter table public.profiles add column if not exists avatar_url text;
alter table public.profiles add column if not exists is_super_admin boolean not null default false;
alter table public.profiles add column if not exists archived_at timestamptz;

create index if not exists idx_profiles_workspace on public.profiles (workspace_id);
create index if not exists idx_profiles_active_role
  on public.profiles (role, is_super_admin)
  where archived_at is null;
create unique index if not exists ux_profiles_single_super_admin
  on public.profiles ((true))
  where (role = 'super_admin' or is_super_admin = true) and archived_at is null;
create unique index if not exists ux_workspaces_single_primary
  on public.workspaces ((true))
  where is_primary = true and archived_at is null;
create index if not exists idx_workspaces_active_primary
  on public.workspaces (is_primary)
  where archived_at is null;

-- ----------------------------------------------------------------------------
-- 2. DYNAMIC INTEGRATION CONFIGS (AES-256-GCM ENCRYPTED)
-- ----------------------------------------------------------------------------
create table if not exists public.integration_configs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'tiktok', 'facebook', 'instagram')),
  client_id_encrypted text,
  client_secret_encrypted text,
  client_id_masked text,
  client_secret_masked text,
  is_enabled boolean not null default false,
  status text not null default 'Not Configured' check (
    status in (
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
  ),
  scopes text[] not null default '{}',
  config_metadata jsonb not null default '{}'::jsonb,
  last_tested_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, platform)
);

create index if not exists idx_integration_configs_ws on public.integration_configs (workspace_id, platform);

-- ----------------------------------------------------------------------------
-- 3. SOCIAL MEDIA ACCOUNTS, ENCRYPTED OAUTH CREDENTIALS & PKCE STATES
-- ----------------------------------------------------------------------------
create table if not exists public.social_accounts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'tiktok', 'facebook', 'instagram')),
  platform_account_id text not null,
  username text,
  display_name text not null,
  profile_picture_url text,
  connection_status text not null default 'Connected' check (
    connection_status in (
      'Connected',
      'Refreshing Token',
      'Token Expired',
      'Reconnection Required',
      'Insufficient Permissions',
      'Disconnected',
      'Approval Required',
      'Error'
    )
  ),
  is_default boolean not null default false,
  token_expires_at timestamptz,
  last_synced_at timestamptz,
  last_error text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, platform, platform_account_id)
);

create index if not exists idx_social_accounts_ws_platform on public.social_accounts (workspace_id, platform, connection_status);

create table if not exists public.oauth_credentials (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  social_account_id uuid not null unique references public.social_accounts(id) on delete cascade,
  access_token_encrypted text not null,
  refresh_token_encrypted text,
  token_type text not null default 'Bearer',
  scope text,
  expires_at timestamptz,
  refresh_expires_at timestamptz,
  rotated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_oauth_credentials_ws on public.oauth_credentials (workspace_id);
create index if not exists idx_oauth_credentials_expires_at on public.oauth_credentials (expires_at) where expires_at is not null;

create table if not exists public.oauth_states (
  state text primary key,
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'tiktok', 'facebook', 'instagram')),
  code_verifier text not null,
  redirect_uri text not null,
  reconnect_account_id uuid references public.social_accounts(id) on delete set null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_oauth_states_expires on public.oauth_states (expires_at);

-- ----------------------------------------------------------------------------
-- 4. ACCOUNT GROUPS
-- ----------------------------------------------------------------------------
create table if not exists public.account_groups (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  description text,
  is_default boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, name)
);

create table if not exists public.account_group_members (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.account_groups(id) on delete cascade,
  social_account_id uuid not null references public.social_accounts(id) on delete cascade,
  created_at timestamptz not null default now(),
  unique (group_id, social_account_id)
);

create index if not exists idx_account_group_members_account on public.account_group_members (social_account_id);

-- ----------------------------------------------------------------------------
-- 5. TEMPORARY MEDIA ASSETS (CLOUDFLARE R2)
-- ----------------------------------------------------------------------------
create table if not exists public.media_assets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  storage_provider text not null default 'r2' check (storage_provider in ('r2', 'local_preview')),
  object_key text not null unique,
  original_filename text not null,
  mime_type text not null,
  file_size_bytes bigint not null check (file_size_bytes > 0),
  sha256_hash text not null,
  duration_seconds numeric(10, 2),
  width integer,
  height integer,
  source_type text not null default 'manual' check (source_type in ('manual', 'muse_agent', 'remote_url')),
  source_url text,
  retention_hours integer not null default 168 check (retention_hours >= 1),
  expires_at timestamptz,
  status text not null default 'pending_upload' check (
    status in ('pending_upload', 'ready', 'in_use', 'deleted', 'failed')
  ),
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_media_assets_workspace_hash on public.media_assets (workspace_id, sha256_hash);
create index if not exists idx_media_assets_cleanup on public.media_assets (status, expires_at) where deleted_at is null;

-- ----------------------------------------------------------------------------
-- 6. POSTS, TARGETS, PUBLISH JOBS, ATTEMPTS & LOGS
-- ----------------------------------------------------------------------------
create table if not exists public.posts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  media_asset_id uuid not null references public.media_assets(id) on delete restrict,
  title text not null check (char_length(title) between 1 and 220),
  universal_caption text not null default '',
  hashtags text not null default '',
  tags text not null default '',
  instructions jsonb not null default '{}'::jsonb,
  source_type text not null default 'manual' check (source_type in ('manual', 'muse_agent')),
  schedule_mode text not null default 'now' check (schedule_mode in ('now', 'scheduled', 'draft', 'bulk')),
  scheduled_at timestamptz,
  idempotency_key text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, idempotency_key)
);

alter table public.posts add column if not exists tags text not null default '';
alter table public.posts add column if not exists instructions jsonb not null default '{}'::jsonb;

create index if not exists idx_posts_workspace_created on public.posts (workspace_id, created_at desc);

create table if not exists public.post_targets (
  id uuid primary key default gen_random_uuid(),
  post_id uuid not null references public.posts(id) on delete cascade,
  social_account_id uuid not null references public.social_accounts(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'tiktok', 'facebook', 'instagram')),
  custom_caption text,
  custom_title text,
  privacy_status text not null default 'public' check (privacy_status in ('public', 'unlisted', 'private', 'followers_only')),
  platform_options jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (post_id, social_account_id)
);

create table if not exists public.publish_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  post_id uuid not null references public.posts(id) on delete cascade,
  post_target_id uuid not null references public.post_targets(id) on delete cascade,
  media_asset_id uuid not null references public.media_assets(id) on delete restrict,
  social_account_id uuid not null references public.social_accounts(id) on delete cascade,
  platform text not null check (platform in ('youtube', 'tiktok', 'facebook', 'instagram')),
  status text not null default 'Queued' check (
    status in (
      'Draft',
      'Queued',
      'Scheduled',
      'Uploading',
      'Processing',
      'Published',
      'Failed',
      'Cancelled',
      'Action Required'
    )
  ),
  progress_pct integer not null default 0 check (progress_pct between 0 and 100),
  idempotency_key text not null unique,
  retry_count integer not null default 0 check (retry_count >= 0),
  max_retries integer not null default 3 check (max_retries >= 0),
  scheduled_for timestamptz not null default now(),
  next_retry_at timestamptz,
  locked_at timestamptz,
  locked_by text,
  started_at timestamptz,
  completed_at timestamptz,
  duration_ms integer,
  platform_post_id text,
  published_url text,
  error_code text,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_publish_jobs_queue on public.publish_jobs (workspace_id, status, scheduled_for, next_retry_at);
create index if not exists idx_publish_jobs_media on public.publish_jobs (media_asset_id, status);
create index if not exists idx_publish_jobs_lock on public.publish_jobs (status, locked_at) where status in ('Queued', 'Scheduled', 'Uploading', 'Processing');

create table if not exists public.publish_attempts (
  id uuid primary key default gen_random_uuid(),
  publish_job_id uuid not null references public.publish_jobs(id) on delete cascade,
  attempt_number integer not null check (attempt_number >= 1),
  status text not null check (status in ('Uploading', 'Processing', 'Published', 'Failed', 'Action Required')),
  http_status integer,
  error_code text,
  error_message text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create index if not exists idx_publish_attempts_job on public.publish_attempts (publish_job_id, attempt_number);

create table if not exists public.publish_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  publish_job_id uuid not null references public.publish_jobs(id) on delete cascade,
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  message text not null,
  context jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_publish_logs_job on public.publish_logs (publish_job_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 7. MUSE AI AGENT API KEYS & ACTIVITY LOGS
-- ----------------------------------------------------------------------------
create table if not exists public.api_keys (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null,
  key_prefix text not null,
  key_hash text not null unique,
  permissions text[] not null default '{media:write,publish:write,jobs:read,history:read}',
  allowed_group_ids uuid[] not null default '{}',
  rate_limit_per_min integer not null default 60 check (rate_limit_per_min between 1 and 10000),
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists idx_api_keys_workspace on public.api_keys (workspace_id, revoked_at);
create index if not exists idx_api_keys_ws_status on public.api_keys (workspace_id, revoked_at, expires_at);
create index if not exists idx_api_keys_ws_created on public.api_keys (workspace_id, created_at desc);

create table if not exists public.api_activity_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  api_key_id uuid references public.api_keys(id) on delete set null,
  api_key_name text,
  api_key_prefix text,
  method text not null,
  path text not null,
  status_code integer not null,
  ip_address text,
  duration_ms integer,
  error_message text,
  created_at timestamptz not null default now()
);

alter table public.api_activity_logs add column if not exists api_key_name text;
alter table public.api_activity_logs add column if not exists api_key_prefix text;

create index if not exists idx_api_activity_logs_ws on public.api_activity_logs (workspace_id, created_at desc);
create index if not exists idx_api_activity_logs_key_id on public.api_activity_logs (api_key_id) where api_key_id is not null;

create or replace function public.preserve_api_key_audit_snapshot()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.api_activity_logs
  set
    api_key_name = coalesce(api_key_name, old.name),
    api_key_prefix = coalesce(api_key_prefix, old.key_prefix)
  where api_key_id = old.id;
  return old;
end;
$$;

drop trigger if exists trg_api_keys_preserve_audit_snapshot on public.api_keys;
create trigger trg_api_keys_preserve_audit_snapshot
  before delete on public.api_keys
  for each row execute function public.preserve_api_key_audit_snapshot();

-- ----------------------------------------------------------------------------
-- 8. OUTBOUND SIGNED WEBHOOKS
-- ----------------------------------------------------------------------------
create table if not exists public.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null,
  url text not null,
  secret_encrypted text not null,
  secret_masked text not null default '',
  events text[] not null default '{publishing.completed,publishing.failed,publishing.partially_completed,account.disconnected,scheduled.created}',
  is_enabled boolean not null default true,
  last_delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.webhook_endpoints add column if not exists secret_masked text not null default '';

create table if not exists public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  webhook_endpoint_id uuid not null references public.webhook_endpoints(id) on delete cascade,
  event_type text not null,
  payload jsonb not null,
  response_status integer,
  response_body text,
  success boolean not null default false,
  attempt_count integer not null default 1,
  delivered_at timestamptz not null default now()
);

create index if not exists idx_webhook_deliveries_endpoint on public.webhook_deliveries (webhook_endpoint_id, delivered_at desc);

-- ----------------------------------------------------------------------------
-- 9. CAPTION TEMPLATES & WORKSPACE SETTINGS
-- ----------------------------------------------------------------------------
create table if not exists public.caption_templates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null,
  caption_body text not null default '',
  hashtags text not null default '',
  platform text not null default 'all' check (platform in ('all', 'youtube', 'tiktok', 'facebook', 'instagram')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.app_settings (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  app_name text not null default 'ClipMedia',
  production_url text,
  timezone text not null default 'Asia/Jakarta',
  default_publish_interval_minutes integer not null default 30 check (default_publish_interval_minutes between 1 and 1440),
  default_account_group_id uuid references public.account_groups(id) on delete set null,
  default_max_retries integer not null default 3 check (default_max_retries between 0 and 10),
  retry_backoff_seconds integer not null default 60 check (retry_backoff_seconds between 10 and 3600),
  default_retention_hours integer not null default 168 check (default_retention_hours between 1 and 720),
  failed_retention_hours integer not null default 168 check (failed_retention_hours between 1 and 720),
  auto_cleanup_enabled boolean not null default true,
  theme_mode text not null default 'dark' check (theme_mode in ('light', 'dark')),
  public_registration_enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

alter table public.app_settings add column if not exists production_url text;
alter table public.app_settings alter column app_name set default 'ClipMedia';

update public.app_settings
set public_registration_enabled = false
where public_registration_enabled is distinct from false;

alter table public.app_settings
  drop constraint if exists app_settings_public_registration_disabled;

alter table public.app_settings
  add constraint app_settings_public_registration_disabled
  check (public_registration_enabled = false);

-- ----------------------------------------------------------------------------
-- 9B. TELEGRAM BOT OUTGOING NOTIFICATIONS & LOGS (SHARED WITH MUSE AGENT)
-- ----------------------------------------------------------------------------
create table if not exists public.telegram_configs (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  bot_token_encrypted text,
  bot_token_masked text,
  chat_id text,
  bot_username text,
  bot_name text,
  chat_title text,
  is_enabled boolean not null default false,
  connection_status text not null default 'Not Configured' check (
    connection_status in ('Not Configured', 'Configured', 'Connected', 'Disabled', 'Error')
  ),
  notifications jsonb not null default '{"video_received":true,"publishing_scheduled":true,"publishing_started":true,"publishing_successful":true,"publishing_failed":true,"published_post_links":true,"batch_summary":true}'::jsonb,
  last_tested_at timestamptz,
  last_notified_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.telegram_notification_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  event_type text not null,
  chat_id text,
  message_preview text not null,
  status text not null check (status in ('success', 'failed', 'skipped')),
  telegram_message_id text,
  http_status integer,
  error_message text,
  created_at timestamptz not null default now()
);

create index if not exists idx_telegram_logs_ws_created on public.telegram_notification_logs (workspace_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 10. TRIGGERS & LIFECYCLE FUNCTIONS
-- ----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists trg_workspaces_updated_at on public.workspaces;
create trigger trg_workspaces_updated_at before update on public.workspaces
  for each row execute function public.set_updated_at();

drop trigger if exists trg_profiles_updated_at on public.profiles;
create trigger trg_profiles_updated_at before update on public.profiles
  for each row execute function public.set_updated_at();

drop trigger if exists trg_integration_configs_updated_at on public.integration_configs;
create trigger trg_integration_configs_updated_at before update on public.integration_configs
  for each row execute function public.set_updated_at();

drop trigger if exists trg_social_accounts_updated_at on public.social_accounts;
create trigger trg_social_accounts_updated_at before update on public.social_accounts
  for each row execute function public.set_updated_at();

drop trigger if exists trg_oauth_credentials_updated_at on public.oauth_credentials;
create trigger trg_oauth_credentials_updated_at before update on public.oauth_credentials
  for each row execute function public.set_updated_at();

drop trigger if exists trg_account_groups_updated_at on public.account_groups;
create trigger trg_account_groups_updated_at before update on public.account_groups
  for each row execute function public.set_updated_at();

drop trigger if exists trg_media_assets_updated_at on public.media_assets;
create trigger trg_media_assets_updated_at before update on public.media_assets
  for each row execute function public.set_updated_at();

drop trigger if exists trg_posts_updated_at on public.posts;
create trigger trg_posts_updated_at before update on public.posts
  for each row execute function public.set_updated_at();

drop trigger if exists trg_publish_jobs_updated_at on public.publish_jobs;
create trigger trg_publish_jobs_updated_at before update on public.publish_jobs
  for each row execute function public.set_updated_at();

drop trigger if exists trg_webhook_endpoints_updated_at on public.webhook_endpoints;
create trigger trg_webhook_endpoints_updated_at before update on public.webhook_endpoints
  for each row execute function public.set_updated_at();

drop trigger if exists trg_caption_templates_updated_at on public.caption_templates;
create trigger trg_caption_templates_updated_at before update on public.caption_templates
  for each row execute function public.set_updated_at();

drop trigger if exists trg_app_settings_updated_at on public.app_settings;
create trigger trg_app_settings_updated_at before update on public.app_settings
  for each row execute function public.set_updated_at();

drop trigger if exists trg_telegram_configs_updated_at on public.telegram_configs;
create trigger trg_telegram_configs_updated_at before update on public.telegram_configs
  for each row execute function public.set_updated_at();

create or replace function public.bootstrap_workspace_defaults()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.app_settings (workspace_id, app_name, timezone, public_registration_enabled)
  values (new.id, 'ClipMedia', 'Asia/Jakarta', false)
  on conflict (workspace_id) do nothing;

  insert into public.integration_configs (workspace_id, platform, is_enabled, status, scopes)
  values
    (new.id, 'youtube', false, 'Not Configured', array['https://www.googleapis.com/auth/youtube.upload', 'https://www.googleapis.com/auth/youtube.readonly']),
    (new.id, 'tiktok', false, 'Not Configured', array['user.info.basic', 'video.publish', 'video.upload']),
    (new.id, 'facebook', false, 'Not Configured', array['pages_show_list', 'pages_read_engagement', 'pages_manage_posts']),
    (new.id, 'instagram', false, 'Not Configured', array['instagram_basic', 'instagram_content_publish', 'pages_show_list'])
  on conflict (workspace_id, platform) do nothing;

  return new;
end;
$$;

drop trigger if exists trg_bootstrap_workspace_defaults on public.workspaces;
create trigger trg_bootstrap_workspace_defaults
  after insert on public.workspaces
  for each row execute function public.bootstrap_workspace_defaults();

-- ----------------------------------------------------------------------------
-- 11. ROW LEVEL SECURITY (RLS) POLICIES (IDEMPOTENT)
-- ----------------------------------------------------------------------------
alter table public.workspaces enable row level security;
alter table public.profiles enable row level security;
alter table public.integration_configs enable row level security;
alter table public.social_accounts enable row level security;
alter table public.oauth_credentials enable row level security;
alter table public.oauth_states enable row level security;
alter table public.account_groups enable row level security;
alter table public.account_group_members enable row level security;
alter table public.media_assets enable row level security;
alter table public.posts enable row level security;
alter table public.post_targets enable row level security;
alter table public.publish_jobs enable row level security;
alter table public.publish_attempts enable row level security;
alter table public.publish_logs enable row level security;
alter table public.api_keys enable row level security;
alter table public.api_activity_logs enable row level security;
alter table public.webhook_endpoints enable row level security;
alter table public.webhook_deliveries enable row level security;
alter table public.caption_templates enable row level security;
alter table public.app_settings enable row level security;
alter table public.telegram_configs enable row level security;
alter table public.telegram_notification_logs enable row level security;

create or replace function public.is_super_admin()
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1
    from public.profiles p
    inner join public.workspaces w on w.id = p.workspace_id
    where p.id = auth.uid()
      and p.archived_at is null
      and w.archived_at is null
      and (p.role = 'super_admin' or p.is_super_admin = true)
  );
$$;

create or replace function public.current_workspace_id()
returns uuid
language sql
stable
security definer
set search_path = public, auth
as $$
  select p.workspace_id
  from public.profiles p
  inner join public.workspaces w on w.id = p.workspace_id
  where p.id = auth.uid()
    and p.archived_at is null
    and w.archived_at is null
    and (p.role = 'super_admin' or p.is_super_admin = true)
  limit 1;
$$;

grant usage on schema public to authenticated, service_role;

revoke all on table public.workspaces from public, anon, authenticated;
revoke all on table public.profiles from public, anon, authenticated;
revoke all on table public.integration_configs from public, anon, authenticated;
revoke all on table public.social_accounts from public, anon, authenticated;
revoke all on table public.oauth_credentials from public, anon, authenticated;
revoke all on table public.oauth_states from public, anon, authenticated;
revoke all on table public.account_groups from public, anon, authenticated;
revoke all on table public.account_group_members from public, anon, authenticated;
revoke all on table public.media_assets from public, anon, authenticated;
revoke all on table public.posts from public, anon, authenticated;
revoke all on table public.post_targets from public, anon, authenticated;
revoke all on table public.publish_jobs from public, anon, authenticated;
revoke all on table public.publish_attempts from public, anon, authenticated;
revoke all on table public.publish_logs from public, anon, authenticated;
revoke all on table public.api_keys from public, anon, authenticated;
revoke all on table public.api_activity_logs from public, anon, authenticated;
revoke all on table public.webhook_endpoints from public, anon, authenticated;
revoke all on table public.webhook_deliveries from public, anon, authenticated;
revoke all on table public.caption_templates from public, anon, authenticated;
revoke all on table public.app_settings from public, anon, authenticated;
revoke all on table public.telegram_configs from public, anon, authenticated;
revoke all on table public.telegram_notification_logs from public, anon, authenticated;

grant all on table public.workspaces to service_role;
grant all on table public.profiles to service_role;
grant all on table public.integration_configs to service_role;
grant all on table public.social_accounts to service_role;
grant all on table public.oauth_credentials to service_role;
grant all on table public.oauth_states to service_role;
grant all on table public.account_groups to service_role;
grant all on table public.account_group_members to service_role;
grant all on table public.media_assets to service_role;
grant all on table public.posts to service_role;
grant all on table public.post_targets to service_role;
grant all on table public.publish_jobs to service_role;
grant all on table public.publish_attempts to service_role;
grant all on table public.publish_logs to service_role;
grant all on table public.api_keys to service_role;
grant all on table public.api_activity_logs to service_role;
grant all on table public.webhook_endpoints to service_role;
grant all on table public.webhook_deliveries to service_role;
grant all on table public.caption_templates to service_role;
grant all on table public.app_settings to service_role;
grant all on table public.telegram_configs to service_role;
grant all on table public.telegram_notification_logs to service_role;

grant select on table public.workspaces to authenticated;
grant select on table public.profiles to authenticated;
-- integration_configs: backend service_role only.
grant select, insert, update, delete on table public.social_accounts to authenticated;
grant select, insert, update, delete on table public.account_groups to authenticated;
grant select, insert, update, delete on table public.account_group_members to authenticated;
grant select, insert, update, delete on table public.media_assets to authenticated;
grant select, insert, update, delete on table public.posts to authenticated;
grant select, insert, update, delete on table public.post_targets to authenticated;
grant select, insert, update, delete on table public.publish_jobs to authenticated;
grant select on table public.publish_attempts to authenticated;
grant select on table public.publish_logs to authenticated;
grant select, insert, update, delete on table public.api_keys to authenticated;
-- webhook_endpoints: backend service_role only.
grant select, insert, update, delete on table public.caption_templates to authenticated;
grant select, insert, update, delete on table public.app_settings to authenticated;
grant select on table public.webhook_deliveries to authenticated;
grant select on table public.api_activity_logs to authenticated;
grant select on table public.telegram_notification_logs to authenticated;

grant execute on function public.is_super_admin() to authenticated, service_role;
grant execute on function public.current_workspace_id() to authenticated, service_role;

drop policy if exists "Workspace isolation" on public.workspaces;
create policy "Workspace isolation" on public.workspaces
  for all to authenticated
  using (public.is_super_admin() and id = public.current_workspace_id())
  with check (public.is_super_admin() and id = public.current_workspace_id());

drop policy if exists "Profile self access" on public.profiles;
create policy "Profile self access" on public.profiles
  for all to authenticated
  using (
    public.is_super_admin()
    and (id = auth.uid() or workspace_id = public.current_workspace_id())
  )
  with check (
    public.is_super_admin()
    and (id = auth.uid() or workspace_id = public.current_workspace_id())
  );

drop policy if exists "Workspace scoped integration_configs" on public.integration_configs;
create policy "Workspace scoped integration_configs" on public.integration_configs
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped social_accounts" on public.social_accounts;
create policy "Workspace scoped social_accounts" on public.social_accounts
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Service role only oauth_credentials" on public.oauth_credentials;
create policy "Service role only oauth_credentials" on public.oauth_credentials
  for all
  using (false)
  with check (false);

drop policy if exists "Service role only oauth_states" on public.oauth_states;
create policy "Service role only oauth_states" on public.oauth_states
  for all
  using (false)
  with check (false);

drop policy if exists "Workspace scoped account_groups" on public.account_groups;
create policy "Workspace scoped account_groups" on public.account_groups
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped account_group_members" on public.account_group_members;
create policy "Workspace scoped account_group_members" on public.account_group_members
  for all to authenticated
  using (
    public.is_super_admin()
    and exists (
      select 1 from public.account_groups g
      where g.id = group_id and g.workspace_id = public.current_workspace_id()
    )
  )
  with check (
    public.is_super_admin()
    and exists (
      select 1 from public.account_groups g
      where g.id = group_id and g.workspace_id = public.current_workspace_id()
    )
  );

drop policy if exists "Workspace scoped media_assets" on public.media_assets;
create policy "Workspace scoped media_assets" on public.media_assets
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped posts" on public.posts;
create policy "Workspace scoped posts" on public.posts
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped post_targets" on public.post_targets;
create policy "Workspace scoped post_targets" on public.post_targets
  for all to authenticated
  using (
    public.is_super_admin()
    and exists (
      select 1 from public.posts p
      where p.id = post_id and p.workspace_id = public.current_workspace_id()
    )
  )
  with check (
    public.is_super_admin()
    and exists (
      select 1 from public.posts p
      where p.id = post_id and p.workspace_id = public.current_workspace_id()
    )
  );

drop policy if exists "Workspace scoped publish_jobs" on public.publish_jobs;
create policy "Workspace scoped publish_jobs" on public.publish_jobs
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped publish_attempts" on public.publish_attempts;
create policy "Workspace scoped publish_attempts" on public.publish_attempts
  for all to authenticated
  using (
    public.is_super_admin()
    and exists (
      select 1 from public.publish_jobs j
      where j.id = publish_job_id and j.workspace_id = public.current_workspace_id()
    )
  )
  with check (
    public.is_super_admin()
    and exists (
      select 1 from public.publish_jobs j
      where j.id = publish_job_id and j.workspace_id = public.current_workspace_id()
    )
  );

drop policy if exists "Workspace scoped publish_logs" on public.publish_logs;
create policy "Workspace scoped publish_logs" on public.publish_logs
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Super Admin API key management" on public.api_keys;
drop policy if exists "Workspace scoped api_keys" on public.api_keys;
drop policy if exists "Super admin select api_keys" on public.api_keys;
drop policy if exists "Super admin insert api_keys" on public.api_keys;
drop policy if exists "Super admin update api_keys" on public.api_keys;
drop policy if exists "Super admin delete inactive api_keys" on public.api_keys;

create policy "Super admin select api_keys" on public.api_keys
  for select to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id());

create policy "Super admin insert api_keys" on public.api_keys
  for insert to authenticated
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

create policy "Super admin update api_keys" on public.api_keys
  for update to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

create policy "Super admin delete inactive api_keys" on public.api_keys
  for delete to authenticated
  using (
    public.is_super_admin()
    and workspace_id = public.current_workspace_id()
    and (revoked_at is not null or (expires_at is not null and expires_at <= now()))
  );

drop policy if exists "Workspace scoped api_activity_logs" on public.api_activity_logs;
drop policy if exists "Super admin select api_activity_logs" on public.api_activity_logs;
drop policy if exists "Super admin insert api_activity_logs" on public.api_activity_logs;

create policy "Super admin select api_activity_logs" on public.api_activity_logs
  for select to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id());

create policy "Super admin insert api_activity_logs" on public.api_activity_logs
  for insert to authenticated
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped webhook_endpoints" on public.webhook_endpoints;
create policy "Workspace scoped webhook_endpoints" on public.webhook_endpoints
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped webhook_deliveries" on public.webhook_deliveries;
create policy "Workspace scoped webhook_deliveries" on public.webhook_deliveries
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped caption_templates" on public.caption_templates;
create policy "Workspace scoped caption_templates" on public.caption_templates
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Workspace scoped app_settings" on public.app_settings;
create policy "Workspace scoped app_settings" on public.app_settings
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Service role only telegram_configs" on public.telegram_configs;
create policy "Service role only telegram_configs" on public.telegram_configs
  for all
  using (false)
  with check (false);

drop policy if exists "Workspace scoped telegram_notification_logs" on public.telegram_notification_logs;
drop policy if exists "Super admin select telegram_notification_logs" on public.telegram_notification_logs;
drop policy if exists "Super admin insert telegram_notification_logs" on public.telegram_notification_logs;

create policy "Super admin select telegram_notification_logs" on public.telegram_notification_logs
  for select to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id());

create policy "Super admin insert telegram_notification_logs" on public.telegram_notification_logs
  for insert to authenticated
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

drop policy if exists "Guard active API keys" on public.api_keys;
create policy "Guard active API keys" on public.api_keys
  as restrictive
  for delete to authenticated
  using (revoked_at is not null or (expires_at is not null and expires_at <= now()));

-- ----------------------------------------------------------------------------
-- 12. DURABLE QUEUE FUNCTIONS, STALE RECOVERY & HOUSEKEEPING
-- ----------------------------------------------------------------------------
create or replace function public.claim_next_publish_jobs(
  p_worker_id text,
  p_batch_size integer default 5
)
returns setof public.publish_jobs
language plpgsql
security definer
set search_path = public
as $$
begin
  return query
  with candidates as (
    select id
    from public.publish_jobs
    where status in ('Queued', 'Scheduled')
      and scheduled_for <= now()
      and (next_retry_at is null or next_retry_at <= now())
      and (locked_at is null or locked_at < now() - interval '5 minutes')
    order by scheduled_for asc, created_at asc
    limit greatest(1, least(p_batch_size, 50))
    for update skip locked
  )
  update public.publish_jobs j
  set
    status = 'Uploading',
    progress_pct = 20,
    locked_at = now(),
    locked_by = p_worker_id,
    started_at = coalesce(j.started_at, now()),
    updated_at = now()
  from candidates c
  where j.id = c.id
  returning j.*;
end;
$$;

create or replace function public.recover_stale_publish_jobs()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  recovered_count integer;
begin
  with stale as (
    update public.publish_jobs
    set
      status = case when retry_count < max_retries then 'Queued' else 'Failed' end,
      retry_count = retry_count + 1,
      locked_at = null,
      locked_by = null,
      error_code = 'STALE_WORKER_LOCK',
      error_message = 'Job melewati batas waktu eksekusi worker dan dipulihkan otomatis.',
      next_retry_at = now() + interval '1 minute',
      updated_at = now()
    where status in ('Uploading', 'Processing')
      and locked_at < now() - interval '10 minutes'
    returning id
  )
  select count(*) into recovered_count from stale;

  return recovered_count;
end;
$$;

create or replace function public.cleanup_expired_oauth_states()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  deleted_count integer;
begin
  with deleted as (
    delete from public.oauth_states
    where expires_at < now()
    returning state
  )
  select count(*) into deleted_count from deleted;

  return deleted_count;
end;
$$;

revoke all on function public.is_super_admin() from public, anon;
revoke all on function public.current_workspace_id() from public, anon;
revoke all on function public.claim_next_publish_jobs(text, integer) from public, anon, authenticated;
revoke all on function public.recover_stale_publish_jobs() from public, anon, authenticated;
revoke all on function public.cleanup_expired_oauth_states() from public, anon, authenticated;
revoke all on function public.preserve_api_key_audit_snapshot() from public, anon, authenticated;
revoke all on function public.set_updated_at() from public, anon, authenticated;
revoke all on function public.bootstrap_workspace_defaults() from public, anon, authenticated;

grant execute on function public.is_super_admin() to authenticated, service_role;
grant execute on function public.current_workspace_id() to authenticated, service_role;
grant execute on function public.claim_next_publish_jobs(text, integer) to service_role;
grant execute on function public.recover_stale_publish_jobs() to service_role;
grant execute on function public.cleanup_expired_oauth_states() to service_role;

-- ----------------------------------------------------------------------------
-- 13. CLIPMEDIA V2 EXTENSIONS (AI AGENTS, MULTI-ACCOUNT ARCHIVING, AUDIT)
-- ----------------------------------------------------------------------------
create table if not exists public.ai_agents (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 100),
  slug text not null check (char_length(btrim(slug)) between 1 and 80),
  description text not null default '',
  agent_type text not null default 'muse_ai' check (
    agent_type in ('muse_ai', 'custom_agent', 'external_automation')
  ),
  avatar_icon text not null default 'bot',
  is_enabled boolean not null default true,
  allowed_group_ids uuid[] not null default '{}',
  allowed_account_ids uuid[] not null default '{}',
  permissions text[] not null default '{media:write,publish:write,accounts:read,jobs:read,history:read}',
  approval_required boolean not null default true,
  last_activity_at timestamptz,
  last_heartbeat_at timestamptz,
  telegram_routing_metadata jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, slug)
);

create index if not exists idx_ai_agents_ws_active
  on public.ai_agents (workspace_id, archived_at, is_enabled, created_at desc);

drop trigger if exists trg_ai_agents_updated_at on public.ai_agents;
create trigger trg_ai_agents_updated_at
  before update on public.ai_agents
  for each row execute function public.set_updated_at();

alter table public.social_accounts add column if not exists archived_at timestamptz;
alter table public.account_groups add column if not exists archived_at timestamptz;
alter table public.api_keys add column if not exists agent_id uuid references public.ai_agents(id) on delete set null;
alter table public.api_activity_logs add column if not exists agent_id uuid references public.ai_agents(id) on delete set null;
alter table public.api_activity_logs add column if not exists agent_name text;
alter table public.media_assets add column if not exists agent_id uuid references public.ai_agents(id) on delete set null;
alter table public.media_assets add column if not exists api_key_id uuid references public.api_keys(id) on delete set null;
alter table public.posts add column if not exists agent_id uuid references public.ai_agents(id) on delete set null;
alter table public.posts add column if not exists api_key_id uuid references public.api_keys(id) on delete set null;
alter table public.publish_jobs add column if not exists agent_id uuid references public.ai_agents(id) on delete set null;

create index if not exists idx_social_accounts_ws_active
  on public.social_accounts (workspace_id, platform, archived_at) where archived_at is null;
create index if not exists idx_account_groups_ws_active
  on public.account_groups (workspace_id, archived_at) where archived_at is null;
create index if not exists idx_api_keys_agent
  on public.api_keys (workspace_id, agent_id) where agent_id is not null;
create index if not exists idx_media_assets_ws_agent
  on public.media_assets (workspace_id, agent_id, created_at desc) where deleted_at is null;
create index if not exists idx_posts_ws_agent
  on public.posts (workspace_id, agent_id, created_at desc);
create index if not exists idx_publish_jobs_ws_agent
  on public.publish_jobs (workspace_id, agent_id, created_at desc);

revoke all on table public.ai_agents from public, anon, authenticated;
grant all on table public.ai_agents to service_role;
grant select, insert, update, delete on table public.ai_agents to authenticated;

alter table public.ai_agents enable row level security;

drop policy if exists "Workspace scoped ai_agents" on public.ai_agents;
create policy "Workspace scoped ai_agents" on public.ai_agents
  for all to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id())
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

-- ----------------------------------------------------------------------------
-- 14. PHASE 3: TELEGRAM MULTI-AGENT ROUTER & PERSISTENT AGENT TASK QUEUE
-- ----------------------------------------------------------------------------
create table if not exists public.telegram_router_configs (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  is_enabled boolean not null default false,
  webhook_secret_encrypted text,
  webhook_secret_masked text,
  webhook_secret_hash text,
  webhook_url text,
  webhook_registered boolean not null default false,
  webhook_registered_at timestamptz,
  allowed_chat_ids text[] not null default '{}',
  allowed_user_ids text[] not null default '{}',
  default_agent_id uuid references public.ai_agents(id) on delete set null,
  context_message_limit integer not null default 12 check (context_message_limit between 2 and 50),
  approval_ttl_minutes integer not null default 60 check (approval_ttl_minutes between 5 and 1440),
  task_lease_seconds integer not null default 300 check (task_lease_seconds between 30 and 3600),
  max_task_attempts integer not null default 3 check (max_task_attempts between 1 and 10),
  last_update_id bigint,
  last_update_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_telegram_router_configs_updated_at on public.telegram_router_configs;
create trigger trg_telegram_router_configs_updated_at
  before update on public.telegram_router_configs
  for each row execute function public.set_updated_at();

create table if not exists public.telegram_update_dedup (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  update_id bigint not null,
  chat_id text,
  telegram_user_id text,
  update_type text not null default 'message',
  processed_at timestamptz not null default now(),
  primary key (workspace_id, update_id)
);

create index if not exists idx_telegram_update_dedup_processed
  on public.telegram_update_dedup (workspace_id, processed_at desc);

create table if not exists public.telegram_conversation_sessions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  telegram_chat_id text not null,
  telegram_user_id text not null,
  agent_id uuid not null references public.ai_agents(id) on delete cascade,
  status text not null default 'active' check (status in ('active', 'reset', 'archived')),
  summary text not null default '',
  message_count integer not null default 0,
  last_message_at timestamptz,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists uq_tg_conv_session_active
  on public.telegram_conversation_sessions (workspace_id, telegram_chat_id, telegram_user_id, agent_id)
  where status = 'active';

create index if not exists idx_tg_conv_sessions_agent
  on public.telegram_conversation_sessions (workspace_id, agent_id, status, updated_at desc);

drop trigger if exists trg_tg_conv_sessions_updated_at on public.telegram_conversation_sessions;
create trigger trg_tg_conv_sessions_updated_at
  before update on public.telegram_conversation_sessions
  for each row execute function public.set_updated_at();

create table if not exists public.telegram_chat_states (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  telegram_chat_id text not null,
  telegram_user_id text not null,
  active_agent_id uuid references public.ai_agents(id) on delete set null,
  active_session_id uuid references public.telegram_conversation_sessions(id) on delete set null,
  pending_action text,
  last_menu_message_id bigint,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, telegram_chat_id, telegram_user_id)
);

create table if not exists public.telegram_conversation_messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  session_id uuid not null references public.telegram_conversation_sessions(id) on delete cascade,
  agent_id uuid not null references public.ai_agents(id) on delete cascade,
  role text not null check (role in ('user', 'agent', 'system')),
  content text not null default '',
  telegram_chat_id text,
  telegram_message_id bigint,
  reply_to_message_id bigint,
  task_id uuid,
  attachments jsonb not null default '[]'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_tg_conv_msgs_session
  on public.telegram_conversation_messages (session_id, created_at desc);

create index if not exists idx_tg_conv_msgs_reply_lookup
  on public.telegram_conversation_messages (workspace_id, telegram_chat_id, telegram_message_id)
  where telegram_message_id is not null;

create table if not exists public.agent_tasks (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  agent_id uuid not null references public.ai_agents(id) on delete cascade,
  session_id uuid references public.telegram_conversation_sessions(id) on delete set null,
  source text not null default 'telegram' check (source in ('telegram', 'admin_ui', 'api', 'system')),
  task_type text not null default 'chat',
  telegram_chat_id text,
  telegram_user_id text,
  telegram_message_id bigint,
  telegram_progress_message_id bigint,
  instruction text not null,
  attachments jsonb not null default '[]'::jsonb,
  context_snapshot jsonb not null default '[]'::jsonb,
  status text not null default 'pending' check (
    status in ('pending', 'claimed', 'processing', 'waiting_for_input', 'waiting_for_approval', 'completed', 'failed', 'cancelled')
  ),
  priority integer not null default 50 check (priority between 1 and 100),
  attempt_count integer not null default 0,
  max_attempts integer not null default 3 check (max_attempts between 1 and 10),
  claimed_by text,
  claimed_at timestamptz,
  lease_expires_at timestamptz,
  lease_token uuid,
  lease_version integer not null default 0,
  progress_pct integer not null default 0 check (progress_pct between 0 and 100),
  progress_message text,
  result_text text,
  result_payload jsonb not null default '{}'::jsonb,
  error_code text,
  error_message text,
  idempotency_key text,
  started_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists uq_agent_tasks_idempotency
  on public.agent_tasks (workspace_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists idx_agent_tasks_claim_queue
  on public.agent_tasks (workspace_id, agent_id, status, priority desc, created_at asc);

create index if not exists idx_agent_tasks_lease_expiry
  on public.agent_tasks (workspace_id, agent_id, lease_expires_at)
  where status in ('claimed', 'processing');

drop trigger if exists trg_agent_tasks_updated_at on public.agent_tasks;
create trigger trg_agent_tasks_updated_at
  before update on public.agent_tasks
  for each row execute function public.set_updated_at();

create table if not exists public.telegram_publishing_approvals (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  agent_id uuid not null references public.ai_agents(id) on delete cascade,
  task_id uuid references public.agent_tasks(id) on delete set null,
  media_asset_id uuid not null references public.media_assets(id) on delete restrict,
  telegram_chat_id text not null,
  telegram_user_id text,
  telegram_message_id bigint,
  caption text not null default '',
  hashtags text not null default '',
  account_ids uuid[] not null default '{}',
  schedule_mode text not null default 'now' check (schedule_mode in ('now', 'scheduled')),
  scheduled_at timestamptz,
  privacy_status text not null default 'public',
  payload_hash text not null,
  status text not null default 'pending' check (status in ('pending', 'processing', 'approved', 'rejected', 'expired', 'failed')),
  expires_at timestamptz not null,
  decided_by_telegram_user_id text,
  decided_at timestamptz,
  post_id uuid references public.posts(id) on delete set null,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_tg_approvals_ws_status
  on public.telegram_publishing_approvals (workspace_id, status, expires_at);

drop trigger if exists trg_tg_approvals_updated_at on public.telegram_publishing_approvals;
create trigger trg_tg_approvals_updated_at
  before update on public.telegram_publishing_approvals
  for each row execute function public.set_updated_at();

create or replace function public.claim_next_agent_task(
  p_workspace_id uuid,
  p_agent_id uuid,
  p_worker_id text,
  p_lease_seconds integer default 300
)
returns setof public.agent_tasks
language plpgsql
security definer
set search_path = public
as $$
declare
  v_task_id uuid;
  v_lease_secs integer := greatest(30, least(coalesce(p_lease_seconds, 300), 3600));
begin
  select t.id into v_task_id
  from public.agent_tasks t
  where t.workspace_id = p_workspace_id
    and t.agent_id = p_agent_id
    and (
      t.status = 'pending'
      or (
        t.status in ('claimed', 'processing')
        and t.lease_expires_at is not null
        and t.lease_expires_at <= now()
        and t.attempt_count < t.max_attempts
      )
    )
  order by t.priority desc, t.created_at asc
  for update skip locked
  limit 1;

  if v_task_id is null then
    return;
  end if;

  return query
  update public.agent_tasks
  set
    status = 'claimed',
    claimed_by = coalesce(nullif(btrim(p_worker_id), ''), 'agent-worker'),
    claimed_at = now(),
    started_at = coalesce(started_at, now()),
    lease_expires_at = now() + make_interval(secs => v_lease_secs),
    lease_token = gen_random_uuid(),
    lease_version = coalesce(lease_version, 0) + 1,
    attempt_count = attempt_count + 1,
    updated_at = now()
  where id = v_task_id
  returning *;
end;
$$;

do $$
declare
  tbl text;
begin
  for tbl in
    select unnest(array[
      'telegram_router_configs',
      'telegram_update_dedup',
      'telegram_conversation_sessions',
      'telegram_chat_states',
      'telegram_conversation_messages',
      'agent_tasks',
      'telegram_publishing_approvals'
    ])
  loop
    execute format('revoke all on table public.%I from public, anon, authenticated', tbl);
    execute format('grant all on table public.%I to service_role', tbl);
    execute format('grant select, insert, update, delete on table public.%I to authenticated', tbl);
    execute format('alter table public.%I enable row level security', tbl);
    execute format('drop policy if exists "Workspace scoped %s" on public.%I', tbl, tbl);
    execute format(
      'create policy "Workspace scoped %s" on public.%I for all to authenticated ' ||
      'using (public.is_super_admin() and workspace_id = public.current_workspace_id()) ' ||
      'with check (public.is_super_admin() and workspace_id = public.current_workspace_id())',
      tbl, tbl
    );
  end loop;
end $$;

revoke all on function public.claim_next_agent_task(uuid, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.claim_next_agent_task(uuid, uuid, text, integer) to service_role;

create table if not exists public.telegram_attachment_cache (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  telegram_file_id text not null,
  telegram_file_unique_id text,
  telegram_file_path text,
  storage_provider text not null default 'r2' check (storage_provider in ('r2', 'local')),
  object_key text not null,
  original_filename text not null,
  mime_type text not null,
  file_size_bytes bigint not null check (file_size_bytes >= 0),
  sha256_hash text not null,
  expires_at timestamptz not null,
  deleted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, telegram_file_id)
);

create table if not exists public.telegram_outbound_outbox (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  agent_id uuid references public.ai_agents(id) on delete set null,
  task_id uuid references public.agent_tasks(id) on delete set null,
  chat_id text not null,
  method text not null default 'sendMessage' check (method in ('sendMessage', 'editMessageText')),
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempt_count integer not null default 0,
  max_attempts integer not null default 5 check (max_attempts between 1 and 20),
  next_retry_at timestamptz not null default now(),
  telegram_message_id bigint,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 15. OPSIONAL: PENJADWALAN CRON OTOMATIS (pg_cron / pg_net)
-- ----------------------------------------------------------------------------
-- Jika Anda mengaktifkan ekstensi pg_cron di Supabase Dashboard:
--   select cron.schedule(
--     'clipmedia-recover-stale-jobs',
--     '*/5 * * * *',
--     $$select public.recover_stale_publish_jobs(); select public.cleanup_expired_oauth_states();$$
--   );
-- Untuk memicu worker HTTP /api/cron/process-queue setiap menit setelah deployment,
-- gunakan Vercel Cron atau Supabase pg_cron + pg_net dengan header:
--   Authorization: Bearer <CRON_SECRET>

notify pgrst, 'reload schema';
