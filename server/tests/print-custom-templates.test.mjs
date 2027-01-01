// Custom print templates + dim fix (2026-12-13 print popup redesign).
// Unit: template def validation/normalization, resolution of custom
// ids (valid + loud-invalid), renderer option toggles, dim CSS
// assertions on every built-in + custom, share PDF with a custom def.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  normalizeTemplateDef, normalizeTemplateList, parseCustomTemplates,
  findCustomTemplate, isCustomTemplateId, PrintTemplateValidationError,
  OPTION_ENUMS, BUILTIN_TEMPLATES, defaultOptions, MAX_CUSTOM_TEMPLATES,
} = require('../src/services/printTemplates.js');
import {
  TEMPLATE_OPTION_SELECTS, CUSTOM_OPTION_DEFAULTS, defaultOptionsForBase,
} from '../../resources/js/utils/printTemplates.js';
const { resolvePrintRequest, PrintResolutionError } =
  require('../src/services/printResolution.js');
const { renderInvoiceHtml } = require('../src/routes/printPreviews.js');
const { buildSharePdfBuffer } = require('../src/services/pdfGenerator.js');

const doc = {
  title: 'SALE INVOICE', docNo: 'SI-055523', date: '2026-12-13',
  partyLabel: 'Customer', partyName: 'Muhammad Usman', partyPhone: '0321-7654321',
  partyAddress: 'Gulberg III, Lahore', modeLabel: 'Mode', modeValue: 'Cash',
  doctorName: 'Dr. Ahmed', patientName: 'Ali',
  gross: 1990, itemDiscount: 164, billDiscount: 91.30, tax: 40, total: 1774.70,
  received: 1200, paidLabel: 'Received', balanceLabel: 'Remaining (this bill)',
  remarks: 'Keep refrigerated', staffLabel: 'Cashier', staffName: 'Admin User',
  items: [{
    name: 'Augmentin 625mg Tablets', code: 'SKU-1042', barcode: '8961102401042',
    qty: 2, price: 480, sub: 864, batch: 'AUG26B', expiry: '08/2027',
    dosage: '1 + 0 + 1 after meal',
  }],
};
const baseSetting = {
  store_name: 'City Pharmacy', address: 'Shop #3, Main Bazaar',
  phone_number: '0343-5062036', license_number: 'LIC-123',
  currency_symbol: 'Rs.', note: 'Shop note', printer_type: 'thermal',
};
const customDef = {
  id: 'custom:counter-fast', name: 'Counter Fast', base: 'detailed',
  options: {
    headerStyle: 'plain', showLogo: false, showStoreInfo: false,
    detailLevel: 'basic', fontSize: 'large', density: 'bold',
    footerNote: 'Thank you, get well soon!',
    showCode: false, showBatch: false, showExpiry: false,
    showDiscount: false, showTax: false, showCustomer: false,
  },
};
const settingWithCustom = {
  ...baseSetting,
  print_custom_templates_json: JSON.stringify([customDef]),
};

test('def: normalize fills defaults from base, mints custom:<slug> id', () => {
  const def = normalizeTemplateDef({ name: 'My Receipt!', base: 'bold' });
  assert.equal(def.id, 'custom:my-receipt');
  assert.equal(def.options.headerStyle, 'band'); // bold base
  assert.equal(def.options.density, 'bold');
  assert.equal(def.options.showCustomer, true);
  const std = normalizeTemplateDef({ name: 'Plain', base: 'standard' });
  assert.equal(std.options.headerStyle, 'plain');
  assert.equal(std.options.showCode, false); // standard hides code today
});

test('def: duplicate POST (copy incl. id) mints a fresh suffixed id', () => {
  const existing = [normalizeTemplateDef(customDef)];
  const copy = normalizeTemplateDef({ ...customDef, name: 'Counter Fast copy' }, { existing });
  assert.equal(copy.id, 'custom:counter-fast-2');
});

test('def: invalid name/base/options are loud 422s with field errors', () => {
  const bad = [
    [{ base: 'standard' }, 'name'],
    [{ name: 'x'.repeat(61), base: 'standard' }, 'name'],
    [{ name: 'A', base: 'fancy' }, 'base'],
    [{ name: 'A', base: 'standard', options: { headerStyle: 'neon' } }, 'options.headerStyle'],
    [{ name: 'A', base: 'standard', options: { fontSize: 'huge' } }, 'options.fontSize'],
    [{ name: 'A', base: 'standard', options: { density: 'light' } }, 'options.density'],
    [{ name: 'A', base: 'standard', options: { showCode: 'maybe' } }, 'options.showCode'],
    [{ name: 'A', base: 'standard', options: { footerNote: 'x'.repeat(201) } }, 'options.footerNote'],
    [{ name: 'A', base: 'standard', options: { sparkle: true } }, 'options.sparkle'],
    [{ id: 'not-custom', name: 'A', base: 'standard' }, 'id'],
    // Strict schema: unknown top-level field, wrong types everywhere.
    [{ name: 'A', base: 'standard', sparkle: true }, 'sparkle'],
    [{ name: 42, base: 'standard' }, 'name'],
    [{ name: 'A', base: 42 }, 'base'],
    [{ name: 'A', base: 'standard', options: [] }, 'options'],
    [{ name: 'A', base: 'standard', options: 'fast' }, 'options'],
    [{ name: 'A', base: 'standard', options: { footerNote: 42 } }, 'options.footerNote'],
    [{ name: 'A', base: 'standard', options: { showCode: 1 } }, 'options.showCode'],
    [{ name: 'A', base: 'standard', options: { showCode: 'true' } }, 'options.showCode'],
    [{ name: 'A', base: 'standard', options: { headerStyle: 42 } }, 'options.headerStyle'],
    [{ name: 'A', base: 'standard', options: { detailLevel: 'detailed' } }, 'options.detailLevel'],
    [{ name: 'A', base: 'standard', options: { fontSize: 'normal' } }, 'options.fontSize'],
    [{ name: 'A', base: 'standard', options: { density: 'compact' } }, 'options.density'],
    [{ id: 'standard', name: 'A', base: 'standard' }, 'id'], // built-in protected
    [{ id: 42, name: 'A', base: 'standard' }, 'id'],
  ];
  for (const [input, field] of bad) {
    assert.throws(() => normalizeTemplateDef(input), (e) => {
      assert.ok(e instanceof PrintTemplateValidationError);
      assert.equal(e.status, 422);
      assert.ok(e.errors[field], `expected error for ${field}, got ${JSON.stringify(e.errors)}`);
      return true;
    });
  }
});

test('list: parse tolerates junk, normalize keeps ids and rejects dupes', () => {
  assert.deepEqual(parseCustomTemplates(null), []);
  assert.deepEqual(parseCustomTemplates('not json'), []);
  assert.deepEqual(parseCustomTemplates('[{"id":"custom:a","name":"A","base":"standard"},{"junk":1}]')
    .map((t) => t.id), ['custom:a']);
  assert.throws(() => normalizeTemplateList([
    { id: 'custom:a', name: 'A', base: 'standard' },
    { id: 'custom:a', name: 'B', base: 'bold' },
  ]), PrintTemplateValidationError);
  assert.equal(isCustomTemplateId('custom:abc-1'), true);
  assert.equal(isCustomTemplateId('standard'), false);
  assert.equal(findCustomTemplate(settingWithCustom, 'custom:counter-fast').name, 'Counter Fast');
  assert.equal(findCustomTemplate(settingWithCustom, 'custom:missing'), null);
});

test('strict: non-object bodies and mismatched PUT id are 422s', () => {
  for (const body of [null, undefined, 'x', 42, [], [{ name: 'A' }]]) {
    assert.throws(() => normalizeTemplateDef(body), (e) => {
      assert.ok(e instanceof PrintTemplateValidationError);
      assert.ok(e.errors.body, JSON.stringify(e.errors));
      return true;
    });
  }
  assert.throws(
    () => normalizeTemplateDef(
      { id: 'custom:other', name: 'A', base: 'standard' }, { keepId: 'custom:mine' }),
    (e) => e instanceof PrintTemplateValidationError && !!e.errors.id);
  // Same id in body on PUT is fine (full-def round-trip).
  assert.equal(normalizeTemplateDef(
    { id: 'custom:mine', name: 'A', base: 'standard' }, { keepId: 'custom:mine' }).id,
  'custom:mine');
});

test('parity: frontend dropdowns/defaults exactly match the backend enums', () => {
  // Every frontend dropdown value is a backend enum value, in order —
  // the mismatch that made gallery saves 422 cannot recur silently.
  assert.deepEqual(
    Object.fromEntries(TEMPLATE_OPTION_SELECTS.map(([k, , vs]) => [k, vs.map(([v]) => v)])),
    OPTION_ENUMS);
  for (const [, , vs] of TEMPLATE_OPTION_SELECTS) {
    for (const [value, friendly] of vs) {
      assert.equal(typeof value, 'string');
      assert.ok(friendly && friendly !== value, `friendly label for ${value}`);
    }
  }
  assert.deepEqual(CUSTOM_OPTION_DEFAULTS, defaultOptions('classic'));
  for (const base of BUILTIN_TEMPLATES) {
    assert.deepEqual(defaultOptionsForBase(base), defaultOptions(base), base);
    // Defaults themselves validate cleanly for every base.
    assert.deepEqual(
      normalizeTemplateDef({ name: 'D', base, options: defaultOptionsForBase(base) }).options,
      defaultOptions(base));
  }
});

test('load: corrupted stored JSON drops bad rows, keeps valid, caps at max', () => {
  assert.deepEqual(parseCustomTemplates('{{{not json'), []);
  assert.deepEqual(parseCustomTemplates('{"id":"custom:a"}'), []); // not an array
  assert.deepEqual(parseCustomTemplates(42), []);
  const mixed = JSON.stringify([
    { id: 'custom:good', name: 'Good', base: 'standard', options: { headerStyle: 'band' } },
    { id: 'custom:bad-enum', name: 'Bad', base: 'standard', options: { headerStyle: 'centered' } },
    { id: 'custom:bad-type', name: 42, base: 'standard' },
    { id: 'standard', name: 'Builtin impostor', base: 'standard' },
    'junk', null, 42,
  ]);
  assert.deepEqual(parseCustomTemplates(mixed).map((t) => t.id), ['custom:good']);
  const many = Array.from({ length: MAX_CUSTOM_TEMPLATES + 5 }, (_, i) => (
    { id: `custom:t${i}`, name: `T${i}`, base: 'standard' }));
  assert.equal(parseCustomTemplates(JSON.stringify(many)).length, MAX_CUSTOM_TEMPLATES);
});

test('resolution: custom id resolves with base geometry; missing custom is loud', () => {
  const r = resolvePrintRequest(
    { ...settingWithCustom, thermal_template: 'custom:counter-fast' }, { paper: 'thermal' });
  assert.equal(r.template, 'custom:counter-fast');
  assert.equal(r.customTemplate.base, 'detailed');
  assert.equal(r.geometry.contentWidthMm, 68); // detailed base = 80mm paper
  // Compact-based custom infers 58mm paper from its base.
  const compactCustom = {
    ...baseSetting,
    print_custom_templates_json: JSON.stringify([
      { id: 'custom:small', name: 'Small', base: 'compact', options: {} }]),
  };
  const r2 = resolvePrintRequest(compactCustom, { paper: 'thermal', template: 'custom:small' });
  assert.equal(r2.geometry.paperWidthMm, 58);
  assert.equal(r2.geometry.contentWidthMm, 46); // 58mm left-origin: left 2 + 46 = right 48 (C-1)
  // Selected-but-deleted custom: loud 422, no silent standard fallback.
  assert.throws(
    () => resolvePrintRequest({ ...baseSetting, thermal_template: 'custom:gone' }, { paper: 'thermal' }),
    (e) => e instanceof PrintResolutionError && e.status === 422 && /no longer exists/.test(e.message));
  assert.throws(
    () => resolvePrintRequest(baseSetting, { paper: 'thermal', template: 'custom:gone' }),
    PrintResolutionError);
});

test('renderer: custom options actually hide/show fields', () => {
  const html = renderInvoiceHtml({
    doc, setting: settingWithCustom, template: 'custom:counter-fast',
    paper: 'thermal', isSample: false,
  });
  assert.match(html, /name="karobar-template" content="custom:counter-fast"/);
  assert.doesNotMatch(html, /Muhammad Usman/); // showCustomer off
  assert.doesNotMatch(html, /Item discount/); // showDiscount off
  assert.doesNotMatch(html, />Tax</); // showTax off
  assert.doesNotMatch(html, /AUG26B/); // showBatch off
  assert.doesNotMatch(html, /08\/2027/); // showExpiry off
  assert.doesNotMatch(html, /SKU-1042/); // showCode off (detailed base would show)
  assert.doesNotMatch(html, /after meal/); // detailLevel basic hides dosage
  assert.doesNotMatch(html, /Keep refrigerated/); // basic hides remarks
  assert.doesNotMatch(html, /Shop #3/); // showStoreInfo off
  assert.doesNotMatch(html, /LIC-123/);
  assert.match(html, /Thank you, get well soon!/); // footerNote
  assert.doesNotMatch(html, /Shop note/); // footerNote replaces shop note
  assert.match(html, /font-weight:800/); // density bold
  // fontSize large scales the base font up vs medium.
  const medium = renderInvoiceHtml({
    doc,
    setting: {
      ...baseSetting,
      print_custom_templates_json: JSON.stringify([
        { ...customDef, options: { ...customDef.options, fontSize: 'medium' } }]),
    },
    template: 'custom:counter-fast', paper: 'thermal', isSample: false,
  });
  const px = (h) => Number(h.match(/body\{font-family:[^}]*font-size:([\d.]+)px/)[1]);
  assert.ok(px(html) > px(medium), `large ${px(html)} > medium ${px(medium)}`);
});

test('renderer: headerStyle band/plain/none', () => {
  const mk = (headerStyle) => renderInvoiceHtml({
    doc,
    setting: {
      ...baseSetting,
      print_custom_templates_json: JSON.stringify([
        { id: 'custom:h', name: 'H', base: 'standard', options: { headerStyle } }]),
    },
    template: 'custom:h', paper: 'thermal', isSample: false,
  });
  assert.match(mk('band'), /class="print-band" style="background:#000;color:#fff/);
  assert.doesNotMatch(mk('plain'), /class="print-band" style="background:#000;color:#fff;margin/);
  const none = mk('none');
  assert.doesNotMatch(none, /City Pharmacy/); // no store header at all
  assert.match(none, /SALE INVOICE/); // title pill stays
});

test('renderer: toggles on a standard base can ADD code/batch detail', () => {
  const html = renderInvoiceHtml({
    doc,
    setting: {
      ...baseSetting,
      print_custom_templates_json: JSON.stringify([{
        id: 'custom:full', name: 'Full', base: 'standard',
        options: { showCode: true, detailLevel: 'full' },
      }]),
    },
    template: 'custom:full', paper: 'thermal', isSample: false,
  });
  assert.match(html, /Code: SKU-1042/);
  assert.match(html, /after meal/);
});

test('dim fix: every template is pure #000, weight>=600, print-color-adjust, no gray', () => {
  const cases = [
    ...['standard', 'minimal', 'detailed', 'compact', 'bold', 'barcode']
      .map((t) => [t, baseSetting]),
    ['custom:counter-fast', settingWithCustom],
  ];
  for (const paper of ['thermal', 'a4']) {
    for (const [template, setting] of cases) {
      const html = renderInvoiceHtml({ doc, setting, template, paper, isSample: false });
      assert.match(html, /-webkit-print-color-adjust:exact;print-color-adjust:exact/, `${template} ${paper}`);
      assert.match(html, /body\{color:#000;font-weight:(600|800);?\}/, `${template} ${paper}`);
      assert.match(html, /h1,h2,h3,th\{font-weight:800;?\}/, `${template} ${paper}`);
      assert.doesNotMatch(html, /color:#(333|444|555|666|777|888|999|111|222)\b/, `${template} ${paper} gray text`);
      assert.doesNotMatch(html, /opacity\s*:/, `${template} ${paper} opacity`);
    }
  }
  // Header band: white bold on black.
  const bold = renderInvoiceHtml({ doc, setting: baseSetting, template: 'bold', paper: 'thermal', isSample: false });
  assert.match(bold, /class="print-band" style="background:#000;color:#fff/);
  // Contrast setting honoured, and band text stays white under it.
  const contrast = renderInvoiceHtml({
    doc, setting: { ...baseSetting, print_contrast_mode: 'extra_bold' },
    template: 'bold', paper: 'thermal', isSample: false,
  });
  assert.match(contrast, /font-weight:800!important/);
  assert.match(contrast, /\.print-band,\.print-band \*\{color:#fff!important/);
});

test('share PDF: custom def renders (base + footerNote), buffer is a PDF', async () => {
  const ctx = {
    setting: baseSetting, store_name: 'City Pharmacy', currency_symbol: 'Rs.',
    printDoc: {
      title: 'SALE INVOICE', docNo: 'SI-1', partyLabel: 'Customer',
      partyName: 'Muhammad Usman', meta: [['Date', '2026-12-13']],
      items: doc.items,
      totals: [['Gross', 'Rs. 1,990.00'], ['Item discount', '-Rs. 164.00'], ['Total', 'Rs. 1,826.00', true]],
      remarks: 'Keep refrigerated', staffLabel: 'Cashier', staffName: 'Admin',
    },
  };
  const buf = await buildSharePdfBuffer(
    { pdf_template: 'custom:counter-fast', custom_template: normalizeTemplateDef(customDef), paper_size: 'thermal' },
    ctx);
  assert.ok(Buffer.isBuffer(buf) && buf.length > 500);
  assert.equal(buf.subarray(0, 4).toString(), '%PDF');
});
