// Backup scheduler (fix #1, 2026-12-13): due/next-run logic, SQLite hot
// backup + integrity, restore-test, live restore preserving auth,
// retention prune, offsite copy + failure visibility.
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
const SERVER_PORT = 3441;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `backup-sched-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_UPLOAD_DIR = path.join(scratchDir, 'storage', 'uploads');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const backupService = require('../src/services/backupService.js');
const { pool } = require('../src/db.js');

let server;
let agent;
let bearer;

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

test('next-run logic: daily/weekly/monthly, strictly after', () => {
  const daily = { frequency: 'daily', time_of_day: '02:00' };
  assert.equal(backupService.nextRunAfter(daily, new Date(2026, 11, 13, 1, 0)).getDate(), 13);
  assert.equal(backupService.nextRunAfter(daily, new Date(2026, 11, 13, 2, 0)).getDate(), 14);
  assert.equal(backupService.nextRunAfter(daily, new Date(2026, 11, 13, 23, 0)).getDate(), 14);

  const weekly = { frequency: 'weekly', time_of_day: '03:30', day_of_week: 1 }; // Monday
  const nextWeekly = backupService.nextRunAfter(weekly, new Date(2026, 11, 13, 12, 0)); // Sunday
  assert.equal(nextWeekly.getDay(), 1);
  assert.equal(nextWeekly.getHours(), 3);

  const monthly = { frequency: 'monthly', time_of_day: '01:00', day_of_month: 1 };
  const nextMonthly = backupService.nextRunAfter(monthly, new Date(2026, 11, 13, 12, 0));
  assert.equal(nextMonthly.getMonth(), 0); // January
  assert.equal(nextMonthly.getDate(), 1);
});

test('due logic: disabled, future next, past next, legacy catch-up', () => {
  const now = new Date(2026, 11, 13, 9, 0);
  assert.equal(backupService.isDue({ is_automated: false, next_run_at: new Date(0).toISOString() }, now), false);
  assert.equal(backupService.isDue(
    { is_automated: true, next_run_at: new Date(now.getTime() + 3600000).toISOString() }, now), false);
  assert.equal(backupService.isDue(
    { is_automated: true, next_run_at: new Date(now.getTime() - 1000).toISOString() }, now), true);
  // Legacy: daily 02:00, last run yesterday 02:05 -> today's slot missed.
  assert.equal(backupService.isDue({
    is_automated: true, frequency: 'daily', time_of_day: '02:00', next_run_at: null,
    last_run_at: new Date(2026, 11, 12, 2, 5).toISOString(),
    created_at: new Date(2026, 10, 1).toISOString(),
  }, now), true);
  // Legacy: already ran today after the slot -> not due.
  assert.equal(backupService.isDue({
    is_automated: true, frequency: 'daily', time_of_day: '02:00', next_run_at: null,
    last_run_at: new Date(2026, 11, 13, 2, 5).toISOString(),
    created_at: new Date(2026, 10, 1).toISOString(),
  }, now), false);
});

test('schedule save persists next_run_at + offsite; run-now creates verified SQLite backup + offsite copy', async () => {
  const offsite = path.join(scratchDir, 'offsite');
  const save = await api('/api/backups/schedule', {
    method: 'POST',
    body: {
      is_automated: true, frequency: 'daily', time_of_day: '02:00', day_of_week: 0,
      day_of_month: 1, backup_type: 'full', retention_days: 30, max_backups_keep: 10,
      storage_destination: 'local', custom_backup_path: null,
      notify_on_failure: true, notification_email: null, offsite_path: offsite,
    },
  });
  assert.equal(save.status, 200, JSON.stringify(save.json));
  assert.ok(save.json.schedule.next_run_at, 'next_run_at persisted');
  assert.equal(save.json.schedule.offsite_path, offsite);

  const run = await api('/api/backups/run-now', { method: 'POST', body: {} });
  assert.equal(run.status, 200, JSON.stringify(run.json));
  const backup = run.json.backup;
  assert.match(backup.filename, /\.sqlite$/);
  assert.equal(backup.metadata.driver, 'sqlite');
  assert.equal(backup.metadata.integrity, 'ok');
  assert.ok(backup.metadata.sha256);
  assert.equal(backup.remote_status, 'success');
  assert.ok(fs.existsSync(path.join(offsite, backup.filename)), 'offsite copy exists');
  assert.equal(run.json.schedule.last_run_status, 'success');
  assert.ok(run.json.schedule.next_run_at);

  // Restore test proves the file healthy without touching live DB.
  const testRes = await api(`/api/backups/${backup.id}/test-restore`, { method: 'POST', body: {} });
  assert.equal(testRes.status, 200, JSON.stringify(testRes.json));
  assert.equal(testRes.json.result.ok, true);
  assert.equal(testRes.json.result.integrity, 'ok');
  assert.equal(testRes.json.result.checksum_matches, true);
  assert.ok(testRes.json.result.users >= 1);

  // Download serves the sqlite file.
  const dl = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/backups/${backup.id}/download`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  assert.equal(dl.status, 200);
  const bytes = Buffer.from(await dl.arrayBuffer());
  assert.ok(bytes.subarray(0, 15).toString('utf8').startsWith('SQLite format 3'));
});

test('scheduler tick runs when due, skips when not due', async () => {
  await pool.query('UPDATE backup_schedules SET next_run_at = ?',
    [new Date(Date.now() + 3600000).toISOString()]);
  const notDue = await backupService.runScheduledBackup(pool);
  assert.equal(notDue.ran, false);

  await pool.query('UPDATE backup_schedules SET next_run_at = ?',
    [new Date(Date.now() - 1000).toISOString()]);
  const due = await backupService.runScheduledBackup(pool);
  assert.equal(due.ran, true, JSON.stringify(due));
  assert.ok(due.backup);
  assert.ok(new Date(due.next_run_at) > new Date());
});

test('retention prune: old automated deleted, newest + manual survive', async () => {
  const dir = backupService.defaultBackupDir();
  fs.mkdirSync(dir, { recursive: true });
  const mk = async (name, automated, daysAgo) => {
    fs.writeFileSync(path.join(dir, name), 'x');
    const created = new Date(Date.now() - daysAgo * 86400000).toISOString();
    const [ins] = await pool.query(
      `INSERT INTO backup_logs (filename, type, size, path, metadata, is_automated, status, created_at)
       VALUES (?, 'full', 1, ?, '{}', ?, 'completed', ?)`, [name, name, automated, created]);
    return ins.insertId;
  };
  const oldAuto = await mk('backup-old-auto.sqlite', 1, 90);
  const oldManual = await mk('backup-old-manual.sqlite', 0, 90);
  const schedule = await backupService.getScheduleRow(pool);
  const pruned = await backupService.pruneRetention(pool, schedule);
  assert.ok(pruned >= 1);
  const [gone] = await pool.query('SELECT id FROM backup_logs WHERE id = ?', [oldAuto]);
  const [kept] = await pool.query('SELECT id FROM backup_logs WHERE id = ?', [oldManual]);
  assert.equal(gone.length, 0, 'old automated pruned');
  assert.equal(kept.length, 1, 'manual never auto-deleted');
  assert.ok(!fs.existsSync(path.join(dir, 'backup-old-auto.sqlite')));
});

test('failure handling: bad destination records failed status + error', async () => {
  const blocker = path.join(scratchDir, 'blocker-file');
  fs.writeFileSync(blocker, 'not a directory');
  await pool.query(
    `UPDATE backup_schedules SET storage_destination = 'custom_folder', custom_backup_path = ?`,
    [path.join(blocker, 'sub')]);
  const result = await backupService.runScheduledBackup(pool, { force: true });
  assert.ok(result.error, 'run reports error');
  const schedule = await backupService.getScheduleRow(pool);
  assert.equal(schedule.last_run_status, 'failed');
  assert.ok(schedule.last_error_message);
  assert.ok(schedule.next_run_at, 'next attempt still scheduled');
  const [failed] = await pool.query(
    "SELECT id FROM backup_logs WHERE status = 'failed' ORDER BY id DESC LIMIT 1");
  assert.equal(failed.length, 1, 'failed row recorded');

  // Restore sane destination for later tests.
  await pool.query(
    `UPDATE backup_schedules SET storage_destination = 'local', custom_backup_path = NULL`);
});

test('offsite failure keeps local backup, marks remote failed', async () => {
  const blocker = path.join(scratchDir, 'offsite-blocker');
  fs.writeFileSync(blocker, 'x');
  const backup = await backupService.createBackup(pool, {
    type: 'database', isAutomated: false, offsitePath: path.join(blocker, 'sub'),
  });
  assert.equal(backup.status, 'completed');
  assert.equal(backup.remote_status, 'failed');
  assert.ok(backup.remote_error);
  assert.ok(fs.existsSync(backupService.resolveBackupPath(backup.path)));
});

test('manual backup + live restore preserves auth and rewinds data', async () => {
  const create = await api('/api/backups', { method: 'POST', body: { type: 'full' } });
  assert.equal(create.status, 201, JSON.stringify(create.json));
  const backupId = create.json.backup.id;

  // Marker written after the backup must vanish on restore.
  await pool.query("INSERT INTO categories (name) VALUES ('RESTORE-MARKER-CAT')");
  const restore = await api(`/api/backups/${backupId}/restore`, {
    method: 'POST', body: { password: 'password' },
  });
  assert.equal(restore.status, 200, JSON.stringify(restore.json));
  const [marker] = await pool.query("SELECT id FROM categories WHERE name = 'RESTORE-MARKER-CAT'");
  assert.equal(marker.length, 0, 'data rewound to backup');

  // Session token survived the restore.
  const stats = await api('/api/backups/stats');
  assert.equal(stats.status, 200, JSON.stringify(stats.json));
  assert.ok(stats.json.schedule.next_run_at || stats.json.schedule.is_automated === false);
});

test('upload validate accepts SQLite backup, rejects garbage', async () => {
  const create = await api('/api/backups', { method: 'POST', body: { type: 'database' } });
  assert.equal(create.status, 201);
  const file = backupService.resolveBackupPath(create.json.backup.path);
  const b64 = fs.readFileSync(file).toString('base64');
  const ok = await api('/api/backups/upload/validate', {
    method: 'POST', body: { filename: 'x.sqlite', content_base64: b64 },
  });
  assert.equal(ok.json.valid, true, JSON.stringify(ok.json));
  assert.equal(ok.json.kind, 'sqlite');

  const bad = await api('/api/backups/upload/validate', {
    method: 'POST', body: { filename: 'x.sql', sql: 'hello world, not a dump' },
  });
  assert.equal(bad.json.valid, false);
});
