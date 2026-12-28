// Prototype 1 cleaned familiar sidebar (Malik approved 2026-12-17):
// one shared menu definition (utils/navigation.js) drives
// ClassicSidebar (Glass dock removed with Graphite Signal). Familiar section
// names, daily hub pages split into their own ?tab= deep-link
// entries, search aliases, tab-aware active highlight. No Online
// Orders here (City Pharmacy customer app only).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NAV_SECTIONS,
  NAV_ALL_ITEMS,
  NAV_DEFAULT_EXPANDED,
  isNavItemActive,
  navItemMatchesSearch,
  resolveNavPath,
} from '../../resources/js/utils/navigation.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const byName = (name) => NAV_ALL_ITEMS.find((i) => i.name === name);
const sectionOf = (name) => byName(name)?.sectionName;

test('familiar sections in Prototype 1 order, no subtitles', () => {
  assert.deepEqual(NAV_SECTIONS.map((s) => s.name), [
    'Sales',
    'Purchases',
    'Inventory',
    'Customers & Pharmacy',
    'Field & Bookers',
    'Finance & Ledgers',
    'HR',
    'Reports',
    'Tools',
    'System',
  ]);
  assert.deepEqual(Object.keys(NAV_DEFAULT_EXPANDED).sort(),
    NAV_SECTIONS.map((s) => s.key).sort());
  for (const item of NAV_ALL_ITEMS) {
    assert.ok(!item.subtitle && !item.description, `${item.name} has no subtitle`);
  }
});

test('daily hub pages split into their own deep-link entries', () => {
  const expected = {
    'Wholesale Invoices': ['Sales', '/sale-invoices?tab=wholesale'],
    'Purchase Orders': ['Purchases', '/purchasing?tab=purchase-orders'],
    'Smart Order Forecast': ['Purchases', '/purchase-orders/forecast'],
    'User Demands': ['Purchases', '/purchasing?tab=user-demands'],
    'Suppliers': ['Inventory', '/catalog-masters?tab=suppliers'],
    'Brands & Categories': ['Inventory', '/catalog-masters'],
    'Barcode Labels': ['Inventory', '/barcode-labels'],
    'Stock Adjustments': ['Inventory', '/stock-operations?tab=stock-adjustments'],
    'Stocktake Sessions': ['Inventory', '/stock-operations?tab=stocktake-sessions'],
    'Quarantine & Disposal': ['Inventory', '/stock-operations?tab=stock-disposals'],
    'Customers': ['Customers & Pharmacy', '/parties?tab=customers'],
    'Doctors': ['Customers & Pharmacy', '/parties?tab=doctors'],
    'Cash & Bank': ['Finance & Ledgers', '/finance?tab=accounts'],
    'Cash Drawer': ['Finance & Ledgers', '/finance?tab=cash-drawer'],
    'Payments': ['Finance & Ledgers', '/finance?tab=payments'],
    'Expenses': ['Finance & Ledgers', '/finance?tab=expenses'],
    'Accounting': ['Finance & Ledgers', '/finance?tab=accounting'],
    'Insurance / TPA': ['Finance & Ledgers', '/insurance'],
    'Refill Reminders': ['Customers & Pharmacy', '/refills'],
    'Home / Personal Use': ['Inventory', '/home-use'],
    'Trade Schemes': ['Field & Bookers', '/trade-schemes'],
    'WhatsApp': ['Customers & Pharmacy', '/whatsapp'],
    'AI Assistant': ['System', '/ai-assistant'],
  };
  for (const [name, [section, p]] of Object.entries(expected)) {
    assert.equal(sectionOf(name), section, `${name} section`);
    assert.equal(byName(name)?.path, p, `${name} path`);
  }
  // Merged hub entries are gone.
  for (const gone of ['Catalog & Suppliers', 'Customers & Doctors',
    'Purchasing & Demands', 'Finance & Accounting', 'Barcode Studio',
    'Stock Operations']) {
    assert.ok(!byName(gone), `${gone} merged entry removed`);
  }
});

test('no route lost, no duplicates, every item permission-gated', () => {
  const expected = [
    '/sale-invoices/pos', '/sale-invoices', '/sale-invoices?tab=wholesale',
    '/live-billing', '/sale-returns',
    '/purchase-invoices', '/purchasing?tab=purchase-orders',
    '/purchase-orders/forecast', '/purchasing?tab=user-demands',
    '/purchase-returns', '/products', '/batches',
    '/catalog-masters?tab=suppliers', '/catalog-masters', '/barcode-labels',
    '/stock-operations?tab=stock-adjustments',
    '/stock-operations?tab=stocktake-sessions',
    '/stock-operations?tab=stock-disposals', '/home-use',
    '/parties?tab=customers', '/parties?tab=doctors', '/refills', '/whatsapp',
    '/bookers', '/trade-schemes', '/customer-ledger', '/supplier-ledger',
    '/finance?tab=accounts', '/finance?tab=cash-drawer',
    '/finance?tab=payments', '/finance?tab=expenses', '/party-credits',
    '/insurance', '/finance?tab=accounting', '/hr-payroll',
    '/reports/financial', '/reports/sales-purchases', '/reports/inventory',
    '/phone-upload', '/phone-upload/inbox',
    '/settings', '/access-control', '/data-management', '/ai-assistant',
    '/distribution/books', '/distribution/dead-stock',
    '/distribution/period-close', '/distribution/urdu-printing', '/distribution/help',
  ];
  assert.deepEqual(NAV_ALL_ITEMS.map((i) => i.path).sort(), [...expected].sort());
  assert.equal(new Set(NAV_ALL_ITEMS.map((i) => i.path)).size, NAV_ALL_ITEMS.length);
  for (const item of NAV_ALL_ITEMS) {
    assert.ok(item.perm || item.permAny?.length, `${item.path} has a permission`);
    assert.ok(item.icon, `${item.path} has an icon name`);
  }
  // Split entries carry the hub tab's own permission.
  assert.equal(byName('Suppliers').perm, 'supplier.view');
  assert.equal(byName('Doctors').perm, 'doctor.view');
  assert.equal(byName('Cash & Bank').perm, 'account.view');
  assert.equal(byName('Smart Order Forecast').perm, 'purchase-order.view');
  // Wholesale only when the wholesale sale system is on.
  assert.equal(byName('Wholesale Invoices').requiresWholesale, true);
  // Badges and quick-create preserved.
  assert.equal(byName('Batches & Expiry').badge, 'expiry');
  assert.equal(byName('WhatsApp').badge, 'whatsapp');
  assert.equal(byName('Upload Inbox').badge, 'phoneUpload');
  assert.equal(sectionOf('Phone Upload'), 'Tools');
  assert.equal(byName('Sale Invoices').quickCreatePath, '/sale-invoices/create/retail');
  assert.equal(byName('Wholesale Invoices').quickCreatePath, '/sale-invoices/create/wholesale');
  assert.equal(byName('Products').quickCreatePath, '/products/create');
});

test('active highlight respects ?tab= on split hub entries', () => {
  const active = (name, pathname, search = '') =>
    isNavItemActive(byName(name), pathname, search);
  // Sales hub: retail default vs wholesale tab.
  assert.equal(active('Sale Invoices', '/sale-invoices'), true);
  assert.equal(active('Sale Invoices', '/sale-invoices', '?tab=retail'), true);
  assert.equal(active('Sale Invoices', '/sale-invoices', '?tab=wholesale'), false);
  assert.equal(active('Wholesale Invoices', '/sale-invoices', '?tab=wholesale'), true);
  assert.equal(active('Wholesale Invoices', '/sale-invoices'), false);
  assert.equal(active('Sale Invoices', '/sale-invoices/pos'), false);
  assert.equal(active('Wholesale Invoices', '/sale-invoices/create/wholesale'), true);
  assert.equal(active('Sale Invoices', '/sale-invoices/42'), true);
  // Parties hub.
  assert.equal(active('Customers', '/parties'), true);
  assert.equal(active('Customers', '/parties', '?tab=doctors'), false);
  assert.equal(active('Doctors', '/parties', '?tab=doctors'), true);
  assert.equal(active('Doctors', '/doctors/3/edit'), true);
  // Finance hub: exactly one of the split entries lights up.
  const finance = ['Cash & Bank', 'Cash Drawer', 'Payments', 'Expenses', 'Accounting'];
  for (const tab of ['accounts', 'cash-drawer', 'payments', 'expenses', 'accounting']) {
    const lit = finance.filter((n) => active(n, '/finance', `?tab=${tab}`));
    assert.equal(lit.length, 1, `one finance entry lit for tab=${tab}`);
  }
  assert.equal(active('Payments', '/finance'), true, 'finance default tab is payments');
  // Catalog + stock + purchasing hubs.
  assert.equal(active('Brands & Categories', '/catalog-masters'), true);
  assert.equal(active('Brands & Categories', '/catalog-masters', '?tab=brands'), true);
  assert.equal(active('Suppliers', '/catalog-masters', '?tab=suppliers'), true);
  assert.equal(active('Brands & Categories', '/catalog-masters', '?tab=suppliers'), false);
  assert.equal(active('Stock Adjustments', '/stock-operations'), true);
  assert.equal(active('Stocktake Sessions', '/stock-operations', '?tab=stocktake-sessions'), true);
  assert.equal(active('Stock Adjustments', '/stock-operations', '?tab=stocktake-sessions'), false);
  assert.equal(active('Purchase Orders', '/purchasing', '?tab=purchase-orders'), true);
  assert.equal(active('User Demands', '/purchasing'), true);
  assert.equal(active('Purchase Orders', '/purchase-orders/forecast'), false);
  assert.equal(active('Smart Order Forecast', '/purchase-orders/forecast'), true);
  assert.equal(active('Purchase Orders', '/purchase-orders/9/edit'), true);
});

test('sidebar search aliases: udhar/khata/expiry/tankhwah/supplier/wholesale/forecast', () => {
  const hits = (q) => NAV_ALL_ITEMS
    .filter((i) => navItemMatchesSearch(i, i.sectionName, q))
    .map((i) => i.name);
  assert.ok(hits('udhar').includes('Customer Ledger'));
  assert.ok(hits('khata').includes('Customer Ledger'));
  assert.ok(hits('expiry').includes('Batches & Expiry'));
  // Plain-words HR label (2026-12-20 redesign) replaced
  // 'HR, Payroll & Commissions'; tankhwah alias still finds it.
  assert.ok(hits('tankhwah').includes('Employees, Salary & Advance Money'));
  assert.ok(hits('supplier').includes('Suppliers'));
  assert.ok(hits('wholesale').includes('Wholesale Invoices'));
  assert.ok(hits('forecast').includes('Smart Order Forecast'));
  assert.ok(hits('drawer').includes('Cash Drawer'));
});

test('legacy starred/dock hub paths resolve to split entries', () => {
  assert.equal(resolveNavPath('/parties'), '/parties?tab=customers');
  assert.equal(resolveNavPath('/finance'), '/finance?tab=payments');
  assert.equal(resolveNavPath('/stock-operations'),
    '/stock-operations?tab=stock-adjustments');
  assert.equal(resolveNavPath('/purchasing'), '/purchasing?tab=user-demands');
  assert.equal(resolveNavPath('/products'), '/products');
  assert.equal(resolveNavPath('/catalog-masters'), '/catalog-masters');
});

test('sidebar renders the shared definition (Glass dock removed)', () => {
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /from "@\/utils\/navigation\.js"/);
  assert.match(sidebar, /distributionNavSections\(NAV_SECTIONS, saleSystemCtx\)/);
  assert.match(sidebar, /isNavItemActive\(item, pathname, search\)/);
  assert.match(sidebar, /searchBloom\(pool, searchQuery/, 'bloom search over shared menu');
  assert.match(sidebar, /requiresWholesale/);
  // Keyboard roving + scrollbar-follows-focus preserved.
  assert.match(sidebar, /rovingNextIndex/);
  assert.match(sidebar, /focusElement\(itemRefs\.current\[key\]\)/);
  assert.ok(!sidebar.includes('Bookers & Schemes'), 'old scattered section gone');
  assert.throws(() => read('resources/js/components/GlassBottomDock.jsx'), 'glass dock removed');
});

test('PageSearchModal aliases and split entries', () => {
  const search = read('resources/js/components/PageSearchModal.jsx');
  assert.match(search, /udhar udhaar khata/);
  assert.match(search, /tankhwah tankha/);
  assert.match(search, /name: "Smart Order Forecast"/);
  assert.match(search, /name: "Doctors"/);
  assert.match(search, /name: "Cash & Bank"/);
  assert.match(search, /name: "Barcode Labels"/);
  assert.match(search, /\/sale-invoices\?tab=wholesale/);
});

test('no Online Orders in nodejs navigation (City Pharmacy only)', () => {
  assert.ok(!byName('Online Orders'), 'no Online Orders nav item');
  assert.ok(!NAV_ALL_ITEMS.some((i) => i.path === '/online-orders'
    || i.badge === 'onlineOrders'
    || (i.permAny || []).some((p) => p.startsWith('customer_app.'))),
  'no online-orders path/badge/permission');
  for (const rel of [
    'resources/js/utils/navigation.js',
    'resources/js/components/sidebar-templates/ClassicSidebar.jsx',
    'resources/js/components/PageSearchModal.jsx',
  ]) {
    const src = read(rel);
    assert.ok(!src.includes('Online Orders'), `${rel}: no Online Orders`);
    assert.ok(!src.includes('/online-orders'), `${rel}: no /online-orders`);
    assert.ok(!src.includes('useCustomerAppOrders'), `${rel}: no customer hook`);
    assert.ok(!src.includes('customer_app'), `${rel}: no customer_app perm`);
  }
});

test('catch-all route redirects unknown paths to the dashboard', () => {
  // Full-page test: an unknown/typo path rendered a blank page (no
  // catch-all). It must redirect to /dashboard (protected shell there
  // still bounces signed-out visitors to login).
  const routes = read('resources/js/routes/index.jsx');
  assert.match(routes, /<Route path="\*" element=\{<Navigate to="\/dashboard" replace \/>\} \/>/);
});
