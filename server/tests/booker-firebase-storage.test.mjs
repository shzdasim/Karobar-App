// Booker Firebase key storage (2026-12-16): packaged Electron runs from
// app.asar (a file), so saving the service-account key under __dirname
// died ENOTDIR on the shop PC. The key must land in KAROBAR_STORAGE_DIR.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `booker-firebase-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
delete process.env.BOOKER_FIREBASE_KEY_PATH;
delete process.env.BOOKER_FIREBASE_UI_KEY_PATH;

let bookerFirebase; let pool;

function fakeServiceAccount(projectId) {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    type: 'service_account',
    project_id: projectId,
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    client_email: `firebase-adminsdk@${projectId}.iam.gserviceaccount.com`,
  };
}

function fakeWebConfig(projectId) {
  return {
    apiKey: 'test-api-key',
    authDomain: `${projectId}.firebaseapp.com`,
    projectId,
    storageBucket: `${projectId}.firebasestorage.app`,
    messagingSenderId: '1234567890',
    appId: '1:1234567890:web:abcdef',
  };
}

before(async () => {
  ({ pool } = require('../src/db'));
  await pool.query(`CREATE TABLE IF NOT EXISTS booker_firebase_settings (
    id INTEGER PRIMARY KEY, project_id TEXT, client_email TEXT,
    web_config TEXT, last_tested_at TEXT, last_test_ok INTEGER,
    last_test_error TEXT, updated_at TEXT)`);
  bookerFirebase = require('../src/services/bookerFirebase');
});

after(async () => {
  await bookerFirebase.disconnectUiConfig().catch(() => {});
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

test('ui key path is inside KAROBAR_STORAGE_DIR, never the app bundle', () => {
  const p = bookerFirebase.uiKeyPath();
  assert.ok(p.startsWith(process.env.KAROBAR_STORAGE_DIR + path.sep), p);
  assert.ok(p.includes(`${path.sep}.private${path.sep}`), p);
});

test('save writes key file and warns on Android project mismatch', async () => {
  const status = await bookerFirebase.saveUiConfig({
    serviceAccount: fakeServiceAccount('karobar-app-de9cc'),
    webConfig: fakeWebConfig('karobar-app-de9cc'),
  });
  assert.ok(fs.existsSync(bookerFirebase.uiKeyPath()), 'key file saved');
  assert.match(status.warning || '', /karobar-app-399ae/);
  assert.match(status.warning || '', /will NOT reach this computer/);
});

test('matching Android project saves with no warning; disconnect removes key', async () => {
  const status = await bookerFirebase.saveUiConfig({
    serviceAccount: fakeServiceAccount('karobar-app-399ae'),
    webConfig: fakeWebConfig('karobar-app-399ae'),
  });
  assert.equal(status.warning, null);
  await bookerFirebase.disconnectUiConfig();
  assert.ok(!fs.existsSync(bookerFirebase.uiKeyPath()), 'key file removed');
});

test('concurrent ensureDb shares one init (boot watcher race regression)', async () => {
  // Cold state like packaged-app boot: key file on disk, no Admin
  // app yet. bookerWatcher + customerAppWatcher both ensureDb()
  // concurrently; before the fix the second init threw
  // 'app already exists' and teardown killed the winner, so the
  // customer order watcher never started after a restart.
  await bookerFirebase.disconnectUiConfig().catch(() => {});
  const keyPath = bookerFirebase.uiKeyPath();
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.writeFileSync(keyPath, JSON.stringify(
    fakeServiceAccount('karobar-app-399ae')), { mode: 0o600 });
  const [a, b] = await Promise.all([
    bookerFirebase.ensureDb(), bookerFirebase.ensureDb(),
  ]);
  assert.ok(a && b && a === b, 'both watchers get the same live db');
  assert.equal(bookerFirebase.getInitError(), null);
  assert.ok(bookerFirebase.getDb(), 'db survives concurrent ensure');
  await bookerFirebase.disconnectUiConfig();
});
