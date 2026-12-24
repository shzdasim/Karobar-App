// FBR frontend (2026-12-13): product FBR fields, shop defaults in
// Settings, honest FBR copy, 72h IRIS cancel guidance, invoice FBR strip.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  FBR_DEFAULT_SALE_TYPE, FBR_DEFAULT_RATE, FBR_DEFAULT_UOM,
  FBR_SALE_TYPE_OPTIONS, FBR_RATE_OPTIONS, fbrOptionsWithCurrent,
} from '../../resources/js/utils/fbrOptions.js';

const read = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('FBR defaults are the DI item strings', () => {
  assert.equal(FBR_DEFAULT_SALE_TYPE, 'Goods at standard rate (default)');
  assert.equal(FBR_DEFAULT_RATE, '18%');
  assert.equal(FBR_DEFAULT_UOM, 'Numbers, pieces, units');
  assert.ok(FBR_SALE_TYPE_OPTIONS.some((o) => o.value === 'Exempt goods'));
  assert.ok(FBR_RATE_OPTIONS.some((o) => o.value === '0%'));
  // unknown stored value is preserved, never silently rewritten
  const opts = fbrOptionsWithCurrent(FBR_RATE_OPTIONS, '17.5%');
  assert.equal(opts[0].value, '17.5%');
  assert.equal(fbrOptionsWithCurrent(FBR_RATE_OPTIONS, '18%'), FBR_RATE_OPTIONS);
});

test('ProductForm has hs_code + fbr saleType/rate/uom, blank = shop default', () => {
  const src = read('resources/js/pages/Products/ProductForm.jsx');
  for (const f of ['hs_code', 'fbr_sale_type', 'fbr_rate', 'fbr_uom']) {
    assert.match(src, new RegExp(`name="${f}"|name: "${f}"|${f}:`), f);
  }
  assert.match(src, /Leave blank to use the shop defaults/);
  assert.match(src, /hs_code: initialData\?\.hs_code/);
});

test('products route passes FBR fields through on create + update', () => {
  const src = read('server/src/routes/products.js');
  assert.equal((src.match(/'hs_code', 'fbr_sale_type', 'fbr_rate', 'fbr_uom'/g) || []).length, 2);
});

test('FBR settings: default saleType/rate/uom fields + honest copy + 72h IRIS', () => {
  const src = read('resources/js/components/settings/FbrSetting.jsx');
  for (const f of ['fbr_default_sale_type', 'fbr_default_rate', 'fbr_default_uom']) {
    assert.ok(src.includes(f), f);
  }
  assert.match(src, /72 hours/);
  assert.match(src, /iris\.fbr\.gov\.pk/);
  assert.match(src, /does <strong>not<\/strong> cancel it at FBR/);
  // false claims from the audit are gone
  assert.doesNotMatch(src, /once live sync is enabled/);
  assert.doesNotMatch(src, /makes no live FBR call yet/);
  assert.doesNotMatch(src, /No live FBR call is made by this check\./);
  assert.match(src, /only after FBR\s+accepts|Only after FBR/);
});

test('settings form loads + saves the FBR defaults (Finance Tax & FBR tab)', () => {
  const src = read('resources/js/components/settings/settingsForm.js');
  for (const f of ['fbr_default_sale_type', 'fbr_default_rate', 'fbr_default_uom']) {
    assert.ok((src.match(new RegExp(f, 'g')) || []).length >= 3, f);
  }
  const settings = read('server/src/routes/settings.js');
  for (const f of ['fbr_default_sale_type', 'fbr_default_rate', 'fbr_default_uom']) {
    assert.ok((settings.match(new RegExp(f, 'g')) || []).length >= 3, f);
  }
});

test('licence module copy is honest (no official stamp / PRAL claim)', () => {
  const src = read('server/src/services/licenseVerifier.js');
  assert.doesNotMatch(src, /Official FBR QR & Logo Receipt Stamp/);
  assert.doesNotMatch(src, /PRAL Real-Time Sync/);
  assert.match(src, /bring-your-own key/);
  assert.match(src, /once FBR accepts the invoice/);
});

test('Invoice Show: FBR status/number + sync/validate buttons', () => {
  const src = read('resources/js/pages/SaleInvoice/Show.jsx');
  assert.match(src, /fbr_invoice_number/);
  assert.match(src, /\/api\/fbr\/sale-invoices\/\$\{id\}\/sync/);
  assert.match(src, /\/api\/fbr\/sale-invoices\/\$\{id\}\/validate/);
  assert.match(src, /Sync to FBR/);
  assert.match(src, /Validate with FBR/);
});
