/* ==========================================================================
   Serverless Security Helpers (Zero-Dependency)
   - Sliding-window rate limiter (Upstash Redis when configured, else memory)
   - Secure cookie builder (HttpOnly; Secure; SameSite=Lax)
   - Common security response headers
   - Password hashing note: App uses Google Sign-In via Firebase Auth (no
     passwords stored). If password auth is added later, use Argon2id on the
     server (e.g., @node-rs/argon2) — never client-side or plaintext.
   ========================================================================== */

import { cacheGet, cacheSet, getCacheBackend } from './cache.mjs';
import { checkRole } from '../../lib/core.mjs';

export function getClientIp(req) {
  const fwd = req.headers?.['x-forwarded-for'] || req.headers?.get?.('x-forwarded-for') || '';
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

export async function checkRateLimit({ key, limit = 20, windowSeconds = 60 }) {
  const bucket = Math.floor(Date.now() / (windowSeconds * 1000));
  const storeKey = `rl:${key}:${bucket}`;
  const current = await cacheGet(storeKey);
  const count = (current.hit ? Number(current.value) : 0) + 1;
  await cacheSet(storeKey, count, windowSeconds + 5);

  const remaining = Math.max(0, limit - count);
  const resetAt = (bucket + 1) * windowSeconds;
  return {
    allowed: count <= limit,
    limit,
    remaining,
    resetAt,
    retryAfter: Math.max(1, resetAt - Math.floor(Date.now() / 1000)),
    backend: getCacheBackend()
  };
}

export function buildSecureCookie(name, value, { maxAgeSeconds = 3600, sameSite = 'Lax', httpOnly = true, path = '/' } = {}) {
  const parts = [
    `${encodeURIComponent(name)}=${encodeURIComponent(value)}`,
    `Path=${path}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'Secure',
    `SameSite=${sameSite}`
  ];
  if (httpOnly) parts.push('HttpOnly');
  return parts.join('; ');
}

export function applySecurityHeaders(res, traceparent = null) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  res.setHeader('Cache-Control', 'no-store');
  if (traceparent) res.setHeader('traceparent', traceparent);
}

export function requirePermission(role, permission) {
  return checkRole(role, permission);
}

export async function parseJsonBody(req, maxBytes = 16384) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    if (Buffer.byteLength(req.body, 'utf8') > maxBytes) {
      throw new Error('Request payload too large');
    }
    return JSON.parse(req.body);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Request payload too large');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}
