-- ============================================================================
-- ClipMedia — Migration 002: Single-Owner Super Admin Mode
-- ============================================================================
-- Migrasi non-destruktif & idempotent untuk mengonversi ClipMedia menjadi
-- aplikasi privat milik tunggal (Single-Owner) dengan 1 Super Admin permanen.
--
-- PRINSIP KEAMANAN:
--   1. TIDAK menghapus baris/tabel/data yang ada (tanpa DELETE / DROP TABLE).
--   2. Tetap mengaktifkan dan memperketat Row Level Security (RLS) di 22 tabel.
--   3. Mencegah duplikasi Super Admin & Workspace utama lewat partial unique index.
--   4. Mematikan registrasi publik secara permanen di tingkat skema.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- BAGIAN 1: PEMBARUAN SKEMA, CONSTRAINT, INDEX & RLS (AMAN DIJALANKAN LANGSUNG)
-- ----------------------------------------------------------------------------

-- 1A. Tambah kolom penanda Super Admin & arsip non-destruktif pada workspaces
alter table public.workspaces
  add column if not exists is_primary boolean not null default false;

alter table public.workspaces
  add column if not exists archived_at timestamptz;

-- 1B. Tambah kolom penanda Super Admin & arsip non-destruktif pada profiles
alter table public.profiles
  add column if not exists is_super_admin boolean not null default false;

alter table public.profiles
  add column if not exists archived_at timestamptz;

-- 1C. Perbarui constraint role profiles agar mendukung 'super_admin' dan 'disabled'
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

-- 1D. Pastikan maksimal hanya ada 1 Super Admin aktif & 1 Workspace utama aktif
create unique index if not exists ux_profiles_single_super_admin
  on public.profiles ((true))
  where (role = 'super_admin' or is_super_admin = true) and archived_at is null;

create unique index if not exists ux_workspaces_single_primary
  on public.workspaces ((true))
  where is_primary = true and archived_at is null;

create index if not exists idx_profiles_active_role
  on public.profiles (role, archived_at);

create index if not exists idx_workspaces_active_primary
  on public.workspaces (is_primary, archived_at);

-- 1E. Kunci registrasi publik agar selalu false pada app_settings
update public.app_settings
set public_registration_enabled = false
where public_registration_enabled is distinct from false;

alter table public.app_settings
  drop constraint if exists app_settings_public_registration_disabled;

alter table public.app_settings
  add constraint app_settings_public_registration_disabled
  check (public_registration_enabled = false);

-- 1F. Perketat fungsi & kebijakan RLS agar hanya Super Admin aktif di database yang memiliki akses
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

-- Perketat akses tabel profiles agar akun non-Super Admin / arsip tidak dapat membaca atau mengubah profil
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

-- Pastikan RLS tetap aktif pada seluruh 22 tabel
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
alter table if exists public.telegram_configs enable row level security;
alter table if exists public.telegram_notification_logs enable row level security;

-- ----------------------------------------------------------------------------
-- BAGIAN 2: AUDIT READ-ONLY AKUN & WORKSPACE DUPLIKAT (TIDAK MENGUBAH DATA)
-- ----------------------------------------------------------------------------
-- Jalankan dua query SELECT di bawah ini untuk melihat user di Supabase Auth
-- serta workspace mana yang menyimpan data asli Anda (integrasi, akun sosmed, API key, post).

--
-- -- Audit 1: Daftar semua user Supabase Auth & profilnya
-- select
--   u.id as auth_user_id,
--   u.email as auth_email,
--   u.created_at as auth_created_at,
--   u.last_sign_in_at,
--   p.full_name,
--   p.role,
--   p.is_super_admin,
--   p.workspace_id,
--   p.archived_at
-- from auth.users u
-- left join public.profiles p on p.id = u.id
-- order by u.created_at asc;
--
-- -- Audit 2: Daftar semua workspace beserta jumlah rekaman terkait
-- select
--   w.id as workspace_id,
--   w.name,
--   w.slug,
--   w.owner_id,
--   w.is_primary,
--   w.archived_at,
--   w.created_at,
--   (select count(*) from public.integration_configs ic where ic.workspace_id = w.id and ic.status <> 'Not Configured') as configured_integrations,
--   (select count(*) from public.social_accounts sa where sa.workspace_id = w.id) as social_accounts_count,
--   (select count(*) from public.api_keys ak where ak.workspace_id = w.id and ak.revoked_at is null) as active_api_keys_count,
--   -- Audit Telegram ditunda sampai tabel telegram_configs tersedia.
--   (select count(*) from public.posts po where po.workspace_id = w.id) as posts_count,
--   (select count(*) from public.publish_jobs pj where pj.workspace_id = w.id) as publish_jobs_count,
--   (select count(*) from public.media_assets ma where ma.workspace_id = w.id and ma.deleted_at is null) as media_assets_count
-- from public.workspaces w
-- order by w.created_at asc;
--

-- ----------------------------------------------------------------------------
-- BAGIAN 3: PENETAPAN SUPER ADMIN & WORKSPACE UTAMA (NON-DESTRUKTIF)
-- ----------------------------------------------------------------------------
-- Prasyarat: Buat akun Super Admin secara manual di Supabase Dashboard ->
-- Authentication -> Users terlebih dahulu.
--
-- Setelah itu, hapus awalan komentar -- pada blok SQL di bawah ini, isi v_super_admin_email
-- (dan opsional v_primary_workspace_id dari hasil Audit 2; biarkan NULL untuk
-- memakai workspace aktif pertama atau membuat 1 workspace baru jika kosong),
-- lalu jalankan sekali di SQL Editor.
--
-- Blok ini TIDAK menghapus data apa pun:
--   - Akun pilihan ditetapkan sebagai role = 'super_admin' (is_super_admin = true).
--   - Workspace pilihan ditandai sebagai is_primary = true.
--   - Profil duplikat dinonaktifkan secara aman (role = 'disabled', archived_at = now()).
--   - Workspace duplikat diarsipkan secara aman (is_primary = false, archived_at = now()).

--
-- do $$
-- declare
--   v_super_admin_email text := lower(trim('owner@domain-anda.com')); -- <-- GANTI dengan email akun di Supabase Auth
--   v_super_admin_name text := 'Super Admin'; -- <-- OPSIONAL: nama tampilan pemilik
--   v_primary_workspace_id uuid := null; -- <-- OPSIONAL: isi UUID workspace utama dari Audit 2, atau biarkan NULL
--   v_default_workspace_name text := 'ClipMedia Studio'; -- <-- dipakai hanya jika belum ada workspace sama sekali
--   v_super_admin_id uuid;
-- begin
--   select id into v_super_admin_id
--   from auth.users
--   where lower(email) = v_super_admin_email
--   limit 1;
--
--   if v_super_admin_id is null then
--     raise exception 'User Supabase Auth dengan email % tidak ditemukan. Buat user terlebih dahulu di Supabase Dashboard -> Authentication -> Users.', v_super_admin_email;
--   end if;
--
--   if v_primary_workspace_id is null then
--     select id into v_primary_workspace_id
--     from public.workspaces
--     order by is_primary desc, archived_at nulls first, created_at asc
--     limit 1;
--   elsif not exists (select 1 from public.workspaces where id = v_primary_workspace_id) then
--     raise exception 'Workspace utama % tidak ditemukan.', v_primary_workspace_id;
--   end if;
--
--   -- Jika belum ada workspace sama sekali, buat satu workspace utama
--   if v_primary_workspace_id is null then
--     v_primary_workspace_id := gen_random_uuid();
--     insert into public.workspaces (id, name, slug, owner_id, is_primary, archived_at)
--     values (
--       v_primary_workspace_id,
--       v_default_workspace_name,
--       'clipmedia-' || substr(replace(v_primary_workspace_id::text, '-', ''), 1, 8),
--       v_super_admin_id,
--       true,
--       null
--     );
--   end if;
--
--   -- 1. Arsipkan semua profil lain terlebih dahulu (non-destruktif)
--   update public.profiles
--   set
--     role = 'disabled',
--     is_super_admin = false,
--     archived_at = coalesce(archived_at, now()),
--     updated_at = now()
--   where id <> v_super_admin_id;
--
--   -- 2. Arsipkan semua workspace duplikat terlebih dahulu (non-destruktif)
--   update public.workspaces
--   set
--     is_primary = false,
--     archived_at = coalesce(archived_at, now()),
--     updated_at = now()
--   where id <> v_primary_workspace_id;
--
--   -- 3. Tetapkan workspace utama
--   update public.workspaces
--   set
--     owner_id = v_super_admin_id,
--     is_primary = true,
--     archived_at = null,
--     updated_at = now()
--   where id = v_primary_workspace_id;
--
--   -- 4. Tetapkan profil Super Admin aktif & hubungkan ke workspace utama
--   insert into public.profiles (id, workspace_id, full_name, email, role, is_super_admin, archived_at)
--   values (
--     v_super_admin_id,
--     v_primary_workspace_id,
--     coalesce(nullif(trim(v_super_admin_name), ''), (select raw_user_meta_data->>'full_name' from auth.users where id = v_super_admin_id), 'Super Admin'),
--     v_super_admin_email,
--     'super_admin',
--     true,
--     null
--   )
--   on conflict (id) do update
--   set
--     workspace_id = excluded.workspace_id,
--     full_name = excluded.full_name,
--     email = excluded.email,
--     role = 'super_admin',
--     is_super_admin = true,
--     archived_at = null,
--     updated_at = now();
--
--   -- 5. Pastikan baris app_settings tersedia untuk workspace utama
--   insert into public.app_settings (workspace_id, app_name, timezone, public_registration_enabled)
--   values (v_primary_workspace_id, 'ClipMedia', 'Asia/Jakarta', false)
--   on conflict (workspace_id) do update
--   set public_registration_enabled = false, updated_at = now();
--
--   -- 6. Sinkronkan app_metadata role pada Supabase Auth
--   update auth.users
--   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || jsonb_build_object('role', 'super_admin')
--   where id = v_super_admin_id;
-- end $$;
--

-- ----------------------------------------------------------------------------
-- BAGIAN 4 (OPSIONAL): PINDAHKAN DATA DARI WORKSPACE ARSIP KE WORKSPACE UTAMA
-- ----------------------------------------------------------------------------
-- Jalankan HANYA jika hasil Audit Bagian 2 menunjukkan ada rekaman penting
-- (mis. post, job, API key, akun sosmed) yang terlanjur berada di workspace duplikat.
-- Tetap tidak menghapus baris apa pun secara otomatis.

--
-- do $$
-- declare
--   v_source_workspace_id uuid := '00000000-0000-0000-0000-000000000000'; -- <-- UUID workspace duplikat (arsip)
--   v_target_workspace_id uuid := '00000000-0000-0000-0000-000000000000'; -- <-- UUID workspace utama
-- begin
--   if v_source_workspace_id = v_target_workspace_id then
--     raise exception 'Workspace sumber dan tujuan tidak boleh sama.';
--   end if;
--
--   update public.social_accounts set workspace_id = v_target_workspace_id
--     where workspace_id = v_source_workspace_id
--       and not exists (
--         select 1 from public.social_accounts t
--         where t.workspace_id = v_target_workspace_id
--           and t.platform = public.social_accounts.platform
--           and t.platform_account_id = public.social_accounts.platform_account_id
--       );
--
--   update public.oauth_credentials set workspace_id = v_target_workspace_id
--     where workspace_id = v_source_workspace_id
--       and social_account_id in (select id from public.social_accounts where workspace_id = v_target_workspace_id);
--
--   update public.account_groups set workspace_id = v_target_workspace_id
--     where workspace_id = v_source_workspace_id
--       and not exists (
--         select 1 from public.account_groups t
--         where t.workspace_id = v_target_workspace_id and t.name = public.account_groups.name
--       );
--
--   update public.media_assets set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.posts set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.publish_jobs set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.publish_logs set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.api_keys set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.api_activity_logs set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.webhook_endpoints set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.webhook_deliveries set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.caption_templates set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
--   update public.telegram_notification_logs set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
-- end $$;
--
