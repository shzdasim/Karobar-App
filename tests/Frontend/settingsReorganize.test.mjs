// One comprehensive Settings page (Malik, 2026-12-27): every module
// setting is back in Settings, in top tabs as before, with a search
// bar that finds any setting. Module pages keep operations + a gear
// button deep-linking to their Settings tab; old module-tab URLs and
// old #hash links redirect to the right tab. Zero behaviour change:
// same components, keys, defaults, save APIs and permissions — the
// catalog (settingsCatalog.js) partitions the 153 grouped fields
// across tabs, each exactly once, and the search index covers them
// plus every outside-form setting.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SETTINGS_TABS, CITY_SETTINGS_TAB, EXTRA_SETTINGS, CITY_EXTRA_SETTINGS,
  buildSettingsSearchIndex, searchSettings, settingsTabs,
  OLD_SETTINGS_HASHES, OLD_MODULE_SETTINGS_ROUTES,
} from '../../resources/js/components/settings/settingsCatalog.js';
import { SETTINGS_FIELD_GROUPS } from '../../resources/js/components/settings/settingsForm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const setting = read('resources/js/pages/Setting.jsx');
const catalog = read('resources/js/components/settings/settingsCatalog.js');
const form = read('resources/js/components/settings/settingsForm.js');
const pharmacy = read('resources/js/components/settings/PharmacyClinicalSetting.jsx');
const isCity = fs.existsSync(path.join(root, 'resources/js/pages/CustomerApp/OnlineOrders.jsx'));

test('Settings: top tabs only, every module tab present', () => {
  assert.match(setting, /data-settings-top-tabs/);
  assert.match(setting, /aria-orientation="horizontal"/);
  assert.doesNotMatch(setting, /aria-orientation="vertical"/);
  assert.match(setting, /flexWrap: "nowrap", overflowX: "auto"/);
  assert.deepEqual(SETTINGS_TABS.map((t) => t.id), [
    'general', 'business-mode', 'distribution', 'sales', 'purchases', 'phone-upload', 'products', 'printing', 'whatsapp',
    'bookers', 'tax', 'smtp', 'ai', 'security', 'backup', 'navigation',
    'license', 'user-manual',
  ]);
  assert.equal(CITY_SETTINGS_TAB.id, 'customer-app');
  assert.deepEqual(CITY_SETTINGS_TAB.perms, ['customer_app.settings']);
  if (isCity) {
    assert.match(setting, /INCLUDE_CITY_CUSTOMER_APP = true/);
    assert.ok(settingsTabs({ includeCity: true }).some((t) => t.id === 'customer-app'));
  } else {
    assert.match(setting, /INCLUDE_CITY_CUSTOMER_APP = false/);
  }
  // Every section component renders exactly once, in Settings.
  for (const comp of [
    'GeneralSetting', 'SaleSystemSetting', 'LoyaltySetting', 'InsuranceSetting',
    'HomeUseSetting', 'PrinterSetting', 'DocumentSharingSetting',
    'PurchaseTaxFieldsSetting', 'PurchaseOcrSetting', 'PharmacyClinicalSetting',
    'RefillSetting', 'ImageFinderSetting', 'ExpiryWarningSetting',
    'WhatsAppSettingsTab', 'TrackingSettings', 'AdvanceTaxSetting',
    'ZakatSetting', 'FbrSetting', 'SmtpSetting', 'CubeAiSetting',
    'OperatorPinSetting', 'ServerDashboard', 'BackupScheduleSetting',
    'ThemeSetting', 'LicenseSetting', 'UserManual',
    'BusinessModeSetting', 'DistributionLicenceSetting', 'PhoneUploadSetting',
  ]) {
    const count = (setting.match(new RegExp(`<${comp}[\\s/>]`, 'g')) || []).length;
    assert.equal(count, 1, `${comp} rendered ${count} times in Settings`);
  }
  assert.match(setting, /onlySubTabs=\{\["pdf_design"\]\}/);
});

test('217 grouped fields: partitioned across tabs, exactly once, sum = inventory', () => {
  const grouped = Object.values(SETTINGS_FIELD_GROUPS).flat();
  assert.equal(grouped.length, 217); // 216 + 1 whatsapp automation toggle (fail-safe OFF)
  assert.deepEqual(
    Object.fromEntries(Object.entries(SETTINGS_FIELD_GROUPS).map(([k, v]) => [k, v.length])),
    { global: 21, ai: 9, sale: 44, purchase: 8, products: 13, finance: 37, security: 3, phone_upload: 2, whatsapp: 23, distribution: 57 });
  const tabbed = SETTINGS_TABS.flatMap((t) => t.fields);
  assert.equal(tabbed.length, 217);
  assert.equal(new Set(tabbed).size, 217, 'field in two tabs');
  assert.deepEqual([...tabbed].sort(), [...grouped].sort(), 'field lost or invented');
  assert.deepEqual(
    Object.fromEntries(SETTINGS_TABS.map((t) => [t.id, t.fields.length])),
    { general: 8, 'business-mode': 1, distribution: 51, sales: 20, purchases: 8, 'phone-upload': 2, products: 13, printing: 32,
      whatsapp: 23, bookers: 0, tax: 37, smtp: 8, ai: 9, security: 3,
      backup: 0, navigation: 2, license: 0, 'user-manual': 0 });
  // Save encoding still covers exactly the grouped fields.
  const appended = [...form.matchAll(/appendField\(fd, fields, "([a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...appended].sort(), [...grouped].sort());
  assert.ok(!appended.includes('whatsapp_enabled'), 'connection fields never posted by page save');
  // Page Save posts only the active tab's fields; WhatsApp/Backup/
  // Bookers/Customer App keep their own component saves.
  assert.match(setting, /buildSettingsFormData\(form, pageSaveFields\)/);
  assert.match(setting, /PAGE_SAVE_TABS = new Set\(\[\s*"general", "business-mode", "distribution", "sales", "purchases", "phone-upload", "products", "printing",\s*"tax", "smtp", "ai", "security", "navigation",\s*\]\)/);
});

test('search index covers every setting; layman synonyms find them', () => {
  const index = buildSettingsSearchIndex();
  const cityIndex = buildSettingsSearchIndex({ includeCity: true });
  assert.equal(index.filter((e) => e.oldHome).length, 217);
  assert.equal(index.length, 217 + EXTRA_SETTINGS.length);
  assert.equal(cityIndex.length, index.length + CITY_EXTRA_SETTINGS.length);
  assert.equal(new Set(index.map((e) => `${e.tab}:${e.key}`)).size, index.length, 'duplicate search entry');
  for (const [query, tab] of [
    ['printer', 'printing'], ['tax', 'tax'], ['whatsapp', 'whatsapp'],
    ['backup', 'backup'], ['discount', 'security'], ['expiry warning', 'products'],
    ['ocr scan', 'purchases'], ['currency rupee', 'general'], ['loyalty points', 'sales'],
    ['prescription', 'products'], ['operator pin', 'security'], ['email smtp', 'smtp'],
    ['gps tracking', 'bookers'], ['zakat', 'tax'], ['voice notes', 'whatsapp'], ['phone upload qr', 'phone-upload'],
  ]) {
    const hits = searchSettings(query, index);
    assert.ok(hits.length > 0, `no hits for ${query}`);
    assert.ok(hits.some((h) => h.tab === tab), `${query} should find ${tab}, got ${hits[0].tab}`);
  }
  assert.ok(searchSettings('home delivery', cityIndex).some((h) => h.tab === 'customer-app'));
  // Every grouped field is findable by its own label words.
  for (const e of index.filter((x) => x.oldHome)) {
    assert.ok(searchSettings(e.label, index).some((h) => h.key === e.key),
      `not findable by label: ${e.key}`);
  }
  // Search UI: results with tab, arrows + Enter, Esc, Alt+F AND Ctrl+F focus (Malik 2026-12-27).
  assert.match(setting, /data-settings-search/);
  assert.match(setting, /data-settings-search-results/);
  assert.match(setting, /ArrowDown/);
  assert.match(setting, /ArrowUp/);
  assert.match(setting, /isAltOrCtrlKey\(e, "f"\)/);
  assert.match(read('resources/js/utils/shortcutRegistry.js'), /id: "settings-search"/);
  assert.match(setting, /Alt\+F or Ctrl\+F/);
  assert.match(read('resources/js/utils/shortcutRegistry.js'), /altKeys: \["Ctrl", "F"\]/);
  assert.match(setting, /scrollIntoView/);
  assert.match(setting, /pendingHighlight/);
});

test('permissions per tab respected in tabs and search', () => {
  const byId = Object.fromEntries(SETTINGS_TABS.map((t) => [t.id, t]));
  assert.deepEqual(byId.bookers.perms,
    ['field_force.settings.manage', 'field_force.manage', 'booker.manage']);
  assert.ok(byId.backup.perms.includes('setting.view'));
  assert.ok(byId.backup.perms.includes('backup.view'));
  for (const id of ['general', 'business-mode', 'distribution', 'sales', 'purchases', 'phone-upload', 'products', 'printing',
    'whatsapp', 'tax', 'smtp', 'ai', 'security', 'navigation', 'license']) {
    assert.deepEqual(byId[id].perms, ['setting.view'], id);
  }
  // A backup-only / field-force-only / customer-app-only user still
  // reaches their tab: page entry is any visible tab, not setting.view.
  assert.match(setting, /entitledTabs\.filter\(\(t\) => t\.perms\.some/); // fix A-04 entitlement first
  assert.match(setting, /index\.filter\(\(e\) => e\.perms\.some/);
  assert.match(setting, /has\("backup\.view"\) && <BackupScheduleSetting/);
  assert.match(setting, /has\("setting\.view"\) && <ServerDashboard/);
  const index = buildSettingsSearchIndex({ includeCity: true });
  assert.ok(index.filter((e) => e.tab === 'bookers')
    .every((e) => e.perms.includes('field_force.settings.manage')));
  assert.ok(index.filter((e) => e.tab === 'customer-app')
    .every((e) => e.perms.includes('customer_app.settings')));
});

test('old hashes and old module-tab URLs redirect to the right tab', () => {
  assert.deepEqual(
    Object.fromEntries(['sale', 'printer', 'purchase', 'pharmacy_clinical', 'fbr',
      'operator-pin', 'whatsapp', 'server-dashboard', 'cube', 'email', 'sharing', 'pdf']
      .map((h) => [h, OLD_SETTINGS_HASHES[h]])),
    { sale: 'sales', printer: 'printing', purchase: 'purchases',
      pharmacy_clinical: 'products', fbr: 'tax', 'operator-pin': 'security',
      whatsapp: 'whatsapp', 'server-dashboard': 'backup', cube: 'ai',
      email: 'smtp', sharing: 'printing', pdf: 'printing' });
  assert.equal(OLD_MODULE_SETTINGS_ROUTES.length, 12);
  const routes = read('resources/js/routes/index.jsx');
  assert.match(routes, /\/print-previews[\s\S]*?\/settings\?tab=printing/);
  assert.match(routes, /\/server-dashboard[\s\S]*?\/settings\?tab=backup/);
  assert.match(routes, /\/field-force\/settings[\s\S]*?\/settings\?tab=bookers/);
  assert.match(routes, /\/sqlite-import[\s\S]*?\/settings\?tab=backup/);
});

test('module pages: Settings tabs removed, gear deep-links present', () => {
  const cases = [
    ['resources/js/pages/Hubs/SalesHub.jsx', 'gearTab="sales"', '/settings?tab=sales'],
    ['resources/js/pages/Hubs/AccessControlHub.jsx', 'gearTab="security"', '/settings?tab=security'],
    ['resources/js/pages/Hubs/DataManagementHub.jsx', 'gearTab="backup"', '/settings?tab=backup'],
    ['resources/js/pages/Finance/index.jsx', '<SettingsGearLink tab="tax"', '/settings?tab=tax'],
    ['resources/js/pages/Products/index.jsx', '<SettingsGearLink tab="products"', '/settings?tab=products'],
    ['resources/js/pages/PurchaseInvoice/index.jsx', '<SettingsGearLink tab="purchases"', '/settings?tab=purchases'],
    ['resources/js/pages/WhatsApp.jsx', '<SettingsGearLink tab="whatsapp"', '/settings?tab=whatsapp'],
    ['resources/js/pages/FieldForce/index.jsx', '<SettingsGearLink tab="bookers"', '/settings?tab=bookers'],
    ['resources/js/pages/Backups/Index.jsx', '<SettingsGearLink tab="backup"', null],
    ['resources/js/pages/AiAssistant.jsx', '<SettingsGearLink tab="ai"', null],
  ];
  for (const [file, gear, redirect] of cases) {
    const src = read(file);
    assert.ok(src.includes(gear), `${file} missing gear ${gear}`);
    assert.doesNotMatch(src, /ModuleSettingsPanel/, `${file} still hosts module settings`);
    if (redirect) assert.ok(src.includes(redirect), `${file} missing redirect ${redirect}`);
  }
  assert.doesNotMatch(read('resources/js/pages/Hubs/SalesHub.jsx'), /key: 'settings'/);
  assert.doesNotMatch(read('resources/js/pages/Finance/index.jsx'), /key: 'tax-fbr',\s*\n\s*label/);
  assert.doesNotMatch(read('resources/js/pages/Products/index.jsx'), /\["settings", "Settings"/);
  assert.doesNotMatch(read('resources/js/pages/PurchaseInvoice/index.jsx'), /\["settings", "Settings"/);
  assert.doesNotMatch(read('resources/js/pages/FieldForce/index.jsx'), /label: 'Tracking Settings',\s*\n\s*icon/);
  // Operations stay: WhatsApp chats, backup archives, AI usage page.
  assert.match(read('resources/js/pages/WhatsApp.jsx'), /<WhatsAppInbox/);
  assert.match(read('resources/js/pages/Backups/Index.jsx'), /Backup Archives/);
  assert.doesNotMatch(read('resources/js/pages/Backups/Index.jsx'), /Automated Schedule Engine/);
  assert.match(read('resources/js/components/settings/BackupScheduleSetting.jsx'), /Automated Schedule Engine/);
  assert.match(read('resources/js/pages/AiAssistant.jsx'), /data-ai-assistant-page/);
  assert.match(read('resources/js/utils/navigation.js'), /name: "AI Assistant"[\s\S]*?path: "\/ai-assistant"/);
  if (isCity) {
    const online = read('resources/js/pages/CustomerApp/OnlineOrders.jsx');
    assert.match(online, /<SettingsGearLink tab="customer-app"/);
    assert.doesNotMatch(online, /id: "customer-app", label: "Customer App"/);
    assert.match(online, /Deals/);
    assert.match(setting, /<CustomerAppSetting/);
  }
});

test('Pharmacy & Compliance: Rx enforcement first + prominent, designer last', () => {
  const rx = pharmacy.indexOf('data-settings-section="rx-enforcement"');
  const attachments = pharmacy.indexOf('"enable_prescription_attachments"');
  const interaction = pharmacy.indexOf('"enable_drug_interaction_warnings"');
  const coldChain = pharmacy.indexOf('"enable_cold_chain_log"');
  const stickersToggle = pharmacy.indexOf('"enable_dosage_stickers"');
  const designer = pharmacy.indexOf('data-settings-section="dosage-sticker-designer"');
  for (const [name, idx] of Object.entries({ rx, attachments, interaction, coldChain, stickersToggle, designer })) {
    assert.ok(idx >= 0, `missing section: ${name}`);
  }
  assert.ok(rx < attachments && attachments < interaction && interaction < coldChain);
  assert.ok(coldChain < stickersToggle && stickersToggle < designer);
  assert.match(pharmacy, /border-2 border-blue-600\/60/);
  assert.match(pharmacy, /Start here/);
});
