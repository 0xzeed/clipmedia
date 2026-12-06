  update public.profiles
  set
    role = 'disabled',
    is_super_admin = false,
    archived_at = coalesce(archived_at, now()),
    updated_at = now()
  where id <> v_super_admin_id;

  -- 2. Arsipkan semua workspace duplikat terlebih dahulu (non-destruktif)
  update public.workspaces
  set
    is_primary = false,
    archived_at = coalesce(archived_at, now()),
    updated_at = now()
  where id <> v_primary_workspace_id;

  -- 3. Tetapkan workspace utama
  update public.workspaces
  set
    owner_id = v_super_admin_id,
    is_primary = true,
    archived_at = null,
    updated_at = now()
  where id = v_primary_workspace_id;

  -- 4. Tetapkan profil Super Admin aktif & hubungkan ke workspace utama
  insert into public.profiles (id, workspace_id, full_name, email, role, is_super_admin, archived_at)
  values (
    v_super_admin_id,
    v_primary_workspace_id,
    coalesce(nullif(trim(v_super_admin_name), ''), (select raw_user_meta_data->>'full_name' from auth.users where id = v_super_admin_id), 'Super Admin'),
    v_super_admin_email,
    'super_admin',
    true,
    null
  )
  on conflict (id) do update
  set
    workspace_id = excluded.workspace_id,
    full_name = excluded.full_name,
    email = excluded.email,
    role = 'super_admin',
    is_super_admin = true,
    archived_at = null,
    updated_at = now();

  -- 5. Pastikan baris app_settings tersedia untuk workspace utama
  insert into public.app_settings (workspace_id, app_name, timezone, public_registration_enabled)
  values (v_primary_workspace_id, 'ClipMedia', 'Asia/Jakarta', false)
  on conflict (workspace_id) do update
  set public_registration_enabled = false, updated_at = now();

  -- 6. Sinkronkan app_metadata role pada Supabase Auth
  update auth.users
  set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || jsonb_build_object('role', 'super_admin')
  where id = v_super_admin_id;
end $$;
*/

-- ----------------------------------------------------------------------------
-- BAGIAN 4 (OPSIONAL): PINDAHKAN DATA DARI WORKSPACE ARSIP KE WORKSPACE UTAMA
-- ----------------------------------------------------------------------------
-- Jalankan HANYA jika hasil Audit Bagian 2 menunjukkan ada rekaman penting
-- (mis. post, job, API key, akun sosmed) yang terlanjur berada di workspace duplikat.
-- Tetap tidak menghapus baris apa pun secara otomatis.

/*
do $$
declare
  v_source_workspace_id uuid := '00000000-0000-0000-0000-000000000000'; -- <-- UUID workspace duplikat (arsip)
  v_target_workspace_id uuid := '00000000-0000-0000-0000-000000000000'; -- <-- UUID workspace utama
begin
  if v_source_workspace_id = v_target_workspace_id then
    raise exception 'Workspace sumber dan tujuan tidak boleh sama.';
  end if;

  update public.social_accounts set workspace_id = v_target_workspace_id
    where workspace_id = v_source_workspace_id
      and not exists (
        select 1 from public.social_accounts t
        where t.workspace_id = v_target_workspace_id
          and t.platform = public.social_accounts.platform
          and t.platform_account_id = public.social_accounts.platform_account_id
      );

  update public.oauth_credentials set workspace_id = v_target_workspace_id
    where workspace_id = v_source_workspace_id
      and social_account_id in (select id from public.social_accounts where workspace_id = v_target_workspace_id);

  update public.account_groups set workspace_id = v_target_workspace_id
    where workspace_id = v_source_workspace_id
      and not exists (
        select 1 from public.account_groups t
        where t.workspace_id = v_target_workspace_id and t.name = public.account_groups.name
      );

  update public.media_assets set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  update public.posts set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  update public.publish_jobs set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  update public.publish_logs set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  update public.api_keys set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  update public.api_activity_logs set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  update public.webhook_endpoints set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  update public.webhook_deliveries set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  update public.caption_templates set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  if to_regclass('public.telegram_notification_logs') is not null then
    update public.telegram_notification_logs set workspace_id = v_target_workspace_id where workspace_id = v_source_workspace_id;
  end if;
end $$;
*/
