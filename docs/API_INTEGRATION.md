# Dokumentasi Integrasi API Muse Agent (`/api/v1`)

ClipFlow menyediakan REST API terversi (`/api/v1/*`) agar agen AI eksternal seperti **Muse** dapat mengunggah video, menjadwalkan publikasi, memantau antrean, serta menerima webhook bertanda tangan HMAC-SHA256.

## Autentikasi
Setiap permintaan ke `/api/v1/*` (kecuali `/api/v1/health` dan `/api/v1/openapi.json`) wajib menyertakan header:
```http
Authorization: Bearer cf_live_xxxxxxxxxxxxxxxxxxxxxxxx
```
Kunci API dibuat melalui halaman **Integrasi** dan hanya disimpan sebagai hash SHA-256 di server.

## Alur Publikasi Muse Agent

1. **Minta URL Unggah Sementara (`POST /api/v1/media/presign`)**
```bash
curl -X POST https://domain-anda.app/api/v1/media/presign \
  -H "Authorization: Bearer cf_live_..." \
  -H "Content-Type: application/json" \
  -d '{
    "filename": "clip_01.mp4",
    "contentType": "video/mp4",
    "fileSizeBytes": 18400200,
    "retentionHours": 168
  }'
```

2. **Unggah Video Langsung ke Presigned URL (PUT)**
```bash
curl -X PUT "<uploadUrl>" -H "Content-Type: video/mp4" --upload-file clip_01.mp4
```

3. **Konfirmasi Unggahan (`POST /api/v1/media/complete`)**
```bash
curl -X POST https://domain-anda.app/api/v1/media/complete \
  -H "Authorization: Bearer cf_live_..." \
  -H "Content-Type: application/json" \
  -d '{
    "mediaAssetId": "<mediaAssetId>",
    "durationSeconds": 42.5,
    "width": 1080,
    "height": 1920
  }'
```

4. **Publikasikan Segera atau Jadwalkan (`POST /api/v1/publish` / `POST /api/v1/schedule`)**
```bash
curl -X POST https://domain-anda.app/api/v1/schedule \
  -H "Authorization: Bearer cf_live_..." \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: muse-clip-01-batch" \
  -d '{
    "mediaAssetId": "<mediaAssetId>",
    "title": "Tips Produktivitas Pagi",
    "caption": "Ringkasan 3 kebiasaan harian kreator.",
    "hashtags": "#shorts #produktivitas",
    "accountGroupIds": ["<groupId>"],
    "scheduledAt": "2026-12-06T09:00:00+07:00"
  }'
```

## Verifikasi Signature Webhook
ClipFlow menandatangani setiap webhook keluar dengan HMAC-SHA256 pada header `X-ClipFlow-Signature`:
```
X-ClipFlow-Signature: sha256=<hex_digest>
```
Hitung `HMAC_SHA256(webhookSecret, rawBody)` dan bandingkan dengan `crypto.timingSafeEqual`.

---

## 6. Telegram Multi-Agent Router & Agent Task Queue (Phase 3)

Setelah **Telegram Multi-Agent Router** diaktifkan secara terkendali oleh Super Admin, ClipMedia menjadi satu-satunya penerima update Telegram (`POST /api/telegram/webhook/:workspaceId`) dan menyalurkan instruksi bahasa alami ke **Persistent Agent Task Queue** yang terisolasi per agen.

Agen AI eksternal (seperti **Muse Clipping** dan **Muse 3D Studio**) **tidak memerlukan Bot Token Telegram** dan **tidak boleh memanggil Telegram `getUpdates`**. Agen cukup melakukan outbound REST polling menggunakan API Key masing-masing:

1. `GET /api/v1/agent/me` — verifikasi identitas, grup, dan akun yang diizinkan.
2. `POST /api/v1/tasks/claim` — klaim tugas tertunda berikutnya secara atomik (`FOR UPDATE SKIP LOCKED`) dengan `workerId` dan `leaseSeconds`. Mengembalikan `{"claimed": false, "task": null}` jika antrean kosong.
3. `GET /api/v1/tasks/:id` — cek detail tugas dan status pembatalan (`cancelled: true/false`).
4. `POST /api/v1/tasks/:id/progress` — laporkan progres (`progressPct`, `progressMessage`); ClipMedia mengedit satu pesan progres Telegram secara *in-place* tanpa spam.
5. `POST /api/v1/tasks/:id/lease` — perpanjang lease untuk tugas produksi video panjang.
6. `POST /api/v1/tasks/:id/request-input` — minta klarifikasi dari pengguna di Telegram (`waiting_for_input`).
7. `POST /api/v1/tasks/:id/approval` — kirim kartu persetujuan publikasi terikat `payload_hash` SHA-256 ke Telegram (memvalidasi kepemilikan media & izin akun agen di backend).
8. `POST /api/v1/tasks/:id/complete` — kirim hasil akhir (+ tautan pratinjau media aman / tautan publikasi opsional) ke percakapan Telegram pengguna.
9. `POST /api/v1/tasks/:id/fail` — laporkan kegagalan (`retryable: true` akan mengantrekan ulang otomatis jika `attempt_count < max_attempts`).

Panduan connector siap tempel untuk setiap agen dapat disalin langsung dari halaman **AI Agents > Detail Agen > Panduan & Connector**.

