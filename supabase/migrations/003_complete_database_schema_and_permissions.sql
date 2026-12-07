-- ============================================================================
-- ClipMedia — Migration 003: Consolidated Schema Sync, Telegram, Webhooks,
--                              API Keys, GRANT Permissions & Super Admin RLS
-- ============================================================================
-- Migrasi tunggal, non-destruktif, dan idempotent untuk menyinkronkan seluruh
-- 22 tabel, kolom, index, foreign key, trigger, fungsi RPC, GRANT/REVOKE, dan
-- kebijakan Row Level Security (RLS) dengan source code aktual ClipMedia.
--
-- PRINSIP KEAMANAN & INTEGRITAS:
--   1. NON-DESTRUKTIF: tidak menghapus tabel, kolom, maupun baris data yang ada.
--   2. AMAN DIJALANKAN BERULANG (idempotent): kompatibel setelah 001 + 002 maupun
--      instalasi parsial dari 003 sebelumnya.
--   3. ZERO ANON/PUBLIC ACCESS: role anon dan PUBLIC dicabut seluruh haknya.
--   4. SUPER ADMIN SINGLE-OWNER: seluruh akses authenticated wajib lolos
--      public.is_super_admin() dan terisolasi pada public.current_workspace_id().
--   5. SECRET SERVER-ONLY: oauth_credentials, oauth_states, dan telegram_configs
--      hanya dapat diakses oleh backend menggunakan service_role.
-- ============================================================================

begin;

create extension if not exists "pgcrypto";
create extension if not exists "uuid-ossp";

-- ----------------------------------------------------------------------------
-- 1. SINKRONISASI TABEL & KOLOM YANG BELUM ADA (22 TABEL)
-- ----------------------------------------------------------------------------

-- 1A. Workspaces & Profiles
alter table public.workspaces
  add column if not exists is_primary boolean not null default false;

alter table public.workspaces
  add column if not exists archived_at timestamptz;

alter table public.profiles
  add column if not exists password_hash text;

alter table public.profiles
  add column if not exists avatar_url text;

alter table public.profiles
  add column if not exists is_super_admin boolean not null default false;

alter table public.profiles
  add column if not exists archived_at timestamptz;

do $$
declare
  v_constraint_name text;
begin
  for v_constraint_name in
    select c.conname
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public'
      and t.relname = 'profiles'
      and c.contype = 'c'
      and pg_get_constraintdef(c.oid) ilike '%role%'
  loop
    execute format('alter table public.profiles drop constraint if exists %I', v_constraint_name);
  end loop;
end $$;

alter table public.profiles
  add constraint profiles_role_check
  check (role in ('super_admin', 'admin', 'operator', 'disabled'));

create index if not exists idx_profiles_workspace on public.profiles (workspace_id);
create index if not exists idx_profiles_active_role on public.profiles (role, archived_at);
create index if not exists idx_workspaces_active_primary on public.workspaces (is_primary, archived_at);

create unique index if not exists ux_profiles_single_super_admin
  on public.profiles ((true))
  where (role = 'super_admin' or is_super_admin = true) and archived_at is null;

create unique index if not exists ux_workspaces_single_primary
  on public.workspaces ((true))
  where is_primary = true and archived_at is null;

-- 1B. OAuth States (apabila belum ada dari instalasi awal)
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
create index if not exists idx_integration_configs_ws on public.integration_configs (workspace_id, platform);
create index if not exists idx_social_accounts_ws_platform on public.social_accounts (workspace_id, platform, connection_status);
create index if not exists idx_oauth_credentials_ws on public.oauth_credentials (workspace_id);
create index if not exists idx_account_group_members_account on public.account_group_members (social_account_id);

-- 1C. Posts, Publish Jobs, Attempts & Logs
alter table public.posts
  add column if not exists tags text not null default '';

alter table public.posts
  add column if not exists instructions jsonb not null default '{}'::jsonb;

create index if not exists idx_posts_workspace_created on public.posts (workspace_id, created_at desc);
create index if not exists idx_publish_jobs_lock on public.publish_jobs (status, locked_at)
  where status in ('Queued', 'Scheduled', 'Uploading', 'Processing');
create index if not exists idx_publish_attempts_job on public.publish_attempts (publish_job_id, attempt_number);
create index if not exists idx_publish_logs_job on public.publish_logs (publish_job_id, created_at desc);

-- 1D. API Keys & Activity Logs Audit Snapshot
alter table public.api_activity_logs
  add column if not exists api_key_name text;

alter table public.api_activity_logs
  add column if not exists api_key_prefix text;

update public.api_activity_logs l
set
  api_key_name = coalesce(l.api_key_name, k.name),
  api_key_prefix = coalesce(l.api_key_prefix, k.key_prefix)
from public.api_keys k
where l.api_key_id = k.id
  and (l.api_key_name is null or l.api_key_prefix is null);

do $$
declare
  v_fk_name text;
begin
  for v_fk_name in
    select c.conname
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'public'
      and t.relname = 'api_activity_logs'
      and c.contype = 'f'
      and c.confrelid = 'public.api_keys'::regclass
  loop
    execute format('alter table public.api_activity_logs drop constraint if exists %I', v_fk_name);
  end loop;

  alter table public.api_activity_logs
    drop constraint if exists api_activity_logs_api_key_id_fkey;

  alter table public.api_activity_logs
    add constraint api_activity_logs_api_key_id_fkey
    foreign key (api_key_id)
    references public.api_keys(id)
    on delete set null;
end $$;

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
  for each row
  execute function public.preserve_api_key_audit_snapshot();

create index if not exists idx_api_keys_workspace on public.api_keys (workspace_id, revoked_at);
create index if not exists idx_api_keys_ws_status on public.api_keys (workspace_id, revoked_at, expires_at);
create index if not exists idx_api_keys_ws_created on public.api_keys (workspace_id, created_at desc);
create index if not exists idx_api_activity_logs_ws on public.api_activity_logs (workspace_id, created_at desc);
create index if not exists idx_api_activity_logs_key_id on public.api_activity_logs (api_key_id) where api_key_id is not null;

-- 1E. Webhooks & App Settings
alter table public.webhook_endpoints
  add column if not exists secret_masked text not null default '';

create index if not exists idx_webhook_deliveries_endpoint
  on public.webhook_deliveries (webhook_endpoint_id, delivered_at desc);

alter table public.app_settings
  add column if not exists production_url text;

update public.app_settings
set public_registration_enabled = false
where public_registration_enabled is distinct from false;

alter table public.app_settings
  drop constraint if exists app_settings_public_registration_disabled;

alter table public.app_settings
  add constraint app_settings_public_registration_disabled
  check (public_registration_enabled = false);

-- 1F. Telegram Bot Outgoing Notifications & Logs (wajib ada di DB produksi)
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

create index if not exists idx_telegram_logs_ws_created
  on public.telegram_notification_logs (workspace_id, created_at desc);

-- ----------------------------------------------------------------------------
-- 2. TRIGGER UPDATED_AT & BOOTSTRAP WORKSPACE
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
-- 3. FUNGSI HELPER OTORISASI SUPER ADMIN & DURABLE QUEUE
-- ----------------------------------------------------------------------------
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

-- ----------------------------------------------------------------------------
-- 4. GRANT & REVOKE PERMISSIONS DI SELURUH 22 TABEL & FUNGSI
-- ----------------------------------------------------------------------------
-- Keep schema usage unchanged; restrict ClipMedia tables individually.
grant usage on schema public to authenticated, service_role;

-- Cabut semua akses anon & PUBLIC dari seluruh tabel yang ada



-- Cabut eksplisit per tabel agar konsisten di seluruh 22 tabel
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

-- Hak akses penuh untuk backend service_role pada seluruh 22 tabel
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

-- Hak akses authenticated (tetap dibatasi oleh RLS Super Admin)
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

-- Hak eksekusi fungsi database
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
-- 5. AKTIVASI & PENGETATAN ROW LEVEL SECURITY (RLS) DI SELURUH 22 TABEL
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

-- 5A. Workspaces & Profiles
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

-- 5B. Integrations, Social Accounts & Server-Only Secret Tables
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

drop policy if exists "Service role only telegram_configs" on public.telegram_configs;
create policy "Service role only telegram_configs" on public.telegram_configs
  for all
  using (false)
  with check (false);

-- 5C. Account Groups & Members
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

-- 5D. Media Assets, Posts, Targets, Jobs, Attempts & Logs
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

-- 5E. API Keys & Audit Logs (granular: hanya API Key revoked/expired boleh dihapus)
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
    and (
      revoked_at is not null
      or (expires_at is not null and expires_at <= now())
    )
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

-- 5F. Webhooks, Templates, App Settings & Telegram Notification Logs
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

drop policy if exists "Workspace scoped telegram_notification_logs" on public.telegram_notification_logs;
drop policy if exists "Super admin select telegram_notification_logs" on public.telegram_notification_logs;
drop policy if exists "Super admin insert telegram_notification_logs" on public.telegram_notification_logs;

create policy "Super admin select telegram_notification_logs" on public.telegram_notification_logs
  for select to authenticated
  using (public.is_super_admin() and workspace_id = public.current_workspace_id());

create policy "Super admin insert telegram_notification_logs" on public.telegram_notification_logs
  for insert to authenticated
  with check (public.is_super_admin() and workspace_id = public.current_workspace_id());

-- Restrictive guard also applies if another permissive DELETE policy exists.
drop policy if exists "Guard active API keys" on public.api_keys;
create policy "Guard active API keys" on public.api_keys as restrictive for delete to authenticated using (revoked_at is not null or (expires_at is not null and expires_at <= now()));
alter table public.app_settings alter column app_name set default 'ClipMedia';
notify pgrst, 'reload schema';
commit;
