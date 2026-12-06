# Panduan Pengaturan OAuth 2.0 Media Sosial (Dinamis)

ClipFlow tidak mewajibkan kredensial media sosial maupun `NEXT_PUBLIC_APP_URL` saat build atau deployment awal. Integrasi OAuth dinonaktifkan secara default hingga administrator mengatur **URL Produksi** HTTPS tepercaya di halaman **Pengaturan**. Setelah URL Produksi diatur, isi Client ID / App ID dan Secret secara langsung di halaman **Integrasi**. Semua kredensial dienkripsi dengan **AES-256-GCM** menggunakan `TOKEN_ENCRYPTION_KEY`.

## 1. YouTube Shorts (YouTube Data API v3)
- **Konsol**: Google Cloud Console → APIs & Services → Credentials.
- **API Wajib**: Aktifkan *YouTube Data API v3*.
- **OAuth Redirect URI**: `<PRODUCTION_URL>/api/oauth/callback/youtube`
- **Scopes**: `https://www.googleapis.com/auth/youtube.upload`, `https://www.googleapis.com/auth/youtube.readonly`
- **Catatan**: Proyek baru berstatus *Testing* membatasi video menjadi *private* hingga melewati verifikasi OAuth & audit YouTube API.

## 2. TikTok (TikTok Content Posting API)
- **Konsol**: TikTok for Developers → Manage Apps.
- **Produk Wajib**: *Login Kit* & *Content Posting API*.
- **Redirect URI**: `<APP_URL>/api/oauth/callback/tiktok`
- **Scopes**: `user.info.basic`, `video.publish`, `video.upload`
- **Catatan**: Publikasi publik memerlukan persetujuan App Review dari TikTok; aplikasi sandbox hanya memposting sebagai *Self Only*.

## 3. Facebook Reels (Facebook Graph API)
- **Konsol**: Meta for Developers → My Apps.
- **Produk Wajib**: *Facebook Login for Business*.
- **Redirect URI**: `<APP_URL>/api/oauth/callback/facebook`
- **Permissions**: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`
- **Catatan**: Membutuhkan Halaman Facebook (Page) dan lolos Meta App Review untuk pengguna non-admin.

## 4. Instagram Reels (Instagram Content Publishing API)
- **Konsol**: Meta for Developers → Instagram Graph API / Instagram API with Instagram Login.
- **Redirect URI**: `<APP_URL>/api/oauth/callback/instagram`
- **Permissions**: `instagram_basic`, `instagram_content_publish`, `pages_show_list`
- **Catatan**: Akun Instagram harus bertipe **Business** atau **Creator** yang tertaut ke Facebook Page.
