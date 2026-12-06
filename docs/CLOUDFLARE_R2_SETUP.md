# Panduan Pengaturan Penyimpanan Sementara Cloudflare R2

Cloudflare R2 digunakan secara ketat sebagai **penyimpanan sementara** sebelum dan selama proses distribusi video. Setelah seluruh target publikasi selesai (`Published`) atau melewati batas retensi, file video di R2 akan dibersihkan sesuai kebijakan retensi.

## 1. Membuat Bucket R2
1. Masuk ke Dashboard Cloudflare → **R2 Object Storage** → **Create bucket**.
2. Beri nama bucket (contoh: `clipflow-temp-media`).
3. Simpan nilai ke Environment Variables / Secrets server:
   - `R2_ACCOUNT_ID`
   - `R2_ACCESS_KEY_ID`
   - `R2_SECRET_ACCESS_KEY`
   - `R2_BUCKET_NAME`

## 2. Konfigurasi CORS Bucket (Wajib untuk Upload Browser Langsung)
Halaman Upload ClipFlow mengirimkan file video langsung dari browser ke Cloudflare R2 menggunakan HTTP `PUT` ke presigned URL dengan header `Content-Type` dan `Content-Length`.

Tambahkan JSON CORS berikut di **R2 Bucket → Settings → CORS Policy** (atau salin langsung dari **Pengaturan → Konfigurasi CORS Cloudflare R2** di dalam aplikasi):

```json
[
  {
    "AllowedOrigins": [
      "https://ais-dev-hzyimvaxtalfdabldmitqk-227490120490.asia-southeast1.run.app",
      "https://ais-pre-hzyimvaxtalfdabldmitqk-227490120490.asia-southeast1.run.app",
      "http://localhost:3000"
    ],
    "AllowedMethods": ["PUT", "GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Type"],
    "MaxAgeSeconds": 3600
  }
]
```

Saat Anda melakukan deploy ke Vercel atau domain produksi sendiri, tambahkan domain HTTPS produksi tersebut (misalnya `https://clipflow.domainanda.com`) ke daftar `AllowedOrigins`.

## 3. Verifikasi Koneksi di Aplikasi
1. Buka aplikasi ClipFlow dan masuk ke menu **Pengaturan**.
2. Klik tombol **Uji Koneksi Infrastruktur** di kartu **Variabel Infrastruktur Server**.
3. Pastikan hasil uji menampilkan status **Terhubung** dengan bucket terdeteksi dan **Presign PUT: Siap**.
