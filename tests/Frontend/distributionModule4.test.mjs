// Distribution Module 4 — frontend shell: Period Close/Lock + Urdu
// Printing (both modes), Principal Excel Pack (Distribution/Both
// only), settings catalog/search for the 11 new fields (lock OFF,
// auto-send OFF, recovery OFF defaults), Urdu RTL templates with
// English digits, locked badge, print-popup language override,
// customer Urdu fields, routes/page-search/dashboard wiring,
// product search modal zero-diff.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
  DISTRIBUTION_MODULE4_SETTINGS_FIELDS,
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
  normalizePrintLanguage, resolvePrintLanguage, urlWithPrintLanguage,
  periodLabel, isPeriodLocked, periodLockedBadgeText,
  normalizeChecklist, checklistCanClose, openingBalancesMatch,
  EXCEL_PACK_SHEETS, defaultExcelSheets,
} from '../../resources/js/utils/module4.js';
import {
  urduInvoiceHtml, urduRecoveryHtml, urduLedgerHtml, urduStockHtml,
  fmtEnglishDigits,
} from '../../resources/js/utils/urduPrint.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const names = (sections) => sections.flatMap((s) => s.items.map((i) => i.name));
const byName = (sections) => Object.fromEntries(
  sections.flatMap((s) => s.items).map((i) => [i.name, i]));

const retail = parseDistributionContext(null);
const both = parseDistributionContext({ business_mode: 'both', distribution_entitled: 1 });
const distOnly = parseDistributionContext({ business_mode: 'distribution', distribution_entitled: 1 });

test('nav: Period Close + Urdu Printing in both modes; Excel Pack distribution-only', () => {
  const retailNav = distributionNavSections(NAV_SECTIONS, retail);
  assert.ok(names(retailNav).includes('Period Close'), 'retail period close');
  assert.ok(names(retailNav).includes('Urdu Printing'), 'retail urdu');
  assert.ok(!names(retailNav).includes('Principal Excel Pack'), 'retail hides excel pack');
  for (const ctx of [both, distOnly]) {
    const items = byName(distributionNavSections(NAV_SECTIONS, ctx));
    assert.equal(items['Principal Excel Pack'].path, '/distribution/excel-pack');
    assert.equal(items['Principal Excel Pack'].perm, 'excel_pack.view');
    assert.equal(items['Period Close'].path, '/distribution/period-close');
    assert.equal(items['Urdu Printing'].path, '/distribution/urdu-printing');
    for (const alias of ['excel pack', 'principal', 'xlsx']) {
      assert.ok(items['Principal Excel Pack'].aliases.includes(alias), alias);
    }
  }
  // All three sit in Finance & Ledgers (Accounts & Reports area).
  const finance = distributionNavSections(NAV_SECTIONS, both)
    .find((s) => s.key === 'finance');
  for (const n of ['Period Close', 'Urdu Printing', 'Principal Excel Pack']) {
    assert.ok(finance.items.some((i) => i.name === n), `${n} in finance`);
  }
});

test('settings: 10 Module 4 fields exactly once; approved defaults (lock/auto-send/recovery OFF)', () => {
  assert.equal(DISTRIBUTION_MODULE4_SETTINGS_FIELDS.length, 10);
  const grouped = Object.values(SETTINGS_FIELD_GROUPS).flat();
  const tabbed = SETTINGS_TABS.flatMap((t) => t.fields);
  for (const f of DISTRIBUTION_MODULE4_SETTINGS_FIELDS) {
    assert.equal(grouped.filter((x) => x === f).length, 1, `${f} grouped once`);
    assert.equal(tabbed.filter((x) => x === f).length, 1, `${f} in one tab once`);
  }
  const distTab = SETTINGS_TABS.find((t) => t.id === 'distribution');
  for (const f of DISTRIBUTION_MODULE4_SETTINGS_FIELDS.slice(0, 7)) {
    assert.ok(distTab.fields.includes(f), `${f} in distribution tab`);
  }
  const printTab = SETTINGS_TABS.find((t) => t.id === 'printing');
  assert.ok(printTab.fields.includes('distribution_print_language'));
  assert.ok(printTab.fields.includes('distribution_urdu_font_size'));

  const d = defaultSettingsForm();
  assert.equal(d.distribution_period_lock_policy, 'off');
  assert.equal(d.distribution_period_stock_count_required, false);
  assert.equal(d.distribution_period_close_reminder, true);
  assert.equal(d.distribution_excel_reminder_enabled, true);
  assert.equal(d.distribution_excel_auto_send_enabled, false);
  assert.equal(d.distribution_excel_recovery_sheet_default, false);
  assert.equal(d.distribution_print_language, 'english');
  assert.equal(d.distribution_urdu_font_size, 100);
  assert.equal(d.distribution_print_previous_balance, true);
  assert.equal(d.distribution_period_backup_max_age_days, 7);
});

test('settings: search (Alt+F/Ctrl+F index) finds Module 4 layman terms', () => {
  const index = buildSettingsSearchIndex();
  for (const q of ['period close', 'month close', 'lock', 'unlock',
    'excel pack', 'principal', 'auto-send', 'urdu', 'print language',
    'stock count']) {
    const hits = searchSettings(q, index);
    assert.ok(hits.length > 0, `search "${q}" finds something`);
  }
  assert.ok(searchSettings('urdu', index).some((h) => h.tab === 'printing'));
  assert.ok(searchSettings('excel pack', index).some((h) => h.tab === 'distribution'));
  assert.ok(searchSettings('period lock', index).some((h) => h.tab === 'distribution'));
});

test('settings: response mapping + form-data round-trip; bad values fall back safe', () => {
  const mapped = mapSettingsResponse({
    distribution_period_lock_policy: 'enforce',
    distribution_period_stock_count_required: 1,
    distribution_excel_auto_send_enabled: 0,
    distribution_excel_recovery_sheet_default: 1,
    distribution_print_language: 'urdu',
    distribution_urdu_font_size: 118,
  });
  assert.equal(mapped.distribution_period_lock_policy, 'enforce');
  assert.equal(mapped.distribution_excel_auto_send_enabled, false);
  assert.equal(mapped.distribution_print_language, 'urdu');
  const fd = buildSettingsFormData(mapped, DISTRIBUTION_MODULE4_SETTINGS_FIELDS);
  assert.equal(fd.get('distribution_period_lock_policy'), 'enforce');
  assert.equal(fd.get('distribution_excel_auto_send_enabled'), '0');
  assert.equal(fd.get('distribution_print_language'), 'urdu');
  const fallback = mapSettingsResponse({
    distribution_period_lock_policy: 'banana', distribution_print_language: 'xx',
  });
  assert.equal(fallback.distribution_period_lock_policy, 'off');
  assert.equal(fallback.distribution_print_language, 'english');
});

test('excel pack sheets: recovery off by default, others on', () => {
  assert.deepEqual(defaultExcelSheets(false),
    ['summary', 'sales', 'stock', 'expiry', 'claims', 'scheme']);
  assert.ok(!defaultExcelSheets().includes('recovery'));
  assert.ok(defaultExcelSheets(true).includes('recovery'));
  assert.equal(EXCEL_PACK_SHEETS.find((s) => s.key === 'recovery').defaultOn, false);
});

test('print language: per-print > customer > shop > English', () => {
  assert.equal(resolvePrintLanguage({ perPrint: 'ur', customer: 'en', shop: 'both' }), 'ur');
  assert.equal(resolvePrintLanguage({ customer: 'both', shop: 'ur' }), 'both');
  assert.equal(resolvePrintLanguage({ shop: 'urdu' }), 'ur');
  assert.equal(resolvePrintLanguage({}), 'en');
  assert.equal(normalizePrintLanguage('nonsense'), 'en');
  assert.equal(urlWithPrintLanguage('/print/invoice/5?template=a4', 'ur'),
    '/print/invoice/5?template=a4&lang=urdu');
  assert.equal(urlWithPrintLanguage('/print/invoice/5?lang=en', 'both'),
    '/print/invoice/5?lang=both');
});

test('period lock helpers: badge text, graceful degrade, checklist + balances gates', () => {
  assert.equal(periodLabel('2026-12'), 'Dec 2026');
  assert.equal(periodLabel('2026-12-15', { long: true }), 'December 2026');
  assert.equal(isPeriodLocked({}), false);
  assert.equal(isPeriodLocked({ period_locked: 0 }), false);
  assert.equal(isPeriodLocked({ period_locked: true }), true);
  assert.equal(periodLockedBadgeText({ period_locked: 1, date: '2026-12-03' }),
    '🔒 Period Locked · Dec 2026');
  assert.equal(periodLockedBadgeText({ locked_period: '2026-11' }),
    '🔒 Period Locked · Nov 2026');
  assert.equal(periodLockedBadgeText({ date: '2026-12-03' }), '');

  const items = normalizeChecklist([
    { key: 'backup', label: 'Backup', status: 'done' },
    { key: 'claims', label: 'Claims', status: 'carry' },
  ]);
  assert.equal(checklistCanClose(items), true);
  assert.equal(checklistCanClose([
    ...items, { key: 'daybook', label: 'Day book', status: 'blocked' },
  ]), false);
  assert.equal(openingBalancesMatch([
    { label: 'Receivable', closing: 100.10, opening: 100.1 },
  ]), true);
  assert.equal(openingBalancesMatch([
    { label: 'Receivable', closing: 100, opening: 99 },
  ]), false);
  assert.equal(openingBalancesMatch([]), false);
});

const sample = {
  shop: { name: 'City Pharmacy', licence_no: '05-355-0000', ntn: '0000000-0' },
  customer: {
    name: 'Al-Shifa Pharmacy', urdu_name: 'الشفا فارمیسی',
    licence_no: '05-355-1111', ntn: '1111111-1',
    town: 'Sillanwali', salesman: 'Sample',
  },
  invoice: {
    number: 'INV-1', date: '2026-12-27',
    items: [{
      name: 'Panadol Extra 500mg', batch: 'B1', expiry: '2027-06',
      qty: 10, bonus: 2, rate: 450, discount: 0, amount: 4500,
      scheme_note: 'اسکیم: 10 خریدیں، 2 مفت',
    }],
    subtotal: 4500, discount: 0, total: 9500,
    previous_balance: 2000, paid: 0, to_collect: 11500,
  },
};

test('urdu invoice A4 + thermal: RTL, Nastaliq/Naskh, English digits, to-collect, signatures', () => {
  for (const paper of ['a4', 'thermal80']) {
    const html = urduInvoiceHtml({ ...sample, paper, language: 'ur' });
    assert.ok(html.includes('lang="ur" dir="rtl"'), `${paper} rtl`);
    assert.ok(html.includes('Noto Nastaliq Urdu'), `${paper} nastaliq body`);
    assert.ok(html.includes('Noto Naskh Arabic'), `${paper} naskh headings`);
    assert.ok(html.includes('وصول کرنا ہے'), `${paper} to collect`);
    assert.ok(html.includes('Rs 9,500.00'), `${paper} english-digit total`);
    assert.ok(html.includes('Rs 11,500.00'), `${paper} english-digit collect`);
    assert.ok(!/[۰-۹]/.test(html), `${paper} no urdu numerals`);
    assert.ok(html.includes('Panadol Extra 500mg'), `${paper} english product`);
    assert.ok(html.includes('الشفا فارمیسی'), `${paper} urdu customer`);
    assert.ok(html.includes('05-355-1111') && html.includes('1111111-1'),
      `${paper} licence + ntn`);
    assert.ok(html.includes('Sillanwali'), `${paper} town`);
    assert.ok(html.includes('اسکیم: 10 خریدیں، 2 مفت'), `${paper} scheme note`);
    assert.ok(html.includes('گاہک کے دستخط'), `${paper} customer signature`);
    assert.ok(html.includes('سپلائی مین کے دستخط'), `${paper} supply man signature`);
  }
  assert.ok(urduInvoiceHtml({ ...sample, paper: 'thermal80' }).includes('80mm'));
  // Both = Urdu + English headings together; totals identical.
  const bothHtml = urduInvoiceHtml({ ...sample, language: 'both' });
  assert.ok(bothHtml.includes('دوائی کا نام') && bothHtml.includes('Product'));
  assert.ok(bothHtml.includes('Rs 9,500.00'));
  // Empty Urdu customer name falls back to English, bill never breaks.
  const fallback = urduInvoiceHtml({
    ...sample, customer: { name: 'English Only Pharmacy' },
  });
  assert.ok(fallback.includes('English Only Pharmacy'));
  assert.equal(fmtEnglishDigits(9500), '9,500.00');
});

test('urdu recovery / ledger / stock templates: RTL headings, English digits', () => {
  const recovery = urduRecoveryHtml({
    shop: sample.shop, town: 'Sillanwali', date: '2026-12-27',
    rows: [{ urdu_name: 'الشفا فارمیسی', balance: 11500 }],
    total_due: 11500,
  });
  assert.ok(recovery.includes('dir="rtl"') && recovery.includes('وصولی شیٹ'));
  assert.ok(recovery.includes('وصول کرنا ہے') && recovery.includes('Rs 11,500.00'));

  const ledger = urduLedgerHtml({
    shop: sample.shop, customer: sample.customer,
    rows: [{ date: '2026-12-27', description: 'بل', debit: 9500, credit: 0, balance: 11500 }],
    closing_balance: 11500,
  });
  assert.ok(ledger.includes('گاہک کھاتہ') && ledger.includes('9,500.00'));

  const stock = urduStockHtml({
    shop: sample.shop, date: '2026-12-27',
    rows: [{ name: 'Panadol Extra 500mg', company: 'GSK', qty: 240, expiry: '2027-06', value: 96000 }],
    total_value: 96000,
  });
  assert.ok(stock.includes('اسٹاک رپورٹ') && stock.includes('موجود مقدار'));
  assert.ok(stock.includes('Panadol Extra 500mg') && stock.includes('Rs 96,000.00'));
  assert.ok(!/[۰-۹]/.test(recovery + ledger + stock));
});

test('routes + page search + dashboard + settings wiring present', () => {
  const routes = read('resources/js/routes/index.jsx');
  for (const p of ['/distribution/period-close', '/distribution/excel-pack',
    '/distribution/urdu-printing']) {
    assert.ok(routes.includes(p), `route ${p}`);
  }
  assert.ok(routes.includes('perm="excel_pack.view"'), 'excel guard perm');
  const search = read('resources/js/components/PageSearchModal.jsx');
  for (const label of ['Period Close', 'Principal Excel Pack', 'Urdu Printing']) {
    assert.ok(search.includes(label), `page search ${label}`);
  }
  const dash = read('resources/js/pages/Dashboard.jsx');
  assert.ok(dash.includes('Module4Reminders'), 'dashboard reminders');
  const setting = read('resources/js/pages/Setting.jsx');
  assert.ok(setting.includes('DistributionModule4Setting'));
  assert.ok(setting.includes('UrduPrintingSetting'));
});

test('module4 page: contract calls, CLOSE+password, PIN+reason, manual share, Ctrl+Alt', () => {
  const page = read('resources/js/pages/Distribution/Module4.jsx');
  for (const s of [
    'periods/${period}/checklist', 'periods/${period}/opening-balances',
    'periods/${period}/close', 'periods/${period}/unlock',
    'years/${year}', 'periods/events', 'periods/reminders',
    'excel-pack/preview', 'excel-pack/download', 'excel-pack/share/',
    'confirm_text', 'manager_pin', 'expected_opening',
    'Type CLOSE to confirm', 'Manager PIN', 'Reason (required)',
    'off by default', 'Auto-send: Off', 'Preview Pack',
    'Email to Company', 'WhatsApp', 'urduInvoiceHtml',
    'ctrlKey && e.altKey',
  ]) {
    assert.ok(page.includes(s), `page contains ${s}`);
  }
});

test('print popup language override + customer urdu fields + locked badges wired', () => {
  const popup = read('resources/js/components/PrintPopup.jsx');
  assert.ok(popup.includes('data-print-language'), 'language buttons');
  assert.ok(popup.includes('urlWithPrintLanguage'), 'lang on print url');
  assert.ok(popup.includes('distribution_print_language'), 'shop default');
  assert.ok(popup.includes('customerPrintLanguage'), 'customer choice');

  const customer = read('resources/js/pages/Customers/CustomerForm.jsx');
  for (const f of ['urdu_name', 'urdu_address', 'print_language']) {
    assert.ok(customer.includes(f), `customer ${f}`);
  }

  for (const p of [
    'resources/js/pages/SaleInvoice/Index.jsx',
    'resources/js/pages/SaleInvoice/Show.jsx',
    'resources/js/pages/Ledger/CustomerLedgerPage.jsx',
  ]) {
    assert.ok(read(p).includes('PeriodLockedBadge'), `${p} badge`);
  }
  const m4page = read('resources/js/pages/Distribution/Module4.jsx');
  assert.ok(m4page.includes('data?.sheets ? data'),
    'excel preview keeps whole pack (pack.data is per-sheet rows)');
  const index = read('resources/js/pages/SaleInvoice/Index.jsx');
  assert.ok(index.includes('isPeriodLocked(invoice)'), 'list read-only affordance');
});

test('product search modal zero-diff vs Module 3 HEAD', () => {
  const diff = execFileSync('git', [
    'diff', 'HEAD', '--name-only', '--',
    'resources/js/components/ProductSearchInput.jsx',
    'resources/js/utils/productSearchCore.js',
  ], { cwd: root, encoding: 'utf8' }).trim();
  assert.equal(diff, '', `modal files changed: ${diff}`);
});
