-- ============================================================================
-- ClipMedia — Migration 003: API Key Management, Audit Preservation & RLS Audit
-- ============================================================================
-- Migrasi non-destruktif & idempotent untuk menyempurnakan manajemen API Key:
--   1. Mempertahankan riwayat audit penggunaan API (api_activity_logs) secara
--      lengkap (termasuk nama & prefix kunci) meskipun API Key dihapus permanen.
--   2. Memperketat GRANT & Row Level Security (RLS) pada public.api_keys dan
--      public.api_activity_logs agar hanya Super Admin aktif yang berwenang.
--   3. Melindungi API Key yang masih aktif dari penghapusan permanen langsung
--      di level RLS (hanya kunci berstatus Dicabut atau Kedaluwarsa yang boleh
--      dihapus permanen oleh role authenticated).
--   4. TIDAK menghapus data yang sudah ada dan TIDAK mengubah tabel autentikasi,
--      integrasi OAuth, Muse, Telegram, R2, maupun publishing.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. KOLOM SNAPSHOT AUDIT PADA public.api_activity_logs (NON-DESTRUKTIF)
-- ----------------------------------------------------------------------------
alter table public.api_activity_logs
  add column if not exists api_key_name text;

alter table public.api_activity_logs
  add column if not exists api_key_prefix text;

-- Backfill nama & prefix kunci untuk log historis yang masih terhubung
update public.api_activity_logs l
set
  api_key_name = coalesce(l.api_key_name, k.name),
  api_key_prefix = coalesce(l.api_key_prefix, k.key_prefix)
from public.api_keys k
where l.api_key_id = k.id
  and (l.api_key_name is null or l.api_key_prefix is null);

-- Pastikan foreign key api_activity_logs.api_key_id menggunakan ON DELETE SET NULL
-- agar penghapusan permanen baris di public.api_keys tidak pernah menghapus log audit.
do $$
declare
  v_fk_name text;
begin
  select c.conname into v_fk_name
  from pg_constraint c
  join pg_class t on t.oid = c.conrelid
  join pg_namespace n on n.oid = t.relnamespace
  where n.nspname = 'public'
    and t.relname = 'api_activity_logs'
    and c.contype = 'f'
    and c.confrelid = 'public.api_keys'::regclass
  limit 1;

  if v_fk_name is not null then
    execute format('alter table public.api_activity_logs drop constraint %I', v_fk_name);
  end if;

  alter table public.api_activity_logs
    add constraint api_activity_logs_api_key_id_fkey
    foreign key (api_key_id)
    references public.api_keys(id)
    on delete set null;
end $$;

-- Trigger otomatis sebelum penghapusan permanen api_keys:
-- menyalin snapshot name & key_prefix ke api_activity_logs sebelum api_key_id di-SET NULL.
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

-- ----------------------------------------------------------------------------
-- 2. INDEX OPTIMAL UNTUK FILTER STATUS & AUDIT LOG API KEY
-- ----------------------------------------------------------------------------
create index if not exists idx_api_keys_ws_status
  on public.api_keys (workspace_id, revoked_at, expires_at);

create index if not exists idx_api_keys_ws_created
  on public.api_keys (workspace_id, created_at desc);

create index if not exists idx_api_activity_logs_key_id
  on public.api_activity_logs (api_key_id)
  where api_key_id is not null;

-- ----------------------------------------------------------------------------
-- 3. AUDIT & PENGETATAN GRANT (PRIVILEGE LEVEL)
-- ----------------------------------------------------------------------------
grant usage on schema public to authenticated, service_role;

-- Pastikan role anon & PUBLIC tidak memiliki akses apa pun ke api_keys / api_activity_logs
revoke all on table public.api_keys from public, anon;
revoke all on table public.api_activity_logs from public, anon;

-- Super Admin (authenticated + RLS) berhak SELECT, INSERT, UPDATE, DELETE pada api_keys
grant select, insert, update, delete on table public.api_keys to authenticated;
grant all on table public.api_keys to service_role;

-- Riwayat audit api_activity_logs bersifat append-only untuk authenticated (tanpa UPDATE/DELETE)
grant select, insert on table public.api_activity_logs to authenticated;
grant all on table public.api_activity_logs to service_role;

-- Pastikan fungsi helper RLS dapat dieksekusi oleh authenticated & service_role
grant execute on function public.is_super_admin() to authenticated, service_role;
grant execute on function public.current_workspace_id() to authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. PENGETATAN ROW LEVEL SECURITY (RLS) KHUSUS SUPER ADMIN
-- ----------------------------------------------------------------------------
alter table public.api_keys enable row level security;
alter table public.api_activity_logs enable row level security;

-- Hapus policy lama jika ada agar diganti dengan policy granular
drop policy if exists "Workspace scoped api_keys" on public.api_keys;
drop policy if exists "Super admin select api_keys" on public.api_keys;
drop policy if exists "Super admin insert api_keys" on public.api_keys;
drop policy if exists "Super admin update api_keys" on public.api_keys;
drop policy if exists "Super admin delete inactive api_keys" on public.api_keys;

create policy "Super admin select api_keys" on public.api_keys
  for select to authenticated
  using (
    public.is_super_admin()
    and workspace_id = public.current_workspace_id()
  );

create policy "Super admin insert api_keys" on public.api_keys
  for insert to authenticated
  with check (
    public.is_super_admin()
    and workspace_id = public.current_workspace_id()
  );

create policy "Super admin update api_keys" on public.api_keys
  for update to authenticated
  using (
    public.is_super_admin()
    and workspace_id = public.current_workspace_id()
  )
  with check (
    public.is_super_admin()
    and workspace_id = public.current_workspace_id()
  );

-- Hanya API Key berstatus Dicabut (revoked_at IS NOT NULL) atau Kedaluwarsa
-- (expires_at IS NOT NULL AND expires_at <= now()) yang boleh dihapus permanen.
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

-- Policy audit logs: Super Admin dapat membaca & mencatat, tidak dapat mengubah/menghapus riwayat audit
drop policy if exists "Workspace scoped api_activity_logs" on public.api_activity_logs;
drop policy if exists "Super admin select api_activity_logs" on public.api_activity_logs;
drop policy if exists "Super admin insert api_activity_logs" on public.api_activity_logs;

create policy "Super admin select api_activity_logs" on public.api_activity_logs
  for select to authenticated
  using (
    public.is_super_admin()
    and workspace_id = public.current_workspace_id()
  );

create policy "Super admin insert api_activity_logs" on public.api_activity_logs
  for insert to authenticated
  with check (
    public.is_super_admin()
    and workspace_id = public.current_workspace_id()
  );
