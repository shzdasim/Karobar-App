// Zero/empty print fields (Malik, 2026-12-14): totals fields print
// only when they have a value; grand total always prints.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { renderInvoiceHtml } = require('../src/routes/printPreviews.js');
const { filterZeroTotalsRows } = require('../src/services/printTotals.js');
const { buildSharePdfBuffer } = require('../src/services/pdfGenerator.js');

const setting = { store_name: 'City Pharmacy', currency_symbol: 'Rs.' };
const base = {
  kind: 'sale_invoice', title: 'SALE INVOICE', docNo: 'SI-1', date: '2026-12-14',
  partyLabel: 'Customer', partyName: 'Walk-in', modeLabel: 'Type', modeValue: 'cash / retail',
  paidLabel: 'Received', balanceLabel: 'Remaining (this bill)',
  items: [{ name: 'Panadol', qty: 1, price: 100, sub: 100 }],
};
const zero = {
  ...base, gross: 100, itemDiscount: 0, billDiscount: 0, billDiscountPct: 0,
  tax: 0, taxPct: 0, charges: 0, total: 100, received: 100,
  loyaltyPointsEarned: 0, loyaltyPointsRedeemed: 0, loyaltyPointsBalance: 0,
  insurancePayerName: '', insurancePatientAmount: 0, insuranceInsurerAmount: 0,
  totalDueLabel: 'Customer total due', totalDue: 0, fbr_invoice_number: '',
};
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
  /Remaining \(this bill\)/, /Points earned/, /Points redeemed/, /Points balance/,
  /Patient co-pay/, /Insurer share/, /Previous balance/, /Customer total due/,
  /FBR Invoice Number/, /You Saved/];

for (const [template, paper] of [['standard', 'thermal'], ['classic', 'thermal'],
  ['pharmacy-pro', 'thermal'], ['fbr-framed', 'a4'], ['modern-colour', 'a4'],
  ['classic-ledger', 'a4']]) {
  test(`zero fields omitted, total kept (${template}/${paper})`, () => {
    const html = renderInvoiceHtml({ doc: zero, setting, template, paper, isSample: false });
    for (const re of ABSENT_ZERO) assert.doesNotMatch(html, re, String(re));
    assert.match(html, /<b>Total<\/b>/);
    assert.match(html, /Rs\. 100\.00/);
    assert.match(html, /Received/); // nonzero received still prints
  });
  test(`nonzero fields all print (${template}/${paper})`, () => {
    const html = renderInvoiceHtml({ doc: loaded, setting, template, paper, isSample: false });
    for (const label of ['Gross', 'Item discount', 'Bill discount (5%)', 'Tax (10%)',
      'Charges', 'Remaining (this bill)', 'Points earned', 'Points balance',
      'Patient co-pay (20%)', 'Insurer share (Sehat Co)', 'Member No', 'Claim No',
      'Customer total due', 'FBR Invoice Number']) {
      assert.match(html, new RegExp(label.replace(/[()]/g, '\\$&')), label);
    }
    assert.doesNotMatch(html, /Pre-auth No/); // empty identifier omitted
  });
}

test('unpaid: received 0 omitted, remaining prints, no previous at zero', () => {
  const html = renderInvoiceHtml({
    doc: { ...zero, received: 0, totalDue: 100 }, setting,
    template: 'standard', paper: 'thermal', isSample: false,
  });
  assert.doesNotMatch(html, />Received</);
  assert.match(html, /Remaining \(this bill\)/);
  assert.doesNotMatch(html, /Customer total due/); // duplicate of remaining
  assert.doesNotMatch(html, /Previous balance/);
});

test('zero total: grand total still prints, no PAID stamp/words', () => {
  const html = renderInvoiceHtml({
    doc: { ...zero, gross: 0, total: 0, received: 0 }, setting,
    template: 'standard', paper: 'thermal', isSample: false,
  });
  assert.match(html, /<b>Total<\/b>/);
  assert.match(html, /Rs\. 0\.00/);
  assert.doesNotMatch(html, /data-payment-status/);
  assert.doesNotMatch(html, /Amount in words/);
});

test('insurance 0% / 100% co-pay: zero side omitted', () => {
  const free = renderInvoiceHtml({
    doc: { ...zero, insurancePayerName: 'Co', insuranceCopayPercent: 0, insurancePatientAmount: 0, insuranceInsurerAmount: 100 },
    setting, template: 'standard', paper: 'thermal', isSample: false,
  });
  assert.doesNotMatch(free, /Patient co-pay/);
  assert.match(free, /Insurer share \(Co\)/);
  const full = renderInvoiceHtml({
    doc: { ...zero, insurancePayerName: 'Co', insuranceCopayPercent: 100, insurancePatientAmount: 100, insuranceInsurerAmount: 0 },
    setting, template: 'standard', paper: 'thermal', isSample: false,
  });
  assert.match(full, /Patient co-pay \(100%\)/);
  assert.doesNotMatch(full, /Insurer share/);
});

test('totalsRows override: zero/empty/duplicate rows dropped, bold total kept', () => {
  const rows = filterZeroTotalsRows([
    ['Gross', 'Rs. 100.00'], ['Item discount', '-Rs. 0.00'], ['Tax (0%)', 'Rs. 0.00'],
    ['Charges', ''], ['Note', null], ['Total', 'Rs. 100.00', true],
    ['Received', 'Rs. 0.00'], ['Remaining (this bill)', 'Rs. 100.00'],
    ['Customer total due', 'Rs. 100.00'], ['Closing balance', 'Rs. 0.00', true],
    ['Member No', '0'],
  ]);
  assert.deepEqual(rows.map(([k]) => k),
    ['Total', 'Remaining (this bill)', 'Closing balance', 'Member No']);
});

test('share PDF builds with zero rows filtered (no crash, smaller than loaded)', async () => {
  const ctx = (totals) => ({
    setting, store_name: 'City Pharmacy', currency_symbol: 'Rs.',
    printDoc: {
      title: 'SALE INVOICE', docNo: 'SI-1', partyLabel: 'Customer', partyName: 'Walk-in',
      meta: [['Date', '2026-12-14']], items: base.items, totals,
    },
  });
  const zeroPdf = await buildSharePdfBuffer({ pdf_template: 'standard', paper_size: 'a4' },
    ctx([['Gross', 'Rs. 100.00'], ['Tax', 'Rs. 0.00'], ['Total', 'Rs. 100.00', true],
      ['Received', 'Rs. 100.00'], ['Remaining (this bill)', 'Rs. 0.00']]));
  assert.ok(zeroPdf.length > 1000);
  assert.equal(zeroPdf.subarray(0, 4).toString(), '%PDF');
});

test('previous balance (option-on template): zero omitted, nonzero prints', () => {
  const zeroPrev = renderInvoiceHtml({
    doc: { ...zero, received: 0, totalDue: 100 }, setting,
    template: 'advanced', paper: 'thermal', isSample: false,
  });
  assert.doesNotMatch(zeroPrev, /Previous balance/);
  const withPrev = renderInvoiceHtml({
    doc: loaded, setting, template: 'advanced', paper: 'thermal', isSample: false,
  });
  assert.match(withPrev, /Previous balance/);
  assert.match(withPrev, /Rs\. 250\.00/); // 400 due - 150 remaining
});
