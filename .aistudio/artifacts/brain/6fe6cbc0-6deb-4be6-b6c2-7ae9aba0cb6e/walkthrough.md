# ClipMedia — Final Production-Readiness Audit

# Security Summary

- **API Key Group-Scope Enforcement (`server/routes/v1.ts`)**: Tightened job creation for Muse Agent API keys so that keys restricted to specific account groups can no longer target accounts outside those groups by passing direct `accountIds` or `targetAccounts`. Requests outside allowed groups now return HTTP `403`.
- **OAuth Popup Origin Strictness (`src/pages/AccountsPage.tsx`, `src/pages/IntegrationsPage.tsx`)**: Restricted the OAuth callback `postMessage` listener from permissive wildcard host matching to exact `window.location.origin` matching.
- **External Link & CSV Export Safety (`src/pages/QueuePage.tsx`, `src/pages/HistoryPage.tsx`)**: Validated that published URLs use `https://` before rendering clickable links, and neutralized leading spreadsheet formula characters (`=`, `+`, `-`, `@`, tab, carriage return) in CSV history exports.
- **Resumable Upload Destination Validation (`server/adapters/publisher.ts`)**: Verified that YouTube resumable upload `Location` headers use `https:` on `*.googleapis.com`, and that TikTok and Facebook upload endpoints use `https://` before sending media bytes.
- **Multi-Instance Serverless Reliability (`api/index.ts`, `server/sync.ts`, `server/oauth.ts`, `server/routes/app.ts`, `server/routes/v1.ts`)**:
  - Updated `api/index.ts` to await Express response completion before Vercel terminates the serverless invocation.
  - Added synchronous Supabase persistence (`syncAfterWrite`, `deleteRemoteRecordSafe`) and remote OAuth `state` persistence (`persistOAuthStateRemote`, `consumeOAuthStateRemote`) when running in serverless environments so writes and OAuth callbacks survive cold starts and multi-instance routing.
  - Made manual queue retries reset `retry_count = 0` and clamp future `scheduled_for` timestamps to `now`, and bounded serverless immediate queue execution to avoid Vercel execution timeouts.
  - Added HTTP status and timeout validation on remote URL-to-R2 ingestion in `/api/v1/media/complete`, plus multi-chunk upload support for TikTok videos larger than 64 MB.
- **Outgoing-Only Telegram Safety (`server/telegram.ts`)**: Confirmed that Telegram integration strictly calls only `getMe`, `getChat`, and `sendMessage` and never mutates existing bot webhooks (`setWebhook`, `deleteWebhook`, `getUpdates`).
- **Dependency Audit**: `bun audit` checked 296 packages with 0 vulnerabilities.

## PoC Verification

All runtime verification checks were executed against the Vercel serverless entrypoint (`VERCEL=1`, `api/index.ts`) using an isolated temporary `/tmp/.clipflow-data` directory that was deleted immediately after testing (zero changes to persistent workspace data):

1. **Serverless Entrypoint & Health**: `GET /api/v1/health` returned HTTP `200` and resolved cleanly without premature serverless shutdown.
2. **Authentication & Cron Guards**: Unauthenticated requests to `/api/settings`, `/api/infra/test`, `/api/cron/process-queue`, `/api/v1/accounts`, and `/api/media/local-upload/test-id` all returned HTTP `401`.
3. **API Key Group-Scope Isolation**: A `publish:write` API key restricted to one account group attempted `POST /api/v1/publish` targeting an account outside that group via direct `accountIds`; the server rejected the request with HTTP `403`.
4. **OAuth Callback Script Escaping**: `GET /api/oauth/callback/youtube?error=access_denied&error_description=<script>alert(1)</script>` returned escaped JSON (`\u003cscript\u003e`) with `hasRawScript: false` and `window.location.origin` as the `postMessage` target.
5. **Private Network & Unsafe Protocol Blocking**: `validateExternalUrl` blocked `http://127.0.0.1:3000/secret`, `https://127.0.0.1/secret`, `https://169.254.169.254/latest/meta-data/`, `https://localhost/admin`, `file:///etc/passwd`, and `javascript:alert(1)`.
6. **Production Build & TypeScript Check**: `vite build` (`compile_applet`) and `tsc --noEmit` (`lint_applet`) both completed with exit code `0`.

## Pending Post-Remix Environment Setup

Because this project is a fresh Remix, the 9 required infrastructure environment variables (and optional `ADMIN_PASSCODE`) are not yet populated in the environment:
- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`
- `TOKEN_ENCRYPTION_KEY`, `CRON_SECRET`
- Optional: `ADMIN_PASSCODE`, and `NEXT_PUBLIC_APP_URL` (remains optional until deployment).

Once these secrets are configured in Vercel Environment Variables (and AI Studio Secrets if testing live here), run the built-in connectivity tests in **Pengaturan** to verify live Supabase 20-table parity and live Cloudflare R2 upload/preview/delete.
