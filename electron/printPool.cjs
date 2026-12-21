'use strict';

// Print reuse (Perf Batch 4, audit Q13): every bill used to create a new
// hidden BrowserWindow, sleep a fixed 300 ms, and open the settings
// SQLite DB 2-3 times (dialogPrintUrl/Html, resolvePrintOptions,
// resolvePrintRouting each read it). This module provides:
//
// - createPrintWindowPool: park up to `maxIdle` hidden windows per
//   session partition and reuse them. Overflow (concurrent prints)
//   creates a fresh window exactly as before and destroys it on
//   release if the idle slots are full, so parallelism is unchanged.
//   A window that crashed / was destroyed is never reused. On release
//   the window is blanked (previous invoice document dropped) and the
//   next acquire waits for that blank navigation to settle, so a stale
//   document can never be printed.
// - waitForPrintReady: replaces the fixed 300 ms sleep with an actual
//   ready signal from the document (fonts ready, images complete, two
//   animation frames for layout), capped so a hung font/image can
//   never wedge the counter — after the cap it prints anyway, exactly
//   what the old fixed sleep did.
// - createPrinterSettingsCache: caches the settings row keyed by DB
//   path + file fingerprint (main file and -wal size/mtimeNs). The
//   server process writes settings to that DB, so any settings change
//   moves the fingerprint and the next print re-reads. No IPC needed.
//
// Pure/injectable for unit tests (fake window factory, fake stat/load);
// electron/main.cjs wires the real BrowserWindow and DB reader.

function createPrintWindowPool({ createWindow, maxIdle = 1 } = {}) {
  if (typeof createWindow !== 'function') {
    throw new Error('createPrintWindowPool: createWindow factory required');
  }
  const idle = new Map(); // partitionKey -> [win, ...]

  function isUsable(win) {
    return Boolean(
      win && !win.isDestroyed() &&
      win.webContents && !win.webContents.isDestroyed() &&
      !win.__karobarPrintCrashed
    );
  }

  function watchForCrash(win) {
    if (win.__karobarPrintWatched) return;
    win.__karobarPrintWatched = true;
    const wc = win.webContents;
    if (wc && typeof wc.once === 'function') {
      wc.once('render-process-gone', () => { win.__karobarPrintCrashed = true; });
    }
    if (typeof win.once === 'function') {
      win.once('closed', () => {
        for (const [key, list] of idle) {
          const i = list.indexOf(win);
          if (i >= 0) list.splice(i, 1);
          if (!list.length) idle.delete(key);
        }
      });
    }
  }

  async function acquire(partitionKey, widthHint) {
    const list = idle.get(partitionKey) || [];
    while (list.length) {
      const win = list.pop();
      if (!isUsable(win)) continue; // died while parked — discard
      // Wait for the release-time blank navigation to settle so the
      // caller's load cannot race it.
      if (win.__karobarBlanking) {
        try { await win.__karobarBlanking; } catch (_) { /* superseded */ }
        win.__karobarBlanking = null;
      }
      if (!isUsable(win)) continue;
      resize(win, widthHint);
      return win;
    }
    idle.delete(partitionKey);
    const win = createWindow(partitionKey, widthHint);
    watchForCrash(win);
    return win;
  }

  function resize(win, widthHint) {
    try {
      const [w, h] = typeof win.getSize === 'function' ? win.getSize() : [0, 0];
      if (w !== widthHint || h !== 1100) win.setSize(widthHint, 1100);
    } catch (_) { /* sizing is best-effort; load proceeds regardless */ }
  }

  function release(partitionKey, win) {
    if (!isUsable(win)) {
      try { if (win && !win.isDestroyed()) win.close(); } catch (_) {}
      return 'destroyed';
    }
    const list = idle.get(partitionKey) || [];
    if (list.length >= maxIdle) {
      try { win.close(); } catch (_) {}
      return 'destroyed';
    }
    // Drop the printed document before parking: frees the invoice DOM
    // and guarantees no stale page can be re-printed.
    try {
      const p = win.loadURL('about:blank');
      win.__karobarBlanking = p && typeof p.catch === 'function'
        ? p.catch(() => {})
        : Promise.resolve();
    } catch (_) {
      win.__karobarBlanking = null;
    }
    list.push(win);
    idle.set(partitionKey, list);
    return 'parked';
  }

  function idleCount(partitionKey) {
    return (idle.get(partitionKey) || []).length;
  }

  function destroyAll() {
    for (const list of idle.values()) {
      for (const win of list) {
        try { if (!win.isDestroyed()) win.close(); } catch (_) {}
      }
    }
    idle.clear();
  }

  return { acquire, release, idleCount, destroyAll };
}

// In-page ready signal: fonts settled + images complete + double rAF
// (layout/paint). Every wait is individually capped inside the page so
// the promise always resolves; the main-side timeout is the backstop.
// rAF can be throttled in hidden windows, hence the timer race — worst
// case this resolves in ~120 ms + font time, still under the old
// fixed 300 ms, and only waits longer when content is genuinely
// still loading.
const PRINT_READY_SCRIPT = `(function () {
  var cap = function (p, ms) {
    return Promise.race([
      Promise.resolve(p).catch(function () {}),
      new Promise(function (r) { setTimeout(r, ms); })
    ]);
  };
  var fonts = (document.fonts && document.fonts.ready) || Promise.resolve();
  var images = Array.prototype.slice.call(document.images || [])
    .filter(function (img) { return !img.complete; })
    .map(function (img) {
      return new Promise(function (r) {
        img.addEventListener('load', r, { once: true });
        img.addEventListener('error', r, { once: true });
      });
    });
  var frames = new Promise(function (r) {
    var done = false;
    var finish = function () { if (!done) { done = true; r(); } };
    setTimeout(finish, 120);
    if (window.requestAnimationFrame) {
      requestAnimationFrame(function () { requestAnimationFrame(finish); });
    }
  });
  return cap(fonts, 1500)
    .then(function () { return cap(Promise.all(images), 1500); })
    .then(function () { return frames; })
    .then(function () { return true; });
})()`;

async function waitForPrintReady(wc, { timeoutMs = 2500 } = {}) {
  if (!wc || wc.isDestroyed() || typeof wc.executeJavaScript !== 'function') {
    return false;
  }
  try {
    const result = await Promise.race([
      wc.executeJavaScript(PRINT_READY_SCRIPT),
      new Promise((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
    return result === true;
  } catch (_) {
    return false; // page navigated/died — caller prints/errors as before
  }
}

// Fingerprint of the settings DB: size + mtimeNs of the main file and
// its WAL (settings writes land in the WAL first). Missing file -> null
// segment, so the file appearing/disappearing also invalidates.
function sqliteFileFingerprint(fsImpl, sqlitePath) {
  if (!sqlitePath) return 'no-path';
  const parts = [];
  for (const p of [sqlitePath, `${sqlitePath}-wal`]) {
    try {
      const st = fsImpl.statSync(p, { bigint: true });
      parts.push(`${st.size}:${st.mtimeNs}`);
    } catch (_) {
      parts.push('missing');
    }
  }
  return parts.join('|');
}

function createPrinterSettingsCache({ load, fingerprint }) {
  if (typeof load !== 'function' || typeof fingerprint !== 'function') {
    throw new Error('createPrinterSettingsCache: load and fingerprint required');
  }
  let cached = null; // { sqlitePath, fingerprint, value }
  return {
    get(sqlitePath) {
      const fp = fingerprint(sqlitePath);
      if (cached && cached.sqlitePath === sqlitePath && cached.fingerprint === fp) {
        return cached.value;
      }
      const value = load(sqlitePath);
      cached = { sqlitePath, fingerprint: fp, value };
      return value;
    },
    invalidate() {
      cached = null;
    },
  };
}

module.exports = {
  createPrintWindowPool,
  waitForPrintReady,
  PRINT_READY_SCRIPT,
  sqliteFileFingerprint,
  createPrinterSettingsCache,
};
