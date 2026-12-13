// FBR print (2026-12-13): FBR invoice number + 1-inch (25.4mm) QR
// encoding the number, on thermal + A4 + custom templates, only when
// fbr_invoice_number is present. Share PDF mirrors it at 72pt.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const previews = require('../src/routes/printPreviews.js');
const { renderInvoiceHtml, fbrQrSvg, sampleDocument } = previews;
const { buildSharePdfBuffer } = require('../src/services/pdfGenerator.js');

const FBR_NO = '1234567DI202612130001';
const doc = {
  kind: 'sale_invoice', title: 'SALE INVOICE', docNo: 'SI-1',
  date: '2026-12-13', partyLabel: 'Customer', partyName: 'Walk-in',
  modeLabel: 'Mode', modeValue: 'Cash',
  gross: 100, itemDiscount: 0, billDiscount: 0, tax: 0,
  total: 100, received: 100, paidLabel: 'Received',
  balanceLabel: 'Remaining', staffLabel: 'Cashier', staffName: 'Admin',
  items: [{ name: 'Panadol', code: 'SKU-1', qty: 1, price: 100, sub: 100 }],
};
const setting = { store_name: 'City Pharmacy', currency_symbol: 'Rs.', printer_type: 'thermal' };
const render = (over = {}, paper = 'thermal', template = 'standard', setOver = {}) =>
  renderInvoiceHtml({ doc: { ...doc, ...over }, setting: { ...setting, ...setOver }, template, paper, isSample: false });

test('thermal + A4 print FBR number with exactly 25.4mm QR', () => {
  for (const [paper, template] of [['thermal', 'standard'], ['thermal', 'classic'], ['a4', 'fbr-framed'], ['a4', 'standard']]) {
    const html = render({ fbr_invoice_number: FBR_NO }, paper, template);
    assert.match(html, /data-fbr-block="1"/, `${paper}/${template}`);
    assert.ok(html.includes(`>${FBR_NO}<`), `${paper}/${template} number`);
    assert.match(html, /data-fbr-qr="1" width="25\.4mm" height="25\.4mm"/, `${paper}/${template} qr size`);
    assert.match(html, /width:25\.4mm;height:25\.4mm/);
  }
});

test('no FBR number = no FBR block or QR (never a placeholder)', () => {
  for (const over of [{}, { fbr_invoice_number: '' }, { fbr_invoice_number: '  ' }]) {
    const html = render(over);
    assert.doesNotMatch(html, /data-fbr-block/);
    assert.doesNotMatch(html, /data-fbr-qr/);
    assert.doesNotMatch(html, /FBR Invoice Number/);
  }
});

test('custom template without footer section still prints FBR block', () => {
  const setOver = {
    print_custom_templates_json: JSON.stringify([{
      id: 'custom:noftr', name: 'No Footer', base: 'standard',
      options: { sections: [{ id: 'header', type: 'section' }, { id: 'items', type: 'section' }, { id: 'totals', type: 'section' }] },
    }]),
  };
  const html = render({ fbr_invoice_number: FBR_NO }, 'thermal', 'custom:noftr', setOver);
  assert.match(html, /data-fbr-block="1"/);
  assert.match(html, /data-fbr-qr="1"/);
});

test('QR encodes the FBR number (different number = different QR)', () => {
  const a = fbrQrSvg(FBR_NO);
  const b = fbrQrSvg('9999999DI202612139999');
  assert.match(a, /data-fbr-qr="1"/);
  assert.notEqual(a, b);
  // deterministic for the same number
  assert.equal(fbrQrSvg(FBR_NO), a);
});

test('FBR number is escaped, sample sale doc shows the fiscal footer', () => {
  const html = render({ fbr_invoice_number: '<script>x</script>' });
  assert.doesNotMatch(html, /<script>x<\/script>/);
  assert.ok(sampleDocument('sale_invoice').fbr_invoice_number);
  assert.ok(!sampleDocument('purchase_invoice').fbr_invoice_number);
});

test('share PDF includes FBR block (72pt QR) only with a number', async () => {
  const ctx = (fbr) => ({
    setting,
    printDoc: {
      title: 'SALE INVOICE', docNo: 'SI-1', partyLabel: 'Customer',
      partyName: 'Walk-in', meta: [['Date', '2026-12-13']],
      items: doc.items, totals: [['Total', 'Rs. 100.00', true]],
      ...(fbr ? { fbr_invoice_number: FBR_NO } : {}),
    },
  });
  const withFbr = await buildSharePdfBuffer({ pdf_template: 'standard', paper_size: 'a4' }, ctx(true));
  const without = await buildSharePdfBuffer({ pdf_template: 'standard', paper_size: 'a4' }, ctx(false));
  assert.equal(withFbr.subarray(0, 4).toString(), '%PDF');
  assert.ok(withFbr.length > without.length + 200, 'QR rects add real content');
});
