// Watcher service backend identity (2026-12-19): /api/system/version
// carries watcher_service (KAROBAR_WATCHER_SERVICE env), a truncated
// sha256 db_fingerprint of SQLITE_PATH (never the path itself), pid
// and started_at; connect-info carries watcher_service.attached from
// the same env flag. No live DB/service needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const appUpdate = require('../src/routes/appUpdate.js');
const { watcherIdentity, isWatcherServiceEnv, dbFingerprint } = appUpdate;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('env flag: 1/true/yes/on (any case) true, everything else false', () => {
  for (const v of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) {
    assert.equal(isWatcherServiceEnv({ KAROBAR_WATCHER_SERVICE: v }), true, v);
  }
  for (const v of [undefined, '', '0', 'false', 'no', 'off', '2']) {
    assert.equal(isWatcherServiceEnv({ KAROBAR_WATCHER_SERVICE: v }), false, String(v));
  }
});

test('db_fingerprint: first 16 hex of sha256(resolved SQLITE_PATH), path never leaked', () => {
  const sqlitePath = path.join(ROOT, 'server', 'some-shop.sqlite');
  const expected = crypto.createHash('sha256')
    .update(path.resolve(sqlitePath)).digest('hex').slice(0, 16);
  assert.equal(dbFingerprint({ SQLITE_PATH: sqlitePath }), expected);
  assert.match(dbFingerprint({ SQLITE_PATH: sqlitePath }), /^[0-9a-f]{16}$/);
  // Different database file -> different fingerprint (shell must not
  // attach to a service serving another shop's DB).
  assert.notEqual(
    dbFingerprint({ SQLITE_PATH: sqlitePath }),
    dbFingerprint({ SQLITE_PATH: path.join(ROOT, 'server', 'other.sqlite') }));
  // Default path fingerprints too; MySQL has no SQLite file -> null.
  assert.match(dbFingerprint({}), /^[0-9a-f]{16}$/);
  assert.equal(dbFingerprint({ DB_DRIVER: 'mysql', SQLITE_PATH: sqlitePath }), null);
});

test('watcherIdentity: bool + fingerprint + pid + stable started_at', () => {
  const a = watcherIdentity({ KAROBAR_WATCHER_SERVICE: '1', SQLITE_PATH: '/tmp/x.sqlite' });
  const b = watcherIdentity({ KAROBAR_WATCHER_SERVICE: '1', SQLITE_PATH: '/tmp/x.sqlite' });
  assert.equal(a.watcher_service, true);
  assert.equal(a.pid, process.pid);
  assert.equal(a.started_at, b.started_at, 'started_at stable across calls');
  assert.ok(Date.parse(a.started_at) <= Date.now());
  assert.ok(Date.parse(a.started_at) > Date.now() - process.uptime() * 1000 - 5000);
  assert.equal(watcherIdentity({}).watcher_service, false);
});

test('GET /api/system/version serves the identity fields live from env', async () => {
  const express = require('express');
  const app = express();
  app.use('/api', appUpdate);
  const server = app.listen(0, '127.0.0.1');
  const prevFlag = process.env.KAROBAR_WATCHER_SERVICE;
  const prevPath = process.env.SQLITE_PATH;
  try {
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address();
    process.env.KAROBAR_WATCHER_SERVICE = '1';
    process.env.SQLITE_PATH = path.join(ROOT, 'server', 'identity-test.sqlite');
    const res = await fetch(`http://127.0.0.1:${port}/api/system/version`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.watcher_service, true);
    assert.equal(body.db_fingerprint, dbFingerprint(process.env));
    assert.equal(body.pid, process.pid);
    assert.ok(Date.parse(body.started_at) <= Date.now());
    assert.ok(!JSON.stringify(body).includes('identity-test.sqlite'),
      'raw DB path never in the public version payload');

    delete process.env.KAROBAR_WATCHER_SERVICE;
    const res2 = await fetch(`http://127.0.0.1:${port}/api/system/version`);
    assert.equal((await res2.json()).watcher_service, false,
      'fallback backend reports watcher_service=false');
  } finally {
    if (prevFlag === undefined) delete process.env.KAROBAR_WATCHER_SERVICE;
    else process.env.KAROBAR_WATCHER_SERVICE = prevFlag;
    if (prevPath === undefined) delete process.env.SQLITE_PATH;
    else process.env.SQLITE_PATH = prevPath;
    server.close();
  }
});

test('connect-info reports watcher_service.attached from the same flag', () => {
  const src = fs.readFileSync(
    path.join(ROOT, 'server/src/routes/customerApp.js'), 'utf8');
  assert.match(src, /watcher_service:\s*\{\s*attached: isWatcherServiceEnv\(\),?\s*\}/);
  assert.match(src, /require\('\.\/appUpdate'\)/,
    'single env-flag definition shared with the version route');
});
