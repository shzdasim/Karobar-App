// Focus Panel sidebar (Malik approved 2026-12-28): Daily pins +
// 7 departments + Alt+K bloom + evening halo, no icon spine.
// Grouping/pins/bloom/halo/mode logic is pure (utils/focusPanel.js)
// and proven here against the real navigation + distribution
// reshaping; rendering/keyboard wiring is asserted on the source.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAV_SECTIONS } from '../../resources/js/utils/navigation.js';
import {
  distributionNavSections,
  parseDistributionContext,
} from '../../resources/js/utils/distribution.js';
import {
  FOCUS_DEPARTMENTS,
  assignDepartments,
  defaultDailyPinPaths,
  resolveDailyPins,
  searchBloom,
  haloVisible,
  haloHour,
  modeSwitchState,
  dailyPinsStorageKey,
  DAILY_PIN_LIMIT,
} from '../../resources/js/utils/focusPanel.js';
import {
  buildSettingsSearchIndex,
  searchSettings,
} from '../../resources/js/components/settings/settingsCatalog.js';
import { SETTINGS_FIELD_GROUPS } from '../../resources/js/components/settings/settingsForm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const isCity = fs.existsSync(path.join(root, 'resources/js/pages/CustomerApp/OnlineOrders.jsx'));

const ctxFor = (mode, entitled) =>
  parseDistributionContext({
    business_mode: mode,
    distribution_entitled: entitled,
  });
const deptsFor = (mode, entitled = mode !== 'retail') =>
  assignDepartments(distributionNavSections(NAV_SECTIONS, ctxFor(mode, entitled)));

test('7 departments, every page exactly once, familiar names kept', () => {
  assert.deepEqual(FOCUS_DEPARTMENTS.map((d) => d.name), [
    'Sell & Counter', 'Stock & Purchase', 'Distribution',
    'Money & Ledgers', 'People & HR', 'Reports', 'Tools & System',
  ]);
  for (const mode of ['retail', 'both', 'distribution']) {
    const sections = distributionNavSections(NAV_SECTIONS, ctxFor(mode, mode !== 'retail'));
    const before = sections.flatMap((s) => s.items.map((i) => `${i.name}|${i.path}`));
    const depts = assignDepartments(sections);
    const after = depts.flatMap((d) => d.items.map((i) => `${i.name}|${i.path}`));
    assert.deepEqual([...after].sort(), [...before].sort(), `${mode}: no page lost/renamed/duplicated`);
    for (const d of depts) {
      assert.ok(d.items.length > 0, `${mode} ${d.name} not empty`);
      for (const i of d.items) assert.equal(i.deptName, d.name);
    }
  }
  const both = Object.fromEntries(deptsFor('both').map((d) => [d.key, d.items.map((i) => i.name)]));
  assert.ok(both.sell.includes('Sale Invoices (Retail)'));
  assert.ok(both.sell.includes('Distribution Invoices'));
  assert.ok(both.sell.includes('WhatsApp') && both.sell.includes('Cash Drawer'));
  assert.ok(both.stock.includes('Products') && both.stock.includes('Purchase Invoices'));
  assert.ok(both.stock.includes('Companies (Principals)'));
  assert.deepEqual(both.distribution, [
    'Customers', 'Towns, Blocks & Zones', 'Salesmen & Routes', 'Supply / Gatepass',
    'Schemes & Rates', 'Recovery', 'Company Claims', 'Company Ledger',
    'Med Reps & Doctors', 'SPO Orders', 'Group Reports', 'Sales Matrix',
    'Bonus & Hidden Discount', 'Period Comparison', 'Retail vs Wholesale',
    'Urdu Reports', 'Company Excel Formats', 'Warranty Splitting',
    'Cheque Register', 'Samples Register', 'Shift Sales',
    'Invoice Book Serials', 'Start Empty',
  ]);
  assert.ok(both.money.includes('Customer Ledger') && both.money.includes('Principal Excel Pack'));
  assert.ok(both.people.includes('Employees, Salary & Advance Money'));
  assert.ok(both.reports.includes('Dead Stock') && both.reports.includes('Urdu Printing'));
  assert.ok(both.tools.includes('Phone Upload') && both.tools.includes('Settings'));
  if (isCity) assert.ok(both.sell.includes('Online Orders'), 'city desk in Sell & Counter');
});

test('retail-only / non-buyer: no Distribution department, no teaser', () => {
  for (const [mode, entitled] of [['retail', false], ['retail', true], ['both', false], ['distribution', false]]) {
    const depts = deptsFor(mode, entitled);
    assert.ok(!depts.some((d) => d.key === 'distribution'), `${mode}/${entitled} no Distribution dept`);
    const names = depts.flatMap((d) => d.items.map((i) => i.name));
    assert.ok(!names.includes('Recovery') && !names.includes('Supply / Gatepass'));
  }
});

test('Daily defaults per mode; stored pins never auto-move or backfill', () => {
  assert.deepEqual(
    defaultDailyPinPaths({ businessMode: 'retail', hasWholesale: true }),
    ['/sale-invoices', '/sale-invoices?tab=wholesale', '/products',
     '/parties?tab=customers', '/purchase-invoices']);
  assert.deepEqual(
    defaultDailyPinPaths({ businessMode: 'retail', hasWholesale: false })[1],
    '/sale-invoices/pos');
  assert.deepEqual(
    defaultDailyPinPaths({ businessMode: 'both', hasDistribution: true, focus: 'retail' })[1],
    '/sale-invoices?tab=wholesale');
  assert.deepEqual(
    defaultDailyPinPaths({ businessMode: 'both', hasDistribution: true, focus: 'distribution' }),
    ['/sale-invoices?tab=wholesale', '/distribution/recovery', '/products',
     '/parties?tab=customers', '/purchase-invoices']);
  assert.deepEqual(
    defaultDailyPinPaths({ businessMode: 'distribution', hasDistribution: true })[1],
    '/distribution/recovery');

  const items = deptsFor('both').flatMap((d) => d.items);
  const defaults = defaultDailyPinPaths({ businessMode: 'both', hasDistribution: true, focus: 'retail' });
  assert.equal(resolveDailyPins(null, items, defaults).length, DAILY_PIN_LIMIT);
  // User list shown exactly (order kept, no top-up), permission-filtered.
  const mine = resolveDailyPins(['/products', '/settings', '/nope'], items, defaults);
  assert.deepEqual(mine.map((i) => i.path), ['/products', '/settings']);
  assert.deepEqual(resolveDailyPins([], items, defaults), [], 'unpin-all stays empty');
  // Permission-filtered defaults backfill to 5 from fallbacks.
  const few = items.filter((i) => !['/products', '/purchase-invoices'].includes(i.path));
  assert.equal(resolveDailyPins(null, few, defaults).length, DAILY_PIN_LIMIT);
  assert.equal(dailyPinsStorageKey(7), 'karobar_sidebar_daily_pins_v1:7');
});

test('bloom aliases: tankhwah/udhar/wasooli/challan/khata/expiry/maal khatam', () => {
  const items = deptsFor('both').flatMap((d) => d.items);
  const top = (q) => searchBloom(items, q)[0];
  assert.equal(top('tankhwah').name, 'Employees, Salary & Advance Money');
  assert.equal(top('tankhwah').deptName, 'People & HR');
  assert.ok(searchBloom(items, 'udhar').some((i) => i.name === 'Customer Ledger'));
  assert.equal(top('wasooli').name, 'Recovery');
  assert.equal(top('challan').name, 'Supply / Gatepass');
  assert.ok(searchBloom(items, 'khata').some((i) => i.name === 'Customer Ledger'));
  assert.equal(top('expiry').name, 'Batches & Expiry');
  assert.ok(searchBloom(items, 'maal khatam').some((i) => i.name === 'Dead Stock'));
  for (const hit of searchBloom(items, 'sale')) assert.ok(hit.deptName, 'dept shown per result');
  assert.deepEqual(searchBloom(items, 'zzzznope'), []);
});

test('mode switch: Both + entitled only, focus never bypasses licence', () => {
  assert.deepEqual(
    modeSwitchState({ businessMode: 'both', distributionEntitled: true, focus: 'retail' }),
    { show: true, focus: 'retail', hideDistributionDept: true });
  assert.equal(modeSwitchState({ businessMode: 'both', distributionEntitled: true }).focus, 'distribution');
  assert.equal(modeSwitchState({ businessMode: 'both', distributionEntitled: false }).show, false);
  assert.equal(modeSwitchState({ businessMode: 'retail', distributionEntitled: true }).show, false);
  const distOnly = modeSwitchState({ businessMode: 'distribution', distributionEntitled: true, focus: 'retail' });
  assert.equal(distOnly.show, false);
  assert.equal(distOnly.hideDistributionDept, false, 'distribution-only keeps its department');
});

test('evening halo: default on, 17:00-22:59, Settings field + search index', () => {
  assert.equal(haloVisible({ enabled: true, hour: 16 }), false);
  assert.equal(haloVisible({ enabled: true, hour: 17 }), true);
  assert.equal(haloVisible({ enabled: true, hour: 22 }), true);
  assert.equal(haloVisible({ enabled: true, hour: 23 }), false);
  assert.equal(haloVisible({ enabled: false, hour: 19 }), false);
  const storage = { getItem: () => '19' };
  assert.equal(haloHour(new Date(2026, 0, 1, 9), storage), 19, 'screenshot override');
  assert.equal(haloHour(new Date(2026, 0, 1, 9), { getItem: () => null }), 9);

  assert.ok(SETTINGS_FIELD_GROUPS.global.includes('sidebar_evening_halo_enabled'));
  const index = buildSettingsSearchIndex({ includeCity: isCity });
  const hits = searchSettings('evening halo', index);
  assert.ok(hits.some((h) => h.key === 'sidebar_evening_halo_enabled' && h.tab === 'navigation'),
    'Alt+F/Ctrl+F settings search finds the halo switch');
  const form = read('resources/js/components/settings/settingsForm.js');
  assert.match(form, /sidebar_evening_halo_enabled: true/, 'default ON');
  const theme = read('resources/js/components/settings/ThemeSetting.jsx');
  assert.match(theme, /Sidebar evening halo/);
  const backend = read('server/src/routes/settings.js');
  assert.match(backend, /sidebar_evening_halo_enabled: 1/, 'backend default ON');
  assert.match(backend, /\['sidebar_evening_halo_enabled', 'TINYINT\(1\) NOT NULL DEFAULT 1'\]/);
  assert.match(backend, /sidebar_evening_halo_enabled: Number\(s\.sidebar_evening_halo_enabled \?\? 1\)===1/,
    'sale-system exposes halo flag to the sidebar');
});

test('sidebar rendering: focus panel, bloom, keyboard, real badges only', () => {
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /assignDepartments\(permittedSections\)/);
  assert.match(sidebar, /distributionNavSections\(NAV_SECTIONS, saleSystemCtx\)/);
  assert.match(sidebar, /data-focus-mode-switch/);
  assert.match(sidebar, /data-business-mode-chip/, 'add-on status preserved');
  assert.match(sidebar, /data-focus-bloom/);
  assert.match(sidebar, /data-sidebar-filter/, '"/" filter input kept');
  assert.match(sidebar, /sidebar-bloom-open/);
  assert.match(sidebar, /closeBloom\(true\)/, 'Esc restores exact focus');
  assert.match(sidebar, /data-evening-halo/);
  assert.match(sidebar, /★ pinned by you/);
  assert.match(sidebar, /Daily is full/);
  assert.match(sidebar, /aria-expanded=\{isOpen\}/);
  assert.match(sidebar, /inert=\{!isOpen\}/, 'closed department inert');
  assert.match(sidebar, /e\.key === "ArrowRight"/);
  assert.match(sidebar, /e\.key === "ArrowLeft"/);
  assert.match(sidebar, /rovingNextIndex/);
  // Real queue badges only — existing polls, no invented counts.
  for (const src of [
    '/api/distribution/gatepasses/pending-count',
    '/api/distribution/claims/summary',
    '/api/phone-upload/waiting-count',
    'data-gatepass-badge', 'data-claims-badge', 'data-phone-upload-badge',
  ]) assert.ok(sidebar.includes(src), src);
  assert.ok(!sidebar.includes('useWhatsAppUnread'), 'WhatsApp poll stays Topbar-owned');
  // Product search modal untouched by this lane.
  assert.ok(!sidebar.includes('ProductSearchModal'));
  const css = read('resources/css/app.css');
  assert.match(css, /--sidebar-w-expanded: 266px/);
  assert.match(css, /@media \(max-width: 1100px\) \{\s*\.workspace-sidebar-expanded \{ width: 238px; \}/);
  assert.match(css, /\.focus-bloom \{[^}]*position: absolute/, 'bloom overlays, nothing below moves');
  assert.match(css, /\.focus-item-active::before/, 'active left bar');
  const global = read('resources/js/components/GlobalShortcuts.jsx');
  assert.match(global, /open-sidebar-bloom/, 'Alt+K blooms in sidebar');
  assert.match(global, /PageSearchModal/, 'fullscreen fallback modal kept');
  const layout = read('resources/js/layouts/DashboardLayout.jsx');
  assert.match(layout, /sidebar-bloom-open/);
  assert.match(layout, /close-sidebar-bloom/);
});

import { focusMainPage, schedulePageFocus } from '../../resources/js/utils/pageFocus.js';

// Minimal fake DOM for the page-focus shift (Malik 2026-12-28:
// after selecting a page in the bloom, focus leaves the search
// box and lands on the page so shortcuts work).
function fakeDom() {
  const main = {
    tag: 'main', attrs: {}, contains: (el) => el?.insideMain === true,
    hasAttribute(k) { return k in this.attrs; },
    setAttribute(k, v) { this.attrs[k] = v; },
    focus() { doc.activeElement = main; },
  };
  const search = { tag: 'input', closest: (s) => (s === '.workspace-sidebar' ? {} : null) };
  const doc = {
    body: { tag: 'body' }, activeElement: search,
    querySelector: (s) => (s === 'main.workspace-content' ? main : null),
  };
  return { doc, main, search };
}

test('page focus: selection shifts focus from search box to page', () => {
  const { doc, main, search } = fakeDom();
  assert.equal(focusMainPage({ doc, searchInput: search }), true);
  assert.equal(doc.activeElement, main, 'focus on page, not searchbar');
  assert.equal(main.attrs.tabindex, '-1');
});

test('page focus: never steals invoice autofocus or user-moved focus', () => {
  const a = fakeDom();
  const invoiceField = { tag: 'input', insideMain: true };
  a.doc.activeElement = invoiceField;
  focusMainPage({ doc: a.doc, searchInput: a.search });
  assert.equal(a.doc.activeElement, invoiceField, 'invoice field keeps focus');
  const b = fakeDom();
  const elsewhere = { tag: 'button', closest: () => null };
  b.doc.activeElement = elsewhere;
  assert.equal(focusMainPage({ doc: b.doc, searchInput: b.search }), false);
  assert.equal(b.doc.activeElement, elsewhere, 'user-moved focus untouched');
});

test('page focus: scheduled after render, cancellable on bloom reopen', () => {
  const { doc, main, search } = fakeDom();
  const timers = [];
  const win = {
    requestAnimationFrame: (fn) => { timers.push(fn); },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  };
  const cancel = schedulePageFocus({ doc, win, searchInput: search });
  cancel();
  timers.forEach((fn) => fn());
  assert.equal(doc.activeElement, search, 'cancelled shift does not steal');
  const timers2 = [];
  win.requestAnimationFrame = (fn) => { timers2.push(fn); };
  win.setTimeout = (fn) => { timers2.push(fn); return 1; };
  schedulePageFocus({ doc, win, searchInput: search });
  // double rAF: first frame queues second, second focuses
  timers2[0](); timers2[timers2.length - 1]();
  assert.equal(doc.activeElement, main);
});

test('page focus wiring: Enter + mouse select, Esc exact return kept', () => {
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /schedulePageFocus\(\{\s*searchInput: searchInputRef\.current/);
  assert.match(sidebar, /onClick=\{\(\) => openBloomResult\(item\)\}/, 'mouse click same path');
  assert.match(sidebar, /e\.key === "Enter"[\s\S]{0,120}openBloomResult/, 'Enter same path');
  assert.match(sidebar, /closeBloom\(true\)/, 'Esc restores exact focus');
  const layout = read('resources/js/layouts/DashboardLayout.jsx');
  assert.match(layout, /<main className="workspace-content" tabIndex=\{-1\} data-page-focus-target>/);
});
