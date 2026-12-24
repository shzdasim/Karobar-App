// Malik 2026-12-24 PO-receive field audit regressions (frontend half).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { recalcFooter } from '../../resources/js/Formula/PurchaseInvoice.js';

const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('partially received PO can receive the remainder from list and detail', () => {
  const src = read('resources/js/pages/PurchaseOrders.jsx');
  const hits = src.match(/\['ordered', 'partially_received'\]\.includes\((po|order)\.status\)/g) || [];
  assert.ok(hits.length >= 3, `expected >=3 partial-receive gates, got ${hits.length}`);
});

test('PO draft rows auto-fill product tax profile; saved rows untouched', () => {
  const src = read('resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx');
  assert.match(src, /applyProfile && productHasTaxProfile/);
  assert.match(src, /withTaxProfileSnapshot\(recalcItem\(item\), Boolean\(initialData\.purchase_order_id\)\)/);
});

test('Edit load preserves saved discount/tax amounts exactly (no % round-trip)', () => {
  const form = {
    items: [{ product_id: 1, unit_quantity: 1000, unit_bonus: 0, quantity: 1000,
      unit_purchase_price: 100, pack_size: 1, item_discount_percentage: 0,
      gst_rate: 0, further_rate: 0, adv_tax_rate: 0, fed_rate: 0, wht_rate: 0,
      unit_sale_price: 150, whole_sale_unit_price: 140 }],
    discount_percentage: 1.23, discount_amount: 1234,
    tax_percentage: 1.23, tax_amount: 1234, advance_tax_amount: 0,
  };
  const out = recalcFooter(form, 'init');
  assert.equal(Number(out.discount_amount), 1234, 'discount amount preserved');
  assert.equal(Number(out.tax_amount), 1234, 'legacy tax amount preserved');
  assert.equal(Number(out.total_amount), 100000, 'total unchanged on reopen');
});

test('no false User Demands claim on PO receive', () => {
  for (const p of ['resources/js/pages/PurchaseInvoice/Create.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx']) {
    assert.doesNotMatch(read(p), /undelivered added to User Demands/i, p);
  }
});
