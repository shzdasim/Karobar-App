import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  calculateRowScrollOffset,
  finalizeForecastRowPacks,
  updateForecastRowPacks,
} from "../../resources/js/utils/purchaseOrderForecast.js";

const page = readFileSync(new URL("../../resources/js/pages/PurchaseOrder.jsx", import.meta.url), "utf8");

test("results table has its own internal scrollbar", () => {
  assert.match(page, /\.purchase-order-table-scroll \{[^}]*overflow-y: auto/);
  assert.match(page, /\.purchase-order-table-scroll \{[^}]*max-height:/);
  assert.match(page, /overscroll-behavior: contain/);
});

test("header and totals footer stick inside scroll box", () => {
  assert.match(page, /thead th \{[^}]*position: sticky;[^}]*top: 0/);
  assert.match(page, /tfoot td \{[^}]*position: sticky;[^}]*bottom: 0/);
});

test("keyboard moves between order-pack rows and grows window", () => {
  for (const k of ["ArrowDown","ArrowUp","Enter","PageDown","PageUp"]) assert.ok(page.includes(`"${k}"`), k);
  assert.match(page, /targetIdx >= renderedCount/);
  assert.match(page, /setPendingFocusRowId\(targetRow\._rowId\)/);
});

test("large forecasts render in windows, scroll grows window", () => {
  assert.match(page, /visibleRows\.slice\(0, renderedCount\)/);
  assert.match(page, /onScroll=\{handleTableScroll\}/);
  assert.match(page, /renderedRows\.map/);
});

test("row scroll offset: below footer scrolls down, above header scrolls up, visible stays", () => {
  const base = { wrapTop: 100, wrapBottom: 700, headerHeight: 44, footerHeight: 54, padding: 12 };
  assert.ok(calculateRowScrollOffset({ ...base, trTop: 640, trBottom: 690 }) > 0);
  assert.ok(calculateRowScrollOffset({ ...base, trTop: 110, trBottom: 160 }) < 0);
  assert.equal(calculateRowScrollOffset({ ...base, trTop: 300, trBottom: 350 }), 0);
});

test("keyboard row movement scrolls internal box only, page never moves", () => {
  // Regression: ensureRowVisible also scrolled ancestors + window, so
  // ArrowUp at the top of the box moved the row AND crept the page up.
  assert.doesNotMatch(page, /window\.scrollBy/);
  assert.doesNotMatch(page, /scrollAncestors/);
  assert.doesNotMatch(page, /calculateViewportScrollOffset/);
  assert.match(page, /wrap\.scrollTop \+= offset/);
  assert.match(page, /focus\(\{ preventScroll: true \}\)/);
  assert.match(page, /requestAnimationFrame\(\(\) => ensureRowVisible/);
});

test("row edits never reset render window (focus loss past row 60)", () => {
  // Regression: the window-reset effect depended on `rows`. Blur-finalize
  // on ArrowDown replaced `rows`, shrank the window back to 60 and
  // unmounted the newly focused row 61, dropping focus to <body>.
  assert.match(page, /\[resultSetVersion, searchQuery, resultSupplierKey/);
  assert.doesNotMatch(page, /\}, \[rows, searchQuery/);
  assert.match(page, /setResultSetVersion\(\(v\) => v \+ 1\)/);
});

test("no-op pack edit/blur preserves rows identity", () => {
  const rows = [
    { _rowId: "a", pack_size: 10, pack_price: 100, order_packs_input: "2", order_packs: 2, order_units: 20, order_amount: 200 },
    { _rowId: "b", pack_size: 10, pack_price: 100, order_packs_input: "", order_packs: 0, order_units: 0, order_amount: 0 },
  ];
  assert.equal(finalizeForecastRowPacks(rows, "a"), rows);
  assert.equal(updateForecastRowPacks(rows, "a", "2"), rows);
  const finalized = finalizeForecastRowPacks(rows, "b");
  assert.notEqual(finalized, rows);
  assert.equal(finalized[1].order_packs_input, "0");
  const edited = updateForecastRowPacks(rows, "a", "5");
  assert.notEqual(edited, rows);
  assert.equal(edited[0].order_packs, 5);
  assert.equal(edited[1], rows[1]);
});
