// Prototype 1 cleaned familiar sidebar (Malik approved 2026-12-17),
// nodejs tree: the menu is defined inline in ClassicSidebar.jsx and
// the Glass dock More groups in GlassBottomDock.jsx; shared matching
// rules (aliases, tab-aware active, legacy paths) live in
// utils/navigation.js. Familiar section names, daily hub pages split
// into their own ?tab= deep-link entries, no Online Orders here
// (City Pharmacy only).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isNavItemActive,
  navItemMatchesSearch,
  resolveNavPath,
} from '../../resources/js/utils/navigation.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
const dock = read('resources/js/components/GlassBottomDock.jsx');
const pageSearch = read('resources/js/components/PageSearchModal.jsx');

// name -> path pairs as written in a source file (first occurrence).
const namePaths = (src) => {
  const map = new Map();
  const re = /name: "([^"]+)",\s*\n?\s*path: "([^"]+)"/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (!map.has(m[1])) map.set(m[1], m[2]);
  }
  return map;
};

const SECTIONS = [
  'Sales', 'Purchases', 'Inventory', 'Customers & Pharmacy',
  'Field & Bookers', 'Finance & Ledgers', 'HR', 'Reports', 'System',
];

const EXPECTED = {
  'Barcode POS': '/sale-invoices/pos',
  'Sale Invoices': '/sale-invoices',
  'Wholesale Invoices': '/sale-invoices?tab=wholesale',
  'Live Billing': '/live-billing',
  'Sale Returns': '/sale-returns',
  'Purchase Invoices': '/purchase-invoices',
  'Purchase Orders': '/purchasing?tab=purchase-orders',
  'Smart Order Forecast': '/purchase-orders/forecast',
  'User Demands': '/purchasing?tab=user-demands',
  'Purchase Returns': '/purchase-returns',
  'Products': '/products',
  'Batches & Expiry': '/batches',
  'Suppliers': '/catalog-masters?tab=suppliers',
  'Brands & Categories': '/catalog-masters',
  'Barcode Labels': '/barcode-labels',
  'Stock Adjustments': '/stock-operations?tab=stock-adjustments',
  'Stocktake Sessions': '/stock-operations?tab=stocktake-sessions',
  'Quarantine & Disposal': '/stock-operations?tab=stock-disposals',
  'Home / Personal Use': '/home-use',
  'Customers': '/parties?tab=customers',
  'Doctors': '/parties?tab=doctors',
  'Refill Reminders': '/refills',
  'WhatsApp Inbox': '/whatsapp',
  'Bookers': '/bookers',
  'Trade Schemes': '/trade-schemes',
  'Customer Ledger': '/customer-ledger',
  'Supplier Ledger': '/supplier-ledger',
  'Cash & Bank': '/finance?tab=accounts',
  'Cash Drawer': '/finance?tab=cash-drawer',
  'Payments': '/finance?tab=payments',
  'Expenses': '/finance?tab=expenses',
  'Party Credits': '/party-credits',
  'Insurance / TPA': '/insurance',
  'Accounting': '/finance?tab=accounting',
  'HR, Payroll & Commissions': '/hr-payroll',
  'Financial & Tax': '/reports/financial',
  'Sales, Purchases & Returns': '/reports/sales-purchases',
  'Inventory & Stock': '/reports/inventory',
  'Settings': '/settings',
  'Users & Roles': '/access-control',
  'Backups & Data': '/data-management',
};

test('familiar sections in Prototype 1 order in sidebar and dock', () => {
  for (const [label, src] of [['sidebar', sidebar], ['dock', dock]]) {
    // lastIndexOf: the dock pill also has a "Reports" main item before
    // the More groups.
    const positions = SECTIONS.map((name) => src.lastIndexOf(`name: "${name}"`));
    positions.forEach((pos, i) => assert.ok(pos >= 0, `${label} section ${SECTIONS[i]}`));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions,
      `${label} sections in order`);
  }
  // Merged hub entries / old scattered sections are gone.
  for (const gone of ['Items & Masters', 'Bookers & Schemes', 'Invoices & Returns',
    'Stock & Finance', 'Catalog & Suppliers', 'Customers & Doctors',
    'Purchasing & Demands', 'Finance & Accounting', 'Barcode Studio',
    'Stock Operations', 'Online Orders']) {
    assert.ok(!sidebar.includes(`name: "${gone}"`), `sidebar: ${gone} gone`);
    assert.ok(!dock.includes(`name: "${gone}"`), `dock: ${gone} gone`);
  }
});

test('daily hub pages split into their own deep-link entries', () => {
  const items = namePaths(sidebar);
  for (const [name, p] of Object.entries(EXPECTED)) {
    assert.equal(items.get(name), p, `sidebar ${name}`);
  }
  // Wholesale entry only when the wholesale sale system is on.
  assert.match(sidebar, /\.\.\.\(hasWholesale/);
  assert.match(dock, /requiresWholesale: true/);
  assert.match(dock, /item\.requiresWholesale && !hasWholesale/);
  // Quick-create preserved, wholesale gets its own.
  assert.match(sidebar, /quickCreatePath: "\/sale-invoices\/create\/retail"/);
  assert.match(sidebar, /quickCreatePath: "\/sale-invoices\/create\/wholesale"/);
  assert.match(sidebar, /quickCreatePath: "\/products\/create"/);
  // Permissions on split entries are the hub tab's own.
  assert.match(sidebar, /name: "Suppliers",[\s\S]{0,200}perm: "supplier\.view"/);
  assert.match(sidebar, /name: "Doctors",[\s\S]{0,200}perm: "doctor\.view"/);
  assert.match(sidebar, /name: "Cash & Bank",[\s\S]{0,200}perm: "account\.view"/);
  assert.match(sidebar, /name: "Smart Order Forecast",[\s\S]{0,200}perm: "purchase-order\.view"/);
});

test('dock More follows the same split registry', () => {
  const items = namePaths(dock);
  // Pill items keep their paths; Customers now deep-links its tab.
  assert.equal(items.get('Customers'), '/parties?tab=customers');
  for (const name of ['Wholesale Invoices', 'Purchase Orders',
    'Smart Order Forecast', 'Suppliers', 'Brands & Categories',
    'Barcode Labels', 'Stock Adjustments', 'Doctors', 'Cash & Bank',
    'Cash Drawer', 'Payments', 'Expenses', 'Accounting',
    'HR, Payroll & Commissions', 'Financial & Tax', 'Users & Roles',
    'Backups & Data', 'Batches & Expiry', 'Bookers']) {
    assert.equal(items.get(name), EXPECTED[name], `dock ${name}`);
  }
  assert.match(dock, /badge: "expiry"/);
  assert.match(dock, /dockItemMatches\(item, pathname, search\)/);
  assert.match(dock, /resolveNavPath/);
});

test('active highlight respects ?tab= on split hub entries', () => {
  const sale = {
    path: '/sale-invoices', activeTabs: [null, 'retail'],
    match: ['/sale-invoices'],
    exactExclude: ['/sale-invoices/pos', '/sale-invoices/create/wholesale'],
  };
  const wholesale = {
    path: '/sale-invoices?tab=wholesale', activeTabs: ['wholesale'],
    match: ['/wholesale-invoices', '/sale-invoices/create/wholesale'],
  };
  assert.equal(isNavItemActive(sale, '/sale-invoices'), true);
  assert.equal(isNavItemActive(sale, '/sale-invoices', '?tab=wholesale'), false);
  assert.equal(isNavItemActive(wholesale, '/sale-invoices', '?tab=wholesale'), true);
  assert.equal(isNavItemActive(wholesale, '/sale-invoices'), false);
  assert.equal(isNavItemActive(sale, '/sale-invoices/pos'), false);
  assert.equal(isNavItemActive(wholesale, '/sale-invoices/create/wholesale'), true);

  const finance = [
    { path: '/finance?tab=accounts', activeTabs: ['accounts'], match: ['/accounts'] },
    { path: '/finance?tab=cash-drawer', activeTabs: ['cash-drawer'], match: ['/cash-drawer'] },
    { path: '/finance?tab=payments', activeTabs: [null, 'payments'], match: ['/payments'] },
    { path: '/finance?tab=expenses', activeTabs: ['expenses'], match: ['/expenses'] },
    { path: '/finance?tab=accounting', activeTabs: ['accounting'], match: ['/accounting'] },
  ];
  for (const tab of ['accounts', 'cash-drawer', 'payments', 'expenses', 'accounting']) {
    assert.equal(
      finance.filter((i) => isNavItemActive(i, '/finance', `?tab=${tab}`)).length,
      1, `one finance entry lit for tab=${tab}`);
  }
  assert.equal(isNavItemActive(finance[2], '/finance'), true, 'default tab payments');

  const po = {
    path: '/purchasing?tab=purchase-orders', activeTabs: ['purchase-orders'],
    match: ['/purchase-orders'], exactExclude: ['/purchase-orders/forecast'],
  };
  assert.equal(isNavItemActive(po, '/purchase-orders/forecast'), false);
  assert.equal(isNavItemActive(po, '/purchasing', '?tab=purchase-orders'), true);
  // Sidebar/dock actually use the shared helper with the query string.
  assert.match(sidebar, /isNavItemActive\(item, pathname, search\)/);
});

test('sidebar search aliases: udhar/khata/expiry/tankhwah/supplier/wholesale/forecast', () => {
  for (const alias of ['"udhar"', '"khata"', '"expiry"', '"tankhwah"',
    '"supplier"', '"wholesale"', '"forecast"']) {
    assert.ok(sidebar.includes(alias), `sidebar alias ${alias}`);
  }
  assert.match(sidebar, /navItemMatchesSearch\(it, section\.name, q\)/);
  const ledger = { name: 'Customer Ledger', aliases: ['udhar', 'khata'] };
  assert.equal(navItemMatchesSearch(ledger, 'Finance & Ledgers', 'udhar'), true);
  assert.equal(navItemMatchesSearch(ledger, 'Finance & Ledgers', 'khata'), true);
  assert.equal(navItemMatchesSearch(ledger, 'Finance & Ledgers', 'tankhwah'), false);
  // Keyboard roving + scrollbar-follows-focus preserved.
  assert.match(sidebar, /rovingNextIndex/);
  assert.match(sidebar, /focusElement\(itemRefs\.current\[key\]\)/);
});

test('legacy starred/dock hub paths resolve to split entries', () => {
  assert.equal(resolveNavPath('/parties'), '/parties?tab=customers');
  assert.equal(resolveNavPath('/finance'), '/finance?tab=payments');
  assert.equal(resolveNavPath('/stock-operations'),
    '/stock-operations?tab=stock-adjustments');
  assert.equal(resolveNavPath('/purchasing'), '/purchasing?tab=user-demands');
  assert.equal(resolveNavPath('/products'), '/products');
  assert.match(sidebar, /resolveNavPath\(favPath\)/);
});

test('PageSearchModal aliases and split entries', () => {
  assert.match(pageSearch, /udhar udhaar khata/);
  assert.match(pageSearch, /tankhwah tankha/);
  assert.match(pageSearch, /name: "Smart Order Forecast"/);
  assert.match(pageSearch, /name: "Doctors"/);
  assert.match(pageSearch, /name: "Cash & Bank"/);
  assert.match(pageSearch, /name: "Barcode Labels"/);
  assert.match(pageSearch, /\/sale-invoices\?tab=wholesale/);
  assert.ok(!pageSearch.includes('name: "Online Orders"'),
    'Online Orders is City Pharmacy only');
});
