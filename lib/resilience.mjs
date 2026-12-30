/* ==========================================================================
   Resilience & Observability Library (Browser + Node ESM)
   - withTimeout(): AbortController / timer-guarded async wrapper
   - CircuitBreaker: CLOSED / OPEN / HALF_OPEN protection for external calls
   - IdempotencyStore: TTL deduplication cache for mutations
   - RetryQueue: Offline / background job queue with exponential backoff
   - Telemetry: Structured JSON logs, PII redaction, W3C traceparent, p50/p95/p99
   ========================================================================== */

export class TimeoutError extends Error {
  constructor(label, timeoutMs) {
    super(`Request timed out after ${timeoutMs}ms (${label})`);
    this.name = 'TimeoutError';
    this.code = 'ETIMEDOUT';
  }
}

export class CircuitOpenError extends Error {
  constructor(name, retryAfterMs) {
    super(`Circuit breaker "${name}" is OPEN. Retry after ${Math.ceil(retryAfterMs / 1000)}s.`);
    this.name = 'CircuitOpenError';
    this.code = 'ECIRCUITOPEN';
    this.retryAfterMs = retryAfterMs;
  }
}

export async function withTimeout(fnOrPromise, timeoutMs = 8000, label = 'operation') {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  try {
    const work = typeof fnOrPromise === 'function'
      ? fnOrPromise(controller ? controller.signal : undefined)
      : fnOrPromise;

    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          if (controller) controller.abort();
          reject(new TimeoutError(label, timeoutMs));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export class CircuitBreaker {
  constructor(name = 'default', { failureThreshold = 3, resetTimeoutMs = 15000, now = () => Date.now() } = {}) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.now = now;
    this.state = 'CLOSED';
    this.failures = 0;
    this.openedAt = 0;
    this.lastError = null;
  }

  getState() {
    if (this.state === 'OPEN' && this.now() - this.openedAt >= this.resetTimeoutMs) {
      this.state = 'HALF_OPEN';
    }
    return this.state;
  }

  async exec(fn) {
    const current = this.getState();
    if (current === 'OPEN') {
      throw new CircuitOpenError(this.name, Math.max(0, this.resetTimeoutMs - (this.now() - this.openedAt)));
    }
    try {
      const result = await fn();
      this.failures = 0;
      this.state = 'CLOSED';
      this.lastError = null;
      return result;
    } catch (err) {
      this.failures += 1;
      this.lastError = err?.message || String(err);
      if (current === 'HALF_OPEN' || this.failures >= this.failureThreshold) {
        this.state = 'OPEN';
        this.openedAt = this.now();
      }
      throw err;
    }
  }

  snapshot() {
    return {
      name: this.name,
      state: this.getState(),
      failures: this.failures,
      failureThreshold: this.failureThreshold,
      lastError: this.lastError
    };
  }
}

export class IdempotencyStore {
  constructor({ ttlMs = 300000, maxEntries = 500, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
  }

  _prune() {
    const t = this.now();
    for (const [k, v] of this.entries) {
      if (t >= v.expiresAt) this.entries.delete(k);
    }
    while (this.entries.size > this.maxEntries) {
      const firstKey = this.entries.keys().next().value;
      this.entries.delete(firstKey);
    }
  }

  has(key) {
    if (!key) return false;
    this._prune();
    return this.entries.has(key);
  }

  get(key) {
    if (!key) return undefined;
    this._prune();
    const entry = this.entries.get(key);
    return entry ? entry.value : undefined;
  }

  set(key, value) {
    if (!key) return;
    this._prune();
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
  }
}

export class RetryQueue {
  constructor({ maxAttempts = 5, baseDelayMs = 1500, storageKey = null, storage = null, onLog = null } = {}) {
    this.maxAttempts = maxAttempts;
    this.baseDelayMs = baseDelayMs;
    this.storageKey = storageKey;
    this.storage = storage;
    this.onLog = onLog;
    this.jobs = [];
    this.deadLetter = [];
    this.flushing = false;
    this._restore();
  }

  _restore() {
    if (!this.storage || !this.storageKey) return;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) this.jobs = parsed;
      }
    } catch { /* ignore corrupted storage */ }
  }

  _persist() {
    if (!this.storage || !this.storageKey) return;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(this.jobs));
    } catch { /* ignore quota errors */ }
  }

  enqueue(job) {
    if (job.idempotencyKey && this.jobs.some((j) => j.idempotencyKey === job.idempotencyKey)) {
      return false;
    }
    this.jobs.push({
      id: job.id || ('job-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)),
      type: job.type || 'sync',
      idempotencyKey: job.idempotencyKey || null,
      payload: job.payload,
      attempts: 0,
      nextRunAt: Date.now(),
      createdAt: new Date().toISOString()
    });
    this._persist();
    return true;
  }

  async flush(handler, { ignoreSchedule = false } = {}) {
    if (this.flushing) return { processed: 0, failed: 0, remaining: this.jobs.length };
    this.flushing = true;
    let processed = 0;
    let failed = 0;
    const now = Date.now();
    const keep = [];

    try {
      for (const job of this.jobs) {
        if (!ignoreSchedule && job.nextRunAt > now) {
          keep.push(job);
          continue;
        }
        try {
          await handler(job);
          processed += 1;
        } catch (err) {
          job.attempts += 1;
          failed += 1;
          job.lastError = err?.message || String(err);
          if (job.attempts >= this.maxAttempts) {
            this.deadLetter.push({ ...job, failedAt: new Date().toISOString() });
            if (this.onLog) this.onLog('error', 'queue.dead_letter', { jobId: job.id, type: job.type, error: job.lastError });
          } else {
            const backoff = this.baseDelayMs * Math.pow(2, job.attempts - 1);
            job.nextRunAt = Date.now() + Math.min(backoff, 60000);
            keep.push(job);
          }
        }
      }
      this.jobs = keep;
      this._persist();
    } finally {
      this.flushing = false;
    }
    return { processed, failed, remaining: this.jobs.length, deadLetter: this.deadLetter.length };
  }
}

const REDACT_KEYS = /password|token|secret|authorization|cookie|email|phone/i;

function redact(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redact);
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] = REDACT_KEYS.test(k) ? '[REDACTED]' : (typeof v === 'object' ? redact(v) : v);
  }
  return out;
}

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < bytes; i += 1) arr[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createTraceContext(existingTraceparent) {
  if (typeof existingTraceparent === 'string' && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(existingTraceparent)) {
    const [, traceId] = existingTraceparent.split('-');
    const spanId = randomHex(8);
    return { traceId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
  }
  const traceId = randomHex(16);
  const spanId = randomHex(8);
  return { traceId, spanId, traceparent: `00-${traceId}-${spanId}-01` };
}

export function computePercentiles(samples) {
  if (!samples.length) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (pct) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1));
    return Math.round(sorted[idx] * 100) / 100;
  };
  return {
    count: sorted.length,
    min: Math.round(sorted[0] * 100) / 100,
    p50: pick(50),
    p95: pick(95),
    p99: pick(99),
    max: Math.round(sorted[sorted.length - 1] * 100) / 100
  };
}

export class Telemetry {
  constructor({ service = 'hostel-management', maxLogs = 200, maxSamples = 200, sink = null } = {}) {
    this.service = service;
    this.maxLogs = maxLogs;
    this.maxSamples = maxSamples;
    this.sink = sink;
    this.logs = [];
    this.metrics = new Map();
  }

  log(level, event, meta = {}, trace = null) {
    const entry = {
      timestamp: new Date().toISOString(),
      service: this.service,
      level,
      event,
      ...(trace ? { traceId: trace.traceId, spanId: trace.spanId } : {}),
      ...redact(meta)
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) this.logs.shift();
    if (this.sink) this.sink(entry);
    return entry;
  }

  recordLatency(metricName, durationMs) {
    const val = Number(durationMs);
    if (!Number.isFinite(val) || val < 0) return;
    if (!this.metrics.has(metricName)) this.metrics.set(metricName, []);
    const arr = this.metrics.get(metricName);
    arr.push(val);
    if (arr.length > this.maxSamples) arr.shift();
  }

  getLatencySummary(metricName) {
    if (metricName) return computePercentiles(this.metrics.get(metricName) || []);
    const summary = {};
    for (const [k, v] of this.metrics) summary[k] = computePercentiles(v);
    return summary;
  }

  async measure(metricName, fn, trace = null) {
    const start = typeof performance?.now === 'function' ? performance.now() : Date.now();
    try {
      const result = await fn();
      const dur = (typeof performance?.now === 'function' ? performance.now() : Date.now()) - start;
      this.recordLatency(metricName, dur);
      this.log('info', `${metricName}.ok`, { durationMs: Math.round(dur * 100) / 100 }, trace);
      return result;
    } catch (err) {
      const dur = (typeof performance?.now === 'function' ? performance.now() : Date.now()) - start;
      this.recordLatency(metricName, dur);
      this.log('error', `${metricName}.error`, { durationMs: Math.round(dur * 100) / 100, error: err?.message || String(err) }, trace);
      throw err;
    }
  }
}
