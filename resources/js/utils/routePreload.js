// Route chunk preloading (Perf Batch 3, audit Q14).
//
// Before: one factory per path in a Map — registering SalesHub for
// "/sale-invoices" overwrote the sale-invoice index registration, so
// hover-preload loaded only the tiny hub and the real tab chunk still
// waterfall-loaded after navigation. Edit/show routes had no preload
// registration at all, report category paths were missing, and only
// sidebar/dock hover ever triggered a preload.
//
// Now: a path may have several factories (hub + its default tab load
// together), ":param" patterns match concrete edit/show paths, and
// the counter's top routes preload during idle time after login.

const preloadersByPath = new Map(); // path/pattern -> factory[]
const preloadedPaths = new Set();

export function registerRoutePreloader(factory, paths = []) {
  for (const p of paths) {
    if (!preloadersByPath.has(p)) preloadersByPath.set(p, []);
    const list = preloadersByPath.get(p);
    if (!list.includes(factory)) list.push(factory);
  }
}

function cleanPath(path) {
  return path.split("?")[0].split("#")[0].replace(/\/+$/, "") || "/";
}

function patternMatches(pattern, path) {
  const pSegs = pattern.split("/").filter(Boolean);
  const segs = path.split("/").filter(Boolean);
  if (pSegs.length !== segs.length) return false;
  return pSegs.every((seg, i) => seg.startsWith(":") || seg === segs[i]);
}

export function preloadRoute(path) {
  if (!path || typeof path !== "string") return false;
  const clean = cleanPath(path);
  if (preloadedPaths.has(clean)) return true;
  const factories = [];
  for (const [registered, list] of preloadersByPath) {
    if (registered === clean || (registered.includes(":") && patternMatches(registered, clean))) {
      factories.push(...list);
    }
  }
  if (!factories.length) return false;
  preloadedPaths.add(clean);
  for (const factory of factories) {
    Promise.resolve()
      .then(factory)
      .catch(() => {
        preloadedPaths.delete(clean);
      });
  }
  return true;
}

// Counter-first routes, warmed one at a time while the browser is
// idle so first navigation (keyboard, topbar, in-page links — none
// of which hover-preload) does not wait on a chunk download/parse.
export const IDLE_PRELOAD_PATHS = [
  "/dashboard",
  "/sale-invoices/create/retail",
  "/sale-invoices",
  "/products",
  "/customer-ledger",
  "/supplier-ledger",
];

let idlePreloadStarted = false;

export function preloadTopRoutesIdle(paths = IDLE_PRELOAD_PATHS) {
  if (idlePreloadStarted) return;
  idlePreloadStarted = true;
  const queue = [...paths];
  const step = () => {
    const next = queue.shift();
    if (!next) return;
    preloadRoute(next);
    schedule();
  };
  const schedule = () => {
    if (!queue.length) return;
    if (typeof requestIdleCallback === "function") {
      requestIdleCallback(step, { timeout: 4000 });
    } else {
      setTimeout(step, 600);
    }
  };
  // Let the first screen paint and settle before warming anything.
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(step, { timeout: 4000 });
  } else {
    setTimeout(step, 1200);
  }
}

// Test-only introspection/reset.
export function _routePreloadInternals() {
  return {
    registeredPaths: [...preloadersByPath.keys()],
    factoriesFor: (path) => [...(preloadersByPath.get(path) || [])],
    preloadedPaths: [...preloadedPaths],
    reset() {
      preloadersByPath.clear();
      preloadedPaths.clear();
      idlePreloadStarted = false;
    },
  };
}
