import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  fetchBatchStockSnapshot,
  attachPosStockSync,
} from "../../resources/js/utils/posStockSync.js";

function createMockWindowAndDoc(initialHidden = false) {
  const winListeners = new Map();
  const docListeners = new Map();
  const win = {
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, new Set());
      winListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      winListeners.get(evt)?.delete(fn);
    },
    dispatch(evt) {
      for (const fn of winListeners.get(evt) || []) fn();
    },
    listenerCount(evt) {
      return winListeners.get(evt)?.size ?? 0;
    },
  };
  const doc = {
    hidden: initialHidden,
    addEventListener(evt, fn) {
      if (!docListeners.has(evt)) docListeners.set(evt, new Set());
      docListeners.get(evt).add(fn);
    },
    removeEventListener(evt, fn) {
      docListeners.get(evt)?.delete(fn);
    },
    dispatchVisibility(nextHidden) {
      this.hidden = nextHidden;
      for (const fn of docListeners.get("visibilitychange") || []) fn();
    },
    listenerCount(evt) {
      return docListeners.get(evt)?.size ?? 0;
    },
  };
  return { win, doc };
}

test("fetchBatchStockSnapshot performs a single POST /api/products/batch-stock call and normalizes batches", async () => {
  const calls = [];
  const mockAxios = {
    async post(url, body, config) {
      calls.push({ url, body, config });
      return {
        data: {
          products: {
            "101": { id: 101, name: "Panadol", pack_purchase_price: 200, unit_sale_price: 25, margin: 15 },
          },
          batches: {
            "101": [
              { id: 1, batch_number: "B1", quantity: 10 },
              { id: 2, batch_number: "B0", quantity: 0 },
              { id: null, is_unbatched: true, quantity: 4 },
            ],
          },
        },
      };
    },
  };

  const controller = new AbortController();
  const res = await fetchBatchStockSnapshot({
    axiosClient: mockAxios,
    productIds: [101, 202],
    signal: controller.signal,
    normalizeBatch: (b) => ({
      id: b.id,
      batch_number: b.batch_number || "",
      is_unbatched: Boolean(b.is_unbatched),
      available_units: Number(b.quantity || 0),
    }),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/products/batch-stock");
  assert.deepEqual(calls[0].body, { product_ids: [101, 202] });
  assert.equal(calls[0].config.signal, controller.signal);
  assert.equal(res.freshProdMap["101"].name, "Panadol");
  assert.equal(res.freshProdMap["202"], undefined);
  assert.equal(res.freshBatchMap["101"].length, 2);
  assert.equal(res.cacheUpdates[101].unit_sale_price, 25);
});

test("attachPosStockSync skips background polling when cart has no active items and triggers on inventory events", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { win, doc } = createMockWindowAndDoc(false);
  let hasItems = false;
  let refreshCount = 0;

  const stop = attachPosStockSync({
    win,
    doc,
    intervalMs: 15000,
    maxBackoffMs: 60000,
    hasActiveItems: () => hasItems,
    refreshTask: async () => {
      refreshCount += 1;
      return true;
    },
  });

  // Initial + 15s tick while cart is empty -> 0 refreshes
  t.mock.timers.tick(15000);
  await Promise.resolve();
  assert.equal(refreshCount, 0);

  // Add item -> next 15s tick refreshes once
  hasItems = true;
  t.mock.timers.tick(15000);
  await Promise.resolve();
  assert.equal(refreshCount, 1);

  // Cross-terminal/tab inventory event while visible triggers immediately
  win.dispatch("karobar:inventory-changed");
  await Promise.resolve();
  assert.equal(refreshCount, 2);

  // Inventory event while hidden defers until visibility returns
  doc.hidden = true;
  win.dispatch("karobar:products-updated");
  await Promise.resolve();
  assert.equal(refreshCount, 2);

  doc.dispatchVisibility(false);
  await Promise.resolve();
  assert.equal(refreshCount, 3);

  // Cleanup removes all listeners
  stop();
  assert.equal(win.listenerCount("karobar:inventory-changed"), 0);
  assert.equal(win.listenerCount("karobar:products-updated"), 0);
  assert.equal(doc.listenerCount("visibilitychange"), 0);
});

test("Phase 7 structural invariants: wholesale N+1 removed, submit guards and search abort added", () => {
  const root = process.cwd();
  const retail = fs.readFileSync(path.join(root, "resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx"), "utf8");
  const wholesale = fs.readFileSync(path.join(root, "resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx"), "utf8");
  const barcodePos = fs.readFileSync(path.join(root, "resources/js/pages/SaleInvoice/BarcodePos.jsx"), "utf8");
  const searchInput = fs.readFileSync(path.join(root, "resources/js/components/ProductSearchInput.jsx"), "utf8");

  // Wholesale form uses batched POS stock sync instead of per-product /api/products/{pid} loop
  assert.match(wholesale, /fetchBatchStockSnapshot/);
  assert.match(wholesale, /attachPosStockSync/);
  assert.doesNotMatch(wholesale, /axios\.get\(`\/api\/products\/\$\{pid\}`/);

  // Retail form uses shared attachPosStockSync + fetchBatchStockSnapshot
  assert.match(retail, /fetchBatchStockSnapshot/);
  assert.match(retail, /attachPosStockSync/);

  // All 3 POS checkout paths have synchronous isSubmittingRef guards
  assert.match(retail, /isSubmittingRef\.current/);
  assert.match(wholesale, /isSubmittingRef\.current/);
  assert.match(barcodePos, /isSubmittingRef\.current/);

  // ProductSearchInput aborts superseded search requests
  assert.match(searchInput, /searchAbortRef\.current\.abort\(\)/);
  assert.match(searchInput, /searchSeqRef\.current/);
});
