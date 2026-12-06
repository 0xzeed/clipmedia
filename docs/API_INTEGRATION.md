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
