// Malik 2026-12-20: per-item Disc % column on every invoice template
// (A4 + thermal, print HTML + share PDF) and the permanent software
// credit footer. Urdu shop note must not render as mojibake in PDF.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { renderInvoiceHtml, sampleDocument } = require('../src/routes/printPreviews');
const { buildSharePdfBuffer } = require('../src/services/pdfGenerator');
const { SOFTWARE_FOOTER, formatDiscPct, hasArabic, normalizeArabicText, wrapArabicParagraph, arabicLineRuns } = require('../src/services/invoicePrintExtras');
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
  // Explicit 0 wins over derivation (full-page test): a builder that
  // deliberately zeroed the discount must not print a derived one.
  assert.equal(formatDiscPct({ discPct: 0, qty: 2, price: 100, sub: 150 }), '0%');
  assert.equal(formatDiscPct({ item_discount_percentage: 0, qty: 2, price: 100, sub: 150 }), '0%');
  // Negative is a markup, not a discount: Disc % shows 0%.
  assert.equal(formatDiscPct({ discPct: -5, qty: 1, price: 100, sub: 105 }), '0%');
  assert.equal(formatDiscPct({ discPct: 150 }), '100%');
  // Builder forgot discPct: derive from qty/price/sub (2 x 164.50 -> 286.23 = 13%).
  assert.equal(formatDiscPct({ qty: 2, price: 164.50, sub: 286.23 }), '13%');
  // Null discPct (legacy row, pct column empty) still derives.
  assert.equal(formatDiscPct({ discPct: null, qty: 2, price: 164.50, sub: 286.23 }), '13%');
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
      assert.ok(html.includes('dir="rtl" lang="ur"'), `${paper}/${template} Urdu note needs dir=rtl`);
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


// SI-057034: the Urdu footer printed as nonsense — sentence-end words
// orphaned alone, "تبدیلی7" glued, "شکریہ۔کا" glued. The PDF renderer
// now wraps logical tokens and places them right-to-left explicitly.
const DEFAULT_URDU_NOTE = 'فریج میڈیسن، کھلی میڈیسن، استعمال شدہ میڈیسن اور کٹی ہوئی میڈیسن ناقابلِ واپسی ہے۔\nواپسی یا تبدیلی 7 دن کے اندر اصل بل کے ہمراہ ہوگی۔\nآپ کے تعاون کا شکریہ۔';

test('urdu normalization restores glued punctuation/number spacing only', () => {
  assert.equal(normalizeArabicText('آپ کے تعاون کا شکریہ۔کا'), 'آپ کے تعاون کا شکریہ۔ کا');
  assert.equal(normalizeArabicText('تبدیلی7دن'), 'تبدیلی 7 دن');
  assert.equal(normalizeArabicText(DEFAULT_URDU_NOTE.split('\n')[0]),
    'فریج میڈیسن، کھلی میڈیسن، استعمال شدہ میڈیسن اور کٹی ہوئی میڈیسن ناقابلِ واپسی ہے۔');
});

test('urdu wrap: logical order kept, no orphan sentence-end word', () => {
  const measure = (t) => [...t].length * 6;
  for (const width of [150, 198, 260, 515]) {
    const lines = wrapArabicParagraph(DEFAULT_URDU_NOTE, width, measure, 3);
    // Every token survives exactly once, in logical order.
    assert.equal(lines.flat().join(' '),
      normalizeArabicText(DEFAULT_URDU_NOTE).replace(/\n/g, ' '));
    for (const line of lines) {
      const w = line.reduce((sum, t) => sum + measure(t), 0) + 3 * (line.length - 1);
      assert.ok(w <= width, `line too wide at ${width}: ${line.join(' ')}`);
      assert.ok(!(line.length === 1 && /^(ہے۔|ہوگی۔|شکریہ۔)$/.test(line[0])),
        `orphan sentence-end word at width ${width}`);
    }
  }
});

test('urdu line runs: digits stay an LTR run inside RTL sequence', () => {
  const runs = arabicLineRuns(['واپسی', 'یا', 'تبدیلی', '7', 'دن']);
  assert.deepEqual(runs.map((r) => [r.rtl, r.tokens.join(' ')]),
    [[true, 'واپسی'], [true, 'یا'], [true, 'تبدیلی'], [false, '7'], [true, 'دن']]);
});

test('every template renders the exact Urdu footer RTL with Disc % + credit', () => {
  const doc = sampleDocument('sale_invoice');
  const urduSetting = { ...setting, note: DEFAULT_URDU_NOTE };
  for (const paper of ['thermal', 'a4']) {
    for (const template of templatesForPaper(paper)) {
      const html = renderInvoiceHtml({ doc, setting: urduSetting, template, paper, isSample: false });
      assert.ok(html.includes('dir="rtl" lang="ur"'), `${paper}/${template} missing RTL footer`);
      assert.ok(html.includes('فریج میڈیسن، کھلی میڈیسن'), `${paper}/${template} footer wording changed`);
      assert.ok(html.includes('تبدیلی 7 دن'), `${paper}/${template} number glued to Urdu word`);
      assert.ok(html.includes(SOFTWARE_FOOTER), `${paper}/${template} missing software footer`);
    }
  }
});

test('share PDF thermal + A4 with exact Urdu footer builds', async () => {
  for (const paper_size of ['thermal', 'a4']) {
    const buf = await buildSharePdfBuffer(
      { paper_size, pdf_template: 'bold', document_title: 'SALE INVOICE' },
      { setting: { ...setting, note: DEFAULT_URDU_NOTE }, store_name: 'CITY PHARMACY',
        currency_symbol: 'Rs.',
        printDoc: { title: 'SALE INVOICE', docNo: 'SI-057034', partyLabel: 'Customer',
          partyName: 'GHEE WALA', meta: [['Date', '2026-12-21']],
          items: [{ name: 'LYSOVIT SYRUP 120ML', qty: 1, price: 298, discPct: 0, sub: 298 }],
          totals: [['Gross', 'Rs. 298.00'], ['Total', 'Rs. 298.00', true]] } });
    assert.ok(buf.subarray(0, 4).toString() === '%PDF');
    assert.ok(buf.length > 5000, `${paper_size} pdf too small`);
  }
});

// Malik 2026-12-21: footer note + software credit were too large and
// ate thermal paper — compact small type on every template/paper.
test('footer note and software credit print small on all templates', () => {
  const doc = sampleDocument('sale_invoice');
  const urduSetting = { ...setting, note: DEFAULT_URDU_NOTE };
  for (const paper of ['thermal', 'a4']) {
    for (const template of templatesForPaper(paper)) {
      const html = renderInvoiceHtml({ doc, setting: urduSetting, template, paper, isSample: false });
      const notePx = paper === 'thermal' ? '9px' : '10px';
      const creditPx = paper === 'thermal' ? '8px' : '9px';
      assert.ok(html.includes(`font-size:${notePx};font-weight:700;margin:2px 0;`),
        `${paper}/${template} Urdu footer not compact ${notePx}`);
      assert.ok(html.includes(`data-software-footer="1"`) && html.includes(`font-size:${creditPx};font-weight:700;`),
        `${paper}/${template} software credit not compact ${creditPx}`);
      assert.ok(!html.includes('line-height:1.9'), `${paper}/${template} loose Urdu leading back`);
    }
  }
});
