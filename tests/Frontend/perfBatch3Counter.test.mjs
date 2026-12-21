// Perf Batch 3 counter path (audit Q8): product+batches parallel,
// focus no longer fetches batches for every row, 40 ms focus delays
// gone, batch pick reuses only a just-fetched list. Live Avail rules
// from 2026-12-19 must stay exact: window-return refresh + live
// refetch for anything older than the reuse window.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { focusSoon } from "../../resources/js/utils/focusSoon.js";
import {
  isBatchListFresh,
  BATCH_REUSE_MAX_AGE_MS,
} from "../../resources/js/utils/batchStockFresh.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const FORMS = [
  "resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx",
  "resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx",
];

test("batch reuse window: just-fetched only, never old/unknown", () => {
  const now = 1_000_000;
  assert.equal(isBatchListFresh(now - 100, now), true);
  assert.equal(isBatchListFresh(now - BATCH_REUSE_MAX_AGE_MS, now), true);
  assert.equal(isBatchListFresh(now - BATCH_REUSE_MAX_AGE_MS - 1, now), false);
  assert.equal(isBatchListFresh(0, now), false);
  assert.equal(isBatchListFresh(undefined, now), false);
  assert.equal(isBatchListFresh(now + 5000, now), false, "clock skew is not fresh");
});

test("focusSoon: focuses immediately, no fixed delay", () => {
  let focused = 0;
  const el = { focus() { focused++; }, contains: () => false };
  const t0 = Date.now();
  assert.equal(focusSoon(() => el), true);
  assert.equal(focused, 1);
  assert.ok(Date.now() - t0 < 40, "must not wait the old 40 ms");
});

test("focusSoon: retries next frame when the new row is not rendered yet", async () => {
  let calls = 0;
  let focused = 0;
  const el = { focus() { focused++; }, contains: () => false };
  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  try {
    const landed = focusSoon(() => (++calls < 3 ? null : el));
    assert.equal(landed, false, "not yet in DOM");
    for (let i = 0; i < 50 && focused === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(focused, 1, "focused once the row appeared");
  } finally {
    if (raf) globalThis.requestAnimationFrame = raf;
    else delete globalThis.requestAnimationFrame;
  }
});

for (const form of FORMS) {
  const name = path.basename(form);
  test(`${name}: product + batches fetched in parallel on select`, () => {
    const src = read(form);
    const selectAt = src.indexOf("const handleProductSelect = async");
    const promiseAt = src.indexOf("const batchListPromise = productId ? fetchBatches(productId)", selectAt);
    const productAt = src.indexOf("await axios.get(`/api/products/${productId}`)", selectAt);
    assert.ok(promiseAt > selectAt, "batches fetch started in handleProductSelect");
    assert.ok(promiseAt < productAt, "batches start before product GET is awaited (parallel)");
    assert.ok(src.includes("const batchList = await batchListPromise;"), "awaited where used");
  });

  test(`${name}: no 40 ms focus delays, focusSoon used for row moves`, () => {
    const src = read(form);
    assert.ok(!src.includes("}, 40);"), "no setTimeout(...,40) focus tax");
    assert.ok(!src.includes(", 40);"), "no one-line 40 ms focus tax");
    assert.ok((src.match(/focusSoon\(/g) || []).length >= 5, "focusSoon wired");
  });

  test(`${name}: batch pick reuses just-fetched, refetches live when older`, () => {
    const src = read(form);
    assert.ok(src.includes("isBatchListFresh(batchesFetchedAtRef.current"), "freshness gate");
    assert.ok(src.includes("reuseJustFetched ? cachedBatchList : fetchBatches(row0.product_id)"),
      "older list refetches live");
    assert.ok(src.includes("batchesFetchedAtRef.current[key] = Date.now();"),
      "live fetch stamps fetch time");
  });

  test(`${name}: live Avail refresh stays on window return, not row focus`, () => {
    const src = read(form);
    assert.ok(src.includes('window.addEventListener("focus", onReturn)'));
    assert.ok(src.includes('document.addEventListener("visibilitychange", onReturn)'));
    assert.ok(
      !/onFocus=\{\(\) => \{[^}]*refreshAvailableQuantities/.test(src),
      "row focus must not fetch batches for every product on the form"
    );
  });
}
