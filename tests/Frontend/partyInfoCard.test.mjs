// Party info card (Malik): one-line expandable party strip on
// purchase (Legacy + Tax), retail sale and distribution/wholesale
// invoices — name • phone • exact ledger balance due/advance •
// NTN/licence status, expanding to address, old/remaining bills,
// credit/debit leftover, credit limit and terms. No space waste:
// the old credit strips are gone, the card is one 28px row.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  balanceLabel,
  formatPartyMoney,
  isWalkInPartyName,
  licenceDisplay,
  ntnLabel,
  partyInfoDetails,
  partyInfoLine,
} from '../../resources/js/utils/partyInfo.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const customerInfo = {
  party_type: 'customer', name: 'Ahmed Traders', phone: '03001234567',
  address: 'Main Bazaar, Sillanwali', tax_number: '1234567-8',
  licence: { number: 'DL-99', expiry: '2027-06-30', kind: 'drug_licence', status: 'valid' },
  credit_limit: 500000, credit_days: 30, available_credit: 467968.52,
  net_balance: 32031.48, debit_leftover: 32031.48, credit_leftover: 0,
  open_bills_count: 3, open_bills_amount: 32031.48,
  overdue_count: 1, overdue_amount: 10000, oldest_due_date: '2026-12-01',
  opening_manual_due: 5000, unapplied_credit: 0, credit_status: 'active',
  town_name: 'Sillanwali', area_name: 'Main Bazaar', salesman_name: 'Ali',
};
const supplierInfo = {
  party_type: 'supplier', name: 'Premier Distributors', phone: '03009876543',
  address: 'Industrial Estate', tax_number: null, licence: null,
  credit_limit: 1000000, credit_days: 45, available_credit: 1000000,
  net_balance: -25000, debit_leftover: 25000, credit_leftover: 0,
  open_bills_count: 0, open_bills_amount: 0,
  overdue_count: 0, overdue_amount: 0, credit_status: 'active',
};

test('money + balance words are exact to the paisa, plain for a layman', () => {
  assert.equal(formatPartyMoney(32000), 'Rs 32,000');
  assert.equal(formatPartyMoney(148.48), 'Rs 148.48');
  assert.equal(formatPartyMoney(-25000), 'Rs 25,000');
  assert.equal(balanceLabel(32031.48), 'Balance Rs 32,031.48 due');
  assert.equal(balanceLabel(-25000), 'Balance Rs 25,000 advance');
  assert.equal(balanceLabel(0), 'Balance Rs 0 settled');
  assert.equal(ntnLabel(customerInfo), 'NTN 1234567-8');
  assert.equal(ntnLabel(supplierInfo), 'NTN missing');
  assert.equal(isWalkInPartyName('Walk-In Customer'), true);
  assert.equal(isWalkInPartyName('Ahmed Traders'), false);
});

test('one line: name, phone, balance, NTN, licence (+ overdue chip)', () => {
  const line = partyInfoLine({ type: 'customer', info: customerInfo, party: null });
  assert.deepEqual(line.map((s) => s.text), [
    'Ahmed Traders', '03001234567', 'Balance Rs 32,031.48 due',
    'NTN 1234567-8', 'Licence valid', 'Overdue Rs 10,000',
  ]);
  // Supplier advance + missing NTN; no licence segment (no such column).
  const sup = partyInfoLine({ type: 'supplier', info: supplierInfo, party: null });
  assert.deepEqual(sup.map((s) => s.text), [
    'Premier Distributors', '03009876543', 'Balance Rs 25,000 advance', 'NTN missing',
  ]);
});

test('loading/error never shows a stale party-field balance', () => {
  const party = { name: 'Ahmed Traders', phone: '03001234567', credit_limit: 1 };
  const loading = partyInfoLine({ type: 'customer', info: null, party, state: 'loading' });
  assert.deepEqual(loading.map((s) => s.text),
    ['Ahmed Traders', '03001234567', 'Loading balance…']);
  const error = partyInfoLine({ type: 'customer', info: null, party, state: 'error' });
  assert.equal(error.at(-1).text, 'Balance unavailable');
});

test('licence wording: missing / expired / on-file without expiry', () => {
  assert.equal(licenceDisplay({ licence: null }, {}).label, 'Licence missing');
  assert.equal(licenceDisplay(
    { licence: { number: 'DL-1', expiry: '2020-01-01', kind: 'drug_licence', status: 'expired' } }, {}
  ).label, 'Licence expired');
  // Number on file, no expiry: honest "on file", not valid, not missing.
  assert.equal(licenceDisplay(
    { licence: { number: 'DL-1', expiry: null, kind: 'drug_licence', status: 'missing' } }, {}
  ).label, 'Licence on file');
  assert.equal(licenceDisplay(
    { licence: { number: 'PMDC-7', expiry: '2028-01-01', kind: 'registration', status: 'valid' } }, {}
  ).label, 'Registration valid');
});

test('expanded details carry every field Malik named', () => {
  const rows = Object.fromEntries(
    partyInfoDetails({ type: 'customer', info: customerInfo, party: null }));
  assert.equal(rows.Address, 'Main Bazaar, Sillanwali');
  assert.equal(rows.Phone, '03001234567');
  assert.equal(rows.NTN, '1234567-8');
  assert.match(rows.Licence, /DL-99 · expires 2027-06-30 · valid/);
  assert.equal(rows['Credit limit'], 'Rs 500,000');
  assert.equal(rows.Terms, '30 days');
  assert.equal(rows['Old / remaining bills'], '3 bills · Rs 32,031.48');
  assert.match(rows.Overdue, /1 bill · Rs 10,000 · oldest due 2026-12-01/);
  assert.equal(rows['Debit leftover (owes us)'], 'Rs 32,031.48');
  assert.equal(rows['Credit leftover (advance)'], 'Rs 0');
  assert.equal(rows['Town / Area'], 'Sillanwali · Main Bazaar');

  const sup = Object.fromEntries(
    partyInfoDetails({ type: 'supplier', info: supplierInfo, party: null }));
  assert.equal(sup.NTN, 'Missing');
  assert.equal(sup['Credit leftover (we owe)'], 'Rs 0');
  assert.equal(sup['Debit leftover (advance paid)'], 'Rs 25,000');
  assert.equal(sup.Terms, '45 days');
});

test('component: ledger endpoint, expandable, walk-in hidden, retry', () => {
  const card = read('resources/js/components/PartyInfoCard.jsx');
  assert.match(card, /\/api\/party-info\/\$\{type\}\/\$\{id\}/);
  assert.match(card, /data-testid="party-info-card"/);
  assert.match(card, /aria-expanded=\{expanded\}/);
  assert.match(card, /isWalkInPartyName/);
  assert.match(card, /Retry/);
  assert.match(card, /After this bill/);
  // Switching party clears the old balance before the fetch lands.
  assert.match(card, /setInfo\(null\);\s*\n\s*setState\("loading"\);/);
});

test('all four invoice forms use the card; old credit strips gone', () => {
  const forms = {
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx': 'type="supplier"',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx': 'type="supplier"',
    'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx': 'channel="retail"',
    'resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx': 'channel="wholesale"',
  };
  for (const [file, marker] of Object.entries(forms)) {
    const src = read(file);
    assert.match(src, /import PartyInfoCard from "@\/components\/PartyInfoCard\.jsx"/, file);
    assert.ok(src.includes('<PartyInfoCard'), file);
    assert.ok(src.includes(marker), `${file} missing ${marker}`);
    assert.doesNotMatch(src, /credit-summary/, `${file} still fetches credit-summary`);
    assert.doesNotMatch(src, /CreditSummary/, `${file} still holds credit summary state`);
  }
  // Due-date pickers survive as the card's right slot on credit bills.
  for (const file of [
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx',
    'resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx',
    'resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx',
  ]) {
    assert.match(read(file), /rightSlot=\{form\.invoice_type === "credit"/, file);
  }
  // Wholesale card sits outside the collapsible body so the balance
  // stays visible when the Customer card quiets down.
  const wholesale = read('resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx');
  assert.ok(
    wholesale.indexOf('<PartyInfoCard') < wholesale.indexOf('id="dist-card-body-customer"'),
    'wholesale party card must render above the collapsible body');
});

test('party-info balance is never served from the memory cache', () => {
  const setup = read('resources/js/context/axiosSetup.js');
  assert.match(setup, /party-info\\\/\(customer\|supplier\)/);
});
