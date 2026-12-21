// ALL print templates follow the zero-fields rule (Malik, 2026-12-14):
// every thermal (8) + A4 (6) + legacy aliases + custom-builder template
// on every base + share PDF/HTML, zero invoice and loaded invoice each.
// Zero/empty rows omitted; valued rows present; grand total always.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { renderInvoiceHtml } = require('../src/routes/printPreviews.js');
const { buildSharePdfBuffer, DESIGN_ACCENTS } = require('../src/services/pdfGenerator.js');
const { filterZeroTotalsRows } = require('../src/services/printTotals.js');

const setting = { store_name: 'City Pharmacy', currency_symbol: 'Rs.' };
const base = {
  kind: 'sale_invoice', title: 'SALE INVOICE', docNo: 'SI-1', date: '2026-12-14',
  partyLabel: 'Customer', partyName: 'Walk-in', modeLabel: 'Type', modeValue: 'cash / retail',
  paidLabel: 'Received', balanceLabel: 'Remaining (this bill)',
  items: [{ name: 'Panadol', qty: 1, price: 100, sub: 100 }],
};
// Unpaid plain sale: every optional field zero/empty, remaining valued.
const zero = {
  ...base, gross: 100, itemDiscount: 0, billDiscount: 0, billDiscountPct: 0,
  tax: 0, taxPct: 0, charges: 0, total: 100, received: 0,
  loyaltyPointsEarned: 0, loyaltyPointsRedeemed: 0, loyaltyPointsBalance: 0,
  insurancePayerName: '', insurancePatientAmount: 0, insuranceInsurerAmount: 0,
  totalDueLabel: 'Customer total due', totalDue: 100, fbr_invoice_number: '',
};
// Fully paid plain sale: remaining zero too.
const paidZero = { ...zero, received: 100 };
const loaded = {
  ...base, gross: 200, itemDiscount: 10, billDiscount: 9, billDiscountPct: 5,
  tax: 19, taxPct: 10, charges: 50, total: 250, received: 100,
  loyaltyPointsEarned: 2, loyaltyPointsRedeemed: 5, loyaltyRedeemAmount: 5,
  loyaltyPointsBalance: 40,
  insurancePayerName: 'Sehat Co', insuranceCopayPercent: 20,
  insurancePatientAmount: 50, insuranceInsurerAmount: 200,
  insuranceMemberNo: 'M-1', insurancePreAuthNo: '', insuranceClaimNo: 'C-9',
  totalDueLabel: 'Customer total due', totalDue: 400,
  fbr_invoice_number: '1234567DI202612140001',
};
const ABSENT_ZERO = [/Gross/, /Item discount/, /Bill discount/, />Tax/, /Charges/,
  />Received</, /Points earned/, /Points redeemed/, /Points balance/,
  /Patient co-pay/, /Insurer share/, /Previous balance/, /Customer total due/,
  /FBR Invoice Number/, /You Saved/, /\(0%\)/, /Member No/, /Claim No/];
const PRESENT_LOADED = ['Gross', 'Item discount', 'Bill discount', 'Tax (10%)',
  'Charges', 'Received', 'Remaining (this bill)', 'Points earned', 'Points balance',
  'Patient co-pay (20%)', 'Insurer share (Sehat Co)', 'Member No', 'Claim No',
  'FBR Invoice Number'];

function assertZero(html, label) {
  for (const re of ABSENT_ZERO) assert.doesNotMatch(html, re, `${label} ${re}`);
  assert.match(html, /<b>Total<\/b>/, `${label} total`);
  assert.match(html, /Remaining \(this bill\)/, `${label} valued remaining`);
}
function assertPaidZero(html, label) {
  assert.doesNotMatch(html, /Remaining \(this bill\)/, `${label} zero remaining`);
  assert.match(html, /Received/, `${label} valued received`);
  assert.match(html, /<b>Total<\/b>/, `${label} total`);
}
function assertLoaded(html, label) {
  for (const s of PRESENT_LOADED) assert.ok(html.includes(s), `${label} missing ${s}`);
  assert.ok(html.includes('Customer total due') || html.includes('Previous balance'),
    `${label} due/previous row`);
  assert.doesNotMatch(html, /Pre-auth No/, `${label} empty pre-auth`);
  assert.doesNotMatch(html, /Bill discount \(5%\)/, `${label} bottom discount %`);
  assert.match(html, /Disc(?: %| \d)/, `${label} row Disc % stays`);
}

const THERMAL = ['classic', 'compact', 'advanced', 'pharmacy-pro',
  'professional-pharmacy', 'bold-counter', 'barcode', 'minimal-eco'];
const A4 = ['fbr-framed', 'modern-colour', 'pharmacy-a4',
  'spreadsheet-dense', 'letterhead', 'classic-ledger'];
const LEGACY = ['standard', 'minimal', 'detailed', 'bold'];

for (const t of THERMAL) {
  test(`thermal ${t}: zero omitted, loaded present`, () => {
    assertZero(renderInvoiceHtml({ doc: zero, setting, template: t, paper: 'thermal', isSample: false }), t);
    assertPaidZero(renderInvoiceHtml({ doc: paidZero, setting, template: t, paper: 'thermal', isSample: false }), t);
    assertLoaded(renderInvoiceHtml({ doc: loaded, setting, template: t, paper: 'thermal', isSample: false }), t);
  });
}
for (const t of A4) {
  test(`a4 ${t}: zero omitted, loaded present`, () => {
    assertZero(renderInvoiceHtml({ doc: zero, setting, template: t, paper: 'a4', isSample: false }), t);
    assertPaidZero(renderInvoiceHtml({ doc: paidZero, setting, template: t, paper: 'a4', isSample: false }), t);
    assertLoaded(renderInvoiceHtml({ doc: loaded, setting, template: t, paper: 'a4', isSample: false }), t);
  });
}
for (const paper of ['thermal', 'a4']) {
  for (const t of LEGACY) {
    test(`legacy ${t}/${paper}: zero omitted, loaded present`, () => {
      assertZero(renderInvoiceHtml({ doc: zero, setting, template: t, paper, isSample: false }), t);
      assertLoaded(renderInvoiceHtml({ doc: loaded, setting, template: t, paper, isSample: false }), t);
    });
  }
}
// Custom-builder template on EVERY base, all show-toggles ON (worst case
// for zero rows leaking), both papers.
for (const baseId of [...THERMAL, ...A4, ...LEGACY]) {
  test(`custom on ${baseId}: zero omitted, loaded present`, () => {
    const s = {
      ...setting,
      print_custom_templates_json: JSON.stringify([{
        id: 'custom:all-on', name: 'All On', base: baseId,
        options: {
          showDiscount: true, showTax: true, showDue: true, showYouSaved: true,
          showPreviousBalance: true, showPaymentStatus: true,
          showAmountInWords: true, showCustomer: true,
        },
      }]),
    };
    for (const paper of ['thermal', 'a4']) {
      assertZero(renderInvoiceHtml({ doc: zero, setting: s, template: 'custom:all-on', paper, isSample: false }), `${baseId}/${paper}`);
      assertPaidZero(renderInvoiceHtml({ doc: paidZero, setting: s, template: 'custom:all-on', paper, isSample: false }), `${baseId}/${paper}`);
      const html = renderInvoiceHtml({ doc: loaded, setting: s, template: 'custom:all-on', paper, isSample: false });
      assertLoaded(html, `${baseId}/${paper}`);
      assert.match(html, /You Saved/, `${baseId}/${paper} valued you-saved`);
    }
  });
}

const shareCtx = (totals) => ({
  setting, store_name: 'City Pharmacy', currency_symbol: 'Rs.',
  printDoc: {
    title: 'SALE INVOICE', docNo: 'SI-1', partyLabel: 'Customer', partyName: 'Walk-in',
    meta: [['Date', '2026-12-14']], items: base.items, totals,
  },
});
const zeroTotals = [['Gross', 'Rs. 100.00'], ['Item discount', '-Rs. 0.00'],
  ['Bill discount (0%)', '-Rs. 0.00'], ['Tax (0%)', 'Rs. 0.00'], ['Charges', 'Rs. 0.00'],
  ['Total', 'Rs. 100.00', true], ['Received', 'Rs. 0.00'],
  ['Remaining (this bill)', 'Rs. 100.00'], ['Customer total due', 'Rs. 100.00'],
  ['You Saved', 'Rs. 0.00'], ['Points balance', '0']];
const loadedTotals = [['Gross', 'Rs. 200.00'], ['Item discount', '-Rs. 10.00'],
  ['Bill discount (5%)', '-Rs. 9.00'], ['Tax (10%)', 'Rs. 19.00'], ['Charges', 'Rs. 50.00'],
  ['Total', 'Rs. 250.00', true], ['Received', 'Rs. 100.00'],
  ['Remaining (this bill)', 'Rs. 150.00'], ['Customer total due', 'Rs. 400.00']];

test('share totals filter (HTML+PDF shared): zero dropped, loaded kept', () => {
  assert.deepEqual(filterZeroTotalsRows(zeroTotals).map(([k]) => k),
    ['Total', 'Remaining (this bill)']);
  // Legacy totals labels carrying a bottom-discount % are normalized
  // to amount-only; Tax % is untouched.
  assert.deepEqual(filterZeroTotalsRows(loadedTotals).map(([k]) => k),
    loadedTotals.map(([k]) => k.replace('Bill discount (5%)', 'Bill discount')));
  // Share HTML route must run totals through the same filter.
  const misc = fs.readFileSync(new URL('../src/routes/misc.js', import.meta.url), 'utf8');
  assert.match(misc, /filterZeroTotalsRows\(pd\.totals \|\| \[\]\)/);
});

function pdfText(buf) {
  try {
    return execFileSync('pdftotext', ['-', '-'], { input: buf }).toString();
  } catch { return null; }
}
for (const design of Object.keys(DESIGN_ACCENTS)) {
  test(`share PDF ${design}: zero omitted, loaded present`, async () => {
    const zeroPdf = await buildSharePdfBuffer(
      { pdf_template: design, paper_size: 'a4' }, shareCtx(zeroTotals));
    const loadedPdf = await buildSharePdfBuffer(
      { pdf_template: design, paper_size: 'a4' }, shareCtx(loadedTotals));
    assert.equal(zeroPdf.subarray(0, 4).toString(), '%PDF');
    const zt = pdfText(zeroPdf); const lt = pdfText(loadedPdf);
    if (zt === null) return; // pdftotext unavailable: filter test above covers logic
    for (const label of ['Gross', 'Item discount', 'Bill discount', 'Tax', 'Charges',
      'Received', 'Customer total due', 'You Saved', 'Points balance']) {
      assert.ok(!zt.includes(label), `${design} zero PDF leaks ${label}`);
    }
    assert.ok(zt.includes('Total') && zt.includes('Remaining'), `${design} zero PDF valued rows`);
    for (const label of ['Gross', 'Item discount', 'Bill discount', 'Tax (10%)',
      'Charges', 'Received', 'Remaining', 'Customer total due']) {
      assert.ok(lt.includes(label), `${design} loaded PDF missing ${label}`);
    }
  });
}
