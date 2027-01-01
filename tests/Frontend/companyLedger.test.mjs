// Company Ledger (proposal row 1) — frontend: nav/route/search
// gating, paisa-exact allocation maths, Off/Warn/Enforce purchase
// gate (retail never blocked), COMPANYS paste parsing, parked
// opening normalising, settings field round-trip, print sheet.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseDistributionContext, distributionNavSections,
  DISTRIBUTION_COMPANY_LEDGER_SETTINGS_FIELDS,
} from '../../resources/js/utils/distribution.js';
import { NAV_SECTIONS } from '../../resources/js/utils/navigation.js';
import { assignDepartments, searchBloom } from '../../resources/js/utils/focusPanel.js';
import {
  COMPANY_LEDGER_PERM, allocationState, companyAllocationGate,
  companyLedgerPrintHtml, normalizeLedger, normalizeOpeningBatch,
  normalizeSummary, normalizeUnallocatedPurchase, parseOpeningPaste,
} from '../../resources/js/utils/companyLedger.js';
import { SETTINGS_TABS, buildSettingsSearchIndex, searchSettings }
  from '../../resources/js/components/settings/settingsCatalog.js';
import {
  SETTINGS_FIELD_GROUPS, defaultSettingsForm, mapSettingsResponse,
  buildSettingsFormData,
} from '../../resources/js/components/settings/settingsForm.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const retail = parseDistributionContext(null);
const both = parseDistributionContext({ business_mode: 'both', distribution_entitled: 1 });
const distOnly = parseDistributionContext({ business_mode: 'distribution', distribution_entitled: 1 });

test('nav: Company Ledger distribution-only, perm-gated, in Distribution dept', () => {
  assert.ok(!distributionNavSections(NAV_SECTIONS, retail)
    .flatMap((s) => s.items).some((i) => i.name === 'Company Ledger'));
  for (const ctx of [both, distOnly]) {
    const sections = distributionNavSections(NAV_SECTIONS, ctx);
    const item = sections.flatMap((s) => s.items).find((i) => i.name === 'Company Ledger');
    assert.ok(item, 'nav item present');
    assert.equal(item.path, '/distribution/company-ledger');
    assert.equal(item.perm, COMPANY_LEDGER_PERM);
    for (const a of ['company ledger', 'principal', 'companys']) {
      assert.ok(item.aliases.includes(a), `alias ${a}`);
    }
    const dept = assignDepartments(sections).find((d) => d.key === 'distribution');
    assert.ok(dept.items.some((i) => i.name === 'Company Ledger'), 'in Distribution dept');
    const names = dept.items.map((i) => i.name);
    assert.ok(names.indexOf('Company Ledger') === names.indexOf('Company Claims') + 1,
      'sits right after Company Claims');
  }
});

test('Alt+K bloom: company ledger / principal / COMPANYS find the page', () => {
  const sections = distributionNavSections(NAV_SECTIONS, both);
  const items = assignDepartments(sections).flatMap((d) => d.items);
  for (const q of ['company ledger', 'principal', 'companys']) {
    const hits = searchBloom(items, q);
    assert.ok(hits.some((i) => i.path === '/distribution/company-ledger'),
      `"${q}" -> ${hits.map((h) => h.name).join(', ')}`);
  }
  assert.equal(searchBloom(items, 'company ledger')[0].path, '/distribution/company-ledger');
});

test('route + page search wired with the same permission', () => {
  const routes = read('resources/js/routes/index.jsx');
  assert.ok(routes.includes('/distribution/company-ledger'));
  assert.ok(routes.includes(`perm="${COMPANY_LEDGER_PERM}"`));
  const search = read('resources/js/components/PageSearchModal.jsx');
  assert.ok(search.includes('Company Ledger') && search.includes('companys'));
  const page = read('resources/js/pages/Distribution/CompanyLedger.jsx');
  for (const ep of ['/summary', '/purchases/unallocated', '/allocations',
    '/opening/preview', '/opening/${decision.batch.id}/${decision.action}', '/entries', '/reverse', '/export']) {
    assert.ok(page.includes(ep), `API ${ep}`);
  }
  assert.match(page, /NOT posted/, 'parked warning visible');
  assert.ok(page.includes('park: true'), 'preview is pure; park:true parks the batch');
  assert.match(page, /net we owe goes up, same as a claim settlement/,
    'receipt reduces receivable, net payable rises');
});

test('allocation maths is paisa-exact', () => {
  const exact = allocationState(1000.10, [
    { company_id: 1, amount: 600.05 }, { company_id: 2, amount: '400.05' },
  ]);
  assert.equal(exact.exact, true);
  assert.equal(exact.remaining, 0);
  const short = allocationState(1000, [{ company_id: 1, amount: 999.99 }]);
  assert.equal(short.exact, false);
  assert.equal(short.remaining, 0.01);
  const over = allocationState(1000, [{ company_id: 1, amount: 1000.01 }]);
  assert.equal(over.over, true);
  const dup = allocationState(1000, [
    { company_id: 1, amount: 500 }, { company_id: '1', amount: 500 },
  ]);
  assert.equal(dup.duplicate, true);
  assert.equal(allocationState(1000, []).empty, true);
  // Blank/zero rows never post.
  assert.deepEqual(allocationState(1000, [
    { company_id: '', amount: 1000 }, { company_id: 3, amount: 0 },
  ]).rows, []);
});

test('purchase gate: retail never blocked; Off/Warn/Enforce in distribution', () => {
  const none = [];
  assert.equal(companyAllocationGate({
    hasDistribution: false, mode: 'enforce', totalAmount: 5000, allocations: none,
  }).block, false, 'retail never blocked even on Enforce');
  assert.equal(companyAllocationGate({
    hasDistribution: true, mode: 'off', totalAmount: 5000, allocations: none,
  }).block, false);
  const warn = companyAllocationGate({
    hasDistribution: true, mode: 'warn', totalAmount: 5000, allocations: none,
  });
  assert.deepEqual([warn.block, warn.warn], [false, true]);
  assert.equal(companyAllocationGate({
    hasDistribution: true, mode: 'enforce', totalAmount: 5000, allocations: none,
  }).block, true);
  assert.equal(companyAllocationGate({
    hasDistribution: true, mode: 'enforce', totalAmount: 5000,
    allocations: [{ company_id: 1, amount: 5000 }],
  }).block, false, 'exact split passes Enforce');
  assert.equal(companyAllocationGate({
    hasDistribution: true, mode: 'off', totalAmount: 5000,
    allocations: [{ company_id: 1, amount: 6000 }],
  }).block, true, 'over-split is wrong data in every mode');
});

test('summary: net = payable - claims; parked opening stays out of net', () => {
  const s = normalizeSummary({
    companies: [
      { company_id: 1, company_name: 'GSK', payable: 9102400, claims_receivable: 42500, unallocated: 0, parked_opening: 500000 },
      { id: 2, name: 'Premier', payable: 1000, claims_receivable: 0 },
    ],
  });
  assert.equal(s.companies[0].net, 9059900);
  assert.equal(s.totals.payable, 9103400);
  assert.equal(s.totals.net, 9060900);
  assert.equal(s.totals.parkedOpening, 500000);
  assert.deepEqual(normalizeSummary(null).companies, []);
});

test('ledger: running balance from opening when server omits it', () => {
  const l = normalizeLedger({
    company: { id: 1, name: 'GSK' },
    opening_balance: 1000,
    entries: [
      { id: 1, date: '2027-01-01', type: 'purchase', amount: 648000 },
      { id: 2, date: '2027-01-02', type: 'claim', amount: -42500 },
      { id: 3, date: '2027-01-03', type: 'payment', debit: 500000, credit: 0 },
    ],
  });
  assert.deepEqual(l.entries.map((e) => e.runningBalance), [649000, 606500, 106500]);
  assert.equal(l.closingBalance, 106500);
});

test('unallocated purchase normalising keeps remainder exact', () => {
  const p = normalizeUnallocatedPurchase({
    id: 9, posted_number: 'PI-9', supplier_name: 'Premier Distributors',
    posted_date: '2027-01-01', total_amount: 1000.10, allocated_amount: 400.05,
  });
  assert.equal(p.unallocated, 600.05);
});

test('COMPANYS paste: Excel tabs, commas, header, bad lines reported', () => {
  const tsv = parseOpeningPaste('Company\tAmount\nGSK\t1,250,000\nPremier\t840500.50\n');
  assert.equal(tsv.rows.length, 2);
  assert.equal(tsv.total, 2090500.50);
  assert.deepEqual(tsv.errors, []);
  assert.deepEqual(tsv.rows.map((r) => r.direction), ['payable', 'payable']);
  const neg = parseOpeningPaste('GSK\t-42,500\nPremier, -1000');
  assert.deepEqual(neg.rows.map((r) => [r.amount, r.direction]),
    [[-42500, 'receivable'], [-1000, 'receivable']],
    'negative rows sent signed with direction receivable');
  const csv = parseOpeningPaste('GSK, 1,250,000\nBad line here\nSearle, 5000, 2023-02-01, old register');
  assert.equal(csv.rows.length, 2);
  assert.equal(csv.rows[0].amount, 1250000);
  assert.equal(csv.rows[1].opening_date, '2023-02-01');
  assert.equal(csv.rows[1].note, 'old register');
  assert.equal(csv.errors.length, 1, 'bad line reported, not dropped');
});

test('opening batch: parked status + rows + total', () => {
  const b = normalizeOpeningBatch({
    id: 4, status: 'parked',
    rows: [{ company_name: 'GSK', amount: 1250000 }, { company_id: 2, company_name: 'Premier', amount: 10 }],
  });
  assert.equal(b.status, 'parked');
  assert.equal(b.total, 1250010);
  assert.equal(b.rows[0].matched, false);
  assert.equal(b.rows[1].matched, true);
  assert.equal(b.rows[0].direction, 'payable');
  assert.equal(normalizeOpeningBatch({ rows: [{ company_name: 'X', amount: -5 }] })
    .rows[0].direction, 'receivable', 'direction falls back to sign');
});

test('settings: field grouped once, Distribution tab, default Warn, round-trip', () => {
  assert.deepEqual(DISTRIBUTION_COMPANY_LEDGER_SETTINGS_FIELDS,
    ['distribution_require_company_on_purchase']);
  const grouped = Object.values(SETTINGS_FIELD_GROUPS).flat();
  assert.equal(grouped.filter((f) => f === 'distribution_require_company_on_purchase').length, 1);
  const tab = SETTINGS_TABS.find((t) => t.id === 'distribution');
  assert.ok(tab.fields.includes('distribution_require_company_on_purchase'));
  assert.equal(defaultSettingsForm().distribution_require_company_on_purchase, 'warn');
  assert.equal(mapSettingsResponse({}).distribution_require_company_on_purchase, 'warn');
  assert.equal(mapSettingsResponse({
    distribution_require_company_on_purchase: 'enforce',
  }).distribution_require_company_on_purchase, 'enforce');
  assert.equal(mapSettingsResponse({
    distribution_require_company_on_purchase: 'bogus',
  }).distribution_require_company_on_purchase, 'warn');
  const fd = buildSettingsFormData(
    { distribution_require_company_on_purchase: 'off' },
    ['distribution_require_company_on_purchase'],
  );
  assert.equal(fd.get('distribution_require_company_on_purchase'), 'off');
  const hits = searchSettings('company ledger', buildSettingsSearchIndex());
  assert.ok(hits.some((h) => h.tab === 'distribution'), 'settings search finds it');
  assert.ok(read('resources/js/pages/Setting.jsx').includes('DistributionCompanyLedgerSetting'));
});

test('purchase forms: section + gate in Tax and Legacy, modal untouched', () => {
  for (const p of ['PurchaseInvoiceFormTax.jsx', 'PurchaseInvoiceFormLegacy.jsx']) {
    const src = read(`resources/js/pages/PurchaseInvoice/${p}`);
    assert.ok(src.includes('CompanyAllocationSection'), `${p} section`);
    assert.ok(src.includes('companyAllocationGate'), `${p} gate`);
    assert.ok(src.includes('company_allocations: companyGate.state.rows'), `${p} payload`);
    assert.ok(src.includes('ProductSearchInput'), `${p} product search still wired`);
  }
  const section = read('resources/js/components/distribution/CompanyAllocationSection.jsx');
  assert.match(section, /if \(!hasDistribution\) return null/, 'retail sees nothing');
  assert.match(section, /Setting:/, 'Off/Warn/Enforce shown on the form');
});

test('print sheet: A4 English + Urdu headings, exact totals, escaped', () => {
  const base = {
    shopName: 'City <Pharmacy>', companyName: 'GSK', from: '2027-01-01', to: '2027-01-31',
    openingBalance: 1000, closingBalance: 106500,
    entries: [{ date: '2027-01-02', type: 'payment', description: 'Bank', reference: 'CHQ-1', amount: -500000, runningBalance: 106500 }],
  };
  const en = companyLedgerPrintHtml(base);
  assert.match(en, /Company Ledger/);
  assert.match(en, /106,500\.00/);
  assert.ok(!en.includes('City <Pharmacy>'), 'shop name escaped');
  const ur = companyLedgerPrintHtml({ ...base, urdu: true });
  assert.match(ur, /کمپنی لیجر/);
  assert.match(ur, /dir="rtl"/);
  assert.match(ur, /106,500\.00/, 'English digits in Urdu sheet');
});
