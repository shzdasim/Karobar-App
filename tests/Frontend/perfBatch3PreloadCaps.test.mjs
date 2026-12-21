// Perf Batch 3 (audit Q10/Q14): preload map collision fixed (hub +
// default tab together), edit/show pattern preload, report category
// paths, idle preload after login; oversized mount fetches capped
// where typing already searches the server.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  registerRoutePreloader,
  preloadRoute,
  preloadTopRoutesIdle,
  IDLE_PRELOAD_PATHS,
  _routePreloadInternals,
} from "../../resources/js/utils/routePreload.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const tick = () => new Promise((r) => setTimeout(r, 10));

test("preload: hub + tab factories for one path both load (no overwrite)", async () => {
  _routePreloadInternals().reset();
  let hub = 0;
  let tab = 0;
  registerRoutePreloader(async () => { hub++; }, ["/sale-invoices"]);
  registerRoutePreloader(async () => { tab++; }, ["/sale-invoices"]);
  assert.equal(preloadRoute("/sale-invoices"), true);
  await tick();
  assert.equal(hub, 1);
  assert.equal(tab, 1, "default tab chunk preloads with the hub");
  preloadRoute("/sale-invoices");
  await tick();
  assert.equal(hub, 1, "deduped");
});

test("preload: edit/show :param patterns match concrete paths", async () => {
  _routePreloadInternals().reset();
  let edit = 0;
  let show = 0;
  registerRoutePreloader(async () => { edit++; }, ["/sale-invoices/:id/edit"]);
  registerRoutePreloader(async () => { show++; }, ["/sale-invoices/:id"]);
  assert.equal(preloadRoute("/sale-invoices/42/edit"), true);
  assert.equal(preloadRoute("/sale-invoices/42"), true);
  assert.equal(preloadRoute("/sale-invoices/42/edit/extra"), false);
  await tick();
  assert.equal(edit, 1);
  assert.equal(show, 1);
});

test("preload: query strings stripped, unknown paths ignored", async () => {
  _routePreloadInternals().reset();
  let n = 0;
  registerRoutePreloader(async () => { n++; }, ["/reports/financial"]);
  assert.equal(preloadRoute("/reports/financial?tab=net-profit"), true);
  assert.equal(preloadRoute("/no-such-page"), false);
  assert.equal(preloadRoute(""), false);
  await tick();
  assert.equal(n, 1);
});

test("idle preload: counter routes warmed once, in order", async () => {
  _routePreloadInternals().reset();
  const loaded = [];
  for (const p of IDLE_PRELOAD_PATHS) {
    registerRoutePreloader(async () => { loaded.push(p); }, [p]);
  }
  const ric = globalThis.requestIdleCallback;
  globalThis.requestIdleCallback = (fn) => setTimeout(fn, 0);
  try {
    preloadTopRoutesIdle();
    preloadTopRoutesIdle(); // second call is a no-op
    await new Promise((r) => setTimeout(r, 80));
  } finally {
    if (ric) globalThis.requestIdleCallback = ric;
    else delete globalThis.requestIdleCallback;
  }
  assert.deepEqual(loaded, IDLE_PRELOAD_PATHS);
  assert.ok(IDLE_PRELOAD_PATHS.includes("/sale-invoices/create/retail"));
});

test("routes: report categories + edit/show patterns registered, layout idle-preloads", () => {
  const routes = read("resources/js/routes/index.jsx");
  for (const p of [
    "/reports/financial", "/reports/sales-purchases", "/reports/inventory",
    "/sale-invoices/:id/edit", "/sale-invoices/:id", "/products/:id/edit",
    "/customers/:id/edit", "/purchase-invoices/:id",
  ]) assert.ok(routes.includes(`"${p}"`), `${p} registered for preload`);
  assert.ok(!routes.includes("ROUTE_PRELOADERS.set"), "single-factory Map overwrite gone");
  const layout = read("resources/js/layouts/DashboardLayout.jsx");
  assert.ok(layout.includes("preloadTopRoutesIdle()"), "idle preload after login");
});

test("caps: Barcodes/stocktake mount fetches capped, typing search kept", () => {
  const barcodes = read("resources/js/pages/Barcodes/Index.jsx");
  assert.ok(!barcodes.includes("limit: 5000") && !barcodes.includes("per_page: 5000"),
    "no 5,000-row mount fetch");
  assert.ok(barcodes.includes("limit: 250"), "typing search still server-side");
  const stocktake = read("resources/js/pages/stocktake/Create.jsx");
  assert.ok(!stocktake.includes("limit: 2000") && !stocktake.includes("per_page: 2000"),
    "no 2,000-row mount fetch");
  assert.ok(stocktake.includes("limit: 200"), "typing search still server-side");
  const saleReturn = read("resources/js/pages/SaleReturn/SaleReturnForm.jsx");
  assert.ok(!saleReturn.includes("per_page: 10000"), "sale-return invoice fetch capped");
});
