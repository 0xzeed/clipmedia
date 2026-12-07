# Panduan Pengaturan Database (Supabase PostgreSQL)

ClipFlow menyediakan skema relasional lengkap di Supabase PostgreSQL dengan Row Level Security (RLS), indeks antrean, trigger otomatis, serta fungsi penguncian job tahan gagal.

## Langkah Pengaturan

1. Buat atau buka proyek di [Supabase Dashboard](https://supabase.com/dashboard).
2. Buka menu **SQL Editor** → **New Query**.
3. Salin seluruh isi berkas `SETUP_DATABASE.sql` di root proyek dan jalankan (**Run**). Skrip ini idempoten dan aman dijalankan ulang tanpa menghapus data yang sudah ada.
4. Pastikan 20 tabel berikut terbentuk di skema `public`:
   - `workspaces`, `profiles`, `integration_configs`
   - `social_accounts`, `oauth_credentials`, `oauth_states`
   - `account_groups`, `account_group_members`
   - `media_assets`, `posts`, `post_targets`
   - `publish_jobs`, `publish_attempts`, `publish_logs`
   - `api_keys`, `api_activity_logs`
   - `webhook_endpoints`, `webhook_deliveries`
   - `caption_templates`, `app_settings`
5. Pastikan Environment Variables / Secrets server sudah terpasang dari **Project Settings → API**:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY` (mendukung kunci `sb_publishable_*` maupun kunci `anon` JWT)
   - `SUPABASE_SERVICE_ROLE_KEY` (mendukung kunci `sb_secret_*` maupun kunci `service_role` JWT)
   - `TOKEN_ENCRYPTION_KEY` (64 karakter hex untuk AES-256-GCM)
   - `CRON_SECRET`
6. Buat akun Super Admin secara manual melalui **Supabase Dashboard → Authentication → Users**, lalu jalankan skrip SQL di `supabase/migrations/002_single_owner_super_admin.sql` untuk menetapkan role `super_admin` dan akses workspace utama.
7. Masuk ke ClipFlow dengan akun Super Admin tersebut lalu buka **Pengaturan → Uji Koneksi Infrastruktur** untuk memverifikasi konektivitas API Supabase, Auth, kelengkapan tabel, dan enkripsi AES-256-GCM.
8. (Opsional) Aktifkan ekstensi `pg_cron` dan `pg_net` di Supabase lalu jadwalkan pemanggilan endpoint `/api/cron/process-queue` setelah **URL Produksi** diisi di Pengaturan.

## Catatan Status Persistensi Runtime

Pada versi saat ini, `SETUP_DATABASE.sql`, klien diagnostik Supabase (`/server/supabase.ts`), dan pengujian koneksi infrastruktur telah siap digunakan bersama Supabase PostgreSQL. Namun operasi CRUD workspace, antrean job, dan penyimpanan metadata media pada handler API server masih memakai SQLite lokal (`.clipflow-data/clipflow.sqlite`) hingga lapisan kueri Supabase penuh diaktifkan.
