// Modules 8-14 frontend: nav + Focus Panel/Alt+K aliases, pure
// helpers, page/route/settings wiring. Money/stock truth is covered
// by server/tests/modules8-14.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
} from '../../resources/js/utils/distribution.js';
import { NAV_SECTIONS } from '../../resources/js/utils/navigation.js';
import { assignDepartments, searchBloom } from '../../resources/js/utils/focusPanel.js';
import {
  MODULES814_TABS, normalizeShiftMode, normalizeBookMode, moveColumn,
  chequeStatusLabel, shiftStatusLabel,
} from '../../resources/js/utils/modules814.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const retail = parseDistributionContext(null);
const both = parseDistributionContext({ business_mode: 'both', distribution_entitled: 1 });

test('nav: seven module pages distribution-only with perms + aliases', () => {
  const retailItems = distributionNavSections(NAV_SECTIONS, retail)
    .flatMap((s) => s.items);
  for (const tab of MODULES814_TABS) {
    assert.ok(!retailItems.some((i) => i.path === tab.path),
      `${tab.name} hidden in retail`);
  }
  const sections = distributionNavSections(NAV_SECTIONS, both);
  const items = sections.flatMap((s) => s.items);
  for (const tab of MODULES814_TABS) {
    const item = items.find((i) => i.path === tab.path);
    assert.ok(item, `${tab.name} nav item`);
    assert.equal(item.name, tab.name);
    assert.equal(item.perm, tab.perm);
    assert.ok(item.aliases.length >= 3);
  }
  const bloom = assignDepartments(sections).flatMap((d) => d.items);
  const cases = [
    ['urdu report', '/distribution/urdu-reports'],
    ['excel format', '/distribution/excel-formats'],
    ['warranty', '/distribution/warranty'],
    ['cheque', '/distribution/cheques'],
    ['samples', '/distribution/samples'],
    ['z report', '/distribution/shifts'],
    ['invoice book', '/distribution/invoice-books'],
  ];
  for (const [query, expected] of cases) {
    const hits = searchBloom(bloom, query);
    assert.ok(hits.some((h) => h.path === expected),
      `bloom "${query}" finds ${expected}`);
  }
});

test('pure helpers: modes default Off, column move, labels', () => {
  assert.equal(normalizeShiftMode(undefined), 'off');
  assert.equal(normalizeShiftMode('ENFORCE'), 'enforce');
  assert.equal(normalizeShiftMode('bogus'), 'off');
  assert.equal(normalizeBookMode(undefined), 'off');
  assert.equal(normalizeBookMode('required'), 'required');
  const cols = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  assert.deepEqual(moveColumn(cols, 0, 1).map((c) => c.key), ['b', 'a', 'c']);
  assert.deepEqual(moveColumn(cols, 0, -1).map((c) => c.key), ['a', 'b', 'c']);
  assert.equal(chequeStatusLabel('bounced'), 'Bounced');
  assert.match(shiftStatusLabel('closed_pending_approval'), /approval/);
});

test('wiring: routes, pages, settings search fields', () => {
  const routes = read('resources/js/routes/index.jsx');
  for (const tab of MODULES814_TABS) {
    assert.ok(routes.includes(`path="${tab.path}"`), `${tab.path} route`);
    assert.ok(routes.includes(`perm="${tab.perm}"`), `${tab.perm} guard`);
  }
  const page = read('resources/js/pages/Distribution/Modules814.jsx');
  for (const name of ['UrduReportsPage', 'ExcelFormatsPage', 'WarrantyPage',
    'ChequesPage', 'SamplesPage', 'ShiftsPage', 'InvoiceBooksPage']) {
    assert.ok(page.includes(`export function ${name}`), name);
  }
  assert.match(page, /Ctrl\+Alt\+P/);
  const catalog = read('resources/js/components/settings/settingsCatalog.js');
  for (const field of ['shift_require_mode', 'invoice_book_mode',
    'cheque_bounce_charge', 'store_urdu_name', 'excel_formats_reminder_day']) {
    assert.ok(catalog.includes(field), `${field} in settings catalog/search`);
  }
  const search = read('resources/js/components/PageSearchModal.jsx');
  for (const tab of MODULES814_TABS) {
    assert.ok(search.includes(`path: "${tab.path}"`), `${tab.path} page search`);
  }
});
