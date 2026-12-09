import { getActiveSupabaseAccessToken } from './lib/supabaseClient';

// In-memory Supabase user access token holder (kept synced with Supabase Auth session).
let authToken: string | null = null;
let unauthorizedHandler: ((message: string) => void) | null = null;

export function setAuthToken(token: string | null): void {
  authToken = token;
}

export function getAuthToken(): string | null {
  return authToken;
}

export function setUnauthorizedHandler(handler: ((message: string) => void) | null): void {
  unauthorizedHandler = handler;
}

export type ApiErrorSource = 'supabase' | 'backend' | 'hosting';

function sanitizeClientErrorText(raw: string): string {
  return raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/sb_secret_[A-Za-z0-9._-]+/gi, '[REDACTED]')
    .replace(/sb_publishable_[A-Za-z0-9._-]+/gi, '[REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
}

export class ApiError extends Error {
  status: number;
  endpoint: string;
  errorCode?: string;
  errorCategory?: string;
  errorSource: ApiErrorSource;
  supabaseProjectHost?: string | null;

  constructor(
    message: string,
    opts: {
      status: number;
      endpoint: string;
      errorCode?: string;
      errorCategory?: string;
      errorSource: ApiErrorSource;
      supabaseProjectHost?: string | null;
    }
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = opts.status;
    this.endpoint = opts.endpoint;
    this.errorCode = opts.errorCode;
    this.errorCategory = opts.errorCategory;
    this.errorSource = opts.errorSource;
    this.supabaseProjectHost = opts.supabaseProjectHost;
  }
}

const PUBLIC_UNAUTH_PATHS = new Set(['/api/health', '/api/auth/status']);

function isCloudRunProxyHost(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname.toLowerCase();
  return host.endsWith('.run.app');
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (!headers.has('Content-Type') && options.body && typeof options.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }
  if (!headers.has('X-Requested-With')) {
    headers.set('X-Requested-With', 'ClipMedia');
  }

  const normalizedPath = path.split('?')[0];
  if (!PUBLIC_UNAUTH_PATHS.has(normalizedPath)) {
    const liveToken = (await getActiveSupabaseAccessToken()) || authToken;
    if (liveToken) {
      authToken = liveToken;
      // Always send X-ClipMedia-Auth so Google AI Studio Preview / Cloud Run proxy
      // never intercepts non-Google JWTs on the Authorization header with HTTP 403.
      if (!headers.has('X-ClipMedia-Auth')) {
        headers.set('X-ClipMedia-Auth', liveToken);
      }
      if (!isCloudRunProxyHost() && !headers.has('Authorization')) {
        headers.set('Authorization', `Bearer ${liveToken}`);
      }
    }
  }

  let res: Response;
  try {
    res = await fetch(path, {
      ...options,
      credentials: 'include',
      headers,
    });
  } catch (err) {
    throw new ApiError(
      err instanceof Error ? `Gagal terhubung ke server API: ${err.message}` : 'Gagal terhubung ke server API.',
      {
        status: 0,
        endpoint: path,
        errorCode: 'NETWORK_ERROR',
        errorCategory: 'network',
        errorSource: 'hosting',
      }
    );
  }

  const text = await res.text();
  let json: Record<string, unknown> = {};
  let invalidJsonResponse = false;
  if (text && text.trim().length > 0) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === 'object') {
        json = parsed as Record<string, unknown>;
      } else {
        invalidJsonResponse = true;
      }
    } catch {
      invalidJsonResponse = true;
    }
  }

  if (!res.ok) {
    const backendHeader = res.headers.get('x-clipmedia-source') === 'backend';
    const rawSource = typeof json.errorSource === 'string' ? json.errorSource : null;
    const errorSource: ApiErrorSource =
      rawSource === 'supabase' || rawSource === 'backend' || rawSource === 'hosting'
        ? rawSource
        : backendHeader
        ? 'backend'
        : 'hosting';

    const jsonErrMsg =
      (typeof json.error === 'string' && json.error.trim()) ||
      (typeof json.message === 'string' && json.message.trim()) ||
      (typeof json.msg === 'string' && json.msg.trim()) ||
      (typeof json.error_description === 'string' && json.error_description.trim()) ||
      '';

    const titleMatch = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const bodyFallback = titleMatch?.[1]
      ? sanitizeClientErrorText(titleMatch[1])
      : sanitizeClientErrorText(text);

    const errMsg =
      jsonErrMsg ||
      (errorSource === 'hosting' && res.status === 403
        ? `Akses ke ${path} ditolak (HTTP 403) oleh proxy/lingkungan hosting sebelum mencapai backend ClipMedia${bodyFallback ? `: ${bodyFallback}` : '.'}`
        : bodyFallback
        ? `HTTP ${res.status} (${path}): ${bodyFallback}`
        : `Permintaan ke ${path} gagal dengan status HTTP ${res.status}.`);

    const errorCode =
      typeof json.errorCode === 'string'
        ? json.errorCode
        : typeof json.code === 'string'
        ? json.code
        : errorSource === 'hosting'
        ? `HOSTING_HTTP_${res.status}`
        : `HTTP_${res.status}`;

    const endpoint = typeof json.endpoint === 'string' ? json.endpoint : path;

    if (res.status === 401 && !path.startsWith('/api/auth/') && unauthorizedHandler) {
      unauthorizedHandler(errMsg);
    }
    throw new ApiError(errMsg, {
      status: res.status,
      endpoint,
      errorCode,
      errorCategory: typeof json.errorCategory === 'string' ? json.errorCategory : errorSource === 'hosting' ? 'network' : undefined,
      errorSource,
      supabaseProjectHost: typeof json.supabaseProjectHost === 'string' ? json.supabaseProjectHost : null,
    });
  }

  if (invalidJsonResponse) {
    throw new ApiError(
      `Server mengembalikan respons non-JSON yang tidak valid untuk ${path}.`,
      {
        status: res.status || 502,
        endpoint: path,
        errorCode: 'INVALID_API_RESPONSE',
        errorCategory: 'network',
        errorSource: 'hosting',
      }
    );
  }

  return json as T;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatDateId(iso: string | null | undefined, tz = 'Asia/Jakarta'): string {
  if (!iso) return '-';
  try {
    return new Intl.DateTimeFormat('id-ID', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: tz,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function formatDurationSec(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '-';
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export async function computeFileSha256(file: File): Promise<string> {
  const slice = file.size > 20 * 1024 * 1024 ? file.slice(0, 20 * 1024 * 1024) : file;
  const buffer = await slice.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hex = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex}-${file.size}`;
}

export function extractVideoMetadata(
  file: File
): Promise<{ durationSeconds: number; width: number; height: number; previewUrl: string }> {
  return new Promise((resolve) => {
    const previewUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.src = previewUrl;
    video.onloadedmetadata = () => {
      resolve({
        durationSeconds: Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : 0,
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        previewUrl,
      });
    };
    video.onerror = () => {
      resolve({ durationSeconds: 0, width: 0, height: 0, previewUrl });
    };
  });
}

export function extractVideoMetadataAndThumbnail(file: File): Promise<{
  durationSeconds: number;
  width: number;
  height: number;
  aspectRatio: string | null;
  previewUrl: string;
  thumbnailBlob: Blob | null;
  thumbnailPreviewUrl: string | null;
}> {
  return new Promise((resolve) => {
    const previewUrl = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;
    video.src = previewUrl;

    let settled = false;
    const finish = (
      durationSeconds: number,
      width: number,
      height: number,
      thumbnailBlob: Blob | null
    ) => {
      if (settled) return;
      settled = true;
      let aspectRatio: string | null = null;
      if (width > 0 && height > 0) {
        const r = width / height;
        if (Math.abs(r - 9 / 16) < 0.04) aspectRatio = '9:16';
        else if (Math.abs(r - 16 / 9) < 0.04) aspectRatio = '16:9';
        else if (Math.abs(r - 1) < 0.04) aspectRatio = '1:1';
        else if (Math.abs(r - 4 / 5) < 0.04) aspectRatio = '4:5';
        else aspectRatio = `${r.toFixed(2)}:1`;
      }
      resolve({
        durationSeconds,
        width,
        height,
        aspectRatio,
        previewUrl,
        thumbnailBlob,
        thumbnailPreviewUrl: thumbnailBlob ? URL.createObjectURL(thumbnailBlob) : null,
      });
    };

    const timeout = window.setTimeout(() => {
      finish(
        Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : 0,
        video.videoWidth || 0,
        video.videoHeight || 0,
        null
      );
    }, 6500);

    const captureFrame = () => {
      try {
        const vw = video.videoWidth || 0;
        const vh = video.videoHeight || 0;
        const dur = Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : 0;
        if (vw <= 0 || vh <= 0) {
          window.clearTimeout(timeout);
          finish(dur, vw, vh, null);
          return;
        }
        const maxDim = 640;
        const scale = Math.min(1, maxDim / Math.max(vw, vh));
        const cw = Math.max(1, Math.round(vw * scale));
        const ch = Math.max(1, Math.round(vh * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          window.clearTimeout(timeout);
          finish(dur, vw, vh, null);
          return;
        }
        ctx.drawImage(video, 0, 0, cw, ch);
        canvas.toBlob(
          (blob) => {
            window.clearTimeout(timeout);
            finish(dur, vw, vh, blob);
          },
          'image/jpeg',
          0.82
        );
      } catch {
        window.clearTimeout(timeout);
        finish(
          Number.isFinite(video.duration) ? Number(video.duration.toFixed(2)) : 0,
          video.videoWidth || 0,
          video.videoHeight || 0,
          null
        );
      }
    };

    video.onloadedmetadata = () => {
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      const targetTime = dur > 1.2 ? Math.min(1.0, dur * 0.12) : 0;
      if (targetTime > 0) {
        video.onseeked = captureFrame;
        try {
          video.currentTime = targetTime;
        } catch {
          video.onloadeddata = captureFrame;
        }
      } else {
        video.onloadeddata = captureFrame;
      }
    };

    video.onerror = () => {
      window.clearTimeout(timeout);
      finish(0, 0, 0, null);
    };
  });
}

export function uploadBlobWithProgress(params: {
  url: string;
  blob: Blob;
  contentType: string;
  onProgress?: (loadedBytes: number, totalBytes: number, pct: number) => void;
  signal?: AbortSignal;
}): Promise<void> {
  const { url, blob, contentType, onProgress, signal } = params;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Unggahan dibatalkan oleh pengguna.', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.setRequestHeader('Content-Type', contentType || 'application/octet-stream');

    const onAbort = () => {
      xhr.abort();
      reject(new DOMException('Unggahan dibatalkan oleh pengguna.', 'AbortError'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && onProgress) {
        const pct = Math.min(100, Math.round((ev.loaded / Math.max(1, ev.total)) * 100));
        onProgress(ev.loaded, ev.total, pct);
      }
    };

    xhr.onload = () => {
      cleanup();
      if (xhr.status >= 200 && xhr.status < 300) {
        if (onProgress) onProgress(blob.size, blob.size, 100);
        resolve();
      } else {
        reject(
          new Error(
            `Unggahan langsung ke penyimpanan gagal (HTTP ${xhr.status}). Periksa kebijakan CORS bucket Cloudflare R2 jika terjadi di produksi.`
          )
        );
      }
    };

    xhr.onerror = () => {
      cleanup();
      reject(
        new Error(
          'Koneksi unggahan ke penyimpanan terputus atau diblokir CORS. Pastikan bucket Cloudflare R2 mengizinkan metode PUT dari domain ini.'
        )
      );
    };

    xhr.onabort = () => {
      cleanup();
    };

    xhr.send(blob);
  });
}

