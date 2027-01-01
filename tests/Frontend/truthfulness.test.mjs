// Truthfulness fixes (2026-12-17 Impeccable/UI-UX/keyboard audit):
// Dashboard CTA/KPI/fetch-fail, report counts/subtitles/footers,
// stale page titles, duplicate Cash in Hand ledger select, disabled
// buttons looking disabled. Unit tests for the pure helpers plus
// source pins for the JSX wiring (no DOM harness in this repo).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { reportCountLabel } from '../../resources/js/pages/Reports/reportCountLabel.js';
import {
  isCanonicalCashAccount,
  ledgerAccountOptions,
  ledgerAccountSelectValue,
} from '../../resources/js/utils/cashAccount.js';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('reportCountLabel: never a false zero before load or after failure', () => {
  assert.equal(reportCountLabel({ loading: false, loadError: false, hasLoaded: false, label: '0 records' }),
    'Not loaded yet — click Load Report');
  assert.equal(reportCountLabel({ loading: true, loadError: false, hasLoaded: false, label: '0 records' }),
    'Loading…');
  assert.equal(reportCountLabel({ loading: false, loadError: true, hasLoaded: false, label: '0 records' }),
    'Failed to load — click Load Report to retry');
  assert.equal(reportCountLabel({ loading: false, loadError: false, hasLoaded: true, label: '0 records' }),
    '0 records');
  assert.equal(reportCountLabel({ loading: true, loadError: false, hasLoaded: true, label: '3429 items in stock' }),
    '3429 items in stock');
});

test('canonical Cash in Hand is deduped from ledger account options', () => {
  const accounts = [
    { id: 1, name: 'Cash in Hand (Drawer)', type: 'cash', code: 'cash_drawer', is_default: true },
    { id: 2, name: 'Petty Cash', type: 'cash', code: null, is_default: false },
    { id: 3, name: 'Meezan Bank', type: 'bank', code: null, is_default: true },
  ];
  const types = { cash: 'cash', bank_transfer: 'bank' };
  assert.equal(isCanonicalCashAccount(accounts[0]), true);
  assert.equal(isCanonicalCashAccount(accounts[1]), false);
  assert.equal(isCanonicalCashAccount(accounts[2]), false);
  // Cash: canonical row excluded (empty option represents it), other cash kept.
  assert.deepEqual(ledgerAccountOptions(accounts, 'cash', types).map((a) => a.id), [2]);
  assert.deepEqual(ledgerAccountOptions(accounts, 'bank_transfer', types).map((a) => a.id), [3]);
  // Stored canonical id displays as the empty Cash in Hand option.
  assert.equal(ledgerAccountSelectValue(accounts, 'cash', 1), '');
  assert.equal(ledgerAccountSelectValue(accounts, 'cash', 2), 2);
  assert.equal(ledgerAccountSelectValue(accounts, 'cash', null), '');
});

test('Dashboard: New Sale CTA targets a real route, KPIs keyboard-activatable, fetch fail is not Rs 0', () => {
  const src = readSrc('resources/js/pages/Dashboard.jsx');
  assert.ok(src.includes('to="/sale-invoices/create/retail"'));
  assert.ok(!src.includes('to="/sale-invoices/create"'));
  assert.ok(src.includes('aria-label="Net Sales — view all sale invoices"'));
  assert.ok(src.includes('aria-label="Purchases — view all purchase invoices"'));
  assert.equal((src.match(/onKeyDown=\{\(e\) => \{ if \(e\.key === "Enter"/g) || []).length, 2);
  // booted only on success: the finally block must not set it.
  assert.ok(!/finally \{[^}]*setBooted\(true\)/.test(src));
  assert.ok(src.includes('setLoadError(true)'));
  assert.ok(src.includes('figures are unavailable, not zero'));
});

test('paginated reports subtitle uses server total, not page count', () => {
  for (const [file, noun] of [
    ['CurrentStockReport.jsx', 'items in stock'],
    ['NearExpiryProductReport.jsx', 'items expiring'],
    ['StockAdjustmentReport.jsx', 'adjustments'],
    ['CostOfSaleDetailReport.jsx', 'invoice(s)'],
  ]) {
    const src = readSrc(`resources/js/pages/Reports/${file}`);
    assert.ok(src.includes('pagination?.total'), `${file} uses pagination.total`);
    assert.ok(src.includes('reportCountLabel'), `${file} uses reportCountLabel`);
    assert.ok(!src.includes(`<span className="truncate">{rows.length} ${noun}</span>`), `${file} no page-count subtitle`);
  }
});

test('detail/missing/comprehensive reports show showing-of-total, server summary', () => {
  const sale = readSrc('resources/js/pages/Reports/SaleDetailReport.jsx');
  assert.ok(sale.includes('serverSummary.invoice_count'));
  assert.ok(sale.includes('Showing ${data.length} of ${summary.invoiceCount} invoices'));
  const missing = readSrc('resources/js/pages/Reports/MissingReports.jsx');
  assert.ok(missing.includes('payload?.rows?.total'));
  assert.ok(missing.includes('Showing ${rows.length} of ${reportTotal}'));
  const pc = readSrc('resources/js/pages/Reports/ProductComprehensiveReport.jsx');
  assert.ok(pc.includes('responseData.transactions?.data'), 'paginator unwrapped');
  assert.ok(pc.includes('totalTransactions'));
  const cos = readSrc('resources/js/pages/Reports/CostOfSaleReport.jsx');
  assert.ok(cos.includes('res.data?.totals'), 'server totals used');
});

test('pagination footer does not claim 0 of 0 before load', () => {
  const src = readSrc('resources/js/pages/Reports/ReportPagination.jsx');
  assert.ok(src.includes('No results loaded yet.'));
  assert.ok(src.includes('No records found.'));
});

test('stale titles: unmapped routes set their own title via usePageTitle', () => {
  for (const [file, title] of [
    ['resources/js/pages/HomeUse/index.jsx', 'Home / Personal Use - Karobar App'],
    ['resources/js/pages/Doctors/Create.jsx', 'Add Doctor - Karobar App'],
    ['resources/js/pages/Doctors/Edit.jsx', 'Edit Doctor - Karobar App'],
    ['resources/js/pages/Customers/Show.jsx', 'Customer Details - Karobar App'],
    ['resources/js/pages/Expenses/index.jsx', 'Edit Expense - Karobar App'],
  ]) {
    const src = readSrc(file);
    assert.ok(src.includes('usePageTitle'), file);
    assert.ok(src.includes(title), file);
  }
  const hook = readSrc('resources/js/utils/usePageTitle.js');
  assert.ok(hook.includes('MutationObserver'), 're-asserts against layout overwrite');
});

test('disabled buttons look disabled in app.css', () => {
  const css = readSrc('resources/css/app.css');
  assert.ok(/button:disabled \{\s*cursor: not-allowed;[\s\S]*?opacity: 0\.8;/.test(css),
    'global disabled style: not-allowed + 0.8 opacity (readable, 2026-12-23)');
});

test('ledgers use deduped account options', () => {
  for (const file of ['CustomerLedgerPage.jsx', 'SupplierLedgerPage.jsx']) {
    const src = readSrc(`resources/js/pages/Ledger/${file}`);
    assert.ok(src.includes('ledgerAccountOptions(accounts'), file);
    assert.ok(src.includes('ledgerAccountSelectValue(accounts'), file);
  }
});
