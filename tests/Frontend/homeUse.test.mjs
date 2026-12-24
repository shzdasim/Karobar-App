// Home / Personal Use frontend: pure helpers + static wiring
// (page route, sidebar, POS button, product row, settings card).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TREATMENT_LABELS, lineUnits, lineCostEstimate, needsPin, formatRs,
  normalizeConvertPreview,
} from '../../resources/js/utils/homeUse.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('line maths: pack+unit units, cost estimate, PIN rule', () => {
  assert.equal(lineUnits({ pack_qty: 2, unit_qty: 3 }, 10), 23);
  assert.equal(lineUnits({ pack_qty: 0, unit_qty: 5 }, 10), 5);
  assert.equal(lineCostEstimate({
    pack_qty: 1, unit_qty: 0,
    product: { pack_size: 10, avg_price: 45, unit_purchase_price: 50 },
  }), 450);
  assert.equal(needsPin(2250, 2000, false), true);
  assert.equal(needsPin(2000, 2000, false), false);
  assert.equal(needsPin(99999, 2000, true), false); // owner exempt
  assert.equal(formatRs(1234.5), 'Rs.1,234.50');
  assert.deepEqual(Object.keys(TREATMENT_LABELS).sort(),
    ['consumables', 'drawings', 'promotion', 'salary_advance', 'welfare']);
});

test('wiring: route, sidebar, POS, product row, settings, page tabs', () => {
  assert.match(read('resources/js/routes/index.jsx'), /path="\/home-use"/);
  assert.match(read('resources/js/utils/navigation.js'),
    /Home \/ Personal Use/);
  const pos = read('resources/js/pages/SaleInvoice/BarcodePos.jsx');
  assert.match(pos, /HomeUseQuickIssue/);
  assert.match(pos, />\s*Home Use\s*</);
  const products = read('resources/js/pages/Products/index.jsx');
  assert.match(products, /setHomeUseProduct\(p\)/);
  assert.match(products, /HomeUseQuickIssue/);
  assert.match(read('resources/js/components/settings/ModuleSettingsPanel.jsx'), /HomeUseSetting/);
  assert.match(read('resources/js/components/settings/settingsForm.js'), /home_issue_pin_threshold/);
  const page = read('resources/js/pages/HomeUse/index.jsx');
  for (const label of ['Monthly Report', 'Categories', 'Home Customer Migration', 'Quick Issue']) {
    assert.ok(page.includes(label), label);
  }
  const modal = read('resources/js/components/HomeUseQuickIssue.jsx');
  assert.match(modal, /\/api\/home-issues/);
  assert.match(modal, /Manager PIN/);
});

test('convert preview: money figures, controlled and PIN flags', () => {
  const p = normalizeConvertPreview({
    posted_number: 'SI-000123',
    customer: { name: 'Malik' },
    items: [
      { product_name: 'Panadol', quantity_units: 10, total_cost: 450, total_retail: 600 },
      { product_name: 'Controlled syrup', quantity: 1, cost_total: 300, retail_total: 500, controlled: true },
    ],
    total_cost: 750, bill_total: 1100, money_to_return: 400,
    outstanding_removed: 700, controlled: true, requires_pin: true,
  });
  assert.equal(p.invoiceNumber, 'SI-000123');
  assert.equal(p.customerName, 'Malik');
  assert.equal(p.items.length, 2);
  assert.equal(p.costTotal, 750);
  assert.equal(p.billTotal, 1100);
  assert.equal(p.moneyToReturn, 400);
  assert.equal(p.outstandingRemoved, 700);
  assert.equal(p.controlled, true);
  assert.equal(p.requiresPin, true);

  // Aliases + totals derived from items when the server omits them.
  const q = normalizeConvertPreview({ preview: {
    customer_name: 'Ammi',
    items: [{ name: 'Tea', qty: 2, cost: 100, amount: 160 }],
    refund_amount: 160, outstanding: 0,
  } });
  assert.equal(q.costTotal, 100);
  assert.equal(q.billTotal, 160);
  assert.equal(q.moneyToReturn, 160);
  assert.equal(q.controlled, false);
  assert.equal(q.requiresPin, false);
});

test('wiring: HomeUse tabs load safely; sale convert action + modal', () => {
  const page = read('resources/js/pages/HomeUse/index.jsx');
  // Regression: TABS used undefined HomeIcon and crashed the page.
  assert.match(page, /icon: HomeIssueIcon/);
  assert.doesNotMatch(page, /\bHomeIcon\b/);
  assert.match(page, /timeout: 20000/);
  assert.match(page, /TabLoadState/);
  assert.match(page, /Retry/);
  assert.match(page, /tabState\.issues\.loaded/);
  assert.match(page, /tabState\.migration\.loaded/);

  const modal = read('resources/js/components/ConvertSaleToHomeUseModal.jsx');
  assert.match(modal, /\/api\/home-issues\/meta/);
  assert.match(modal, /home-use-preview/);
  assert.match(modal, /convert-home-use/);
  assert.match(modal, /category_id: Number\(categoryId\)/);
  assert.match(modal, /person_name: personName\.trim\(\)/);
  assert.match(modal, /employee_id:/);
  assert.match(modal, /manager_pin: pin/);
  assert.match(modal, /requires_pin/);
  assert.match(modal, /Money to give back/);
  assert.match(modal, /Udhar \(outstanding\) removed/);
  assert.match(modal, /No change — items stay out of stock/);
  assert.match(modal, /timeout: 20000/);

  const list = read('resources/js/pages/SaleInvoice/Index.jsx');
  assert.match(list, /Make Personal \/ Home Use/);
  assert.match(list, /ConvertSaleToHomeUseModal/);
  assert.match(list, /home-issue\.create/);
  const show = read('resources/js/pages/SaleInvoice/Show.jsx');
  assert.match(show, /Make Personal \/ Home Use/);
  assert.match(show, /ConvertSaleToHomeUseModal/);
  assert.match(show, /home-issue\.manage/);
});
