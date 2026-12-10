# ClipMedia — Platform Multi-Agent & Auto Publisher Multi-Platform

Platform manajemen media, multi-agent AI router, dan distribusi video otomatis multi-akun untuk **YouTube Shorts**, **TikTok**, **Instagram Reels**, dan **Facebook Reels**, dirancang API-first untuk terintegrasi dengan beberapa agen AI eksternal (**Muse Clipping**, **Muse 3D Studio**, dan agen masa depan).

## Fitur Utama
- **Manajemen Multi-Agent & Multi-Account (Phase 1 & 2)**: Daftarkan agen AI tak terbatas dengan API Key terisolasi, cakupan Account Group & akun per platform, serta publikasi simultan ke banyak akun pada platform yang sama.
- **Telegram Multi-Agent Router (Phase 3)**: Satu bot Telegram dengan menu Inline Keyboard interaktif (Bahasa Indonesia), chat bahasa alami tanpa perintah berulang, sesi percakapan terisolasi per agen, antrean tugas AI persisten (`agent_tasks`), persetujuan publikasi terikat hash SHA-256, serta aktivasi/rollback terkendali (`drop_pending_updates=false`).
- **Dasbor Statistik Real-Time**: Pemantauan antrean terjadwal, proses berjalan, publikasi sukses, kegagalan, akun terhubung, dan penyimpanan media.
- **Unggah Tunggal & Massal**: Drag-and-drop video, deteksi durasi & resolusi otomatis, deteksi duplikat SHA-256, caption & hashtags (judul YouTube otomatis), penjadwalan kustom/interval.
- **Mesin Publikasi Resmi**: Adapter terpisah untuk YouTube Data API v3, TikTok Content Posting API, Facebook Graph API Reels, dan Instagram Content Publishing API dengan idempotency key, job locking, exponential backoff, dan polling status.
- **Konfigurasi Integrasi Dinamis**: Kredensial OAuth disimpan terenkripsi AES-256-GCM per workspace langsung dari halaman **Integrasi** tanpa redeploy.
- **Penyimpanan Media Cloudflare R2**: Presigned URL upload, verifikasi ukuran/MIME, pratinjau aman bertanda tangan, dan pengelolaan retensi.
- **REST API (`/api/v1`) & Webhook HMAC**: Kunci API ter-hash SHA-256, pembatasan laju (rate limit), proteksi SSRF, OpenAPI 3.1, Agent Task Queue API, serta event webhook bertanda tangan.

## Memulai Lokal
1. Salin `.env.example` menjadi `.env` dan isi variabel infrastruktur yang diperlukan.
2. Jalankan `npm install`.
3. Jalankan `npm run dev` dan buka `http://localhost:3000`.
4. Klaim akun Super Admin pertama pada layar Pengaturan Awal, lalu konfigurasi integrasi melalui menu **Integrasi**.

## Dokumentasi Lanjutan
- [Panduan Arsitektur & Aturan Pengembangan (AGENTS.md)](./AGENTS.md)
- [Pengaturan Database Supabase](./docs/DATABASE_SETUP.md)
- [Pengaturan Cloudflare R2](./docs/CLOUDFLARE_R2_SETUP.md)
- [Pengaturan OAuth 2.0 Media Sosial](./docs/OAUTH_SETUP.md)
- [Integrasi REST API & Telegram Router](./docs/API_INTEGRATION.md)
- [Spesifikasi OpenAPI 3.1](./docs/OPENAPI_3_1.yaml)
- [Panduan Deployment Vercel](./docs/VERCEL_DEPLOYMENT.md)
- [Penanganan Kesalahan](./docs/ERROR_HANDLING.md)
