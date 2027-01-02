/* ==========================================================================
   Shared Core Utilities (Browser + Node ESM)
   Handles escaping, formatting, debounce, pagination, O(1) payment indexing,
   late fees, dates, receipts, strict input validation, idempotency keys,
   and RBAC permission checks.
   ========================================================================== */

export const ROLES = Object.freeze({
  owner: Object.freeze(['read', 'write', 'delete', 'settings', 'backup', 'remind', 'diagnostics', 'manage_users']),
  manager: Object.freeze(['read', 'write', 'remind', 'diagnostics']),
  viewer: Object.freeze(['read'])
});

export const BUILDINGS = Object.freeze([
  Object.freeze({ id: 'kc', name: 'KC' }),
  Object.freeze({ id: 'aai-nivas', name: 'Aai Nivas' }),
  Object.freeze({ id: 'girls-hostel', name: 'Girls Hostel' })
]);

export function normalizeBuildingId(id) {
  const raw = String(id || '').trim().toLowerCase();
  if (raw === 'aai-nivas' || raw === 'aai nivas' || raw === 'aainivas') return 'aai-nivas';
  if (raw === 'girls-hostel' || raw === 'girls hostel' || raw === 'girlshostel' || raw === 'girls') return 'girls-hostel';
  return 'kc';
}

export function getBuildingName(id) {
  const bid = normalizeBuildingId(id);
  const found = BUILDINGS.find((b) => b.id === bid);
  return found ? found.name : 'KC';
}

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

export function isIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

export function todayIsoDate(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatDateShort(isoDate) {
  if (!isIsoDate(isoDate)) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const [y, m, d] = isoDate.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${months[m - 1]} ${y}`;
}

/**
 * Normalize legacy numeric payment entry or rich payment object.
 */
export function normalizePaymentEntry(entry) {
  if (entry && typeof entry === 'object') {
    const amount = Number(entry.amount);
    const lateFee = Number(entry.lateFee);
    return {
      amount: Number.isFinite(amount) && amount > 0 ? Math.floor(amount) : 0,
      lateFee: Number.isFinite(lateFee) && lateFee > 0 ? Math.floor(lateFee) : 0,
      paidDate: isIsoDate(entry.paidDate) ? entry.paidDate : '',
      receiptNo: typeof entry.receiptNo === 'string' ? entry.receiptNo.slice(0, 40) : '',
      note: typeof entry.note === 'string' ? entry.note.slice(0, 160) : ''
    };
  }
  const num = Number(entry);
  return {
    amount: Number.isFinite(num) && num > 0 ? Math.floor(num) : 0,
    lateFee: 0,
    paidDate: '',
    receiptNo: '',
    note: ''
  };
}

/**
 * O(1) monthly payment index — eliminates N+1 lookups across tenant lists.
 * Returns a Map<tenantId, number> (paid amount only; backward compatible).
 */
export function buildPaymentIndex(payByMonth, monthKey) {
  const map = new Map();
  const monthObj = (payByMonth && typeof payByMonth === 'object' && payByMonth[monthKey]) || null;
  if (!monthObj || typeof monthObj !== 'object') return map;
  for (const [tenantId, raw] of Object.entries(monthObj)) {
    map.set(tenantId, normalizePaymentEntry(raw).amount);
  }
  return map;
}

/**
 * O(1) monthly payment detail index — returns Map<tenantId, normalizedEntry>.
 */
export function buildPaymentDetailIndex(payByMonth, monthKey) {
  const map = new Map();
  const monthObj = (payByMonth && typeof payByMonth === 'object' && payByMonth[monthKey]) || null;
  if (!monthObj || typeof monthObj !== 'object') return map;
  for (const [tenantId, raw] of Object.entries(monthObj)) {
    map.set(tenantId, normalizePaymentEntry(raw));
  }
  return map;
}

/**
 * Compute late fee based on billing month, payment date (or today), due day,
 * and fee mode ('daily' or 'flat'). Timezone-safe integer date math.
 */
export function computeLateFee({ monthKey, paidDate, dueDay = 5, feeType = 'daily', feeAmount = 0 } = {}) {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || ''));
  const safeDueDay = Math.max(1, Math.min(28, Math.floor(Number(dueDay) || 5)));
  const safeFee = Math.max(0, Math.floor(Number(feeAmount) || 0));
  if (!match) return { daysLate: 0, lateFee: 0, dueDate: '' };

  const y = Number(match[1]);
  const m = Number(match[2]);
  const dueDate = `${y}-${String(m).padStart(2, '0')}-${String(safeDueDay).padStart(2, '0')}`;
  const refDate = isIsoDate(paidDate) ? paidDate : todayIsoDate();

  const [ry, rm, rd] = refDate.split('-').map(Number);
  const dueUtc = Date.UTC(y, m - 1, safeDueDay);
  const refUtc = Date.UTC(ry, rm - 1, rd);
  const daysLate = Math.max(0, Math.floor((refUtc - dueUtc) / 86400000));

  if (daysLate <= 0 || safeFee <= 0) {
    return { daysLate, lateFee: 0, dueDate };
  }
  const lateFee = feeType === 'flat' ? safeFee : daysLate * safeFee;
  return { daysLate, lateFee, dueDate };
}

export function generateReceiptNo(monthKey, tenantId = '') {
  const compactMonth = String(monthKey || '').replace(/\D/g, '').slice(0, 6) || '000000';
  const rand = Math.floor(1000 + Math.random() * 9000);
  const suffix = String(tenantId || '').replace(/[^a-zA-Z0-9]/g, '').slice(-2).toUpperCase() || 'PG';
  return `RCP-${compactMonth}-${suffix}${rand}`;
}

export function buildReceiptText({ pg, receiptNo, tenant, monthName, paidAmount, lateFee = 0, paidDate = '', balance = 0 }) {
  const rent = Math.max(0, Number(tenant?.rent) || 0);
  const fee = Math.max(0, Number(lateFee) || 0);
  const paid = Math.max(0, Number(paidAmount) || 0);
  const totalPayable = rent + fee;
  const due = Math.max(0, Number.isFinite(balance) ? balance : totalPayable - paid);
  const status = due === 0 ? 'PAID IN FULL ✅' : 'PARTIAL PAYMENT';
  const buildingName = getBuildingName(tenant?.building);

  const lines = [
    `*${pg || 'Hostel'} — RENT RECEIPT*`,
    `Receipt No: ${receiptNo || '—'}`,
    `Status: ${status}`,
    `----------------------------`,
    `Building: ${buildingName}`,
    `Tenant: ${tenant?.name || '—'}`,
    `Room / Bed: ${tenant?.room || '—'}`,
  ];
  if (tenant?.admissionDate && isIsoDate(tenant.admissionDate)) {
    lines.push(`Admission Date: ${formatDateShort(tenant.admissionDate)}`);
  }
  lines.push(`Billing Month: ${monthName || '—'}`);
  if (paidDate && isIsoDate(paidDate)) {
    lines.push(`Paid Date: ${formatDateShort(paidDate)}`);
  }
  lines.push(
    `----------------------------`,
    `Monthly Rent: ${formatINR(rent)}`,
    ...(fee > 0 ? [`Late Fee: ${formatINR(fee)}`] : []),
    `Total Payable: ${formatINR(totalPayable)}`,
    `*Amount Paid: ${formatINR(paid)}*`,
    ...(due > 0 ? [`Balance Due: ${formatINR(due)}`] : [`Balance Due: ₹0`]),
    `----------------------------`,
    `Thank you for your payment! 🙏`
  );
  return lines.join('\n');
}

/**
 * Single-pass summary calculation using the pre-built payment Maps.
 */
export function computeSummary(tenants, paymentMap, detailMap = null) {
  let totalRent = 0;
  let totalLateFees = 0;
  let received = 0;
  let due = 0;
  let dueCount = 0;
  let paidCount = 0;

  const list = Array.isArray(tenants) ? tenants : [];
  for (const t of list) {
    const rent = Math.max(0, Number(t.rent) || 0);
    const detail = detailMap instanceof Map ? detailMap.get(t.id) : null;
    const lateFee = detail ? detail.lateFee : 0;
    const paidAmt = detail ? detail.amount : (paymentMap instanceof Map ? (paymentMap.get(t.id) || 0) : 0);
    const payable = rent + lateFee;
    const pending = Math.max(0, payable - paidAmt);
    totalRent += rent;
    totalLateFees += lateFee;
    received += Math.min(paidAmt, payable);
    due += pending;
    if (pending > 0) dueCount += 1;
    else paidCount += 1;
  }

  return { totalRent, totalLateFees, totalPayable: totalRent + totalLateFees, received, due, dueCount, paidCount, totalCount: list.length };
}

/**
 * Filter & sort tenants in-memory by status tab, debounced search query, and sort mode.
 */
export function filterTenants(tenants, paymentMap, { tab = 'pending', query = '', sort = 'due', building = 'all', detailMap = null } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const list = Array.isArray(tenants) ? tenants : [];

  const getPending = (t) => {
    const detail = detailMap instanceof Map ? detailMap.get(t.id) : null;
    const lateFee = detail ? detail.lateFee : 0;
    const paidAmt = detail ? detail.amount : (paymentMap instanceof Map ? (paymentMap.get(t.id) || 0) : 0);
    return Math.max(0, (Number(t.rent) || 0) + lateFee - paidAmt);
  };

  const filtered = list.filter((t) => {
    if (building && building !== 'all' && normalizeBuildingId(t.building) !== building) return false;
    const pending = getPending(t);
    if (tab === 'pending' && pending <= 0) return false;
    if (tab === 'paid' && pending > 0) return false;
    if (q) {
      const adm = t.admissionDate ? `${t.admissionDate} ${formatDateShort(t.admissionDate)}` : '';
      const bName = getBuildingName(t.building);
      const hay = `${t.name || ''} ${t.room || ''} ${t.phone || ''} ${bName} ${adm}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    if (sort === 'name') {
      return String(a.name || '').localeCompare(String(b.name || ''));
    }
    if (sort === 'room') {
      return String(a.room || '').localeCompare(String(b.room || ''), undefined, { numeric: true });
    }
    if (sort === 'admission') {
      return String(b.admissionDate || '').localeCompare(String(a.admissionDate || ''))
        || String(a.name || '').localeCompare(String(b.name || ''));
    }
    return getPending(b) - getPending(a) || String(a.name || '').localeCompare(String(b.name || ''));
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
  const admissionDate = String(input?.admissionDate ?? '').trim();
  const building = normalizeBuildingId(input?.building);
  const rent = Math.floor(Number(input?.rent));
  const errors = [];

  if (name.length < 1) errors.push('Tenant name is required.');
  if (!Number.isFinite(rent) || rent <= 0 || rent > 500000) {
    errors.push('Monthly rent must be between ₹1 and ₹5,00,000.');
  }
  if (phone && normalizePhone(phone).length < 8) {
    errors.push('Phone number must contain at least 8 digits.');
  }
  if (admissionDate && !isIsoDate(admissionDate)) {
    errors.push('Admission date must be a valid date.');
  }
  if (errors.length) return { ok: false, errors };
  return { ok: true, value: { name, room, phone, rent, admissionDate, building } };
}

export function validatePaymentAmount(amount) {
  const num = Math.floor(Number(amount));
  if (!Number.isFinite(num) || num < 0 || num > 1000000) {
    return { ok: false, error: 'Payment amount must be between ₹0 and ₹10,00,000.' };
  }
  return { ok: true, value: num };
}

export function validateLateFee(amount) {
  if (amount === '' || amount == null) return { ok: true, value: 0 };
  const num = Math.floor(Number(amount));
  if (!Number.isFinite(num) || num < 0 || num > 100000) {
    return { ok: false, error: 'Late fee must be between ₹0 and ₹1,00,000.' };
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
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

export function buildTenantsCsv(tenants, paymentMap, monthKey, detailMap = null) {
  const header = ['Month', 'Building', 'Tenant ID', 'Name', 'Room', 'Phone', 'Admission Date', 'Monthly Rent', 'Late Fee', 'Total Payable', 'Received', 'Due', 'Paid Date', 'Receipt No'];
  const rows = (Array.isArray(tenants) ? tenants : []).map((t) => {
    const rent = Math.max(0, Number(t.rent) || 0);
    const detail = detailMap instanceof Map ? detailMap.get(t.id) : null;
    const lateFee = detail ? detail.lateFee : 0;
    const paidAmt = detail ? detail.amount : (paymentMap instanceof Map ? (paymentMap.get(t.id) || 0) : 0);
    const payable = rent + lateFee;
    const due = Math.max(0, payable - paidAmt);
    return [
      monthKey, getBuildingName(t.building), t.id, t.name, t.room || '', t.phone || '',
      t.admissionDate || '', rent, lateFee, payable, paidAmt, due,
      detail?.paidDate || '', detail?.receiptNo || ''
    ].map(sanitizeCsvCell).join(',');
  });
  return [header.map(sanitizeCsvCell).join(','), ...rows].join('\r\n');
}
