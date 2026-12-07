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
