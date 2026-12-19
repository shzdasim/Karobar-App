// Sale invoice Avail must follow live stock (Malik, 2026-12-19): product
// at 5 on an open sale form, purchase invoice adds 10, Avail must become
// 15 — on re-select and on returning to the form. Root cause was
// fetchBatches serving its cached batch list forever in both sale forms.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyOriginalAddBack,
  availableForRow,
  refreshRowsCurrentQuantity,
} from "../../resources/js/utils/batchStockFresh.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const batch = (available_units, extra = {}) => ({
  batch_number: "B1",
  expiry_date: "2027-06-01",
  available_units,
  is_unbatched: false,
  ...extra,
});

test("refresh: purchase +10 moves open row Avail 5 -> 15", () => {
  const items = [{ product_id: 1, batch_number: "B1", is_unbatched: false, current_quantity: "5", quantity: "1" }];
  const next = refreshRowsCurrentQuantity(items, { 1: [batch(15)] });
  assert.equal(next[0].current_quantity, "15");
  assert.equal(next[0].quantity, "1", "entered quantity untouched");
});

test("refresh: unbatched row follows unbatched stock; unchanged keeps identity", () => {
  const items = [{ product_id: 2, batch_number: "", is_unbatched: true, current_quantity: "5" }];
  const list = [{ batch_number: "", available_units: 15, is_unbatched: true }];
  assert.equal(refreshRowsCurrentQuantity(items, { 2: list })[0].current_quantity, "15");
  const same = [{ product_id: 2, batch_number: "", is_unbatched: true, current_quantity: "15" }];
  assert.equal(refreshRowsCurrentQuantity(same, { 2: list }), same);
});

test("refresh: no fresh list leaves row alone; vanished batch reads 0", () => {
  const items = [{ product_id: 1, batch_number: "B1", current_quantity: "5" }];
  assert.equal(refreshRowsCurrentQuantity(items, {}), items);
  assert.equal(availableForRow([], items[0]), 0);
  assert.equal(availableForRow(undefined, items[0]), null);
});

test("edit add-back: fresh fetch restores this invoice's units on top", () => {
  // Warehouse has 15 after the purchase; this invoice already holds 3 of
  // B1, so editing may use 18.
  const list = applyOriginalAddBack([batch(15)], [
    { quantity: 3, batch_number: "B1", is_unbatched: false, expiry: "2027-06-01" },
  ]);
  assert.equal(list[0].available_units, 18);
});

test("edit add-back: sold-out batch reappears with only the restored units", () => {
  const list = applyOriginalAddBack([], [
    { quantity: 4, batch_number: "B9", is_unbatched: false, expiry: "2026-01-01" },
  ], [batch(4, { batch_number: "B9" })]);
  assert.equal(list.length, 1);
  assert.equal(list[0].batch_number, "B9");
  assert.equal(list[0].available_units, 4);
});

test("edit add-back: unbatched originals and no-originals pass through", () => {
  const fresh = [{ batch_number: "", available_units: 10, is_unbatched: true }];
  assert.equal(applyOriginalAddBack(fresh, [])[0].available_units, 10);
  const list = applyOriginalAddBack(fresh, [
    { quantity: 2, batch_number: "", is_unbatched: true },
  ]);
  assert.equal(list[0].available_units, 12);
});

for (const form of [
  "resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx",
  "resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx",
]) {
  test(`${path.basename(form)}: batches are fetched live, never forever-cached`, () => {
    const src = read(form);
    assert.ok(
      !src.includes("if (batchesByProduct[key]) return batchesByProduct[key];"),
      "forever-cache early return must stay removed"
    );
    assert.ok(src.includes("fetchBatchesLive"), "live fetch path present");
    assert.ok(src.includes("batchesInFlightRef"), "in-flight dedupe present");
    assert.ok(src.includes("applyOriginalAddBack("), "edit add-back re-applied on fresh fetch");
    assert.ok(src.includes("refreshAvailableQuantities"), "Avail refresh on return present");
    assert.ok(src.includes('window.addEventListener("focus", onReturn)'), "window focus refresh wired");
    assert.ok(src.includes('document.addEventListener("visibilitychange", onReturn)'), "tab visibility refresh wired");
    assert.ok(
      src.includes("return batchesByProductRef.current[key] || [];"),
      "network failure keeps last known stock instead of zeroing Avail"
    );
  });
}
