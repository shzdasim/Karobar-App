// Settings beside each module (Malik, 2026-12-24/25): global Settings
// keeps only Business Profile, Email, Appearance, License and Help.
// Backup & Server -> Backups & Data tab, AI Assistant -> sidebar page,
// Customer App -> Online Orders tab (City). Module settings live in a Settings tab beside their module:
// Sale (sale mode/loyalty/insurance/Home Use/printing & PDF sharing),
// Purchase (tax fields + OCR), Products (pharmacy/Rx/stickers/refills/
// image finder), Finance Tax & FBR (FBR/236H/Zakat), Users Security
// (operator PIN), WhatsApp (connection + email SMTP). Old #hash links
// redirect to the module tab; settings search finds moved settings;
// every posted field has exactly one home and each panel saves only
// its own fields through the same /api/settings API.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const setting = read('resources/js/pages/Setting.jsx');
const panel = read('resources/js/components/settings/ModuleSettingsPanel.jsx');
const form = read('resources/js/components/settings/settingsForm.js');
const pharmacy = read('resources/js/components/settings/PharmacyClinicalSetting.jsx');

const GLOBAL_EXPECTED = [
  ['general', 'Business Profile'],
  ['smtp', 'Email (SMTP)'],
  ['navigation', 'Appearance'],
  ['license', 'License'],
  ['user-manual', 'Help'],
];

test('global Settings: top tabs only, shop-wide tabs only', () => {
  assert.match(setting, /data-settings-top-tabs/);
  assert.match(setting, /aria-orientation="horizontal"/);
  assert.doesNotMatch(setting, /aria-orientation="vertical"/);
  assert.match(setting, /flexWrap: "nowrap", overflowX: "auto"/);
  const groupsBlock = setting.slice(
    setting.indexOf('const SETTING_GROUPS'),
    setting.indexOf('const MOVED_SETTINGS')
  );
  const found = [...groupsBlock.matchAll(/id: "([^"]+)", label: "([^"]+)"/g)].map(
    (m) => [m[1], m[2]]
  );
  assert.deepEqual(found, GLOBAL_EXPECTED);
  // Moved sections no longer render in global Settings.
  for (const comp of [
    'SaleSystemSetting', 'PharmacyClinicalSetting', 'PrinterSetting',
    'DocumentSharingSetting', 'FbrSetting', 'OperatorPinSetting',
    'ImageFinderSetting', 'PurchaseOcrSetting', 'PurchaseTaxFieldsSetting',
  ]) {
    assert.doesNotMatch(setting, new RegExp(`<${comp}[\\s/>]`), `still in global: ${comp}`);
  }
  for (const comp of ['ServerDashboard', 'CubeAiSetting', 'CustomerAppSetting']) {
    assert.doesNotMatch(setting, new RegExp(`<${comp}[\\s/>]`), `moved but still global: ${comp}`);
  }
  for (const comp of ['GeneralSetting', 'ThemeSetting', 'LicenseSetting', 'SmtpSetting', 'UserManual']) {
    assert.match(setting, new RegExp(`<${comp}[\\s/>]`), `global component missing: ${comp}`);
  }
});

test('old hash links redirect to the module Settings tab', () => {
  for (const [id, to] of [
    ['sale', '/sale-invoices?tab=settings'],
    ['printer', '/sale-invoices?tab=settings'],
    ['purchase', '/purchase-invoices?tab=settings'],
    ['pharmacy_clinical', '/products?tab=settings'],
    ['fbr', '/finance?tab=tax-fbr'],
    ['operator-pin', '/access-control?tab=security'],
    ['whatsapp', '/whatsapp?tab=settings'],
    ['server-dashboard', '/data-management?tab=server'],
    ['cube', '/ai-assistant'],
  ]) {
    assert.ok(
      setting.includes(`id: "${id}"`) && setting.includes(`to: "${to}"`),
      `moved redirect missing: ${id} -> ${to}`
    );
  }
  assert.match(setting, /MOVED_SETTINGS\.find\(\(m\) => m\.id === hash\)/);
  assert.match(setting, /id: "smtp", label: "Email \(SMTP\)"/);
  assert.match(setting, /hash === "email"[\s\S]*?tab: "smtp"/);
  assert.match(setting, /hash === "sharing" \|\| hash === "pdf" \|\| hash === "print-previews"[\s\S]*?redirect: "\/sale-invoices\?tab=settings"/);
  assert.match(setting, /window\.location\.replace\(dest\.redirect\)/);
});

test('settings search finds global and moved settings', () => {
  assert.match(setting, /data-settings-search/);
  assert.match(setting, /movedSearchMatches/);
  assert.match(setting, /data-moved-settings-search/);
  assert.match(setting, /navigate\(movedSearchMatches\[0\]\.to\)/);
  for (const kw of ['rx prescription enforcement', 'thermal receipt', 'operator pin', '236h advance tax', 'ocr scan photo', 'dark light mode', 'backup restore']) {
    assert.ok(setting.includes(kw), `missing keyword: ${kw}`);
  }
});

test('every posted field has exactly one home; panels save only their fields', () => {
  const appended = [...form.matchAll(/appendField\(fd, fields, "([a-z0-9_]+)"/g)].map((m) => m[1]);
  const groupsBlock = form.slice(
    form.indexOf('SETTINGS_FIELD_GROUPS'),
    form.indexOf('export function defaultSettingsForm')
  );
  const grouped = [...groupsBlock.matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(appended).size, appended.length, 'duplicate appended field');
  assert.equal(new Set(grouped).size, grouped.length, 'field in two homes');
  assert.deepEqual([...grouped].sort(), [...appended].sort(), 'group/append mismatch');
  for (const key of [
    'store_name', 'sale_system', 'shop_type', 'currency_code', 'navigation_style',
    'printer_type', 'thermal_template', 'a4_template', 'whatsapp_message_en', 'share_paper_size',
    'smtp_enabled', 'cube_ai_enabled', 'rx_enforcement_mode',
    'enable_prescription_attachments', 'enable_drug_interaction_warnings',
    'enable_cold_chain_log', 'enable_dosage_stickers', 'dosage_sticker_config',
    'require_operator_pin', 'operator_pin_modules', 'fbr_enabled', 'fbr_pos_id',
    'purchase_ocr_enabled', 'purchase_tax_fields_enabled',
  ]) {
    assert.ok(appended.includes(key), `save key missing: ${key}`);
  }
  // WhatsApp connection fields are never posted from a settings panel.
  assert.ok(!appended.includes('whatsapp_enabled'));
  assert.ok(!appended.includes('whatsapp_provider'));
  // Global save posts only global fields; module panel only its group.
  assert.match(setting, /buildSettingsFormData\(form, SETTINGS_FIELD_GROUPS\.global\)/);
  assert.match(panel, /buildSettingsFormData\(form, fields\)/);
  assert.match(panel, /axios\.get\("\/api\/settings"\)/);
  assert.match(panel, /axios\.post\("\/api\/settings", fd/);
  assert.match(setting, /axios\.post\("\/api\/settings", fd/);
});

test('each module has its Settings tab rendering the right sections', () => {
  const sales = read('resources/js/pages/Hubs/SalesHub.jsx');
  assert.match(sales, /key: 'settings'/);
  assert.match(sales, /module="sale"/);
  const purchase = read('resources/js/pages/PurchaseInvoice/index.jsx');
  assert.match(purchase, /data-purchase-tab/);
  assert.match(purchase, /module="purchase"/);
  const products = read('resources/js/pages/Products/index.jsx');
  assert.match(products, /\["settings", "Settings", CogIcon\]/);
  assert.match(products, /module="products"/);
  const finance = read('resources/js/pages/Finance/index.jsx');
  assert.match(finance, /key: 'tax-fbr'/);
  assert.match(finance, /module="finance"/);
  const access = read('resources/js/pages/Hubs/AccessControlHub.jsx');
  assert.match(access, /key: 'security'/);
  assert.match(access, /module="security"/);
  const whatsapp = read('resources/js/pages/WhatsApp.jsx');
  assert.doesNotMatch(whatsapp, /module="whatsapp"|SmtpSetting|EmailSharing/);
  assert.match(whatsapp, /\["whatsapp", "WhatsApp"\], \["settings", "Settings"\]/);
  assert.match(whatsapp, /WhatsAppSettingsTab/);
  assert.match(setting, /<SmtpSetting/);
  // Sections per module, each exactly once in the panel.
  for (const comp of [
    'SaleSystemSetting', 'LoyaltySetting', 'InsuranceSetting', 'HomeUseSetting',
    'PrinterSetting', 'DocumentSharingSetting', 'PurchaseTaxFieldsSetting',
    'PurchaseOcrSetting', 'PharmacyClinicalSetting', 'RefillSetting',
    'ImageFinderSetting', 'AdvanceTaxSetting', 'ZakatSetting', 'FbrSetting',
    'OperatorPinSetting',
  ]) {
    const count = (panel.match(new RegExp(`<${comp}[\\s/>]`, 'g')) || []).length;
    assert.equal(count, 1, `${comp} rendered ${count} times`);
  }
  // Sale PDF sharing shows only the PDF design sub-tab (WhatsApp
  // connection + SMTP live on the WhatsApp page, never duplicated).
  assert.match(panel, /onlySubTabs=\{\["pdf_design"\]\}/);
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
  assert.match(pharmacy, /border-2 border-blue-600\/60/);
  assert.match(pharmacy, /Start here/);
  for (const mode of ['value: "off"', 'value: "warn"', 'value: "enforce"']) {
    assert.ok(pharmacy.includes(mode), `Rx mode missing: ${mode}`);
  }
});

test('Backup & Server in Backups & Data, AI Assistant sidebar page, Customer App in Online Orders (City)', () => {
  const hub = read('resources/js/pages/Hubs/DataManagementHub.jsx');
  assert.match(hub, /key: 'server', label: 'Backup & Server'/);
  assert.match(hub, /ServerDashboard/);
  const nav = read('resources/js/utils/navigation.js');
  assert.match(nav, /name: "AI Assistant"[\s\S]*?path: "\/ai-assistant"/);
  const routes = read('resources/js/routes/index.jsx');
  assert.match(routes, /path="\/ai-assistant"/);
  assert.match(routes, /\/server-dashboard[\s\S]*?\/data-management\?tab=server/);
  const aiPage = read('resources/js/pages/AiAssistant.jsx');
  assert.match(aiPage, /module="ai"/);
  assert.match(panel, /module === "ai"[\s\S]*?<CubeAiSetting/);
  assert.match(form, /ai: \[[\s\S]*?"cube_ai_enabled"/);
  const onlinePath = path.join(root, 'resources/js/pages/CustomerApp/OnlineOrders.jsx');
  if (fs.existsSync(onlinePath)) {
    const online = fs.readFileSync(onlinePath, 'utf8');
    assert.match(online, /id: "customer-app", label: "Customer App"/);
    assert.match(online, /<CustomerAppSetting \/>/);
    assert.ok(setting.includes('to: "/online-orders?tab=customer-app"'));
  }
});
