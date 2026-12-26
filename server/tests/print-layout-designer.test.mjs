// Print layout designer (Malik 2026-12-26): every element show/order/
// width/align/font/bold, presets Full / Simple (products + total
// only) / Custom. Layout null = legacy rendering exactly; the FBR
// block is statutory and prints under every preset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  normalizeTemplateDef, defaultLayout, sanitizeLayout, LAYOUT_ELEMENTS,
} = require('../src/services/printTemplates.js');
const { renderInvoiceHtml, sampleDocument } = require('../src/routes/printPreviews.js');
import {
  sanitizeTemplateOptions, sanitizeLayout as clientSanitizeLayout,
  defaultLayout as clientDefaultLayout, layoutFromOptions,
} from '../../resources/js/utils/printTemplates.js';

const setting = (def) => ({
  store_name: 'City Pharmacy', address: 'Main Road, Sillanwali',
  phone_number: '03435062036', currency_symbol: 'Rs.',
  note: 'Shop note here', ntn_no: '1234567-8', strn_no: '32-77-8765-123-45',
  payment_qr_text: '03435062036', logo_path: 'logo.png',
  print_custom_templates_json: JSON.stringify([def]),
});
const doc = () => {
  const d = sampleDocument('sale_invoice');
  delete d.fbr_invoice_number;
  d.date = '26 Dec 2026';
  d.items = d.items.map((it, i) => (i === 0 ? { ...it, tax: 12.5 } : it));
  return d;
};
const bodyText = (html) => html.split('<body>')[1]
  .replace(/<script[\s\S]*?<\/script>/g, '')
  .replace(/<p class="noprint">[\s\S]*?<\/p>/g, '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&bull;/g, '•').replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ').trim();
const render = (def, paper = 'thermal', d = doc()) =>
  renderInvoiceHtml({ doc: d, setting: setting(def), template: def.id, paper, isSample: false });

test('sanitize: clamp, drop unknown, preset fill; client/server parity', () => {
  const raw = {
    preset: 'nope',
    elements: {
      evil: { show: true },
      colQty: { show: 'yes', order: -5, width: 999, align: 'justify', fontScale: 1, bold: 'x' },
      colProduct: { width: 1, fontScale: 999, align: 'CENTER', order: 3.6 },
    },
  };
  const out = sanitizeLayout(raw);
  assert.equal(out.preset, 'custom');
  assert.equal('evil' in out.elements, false);
  assert.deepEqual(out.elements.colQty,
    { show: true, order: 0, width: 100, align: 'right', fontScale: 70, bold: false });
  assert.equal(out.elements.colProduct.width, 5);
  assert.equal(out.elements.colProduct.fontScale, 160);
  assert.equal(out.elements.colProduct.align, 'center');
  assert.equal(out.elements.colProduct.order, 4);
  assert.deepEqual(clientSanitizeLayout(raw), out);
  assert.deepEqual(clientDefaultLayout('simple'), defaultLayout('simple'));
  assert.deepEqual(
    Object.entries(defaultLayout('simple').elements).filter(([, e]) => e.show).map(([k]) => k),
    ['colProduct', 'grandTotal']);
  assert.ok(Object.values(defaultLayout('full').elements).every((e) => e.show));
  // Legacy-mapped effective layout: first edit flips nothing else.
  const legacy = layoutFromOptions({ showLogo: false, showPaymentQr: true }, 'classic');
  assert.equal(legacy.elements.logo.show, false);
  assert.equal(legacy.elements.qr.show, true);
  assert.equal(legacy.elements.terminal.show, false);
  assert.equal(legacy.elements.softwareCredit.show, true);
});

test('schema: layout + printerDevice round-trip; absent layout stays null', () => {
  const old = normalizeTemplateDef({ name: 'Old', base: 'classic', options: {} });
  assert.equal(old.options.layout, null);
  assert.equal(old.options.printerDevice, '');
  const def = normalizeTemplateDef({
    name: 'Mine', base: 'classic',
    options: { layout: defaultLayout('simple'), printerDevice: ' POS-80 counter ' },
  });
  assert.equal(def.options.printerDevice, 'POS-80 counter');
  assert.deepEqual(sanitizeTemplateOptions('classic', def.options), def.options);
  assert.throws(
    () => normalizeTemplateDef({ name: 'X', base: 'classic', options: { layout: 'simple' } }),
    (e) => e.status === 422);
});

test('legacy (no layout): rendering unchanged — shop, Disc %, software credit', () => {
  const def = normalizeTemplateDef({ name: 'Old', base: 'classic', options: {} });
  const text = bodyText(render(def));
  for (const s of ['City Pharmacy', 'INV-001', 'Allied Medical', 'Disc %',
    'Total', 'Software created by Malik Asim Shahzad']) {
    assert.ok(text.includes(s), `legacy missing ${s}`);
  }
});

test('simple preset: ONLY product column + grand total (thermal and A4)', () => {
  const def = normalizeTemplateDef({
    name: 'Simple', base: 'classic',
    options: { layout: defaultLayout('simple'), showThankYou: true, thankYouText: 'Shukriya' },
  });
  for (const paper of ['thermal', 'a4']) {
    const text = bodyText(render(def, paper));
    for (const s of ['Augmentin 625mg Tablets', 'Panadol Extra 500mg Strip',
      'Risek 40mg Capsules', 'Total', 'Rs. 1,743.37']) {
      assert.ok(text.includes(s), `${paper} simple missing ${s}`);
    }
    for (const s of ['City Pharmacy', 'Main Road', '03435062036', 'NTN',
      'SALE INVOICE', 'INV-001', '26 Dec 2026', 'Allied Medical',
      'Admin User', 'Counter 1', 'Qty', 'Price', 'Disc %', 'Tax', 'Amount',
      'Gross', 'discount', 'Received', 'Remaining', 'Payment method',
      'Shop note', 'Shukriya', 'Software created by', 'Scan to pay',
      'Batch', 'You Saved', 'Doctor', 'refrigerated']) {
      assert.ok(!text.includes(s), `${paper} simple must not show ${s}: ${text}`);
    }
  }
});

test('simple preset: statutory FBR block still prints when FBR issued a number', () => {
  const def = normalizeTemplateDef({
    name: 'Simple', base: 'classic', options: { layout: defaultLayout('simple') },
  });
  const d = doc();
  d.fbr_invoice_number = '1234567DI202612130001';
  const html = render(def, 'thermal', d);
  assert.ok(html.includes('data-fbr-block="1"'));
  assert.ok(html.includes('1234567DI202612130001'));
});

test('full preset: every element renders with its data', () => {
  const def = normalizeTemplateDef({
    name: 'Full', base: 'classic', options: { layout: defaultLayout('full') },
  });
  const html = render(def);
  for (const [id] of LAYOUT_ELEMENTS) {
    assert.ok(html.includes(`data-layout-element="${id}"`)
      || html.includes(`data-layout-col="${id}"`), `full missing element ${id}`);
  }
  const text = bodyText(html);
  for (const s of ['City Pharmacy', 'Main Road, Sillanwali', 'Ph: 03435062036',
    'NTN: 1234567-8', 'Invoice No: INV-001', 'Date: 26 Dec 2026',
    'Allied Medical & Clinic', 'Cashier: Admin User', 'Terminal: Counter 1',
    'Item', 'Qty', 'Price', 'Disc %', 'Tax', 'Amount', '12.50',
    'Gross', 'Item discount', 'Advance tax u/s 236H', 'Total',
    'Received', 'Remaining (this bill)', 'Payment method Cash',
    'Shop note here', 'Thank you!', 'Software created by Malik Asim Shahzad',
    'Scan to pay']) {
    assert.ok(text.includes(s), `full missing ${s}`);
  }
});

test('custom: column order/width/align/font/bold and totals order applied', () => {
  const layout = defaultLayout('full');
  Object.assign(layout.elements.colAmount,
    { order: 0, width: 50, align: 'center', fontScale: 140, bold: true });
  layout.elements.colProduct.order = 1;
  layout.elements.grandTotal.order = 0;
  layout.elements.subtotal.order = 1;
  layout.preset = 'custom';
  const def = normalizeTemplateDef({ name: 'C', base: 'classic', options: { layout } });
  const html = render(def);
  const thead = html.split('<thead>')[1].split('</thead>')[0];
  assert.ok(thead.indexOf('data-layout-col="colAmount"')
    < thead.indexOf('data-layout-col="colProduct"'), 'amount column first');
  // Widths normalised: shown widths sum 137, amount 50 -> 36.5%.
  assert.ok(html.includes('<col data-layout-col="colAmount" style="width:36.5%">'));
  assert.match(thead, /data-layout-col="colAmount" style="text-align:center;font-size:16\.1px;font-weight:800;"/);
  const text = bodyText(html);
  assert.ok(text.indexOf('Total Rs. 1,743.37') < text.indexOf('Gross'),
    'grand total ordered before subtotal');
});

test('custom: only chosen elements print (software credit can be hidden)', () => {
  const layout = defaultLayout('simple');
  layout.preset = 'custom';
  layout.elements.colQty.show = true;
  layout.elements.paid.show = true;
  const def = normalizeTemplateDef({ name: 'C2', base: 'classic', options: { layout } });
  const text = bodyText(render(def));
  for (const s of ['Augmentin 625mg Tablets', 'Qty', 'Received', 'Total']) {
    assert.ok(text.includes(s), `custom missing ${s}`);
  }
  for (const s of ['City Pharmacy', 'Software created by', 'INV-001', 'Price', 'Amount']) {
    assert.ok(!text.includes(s), `custom must not show ${s}`);
  }
});

test('builder: presets, element rows and keyboard controls present', async () => {
  const fs = await import('node:fs');
  const builder = fs.readFileSync(
    new URL('../../resources/js/components/settings/PrintTemplateBuilder.jsx', import.meta.url), 'utf8');
  assert.match(builder, /Layout designer/);
  assert.match(builder, /layout-preset-\$\{preset\}/);
  assert.match(builder, /Simple — products \+ total only/);
  assert.match(builder, /layout-element-\$\{id\}/);
  assert.match(builder, /Move \$\{label\} up/);
  assert.match(builder, /printerDevice/);
  assert.match(builder, /template_def=/); // live preview = exact print HTML
});
