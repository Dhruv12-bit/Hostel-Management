/* ==========================================================================
   Zero-Dependency PDF 1.4 Rent Receipt Generator (Browser + Node ESM)
   Produces valid, offline-ready A4 PDFs with exact xref byte offsets and
   clean Royal Indigo & Slate styling — no external CDN or library required.
   Uses WinAnsi-safe ASCII text ("Rs. " instead of U+20B9) so built-in
   Helvetica renders crisply in every PDF viewer (iOS, macOS, Linux, Android).
   ========================================================================== */

function sanitizePdfText(str) {
  return String(str == null ? '' : str)
    .replace(/₹/g, 'Rs. ')
    .replace(/[–—]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function pdfEscape(str) {
  return sanitizePdfText(str)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function formatRs(num) {
  const val = Number(num);
  return 'Rs. ' + (Number.isFinite(val) ? Math.max(0, Math.floor(val)) : 0).toLocaleString('en-IN');
}

function rgb(hex) {
  const h = hex.replace('#', '');
  const r = (parseInt(h.slice(0, 2), 16) / 255).toFixed(3);
  const g = (parseInt(h.slice(2, 4), 16) / 255).toFixed(3);
  const b = (parseInt(h.slice(4, 6), 16) / 255).toFixed(3);
  return `${r} ${g} ${b}`;
}

export function buildReceiptPdfBytes(receipt) {
  const pg = sanitizePdfText(receipt?.pg || 'Hostel Management').slice(0, 56);
  const receiptNo = sanitizePdfText(receipt?.receiptNo || 'RCP-000000').slice(0, 40);
  const building = sanitizePdfText(receipt?.building || 'KC').slice(0, 40);
  const tenantName = sanitizePdfText(receipt?.tenantName || 'Tenant').slice(0, 56);
  const room = sanitizePdfText(receipt?.room || '-').slice(0, 32);
  const admissionDate = sanitizePdfText(receipt?.admissionDate || '').slice(0, 24);
  const monthName = sanitizePdfText(receipt?.monthName || '-').slice(0, 32);
  const paidDate = sanitizePdfText(receipt?.paidDate || '').slice(0, 24);

  const rent = Math.max(0, Math.floor(Number(receipt?.rent) || 0));
  const lateFee = Math.max(0, Math.floor(Number(receipt?.lateFee) || 0));
  const totalPayable = Math.max(0, Math.floor(Number(receipt?.totalPayable) || (rent + lateFee)));
  const paidAmount = Math.max(0, Math.floor(Number(receipt?.paidAmount) || 0));
  const balance = Math.max(0, Math.floor(Number(receipt?.balance) ?? (totalPayable - paidAmount)));
  const isPaid = balance === 0;

  // A4 portrait: 595 x 842 pt (origin bottom-left)
  const ops = [];
  const push = (cmd) => ops.push(cmd);

  const fillRect = (x, y, w, h, hex) => {
    push(`${rgb(hex)} rg ${x} ${y} ${w} ${h} re f`);
  };
  const strokeRect = (x, y, w, h, hex, lw = 1) => {
    push(`${lw} w ${rgb(hex)} RG ${x} ${y} ${w} ${h} re S`);
  };
  const dashedLine = (x1, x2, y, hex = '#cbd5e1') => {
    push(`q [5 5] 0 d 1 w ${rgb(hex)} RG ${x1} ${y} m ${x2} ${y} l S Q`);
  };
  const solidLine = (x1, x2, y, hex = '#e2e8f0', lw = 1) => {
    push(`${lw} w ${rgb(hex)} RG ${x1} ${y} m ${x2} ${y} l S`);
  };
  const text = (str, x, y, size = 12, font = 'F1', hex = '#0f172a') => {
    push(`BT /${font} ${size} Tf ${rgb(hex)} rg 1 0 0 1 ${x} ${y} Tm (${pdfEscape(str)}) Tj ET`);
  };
  const textRight = (str, rightX, y, size = 12, font = 'F1', hex = '#0f172a') => {
    // Approximate width for built-in Helvetica (conservative average factor)
    const clean = sanitizePdfText(str);
    let em = 0;
    for (const ch of clean) {
      if ('iljt.,:;|! '.includes(ch)) em += 0.27;
      else if (ch === '-') em += 0.34;
      else if ('mwMW@'.includes(ch)) em += 0.82;
      else if (ch >= 'A' && ch <= 'Z') em += 0.62;
      else if (ch >= '0' && ch <= '9') em += 0.54;
      else em += 0.48;
    }
    const width = em * size * (font === 'F2' ? 1.02 : 1.0);
    text(clean, Math.max(60, Math.round((rightX - width) * 10) / 10), y, size, font, hex);
  };

  // Outer subtle page frame
  fillRect(0, 0, 595, 842, '#f8f9fc');
  fillRect(42, 130, 511, 668, '#ffffff');
  strokeRect(42, 130, 511, 668, '#cbd5e1', 1);

  // Top Royal Indigo accent bar
  fillRect(42, 788, 511, 10, '#4338ca');

  // Header brand & status badge
  text(pg, 72, 736, 22, 'F2', '#4338ca');
  text('OFFICIAL RENT RECEIPT', 72, 714, 10, 'F2', '#64748b');

  // Status badge box
  const badgeBg = isPaid ? '#ecfdf5' : '#fffbeb';
  const badgeFg = isPaid ? '#047857' : '#b45309';
  const badgeLabel = isPaid ? 'PAID IN FULL' : 'PARTIAL PAID';
  fillRect(410, 722, 113, 28, badgeBg);
  strokeRect(410, 722, 113, 28, badgeFg, 1.2);
  text(badgeLabel, isPaid ? 434 : 430, 732, 10, 'F2', badgeFg);

  dashedLine(72, 523, 694, '#cbd5e1');

  // Metadata rows
  let y = 660;
  const rowGap = 30;
  const drawRow = (label, val, boldVal = true, valColor = '#0f172a') => {
    text(label, 72, y, 11.5, 'F1', '#64748b');
    textRight(val, 523, y, 11.5, boldVal ? 'F2' : 'F1', valColor);
    y -= rowGap;
  };

  text('TENANT & RECEIPT DETAILS', 72, y + 6, 9, 'F2', '#4338ca');
  y -= 20;
  drawRow('Receipt No.', receiptNo);
  drawRow('Building', building);
  drawRow('Tenant Name', tenantName);
  drawRow('Room / Bed', room);
  if (admissionDate) drawRow('Date of Admission', admissionDate);
  drawRow('Billing Month', monthName);
  if (paidDate) drawRow('Date Rent Paid', paidDate);

  dashedLine(72, 523, y + 8, '#cbd5e1');
  y -= 22;

  // Fee breakdown
  text('PAYMENT BREAKDOWN', 72, y + 6, 9, 'F2', '#4338ca');
  y -= 20;
  drawRow('Monthly Rent', formatRs(rent));
  if (lateFee > 0) drawRow('Late Fee', formatRs(lateFee), true, '#b45309');
  solidLine(72, 523, y + 14, '#e2e8f0', 1);
  y -= 6;
  drawRow('Total Payable', formatRs(totalPayable));
  drawRow('Balance Due', formatRs(balance), true, balance > 0 ? '#be123c' : '#047857');

  // Highlighted Amount Paid box
  const boxY = y - 34;
  fillRect(72, boxY, 451, 48, '#eef2ff');
  strokeRect(72, boxY, 451, 48, '#c7d2fe', 1);
  text('AMOUNT PAID', 92, boxY + 18, 12.5, 'F2', '#3730a3');
  textRight(formatRs(paidAmount), 503, boxY + 17, 16, 'F2', '#4338ca');

  // Footer
  dashedLine(72, 523, 210, '#e2e8f0');
  text('Thank you for your timely payment.', 72, 184, 10.5, 'F1', '#64748b');
  text('This is a computer-generated receipt from ' + pg + '.', 72, 166, 9.5, 'F1', '#94a3b8');
  textRight('Generated: ' + new Date().toISOString().slice(0, 10), 523, 166, 9, 'F1', '#94a3b8');

  const streamContent = ops.join('\n') + '\n';

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
    `6 0 obj\n<< /Length ${streamContent.length} >>\nstream\n${streamContent}endstream\nendobj\n`
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }

  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return new TextEncoder().encode(pdf);
}
