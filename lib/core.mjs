/* ==========================================================================
   Shared Core Utilities (Browser + Node ESM)
   Handles escaping, formatting, debounce, pagination, O(1) payment indexing,
   strict input validation, idempotency keys, and RBAC permission checks.
   ========================================================================== */

export const ROLES = Object.freeze({
  owner: Object.freeze(['read', 'write', 'delete', 'settings', 'backup', 'remind', 'diagnostics', 'manage_users']),
  manager: Object.freeze(['read', 'write', 'remind', 'diagnostics']),
  viewer: Object.freeze(['read'])
});

export function checkRole(role, permission) {
  const normalized = String(role || 'viewer').toLowerCase();
  const perms = ROLES[normalized];
  if (!perms) return false;
  return perms.includes(permission);
}

export function escapeHtml(str) {
  return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

export function formatINR(n) {
  const val = Number(n);
  return '₹' + (Number.isFinite(val) ? val : 0).toLocaleString('en-IN');
}

export function normalizePhone(p) {
  const digits = String(p == null ? '' : p).replace(/\D/g, '').replace(/^0+/, '');
  return digits.length === 10 ? '91' + digits : digits;
}

export function debounce(fn, delayMs = 250) {
  let timer = null;
  function debounced(...args) {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn.apply(this, args);
    }, delayMs);
  }
  debounced.cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return debounced;
}

export function createIdempotencyKey() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'idem-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}

/**
 * O(1) monthly payment index — eliminates N+1 lookups across tenant lists.
 * Returns a Map<tenantId, number>.
 */
export function buildPaymentIndex(payByMonth, monthKey) {
  const map = new Map();
  const monthObj = (payByMonth && typeof payByMonth === 'object' && payByMonth[monthKey]) || null;
  if (!monthObj || typeof monthObj !== 'object') return map;
  for (const [tenantId, amount] of Object.entries(monthObj)) {
    const val = Number(amount);
    map.set(tenantId, Number.isFinite(val) && val > 0 ? val : 0);
  }
  return map;
}

/**
 * Single-pass summary calculation using the pre-built payment Map.
 */
export function computeSummary(tenants, paymentMap) {
  let totalRent = 0;
  let received = 0;
  let due = 0;
  let dueCount = 0;
  let paidCount = 0;

  const list = Array.isArray(tenants) ? tenants : [];
  for (const t of list) {
    const rent = Math.max(0, Number(t.rent) || 0);
    const paidAmt = paymentMap instanceof Map ? (paymentMap.get(t.id) || 0) : 0;
    const pending = Math.max(0, rent - paidAmt);
    totalRent += rent;
    received += Math.min(paidAmt, rent);
    due += pending;
    if (pending > 0) dueCount += 1;
    else paidCount += 1;
  }

  return { totalRent, received, due, dueCount, paidCount, totalCount: list.length };
}

/**
 * Filter tenants in-memory by status tab and debounced search query.
 */
export function filterTenants(tenants, paymentMap, { tab = 'pending', query = '' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const list = Array.isArray(tenants) ? tenants : [];
  const filtered = list.filter((t) => {
    const paidAmt = paymentMap instanceof Map ? (paymentMap.get(t.id) || 0) : 0;
    const pending = Math.max(0, (Number(t.rent) || 0) - paidAmt);
    if (tab === 'pending' && pending <= 0) return false;
    if (tab === 'paid' && pending > 0) return false;
    if (q) {
      const hay = `${t.name || ''} ${t.room || ''} ${t.phone || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    const pendA = Math.max(0, (Number(a.rent) || 0) - (paymentMap.get(a.id) || 0));
    const pendB = Math.max(0, (Number(b.rent) || 0) - (paymentMap.get(b.id) || 0));
    return pendB - pendA || String(a.name || '').localeCompare(String(b.name || ''));
  });

  return filtered;
}

/**
 * Deterministic pagination helper (supports page + limit).
 */
export function paginate(items, page = 1, pageSize = 25) {
  const list = Array.isArray(items) ? items : [];
  const safeSize = Math.max(1, Math.min(100, Math.floor(Number(pageSize) || 25)));
  const total = list.length;
  const totalPages = Math.max(1, Math.ceil(total / safeSize));
  const safePage = Math.max(1, Math.min(totalPages, Math.floor(Number(page) || 1)));
  const start = (safePage - 1) * safeSize;
  const end = start + safeSize;
  return {
    items: list.slice(start, end),
    page: safePage,
    pageSize: safeSize,
    total,
    totalPages,
    hasMore: end < total,
    nextCursor: end < total ? String(safePage + 1) : null
  };
}

export function validateTenantInput(input) {
  const name = String(input?.name ?? '').trim().slice(0, 120);
  const room = String(input?.room ?? '').trim().slice(0, 40);
  const phone = String(input?.phone ?? '').trim().slice(0, 24);
  const rent = Math.floor(Number(input?.rent));
  const errors = [];

  if (name.length < 1) errors.push('Tenant name is required.');
  if (!Number.isFinite(rent) || rent <= 0 || rent > 500000) {
    errors.push('Monthly rent must be between ₹1 and ₹5,00,000.');
  }
  if (phone && normalizePhone(phone).length < 8) {
    errors.push('Phone number must contain at least 8 digits.');
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { name, room, phone, rent } };
}

export function validatePaymentAmount(amount) {
  const num = Math.floor(Number(amount));
  if (!Number.isFinite(num) || num < 0 || num > 1000000) {
    return { ok: false, error: 'Payment amount must be between ₹0 and ₹10,00,000.' };
  }
  return { ok: true, value: num };
}

export function validateSupportInput(input) {
  const name = String(input?.name ?? '').trim().slice(0, 120);
  const email = String(input?.email ?? '').trim().slice(0, 160);
  const message = String(input?.message ?? '').trim().slice(0, 2000);
  const honeypot = String(input?.website_url ?? '').trim();
  const errors = [];

  if (honeypot) errors.push('Spam check failed.');
  if (name.length < 2) errors.push('Please enter your name (at least 2 characters).');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.push('Please enter a valid email address.');
  if (message.length < 10) errors.push('Please describe your question (at least 10 characters).');

  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { name, email, message } };
}

export function sanitizeCsvCell(val) {
  let s = String(val == null ? '' : val);
  // Mitigate spreadsheet formula injection (=, +, -, @)
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

export function buildTenantsCsv(tenants, paymentMap, monthKey) {
  const header = ['Month', 'Tenant ID', 'Name', 'Room', 'Phone', 'Monthly Rent', 'Received', 'Due'];
  const rows = (Array.isArray(tenants) ? tenants : []).map((t) => {
    const rent = Math.max(0, Number(t.rent) || 0);
    const paidAmt = paymentMap instanceof Map ? (paymentMap.get(t.id) || 0) : 0;
    const due = Math.max(0, rent - paidAmt);
    return [monthKey, t.id, t.name, t.room || '', t.phone || '', rent, paidAmt, due].map(sanitizeCsvCell).join(',');
  });
  return [header.map(sanitizeCsvCell).join(','), ...rows].join('\r\n');
}
