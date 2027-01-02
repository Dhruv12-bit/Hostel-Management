import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BUILDINGS, normalizeBuildingId, getBuildingName,
  checkRole, escapeHtml, formatINR, normalizePhone, debounce,
  buildPaymentIndex, buildPaymentDetailIndex, normalizePaymentEntry,
  isIsoDate, formatDateShort, computeLateFee, generateReceiptNo,
  buildReceiptText, computeSummary, filterTenants, paginate,
  validateTenantInput, validatePaymentAmount, validateLateFee, validateSupportInput,
  sanitizeCsvCell, buildTenantsCsv, createIdempotencyKey
} from '../lib/core.mjs';
import { buildReceiptPdfBytes } from '../lib/pdf.mjs';
import {
  withTimeout, TimeoutError, CircuitBreaker, CircuitOpenError,
  IdempotencyStore, RetryQueue, Telemetry, createTraceContext, computePercentiles
} from '../lib/resilience.mjs';
import { cacheGet, cacheSet, cacheDel, getCacheBackend } from '../api/_lib/cache.mjs';
import { checkRateLimit, buildSecureCookie } from '../api/_lib/security.mjs';
import healthHandler from '../api/health.js';
import supportHandler from '../api/support.js';
import tenantsHandler from '../api/tenants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function mockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headers,
    body: '',
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk = '') { this.body = String(chunk); }
  };
}

test('RBAC permission matrix enforces owner/manager/viewer roles', () => {
  assert.equal(checkRole('owner', 'delete'), true);
  assert.equal(checkRole('owner', 'backup'), true);
  assert.equal(checkRole('manager', 'write'), true);
  assert.equal(checkRole('manager', 'delete'), false);
  assert.equal(checkRole('manager', 'settings'), false);
  assert.equal(checkRole('viewer', 'read'), true);
  assert.equal(checkRole('viewer', 'write'), false);
  assert.equal(checkRole('unknown', 'write'), false);
});

test('escaping, formatting, phone normalization, and CSV sanitization', () => {
  assert.equal(escapeHtml(`<a href="x">'&`), '&lt;a href=&quot;x&quot;&gt;&#39;&amp;');
  assert.equal(formatINR(12500), '₹12,500');
  assert.equal(normalizePhone('09876543210'), '919876543210');
  assert.equal(normalizePhone('+91 98765 43210'), '919876543210');
  assert.equal(sanitizeCsvCell('=CMD|"/c calc"!A0'), `"'=CMD|""/c calc""!A0"`);
});

test('debounce coalesces rapid calls into one execution', async () => {
  let calls = 0;
  let lastVal = '';
  const fn = debounce((v) => { calls += 1; lastVal = v; }, 35);
  fn('a'); fn('ab'); fn('abc');
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(calls, 1);
  assert.equal(lastVal, 'abc');
});

test('O(1) payment index, summary, search filter, pagination, and CSV export', () => {
  const tenants = Array.from({ length: 30 }, (_, i) => ({
    id: `t${i + 1}`,
    name: `Tenant ${String(i + 1).padStart(2, '0')}`,
    room: `${100 + i}`,
    phone: '9876543210',
    rent: 6000
  }));
  const pay = { '2026-12': { t1: 6000, t2: 2000 } };
  const idx = buildPaymentIndex(pay, '2026-12');
  const sum = computeSummary(tenants, idx);
  assert.equal(sum.totalRent, 180000);
  assert.equal(sum.received, 8000);
  assert.equal(sum.due, 172000);
  assert.equal(sum.paidCount, 1);
  assert.equal(sum.dueCount, 29);

  const searchRes = filterTenants(tenants, idx, { tab: 'all', query: '105' });
  assert.equal(searchRes.length, 1);
  assert.equal(searchRes[0].id, 't6');

  const p1 = paginate(tenants, 1, 25);
  assert.equal(p1.items.length, 25);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.totalPages, 2);
  const p2 = paginate(tenants, 2, 25);
  assert.equal(p2.items.length, 5);
  assert.equal(p2.hasMore, false);

  const csv = buildTenantsCsv(tenants.slice(0, 2), idx, '2026-12');
  assert.equal(csv.split('\r\n').length, 3);
});

test('strict validation rejects invalid tenants, payments, and spam', () => {
  assert.equal(validateTenantInput({ name: '', rent: -5 }).ok, false);
  assert.equal(validateTenantInput({ name: 'Aarav', rent: 7500, phone: '9876543210' }).ok, true);
  assert.equal(validatePaymentAmount(-1).ok, false);
  assert.equal(validatePaymentAmount(5000).ok, true);
  assert.equal(validateSupportInput({ name: 'Bot', email: 'bot@x.com', message: 'spam message here', website_url: 'http://evil' }).ok, false);
  assert.equal(validateSupportInput({ name: 'Ramesh', email: 'ramesh@gmail.com', message: 'Please grant access for my PG.' }).ok, true);
});

test('withTimeout rejects slow operations cleanly', async () => {
  await assert.rejects(
    () => withTimeout(() => new Promise((r) => setTimeout(r, 200)), 30, 'slow-op'),
    TimeoutError
  );
  const ok = await withTimeout(Promise.resolve(42), 200, 'fast-op');
  assert.equal(ok, 42);
});

test('CircuitBreaker opens on threshold failures and recovers via HALF_OPEN', async () => {
  let fakeNow = 1000;
  const cb = new CircuitBreaker('test', { failureThreshold: 2, resetTimeoutMs: 500, now: () => fakeNow });
  await assert.rejects(() => cb.exec(async () => { throw new Error('boom'); }));
  await assert.rejects(() => cb.exec(async () => { throw new Error('boom'); }));
  assert.equal(cb.getState(), 'OPEN');
  await assert.rejects(() => cb.exec(async () => 'ok'), CircuitOpenError);
  fakeNow += 600;
  assert.equal(cb.getState(), 'HALF_OPEN');
  const val = await cb.exec(async () => 'recovered');
  assert.equal(val, 'recovered');
  assert.equal(cb.getState(), 'CLOSED');
});

test('RetryQueue deduplicates idempotency keys, retries, and dead-letters', async () => {
  const q = new RetryQueue({ maxAttempts: 2, baseDelayMs: 1 });
  assert.equal(q.enqueue({ idempotencyKey: 'k1', payload: { n: 1 } }), true);
  assert.equal(q.enqueue({ idempotencyKey: 'k1', payload: { n: 1 } }), false);
  const fail1 = await q.flush(async () => { throw new Error('offline'); }, { ignoreSchedule: true });
  assert.equal(fail1.failed, 1);
  assert.equal(fail1.remaining, 1);
  const fail2 = await q.flush(async () => { throw new Error('offline'); }, { ignoreSchedule: true });
  assert.equal(fail2.deadLetter, 1);
  assert.equal(fail2.remaining, 0);
});

test('Telemetry redacts PII, creates W3C traceparent, and computes p95', () => {
  const tel = new Telemetry({ service: 'test' });
  const trace = createTraceContext();
  assert.match(trace.traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  const entry = tel.log('info', 'user.login', { email: 'secret@example.com', phone: '9876543210', action: 'signin' }, trace);
  assert.equal(entry.email, '[REDACTED]');
  assert.equal(entry.phone, '[REDACTED]');
  assert.equal(entry.action, 'signin');

  const p = computePercentiles([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(p.p50, 50);
  assert.equal(p.p95, 100);
  assert.equal(p.max, 100);
});

test('IdempotencyStore, cache adapter, rate limiter, and secure cookies', async () => {
  const store = new IdempotencyStore({ ttlMs: 1000 });
  const key = createIdempotencyKey();
  store.set(key, { ok: true });
  assert.equal(store.has(key), true);
  assert.deepEqual(store.get(key), { ok: true });

  assert.equal(getCacheBackend(), 'memory');
  await cacheSet('k-test', { a: 1 }, 30);
  const hit = await cacheGet('k-test');
  assert.equal(hit.hit, true);
  assert.deepEqual(hit.value, { a: 1 });
  await cacheDel('k-test');
  assert.equal((await cacheGet('k-test')).hit, false);

  const r1 = await checkRateLimit({ key: 'unit-test-ip', limit: 2, windowSeconds: 60 });
  const r2 = await checkRateLimit({ key: 'unit-test-ip', limit: 2, windowSeconds: 60 });
  const r3 = await checkRateLimit({ key: 'unit-test-ip', limit: 2, windowSeconds: 60 });
  assert.equal(r1.allowed, true);
  assert.equal(r2.allowed, true);
  assert.equal(r3.allowed, false);

  const cookie = buildSecureCookie('sid', 'abc', { maxAgeSeconds: 300 });
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Lax/);
});

test('API handlers enforce health, validation, idempotency, rate limit, and auth', async () => {
  const resH = mockRes();
  await healthHandler({ headers: {} }, resH);
  assert.equal(resH.statusCode, 200);
  const hJson = JSON.parse(resH.body);
  assert.equal(hJson.ok, true);
  assert.equal(hJson.stateless, true);
  assert.ok(resH.headers.traceparent);

  const resBadMethod = mockRes();
  await supportHandler({ method: 'GET', headers: {} }, resBadMethod);
  assert.equal(resBadMethod.statusCode, 405);

  const idem = 'test-idem-' + Date.now();
  const payload = {
    name: 'Ramesh',
    email: 'ramesh@example.com',
    message: 'Need owner access for my hostel dashboard.',
    elapsedMs: 4000,
    idempotencyKey: idem
  };
  const resS1 = mockRes();
  await supportHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.1' }, body: payload }, resS1);
  assert.equal(resS1.statusCode, 200);
  const s1 = JSON.parse(resS1.body);
  assert.equal(s1.ok, true);

  const resS2 = mockRes();
  await supportHandler({ method: 'POST', headers: { 'x-forwarded-for': '10.0.0.1' }, body: payload }, resS2);
  assert.equal(resS2.statusCode, 200);
  assert.equal(JSON.parse(resS2.body).deduplicated, true);

  const resT1 = mockRes();
  await tenantsHandler({ method: 'GET', headers: { 'x-forwarded-for': '10.0.0.2' }, url: '/api/tenants' }, resT1);
  assert.equal(resT1.statusCode, 401);

  const resT2 = mockRes();
  await tenantsHandler({ method: 'GET', headers: { 'x-forwarded-for': '10.0.0.2', authorization: 'Bearer fake' }, url: '/api/tenants' }, resT2);
  assert.equal(resT2.statusCode, 503);
});

test('Launch checklist: pages, titles, meta, alt text, SW assets, manifest, and bug fixes', () => {
  const htmlFiles = ['index.html', 'faq.html', 'privacy.html', '404.html', 'thank-you.html'];
  const titles = new Set();

  for (const file of htmlFiles) {
    const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    assert.ok(titleMatch, `${file} missing <title>`);
    assert.equal(titles.has(titleMatch[1]), false, `Duplicate title in ${file}`);
    titles.add(titleMatch[1]);
    assert.match(html, /<meta name="description" content="[^"]{20,}"/i, `${file} missing meta description`);

    for (const imgTag of html.matchAll(/<img\b[^>]*>/gi)) {
      assert.match(imgTag[0], /\balt="[^"]+"/i, `${file} has image without alt text: ${imgTag[0]}`);
    }
  }

  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.equal(/textContent\s*=\s*esc\(/.test(indexHtml), false, 'Double-escaping bug still present!');
  assert.match(indexHtml, /og-preview\.png/);
  assert.match(indexHtml, /G-9WEBV19MM6/);
  assert.match(indexHtml, /rel="apple-touch-icon"/);
  assert.match(indexHtml, /rel="icon"/);
  assert.match(indexHtml, /auth\/cancelled-popup-request/);
  assert.match(indexHtml, /signInWithRedirect/);
  assert.match(indexHtml, /let signingIn = false/);
  assert.match(indexHtml, /id="eAdm"/);
  assert.match(indexHtml, /id="pDate"/);
  assert.match(indexHtml, /id="pLate"/);
  assert.match(indexHtml, /id="dReceipt"/);
  assert.match(indexHtml, /id="rcWaBtn"/);
  assert.match(indexHtml, /id="rcPngBtn"/);
  assert.match(indexHtml, /@media print/);
  assert.match(indexHtml, /id="bldTabs"/);
  assert.match(indexHtml, /id="eBld"/);
  assert.match(indexHtml, /Aai Nivas/);
  assert.match(indexHtml, /Girls Hostel/);
  assert.match(indexHtml, /id="rcSendPdfBtn"/);
  assert.match(indexHtml, /id="rcPdfBtn"/);

  // Verify every asset in sw.js exists on disk
  const swJs = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.match(swJs, /res\.ok/);
  const swAssets = [...swJs.match(/const ASSETS = \[([\s\S]*?)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  for (const asset of swAssets) {
    if (asset === '/') continue;
    assert.equal(fs.existsSync(path.join(ROOT, asset.replace(/^\//, ''))), true, `Missing SW asset: ${asset}`);
  }

  // Verify manifest icons exist
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  for (const icon of manifest.icons) {
    assert.equal(fs.existsSync(path.join(ROOT, icon.src.replace(/^\//, ''))), true, `Missing manifest icon: ${icon.src}`);
  }

  // Verify vercel.json, robots.txt, sitemap.xml, firestore.rules exist & parse cleanly
  const vercelCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  assert.ok(Array.isArray(vercelCfg.headers) && vercelCfg.headers.length >= 1);
  assert.equal(fs.existsSync(path.join(ROOT, 'robots.txt')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'sitemap.xml')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'firestore.rules')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'og-preview.png')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'og-preview.webp')), true);
});

test('late fees, admission dates, rich payment entries, sorting, and receipts', () => {
  // Backward-compatible legacy numeric + rich object normalization
  assert.deepEqual(normalizePaymentEntry(6000), { amount: 6000, lateFee: 0, paidDate: '', receiptNo: '', note: '' });
  const rich = normalizePaymentEntry({ amount: 6200, lateFee: 200, paidDate: '2027-01-09', receiptNo: 'RCP-202701-A123' });
  assert.equal(rich.amount, 6200);
  assert.equal(rich.lateFee, 200);
  assert.equal(rich.paidDate, '2027-01-09');

  // Date helpers & validation
  assert.equal(isIsoDate('2027-01-02'), true);
  assert.equal(isIsoDate('2027-02-30'), false);
  assert.equal(formatDateShort('2027-01-02'), '02 Jan 2027');
  assert.equal(validateTenantInput({ name: 'Sneha', rent: 7000, admissionDate: '2027-01-02' }).ok, true);
  assert.equal(validateTenantInput({ name: 'Sneha', rent: 7000, admissionDate: 'bad-date' }).ok, false);
  assert.equal(validateLateFee(150).ok, true);
  assert.equal(validateLateFee(-10).ok, false);

  // Late fee computation (daily & flat & on-time)
  assert.deepEqual(computeLateFee({ monthKey: '2027-01', paidDate: '2027-01-05', dueDay: 5, feeType: 'daily', feeAmount: 50 }), { daysLate: 0, lateFee: 0, dueDate: '2027-01-05' });
  assert.deepEqual(computeLateFee({ monthKey: '2027-01', paidDate: '2027-01-09', dueDay: 5, feeType: 'daily', feeAmount: 50 }), { daysLate: 4, lateFee: 200, dueDate: '2027-01-05' });
  assert.deepEqual(computeLateFee({ monthKey: '2027-01', paidDate: '2027-01-09', dueDay: 5, feeType: 'flat', feeAmount: 250 }), { daysLate: 4, lateFee: 250, dueDate: '2027-01-05' });

  // Receipt generation & summary with late fees
  const tenants = [
    { id: 't1', name: 'Riya', room: '201', phone: '9876543210', rent: 6000, admissionDate: '2026-08-15' },
    { id: 't2', name: 'Amit', room: '102', phone: '9876500000', rent: 5500, admissionDate: '2027-01-01' }
  ];
  const pay = {
    '2027-01': {
      t1: { amount: 6200, lateFee: 200, paidDate: '2027-01-09', receiptNo: 'RCP-202701-T11234' },
      t2: 3000
    }
  };
  const payMap = buildPaymentIndex(pay, '2027-01');
  const detailMap = buildPaymentDetailIndex(pay, '2027-01');
  assert.equal(payMap.get('t1'), 6200);
  assert.equal(payMap.get('t2'), 3000);
  const sum = computeSummary(tenants, payMap, detailMap);
  assert.equal(sum.totalRent, 11500);
  assert.equal(sum.totalLateFees, 200);
  assert.equal(sum.totalPayable, 11700);
  assert.equal(sum.received, 9200);
  assert.equal(sum.due, 2500);
  assert.equal(sum.paidCount, 1);
  assert.equal(sum.dueCount, 1);

  // Sorting & admission date search
  assert.equal(filterTenants(tenants, payMap, { tab: 'all', sort: 'admission', detailMap })[0].id, 't2');
  assert.equal(filterTenants(tenants, payMap, { tab: 'all', sort: 'room', detailMap })[0].id, 't2');
  assert.equal(filterTenants(tenants, payMap, { tab: 'all', query: 'aug 2026', detailMap }).length, 1);

  // Receipt text & ID
  const rcNo = generateReceiptNo('2027-01', 't1');
  assert.match(rcNo, /^RCP-202701-/);
  const txt = buildReceiptText({
    pg: 'Shri Samarth Hostel', receiptNo: rcNo, tenant: tenants[0], monthName: 'January 2027',
    paidAmount: 6200, lateFee: 200, paidDate: '2027-01-09', balance: 0
  });
  assert.match(txt, /PAID IN FULL/);
  assert.match(txt, /Late Fee: ₹200/);
  assert.match(txt, /Admission Date: 15 Aug 2026/);
  assert.match(txt, /Paid Date: 09 Jan 2027/);

  // Extended CSV columns
  const csv = buildTenantsCsv(tenants, payMap, '2027-01', detailMap);
  assert.match(csv, /Admission Date/);
  assert.match(csv, /Late Fee/);
  assert.match(csv, /Paid Date/);
  assert.match(csv, /Receipt No/);
  assert.match(csv, /RCP-202701-T11234/);
});

test('3-building support (KC, Aai Nivas, Girls Hostel)', () => {
  assert.deepEqual(BUILDINGS.map((b) => b.id), ['kc', 'aai-nivas', 'girls-hostel']);
  assert.equal(normalizeBuildingId(undefined), 'kc');
  assert.equal(normalizeBuildingId('Aai Nivas'), 'aai-nivas');
  assert.equal(normalizeBuildingId('girls hostel'), 'girls-hostel');
  assert.equal(getBuildingName('aai-nivas'), 'Aai Nivas');
  assert.equal(getBuildingName('girls-hostel'), 'Girls Hostel');
  assert.equal(getBuildingName('kc'), 'KC');

  const v = validateTenantInput({ name: 'Neha', rent: 6500, building: 'girls-hostel' });
  assert.equal(v.ok, true);
  assert.equal(v.value.building, 'girls-hostel');

  const tenants = [
    { id: 't1', name: 'Rohan', room: '101', rent: 6000 }, // legacy default -> kc
    { id: 't2', name: 'Siddharth', room: '201', rent: 5500, building: 'aai-nivas' },
    { id: 't3', name: 'Sneha', room: '301', rent: 6500, building: 'girls-hostel' }
  ];
  const payMap = new Map();
  assert.equal(filterTenants(tenants, payMap, { tab: 'all', building: 'kc' }).length, 1);
  assert.equal(filterTenants(tenants, payMap, { tab: 'all', building: 'aai-nivas' })[0].id, 't2');
  assert.equal(filterTenants(tenants, payMap, { tab: 'all', building: 'girls-hostel' })[0].id, 't3');
  assert.equal(filterTenants(tenants, payMap, { tab: 'all', query: 'aai' }).length, 1);

  const txt = buildReceiptText({
    pg: 'Hostel', receiptNo: 'RCP-202701-T31111', tenant: tenants[2],
    monthName: 'January 2027', paidAmount: 6500, balance: 0
  });
  assert.match(txt, /Building: Girls Hostel/);

  const csv = buildTenantsCsv(tenants, payMap, '2027-01');
  assert.match(csv, /"Building"/);
  assert.match(csv, /"Aai Nivas"/);
  assert.match(csv, /"Girls Hostel"/);
});

test('PDF receipt generator builds valid PDF 1.4 with exact xref offsets', () => {
  const bytes = buildReceiptPdfBytes({
    pg: 'Shri Samarth Hostel',
    receiptNo: 'RCP-202701-A123',
    building: 'Aai Nivas',
    tenantName: 'Siddharth Patil',
    room: '204-B',
    admissionDate: '10 Aug 2026',
    monthName: 'January 2027',
    paidDate: '08 Jan 2027',
    rent: 6000,
    lateFee: 150,
    totalPayable: 6150,
    paidAmount: 6150,
    balance: 0
  });
  const pdf = new TextDecoder('ascii').decode(bytes);
  assert.equal(pdf.startsWith('%PDF-1.4\n'), true);
  assert.equal(pdf.trimEnd().endsWith('%%EOF'), true);
  assert.equal(pdf.includes('₹'), false, 'Raw ₹ glyph breaks built-in Helvetica WinAnsi font');
  assert.match(pdf, /RCP-202701-A123/);
  assert.match(pdf, /Aai Nivas/);
  assert.match(pdf, /Siddharth Patil/);
  assert.match(pdf, /Rs\. 6,150/);
  assert.match(pdf, /PAID IN FULL/);

  // Verify every xref offset points exactly at the corresponding "N 0 obj"
  const xrefIdx = pdf.indexOf('xref\n');
  assert.ok(xrefIdx > 0);
  const lines = pdf.slice(xrefIdx).split('\n');
  for (let i = 1; i <= 6; i += 1) {
    const offset = Number(lines[i + 2].slice(0, 10));
    assert.equal(pdf.slice(offset, offset + `${i} 0 obj`.length), `${i} 0 obj`, `Bad xref offset for obj ${i}`);
  }
});
