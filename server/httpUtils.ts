import crypto from 'node:crypto';
import type { Request, Response } from 'express';

export interface PaginationParams {
  limit: number;
  offset: number;
  page: number;
  pageSize: number;
}

export interface PaginationMeta {
  total: number;
  totalItems: number;
  limit: number;
  offset: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasMore: boolean;
}

/**
 * Parses backward-compatible pagination query params.
 * Accepts either limit/offset or page/pageSize (limit takes precedence when offset is provided).
 */
export function parsePaginationParams(
  query: Request['query'] | Record<string, unknown>,
  defaultLimit = 30,
  maxLimit = 100
): PaginationParams {
  const rawLimit = query.limit ?? query.pageSize;
  const parsedLimit = Number(rawLimit);
  const limit =
    Number.isFinite(parsedLimit) && parsedLimit >= 1
      ? Math.min(maxLimit, Math.floor(parsedLimit))
      : defaultLimit;

  const hasExplicitOffset = query.offset !== undefined && query.offset !== '';
  if (hasExplicitOffset) {
    const parsedOffset = Number(query.offset);
    const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.floor(parsedOffset) : 0;
    const page = Math.floor(offset / limit) + 1;
    return { limit, offset, page, pageSize: limit };
  }

  const parsedPage = Number(query.page);
  const page = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.floor(parsedPage) : 1;
  const offset = (page - 1) * limit;
  return { limit, offset, page, pageSize: limit };
}

export function buildPaginationMeta(total: number, params: PaginationParams): PaginationMeta {
  const safeTotal = Math.max(0, Math.floor(total));
  const totalPages = Math.max(1, Math.ceil(safeTotal / params.limit));
  return {
    total: safeTotal,
    totalItems: safeTotal,
    limit: params.limit,
    offset: params.offset,
    page: params.page,
    pageSize: params.limit,
    totalPages,
    hasMore: params.offset + params.limit < safeTotal,
  };
}

export function truncatePreview(text: unknown, maxLen = 180): string {
  if (typeof text !== 'string') return '';
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen).trimEnd()}…`;
}

/**
 * Safely parses delta-sync timestamp query params (?since=... or ?updated_after=...).
 * Returns a normalized UTC ISO string or null if absent/invalid.
 */
export function parseSinceParam(
  query: Request['query'] | Record<string, unknown>
): string | null {
  const raw = query.since ?? query.updated_after ?? query.updatedAfter;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  return parsed.toISOString();
}

/**
 * Computes a lightweight weak ETag for JSON responses and returns 304 Not Modified
 * when the client's If-None-Match header matches.
 */
export function sendJsonWithEtag(
  req: Request,
  res: Response,
  payload: unknown,
  maxAgeSeconds = 15
): void {
  const body = JSON.stringify(payload);
  const hash = crypto.createHash('sha1').update(body).digest('base64url').slice(0, 16);
  const etag = `W/"${hash}"`;

  res.setHeader('ETag', etag);
  res.setHeader('Vary', 'Accept-Encoding, Authorization');
  res.setHeader(
    'Cache-Control',
    `private, max-age=${maxAgeSeconds}, stale-while-revalidate=${Math.max(30, maxAgeSeconds * 2)}`
  );

  const ifNoneMatch = req.headers['if-none-match'];
  if (typeof ifNoneMatch === 'string') {
    const candidates = ifNoneMatch.split(',').map((s) => s.trim());
    if (candidates.includes(etag) || candidates.includes('*')) {
      res.status(304).end();
      return;
    }
  }

  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.send(body);
}

// Per-instance TTL & in-flight deduplication cache for Supabase hydration calls
export type CacheOutcomeStatus = 'HIT' | 'MISS' | 'DEDUP' | 'BYPASS';
const ttlCacheTimestamps = new Map<string, number>();
const ttlCacheValues = new Map<string, unknown>();
const ttlCacheLastOutcome = new Map<string, { status: CacheOutcomeStatus; at: number }>();
const inFlightRequests = new Map<string, Promise<unknown>>();
const MAX_CACHE_ENTRIES = 500;

function pruneCacheIfNeeded(map: Map<string, unknown>): void {
  if (map.size <= MAX_CACHE_ENTRIES) return;
  const oldestKey = map.keys().next().value;
  if (oldestKey !== undefined) {
    map.delete(oldestKey);
    ttlCacheTimestamps.delete(oldestKey);
    ttlCacheLastOutcome.delete(oldestKey);
  }
}

export async function runWithTtlDedup<T>(
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  force = false
): Promise<T> {
  const now = Date.now();
  if (!force) {
    const lastTs = ttlCacheTimestamps.get(key);
    if (lastTs !== undefined && now - lastTs < ttlMs && ttlCacheValues.has(key)) {
      ttlCacheLastOutcome.set(key, { status: 'HIT', at: lastTs });
      return ttlCacheValues.get(key) as T;
    }
    const existing = inFlightRequests.get(key);
    if (existing) {
      ttlCacheLastOutcome.set(key, { status: 'DEDUP', at: lastTs ?? now });
      return existing as Promise<T>;
    }
  }

  const promise = (async () => {
    try {
      const result = await fn();
      const finishedAt = Date.now();
      ttlCacheTimestamps.set(key, finishedAt);
      ttlCacheValues.set(key, result);
      ttlCacheLastOutcome.set(key, { status: 'MISS', at: finishedAt });
      pruneCacheIfNeeded(ttlCacheValues);
      return result;
    } finally {
      inFlightRequests.delete(key);
    }
  })();

  inFlightRequests.set(key, promise);
  return promise;
}

export function getTtlCacheMeta(key: string): { status: CacheOutcomeStatus; ageMs: number } {
  const outcome = ttlCacheLastOutcome.get(key);
  if (!outcome) return { status: 'BYPASS', ageMs: 0 };
  const ts = ttlCacheTimestamps.get(key) ?? outcome.at;
  return { status: outcome.status, ageMs: Math.max(0, Date.now() - ts) };
}

export function getTtlCacheMetaByPrefix(prefix: string): { status: CacheOutcomeStatus; ageMs: number } {
  let latestKey: string | null = null;
  let latestTs = -1;
  for (const [k, outcome] of ttlCacheLastOutcome.entries()) {
    if (k.startsWith(prefix) && outcome.at >= latestTs) {
      latestTs = outcome.at;
      latestKey = k;
    }
  }
  return latestKey ? getTtlCacheMeta(latestKey) : { status: 'BYPASS', ageMs: 0 };
}

export function setCacheDiagnosticsHeaders(
  res: Response,
  options: { cacheKey?: string; cachePrefix?: string; limit?: number; count?: number; since?: string | null }
): void {
  const meta = options.cacheKey
    ? getTtlCacheMeta(options.cacheKey)
    : options.cachePrefix
      ? getTtlCacheMetaByPrefix(options.cachePrefix)
      : null;
  if (meta) {
    res.setHeader('X-ClipMedia-Cache', meta.status);
    res.setHeader('X-ClipMedia-Cache-Age', String(meta.ageMs));
  }
  if (typeof options.limit === 'number') {
    res.setHeader('X-ClipMedia-List-Limit', String(options.limit));
  }
  if (typeof options.count === 'number') {
    res.setHeader('X-ClipMedia-List-Count', String(options.count));
  }
  if (options.since) {
    res.setHeader('X-ClipMedia-Delta-Since', options.since);
  }
  res.setHeader('X-ClipMedia-Server-Time', new Date().toISOString());
}

export function invalidateTtlPrefix(prefix: string): void {
  for (const key of Array.from(ttlCacheTimestamps.keys())) {
    if (key.startsWith(prefix)) {
      ttlCacheTimestamps.delete(key);
      ttlCacheValues.delete(key);
      ttlCacheLastOutcome.delete(key);
    }
  }
}

// Lightweight remote write throttler for noisy metadata updates (last_used_at, last_activity_at, idle heartbeats)
const writeThrottleMap = new Map<string, number>();

export function shouldRunThrottledWrite(key: string, intervalMs: number): boolean {
  const now = Date.now();
  const last = writeThrottleMap.get(key);
  if (last !== undefined && now - last < intervalMs) {
    return false;
  }
  writeThrottleMap.set(key, now);
  if (writeThrottleMap.size > MAX_CACHE_ENTRIES) {
    const oldest = writeThrottleMap.keys().next().value;
    if (oldest !== undefined) writeThrottleMap.delete(oldest);
  }
  return true;
}

/**
 * Returns true if the API request path is a high-frequency polling endpoint whose
 * routine 2xx responses should not be mirrored row-by-row into Supabase api_activity_logs.
 */
export function isHighFrequencyPollingPath(method: string, path: string): boolean {
  const cleanPath = path.split('?')[0].toLowerCase();
  if (cleanPath.endsWith('/tasks/claim') || cleanPath.endsWith('/tasks/peek')) {
    return true;
  }
  if (method === 'GET' && (cleanPath.endsWith('/tasks') || cleanPath.endsWith('/agent/me'))) {
    return true;
  }
  if (cleanPath.endsWith('/agent/heartbeat') || cleanPath.endsWith('/health')) {
    return true;
  }
  return false;
}
