// Home / Personal Use frontend: pure helpers + static wiring
// (page route, sidebar, POS button, product row, settings card).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TREATMENT_LABELS, lineUnits, lineCostEstimate, needsPin, formatRs,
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
  assert.match(read('resources/js/components/sidebar-templates/ClassicSidebar.jsx'),
    /Home \/ Personal Use/);
  const pos = read('resources/js/pages/SaleInvoice/BarcodePos.jsx');
  assert.match(pos, /HomeUseQuickIssue/);
  assert.match(pos, />\s*Home Use\s*</);
  const products = read('resources/js/pages/Products/index.jsx');
  assert.match(products, /setHomeUseProduct\(p\)/);
  assert.match(products, /HomeUseQuickIssue/);
  assert.match(read('resources/js/pages/Setting.jsx'), /HomeUseSetting/);
  assert.match(read('resources/js/pages/Setting.jsx'), /home_issue_pin_threshold/);
  const page = read('resources/js/pages/HomeUse/index.jsx');
  for (const label of ['Monthly Report', 'Categories', 'Home Customer Migration', 'Quick Issue']) {
    assert.ok(page.includes(label), label);
  }
  const modal = read('resources/js/components/HomeUseQuickIssue.jsx');
  assert.match(modal, /\/api\/home-issues/);
  assert.match(modal, /Manager PIN/);
});
