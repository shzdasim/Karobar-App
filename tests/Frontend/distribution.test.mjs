// Distribution Module 1 — frontend shell/masters/settings logic:
// business-mode parsing (retail fallback = zero disruption), sidebar
// visibility per mode + entitlement (no Module 2/3 teasers), and the
// settings catalog partition for the 6 new fields (exactly once,
// search finds them).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
  parseCustomerTypes, areasToText, parseAreasText, parseSupplyDays,
  DISTRIBUTION_SETTINGS_FIELDS, DISTRIBUTION_MODULE2_SETTINGS_FIELDS,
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
const sectionNames = (sections) => sections.map((s) => s.name);

test('absent backend fields = plain retail, not entitled (zero disruption)', () => {
  for (const data of [null, undefined, {}, { sale_system: 'retail' }]) {
    const ctx = parseDistributionContext(data);
    assert.equal(ctx.businessMode, 'retail');
    assert.equal(ctx.distributionEntitled, false);
    assert.equal(ctx.hasDistribution, false);
    assert.equal(ctx.licenceMode, 'warn');
    assert.equal(ctx.licenceWarnDays, 30);
    assert.equal(ctx.doctorLabel, 'PMDC Registration No.');
    assert.equal(ctx.printLicenceNtn, true); // backend default
    assert.ok(ctx.customerTypes.includes('Retail Pharmacy'));
  }
});

test('context parsing: both spellings, mode + entitlement gate together', () => {
  const both = parseDistributionContext({
    business_mode: 'both', distribution_entitled: 1,
    distribution_licence_mode: 'enforce', distribution_licence_warn_days: 45,
    distribution_customer_types: '["Pharmacy","Doctor"]',
    distribution_doctor_label: 'PMC Registration No.',
    distribution_print_licence_ntn: '1',
  });
  assert.equal(both.hasDistribution, true);
  assert.equal(both.isBothModes, true);
  assert.equal(both.licenceMode, 'enforce');
  assert.equal(both.licenceWarnDays, 45);
  assert.deepEqual(both.customerTypes, ['Pharmacy', 'Doctor']);
  assert.equal(both.doctorLabel, 'PMC Registration No.');
  assert.equal(both.printLicenceNtn, true);

  // /api/distribution/context spelling.
  const dist = parseDistributionContext({
    business_mode: 'distribution', entitled: true, grandfathered: true,
    licence_mode: 'off', warn_days: 7, customer_types: ['Wholesale'],
    doctor_label: 'PMDC No.', print_licence_ntn: false,
  });
  assert.equal(dist.isDistributionOnly, true);
  assert.equal(dist.distributionGrandfathered, true);
  assert.equal(dist.licenceMode, 'off');

  // Mode picked but add-on missing: no distribution screens.
  const noAddon = parseDistributionContext({
    business_mode: 'both', distribution_entitled: false,
  });
  assert.equal(noAddon.hasDistribution, false);
  // Add-on present but retail mode: also no distribution screens.
  const retailAddon = parseDistributionContext({
    business_mode: 'retail', distribution_entitled: true,
  });
  assert.equal(retailAddon.hasDistribution, false);
});

test('retail / no-add-on sidebar is the untouched menu (same reference)', () => {
  assert.equal(
    distributionNavSections(NAV_SECTIONS, parseDistributionContext(null)),
    NAV_SECTIONS);
  assert.equal(
    distributionNavSections(NAV_SECTIONS, parseDistributionContext({
      business_mode: 'both', distribution_entitled: false,
    })),
    NAV_SECTIONS);
  assert.ok(names(NAV_SECTIONS).includes('Wholesale Invoices'));
  assert.ok(!names(NAV_SECTIONS).includes('Towns, Blocks & Zones'));
});

test('Both mode: retail first, DISTRIBUTION section, renamed invoices', () => {
  const ctx = parseDistributionContext({
    business_mode: 'both', distribution_entitled: true,
  });
  const sections = distributionNavSections(NAV_SECTIONS, ctx);
  const all = names(sections);
  // Retail labels first, distribution invoice renamed, no wholesale label.
  assert.ok(all.indexOf('Sale Invoices (Retail)') < all.indexOf('Distribution Invoices'));
  assert.ok(!all.includes('Wholesale Invoices'));
  assert.ok(!all.includes('Sale Invoices'));
  // DISTRIBUTION section after Inventory, retail sections before it.
  const order = sectionNames(sections);
  assert.ok(order.indexOf('Sales') < order.indexOf('Distribution'));
  assert.ok(order.indexOf('Inventory') < order.indexOf('Distribution'));
  const dist = sections.find((s) => s.key === 'distribution');
  assert.deepEqual(dist.items.map((i) => [i.name, i.path, i.perm]), [
    ['Customers', '/parties?tab=customers', 'customer.view'],
    ['Towns, Blocks & Zones', '/distribution/towns', 'distribution.view'],
    ['Salesmen & Routes', '/distribution/salesmen', 'distribution.view'],
    ['Supply / Gatepass', '/distribution/supply', 'gatepass.view'],
    ['Schemes & Rates', '/distribution/schemes', 'schemes.view'],
    ['Recovery', '/distribution/recovery', 'recovery.view'],
    ['Company Claims', '/distribution/claims', 'claims.view'],
    ['Company Ledger', '/distribution/company-ledger', 'distribution.company_ledger'],
    ['Med Reps & Doctors', '/distribution/med-reps', 'distribution.medrep.view'],
    ['SPO Orders', '/distribution/med-reps?tab=spo', 'distribution.medrep.view'],
    ['Group Reports', '/distribution/reports', 'distribution.reports.view'],
    ['Sales Matrix', '/distribution/reports/matrix', 'reports.matrix'],
    ['Bonus & Hidden Discount', '/distribution/reports/scheme-cost', 'reports.scheme_cost'],
    ['Period Comparison', '/distribution/reports/compare', 'reports.compare'],
    ['Retail vs Wholesale', '/distribution/reports/mode-picture', 'reports.mode_picture'],
    ['Urdu Reports', '/distribution/urdu-reports', 'printing.urdu_reports'],
    ['Company Excel Formats', '/distribution/excel-formats', 'distribution.excel_formats'],
    ['Warranty Splitting', '/distribution/warranty', 'sales.warranty'],
    ['Cheque Register', '/distribution/cheques', 'money.cheques'],
    ['Samples Register', '/distribution/samples', 'distribution.samples'],
    ['Shift Sales', '/distribution/shifts', 'money.shifts'],
    ['Invoice Book Serials', '/distribution/invoice-books', 'sales.invoice_books'],
    ['Start Empty', '/distribution/start-empty', 'distribution.view'],
  ]);
  // Companies (Principals) sits in Inventory, right after Suppliers.
  const inventory = sections.find((s) => s.key === 'inventory');
  const invNames = inventory.items.map((i) => i.name);
  assert.equal(invNames[invNames.indexOf('Suppliers') + 1], 'Companies (Principals)');
  assert.equal(
    inventory.items.find((i) => i.name === 'Companies (Principals)').path,
    '/distribution/companies');
  // Customers appears once (in DISTRIBUTION), Doctors/Refills stay.
  assert.equal(all.filter((n) => n === 'Customers').length, 1);
  assert.ok(all.includes('Doctors') && all.includes('Refill Reminders'));
  // Module 2 + 3 screens are real now (Supply / Gatepass, Schemes & Rates).
  assert.ok(all.includes('Supply / Gatepass'));
  assert.ok(all.includes('Schemes & Rates'));
  // Input menu never mutated.
  assert.ok(names(NAV_SECTIONS).includes('Wholesale Invoices'));
});

test('Distribution-only: counter retail screens hide, supply screens stay', () => {
  const ctx = parseDistributionContext({
    business_mode: 'distribution', distribution_entitled: true,
  });
  const sections = distributionNavSections(NAV_SECTIONS, ctx);
  const all = names(sections);
  for (const gone of ['Barcode POS', 'Sale Invoices', 'Sale Invoices (Retail)',
    'Live Billing', 'Doctors', 'Refill Reminders', 'Wholesale Invoices']) {
    assert.ok(!all.includes(gone), `${gone} hidden in distribution-only`);
  }
  for (const kept of ['Distribution Invoices', 'Sale Returns', 'Customers',
    'Towns, Blocks & Zones', 'Salesmen & Routes', 'Companies (Principals)', 'WhatsApp']) {
    assert.ok(all.includes(kept), `${kept} visible in distribution-only`);
  }
  assert.equal(all.filter((n) => n === 'Customers').length, 1);
});

test('master field helpers: areas comma list, supply days, customer types', () => {
  assert.equal(areasToText([{ name: 'Main Bazaar' }, 'Canal Side']), 'Main Bazaar, Canal Side');
  assert.deepEqual(parseAreasText(' Main Bazaar, ,Canal Side, main bazaar '),
    ['Main Bazaar', 'Canal Side']);
  assert.deepEqual(parseSupplyDays('["thursday","Monday"]'), ['Monday', 'Thursday']);
  assert.deepEqual(parseSupplyDays('Monday, Friday'), ['Monday', 'Friday']);
  assert.deepEqual(parseCustomerTypes(''), parseCustomerTypes(null));
  assert.deepEqual(parseCustomerTypes(['Doctor', 'doctor', ' Wholesale ']),
    ['Doctor', 'Wholesale']);
});

test('settings catalog: 57 distribution fields exactly once, search finds all', () => {
  const grouped = Object.values(SETTINGS_FIELD_GROUPS).flat();
  assert.equal(grouped.length, 217); // 216 + 1 whatsapp automation toggle (fail-safe OFF)
  assert.deepEqual(SETTINGS_FIELD_GROUPS.distribution,
    [...DISTRIBUTION_SETTINGS_FIELDS, ...DISTRIBUTION_MODULE2_SETTINGS_FIELDS,
     ...DISTRIBUTION_MODULE3_SETTINGS_FIELDS,
     // Module 4 close/excel fields (Urdu fields live in sale/Printing).
     ...DISTRIBUTION_MODULE4_SETTINGS_FIELDS.slice(0, 7),
     'distribution_require_company_on_purchase',
     'distribution_require_route_mode',
     'distribution_medrep_commission_percent',
     'distribution_require_medrep_mode',
     // Modules 8-14 fields.
     'store_urdu_name', 'store_urdu_address', 'urdu_reports_paper_default', 'excel_formats_reminder_enabled', 'excel_formats_reminder_day', 'warranty_split_enabled', 'warranty_terms_text', 'cheque_bounce_charge', 'cheque_due_alert_days', 'samples_expiry_alert_days', 'shift_require_mode', 'shift_variance_approval_required', 'invoice_book_mode',
     ...DISTRIBUTION_MODULE5_SETTINGS_FIELDS]);
  const tabbed = SETTINGS_TABS.flatMap((t) => t.fields);
  assert.equal(tabbed.length, 217);
  assert.equal(new Set(tabbed).size, 217, 'field in two tabs');
  assert.deepEqual([...tabbed].sort(), [...grouped].sort());
  const byId = Object.fromEntries(SETTINGS_TABS.map((t) => [t.id, t]));
  assert.deepEqual(byId['business-mode'].fields, ['business_mode']);
  assert.equal(SETTINGS_TABS[1].id, 'business-mode', 'beside Business Profile');
  for (const field of DISTRIBUTION_SETTINGS_FIELDS.slice(1, 6)) {
    assert.ok(byId.sales.fields.includes(field), `${field} in Sales tab`);
  }
  const index = buildSettingsSearchIndex();
  assert.equal(index.filter((e) => e.oldHome).length, 217);
  for (const [query, key] of [
    ['business mode', 'business_mode'],
    ['licence warn', 'distribution_licence_warn_days'],
    ['customer types', 'distribution_customer_types'],
    ['doctor pmdc', 'distribution_doctor_label'],
    ['print licence ntn', 'distribution_print_licence_ntn'],
    ['distribution licence enforce', 'distribution_licence_mode'],
  ]) {
    assert.ok(searchSettings(query, index).some((h) => h.key === key),
      `${query} should find ${key}`);
  }
});

test('settings form: defaults, response mapping, save encoding', () => {
  const defaults = defaultSettingsForm();
  assert.equal(defaults.business_mode, 'retail');
  assert.equal(defaults.distribution_licence_mode, 'warn');
  assert.equal(defaults.distribution_licence_warn_days, 30);
  assert.ok(defaults.distribution_customer_types.includes('Stockist'));

  const mapped = mapSettingsResponse({
    business_mode: 'both', distribution_licence_mode: 'enforce',
    distribution_licence_warn_days: '45',
    distribution_customer_types: '["Pharmacy","Doctor"]',
    distribution_doctor_label: 'PMC No.', distribution_print_licence_ntn: 1,
  });
  assert.equal(mapped.business_mode, 'both');
  assert.equal(mapped.distribution_licence_warn_days, 45);
  assert.deepEqual(mapped.distribution_customer_types, ['Pharmacy', 'Doctor']);
  assert.equal(mapped.distribution_print_licence_ntn, true);
  // Old backend response (fields absent) maps to safe defaults.
  const legacy = mapSettingsResponse({});
  assert.equal(legacy.business_mode, 'retail');
  assert.equal(legacy.distribution_licence_mode, 'warn');

  const fd = buildSettingsFormData(mapped, DISTRIBUTION_SETTINGS_FIELDS);
  assert.deepEqual([...fd.keys()].sort(), [...DISTRIBUTION_SETTINGS_FIELDS].sort());
  assert.equal(fd.get('business_mode'), 'both');
  assert.equal(fd.get('distribution_customer_types'), '["Pharmacy","Doctor"]');
  assert.equal(fd.get('distribution_print_licence_ntn'), '1');
  // A tab save never posts another tab's distribution fields.
  const salesOnly = buildSettingsFormData(mapped,
    SETTINGS_TABS.find((t) => t.id === 'sales').fields);
  assert.equal(salesOnly.get('business_mode'), null);
  assert.equal(salesOnly.get('distribution_licence_mode'), 'enforce');
});

test('wiring: context, guard, routes, chip, keyboard, masters endpoints', () => {
  const ctx = read('resources/js/context/SaleSystemContext.jsx');
  assert.match(ctx, /parseDistributionContext\(data\)/);
  assert.match(ctx, /RETAIL_DISTRIBUTION_CONTEXT/);
  const routes = read('resources/js/routes/index.jsx');
  for (const p of ['/distribution/towns', '/distribution/salesmen', '/distribution/companies']) {
    assert.ok(routes.includes(`path="${p}"`), p);
  }
  assert.match(routes, /distribution\.view/);
  assert.match(routes, /\/settings\?tab=business-mode/);
  const sidebar = read('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /distributionNavSections\(NAV_SECTIONS/);
  assert.match(sidebar, /data-business-mode-chip/);
  assert.match(sidebar, /@tabler\/icons-react/);
  const layout = read('resources/js/layouts/DashboardLayout.jsx');
  assert.match(layout, /ctrlKey && e\.altKey/);
  assert.match(layout, /Towns, Blocks & Zones/);
  const master = read('resources/js/pages/Distribution/DistributionMaster.jsx');
  for (const ep of ['/api/distribution/towns', '/api/distribution/salesmen',
    '/api/distribution/companies']) {
    assert.ok(master.includes(ep), ep);
  }
  assert.match(master, /Ctrl\+Alt\+N/);
  assert.match(master, /Ctrl\+Alt\+S/);
  assert.match(master, /index-table/);
  const setting = read('resources/js/pages/Setting.jsx');
  assert.match(setting, /<BusinessModeSetting/);
  assert.match(setting, /<DistributionLicenceSetting/);
  assert.match(setting, /"business-mode"/);
  const businessMode = read('resources/js/components/settings/BusinessModeSetting.jsx');
  assert.match(businessMode, /PAID ADD-ON/);
  assert.match(businessMode, /never deletes data/);
  assert.match(businessMode, /tab=license/);
});
