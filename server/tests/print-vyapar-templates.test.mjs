// Vyapar-inspired templates (2026-12-13): thermal + A4 built-in
// catalogue, legacy aliases, universal options (amount in words, you
// saved, bank/signature, previous balance, payment status, licence,
// payment QR, theme colour, copy label, feed lines, document title,
// Urdu header), business settings fields, resolution strictness.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  THERMAL_TEMPLATES, A4_TEMPLATES, LEGACY_TEMPLATES, BUILTIN_TEMPLATES,
  templatesForPaper, defaultOptions, normalizeTemplateDef,
} = require('../src/services/printTemplates.js');
const { resolvePrintRequest, PrintResolutionError } =
  require('../src/services/printResolution.js');
const previews = require('../src/routes/printPreviews.js');
const { renderInvoiceHtml, amountInWords, paymentStatusForDoc } = previews;

const doc = {
  kind: 'sale_invoice', title: 'SALE INVOICE', docNo: 'SI-055523',
  date: '2026-12-13', partyLabel: 'Customer', partyName: 'Muhammad Usman',
  partyPhone: '0321-7654321', partyAddress: 'Gulberg III, Lahore',
  modeLabel: 'Mode', modeValue: 'Credit', doctorName: 'Dr. Ahmed',
  patientName: 'Ali Ahmed',
  gross: 1990, itemDiscount: 164, billDiscount: 91.30, tax: 0,
  total: 1734.70, received: 1200, paidLabel: 'Received',
  balanceLabel: 'Remaining (this bill)',
  totalDueLabel: 'Customer total due', totalDue: 2484.70,
  remarks: 'Keep refrigerated', staffLabel: 'Cashier', staffName: 'Admin User',
  items: [{
    name: 'Augmentin 625mg Tablets', code: 'SKU-1042',
    barcode: '8961102401042', qty: 2, price: 480, sub: 864,
    batch: 'AUG26B', expiry: '08/2027', dosage: '1 + 0 + 1 after meal',
  }],
};
const setting = {
  store_name: 'City Pharmacy', address: 'Shop #3, Main Bazaar',
  phone_number: '0343-5062036', license_number: 'LIC-123',
  drug_licence_no: 'DL-05-12345', ntn_no: '1234567-8', strn_no: '32-77-1234-567-89',
  bank_details: 'Meezan Bank\nIBAN: PK36MEZN0001234567890123',
  payment_qr_text: 'JazzCash 0343-5062036 City Pharmacy',
  currency_symbol: 'Rs.', note: 'Shop note', printer_type: 'thermal',
};
const meta = (html) => JSON.parse(
  html.match(/karobar-print-config" content="([^"]+)"/)[1]
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
const customSetting = (options, base = 'standard') => ({
  ...setting,
  print_custom_templates_json: JSON.stringify([
    { id: 'custom:vyapar', name: 'Vyapar', base, options }]),
});
const renderCustom = (options, paper = 'thermal', base = 'standard', docOver = {}, setOver = {}) =>
  renderInvoiceHtml({
    doc: { ...doc, ...docOver },
    setting: { ...customSetting(options, base), ...setOver },
    template: 'custom:vyapar', paper, isSample: false,
  });

test('catalogue: thermal/A4/legacy ids, per-paper validity', () => {
  assert.deepEqual(THERMAL_TEMPLATES, ['classic', 'compact', 'advanced',
    'pharmacy-pro', 'professional-pharmacy', 'bold-counter', 'barcode', 'minimal-eco']);
  assert.deepEqual(A4_TEMPLATES, ['fbr-framed', 'modern-colour', 'pharmacy-a4',
    'spreadsheet-dense', 'letterhead', 'classic-ledger']);
  for (const legacy of LEGACY_TEMPLATES) {
    assert.ok(templatesForPaper('thermal').includes(legacy), legacy);
    assert.ok(templatesForPaper('a4').includes(legacy), legacy);
    assert.ok(BUILTIN_TEMPLATES.includes(legacy), legacy);
  }
  // New designs are paper-specific; wrong paper is a loud 422.
  assert.throws(() => resolvePrintRequest(setting, { paper: 'thermal', template: 'fbr-framed' }),
    (e) => e instanceof PrintResolutionError && e.status === 422);
  assert.throws(() => resolvePrintRequest(setting, { paper: 'a4', template: 'classic' }),
    PrintResolutionError);
  assert.throws(() => resolvePrintRequest(setting, { paper: 'thermal', template: 'nope' }),
    PrintResolutionError);
  for (const t of THERMAL_TEMPLATES) {
    assert.equal(resolvePrintRequest(setting, { paper: 'thermal', template: t }).template, t);
  }
  for (const t of A4_TEMPLATES) {
    assert.equal(resolvePrintRequest(setting, { paper: 'a4', template: t }).template, t);
  }
  // Stored legacy selections resolve on both papers.
  for (const paper of ['thermal', 'a4']) {
    for (const t of LEGACY_TEMPLATES) {
      assert.equal(resolvePrintRequest(setting, { paper, template: t }).template, t);
    }
  }
  // minimal-eco infers 58mm; explicit size wins.
  assert.equal(resolvePrintRequest(setting, { paper: 'thermal', template: 'minimal-eco' })
    .geometry.paperWidthMm, 58);
  assert.equal(resolvePrintRequest(
    { ...setting, print_paper_size_mm: 80 }, { paper: 'thermal', template: 'minimal-eco' })
    .geometry.paperWidthMm, 80);
});

test('options: strict schema for new options, defaults per design', () => {
  const def = normalizeTemplateDef({
    name: 'V', base: 'pharmacy-pro',
    options: {
      showAmountInWords: true, showYouSaved: true, showBankDetails: true,
      showSignature: true, showPreviousBalance: true, showPaymentStatus: true,
      showLicence: true, showPaymentQr: true, documentTitle: 'Tax Invoice',
      urduHeaderLine: 'شہر فارمیسی', themeColor: 'emerald',
      copyLabel: 'duplicate', feedLines: 3,
    },
  });
  assert.equal(def.options.feedLines, 3);
  assert.equal(def.options.themeColor, 'emerald');
  const bad = [
    [{ showAmountInWords: 'yes' }, 'options.showAmountInWords'],
    [{ themeColor: 'pink' }, 'options.themeColor'],
    [{ copyLabel: 'fourth' }, 'options.copyLabel'],
    [{ feedLines: 11 }, 'options.feedLines'],
    [{ feedLines: 1.5 }, 'options.feedLines'],
    [{ feedLines: '3' }, 'options.feedLines'],
    [{ documentTitle: 'x'.repeat(61) }, 'options.documentTitle'],
    [{ urduHeaderLine: 'x'.repeat(121) }, 'options.urduHeaderLine'],
    [{ documentTitle: 42 }, 'options.documentTitle'],
  ];
  for (const [options, field] of bad) {
    assert.throws(() => normalizeTemplateDef({ name: 'V', base: 'classic', options }),
      (e) => e.status === 422 && !!e.errors[field], field);
  }
  // Every built-in base validates with its own defaults.
  for (const base of BUILTIN_TEMPLATES) {
    assert.deepEqual(
      normalizeTemplateDef({ name: 'D', base, options: defaultOptions(base) }).options,
      defaultOptions(base), base);
  }
  // Legacy-alias defaults: every Vyapar feature off (current look
  // preserved). compact/barcode are current thermal ids, not aliases.
  for (const base of ['standard', 'minimal', 'detailed', 'bold']) {
    const o = defaultOptions(base);
    for (const k of ['showAmountInWords', 'showYouSaved', 'showBankDetails',
      'showSignature', 'showPreviousBalance', 'showPaymentStatus',
      'showLicence', 'showPaymentQr']) assert.equal(o[k], false, `${base}.${k}`);
    assert.equal(o.themeColor, 'black');
    assert.equal(o.copyLabel, 'none');
    assert.equal(o.feedLines, 0);
    assert.equal(o.documentTitle, '');
    assert.equal(o.urduHeaderLine, '');
  }
  // Template-defining defaults on new designs.
  assert.equal(defaultOptions('pharmacy-pro').showLicence, true);
  assert.equal(defaultOptions('modern-colour').showPaymentQr, true);
  assert.equal(defaultOptions('modern-colour').themeColor, 'emerald');
  assert.equal(defaultOptions('bold-counter').feedLines, 2);
  assert.equal(defaultOptions('minimal-eco').showAmountInWords, false);
});

test('amount in words: lakh/crore, paisa, zero, negative', () => {
  assert.equal(amountInWords(0), 'Zero Rupees Only');
  assert.equal(amountInWords(1), 'One Rupee Only');
  assert.equal(amountInWords(0.5), 'Fifty Paisa Only');
  assert.equal(amountInWords(123.45),
    'One Hundred Twenty Three Rupees and Forty Five Paisa Only');
  assert.equal(amountInWords(1000), 'One Thousand Rupees Only');
  assert.equal(amountInWords(123456),
    'One Lakh Twenty Three Thousand Four Hundred Fifty Six Rupees Only');
  assert.equal(amountInWords(100000), 'One Lakh Rupees Only');
  assert.equal(amountInWords(10000000), 'One Crore Rupees Only');
  assert.equal(amountInWords(12345678.9),
    'One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight Rupees and Ninety Paisa Only');
  assert.equal(amountInWords(-50), 'Minus Fifty Rupees Only');
  assert.equal(amountInWords('nope'), '');
});

test('renderer: every thermal template at 80mm and 58mm, geometry-safe', () => {
  for (const t of [...THERMAL_TEMPLATES, ...LEGACY_TEMPLATES]) {
    for (const size of [80, 58]) {
      const html = renderInvoiceHtml({
        doc, setting, template: t, paper: 'thermal', isSample: false,
        overrides: { print_paper_size_mm: size },
      });
      const m = meta(html);
      assert.equal(m.effective.paperWidthMm, size, `${t}/${size}`);
      assert.ok(m.effective.leftOffsetMm + m.effective.contentWidthMm <= size,
        `${t}/${size} fits paper`);
      assert.match(html, new RegExp(`data-print-template="${t}"`), t);
      assert.match(html, /karobarOverflowPx/, `${t} overflow check`);
      assert.match(html, /table-layout:fixed/, t);
      assert.match(html, /1,734\.70/, `${t} total`);
      // Thermal print is pure black: no theme/share colour, no gray.
      assert.doesNotMatch(html, /#(047857|1e3a8a|7f1d1d|0f766e|b45309)/i, `${t} theme leak`);
      assert.doesNotMatch(html, /color:#(333|444|555|666|777|888|999)\b/, `${t} gray`);
      assert.doesNotMatch(html, /opacity\s*:/, `${t} opacity`);
      if (size === 58) {
        assert.match(html, /<th style="text-align:right">Amount<\/th>/, `${t}/58 stacked`);
        assert.doesNotMatch(html, /<th style="text-align:right">Qty<\/th>/, `${t}/58 no qty col`);
      }
    }
  }
});

test('renderer: every A4 template, distinct layout markers', () => {
  const markers = {
    'fbr-framed': /border:3px double/,
    'modern-colour': /#047857/,
    'pharmacy-a4': /border-left:4px solid #0f766e/,
    'spreadsheet-dense': /\.tpl-items th,\.tpl-items td\{border:1px solid #000/,
    letterhead: /border-bottom:4px solid #1e3a8a/,
    'classic-ledger': /Georgia/,
  };
  for (const t of [...A4_TEMPLATES, ...LEGACY_TEMPLATES]) {
    const html = renderInvoiceHtml({ doc, setting, template: t, paper: 'a4', isSample: false });
    assert.match(html, new RegExp(`data-print-template="${t}"`), t);
    assert.match(html, /@page\{size:A4 portrait/, t);
    assert.match(html, /1,734\.70/, t);
    if (markers[t]) assert.match(html, markers[t], t);
  }
  // Distinct thermal structure markers.
  const thermalMarkers = {
    classic: /border-bottom:4px double #000/,
    advanced: /main\{border:2px solid #000/,
    'professional-pharmacy': /border-top:5px solid #000/,
    'bold-counter': /\.tpl-grand-total\{font-size:1\.3em/,
    barcode: /ui-monospace/,
    'minimal-eco': /border-bottom:1px dashed #000/,
  };
  for (const [t, re] of Object.entries(thermalMarkers)) {
    assert.match(renderInvoiceHtml({ doc, setting, template: t, paper: 'thermal', isSample: false }),
      re, t);
  }
});

test('payment status: paid / unpaid / partial / unknown never wrong', () => {
  assert.equal(paymentStatusForDoc({ ...doc, received: 1734.70 }).label, 'PAID');
  assert.equal(paymentStatusForDoc({ ...doc, received: 2000 }).label, 'PAID');
  assert.equal(paymentStatusForDoc({ ...doc, received: 0 }).label, 'UNPAID');
  assert.equal(paymentStatusForDoc(doc).label, 'PARTIALLY PAID');
  assert.equal(paymentStatusForDoc({ ...doc, total: undefined }), null);
  assert.equal(paymentStatusForDoc({ ...doc, received: undefined }), null);
  assert.equal(paymentStatusForDoc({ ...doc, showPay: false }), null);
  assert.equal(paymentStatusForDoc({ ...doc, statusText: 'REFUNDED' }), null);
  assert.equal(paymentStatusForDoc({ ...doc, kind: 'sale_return' }), null);
  const paid = renderCustom({ showPaymentStatus: true }, 'a4', 'standard', { received: 1734.70 });
  assert.match(paid, /data-payment-status="paid"/);
  assert.match(paid, /data-payment-watermark="paid"/);
  const unpaid = renderCustom({ showPaymentStatus: true }, 'thermal', 'standard', { received: 0 });
  assert.match(unpaid, /data-payment-status="unpaid"/);
  assert.match(unpaid, /UNPAID &bull; Rs\. 1,734\.70 due/);
  assert.doesNotMatch(unpaid, /data-payment-watermark/); // thermal: banner only
  const partial = renderCustom({ showPaymentStatus: true });
  assert.match(partial, /PARTIALLY PAID &bull; Rs\. 534\.70 due/);
  const unknown = renderCustom({ showPaymentStatus: true }, 'thermal', 'standard',
    { total: undefined, received: undefined, showPay: false });
  assert.doesNotMatch(unknown, /data-payment-status/);
  // Off by default on legacy, on for advanced.
  assert.doesNotMatch(renderInvoiceHtml({ doc, setting, template: 'standard', paper: 'thermal', isSample: false }),
    /data-payment-status/);
  assert.match(renderInvoiceHtml({ doc, setting, template: 'advanced', paper: 'thermal', isSample: false }),
    /data-payment-status="partial"/);
});

test('you saved: only when discount > 0', () => {
  const html = renderCustom({ showYouSaved: true });
  assert.match(html, /data-you-saved="1"/);
  assert.match(html, /You Saved Rs\. 255\.30/); // 164 + 91.30
  const none = renderCustom({ showYouSaved: true }, 'thermal', 'standard',
    { itemDiscount: 0, billDiscount: 0 });
  assert.doesNotMatch(none, /data-you-saved/);
  assert.doesNotMatch(renderCustom({ showYouSaved: false }), /data-you-saved/);
});

test('universal features: words, title, urdu, licence, bank, signature, copy, feed, QR, theme', () => {
  const html = renderCustom({
    showAmountInWords: true, showBankDetails: true, showSignature: true,
    showLicence: true, showPaymentQr: true, documentTitle: 'Tax Invoice',
    urduHeaderLine: 'شہر فارمیسی', copyLabel: 'duplicate', feedLines: 3,
    themeColor: 'maroon',
  });
  assert.match(html, /Amount in words:<\/b> One Thousand Seven Hundred Thirty Four Rupees and Seventy Paisa Only/);
  assert.match(html, /Tax Invoice &bull; #SI-055523/);
  assert.match(html, /<title>Tax Invoice SI-055523<\/title>/);
  assert.match(html, /dir="rtl" lang="ur" data-urdu-header="1"/);
  assert.match(html, /Drug Licence: DL-05-12345/);
  assert.match(html, /NTN: 1234567-8/);
  assert.match(html, /STRN: 32-77-1234-567-89/);
  assert.match(html, /data-bank-details="1"/);
  assert.match(html, /IBAN: PK36MEZN0001234567890123/);
  assert.match(html, /data-signature="1"/);
  assert.match(html, /Authorized signature/);
  assert.match(html, /data-copy-label="duplicate"/);
  assert.match(html, />DUPLICATE</);
  assert.equal((html.match(/data-feed-line="1"/g) || []).length, 3);
  assert.match(html, /data-payment-qr="1"/);
  assert.match(html, /Scan to pay/);
  // Theme colour ignored on thermal.
  assert.doesNotMatch(html, /#7f1d1d/i);
  // ...and applied on A4.
  const a4 = renderCustom({ themeColor: 'maroon' }, 'a4');
  assert.match(a4, /#7f1d1d/i);
  // QR only when payload set; bank only when set; licence only when set.
  const bare = renderCustom(
    { showPaymentQr: true, showBankDetails: true, showLicence: true },
    'thermal', 'standard', {},
    { payment_qr_text: '', bank_details: '', drug_licence_no: '', license_number: '', ntn_no: '', strn_no: '' });
  assert.doesNotMatch(bare, /data-payment-qr/);
  assert.doesNotMatch(bare, /data-bank-details/);
  assert.doesNotMatch(bare, /data-licence-line/);
  // Escaping: bank details / urdu / title cannot inject markup.
  const evil = renderCustom(
    { showBankDetails: true, documentTitle: '<script>x</script>' },
    'thermal', 'standard', {}, { bank_details: '<b>hack</b>' });
  assert.doesNotMatch(evil, /<b>hack<\/b>/);
  assert.doesNotMatch(evil, /<script>x<\/script>/);
});

test('previous balance: derived from totalDue, explicit, or omitted', () => {
  const html = renderCustom({ showPreviousBalance: true });
  // totalDue 2484.70 - remaining 534.70 = 1950 previous.
  assert.match(html, /Previous balance/);
  assert.match(html, /Rs\. 1,950\.00/);
  assert.match(html, /Customer total due/);
  assert.match(html, /Rs\. 2,484\.70/);
  const explicit = renderCustom({ showPreviousBalance: true }, 'thermal', 'standard',
    { totalDue: 0, totalDueLabel: '', previousBalance: 500 });
  assert.match(explicit, /Previous balance/);
  assert.match(explicit, /Rs\. 500\.00/);
  assert.match(explicit, /Outstanding balance/);
  assert.match(explicit, /Rs\. 1,034\.70/); // 500 + 534.70 remaining
  const unknown = renderCustom({ showPreviousBalance: true }, 'thermal', 'standard',
    { totalDue: 0, totalDueLabel: '' });
  assert.doesNotMatch(unknown, /Previous balance/);
  assert.doesNotMatch(renderCustom({ showPreviousBalance: false }), /Previous balance/);
});

test('business settings: migrations both dialects + settings allowlist', () => {
  const root = new URL('../../', import.meta.url).pathname;
  for (const f of ['server/migrations/2026-12-13-print-business-settings.sql',
    'server/migrations-sqlite/2026-12-13-print-business-settings.sql']) {
    const sql = fs.readFileSync(root + f, 'utf8');
    for (const col of ['drug_licence_no', 'ntn_no', 'strn_no', 'bank_details', 'payment_qr_text']) {
      assert.match(sql, new RegExp(`ADD COLUMN ${col}\\b`), `${f} ${col}`);
    }
  }
  const settingsSrc = fs.readFileSync(root + 'server/src/routes/settings.js', 'utf8');
  for (const col of ['drug_licence_no', 'ntn_no', 'strn_no', 'bank_details', 'payment_qr_text']) {
    assert.match(settingsSrc, new RegExp(`'${col}'`), col);
  }
  assert.match(settingsSrc, /templatesForPaper/);
});

test('custom base: new thermal/A4 bases render on either paper', () => {
  const thermalBaseOnA4 = renderCustom({}, 'a4', 'pharmacy-pro');
  assert.match(thermalBaseOnA4, /data-print-template="pharmacy-pro"/);
  assert.match(thermalBaseOnA4, /Drug Licence: DL-05-12345/);
  const a4BaseOnThermal = renderCustom({}, 'thermal', 'modern-colour');
  assert.match(a4BaseOnThermal, /data-print-template="modern-colour"/);
  assert.doesNotMatch(a4BaseOnThermal, /#047857/i); // theme still black on thermal
});
