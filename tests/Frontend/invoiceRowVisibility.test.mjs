// Malik 2026-12-27: last invoice row always visible (all invoice
// types), batch selection on last rows opens upward, not downward.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dropdownPlacement, ensureRowVisible } from '../../resources/js/utils/invoiceRowVisibility.js';

const read = (p) => fs.readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

test('placement: room below opens down, last row opens up', () => {
  // First row in a tall grid: plenty below.
  assert.equal(dropdownPlacement({
    inputTop: 300, inputBottom: 328, boundsTop: 214, boundsBottom: 686,
  }).direction, 'down');
  // Last row (purchase repro: input 570-596, container bottom 686,
  // menu 182px used to run to 778 and clip).
  const up = dropdownPlacement({
    inputTop: 570, inputBottom: 596, boundsTop: 214, boundsBottom: 686,
  });
  assert.equal(up.direction, 'up');
  assert.ok(up.maxHeight <= 208 && up.maxHeight >= 48);
  // Wholesale first row in a 109px grid (453-563, input 495-527):
  // menu clipped below, must open up.
  assert.equal(dropdownPlacement({
    inputTop: 495, inputBottom: 527, boundsTop: 453, boundsBottom: 563,
  }).direction, 'up');
  // Neither side fits fully: roomier side, clamped height.
  const tight = dropdownPlacement({
    inputTop: 400, inputBottom: 428, boundsTop: 300, boundsBottom: 500,
  });
  assert.equal(tight.direction, 'up');
  assert.ok(tight.maxHeight <= 96);
});

test('ensureRowVisible: scrolls grid so row clears sticky footer overlap', () => {
  // Container 214-686, sticky footer overlaps from 650, row at
  // 640-689 (under footer). Window bottom must be footer top.
  let scrollTop = 500;
  const container = {
    getBoundingClientRect: () => ({ top: 214, bottom: 686, height: 472 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ height: 40 }) }),
    get scrollTop() { return scrollTop; },
    set scrollTop(v) { scrollTop = v; },
  };
  let rowTop = 640;
  const row = { getBoundingClientRect: () => ({ top: rowTop + (500 - scrollTop), bottom: rowTop + 49 + (500 - scrollTop), height: 49 }) };
  globalThis.window = { innerHeight: 768, scrollBy() {} };
  globalThis.document = {
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 650, bottom: 728 }) }),
  };
  try {
    const ok = ensureRowVisible(container, row, { footerSelector: '.purchase-entry-footer' });
    assert.equal(ok, true);
    assert.ok(scrollTop > 500, 'grid scrolled down');
    assert.ok(row.getBoundingClientRect().bottom <= 650, 'row above footer');
  } finally {
    delete globalThis.window; delete globalThis.document;
  }
});

test('all invoice forms wire ensureRowVisible + batch drop-up', () => {
  const forms = [
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx',
    'resources/js/pages/SaleReturn/SaleReturnForm.jsx',
    'resources/js/pages/PurchaseReturn/PurchaseReturnForm.jsx',
  ];
  for (const f of forms) {
    const s = read(f);
    assert.match(s, /invoiceRowVisibility/, f);
    assert.match(s, /ensureRowVisible/, f);
  }
  const batch = read('resources/js/components/BatchSearchInput.jsx');
  assert.match(batch, /dropdownPlacement/);
  assert.match(batch, /bottom-full mb-1/);
  assert.match(batch, /data-batch-placement/);
  // Sale batch stays select-only (unchanged behaviour).
  assert.match(batch, /isSelectOnly/);
  assert.match(batch, /readOnly=\{isSelectOnly\}/);
  const css = read('resources/css/app.css');
  assert.match(css, /Invoice last-row visibility/);
  assert.match(css, /\.sale-entry-items, \.purchase-entry-items \{ min-height: 190px; \}/);
});
