'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');
const { fork } = require('child_process');

const APP_ROOT = path.resolve(__dirname, '..');
const SERVER_DIR = path.join(APP_ROOT, 'server');
const SERVER_ENTRY = path.join(SERVER_DIR, 'src', 'index.js');
const MIGRATE_ENTRY = path.join(SERVER_DIR, 'src', 'migrate.js');
const SEED_ENTRY = path.join(SERVER_DIR, 'src', 'seed.js');
const ICON_PATH = path.join(APP_ROOT, 'DATA', 'karobar-app.png');

const { getMachineId } = require(path.join(SERVER_DIR, 'src', 'services', 'machineId'));
const { verifySignedKey, resolveTier, payloadExpiryISO, TIERS } = require(path.join(
  SERVER_DIR,
  'src',
  'services',
  'licenseVerifier'
));
const { saveLicenseToSqlite, createAdminUserInSqlite } = require(path.join(
  SERVER_DIR,
  'src',
  'services',
  'setupService'
));

function reportFatalError(title, err) {
  const msg = err && err.stack ? err.stack : String(err);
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

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let setupWindow = null;
let serverChild = null;
let activePort = null;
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
  if (process.platform === 'win32') {
    return path.join(app.getPath('documents'), 'KarobarApp');
  }
  if (process.platform === 'darwin') {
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
      cwd: safeCwd,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DB_DRIVER: 'sqlite',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stderr = '';
    let stdout = '';
    child.stdout?.on('data', (d) => { stdout += d.toString(); });
    child.stderr?.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(stderr || stdout || `Script exited with code ${code}`));
    });
  });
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

async function startBackend(config) {
  if (serverChild) {
    return activePort;
  }
  const port = await findFreePort(3001);
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DB_DRIVER: 'sqlite',
    PORT: String(port),
    SQLITE_PATH: config.sqlitePath,
    KAROBAR_STORAGE_DIR: config.storageDir,
    KAROBAR_UPLOAD_DIR: path.join(config.storageDir, 'uploads'),
    KAROBAR_STAGING_DIR: path.join(config.storageDir, 'imports', 'sqlite'),
    KAROBAR_MACHINE_ID: getMachineId(),
  };

  const safeCwd = path.dirname(config.sqlitePath || app.getPath('userData'));
  fs.mkdirSync(safeCwd, { recursive: true });

  serverChild = fork(SERVER_ENTRY, [], {
    cwd: safeCwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  serverChild.stdout?.on('data', (d) => console.log('[server]', d.toString().trim()));
  serverChild.stderr?.on('data', (d) => console.error('[server:err]', d.toString().trim()));
  serverChild.on('exit', (code) => {
    console.log('[server] exited with code', code);
    serverChild = null;
    activePort = null;
  });

  await waitForServer(port);
  activePort = port;
  return port;
}

function stopBackend() {
  if (serverChild && !serverChild.killed) {
    try {
      serverChild.kill('SIGTERM');
    } catch (_) {}
    serverChild = null;
    activePort = null;
  }
}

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
  const port = await startBackend(config);
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    center: true,
    backgroundColor: '#f3f6fb',
    icon: ICON_PATH,
    title: 'Karobar App',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(`http://127.0.0.1:${port}`)) {
      return { action: 'allow' };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });

  await mainWindow.loadURL(`http://127.0.0.1:${port}`);
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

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
  const res = verifySignedKey(licenseKey, machineId);
  if (!res.ok) {
    return { ok: false, reason: res.reason || 'Invalid license key', machineId };
  }
  const tier = resolveTier(res.payload);
  return {
    ok: true,
    tier,
    tierLabel: TIERS[tier]?.label || tier,
    bindingType: res.binding_type,
    expiresAt: payloadExpiryISO(res.payload),
    customer: res.payload.customer || null,
    machineId,
  };
});

ipcMain.handle('setup:activateLicense', async (_e, installDir, licenseKey) => {
  const sqlitePath = setupState.sqlitePath || path.join(path.resolve(installDir), 'karobar.sqlite');
  return saveLicenseToSqlite(sqlitePath, licenseKey);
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

  const user = await createAdminUserInSqlite(sqlitePath, adminData);
  setupState.installDir = dir;
  setupState.sqlitePath = sqlitePath;
  setupState.storageDir = storageDir;
  setupState.adminEmail = user.email;
  setupState.adminPassword = adminData.password;

  // Start backend now so the Import step can use /api/settings/sqlite-import/*
  const port = await startBackend({ sqlitePath, storageDir });

  // Login to get bearer token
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

  // 1) Unlock sqlite-import with the newly created admin password
  const unlockRes = await fetch(`${baseUrl}/api/settings/sqlite-import/unlock`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: setupState.adminPassword }),
  });
  const unlockJson = await unlockRes.json();
  if (!unlockRes.ok || !unlockJson.unlock_token) {
    throw new Error(unlockJson.message || 'Failed to unlock database importer.');
  }

  // 2) Upload dump file via FormData (Node 22+ built-in fetch & FormData & Blob)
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
  // Filter out any protected tables (users, licenses, etc.) explicitly as well
  const EXCLUDED = new Set([
    'users', 'licenses', 'roles', 'permissions', 'model_has_roles',
    'model_has_permissions', 'role_has_permissions', 'sessions',
    'personal_access_tokens', 'password_reset_tokens', 'migrations', 'schema_meta',
  ]);
  const importableTables = (uploadJson.tables || [])
    .filter((t) => !EXCLUDED.has(String(t.target || t.source || '').toLowerCase()))
    .map((t) => ({ source: t.source, target: t.target || t.source }));

  if (setupWindow) {
    setupWindow.webContents.send('setup:importProgress', {
      phase: 'starting',
      totalTables: importableTables.length,
      excludedTables: uploadJson.skipped_protected || ['users', 'licenses'],
    });
  }

  if (importableTables.length === 0) {
    return {
      ok: true,
      message: 'No importable business tables found (protected tables like users & licenses were excluded).',
      totals: { inserted: 0, updated: 0, skipped: 0 },
      excludedTables: uploadJson.skipped_protected || ['users', 'licenses'],
    };
  }

  // 3) Poll progress while committing
  let pollTimer = setInterval(async () => {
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

// ---- App Lifecycle ----

app.whenReady().then(async () => {
  const cfg = readConfig();
  if (cfg && cfg.setupCompleted && cfg.sqlitePath && fs.existsSync(cfg.sqlitePath)) {
    try {
      await openMainWindow(cfg);
    } catch (err) {
      dialog.showErrorBox('Karobar App Startup Error', err.message || String(err));
      app.quit();
    }
  } else {
    createSetupWindow();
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
  stopBackend();
  app.quit();
});

app.on('before-quit', () => {
  stopBackend();
});
