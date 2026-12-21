// Short-TTL cache for dashboard aggregates (Perf Batch 3, audit M7).
//
// The dashboard recomputed everything on every load: summary +
// previous period + KPI (full products scan for stock value, count
// subqueries, low-stock EXISTS) + top products + brands + invoice
// counts — 38 ms at 30 days, 401 ms at 3 years on scratch data, all
// on the single synchronous SQLite connection that also serves the
// counter. Tabs/terminals re-asking for the same range within the
// TTL now share one computation (in-flight requests dedupe too).
//
// Correctness: sale / purchase / return mutations invalidate the
// whole cache when they succeed (invalidateDashboardOnMutation,
// mounted in those routers), so a saved bill is reflected on the
// very next dashboard load. The TTL only bounds staleness for
// out-of-band writes (direct DB edits, other modules). Callers must
// treat returned payloads as READ-ONLY — shared between requests.
const TTL_MS = Math.max(
  0,
  Number(process.env.KAROBAR_DASHBOARD_CACHE_MS ?? 20000) || 0
);
const MAX_ENTRIES = 64;

const cache = new Map(); // key -> { value, at }
const inflight = new Map(); // key -> Promise
let hits = 0;
let misses = 0;
// Generation guard: a build that started before an invalidation
// must not re-cache its (pre-mutation) result when it completes.
let generation = 0;

async function getOrBuildDashboard(key, builder) {
  if (TTL_MS > 0) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) {
      hits++;
      return hit.value;
    }
    if (inflight.has(key)) {
      hits++;
      return inflight.get(key);
    }
  }
  misses++;
  const buildGeneration = generation;
  const promise = (async () => builder())();
  if (TTL_MS > 0) {
    inflight.set(key, promise);
    promise
      .then((value) => {
        if (buildGeneration !== generation) return; // invalidated mid-build
        if (cache.size >= MAX_ENTRIES) {
          // Evict oldest-inserted entries; dashboard keys are ranges.
          for (const oldest of cache.keys()) {
            cache.delete(oldest);
            if (cache.size < MAX_ENTRIES) break;
          }
        }
        cache.set(key, { value, at: Date.now() });
      })
      .catch(() => {})
      .finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
  }
  return promise;
}

function invalidateDashboardCache() {
  generation++;
  cache.clear();
  inflight.clear();
}

// Express middleware for routers whose writes change dashboard
// numbers (sale invoices, purchase invoices, returns): a successful
// mutation drops every cached aggregate.
function invalidateDashboardOnMutation(req, res, next) {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    res.on('finish', () => {
      if (res.statusCode < 400) invalidateDashboardCache();
    });
  }
  next();
}

function dashboardCacheStats() {
  return { hits, misses, entries: cache.size, ttl_ms: TTL_MS };
}

module.exports = {
  getOrBuildDashboard,
  invalidateDashboardCache,
  invalidateDashboardOnMutation,
  dashboardCacheStats,
};
