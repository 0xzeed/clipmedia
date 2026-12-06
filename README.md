# ClipFlow — Auto Publisher Multi-Platform

Platform distribusi dan penjadwalan video otomatis multi-platform untuk **YouTube Shorts**, **TikTok**, **Instagram Reels**, dan **Facebook Reels**, dirancang API-first untuk terintegrasi dengan agen AI eksternal **Muse**.

## Fitur Utama
- **Dasbor Statistik Real-Time**: Pemantauan antrean terjadwal, proses berjalan, publikasi sukses, kegagalan, akun terhubung, dan penyimpanan sementara.
- **Unggah Tunggal & Massal**: Drag-and-drop video, deteksi durasi & resolusi otomatis, deteksi duplikat SHA-256, caption universal atau khusus per platform, penjadwalan kustom/interval.
- **Mesin Publikasi Resmi**: Adapter terpisah untuk YouTube Data API v3, TikTok Content Posting API, Facebook Graph API Reels, dan Instagram Content Publishing API dengan idempotency key, job locking, exponential backoff, dan polling status.
- **Konfigurasi Integrasi Dinamis**: Kredensial OAuth disimpan terenkripsi AES-256-GCM per workspace langsung dari halaman **Integrasi** tanpa redeploy.
- **Penyimpanan Sementara Cloudflare R2**: Presigned URL upload, verifikasi ukuran/MIME, dan penghapusan otomatis setelah seluruh job selesai.
- **Muse AI Agent REST API (`/api/v1`) & Webhook HMAC**: Kunci API ter-hash SHA-256, pembatasan laju (rate limit), proteksi SSRF, OpenAPI 3.1, serta event webhook bertanda tangan.

## Memulai Lokal
1. Salin `.env.example` menjadi `.env` dan isi variabel infrastruktur yang diperlukan.
2. Jalankan `npm install`.
3. Jalankan `npm run dev` dan buka `http://localhost:3000`.
4. Klaim akun admin pertama pada layar Pengaturan Awal, lalu konfigurasi integrasi media sosial melalui menu **Integrasi**.

## Dokumentasi Lanjutan
- [Pengaturan Database Supabase](./docs/DATABASE_SETUP.md)
- [Pengaturan Cloudflare R2](./docs/CLOUDFLARE_R2_SETUP.md)
- [Pengaturan OAuth 2.0 Media Sosial](./docs/OAUTH_SETUP.md)
- [Integrasi REST API Muse](./docs/API_INTEGRATION.md)
- [Spesifikasi OpenAPI 3.1](./docs/OPENAPI_3_1.yaml)
- [Panduan Deployment Vercel](./docs/VERCEL_DEPLOYMENT.md)
- [Penanganan Kesalahan](./docs/ERROR_HANDLING.md)
