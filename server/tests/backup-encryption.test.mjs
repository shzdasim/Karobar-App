// Backup encryption Phase 1 (2026-12-14): opt-in AES-256-GCM encrypted
// backups. Setup/confirm, multiple encrypted backups, wrong password,
// tamper, plain backups still restore, upload .enc, disable/change/
// rotate, machine-key-missing loud failure. Live DB format untouched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3481;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `backup-enc-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_UPLOAD_DIR = path.join(scratchDir, 'storage', 'uploads');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const backupService = require('../src/services/backupService.js');
const backupCrypto = require('../src/services/backupCrypto.js');
const { pool } = require('../src/db.js');

const ENC_PASSWORD = 'correct horse battery staple';
let server;
let agent;
let bearer;
let recoveryKey;
let originalRecoveryKey;
let plainBackupId;
let encBackupId;

async function api(pathname, { method = 'GET', body = null } = {}) {
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${bearer}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* binary */ }
  return { status: resp.status, json, text };
}

async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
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
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const json = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(json));
  bearer = json.token;
});

after(async () => {
  backupService.stopBackupScheduler();
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  await pool.end().catch(() => {});
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('default OFF: plain backup, status unconfigured', async () => {
  const status = await api('/api/backups/encryption');
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.encryption.enabled, false);
  assert.equal(status.json.encryption.configured, false);

  const create = await api('/api/backups', { method: 'POST', body: { type: 'full' } });
  assert.equal(create.status, 201, JSON.stringify(create.json));
  plainBackupId = create.json.backup.id;
  assert.match(create.json.backup.filename, /\.sqlite$/);
  assert.equal(create.json.backup.encrypted, false);
  const bytes = fs.readFileSync(backupService.resolveBackupPath(create.json.backup.path));
  assert.ok(bytes.subarray(0, 15).toString('utf8').startsWith('SQLite format 3'));
});

test('setup pending: short password rejected, recovery shown, backups still plain', async () => {
  const short = await api('/api/backups/encryption/setup', {
    method: 'POST', body: { password: 'short', password_confirmation: 'short' },
  });
  assert.equal(short.status, 422);

  const setup = await api('/api/backups/encryption/setup', {
    method: 'POST', body: { password: ENC_PASSWORD, password_confirmation: ENC_PASSWORD },
  });
  assert.equal(setup.status, 200, JSON.stringify(setup.json));
  recoveryKey = setup.json.recovery_key;
  originalRecoveryKey = recoveryKey;
  assert.match(recoveryKey, /^[A-Z2-7]{4}(-[A-Z2-7]{4})+$/);
  assert.equal(setup.json.status.enabled, false);
  assert.equal(setup.json.status.pending, true);

  // Pending setup must not change backup behaviour yet.
  const create = await api('/api/backups', { method: 'POST', body: { type: 'database' } });
  assert.equal(create.status, 201);
  assert.equal(create.json.backup.encrypted, false);
});

test('confirm with wrong recovery key stays OFF', async () => {
  const bad = await api('/api/backups/encryption/confirm', {
    method: 'POST', body: { recovery_key: 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AA' },
  });
  assert.equal(bad.status, 422, JSON.stringify(bad.json));
  const status = await api('/api/backups/encryption');
  assert.equal(status.json.encryption.enabled, false);
});

test('confirm creates + verifies encrypted backup, then enables', async () => {
  const confirm = await api('/api/backups/encryption/confirm', {
    method: 'POST', body: { recovery_key: recoveryKey },
  });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.json));
  assert.equal(confirm.json.status.enabled, true);
  assert.equal(confirm.json.restore_test.ok, true);
  assert.equal(confirm.json.restore_test.encrypted, true);
  encBackupId = confirm.json.backup.id;
  assert.match(confirm.json.backup.filename, /\.sqlite\.enc$/);
  assert.equal(confirm.json.backup.encrypted, true);
  const bytes = fs.readFileSync(backupService.resolveBackupPath(confirm.json.backup.path));
  assert.ok(bytes.subarray(0, backupCrypto.MAGIC.length).equals(backupCrypto.MAGIC));
  assert.ok(!bytes.subarray(0, 15).toString('utf8').startsWith('SQLite format 3'));
});

test('multiple encrypted backups: manual, scheduled, settings; plain override explicit', async () => {
  for (const type of ['full', 'database', 'settings']) {
    const create = await api('/api/backups', { method: 'POST', body: { type } });
    assert.equal(create.status, 201, JSON.stringify(create.json));
    assert.equal(create.json.backup.encrypted, true, type);
    assert.match(create.json.backup.filename, /\.enc$/);
    const testRes = await api(`/api/backups/${create.json.backup.id}/test-restore`, {
      method: 'POST', body: {},
    });
    assert.equal(testRes.json.result.ok, true, type);
    assert.equal(testRes.json.result.encrypted, true, type);
  }
  const scheduled = await backupService.runScheduledBackup(pool, { force: true });
  assert.ok(scheduled.backup, JSON.stringify(scheduled));
  assert.equal(scheduled.backup.encrypted, true);

  const plain = await api('/api/backups', {
    method: 'POST', body: { type: 'database', encrypt: false },
  });
  assert.equal(plain.status, 201);
  assert.equal(plain.json.backup.encrypted, false);
  assert.equal(plain.json.backup.metadata.plain_override, true);
});

test('encrypted restore: wrong secret rejected untouched, password + recovery work', async () => {
  await pool.query("INSERT INTO categories (name) VALUES ('ENC-MARKER-CAT')");
  const wrong = await api(`/api/backups/${encBackupId}/restore`, {
    method: 'POST',
    body: { password: 'password', encryption_secret: 'totally wrong password' },
  });
  assert.equal(wrong.status, 422, JSON.stringify(wrong.json));
  assert.match(wrong.json.message, /Wrong backup password/);
  const [still] = await pool.query("SELECT id FROM categories WHERE name = 'ENC-MARKER-CAT'");
  assert.equal(still.length, 1, 'live data untouched after wrong secret');

  const noSecret = await api(`/api/backups/${encBackupId}/restore`, {
    method: 'POST', body: { password: 'password' },
  });
  assert.equal(noSecret.status, 422, 'encrypted restore requires the backup secret');
  assert.match(noSecret.json.message, /encrypted/);
  await pool.query("INSERT INTO categories (name) VALUES ('ENC-MARKER-2')");
  const byPassword = await api(`/api/backups/${encBackupId}/restore`, {
    method: 'POST',
    body: { password: 'password', encryption_secret: ENC_PASSWORD },
  });
  assert.equal(byPassword.status, 200, JSON.stringify(byPassword.json));
  const [gone] = await pool.query("SELECT id FROM categories WHERE name = 'ENC-MARKER-2'");
  assert.equal(gone.length, 0, 'password restore rewound data');

  // Encryption config + session survived the restore.
  const status = await api('/api/backups/encryption');
  assert.equal(status.status, 200);
  assert.equal(status.json.encryption.enabled, true);

  await pool.query("INSERT INTO categories (name) VALUES ('ENC-MARKER-3')");
  const byRecovery = await api(`/api/backups/${encBackupId}/restore`, {
    method: 'POST',
    body: { password: 'password', encryption_secret: recoveryKey.toLowerCase() },
  });
  assert.equal(byRecovery.status, 200, JSON.stringify(byRecovery.json));
  const [gone3] = await pool.query("SELECT id FROM categories WHERE name = 'ENC-MARKER-3'");
  assert.equal(gone3.length, 0, 'recovery-key restore rewound data');
});

test('tampered encrypted backup rejected, live data untouched', async () => {
  const create = await api('/api/backups', { method: 'POST', body: { type: 'database' } });
  const backup = create.json.backup;
  const filepath = backupService.resolveBackupPath(backup.path);
  const buf = fs.readFileSync(filepath);
  buf[buf.length - 20] ^= 0xff;
  fs.writeFileSync(filepath, buf);

  await pool.query("INSERT INTO categories (name) VALUES ('TAMPER-MARKER')");
  const restore = await api(`/api/backups/${backup.id}/restore`, {
    method: 'POST',
    body: { password: 'password', encryption_secret: ENC_PASSWORD },
  });
  assert.equal(restore.status, 422, JSON.stringify(restore.json));
  const [still] = await pool.query("SELECT id FROM categories WHERE name = 'TAMPER-MARKER'");
  assert.equal(still.length, 1);

  const testRes = await api(`/api/backups/${backup.id}/test-restore`, {
    method: 'POST', body: { encryption_secret: ENC_PASSWORD },
  });
  assert.equal(testRes.status, 422, JSON.stringify(testRes.json));
});

test('plain old backup still restores while encryption ON', async () => {
  await pool.query("INSERT INTO categories (name) VALUES ('PLAIN-MARKER')");
  const restore = await api(`/api/backups/${plainBackupId}/restore`, {
    method: 'POST', body: { password: 'password' },
  });
  assert.equal(restore.status, 200, JSON.stringify(restore.json));
  const [gone] = await pool.query("SELECT id FROM categories WHERE name = 'PLAIN-MARKER'");
  assert.equal(gone.length, 0);
  const status = await api('/api/backups/encryption');
  assert.equal(status.json.encryption.enabled, true, 'config preserved across plain restore');
});

test('upload .enc validates, stores, restores with secret', async () => {
  const create = await api('/api/backups', { method: 'POST', body: { type: 'database' } });
  const bytes = fs.readFileSync(backupService.resolveBackupPath(create.json.backup.path));
  const b64 = bytes.toString('base64');

  const validate = await api('/api/backups/upload/validate', {
    method: 'POST',
    body: { filename: 'moved.sqlite.enc', content_base64: b64, encryption_secret: ENC_PASSWORD },
  });
  assert.equal(validate.json.valid, true, JSON.stringify(validate.json));
  assert.equal(validate.json.kind, 'encrypted');
  assert.equal(validate.json.decrypt_verified, true);

  const upload = await api('/api/backups/upload', {
    method: 'POST', body: { filename: 'moved.sqlite.enc', content_base64: b64 },
  });
  assert.equal(upload.status, 201, JSON.stringify(upload.json));
  assert.equal(upload.json.backup.encrypted, true);

  await pool.query("INSERT INTO categories (name) VALUES ('UPLOAD-MARKER')");
  const restore = await api('/api/backups/upload/restore', {
    method: 'POST',
    body: {
      file_id: upload.json.backup.id, password: 'password',
      encryption_secret: recoveryKey,
    },
  });
  assert.equal(restore.status, 200, JSON.stringify(restore.json));
  const [gone] = await pool.query("SELECT id FROM categories WHERE name = 'UPLOAD-MARKER'");
  assert.equal(gone.length, 0);
});

test('change password + rotate recovery: new secrets work on new backups', async () => {
  const badChange = await api('/api/backups/encryption/change-password', {
    method: 'POST', body: { secret: 'wrong secret here', new_password: 'brand new password 1' },
  });
  assert.equal(badChange.status, 422);

  const change = await api('/api/backups/encryption/change-password', {
    method: 'POST', body: { secret: ENC_PASSWORD, new_password: 'brand new password 1' },
  });
  assert.equal(change.status, 200, JSON.stringify(change.json));

  const rotate = await api('/api/backups/encryption/rotate-recovery', {
    method: 'POST', body: { secret: 'brand new password 1' },
  });
  assert.equal(rotate.status, 200, JSON.stringify(rotate.json));
  const newRecovery = rotate.json.recovery_key;
  assert.notEqual(newRecovery, recoveryKey);

  const create = await api('/api/backups', { method: 'POST', body: { type: 'database' } });
  const filepath = backupService.resolveBackupPath(create.json.backup.path);
  const dec = await backupCrypto.decryptBackupFile(
    filepath, path.join(scratchDir, 'dec-new.sqlite'), { secret: newRecovery });
  assert.equal(dec.original_ext, 'sqlite');
  await assert.rejects(
    backupCrypto.decryptBackupFile(
      filepath, path.join(scratchDir, 'dec-old.sqlite'), { secret: ENC_PASSWORD }),
    /Wrong backup password/);
  recoveryKey = newRecovery;
});

test('machine key missing: loud failure, never silent plain', async () => {
  const keyPath = backupService.machineKeyPath();
  const saved = fs.readFileSync(keyPath);
  fs.unlinkSync(keyPath);
  try {
    const create = await api('/api/backups', { method: 'POST', body: { type: 'database' } });
    assert.equal(create.status, 500, JSON.stringify(create.json));
    assert.match(create.json.message, /machine key/i);
    const [rows] = await pool.query(
      "SELECT filename FROM backup_logs WHERE status = 'completed' ORDER BY id DESC LIMIT 1");
    assert.match(rows[0].filename, /\.enc$/, 'no new plain backup snuck in');
  } finally {
    fs.writeFileSync(keyPath, saved, { mode: 0o600 });
  }
  const ok = await api('/api/backups', { method: 'POST', body: { type: 'database' } });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.backup.encrypted, true);
});

test('disable: new backups plain, old encrypted still restorable', async () => {
  const badDisable = await api('/api/backups/encryption/disable', {
    method: 'POST', body: { password: 'not-the-password' },
  });
  assert.equal(badDisable.status, 422);

  const disable = await api('/api/backups/encryption/disable', {
    method: 'POST', body: { password: 'password' },
  });
  assert.equal(disable.status, 200, JSON.stringify(disable.json));
  assert.equal(disable.json.encryption.enabled, false);

  const create = await api('/api/backups', { method: 'POST', body: { type: 'database' } });
  assert.equal(create.json.backup.encrypted, false);

  const testRes = await api(`/api/backups/${encBackupId}/test-restore`, {
    method: 'POST', body: { encryption_secret: originalRecoveryKey },
  });
  assert.equal(testRes.json.result.ok, true, 'old encrypted backup still opens');
});
