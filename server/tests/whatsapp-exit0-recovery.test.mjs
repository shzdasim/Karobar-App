// Exit-0 recovery: a sidecar from BEFORE the exit-42 change (commit
// 2c459a0) exits 0 SILENTLY on EADDRINUSE. Patch-updated installs keep
// that old sidecar file (the patch tar never carries scripts/), so when a
// stale sidecar from an earlier boot holds the port, the spawn dies 0
// with no log line of its own — the supervisor must still recover (kill
// the zombie, respawn), not loop on "exited during startup (code 0)"
// forever. Boots the REAL server on a scratch SQLite DB; the ZOMBIE is
// the real sidecar (old key); the SPAWNED sidecar is the old-behaviour
// fixture (WHATSAPP_AGENT_SCRIPT). No real WhatsApp account is needed.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3599;
const AGENT_PORT = 3598;
const AGENT_KEY = 'wa-exit0-test-key-0123456789abcdef';
const ZOMBIE_KEY = 'wa-exit0-zombie-key-0123456789abcdef';
const TEST_RUN = `wa-exit0-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const KAROBAR_STORAGE_DIR = path.join(scratchDir, 'karobar-storage');
const SERVER_STORAGE_DIR = path.join(KAROBAR_STORAGE_DIR, 'app', 'whatsapp-agent');
const LOG_FILE = path.join(SERVER_STORAGE_DIR, 'whatsapp-agent.log');
const OLD_SIDECAR_FIXTURE = path.join(__dirname, 'fixtures', 'old-sidecar-exit0.mjs');

// Env for THIS process (the server is imported dynamically in before(), so
// these must be set at module load).
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(AGENT_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.WHATSAPP_AGENT_SCRIPT = OLD_SIDECAR_FIXTURE;
process.env.KAROBAR_STORAGE_DIR = KAROBAR_STORAGE_DIR;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let bearer;
let zombieChild = null;

async function api(pathname, { method = 'GET', token = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

async function waitFor(fn, { timeoutMs = 20000, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* retry */ }
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  // Stop the supervisor's interval for this file: its passes would race the
  // direct startAgent() call below. The supervisor is exercised through
  // startAgent directly instead.
  agent.stopSupervisor();
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
    return r.ok;
  }, { label: 'server version endpoint' });

  const login = await api('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, `login must succeed, got ${login.status}: ${JSON.stringify(login.json)}`);
  bearer = login.json.token;
  assert.ok(bearer, 'login must return a bearer <redacted>');
});

after(async () => {
  try { await agent?.stopAgent(); } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  if (zombieChild && !zombieChild.killed) {
    try { zombieChild.kill('SIGKILL'); } catch { /* ignore */ }
  }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try {
    const { getApps, deleteApp } = await import('firebase-admin/app');
    for (const app of getApps()) {
      try { await deleteApp(app); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('supervisor: old sidecar exiting 0 on EADDRINUSE is recovered (zombie killed, agent up)', async () => {
  fs.mkdirSync(SERVER_STORAGE_DIR, { recursive: true });
  zombieChild = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'whatsapp-agent.mjs')], {
    cwd: SERVER_STORAGE_DIR,
    env: {
      ...process.env,
      WHATSAPP_AGENT_PORT: String(AGENT_PORT),
      WHATSAPP_AGENT_HOST: '127.0.0.1',
      WHATSAPP_AGENT_API_KEY: ZOMBIE_KEY,
      WHATSAPP_AGENT_STORAGE_DIR: SERVER_STORAGE_DIR,
      WHATSAPP_EVENTS_URL: `http://127.0.0.1:${SERVER_PORT}/api/whatsapp/agent/events`,
      WHATSAPP_MEDIA_RETENTION_DAYS: '90',
    },
    stdio: 'ignore',
  });
  const zombiePid = zombieChild.pid;
  // Wait until the zombie is listening: its /status answers 401 without a key.
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${AGENT_PORT}/status`);
    return r.status === 401;
  }, { label: 'zombie sidecar listening (401 without key)', timeoutMs: 30000 });

  // The server sees a stale sidecar, not a live one.
  const stale = await agent.getStatus();
  assert.equal(stale.running, false, 'a 401 sidecar must not count as running');
  assert.equal(stale.stale_sidecar, true);

  // startAgent spawns the OLD-behaviour fixture: it dies 0 on EADDRINUSE
  // (no log line of its own). The supervisor must recover and respawn.
  const started = await agent.startAgent();
  assert.equal(started.ok, true, `startAgent must recover the exit-0 zombie: ${JSON.stringify(started)}`);
  assert.equal(started.running, true);

  // The zombie is actually dead.
  assert.throws(
    () => process.kill(zombiePid, 0),
    /ESRCH/,
    'zombie pid must be dead after recovery',
  );
  zombieChild = null;

  // The respawned sidecar answers with the CURRENT boot key.
  const live = await agent.getStatus();
  assert.equal(live.running, true);

  // The log file proves the recovery happened (and exists at all).
  assert.ok(fs.existsSync(LOG_FILE), `log file must exist at ${LOG_FILE}`);
  const log = fs.readFileSync(LOG_FILE, 'utf8');
  assert.match(log, /sidecar exited \(pid \d+, code 0, signal none\)/);
  assert.match(log, /EADDRINUSE recovery \(exit 0\)/);
  assert.match(log, /killed stale sidecar pid/);
  assert.match(log, /sidecar ready/);

  await agent.stopAgent();
});
