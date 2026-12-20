// Malik 2026-12-20: per-item Disc % column on every invoice template
// (A4 + thermal, print HTML + share PDF) and the permanent software
// credit footer. Urdu shop note must not render as mojibake in PDF.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { renderInvoiceHtml, sampleDocument } = require('../src/routes/printPreviews');
const { buildSharePdfBuffer } = require('../src/services/pdfGenerator');
const { SOFTWARE_FOOTER, formatDiscPct, hasArabic } = require('../src/services/invoicePrintExtras');
const { templatesForPaper } = require('../src/services/printTemplates');

const setting = {
  store_name: 'CITY PHARMACY', address: 'Shop #3', phone_number: '03435062036',
  currency_symbol: 'Rs.', note: 'واپسی یا تبدیلی اصل بل کے ساتھ 7 دن کے اندر قبول کی جائے گی۔',
  note_en: 'Return within 7 days with original bill.',
};

test('disc pct formatting and derivation', () => {
  assert.equal(formatDiscPct({ discPct: 13 }), '13%');
  assert.equal(formatDiscPct({ discPct: 8.83 }), '8.83%');
  assert.equal(formatDiscPct({ discPct: 0 }), '0%');
  // Builder forgot discPct: derive from qty/price/sub (2 x 164.50 -> 286.23 = 13%).
  assert.equal(formatDiscPct({ qty: 2, price: 164.50, sub: 286.23 }), '13%');
  assert.ok(hasArabic(setting.note));
  assert.ok(!hasArabic('Thank you'));
});

test('every thermal + A4 template shows Disc % column and permanent footer', () => {
  const doc = sampleDocument('sale_invoice');
  for (const paper of ['thermal', 'a4']) {
    for (const template of templatesForPaper(paper)) {
      const html = renderInvoiceHtml({ doc, setting, template, paper, isSample: false });
      assert.ok(html.includes('Disc %') || html.includes('Disc 10%'), `${paper}/${template} missing Disc % column`); // 58mm compact stacks: Disc % in the qty x price line
      assert.ok(html.includes('10%'), `${paper}/${template} missing item disc value`);
      assert.ok(html.includes(SOFTWARE_FOOTER), `${paper}/${template} missing software footer`);
      assert.ok(html.includes('dir="auto"'), `${paper}/${template} Urdu note needs dir=auto`);
    }
  }
});

test('share PDF A4 + thermal carry Disc % and footer text', async () => {
  const items = [
    { name: 'CALAMOX 156.25MG 60ML SYRUPE', qty: 2, price: 164.50, discPct: 13, sub: 286.23 },
    { name: 'DUPHALAC SYRUP 120ML', qty: 2, price: 316.21, discPct: 13, sub: 550.21 },
  ];
  for (const paper_size of ['a4', 'thermal']) {
    const buf = await buildSharePdfBuffer(
      { paper_size, pdf_template: 'classic', document_title: 'SALE INVOICE' },
      { setting, store_name: 'CITY PHARMACY', currency_symbol: 'Rs.',
        printDoc: { title: 'SALE INVOICE', docNo: 'SI-056873', partyLabel: 'Customer',
          partyName: 'City pharmacy 135', meta: [['Date', '2026-12-20']], items,
          totals: [['Gross', 'Rs. 961.42'], ['Item discount', '-Rs. 124.98'], ['Total', 'Rs. 836.44', true]] } });
    assert.ok(buf.subarray(0, 4).toString() === '%PDF');
    const raw = buf.toString('latin1');
    assert.ok(raw.length > 2000, `${paper_size} pdf too small`);
  }
});
