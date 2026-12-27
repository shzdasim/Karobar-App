// Distribution Module 3 — frontend shell: Supply / Gatepass +
// Schemes & Rates nav visibility per mode (Retail hidden, Both
// Retail-first, after Salesmen & Routes before Recovery), settings
// catalog/search for the 13 new fields, routes/page-search/shortcuts/
// widgets wiring, layman labels, product search modal zero-diff.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
  DISTRIBUTION_MODULE3_SETTINGS_FIELDS,
} from '../../resources/js/utils/distribution.js';
import { NAV_SECTIONS } from '../../resources/js/utils/navigation.js';
import {
  SETTINGS_TABS, buildSettingsSearchIndex, searchSettings,
} from '../../resources/js/components/settings/settingsCatalog.js';
import {
  SETTINGS_FIELD_GROUPS, defaultSettingsForm, mapSettingsResponse,
  buildSettingsFormData,
} from '../../resources/js/components/settings/settingsForm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const names = (sections) => sections.flatMap((s) => s.items.map((i) => i.name));
const paths = (sections) => sections.flatMap((s) => s.items.map((i) => i.path));

const retail = parseDistributionContext(null);
const both = parseDistributionContext({ business_mode: 'both', distribution_entitled: 1 });
const distOnly = parseDistributionContext({ business_mode: 'distribution', distribution_entitled: 1 });

test('nav: Retail hides Supply / Gatepass + Schemes & Rates', () => {
  const nav = distributionNavSections(NAV_SECTIONS, retail);
  const n = names(nav);
  assert.ok(!n.includes('Supply / Gatepass'));
  assert.ok(!n.includes('Schemes & Rates'));
  assert.ok(!paths(nav).includes('/distribution/supply'));
  assert.ok(!paths(nav).includes('/distribution/schemes'));
});

test('nav: Both + Distribution show Module 3 after Salesmen, before Recovery', () => {
  for (const ctx of [both, distOnly]) {
    const nav = distributionNavSections(NAV_SECTIONS, ctx);
    const distSection = nav.find((s) => s.items.some((i) => i.name === 'Supply / Gatepass'));
    assert.ok(distSection, 'distribution section exists');
    const order = distSection.items.map((i) => i.name);
    const salesmen = order.indexOf('Salesmen & Routes');
    const supply = order.indexOf('Supply / Gatepass');
    const schemes = order.indexOf('Schemes & Rates');
    const recovery = order.indexOf('Recovery');
    assert.ok(salesmen >= 0 && supply > salesmen, `supply after salesmen: ${order}`);
    assert.ok(schemes === supply + 1, `schemes right after supply: ${order}`);
    assert.ok(recovery > schemes, `recovery after schemes: ${order}`);
    const items = nav.flatMap((s) => s.items);
    const byName = Object.fromEntries(items.map((i) => [i.name, i]));
    assert.equal(byName['Supply / Gatepass'].path, '/distribution/supply');
    assert.equal(byName['Supply / Gatepass'].perm, 'gatepass.view');
    assert.equal(byName['Supply / Gatepass'].badge, 'gatepass');
    assert.equal(byName['Schemes & Rates'].path, '/distribution/schemes');
    assert.equal(byName['Schemes & Rates'].perm, 'schemes.view');
    for (const alias of ['gatepass', 'challan', 'builty', 'freight']) {
      assert.ok(byName['Supply / Gatepass'].aliases.includes(alias), alias);
    }
    for (const alias of ['scheme', 'bonus', 'price list', 'rest bonus', 'late discount']) {
      assert.ok(byName['Schemes & Rates'].aliases.includes(alias), alias);
    }
  }
});

test('nav: Both stays Retail-first (retail sections before distribution)', () => {
  const nav = distributionNavSections(NAV_SECTIONS, both);
  const sectionIds = nav.map((s) => s.id || s.label || s.title);
  const distIdx = nav.findIndex((s) => s.items.some((i) => i.name === 'Supply / Gatepass'));
  assert.ok(distIdx > 0, `distribution not first in Both: ${sectionIds}`);
});

test('settings: Distribution tab holds 13 Module 3 fields exactly once; defaults approved', () => {
  assert.equal(DISTRIBUTION_MODULE3_SETTINGS_FIELDS.length, 13);
  const tab = SETTINGS_TABS.find((t) => t.id === 'distribution');
  assert.ok(tab, 'distribution tab exists');
  for (const f of DISTRIBUTION_MODULE3_SETTINGS_FIELDS) {
    assert.equal(tab.fields.filter((x) => x === f).length, 1, `${f} in tab once`);
  }
  const grouped = Object.values(SETTINGS_FIELD_GROUPS).flat();
  for (const f of DISTRIBUTION_MODULE3_SETTINGS_FIELDS) {
    assert.equal(grouped.filter((x) => x === f).length, 1, `${f} grouped once`);
  }
  const d = defaultSettingsForm();
  assert.equal(d.distribution_gatepass_enabled, true);
  assert.equal(d.distribution_gatepass_cartons_mode, 'warn');
  assert.equal(d.distribution_gatepass_freight_mode, 'warn');
  assert.equal(d.distribution_gatepass_number_prefix, 'GP');
  assert.equal(d.distribution_gatepass_number_next, 1);
  assert.equal(d.distribution_gatepass_print_a4_copies, 2);
  assert.equal(d.distribution_gatepass_print_thermal_copies, 1);
  assert.equal(d.distribution_schemes_enabled, true);
  assert.equal(d.distribution_scheme_auto_apply, true);
  assert.equal(d.distribution_scheme_approval_required, false);
  assert.equal(d.distribution_scheme_manual_override_permission, 'schemes.manual-override');
  assert.equal(d.distribution_scheme_rest_end_rule, 'carry_forward');
  assert.equal(d.distribution_late_discount_approval_required, true);
});

test('settings: search (Alt+F/Ctrl+F index) finds layman Module 3 terms', () => {
  const index = buildSettingsSearchIndex();
  for (const q of ['gatepass', 'challan', 'builty', 'freight', 'cartons',
    'scheme', 'bonus', 'rest bonus', 'late discount', 'manual rate',
    'price list', 'supply']) {
    const hits = searchSettings(q, index);
    assert.ok(hits.length > 0, `search "${q}" finds something`);
    assert.ok(hits.some((h) => h.tab === 'distribution'),
      `search "${q}" finds Distribution tab: ${JSON.stringify(hits.slice(0, 3))}`);
  }
});

test('settings: response mapping + form-data round-trip for Module 3 fields', () => {
  const mapped = mapSettingsResponse({
    distribution_gatepass_enabled: 1,
    distribution_gatepass_cartons_mode: 'enforce',
    distribution_gatepass_freight_mode: 'off',
    distribution_gatepass_number_prefix: 'GPX',
    distribution_gatepass_number_next: 42,
    distribution_gatepass_print_a4_copies: 3,
    distribution_gatepass_print_thermal_copies: 0,
    distribution_schemes_enabled: 1,
    distribution_scheme_auto_apply: 0,
    distribution_scheme_approval_required: 1,
    distribution_scheme_manual_override_permission: 'schemes.manual-override',
    distribution_scheme_rest_end_rule: 'give_discount',
    distribution_late_discount_approval_required: 0,
  });
  assert.equal(mapped.distribution_gatepass_cartons_mode, 'enforce');
  assert.equal(mapped.distribution_gatepass_number_next, 42);
  assert.equal(mapped.distribution_scheme_auto_apply, false);
  assert.equal(mapped.distribution_scheme_approval_required, true);
  assert.equal(mapped.distribution_scheme_rest_end_rule, 'give_discount');
  assert.equal(mapped.distribution_late_discount_approval_required, false);
  const fd = buildSettingsFormData(mapped, DISTRIBUTION_MODULE3_SETTINGS_FIELDS);
  assert.equal(fd.get('distribution_gatepass_cartons_mode'), 'enforce');
  assert.equal(fd.get('distribution_gatepass_print_a4_copies'), '3');
  assert.equal(fd.get('distribution_scheme_rest_end_rule'), 'give_discount');
  assert.equal(fd.get('distribution_late_discount_approval_required'), '0');
});

test('routes + page search + shortcuts + widgets + labels wiring present', () => {
  const routes = read('resources/js/routes/index.jsx');
  assert.ok(routes.includes('/distribution/supply'), 'supply route');
  assert.ok(routes.includes('/distribution/schemes'), 'schemes route');
  assert.ok(routes.includes('perm="gatepass.view"'), 'supply guard perm');
  assert.ok(routes.includes('perm="schemes.view"'), 'schemes guard perm');
  const search = read('resources/js/components/PageSearchModal.jsx');
  for (const label of ['Supply / Gatepass', 'Schemes & Rates']) {
    assert.ok(search.includes(label), `page search ${label}`);
  }
  const page = read('resources/js/pages/Distribution/Module3.jsx');
  assert.match(page, /ctrlKey.*altKey|altKey.*ctrlKey/s, 'Ctrl+Alt shortcuts');
  for (const label of [
    'Supply Board', 'New Gatepass', 'Packing', 'Close Delivery',
    'Load Sheet', 'Backorders', 'Scheme Declarations',
    'Price List by Customer Type', 'Rest-Bonus Owed', 'Late Discount',
    'Scheme Report', 'We Pay', 'Customer Pays', 'Added in Invoice',
    'never re-deducts', 'oldest bill first',
  ]) {
    assert.ok(page.includes(label), `layman label ${label}`);
  }
  const widgets = read('resources/js/pages/Distribution/Module2.jsx');
  assert.ok(widgets.includes('Supplies today'), 'supply widget');
  assert.ok(widgets.includes('Gatepass pending'), 'pending widget');
  assert.ok(widgets.includes('Rest-bonus owed'), 'rest widget');
  const setting = read('resources/js/pages/Setting.jsx');
  assert.ok(setting.includes('DistributionModule3Setting'));
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.ok(sidebar.includes('/api/distribution/gatepasses/pending-count'),
    'gatepass badge poll');
  assert.ok(sidebar.includes('data-gatepass-badge'), 'gatepass badge render');
  const show = read('resources/js/pages/SaleInvoice/Show.jsx');
  assert.ok(show.includes('data-scheme-tag'), 'invoice scheme tag chips');
});

test('product search modal zero-diff vs Module 2 HEAD', () => {
  // Approved decision: product search modal UNCHANGED by Module 3.
  const diff = execFileSync('git', [
    'diff', 'HEAD', '--name-only', '--',
    'resources/js/components/ProductSearchInput.jsx',
    'resources/js/utils/productSearchCore.js',
  ], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(diff, '', `modal files changed: ${diff}`);
});
