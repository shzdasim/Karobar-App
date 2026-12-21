'use strict';

// Shop PC live 24/7 (Malik 2026-12-19, instead of Oracle cloud):
// pure decisions for Electron main — unit-tested without Electron.
// Settings authority is customer_app_settings (Settings -> Customer
// App -> "Keep shop PC on 24/7", default ON). Electron polls the
// local SQLite row and applies:
// - auto-start on Windows login (app.setLoginItemSettings) while
//   keep-24/7 is ON, so a reboot / Windows Update restart brings
//   Karobar (and therefore watcher + WhatsApp + OTP) back alone;
// - powerSaveBlocker 'prevent-app-suspension' while ordering is ON,
//   so Windows sleep never pauses the watcher/OTP at night. The
//   display may still sleep — only app suspension is blocked.
// Missing columns (pre-migration DB) default keep=ON, ordering=OFF:
// auto-start is registered but sleep is not blocked until ordering
// is actually on.

function truthy(v, fallback) {
  if (v === undefined || v === null) return fallback;
  return Number(v) === 1 || v === true || v === '1';
}

function resolveKeepAlive(row) {
  const r = row || {};
  const keep = truthy(r.keep_shop_pc_on_24_7, true);
  const ordering = truthy(r.ordering_enabled, false);
  return {
    keepShopPcOn24_7: keep,
    orderingEnabled: ordering,
    openAtLogin: keep,
    preventSleep: keep && ordering,
  };
}

// Backend crash restart policy: exponential backoff, capped, and a
// circuit breaker so a permanently broken backend cannot spin the
// shop PC forever — after maxRestarts inside the window it stops
// and the startup-error dialog path takes over.
function nextBackendRestart(attempt, {
  baseMs = 2000, maxMs = 60000, maxRestarts = 5,
} = {}) {
  const n = Number(attempt) || 0;
  if (n >= maxRestarts) return { restart: false, delayMs: 0 };
  return {
    restart: true,
    delayMs: Math.min(baseMs * 2 ** n, maxMs),
  };
}

// Perf Batch 2: change-only application. The 30s tick used to open
// SQLite and rewrite the Windows login item unconditionally, all
// day. Now: settings are re-read only when the DB/WAL file stamp
// changes (5-minute backstop re-read regardless), and the login
// item is written only when openAtLogin actually flips.
function keepAliveFileStamp(stats) {
  return (stats || [])
    .map((st) => (st ? `${st.mtimeMs}:${st.size}` : 'missing'))
    .join('|');
}

function shouldReapplyLoginItem(previous, next) {
  return previous === null || previous === undefined || previous !== next;
}

module.exports = {
  resolveKeepAlive, nextBackendRestart, truthy,
  keepAliveFileStamp, shouldReapplyLoginItem,
};
