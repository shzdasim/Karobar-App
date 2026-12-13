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
// NOT ported: the Win32 raw-printer service, direct thermal printing, the
// FBR fiscal footer, and the template designer/editor.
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

const INVOICE_TEMPLATES = ['standard', 'minimal', 'detailed', 'compact', 'bold', 'barcode'];
const STICKER_TEMPLATES = ['classic', 'minimal', 'bold', 'urdu_focus'];
const SHARE_SIZES = ['a4', 'thermal'];

// Accent colours mirror SHARED_PDF_DESIGNS in
// resources/js/components/settings/DocumentSharingSetting.jsx.
const SHARE_ACCENTS = {
  standard: '#0f172a',
  minimal: '#475569',
  detailed: '#1e40af',
  compact: '#334155',
  bold: '#047857',
  barcode: '#27272a',
};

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
    gross: 1990, itemDiscount: 164, billDiscount: 91.30, tax: 0, total: 1734.70,
    received: 1200, paidLabel: 'Received', balanceLabel: 'Remaining (this bill)',
    totalDueLabel: 'Customer total due', totalDue: 2484.70,
    remarks: 'Please keep refrigerated (2°C – 8°C).', closing: '',
    staffLabel: 'Cashier', staffName: 'Admin User',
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
  return `<div style="background:#fef3c7;border:1px solid #f59e0b;color:#92400e;font-size:11px;font-weight:700;text-align:center;padding:6px 8px;margin-bottom:10px;border-radius:4px;">SAMPLE PREVIEW &mdash; This is a sample document, not a real invoice. Template: <span class="sample-template-name"></span></div>`;
}

// Renders one sample invoice document. `paper` is 'thermal' | 'a4';
// `colorMode` is the share-preview look (grey page, white card, accent
// header) mirroring .NET's colorMode share rendering.
function renderInvoiceHtml({ doc, setting, template, paper, colorMode = false, isSample = true, overrides }) {
  const sym = setting.currency_symbol || 'Rs.';
  const money = (n) => `${sym} ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  template = String(template || 'standard').toLowerCase();
  const isMinimal = template === 'minimal';
  const isDetailed = template === 'detailed';
  const isCompact = template === 'compact';
  const isBold = template === 'bold';
  const isBarcode = template === 'barcode';
  const accent = colorMode ? (SHARE_ACCENTS[template] || '#0f172a') : '#111827';
  const remaining = Math.max(Number(doc.total || 0) - Number(doc.received || 0), 0);

  // Single resolution service: invalid template/paper throws loud
  // (422 at routes), never silently falls back to standard.
  const resolved = resolvePrintRequest(setting, { paper, template, overrides });
  paper = resolved.paper; template = resolved.template;
  const cal = resolved.geometry;
  const width = cal.widthCss;
  const scaleMult = cal.fontScale / 100;
  const basePx = (paper === 'thermal' ? (isCompact ? 9.5 : 10) : (isCompact ? 12 : 13)) * scaleMult;
  const baseFont = `${basePx.toFixed(1)}px`;
  const titleFont = `${((isBold ? 16 : (isCompact ? 13 : 15)) * scaleMult).toFixed(1)}px`;

  const storeName = setting.store_name || 'Karobar App';
  const logoHtml = cal.showLogo && setting.logo_path
    ? `<div style="margin-bottom:4px;"><img src="${esc(signedStorageUrl(String(setting.logo_path).replace(/^\/+/, '')) || '')}" alt="" style="max-height:${paper === 'thermal' ? '36px' : '54px'};max-width:100%;object-fit:contain;" /></div>`
    : '';
  const headerInner = `
    ${logoHtml}
    <div style="font-size:${titleFont};font-weight:900;line-height:1.2;">${esc(storeName)}</div>
    ${!isMinimal && setting.address ? `<div style="font-size:9.5px;margin-top:2px;${isBold || isDetailed ? '' : 'color:#222;'}">${esc(setting.address)}</div>` : ''}
    ${setting.phone_number ? `<div style="font-size:9.5px;${isBold || isDetailed ? '' : 'color:#222;'}">Ph: ${esc(setting.phone_number)}</div>` : ''}
    ${!isMinimal && !isCompact && setting.license_number ? `<div style="font-size:8px;">Lic: ${esc(setting.license_number)}</div>` : ''}
    <div style="margin-top:6px;display:inline-block;background:${isBold || isDetailed ? accent : '#111'};color:#fff;padding:2px 10px;border-radius:3px;font-size:9px;font-weight:800;letter-spacing:.5px;">${esc(doc.title)} &bull; #${esc(doc.docNo)}</div>
    ${isBarcode ? `<div style="margin-top:6px;">${pseudoBarcodeSvg(doc.docNo, paper === 'thermal' ? 170 : 220, 28)}<div style="font-size:9px;letter-spacing:2px;">${esc(doc.docNo)}</div></div>` : ''}`;

  const header = (isBold || isDetailed)
    ? `<div style="background:${accent};color:#fff;margin:${paper === 'thermal' ? '0 0 10px' : '-12px -12px 10px'};padding:12px 10px;text-align:center;border-bottom:3px solid ${accent};">${headerInner}</div>`
    : `<div style="text-align:center;padding-bottom:8px;border-bottom:${isMinimal ? '1px' : '2px'} solid ${accent};margin-bottom:10px;">${headerInner}</div>`;

  // 58mm paper (48mm printable): Qty/Price/Amount columns squeeze the
  // item name to a few characters. Stack instead — name full width,
  // qty x price underneath, amount right-aligned, never clipped.
  // Thermal table parity with native: ALWAYS 4 columns
  // (Item/Qty/Price/Amount). Detailed/barcode are palette/density,
  // code/barcode/rate detail nests under the item name — extra columns
  // were the widest layout and clipped first. A4 keeps #/Code/Barcode.
  const isThermalPaper = paper === 'thermal';
  const narrowThermal = isThermalPaper && cal.contentWidthMm <= 52;
  const itemRows = doc.items.map((it, i) => {
    const detail = [];
    if (isDetailed && it.code) detail.push(`Code: ${esc(it.code)}`);
    if (isBarcode && (it.barcode || it.code)) detail.push(esc(it.barcode || it.code));
    if (it.batch) detail.push(`Batch: ${esc(it.batch)}`);
    if (it.expiry) detail.push(`Exp: ${esc(it.expiry)}`);
    if (isDetailed && it.dosage) detail.push(esc(it.dosage));
    const sub = detail.length ? `<br><small style="color:#555;overflow-wrap:anywhere;">${detail.join(' | ')}</small>` : '';
    const nameCell = `<td style="overflow-wrap:anywhere;word-break:break-word;">${esc(it.name)}${it.bonus ? ` <small>(+${it.bonus} bonus)</small>` : ''}${sub}</td>`;
    if (narrowThermal) {
      // 58mm: stack every template — name full width, qty x price
      // underneath, amount right, never squeezed or clipped.
      return `<tr>${nameCell.slice(0, -5)}<br><small style="color:#333;">${it.qty} x ${money(it.price)}</small></td>
      <td style="text-align:right;white-space:nowrap;vertical-align:top;">${money(it.sub)}</td></tr>`;
    }
    if (isThermalPaper) {
      return `<tr>${nameCell}
      <td style="text-align:right;white-space:nowrap;">${it.qty}</td><td style="text-align:right;white-space:nowrap;">${money(it.price)}</td>
      <td style="text-align:right;white-space:nowrap;">${money(it.sub)}</td></tr>`;
    }
    const barcodeCell = isBarcode
      ? `<td style="text-align:right;font-family:monospace;font-size:10px;overflow-wrap:anywhere;">${esc(it.barcode || it.code || '')}</td>` : '';
    const codeCell = isDetailed ? `<td style="font-size:11px;overflow-wrap:anywhere;">${esc(it.code || '')}</td>` : '';
    return `<tr>
      <td>${i + 1}</td>${nameCell}${codeCell}
      <td style="text-align:right;white-space:nowrap;">${it.qty}</td><td style="text-align:right;white-space:nowrap;">${money(it.price)}</td>
      <td style="text-align:right;white-space:nowrap;">${money(it.sub)}</td>${barcodeCell}</tr>`;
  }).join('');

  const metaGrid = Array.isArray(doc.metaRows) && doc.metaRows.length ? `
    <div style="display:grid;grid-template-columns:${paper === 'thermal' ? '1fr' : '1fr 1fr'};gap:2px 10px;margin-top:4px;padding-top:4px;border-top:1px dotted #ccc;font-size:${paper === 'thermal' ? '10px' : '11px'};">
      ${doc.metaRows.filter(([, v]) => v !== '' && v != null).map(([k, v]) => `<div><span style="color:#333;">${esc(k)}:</span> <b>${esc(v)}</b></div>`).join('')}
    </div>` : `
    <div style="display:grid;grid-template-columns:${paper === 'thermal' ? '1fr' : '1fr 1fr'};gap:2px 10px;margin-top:4px;padding-top:4px;border-top:1px dotted #ccc;font-size:${paper === 'thermal' ? '10px' : '11px'};">
      <div><span style="color:#555;">Date:</span> <b>${esc(doc.date)}</b></div>
      <div><span style="color:#555;">${esc(doc.modeLabel || 'Mode')}:</span> <b>${esc(doc.modeValue)}</b></div>
      ${doc.refLabel ? `<div><span style="color:#555;">${esc(doc.refLabel)}:</span> <b>${esc(doc.refValue)}</b></div>` : ''}
      ${doc.ref2Label ? `<div><span style="color:#555;">${esc(doc.ref2Label)}:</span> <b>${esc(doc.ref2Value)}</b></div>` : ''}
      ${doc.doctorName ? `<div><span style="color:#555;">Doctor:</span> <b>${esc(doc.doctorName)}</b></div>` : ''}
      ${doc.patientName ? `<div><span style="color:#555;">Patient:</span> <b>${esc(doc.patientName)}</b></div>` : ''}
    </div>`;

  const totalsRows = Array.isArray(doc.totalsRows) && doc.totalsRows.length
    ? doc.totalsRows.map(([k, v, bold]) => [bold ? `<b>${esc(k)}</b>` : esc(k), bold ? `<b>${esc(v)}</b>` : esc(v)])
    : [
    ['Gross', money(doc.gross)],
    ['Item discount', `-${money(doc.itemDiscount)}`],
    ['Bill discount', `-${money(doc.billDiscount)}`],
    ['Tax', money(doc.tax)],
    [`<b>Total</b>`, `<b>${money(doc.total)}</b>`],
  ];
  if (doc.showPay !== false) {
    totalsRows.push([doc.paidLabel || 'Received', money(doc.received)]);
    totalsRows.push([doc.balanceLabel || 'Remaining', money(remaining)]);
    if (doc.totalDueLabel && doc.totalDue) totalsRows.push([doc.totalDueLabel, money(doc.totalDue)]);
  }
  const totals = `<table style="margin-left:auto;width:${paper === 'thermal' ? '100%' : '260px'};"><tbody>${totalsRows.map(([k, v]) => `<tr><td style="border:none;padding:3px 4px;">${k}</td><td style="border:none;padding:3px 4px;text-align:right;white-space:nowrap;">${v}</td></tr>`).join('')}</tbody></table>`;

  const footerNote = doc.remarks && !isMinimal && !isCompact
    ? `<p style="color:#555;font-size:11px;">Remarks: ${esc(doc.remarks)}</p>` : '';
  const closing = doc.closing ? `<p style="text-align:center;font-size:11px;color:#444;">${esc(doc.closing)}</p>` : '';
  const footerSettingNote = setting.note ? `<p style="text-align:center;font-size:11px;color:#555;">${esc(setting.note)}</p>` : '';
  const staff = `<p style="color:#555;font-size:11px;">${esc(doc.staffLabel || 'Cashier')}: ${esc(doc.staffName || '')}</p>`;

  const pageRule = cal.pageCss;
  // Body = content box positioned by leftOffsetMm from the paper edge;
  // @page is physical paper margin 0 (Electron pageSize agrees).
  const bodyMargin = colorMode ? '0 auto' : `0 0 0 ${cal.leftOffsetMm}mm`;
  const bodyPadding = colorMode ? '14px'
    : `${cal.marginTopMm}mm 2px ${cal.marginBottomMm}mm 2px`;
  const pageStyle = colorMode
    ? `${pageRule}*{box-sizing:border-box;}html{background:#f1f5f9;padding:14px 0;}body{margin:${bodyMargin};width:${width};max-width:100%;padding:${bodyPadding};background:#fff;box-shadow:0 6px 20px rgba(15,23,42,.12);border-radius:4px;color:#0f172a;font-family:system-ui,sans-serif;font-size:${baseFont};line-height:1.4;}${cal.contrastCss}`
    : `${pageRule}*{box-sizing:border-box;}body{font-family:system-ui,sans-serif;margin:${bodyMargin};width:${width};max-width:100%;padding:${bodyPadding};color:#111;font-size:${baseFont};line-height:1.4;}${cal.contrastCss}`;

  const docTitle = isSample
    ? `${esc(doc.title)} ${esc(doc.docNo)} (${esc(template)} ${paper}${colorMode ? ' share' : ''})`
    : `${esc(doc.title)} ${esc(doc.docNo)}`;
  const bannerHtml = isSample
    ? sampleBanner().replace('<span class="sample-template-name"></span>', esc(`${template} ${paper}${colorMode ? ' share' : ''}`))
    : '';

  const calMeta = esc(printMetaContent(cal));

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="karobar-print-config" content="${calMeta}"><meta name="karobar-template" content="${esc(template)}"><meta name="karobar-paper" content="${esc(paper)}"><title>${docTitle}</title>
<style>${pageStyle}
h1{font-size:18px;margin:0}.muted{color:#555;font-size:12px}
table{width:100%;border-collapse:collapse;margin-top:8px;table-layout:fixed}th,td{overflow-wrap:anywhere}th,td{border-bottom:1px solid #ddd;padding:${paper === 'thermal' ? '4px 2px' : '6px 4px'};font-size:${paper === 'thermal' ? ((isCompact || isMinimal) ? '9px' : '10.5px') : '13px'};text-align:left}
th{background:${colorMode ? accent : '#f3f3f3'};${colorMode ? 'color:#fff;' : ''}}
@media print{.noprint{display:none}}</style></head><body>
${bannerHtml}
${header}
<div style="font-size:12px;"><b>${esc(doc.partyName)}</b> <span style="color:#555;">(${esc(doc.partyLabel)})</span></div>
${doc.partyPhone ? `<div style="color:#333;font-size:11px;">Ph: ${esc(doc.partyPhone)}</div>` : ''}
${!isMinimal && doc.partyAddress ? `<div style="color:#333;font-size:11px;">${esc(doc.partyAddress)}</div>` : ''}
${doc.statusText ? `<div style="margin-top:4px;"><span style="display:inline-block;background:#dcfce7;color:#166534;font-size:10px;font-weight:800;padding:2px 8px;border-radius:999px;">${esc(doc.statusText)}</span></div>` : ''}
${metaGrid}
<table>${narrowThermal
  ? '<colgroup><col style="width:72%"><col style="width:28%"></colgroup><thead><tr><th>Item</th><th style="text-align:right">Amount</th></tr></thead>'
  : isThermalPaper
    ? '<colgroup><col style="width:46%"><col style="width:12%"><col style="width:19%"><col style="width:23%"></colgroup><thead><tr><th>Item</th><th style="text-align:right">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Amount</th></tr></thead>'
    : `<thead><tr><th>#</th><th>Item</th>${isDetailed ? '<th>Code</th>' : ''}<th style="text-align:right">Qty</th><th style="text-align:right">Price</th><th style="text-align:right">Amount</th>${isBarcode ? '<th style="text-align:right">Barcode</th>' : ''}</tr></thead>`}<tbody>${itemRows}</tbody></table>
${totals}
${footerNote}${closing}${footerSettingNote}${staff}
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
    ? `<div style="background:#111;color:#fff;margin:-8px -8px 6px;padding:6px 8px;text-align:center;"><div style="font-size:${fs(13)}px;font-weight:900;">${esc(storeName)}</div></div>`
    : (showShop ? `<div style="text-align:center;font-size:${fs(12)}px;font-weight:900;border-bottom:${isMinimal ? '1px' : '2px'} solid #111;padding-bottom:4px;margin-bottom:6px;">${esc(storeName)}</div>` : '');

  const dosageEn = '1 + 0 + 1 (After Meal)';
  const dosageUr = '1 + 0 + 1 • کھانے کے بعد';
  const dosageBlock = isUrdu
    ? `<div dir="rtl" style="text-align:right;font-size:${fs(15)}px;font-weight:700;line-height:1.9;">${esc(dosageUr)}</div>
       <div style="text-align:center;font-size:${fs(10)}px;color:#444;">${esc(dosageEn)}</div>`
    : `<div style="text-align:center;font-size:${fs(13)}px;font-weight:800;">${esc(dosageEn)}</div>
       <div dir="rtl" style="text-align:center;font-size:${fs(11)}px;line-height:1.8;">${esc(dosageUr)}</div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Dosage Sticker (${esc(template)}) — SAMPLE</title>
<style>body{font-family:system-ui,sans-serif;margin:0;padding:12px;color:#111;background:#f3f4f6;}
.sticker{width:${wMm}mm;min-height:${hMm}mm;margin:0 auto;background:#fff;padding:8px;${isMinimal ? 'border:1px solid #ddd;' : 'border:2px solid #111;border-radius:4px;'}}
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
${showMeta ? `<div style="font-size:${fs(9)}px;color:#555;margin-top:4px;">Invoice SI-00042 &bull; ${esc(todayStr())}</div>` : ''}
${footerNote ? `<div style="font-size:${fs(9)}px;color:#555;text-align:center;margin-top:4px;">${esc(footerNote)}</div>` : ''}
</div>
<p class="noprint" style="text-align:center;"><button onclick="window.print()">Print</button></p>
</body></html>`;
}

// ---- Routes (paths mirror .NET exactly) ----

// GET /print/thermal-preview/:template
router.get('/thermal-preview/:template', previewGuard, async (req, res, next) => {
  try {
    const template = norm(req.params.template);
    if (!INVOICE_TEMPLATES.includes(template)) return res.status(404).send('Template not found');
    const setting = await loadSetting();
    if (req.query.note !== undefined) setting.note = String(req.query.note);
    const doc = sampleDocument(req.query.doc_type);
    res.type('html').send(renderInvoiceHtml({ doc, setting, template, paper: 'thermal', overrides: overridesFromQuery(req.query) }));
  } catch (e) { next(e); }
});

// GET /print/a4-preview/:template
router.get('/a4-preview/:template', previewGuard, async (req, res, next) => {
  try {
    const template = norm(req.params.template);
    if (!INVOICE_TEMPLATES.includes(template)) return res.status(404).send('Template not found');
    const setting = await loadSetting();
    if (req.query.note !== undefined) setting.note = String(req.query.note);
    const doc = sampleDocument(req.query.doc_type);
    res.type('html').send(renderInvoiceHtml({ doc, setting, template, paper: 'a4', overrides: overridesFromQuery(req.query) }));
  } catch (e) { next(e); }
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
    const template = norm(req.params.template);
    if (!SHARE_SIZES.includes(size) || !INVOICE_TEMPLATES.includes(template)) {
      return res.status(404).send('Preview template not found');
    }
    const setting = await loadSetting();
    if (req.query.note !== undefined) setting.note = String(req.query.note);
    if (req.query.show_logo !== undefined) setting.share_show_logo = qBool(req.query.show_logo, true);
    const doc = sampleDocument(req.query.doc_type);
    // .NET share preview of a sale invoice uses INV-00104 / Muhammad Usman.
    if (!req.query.doc_type || norm(req.query.doc_type) === 'sale_invoice' || norm(req.query.doc_type) === 'sale' || norm(req.query.doc_type) === 'sale-invoice') {
      doc.docNo = 'INV-00104';
      doc.partyName = 'Muhammad Usman';
    }
    res.type('html').send(renderInvoiceHtml({ doc, setting, template, paper: size, colorMode: true, overrides: overridesFromQuery(req.query) }));
  } catch (e) { next(e); }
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
<style>${cal.pageCss}*{box-sizing:border-box;}body{font-family:system-ui,sans-serif;margin:0;width:${cal.paperWidthMm}mm;color:#000;font-size:10px;}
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
module.exports = router;
