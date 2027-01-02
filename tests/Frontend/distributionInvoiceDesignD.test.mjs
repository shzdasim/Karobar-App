// Distribution Invoice redesign D (Three Quiet Cards, Malik's pick):
// Customer / Route & People / Payment collapsible cards above a dominant
// product grid, sticky totals bar below. Every pre-existing field stays
// mounted (card bodies hide, never unmount); product search modal wiring,
// keyboard flow and money handlers are untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const form = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
const header = read('resources/js/components/distribution/DistributionInvoiceHeader.jsx');
const css = read('resources/css/app.css');

test('three collapsible cards with summaries, bodies mounted-but-hidden', () => {
  for (const id of ['dist-card-customer', 'dist-card-route', 'dist-card-payment']) {
    assert.match(form, new RegExp(`data-testid="${id}"`));
  }
  assert.match(form, /cardHead\("customer", "Customer"\)/);
  assert.match(form, /cardHead\("route", "Route & People"\)/);
  assert.match(form, /cardHead\("payment", "Payment"\)/);
  // Keyboard-accessible disclosure buttons.
  assert.match(form, /aria-expanded=\{openCards\[key\]\}/);
  assert.match(form, /aria-controls=\{`dist-card-body-\$\{key\}`\}/);
  for (const key of ['customer', 'route', 'payment']) {
    assert.match(form, new RegExp(`id="dist-card-body-${key}" hidden=\\{!openCards\\.${key}\\}`));
  }
  // Collapsed glance lines: date/due/prev balance, town/salesman, method.
  // Previous balance moved to the one-line PartyInfoCard under the summary.
  assert.match(form, /<PartyInfoCard/);
  assert.match(form, /routeSummary/);
  assert.match(form, /Area \/ Med Rep \/ Doctor inside/);
  assert.match(form, /paymentMethodLabel/);
});

test('all existing fields preserved inside the cards', () => {
  for (const token of [
    'data-testid="wholesale-customer-select"', 'posted_number', 'due_date',
    'doctor_name', 'patient_name', 'PrescriptionUploader', 'PartyInfoCard',
    'channel="wholesale"', 'ATL_LABELS',
    'DistributionInvoiceHeader', 'name="remarks"', 'Order Breakdown',
    'handleInvoiceTypeChange', 'name="total_receive"', 'PaymentAccountSelector',
    'name="discount_percentage"', 'name="discount_amount"',
    'name="tax_percentage"', 'name="tax_amount"', 'Cash Given',
    'InsuranceSplitSelect', 'LoyaltyRedeem', 'Adv tax 236H',
    'InvoiceDraftIndicator', 'holdAndNew', 'InvoiceDraftsModal',
  ]) {
    assert.ok(form.includes(token), `missing ${token}`);
  }
  // Route selects still come from the distribution header component.
  for (const id of ['distribution-invoice-town', 'distribution-invoice-area',
    'distribution-invoice-salesman', 'distribution-invoice-med-rep',
    'distribution-invoice-doctor']) {
    assert.ok(header.includes(id), `missing ${id}`);
  }
});

test('licence/NTN warning is a one-line expandable chip in Payment card', () => {
  assert.match(form, /showLicenceWarning=\{false\}/);
  assert.match(form, /dist-licence-warn-line/);
  assert.match(form, /licenceWarningText\(selectedCustomer/);
  assert.match(form, /not blocked/);
  assert.match(form, /manager PIN on save/);
  // Header banner still available to other callers by default.
  assert.match(header, /showLicenceWarning = true/);
  assert.match(header, /showLicenceWarning && warning/);
});

test('sticky totals bar + dominant grid; modal/keyboard untouched', () => {
  assert.match(form, /id="wholesale-summary-footer" className="shrink-0 sticky bottom-0/);
  for (const label of ['Lines / Units', 'Gross', 'Discount', 'Tax', 'Net Total',
    'Received', 'Remaining Due', 'Create Invoice (Alt+S)']) {
    assert.ok(form.includes(label), `missing totals label ${label}`);
  }
  assert.match(form, /2 · Line items/);
  assert.match(form, /import ProductSearchInput from/);
  assert.doesNotMatch(form, /ProductSearchModal/);
  assert.match(form, /isAltOrCtrlKey\(e, "s"\)/);
  assert.match(form, /virtualRows\.win/);
  assert.match(css, /\.dist-card-head/);
  assert.match(css, /\.dist-totals-bar/);
});

test('invoice number and other info always visible, no extra header row', () => {
  // Title-bar chip: posted number when saved, Auto on Save when new.
  assert.match(form, /data-testid="dist-invoice-number"/);
  assert.match(form, /Invoice #: \{invoiceNumberLabel\}/);
  assert.match(form, /form\.posted_number \|\| \(saleId \? `#\$\{saleId\}` : "Auto on Save"\)/);
  // Date/due/terms/limit/status in title bar (xl) AND customer card
  // summary line that already existed — grid height unchanged.
  assert.match(form, /data-testid="dist-invoice-info"/);
  assert.match(form, /data-testid="dist-customer-info-summary"/);
  for (const label of ['`Date ${form.date', '`Due ${form.due_date',
    '`Terms ${creditTermsLabel}`', '`Limit ${creditLimitLabel}`',
    '`Status ${invoiceStatusLabel}`']) {
    assert.ok(form.includes(label), `missing ${label}`);
  }
  // Wholesale terms/limit fields with general fallback, like server.
  assert.match(form, /wholesale_credit_days \?\? selectedCustomer\?\.credit_days/);
  assert.match(form, /wholesale_credit_limit \?\? selectedCustomer\?\.credit_limit/);
  // Prev balance labelled as such on the party line; town/salesman
  // labelled in route summary; cash/credit toggle stays visible.
  assert.match(form, /balanceWord="Prev balance"/);
  assert.match(form, /`Town \$\{distTownName\}`/);
  assert.match(form, /`Salesman \$\{distSalesmanName\}`/);
  assert.match(form, /Debit \(Cash\)/);
  assert.match(form, /Credit \(Ledger\)/);
});
