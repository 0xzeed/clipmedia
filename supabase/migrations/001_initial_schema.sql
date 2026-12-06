-- ============================================================================
-- ClipFlow Auto Publisher — Supabase PostgreSQL Initial Schema Migration
-- ============================================================================
-- Mencakup: 19 tabel inti + tabel oauth_states, foreign keys, indexes,
-- constraints, Row Level Security (RLS), fungsi antrean tahan gagal (durable
-- queue locking & stale recovery), serta dukungan pg_cron.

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
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  workspace_id uuid references public.workspaces(id) on delete set null,
  full_name text not null,
  email text not null unique,
  role text not null default 'admin' check (role in ('admin', 'operator')),
  avatar_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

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
      'Token Expired',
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

-- ----------------------------------------------------------------------------
-- 3. SOCIAL MEDIA ACCOUNTS & ENCRYPTED OAUTH CREDENTIALS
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
    connection_status in ('Connected', 'Token Expired', 'Disconnected', 'Approval Required', 'Error')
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
-- 6. POSTS, TARGETS, JOBS, ATTEMPTS & LOGS
-- ----------------------------------------------------------------------------
create table if not exists public.posts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  media_asset_id uuid not null references public.media_assets(id) on delete restrict,
  title text not null check (char_length(title) between 1 and 220),
  universal_caption text not null default '',
  hashtags text not null default '',
  source_type text not null default 'manual' check (source_type in ('manual', 'muse_agent')),
  schedule_mode text not null default 'now' check (schedule_mode in ('now', 'scheduled', 'draft', 'bulk')),
  scheduled_at timestamptz,
  idempotency_key text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, idempotency_key)
);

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
  retry_count integer not null default 0,
  max_retries integer not null default 3,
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

create table if not exists public.publish_attempts (
  id uuid primary key default gen_random_uuid(),
  publish_job_id uuid not null references public.publish_jobs(id) on delete cascade,
  attempt_number integer not null,
  status text not null check (status in ('Uploading', 'Processing', 'Published', 'Failed', 'Action Required')),
  http_status integer,
  error_code text,
  error_message text,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create table if not exists public.publish_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  publish_job_id uuid not null references public.publish_jobs(id) on delete cascade,
  level text not null default 'info' check (level in ('info', 'warn', 'error')),
  message text not null,
  context jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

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
  rate_limit_per_min integer not null default 60,
  expires_at timestamptz,
  last_used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists public.api_activity_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  api_key_id uuid references public.api_keys(id) on delete set null,
  method text not null,
  path text not null,
  status_code integer not null,
  ip_address text,
  duration_ms integer,
  error_message text,
  created_at timestamptz not null default now()
);

create index if not exists idx_api_activity_logs_ws on public.api_activity_logs (workspace_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 8. OUTBOUND SIGNED WEBHOOKS
-- ----------------------------------------------------------------------------
create table if not exists public.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null,
  url text not null,
  secret_encrypted text not null,
  events text[] not null default '{publishing.completed,publishing.failed,publishing.partially_completed,account.disconnected,scheduled.created}',
  is_enabled boolean not null default true,
  last_delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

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

-- ----------------------------------------------------------------------------
-- 9. CAPTION TEMPLATES & WORKSPACE SETTINGS
-- ----------------------------------------------------------------------------
create table if not exists public.caption_templates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null,
  caption_body text not null default '',
  hashtags text not null default '',
  platform text default 'all',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.app_settings (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  app_name text not null default 'ClipFlow',
  production_url text,
  timezone text not null default 'Asia/Jakarta',
  default_publish_interval_minutes integer not null default 30,
  default_account_group_id uuid references public.account_groups(id) on delete set null,
  default_max_retries integer not null default 3,
  retry_backoff_seconds integer not null default 60,
  default_retention_hours integer not null default 168,
  failed_retention_hours integer not null default 168,
  auto_cleanup_enabled boolean not null default true,
  theme_mode text not null default 'dark' check (theme_mode in ('light', 'dark')),
  public_registration_enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

-- ----------------------------------------------------------------------------
-- 10. ROW LEVEL SECURITY (RLS) POLICIES
-- ----------------------------------------------------------------------------
alter table public.workspaces enable row level security;
alter table public.profiles enable row level security;
alter table public.integration_configs enable row level security;
alter table public.social_accounts enable row level security;
alter table public.oauth_credentials enable row level security;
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

create or replace function public.current_workspace_id()
returns uuid
language sql
stable
security definer
as $$
  select workspace_id from public.profiles where id = auth.uid() limit 1;
$$;

create policy "Workspace isolation" on public.workspaces
  for all using (id = public.current_workspace_id());

create policy "Profile self access" on public.profiles
  for all using (id = auth.uid() or workspace_id = public.current_workspace_id());

create policy "Workspace scoped integration_configs" on public.integration_configs
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped social_accounts" on public.social_accounts
  for all using (workspace_id = public.current_workspace_id());

create policy "Service role only oauth_credentials" on public.oauth_credentials
  for all using (false);

create policy "Workspace scoped account_groups" on public.account_groups
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped account_group_members" on public.account_group_members
  for all using (
    exists (
      select 1 from public.account_groups g
      where g.id = group_id and g.workspace_id = public.current_workspace_id()
    )
  );

create policy "Workspace scoped media_assets" on public.media_assets
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped posts" on public.posts
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped post_targets" on public.post_targets
  for all using (
    exists (
      select 1 from public.posts p
      where p.id = post_id and p.workspace_id = public.current_workspace_id()
    )
  );

create policy "Workspace scoped publish_jobs" on public.publish_jobs
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped publish_attempts" on public.publish_attempts
  for all using (
    exists (
      select 1 from public.publish_jobs j
      where j.id = publish_job_id and j.workspace_id = public.current_workspace_id()
    )
  );

create policy "Workspace scoped publish_logs" on public.publish_logs
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped api_keys" on public.api_keys
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped api_activity_logs" on public.api_activity_logs
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped webhook_endpoints" on public.webhook_endpoints
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped webhook_deliveries" on public.webhook_deliveries
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped caption_templates" on public.caption_templates
  for all using (workspace_id = public.current_workspace_id());

create policy "Workspace scoped app_settings" on public.app_settings
  for all using (workspace_id = public.current_workspace_id());

-- ----------------------------------------------------------------------------
-- 11. DURABLE QUEUE FUNCTIONS & STALE JOB RECOVERY
-- ----------------------------------------------------------------------------
create or replace function public.claim_next_publish_jobs(
  p_worker_id text,
  p_batch_size integer default 5
)
returns setof public.publish_jobs
language plpgsql
security definer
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
    limit p_batch_size
    for update skip locked
  )
  update public.publish_jobs j
  set
    status = 'Uploading',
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
