'use strict';

const {
  app,
  BrowserWindow,
  WebContentsView,
  Menu,
  ipcMain,
  dialog,
  shell,
  session,
  safeStorage,
  powerSaveBlocker,
} = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');
const { fork, execFile } = require('child_process');
const patchUpdater = require('./patchUpdater.cjs');
const {
  resolveKeepAlive, nextBackendRestart,
  keepAliveFileStamp, shouldReapplyLoginItem,
} = require('./keepAlive.cjs');
const {
  SERVICE_NAME,
  DEFAULT_WATCHER_PORT,
  isWatcherServiceMode,
  dbFingerprint,
  buildWatcherConfig,
  parseWatcherConfig,
  programDataPaths,
  watcherResourcePaths,
  buildWinSwXml,
  buildElevatedScript,
  buildElevationCommand,
  parseScQuery,
  evaluateProbe,
  planWatcherAction,
  sanitizeLogText,
  tailLines,
  buildWatcherStatus,
} = require('./watcherService.cjs');

const APP_ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(APP_ROOT, 'server');
const MIGRATE_ENTRY = path.join(SERVER_DIR, 'src', 'migrate.js');
const SEED_ENTRY = path.join(SERVER_DIR, 'src', 'seed.js');
const ICON_PATH = path.join(APP_ROOT, 'DATA', 'karobar-app.png');
const TAB_BAR_HEIGHT = 42;

function getRuntimePaths() {
  return patchUpdater.resolveAppPaths(app.getPath('userData'), APP_ROOT, app.getVersion());
}

const { getMachineId } = require(path.join(SERVER_DIR, 'src', 'services', 'machineId'));

// Perf Batch 5 (audit M11): UI-only modules load lazily on first
// use, never at main-process start. On City this is what keeps the
// headless watcher service slim: in --city-watcher-service mode
// none of these getters is ever called, so the service does not
// load the updater, full-installer updater, license/setup,
// printer/print or counter-terminal modules at all (proven by the
// module-load harness in the Batch 5 report). Behaviour in UI mode
// is identical — same modules, same singletons, just later.
let _autoUpdater = null;
function getAutoUpdater() {
  if (!_autoUpdater) _autoUpdater = require('electron-updater').autoUpdater;
  return _autoUpdater;
}
let _fullInstallerUpdater = null;
function getFullInstallerUpdater() {
  if (!_fullInstallerUpdater) _fullInstallerUpdater = require('./fullInstallerUpdater.cjs');
  return _fullInstallerUpdater;
}
let _licenseVerifier = null;
function licenseVerifier() {
  if (!_licenseVerifier) {
    _licenseVerifier = require(path.join(SERVER_DIR, 'src', 'services', 'licenseVerifier'));
  }
  return _licenseVerifier;
}
let _setupService = null;
function setupService() {
  if (!_setupService) {
    _setupService = require(path.join(SERVER_DIR, 'src', 'services', 'setupService'));
  }
  return _setupService;
}
let _printerChoice = null;
function printerChoice() {
  if (!_printerChoice) _printerChoice = require('./terminal/printerChoice.cjs');
  return _printerChoice;
}
let _printPool = null;
function printPool() {
  if (!_printPool) _printPool = require('./printPool.cjs');
  return _printPool;
}
const { MAX_TABS, canOpenTab, tabCapMessage } = require('./tabPolicy.cjs');

// Headless watcher-service mode (CityPharmacyWatcher Windows
// service): no window, no single-instance lock (the UI must still
// open while the service runs), userData under ProgramData so the
// LocalSystem service never depends on a user profile.
const watcherServiceMode = isWatcherServiceMode(process.argv);
if (watcherServiceMode) {
  try { app.disableHardwareAcceleration(); } catch (_) {}
  if (process.platform === 'win32') {
    try {
      app.setPath('userData',
        programDataPaths(process.env, 'win32').electronUserDataDir);
    } catch (_) {}
  }
}

function reportFatalError(title, err) {
  const msg = err && err.stack ? err.stack : String(err);
  if (watcherServiceMode) {
    // Headless: a dialog would hang the service forever. Log and
    // exit non-zero so WinSW / sc.exe failure actions restart it.
    try { watcherLog('fatal', `${title}: ${msg}`); } catch (_) {}
    process.exit(1);
  }
  try {
    const logDir = app.getPath('userData');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'startup-error.log'), `${new Date().toISOString()}\n${msg}\n`, 'utf8');
  } catch (_) {}
  if (app.isReady()) {
    dialog.showErrorBox(title, err?.message || String(err));
  }
}

process.on('uncaughtException', (err) => reportFatalError('Karobar App Error', err));
process.on('unhandledRejection', (err) => reportFatalError('Karobar App Unhandled Error', err));

const gotLock = watcherServiceMode || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let setupWindow = null;
// The paired counter-terminal app window (Phase 1C/1D). Distinct from the
// terminal setup window: only this window's renderer is a counter
// terminal for printer routing / WhatsApp toast defaults.
let counterTerminalWindow = null;
let serverChild = null;
let activePort = null;
// Shop PC 24/7 (2026-12-19): keep-alive poll + backend crash restart.
let keepAliveTimer = null;
let powerBlockerId = null;
let backendConfig = null;
let backendStopping = false;
let backendRestartAttempt = 0;
let backendRestartTimer = null;
// Attached to the CityPharmacyWatcher service backend (UI mode):
// no serverChild of our own; health poll re-probes after a crash.
let attachedToWatcher = false;
let watcherHealthTimer = null;
let watcherDegraded = false;
let watcherProbeAttempt = 0;
let watcherProbeInFlight = false;

// ---- Tab State ----
let tabs = []; // [{ id, title, url, loading, view }]
let activeTabId = null;
let nextTabSeq = 1;
let openSidebarInNewTab = false;
let manualUpdateCheck = false;
let updatePopupView = null;
let updatePopupVisible = false;
let updatePopupReady = false;
let updatePopupCreating = null;
let lastUpdateStatusPayload = null;
let lastUpdateInfo = null;
let pendingPatchManifest = null;
let pendingFullInstaller = null;
let downloadedFullInstallerPath = null;
let patchReadyToRelaunch = false;

let setupState = {
  installDir: null,
  sqlitePath: null,
  storageDir: null,
  adminEmail: null,
  adminPassword: null,
  bearerToken: null,
};

function getConfigPath() {
  return path.join(app.getPath('userData'), 'karobar-config.json');
}

function readConfig() {
  try {
    const p = getConfigPath();
    if (fs.existsSync(p)) {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch (_) {}
  return null;
}

function writeConfig(cfg) {
  const p = getConfigPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
}

function getDefaultInstallDir() {
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return path.join(app.getPath('documents'), 'KarobarApp');
  }
  return path.join(app.getPath('home'), 'KarobarApp');
}

function findFreePort(preferred = 3001) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => {
      const srv2 = net.createServer();
      srv2.unref();
      srv2.listen(0, '127.0.0.1', () => {
        const port = srv2.address().port;
        srv2.close(() => resolve(port));
      });
    });
    srv.listen(preferred, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function runServerScript(scriptPath, extraEnv) {
  return new Promise((resolve, reject) => {
    const safeCwd = app.getPath('userData');
    fs.mkdirSync(safeCwd, { recursive: true });
    const child = fork(scriptPath, [], {
      // Perf Batch 5: bound a runaway migrate/seed heap (leak cap,
      // far above normal use) so it can never page the shop PC.
      execArgv: ['--max-old-space-size=512'],
      cwd: safeCwd,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DB_DRIVER: 'sqlite',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    // Perf Batch 5 (M15): keep only the tail — a chatty/failing
    // script must not grow main-process strings without bound.
    // The tail is what the error dialog shows, unchanged.
    const OUTPUT_TAIL_BYTES = 64 * 1024;
    let stderr = '';
    let stdout = '';
    const appendTail = (current, chunk) => {
      const next = current + chunk.toString();
      return next.length > OUTPUT_TAIL_BYTES
        ? next.slice(next.length - OUTPUT_TAIL_BYTES) : next;
    };
    child.stdout?.on('data', (d) => { stdout = appendTail(stdout, d); });
    child.stderr?.on('data', (d) => { stderr = appendTail(stderr, d); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr || stdout || `Script exited with code ${code}`));
    });
  });
}

// Run pending SQLite migrations on every normal launch, BEFORE the server
// starts. Desktop installs never run `npm run migrate` and the setup wizard
// only migrates once — so before this, any update that added a migration
// (e.g. WhatsApp Phase 1's whatsapp_* tables) left the user's DB without
// those tables until someone migrated by hand. The migrate script is
// idempotent (schema-stamp check) and a no-op run costs ~0.3 s.
// Uses the EFFECTIVE server dir (patch-aware): after a patch update the
// patched migrate.js applies the patched migrations. NODE_PATH points at the
// bundled server node_modules because the patch tar carries no node_modules
// and migrate.js requires('dotenv') at the top level (CJS honours NODE_PATH).
// On failure this rejects and openMainWindow's caller shows the startup
// error dialog — loud failure beats running with missing tables.
async function migrateDatabase(config) {
  const paths = getRuntimePaths();
  const migrateEntry = path.join(paths.serverDir, 'src', 'migrate.js');
  if (!fs.existsSync(migrateEntry)) {
    console.log('[migrate] skipping — no migrate script at', migrateEntry);
    return;
  }
  console.log('[migrate] running', migrateEntry);
  await runServerScript(migrateEntry, {
    SQLITE_PATH: config.sqlitePath,
    NODE_PATH: paths.bundledServerNodeModules,
  });
  console.log('[migrate] done');
}

function waitForServer(port, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      const req = http.get(`http://127.0.0.1:${port}/api/system/version`, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) {
          reject(new Error('Backend server timed out while starting.'));
        } else {
          setTimeout(check, 200);
        }
      });
      req.setTimeout(1000, () => req.destroy());
    };
    check();
  });
}

// ---- Shop PC live 24/7 (Malik 2026-12-19) ----
// The shop PC is the always-on watcher (no Oracle cloud): Karobar
// auto-starts on Windows login and Windows sleep must never pause
// the order/OTP watcher while ordering is ON. Authority is
// customer_app_settings.keep_shop_pc_on_24_7 (default ON, Settings
// toggle); Electron polls the local SQLite row so toggling in
// Settings applies within 30s without a restart.
function readKeepAliveSettings() {
  try {
    const sqlitePath = backendConfig?.sqlitePath || readConfig()?.sqlitePath;
    if (!sqlitePath || !fs.existsSync(sqlitePath)) return resolveKeepAlive(null);
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const cols = db.prepare(
        "SELECT name FROM pragma_table_info('customer_app_settings')").all()
        .map((r) => r.name);
      if (!cols.includes('ordering_enabled')) return resolveKeepAlive(null);
      const keepCol = cols.includes('keep_shop_pc_on_24_7')
        ? 'keep_shop_pc_on_24_7' : '1 AS keep_shop_pc_on_24_7';
      const row = db.prepare(
        `SELECT ordering_enabled, ${keepCol} FROM customer_app_settings WHERE id = 1 LIMIT 1`).get();
      return resolveKeepAlive(row || null);
    } finally { db.close(); }
  } catch (_) {
    return resolveKeepAlive(null);
  }
}

let lastKeepAliveStamp = null;
let lastKeepAliveState = null;
let lastKeepAliveReadMs = 0;
let lastLoginItemApplied = null;

function applyKeepAlive() {
  if (!app.isPackaged) return resolveKeepAlive(null);
  // Change-only settings read (Perf Batch 2): stat the DB + WAL;
  // unchanged stamp (and <5 min since last read) reuses the state
  // instead of opening SQLite every 30s forever.
  const sqlitePath = backendConfig?.sqlitePath || readConfig()?.sqlitePath;
  let stamp = null;
  if (sqlitePath) {
    const statOrNull = (f) => { try { return fs.statSync(f); } catch { return null; } };
    stamp = keepAliveFileStamp([
      statOrNull(sqlitePath), statOrNull(`${sqlitePath}-wal`),
    ]);
  }
  let state;
  if (stamp !== null && stamp === lastKeepAliveStamp && lastKeepAliveState
      && Date.now() - lastKeepAliveReadMs < 5 * 60 * 1000) {
    state = lastKeepAliveState;
  } else {
    state = readKeepAliveSettings();
    lastKeepAliveStamp = stamp;
    lastKeepAliveState = state;
    lastKeepAliveReadMs = Date.now();
  }
  try {
    // Windows + macOS login item, written only on change.
    // openAsHidden stays false: staff must SEE Karobar came back
    // after a reboot/update, not wonder.
    if (shouldReapplyLoginItem(lastLoginItemApplied, state.openAtLogin)) {
      app.setLoginItemSettings({
        openAtLogin: state.openAtLogin,
        openAsHidden: false,
      });
      lastLoginItemApplied = state.openAtLogin;
    }
  } catch (err) {
    console.warn('[keep-alive] login item failed:', err?.message || err);
  }
  try {
    const blocking = powerBlockerId !== null
      && powerSaveBlocker.isStarted(powerBlockerId);
    if (state.preventSleep && !blocking) {
      powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
      console.log('[keep-alive] sleep prevention ON (ordering live 24/7)');
    } else if (!state.preventSleep && blocking) {
      powerSaveBlocker.stop(powerBlockerId);
      powerBlockerId = null;
      console.log('[keep-alive] sleep prevention OFF');
    }
  } catch (err) {
    console.warn('[keep-alive] powerSaveBlocker failed:', err?.message || err);
  }
  return state;
}

function startKeepAlivePoll() {
  applyKeepAlive();
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(applyKeepAlive, 30 * 1000);
  keepAliveTimer.unref?.();
}

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', (err) => reject(new Error(
      `Port ${port} is already in use (${err.code || err.message}) — `
      + 'another Karobar backend is running.')));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve()));
  });
}

async function startBackend(config, opts = {}) {
  if (serverChild) {
    return activePort;
  }
  const paths = getRuntimePaths();
  const serverEntry = path.join(paths.serverDir, 'src', 'index.js');
  // Watcher service mode binds the EXACT config port: silently
  // drifting to a free port would leave the UI probe (3001) talking
  // to nothing while the service looks healthy. Fail loudly instead
  // so WinSW restarts and the log says why.
  const port = opts.exactPort
    ? (Number(opts.port) || DEFAULT_WATCHER_PORT)
    : await findFreePort(DEFAULT_WATCHER_PORT);
  if (opts.exactPort) await assertPortFree(port);
  // WhatsApp sidecar (Phase 1): in the packaged app the sidecar is unpacked
  // from the asar (see electron-builder.yml `asarUnpack`) — pass its real
  // path so the server can spawn it. In dev the unpacked file does not
  // exist and the server falls back to the repo scripts/ dir. NOTE: a patch
  // update does not cover the sidecar (patchUpdater only picks server /
  // public / shell paths) — sidecar changes ship with a full release.
  // Purchase-invoice OCR models ship in resources/ocr-models/
  // (electron-builder extraResources; patch updates cannot carry
  // them). Only pass the env var when the folder exists so dev and
  // pre-OCR shells keep ocrEngine's server/ocr-models fallback.
  const ocrModelsDir = path.join(process.resourcesPath || '', 'ocr-models');
  const smartSidecarDir = path.join(process.resourcesPath || '', 'smart-ocr-sidecar', `${process.platform}-${process.arch}`);
  const whisperSidecarDir = path.join(process.resourcesPath || '', 'whisper-sidecar', `${process.platform}-${process.arch}`);
  const unpackedSidecar = path.join(
    path.dirname(APP_ROOT),
    'app.asar.unpacked',
    'scripts',
    'whatsapp-agent.mjs'
  );
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DB_DRIVER: 'sqlite',
    PORT: String(port),
    SQLITE_PATH: config.sqlitePath,
    KAROBAR_PUBLIC_DIR: paths.publicDir,
    // Root node_modules appended: sharp + onnxruntime-node are root
    // deps, and a PATCHED server dir (outside the asar) cannot walk
    // up to them — without this, OCR dies after the first patch.
    NODE_PATH: [paths.bundledServerNodeModules, path.join(APP_ROOT, 'node_modules')].join(path.delimiter),
    KAROBAR_APP_VERSION: paths.effectiveVersion,
    KAROBAR_STORAGE_DIR: config.storageDir,
    KAROBAR_UPLOAD_DIR: path.join(config.storageDir, 'uploads'),
    KAROBAR_STAGING_DIR: path.join(config.storageDir, 'imports', 'sqlite'),
    KAROBAR_MACHINE_ID: getMachineId(),
    // Dev checkout (electron:dev / pulled repo): OCR panel must say
    // "npm run ocr:models", not "install the full update" — the
    // .onnx models are gitignored and never arrive with a pull.
    ...(app.isPackaged ? {} : { KAROBAR_DEV: '1' }),
    // Backend contract: with KAROBAR_WATCHER_SERVICE=1 the public
    // /api/system/version payload carries watcher_service:true and
    // db_fingerprint = sha256(SQLITE_PATH) so the UI can attach.
    ...(watcherServiceMode
      ? {
        KAROBAR_WATCHER_SERVICE: '1',
        KAROBAR_DB_FINGERPRINT: dbFingerprint(config.sqlitePath),
      }
      : {}),
    ...(fs.existsSync(unpackedSidecar)
      ? { WHATSAPP_AGENT_SCRIPT: unpackedSidecar }
      : {}),
    ...(fs.existsSync(ocrModelsDir)
      ? { KAROBAR_OCR_MODELS_DIR: ocrModelsDir }
      : {}),
    ...(fs.existsSync(smartSidecarDir)
      ? { KAROBAR_SMART_OCR_SIDECAR_DIR: smartSidecarDir }
      : {}),
    ...(fs.existsSync(whisperSidecarDir)
      ? { KAROBAR_WA_VOICE_SIDECAR_DIR: whisperSidecarDir }
      : {}),
  };

  const safeCwd = path.dirname(config.sqlitePath || app.getPath('userData'));
  fs.mkdirSync(safeCwd, { recursive: true });

  serverChild = fork(serverEntry, [], {
    // Perf Batch 5 (M11): heap cap as a leak bound — ~5x the
    // measured idle RSS, so normal counter/report work is
    // untouched, but a leaking backend GCs/restarts instead of
    // paging the whole shop PC. Same cap in watcher service mode.
    execArgv: ['--max-old-space-size=768'],
    cwd: safeCwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  serverChild.stdout?.on('data', (d) => console.log('[server]', d.toString().trim()));
  serverChild.stderr?.on('data', (d) => console.error('[server:err]', d.toString().trim()));
  backendConfig = config;
  backendStopping = false;
  let backendReady = false;
  let rejectBackendReady = null;
  const backendExitPromise = new Promise((_, reject) => {
    rejectBackendReady = reject;
  });
  serverChild.on('exit', (code) => {
    console.log('[server] exited with code', code);
    serverChild = null;
    activePort = null;
    if (!backendReady && rejectBackendReady) {
      rejectBackendReady(new Error(
        `Backend exited during startup (code ${code}).`));
    }
    if (watcherServiceMode) {
      // The service IS the backend: any child exit (even clean) is
      // a service failure — exit non-zero for WinSW/sc restart.
      if (!backendStopping) {
        console.error('[watcher] backend child exited — '
          + 'exiting for service restart');
        setTimeout(() => app.exit(code || 1), 250).unref?.();
      }
      return;
    }
    // Crash auto-restart (24/7): a dead backend at 2am means no OTP
    // and no order import until morning. Restart with backoff +
    // circuit breaker, then reload tabs onto the new port. A clean
    // stopBackend() (quit/update) never restarts.
    if (backendStopping || code === 0) return;
    const policy = nextBackendRestart(backendRestartAttempt);
    if (!policy.restart) {
      reportFatalError('Karobar App Backend Stopped',
        new Error('The Karobar backend crashed repeatedly and could not '
          + 'be restarted automatically. Please reopen Karobar App.'));
      return;
    }
    backendRestartAttempt += 1;
    console.warn(`[server] crash restart ${backendRestartAttempt} `
      + `in ${policy.delayMs}ms`);
    backendRestartTimer = setTimeout(async () => {
      try {
        const port = await startBackend(backendConfig);
        backendRestartAttempt = 0;
        for (const tab of tabs) {
          if (!tab.view.webContents.isDestroyed()) {
            tab.view.webContents.loadURL(`http://127.0.0.1:${port}/`);
          }
        }
      } catch (err) {
        console.error('[server] crash restart failed:', err?.message || err);
      }
    }, policy.delayMs);
    backendRestartTimer.unref?.();
  });

  await Promise.race([waitForServer(port), backendExitPromise]);
  backendReady = true;
  activePort = port;
  return port;
}

function stopBackend() {
  if (attachedToWatcher) {
    // The backend belongs to the Windows service, not to this UI:
    // closing/updating Karobar must never stop 24/7 ordering.
    detachWatcher();
    backendStopping = true;
    return;
  }
  backendStopping = true;
  if (backendRestartTimer) {
    clearTimeout(backendRestartTimer);
    backendRestartTimer = null;
  }
  if (serverChild && !serverChild.killed) {
    try {
      serverChild.kill('SIGTERM');
    } catch (_) {}
    serverChild = null;
    activePort = null;
  }
}

// ---- City Pharmacy watcher Windows service (24/7) ----
// Headless service mode (--city-watcher-service, launched by the
// CityPharmacyWatcher WinSW service as LocalSystem): read
// %ProgramData%\CityPharmacy\watcher-config.json, migrate, start the
// backend on the exact config port, no window, sleep blocked, logs
// to %ProgramData%\CityPharmacy\logs\watcher.log. Any fatal exit is
// non-zero so WinSW / sc.exe failure actions restart the service.
//
// Normal UI mode: probe 127.0.0.1:3001 and ATTACH to the service
// backend when it proves watcher_service + this DB's fingerprint —
// no spawn, no migrate, stopBackend() is a no-op for it, and a
// service crash is handled by re-probing until it answers again,
// then reloading tabs. Anything else spawns our own backend exactly
// as before the service existed. Pure decisions live in
// watcherService.cjs (unit-tested).

function watcherProgramData() {
  return programDataPaths(process.env, process.platform);
}

function watcherResources() {
  return watcherResourcePaths({
    resourcesPath: process.resourcesPath,
    appRoot: APP_ROOT,
    isPackaged: app.isPackaged,
    platform: process.platform,
  });
}

function watcherLog(level, message) {
  try {
    const { logDir, logPath } = watcherProgramData();
    fs.mkdirSync(logDir, { recursive: true });
    try {
      if (fs.statSync(logPath).size > 5 * 1024 * 1024) {
        fs.renameSync(logPath, `${logPath}.1`);
      }
    } catch (_) {}
    fs.appendFileSync(logPath,
      `${new Date().toISOString()} [${level}] `
      + `${sanitizeLogText(message)}\n`, 'utf8');
  } catch (_) {}
}

let watcherConsoleInstalled = false;
function installWatcherConsoleLogging() {
  if (watcherConsoleInstalled) return;
  watcherConsoleInstalled = true;
  for (const level of ['log', 'warn', 'error']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      const text = args.map((a) => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch (_) { return String(a); }
      }).join(' ');
      watcherLog(level, text);
      try { original(...args); } catch (_) {}
    };
  }
}

function probeWatcherBackend(sqlitePath, port = DEFAULT_WATCHER_PORT, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.get(
      `http://127.0.0.1:${port}/api/system/version`, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          if (body.length < 65536) body += chunk;
        });
        res.on('end', () => {
          let payload = null;
          try { payload = JSON.parse(body); } catch (_) {}
          resolve({
            reachable: res.statusCode === 200 && Boolean(payload),
            payload,
            evaluation: evaluateProbe(payload, sqlitePath),
            version: payload?.current_version || null,
          });
        });
      });
    req.on('error', () => resolve({
      reachable: false, payload: null,
      evaluation: evaluateProbe(null, sqlitePath), version: null,
    }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('probe timeout')));
  });
}

function reloadTabsToBackend(port) {
  for (const tab of tabs) {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) continue;
    const url = wc.getURL();
    if (url.startsWith(`http://127.0.0.1:${port}/`)) wc.reload();
    else wc.loadURL(`http://127.0.0.1:${port}/`);
  }
}

function detachWatcher() {
  if (watcherHealthTimer) {
    clearTimeout(watcherHealthTimer);
    watcherHealthTimer = null;
  }
  attachedToWatcher = false;
  watcherDegraded = false;
  watcherProbeAttempt = 0;
  if (!serverChild) activePort = null;
}

function scheduleWatcherHealth(delayMs) {
  if (watcherHealthTimer) clearTimeout(watcherHealthTimer);
  watcherHealthTimer = setTimeout(watcherHealthTick, delayMs);
  watcherHealthTimer.unref?.();
}

async function watcherHealthTick() {
  if (!attachedToWatcher || watcherProbeInFlight) return;
  watcherProbeInFlight = true;
  try {
    const probe = await probeWatcherBackend(
      backendConfig?.sqlitePath, DEFAULT_WATCHER_PORT);
    if (!attachedToWatcher) return; // detached while probing
    if (probe.evaluation.attach) {
      if (watcherDegraded) {
        console.log('[watcher] service backend is back — reloading tabs');
        watcherDegraded = false;
        watcherProbeAttempt = 0;
        reloadTabsToBackend(DEFAULT_WATCHER_PORT);
      }
      scheduleWatcherHealth(10000);
    } else {
      // Service crashed/stopped: WinSW restarts it; we only
      // re-probe (never spawn a rival backend on another port —
      // when the service returns there must be exactly one writer).
      if (!watcherDegraded) {
        console.warn('[watcher] service backend unreachable '
          + `(${probe.evaluation.reason}) — re-probing until it returns`);
      }
      watcherDegraded = true;
      watcherProbeAttempt += 1;
      const policy = nextBackendRestart(
        Math.min(watcherProbeAttempt - 1, 10));
      scheduleWatcherHealth(policy.restart ? policy.delayMs : 60000);
    }
  } finally {
    watcherProbeInFlight = false;
  }
}

function attachToWatcher(config) {
  attachedToWatcher = true;
  watcherDegraded = false;
  watcherProbeAttempt = 0;
  backendConfig = config;
  backendStopping = false;
  activePort = DEFAULT_WATCHER_PORT;
  scheduleWatcherHealth(10000);
  console.log('[watcher] attached to CityPharmacyWatcher service '
    + `backend on 127.0.0.1:${DEFAULT_WATCHER_PORT} (no spawn/migrate)`);
  return activePort;
}

// UI launch: attach to the watcher service when it is serving THIS
// database; otherwise migrate + spawn exactly as before.
async function ensureBackend(config) {
  if (process.platform === 'win32' && !serverChild && !attachedToWatcher) {
    const probe = await probeWatcherBackend(config.sqlitePath);
    if (probe.evaluation.attach) return attachToWatcher(config);
    if (probe.reachable) {
      console.warn('[watcher] port 3001 answered but not attachable '
        + `(${probe.evaluation.reason}) — spawning our own backend`);
    }
  }
  if (attachedToWatcher) return activePort;
  await migrateDatabase(config);
  return startBackend(config);
}

async function waitForWatcherAttach(config, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const probe = await probeWatcherBackend(config.sqlitePath);
    if (probe.evaluation.attach) return probe;
    if (Date.now() >= deadline) return probe;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function runWatcherService() {
  installWatcherConsoleLogging();
  const paths = watcherProgramData();
  console.log(`[watcher] service mode starting (pid ${process.pid})`);
  let raw;
  try {
    raw = fs.readFileSync(paths.configPath, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${paths.configPath}: ${err.message} `
      + '— install the watcher service from Karobar Settings first');
  }
  const parsed = parseWatcherConfig(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  const config = parsed.config;
  if (!fs.existsSync(config.sqlitePath)) {
    // Never create a fresh empty DB in service mode: a missing file
    // means the config points at the wrong place.
    throw new Error(`database not found at ${config.sqlitePath} `
      + '— reinstall the watcher service from Karobar Settings');
  }
  fs.mkdirSync(config.storageDir, { recursive: true });
  try {
    powerBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    console.log('[watcher] sleep prevention ON');
  } catch (err) {
    console.warn('[watcher] powerSaveBlocker failed:', err?.message || err);
  }
  const shutdown = (signal) => {
    console.log(`[watcher] ${signal} — stopping backend`);
    stopBackend();
    setTimeout(() => app.exit(0), 500).unref?.();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  await migrateDatabase(config);
  const port = await startBackend(config, {
    exactPort: true, port: config.port,
  });
  console.log(`[watcher] backend ready on 127.0.0.1:${port} `
    + `db_fingerprint=${dbFingerprint(config.sqlitePath)}`);
}

function execFilePromise(file, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err || null,
        });
      });
  });
}

async function queryWatcherService() {
  if (process.platform !== 'win32') {
    return { installed: false, state: null, stateCode: null, running: false };
  }
  const res = await execFilePromise(
    'sc.exe', ['query', SERVICE_NAME], 10000);
  return parseScQuery(`${res.stdout}\n${res.stderr}`, res.code);
}

async function getWatcherStatus() {
  const supported = process.platform === 'win32';
  const pd = watcherProgramData();
  const res = watcherResources();
  const cfg = readConfig();
  const [sc, probe] = await Promise.all([
    queryWatcherService(),
    supported && cfg?.sqlitePath
      ? probeWatcherBackend(cfg.sqlitePath)
      : Promise.resolve({
        reachable: false, payload: null,
        evaluation: { attach: false, reason: 'unreachable' }, version: null,
      }),
  ]);
  return buildWatcherStatus({
    supported,
    platform: process.platform,
    sc,
    attached: attachedToWatcher,
    pid: probe.payload?.pid ?? null,
    started_at: probe.payload?.started_at || null,
    version: probe.version,
    ownBackendRunning: Boolean(serverChild),
    port: DEFAULT_WATCHER_PORT,
    exePath: res.exePath,
    exePresent: fs.existsSync(res.exePath),
    configPath: pd.configPath,
    configPresent: fs.existsSync(pd.configPath),
    logPath: pd.logPath,
    probe: {
      reachable: probe.reachable,
      watcherService: probe.payload?.watcher_service === true
        || probe.payload?.watcher_service === 'true',
      fingerprintMatch: Boolean(cfg?.sqlitePath)
        && String(probe.payload?.db_fingerprint || '').toLowerCase()
          === dbFingerprint(cfg.sqlitePath),
      reason: probe.evaluation.reason,
      version: probe.version,
    },
  });
}

// One elevated PowerShell run = one UAC prompt. The script writes a
// result JSON because an elevated child's stdout is not capturable.
async function runElevatedWatcherAction(action, config) {
  const pd = watcherProgramData();
  const res = watcherResources();
  const needsFiles = action !== 'stop';
  let configContent = '';
  let xmlContent = '';
  if (needsFiles) {
    configContent = `${JSON.stringify(buildWatcherConfig({
      sqlitePath: config.sqlitePath,
      storageDir: config.storageDir
        || path.join(path.dirname(config.sqlitePath), 'storage'),
      port: DEFAULT_WATCHER_PORT,
    }), null, 2)}\n`;
    xmlContent = buildWinSwXml({
      executable: process.execPath,
      workingDirectory: path.dirname(process.execPath),
      logDir: pd.logDir,
    });
  }
  const userData = app.getPath('userData');
  fs.mkdirSync(userData, { recursive: true });
  const scriptPath = path.join(userData, `watcher-admin-${action}.ps1`);
  const resultPath = path.join(userData, 'watcher-admin-result.json');
  try { fs.unlinkSync(resultPath); } catch (_) {}
  fs.writeFileSync(scriptPath, buildElevatedScript({
    action,
    exePath: res.exePath,
    xmlPath: res.xmlPath,
    xmlContent,
    configPath: pd.configPath,
    configContent,
    logDir: pd.logDir,
    resultPath,
    adminLogPath: pd.adminLogPath,
  }), 'utf8');
  const launch = buildElevationCommand(scriptPath);
  // Bounded wait with result-file polling: never trust the elevated
  // child to exit (an idle elevated console once left the panel on
  // "Working…" for the full 240s timeout, Malik 3.1.53). Resolve as
  // soon as the result JSON lands, the launcher exits, or 180s pass
  // — whichever first — and surface the admin log tail on failure.
  const run = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(deadline);
      resolve(value);
    };
    const child = execFile(launch.file, launch.args,
      { windowsHide: true }, (err, stdout, stderr) => {
        finish({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: String(stdout || ''), stderr: String(stderr || ''),
          timedOut: false,
        });
      });
    const poll = setInterval(() => {
      try {
        const parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
        if (parsed && typeof parsed.ok === 'boolean') {
          finish({ code: parsed.ok ? 0 : 1, stdout: '', stderr: '', timedOut: false });
        }
      } catch (_) {}
    }, 500);
    poll.unref?.();
    const deadline = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish({ code: 1, stdout: '', stderr: '', timedOut: true });
    }, 180000);
    deadline.unref?.();
  });
  let result = null;
  try { result = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch (_) {}
  if (!run.timedOut && run.code === 0 && result?.ok !== false) {
    return { ok: true, error: null };
  }
  let adminTail = '';
  try {
    adminTail = tailLines(fs.readFileSync(pd.adminLogPath, 'utf8'),
      { maxLines: 6, maxChars: 700 });
  } catch (_) {}
  const stderrTail = tailLines(run.stderr, { maxLines: 5, maxChars: 500 });
  const declined = /cancel|1223|declined/i.test(`${run.stderr} ${result?.error || ''}`);
  return {
    ok: false,
    error: result?.error
      || (run.timedOut
        ? `Watcher ${action} did not finish in 3 minutes and was `
          + 'stopped waiting. Press Refresh status; if the service is '
          + `still stopped, check Show logs. ${adminTail}`.trim()
        : declined
          ? 'Administrator approval was declined — the watcher service '
            + 'was not changed.'
          : stderrTail || adminTail
            || `Elevated watcher ${action} failed (exit ${run.code}). `
              + 'See watcher logs.'),
  };
}

let watcherActionInFlight = false;
async function handleWatcherAction(action) {
  if (process.platform !== 'win32') {
    return {
      ...(await getWatcherStatus()),
      ok: false, action,
      error: 'The watcher service is only available on Windows.',
      };
  }
  if (watcherActionInFlight) {
    return {
      ...(await getWatcherStatus()),
      ok: false, action,
      error: 'Another watcher service action is already running.',
      };
  }
  const config = readConfig();
  if (!config?.sqlitePath || !fs.existsSync(config.sqlitePath)) {
    return {
      ...(await getWatcherStatus()),
      ok: false, action,
      error: 'Complete Karobar setup first — no database is configured.',
      };
  }
  if (!app.isPackaged && action !== 'stop') {
    return {
      ...(await getWatcherStatus()),
      ok: false, action,
      error: 'Watcher service install/start/restart needs the packaged '
        + 'Karobar App (the service launches the installed exe).',
      };
  }
  watcherActionInFlight = true;
  try {
    const plan = planWatcherAction(action, {
      attached: attachedToWatcher,
      ownBackendRunning: Boolean(serverChild),
    });
    if (plan.detachFirst) detachWatcher();
    if (plan.stopOwnBackendFirst) stopBackend();
    const result = await runElevatedWatcherAction(action, config);
    let error = result.error;
    if (result.ok && plan.afterSuccess === 'attach') {
      const probe = await waitForWatcherAttach(config, 60000);
      if (probe.evaluation.attach) {
        attachToWatcher(config);
        reloadTabsToBackend(DEFAULT_WATCHER_PORT);
      } else {
        error = 'The watcher service was started but its backend did '
          + `not answer on port ${DEFAULT_WATCHER_PORT} `
          + `(${probe.evaluation.reason}). Karobar is running its own `
          + 'backend meanwhile — check the watcher logs.';
        const port = await startBackend(config);
        reloadTabsToBackend(port);
        return {
          ...(await getWatcherStatus()), ok: false, action, error,
        };
      }
    } else if (result.ok && plan.afterSuccess === 'spawn-own') {
      const port = await startBackend(config);
      reloadTabsToBackend(port);
    } else if (!result.ok) {
      // Restore a working backend whatever went wrong (incl. UAC
      // declined): re-attach if the service still serves us, else
      // spawn our own. The UI must never sit on a dead port.
      if (plan.reattachOnFailure) {
        const probe = await waitForWatcherAttach(config, 15000);
        if (probe.evaluation.attach) {
          attachToWatcher(config);
          reloadTabsToBackend(DEFAULT_WATCHER_PORT);
        } else {
          const port = await startBackend(config);
          reloadTabsToBackend(port);
        }
      } else if (plan.restoreOwnBackendOnFailure) {
        const port = await startBackend(config);
        reloadTabsToBackend(port);
      }
    }
    return {
      ...(await getWatcherStatus()),
      ok: result.ok, action, error,
    };
  } catch (err) {
    console.error(`[watcher] action ${action} failed:`, err?.message || err);
    // Last-resort: if nothing is serving the UI, spawn our own.
    try {
      if (!serverChild && !attachedToWatcher) {
        const port = await startBackend(config);
        reloadTabsToBackend(port);
      }
    } catch (_) {}
    return {
      ...(await getWatcherStatus()),
      ok: false, action, error: err?.message || String(err),
    };
  } finally {
    watcherActionInFlight = false;
  }
}

function watcherLogs(options = {}) {
  const pd = watcherProgramData();
  const maxLines = Math.min(1000, Math.max(10,
    Number(options?.lines) || 200));
  const candidates = [
    { name: 'watcher.log', filePath: pd.logPath },
    { name: 'watcher-admin.log', filePath: pd.adminLogPath },
    {
      name: `${SERVICE_NAME}.out.log`,
      filePath: path.join(pd.logDir, `${SERVICE_NAME}.out.log`),
    },
    {
      name: `${SERVICE_NAME}.err.log`,
      filePath: path.join(pd.logDir, `${SERVICE_NAME}.err.log`),
    },
  ];
  const files = candidates.map((c) => {
    let text = '';
    try {
      const stat = fs.statSync(c.filePath);
      const fd = fs.openSync(c.filePath, 'r');
      try {
        const length = Math.min(stat.size, 262144);
        const buf = Buffer.alloc(length);
        fs.readSync(fd, buf, 0, length, stat.size - length);
        text = tailLines(buf.toString('utf8'), { maxLines });
      } finally { fs.closeSync(fd); }
    } catch (_) {}
    return { name: c.name, path: c.filePath, text };
  });
  return {
    ok: true,
    logPath: pd.logPath,
    text: files[0].text,
    files,
  };
}

// ---- Chrome-Style Multi-Tab Manager ----

function getActiveTab() {
  return tabs.find((t) => t.id === activeTabId) || null;
}

function layoutActiveTab() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getContentBounds();
  const viewBounds = {
    x: 0,
    y: TAB_BAR_HEIGHT,
    width: Math.max(0, bounds.width),
    height: Math.max(0, bounds.height - TAB_BAR_HEIGHT),
  };
  for (const t of tabs) {
    if (t.id === activeTabId) {
      t.view.setVisible(true);
      t.view.setBounds(viewBounds);
    } else {
      t.view.setVisible(false);
    }
  }
  if (updatePopupView && mainWindow && !mainWindow.isDestroyed()) {
    if (updatePopupVisible) {
      const popupW = 360;
      const popupH = 164;
      updatePopupView.setVisible(true);
      updatePopupView.setBounds({
        x: Math.max(0, bounds.width - popupW - 14),
        y: Math.max(TAB_BAR_HEIGHT, bounds.height - popupH - 14),
        width: popupW,
        height: popupH,
      });
    } else {
      updatePopupView.setVisible(false);
    }
  }
}

function serializeTabState() {
  const active = getActiveTab();
  const navHist = active?.view?.webContents?.navigationHistory;
  return {
    tabs: tabs.map((t) => ({
      id: t.id,
      title: t.title || 'Karobar App',
      url: t.url,
      loading: !!t.loading,
    })),
    activeTabId,
    canGoBack: navHist ? navHist.canGoBack() : false,
    canGoForward: navHist ? navHist.canGoForward() : false,
  };
}

// Perf Batch 2: broadcastTabs fires on every title/loading/navigation
// event, and rebuilding the whole ~210-line application menu each
// time is main-process work on the counter's critical path. The menu
// only depends on the tab set (ids + titles), the active tab, and
// the open-in-new-tab checkbox — rebuild only when that signature
// actually changes. Loading/url-only broadcasts skip the rebuild.
let lastMenuSignature = null;
function menuSignature() {
  return JSON.stringify([
    openSidebarInNewTab,
    activeTabId,
    tabs.map((t) => [t.id, t.title || 'Karobar App']),
  ]);
}
function broadcastTabs() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('tabs:updated', serializeTabState());
  }
  const sig = menuSignature();
  if (sig !== lastMenuSignature) {
    lastMenuSignature = sig;
    buildApplicationMenu();
  }
}

function switchToTab(tabId) {
  const target = tabs.find((t) => t.id === tabId);
  if (!target) return;
  activeTabId = target.id;
  layoutActiveTab();
  broadcastTabs();
  target.view.webContents.focus();
}

function cycleTab(delta) {
  if (tabs.length < 2) return;
  const idx = tabs.findIndex((t) => t.id === activeTabId);
  if (idx === -1) return;
  const nextIdx = (idx + delta + tabs.length) % tabs.length;
  switchToTab(tabs[nextIdx].id);
}

// Unsaved-changes guard: ask the tab's renderer (DirtyFormGuardContext)
// before anything that would abandon a dirty form — tab close
// (Ctrl+W), reload (Ctrl+R), menu navigation, window close/quit.
// The renderer shows Stay / Discard / Save draft & leave and resolves
// true only when leaving is approved. No guard installed (login page,
// print view) or a dead renderer resolves true so the shell never wedges.
async function askTabCanLeave(tab, action) {
  const wc = tab?.view?.webContents;
  if (!wc || wc.isDestroyed()) return true;
  try {
    const ok = await wc.executeJavaScript(
      `window.__karobarDirtyGuard ? window.__karobarDirtyGuard.requestLeave(${JSON.stringify(action)}) : true`
    );
    return ok !== false;
  } catch (_) {
    return true;
  }
}

let forceCloseWindow = false;
async function closeTab(tabId) {
  const target = tabs.find((t) => t.id === tabId);
  if (target && !(await askTabCanLeave(target, 'close-tab'))) return;
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const [removed] = tabs.splice(idx, 1);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.contentView.removeChildView(removed.view);
  }
  try {
    removed.view.webContents.close();
  } catch (_) {}

  if (tabs.length === 0) {
    createTab('/');
    return;
  }
  if (activeTabId === tabId) {
    const fallback = tabs[Math.min(idx, tabs.length - 1)];
    activeTabId = fallback.id;
  }
  layoutActiveTab();
  broadcastTabs();
}

function attachShortcuts(wc) {
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const mod = process.platform === 'darwin' ? input.meta : input.control;
    if (!mod) return;
    const key = String(input.key || '').toLowerCase();

    if (key === 't' && !input.shift) {
      event.preventDefault();
      createTab('/');
    } else if (key === 'w' && !input.shift) {
      event.preventDefault();
      if (activeTabId) closeTab(activeTabId);
    } else if (key === 'tab') {
      event.preventDefault();
      cycleTab(input.shift ? -1 : 1);
    } else if (key === 'r') {
      event.preventDefault();
      const active = getActiveTab();
      if (active) {
        askTabCanLeave(active, 'reload').then((ok) => {
          if (!ok || active.view.webContents.isDestroyed()) return;
          if (input.shift) active.view.webContents.reloadIgnoringCache();
          else active.view.webContents.reload();
        });
      }
    } else if (/^[1-9]$/.test(key)) {
      const idx = Number(key) - 1;
      if (tabs[idx]) {
        event.preventDefault();
        switchToTab(tabs[idx].id);
      }
    }
  });
}

let lastTabCapMessageAt = 0;
function createTab(urlPathOrFull = '/') {
  if (!mainWindow || !activePort) return null;
  // Perf Batch 5 (M11/M15): generous tab cap, plain message, and
  // never close/discard an existing tab to make room — unsaved
  // work is never lost. Throttled so a window.open loop cannot
  // stack dialogs on the counter.
  if (!canOpenTab(tabs.length)) {
    const now = Date.now();
    if (now - lastTabCapMessageAt > 10000) {
      lastTabCapMessageAt = now;
      const msg = tabCapMessage(MAX_TABS);
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        buttons: ['OK'],
        title: msg.title,
        message: msg.message,
        detail: msg.detail,
      }).catch(() => {});
    }
    return null;
  }
  const baseUrl = `http://127.0.0.1:${activePort}`;
  const fullUrl = urlPathOrFull.startsWith('http')
    ? urlPathOrFull
    : `${baseUrl}${urlPathOrFull.startsWith('/') ? '' : '/'}${urlPathOrFull}`;

  const view = new WebContentsView({
    webPreferences: {
      preload: path.join(getRuntimePaths().shellDir, 'tab-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const tab = {
    id: nextTabSeq++,
    title: 'Loading…',
    url: fullUrl,
    loading: true,
    view,
  };
  tabs.push(tab);
  mainWindow.contentView.addChildView(view);
  if (updatePopupView) {
    // Keep the bottom-right update popup above newly created tabs
    mainWindow.contentView.addChildView(updatePopupView);
  }

  const wc = view.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (!url || url === 'about:blank') {
      return { action: 'deny' };
    }
    if (url.startsWith(baseUrl)) {
      if (/[?&](?:silent_print=1|__karobar_offscreen_print=1)/i.test(url) || url.startsWith(`${baseUrl}/print/`)) {
        // Print documents open the in-app print popup preview — never
        // print invisibly only via popup Enter/Print (no native dialog).
        wc.executeJavaScript(
          `window.dispatchEvent(new CustomEvent('karobar:open-print-popup', { detail: { url: ${JSON.stringify(url)} } }))`
        ).catch(() => {});
        return { action: 'deny' };
      }
      createTab(url);
      return { action: 'deny' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  wc.on('page-title-updated', (_e, title) => {
    tab.title = title || 'Karobar App';
    broadcastTabs();
  });
  wc.on('did-start-loading', () => {
    tab.loading = true;
    broadcastTabs();
  });
  wc.on('did-stop-loading', () => {
    tab.loading = false;
    const currentTitle = wc.getTitle();
    if (currentTitle) tab.title = currentTitle;
    tab.url = wc.getURL();
    broadcastTabs();
  });
  wc.on('did-navigate', (_e, url) => {
    tab.url = url;
    broadcastTabs();
  });
  wc.on('did-navigate-in-page', (_e, url) => {
    tab.url = url;
    broadcastTabs();
  });

  wc.on('render-process-gone', (_e, details) => {
    // Renderer crash must not strand the 24/7 desk on a dead tab.
    console.warn('[tab] renderer gone:', details?.reason);
    if (details?.reason !== 'clean-exit' && !wc.isDestroyed()) wc.reload();
  });
  attachShortcuts(wc);
  // Backstop: an unguarded unload path (OS quit, role-quit) where the
  // renderer's beforeunload prevented leaving because a form is dirty.
  // The draft was already autosaved locally by the renderer; offer
  // Stay / Leave natively. Guarded paths set allowUnload in the
  // renderer first, so this never double-prompts.
  wc.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      buttons: ['Stay', 'Leave'],
      defaultId: 0,
      cancelId: 0,
      title: 'Unsaved changes',
      message: 'This tab has unsaved changes.',
      detail: 'A draft was saved locally and can be recovered when you reopen the form.',
    });
    if (choice === 1) event.preventDefault(); // allow the unload
  });

  activeTabId = tab.id;
  layoutActiveTab();
  broadcastTabs();
  wc.loadURL(fullUrl);
  return tab;
}

function navigateToRoute(routePath) {
  if (!activePort) return;
  const baseUrl = `http://127.0.0.1:${activePort}`;
  const targetUrl = `${baseUrl}${routePath}`;
  if (openSidebarInNewTab || !getActiveTab()) {
    createTab(targetUrl);
  } else {
    const active = getActiveTab();
    askTabCanLeave(active, 'navigate').then((ok) => {
      if (ok && !active.view.webContents.isDestroyed()) {
        active.view.webContents.loadURL(targetUrl);
      }
    });
  }
}

// ---- Native Top Menu Bar (File, Edit, View, Modules/Sidebar, Window) ----

function buildApplicationMenu() {
  const navItem = (label, routePath, accelerator) => ({
    label,
    ...(accelerator ? { accelerator } : {}),
    click: () => navigateToRoute(routePath),
  });

  const template = [
    ...(process.platform === 'darwin'
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { label: 'Check for Updates…', click: () => triggerUpdateCheck(true) },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New Tab', accelerator: 'CmdOrCtrl+T', click: () => createTab('/') },
        { label: 'New Barcode POS Tab', accelerator: 'CmdOrCtrl+Shift+P', click: () => createTab('/sale-invoices/pos') },
        { label: 'Close Tab', accelerator: 'CmdOrCtrl+W', click: () => activeTabId && closeTab(activeTabId) },
        { type: 'separator' },
        {
          label: 'Print…',
          accelerator: 'CmdOrCtrl+P',
          click: () => {
            openPrintPopupInActiveTab();
          },
        },
        { type: 'separator' },
        { label: 'Check for Updates…', click: () => triggerUpdateCheck(true) },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Back',
          accelerator: 'Alt+Left',
          click: () => {
            const nav = getActiveTab()?.view?.webContents?.navigationHistory;
            if (nav?.canGoBack()) nav.goBack();
          },
        },
        {
          label: 'Forward',
          accelerator: 'Alt+Right',
          click: () => {
            const nav = getActiveTab()?.view?.webContents?.navigationHistory;
            if (nav?.canGoForward()) nav.goForward();
          },
        },
        {
          label: 'Reload Tab',
          accelerator: 'CmdOrCtrl+R',
          click: () => { const t = getActiveTab(); if (t) askTabCanLeave(t, 'reload').then((ok) => { if (ok && !t.view.webContents.isDestroyed()) t.view.webContents.reload(); }); },
        },
        {
          label: 'Force Reload Tab',
          accelerator: 'CmdOrCtrl+Shift+R',
          click: () => { const t = getActiveTab(); if (t) askTabCanLeave(t, 'reload').then((ok) => { if (ok && !t.view.webContents.isDestroyed()) t.view.webContents.reloadIgnoringCache(); }); },
        },
        {
          label: 'Toggle Developer Tools',
          accelerator: 'CmdOrCtrl+Alt+I',
          click: () => getActiveTab()?.view?.webContents?.toggleDevTools(),
        },
        { type: 'separator' },
        {
          label: 'Actual Size',
          accelerator: 'CmdOrCtrl+0',
          click: () => getActiveTab()?.view?.webContents?.setZoomLevel(0),
        },
        {
          label: 'Zoom In',
          accelerator: 'CmdOrCtrl+Plus',
          click: () => {
            const wc = getActiveTab()?.view?.webContents;
            if (wc) wc.setZoomLevel(wc.getZoomLevel() + 0.5);
          },
        },
        {
          label: 'Zoom Out',
          accelerator: 'CmdOrCtrl+-',
          click: () => {
            const wc = getActiveTab()?.view?.webContents;
            if (wc) wc.setZoomLevel(wc.getZoomLevel() - 0.5);
          },
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Modules',
      submenu: [
        navItem('Dashboard', '/'),
        {
          label: 'Open Module Links in New Tab',
          type: 'checkbox',
          checked: openSidebarInNewTab,
          click: (item) => { openSidebarInNewTab = item.checked; lastMenuSignature = menuSignature(); },
        },
        { type: 'separator' },
        {
          label: 'Catalog & Parties',
          submenu: [
            navItem('Products', '/products'),
            navItem('Batches & Expiry', '/batches'),
            navItem('Catalog & Suppliers', '/catalog-masters'),
            navItem('Customers & Doctors', '/parties'),
            navItem('Barcode Studio', '/barcode-labels'),
            navItem('Trade Schemes', '/trade-schemes'),
            navItem('Bookers & Field Force', '/bookers'),
          ],
        },
        {
          label: 'Sales & Purchasing',
          submenu: [
            navItem('Barcode POS', '/sale-invoices/pos'),
            navItem('Sale Invoices', '/sale-invoices'),
            navItem('Purchase Invoices', '/purchase-invoices'),
            navItem('Purchasing & Demands', '/purchasing'),
            navItem('Sale Returns', '/sale-returns'),
            navItem('Purchase Returns', '/purchase-returns'),
            navItem('Stock Operations', '/stock-operations'),
          ],
        },
        {
          label: 'Finance & HR',
          submenu: [
            navItem('Customer Ledger', '/customer-ledger'),
            navItem('Supplier Ledger', '/supplier-ledger'),
            navItem('Finance & Accounting', '/finance'),
            navItem('Party Credits', '/party-credits'),
            navItem('HR, Payroll & Commissions', '/hr-payroll'),
          ],
        },
        {
          label: 'Reports',
          submenu: [
            navItem('Financial & Tax Reports', '/reports/financial'),
            navItem('Sales, Purchases & Returns', '/reports/sales-purchases'),
            navItem('Inventory & Stock Reports', '/reports/inventory'),
          ],
        },
        {
          label: 'Administration',
          submenu: [
            navItem('Settings', '/settings'),
            navItem('Users & Roles', '/access-control'),
            navItem('Backups & Data', '/data-management'),
          ],
        },
      ],
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { label: 'Next Tab', accelerator: 'Ctrl+Tab', click: () => cycleTab(1) },
        { label: 'Previous Tab', accelerator: 'Ctrl+Shift+Tab', click: () => cycleTab(-1) },
        ...(tabs.length
          ? [
              { type: 'separator' },
              ...tabs.map((t, idx) => ({
                label: `${idx + 1}. ${t.title || 'Karobar App'}`,
                type: 'radio',
                checked: t.id === activeTabId,
                click: () => switchToTab(t.id),
              })),
            ]
          : []),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---- Differential Auto-Updater (electron-updater) ----

function sendUpdateStatus(payload) {
  lastUpdateStatusPayload = payload;
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:status', payload);
  }
  if (updatePopupView && updatePopupReady && !updatePopupView.webContents.isDestroyed()) {
    updatePopupView.webContents.send('updater:status', payload);
  }
}

// Perf Batch 1: the updater popup renderer (~30-50 MB) used to be
// created and awaited on every launch even though it stays invisible
// unless an update exists. Create it lazily on first show; the latest
// status payload is replayed once it has loaded.
function ensureUpdatePopup() {
  if (updatePopupView || updatePopupCreating) return updatePopupCreating;
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const paths = getRuntimePaths();
  updatePopupCreating = (async () => {
    const view = new WebContentsView({
      webPreferences: {
        preload: path.join(paths.updaterPopupDir, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    view.setBackgroundColor('#00000000');
    view.setVisible(false);
    updatePopupView = view;
    mainWindow.contentView.addChildView(view);
    await view.webContents.loadFile(path.join(paths.updaterPopupDir, 'index.html'));
    updatePopupReady = true;
    if (lastUpdateStatusPayload && !view.webContents.isDestroyed()) {
      view.webContents.send('updater:status', lastUpdateStatusPayload);
    }
    layoutActiveTab();
  })().catch((err) => {
    console.warn('[updater] popup create failed:', err?.message || err);
    updatePopupView = null;
    updatePopupReady = false;
  }).finally(() => { updatePopupCreating = null; });
  return updatePopupCreating;
}

function showUpdatePopup(visible) {
  updatePopupVisible = Boolean(visible);
  if (updatePopupVisible) ensureUpdatePopup();
  layoutActiveTab();
}

function startUpdateDownload() {
  if (pendingFullInstaller) {
    const installer = pendingFullInstaller;
    sendUpdateStatus({
      status: 'downloading',
      kind: 'full',
      version: installer.version,
      percent: 0,
      transferred: 0,
      total: installer.size || 0,
    });
    showUpdatePopup(true);
    (async () => {
      if (!installer.sha256) {
        installer.sha256 = await getFullInstallerUpdater().discoverInstallerSha256(
          patchUpdater.BUILD_CHANNEL,
          installer.fileName
        );
      }
      const destDir = path.join(app.getPath('userData'), 'updates');
      return getFullInstallerUpdater().downloadFullInstaller(installer, destDir, (prog) => {
        sendUpdateStatus({
          status: 'downloading',
          kind: 'full',
          version: installer.version,
          percent: prog.percent || 0,
          transferred: prog.transferred || 0,
          total: prog.total || installer.size || 0,
        });
      });
    })()
      .then((res) => {
        downloadedFullInstallerPath = res.filePath;
        sendUpdateStatus({ status: 'downloaded', kind: 'full', version: installer.version });
        showUpdatePopup(true);
      })
      .catch((err) => {
        const raw = String(err?.message || err || 'Installer download failed');
        sendUpdateStatus({
          status: 'error',
          kind: 'full',
          version: installer.version,
          message: raw.split('\n')[0].slice(0, 220),
        });
        showUpdatePopup(true);
      });
    return;
  }

  if (pendingPatchManifest) {
    const manifest = pendingPatchManifest;
    sendUpdateStatus({
      status: 'downloading',
      version: manifest.version,
      percent: 0,
      transferred: 0,
      total: manifest.size || 0,
    });
    showUpdatePopup(true);
    patchUpdater
      .downloadAndApplyPatch(manifest, app.getPath('userData'), (prog) => {
        sendUpdateStatus({
          status: 'downloading',
          version: manifest.version,
          percent: prog.percent || 0,
          transferred: prog.transferred || 0,
          total: prog.total || manifest.size || 0,
        });
      })
      .then(() => {
        patchReadyToRelaunch = true;
        sendUpdateStatus({ status: 'downloaded', version: manifest.version });
        showUpdatePopup(true);
      })
      .catch((err) => {
        const raw = String(err?.message || err || 'Patch download failed');
        sendUpdateStatus({ status: 'error', message: raw.split('\n')[0].slice(0, 220) });
        showUpdatePopup(true);
      });
    return;
  }

  if (patchUpdater.BUILD_CHANNEL && patchUpdater.BUILD_CHANNEL.fullAutoUpdate === false) {
    // Retry after a failed check on the City channel: check again
    // in-app; never fall through to the public electron-updater.
    triggerUpdateCheck(true);
    return;
  }

  sendUpdateStatus({
    status: 'downloading',
    version: lastUpdateInfo?.version || '',
    percent: 0,
    transferred: 0,
    total: 0,
  });
  showUpdatePopup(true);
  getAutoUpdater().downloadUpdate().catch((err) => {
    const raw = String(err?.message || err || 'Download failed');
    sendUpdateStatus({ status: 'error', message: raw.split('\n')[0].slice(0, 220) });
    showUpdatePopup(true);
  });
}

function setupAutoUpdater() {
  getAutoUpdater().logger = console;
  getAutoUpdater().autoDownload = false;
  getAutoUpdater().autoInstallOnAppQuit = true;

  getAutoUpdater().on('update-available', (info) => {
    lastUpdateInfo = info;
    manualUpdateCheck = false;
    sendUpdateStatus({ status: 'available', version: info.version });
    showUpdatePopup(true);
  });

  getAutoUpdater().on('update-not-available', () => {
    sendUpdateStatus({ status: 'idle' });
    showUpdatePopup(false);
    if (manualUpdateCheck && mainWindow) {
      manualUpdateCheck = false;
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Up to Date',
        message: `Karobar App v${app.getVersion()} is up to date.`,
      });
    }
  });

  getAutoUpdater().on('download-progress', (progress) => {
    sendUpdateStatus({
      status: 'downloading',
      version: lastUpdateInfo?.version || '',
      percent: progress.percent || 0,
      transferred: progress.transferred || 0,
      total: progress.total || 0,
    });
    showUpdatePopup(true);
  });

  getAutoUpdater().on('update-downloaded', (info) => {
    lastUpdateInfo = info;
    sendUpdateStatus({ status: 'downloaded', version: info.version });
    showUpdatePopup(true);
  });

  getAutoUpdater().on('error', (err) => {
    const raw = String(err?.message || err || '');
    console.warn('[updater]', raw);
    const isMissingYml = /404|Cannot find latest/i.test(raw);
    const shortMsg = isMissingYml
      ? 'No compatible Electron update metadata (latest.yml) was found on the latest GitHub release.'
      : raw.split('\n')[0].slice(0, 220) || 'Could not reach GitHub Releases.';
    sendUpdateStatus({ status: 'error', message: shortMsg });
    if (manualUpdateCheck && mainWindow) {
      manualUpdateCheck = false;
      showUpdatePopup(true);
    }
  });
}

async function triggerUpdateCheck(manual = false) {
  if (!app.isPackaged) {
    if (manual && mainWindow) {
      dialog.showMessageBox(mainWindow, {
        type: 'info',
        title: 'Development Mode',
        message: 'Auto-updates only run in packaged production builds.',
      });
    }
    return;
  }
  manualUpdateCheck = manual;
  const paths = getRuntimePaths();

  try {
    const patchRes = await patchUpdater.checkForPatchUpdate(paths.effectiveVersion, app.getVersion());
    if (patchRes.updateAvailable && !patchRes.requiresFullShell) {
      pendingPatchManifest = patchRes.manifest;
      lastUpdateInfo = { version: patchRes.manifest.version };
      manualUpdateCheck = false;
      sendUpdateStatus({
        status: 'available',
        version: patchRes.manifest.version,
        size: patchRes.manifest.size,
      });
      showUpdatePopup(true);
      return;
    }
    if (patchRes.updateAvailable && patchRes.requiresFullShell) {
      // Full installer required: download it inside the app (progress,
      // resume, verify, launch, close) — never send the user to GitHub.
      const installer = getFullInstallerUpdater().resolveFullInstaller(
        patchRes.manifest,
        patchUpdater.BUILD_CHANNEL
      );
      if (installer) {
        pendingPatchManifest = null;
        pendingFullInstaller = installer;
        lastUpdateInfo = { version: installer.version };
        manualUpdateCheck = false;
        sendUpdateStatus({
          status: 'available',
          kind: 'full',
          version: installer.version,
          size: installer.size || 0,
        });
        showUpdatePopup(true);
        return;
      }
    }
    if (!patchRes.updateAvailable) {
      pendingPatchManifest = null;
      pendingFullInstaller = null;
      sendUpdateStatus({ status: 'idle' });
      showUpdatePopup(false);
      if (manual && mainWindow) {
        manualUpdateCheck = false;
        dialog.showMessageBox(mainWindow, {
          type: 'info',
          title: 'Up to Date',
          message: `Karobar App v${paths.effectiveVersion} is up to date.`,
        });
      }
      return;
    }
  } catch (err) {
    console.warn('[patch-updater] falling back to full autoUpdater:', err?.message || err);
  }

  // Channel isolation: builds with electron/build-channel.json
  // fullAutoUpdate=false (city-pharmacy) must never fall through to
  // electron-updater, which resolves the public electron-latest release
  // and would replace this install with the public nodejs build. Patch
  // updates above already use this channel's own manifest; a full-shell
  // update is downloaded in-app by fullInstallerUpdater above.
  if (patchUpdater.BUILD_CHANNEL && patchUpdater.BUILD_CHANNEL.fullAutoUpdate === false) {
    // City channel: never electron-updater (public build) and never a
    // manual GitHub download. Reaching here means the patch check
    // itself failed, so say that plainly and offer Retry in-app.
    pendingPatchManifest = null;
    pendingFullInstaller = null;
    if (manual) {
      manualUpdateCheck = false;
      sendUpdateStatus({
        status: 'error',
        message: 'Could not check for updates. Check the internet connection and tap Retry.',
      });
      showUpdatePopup(true);
    } else {
      sendUpdateStatus({ status: 'idle' });
      showUpdatePopup(false);
    }
    return;
  }

  pendingPatchManifest = null;
  getAutoUpdater().checkForUpdates().catch((err) => {
    if (manual) {
      manualUpdateCheck = false;
      const raw = String(err?.message || err || 'Could not check for updates.');
      sendUpdateStatus({ status: 'error', message: raw.split('\n')[0].slice(0, 220) });
      showUpdatePopup(true);
    }
  });
}

// ---- Windows ----

function createSetupWindow() {
  setupWindow = new BrowserWindow({
    width: 980,
    height: 700,
    minWidth: 900,
    minHeight: 640,
    resizable: false,
    center: true,
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
    backgroundColor: '#090d16',
    icon: ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  setupWindow.loadFile(path.join(__dirname, 'installer', 'index.html'));
  setupWindow.on('closed', () => {
    setupWindow = null;
  });
}

async function openMainWindow(config) {
  await ensureBackend(config);
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1024,
    minHeight: 680,
    center: true,
    backgroundColor: '#0f172a',
    icon: ICON_PATH,
    title: 'Karobar App',
    webPreferences: {
      preload: path.join(__dirname, 'shell', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.on('resize', layoutActiveTab);
  mainWindow.on('close', (event) => {
    if (forceCloseWindow || tabs.length === 0) return;
    event.preventDefault();
    (async () => {
      for (const tab of [...tabs]) {
        switchToTab(tab.id);
        if (!(await askTabCanLeave(tab, 'close-window'))) return; // Stay
      }
      forceCloseWindow = true;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
    })();
  });
  mainWindow.on('closed', () => {
    _printWindowPool?.destroyAll(); // parked print window must not block quit
    tabs = [];
    activeTabId = null;
    updatePopupView = null;
    updatePopupVisible = false;
    updatePopupReady = false;
    updatePopupCreating = null;
    mainWindow = null;
  });

  const paths = getRuntimePaths();
  attachShortcuts(mainWindow.webContents);
  await mainWindow.loadFile(path.join(paths.shellDir, 'index.html'));

  // Updater popup renderer is created lazily by ensureUpdatePopup()
  // only when an update actually needs showing (perf Batch 1).

  buildApplicationMenu();
  lastMenuSignature = menuSignature();
  createTab('/');
  startKeepAlivePoll();

  // Perf Batch 2: automatic update check waits for idle (60s) instead
  // of competing with first login/dashboard work at +8s. Manual
  // Check for Updates is unaffected.
  setTimeout(() => triggerUpdateCheck(false), 60000);
}

// ---- Dialog Printing ----
// Malik's rule (2026-12-16, supersedes 2026-12-13): NO native print
// dialog at all. Renderer popup is entry; Enter/Print calls
// tab:dialogPrint, loads offscreen, prints silent:true directly to
// Settings/counter/default printer. Returns a structured result
// {status:'printed'|'cancelled'|'error', error?} so the renderer can
// close on printed, return to the preview on cancel, and show an
// error banner (preview retained) on failure.

// Per-terminal printer selection (Phase 1D): a counter terminal routes
// dialog prints to the printer chosen on THAT counter (shell-local
// userData JSON, see terminal/printerChoice.cjs). Server PC / standalone
// is unchanged: no deviceName is injected, so the system default printer
// plus the Settings printer type/template apply exactly as before. If
// the chosen printer is missing at print time we fall back plainly to
// the system default and log why — never a different named printer,
// never a failed bill over an unplugged printer.
function printerChoiceStore() {
  return printerChoice().createPrinterChoiceStore({
    filePath: path.join(app.getPath('userData'), 'karobar-terminal-printer.json'),
  });
}

function isCounterTerminalSender(wc) {
  return Boolean(
    wc && counterTerminalWindow && !counterTerminalWindow.isDestroyed() &&
    counterTerminalWindow.webContents === wc
  );
}

// Enumerate printers visible to a webContents. Returns a sanitized list,
// or null when enumeration failed (routing treats that as unverified,
// not as "printer missing").
async function listPrintersFor(wc) {
  try {
    if (!wc || wc.isDestroyed() || typeof wc.getPrintersAsync !== 'function') return null;
    return printerChoice().sanitizePrinterList(await wc.getPrintersAsync());
  } catch (err) {
    console.warn('[print] printer enumeration failed:', err?.message || err);
    return null;
  }
}

async function resolvePrintRouting(wc, fromCounterTerminal) {
  if (!fromCounterTerminal) {
    const preferred = getPrinterSettingsFromDb().print_printer_device;
    if (preferred) {
      const printers = await listPrintersFor(wc);
      const routing = printerChoice().resolvePrinterRouting({
        isCounterTerminal: true, choice: { deviceName: preferred }, printers,
      });
      if (routing.deviceName) {
        console.log('[print] preferred printer:', routing.deviceName);
        return routing;
      }
      console.warn('[print] preferred printer unavailable, using system default:', preferred);
    }
    return printerChoice().resolvePrinterRouting({ isCounterTerminal: false });
  }
  const choice = printerChoiceStore().read();
  const printers = choice ? await listPrintersFor(wc) : [];
  const routing = printerChoice().resolvePrinterRouting({ isCounterTerminal: true, choice, printers });
  if (routing.fallback || routing.unverified) {
    console.warn('[print]', routing.message);
  } else if (routing.deviceName) {
    console.log('[print] counter printer:', routing.deviceName);
  }
  return routing;
}

// Perf Batch 4 (Q13): settings row cached by DB path + file fingerprint
// (main + WAL size/mtimeNs). The server writes settings to this DB, so
// any change moves the fingerprint and the next print re-reads — the
// 2-3 sync SQLite opens per print become one open per actual change.
let _printerSettingsCache = null;
function printerSettingsCache() {
  if (!_printerSettingsCache) {
    _printerSettingsCache = printPool().createPrinterSettingsCache({
      fingerprint: (sqlitePath) => printPool().sqliteFileFingerprint(fs, sqlitePath),
      load: (sqlitePath) => readPrinterSettingsFromDb(sqlitePath),
    });
  }
  return _printerSettingsCache;
}

function getPrinterSettingsFromDb() {
  const sqlitePath = setupState.sqlitePath || readConfig()?.sqlitePath || null;
  return printerSettingsCache().get(sqlitePath);
}

function readPrinterSettingsFromDb(sqlitePath) {
  const defaults = {
    printer_type: 'a4',
    thermal_template: 'standard',
    a4_template: 'standard',
    print_paper_width_mm: 0,
    print_paper_size_mm: 0,
    print_printer_device: '',
    print_margin_top_mm: 0,
    print_margin_right_mm: 0,
    print_margin_bottom_mm: 6,
    print_margin_left_mm: 0,
  };
  try {
    if (!sqlitePath || !fs.existsSync(sqlitePath)) return defaults;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const row = db.prepare('SELECT * FROM settings WHERE id = 1 LIMIT 1').get();
      if (!row) return defaults;
      return {
        printer_type: String(row.printer_type || 'a4').toLowerCase() === 'thermal' ? 'thermal' : 'a4',
        thermal_template: String(row.thermal_template || 'standard').toLowerCase(),
        a4_template: String(row.a4_template || 'standard').toLowerCase(),
        print_paper_width_mm: Number(row.print_paper_width_mm) || 0,
        print_paper_size_mm: Number(row.print_paper_size_mm) || 0,
        print_printer_device: String(row.print_printer_device || ''),
        print_margin_top_mm: Number(row.print_margin_top_mm) || 0,
        print_margin_right_mm: Number(row.print_margin_right_mm) || 0,
        print_margin_bottom_mm: row.print_margin_bottom_mm !== undefined && row.print_margin_bottom_mm !== null ? Number(row.print_margin_bottom_mm) : 6,
        print_margin_left_mm: Number(row.print_margin_left_mm) || 0,
      };
    } finally {
      db.close();
    }
  } catch (_) {
    return defaults;
  }
}

async function readDocumentPrintConfig(wc) {
  try {
    return await wc.executeJavaScript(`(function(){
      var m = document.querySelector('meta[name="karobar-print-config"]');
      var t = document.querySelector('meta[name="karobar-template"]');
      var cfg = null;
      if (m) {
        try { cfg = JSON.parse(m.getAttribute('content') || ''); } catch(_) {}
      }
      var h = Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement ? document.documentElement.scrollHeight : 0);
      var overflowPx = Number(document.documentElement && document.documentElement.dataset
        ? document.documentElement.dataset.karobarOverflowPx : 0) || 0;
      return { cfg: cfg, template: t ? t.getAttribute('content') : null,
        scrollHeightPx: h, overflowPx: overflowPx, title: document.title || '' };
    })()`);
  } catch (_) {
    return { cfg: null, template: null, scrollHeightPx: 0, overflowPx: 0, title: '' };
  }
}

// ONE page authority (print geometry schema v2): Electron pageSize =
// PHYSICAL paper from the document's resolved geometry meta;
// preferCSSPageSize is OFF (CSS @page merely agrees, margin 0);
// margins are marginType none (content offset/margins are in the
// layout, never double-applied); scaleFactor pinned 1. The shell does
// NOT re-derive width from settings — that duplicate derivation was
// the custom-width trap. Settings are only a fallback for documents
// with no geometry meta (legacy/app pages).
async function resolvePrintOptions(wc) {
  const settings = getPrinterSettingsFromDb();
  const urlStr = wc.getURL();
  let type = settings.printer_type;
  try {
    if (urlStr && /^https?:\/\//i.test(urlStr)) {
      const u = new URL(urlStr);
      const qType = (u.searchParams.get('type') || u.searchParams.get('paper') || '').toLowerCase();
      if (qType === 'thermal' || qType === 'a4') type = qType;
    }
  } catch (_) {}

  const doc = await readDocumentPrintConfig(wc);
  const cfg = doc.cfg;
  if (cfg && typeof cfg.isThermal === 'boolean') {
    type = cfg.isThermal ? 'thermal' : 'a4';
  }
  const mmToMicrons = (mm) => Math.max(0, Math.round((Number(mm) || 0) * 1000));

  let opts;
  if (type === 'thermal') {
    const eff = (cfg && cfg.effective) || {};
    const paperWidthMm = Number(eff.paperWidthMm) >= 36
      ? Number(eff.paperWidthMm)
      : (settings.print_paper_size_mm >= 36 && settings.print_paper_size_mm <= 130
        ? settings.print_paper_size_mm
        : ['minimal', 'compact'].includes(settings.thermal_template) ? 58 : 80);
    const contentMicrons = doc.scrollHeightPx > 0 ? Math.round(doc.scrollHeightPx * 264.583) : 160000;
    // Fixed paper height from builder dimensions wins; else roll height
    // follows content.
    const totalHeightMicrons = Number(eff.paperHeightMm) > 0
      ? mmToMicrons(Number(eff.paperHeightMm))
      : Math.max(60000, contentMicrons + 12000);
    opts = {
      silent: true,
      printBackground: true,
      preferCSSPageSize: false,
      margins: { marginType: 'none' },
      scaleFactor: 100,
      pageSize: { width: mmToMicrons(paperWidthMm), height: totalHeightMicrons },
    };
  } else {
    opts = {
      silent: true,
      printBackground: true,
      preferCSSPageSize: false,
      margins: { marginType: 'none' },
      scaleFactor: 100,
      pageSize: 'A4',
    };
  }
  // Per-job diagnostic: requested vs effective geometry, template,
  // overflow flag. No silent clipping, no guessing after the fact.
  console.log('[print] job', JSON.stringify({
    title: doc.title, template: doc.template || (cfg && cfg.template) || null,
    paper: type, schemaVersion: (cfg && cfg.schemaVersion) || null,
    requested: (cfg && cfg.requested) || null,
    effective: (cfg && cfg.effective) || null,
    warnings: (cfg && cfg.warnings) || [],
    overflowPx: doc.overflowPx,
    pageSize: opts.pageSize, preferCSSPageSize: false, scaleFactor: 100,
  }));
  if (doc.overflowPx > 1) {
    console.warn(`[print] OVERFLOW ${doc.overflowPx}px beyond page width — content may clip; check Calibration Studio width/offset`);
  }
  return opts;
}

// Chromium reports a user-cancelled dialog as a failure whose reason
// mentions cancelling ('Print job canceled', 'cancelled', ...). That
// is a cancel, not an error: the popup returns to its preview.
function isPrintCancellation(failureReason) {
  return /cancel/i.test(String(failureReason || ''));
}

async function dialogPrintWebContents(wc, { fromCounterTerminal } = {}) {
  if (!wc || wc.isDestroyed()) {
    return { status: 'error', error: 'Print window was unavailable.' };
  }
  const opts = await resolvePrintOptions(wc);
  const routing = await resolvePrintRouting(
    wc,
    fromCounterTerminal !== undefined ? fromCounterTerminal : isCounterTerminalSender(wc)
  );
  if (routing.deviceName) opts.deviceName = routing.deviceName;
  const printers = await listPrintersFor(wc);
  if (Array.isArray(printers) && printers.length === 0) {
    return { status: 'error', error: 'No printer found on this computer. Connect/set a default printer, then press Print again.' };
  }
  // Main enforces direct printing regardless of renderer payload.
  opts.silent = true;
  return new Promise((resolve) => {
    try {
      wc.print(opts, (success, failureReason) => {
        if (success) {
          resolve({ status: 'printed' });
        } else if (isPrintCancellation(failureReason)) {
          console.log('[print] direct print cancelled:', failureReason);
          resolve({ status: 'cancelled', error: String(failureReason) });
        } else {
          console.warn('[print] direct print failed:', failureReason);
          resolve({
            status: 'error',
            error: failureReason ? String(failureReason) : 'Printing failed.',
          });
        }
      });
    } catch (err) {
      resolve({ status: 'error', error: err?.message || String(err) });
    }
  });
}

// Ctrl+P / Cmd+P (menu accelerator): ask the renderer to open the print
// popup for the document on screen (window.__karobarPrintUrl context,
// POS last sale). The main process never prints directly.
function openPrintPopupInActiveTab() {
  const active = getActiveTab();
  if (!active) return false;
  active.view.webContents
    .executeJavaScript("window.dispatchEvent(new CustomEvent('karobar:print-shortcut'))")
    .catch(() => {});
  return true;
}

// Perf Batch 4 (Q13): pooled hidden print window — one parked window
// per session partition (standalone vs counter-terminal; partition is
// immutable per window), reused across bills instead of created and
// destroyed per print. Concurrent prints overflow to a fresh window
// exactly as before. Parked windows are destroyed when the main /
// counter window closes and on before-quit, so a parked window can
// never block window-all-closed / app exit.
let _printWindowPool = null;
function printWindowPool() {
  if (!_printWindowPool) {
    _printWindowPool = printPool().createPrintWindowPool({
  maxIdle: 1,
  createWindow: (partitionKey, widthHint) => new BrowserWindow({
    show: false,
    width: widthHint,
    height: 1100,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // Hidden windows throttle rAF/timers by default; the print-ready
      // signal (fonts/images/double-rAF) needs them live.
      backgroundThrottling: false,
      // Counter terminal: print in the terminal session partition so the
      // pinned-certificate check and the main-process terminal credential
      // header apply to the signed print URL exactly as in the counter
      // window. Standalone keeps the default session, unchanged.
      ...(partitionKey === 'terminal' ? { partition: 'persist:karobar-terminal', sandbox: true } : {}),
    },
  }),
    });
  }
  return _printWindowPool;
}

async function dialogPrintTarget(loadTarget, widthHint = 900, { fromCounterTerminal = false } = {}) {
  const partitionKey = fromCounterTerminal ? 'terminal' : 'standalone';
  const win = await printWindowPool().acquire(partitionKey, widthHint);
  try {
    await loadTarget(win);
    // Ready signal (fonts/images/layout) instead of the old fixed
    // 300 ms sleep; capped inside waitForPrintReady so a hung asset
    // prints anyway rather than wedging the counter.
    await printPool().waitForPrintReady(win.webContents);
    return await dialogPrintWebContents(win.webContents, { fromCounterTerminal });
  } catch (err) {
    // Load failure (bad URL, server down, ...) is an error, never a
    // silent cancel: the renderer banners it and keeps the preview.
    console.warn('[print] offscreen direct print error:', err?.message || err);
    return { status: 'error', error: err?.message || String(err) };
  } finally {
    printWindowPool().release(partitionKey, win);
  }
}

function dialogPrintUrl(url, { fromCounterTerminal = false } = {}) {
  const settings = getPrinterSettingsFromDb();
  let targetUrl = String(url);
  let urlType = null;
  try {
    const u = new URL(targetUrl);
    const qType = (u.searchParams.get('type') || '').toLowerCase();
    if (qType === 'thermal' || qType === 'a4') urlType = qType;
    // Phase 0.4: a signed print URL binds type/template in its signature —
    // injecting params would invalidate it. Only unsigned URLs (legacy
    // callers) get the printer defaults injected. A counter terminal has
    // no local DB, so its "settings" here are bare defaults — never inject
    // those; the server's own Settings decide type/template instead.
    if (!fromCounterTerminal && !u.searchParams.has('sig') && !u.searchParams.has('type')) {
      u.searchParams.set('type', settings.printer_type);
    }
    if (!fromCounterTerminal && !u.searchParams.has('sig') && !u.searchParams.has('template')) {
      u.searchParams.set(
        'template',
        settings.printer_type === 'thermal' ? settings.thermal_template : settings.a4_template
      );
    }
    targetUrl = u.toString();
  } catch (_) {}
  // Signed URLs carry the shop's type; prefer it for the offscreen width
  // (on a counter there is no local Settings DB to consult).
  const widthHint = (urlType || settings.printer_type) === 'thermal' ? 380 : 900;
  return dialogPrintTarget((win) => win.loadURL(targetUrl), widthHint, { fromCounterTerminal });
}

function dialogPrintHtml(html, { fromCounterTerminal = false } = {}) {
  const settings = getPrinterSettingsFromDb();
  const widthHint = settings.printer_type === 'thermal' ? 380 : 900;
  const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(String(html || ''))}`;
  return dialogPrintTarget((win) => win.loadURL(dataUrl), widthHint, { fromCounterTerminal });
}

// ---- Tab & Updater IPC ----

// The one print IPC: { url } or { html } -> direct print (silent:true, no native dialog)
// in an offscreen window with geometry-v2 pageSize + preferred device.
// Only url/html are read from the payload — a renderer-supplied
// silent/deviceName/anything else is stripped here and ignored.
ipcMain.handle('tab:dialogPrint', (event, payload) => {
  const fromCounterTerminal = isCounterTerminalSender(event.sender);
  const safePayload = {
    url: payload && typeof payload.url === 'string' ? payload.url : '',
    html: payload && typeof payload.html === 'string' ? payload.html : '',
  };
  if (safePayload.html) {
    return dialogPrintHtml(safePayload.html, { fromCounterTerminal });
  }
  if (safePayload.url) {
    return dialogPrintUrl(safePayload.url, { fromCounterTerminal });
  }
  return { status: 'error', error: 'No print document was provided.' };
});

// Watcher service control (Settings -> Customer App). Counter
// terminals never control the shop PC service.
function watcherSenderAllowed(event) {
  return !watcherServiceMode && !isCounterTerminalSender(event.sender);
}
ipcMain.handle('watcher:getStatus', async (event) => {
  if (!watcherSenderAllowed(event)) {
    return { ok: false, supported: false, error: 'Not available here.' };
  }
  return getWatcherStatus();
});
for (const action of ['install', 'start', 'stop', 'restart']) {
  ipcMain.handle(`watcher:${action}`, async (event) => {
    if (!watcherSenderAllowed(event)) {
      return { ok: false, action, error: 'Not available here.' };
    }
    return handleWatcherAction(action);
  });
}
ipcMain.handle('watcher:logs', (event, options) => {
  if (!watcherSenderAllowed(event)) {
    return { ok: false, text: '', files: [], error: 'Not available here.' };
  }
  return watcherLogs(options || {});
});

ipcMain.handle('tabs:getState', () => serializeTabState());
ipcMain.handle('tabs:new', (_e, urlPath) => {
  const t = createTab(urlPath || '/');
  return t ? t.id : null;
});
ipcMain.handle('tabs:switch', (_e, tabId) => switchToTab(tabId));
ipcMain.handle('tabs:close', (_e, tabId) => closeTab(tabId));
ipcMain.handle('tabs:nav', (_e, action) => {
  const active = getActiveTab();
  if (!active) return;
  const wc = active.view.webContents;
  const nav = wc.navigationHistory;
  // Back/forward are guarded in-renderer by the dirty-form sentinel
  // history entry; reload/home abandon the page, so ask first.
  if (action === 'back' && nav?.canGoBack()) nav.goBack();
  else if (action === 'forward' && nav?.canGoForward()) nav.goForward();
  else if (action === 'reload') askTabCanLeave(active, 'reload').then((ok) => { if (ok && !wc.isDestroyed()) wc.reload(); });
  else if (action === 'home' && activePort) askTabCanLeave(active, 'navigate').then((ok) => { if (ok && !wc.isDestroyed()) wc.loadURL(`http://127.0.0.1:${activePort}/`); });
});

// Settings → Help manual update check (tab preload bridge). Same
// path as the app-menu "Check for Updates…" item.
ipcMain.handle('updater:check', () => triggerUpdateCheck(true));

ipcMain.handle('updater:action', (_e, action) => {
  if (action === 'download') {
    startUpdateDownload();
  } else if (action === 'install') {
    if (downloadedFullInstallerPath) {
      const installerPath = downloadedFullInstallerPath;
      getFullInstallerUpdater()
        .launchInstaller(installerPath)
        .then(() => {
          // Installer is running; close Karobar so it can replace the
          // app files. The watcher service (if installed) is stopped
          // and restarted by the installer itself.
          stopBackend();
          setTimeout(() => app.exit(0), 400).unref?.();
        })
        .catch((err) => {
          sendUpdateStatus({
            status: 'error',
            kind: 'full',
            version: pendingFullInstaller?.version || '',
            message: `Could not start the installer: ${String(err?.message || err).slice(0, 160)} Tap Retry.`,
          });
          showUpdatePopup(true);
        });
      return;
    }
    stopBackend();
    if (patchReadyToRelaunch) {
      app.relaunch();
      app.exit(0);
    } else {
      // Force-run after install: an update must never leave the
      // 24/7 shop PC without Karobar running.
      getAutoUpdater().quitAndInstall(false, true);
    }
  } else if (action === 'dismiss') {
    showUpdatePopup(false);
  }
});

// ---- Setup Wizard IPC Handlers ----

ipcMain.handle('setup:windowControl', (_e, action) => {
  if (!setupWindow) return;
  if (action === 'minimize') setupWindow.minimize();
  else if (action === 'close') setupWindow.close();
});

ipcMain.handle('setup:getInitInfo', async () => {
  return {
    appName: 'Karobar App',
    version: app.getVersion(),
    platform: process.platform,
    defaultInstallDir: getDefaultInstallDir(),
    machineId: getMachineId(),
  };
});

ipcMain.handle('setup:chooseDirectory', async () => {
  const win = setupWindow || mainWindow;
  const res = await dialog.showOpenDialog(win, {
    title: 'Select Karobar App Install & Data Directory',
    defaultPath: getDefaultInstallDir(),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  return { canceled: false, path: res.filePaths[0] };
});

ipcMain.handle('setup:initDatabase', async (_e, installDir) => {
  const dir = path.resolve(String(installDir || getDefaultInstallDir()));
  const sqlitePath = path.join(dir, 'karobar.sqlite');
  const storageDir = path.join(dir, 'storage');
  const uploadDir = path.join(storageDir, 'uploads');
  const backupsDir = path.join(dir, 'backups');

  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(uploadDir, { recursive: true });
  fs.mkdirSync(backupsDir, { recursive: true });

  await runServerScript(MIGRATE_ENTRY, { SQLITE_PATH: sqlitePath });
  await runServerScript(SEED_ENTRY, { SQLITE_PATH: sqlitePath });

  setupState.installDir = dir;
  setupState.sqlitePath = sqlitePath;
  setupState.storageDir = storageDir;

  return { ok: true, installDir: dir, sqlitePath, storageDir };
});

ipcMain.handle('setup:verifyLicense', async (_e, licenseKey) => {
  const machineId = getMachineId();
  const res = licenseVerifier().verifySignedKey(licenseKey, machineId);
  if (!res.ok) {
    return { ok: false, reason: res.reason || 'Invalid license key', machineId };
  }
  const tier = licenseVerifier().resolveTier(res.payload);
  return {
    ok: true,
    tier,
    tierLabel: licenseVerifier().TIERS[tier]?.label || tier,
    bindingType: res.binding_type,
    expiresAt: licenseVerifier().payloadExpiryISO(res.payload),
    customer: res.payload.customer || null,
    machineId,
  };
});

ipcMain.handle('setup:activateLicense', async (_e, installDir, licenseKey) => {
  const sqlitePath = setupState.sqlitePath || path.join(path.resolve(installDir), 'karobar.sqlite');
  return setupService().saveLicenseToSqlite(sqlitePath, licenseKey);
});

ipcMain.handle('setup:pickLicenseFile', async () => {
  const win = setupWindow || mainWindow;
  const res = await dialog.showOpenDialog(win, {
    title: 'Select License Key File',
    filters: [{ name: 'License Files', extensions: ['lic', 'txt', 'key'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  const content = fs.readFileSync(res.filePaths[0], 'utf8').trim();
  return { canceled: false, content, filePath: res.filePaths[0] };
});

ipcMain.handle('setup:createAdmin', async (_e, installDir, adminData) => {
  const dir = path.resolve(installDir || setupState.installDir || getDefaultInstallDir());
  const sqlitePath = setupState.sqlitePath || path.join(dir, 'karobar.sqlite');
  const storageDir = setupState.storageDir || path.join(dir, 'storage');

  const user = await setupService().createAdminUserInSqlite(sqlitePath, adminData);
  setupState.installDir = dir;
  setupState.sqlitePath = sqlitePath;
  setupState.storageDir = storageDir;
  setupState.adminEmail = user.email;
  setupState.adminPassword = adminData.password;

  const port = await startBackend({ sqlitePath, storageDir });

  const loginRes = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: user.email, password: adminData.password }),
  });
  const loginJson = await loginRes.json();
  if (!loginRes.ok || !loginJson.token) {
    throw new Error(loginJson.message || 'Failed to authenticate new admin user.');
  }
  setupState.bearerToken = loginJson.token;
  return { ok: true, user };
});

ipcMain.handle('setup:pickDumpFile', async () => {
  const win = setupWindow || mainWindow;
  const res = await dialog.showOpenDialog(win, {
    title: 'Select SQLite Database or MySQL/SQLite SQL Dump',
    filters: [
      { name: 'Database & SQL Dumps', extensions: ['sqlite', 'db', 'sqlite3', 'sql', 'gz'] },
      { name: 'All Files', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  const filePath = res.filePaths[0];
  const stat = fs.statSync(filePath);
  return {
    canceled: false,
    filePath,
    fileName: path.basename(filePath),
    sizeBytes: stat.size,
  };
});

ipcMain.handle('setup:inspectAndImportDump', async (_e, filePath) => {
  if (!activePort || !setupState.bearerToken) {
    throw new Error('Backend server is not ready yet. Please create the admin user first.');
  }
  const baseUrl = `http://127.0.0.1:${activePort}`;
  const authHeaders = { Authorization: `Bearer ${setupState.bearerToken}` };

  const unlockRes = await fetch(`${baseUrl}/api/settings/sqlite-import/unlock`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: setupState.adminPassword }),
  });
  const unlockJson = await unlockRes.json();
  if (!unlockRes.ok || !unlockJson.unlock_token) {
    throw new Error(unlockJson.message || 'Failed to unlock database importer.');
  }

  const fileBuf = fs.readFileSync(filePath);
  const form = new FormData();
  form.append('file', new Blob([fileBuf]), path.basename(filePath));

  const uploadRes = await fetch(`${baseUrl}/api/settings/sqlite-import/upload`, {
    method: 'POST',
    headers: {
      ...authHeaders,
      'X-Software-Admin-Token': unlockJson.unlock_token,
    },
    body: form,
  });
  const uploadJson = await uploadRes.json();
  if (!uploadRes.ok) {
    throw new Error(uploadJson.message || 'Failed to parse dump file.');
  }

  const token = uploadJson.token;
  const EXCLUDED = new Set([
    'users', 'licenses', 'roles', 'permissions', 'model_has_roles',
    'model_has_permissions', 'role_has_permissions', 'sessions',
    'personal_access_tokens', 'password_reset_tokens', 'migrations', 'schema_meta',
  ]);
  // The upload response carries importable_tables[{source_table,
  // target_table}] (reading uploadJson.tables here silently imported
  // nothing). Commit expects table overrides keyed by source table.
  const importableList = (uploadJson.importable_tables || [])
    .filter((t) => !EXCLUDED.has(String(t.target_table || t.source_table || '').toLowerCase()));
  const importableTables = {};
  for (const t of importableList) {
    importableTables[t.source_table] = { enabled: true, target_table: t.target_table };
  }

  if (setupWindow) {
    setupWindow.webContents.send('setup:importProgress', {
      phase: 'starting',
      totalTables: importableList.length,
      excludedTables: uploadJson.skipped_protected || ['users', 'licenses'],
    });
  }

  if (importableList.length === 0) {
    return {
      ok: true,
      message: 'No importable business tables found (protected tables like users & licenses were excluded).',
      totals: { inserted: 0, updated: 0, skipped: 0 },
      excludedTables: uploadJson.skipped_protected || ['users', 'licenses'],
    };
  }

  const pollTimer = setInterval(async () => {
    try {
      const pRes = await fetch(`${baseUrl}/api/settings/sqlite-import/progress/${token}`, {
        headers: {
          ...authHeaders,
          'X-Software-Admin-Token': unlockJson.unlock_token,
        },
      });
      if (pRes.ok) {
        const pJson = await pRes.json();
        if (setupWindow) {
          setupWindow.webContents.send('setup:importProgress', { phase: 'importing', ...pJson });
        }
      }
    } catch (_) {}
  }, 350);

  try {
    const commitRes = await fetch(`${baseUrl}/api/settings/sqlite-import/commit`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
        'X-Software-Admin-Token': unlockJson.unlock_token,
      },
      body: JSON.stringify({
        token,
        unlock_token: unlockJson.unlock_token,
        mode: 'merge',
        conflict_policy: 'upsert',
        tables: importableTables,
      }),
    });
    const commitJson = await commitRes.json();
    if (!commitRes.ok && commitJson.ok !== true) {
      throw new Error(commitJson.message || 'Database import failed.');
    }
    return {
      ...commitJson,
      excludedTables: uploadJson.skipped_protected || ['users', 'licenses'],
    };
  } finally {
    clearInterval(pollTimer);
  }
});

ipcMain.handle('setup:completeAndLaunch', async () => {
  const cfg = {
    setupCompleted: true,
    installDir: setupState.installDir,
    sqlitePath: setupState.sqlitePath,
    storageDir: setupState.storageDir,
    installedAt: new Date().toISOString(),
  };
  writeConfig(cfg);
  setupState.adminPassword = null;
  setupState.bearerToken = null;

  await openMainWindow(cfg);
  if (setupWindow) {
    setupWindow.close();
  }
  return { ok: true };
});


// ---- Thin terminal mode (Phase 1C) ----
// Credential lives only in main process memory + safeStorage on disk.
// Renderer never sees it: header injected via session.webRequest,
// fingerprint pinned via setCertificateVerifyProc, navigation locked
// to the paired server origin. No HTTP fallback.
// Perf Batch 5: counter-terminal modules are UI-only — lazy, so
// the watcher service (and a plain standalone launch that never
// pairs) never loads discovery/pairing/store code.
let _terminalModules = null;
function terminalModules() {
  if (!_terminalModules) {
    _terminalModules = {
      discoverServers: require('./terminal/discoveryClient.cjs').discoverServers,
      createTerminalStore: require('./terminal/terminalStore.cjs').createTerminalStore,
      ...require('./terminal/pairingClient.cjs'),
      createPendingOps: require('./terminal/pendingOps.cjs').createPendingOps,
    };
  }
  return _terminalModules;
}
const os = require('os');

let terminalWindow = null;
let discoveredServers = [];
let terminalScreen = null;

function terminalStore() {
  return terminalModules().createTerminalStore({
    filePath: path.join(app.getPath('userData'), 'karobar-terminal.json'),
    safeStorage,
  });
}
function pendingOps() {
  return terminalModules().createPendingOps({ filePath: path.join(app.getPath('userData'), 'karobar-pending-ops.json') });
}
function sendTerminalState(state) {
  if (terminalWindow && !terminalWindow.isDestroyed()) {
    terminalWindow.webContents.send('terminal:state', state);
  }
}
function createTerminalSetupWindow() {
  terminalWindow = new BrowserWindow({
    width: 760, height: 640, center: true, backgroundColor: '#0f172a', icon: ICON_PATH,
    title: 'Karobar App — Counter Setup',
    webPreferences: {
      preload: path.join(__dirname, 'terminal', 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  terminalWindow.loadFile(path.join(__dirname, 'terminal', 'index.html'));
  terminalWindow.on('closed', () => { terminalWindow = null; });
  return terminalWindow;
}
async function resumePairing() {
  const store = terminalStore();
  const client = terminalModules().createPairingClient({ store });
  try {
    const r = await client.waitForApproval({ onState: (s) => sendTerminalState(s) });
    if (r.state === 'paired') openTerminalWindow();
    else sendTerminalState({ screen: r });
  } catch (e) {
    sendTerminalState({ screen: e.screen || terminalModules().describeRefusal(0, null) });
  }
}
function openTerminalWindow() {
  const store = terminalStore();
  const cur = store.read();
  const credential = store.credential();
  if (!cur || !credential) { createTerminalSetupWindow(); return; }
  pendingOps().recoverOnStartup();
  const origin = `https://${cur.host}:${cur.port}`;
  const ses = session.fromPartition('persist:karobar-terminal');
  ses.setCertificateVerifyProc((request, callback) => {
    callback(terminalModules().fingerprintMatches(cur.fingerprint, request.certificate && request.certificate.fingerprint) ? 0 : -2);
  });
  ses.webRequest.onBeforeSendHeaders({ urls: [`${origin}/*`] }, (details, callback) => {
    callback({ requestHeaders: { ...details.requestHeaders, 'X-Terminal-Credential': credential } });
  });
  terminalWindow = new BrowserWindow({
    width: 1380, height: 880, minWidth: 1024, minHeight: 680, center: true,
    backgroundColor: '#0f172a', icon: ICON_PATH, title: `Karobar App — ${cur.shopName || 'Counter'}`,
    webPreferences: {
      preload: path.join(__dirname, 'shell', 'tab-preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      partition: 'persist:karobar-terminal',
    },
  });
  counterTerminalWindow = terminalWindow;
  const wc = terminalWindow.webContents;
  wc.on('will-navigate', (e, url) => { if (!url.startsWith(origin)) e.preventDefault(); });
  wc.setWindowOpenHandler(({ url }) => {
    if (url && url.startsWith(origin)) {
      // Print documents open the print popup on THIS counter (same
      // interception as standalone tabs) instead of printing invisibly.
      if (/[?&](?:silent_print=1|__karobar_offscreen_print=1)/i.test(url) || url.startsWith(`${origin}/print/`)) {
        wc.executeJavaScript(
          `window.dispatchEvent(new CustomEvent('karobar:open-print-popup', { detail: { url: ${JSON.stringify(url)} } }))`
        ).catch(() => {});
        return { action: 'deny' };
      }
      return { action: 'allow' };
    }
    if (url && /^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame) return;
    terminalScreen = code === -202 || /CERT/i.test(desc || '')
      ? { screen: 'cert_changed', title: 'Shop server identity changed', message: 'The server certificate does not match the fingerprint this counter pinned at pairing. Do not continue until the admin confirms the new fingerprint in Server Dashboard (legitimate after a server restore or identity rotation).' }
      : { screen: 'unreachable', title: 'Cannot reach the shop server', message: 'Check the main PC is on, Karobar is running there with server mode on, and both PCs are on the same shop network.' };
    if (terminalWindow && !terminalWindow.isDestroyed()) terminalWindow.close();
    createTerminalSetupWindow();
    setTimeout(() => sendTerminalState({ screen: terminalScreen }), 600);
  });
  terminalWindow.on('closed', () => {
    _printWindowPool?.destroyAll(); // parked print window must not block quit
    if (counterTerminalWindow === terminalWindow) counterTerminalWindow = null;
    terminalWindow = null;
  });
  buildCounterTerminalMenu();
  wc.loadURL(`${origin}/`);
}

// Counter-terminal application menu (Phase 1D): Print + this counter's
// printer choice. The choice is shell-local (userData JSON); picking a
// printer here is the user-facing control until/unless Settings grows
// one via the preload bridge. Rebuilt after every choice/refresh so the
// radio state and the printer list stay truthful.
async function buildCounterTerminalMenu() {
  const wc = counterTerminalWindow && !counterTerminalWindow.isDestroyed()
    ? counterTerminalWindow.webContents
    : null;
  const printers = wc ? await listPrintersFor(wc) : null;
  const choice = printerChoiceStore().read();
  const printerItems = [
    {
      label: 'System Default Printer',
      type: 'radio',
      checked: !choice,
      click: () => { printerChoiceStore().clear(); buildCounterTerminalMenu(); },
    },
    { type: 'separator' },
    ...(printers && printers.length
      ? printers.map((p) => ({
          // && escapes the Windows menu-mnemonic ampersand in printer names.
          label: (p.isDefault ? `${p.displayName} (system default)` : p.displayName).replace(/&/g, '&&'),
          type: 'radio',
          checked: Boolean(choice && choice.deviceName === p.name),
          click: () => {
            printerChoiceStore().write({ deviceName: p.name, displayName: p.displayName });
            buildCounterTerminalMenu();
          },
        }))
      : [{ label: printers === null ? 'Could not list printers' : 'No printers found on this PC', enabled: false }]),
    ...(choice && printers && !printers.some((p) => p.name === choice.deviceName)
      ? [{ label: `Chosen printer not found: ${choice.displayName} (using system default)`, enabled: false }]
      : []),
    { type: 'separator' },
    { label: 'Refresh Printer List', click: () => buildCounterTerminalMenu() },
  ];
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Print…',
          accelerator: 'CmdOrCtrl+P',
          click: () => {
            if (!wc || wc.isDestroyed()) return;
            wc.executeJavaScript(
              "window.dispatchEvent(new CustomEvent('karobar:print-shortcut'))"
            ).catch(() => {});
          },
        },
        { label: 'Printer for This Counter', submenu: printerItems },
        { type: 'separator' },
        process.platform === 'darwin' ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle('terminal:getState', () => {
  const cur = terminalStore().read();
  if (terminalScreen) return { screen: terminalScreen };
  if (cur && cur.state === 'pairing') return { state: 'waiting' };
  return { state: cur ? cur.state : 'new' };
});
ipcMain.handle('terminal:chooseStandalone', () => {
  if (terminalWindow) terminalWindow.close();
  createSetupWindow();
  return { ok: true };
});
ipcMain.handle('terminal:discover', async () => {
  discoveredServers = await terminalModules().discoverServers({ timeoutMs: 3000 });
  return discoveredServers;
});
ipcMain.handle('terminal:join', async (_e, serverUuid, code, counterName) => {
  const server = discoveredServers.find((s) => s.serverUuid === serverUuid);
  if (!server) return { state: 'refused', title: 'Shop not found', message: 'Search again and choose your shop.' };
  const client = terminalModules().createPairingClient({ store: terminalStore() });
  try {
    const r = await client.join({ server, code, counterName, hostname: os.hostname(), shellVersion: app.getVersion() });
    if (r.state === 'waiting') resumePairing();
    return r;
  } catch (e) {
    return { state: 'refused', ...(e.screen || terminalModules().describeRefusal(0, null)) };
  }
});
ipcMain.handle('terminal:confirmFingerprint', async () => {
  // Admin-confirmed recovery: rediscover, require same server UUID,
  // then pin the new fingerprint explicitly. Never silent.
  const store = terminalStore();
  const cur = store.read();
  const found = (await terminalModules().discoverServers({ timeoutMs: 3000 })).find((s) => s.serverUuid === cur.serverUuid);
  if (!found) { sendTerminalState({ screen: { screen: 'unreachable', title: 'Shop server not found', message: 'The paired shop server was not found on this network. Check the main PC, then try again.' } }); return { ok: false }; }
  store.confirmNewFingerprint(found.fingerprint);
  store.updateServer({ host: found.host, port: found.port, shopName: found.shopName });
  terminalScreen = null;
  if (terminalWindow) terminalWindow.close();
  if (store.isPaired()) openTerminalWindow(); else { createTerminalSetupWindow(); resumePairing(); }
  return { ok: true };
});
ipcMain.handle('terminal:resetPairing', () => {
  terminalStore().clear();
  terminalScreen = null;
  return { ok: true };
});
// Pending-operation bridge for the app renderer (no secrets cross).
ipcMain.handle('terminal:pendingBegin', (_e, op) => {
  try { return { ok: true, record: pendingOps().begin(op) }; }
  catch (e) { return { ok: false, code: e.code, message: e.message }; }
});
ipcMain.handle('terminal:pendingComplete', (_e, id) => pendingOps().complete(id));
ipcMain.handle('terminal:pendingUncertain', (_e, id) => pendingOps().markUncertain(id));
ipcMain.handle('terminal:pendingUnresolved', () => pendingOps().unresolved());

// Counter identity + printer choice bridge (Phase 1D). Boolean/printer
// names only — no credential or server detail crosses. The synchronous
// identity answer lets tab-preload expose isCounterTerminal before the
// app boots; it is true ONLY for the paired counter window's renderer,
// never for standalone tabs or the setup window.
ipcMain.on('terminal:isCounterTerminal', (event) => {
  event.returnValue = isCounterTerminalSender(event.sender);
});
ipcMain.handle('terminal:listPrinters', async (event) => {
  // Read-only enumeration for any app renderer: the Settings printer
  // calibration page (standalone/server PC) auto-detects the printer
  // and roll from this list, same as a counter terminal. Only
  // sanitized name/displayName/isDefault/paperSizes cross (see
  // printerChoice.sanitizePrinterList). The counter's saved CHOICE
  // stays counter-only: non-counter renderers get choice: null, and
  // get/choose below remain refused for them.
  const fromCounter = isCounterTerminalSender(event.sender);
  const printers = await listPrintersFor(event.sender);
  const choice = fromCounter ? printerChoiceStore().read() : null;
  return {
    ok: printers !== null,
    printers: printers || [],
    choice,
    isCounterTerminal: fromCounter,
    choiceAvailable: choice
      ? (printers ? printers.some((p) => p.name === choice.deviceName) : null)
      : null,
  };
});
ipcMain.handle('terminal:getPrinterChoice', (event) => {
  if (!isCounterTerminalSender(event.sender)) {
    return { ok: false, error: 'not_counter_terminal', choice: null };
  }
  return { ok: true, choice: printerChoiceStore().read() };
});
ipcMain.handle('terminal:choosePrinter', async (event, requested) => {
  if (!isCounterTerminalSender(event.sender)) {
    return { ok: false, error: 'not_counter_terminal', message: 'Printer choice is only available on a counter terminal.' };
  }
  const printers = await listPrintersFor(event.sender);
  const result = printerChoice().validatePrinterChoice(requested, printers);
  if (!result.ok) return result;
  const choice = printerChoiceStore().write(result.choice);
  buildCounterTerminalMenu();
  return { ok: true, choice, ...(result.unverified ? { unverified: true } : {}) };
});

// ---- App Lifecycle ----

app.whenReady().then(async () => {
  if (watcherServiceMode) {
    try {
      await runWatcherService();
    } catch (err) {
      console.error('[watcher] fatal:', err?.stack || err);
      app.exit(1);
    }
    return;
  }
  setupAutoUpdater();
  const cfg = readConfig();
  const termStore = terminalStore();
  if (termStore.isPaired()) {
    openTerminalWindow();
  } else if (termStore.read() && termStore.read().state === 'pairing') {
    createTerminalSetupWindow();
    resumePairing();
  } else if (cfg && cfg.setupCompleted && cfg.sqlitePath && fs.existsSync(cfg.sqlitePath)) {
    try {
      await openMainWindow(cfg);
    } catch (err) {
      dialog.showErrorBox('Karobar App Startup Error', err.message || String(err));
      app.quit();
    }
  } else {
    // First run: standalone vs counter-terminal choice (no typed IP).
    createTerminalSetupWindow();
  }
});

app.on('second-instance', () => {
  const win = mainWindow || setupWindow;
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.on('window-all-closed', () => {
  if (watcherServiceMode) return; // headless: no window lifecycle
  stopBackend();
  app.quit();
});

app.on('before-quit', () => {
  _printWindowPool?.destroyAll();
  stopBackend();
});
