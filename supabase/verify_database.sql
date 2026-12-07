-- ============================================================================
-- ClipMedia — Read-Only Database Verification Script (verify_database.sql)
-- ============================================================================
-- Skrip ini HANYA menjalankan query SELECT (read-only) untuk memverifikasi
-- kondisi skema, kolom kunci, RLS, policy, GRANT/REVOKE, fungsi, trigger,
-- index, serta status Super Admin & Workspace utama tanpa mengubah data apa pun.
-- ============================================================================

-- 1. VERIFIKASI 22 TABEL WAJIB
with required_tables(table_name) as (
  values
    ('workspaces'),
    ('profiles'),
    ('integration_configs'),
    ('social_accounts'),
    ('oauth_credentials'),
    ('oauth_states'),
    ('account_groups'),
    ('account_group_members'),
    ('media_assets'),
    ('posts'),
    ('post_targets'),
    ('publish_jobs'),
    ('publish_attempts'),
    ('publish_logs'),
    ('api_keys'),
    ('api_activity_logs'),
    ('webhook_endpoints'),
    ('webhook_deliveries'),
    ('caption_templates'),
    ('app_settings'),
    ('telegram_configs'),
    ('telegram_notification_logs')
)
select
  rt.table_name,
  (t.tablename is not null) as table_exists,
  coalesce(c.relrowsecurity, false) as rls_enabled,
  (
    select count(*)
    from pg_policies p
    where p.schemaname = 'public' and p.tablename = rt.table_name
  ) as policy_count
from required_tables rt
left join pg_tables t
  on t.schemaname = 'public' and t.tablename = rt.table_name
left join pg_class c
  on c.relname = rt.table_name
  and c.relnamespace = 'public'::regnamespace
  and c.relkind = 'r'
order by table_exists asc, rt.table_name asc;

-- 2. VERIFIKASI KOLOM KRITIS PADA TABEL UTAMA
with required_columns(table_name, column_name) as (
  values
    ('workspaces', 'is_primary'),
    ('workspaces', 'archived_at'),
    ('profiles', 'password_hash'),
    ('profiles', 'is_super_admin'),
    ('profiles', 'archived_at'),
    ('posts', 'tags'),
    ('posts', 'instructions'),
    ('posts', 'source_type'),
    ('media_assets', 'source_type'),
    ('api_activity_logs', 'api_key_name'),
    ('api_activity_logs', 'api_key_prefix'),
    ('webhook_endpoints', 'secret_masked'),
    ('webhook_deliveries', 'attempt_count'),
    ('app_settings', 'production_url'),
    ('app_settings', 'public_registration_enabled'),
    ('telegram_configs', 'bot_token_encrypted'),
    ('telegram_configs', 'bot_token_masked'),
    ('telegram_configs', 'chat_id'),
    ('telegram_configs', 'notifications'),
    ('telegram_notification_logs', 'telegram_message_id'),
    ('telegram_notification_logs', 'http_status')
)
select
  rc.table_name,
  rc.column_name,
  (isc.column_name is not null) as column_exists,
  isc.data_type,
  isc.is_nullable
from required_columns rc
left join information_schema.columns isc
  on isc.table_schema = 'public'
  and isc.table_name = rc.table_name
  and isc.column_name = rc.column_name
order by column_exists asc, rc.table_name, rc.column_name;

-- 3. AUDIT PRIVILEGE ROLE ANON, AUTHENTICATED & SERVICE_ROLE DI 22 TABEL
select
  t.tablename as table_name,
  has_table_privilege('anon', format('public.%I', t.tablename), 'SELECT') as anon_select,
  has_table_privilege('anon', format('public.%I', t.tablename), 'INSERT') as anon_insert,
  has_table_privilege('anon', format('public.%I', t.tablename), 'UPDATE') as anon_update,
  has_table_privilege('anon', format('public.%I', t.tablename), 'DELETE') as anon_delete,
  has_table_privilege('authenticated', format('public.%I', t.tablename), 'SELECT') as auth_select,
  has_table_privilege('authenticated', format('public.%I', t.tablename), 'INSERT') as auth_insert,
  has_table_privilege('authenticated', format('public.%I', t.tablename), 'UPDATE') as auth_update,
  has_table_privilege('authenticated', format('public.%I', t.tablename), 'DELETE') as auth_delete,
  has_table_privilege('service_role', format('public.%I', t.tablename), 'SELECT') as service_select
from pg_tables t
where t.schemaname = 'public'
order by t.tablename asc;

-- 4. VERIFIKASI FUNGSI DATABASE, TRIGGER & CONSTRAINT
select
  p.proname as function_name,
  p.prosecdef as security_definer,
  pg_get_function_identity_arguments(p.oid) as arguments
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in (
    'is_super_admin',
    'current_workspace_id',
    'claim_next_publish_jobs',
    'recover_stale_publish_jobs',
    'cleanup_expired_oauth_states',
    'preserve_api_key_audit_snapshot',
    'set_updated_at',
    'bootstrap_workspace_defaults'
  )
order by p.proname;

select
  t.tgname as trigger_name,
  c.relname as table_name,
  t.tgenabled as enabled_state
from pg_trigger t
join pg_class c on c.oid = t.tgrelid
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and not t.tgisinternal
order by c.relname, t.tgname;

select
  c.conname as constraint_name,
  t.relname as table_name,
  c.contype,
  pg_get_constraintdef(c.oid) as definition
from pg_constraint c
join pg_class t on t.oid = c.conrelid
join pg_namespace n on n.oid = t.relnamespace
where n.nspname = 'public'
  and c.conname in (
    'api_activity_logs_api_key_id_fkey',
    'profiles_role_check',
    'app_settings_public_registration_disabled'
  )
order by t.relname, c.conname;

select
  schemaname,
  tablename,
  policyname,
  permissive,
  roles,
  cmd
from pg_policies
where schemaname = 'public'
  and tablename = 'api_keys'
order by policyname;

-- 5. VERIFIKASI SUPER ADMIN AKTIF & WORKSPACE UTAMA (READ-ONLY)
select
  w.id as workspace_id,
  w.name as workspace_name,
  w.is_primary,
  w.archived_at as workspace_archived_at,
  p.id as super_admin_id,
  p.email as super_admin_email,
  p.role,
  p.is_super_admin,
  p.archived_at as profile_archived_at,
  s.public_registration_enabled
from public.workspaces w
left join public.profiles p on p.workspace_id = w.id and p.archived_at is null
left join public.app_settings s on s.workspace_id = w.id
order by w.is_primary desc, w.created_at asc;
