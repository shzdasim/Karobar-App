// Perf Batch 5 (Lane 3): periodic PRAGMA optimize (SQLite only).
//
// SQLite's query planner benefits from sqlite_stat1 statistics;
// PRAGMA optimize runs a bounded ANALYZE only where stats are
// missing or look stale (analysis_limit = 1000 is set per
// connection in db-sqlite.js, capping rows examined per index).
// Measured on a 5,000-product scratch DB: ~5ms first run, ~0.2ms
// repeat. It is a synchronous statement, so it is scheduled AWAY
// from startup-critical and counter-critical moments:
// - first run deferred ~15s after the server starts listening
//   (never blocks boot or the first bills),
// - then every 12 hours (unref'd timer; shop PCs run 24/7),
// - once on graceful shutdown (SQLite's own recommendation),
//   before the process exits.
// MySQL: no-op (InnoDB maintains its own statistics).
// Kill switch: KAROBAR_DISABLE_DB_OPTIMIZE=1. Every failure is
// swallowed — maintenance must never break serving.
'use strict';

const FIRST_DELAY_MS = 15000;
const INTERVAL_MS = 12 * 60 * 60 * 1000;

let firstTimer = null;
let intervalTimer = null;
let lastRun = null; // { at, ms, reason }

function optimizeEnabled() {
  if (process.env.KAROBAR_DISABLE_DB_OPTIMIZE === '1') return false;
  return (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
}

// Run PRAGMA optimize now. Synchronous under the hood (node:sqlite);
// returns elapsed ms, or null when disabled/failed. Never throws.
async function runOptimize(pool, reason) {
  if (!optimizeEnabled()) return null;
  const t0 = Date.now();
  try {
    await pool.query('PRAGMA optimize');
    const ms = Date.now() - t0;
    lastRun = { at: new Date().toISOString(), ms, reason };
    if (ms >= 250) {
      console.log(`[db-maintenance] PRAGMA optimize (${reason}) took ${ms}ms`);
    }
    return ms;
  } catch (_) {
    return null;
  }
}

function startDbMaintenance(pool) {
  if (!optimizeEnabled() || firstTimer || intervalTimer) return;
  firstTimer = setTimeout(() => {
    firstTimer = null;
    runOptimize(pool, 'startup-deferred').catch(() => {});
    intervalTimer = setInterval(() => {
      runOptimize(pool, 'periodic').catch(() => {});
    }, INTERVAL_MS);
    if (intervalTimer.unref) intervalTimer.unref();
  }, FIRST_DELAY_MS);
  if (firstTimer.unref) firstTimer.unref();
}

function stopDbMaintenance() {
  if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
  if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
}

module.exports = {
  runOptimize,
  startDbMaintenance,
  stopDbMaintenance,
  _lastRun: () => lastRun,
  _timersActive: () => !!(firstTimer || intervalTimer),
};
