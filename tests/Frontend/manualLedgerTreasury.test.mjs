// Manual customer/supplier ledger treasury UI contract (2026-12-17).
//
// Malik added a manual customer-ledger row and it had no cash effect.
// The server now posts new manual rows to Cash in Hand by default
// (server/tests/accounting-manual-ledger.test.mjs proves the exact UI
// payload end to end on a scratch DB); these pins keep the UI entry
// points honest: new-row defaults, payload money fields, typed-but-
// uncommitted amounts, partial-save retry safety, and a visible
// historical-vs-posting state. Source contract only — no DOM harness
// in this repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

const PAGES = [
  {
    name: 'customer',
    src: readSrc('resources/js/pages/Ledger/CustomerLedgerPage.jsx'),
    endpoint: '/api/customer-ledger',
    paidField: 'total_received',
    creditedField: 'credited_amount',
    savedId: 'data?.row?.id',
  },
  {
    name: 'supplier',
    src: readSrc('resources/js/pages/Ledger/SupplierLedgerPage.jsx'),
    endpoint: '/api/supplier-ledger',
    paidField: 'total_paid',
    creditedField: 'debited_amount',
    savedId: 'data?.data?.id',
  },
];

for (const page of PAGES) {
  test(`${page.name} ledger: new manual/payment rows default to cash posting, Historical unchecked`, () => {
    // Both add-row factories (manual + payment) carry the same defaults.
    const defaults = page.src.match(/payment_method: "cash",\s*\n\s*account_id: null,\s*\n\s*cash_effect: true,/g) || [];
    assert.equal(defaults.length, 2, 'addPaymentNow + addManualNow defaults');
    assert.match(page.src, /checked=\{r\.cash_effect === false\}/, 'Historical checkbox is the inverse of cash_effect');
    assert.match(page.src, /onChange=\{\(e\) => handleField\(r\.__i, "cash_effect", !e\.target\.checked\)\}/);
    // Existing/pre-existing rows load cash_effect as stored (historical
    // until explicitly switched on) — a plain save invents no movement.
    assert.match(page.src, /c\.cash_effect = c\.cash_effect === true \|\| c\.cash_effect === 1 \|\| c\.cash_effect === "1";/);
  });

  test(`${page.name} ledger: save payload carries method/account/historical to ${page.endpoint}`, () => {
    assert.match(page.src, /const moneyFieldsOf = \(r\) =>/);
    assert.match(page.src, /payment_method: r\.payment_method \|\| "cash",/);
    assert.match(page.src, /account_id: r\.account_id \|\| null,/);
    assert.match(page.src, /cash_effect: r\.cash_effect !== false && r\.cash_effect !== 0 && r\.cash_effect !== "0",/);
    assert.ok(page.src.includes(`axios.post("${page.endpoint}", payload)`), 'create endpoint');
    assert.ok(page.src.includes(`axios.put("${page.endpoint}/bulk", {`), 'bulk endpoint');
    assert.equal((page.src.match(/\.\.\.moneyFieldsOf\((n|u)\),/g) || []).length, 2, 'money fields on create + bulk');
    // Method change clears the account so a stale account cannot be
    // charged under a different method.
    assert.match(page.src, /next\[idx\] = \{ \.\.\.next\[idx\], payment_method: method, account_id: null \};/);
  });

  test(`${page.name} ledger: save sends typed-but-uncommitted amounts, not stale committed values`, () => {
    assert.match(page.src, /const amountOf = \(r, field\) => \{/);
    assert.match(page.src, /const raw = r\[`\$\{field\}_input`\];/);
    for (const field of ['invoice_total', page.paidField, page.creditedField]) {
      assert.ok(page.src.includes(`${field}: amountOf(n, "${field}"),`), `create ${field}`);
      assert.ok(page.src.includes(`${field}: amountOf(u, "${field}"),`), `bulk ${field}`);
      assert.ok(!page.src.includes(`${field}: n.${field} || 0,`), `no stale create ${field}`);
      assert.ok(!page.src.includes(`${field}: u.${field} || 0,`), `no stale bulk ${field}`);
    }
  });

  test(`${page.name} ledger: partial save marks posted rows so retry cannot double-post cash`, () => {
    assert.ok(page.src.includes(`const savedId = ${page.savedId};`), 'reads created id from response');
    assert.match(page.src, /if \(savedId\) setRows\(\(prev\) => prev\.map\(\(r\) => \(r === n \? \{ \.\.\.r, id: savedId \} : r\)\)\);/);
    assert.match(page.src, /retrying will not duplicate them/);
    assert.match(page.src, /notifyMoneyChanged\(\);/);
  });

  test(`${page.name} ledger: posting state is visible on the row, not just a checkbox`, () => {
    assert.match(page.src, /Historical \(no cash effect\)/);
    assert.match(page.src, /Statement only — no money moves/);
    if (page.name === 'customer') {
      assert.match(page.src, /Received into \$\{accountLabelOf\(r\)\}/);
      assert.match(page.src, /Paid out of \$\{accountLabelOf\(r\)\} — drawer falls/);
    } else {
      assert.match(page.src, /Money posts to \$\{accountLabelOf\(r\)\}/);
    }
    assert.match(page.src, /"Cash in Hand"/);
  });
}

test('duplicate-cash merge repoints manual-ledger account references', () => {
  const accounts = readSrc('server/src/routes/accounts.js');
  assert.match(accounts, /'customer_ledgers', 'supplier_ledgers',/);
});

test('customer ledger: Received/Paid direction control, payload and balance sign', () => {
  const src = PAGES[0].src;
  // Direction select on every editable manual/payment row, default received.
  assert.match(src, /<option value="received">Received from customer<\/option>/);
  assert.match(src, /<option value="paid">Paid to customer<\/option>/);
  assert.match(src, /onChange=\{\(e\) => handleDirectionChange\(r\.__i, e\.target\.value\)\}/);
  assert.equal((src.match(/money_direction: "received",/g) || []).length, 2, 'new rows default received');
  // Payload carries direction on create + bulk via moneyFieldsOf.
  assert.match(src, /money_direction: r\.money_direction === "paid" \? "paid" : "received",/);
  assert.match(src, /c\.money_direction = c\.money_direction === "paid" \? "paid" : "received";/);
  // Paid payment raises the customer balance; received lowers it.
  assert.equal((src.match(/r\.money_direction === "paid" \? 1 : -1/g) || []).length, 2, 'running + overall sign');
  assert.match(src, /acc\.payment \+= \(r\.money_direction === "paid" \? -1 : 1\)/);
  // Default description stays honest when direction flips.
  assert.match(src, /r\.description = "Cash given to customer"/);
});
