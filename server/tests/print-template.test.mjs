// Thermal print template + clipping (2026-12-13, Malik SI-055523 photo).
// Unit tests only: calibration safe widths, renderer fits printable area,
// Settings template is honoured, narrow 58mm stacking.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { getPrintCalibration } = require('../src/services/printCalibration.js');
const { renderInvoiceHtml } = require('../src/routes/printPreviews.js');

const doc = {
  kind: 'sale_invoice', title: 'SALE INVOICE', docNo: 'SI-055523', date: '2026-12-08',
  partyLabel: 'Customer', partyName: 'WALK-IN-CUSTOMER', partyPhone: '03097751130',
  partyAddress: '123 Main St', modeLabel: 'Type', modeValue: 'debit / retail',
  patientName: 'WALK-IN-CUSTOMER', gross: 120, itemDiscount: 0, billDiscount: 0,
  tax: 0, total: 120, received: 120, paidLabel: 'Received',
  balanceLabel: 'Remaining (this bill)',
  items: [{ name: 'NEUROBION INJ', qty: 2, price: 60, sub: 120 }],
};
const setting = { store_name: 'City Pharmacy', address: 'Shop #3', phone_number: '0343-5062036', currency_symbol: 'Rs.' };

test('calibration: 80mm auto lays out at 68mm safe content on 80mm paper (v2)', () => {
  const cal = getPrintCalibration({}, 'thermal', 'standard');
  assert.equal(cal.paperWidthMm, 80);
  assert.equal(cal.contentWidthMm, 68);
  assert.equal(cal.widthCss, '68mm');
  assert.equal(cal.leftOffsetMm, 2); // left-origin head (Malik 2026-12-27)
  assert.match(cal.pageCss, /size:80mm/);
});

test('calibration: 58mm templates lay out at 46mm safe content', () => {
  for (const tpl of ['compact', 'minimal']) {
    const cal = getPrintCalibration({}, 'thermal', tpl);
    assert.equal(cal.paperWidthMm, 58);
    assert.equal(cal.contentWidthMm, 46);
  }
});

test('calibration: explicit custom width honoured, margins inset content', () => {
  assert.equal(getPrintCalibration({ print_paper_width_mm: 68 }, 'thermal', 'standard').contentWidthMm, 68);
  assert.equal(getPrintCalibration({ print_margin_left_mm: 2, print_margin_right_mm: 2 }, 'thermal', 'standard').contentWidthMm, 64);
});

test('renderer: 80mm receipt fits, amounts nowrap, template meta present', () => {
  const html = renderInvoiceHtml({ doc, setting, template: 'standard', paper: 'thermal', isSample: false });
  assert.match(html, /width:68mm/);
  assert.match(html, /box-sizing:border-box/);
  assert.match(html, /Amount<\/th>/);
  assert.match(html, /white-space:nowrap;">120\.00/); // thermal cells drop Rs. (dim-fix widths), totals keep it
  assert.match(html, /Rs\. 120\.00/);
  assert.match(html, /name="karobar-template" content="standard"/);
  assert.match(html, /City Pharmacy/);
});

test('renderer: selected template honoured (bold != standard)', () => {
  const bold = renderInvoiceHtml({ doc, setting, template: 'bold', paper: 'thermal', isSample: false });
  assert.match(bold, /name="karobar-template" content="bold"/);
  assert.doesNotMatch(bold, /margin:-12px/);
});

test('renderer: 58mm stacks item name, amount never squeezed', () => {
  const html = renderInvoiceHtml({ doc, setting, template: 'compact', paper: 'thermal', isSample: false });
  assert.match(html, /width:46mm/);
  assert.match(html, /2 x Rs\. 60\.00/);
  assert.match(html, /<th style="text-align:right">Amount<\/th>/);
  assert.doesNotMatch(html, /<th style="text-align:right">Qty<\/th>/);
});

test('renderer: metaRows/totalsRows override (returns/payments)', () => {
  const ret = { ...doc, title: 'SALE RETURN / CREDIT NOTE', metaRows: [['Date', '2026-12-08'], ['Original Invoice', 'SI-1']], totalsRows: [['Gross', 'Rs. 120.00'], ['Total', 'Rs. 120.00', true]] };
  const html = renderInvoiceHtml({ doc: ret, setting, template: 'standard', paper: 'thermal', isSample: false });
  assert.match(html, /Original Invoice/);
  assert.match(html, /<b>Total<\/b>/);
});
