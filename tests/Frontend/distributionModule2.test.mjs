// Distribution Module 2 — frontend shell: nav visibility per mode
// (Recovery/Claims/Group Reports distribution-only; Day/Cash Book +
// Dead Stock in both modes), settings catalog/search for the 11 new
// fields, claim-type parsing, routes/page-search/shortcuts wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections, parseClaimTypes,
  DEFAULT_CLAIM_TYPES, DISTRIBUTION_MODULE2_SETTINGS_FIELDS,
  DISTRIBUTION_MODULE3_SETTINGS_FIELDS,
  DISTRIBUTION_MODULE4_SETTINGS_FIELDS,
  DISTRIBUTION_MODULE5_SETTINGS_FIELDS,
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

test('nav: Retail hides Recovery/Claims/Group Reports, keeps Day Book + Dead Stock', () => {
  const nav = distributionNavSections(NAV_SECTIONS, retail);
  const n = names(nav);
  assert.ok(!n.includes('Recovery'));
  assert.ok(!n.includes('Company Claims'));
  assert.ok(!n.includes('Group Reports'));
  assert.ok(n.includes('Day Book & Cash Book'), 'books in retail');
  assert.ok(n.includes('Dead Stock'), 'dead stock in retail');
  assert.ok(!paths(nav).includes('/distribution/claims'));
  assert.ok(!paths(nav).includes('/distribution/recovery'));
});

test('nav: Both + Distribution show Recovery/Claims/Group Reports with perms + badge', () => {
  for (const ctx of [both, distOnly]) {
    const nav = distributionNavSections(NAV_SECTIONS, ctx);
    const items = nav.flatMap((s) => s.items);
    const byName = Object.fromEntries(items.map((i) => [i.name, i]));
    assert.equal(byName['Recovery'].path, '/distribution/recovery');
    assert.equal(byName['Recovery'].perm, 'recovery.view');
    assert.equal(byName['Company Claims'].path, '/distribution/claims');
    assert.equal(byName['Company Claims'].perm, 'claims.view');
    assert.equal(byName['Company Claims'].badge, 'claims');
    assert.equal(byName['Group Reports'].path, '/distribution/reports');
    assert.equal(byName['Group Reports'].perm, 'distribution.reports.view');
    assert.ok(byName['Day Book & Cash Book']);
    assert.ok(byName['Dead Stock']);
  }
});

test('claim types: defaults + editable parsing', () => {
  assert.deepEqual(DEFAULT_CLAIM_TYPES,
    ['Expiry', 'Damage', 'Rate Difference', 'Scheme', 'Shortage']);
  assert.deepEqual(parseClaimTypes(null), DEFAULT_CLAIM_TYPES);
  assert.deepEqual(parseClaimTypes('["Expiry","Transit Loss"]'), ['Expiry', 'Transit Loss']);
  assert.deepEqual(parseClaimTypes('Expiry, Damage'), ['Expiry', 'Damage']);
  assert.deepEqual(parseClaimTypes(['Expiry', 'Expiry', ' ']), ['Expiry']);
  assert.equal(DISTRIBUTION_MODULE2_SETTINGS_FIELDS.length, 11);
});

test('settings: Distribution tab holds 11 Module 2 fields exactly once; defaults approved', () => {
  const tab = SETTINGS_TABS.find((t) => t.id === 'distribution');
  assert.ok(tab, 'distribution tab exists');
  // Modules 3-5, Company Ledger, Block & Zone, Med Rep and Modules
  // 8-14 legitimately added fields to the same tab (51 total) — the
  // Module 2 contract is: its 11 fields present exactly once, no
  // duplicates anywhere on the tab (full-test A-10 stale exact-set).
  assert.equal(tab.fields.length, 51);
  assert.equal(new Set(tab.fields).size, tab.fields.length, 'no field twice on tab');
  for (const f of DISTRIBUTION_MODULE2_SETTINGS_FIELDS) {
    assert.equal(tab.fields.filter((x) => x === f).length, 1, `${f} on tab once`);
  }
  const grouped = Object.values(SETTINGS_FIELD_GROUPS).flat();
  for (const f of DISTRIBUTION_MODULE2_SETTINGS_FIELDS) {
    assert.equal(grouped.filter((x) => x === f).length, 1, `${f} grouped once`);
  }
  const d = defaultSettingsForm();
  assert.equal(d.distribution_claims_enabled, true);
  assert.equal(d.distribution_claim_approval_required, false);
  assert.deepEqual(d.distribution_claim_types, DEFAULT_CLAIM_TYPES);
  assert.equal(d.distribution_claim_expiry_window_days, 90);
  assert.equal(d.distribution_claim_settlement_default, 'credit_note');
  assert.equal(d.distribution_recovery_print_default, 'a4');
  assert.equal(d.distribution_recovery_urdu_headings, false);
  assert.equal(d.distribution_collection_allocation_default, 'oldest_first');
  assert.equal(d.distribution_dead_stock_days, 90);
  assert.equal(d.distribution_report_compare_default, 'previous_month');
});

test('settings: search (Alt+F/Ctrl+F index) finds layman terms', () => {
  const index = buildSettingsSearchIndex();
  for (const q of ['claim', 'expiry claim', 'recovery', 'udhar', 'dead stock',
    'day book', 'settlement', 'credit note', 'group report']) {
    const hits = searchSettings(q, index);
    assert.ok(hits.length > 0, `search "${q}" finds something`);
    assert.ok(hits.some((h) => h.tab === 'distribution'),
      `search "${q}" finds Distribution tab: ${JSON.stringify(hits.slice(0, 3))}`);
  }
});

test('settings: response mapping + form-data round-trip for Module 2 fields', () => {
  const mapped = mapSettingsResponse({
    distribution_claims_enabled: 1,
    distribution_claim_approval_required: 1,
    distribution_claim_types: '["Expiry","Transit Loss"]',
    distribution_claim_expiry_window_days: 60,
    distribution_claim_settlement_default: 'cash_received',
    distribution_recovery_print_default: 'thermal',
    distribution_recovery_urdu_headings: 1,
    distribution_recovery_show_zero_balance: 1,
    distribution_collection_allocation_default: 'manual',
    distribution_dead_stock_days: 120,
    distribution_report_compare_default: 'same_month_last_year',
  });
  assert.equal(mapped.distribution_claim_approval_required, true);
  assert.deepEqual(mapped.distribution_claim_types, ['Expiry', 'Transit Loss']);
  assert.equal(mapped.distribution_dead_stock_days, 120);
  const fd = buildSettingsFormData(mapped, DISTRIBUTION_MODULE2_SETTINGS_FIELDS);
  assert.equal(fd.get('distribution_claim_settlement_default'), 'cash_received');
  assert.equal(fd.get('distribution_recovery_print_default'), 'thermal');
  assert.deepEqual(JSON.parse(fd.get('distribution_claim_types')),
    ['Expiry', 'Transit Loss']);
});

test('routes + page search + shortcuts + widgets wiring present', () => {
  const routes = read('resources/js/routes/index.jsx');
  for (const p of ['/distribution/claims', '/distribution/recovery',
    '/distribution/reports', '/distribution/books', '/distribution/dead-stock']) {
    assert.ok(routes.includes(p), `route ${p}`);
  }
  const search = read('resources/js/components/PageSearchModal.jsx');
  for (const label of ['Company Claims', 'Recovery', 'Group Reports',
    'Day Book', 'Dead Stock']) {
    assert.ok(search.includes(label), `page search ${label}`);
  }
  const page = read('resources/js/pages/Distribution/Module2.jsx');
  assert.match(page, /ctrlKey.*altKey|altKey.*ctrlKey/s, 'Ctrl+Alt shortcuts');
  assert.ok(page.includes('DistributionWidgets'));
  const dash = read('resources/js/pages/Dashboard.jsx');
  assert.ok(dash.includes('DistributionWidgets'));
  const setting = read('resources/js/pages/Setting.jsx');
  assert.ok(setting.includes('DistributionModule2Setting'));
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.ok(sidebar.includes('/api/distribution/claims/summary'), 'claims badge poll');
});
