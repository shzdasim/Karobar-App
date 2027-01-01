// Distribution Module 5 — frontend shell: add-on card in Settings →
// License (no hardcoded price), trial/start-empty/setup/help/go-live
// routes + nav (non-buyer menus hidden, Help always), settings
// catalog/search for the 3 new fields (blank defaults), expiry
// warning copy 30/7/1, Urdu RTL help, product search modal zero-diff.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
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
import {
  normalizeAddonStatus, expiryWarningText, trialDayText,
  whatsappRequestLink, filterHelpTopics, nextWizardStep,
} from '../../resources/js/utils/module5.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const names = (sections) => sections.flatMap((s) => s.items.map((i) => i.name));
const byName = (sections) => Object.fromEntries(
  sections.flatMap((s) => s.items).map((i) => [i.name, i]));

const retail = parseDistributionContext(null);
const trial = parseDistributionContext({
  business_mode: 'both', distribution_entitled: 1,
  distribution_addon_status: 'trial', distribution_can_write: 1,
  distribution_trial: { day: 6, of_days: 30 },
});
const readOnly = parseDistributionContext({
  business_mode: 'both', distribution_entitled: 1,
  distribution_addon_status: 'read_only', distribution_can_write: 0,
  distribution_read_only: 1,
});

test('nav: non-buyer distribution menus hidden; Help always; trial/read-only keep menus', () => {
  const retailNav = distributionNavSections(NAV_SECTIONS, retail);
  for (const hidden of ['Towns, Blocks & Zones', 'Salesmen & Routes', 'Supply / Gatepass',
    'Company Claims', 'Schemes & Rates', 'Recovery', 'Group Reports',
    'Companies (Principals)', 'Principal Excel Pack', 'Start Empty']) {
    assert.ok(!names(retailNav).includes(hidden), `${hidden} hidden for non-buyer`);
  }
  assert.ok(names(retailNav).includes('Help & Training'), 'help always visible');
  for (const ctx of [trial, readOnly]) {
    const items = byName(distributionNavSections(NAV_SECTIONS, ctx));
    assert.equal(items['Start Empty'].path, '/distribution/start-empty');
    assert.ok(items['Towns, Blocks & Zones'], 'menus stay in trial/read-only');
    assert.ok(items['Help & Training']);
  }
  assert.equal(trial.addonStatus, 'trial');
  assert.equal(trial.canWriteDistribution, true);
  assert.equal(readOnly.distributionReadOnly, true);
  assert.equal(readOnly.canWriteDistribution, false);
  assert.equal(readOnly.hasDistribution, true, 'read-only menus stay');
});

test('settings: 3 Module 5 fields exactly once; blank defaults; search finds them', () => {
  assert.equal(DISTRIBUTION_MODULE5_SETTINGS_FIELDS.length, 3);
  const grouped = Object.values(SETTINGS_FIELD_GROUPS).flat();
  const tabbed = SETTINGS_TABS.flatMap((t) => t.fields);
  for (const f of DISTRIBUTION_MODULE5_SETTINGS_FIELDS) {
    assert.equal(grouped.filter((x) => x === f).length, 1, `${f} grouped once`);
    assert.equal(tabbed.filter((x) => x === f).length, 1, `${f} in one tab once`);
  }
  const distTab = SETTINGS_TABS.find((t) => t.id === 'distribution');
  for (const f of DISTRIBUTION_MODULE5_SETTINGS_FIELDS) {
    assert.ok(distTab.fields.includes(f), `${f} in distribution tab`);
  }
  const d = defaultSettingsForm();
  assert.equal(d.distribution_request_whatsapp_number, '');
  assert.equal(d.distribution_request_whatsapp_message, '');
  assert.equal(d.distribution_help_language, 'english');
  const index = buildSettingsSearchIndex();
  for (const q of ['trial', 'whatsapp request', 'help urdu', 'licence renewal']) {
    assert.ok(searchSettings(q, index).length > 0, `search "${q}"`);
  }
  const mapped = mapSettingsResponse({
    distribution_request_whatsapp_number: '+92 300 1234567',
    distribution_help_language: 'urdu',
  });
  assert.equal(mapped.distribution_help_language, 'urdu');
  const fd = buildSettingsFormData(mapped, DISTRIBUTION_MODULE5_SETTINGS_FIELDS);
  assert.equal(fd.get('distribution_help_language'), 'urdu');
  assert.equal(fd.get('distribution_request_whatsapp_number'), '+92 300 1234567');
});

test('pure: warning copy, trial day, whatsapp blank-safe, wizard steps, help filter', () => {
  assert.equal(normalizeAddonStatus('bogus'), 'not_included');
  assert.match(expiryWarningText({ status: 'active', daysLeft: 30, warningLevel: 30 }), /30 days/);
  assert.match(expiryWarningText({ status: 'active', daysLeft: 7, warningLevel: 7 }), /7 days/);
  assert.match(expiryWarningText({ status: 'trial', daysLeft: 1, warningLevel: 1 }), /Free trial ends in 1 day/);
  assert.equal(expiryWarningText({ status: 'active', daysLeft: 31, warningLevel: null }), null);
  assert.match(expiryWarningText({ status: 'grace' }), /grace/);
  assert.match(expiryWarningText({ status: 'read_only' }), /collect old dues/);
  assert.equal(trialDayText({ day: 6, of_days: 30 }), 'Trial day 6 of 30');
  assert.equal(whatsappRequestLink({}), null);
  const link = whatsappRequestLink({ number: '+92 300 1234567', shopName: 'My Shop' });
  assert.ok(link.startsWith('https://wa.me/923001234567?text='));
  assert.ok(!/Rs\.?\s*\d/.test(decodeURIComponent(link)), 'no price in request');
  assert.equal(nextWizardStep('business_mode', 1), 'towns_salesmen');
  assert.equal(nextWizardStep('done', 1), 'done');
  assert.equal(nextWizardStep('done', -1), 'opening_balances');
  const topics = [
    { id: 'claims', title: 'Claims', title_ur: 'کلیم', keywords: 'claim کلیم' },
    { id: 'bill', title: 'Bill', title_ur: 'بل', keywords: 'bill بل' },
  ];
  assert.deepEqual(filterHelpTopics(topics, 'کلیم').map((t) => t.id), ['claims']);
  assert.deepEqual(filterHelpTopics(topics, 'bill').map((t) => t.id), ['bill']);
});

test('wiring: licence card, dashboard banner, routes, settings component, Urdu RTL', () => {
  const license = read('resources/js/components/settings/LicenseSetting.jsx');
  assert.ok(license.includes('DistributionAddonCard'));
  const dash = read('resources/js/pages/Dashboard.jsx');
  assert.ok(dash.includes('DistributionAddonBanner'));
  const routes = read('resources/js/routes/index.jsx');
  for (const route of ['/distribution/start-empty', '/distribution/setup',
    '/distribution/go-live', '/distribution/help']) {
    assert.ok(routes.includes(route), route);
  }
  assert.ok(routes.includes('<DistributionGuard><DistributionStartEmpty />'));
  assert.ok(routes.includes('<PermGuard permAny={["sale-invoice.view", "distribution.view", "setting.view"]}><DistributionHelp /></PermGuard>'), 'help readable without add-on, permission-gated (fix A-07)');
  const page = read('resources/js/pages/Distribution/Module5.jsx');
  for (const needle of ['Start Empty — Your Data Only', 'Pre-loaded sample data',
    'Never shipped — by design', 'Trial rules — your data',
    'Distribution Setup Wizard', 'Skip this step', 'Save &amp; finish later',
    'Help &amp; Training', 'dir={urdu ? "rtl" : "ltr"}',
    'Is the Distribution add-on on your licence?',
    'Go-Live Checklist', 'Export my data',
    'Start 30-day free trial — your own data',
    'Request on WhatsApp', 'Booker app logins', 'Shared seats']) {
    assert.ok(page.includes(needle), needle);
  }
  const setting = read('resources/js/pages/Setting.jsx');
  assert.ok(setting.includes('DistributionModule5Setting'));
  // No hardcoded price / sample-data promise in customer UI.
  for (const src of [page, read('resources/js/utils/module5.js'),
    read('resources/js/components/settings/DistributionModule5Setting.jsx')]) {
    assert.ok(!/Rs\.?\s*\d{2,}/.test(src), 'no hardcoded price');
    assert.ok(!/demo data|sample customers|try with sample/i.test(src),
      'no sample-data promise');
  }
});

test('product search modal zero diff vs HEAD', () => {
  const changed = execFileSync('git', ['diff', '--name-only', 'HEAD'],
    { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  // Test files about the modal are not the modal; product code only.
  const modal = changed.filter((f) => /ProductSearch/i.test(f) && !f.startsWith('tests/'));
  assert.deepEqual(modal, [], `modal files changed: ${modal.join(', ')}`);
});
