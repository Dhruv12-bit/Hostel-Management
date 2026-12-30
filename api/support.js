import { validateSupportInput, createIdempotencyKey } from '../lib/core.mjs';
import { CircuitBreaker, Telemetry, createTraceContext, withTimeout } from '../lib/resilience.mjs';
import { cacheGet, cacheSet } from './_lib/cache.mjs';
import { applySecurityHeaders, checkRateLimit, getClientIp, parseJsonBody } from './_lib/security.mjs';

const telemetry = new Telemetry({
  service: 'hostel-support-api',
  sink: (entry) => console.log(JSON.stringify(entry))
});
const webhookBreaker = new CircuitBreaker('support-webhook', { failureThreshold: 3, resetTimeoutMs: 30000 });

export default async function handler(req, res) {
  const trace = createTraceContext(req.headers?.traceparent);
  applySecurityHeaders(res, trace.traceparent);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.statusCode = 405;
    res.end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    return;
  }

  const ip = getClientIp(req);
  const rl = await checkRateLimit({ key: `support:${ip}`, limit: 5, windowSeconds: 60 });
  res.setHeader('X-RateLimit-Limit', String(rl.limit));
  res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    telemetry.log('warn', 'support.rate_limited', { ip }, trace);
    res.statusCode = 429;
    res.end(JSON.stringify({ ok: false, error: 'Too many requests. Please wait a minute.' }));
    return;
  }

  let body;
  try {
    body = await parseJsonBody(req, 16384);
  } catch (err) {
    res.statusCode = 400;
    res.end(JSON.stringify({ ok: false, error: 'Invalid JSON request body.' }));
    return;
  }

  const elapsedMs = Number(body?.elapsedMs ?? 5000);
  if (Number.isFinite(elapsedMs) && elapsedMs < 1500) {
    res.statusCode = 400;
    res.end(JSON.stringify({ ok: false, error: 'Please take a moment before submitting.' }));
    return;
  }

  const validation = validateSupportInput(body);
  if (!validation.ok) {
    res.statusCode = 400;
    res.end(JSON.stringify({ ok: false, errors: validation.errors }));
    return;
  }

  const idemHeader = req.headers?.['idempotency-key'] || body?.idempotencyKey || createIdempotencyKey();
  const idemKey = `idem:support:${String(idemHeader).slice(0, 80)}`;
  const existing = await cacheGet(idemKey);
  if (existing.hit) {
    res.statusCode = 200;
    res.end(JSON.stringify({ ...existing.value, deduplicated: true }));
    return;
  }

  const refId = 'SUP-' + Date.now().toString(36).toUpperCase();
  const webhookUrl = process.env.SUPPORT_WEBHOOK_URL;
  let delivered = false;

  if (webhookUrl) {
    try {
      await telemetry.measure('support.webhook', () =>
        webhookBreaker.exec(() =>
          withTimeout(
            (signal) => fetch(webhookUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Idempotency-Key': String(idemHeader), traceparent: trace.traceparent },
              body: JSON.stringify({ refId, ...validation.value, receivedAt: new Date().toISOString() }),
              signal
            }).then((r) => {
              if (!r.ok) throw new Error(`Webhook HTTP ${r.status}`);
            }),
            5000,
            'support-webhook'
          )
        ),
        trace
      );
      delivered = true;
    } catch (err) {
      telemetry.log('error', 'support.webhook_failed', { refId, error: err?.message }, trace);
    }
  } else {
    telemetry.log('info', 'support.accepted_no_webhook', { refId }, trace);
  }

  const responsePayload = {
    ok: true,
    refId,
    delivered,
    traceId: trace.traceId
  };
  await cacheSet(idemKey, responsePayload, 600);
  res.statusCode = webhookUrl && !delivered ? 202 : 200;
  res.end(JSON.stringify(responsePayload));
}
