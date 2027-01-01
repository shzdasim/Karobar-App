// Modules 4-7 reports frontend: nav + Focus Panel/Alt+K aliases,
// pure period/Urdu helpers, page/route wiring. Money truth is
// covered by server/tests/reports-modules4-7.test.mjs.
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
  REPORTS47_TABS, URDU_HEADINGS, heading, periodRanges, varianceLabel,
} from '../../resources/js/utils/reports47.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const retail = parseDistributionContext(null);
const both = parseDistributionContext({ business_mode: 'both', distribution_entitled: 1 });

test('nav: four report pages distribution-only with perms + aliases', () => {
  const retailItems = distributionNavSections(NAV_SECTIONS, retail)
    .flatMap((s) => s.items);
  for (const tab of REPORTS47_TABS) {
    assert.ok(!retailItems.some((i) => i.path === tab.path),
      `${tab.name} hidden in retail`);
  }
  const sections = distributionNavSections(NAV_SECTIONS, both);
  const items = sections.flatMap((s) => s.items);
  for (const tab of REPORTS47_TABS) {
    const item = items.find((i) => i.path === tab.path);
    assert.ok(item, `${tab.name} nav item`);
    assert.equal(item.name, tab.name);
    assert.equal(item.perm, tab.perm);
    assert.ok(item.aliases.length >= 3);
  }
  const bloom = assignDepartments(sections).flatMap((d) => d.items);
  const cases = [
    ['matrix', '/distribution/reports/matrix'],
    ['stopped buying', '/distribution/reports/matrix'],
    ['hidden discount', '/distribution/reports/scheme-cost'],
    ['period comparison', '/distribution/reports/compare'],
    ['retail vs wholesale', '/distribution/reports/mode-picture'],
  ];
  for (const [q, expected] of cases) {
    const hits = searchBloom(bloom, q);
    assert.ok(hits.some((i) => i.path === expected),
      `"${q}" -> ${hits.map((h) => h.path).join(', ')}`);
  }
  // All four land in the Distribution department.
  const depts = assignDepartments(sections);
  const dist = depts.find((d) => d.key === 'distribution');
  for (const tab of REPORTS47_TABS) {
    assert.ok(dist.items.some((i) => i.path === tab.path), tab.name);
  }
});

test('pure: period presets, variance label, Urdu headings', () => {
  assert.deepEqual(periodRanges({ preset: 'week', anchor: '2027-01-01' }).current,
    { from: '2026-12-28', to: '2027-01-03' });
  assert.deepEqual(periodRanges({ preset: 'month', anchor: '2027-01-15' }).previous,
    { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual(periodRanges({ preset: 'quarter', anchor: '2027-02-15' }).previous,
    { from: '2026-10-01', to: '2026-12-31' });
  assert.deepEqual(
    periodRanges({ preset: 'custom', from: '2024-02-01', to: '2024-02-29' }).previous,
    { from: '2024-01-03', to: '2024-01-31' });
  assert.equal(varianceLabel(12.34), '+12.3%');
  assert.equal(varianceLabel(-5), '-5.0%');
  assert.equal(varianceLabel(null), '—');
  assert.equal(heading('qty', 'Qty', true), URDU_HEADINGS.qty);
  assert.equal(heading('qty', 'Qty', false), 'Qty');
  assert.match(URDU_HEADINGS.hidden_discount, /[\u0600-\u06FF]/);
});

test('wiring: routes, guards, page exports, Alt+K search entries', () => {
  const routes = read('resources/js/routes/index.jsx');
  for (const tab of REPORTS47_TABS) {
    assert.ok(routes.includes(`path="${tab.path}"`), tab.path);
    assert.ok(routes.includes(`perm="${tab.perm}"`), tab.perm);
  }
  const page = read('resources/js/pages/Distribution/Reports47.jsx');
  for (const name of ['SalesMatrixPage', 'SchemeCostPage',
    'PeriodComparePage', 'ModePicturePage']) {
    assert.ok(page.includes(`export function ${name}`), name);
  }
  for (const slug of ['matrix', 'scheme-cost', 'compare', 'mode-picture']) {
    assert.ok(page.includes(`/api/distribution/reports/${slug}`), slug);
  }
  assert.ok(page.includes('Urdu headings'));
  assert.ok(page.includes('Stopped Buying'));
  assert.ok(page.includes('Rest Bonus Due'));
  const search = read('resources/js/components/PageSearchModal.jsx');
  for (const tab of REPORTS47_TABS) {
    assert.ok(search.includes(`path: "${tab.path}"`), tab.path);
    assert.ok(search.includes(`perm: "${tab.perm}"`), tab.perm);
  }
  // Product search modal function untouched by this module.
  assert.ok(!page.includes('ProductSearchModal'));
});
