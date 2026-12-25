/**
 * Optional cross-instance REST cache adapter (Vercel KV / Upstash Redis compatible).
 * Zero extra dependencies — automatically activates when KV_REST_API_URL/TOKEN or
 * UPSTASH_REDIS_REST_URL/TOKEN are configured, and falls back gracefully to
 * per-instance in-memory caching otherwise.
 */

interface MemoryCacheEntry {
  valueJson?: string;
  parsedValue?: unknown;
  hasParsed: boolean;
  expiresAt: number;
}

const memoryStore = new Map<string, MemoryCacheEntry>();
const MAX_MEMORY_ENTRIES = 600;
let sharedCacheHits = 0;
let sharedCacheMisses = 0;
let sharedCacheErrors = 0;

function getKvConfig(): { url: string; token: string; provider: 'vercel_kv' | 'upstash_redis' } | null {
  const kvUrl = process.env.KV_REST_API_URL?.trim();
  const kvToken = process.env.KV_REST_API_TOKEN?.trim();
  if (kvUrl && kvToken) {
    return { url: kvUrl.replace(/\/+$/, ''), token: kvToken, provider: 'vercel_kv' };
  }
  const upUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const upToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (upUrl && upToken) {
    return { url: upUrl.replace(/\/+$/, ''), token: upToken, provider: 'upstash_redis' };
  }
  return null;
}

function pruneMemory(): void {
  if (memoryStore.size <= MAX_MEMORY_ENTRIES) return;
  const oldest = memoryStore.keys().next().value;
  if (oldest !== undefined) memoryStore.delete(oldest);
}

export function getSharedCacheStatus(): {
  enabled: boolean;
  provider: 'vercel_kv' | 'upstash_redis' | 'memory_only';
  memoryEntries: number;
  hits: number;
  misses: number;
  errors: number;
} {
  const cfg = getKvConfig();
  return {
    enabled: Boolean(cfg),
    provider: cfg ? cfg.provider : 'memory_only',
    memoryEntries: memoryStore.size,
    hits: sharedCacheHits,
    misses: sharedCacheMisses,
    errors: sharedCacheErrors,
  };
}

export async function sharedCacheGetJson<T>(key: string): Promise<T | null> {
  const now = Date.now();
  const local = memoryStore.get(key);
  if (local) {
    if (local.expiresAt > now) {
      sharedCacheHits += 1;
      if (local.hasParsed) {
        return local.parsedValue as T;
      }
      if (local.valueJson) {
        try {
          const parsed = JSON.parse(local.valueJson) as T;
          local.parsedValue = parsed;
          local.hasParsed = true;
          return parsed;
        } catch {
          memoryStore.delete(key);
        }
      }
    } else {
      memoryStore.delete(key);
    }
  }

  const cfg = getKvConfig();
  if (!cfg) {
    sharedCacheMisses += 1;
    return null;
  }

  try {
    const res = await fetch(`${cfg.url}/get/${encodeURIComponent(key)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(1200),
    });
    if (!res.ok) {
      sharedCacheErrors += 1;
      return null;
    }
    const payload = (await res.json()) as { result?: string | null };
    if (typeof payload.result !== 'string' || !payload.result) {
      sharedCacheMisses += 1;
      return null;
    }
    const parsed = JSON.parse(payload.result) as T;
    // Warm local memory briefly (30s) with parsed value to avoid repeated KV round-trips and JSON.parse
    memoryStore.set(key, {
      parsedValue: parsed,
      hasParsed: true,
      expiresAt: now + 30_000,
    });
    pruneMemory();
    sharedCacheHits += 1;
    return parsed;
  } catch {
    sharedCacheErrors += 1;
    return null;
  }
}

export async function sharedCacheSetJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const safeTtl = Math.max(5, Math.min(86_400, Math.floor(ttlSeconds)));
  const expiresAt = Date.now() + safeTtl * 1000;
  memoryStore.set(key, {
    parsedValue: value,
    hasParsed: true,
    expiresAt,
  });
  pruneMemory();

  const cfg = getKvConfig();
  if (!cfg) return;

  let encoded: string;
  try {
    encoded = JSON.stringify(value);
  } catch {
    return;
  }

  try {
    await fetch(`${cfg.url}/set/${encodeURIComponent(key)}?EX=${safeTtl}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        'Content-Type': 'text/plain; charset=utf-8',
      },
      body: encoded,
      signal: AbortSignal.timeout(1200),
    });
  } catch {
    sharedCacheErrors += 1;
  }
}

export async function sharedCacheDelete(keys: string[]): Promise<void> {
  const clean = keys.filter(Boolean);
  if (clean.length === 0) return;
  for (const k of clean) memoryStore.delete(k);

  const cfg = getKvConfig();
  if (!cfg) return;

  try {
    await Promise.all(
      clean.map((k) =>
        fetch(`${cfg.url}/del/${encodeURIComponent(k)}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.token}` },
          signal: AbortSignal.timeout(1200),
        }).catch(() => undefined)
      )
    );
  } catch {
    sharedCacheErrors += 1;
  }
}

/**
 * Cross-instance write throttler (e.g. 15-min idle worker heartbeat, 30-min attachment cleanup).
 * Checks shared KV/Redis when configured so cold starts do not bypass throttle intervals.
 */
export async function acquireSharedThrottleSlot(key: string, intervalSeconds: number): Promise<boolean> {
  const now = Date.now();
  const safeSec = Math.max(10, Math.min(86_400, Math.floor(intervalSeconds)));
  const local = memoryStore.get(`throttle:${key}`);
  if (local && local.expiresAt > now) {
    return false;
  }

  const cfg = getKvConfig();
  if (cfg) {
    try {
      const res = await fetch(`${cfg.url}/set/${encodeURIComponent(`throttle:${key}`)}/1?NX=true&EX=${safeSec}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.token}` },
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        const body = (await res.json()) as { result?: string | null };
        const acquired = body.result === 'OK';
        if (acquired) {
          memoryStore.set(`throttle:${key}`, { parsedValue: true, hasParsed: true, expiresAt: now + safeSec * 1000 });
          pruneMemory();
        } else {
          // Cache locally for 30s so repeated ticks inside the same instance skip KV
          memoryStore.set(`throttle:${key}`, { parsedValue: true, hasParsed: true, expiresAt: now + Math.min(30_000, safeSec * 1000) });
          pruneMemory();
        }
        return acquired;
      }
    } catch {
      sharedCacheErrors += 1;
    }
  }

  memoryStore.set(`throttle:${key}`, { parsedValue: true, hasParsed: true, expiresAt: now + safeSec * 1000 });
  pruneMemory();
  return true;
}
