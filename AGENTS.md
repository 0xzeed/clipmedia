# AGENTS.md — ClipMedia Permanent Engineering & Architecture Guide

> Panduan permanen untuk setiap sesi pengembangan **ClipMedia** (https://clipmedia-delta.vercel.app).

## 1. Identitas & Infrastruktur Inti
- **Aplikasi**: ClipMedia — Platform manajemen media, publikasi sosial multi-akun, dan router multi-agent AI.
- **Stack Produksi**: React 19 + Vite + TypeScript + Tailwind CSS (Frontend), Express + Node.js Serverless/Local (Backend), **Supabase PostgreSQL** (database otoritatif + RLS), **Cloudflare R2** (penyimpanan video), **Vercel** (deployment), **Telegram Bot API** (notifikasi keluar + Multi-Agent Router).
- **Zona Waktu & Bahasa**: `Asia/Jakarta` (UTC+7), antarmuka utama Bahasa Indonesia.
- **Model Otorisasi**: Single-Owner Super Admin (`profiles.is_super_admin`, RLS `public.is_super_admin() AND workspace_id = public.current_workspace_id()`). Jangan mengaktifkan registrasi publik atau multi-user auth.

## 2. Aturan Permanen (Wajib Dipertahankan)
1. **Metadata Publikasi Sederhana**: Hanya wajib `caption` dan `hashtags`. Jangan mengembalikan input manual judul video wajib; judul YouTube dihasilkan otomatis melalui `shared/publishingText.ts`.
2. **Integrasi Sosial Bekerja**:
   - YouTube (OAuth + auto refresh + auto title), Facebook Pages (discovery + direct Page ID fallback), Instagram Reels (container + R2 presigned URL — pertahankan implementasi bekerja), TikTok (Sandbox & Production; hormati `TIKTOK_SANDBOX_OR_POLICY`, jangan retry berulang pada error kebijakan permanen).
3. **Multi-Account Isolation**:
   - Satu platform mendukung banyak akun independen (`UNIQUE (workspace_id, platform, platform_account_id)`). Reconnect hanya memperbarui akun target dan tidak pernah menimpa akun lain.
   - Penghapusan/pemutusan akun bersifat non-destruktif (`archived_at`) agar riwayat publikasi tetap utuh.
4. **Multi-Agent Security (Phase 1 & 2)**:
   - Setiap AI Agent memiliki catatan pada `public.ai_agents` (tidak dibatasi maksimal 2 agen).
   - API Key agen (`cf_live_...`, disimpan ter-hash SHA-256) terikat pada `agent_id`. Backend selalu memvalidasi izin akun, grup, media, dan tugas — jangan pernah mengandalkan filter frontend atau parameter nama agen dari client.
   - Pertahankan kompatibilitas kunci API Muse legacy yang belum diikat (`agent_id IS NULL`) sampai ditautkan oleh Super Admin tanpa rotasi.
5. **Telegram Multi-Agent Router & Migrasi Aman (Phase 3)**:
   - Arsitektur target: `Telegram Bot -> ClipMedia Telegram Router -> Persistent Agent Task Queue -> Authorized AI Agent -> ClipMedia -> Telegram response`.
   - **Router nonaktif secara default** (`telegram_router_configs.is_enabled = false`, `webhook_registered = false`).
   - **DILARANG** menjalankan `setWebhook` dan `getUpdates` secara bersamaan pada bot yang sama.
   - **DILARANG** mengaktifkan atau menghapus webhook produksi secara otomatis dari kode startup/migrasi, atau memanggil `drop_pending_updates: true`.
   - Aktivasi dan rollback selalu menggunakan `drop_pending_updates: false` melalui aksi eksplisit Super Admin di halaman **Integrasi > Telegram Multi-Agent Router**.
   - Notifikasi keluar eksisting (`server/telegram.ts`) harus tetap berfungsi penuh sebelum, selama, dan sesudah migrasi.
   - Agen eksternal (Muse Clipping, Muse 3D Studio, dan agen masa depan) berkomunikasi melalui REST API `/api/v1/tasks/*` menggunakan API Key masing-masing dan **tidak memerlukan Bot Token Telegram**.

## 3. Struktur Migrasi Database Supabase
Semua migrasi berada di `supabase/migrations/` (non-destruktif & idempoten) dan dicerminkan di `SETUP_DATABASE.sql`, `server/db.ts`, dan `server/sync.ts`:
- `001`–`006`: Skema inti, RLS, single-owner Super Admin, queue locking, Media Library.
- `007_multi_agent_and_multi_account.sql`: `ai_agents`, atribusi `agent_id` / `api_key_id`, dan `archived_at` non-destruktif.
- `008_telegram_multi_agent_router.sql` *(sudah dieksekusi di produksi — JANGAN dimodifikasi)*:
  - `telegram_router_configs` (default `is_enabled = false`)
  - `telegram_update_dedup` (`update_id` deduplication)
  - `telegram_conversation_sessions` (sesi percakapan terisolasi per `(workspace, chat, user, agent)`)
  - `telegram_chat_states` (agen aktif per chat/user)
  - `telegram_conversation_messages` (riwayat terisolasi + resolusi balasan reply-to-message)
  - `agent_tasks` (antrean tugas AI persisten terpisah dari `publish_jobs`)
  - `telegram_publishing_approvals` (persetujuan publikasi terikat `payload_hash` SHA-256 + kedaluwarsa)
  - RPC `claim_next_agent_task(...)` (`FOR UPDATE SKIP LOCKED` atomik)
- `009_phase3_production_readiness.sql` *(migrasi inkremental pasca-008)*:
  - Kolom fencing token (`lease_token`, `lease_version`) pada `agent_tasks` + pembaruan RPC `claim_next_agent_task(...)` untuk menolak update worker basi (`409 STALE_TASK_LEASE`).
  - Status lock atomik `'processing'` pada `telegram_publishing_approvals` (mencegah konsumsi ganda pada klik callback bersamaan).
  - `telegram_attachment_cache` (cache unduhan lampiran Telegram terdeduplikasi di R2/lokal dengan TTL 24 jam + pembersihan otomatis, tanpa pernah mengekspos Bot Token).
  - `telegram_outbound_outbox` (antrean pemulihan pesan Telegram keluar jika terjadi kegagalan sementara).
  - RPC `enqueue_telegram_task_atomic(...)` untuk deduplikasi `update_id` + insert `agent_tasks` secara atomik.
  - Migrasi Data Lama (`server/legacyMigration.ts` + UI **Migrasi Data Lama** di halaman AI Agents) & evaluasi kesehatan token 5-status (`evaluateAccountTokenHealth` di `server/tokenManager.ts`).
  - Penjadwalan antrean publikasi: karena Vercel Cron Hobby hanya berjalan 1x/hari (`0 0 * * *`), tersedia opsi **Supabase `pg_cron` + `pg_net`** per menit (dijalankan manual oleh administrator jika diperlukan).

## 4. Keamanan & Build
- Jangan pernah mencetak atau mengekspos rahasia (Supabase service-role key, OAuth secret/token, Telegram bot token, webhook secret, API key plaintext, R2 secret, encryption key).
- Pertahankan `package-lock.json`, `vercel.json`, berkas verifikasi domain TikTok di `public/`, serta halaman Terms of Service & Privacy Policy.
- Sebelum menyelesaikan perubahan kode, selalu jalankan `npm.cmd run lint` (`tsc --noEmit`) dan `npm.cmd run build` (`vite build`).
- Jangan melakukan `git commit`, `git push`, deploy, migrasi produksi Supabase, atau publikasi sosial nyata tanpa persetujuan eksplisit administrator.
