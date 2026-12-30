/* ==========================================================================
   Two-Tier Cache Adapter: Upstash Redis REST + Bounded In-Memory Fallback
   Automatically switches to Redis when UPSTASH_REDIS_REST_URL and
   UPSTASH_REDIS_REST_TOKEN are set in server environment variables.
   ========================================================================== */

const memoryCache = new Map();
const MAX_MEMORY_ENTRIES = 500;

function pruneMemory() {
  const now = Date.now();
  for (const [k, entry] of memoryCache) {
    if (now >= entry.expiresAt) memoryCache.delete(k);
  }
  while (memoryCache.size > MAX_MEMORY_ENTRIES) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
}

export function getCacheBackend() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? 'redis' : 'memory';
}

async function redisCommand(commandParts, timeoutMs = 2000) {
  const url = process.env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, '');
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(commandParts),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`Redis HTTP ${res.status}`);
    const data = await res.json();
    return data.result;
  } finally {
    clearTimeout(timer);
  }
}

export async function cacheGet(key) {
  if (getCacheBackend() === 'redis') {
    try {
      const raw = await redisCommand(['GET', key]);
      if (raw == null) return { hit: false, value: null, backend: 'redis' };
      return { hit: true, value: JSON.parse(raw), backend: 'redis' };
    } catch {
      // Fall through to memory cache on transient Redis errors
    }
  }
  pruneMemory();
  const entry = memoryCache.get(key);
  if (!entry) return { hit: false, value: null, backend: 'memory' };
  return { hit: true, value: entry.value, backend: 'memory' };
}

export async function cacheSet(key, value, ttlSeconds = 60) {
  const safeTtl = Math.max(1, Math.floor(ttlSeconds));
  if (getCacheBackend() === 'redis') {
    try {
      await redisCommand(['SETEX', key, safeTtl, JSON.stringify(value)]);
      return { ok: true, backend: 'redis' };
    } catch {
      // Fall through to memory cache
    }
  }
  pruneMemory();
  memoryCache.set(key, { value, expiresAt: Date.now() + safeTtl * 1000 });
  return { ok: true, backend: 'memory' };
}

export async function cacheDel(key) {
  memoryCache.delete(key);
  if (getCacheBackend() === 'redis') {
    try {
      await redisCommand(['DEL', key]);
    } catch { /* ignore */ }
  }
}
