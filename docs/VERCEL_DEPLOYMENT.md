# Panduan Deployment ke Vercel & GitHub

ClipFlow dirancang agar dapat dideploy tanpa kredensial media sosial saat build maupun startup awal.

## 1. Persiapan Repositori GitHub
1. Push seluruh kode sumber ke repositori GitHub pribadi.
2. Pastikan berkas `.env` lokal tidak ikut ter-commit (`.gitignore` sudah mengecualikannya).

## 2. Variabel Lingkungan di Vercel
Pada **Vercel Project Settings → Environment Variables**, tambahkan hanya variabel infrastruktur wajib berikut:

- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `R2_ACCOUNT_ID`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET_NAME`
- `TOKEN_ENCRYPTION_KEY` (generate 64 karakter hex: `openssl rand -hex 32`)
- `CRON_SECRET` (generate token acak: `openssl rand -hex 24`)

`NEXT_PUBLIC_APP_URL` **tidak wajib** selama pengembangan, preview, build, maupun deployment awal. Origin preview terdeteksi otomatis, dan administrator dapat mengisi **URL Produksi** melalui menu **Pengaturan** setelah deployment selesai.

## 3. Penjadwalan Antrean (Cron)
Konfigurasikan Vercel Cron atau Supabase `pg_cron` untuk memanggil `POST /api/cron/process-queue` setiap 1–5 menit dengan header `Authorization: Bearer <CRON_SECRET>`.

## 4. Konfigurasi URL Produksi & Kredensial Sosial Setelah Deploy
1. Buka halaman **Pengaturan**, lalu isi **URL Produksi** dengan domain HTTPS live Anda (mis. `https://clipflow-anda.vercel.app`) agar integrasi OAuth dan endpoint eksternal aktif.
2. Buka halaman **Integrasi** di aplikasi yang sudah live, lalu masukkan Client ID dan Client Secret untuk YouTube, TikTok, Facebook, dan Instagram secara dinamis tanpa perlu redeploy.
