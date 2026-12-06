import { db, getTrustedProductionUrl, newId, nowIso } from '../db.ts';
import type { PlatformType } from '../db.ts';
import { decryptSecret, encryptSecret } from '../crypto.ts';
import { getDecryptedIntegrationCredentials } from '../oauth.ts';
import { getReadableMediaStream, getTemporaryDownloadUrl } from '../storage.ts';
import { scheduleBackgroundSync } from '../sync.ts';

export interface PublishJobRow {
  id: string;
  workspace_id: string;
  post_id: string;
  post_target_id: string;
  media_asset_id: string;
  social_account_id: string;
  platform: PlatformType;
  status: string;
  progress_pct: number;
  idempotency_key: string;
  retry_count: number;
  max_retries: number;
  scheduled_for: string;
  next_retry_at: string | null;
}

export interface AdapterPublishResult {
  platformPostId: string;
  publishedUrl: string;
}

export class PublishAdapterError extends Error {
  public readonly code: string;
  public readonly transient: boolean;
  public readonly actionRequired: boolean;
  public readonly httpStatus?: number;

  constructor(
    message: string,
    opts: { code: string; transient?: boolean; actionRequired?: boolean; httpStatus?: number }
  ) {
    super(message);
    this.code = opts.code;
    this.transient = Boolean(opts.transient);
    this.actionRequired = Boolean(opts.actionRequired);
    this.httpStatus = opts.httpStatus;
  }
}

export function appendJobLog(
  workspaceId: string,
  jobId: string,
  level: 'info' | 'warn' | 'error',
  message: string,
  context: Record<string, unknown> = {}
): void {
  db.prepare(
    `INSERT INTO publish_logs (id, workspace_id, publish_job_id, level, message, context_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(newId(), workspaceId, jobId, level, message, JSON.stringify(context), nowIso());
}

async function getValidAccessToken(
  workspaceId: string,
  socialAccountId: string,
  platform: PlatformType
): Promise<{ accessToken: string; accountMetadata: Record<string, unknown> }> {
  const account = db
    .prepare(`SELECT * FROM social_accounts WHERE id = ? AND workspace_id = ?`)
    .get(socialAccountId, workspaceId) as
    | { id: string; platform_account_id: string; connection_status: string; metadata_json: string }
    | undefined;

  if (!account) {
    throw new PublishAdapterError('Akun media sosial tidak ditemukan.', {
      code: 'ACCOUNT_NOT_FOUND',
      actionRequired: true,
    });
  }

  if (account.connection_status === 'Disconnected') {
    throw new PublishAdapterError('Akun media sosial sudah diputuskan. Hubungkan ulang terlebih dahulu.', {
      code: 'ACCOUNT_DISCONNECTED',
      actionRequired: true,
    });
  }

  const cred = db
    .prepare(`SELECT * FROM oauth_credentials WHERE social_account_id = ?`)
    .get(socialAccountId) as
    | {
        id: string;
        access_token_encrypted: string;
        refresh_token_encrypted: string | null;
        expires_at: string | null;
      }
    | undefined;

  if (!cred) {
    throw new PublishAdapterError('Kredensial OAuth akun tidak ditemukan.', {
      code: 'CREDENTIALS_MISSING',
      actionRequired: true,
    });
  }

  let accessToken = decryptSecret(cred.access_token_encrypted);
  const metadata = JSON.parse(account.metadata_json || '{}') as Record<string, unknown>;
  const isExpiring =
    cred.expires_at && new Date(cred.expires_at).getTime() - Date.now() < 5 * 60 * 1000;

  if (isExpiring && cred.refresh_token_encrypted) {
    const refreshToken = decryptSecret(cred.refresh_token_encrypted);
    const { clientId, clientSecret } = getDecryptedIntegrationCredentials(workspaceId, platform);

    if (platform === 'youtube') {
      const r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: 'refresh_token',
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await r.json()) as { access_token?: string; expires_in?: number; error?: string };
      if (!r.ok || !data.access_token) {
        db.prepare(`UPDATE social_accounts SET connection_status = 'Token Expired', updated_at = ? WHERE id = ?`).run(
          nowIso(),
          socialAccountId
        );
        throw new PublishAdapterError(`Token YouTube kedaluwarsa: ${data.error || r.status}`, {
          code: 'TOKEN_EXPIRED',
          actionRequired: true,
          httpStatus: r.status,
        });
      }
      accessToken = data.access_token;
      const newExpiry = new Date(Date.now() + Number(data.expires_in || 3600) * 1000).toISOString();
      db.prepare(
        `UPDATE oauth_credentials SET access_token_encrypted = ?, expires_at = ?, rotated_at = ?, updated_at = ? WHERE id = ?`
      ).run(encryptSecret(accessToken), newExpiry, nowIso(), nowIso(), cred.id);
      db.prepare(`UPDATE social_accounts SET token_expires_at = ?, updated_at = ? WHERE id = ?`).run(
        newExpiry,
        nowIso(),
        socialAccountId
      );
      scheduleBackgroundSync(workspaceId);
    } else if (platform === 'tiktok') {
      const r = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_key: clientId,
          client_secret: clientSecret,
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await r.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error_description?: string;
      };
      if (!r.ok || !data.access_token) {
        db.prepare(`UPDATE social_accounts SET connection_status = 'Token Expired', updated_at = ? WHERE id = ?`).run(
          nowIso(),
          socialAccountId
        );
        throw new PublishAdapterError(`Token TikTok kedaluwarsa: ${data.error_description || r.status}`, {
          code: 'TOKEN_EXPIRED',
          actionRequired: true,
          httpStatus: r.status,
        });
      }
      accessToken = data.access_token;
      const newExpiry = new Date(Date.now() + Number(data.expires_in || 86400) * 1000).toISOString();
      db.prepare(
        `UPDATE oauth_credentials SET access_token_encrypted = ?, refresh_token_encrypted = COALESCE(?, refresh_token_encrypted), expires_at = ?, rotated_at = ?, updated_at = ? WHERE id = ?`
      ).run(
        encryptSecret(accessToken),
        data.refresh_token ? encryptSecret(data.refresh_token) : null,
        newExpiry,
        nowIso(),
        nowIso(),
        cred.id
      );
      db.prepare(`UPDATE social_accounts SET token_expires_at = ?, updated_at = ? WHERE id = ?`).run(
        newExpiry,
        nowIso(),
        socialAccountId
      );
      scheduleBackgroundSync(workspaceId);
    }
  } else if (isExpiring && !cred.refresh_token_encrypted) {
    db.prepare(`UPDATE social_accounts SET connection_status = 'Token Expired', updated_at = ? WHERE id = ?`).run(
      nowIso(),
      socialAccountId
    );
    throw new PublishAdapterError('Token akses telah kedaluwarsa. Silakan hubungkan ulang akun Anda.', {
      code: 'TOKEN_EXPIRED',
      actionRequired: true,
    });
  }

  return { accessToken, accountMetadata: metadata };
}

export async function publishToOfficialPlatform(job: PublishJobRow): Promise<AdapterPublishResult> {
  // 1. Verify integration config is enabled & configured
  const integration = db
    .prepare(`SELECT is_enabled, status FROM integration_configs WHERE workspace_id = ? AND platform = ?`)
    .get(job.workspace_id, job.platform) as { is_enabled: number; status: string } | undefined;

  if (!integration || integration.status === 'Not Configured') {
    throw new PublishAdapterError(`Integrasi ${job.platform} belum dikonfigurasi.`, {
      code: 'INTEGRATION_NOT_CONFIGURED',
      actionRequired: true,
    });
  }
  if (!integration.is_enabled) {
    throw new PublishAdapterError(`Integrasi ${job.platform} sedang dinonaktifkan.`, {
      code: 'INTEGRATION_DISABLED',
      actionRequired: true,
    });
  }

  // 2. Load post, target, media asset, and access token
  const post = db
    .prepare(`SELECT * FROM posts WHERE id = ?`)
    .get(job.post_id) as { title: string; universal_caption: string; hashtags: string; tags?: string };
  const target = db
    .prepare(`SELECT * FROM post_targets WHERE id = ?`)
    .get(job.post_target_id) as { custom_caption: string | null; custom_title: string | null; privacy_status: string };
  const media = db
    .prepare(`SELECT * FROM media_assets WHERE id = ?`)
    .get(job.media_asset_id) as {
    id: string;
    storage_provider: string;
    object_key: string;
    mime_type: string;
    file_size_bytes: number;
    deleted_at: string | null;
  };

  if (!media || media.deleted_at) {
    throw new PublishAdapterError('File video sementara sudah tidak tersedia di penyimpanan.', {
      code: 'MEDIA_UNAVAILABLE',
      transient: false,
    });
  }

  const { accessToken, accountMetadata } = await getValidAccessToken(
    job.workspace_id,
    job.social_account_id,
    job.platform
  );

  const title = (target.custom_title || post.title).trim();
  const baseCaption = (target.custom_caption || post.universal_caption || '').trim();
  const hashtagsStr = (post.hashtags || '').trim();
  const parsedTags = (post.tags || '')
    .split(/[,\n]+/)
    .map((t) => t.trim().replace(/^#/, ''))
    .filter(Boolean)
    .slice(0, 30);
  const fullDescription = [baseCaption, hashtagsStr].filter(Boolean).join('\n\n');

  appendJobLog(job.workspace_id, job.id, 'info', `Memulai unggahan resmi ke ${job.platform}.`);

  if (job.platform === 'youtube') {
    const { buffer, sizeBytes } = await getReadableMediaStream({
      storageProvider: media.storage_provider,
      objectKey: media.object_key,
    });

    const snippetTitle = title.includes('#Shorts') ? title.slice(0, 100) : `${title} #Shorts`.slice(0, 100);
    const snippetPayload: Record<string, unknown> = {
      title: snippetTitle,
      description: fullDescription,
      categoryId: '22',
    };
    if (parsedTags.length > 0) {
      snippetPayload.tags = parsedTags;
    }

    const initResp = await fetch(
      'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Length': String(sizeBytes),
          'X-Upload-Content-Type': media.mime_type || 'video/mp4',
        },
        body: JSON.stringify({
          snippet: snippetPayload,
          status: {
            privacyStatus: target.privacy_status === 'followers_only' ? 'unlisted' : target.privacy_status,
            selfDeclaredMadeForKids: false,
          },
        }),
        signal: AbortSignal.timeout(20_000),
      }
    );

    if (!initResp.ok) {
      const errText = await initResp.text();
      throw new PublishAdapterError(`YouTube resumable init gagal (${initResp.status}): ${errText.slice(0, 200)}`, {
        code: initResp.status === 401 || initResp.status === 403 ? 'AUTH_OR_APPROVAL_ERROR' : 'YOUTUBE_INIT_ERROR',
        transient: initResp.status === 429 || initResp.status >= 500,
        actionRequired: initResp.status === 401 || initResp.status === 403,
        httpStatus: initResp.status,
      });
    }

    const uploadLocation = initResp.headers.get('location');
    let parsedUploadLoc: URL | null = null;
    try {
      if (uploadLocation) parsedUploadLoc = new URL(uploadLocation);
    } catch {
      parsedUploadLoc = null;
    }
    if (!parsedUploadLoc || parsedUploadLoc.protocol !== 'https:' || !parsedUploadLoc.hostname.endsWith('.googleapis.com')) {
      throw new PublishAdapterError('YouTube tidak mengembalikan header lokasi unggahan HTTPS googleapis.com yang valid.', {
        code: 'YOUTUBE_MISSING_LOCATION',
        transient: true,
      });
    }

    db.prepare(`UPDATE publish_jobs SET progress_pct = 55, status = 'Processing', updated_at = ? WHERE id = ?`).run(
      nowIso(),
      job.id
    );

    const uploadResp = await fetch(parsedUploadLoc.toString(), {
      method: 'PUT',
      headers: {
        'Content-Length': String(sizeBytes),
        'Content-Type': media.mime_type || 'video/mp4',
      },
      body: new Uint8Array(buffer),
      signal: AbortSignal.timeout(45_000),
    });
    const uploadData = (await uploadResp.json()) as { id?: string; error?: { message?: string } };
    if (!uploadResp.ok || !uploadData.id) {
      throw new PublishAdapterError(
        uploadData.error?.message || `Unggahan biner YouTube gagal (${uploadResp.status}).`,
        {
          code: 'YOUTUBE_UPLOAD_ERROR',
          transient: uploadResp.status === 429 || uploadResp.status >= 500,
          httpStatus: uploadResp.status,
        }
      );
    }

    return {
      platformPostId: uploadData.id,
      publishedUrl: `https://youtube.com/shorts/${uploadData.id}`,
    };
  }

  if (job.platform === 'tiktok') {
    const { buffer, sizeBytes } = await getReadableMediaStream({
      storageProvider: media.storage_provider,
      objectKey: media.object_key,
    });
    const privacyMap: Record<string, string> = {
      public: 'PUBLIC_TO_EVERYONE',
      followers_only: 'FOLLOWER_OF_CREATOR',
      unlisted: 'SELF_ONLY',
      private: 'SELF_ONLY',
    };

    const maxSingleChunkBytes = 64 * 1024 * 1024;
    const chunkSize = sizeBytes <= maxSingleChunkBytes ? sizeBytes : 10 * 1024 * 1024;
    const totalChunkCount = sizeBytes <= maxSingleChunkBytes ? 1 : Math.floor(sizeBytes / chunkSize);

    const initResp = await fetch('https://open.tiktokapis.com/v2/post/publish/video/init/', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        post_info: {
          title: [title, fullDescription].filter(Boolean).join(' — ').slice(0, 2200),
          privacy_level: privacyMap[target.privacy_status] || 'SELF_ONLY',
          disable_duet: false,
          disable_comment: false,
          disable_stitch: false,
        },
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: sizeBytes,
          chunk_size: chunkSize,
          total_chunk_count: totalChunkCount,
        },
      }),
      signal: AbortSignal.timeout(20_000),
    });

    const initJson = (await initResp.json()) as {
      data?: { publish_id?: string; upload_url?: string };
      error?: { code?: string; message?: string };
    };
    if (!initResp.ok || !initJson.data?.upload_url || !initJson.data?.publish_id || !initJson.data.upload_url.startsWith('https://')) {
      const code = initJson.error?.code || 'TIKTOK_INIT_ERROR';
      throw new PublishAdapterError(initJson.error?.message || `TikTok init gagal (${initResp.status}).`, {
        code,
        transient: initResp.status === 429 || initResp.status >= 500,
        actionRequired: initResp.status === 401 || initResp.status === 403 || code.includes('scope'),
        httpStatus: initResp.status,
      });
    }

    db.prepare(`UPDATE publish_jobs SET progress_pct = 50, status = 'Processing', updated_at = ? WHERE id = ?`).run(
      nowIso(),
      job.id
    );

    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = i === totalChunkCount - 1 ? sizeBytes - 1 : start + chunkSize - 1;
      const chunkSlice = buffer.subarray(start, end + 1);
      const putResp = await fetch(initJson.data.upload_url, {
        method: 'PUT',
        headers: {
          'Content-Type': media.mime_type || 'video/mp4',
          'Content-Length': String(chunkSlice.byteLength),
          'Content-Range': `bytes ${start}-${end}/${sizeBytes}`,
        },
        body: new Uint8Array(chunkSlice),
        signal: AbortSignal.timeout(45_000),
      });
      if (!putResp.ok) {
        throw new PublishAdapterError(`TikTok file upload gagal (${putResp.status}).`, {
          code: 'TIKTOK_UPLOAD_ERROR',
          transient: putResp.status >= 500,
          httpStatus: putResp.status,
        });
      }
    }

    // Poll status briefly
    const publishId = initJson.data.publish_id;
    const statusResp = await fetch('https://open.tiktokapis.com/v2/post/publish/status/fetch/', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ publish_id: publishId }),
      signal: AbortSignal.timeout(15_000),
    });
    const statusJson = (await statusResp.json()) as {
      data?: { status?: string; fail_reason?: string; publicaly_available_post_id?: string[] };
    };
    if (statusJson.data?.status === 'FAILED') {
      throw new PublishAdapterError(statusJson.data.fail_reason || 'TikTok gagal memproses video.', {
        code: 'TIKTOK_PROCESS_FAILED',
      });
    }
    const postId = statusJson.data?.publicaly_available_post_id?.[0] || publishId;
    return {
      platformPostId: postId,
      publishedUrl: `https://www.tiktok.com/@/video/${postId}`,
    };
  }

  if (job.platform === 'facebook') {
    const pageId = String(accountMetadata.pageId || '');
    if (!pageId) {
      throw new PublishAdapterError('ID Facebook Page tidak ditemukan pada akun.', {
        code: 'MISSING_PAGE_ID',
        actionRequired: true,
      });
    }
    const { buffer, sizeBytes } = await getReadableMediaStream({
      storageProvider: media.storage_provider,
      objectKey: media.object_key,
    });

    const startResp = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/video_reels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upload_phase: 'start',
        access_token: accessToken,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const startJson = (await startResp.json()) as {
      video_id?: string;
      upload_url?: string;
      error?: { message?: string };
    };
    if (!startResp.ok || !startJson.video_id || !startJson.upload_url || !startJson.upload_url.startsWith('https://')) {
      throw new PublishAdapterError(startJson.error?.message || 'Facebook Reels start gagal.', {
        code: 'FB_REELS_START_ERROR',
        actionRequired: startResp.status === 401 || startResp.status === 403,
        transient: startResp.status >= 500 || startResp.status === 429,
        httpStatus: startResp.status,
      });
    }

    db.prepare(`UPDATE publish_jobs SET progress_pct = 55, status = 'Processing', updated_at = ? WHERE id = ?`).run(
      nowIso(),
      job.id
    );

    const ruploadResp = await fetch(startJson.upload_url, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${accessToken}`,
        offset: '0',
        file_size: String(sizeBytes),
      },
      body: new Uint8Array(buffer),
      signal: AbortSignal.timeout(45_000),
    });
    if (!ruploadResp.ok) {
      throw new PublishAdapterError(`Transfer biner Facebook Reels gagal (${ruploadResp.status}).`, {
        code: 'FB_RUPLOAD_ERROR',
        transient: ruploadResp.status >= 500,
        httpStatus: ruploadResp.status,
      });
    }

    const finishResp = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/video_reels`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upload_phase: 'finish',
        video_id: startJson.video_id,
        video_state: 'PUBLISHED',
        description: [title, fullDescription].filter(Boolean).join('\n\n'),
        access_token: accessToken,
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const finishJson = (await finishResp.json()) as { success?: boolean; error?: { message?: string } };
    if (!finishResp.ok || !finishJson.success) {
      throw new PublishAdapterError(finishJson.error?.message || 'Facebook Reels finish gagal.', {
        code: 'FB_REELS_FINISH_ERROR',
        httpStatus: finishResp.status,
      });
    }

    return {
      platformPostId: startJson.video_id,
      publishedUrl: `https://www.facebook.com/reel/${startJson.video_id}`,
    };
  }

  // Instagram Reels via Content Publishing API
  const igUserId = String(accountMetadata.igUserId || '');
  if (!igUserId) {
    throw new PublishAdapterError('ID akun Instagram Business tidak ditemukan.', {
      code: 'MISSING_IG_USER_ID',
      actionRequired: true,
    });
  }
  if (media.storage_provider !== 'r2') {
    throw new PublishAdapterError(
      'Instagram Content Publishing API memerlukan URL video HTTPS publik dari Cloudflare R2.',
      {
        code: 'R2_REQUIRED_FOR_INSTAGRAM',
        actionRequired: true,
      }
    );
  }

  const videoUrl = await getTemporaryDownloadUrl({
    storageProvider: media.storage_provider,
    objectKey: media.object_key,
    baseUrl: getTrustedProductionUrl(job.workspace_id) || '',
    mediaAssetId: media.id,
  });

  const containerResp = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      media_type: 'REELS',
      video_url: videoUrl,
      caption: [title, fullDescription].filter(Boolean).join('\n\n').slice(0, 2200),
      access_token: accessToken,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const containerJson = (await containerResp.json()) as { id?: string; error?: { message?: string } };
  if (!containerResp.ok || !containerJson.id) {
    throw new PublishAdapterError(containerJson.error?.message || 'Pembuatan container Instagram Reels gagal.', {
      code: 'IG_CONTAINER_ERROR',
      actionRequired: containerResp.status === 401 || containerResp.status === 403,
      transient: containerResp.status >= 500 || containerResp.status === 429,
      httpStatus: containerResp.status,
    });
  }

  db.prepare(`UPDATE publish_jobs SET progress_pct = 65, status = 'Processing', updated_at = ? WHERE id = ?`).run(
    nowIso(),
    job.id
  );

  // Poll container status up to 5 times
  let ready = false;
  for (let i = 0; i < 5; i++) {
    const checkResp = await fetch(
      `https://graph.facebook.com/v21.0/${encodeURIComponent(containerJson.id)}?fields=status_code&access_token=${encodeURIComponent(accessToken)}`,
      { signal: AbortSignal.timeout(15_000) }
    );
    const checkJson = (await checkResp.json()) as { status_code?: string };
    if (checkJson.status_code === 'FINISHED') {
      ready = true;
      break;
    }
    if (checkJson.status_code === 'ERROR') {
      throw new PublishAdapterError('Instagram gagal memproses media video.', {
        code: 'IG_PROCESSING_ERROR',
      });
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!ready) {
    throw new PublishAdapterError('Container Instagram masih diproses. Antrean akan memeriksa ulang.', {
      code: 'IG_PROCESSING_TIMEOUT',
      transient: true,
    });
  }

  const pubResp = await fetch(
    `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/media_publish`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        creation_id: containerJson.id,
        access_token: accessToken,
      }),
      signal: AbortSignal.timeout(20_000),
    }
  );
  const pubJson = (await pubResp.json()) as { id?: string; error?: { message?: string } };
  if (!pubResp.ok || !pubJson.id) {
    throw new PublishAdapterError(pubJson.error?.message || 'Publikasi Instagram Reels gagal.', {
      code: 'IG_PUBLISH_ERROR',
      httpStatus: pubResp.status,
    });
  }

  return {
    platformPostId: pubJson.id,
    publishedUrl: `https://www.instagram.com/reel/${pubJson.id}/`,
  };
}
