// FULL-test FIX phase frontend guards (2026-12-27): A-03 Online
// Orders in Distribution-only sidebar, A-04 Distribution settings
// tab hidden without entitlement, A-06/A-07/A-01 route guards,
// D-1 day-close UI guard, E-B7 no sample Urdu preview, Start-Empty
// copy, sidebar trial label, period policy PIN inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
} from '../../resources/js/utils/distribution.js';
import { NAV_SECTIONS } from '../../resources/js/utils/navigation.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const names = (sections) => sections.flatMap((s) => s.items.map((i) => i.name));

test('A-03: Distribution-only sidebar keeps Online Orders (city desk)', () => {
  // Simulate the city nav (Online Orders in Sales) on either tree.
  const sections = NAV_SECTIONS.map((s) => (s.key === 'sales'
    ? {
      ...s,
      items: [...s.items, {
        name: 'Online Orders', path: '/online-orders',
        permAny: ['customer_app.orders.view', 'customer_app.orders.manage'],
      }],
    }
    : s));
  const ctx = parseDistributionContext({
    business_mode: 'distribution', distribution_entitled: true,
  });
  const out = names(distributionNavSections(sections, ctx));
  assert.ok(out.includes('Online Orders'), out.join(','));
  assert.ok(out.includes('Distribution Invoices'));
  assert.ok(!out.includes('Sale Invoices'), 'retail counter hidden in distribution-only');
});

test('A-04: Distribution settings tab + search hidden without entitlement', () => {
  const src = read('resources/js/pages/Setting.jsx');
  assert.match(src, /distributionEntitled/);
  assert.match(src, /t\.id !== "distribution" \|\| distributionEntitled/);
  assert.match(src, /e\.tab !== "distribution" \|\| distributionEntitled/);
});

test('A-06/A-07/A-01: specific route guards, no distribution.view fallback', () => {
  const src = read('resources/js/routes/index.jsx');
  assert.doesNotMatch(src, /!has\(perm\) && !has\("distribution\.view"\)/);
  assert.match(src, /if \(!has\(perm\)\) return <Navigate to="\/dashboard"/);
  for (const [route, perm] of [
    ['/distribution/books', 'books.view'],
    ['/distribution/dead-stock', 'dead-stock.view'],
    ['/distribution/period-close', 'period.view'],
    ['/distribution/urdu-printing', 'urdu_print.view'],
    ['/distribution/help', 'sale-invoice.view'],
    ['/settings', 'setting.view'],
    ['/users/create', 'user.create'],
    ['/roles/create', 'role.create'],
    ['/access-control', 'user.view'],
    ['/data-management', 'backup.view'],
  ]) {
    const line = src.split('\n').find((l) => l.includes(`path="${route}"`));
    assert.ok(line && line.includes('PermGuard') && line.includes(perm),
      `${route} guarded by ${perm}: ${line}`);
  }
  // Paid distribution pages keep their specific perms.
  for (const perm of ['gatepass.view', 'schemes.view', 'claims.view',
    'recovery.view', 'distribution.reports.view', 'excel_pack.view']) {
    assert.ok(src.includes(`DistributionGuard perm="${perm}"`), perm);
  }
});

test('D-1/E-B7/Start-Empty/trial label/policy PIN UI guards', () => {
  const module2 = read('resources/js/pages/Distribution/Module2.jsx');
  assert.match(module2, /Counted cash cannot be less than 0/);
  assert.match(module2, /Number\(counted\) >= 0/);
  const module4 = read('resources/js/pages/Distribution/Module4.jsx');
  assert.doesNotMatch(module4, /URDU_SAMPLE|Sample Salesman|Sample Medical Store|SAMPLE-001/);
  assert.match(module4, /urduPreviewBase\(form\)/);
  assert.match(module4, /your shop details, blank amounts/);
  const module5 = read('resources/js/pages/Distribution/Module5.jsx');
  assert.match(module5, /counts\.companies \?\? 0\) > 0/);
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /addonStatus === "trial"/);
  assert.match(sidebar, /Free trial/);
  const setting = read('resources/js/components/settings/DistributionModule4Setting.jsx');
  assert.match(setting, /period-lock-policy-pin/);
  assert.match(setting, /period-lock-policy-reason/);
  const form = read('resources/js/components/settings/settingsForm.js');
  assert.match(form, /period_lock_policy_pin/);
});

test('A-05: sidebar aliases are real seeded permissions only', () => {
  const nav = read('resources/js/utils/navigation.js');
  for (const dead of ['"user-demand.view"', '"party-credit.view"',
    '"payroll.view"', '"employee.view"', '"data-management.view"']) {
    assert.ok(!nav.includes(dead), dead);
  }
  const search = read('resources/js/components/PageSearchModal.jsx');
  assert.ok(!search.includes('"purchase-returns.view"'));
});
