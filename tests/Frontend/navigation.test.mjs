// Sidebar rearrangement (Malik, 2026-12-16): one shared menu
// definition (utils/navigation.js) drives ClassicSidebar and the
// Glass dock More menu. Scattered pages merged into their home
// section; Online Orders always visible in Sales & POS.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAV_SECTIONS, NAV_ALL_ITEMS, NAV_DEFAULT_EXPANDED } from '../../resources/js/utils/navigation.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const sectionOf = (p) => NAV_ALL_ITEMS.find((i) => i.path === p)?.sectionName;

test('sections in logical order', () => {
  assert.deepEqual(NAV_SECTIONS.map((s) => s.name), [
    'Sales & POS',
    'Inventory',
    'Purchases',
    'Customers & Pharmacy',
    'Field & Bookers',
    'Finance & Ledgers',
    'HR & Payroll',
    'Reports',
    'System',
  ]);
  assert.deepEqual(Object.keys(NAV_DEFAULT_EXPANDED).sort(),
    NAV_SECTIONS.map((s) => s.key).sort());
});

test('scattered pages merged into their home section', () => {
  assert.equal(sectionOf('/online-orders'), 'Sales & POS');
  assert.equal(sectionOf('/insurance'), 'Finance & Ledgers');
  assert.equal(sectionOf('/refills'), 'Customers & Pharmacy');
  assert.equal(sectionOf('/home-use'), 'Inventory');
  assert.equal(sectionOf('/trade-schemes'), 'Field & Bookers');
  assert.equal(sectionOf('/bookers'), 'Field & Bookers');
  assert.equal(sectionOf('/whatsapp'), 'Customers & Pharmacy');
  assert.equal(sectionOf('/hr-payroll'), 'HR & Payroll');
  assert.equal(sectionOf('/sale-returns'), 'Sales & POS');
  assert.equal(sectionOf('/purchase-returns'), 'Purchases');
  assert.equal(sectionOf('/purchase-invoices'), 'Purchases');
  assert.equal(sectionOf('/products'), 'Inventory');
  assert.equal(sectionOf('/settings'), 'System');
});

test('no route lost, no duplicates, every item permission-gated', () => {
  const expected = [
    '/sale-invoices/pos', '/sale-invoices', '/online-orders', '/live-billing',
    '/sale-returns', '/products', '/batches', '/catalog-masters',
    '/barcode-labels', '/stock-operations', '/home-use', '/purchase-invoices',
    '/purchasing', '/purchase-returns', '/parties', '/refills', '/whatsapp',
    '/bookers', '/trade-schemes', '/customer-ledger', '/supplier-ledger',
    '/finance', '/party-credits', '/insurance', '/hr-payroll',
    '/reports/financial', '/reports/sales-purchases', '/reports/inventory',
    '/settings', '/access-control', '/data-management',
  ];
  assert.deepEqual(NAV_ALL_ITEMS.map((i) => i.path).sort(), [...expected].sort());
  assert.equal(new Set(NAV_ALL_ITEMS.map((i) => i.path)).size, NAV_ALL_ITEMS.length);
  for (const item of NAV_ALL_ITEMS) {
    assert.ok(item.perm || item.permAny?.length, `${item.path} has a permission`);
    assert.ok(item.icon, `${item.path} has an icon name`);
  }
  // Badges preserved.
  assert.equal(NAV_ALL_ITEMS.find((i) => i.path === '/online-orders').badge, 'onlineOrders');
  assert.equal(NAV_ALL_ITEMS.find((i) => i.path === '/batches').badge, 'expiry');
  assert.equal(NAV_ALL_ITEMS.find((i) => i.path === '/whatsapp').badge, 'whatsapp');
});

test('sidebar and Glass dock More both render the shared definition', () => {
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /from "@\/utils\/navigation\.js"/);
  assert.match(sidebar, /NAV_SECTIONS\.map/);
  assert.ok(!sidebar.includes('Bookers & Schemes'), 'old scattered section gone');
  const dock = read('resources/js/components/GlassBottomDock.jsx');
  assert.match(dock, /from "@\/utils\/navigation\.js"/);
  assert.match(dock, /NAV_SECTIONS\.map/);
  assert.ok(!dock.includes('Bookers & Schemes'), 'dock old section gone');
  assert.match(dock, /useCustomerAppOrders/, 'dock owns online-orders badge poll');
});

test('Online Orders entry always visible; OFF only zeroes badge', () => {
  const hook = read('resources/js/hooks/useCustomerAppOrders.js');
  assert.match(hook, /showNav: !permsLoading && canView,/);
  assert.match(hook, /openCount: enabled === false \? 0 : openCount/);
  const desk = read('resources/js/pages/CustomerApp/OnlineOrders.jsx');
  assert.match(desk, /Customer ordering is OFF/);
});
