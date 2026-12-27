// Malik 2026-12-27: 200-300 product invoices must stay fast.
// Window math for virtualized invoice grids.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { computeWindow, windowForIndex, indexInWindow, VIRTUAL_ROW_THRESHOLD } from '../../resources/js/utils/virtualRows.js';

const read = (p) => fs.readFileSync(new URL('../../' + p, import.meta.url), 'utf8');

test('small invoices render all rows exactly as before', () => {
  for (const count of [1, 50, VIRTUAL_ROW_THRESHOLD]) {
    const w = computeWindow({ count, scrollTop: 500, viewportHeight: 600, rowHeight: 44 });
    assert.deepEqual(w, { start: 0, end: count, topSpacer: 0, bottomSpacer: 0, virtualized: false });
  }
});

test('300 rows: window is a small slice, spacers preserve total height', () => {
  const w = computeWindow({ count: 300, scrollTop: 0, viewportHeight: 500, rowHeight: 44 });
  assert.equal(w.virtualized, true);
  assert.equal(w.start, 0);
  assert.ok(w.end - w.start <= 45, `window ${w.end - w.start}`);
  assert.equal(w.topSpacer + (w.end - w.start) * 44 + w.bottomSpacer, 300 * 44);
});

test('scrolled to bottom: last row mounted, window size stable', () => {
  const w = computeWindow({ count: 300, scrollTop: 300 * 44 - 500, viewportHeight: 500, rowHeight: 44 });
  assert.equal(w.end, 300);
  assert.ok(indexInWindow(w, 299));
  assert.ok(w.end - w.start >= 35);
  assert.equal(w.topSpacer + (w.end - w.start) * 44 + w.bottomSpacer, 300 * 44);
});

test('windowForIndex mounts target with neighbours both sides', () => {
  for (const index of [0, 1, 75, 150, 298, 299]) {
    const w = windowForIndex({ count: 300, index, rowHeight: 44, viewportHeight: 500 });
    assert.ok(indexInWindow(w, index), `index ${index} in ${w.start}-${w.end}`);
    if (index > 0) assert.ok(indexInWindow(w, index - 1));
    if (index < 299) assert.ok(indexInWindow(w, index + 1));
  }
});

test('every invoice form virtualizes its grid', () => {
  const forms = [
    'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx',
    'resources/js/pages/SaleReturn/SaleReturnForm.jsx',
    'resources/js/pages/PurchaseReturn/PurchaseReturnForm.jsx',
    'resources/js/pages/PurchaseOrders.jsx',
  ];
  for (const f of forms) {
    const src = read(f);
    assert.match(src, /useVirtualRows/, f);
    assert.match(src, /topSpacer/, f);
    assert.match(src, /bottomSpacer/, f);
    assert.match(src, /noteFocus/, f);
  }
});
