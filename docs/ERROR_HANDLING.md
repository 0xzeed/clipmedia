# Penanganan Kesalahan (Error Handling) & Pemulihan Antrean

## Kode Status Job Publikasi
- `Draft`: Disimpan tanpa jadwal eksekusi.
- `Queued`: Siap diambil oleh worker antrean.
- `Scheduled`: Menunggu waktu `scheduled_for`.
- `Uploading`: Sedang mengirim biner video ke API resmi platform.
- `Processing`: Video diterima platform dan sedang melalui pemrosesan/polling status.
- `Published`: Platform mengonfirmasi publikasi berhasil beserta URL & Post ID resmi.
- `Failed`: Gagal setelah batas `max_retries` terlewati; video sementara dipertahankan sesuai retensi (default 7 hari).
- `Action Required`: Memerlukan tindakan pengguna (misalnya token kedaluwarsa, izin ditolak, atau akun perlu dihubungkan ulang).
- `Cancelled`: Dibatalkan oleh pengguna atau agen Muse sebelum selesai.

## Strategi Retry & Exponential Backoff
Kesalahan sementara (HTTP 429 rate limit, 5xx timeout, gangguan jaringan) memicu retry otomatis dengan jeda eksponensial:
`delay = retry_backoff_seconds * (2 ^ retry_count)`.

Kesalahan permanen (token dicabut, izin scope tidak mencukupi, format video tidak valid, integrasi dinonaktifkan) langsung menandai job sebagai `Action Required` atau `Failed` tanpa membuang kuota API.
