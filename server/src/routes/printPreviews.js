// Print template previews — port of the .NET WebRoutesController print
// preview routes (GET /print/thermal-preview/{template},
// /print/a4-preview/{template}, /print/sticker-preview/{template?},
// /print/share-preview/{size}/{template}) and the sample documents from
// Karobar.Printing.PrintTemplateRenderer.CreateSamplePreviewDocument.
//
// Previews only: each endpoint renders a fixed SAMPLE document as
// print-friendly HTML so the template can be eyeballed before it is
// selected in Settings. No real invoice is ever read or rendered here, and
// every page carries a visible SAMPLE banner (kept in print too, so a
// printed sample can never pass as a real invoice).
//
// NOT ported: the Win32 raw-printer service and direct thermal printing.
// The FBR fiscal footer IS rendered here: when a document carries
// fbr_invoice_number (set only after FBR accepts it), every template —
// thermal, A4 and custom — prints the number with a 1-inch (25.4mm) QR
// encoding that number. No FBR number = no FBR block, never a placeholder.
//
// Auth: intentionally PUBLIC, same precedent as the printable invoice page
// (saleInvoices.js GET /:id/print). Previews are opened in iframes and new
// tabs (PrinterSetting.jsx, DocumentSharingSetting.jsx) that send no bearer
// header, and they render only fixed sample data — there is nothing
// user-specific to protect. No requirePerm is applied.
//
// Mount (coordinator): app.use('/print', require('./routes/printPreviews'))
// in server/src/index.js, BEFORE the SPA fallback — app.get('*') would
// otherwise swallow /print/... and serve the SPA shell.
//
// Template names mirror .NET PrintTemplateRenderer:
//   invoice templates: standard, minimal, detailed, compact, bold, barcode
//   sticker templates: classic, minimal, bold, urdu_focus
//   share sizes: a4, thermal
// Unknown template (or share size) -> 404, mirroring .NET. One deliberate
// deviation: .NET falls back to "classic" for an unknown sticker template;
// here it 404s like every other preview, so a typo is visible instead of
// silently rendering a different template.
const express = require('express');
const { pool } = require('../db');
const { getPrintCalibration } = require('../services/printCalibration');
const { printMetaContent, OVERFLOW_CHECK_SCRIPT } = require('../services/printGeometry');
const { resolvePrintRequest } = require('../services/printResolution');
const {
  findCustomTemplate, parseCustomTemplates, normalizeTemplateDef,
  PrintTemplateValidationError, defaultOptions, templatesForPaper,
  LAYOUT_ELEMENTS,
} = require('../services/printTemplates');
const QRCode = require('qrcode');
const { filterZeroTotalsRows } = require('../services/printTotals');
const { SOFTWARE_FOOTER, formatDiscPct, hasArabic, normalizeArabicText } = require('../services/invoicePrintExtras');

// Unsaved Calibration Studio values arrive as query overrides (native
// parity: test prints use the form, not the DB). Whitelisted fields only.
const OVERRIDE_FIELDS = ['print_paper_width_mm', 'print_paper_size_mm', 'print_left_offset_mm',
  'print_margin_left_mm', 'print_margin_right_mm', 'print_margin_top_mm', 'print_margin_bottom_mm',
  'print_font_scale', 'print_scale_mode', 'print_contrast_mode', 'print_show_logo', 'print_printer_device'];
function overridesFromQuery(query) {
  const out = {};
  for (const f of OVERRIDE_FIELDS) if (query[f] !== undefined) out[f] = query[f];
  return Object.keys(out).length ? out : undefined;
}
const { signedUrl, signedStorageUrl, requireSignedOrBearer } = require('../services/signedUrls');
const { authMiddleware } = require('../auth');
// Phase 0.4 preview scope: the preview path + its render query params
// (exp/sig excluded), so a signed thumbnail URL cannot be retargeted.
function previewScope(pathname, query) {
  const parts = Object.keys(query || {})
    .filter((k) => k !== 'exp' && k !== 'sig')
    .sort().map((k) => `${k}=${query[k]}`);
  return `print-preview:${pathname}${parts.length ? '?' + parts.join('&') : ''}`;
}
const previewGuard = requireSignedOrBearer((req) => previewScope(req.path, req.query));

const router = express.Router();

const STICKER_TEMPLATES = ['classic', 'minimal', 'bold', 'urdu_focus'];
const SHARE_SIZES = ['a4', 'thermal'];

// Accent colours mirror SHARED_PDF_DESIGNS in
// resources/js/components/settings/DocumentSharingSetting.jsx.
const SHARE_ACCENTS = {
  standard: '#0f172a', minimal: '#475569', detailed: '#1e40af',
  compact: '#334155', bold: '#047857', barcode: '#27272a',
  classic: '#0f172a', advanced: '#1e40af', 'pharmacy-pro': '#047857',
  'professional-pharmacy': '#0f766e', 'bold-counter': '#047857',
  'minimal-eco': '#475569', 'fbr-framed': '#0f172a',
  'modern-colour': '#047857', 'pharmacy-a4': '#0f766e',
  'spreadsheet-dense': '#1e3a8a', letterhead: '#1e3a8a',
  'classic-ledger': '#7f1d1d',
};
// A4 theme colours (thermal print always ignores these: pure black).
const THEME_COLORS = {
  black: '#000', emerald: '#047857', navy: '#1e3a8a',
  maroon: '#7f1d1d', teal: '#0f766e', amber: '#b45309',
};

// Urdu print text: explicit RTL direction + a font stack with real
// Urdu glyphs on Windows (Tahoma/Segoe UI), generous line-height for
// diacritics, and the same punctuation-spacing normalization as the
// share PDF. Without dir=rtl the browser wrapped the footer in LTR
// order and it read as nonsense (SI-057034).
const URDU_FONT = "'Segoe UI',Tahoma,Arial,sans-serif";
const urduAttrs = (v) => (hasArabic(v) ? ' dir="rtl" lang="ur"' : '');
const urduStyle = (v) => (hasArabic(v) ? `font-family:${URDU_FONT};line-height:1.55;unicode-bidi:plaintext;` : '');
const urduText = (v) => esc(hasArabic(v) ? normalizeArabicText(v) : v);

const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const norm = (v) => String(v || '').trim().toLowerCase();
const qBool = (v, fallback) => {
  if (v === undefined || v === null || String(v).trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(v).trim().toLowerCase());
};
const qInt = (v, fallback, min, max) => {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
};

// ---- Sample documents (mirrors .NET CreateSamplePreviewDocument) ----
// Fixed data, never a real invoice. Dates use today so the preview always
// looks current.
function todayStr() {
  const d = new Date();
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function sampleDocument(docType) {
  const kind = norm(docType || 'sale_invoice');
  const date = todayStr();
  if (kind === 'purchase_invoice' || kind === 'purchase' || kind === 'purchase-invoice') {
    return {
      kind, title: 'PURCHASE INVOICE', docNo: 'PI-2026-0041', date,
      partyLabel: 'Supplier', partyName: 'Getz Pharma Distributors (Pvt) Ltd',
      partyPhone: '042-35881122', partyAddress: 'Kot Lakhpat Industrial Estate, Lahore',
      modeLabel: 'Bill Type', modeValue: 'Credit Purchase',
      refLabel: 'Supplier Bill', refValue: 'GP-99812',
      ref2Label: 'PO Ref', ref2Value: 'PO-2026-0019',
      gross: 14800, itemDiscount: 740, billDiscount: 300, tax: 0, total: 13760,
      received: 10000, paidLabel: 'Amount Paid', balanceLabel: 'Balance Payable',
      totalDueLabel: 'Total Supplier Payable', totalDue: 45200,
      remarks: '', closing: 'Goods received & verified against supplier bill.',
      staffLabel: 'Entered By', staffName: 'Inventory Manager',
      terminalName: 'Counter 1', paymentMethod: 'Cash',
      items: [
        { name: 'Risek 40mg Capsules (Box x14)', code: 'SKU-4110', barcode: '8961102404110', pack: 14, qty: 20, bonus: 2, price: 340, discPct: 5, disc: 340, sub: 6460, batch: 'RSK81M', expiry: '05/2028', dosage: '' },
        { name: 'Surbex-Z Tablets (Bottle x30)', code: 'SKU-5102', barcode: '8961102405102', pack: 30, qty: 10, bonus: 1, price: 800, discPct: 5, disc: 400, sub: 7600, batch: 'SBX19K', expiry: '09/2028', dosage: '' },
      ],
    };
  }
  if (kind === 'sale_return' || kind === 'sale-return') {
    return {
      kind, title: 'SALE RETURN / CREDIT NOTE', docNo: 'SR-2026-0018', date,
      partyLabel: 'Customer', partyName: 'Muhammad Usman',
      partyPhone: '0321-7654321', partyAddress: 'Gulberg III, Lahore',
      modeLabel: 'Settlement', modeValue: 'Cash Refund',
      refLabel: 'Orig Invoice', refValue: 'INV-00104',
      ref2Label: 'Refund Mode', ref2Value: 'Cash Refund',
      gross: 960, itemDiscount: 96, billDiscount: 0, tax: 0, total: 864,
      received: 864, paidLabel: 'Refunded / Credited', balanceLabel: 'Remaining Credit',
      totalDueLabel: '', totalDue: 0, statusText: 'REFUNDED',
      remarks: 'Customer returned unopened strips within 48h return window.',
      closing: 'Return processed. Please retain this credit note.',
      staffLabel: 'Processed By', staffName: 'Cashier Ali',
      terminalName: 'Counter 1', paymentMethod: 'Cash',
      items: [
        { name: 'Augmentin 625mg Tablets', code: 'SKU-1042', barcode: '8961102401042', pack: 6, qty: 2, bonus: 0, price: 480, discPct: 10, disc: 96, sub: 864, batch: 'AUG26B', expiry: '08/2027', dosage: '' },
      ],
    };
  }
  if (kind === 'purchase_return' || kind === 'purchase-return') {
    return {
      kind, title: 'PURCHASE RETURN / DEBIT NOTE', docNo: 'PR-2026-0009', date,
      partyLabel: 'Supplier', partyName: 'Getz Pharma Distributors (Pvt) Ltd',
      partyPhone: '042-35881122', partyAddress: 'Kot Lakhpat Industrial Estate, Lahore',
      modeLabel: 'Settlement', modeValue: 'Supplier Ledger Credit',
      refLabel: 'Orig Purchase', refValue: 'PI-2026-0041',
      ref2Label: 'Adjustment', ref2Value: 'Ledger Credit',
      gross: 3400, itemDiscount: 170, billDiscount: 0, tax: 0, total: 3230,
      received: 3230, paidLabel: 'Credited / Settled', balanceLabel: 'Pending Claim',
      totalDueLabel: '', totalDue: 0, statusText: 'CREDITED',
      remarks: 'Damaged outer cartons returned to distributor for credit.',
      closing: 'Debit note issued to supplier.',
      staffLabel: 'Returned By', staffName: 'Inventory Manager',
      terminalName: 'Counter 1', paymentMethod: 'Cash',
      items: [
        { name: 'Risek 40mg Capsules (Box x14)', code: 'SKU-4110', barcode: '8961102404110', pack: 14, qty: 10, bonus: 0, price: 340, discPct: 5, disc: 170, sub: 3230, batch: 'RSK81M', expiry: '05/2028', dosage: '' },
      ],
    };
  }
  if (kind === 'purchase_order' || kind === 'purchase-order') {
    return {
      kind, title: 'PURCHASE ORDER', docNo: 'PO-2026-0027', date,
      partyLabel: 'Supplier', partyName: 'Muller & Phipps Pakistan (Pvt) Ltd',
      partyPhone: '042-111-627-627', partyAddress: 'Johar Town, Lahore',
      modeLabel: 'Order Status', modeValue: 'Ordered',
      refLabel: 'Order Ref', refValue: 'REQ-MAY-04',
      ref2Label: 'Expected', ref2Value: '',
      gross: 18500, itemDiscount: 925, billDiscount: 0, tax: 0, total: 17575,
      received: 0, paidLabel: '', balanceLabel: '',
      totalDueLabel: '', totalDue: 0, statusText: 'ORDERED', showPay: false,
      remarks: 'Please supply fresh stock with minimum 12 months expiry.',
      closing: 'Authorized Purchase Order — subject to quantity & expiry verification upon delivery.',
      staffLabel: 'Prepared By', staffName: 'Purchasing Officer',
      terminalName: 'Counter 1', paymentMethod: 'Cash',
      items: [
        { name: 'Augmentin 625mg Tablets (Box x6)', code: 'SKU-1042', barcode: '8961102401042', pack: 6, qty: 25, bonus: 3, price: 420, discPct: 5, disc: 525, sub: 9975, batch: '', expiry: '', dosage: '' },
        { name: 'Panadol Extra 500mg Box', code: 'SKU-2018', barcode: '8961102402018', pack: 10, qty: 20, bonus: 2, price: 400, discPct: 5, disc: 400, sub: 7600, batch: '', expiry: '', dosage: '' },
      ],
    };
  }
  // Default: sale invoice (mirrors .NET CreateSamplePreviewInvoice).
  return {
    kind: 'sale_invoice', title: 'SALE INVOICE', docNo: 'INV-001', date,
    partyLabel: 'Customer', partyName: 'Allied Medical & Clinic',
    partyPhone: '0300-1234567', partyAddress: 'Model Town, Lahore',
    modeLabel: '', modeValue: 'Retail / Credit',
    refLabel: '', refValue: '', ref2Label: '', ref2Value: '',
    gross: 1990, itemDiscount: 164, billDiscount: 91.30, tax: 0, total: 1743.37,
    advanceTaxAmount: 8.67, advanceTaxRate: 0.5, advanceTaxMode: 'charge',
    received: 1200, paidLabel: 'Received', balanceLabel: 'Remaining (this bill)',
    totalDueLabel: 'Customer total due', totalDue: 2484.70,
    remarks: 'Please keep refrigerated (2°C – 8°C).', closing: '',
    staffLabel: 'Cashier', staffName: 'Admin User',
      terminalName: 'Counter 1', paymentMethod: 'Cash',
    fbr_invoice_number: '1234567DI202612130001',
    doctorName: 'Dr. Ahmed Khan', patientName: 'Ali Ahmed',
    items: [
      { name: 'Augmentin 625mg Tablets', code: 'SKU-1042', barcode: '8961102401042', pack: 6, qty: 2, bonus: 0, price: 480, discPct: 10, disc: 96, sub: 864, batch: 'AUG26B', expiry: '08/2027', dosage: '1 + 0 + 1 • کھانے کے بعد (After Meal)' },
      { name: 'Panadol Extra 500mg Strip', code: 'SKU-2018', barcode: '8961102402018', pack: 10, qty: 4, bonus: 0, price: 65, discPct: 0, disc: 0, sub: 260, batch: 'PND91A', expiry: '11/2027', dosage: '1 چمچ صبح و شام (1 tsp Morning & Night)' },
      { name: 'Risek 40mg Capsules', code: 'SKU-4110', barcode: '8961102404110', pack: 14, qty: 2, bonus: 0, price: 385, discPct: 8.83, disc: 68, sub: 702, batch: 'RSK77D', expiry: '01/2028', dosage: '1 گولی نہار منہ (1 Cap Before Breakfast)' },
    ],
  };
}

// ---- Helpers ----
// Deterministic pseudo-Code128: vertical bars derived from the text, plus
// the human-readable value underneath. Visual stand-in only — the Node
// backend has no barcode library, so this is NOT a scannable barcode.
function pseudoBarcodeSvg(text, widthPx = 180, heightPx = 30) {
  const seed = String(text || '0000');
  let x = 0;
  let bars = '';
  let h = 0;
  for (let i = 0; i < seed.length * 4; i++) {
    h = (seed.charCodeAt(i % seed.length) * (i + 7) + i * 13) % 97;
    const w = 1 + (h % 3);
    if (h % 2 === 0) bars += `<rect x="${x}" y="0" width="${w}" height="${heightPx}" fill="#000"/>`;
    x += w + 1;
    if (x > widthPx - 2) break;
  }
  return `<svg width="${widthPx}" height="${heightPx}" viewBox="0 0 ${widthPx} ${heightPx}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Barcode ${esc(seed)}">${bars}</svg>`;
}

async function loadSetting() {
  try {
    const [rows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    return rows[0] || {};
  } catch (_) {
    return {};
  }
}

function sampleBanner() {
  return `<div style="background:#fef3c7;border:1px solid #f59e0b;color:#000;font-size:12px;font-weight:800;text-align:center;padding:6px 8px;margin-bottom:10px;border-radius:4px;">SAMPLE PREVIEW &mdash; This is a sample document, not a real invoice. Template: <span class="sample-template-name"></span></div>`;
}


// ---- Vyapar universal features (amount words / status / balances) ----
// English amount in words, Pakistani lakh/crore grouping:
// 123456 -> "One Lakh Twenty Three Thousand Four Hundred Fifty Six
// Rupees Only". Paisa spelled out; zero and negatives handled.
const WORD_ONES = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six',
  'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve', 'Thirteen',
  'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const WORD_TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty',
  'Seventy', 'Eighty', 'Ninety'];
function wordsUnder100(n) {
  if (n < 20) return WORD_ONES[n];
  return WORD_TENS[Math.floor(n / 10)] + (n % 10 ? ` ${WORD_ONES[n % 10]}` : '');
}
function wordsIndian(n) {
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 10000000);
  if (crore) { parts.push(`${wordsIndian(crore)} Crore`); n %= 10000000; }
  const lakh = Math.floor(n / 100000);
  if (lakh) { parts.push(`${wordsUnder100(lakh)} Lakh`); n %= 100000; }
  const thousand = Math.floor(n / 1000);
  if (thousand) { parts.push(`${wordsUnder100(thousand)} Thousand`); n %= 1000; }
  const hundred = Math.floor(n / 100);
  if (hundred) { parts.push(`${WORD_ONES[hundred]} Hundred`); n %= 100; }
  if (n) parts.push(wordsUnder100(n));
  return parts.join(' ');
}
function amountInWords(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '';
  const sign = n < 0 ? 'Minus ' : '';
  const abs = Math.round(Math.abs(n) * 100) / 100;
  const rupees = Math.floor(abs);
  const paisa = Math.round((abs - rupees) * 100);
  if (rupees === 0 && paisa === 0) return 'Zero Rupees Only';
  const bits = [];
  if (rupees) bits.push(`${wordsIndian(rupees)} ${rupees === 1 ? 'Rupee' : 'Rupees'}`);
  if (paisa) bits.push(`${wordsUnder100(paisa)} Paisa`);
  return `${sign}${bits.join(' and ')} Only`;
}
const hasNum = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
function parseMoneyText(v) {
  const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) && /\d/.test(String(v ?? '')) ? n : null;
}
// Document total for words/status: the numeric field, else a Total row
// in a totalsRows override (share docs). Null = unknown, never guessed.
function docTotalValue(doc) {
  if (hasNum(doc.total)) return Number(doc.total);
  if (Array.isArray(doc.totalsRows)) {
    const row = [...doc.totalsRows].reverse()
      .find(([k]) => /^(grand\s+)?total$/i.test(String(k).trim()));
    if (row) return parseMoneyText(row[1]);
  }
  return null;
}
function docDiscountValue(doc) {
  if (hasNum(doc.itemDiscount) || hasNum(doc.billDiscount)) {
    return Number(doc.itemDiscount || 0) + Number(doc.billDiscount || 0);
  }
  if (hasNum(doc.discount)) return Number(doc.discount);
  if (hasNum(doc.totalDiscount)) return Number(doc.totalDiscount);
  if (Array.isArray(doc.totalsRows)) {
    let sum = 0; let found = false;
    for (const [k, v] of doc.totalsRows) {
      if (/discount/i.test(String(k))) {
        const n = parseMoneyText(v);
        if (n !== null) { sum += Math.abs(n); found = true; }
      }
    }
    if (found) return sum;
  }
  return 0;
}
// PAID / PARTIALLY PAID / UNPAID from actual received vs total. Unknown
// amounts, returns/orders, or a document that already carries its own
// status text -> null (omit; a wrong stamp is worse than none).
function paymentStatusForDoc(doc) {
  if (!doc || doc.showPay === false || doc.statusText) return null;
  if (['sale_return', 'sale-return', 'purchase_return', 'purchase-return',
    'purchase_order', 'purchase-order'].includes(String(doc.kind || '').toLowerCase())) return null;
  if (!hasNum(doc.total) || !hasNum(doc.received)) return null;
  const total = Number(doc.total); const received = Number(doc.received);
  if (total < 0 || received < 0) return null;
  if (total === 0) return null;
  if (received >= total - 0.005) return { code: 'paid', label: 'PAID' };
  if (received > 0.005) return { code: 'partial', label: 'PARTIALLY PAID' };
  return { code: 'unpaid', label: 'UNPAID' };
}
// Previous balance / outstanding, derived only from figures the doc
// actually carries: an explicit previousBalance/outstandingBalance, or
// totalDue (customer/supplier total due incl. this bill) minus this
// bill's remaining. totalDue 0 is ambiguous (route catch-all) -> omit.
function previousBalanceInfo(doc, remaining) {
  const explicitPrev = hasNum(doc.previousBalance) ? Number(doc.previousBalance)
    : hasNum(doc.previous_balance) ? Number(doc.previous_balance) : null;
  let outstanding = hasNum(doc.outstandingBalance) ? Number(doc.outstandingBalance)
    : hasNum(doc.outstanding_balance) ? Number(doc.outstanding_balance)
      : hasNum(doc.outstanding) ? Number(doc.outstanding) : null;
  if (outstanding === null && hasNum(doc.totalDue) && Number(doc.totalDue) > 0) {
    outstanding = Number(doc.totalDue);
  }
  let previous = explicitPrev;
  if (previous === null && outstanding !== null && remaining !== null) {
    const derived = Math.round((outstanding - remaining) * 100) / 100;
    if (derived >= -0.005) previous = Math.max(derived, 0);
  }
  if (outstanding === null && previous !== null && remaining !== null) {
    outstanding = Math.round((previous + remaining) * 100) / 100;
  }
  if (previous === null && outstanding === null) return null;
  return { previous, outstanding };
}
// QR as inline SVG, generated synchronously from the qrcode lib's
// module matrix (renderInvoiceHtml is sync for every caller).
// Payload too long / lib error -> '' (print never breaks for a QR).
function qrSvg(text, { dataAttr, width, height, label, style }) {
  try {
    const qr = QRCode.create(String(text), { errorCorrectionLevel: 'M' });
    const size = qr.modules.size; const data = qr.modules.data;
    let rects = '';
    for (let y = 0; y < size; y++) {
      let x = 0;
      while (x < size) {
        if (!data[y * size + x]) { x += 1; continue; }
        let w = 1;
        while (x + w < size && data[y * size + x + w]) w += 1;
        rects += `<rect x="${x}" y="${y}" width="${w}" height="1"/>`;
        x += w;
      }
    }
    return `<svg ${dataAttr} width="${width}" height="${height}" viewBox="-2 -2 ${size + 4} ${size + 4}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${esc(label)}" style="${style}"><rect x="-2" y="-2" width="${size + 4}" height="${size + 4}" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
  } catch (_) { return ''; }
}
function paymentQrSvg(text, px) {
  return qrSvg(text, {
    dataAttr: 'data-payment-qr="1"', width: px, height: px,
    label: 'Scan to pay', style: 'max-width:45%;height:auto;',
  });
}
// FBR fiscal QR: exactly 1 inch (25.4mm) square on thermal and A4,
// encoding the FBR invoice number itself (nothing else).
function fbrQrSvg(fbrInvoiceNumber) {
  return qrSvg(fbrInvoiceNumber, {
    dataAttr: 'data-fbr-qr="1"', width: '25.4mm', height: '25.4mm',
    label: `FBR Invoice Number ${fbrInvoiceNumber}`,
    style: 'width:25.4mm;height:25.4mm;display:block;margin:0 auto;',
  });
}

// Renders one invoice document. `paper` is 'thermal' | 'a4';
// `colorMode` is the share-preview look (grey page, white card, accent
// header) mirroring .NET's colorMode share rendering. `template` is a
// built-in id or a custom:<slug> id saved in
// settings.print_custom_templates_json — custom renders as its base
// design's palette/layout with its options applied. Preview and print
// share this exact HTML, so what the popup shows is what prints.
//
// DIM FIX (2026-12-13, Malik: receipts printed faint): all receipt text
// is pure #000 (white bold on header bands), body font-weight >= 600,
// headings 800, sizes up ~1-2px, print-color-adjust:exact so bands and
// rules actually ink, and no gray (#333/#444/#555) or opacity anywhere
// in receipt CSS. print_contrast_mode (geometry contrastCss) still
// pushes further when set.
function renderInvoiceHtml({ doc, setting, template, paper, colorMode = false, isSample = true, overrides }) {
  const sym = setting.currency_symbol || 'Rs.';
  const money = (n) => `${sym} ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // Single resolution service: invalid template/paper throws loud
  // (422 at routes), never silently falls back to standard. A custom id
  // resolves only while its definition exists in settings.
  const resolved = resolvePrintRequest(setting, { paper, template, overrides });
  paper = resolved.paper; template = resolved.template;
  const custom = resolved.customTemplate;
  const opts = custom ? custom.options : null;
  const design = custom ? custom.base : template;
  // Effective options: a built-in renders with its design defaults
  // (defaultOptions), a custom with its stored options (already
  // normalized complete). Legacy designs default every Vyapar feature
  // off, so their look is unchanged.
  const tpl = { ...defaultOptions(design), ...(opts || {}) };
  // Layout designer (2026-12-26): a saved options.layout governs every
  // element below; layout null (built-ins + every older custom) keeps
  // the legacy rendering byte-for-byte. 'simple' additionally
  // suppresses non-element extras (remarks, status, words, savings,
  // bank, signature, loyalty/insurance/charges rows) so it truly
  // prints only the product column + grand total. The statutory FBR
  // block is NOT an element: it always prints when FBR issued a number.
  const layout = tpl.layout && tpl.layout.elements ? tpl.layout : null;
  const L = layout ? layout.elements : null;
  const simpleLayout = Boolean(layout && layout.preset === 'simple');
  const elShow = (id) => Boolean(L && L[id] && L[id].show);
  const elIndex = Object.fromEntries(LAYOUT_ELEMENTS.map(([id], i) => [id, i]));
  const sortEls = (ids) => [...ids].sort((a, b) =>
    ((L[a]?.order ?? 0) - (L[b]?.order ?? 0)) || (elIndex[a] - elIndex[b]));
  // Per-element style: align + font size (base px x fontScale) + bold
  // + width% (centred block when narrower than the receipt).
  const elStyle = (id, basePx) => {
    const e = L[id];
    const fs = basePx ? `font-size:${(basePx * e.fontScale / 100).toFixed(1)}px;` : '';
    const w = e.width < 100 ? `width:${e.width}%;margin-inline:auto;` : '';
    return `text-align:${e.align};${fs}font-weight:${e.bold ? 800 : 600};${w}`;
  };
  const paymentMethodValue = String(doc.paymentMethod || doc.payment_method
    || (/pay|method|settlement/i.test(String(doc.modeLabel || '')) ? doc.modeValue || '' : '')).trim();
  const terminalValue = String(doc.terminalName || doc.terminal_name
    || (doc.terminal_id ? `Terminal ${doc.terminal_id}` : '')).trim();
  const isMinimal = design === 'minimal' || design === 'minimal-eco';
  const isDetailed = ['detailed', 'advanced', 'pharmacy-pro',
    'professional-pharmacy', 'pharmacy-a4'].includes(design);
  const isCompact = design === 'compact' || design === 'spreadsheet-dense';
  const isBold = design === 'bold' || design === 'bold-counter';
  const isBarcode = design === 'barcode';
  // Theme colour is an A4 feature; thermal print is pure black always
  // (the share preview's screen accent is the only thermal colour).
  const themeHex = THEME_COLORS[tpl.themeColor] || '#000';
  const accent = paper === 'a4'
    ? (tpl.themeColor !== 'black' ? themeHex
      : colorMode ? (SHARE_ACCENTS[design] || '#000') : '#000')
    : colorMode ? (SHARE_ACCENTS[design] || '#000') : '#000';
  const ink = accent;
  const docTitleText = tpl.documentTitle || doc.title;
  const remaining = Math.max(Number(doc.total || 0) - Number(doc.received || 0), 0);

  const cal = resolved.geometry;
  const width = cal.widthCss;
  const fontOptScale = ({ small: 0.92, medium: 1, large: 1.12 }[tpl.fontSize] || 1);
  const scaleMult = (cal.fontScale / 100) * fontOptScale;
  const basePx = (paper === 'thermal' ? (isCompact ? 10.5 : 11.5) : (isCompact ? 13 : 14)) * scaleMult;
  const baseFont = `${basePx.toFixed(1)}px`;
  const tableFont = `${((paper === 'thermal' ? ((isCompact || isMinimal) ? 10.5 : 11.5) : 14) * scaleMult).toFixed(1)}px`;
  const titleFont = `${(((design === 'letterhead' ? 24 : design === 'bold-counter' ? 19 : isBold ? 17 : (isCompact ? 14 : 16))) * scaleMult).toFixed(1)}px`;
  const bodyWeight = tpl.density === 'bold' ? 800 : 600;

  // Option gates. Built-ins keep their current look: every gate below
  // defaults to exactly what the base design rendered before.
  const headerStyle = tpl.headerStyle;
  const showLogo = cal.showLogo && tpl.showLogo;
  const showStoreInfo = tpl.showStoreInfo;
  const showCode = tpl.showCode;
  const showBarcodeValue = isBarcode && tpl.showCode;
  const showBatch = tpl.showBatch;
  const showExpiry = tpl.showExpiry;
  const showDiscount = tpl.showDiscount;
  const showTax = tpl.showTax;
  const showCustomer = tpl.showCustomer;
  const showDosage = tpl.showDosage;
  const showDue = tpl.showDue !== false;
  const showStaff = tpl.showStaff !== false;
  const alignment = tpl.alignment || 'center';
  const dividerStyle = tpl.dividerStyle || 'solid';
  const spacingPx = tpl.sectionSpacing === 'compact' ? 4
    : tpl.sectionSpacing === 'roomy' ? 16 : 10;
  const dividerCss = dividerStyle === 'none' ? 'none' : `2px ${dividerStyle} #000`;
  const showRemarks = opts ? opts.detailLevel === 'full' : (!isMinimal && !isCompact);

  const storeName = setting.store_name || 'Karobar App';
  const logoHtml = showLogo && setting.logo_path
    ? `<div style="margin-bottom:4px;"><img src="${esc(signedStorageUrl(String(setting.logo_path).replace(/^\/+/, '')) || '')}" alt="" style="max-height:${paper === 'thermal' ? '36px' : '54px'};max-width:100%;object-fit:contain;" /></div>`
    : '';
  const copyLabelHtml = tpl.copyLabel && tpl.copyLabel !== 'none'
    ? ` <span data-copy-label="${esc(tpl.copyLabel)}" style="display:inline-block;border:2px solid ${ink};color:${ink};background:#fff;padding:1px 8px;border-radius:3px;font-size:10px;font-weight:900;letter-spacing:1px;">${esc(tpl.copyLabel.toUpperCase())}</span>` : '';
  const pillHtml = design === 'classic'
    ? `<div style="margin-top:6px;display:inline-block;border:2px solid #000;color:#000;background:#fff;padding:2px 10px;border-radius:3px;font-size:10px;font-weight:900;letter-spacing:.5px;">${esc(docTitleText)} &bull; #${esc(doc.docNo)}</div>${copyLabelHtml}`
    : `<div class="print-band" style="margin-top:6px;display:inline-block;background:${ink};color:#fff;padding:2px 10px;border-radius:3px;font-size:10px;font-weight:800;letter-spacing:.5px;">${esc(docTitleText)} &bull; #${esc(doc.docNo)}</div>${copyLabelHtml}`;
  const urduHeaderHtml = tpl.urduHeaderLine
    ? `<div dir="rtl" lang="ur" data-urdu-header="1" style="font-family:${URDU_FONT};font-size:${paper === 'thermal' ? '13px' : '15px'};font-weight:700;line-height:1.9;unicode-bidi:plaintext;">${urduText(tpl.urduHeaderLine)}</div>` : '';
  // Licence/NTN/STRN header (showLicence): business settings, falling
  // back to the older license_number / FBR seller fields. Off (legacy
  // default) keeps the pre-existing single Lic line exactly as before.
  let licenceHtml = '';
  if (tpl.showLicence) {
    const parts = [];
    const drugLicence = (doc.channel === 'wholesale' ? setting.wholesale_license_number : setting.retail_license_number) || setting.drug_licence_no || setting.license_number;
    if (drugLicence) parts.push(`Drug Licence: ${esc(drugLicence)}`);
    const ntn = setting.ntn_no || setting.fbr_seller_ntn;
    if (ntn) parts.push(`NTN: ${esc(ntn)}`);
    const strn = setting.strn_no || setting.fbr_seller_strn;
    if (strn) parts.push(`STRN: ${esc(strn)}`);
    if (parts.length) {
      licenceHtml = `<div data-licence-line="1" style="font-size:9.5px;font-weight:800;overflow-wrap:anywhere;">${parts.join(' &bull; ')}</div>`;
    }
  } else if (showStoreInfo && !isMinimal && !isCompact) {
    const channelLicence = (doc.channel === 'wholesale' ? setting.wholesale_license_number : setting.retail_license_number) || setting.license_number;
    if (channelLicence) licenceHtml = `<div style="font-size:9.5px;font-weight:700;">Lic: ${esc(channelLicence)}</div>`;
  }
  const barcodeStrip = isBarcode
    ? `<div style="margin-top:6px;">${pseudoBarcodeSvg(doc.docNo, paper === 'thermal' ? 170 : 220, 28)}<div style="font-size:10px;font-weight:700;letter-spacing:2px;">${esc(doc.docNo)}</div></div>` : '';
  const headerInner = `
    ${logoHtml}
    ${tpl.showStoreName !== false ? `<div class="tpl-store-name" style="font-size:${titleFont};font-weight:900;line-height:1.2;">${esc(storeName)}</div>` : ''}
    ${urduHeaderHtml}
    ${showStoreInfo && tpl.showStoreAddress !== false && !isMinimal && setting.address ? `<div style="font-size:10.5px;font-weight:700;margin-top:2px;">${esc(setting.address)}</div>` : ''}
    ${showStoreInfo && tpl.showStorePhone !== false && setting.phone_number ? `<div style="font-size:10.5px;font-weight:700;">Ph: ${esc(setting.phone_number)}</div>` : ''}
    ${licenceHtml}
    ${pillHtml}
    ${barcodeStrip}`;
  // Layout header: each piece gated/ordered/styled by its element.
  // The title pill is gated by invoiceNo (its number lives in the
  // meta row under a layout); NTN/STRN is its own element, the drug
  // licence line stays under the legacy showLicence toggle.
  let layoutHeaderInner = '';
  if (L) {
    const titlePx = parseFloat(titleFont) || 16;
    const pieces = {};
    if (elShow('logo') && cal.showLogo && setting.logo_path) {
      pieces.logo = `<div data-layout-element="logo" style="${elStyle('logo')}margin-bottom:4px;"><img src="${esc(signedStorageUrl(String(setting.logo_path).replace(/^\/+/, '')) || '')}" alt="" style="max-height:${paper === 'thermal' ? '36px' : '54px'};max-width:${L.logo.width}%;object-fit:contain;" /></div>`;
    }
    if (elShow('shopName')) {
      pieces.shopName = `<div data-layout-element="shopName" class="tpl-store-name" style="${elStyle('shopName', titlePx)}line-height:1.2;">${esc(storeName)}</div>`
        + (tpl.urduHeaderLine ? `<div dir="rtl" lang="ur" data-urdu-header="1" style="text-align:${L.shopName.align};font-family:${URDU_FONT};font-size:${paper === 'thermal' ? '13px' : '15px'};font-weight:700;line-height:1.9;unicode-bidi:plaintext;">${urduText(tpl.urduHeaderLine)}</div>` : '');
    }
    if (elShow('shopAddress') && setting.address) {
      pieces.shopAddress = `<div data-layout-element="shopAddress" style="${elStyle('shopAddress', 10.5)}margin-top:2px;">${esc(setting.address)}</div>`;
    }
    if (elShow('shopPhone') && setting.phone_number) {
      pieces.shopPhone = `<div data-layout-element="shopPhone" style="${elStyle('shopPhone', 10.5)}">Ph: ${esc(setting.phone_number)}</div>`;
    }
    const ntnParts = [];
    if (tpl.showLicence) {
      const drugLicence = (doc.channel === 'wholesale' ? setting.wholesale_license_number : setting.retail_license_number) || setting.drug_licence_no || setting.license_number;
      if (drugLicence) ntnParts.push(`Drug Licence: ${esc(drugLicence)}`);
    }
    if (elShow('ntn')) {
      const ntn = setting.ntn_no || setting.fbr_seller_ntn;
      if (ntn) ntnParts.push(`NTN: ${esc(ntn)}`);
      const strn = setting.strn_no || setting.fbr_seller_strn;
      if (strn) ntnParts.push(`STRN: ${esc(strn)}`);
    }
    if (ntnParts.length) {
      pieces.ntn = `<div data-layout-element="ntn" data-licence-line="1" style="${elStyle('ntn', 9.5)}overflow-wrap:anywhere;">${ntnParts.join(' &bull; ')}</div>`;
    }
    if (elShow('invoiceNo')) {
      const pillPx = (10 * L.invoiceNo.fontScale / 100).toFixed(1);
      pieces.invoiceNo = `<div data-layout-element="invoiceNo" style="${elStyle('invoiceNo')}margin-top:6px;"><span class="print-band" style="display:inline-block;background:${ink};color:#fff;padding:2px 10px;border-radius:3px;font-size:${pillPx}px;font-weight:${L.invoiceNo.bold ? 900 : 700};letter-spacing:.5px;">${esc(docTitleText)}</span>${copyLabelHtml}</div>`;
    }
    // invoiceNo order belongs to the Invoice-details group; its pill
    // always closes the header regardless of that order value.
    layoutHeaderInner = Object.keys(pieces)
      .sort((a, b) => ((a === 'invoiceNo' ? 999 : L[a].order) - (b === 'invoiceNo' ? 999 : L[b].order)) || (elIndex[a] - elIndex[b]))
      .map((id) => pieces[id]).join('');
  }

  const header = L
    ? (layoutHeaderInner
      ? (headerStyle === 'band'
        ? `<div class="print-band" style="background:${ink};color:#fff;margin:${paper === 'thermal' ? `0 0 ${spacingPx}px` : (design === 'detailed' || design === 'bold') ? `-12px -12px ${spacingPx}px` : `0 0 ${spacingPx}px`};padding:12px 10px;" data-tpl-header="1">${layoutHeaderInner}</div>`
        : `<div data-tpl-header="1" style="padding-bottom:8px;border-bottom:${dividerCss};margin-bottom:${spacingPx}px;">${layoutHeaderInner}</div>`)
      : '')
    : headerStyle === 'none'
      ? `<div data-tpl-header="1" style="text-align:${alignment};padding-bottom:8px;border-bottom:${dividerCss};margin-bottom:${spacingPx}px;">${urduHeaderHtml}${pillHtml}${barcodeStrip}</div>`
      : headerStyle === 'band'
        ? `<div class="print-band" style="background:${ink};color:#fff;margin:${paper === 'thermal' ? `0 0 ${spacingPx}px` : (design === 'detailed' || design === 'bold') ? `-12px -12px ${spacingPx}px` : `0 0 ${spacingPx}px`};padding:12px 10px;text-align:${alignment};" data-tpl-header="1">${headerInner}</div>`
        : `<div data-tpl-header="1" style="text-align:${alignment};padding-bottom:8px;border-bottom:${dividerCss};margin-bottom:${spacingPx}px;">${headerInner}</div>`;

  // Thermal table: Item/Qty/Price/Disc %/Amount (Malik, 2026-12-20:
  // per-item discount % on every template, thermal included). Detailed/barcode/custom are palette +
  // options; code/barcode/batch detail nests under the item name —
  // extra columns were the widest layout and clipped first. A4 keeps
  // #/Code/Barcode columns. 58mm paper (48mm printable) stacks: name
  // full width, qty x price underneath, amount right, never clipped.
  const isThermalPaper = paper === 'thermal';
  // Thermal item cells drop the currency symbol (totals keep it):
  // "Rs. 480.00" cannot fit a 68mm column at dim-fix font sizes and
  // overlapped the Amount column (proof PNG 2026-12-13). Same rule
  // the share PDF already uses.
  const cellMoney = (n) => (isThermalPaper
    ? Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : money(n));
  const narrowThermal = isThermalPaper && cal.contentWidthMm <= 52;
  const itemRows = doc.items.map((it, i) => {
    const detail = [];
    if (showCode && !isBarcode && it.code) detail.push(`Code: ${esc(it.code)}`);
    if (showBarcodeValue && (it.barcode || it.code)) detail.push(esc(it.barcode || it.code));
    if (showBatch && it.batch) detail.push(`Batch: ${esc(it.batch)}`);
    if (showExpiry && it.expiry) detail.push(`Exp: ${esc(it.expiry)}`);
    if (showDosage && it.dosage) detail.push(esc(it.dosage));
    const sub = detail.length ? `<br><small style="font-weight:700;overflow-wrap:anywhere;">${detail.join(' | ')}</small>` : '';
    const nameCell = `<td style="overflow-wrap:anywhere;word-break:break-word;">${esc(it.name)}${it.bonus ? ` <small>(+${it.bonus} bonus)</small>` : ''}${sub}</td>`;
    if (narrowThermal) {
      return `<tr>${nameCell.slice(0, -5)}<br><small style="font-weight:700;">${it.qty} x ${money(it.price)} &bull; Disc ${formatDiscPct(it)}</small></td>
      <td style="text-align:right;white-space:nowrap;vertical-align:top;">${cellMoney(it.sub)}</td></tr>`;
    }
    if (isThermalPaper) {
      return `<tr>${nameCell}
      <td style="text-align:right;white-space:nowrap;">${it.qty}</td><td style="text-align:right;white-space:nowrap;">${cellMoney(it.price)}</td>
      <td style="text-align:right;white-space:nowrap;">${formatDiscPct(it)}</td>
      <td style="text-align:right;white-space:nowrap;">${cellMoney(it.sub)}</td></tr>`;
    }
    const barcodeCell = showBarcodeValue
      ? `<td style="text-align:right;font-family:monospace;font-size:11px;overflow-wrap:anywhere;">${esc(it.barcode || it.code || '')}</td>` : '';
    const codeCell = showCode && !isBarcode ? `<td style="font-size:12px;overflow-wrap:anywhere;">${esc(it.code || '')}</td>` : '';
    return `<tr>
      <td>${i + 1}</td>${nameCell}${codeCell}
      <td style="text-align:right;white-space:nowrap;">${it.qty}</td><td style="text-align:right;white-space:nowrap;">${money(it.price)}</td>
      <td style="text-align:right;white-space:nowrap;">${formatDiscPct(it)}</td>
      <td style="text-align:right;white-space:nowrap;">${money(it.sub)}</td>${barcodeCell}</tr>`;
  }).join('');

  // Layout items table: dynamic columns (show/order/width/align/
  // font/bold per column element; widths normalised to 100%). The
  // tax column shows the item's own tax when the document carries
  // one, blank otherwise — never invented. Simple drops the nested
  // code/batch/expiry/dosage detail and bonus note too.
  let layoutItemsHtml = '';
  if (L) {
    const tablePx = parseFloat(tableFont) || 11.5;
    const colDefs = {
      colProduct: ['Item', (it) => {
        const detail = [];
        if (!simpleLayout) {
          if (showCode && it.code) detail.push(`Code: ${esc(it.code)}`);
          if (showBatch && it.batch) detail.push(`Batch: ${esc(it.batch)}`);
          if (showExpiry && it.expiry) detail.push(`Exp: ${esc(it.expiry)}`);
          if (showDosage && it.dosage) detail.push(esc(it.dosage));
        }
        const sub = detail.length ? `<br><small style="font-weight:700;overflow-wrap:anywhere;">${detail.join(' | ')}</small>` : '';
        return `${esc(it.name)}${!simpleLayout && it.bonus ? ` <small>(+${it.bonus} bonus)</small>` : ''}${sub}`;
      }],
      colQty: ['Qty', (it) => esc(it.qty)],
      colRate: ['Price', (it) => cellMoney(it.price)],
      colDiscount: ['Disc %', (it) => formatDiscPct(it)],
      colTax: ['Tax', (it) => {
        const t = it.tax ?? it.taxAmount ?? it.tax_amount;
        return t === undefined || t === null || t === '' || !Number.isFinite(Number(t))
          ? '' : cellMoney(t);
      }],
      colAmount: ['Amount', (it) => cellMoney(it.sub)],
    };
    const cols = sortEls(Object.keys(colDefs).filter(elShow));
    const widthSum = cols.reduce((s, id) => s + L[id].width, 0) || 1;
    const colStyle = (id) => `text-align:${L[id].align};font-size:${(tablePx * L[id].fontScale / 100).toFixed(1)}px;font-weight:${L[id].bold ? 800 : 600};`;
    layoutItemsHtml = `<table class="tpl-items"><colgroup>${cols.map((id) =>
      `<col data-layout-col="${id}" style="width:${(L[id].width / widthSum * 100).toFixed(1)}%">`).join('')}</colgroup>`
      + `<thead><tr>${cols.map((id) =>
        `<th data-layout-col="${id}" style="${colStyle(id)}">${colDefs[id][0]}</th>`).join('')}</tr></thead>`
      + `<tbody>${doc.items.map((it) => `<tr>${cols.map((id) =>
        `<td data-layout-col="${id}" style="${colStyle(id)}${id === 'colProduct' ? 'overflow-wrap:anywhere;word-break:break-word;' : 'white-space:nowrap;'}">${colDefs[id][1](it)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }

  const metaFont = paper === 'thermal' ? '11px' : '12px';
  const metaGrid = Array.isArray(doc.metaRows) && doc.metaRows.length ? `
    <div class="tpl-meta" style="display:grid;grid-template-columns:${paper === 'thermal' ? '1fr' : '1fr 1fr'};gap:2px 10px;margin-top:4px;padding-top:4px;border-top:1px dotted #000;font-size:${metaFont};">
      ${doc.metaRows.filter(([, v]) => v !== '' && v != null).map(([k, v]) => `<div><span style="font-weight:700;">${esc(k)}:</span> <b>${esc(v)}</b></div>`).join('')}
    </div>` : `
    <div class="tpl-meta" style="display:grid;grid-template-columns:${paper === 'thermal' ? '1fr' : '1fr 1fr'};gap:2px 10px;margin-top:4px;padding-top:4px;border-top:1px dotted #000;font-size:${metaFont};">
      ${doc.date ? `<div><span style="font-weight:700;">Date:</span> <b>${esc(doc.date)}</b></div>` : ''}
      ${doc.modeValue ? `<div><span style="font-weight:700;">${esc(doc.modeLabel || 'Mode')}:</span> <b>${esc(doc.modeValue)}</b></div>` : ''}
      ${doc.refLabel && doc.refValue ? `<div><span style="font-weight:700;">${esc(doc.refLabel)}:</span> <b>${esc(doc.refValue)}</b></div>` : ''}
      ${doc.ref2Label && doc.ref2Value ? `<div><span style="font-weight:700;">${esc(doc.ref2Label)}:</span> <b>${esc(doc.ref2Value)}</b></div>` : ''}
      ${doc.doctorName ? `<div><span style="font-weight:700;">Doctor:</span> <b>${esc(doc.doctorName)}</b></div>` : ''}
      ${doc.patientName ? `<div><span style="font-weight:700;">Patient:</span> <b>${esc(doc.patientName)}</b></div>` : ''}
    </div>`;

  // Layout meta rows: invoiceNo/date/customer/cashier/terminal as
  // elements (customer + cashier move here from their legacy spots).
  // Non-element meta (mode/ref/doctor/patient, share-doc metaRows)
  // stays in custom/full, suppressed in simple; metaRows labels that
  // map to a hidden element are dropped, and element rows already
  // present in metaRows are not duplicated.
  let layoutMetaHtml = '';
  if (L) {
    const metaPx = parseFloat(metaFont) || 11;
    const rowHtml = (id, label, valueHtml) =>
      `<div data-layout-element="${id}" style="${elStyle(id, metaPx)}"><span style="font-weight:700;">${esc(label)}:</span> ${L[id].bold ? `<b>${valueHtml}</b>` : valueHtml}</div>`;
    const metaLabelElement = (k) => {
      const s = String(k || '');
      if (/^date$/i.test(s.trim())) return 'date';
      if (/invoice|bill\s*no|doc(ument)?\s*no/i.test(s)) return 'invoiceNo';
      if (/customer|supplier|party/i.test(s)) return 'customer';
      if (/cashier|staff|entered|processed|prepared|returned/i.test(s)) return 'cashier';
      if (/terminal/i.test(s)) return 'terminal';
      if (/payment\s*method/i.test(s)) return 'paymentMethod';
      return null;
    };
    const overrideRows = Array.isArray(doc.metaRows) ? doc.metaRows.filter(([, v]) => v !== '' && v != null) : [];
    const overrideIds = new Set(overrideRows.map(([k]) => metaLabelElement(k)).filter(Boolean));
    const values = {
      invoiceNo: doc.docNo ? ['Invoice No', esc(doc.docNo)] : null,
      date: doc.date ? ['Date', esc(doc.date)] : null,
      customer: doc.partyName ? [doc.partyLabel || 'Customer',
        esc(doc.partyName)
        + (doc.partyPhone ? `<br><small>Ph: ${esc(doc.partyPhone)}</small>` : '')
        + (doc.partyAddress ? `<br><small>${esc(doc.partyAddress)}</small>` : '')
        + (doc.partyLicenceLine ? `<br><small data-customer-licence-line="1">${esc(doc.partyLicenceLine)}</small>` : '')] : null,
      cashier: doc.staffName ? [doc.staffLabel || 'Cashier', esc(doc.staffName)] : null,
      terminal: terminalValue ? ['Terminal', esc(terminalValue)] : null,
    };
    const elementRows = sortEls(Object.keys(values).filter((id) =>
      elShow(id) && values[id] && !overrideIds.has(id)))
      .map((id) => rowHtml(id, values[id][0], values[id][1]));
    let extraRows = [];
    if (!simpleLayout) {
      if (overrideRows.length) {
        extraRows = overrideRows
          .filter(([k]) => { const id = metaLabelElement(k); return !id || elShow(id); })
          .map(([k, v]) => `<div><span style="font-weight:700;">${esc(k)}:</span> <b>${esc(v)}</b></div>`);
      } else {
        extraRows = [
          ...(doc.modeValue ? [`<div><span style="font-weight:700;">${esc(doc.modeLabel || 'Mode')}:</span> <b>${esc(doc.modeValue)}</b></div>`] : []),
          ...(doc.refLabel && doc.refValue ? [`<div><span style="font-weight:700;">${esc(doc.refLabel)}:</span> <b>${esc(doc.refValue)}</b></div>`] : []),
          ...(doc.ref2Label && doc.ref2Value ? [`<div><span style="font-weight:700;">${esc(doc.ref2Label)}:</span> <b>${esc(doc.ref2Value)}</b></div>`] : []),
          ...(doc.doctorName ? [`<div><span style="font-weight:700;">Doctor:</span> <b>${esc(doc.doctorName)}</b></div>`] : []),
          ...(doc.patientName ? [`<div><span style="font-weight:700;">Patient:</span> <b>${esc(doc.patientName)}</b></div>`] : []),
        ];
      }
    }
    const allRows = [...elementRows, ...extraRows];
    layoutMetaHtml = allRows.length ? `
    <div class="tpl-meta" style="display:grid;grid-template-columns:${paper === 'thermal' ? '1fr' : '1fr 1fr'};gap:2px 10px;margin-top:4px;padding-top:4px;border-top:1px dotted #000;font-size:${metaFont};">
      ${allRows.join('')}
    </div>` : '';
  }

  // Zero/empty omission (Malik, 2026-12-14): a totals field prints
  // only when it has a value. Discount/tax/charges at zero, gross
  // equal to total, received/remaining/previous at zero — all omitted
  // entirely. Grand total always prints.
  const nz = (v) => hasNum(v) && Math.abs(Number(v)) > 0.004;
  const pctSuffix = (v) => (nz(v) ? ` (${Number(v)}%)` : '');
  const chargesValue = [doc.charges, doc.otherCharges, doc.deliveryCharges]
    .find((v) => nz(v));
  let totalsRows = Array.isArray(doc.totalsRows) && doc.totalsRows.length
    ? filterZeroTotalsRows(doc.totalsRows)
      .map(([k, v, bold]) => [bold ? `<b>${esc(k)}</b>` : esc(k), bold ? `<b>${esc(v)}</b>` : esc(v), String(k)])
    : [
    ...(nz(doc.gross) && Math.abs(Number(doc.gross) - Number(doc.total || 0)) > 0.004
      ? [['Gross', money(doc.gross), 'Gross']] : []),
    ...(showDiscount && nz(doc.itemDiscount)
      ? [['Item discount', `-${money(doc.itemDiscount)}`, 'Item discount']] : []),
    ...(showDiscount && nz(doc.billDiscount)
      ? [['Bill discount',
        `-${money(doc.billDiscount)}`, 'Bill discount']] : []),
    ...(showTax && nz(doc.tax)
      ? [[`Tax${pctSuffix(doc.taxPct)}`, money(doc.tax), 'Tax']] : []),
    // Per-item purchase taxes: supplier-bill components, always shown
    // when present so the printed total adds up.
    ...(nz(doc.gstAmount) ? [['GST', money(doc.gstAmount), 'GST']] : []),
    ...(nz(doc.furtherAmount) ? [['Further tax', money(doc.furtherAmount), 'Further tax']] : []),
    ...(nz(doc.fedAmount) ? [['FED', money(doc.fedAmount), 'FED']] : []),
    ...(nz(doc.whtAmount) ? [['WHT withheld', `-${money(doc.whtAmount)}`, 'WHT withheld']] : []),
    // Advance tax u/s 236H: not GST, so the template Tax toggle never
    // hides it — the customer/supplier must see the amount collected
    // for FBR. Absorbed mode is labelled so the total still adds up.
    ...(nz(doc.advanceTaxAmount)
      ? [[`Advance tax u/s 236H${nz(doc.advanceTaxRate) ? ` @${Number(doc.advanceTaxRate)}%` : ''}${doc.advanceTaxMode === 'absorb' ? ' (absorbed by seller)' : ''}`,
        money(doc.advanceTaxAmount), 'Advance tax u/s 236H']] : []),
    ...(nz(doc.advanceTaxAmount) && doc.advanceTaxCprNo
      ? [['CPR No', String(doc.advanceTaxCprNo), 'Advance tax CPR']] : []),
    ...(chargesValue !== undefined
      ? [[doc.chargesLabel || 'Charges', money(chargesValue), 'Charges']] : []),
    [`<b>Total</b>`, `<b>${money(doc.total)}</b>`, 'Total'],
  ];
  // Override totals (returns/payments/ledgers): discount/tax toggles
  // filter by label so a custom template hides them there too.
  if (opts && (!showDiscount || !showTax)) {
    totalsRows = totalsRows.filter(([, , label]) => {
      if (!showDiscount && /discount/i.test(label)) return false;
      if (!showTax && /\btax\b/i.test(label) && !/236H|GST|Further|FED|WHT/i.test(label)) return false;
      return true;
    });
  }
  const remainingKnown = hasNum(doc.total) && hasNum(doc.received) ? remaining : null;
  const prevInfo = tpl.showPreviousBalance ? previousBalanceInfo(doc, remainingKnown) : null;
  if (doc.showPay !== false && !Array.isArray(doc.totalsRows)) {
    if (nz(doc.received)) totalsRows.push([doc.paidLabel || 'Received', money(doc.received), 'Paid']);
    if (showDue && remaining > 0.004) totalsRows.push([doc.balanceLabel || 'Remaining', money(remaining), 'Balance']);
  }
  // Loyalty points (sale invoices only; absent on every other document).
  if (Number(doc.loyaltyPointsRedeemed) > 0) {
    totalsRows.push(['Paid by loyalty points', money(doc.loyaltyRedeemAmount), 'Loyalty redeem amount']);
    totalsRows.push(['Points redeemed', String(Math.trunc(Number(doc.loyaltyPointsRedeemed))), 'Points redeemed']);
  }
  if (Number(doc.loyaltyPointsEarned) > 0) {
    totalsRows.push(['Points earned', String(Math.trunc(Number(doc.loyaltyPointsEarned))), 'Points earned']);
  }
  if ((Number(doc.loyaltyPointsEarned) > 0 || Number(doc.loyaltyPointsRedeemed) > 0)
    && Number(doc.loyaltyPointsBalance) > 0) {
    totalsRows.push(['Points balance', String(Math.trunc(Number(doc.loyaltyPointsBalance))), 'Points balance']);
  }
  // Insurance / TPA split (gap #7): only when a policy was billed on
  // this sale; absent on every other document. Same rows on thermal,
  // A4 and custom templates (one totals section for all designs).
  if (doc.insurancePayerName || Number(doc.insuranceInsurerAmount) > 0
    || Number(doc.insurancePatientAmount) > 0) {
    const copayLabel = Number(doc.insuranceCopayPercent) > 0
      ? `Patient co-pay (${Number(doc.insuranceCopayPercent)}%)` : 'Patient co-pay';
    if (Number(doc.insurancePatientAmount) > 0.004) {
      totalsRows.push([copayLabel, money(doc.insurancePatientAmount), 'Insurance patient co-pay']);
    }
    if (Number(doc.insuranceInsurerAmount) > 0.004) {
      totalsRows.push([
        doc.insurancePayerName ? `Insurer share (${doc.insurancePayerName})` : 'Insurer share',
        money(doc.insuranceInsurerAmount), 'Insurance insurer share']);
    }
    if (doc.insuranceMemberNo) {
      totalsRows.push(['Member No', String(doc.insuranceMemberNo), 'Insurance member no']);
    }
    if (doc.insurancePreAuthNo) {
      totalsRows.push(['Pre-auth No', String(doc.insurancePreAuthNo), 'Insurance pre-auth no']);
    }
    if (doc.insuranceClaimNo) {
      totalsRows.push(['Claim No', String(doc.insuranceClaimNo), 'Insurance claim no']);
    }
  }
  if (prevInfo && prevInfo.previous > 0.004 && remaining > 0.004) {
    totalsRows.push(['Previous balance', money(prevInfo.previous), 'Previous balance']);
  }
  if (prevInfo && prevInfo.outstanding > 0.004
    && Math.abs(prevInfo.outstanding - remaining) > 0.004) {
    totalsRows.push([doc.totalDueLabel || 'Outstanding balance', money(prevInfo.outstanding), 'Outstanding balance']);
  } else if (doc.showPay !== false && showDue && doc.totalDueLabel && doc.totalDue
    && Math.abs(Number(doc.totalDue) - remaining) > 0.004) {
    totalsRows.push([doc.totalDueLabel, money(doc.totalDue), 'Balance']);
  }
  // Payment status banner (thermal + A4) — derived, never guessed.
  const payStatus = !simpleLayout && tpl.showPaymentStatus ? paymentStatusForDoc(doc) : null;
  const payStatusHtml = payStatus
    ? `<div data-payment-status="${payStatus.code}" style="margin:8px 0 2px;text-align:center;"><span style="display:inline-block;border:2.5px solid ${ink};color:${ink};background:#fff;font-size:${paper === 'thermal' ? '12px' : '13px'};font-weight:900;letter-spacing:1.5px;padding:2px 14px;border-radius:3px;">${payStatus.label}${payStatus.code !== 'paid' && remainingKnown !== null ? ` &bull; ${esc(money(remainingKnown))} due` : ''}</span></div>` : '';
  const totalForWords = docTotalValue(doc);
  const amountWordsHtml = !simpleLayout && tpl.showAmountInWords && totalForWords !== null && Math.abs(totalForWords) > 0.004
    ? `<p data-amount-in-words="1" style="font-size:${paper === 'thermal' ? '11px' : '12px'};font-weight:700;margin:6px 0 0;overflow-wrap:anywhere;"><b>Amount in words:</b> ${esc(amountInWords(totalForWords))}</p>` : '';
  const savedValue = docDiscountValue(doc);
  const youSavedHtml = !simpleLayout && tpl.showYouSaved && savedValue > 0.005
    ? `<div data-you-saved="1" class="print-band" style="margin-top:8px;background:${ink};color:#fff;text-align:center;font-size:${paper === 'thermal' ? '12px' : '13px'};font-weight:900;padding:5px 8px;border-radius:3px;">You Saved ${esc(money(savedValue))}</div>` : '';
  // Layout totals: rows mapped to elements (subtotal/totalDiscount/
  // totalTax/grandTotal/paid/balance/paymentMethod), filtered,
  // ordered and styled per element. Unmapped rows (charges, loyalty,
  // insurance) keep printing in custom/full, never in simple.
  let layoutTotalsHtml = '';
  if (L) {
    const rows = [...totalsRows];
    const hasLabel = (re) => rows.some(([, , label]) => re.test(String(label || '')));
    if (elShow('subtotal') && nz(doc.gross) && !hasLabel(/^gross$/i)) {
      rows.unshift(['Gross', money(doc.gross), 'Gross']);
    }
    if (elShow('totalDiscount') && !hasLabel(/discount/i) && docDiscountValue(doc) > 0.004) {
      rows.push(['Discount', `-${money(docDiscountValue(doc))}`, 'Discount']);
    }
    if (elShow('totalTax') && !hasLabel(/\btax\b|GST|Further|FED|WHT/i) && nz(doc.tax)) {
      rows.push([`Tax${pctSuffix(doc.taxPct)}`, money(doc.tax), 'Tax']);
    }
    if (elShow('paymentMethod') && paymentMethodValue) {
      rows.push(['Payment method', esc(paymentMethodValue), 'Payment method']);
    }
    const rowElement = (label) => {
      const s = String(label || '').trim();
      if (/^(grand\s+)?total$/i.test(s)) return 'grandTotal';
      if (/^(gross|subtotal)$/i.test(s)) return 'subtotal';
      if (/discount/i.test(s)) return 'totalDiscount';
      if (/payment\s*method/i.test(s)) return 'paymentMethod';
      if (/balance|remaining|outstanding|due/i.test(s)) return 'balance';
      if (/^(paid|received|refunded|credited|amount paid)/i.test(s)) return 'paid';
      if (/tax|GST|Further|FED|WHT|CPR/i.test(s)) return 'totalTax';
      return null;
    };
    const mapped = rows
      .map(([k, v, label], i) => ({ k, v, label, i, id: rowElement(label) }))
      .filter((r) => (r.id ? elShow(r.id) : !simpleLayout))
      .sort((a, b) => (((a.id ? L[a.id].order : 900 + a.i)) - ((b.id ? L[b.id].order : 900 + b.i))) || (a.i - b.i));
    const stripB = (html) => String(html).replace(/<\/?b>/g, '');
    layoutTotalsHtml = `${payStatusHtml}<div class="tpl-totals"><table style="margin-left:auto;width:${paper === 'thermal' ? '100%' : design === 'spreadsheet-dense' ? '320px' : '260px'};"><tbody>${mapped.map((r) => {
      if (!r.id) return `<tr><td style="border:none;padding:3px 4px;">${r.k}</td><td style="border:none;padding:3px 4px;text-align:right;white-space:nowrap;">${r.v}</td></tr>`;
      const e = L[r.id];
      const k = e.bold ? r.k : stripB(r.k);
      const v = e.bold ? r.v : stripB(r.v);
      return `<tr data-layout-element="${r.id}"${r.id === 'grandTotal' ? ' class="tpl-grand-total"' : ''} style="font-size:${(basePx * e.fontScale / 100).toFixed(1)}px;font-weight:${e.bold ? 800 : 600};"><td style="border:none;padding:3px 4px;width:${e.width}%;text-align:${e.align === 'center' ? 'center' : 'left'};">${k}</td><td style="border:none;padding:3px 4px;text-align:${e.align};white-space:nowrap;">${v}</td></tr>`;
    }).join('')}</tbody></table></div>${amountWordsHtml}${youSavedHtml}`;
  }
  const totals = L ? layoutTotalsHtml
    : `${payStatusHtml}<div class="tpl-totals"><table style="margin-left:auto;width:${paper === 'thermal' ? '100%' : design === 'spreadsheet-dense' ? '320px' : '260px'};"><tbody>${totalsRows.map(([k, v, label]) => `<tr${/^(grand\s+)?total$/i.test(String(label || '').trim()) ? ' class="tpl-grand-total"' : ''}><td style="border:none;padding:3px 4px;">${k}</td><td style="border:none;padding:3px 4px;text-align:right;white-space:nowrap;">${v}</td></tr>`).join('')}</tbody></table></div>${amountWordsHtml}${youSavedHtml}`;

  // Compact footer block (Malik, 2026-12-21): note/closing/credit in
  // small type so they stop eating thermal paper; still bold black.
  const footerPx = paper === 'thermal' ? '9px' : '10px';
  const footerNote = doc.remarks && showRemarks
    ? `<p${urduAttrs(doc.remarks)} style="font-size:${footerPx};font-weight:600;margin:2px 0;${urduStyle(doc.remarks)}">Remarks: ${urduText(doc.remarks)}</p>` : '';
  const closing = doc.closing ? `<p${urduAttrs(doc.closing)} style="text-align:center;font-size:${footerPx};font-weight:700;margin:2px 0;${urduStyle(doc.closing)}">${urduText(doc.closing)}</p>` : '';
  // A custom footerNote replaces the shop note for that template.
  const customFooter = opts && opts.footerNote
    ? `<p${urduAttrs(opts.footerNote)} style="text-align:center;font-size:${footerPx};font-weight:800;margin:2px 0;${urduStyle(opts.footerNote)}">${urduText(opts.footerNote)}</p>` : '';
  const footerSettingNote = !customFooter && setting.note
    ? `<p${urduAttrs(setting.note)} style="text-align:center;font-size:${footerPx};font-weight:700;margin:2px 0;${urduStyle(setting.note)}">${urduText(setting.note)}</p>` : '';
  const staff = showStaff && doc.staffName
    ? `<p${urduAttrs(doc.staffName)} style="font-size:12px;font-weight:600;${urduStyle(doc.staffName)}">${esc(doc.staffLabel || 'Cashier')}: ${urduText(doc.staffName)}</p>` : '';
  const thankYou = opts && opts.showThankYou
    ? `<p${urduAttrs(opts.thankYouText)} style="text-align:${alignment};font-size:${footerPx};font-weight:800;margin:2px 0;${urduStyle(opts.thankYouText)}">${urduText(opts.thankYouText || 'Thank you!')}</p>` : '';
  const returnPolicy = opts && opts.returnPolicy
    ? `<p${urduAttrs(opts.returnPolicy)} style="text-align:${alignment};font-size:${footerPx};font-weight:700;margin:2px 0;${urduStyle(opts.returnPolicy)}">${urduText(opts.returnPolicy)}</p>` : '';
  const bankHtml = tpl.showBankDetails && setting.bank_details
    ? `<div data-bank-details="1" style="border:1.5px solid ${ink};border-radius:3px;padding:6px 8px;margin-top:10px;font-size:${paper === 'thermal' ? '11px' : '12px'};font-weight:700;white-space:pre-wrap;overflow-wrap:anywhere;"><b>Bank details</b><br>${esc(String(setting.bank_details).trim())}</div>` : '';
  const qrSvg = (L ? elShow('qr') : tpl.showPaymentQr) && setting.payment_qr_text
    ? paymentQrSvg(String(setting.payment_qr_text).trim(), paper === 'thermal' ? 110 : 120) : '';
  const paymentQrHtml = qrSvg
    ? `<div data-payment-qr-block="1" style="text-align:center;margin-top:10px;">${qrSvg}<div style="font-size:11px;font-weight:800;">Scan to pay</div></div>` : '';
  // FBR fiscal block — statutory, not a template option: printed on
  // every design/paper (incl. custom templates that drop the footer
  // section) whenever FBR has issued a number for this document.
  const fbrInvoiceNumber = String(doc.fbr_invoice_number || doc.fbrInvoiceNumber || '').trim();
  const fbrQr = fbrInvoiceNumber ? fbrQrSvg(fbrInvoiceNumber) : '';
  const fbrHtml = fbrInvoiceNumber
    ? `<div data-fbr-block="1" style="text-align:center;margin-top:10px;padding-top:8px;border-top:2px solid #000;">`
      + `<div style="font-size:${paper === 'thermal' ? '11px' : '12px'};font-weight:900;letter-spacing:.5px;">FBR Invoice Number</div>`
      + `<div data-fbr-invoice-number="1" style="font-family:ui-monospace,monospace;font-size:${paper === 'thermal' ? '12px' : '13px'};font-weight:900;overflow-wrap:anywhere;">${esc(fbrInvoiceNumber)}</div>`
      + (fbrQr ? `<div style="margin-top:4px;">${fbrQr}</div>` : '')
      + `<div style="font-size:10px;font-weight:700;margin-top:2px;">Verify on FBR Tax Asaan</div></div>`
    : '';
  const signatureHtml = tpl.showSignature
    ? `<div data-signature="1" style="margin-top:26px;text-align:right;"><div style="display:inline-block;width:${paper === 'thermal' ? '55%' : '220px'};border-top:2px solid ${ink};padding-top:3px;text-align:center;font-size:11px;font-weight:800;">Authorized signature</div></div>` : '';

  const pageRule = cal.pageCss;
  // Body = content box positioned by leftOffsetMm from the paper edge;
  // @page is physical paper margin 0 (Electron pageSize agrees).
  const bodyMargin = colorMode ? '0 auto' : `0 0 0 ${cal.leftOffsetMm}mm`;
  const bodyPadding = colorMode ? '14px'
    : `${cal.marginTopMm}mm 2px ${cal.marginBottomMm}mm 2px`;
  const dimCss = `*{-webkit-print-color-adjust:exact;print-color-adjust:exact;}body{color:#000;font-weight:${bodyWeight};}b,strong{font-weight:800;}h1,h2,h3,th{font-weight:800;}.print-band,.print-band *{color:#fff;}`;
  const pageStyle = colorMode
    ? `${pageRule}*{box-sizing:border-box;}html{background:#f1f5f9;padding:14px 0;}body{margin:${bodyMargin};width:${width};max-width:100%;padding:${bodyPadding};background:#fff;box-shadow:0 6px 20px rgba(15,23,42,.12);border-radius:4px;font-family:system-ui,sans-serif;font-size:${baseFont};line-height:1.4;}${dimCss}${cal.contrastCss}`
    : `${pageRule}*{box-sizing:border-box;}body{font-family:system-ui,sans-serif;margin:${bodyMargin};width:${width};max-width:100%;padding:${bodyPadding};font-size:${baseFont};line-height:1.4;}${dimCss}${cal.contrastCss}`;

  const docTitle = isSample
    ? `${esc(docTitleText)} ${esc(doc.docNo)} (${esc(template)} ${paper}${colorMode ? ' share' : ''})`
    : `${esc(docTitleText)} ${esc(doc.docNo)}`;
  const bannerHtml = isSample
    ? sampleBanner().replace('<span class="sample-template-name"></span>', esc(`${template} ${paper}${colorMode ? ' share' : ''}`))
    : '';

  // Builder section order + custom blocks. Built-ins (opts null) render
  // the canonical order — byte-equivalent layout to pre-builder.
  const customerHtml = showCustomer && doc.partyName ? `<div class="tpl-customer" style="font-size:13px;"><b>${esc(doc.partyName)}</b> <span style="font-weight:700;">(${esc(doc.partyLabel)})</span></div>
${doc.partyPhone ? `<div style="font-size:12px;font-weight:600;">Ph: ${esc(doc.partyPhone)}</div>` : ''}
${!isMinimal && doc.partyAddress ? `<div style="font-size:12px;font-weight:600;">${esc(doc.partyAddress)}</div>` : ''}
${doc.partyLicenceLine ? `<div data-customer-licence-line="1" style="font-size:12px;font-weight:700;">${esc(doc.partyLicenceLine)}</div>` : ''}` : '';
  const statusHtml = doc.statusText ? `<div style="margin-top:4px;"><span style="display:inline-block;border:2px solid #000;color:#000;background:#fff;font-size:11px;font-weight:800;padding:2px 8px;border-radius:999px;">${esc(doc.statusText)}</span></div>` : '';
  const itemsHtml = `<table class="tpl-items">${narrowThermal
  ? '<colgroup><col style="width:72%"><col style="width:28%"></colgroup><thead><tr><th>Item</th><th style="text-align:right">Amount</th></tr></thead>'
  : isThermalPaper
    ? '<colgroup><col style="width:34%"><col style="width:9%"><col style="width:18%"><col style="width:16%"><col style="width:23%"></colgroup><thead><tr><th>Item</th><th style="text-align:right">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Disc %</th><th style="text-align:right">Amount</th></tr></thead>'
    : `<colgroup><col style="width:4%"><col style="width:${showCode && !isBarcode ? 34 : 44}%">${showCode && !isBarcode ? '<col style="width:12%">' : ''}<col style="width:8%"><col style="width:14%"><col style="width:10%"><col style="width:14%">${showBarcodeValue ? '<col style="width:14%">' : ''}</colgroup><thead><tr><th>#</th><th>Item</th>${showCode && !isBarcode ? '<th>Code</th>' : ''}<th style="text-align:right">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Disc %</th><th style="text-align:right">Amount</th>${showBarcodeValue ? '<th style="text-align:right">Barcode</th>' : ''}</tr></thead>`}<tbody>${itemRows}</tbody></table>`;
  // Layout footer: footer/thankYou/softwareCredit/qr/barcode pieces
  // ordered + styled per element; bank/signature extras stay legacy
  // (never in simple); cashier lives in the meta rows under a layout.
  let layoutFooterHtml = '';
  if (L) {
    const footerPxNum = paper === 'thermal' ? 9 : 10;
    const pieces = {};
    if (elShow('footer')) {
      const noteText = opts && opts.footerNote ? opts.footerNote : setting.note;
      const bits = [
        ...(doc.remarks && showRemarks ? [`<p${urduAttrs(doc.remarks)} style="margin:2px 0;${urduStyle(doc.remarks)}">Remarks: ${urduText(doc.remarks)}</p>`] : []),
        ...(doc.closing ? [`<p${urduAttrs(doc.closing)} style="margin:2px 0;${urduStyle(doc.closing)}">${urduText(doc.closing)}</p>`] : []),
        ...(noteText ? [`<p${urduAttrs(noteText)} style="margin:2px 0;${urduStyle(noteText)}">${urduText(noteText)}</p>`] : []),
        ...(opts && opts.returnPolicy ? [`<p${urduAttrs(opts.returnPolicy)} style="margin:2px 0;${urduStyle(opts.returnPolicy)}">${urduText(opts.returnPolicy)}</p>`] : []),
      ];
      if (bits.length) pieces.footer = `<div data-layout-element="footer" style="${elStyle('footer', footerPxNum)}">${bits.join('')}</div>`;
    }
    if (elShow('thankYou')) {
      const text = (opts && opts.thankYouText) || 'Thank you!';
      pieces.thankYou = `<p data-layout-element="thankYou"${urduAttrs(text)} style="${elStyle('thankYou', footerPxNum)}margin:2px 0;${urduStyle(text)}">${urduText(text)}</p>`;
    }
    if (elShow('softwareCredit')) {
      pieces.softwareCredit = `<div data-layout-element="softwareCredit" data-software-footer="1" style="${elStyle('softwareCredit', paper === 'thermal' ? 8 : 9)}margin-top:6px;padding-top:4px;border-top:1px solid #000;overflow-wrap:anywhere;">${esc(SOFTWARE_FOOTER)}</div>`;
    }
    if (elShow('qr') && paymentQrHtml) {
      pieces.qr = `<div data-layout-element="qr" style="${elStyle('qr')}">${paymentQrHtml}</div>`;
    }
    if (elShow('barcode')) {
      pieces.barcode = `<div data-layout-element="barcode" style="${elStyle('barcode')}margin-top:6px;">${pseudoBarcodeSvg(doc.docNo, paper === 'thermal' ? 170 : 220, 28)}<div style="font-size:${(10 * L.barcode.fontScale / 100).toFixed(1)}px;font-weight:${L.barcode.bold ? 800 : 600};letter-spacing:2px;">${esc(doc.docNo)}</div></div>`;
    }
    layoutFooterHtml = sortEls(Object.keys(pieces)).map((id) => pieces[id]).join('')
      + (simpleLayout ? '' : `${bankHtml}${signatureHtml}`);
  }
  const sectionFragments = {
    header,
    customer: L ? '' : customerHtml + statusHtml,
    meta: L ? layoutMetaHtml + (simpleLayout ? '' : statusHtml) : metaGrid,
    items: L ? layoutItemsHtml : itemsHtml,
    totals,
    footer: L ? layoutFooterHtml
      : `${footerNote}${closing}${customFooter}${footerSettingNote}${thankYou}${returnPolicy}${staff}${bankHtml}${paymentQrHtml}${signatureHtml}`,
  };
  const sectionList = opts && Array.isArray(opts.sections) && opts.sections.length
    ? opts.sections
    : ['header', 'customer', 'meta', 'items', 'totals', 'footer'].map((id) => ({ id, type: 'section' }));
  const sectionsHtml = sectionList.map((sec) => {
    if (sec.type === 'text') {
      return `<p data-block="${esc(sec.id)}"${urduAttrs(sec.text)} style="text-align:${esc(sec.align || 'center')};font-size:12px;font-weight:700;margin:${spacingPx}px 0;${urduStyle(sec.text)}">${urduText(sec.text || '')}</p>`;
    }
    if (sec.type === 'divider') {
      return dividerStyle === 'none' ? '' : `<div data-block="${esc(sec.id)}" style="border-top:${dividerCss};margin:${spacingPx}px 0;"></div>`;
    }
    if (sec.type === 'spacer') return `<div data-block="${esc(sec.id)}" style="height:${spacingPx * 2}px;"></div>`;
    return sectionFragments[sec.id] || '';
  }).join('\n');

  // Distinct layout per design (structure, not just palette). All
  // widths stay inside the geometry content box (box-sizing:border-box
  // globally); thermal rules use #000 only via ink.
  const designCss = (() => {
    const rules = [];
    if (design === 'fbr-framed') rules.push(
      `main{border:3px double ${ink};padding:14px;}`,
      `.tpl-items th,.tpl-items td{border:1px solid ${ink};}`,
      `.tpl-meta{border:1.5px solid ${ink};padding:6px 8px;}`,
      `.tpl-totals{border:2px solid ${ink};padding:4px 8px;margin-top:8px;}`);
    if (design === 'modern-colour') rules.push(
      `[data-tpl-header]{border-radius:6px;}`,
      `.tpl-totals{border:2px solid ${ink};border-radius:6px;padding:4px 8px;margin-top:8px;}`,
      `.tpl-grand-total{color:${ink};font-size:1.15em;}`,
      `.tpl-meta{background:#fff;border:1.5px solid ${ink};border-radius:6px;padding:6px 8px;}`);
    if (design === 'pharmacy-a4' || design === 'pharmacy-pro') rules.push(
      `.tpl-meta{border:1.5px solid ${ink};padding:6px 8px;}`,
      `.tpl-customer{border-left:4px solid ${ink};padding-left:8px;}`,
      `.tpl-totals{border-top:3px solid ${ink};margin-top:8px;}`);
    if (design === 'spreadsheet-dense') rules.push(
      `.tpl-items th,.tpl-items td{border:1px solid ${ink};padding:2px 3px;}`,
      `.tpl-meta{border:1px solid ${ink};padding:4px 6px;}`,
      `.tpl-totals table{border:1px solid ${ink};}`,
      `[data-tpl-header]{border-bottom:2px solid ${ink};}`);
    if (design === 'letterhead') rules.push(
      `[data-tpl-header]{border-bottom:4px solid ${ink};padding-bottom:10px;}`,
      `.tpl-store-name{letter-spacing:.5px;}`,
      `.tpl-totals{border-top:2px solid ${ink};margin-top:8px;}`);
    if (design === 'classic-ledger') rules.push(
      `body{font-family:Georgia,'Times New Roman',serif;}`,
      `.tpl-items td{border-bottom:1px dotted ${ink};}`,
      `.tpl-grand-total td{border-top:3px double ${ink}!important;}`,
      `[data-tpl-header]{border-bottom:3px double ${ink};}`);
    if (design === 'classic') rules.push(
      `[data-tpl-header]{border-bottom:4px double #000;}`,
      `.tpl-totals{border:2px solid #000;padding:2px 6px;margin-top:6px;}`);
    if (design === 'compact') rules.push(
      `.tpl-items th,.tpl-items td{padding:2px;}`,
      `.tpl-meta{font-size:10px;}`);
    if (design === 'advanced') rules.push(
      `main{border:2px solid #000;padding:${paper === 'thermal' ? '6px' : '12px'};}`,
      `.tpl-meta{border:1.5px solid #000;padding:5px 7px;}`,
      `.tpl-totals{border:2px solid #000;padding:2px 6px;margin-top:6px;}`);
    if (design === 'professional-pharmacy') rules.push(
      `[data-tpl-header]{border-top:5px solid #000;border-bottom:2px solid #000;padding-top:8px;}`,
      `.tpl-meta{border:1.5px solid #000;padding:5px 7px;}`,
      `.tpl-totals{border-top:3px solid #000;margin-top:6px;}`);
    if (design === 'bold-counter') rules.push(
      `.tpl-grand-total{font-size:1.3em;}`,
      `.tpl-items td{padding:5px 2px;}`,
      `.tpl-totals{border:3px solid #000;padding:2px 6px;margin-top:6px;}`);
    if (design === 'barcode') rules.push(
      `.tpl-meta{font-family:ui-monospace,monospace;}`,
      `.tpl-totals{border-top:2px dashed #000;margin-top:6px;}`);
    if (design === 'minimal-eco') rules.push(
      `.tpl-items td{border-bottom:1px dashed #000;}`,
      `.tpl-meta{border-top:1px dashed #000;}`);
    return rules.join('');
  })();
  // A4 watermark (outline text, no opacity — dim-fix rule) + banner
  // already sits above totals; thermal gets the banner only.
  const watermarkHtml = payStatus && paper === 'a4'
    ? `<div aria-hidden="true" style="position:absolute;inset:0;overflow:hidden;pointer-events:none;"><div data-payment-watermark="${payStatus.code}" style="position:absolute;top:42%;left:50%;transform:translate(-50%,-50%) rotate(-24deg);font-size:44px;font-weight:900;letter-spacing:4px;white-space:nowrap;color:transparent;opacity:0.35;-webkit-text-stroke:1px ${ink};">${payStatus.label}</div></div>` : '';
  const feedLinesHtml = tpl.feedLines > 0
    ? Array.from({ length: tpl.feedLines }, () =>
      '<div data-feed-line="1" style="height:14px;">&nbsp;</div>').join('') : '';

  const calMeta = esc(printMetaContent(cal, {
    template,
    ...(custom ? { customTemplate: { id: custom.id, name: custom.name, base: custom.base } } : {}),
  }));

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="karobar-print-config" content="${calMeta}"><meta name="karobar-template" content="${esc(template)}"><meta name="karobar-paper" content="${esc(paper)}"><title>${docTitle}</title>
<style>${pageStyle}
h1{font-size:19px;margin:0}.muted{color:#000;font-size:13px;font-weight:700}
table{width:100%;border-collapse:collapse;margin-top:8px;table-layout:fixed}th,td{overflow-wrap:anywhere}th,td{border-bottom:1px solid #000;padding:${paper === 'thermal' ? '4px 2px' : '6px 4px'};font-size:${tableFont};text-align:left}
th{background:${ink};color:#fff;white-space:nowrap}
${designCss}
@media print{.noprint{display:none}}</style></head><body>
${bannerHtml}
<main data-print-template="${esc(design)}" data-paper="${esc(paper)}" style="position:relative;">
${watermarkHtml}
${sectionsHtml}
${(!L || (elShow('softwareCredit') && !sectionList.some((s) => s.id === 'footer')))
    ? `<div data-software-footer="1" style="text-align:center;margin-top:6px;padding-top:4px;border-top:1px solid #000;font-size:${paper === 'thermal' ? '8px' : '9px'};font-weight:700;overflow-wrap:anywhere;">${esc(SOFTWARE_FOOTER)}</div>` : ''}
${fbrHtml}
${feedLinesHtml}
</main>
<p class="noprint"><button onclick="window.print()">Print</button></p>
${OVERFLOW_CHECK_SCRIPT}</body></html>`;
}

// Renders one sample dosage sticker. Mirrors .NET RenderStickerPreview:
// sample invoice SI-00042, patient Ahmed Khan, doctor Dr. Tariq Mahmood,
// first sale item (Augmentin 625mg) with its dosage instruction.
function renderStickerHtml({ setting, template, q }) {
  const scaleMult = q.font_scale === 'compact' ? 0.9 : q.font_scale === 'large' ? 1.15 : 1;
  const wMm = qInt(q.width_mm, 72, 25, 150);
  const hMm = qInt(q.height_mm, 35, 15, 120);
  const showShop = qBool(q.show_shop_name, true);
  const showMeta = qBool(q.show_invoice_meta, true);
  const showPatient = qBool(q.show_patient, true);
  const showQty = qBool(q.show_quantity, true);
  const showBatch = qBool(q.show_batch, true);
  const showExpiry = qBool(q.show_expiry, true);
  const showDoctor = qBool(q.show_doctor, true);
  const footerNote = q.footer_note !== undefined && String(q.footer_note).trim() !== ''
    ? String(q.footer_note) : (setting.note || '');

  const storeName = setting.store_name || 'Karobar Pharmacy';
  template = String(template || 'standard').toLowerCase();
  const isMinimal = template === 'minimal';
  const isBold = template === 'bold';
  const isUrdu = template === 'urdu_focus';
  const fs = (pt) => Math.max(7, Math.round(pt * scaleMult * 1.333));

  const head = isBold
    ? `<div class="print-band" style="background:#000;color:#fff;margin:-8px -8px 6px;padding:6px 8px;text-align:center;"><div style="font-size:${fs(13)}px;font-weight:900;">${esc(storeName)}</div></div>`
    : (showShop ? `<div style="text-align:center;font-size:${fs(12)}px;font-weight:900;border-bottom:${isMinimal ? '1px' : '2px'} solid #000;padding-bottom:4px;margin-bottom:6px;">${esc(storeName)}</div>` : '');

  const dosageEn = '1 + 0 + 1 (After Meal)';
  const dosageUr = '1 + 0 + 1 • کھانے کے بعد';
  const dosageBlock = isUrdu
    ? `<div dir="rtl" style="text-align:right;font-size:${fs(15)}px;font-weight:700;line-height:1.9;">${esc(dosageUr)}</div>
       <div style="text-align:center;font-size:${fs(10)}px;font-weight:700;">${esc(dosageEn)}</div>`
    : `<div style="text-align:center;font-size:${fs(13)}px;font-weight:800;">${esc(dosageEn)}</div>
       <div dir="rtl" style="text-align:center;font-size:${fs(11)}px;line-height:1.8;">${esc(dosageUr)}</div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Dosage Sticker (${esc(template)}) — SAMPLE</title>
<style>*{-webkit-print-color-adjust:exact;print-color-adjust:exact;}body{font-family:system-ui,sans-serif;margin:0;padding:12px;color:#000;font-weight:600;background:#f3f4f6;}b,strong{font-weight:800;}.print-band,.print-band *{color:#fff;}
.sticker{width:${wMm}mm;min-height:${hMm}mm;margin:0 auto;background:#fff;padding:8px;${isMinimal ? 'border:1px solid #000;' : 'border:2px solid #000;border-radius:4px;'}}
@media print{body{background:#fff}.noprint{display:none}.sticker{box-shadow:none}}</style></head><body>
${sampleBanner().replace('<span class="sample-template-name"></span>', esc(`sticker ${template}`))}
<div class="sticker">
${head}
<div style="text-align:center;font-size:${fs(12)}px;font-weight:800;">Augmentin 625mg Tablets</div>
${dosageBlock}
${showPatient ? `<div style="font-size:${fs(10)}px;margin-top:4px;">Patient: <b>Ahmed Khan</b></div>` : ''}
${showDoctor ? `<div style="font-size:${fs(10)}px;">Doctor: <b>Dr. Tariq Mahmood</b></div>` : ''}
${showQty ? `<div style="font-size:${fs(10)}px;">Qty: <b>2</b> &nbsp;|&nbsp; Pack: 6 tablets</div>` : ''}
${showBatch ? `<div style="font-size:${fs(10)}px;">Batch: <b>AUG26B</b></div>` : ''}
${showExpiry ? `<div style="font-size:${fs(10)}px;">Expiry: <b>08/2027</b></div>` : ''}
${showMeta ? `<div style="font-size:${fs(9)}px;font-weight:700;margin-top:4px;">Invoice SI-00042 &bull; ${esc(todayStr())}</div>` : ''}
${footerNote ? `<div style="font-size:${fs(9)}px;font-weight:700;text-align:center;margin-top:4px;">${esc(footerNote)}</div>` : ''}
</div>
<p class="noprint" style="text-align:center;"><button onclick="window.print()">Print</button></p>
</body></html>`;
}

// ---- Routes (paths mirror .NET exactly) ----

// Preview template selection: path param, or ?template= override (the
// print popup passes the selected id, built-in or custom:<slug>).
// ?template_def=<JSON def> previews an UNSAVED custom template exactly
// as it will print once saved (editor live preview). Returns null when
// the template does not exist (route 404s, preview convention).
async function previewContext(req, pathTemplate, paper = 'thermal') {
  const setting = await loadSetting();
  if (req.query.note !== undefined) setting.note = String(req.query.note);
  let template = norm(req.query.template || pathTemplate);
  if (req.query.template_def !== undefined) {
    let raw;
    try { raw = JSON.parse(String(req.query.template_def)); }
    catch (_) {
      const e = new Error('template_def must be valid JSON'); e.status = 422; throw e;
    }
    const def = normalizeTemplateDef(raw, {
      existing: parseCustomTemplates(setting.print_custom_templates_json),
      keepId: raw && raw.id ? raw.id : null,
    });
    const list = parseCustomTemplates(setting.print_custom_templates_json)
      .filter((t) => t.id !== def.id);
    list.push(def);
    setting.print_custom_templates_json = JSON.stringify(list);
    template = def.id;
  }
  const valid = templatesForPaper(paper).includes(template) || !!findCustomTemplate(setting, template);
  return valid ? { setting, template } : null;
}


// GET /print/thermal-preview/:template
router.get('/thermal-preview/:template', previewGuard, async (req, res, next) => {
  try {
    const ctx = await previewContext(req, req.params.template, 'thermal');
    if (!ctx) return res.status(404).send('Template not found');
    const doc = sampleDocument(req.query.doc_type);
    res.type('html').send(renderInvoiceHtml({ doc, setting: ctx.setting, template: ctx.template, paper: 'thermal', overrides: overridesFromQuery(req.query) }));
  } catch (e) { if (e.status === 422 || e instanceof PrintTemplateValidationError) return res.status(422).type('text').send(e.message); next(e); }
});

// GET /print/a4-preview/:template
router.get('/a4-preview/:template', previewGuard, async (req, res, next) => {
  try {
    const ctx = await previewContext(req, req.params.template, 'a4');
    if (!ctx) return res.status(404).send('Template not found');
    const doc = sampleDocument(req.query.doc_type);
    res.type('html').send(renderInvoiceHtml({ doc, setting: ctx.setting, template: ctx.template, paper: 'a4', overrides: overridesFromQuery(req.query) }));
  } catch (e) { if (e.status === 422 || e instanceof PrintTemplateValidationError) return res.status(422).type('text').send(e.message); next(e); }
});

// GET /print/sticker-preview/:template?  (default: classic)
router.get('/sticker-preview/:template?', previewGuard, async (req, res, next) => {
  try {
    const template = norm(req.params.template || 'classic');
    if (!STICKER_TEMPLATES.includes(template)) return res.status(404).send('Template not found');
    const setting = await loadSetting();
    res.type('html').send(renderStickerHtml({ setting, template, q: req.query }));
  } catch (e) { next(e); }
});

// GET /print/share-preview/:size/:template
router.get('/share-preview/:size/:template', previewGuard, async (req, res, next) => {
  try {
    const size = norm(req.params.size);
    if (!SHARE_SIZES.includes(size)) return res.status(404).send('Preview template not found');
    const ctx = await previewContext(req, req.params.template, size);
    if (!ctx) return res.status(404).send('Preview template not found');
    const { setting, template } = ctx;
    if (req.query.show_logo !== undefined) setting.share_show_logo = qBool(req.query.show_logo, true);
    const doc = sampleDocument(req.query.doc_type);
    // .NET share preview of a sale invoice uses INV-00104 / Muhammad Usman.
    if (!req.query.doc_type || norm(req.query.doc_type) === 'sale_invoice' || norm(req.query.doc_type) === 'sale' || norm(req.query.doc_type) === 'sale-invoice') {
      doc.docNo = 'INV-00104';
      doc.partyName = 'Muhammad Usman';
    }
    res.type('html').send(renderInvoiceHtml({ doc, setting, template, paper: size, colorMode: true, overrides: overridesFromQuery(req.query) }));
  } catch (e) { if (e.status === 422 || e instanceof PrintTemplateValidationError) return res.status(422).type('text').send(e.message); next(e); }
});

// GET /print/ruler-slip — calibration ruler: mm ticks across the full
// physical paper width with the current content box marked. Print it,
// measure where ink actually lands, set printable width + offset from
// the measurement. Accepts the same unsaved-value overrides.
router.get('/ruler-slip', previewGuard, async (req, res, next) => {
  try {
    const setting = await loadSetting();
    const template = norm(req.query.template || setting.thermal_template || 'standard');
    const { geometry: cal } = resolvePrintRequest(setting, {
      paper: 'thermal', template, overrides: overridesFromQuery(req.query),
    });
    const ticks = [];
    for (let mm = 0; mm <= cal.paperWidthMm; mm += 2) {
      const major = mm % 10 === 0;
      ticks.push(`<div style="position:absolute;left:${mm}mm;top:0;width:0;border-left:1px solid #000;height:${major ? 8 : 4}mm;">${major ? `<span style="position:absolute;top:8mm;left:-3mm;width:6mm;text-align:center;font-size:7px;">${mm}</span>` : ''}</div>`);
    }
    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="karobar-print-config" content="${esc(printMetaContent(cal, { document: 'ruler-slip' }))}"><meta name="karobar-template" content="${esc(template)}"><title>Printer ruler slip</title>
<style>${cal.pageCss}*{box-sizing:border-box;}*{-webkit-print-color-adjust:exact;print-color-adjust:exact;}body{font-family:system-ui,sans-serif;margin:0;width:${cal.paperWidthMm}mm;color:#000;font-weight:600;font-size:11px;}
@media print{.noprint{display:none}}</style></head><body>
<div style="margin-left:${cal.leftOffsetMm}mm;width:${cal.contentWidthMm}mm;border:2px solid #000;padding:4px;text-align:center;font-weight:800;">CONTENT ${cal.contentWidthMm}mm on ${cal.paperWidthMm}mm paper<br><small>offset ${cal.leftOffsetMm}mm &bull; template ${esc(template)} &bull; ${esc(setting.store_name || 'Karobar App')}</small></div>
<div style="position:relative;height:14mm;margin-top:4mm;">${ticks.join('')}</div>
<p style="margin:2mm;">Measure the printed ruler: the last visible tick = printable width. If the content box right edge is cut, reduce Printable Width; if shifted, adjust Left Offset. Numbers are mm from the paper left edge.</p>
<p class="noprint"><button onclick="window.print()">Print ruler slip</button></p>
${OVERFLOW_CHECK_SCRIPT}</body></html>`;
    res.type('html').send(html);
  } catch (e) {
    if (e && e.code === 'PRINT_RESOLUTION') return res.status(422).type('text').send(e.message);
    next(e);
  }
});

// GET /print/preview-url?path=/print/thermal-preview/standard&... —
// authenticated mint for the signed preview URLs the Settings iframes
// load (they cannot send a Bearer header). Only preview paths mint.
router.get('/preview-url', authMiddleware, (req, res) => {
  const raw = String(req.query.path || '');
  let u;
  try { u = new URL(raw, 'http://localhost'); } catch (_) { return res.status(422).json({ message: 'Invalid preview path' }); }
  if (!/^\/print\/(thermal-preview|a4-preview|sticker-preview|share-preview|ruler-slip)(\/|$)/.test(u.pathname)) {
    return res.status(422).json({ message: 'Invalid preview path' });
  }
  const query = {};
  for (const [k, v] of u.searchParams) if (k !== 'exp' && k !== 'sig') query[k] = v;
  const qs = new URLSearchParams(query).toString();
  const target = u.pathname + (qs ? `?${qs}` : '');
  // Scope path is router-relative (req.path inside this router).
  const scope = previewScope(u.pathname.replace(/^\/print/, ''), query);
  res.json({ url: signedUrl(target, scope) });
});

router.renderInvoiceHtml = renderInvoiceHtml;
router.amountInWords = amountInWords;
router.paymentStatusForDoc = paymentStatusForDoc;
router.fbrQrSvg = fbrQrSvg;
router.sampleDocument = sampleDocument;
router.previousBalanceInfo = previousBalanceInfo;
module.exports = router;
