import axios from "axios";
import { createManagedPoller } from "./pollingLifecycle.js";

/**
 * Fetches batched product & batch stock snapshots for active POS invoice rows
 * in a single POST /api/products/batch-stock call (eliminating N+1 per-row requests).
 */
export async function fetchBatchStockSnapshot({
  axiosClient = axios,
  productIds,
  normalizeBatch,
  signal,
}) {
  const { data: batchStockData } = await axiosClient.post(
    "/api/products/batch-stock",
    { product_ids: productIds },
    { cache: false, signal }
  );

  if (!batchStockData || typeof batchStockData !== "object") {
    return null;
  }

  const freshBatchMap = {};
  const freshProdMap = {};
  const cacheUpdates = {};
  const batchCacheUpdates = {};
  const returnedProducts = batchStockData.products || {};
  const returnedBatches = batchStockData.batches || {};

  for (const pid of productIds) {
    const pKey = String(pid);
    const prod = returnedProducts[pKey];
    if (prod?.id) {
      freshProdMap[pKey] = prod;
      cacheUpdates[pid] = {
        pack_purchase_price: prod?.pack_purchase_price || 0,
        unit_sale_price: prod?.unit_sale_price || 0,
        margin:
          prod?.margin ||
          prod?.margin_percentage ||
          prod?.default_margin ||
          "",
      };
    }

    if (Array.isArray(returnedBatches[pKey])) {
      const normalizedList = returnedBatches[pKey]
        .map(normalizeBatch)
        .filter((x) => (x.batch_number || x.is_unbatched) && x.available_units > 0);
      freshBatchMap[pKey] = normalizedList;
      batchCacheUpdates[pKey] = normalizedList;
    }
  }

  return {
    freshProdMap,
    freshBatchMap,
    cacheUpdates,
    batchCacheUpdates,
  };
}

/**
 * Attaches visibility-aware, single-flight, backoff-bounded POS stock synchronization
 * while preserving immediate event-driven refreshes on cross-tab/terminal inventory events.
 */
export function attachPosStockSync({
  refreshTask,
  hasActiveItems,
  intervalMs = 15000,
  maxBackoffMs = 60000,
  win = typeof window !== "undefined" ? window : null,
  doc = typeof document !== "undefined" ? document : null,
}) {
  let pendingRefresh = false;

  const poller = createManagedPoller({
    baseIntervalMs: intervalMs,
    maxBackoffMs,
    pauseWhenHidden: true,
    doc,
    task: async ({ signal, isManual, isCurrent }) => {
      if (!isManual && typeof hasActiveItems === "function" && !hasActiveItems()) {
        return true;
      }
      return refreshTask({ signal, isManual, isCurrent });
    },
  });

  poller.start();

  const handleInventoryChange = () => {
    if (doc && doc.hidden) {
      pendingRefresh = true;
      return;
    }
    pendingRefresh = false;
    poller.triggerNow();
  };

  const handleVisibility = () => {
    if (doc && !doc.hidden && pendingRefresh) {
      pendingRefresh = false;
      poller.triggerNow();
    }
  };

  if (win) {
    win.addEventListener("karobar:inventory-changed", handleInventoryChange);
    win.addEventListener("karobar:products-updated", handleInventoryChange);
  }
  if (doc) {
    doc.addEventListener("visibilitychange", handleVisibility);
  }

  return () => {
    if (win) {
      win.removeEventListener("karobar:inventory-changed", handleInventoryChange);
      win.removeEventListener("karobar:products-updated", handleInventoryChange);
    }
    if (doc) {
      doc.removeEventListener("visibilitychange", handleVisibility);
    }
    poller.stop();
  };
}
