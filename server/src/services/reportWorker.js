// Perf Batch 5 (Lane 3): read-only worker thread for heavy reports.
//
// Problem (audit): node:sqlite is synchronous on the main thread, so
// a heavy report (outstanding aging over full ledger history)
// freezes the counter — product search measured 428-1178ms beside
// heavy dashboard/aging work vs ~10ms alone.
//
// What runs here: outstanding aging (and the overdue queue derived
// from it), the heaviest read-only report. The worker runs the
// IDENTICAL code (services/outstandingAging.js) and SQL as the
// inline path, on its own read-only SQLite connection (WAL reader),
// so money results are the same by construction — pinned by
// perf-batch5-backend.test.mjs (worker output deep-equals inline).
// Statement pattern is unchanged (no wrapping transaction), so
// read-consistency semantics match today's inline behaviour exactly;
// there is no extra staleness beyond what a concurrent write could
// already do between the inline queries.
//
// Safety / fallback — every failure lands on the inline path:
// - MySQL driver: always inline (mysql2 is already async/off-thread).
// - Kill switch: KAROBAR_DISABLE_REPORT_WORKER=1 (checked per call).
// - Worker spawn/load failure (e.g. entry file inside app.asar on a
//   base install where worker_threads cannot load it, watcher
//   service mode quirks): first dispatch fails, worker is marked
//   broken for the process, reports run inline as today. A patched
//   install runs the server from real disk (patch dir), where the
//   worker loads normally.
// - Timeout (default 60s, KAROBAR_REPORT_WORKER_TIMEOUT_MS): worker
//   is terminated, marked broken, request completes inline. The
//   generous bound means this only fires on a genuinely hung worker,
//   never on a merely large ledger.
// - The worker connection is opened readOnly (KAROBAR_SQLITE_READONLY
//   in db-sqlite.js): it cannot write, lock out the counter writer,
//   or checkpoint-truncate the WAL. busy_timeout still applies.
// - One persistent worker, requests serialised through it (a second
//   aging request queues in the worker instead of blocking the main
//   thread inline). Worker is unref'd so it never keeps the server
//   process alive; shutdownReportWorker() terminates it explicitly.
//
// Dashboard aggregates stay inline for now: the dashboard payload
// builder mixes in advance-tax schema-ensure (a potential write)
// and already sits behind the Batch 3 TTL cache. Staged, not forced.
'use strict';

const path = require('path');

let worker = null;
let workerBroken = false;
let seq = 0;
const pending = new Map(); // id -> { resolve, reject, timer }
const stats = { workerRuns: 0, fallbacks: 0, timeouts: 0, spawns: 0 };

function workerEnabled() {
  if (process.env.KAROBAR_DISABLE_REPORT_WORKER === '1') return false;
  if ((process.env.DB_DRIVER || 'sqlite').toLowerCase() === 'mysql') return false;
  return !workerBroken;
}

function timeoutMs() {
  const v = Number(process.env.KAROBAR_REPORT_WORKER_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 60000;
}

function rejectAllPending(err) {
  for (const [, p] of pending) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  pending.clear();
}

function ensureWorker() {
  if (worker) return worker;
  const { Worker } = require('worker_threads');
  const sqlitePath = process.env.SQLITE_PATH
    || path.join(__dirname, '..', 'karobar.sqlite');
  const w = new Worker(path.join(__dirname, 'reportWorkerThread.js'), {
    workerData: { sqlitePath },
  });
  stats.spawns += 1;
  w.on('message', (msg) => {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.data);
    else p.reject(new Error(msg.error || 'report worker error'));
    // Idle worker must not keep the process alive (tests, shutdown);
    // it is ref'd again on the next dispatch.
    if (pending.size === 0 && worker === w) w.unref();
  });
  const onDead = (err) => {
    if (worker === w) worker = null;
    // Load failure or crash: do not respawn-loop; inline from now on.
    workerBroken = true;
    rejectAllPending(err instanceof Error ? err : new Error('report worker exited'));
  };
  w.on('error', onDead);
  w.on('exit', (code) => {
    if (code !== 0) onDead(new Error(`report worker exited (${code})`));
    else if (worker === w) worker = null;
  });
  // unref AFTER attaching listeners: a parent-side 'message'
  // listener re-refs the port (verified: unref-before-listen hangs
  // process exit, unref-after allows it).
  w.unref();
  worker = w;
  return w;
}

function dispatch(args) {
  return new Promise((resolve, reject) => {
    let w;
    try {
      w = ensureWorker();
    } catch (e) {
      workerBroken = true;
      reject(e);
      return;
    }
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      stats.timeouts += 1;
      workerBroken = true;
      const dead = worker;
      worker = null;
      if (dead) dead.terminate().catch(() => {});
      reject(new Error('report worker timeout'));
    }, timeoutMs());
    if (timer.unref) timer.unref();
    pending.set(id, { resolve, reject, timer });
    w.ref(); // keep process alive until the reply lands
    try {
      w.postMessage({ id, asOf: args.asOf, agingBy: args.agingBy });
    } catch (e) {
      pending.delete(id);
      clearTimeout(timer);
      if (pending.size === 0) w.unref();
      reject(e);
    }
  });
}

// Run outstanding aging in the worker when safe; identical inline
// code otherwise / on any worker failure.
async function runOutstandingAging(args, inlineFn) {
  if (!workerEnabled()) return inlineFn(args);
  try {
    const data = await dispatch(args);
    stats.workerRuns += 1;
    return data;
  } catch (_) {
    stats.fallbacks += 1;
    return inlineFn(args);
  }
}

async function shutdownReportWorker() {
  const w = worker;
  worker = null;
  rejectAllPending(new Error('report worker shutting down'));
  if (w) {
    try { await w.terminate(); } catch (_) { /* already gone */ }
  }
}

module.exports = {
  runOutstandingAging,
  shutdownReportWorker,
  _stats: () => ({ ...stats, broken: workerBroken, alive: !!worker }),
  _resetForTest: async () => {
    await shutdownReportWorker();
    workerBroken = false;
    stats.workerRuns = 0; stats.fallbacks = 0; stats.timeouts = 0; stats.spawns = 0;
  },
};
