import { getCacheBackend } from './_lib/cache.mjs';
import { applySecurityHeaders } from './_lib/security.mjs';
import { Telemetry, createTraceContext } from '../lib/resilience.mjs';

const telemetry = new Telemetry({
  service: 'hostel-api',
  sink: (entry) => console.log(JSON.stringify(entry))
});

export default async function handler(req, res) {
  const start = performance.now();
  const trace = createTraceContext(req.headers?.traceparent);
  applySecurityHeaders(res, trace.traceparent);

  const durationMs = Math.round((performance.now() - start) * 100) / 100;
  telemetry.recordLatency('health', durationMs);

  const payload = {
    ok: true,
    service: 'hostel-management',
    version: '2.0.0',
    stateless: true,
    cacheBackend: getCacheBackend(),
    authMode: 'firebase-google-oauth',
    traceId: trace.traceId,
    timestamp: new Date().toISOString(),
    latency: telemetry.getLatencySummary('health')
  };

  telemetry.log('info', 'health.check', { cacheBackend: payload.cacheBackend, durationMs }, trace);
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}
