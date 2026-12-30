import { paginate, buildPaymentIndex, filterTenants } from '../lib/core.mjs';
import { Telemetry, createTraceContext } from '../lib/resilience.mjs';
import { cacheGet, cacheSet } from './_lib/cache.mjs';
import { applySecurityHeaders, checkRateLimit, getClientIp, requirePermission } from './_lib/security.mjs';

const telemetry = new Telemetry({
  service: 'hostel-tenants-api',
  sink: (entry) => console.log(JSON.stringify(entry))
});

/**
 * Paginated, rate-limited, RBAC-guarded, cache-aware server endpoint contract.
 * Currently, live owner data is read directly via authenticated Firebase
 * Firestore SDK with Security Rules (zero server credentials required).
 * Configure FIREBASE_SERVICE_ACCOUNT_JSON + verified token middleware to
 * activate server-side reads through this endpoint.
 */
export default async function handler(req, res) {
  const trace = createTraceContext(req.headers?.traceparent);
  applySecurityHeaders(res, trace.traceparent);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  const ip = getClientIp(req);
  const rl = await checkRateLimit({ key: `tenants:${ip}`, limit: 30, windowSeconds: 60 });
  res.setHeader('X-RateLimit-Limit', String(rl.limit));
  res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    res.statusCode = 429;
    res.end(JSON.stringify({ ok: false, error: 'Rate limit exceeded' }));
    return;
  }

  // Enforce server-side authorization before returning any tenant data
  const authHeader = req.headers?.authorization || '';
  if (!authHeader.startsWith('Bearer ')) {
    res.statusCode = 401;
    res.end(JSON.stringify({ ok: false, error: 'Authentication required' }));
    return;
  }

  if (!process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    telemetry.log('info', 'tenants.api_not_configured', { method: req.method }, trace);
    res.statusCode = 503;
    res.end(JSON.stringify({
      ok: false,
      error: 'Server-side Firestore Admin SDK is not configured. The PWA uses authenticated Firebase client reads protected by Firestore Rules.',
      traceId: trace.traceId
    }));
    return;
  }

  // RBAC check placeholder once Firebase Admin ID token verification is wired
  const verifiedRole = 'viewer';
  if (!requirePermission(verifiedRole, 'read')) {
    res.statusCode = 403;
    res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
    return;
  }

  const url = new URL(req.url || '/api/tenants', 'https://example.invalid');
  const page = Number(url.searchParams.get('page') || 1);
  const limit = Number(url.searchParams.get('limit') || 25);
  const month = url.searchParams.get('month') || '';
  const query = url.searchParams.get('q') || '';
  const tab = url.searchParams.get('tab') || 'all';
  const cacheKey = `tenants:${month}:${tab}:${query}:${page}:${limit}`;

  const cached = await cacheGet(cacheKey);
  if (cached.hit) {
    res.setHeader('X-Cache', `HIT-${cached.backend}`);
    res.statusCode = 200;
    res.end(JSON.stringify(cached.value));
    return;
  }

  // Real Admin SDK integration goes here; never fabricate rows.
  const emptyPay = buildPaymentIndex({}, month);
  const emptyPage = paginate(filterTenants([], emptyPay, { tab, query }), page, limit);
  await cacheSet(cacheKey, emptyPage, 30);
  res.setHeader('X-Cache', 'MISS');
  res.statusCode = 501;
  res.end(JSON.stringify({
    ok: false,
    error: 'Add firebase-admin verifyIdToken() and doc lookup to serve live tenant pages from this route.',
    traceId: trace.traceId
  }));
}
