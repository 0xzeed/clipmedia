import { AsyncLocalStorage } from 'node:async_hooks';

interface EgressBucketStats {
  requests: number;
  responseBytes: number;
  requestBytes: number;
  errors: number;
}

interface HourlyEgressBucket {
  hourKey: string; // YYYY-MM-DDTHH:00Z
  startedAt: string;
  entries: Map<string, EgressBucketStats>;
}

const MAX_HOURLY_BUCKETS = 24;
const MAX_KEYS_PER_BUCKET = 150;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const NUMERIC_SEG_RE = /\/\d+(?=\/|$)/g;

const routeStorage = new AsyncLocalStorage<string>();
const hourlyBuckets = new Map<string, HourlyEgressBucket>();

function currentHourKey(date = new Date()): string {
  return `${date.toISOString().slice(0, 13)}:00Z`;
}

export function normalizeEgressRouteLabel(method: string, rawPath: string): string {
  const cleanPath = (rawPath || '/')
    .split('?')[0]
    .replace(UUID_RE, ':id')
    .replace(NUMERIC_SEG_RE, '/:n')
    .slice(0, 96);
  return `${method.toUpperCase()} ${cleanPath || '/'}`;
}

export function extractSupabaseResourceLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const p = parsed.pathname;
    if (p.startsWith('/rest/v1/rpc/')) {
      const fn = p.slice('/rest/v1/rpc/'.length).split('/')[0] || 'unknown';
      return `rpc:${fn}`;
    }
    if (p.startsWith('/rest/v1/')) {
      const table = p.slice('/rest/v1/'.length).split('/')[0] || 'unknown';
      return `table:${table}`;
    }
    if (p.startsWith('/auth/v1/')) {
      const seg = p.slice('/auth/v1/'.length).split('/')[0] || 'auth';
      return `auth:${seg}`;
    }
    if (p.startsWith('/storage/v1/')) {
      return 'storage:api';
    }
    return `other:${p.split('/').slice(0, 3).join('/')}`;
  } catch {
    return 'unknown';
  }
}

export function runWithEgressRoute<T>(routeLabel: string, fn: () => T): T {
  return routeStorage.run(routeLabel, fn);
}

export function getCurrentEgressRoute(): string {
  return routeStorage.getStore() || 'background/internal';
}

function getOrCreateHourlyBucket(): HourlyEgressBucket {
  const key = currentHourKey();
  let bucket = hourlyBuckets.get(key);
  if (!bucket) {
    bucket = {
      hourKey: key,
      startedAt: `${key.slice(0, 13)}:00:00.000Z`,
      entries: new Map(),
    };
    hourlyBuckets.set(key, bucket);
    while (hourlyBuckets.size > MAX_HOURLY_BUCKETS) {
      const oldest = hourlyBuckets.keys().next().value;
      if (oldest === undefined) break;
      hourlyBuckets.delete(oldest);
    }
  }
  return bucket;
}

export function recordSupabaseEgressSample(params: {
  url: string;
  method?: string;
  status: number;
  responseBytes: number;
  requestBytes?: number;
  routeLabel?: string;
}): void {
  const bucket = getOrCreateHourlyBucket();
  const route = params.routeLabel || getCurrentEgressRoute();
  const resource = extractSupabaseResourceLabel(params.url);
  const op = (params.method || 'GET').toUpperCase();
  const compositeKey = `${route}|${op}|${resource}`;

  let stats = bucket.entries.get(compositeKey);
  if (!stats) {
    if (bucket.entries.size >= MAX_KEYS_PER_BUCKET) {
      const fallbackKey = `${route}|OTHER|other:overflow`;
      stats = bucket.entries.get(fallbackKey);
      if (!stats) {
        stats = { requests: 0, responseBytes: 0, requestBytes: 0, errors: 0 };
        bucket.entries.set(fallbackKey, stats);
      }
    } else {
      stats = { requests: 0, responseBytes: 0, requestBytes: 0, errors: 0 };
      bucket.entries.set(compositeKey, stats);
    }
  }

  stats.requests += 1;
  stats.responseBytes += Math.max(0, Math.floor(params.responseBytes || 0));
  stats.requestBytes += Math.max(0, Math.floor(params.requestBytes || 0));
  if (params.status >= 400) stats.errors += 1;
}

export interface EgressContributorEntry {
  route: string;
  method: string;
  resource: string;
  requests: number;
  responseBytes: number;
  requestBytes: number;
  totalBytes: number;
  errors: number;
}

export interface EgressDiagnosticsReport {
  generatedAt: string;
  windowHours: number;
  note: string;
  currentHour: {
    hourKey: string;
    requests: number;
    responseBytes: number;
    requestBytes: number;
    totalBytes: number;
  };
  totals24h: {
    requests: number;
    responseBytes: number;
    requestBytes: number;
    totalBytes: number;
    errors: number;
  };
  topContributors: EgressContributorEntry[];
  byResource: Array<{
    resource: string;
    requests: number;
    responseBytes: number;
    requestBytes: number;
    totalBytes: number;
  }>;
  byRoute: Array<{
    route: string;
    requests: number;
    responseBytes: number;
    requestBytes: number;
    totalBytes: number;
  }>;
  hourlySeries: Array<{
    hourKey: string;
    requests: number;
    responseBytes: number;
    requestBytes: number;
    totalBytes: number;
  }>;
}

export function getEgressDiagnosticsReport(topLimit = 10): EgressDiagnosticsReport {
  const safeLimit = Math.max(1, Math.min(30, Math.floor(topLimit)));
  const currentKey = currentHourKey();

  const contributorMap = new Map<string, EgressContributorEntry>();
  const resourceMap = new Map<string, { requests: number; responseBytes: number; requestBytes: number }>();
  const routeMap = new Map<string, { requests: number; responseBytes: number; requestBytes: number }>();
  const hourlySeries: EgressDiagnosticsReport['hourlySeries'] = [];

  let totalRequests = 0;
  let totalRespBytes = 0;
  let totalReqBytes = 0;
  let totalErrors = 0;

  let curRequests = 0;
  let curRespBytes = 0;
  let curReqBytes = 0;

  const sortedHours = Array.from(hourlyBuckets.keys()).sort();
  for (const hKey of sortedHours) {
    const bucket = hourlyBuckets.get(hKey)!;
    let hReq = 0;
    let hResp = 0;
    let hReqBytes = 0;

    for (const [compKey, st] of bucket.entries.entries()) {
      const [route, method, resource] = compKey.split('|');
      hReq += st.requests;
      hResp += st.responseBytes;
      hReqBytes += st.requestBytes;

      totalRequests += st.requests;
      totalRespBytes += st.responseBytes;
      totalReqBytes += st.requestBytes;
      totalErrors += st.errors;

      if (hKey === currentKey) {
        curRequests += st.requests;
        curRespBytes += st.responseBytes;
        curReqBytes += st.requestBytes;
      }

      const existing = contributorMap.get(compKey);
      if (existing) {
        existing.requests += st.requests;
        existing.responseBytes += st.responseBytes;
        existing.requestBytes += st.requestBytes;
        existing.totalBytes += st.responseBytes + st.requestBytes;
        existing.errors += st.errors;
      } else {
        contributorMap.set(compKey, {
          route,
          method,
          resource,
          requests: st.requests,
          responseBytes: st.responseBytes,
          requestBytes: st.requestBytes,
          totalBytes: st.responseBytes + st.requestBytes,
          errors: st.errors,
        });
      }

      const resAgg = resourceMap.get(resource) || { requests: 0, responseBytes: 0, requestBytes: 0 };
      resAgg.requests += st.requests;
      resAgg.responseBytes += st.responseBytes;
      resAgg.requestBytes += st.requestBytes;
      resourceMap.set(resource, resAgg);

      const routeAgg = routeMap.get(route) || { requests: 0, responseBytes: 0, requestBytes: 0 };
      routeAgg.requests += st.requests;
      routeAgg.responseBytes += st.responseBytes;
      routeAgg.requestBytes += st.requestBytes;
      routeMap.set(route, routeAgg);
    }

    hourlySeries.push({
      hourKey: hKey,
      requests: hReq,
      responseBytes: hResp,
      requestBytes: hReqBytes,
      totalBytes: hResp + hReqBytes,
    });
  }

  const topContributors = Array.from(contributorMap.values())
    .sort((a, b) => b.totalBytes - a.totalBytes || b.requests - a.requests)
    .slice(0, safeLimit);

  const byResource = Array.from(resourceMap.entries())
    .map(([resource, st]) => ({
      resource,
      requests: st.requests,
      responseBytes: st.responseBytes,
      requestBytes: st.requestBytes,
      totalBytes: st.responseBytes + st.requestBytes,
    }))
    .sort((a, b) => b.totalBytes - a.totalBytes)
    .slice(0, 15);

  const byRoute = Array.from(routeMap.entries())
    .map(([route, st]) => ({
      route,
      requests: st.requests,
      responseBytes: st.responseBytes,
      requestBytes: st.requestBytes,
      totalBytes: st.responseBytes + st.requestBytes,
    }))
    .sort((a, b) => b.totalBytes - a.totalBytes)
    .slice(0, 15);

  return {
    generatedAt: new Date().toISOString(),
    windowHours: hourlyBuckets.size,
    note: 'Agregat in-memory per jam (tanpa menulis baris log ke Supabase). Pada serverless multi-instance, angka mencerminkan instance aktif.',
    currentHour: {
      hourKey: currentKey,
      requests: curRequests,
      responseBytes: curRespBytes,
      requestBytes: curReqBytes,
      totalBytes: curRespBytes + curReqBytes,
    },
    totals24h: {
      requests: totalRequests,
      responseBytes: totalRespBytes,
      requestBytes: totalReqBytes,
      totalBytes: totalRespBytes + totalReqBytes,
      errors: totalErrors,
    },
    topContributors,
    byResource,
    byRoute,
    hourlySeries,
  };
}

export function resetEgressDiagnostics(): void {
  hourlyBuckets.clear();
}
