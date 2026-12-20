import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const hookSrc = fs.readFileSync(
  new URL("../../resources/js/hooks/useAutoOpenLedgerSearch.js", import.meta.url),
  "utf8"
);
// Evaluate only the pure decision function (no React needed).
const fnSrc = hookSrc.match(/export function shouldAutoOpenLedgerSearch[\s\S]*?\n}\n/)[0]
  .replace("export function", "function");
const sandbox = {};
vm.runInNewContext(`${fnSrc}\nthis.shouldAutoOpenLedgerSearch = shouldAutoOpenLedgerSearch;`, sandbox);
const should = sandbox.shouldAutoOpenLedgerSearch;

const base = {
  enabled: true,
  selectedId: "",
  searchOpen: false,
  otherModalOpen: false,
  editingField: false,
};

test("ledger search pops open on load when no party selected", () => {
  assert.equal(should(base), true);
});

test("does not reopen once a customer/supplier is selected", () => {
  assert.equal(should({ ...base, selectedId: "7" }), false);
});

test("never steals focus from another dialog or a field being typed in", () => {
  assert.equal(should({ ...base, otherModalOpen: true }), false);
  assert.equal(should({ ...base, editingField: true }), false);
  assert.equal(should({ ...base, searchOpen: true }), false);
  assert.equal(should({ ...base, enabled: false }), false);
});

test("both ledger pages wire auto-open on load and tab return", () => {
  for (const page of ["CustomerLedgerPage.jsx", "SupplierLedgerPage.jsx"]) {
    const src = fs.readFileSync(
      new URL(`../../resources/js/pages/Ledger/${page}`, import.meta.url),
      "utf8"
    );
    assert.match(src, /useAutoOpenLedgerSearch\(\{/);
    assert.match(src, /otherModalOpen:/);
  }
  assert.match(hookSrc, /visibilitychange/);
  assert.match(hookSrc, /addEventListener\("focus"/);
});

test("search input focuses and selects text when it pops open", () => {
  for (const comp of ["CustomerSearch.jsx", "SupplierSearch.jsx"]) {
    const src = fs.readFileSync(
      new URL(`../../resources/js/components/${comp}`, import.meta.url),
      "utf8"
    );
    assert.match(src, /inputRef\.current\?\.focus\(\); inputRef\.current\?\.select\(\)/);
  }
});
