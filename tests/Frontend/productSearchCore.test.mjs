// Product picker speed layer: windowed rendering data, capped identity-
// preserving merge, search cache dedupe, O(1) index. Guards the
// 2026-12-17 "~10s moving to the next purchase row" regression, where the
// picker rendered the whole accumulated catalogue (>100k DOM nodes).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PICKER_PAGE_SIZE,
  filterPickerProducts,
  mergeProducts,
  productIndex,
  createProductSearchCache,
  sameProduct,
} from "../../resources/js/utils/productSearchCore.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const catalogue = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    name: `Medicine ${String(i).padStart(5, "0")} Tab`,
    pack_size: 10,
    quantity: 100,
    brand: { id: 1, name: "Brand" },
  }));

test("picker window: 5000 accumulated products render one page, total stays true", () => {
  const items = catalogue(5000);
  const empty = filterPickerProducts(items, "");
  assert.equal(empty.rows.length, PICKER_PAGE_SIZE);
  assert.equal(empty.total, 5000);

  const typed = filterPickerProducts(items, "medicine 049");
  assert.equal(typed.total, 100);
  assert.equal(typed.rows.length, PICKER_PAGE_SIZE);
  assert.equal(typed.rows[0].name, "Medicine 04900 Tab");

  const grown = filterPickerProducts(items, "medicine 049", 150);
  assert.equal(grown.rows.length, 100);
  assert.equal(grown.total, 100);

  assert.deepEqual(filterPickerProducts(items, "zzz"), { rows: [], total: 0 });
  assert.deepEqual(filterPickerProducts(null, "a"), { rows: [], total: 0 });
});

test("merge: unchanged results return the SAME array (no form re-render)", () => {
  const prev = catalogue(30);
  const again = prev.map((p) => ({ ...p, brand: { ...p.brand } }));
  assert.equal(mergeProducts(prev, again), prev);
  assert.equal(mergeProducts(prev, []), prev);
  assert.equal(mergeProducts(prev, null), prev);
});

test("merge: changed product gets a new object, neighbours keep identity", () => {
  const prev = catalogue(30);
  const next = mergeProducts(prev, [{ ...prev[4], quantity: 7 }]);
  assert.notEqual(next, prev);
  assert.equal(next[4].quantity, 7);
  assert.notEqual(next[4], prev[4]);
  assert.equal(next[3], prev[3]);
  assert.equal(next.length, 30);
});

test("merge: list is capped, invoice products and fresh results never evicted", () => {
  let list = catalogue(30);
  // Simulate a long invoice session: 200 searches x 30 fresh products.
  for (let s = 0; s < 200; s += 1) {
    const fresh = Array.from({ length: 30 }, (_, i) => ({
      id: 10000 + s * 30 + i,
      name: `Search${s} Item ${i}`,
    }));
    list = mergeProducts(list, fresh, { keepIds: [1, 2, 3], cap: 240 });
    assert.ok(list.length <= 240, `cap respected at search ${s}: ${list.length}`);
  }
  const ids = new Set(list.map((p) => p.id));
  assert.ok(ids.has(1) && ids.has(2) && ids.has(3), "invoice products kept");
  assert.ok(ids.has(10000 + 199 * 30), "latest search results kept");
});

test("productIndex: O(1) lookup, stable per array identity", () => {
  const items = catalogue(5000);
  const a = productIndex(items);
  assert.equal(a, productIndex(items));
  assert.equal(a.get("4999").name, "Medicine 04998 Tab");
  assert.equal(productIndex({ data: items }).get("1").id, 1);
  assert.equal(productIndex(null).size, 0);
});

test("search cache: dedupes in-flight + TTL hits, force bypasses, errors evict", async () => {
  const cache = createProductSearchCache({ ttlMs: 60_000 });
  let calls = 0;
  const fetcher = async () => {
    calls += 1;
    return [{ id: calls }];
  };
  const [r1, r2] = await Promise.all([
    cache.get("Para", fetcher),
    cache.get(" para ", fetcher),
  ]);
  assert.equal(calls, 1);
  assert.equal(r1, r2);
  await cache.get("para", fetcher);
  assert.equal(calls, 1, "TTL hit, no API call");
  await cache.get("para", fetcher, { force: true });
  assert.equal(calls, 2, "force refetches (product created)");
  await cache.get("other", fetcher);
  assert.equal(calls, 3);

  let failures = 0;
  await assert.rejects(
    cache.get("boom", async () => {
      failures += 1;
      throw new Error("down");
    })
  );
  await cache.get("boom", async () => {
    failures += 1;
    return [];
  });
  assert.equal(failures, 2, "failed query is not cached");
});

test("sameProduct: nested brand/supplier compared by id+name", () => {
  const a = { id: 1, name: "X", quantity: 5, brand: { id: 2, name: "B" } };
  assert.equal(sameProduct(a, { ...a, brand: { id: 2, name: "B" } }), true);
  assert.equal(sameProduct(a, { ...a, quantity: 6 }), false);
  assert.equal(sameProduct(a, { ...a, brand: { id: 2, name: "C" } }), false);
  assert.equal(sameProduct(a, { ...a, quantity: "5" }), true);
});

test("picker component renders a window, never the whole list", () => {
  const src = read("resources/js/components/ProductSearchInput.jsx");
  assert.match(src, /filterPickerProducts\(items, search, renderLimit\)/);
  assert.match(src, /visible\.map\(/);
  assert.doesNotMatch(src, /\{filtered\.map\(/);
  // Scroll grows the local window instead of spamming the search API.
  assert.doesNotMatch(src, /Infinite scroll/);
  // One fetch path per query: no open-fetch + debounce duplicate.
  assert.match(src, /lastFetchedQueryRef/);
});

test("invoice grids merge through the capped identity-preserving helper", () => {
  for (const rel of [
    // PurchaseInvoiceForm.jsx is a wrapper; both real forms merge.
    "resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormTax.jsx",
    "resources/js/pages/PurchaseInvoice/PurchaseInvoiceFormLegacy.jsx",
    "resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx",
    "resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx",
    "resources/js/pages/PurchaseOrders.jsx",
  ]) {
    const src = read(rel);
    assert.match(src, /mergeProducts\(/, rel);
    assert.match(src, /createProductSearchCache\(\)/, rel);
  }
});

test("forecast grid renders a small window", () => {
  const src = read("resources/js/pages/PurchaseOrder.jsx");
  const m = src.match(/const RENDER_WINDOW = (\d+)/);
  assert.ok(m && Number(m[1]) <= 80, `RENDER_WINDOW=${m?.[1]}`);
});
