import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

test('seed + migrations carry Lane D permissions', () => {
  const PERMISSIONS = [...read('server/src/seed.js').matchAll(/"([a-z0-9_.-]+)",/g)].map((m) => m[1]);
  for (const p of ['setting.view', 'setting.update', 'backup.view', 'backup.create',
    'backup.restore', 'backup.delete', 'backup.upload', 'backup.download',
    'brand.view', 'category.view', 'supplier.view', 'sale-return.view',
    'purchase-return.view', 'stock-adjustment.update']) {
    assert.ok(PERMISSIONS.includes(p), `seed missing ${p}`);
  }
  for (const dir of ['server/migrations', 'server/migrations-sqlite']) {
    const sql = read(`${dir}/2026-12-21-lane-d-permissions.sql`);
    assert.match(sql, /backup\.download/);
    assert.match(sql, /setting\.view/);
  }
});

test('frontend uses canonical setting.* (no settings.view)', () => {
  for (const f of ['resources/js/components/ProtectedRoute.jsx',
    'resources/js/components/TopNavigation.jsx',
    'resources/js/components/PageSearchModal.jsx',
    'resources/js/pages/Setting.jsx']) {
    assert.doesNotMatch(read(f), /"settings\.view"|canFor\("settings"\)/, f);
  }
});

test('backup upload accepts multipart large file; download needs backup.download', () => {
  assert.match(read('server/src/multipart.js'), /\/api\/backups\/upload/);
  const routes = read('server/src/routes/backups.js');
  assert.match(routes, /backupUploadPayload/);
  assert.match(routes, /requirePerm\('backup\.download'\)/);
});

test('foreign SQLite file is not a Karobar backup', () => {
  const tmp = path.join(os.tmpdir(), `lane-d-foreign-${process.pid}.sqlite`);
  const db = new DatabaseSync(tmp);
  db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
  db.close();
  try {
    const { inspectSqliteBackup } = require('../src/services/backupService.js');
    const info = inspectSqliteBackup(tmp);
    assert.equal(info.integrity, 'ok');
    assert.ok(info.missing_tables.includes('users'));
    assert.ok(info.missing_tables.includes('sale_invoices'));
  } finally {
    fs.unlinkSync(tmp);
  }
});

test('direct_permissions exposed; UserForm binds direct only', () => {
  assert.match(read('server/src/auth.js'), /direct_permissions/);
  assert.match(read('resources/js/pages/users/UserForm.jsx'), /direct_permissions \?\? initial\.permissions/);
});

test('last-admin + role-sync guards present', () => {
  const users = read('server/src/routes/users.js');
  assert.match(users, /removesLastAdmin/);
  assert.match(users, /role\.sync\.permissions/);
  assert.match(users, /Cannot deactivate the last active Admin/);
});
