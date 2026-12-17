// Self-lockout regression (audit 2026-12-17): the single-user delete
// refused deleting your own account, but bulk deactivate, PUT status,
// bulk assign_role, and PUT roles/permissions could deactivate or
// de-admin the sole admin — after which even reactivation returned
// 403 (permanent lockout). All self-targeting destructive changes now
// 422; unchanged self roles/permissions and other-user actions pass.
// Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3731;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `self-lockout-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token; let adminId; let otherId; let cashierRoleId;

async function api(pathname, { method = 'GET', body = null } = {}) {
  const h = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: resp.status, json };
}

before(async () => {
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env: process.env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env: process.env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok) break; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  assert.equal(resp.status, 200);
  token = (await resp.json()).token;
  const users = await api('/api/users?per_page=100');
  adminId = users.json.data.find((u) => u.email === 'admin@example.com').id;
  const created = await api('/api/users', {
    method: 'POST',
    body: { name: 'Lockout Probe', email: 'lockout-probe@test.local', password: 'password123' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 300));
  otherId = created.json.id;
  const roles = await api('/api/roles');
  cashierRoleId = roles.json.find((r) => /cashier/i.test(r.name))?.id
    || roles.json.find((r) => !/admin/i.test(r.name)).id;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('bulk deactivate/delete including self 422; other user still works', async () => {
  let r = await api('/api/users/bulk-action', { method: 'POST', body: { action: 'deactivate', user_ids: [adminId] } });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  r = await api('/api/users/bulk-action', { method: 'POST', body: { action: 'delete', user_ids: [adminId, otherId] } });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  // Admin still active and able to act on the other user.
  r = await api('/api/users/bulk-action', { method: 'POST', body: { action: 'deactivate', user_ids: [otherId] } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  r = await api('/api/users/bulk-action', { method: 'POST', body: { action: 'activate', user_ids: [otherId] } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
});

test('PUT self status inactive 422; self profile edit still saves', async () => {
  let r = await api(`/api/users/${adminId}`, { method: 'PUT', body: { status: 'inactive' } });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  r = await api(`/api/users/${adminId}`, { method: 'PUT', body: { name: 'Admin User', status: 'active' } });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
});

test('self role/permission stripping 422 via every route; unchanged passes', async () => {
  let r = await api(`/api/users/${adminId}/roles`, { method: 'PUT', body: { roles: [] } });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  r = await api(`/api/users/${adminId}`, { method: 'PUT', body: { roles: [cashierRoleId] } });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  r = await api('/api/users/bulk-action', {
    method: 'POST', body: { action: 'assign_role', user_ids: [adminId], role: cashierRoleId },
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  // Unchanged self roles (as the edit form re-sends them) must save.
  const me = await api(`/api/users/${adminId}`);
  const roleIds = (me.json.roles || []).map((x) => x.id);
  assert.ok(roleIds.length >= 1);
  r = await api(`/api/users/${adminId}/roles`, { method: 'PUT', body: { roles: roleIds } });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  // Other user's roles can still be changed.
  r = await api(`/api/users/${otherId}/roles`, { method: 'PUT', body: { roles: [cashierRoleId] } });
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
});

test('Admin system role cannot be renamed', async () => {
  const roles = await api('/api/roles');
  const adminRole = roles.json.find((x) => /^admin$/i.test(x.name));
  assert.ok(adminRole);
  const r = await api(`/api/roles/${adminRole.id}`, { method: 'PUT', body: { name: 'Renamed Admin' } });
  assert.equal(r.status, 422, JSON.stringify(r.json));
});
