// Settings reorganization: ONE horizontal tab bar on top (all screen sizes,
// no sidebar), logical tab order/labels, settings search, Rx enforcement
// first/prominent in Pharmacy & Compliance, dosage sticker designer last.
// Every tab id (= URL hash) and every setting key/API must be preserved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const setting = read('resources/js/pages/Setting.jsx');
const pharmacy = read('resources/js/components/settings/PharmacyClinicalSetting.jsx');

const EXPECTED = [
  ['general', 'Business Profile'],
  ['sale', 'Sales & POS'],
  ['pharmacy_clinical', 'Pharmacy & Compliance'],
  // Customer App online ordering (Phase 1 Slice D, permission-gated).
  ['customer-app', 'Customer App'],
  ['printer', 'Printing & PDF Sharing'],
  ['fbr', 'Tax & FBR'],
  ['operator-pin', 'Users & Security'],
  ['navigation', 'Appearance'],
  ['server-dashboard', 'Backup & System'],
  ['license', 'License'],
  ['cube', 'AI Assistant'],
  ['user-manual', 'Help'],
];

test('top tabs only: no settings sidebar at any screen size', () => {
  assert.match(setting, /data-settings-top-tabs/);
  assert.match(setting, /aria-orientation="horizontal"/);
  assert.doesNotMatch(setting, /aria-orientation="vertical"/);
  assert.doesNotMatch(setting, /settings-mobile-tab/);
  assert.doesNotMatch(setting, /hidden lg:block lg:col-span/);
  assert.doesNotMatch(setting, /lg:col-span-8 xl:col-span-9/);
  // Scrollable/overflow bar + full-width content.
  assert.match(setting, /flexWrap: "nowrap", overflowX: "auto"/);
  assert.match(setting, /settings-main-col space-y-5 w-full min-w-0/);
  // Group labels above their tabs, separated by dividers.
  for (const g of ['Shop', 'Documents', 'Compliance & Access', 'System']) {
    assert.match(setting, new RegExp(`groupLabel: "${g}"`));
  }
  assert.match(setting, /border-l border-gray-200/);
});

test('tab order and labels are the logical ones, ids (hashes) unchanged', () => {
  const groupsBlock = setting.slice(
    setting.indexOf('const SETTING_GROUPS'),
    setting.indexOf('const ALL_TABS')
  );
  const found = [...groupsBlock.matchAll(/id: "([^"]+)", label: "([^"]+)"/g)].map(
    (m) => [m[1], m[2]]
  );
  assert.deepEqual(found, EXPECTED);
});

test('old hash routing: whatsapp redirects to WhatsApp page, sharing/pdf/smtp land on Printing', () => {
  assert.match(setting, /hash === "whatsapp"[\s\S]*?redirect: "\/whatsapp\?tab=settings"/);
  assert.match(setting, /window\.location\.replace\(dest\.redirect\)/);
  assert.match(setting, /hash === "sharing" \|\| hash === "pdf"[\s\S]*?tab: "printer", subTab: "pdf_design"/);
  assert.doesNotMatch(setting, /id: "sharing"/);
  assert.match(setting, /hash === "smtp" \|\| hash === "email"/);
  assert.match(setting, /hash === "print-previews"[\s\S]*?tab: "printer"/);
  assert.match(setting, /ALL_TABS\.some\(\(t\) => t\.id === hash\)/);
  assert.match(setting, /window\.history\.replaceState\(null, "", `#\$\{id\}`\)/);
});

test('settings search filters/jumps tabs by label + keywords', () => {
  assert.match(setting, /data-settings-search/);
  assert.match(setting, /placeholder="Search settings/);
  assert.match(setting, /visibleSettingGroups/);
  assert.match(
    setting,
    /\$\{item\.label\} \$\{item\.subtitle\} \$\{group\.groupLabel\} \$\{item\.keywords/
  );
  // Enter jumps to first match; Escape clears.
  assert.match(setting, /e\.key === "Enter" && firstSearchMatch/);
  assert.match(setting, /selectSettingsTab\(firstSearchMatch\.id\)/);
  assert.match(setting, /e\.key === "Escape"/);
  // Keywords cover the things people actually search for.
  for (const kw of ['rx prescription enforcement', 'whatsapp', 'backup restore', 'thermal receipt', 'dark light mode', 'operator pin']) {
    assert.ok(setting.includes(kw), `missing keyword: ${kw}`);
  }
  // Every tab carries keywords.
  const groupsBlock = setting.slice(
    setting.indexOf('const SETTING_GROUPS'),
    setting.indexOf('const ALL_TABS')
  );
  assert.equal((groupsBlock.match(/keywords:/g) || []).length, EXPECTED.length);
});

test('every setting key still loads and saves through the same API', () => {
  assert.match(setting, /axios\.get\("\/api\/settings"\)/);
  assert.match(setting, /axios\.post\("\/api\/settings", fd/);
  for (const key of [
    'store_name', 'sale_system', 'shop_type', 'currency_code', 'navigation_style',
    'printer_type', 'thermal_template', 'a4_template', 'whatsapp_message_en', 'share_paper_size',
    'smtp_enabled', 'cube_ai_enabled', 'rx_enforcement_mode',
    'enable_prescription_attachments', 'enable_drug_interaction_warnings',
    'enable_cold_chain_log', 'enable_dosage_stickers', 'dosage_sticker_config',
    'require_operator_pin', 'operator_pin_modules', 'fbr_enabled', 'fbr_pos_id',
  ]) {
    assert.ok(setting.includes(`fd.append("${key}"`), `save key missing: ${key}`);
  }
  // WhatsApp connection fields are NOT posted from Settings (edited on
  // the WhatsApp page; stale copies here must not clobber them).
  assert.doesNotMatch(setting, /fd\.append\("whatsapp_enabled"/);
  assert.doesNotMatch(setting, /fd\.append\("whatsapp_provider"/);
  // Each tab still renders its original component.
  for (const comp of [
    'GeneralSetting', 'SaleSystemSetting', 'PharmacyClinicalSetting',
    'PrinterSetting', 'DocumentSharingSetting', 'FbrSetting',
    'OperatorPinSetting', 'ThemeSetting', 'ServerDashboard',
    'LicenseSetting', 'CubeAiSetting', 'UserManual',
  ]) {
    assert.match(setting, new RegExp(`<${comp}[\\s/>]`), `component missing: ${comp}`);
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
  assert.ok(rx < attachments, 'Rx enforcement must come before prescription attachments');
  assert.ok(attachments < interaction && interaction < coldChain, 'attachments → interaction → cold chain');
  assert.ok(coldChain < stickersToggle, 'dosage stickers toggle after cold chain');
  assert.ok(stickersToggle < designer, 'dosage sticker designer is last');
  // Prominent: accent border, larger heading, Start here badge, modes intact.
  assert.match(pharmacy, /border-2 border-blue-600\/60/);
  assert.match(pharmacy, /text-base sm:text-lg font-extrabold[^<]*">Prescription \(Rx\) Enforcement/);
  assert.match(pharmacy, /Start here/);
  for (const mode of ['value: "off"', 'value: "warn"', 'value: "enforce"']) {
    assert.ok(pharmacy.includes(mode), `Rx mode missing: ${mode}`);
  }
  assert.match(pharmacy, /rx_enforcement_mode: opt\.value/);
});
