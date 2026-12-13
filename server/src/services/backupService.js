// Backup engine + scheduler (fix #1, 2026-12-13).
//
// Before this, the Backups page had schedule settings but nothing ever
// fired them, retention never purged, and backups were mysqldump-only —
// while the shipped Electron app runs SQLite, so the Backups page could
// not back up the real shop database at all.
//
// Now:
// - SQLite (shipped): hot snapshot via VACUUM INTO (consistent under WAL,
//   safe while the shop is billing), integrity_check on the snapshot,
//   SHA-256 recorded, restore swaps the file with auth/backup rows
//   preserved (same contract as the MySQL restore).
// - MySQL (legacy/dev): mysqldump as before + dump validation + SHA-256.
// - Scheduler: in-process tick (30 s) started from index.js. Computes the
//   next run from frequency/time, persists next_run_at, catches up a
//   missed run once when the app opens late (PC off at 02:00 -> backup
//   on morning boot), records last run/status/error, prunes retention,
//   and emails on failure when configured. Failure is visible on the
//   Backups page (status + error + toast), never silent.
// - Optional offsite copy: second folder (USB / synced drive) copied and
//   checksum-verified after the primary backup; a failed copy marks
//   remote_status=failed but never loses the local backup.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const DRIVER = (process.env.DB_DRIVER || 'sqlite').toLowerCase();
const TYPE_LABELS = { full: 'Full Backup', database: 'Database Only', settings: 'Settings Only' };

function defaultBackupDir() {
  if (process.env.KAROBAR_BACKUP_DIR) return process.env.KAROBAR_BACKUP_DIR;
  if (process.env.KAROBAR_STORAGE_DIR) return path.join(process.env.KAROBAR_STORAGE_DIR, 'backups');
  return path.join(os.homedir(), 'workspace', 'karobar-backups');
}

function sqlitePath() {
  return process.env.SQLITE_PATH || path.join(__dirname, '..', '..', 'karobar.sqlite');
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${Math.round((bytes / Math.pow(1024, i)) * 100) / 100} ${units[i]}`;
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

// DB timestamps are UTC-naive ('YYYY-MM-DD HH:MM:SS' from CURRENT_TIMESTAMP /
// datetime('now')); our own writes are ISO-Z. Parse both as UTC.
function parseDbDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const s = String(value).trim();
  const d = /Z$|[+-]\d{2}:?\d{2}$/.test(s) ? new Date(s) : new Date(`${s.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function parseTimeOfDay(value) {
  const m = String(value || '02:00').match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : { hour: 2, minute: 0 };
}

// The scheduled instant on/after `from` (local shop time). Strictly after
// `from` so a just-finished run schedules the next slot, not itself.
function nextRunAfter(schedule, from = new Date()) {
  const { hour, minute } = parseTimeOfDay(schedule.time_of_day);
  const at = (base) => {
    const d = new Date(base);
    d.setHours(hour, minute, 0, 0);
    return d;
  };
  const freq = schedule.frequency || 'daily';
  if (freq === 'weekly') {
    const dow = Math.min(6, Math.max(0, Number(schedule.day_of_week ?? 0)));
    for (let add = 0; add <= 7; add += 1) {
      const base = new Date(from); base.setDate(base.getDate() + add);
      if (base.getDay() !== dow) continue;
      const candidate = at(base);
      if (candidate > from) return candidate;
    }
  } else if (freq === 'monthly') {
    const dom = Math.min(28, Math.max(1, Number(schedule.day_of_month ?? 1)));
    for (let add = 0; add <= 1; add += 1) {
      const base = new Date(from.getFullYear(), from.getMonth() + add, dom);
      const candidate = at(base);
      if (candidate > from) return candidate;
    }
  }
  const today = at(from);
  if (today > from) return today;
  const tomorrow = new Date(from); tomorrow.setDate(tomorrow.getDate() + 1);
  return at(tomorrow);
}

// Most recent scheduled instant at or before `now` (for catch-up detection).
function lastScheduledAtOrBefore(schedule, now = new Date()) {
  const next = nextRunAfter(schedule, now);
  const prev = new Date(next);
  if (schedule.frequency === 'weekly') prev.setDate(prev.getDate() - 7);
  else if (schedule.frequency === 'monthly') prev.setMonth(prev.getMonth() - 1);
  else prev.setDate(prev.getDate() - 1);
  return prev;
}

function isDue(schedule, now = new Date()) {
  if (!schedule || !schedule.is_automated) return false;
  const next = parseDbDate(schedule.next_run_at);
  if (next) return now >= next;
  // Legacy schedule saved before next_run_at existed: catch up once if the
  // last scheduled slot passed without a run after it.
  const slot = lastScheduledAtOrBefore(schedule, now);
  const lastRun = parseDbDate(schedule.last_run_at);
  if (lastRun) return lastRun < slot;
  const created = parseDbDate(schedule.created_at);
  return Boolean(created && created < slot);
}

async function sha256File(filepath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(filepath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return hash.digest('hex');
}

// Open a SQLite file read-only and prove it is a healthy Karobar DB.
function inspectSqliteBackup(filepath) {
  const { DatabaseSync } = require('node:sqlite');
  const head = Buffer.alloc(16);
  const fd = fs.openSync(filepath, 'r');
  try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
  if (!head.toString('utf8').startsWith('SQLite format 3')) {
    throw new Error('File is not a SQLite database backup.');
  }
  const db = new DatabaseSync(filepath, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map((r) => Object.values(r)[0]);
    const tables = db.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    ).get().n;
    const has = (t) => Boolean(db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t));
    const count = (t) => (has(t) ? Number(db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n) : null);
    return {
      integrity: integrity.length === 1 && integrity[0] === 'ok' ? 'ok' : integrity.join('; ').slice(0, 500),
      tables: Number(tables),
      users: count('users'),
      sale_invoices: count('sale_invoices'),
      products: count('products'),
    };
  } finally {
    db.close();
  }
}

function validateSqlDump(sql) {
  const errors = [];
  if (!sql || typeof sql !== 'string' || sql.trim().length < 10) errors.push('Backup file is empty.');
  const head = sql ? sql.slice(0, 200000) : '';
  if (head.startsWith('SQLite format 3') || head.includes('\0')) {
    errors.push('File does not look like a MySQL dump (binary or SQLite file detected).');
    return { valid: false, errors };
  }
  if (!/CREATE TABLE|INSERT INTO|mysqldump/i.test(head)) {
    errors.push('File does not look like a MySQL dump (no CREATE TABLE or INSERT statements found).');
  }
  return { valid: errors.length === 0, errors };
}

function assertSafeBackupDirectory(p) {
  if (!p || typeof p !== 'string') throw new Error('Please enter a valid folder path.');
  if (!path.isAbsolute(p)) throw new Error('Backup path must be an absolute path.');
  if (p.split(path.sep).includes('..')) throw new Error('Backup path must not contain "..".');
  const blocked = ['/etc', '/usr', '/bin', '/sbin', '/proc', '/sys', '/boot', '/var/run'];
  if (blocked.some((b) => p === b || p.startsWith(b + path.sep))) {
    throw new Error('Backup path must not point at a system directory.');
  }
}

// --- schema: next_run_at + offsite_path (migrations ship too; this runtime
// ensure covers DBs restored from older backups) ---
let columnsEnsured = false;
async function ensureScheduleColumns(pool) {
  if (columnsEnsured) return;
  const wanted = [
    ['next_run_at', DRIVER === 'mysql' ? 'DATETIME NULL' : 'TEXT NULL'],
    ['offsite_path', 'VARCHAR(500) NULL'],
  ];
  for (const [col, def] of wanted) {
    try {
      if (DRIVER === 'mysql') {
        const [rows] = await pool.query(
          `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'backup_schedules' AND COLUMN_NAME = ?`, [col]);
        if (!Number(rows[0].n)) await pool.query(`ALTER TABLE backup_schedules ADD COLUMN ${col} ${def}`);
      } else {
        const [rows] = await pool.query('PRAGMA table_info(backup_schedules)');
        if (rows.length && !rows.some((r) => r.name === col)) {
          await pool.query(`ALTER TABLE backup_schedules ADD COLUMN ${col} ${def}`);
        }
      }
    } catch (e) {
      if (!/duplicate column|already exists/i.test(e.message)) throw e;
    }
  }
  columnsEnsured = true;
}

function parseSchedule(row) {
  if (!row) return null;
  const out = { ...row };
  out.is_automated = Boolean(out.is_automated);
  out.notify_on_failure = Boolean(out.notify_on_failure);
  if (typeof out.destination_config === 'string') {
    try { out.destination_config = JSON.parse(out.destination_config); } catch { out.destination_config = []; }
  }
  // Next run is always derivable; expose it even for legacy rows.
  const next = parseDbDate(out.next_run_at);
  out.next_run_at = out.is_automated
    ? (next ? next.toISOString() : nextRunAfter(out, new Date()).toISOString())
    : null;
  const last = parseDbDate(out.last_run_at);
  out.last_run_at = last ? last.toISOString() : null;
  return out;
}

async function getScheduleRow(pool) {
  await ensureScheduleColumns(pool);
  const [rows] = await pool.query('SELECT * FROM backup_schedules ORDER BY id LIMIT 1');
  if (rows.length) return parseSchedule(rows[0]);
  const defaults = {
    is_automated: 0, frequency: 'daily', time_of_day: '02:00', day_of_week: 0, day_of_month: 1,
    backup_type: 'full', retention_days: 30, max_backups_keep: 10, custom_backup_path: null,
    storage_destination: 'local', destination_config: '[]', notify_on_failure: 1,
    notification_email: null, last_run_status: 'none', next_run_at: null, offsite_path: null,
  };
  const [ins] = await pool.query(
    `INSERT INTO backup_schedules
       (is_automated, frequency, time_of_day, day_of_week, day_of_month, backup_type,
        retention_days, max_backups_keep, custom_backup_path, storage_destination,
        destination_config, notify_on_failure, notification_email, last_run_status,
        next_run_at, offsite_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    Object.values(defaults));
  const [fresh] = await pool.query('SELECT * FROM backup_schedules WHERE id = ? LIMIT 1', [ins.insertId]);
  return parseSchedule(fresh[0]);
}

function publicBackup(row) {
  if (!row) return null;
  const out = { ...row };
  if (typeof out.metadata === 'string') {
    try { out.metadata = JSON.parse(out.metadata); } catch { out.metadata = null; }
  } else if (out.metadata === null || out.metadata === undefined) {
    out.metadata = null;
  }
  out.type_label = TYPE_LABELS[out.type] || (out.type ? out.type[0].toUpperCase() + out.type.slice(1) : null);
  out.formatted_size = formatBytes(Number(out.size || 0));
  out.is_automated = Boolean(out.is_automated);
  out.remote_status = out.remote_status || 'skipped';
  return out;
}

function resolveBackupPath(storedPath) {
  return path.resolve(defaultBackupDir(), String(storedPath || ''));
}

async function uniqueFilepath(dir, filename) {
  let candidate = path.join(dir, filename);
  if (!fs.existsSync(candidate)) return candidate;
  const ext = path.extname(filename);
  const base = filename.slice(0, filename.length - ext.length);
  for (let i = 2; i < 100; i += 1) {
    candidate = path.join(dir, `${base}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Could not find a free backup filename.');
}

function mysqlArgs(extra = []) {
  const args = [`--socket=${process.env.DB_SOCKET || '/var/run/mysqld/mysqld.sock'}`,
    `-u${process.env.DB_USER || 'root'}`];
  if (process.env.DB_PASSWORD) args.push(`-p${process.env.DB_PASSWORD}`);
  return [...args, ...extra];
}

async function writeDatabaseSnapshot(pool, type, filepath) {
  if (DRIVER === 'mysql') {
    const { stdout } = await execFileAsync('mysqldump',
      [...mysqlArgs(), '--single-transaction', '--routines', '--triggers', process.env.DB_NAME || 'karobar'],
      { maxBuffer: 1024 * 1024 * 512 });
    const check = validateSqlDump(stdout);
    if (!check.valid) throw new Error(`mysqldump output failed validation: ${check.errors.join(' ')}`);
    await fs.promises.writeFile(filepath, stdout, 'utf8');
    const [[{ n }]] = await pool.query(
      'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()');
    return { driver: 'mysql', integrity: 'dump-validated', tables: Number(n) };
  }
  // SQLite hot snapshot. VACUUM INTO is atomic and consistent under WAL;
  // write to a temp name first so a crash never leaves a half file that
  // looks like a finished backup.
  const tmp = `${filepath}.tmp-${process.pid}`;
  try { await fs.promises.unlink(tmp); } catch { /* fresh */ }
  const raw = pool.__sqlite && pool.__sqlite.raw();
  if (!raw) throw new Error('SQLite driver handle unavailable for backup.');
  raw.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
  const info = inspectSqliteBackup(tmp);
  if (info.integrity !== 'ok') {
    try { await fs.promises.unlink(tmp); } catch { /* gone */ }
    throw new Error(`Backup integrity check failed: ${info.integrity}`);
  }
  await fs.promises.rename(tmp, filepath);
  return { driver: 'sqlite', ...info, source: path.basename(sqlitePath()) };
}

// Create a backup row + file. Throws (with err.backup = failed row) on error.
async function createBackup(pool, { type = 'full', userId = null, isAutomated = false,
  customBackupPath = null, offsitePath = null, retentionDays = null } = {}) {
  const dir = customBackupPath || defaultBackupDir();
  const ext = type === 'settings' ? 'json' : (DRIVER === 'mysql' ? 'sql' : 'sqlite');
  const filename = `backup-${stamp()}-${crypto.randomBytes(2).toString('hex')}-${type}.${ext}`;
  let filepath = path.join(dir, filename);
  const storedPath = dir === defaultBackupDir() ? filename : filepath;
  let metadata = { type };
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    filepath = await uniqueFilepath(dir, filename);
    if (type === 'settings') {
      const [settings] = await pool.query('SELECT * FROM settings ORDER BY id');
      const [themes] = await pool.query('SELECT * FROM theme_settings ORDER BY id');
      const payload = JSON.stringify(
        { type: 'settings', exported_at: new Date().toISOString(), settings, theme_settings: themes }, null, 2);
      await fs.promises.writeFile(filepath, payload, 'utf8');
      metadata = { type, driver: DRIVER, integrity: 'json', settings_count: settings.length, theme_settings_count: themes.length };
    } else {
      metadata = { type, ...(await writeDatabaseSnapshot(pool, type, filepath)) };
    }
    metadata.sha256 = await sha256File(filepath);
    const finalFilename = path.basename(filepath);
    const finalStoredPath = dir === defaultBackupDir() ? finalFilename : filepath;
    const size = (await fs.promises.stat(filepath)).size;

    // Optional offsite copy (second folder). Verified by checksum; a
    // failure is recorded loudly but keeps the local backup.
    let remoteStatus = 'skipped';
    let remotePath = null;
    let remoteError = null;
    if (offsitePath) {
      try {
        assertSafeBackupDirectory(offsitePath);
        await fs.promises.mkdir(offsitePath, { recursive: true });
        const target = await uniqueFilepath(offsitePath, filename);
        await fs.promises.copyFile(filepath, target);
        const copiedHash = await sha256File(target);
        if (copiedHash !== metadata.sha256) throw new Error('Offsite copy checksum mismatch.');
        remoteStatus = 'success';
        remotePath = target;
        metadata.offsite = { path: target, status: 'success', sha256: copiedHash };
      } catch (e) {
        remoteStatus = 'failed';
        remoteError = e.message;
        metadata.offsite = { path: offsitePath, status: 'failed', error: e.message };
      }
    }

    const expiresAt = retentionDays
      ? new Date(Date.now() + Number(retentionDays) * 86400000).toISOString() : null;
    const [ins] = await pool.query(
      `INSERT INTO backup_logs
         (filename, type, size, path, metadata, created_by, is_automated, storage_destination,
          remote_path, remote_status, remote_error, status, error_message, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', NULL, ?)`,
      [finalFilename, type, size, finalStoredPath, JSON.stringify(metadata), userId ? String(userId) : null,
       isAutomated ? 1 : 0, customBackupPath ? 'custom_folder' : 'local',
       remotePath, remoteStatus, remoteError, expiresAt]);
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [ins.insertId]);
    return publicBackup(rows[0]);
  } catch (e) {
    try { await fs.promises.unlink(filepath); } catch { /* already gone */ }
    const [ins] = await pool.query(
      `INSERT INTO backup_logs
         (filename, type, size, path, metadata, created_by, is_automated, storage_destination,
          remote_status, status, error_message)
       VALUES (?, ?, 0, ?, ?, ?, ?, 'local', 'skipped', 'failed', ?)`,
      [filename, type, storedPath, JSON.stringify(metadata), userId ? String(userId) : null,
       isAutomated ? 1 : 0, e.message]);
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [ins.insertId]);
    const err = new Error(`Failed to create backup: ${e.message}`);
    err.backup = publicBackup(rows[0]);
    throw err;
  }
}

// Retention: automated backups only; manual backups are never auto-deleted.
// Keep the newest max_backups_keep and anything inside retention_days; the
// single newest automated backup always survives.
async function pruneRetention(pool, schedule, now = new Date()) {
  const retentionDays = Math.max(1, Number(schedule.retention_days || 30));
  const maxKeep = Math.max(1, Number(schedule.max_backups_keep || 10));
  const [rows] = await pool.query(
    `SELECT * FROM backup_logs WHERE is_automated = 1 AND status IN ('completed', 'restored')
      ORDER BY created_at DESC, id DESC`);
  const cutoff = now.getTime() - retentionDays * 86400000;
  let pruned = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (i === 0) continue; // newest always survives
    const created = parseDbDate(rows[i].created_at);
    const tooOld = created && created.getTime() < cutoff;
    const tooMany = i >= maxKeep;
    if (!tooOld && !tooMany) continue;
    const backup = publicBackup(rows[i]);
    try { await fs.promises.unlink(resolveBackupPath(backup.path)); } catch { /* gone */ }
    const offsite = backup.metadata && backup.metadata.offsite && backup.metadata.offsite.path;
    if (offsite && backup.metadata.offsite.status === 'success') {
      try { await fs.promises.unlink(offsite); } catch { /* gone */ }
    }
    await pool.query('DELETE FROM backup_logs WHERE id = ?', [backup.id]);
    pruned += 1;
  }
  return pruned;
}

let running = false;

// One scheduler tick / forced run. Returns { ran, backup?, pruned?, error?, next_run_at }.
async function runScheduledBackup(pool, { now = new Date(), force = false, userId = null } = {}) {
  if (running) return { ran: false, reason: 'already-running' };
  const schedule = await getScheduleRow(pool);
  if (!force && !isDue(schedule, now)) {
    return { ran: false, reason: 'not-due', next_run_at: schedule.next_run_at };
  }
  running = true;
  try {
    const backup = await createBackup(pool, {
      type: schedule.backup_type || 'full',
      userId,
      isAutomated: true,
      customBackupPath: schedule.storage_destination === 'custom_folder' ? schedule.custom_backup_path : null,
      offsitePath: schedule.offsite_path || null,
      retentionDays: schedule.retention_days,
    });
    const next = schedule.is_automated ? nextRunAfter(schedule, now).toISOString() : null;
    const warning = backup.remote_status === 'failed'
      ? `Offsite copy failed: ${backup.remote_error || 'unknown error'}` : null;
    await pool.query(
      `UPDATE backup_schedules SET last_run_at = ?, last_run_status = 'success',
         last_error_message = ?, next_run_at = ? WHERE id = ?`,
      [now.toISOString(), warning, next, schedule.id]);
    const pruned = await pruneRetention(pool, schedule, now).catch((e) => {
      console.error('[backup] retention prune failed:', e.message);
      return 0;
    });
    console.log(`[backup] scheduled backup ${backup.filename} completed (${backup.formatted_size})`
      + `${warning ? ` — ${warning}` : ''}${pruned ? `, pruned ${pruned}` : ''}`);
    return { ran: true, backup, pruned, warning, next_run_at: next, schedule: await getScheduleRow(pool) };
  } catch (e) {
    const next = schedule.is_automated ? nextRunAfter(schedule, now).toISOString() : null;
    await pool.query(
      `UPDATE backup_schedules SET last_run_at = ?, last_run_status = 'failed',
         last_error_message = ?, next_run_at = ? WHERE id = ?`,
      [now.toISOString(), e.message, next, schedule.id]).catch(() => {});
    console.error('[backup] scheduled backup FAILED:', e.message);
    if (schedule.notify_on_failure && schedule.notification_email) {
      try {
        const { sendMail } = require('./mailer');
        await sendMail({
          to: schedule.notification_email,
          subject: 'Karobar App — scheduled backup failed',
          text: `The automated backup failed at ${now.toISOString()}.\n\n${e.message}\n\n`
            + 'Open Backups in Karobar App to see the status and run a manual backup.',
        });
      } catch (mailErr) {
        console.error('[backup] failure email could not be sent:', mailErr.message);
      }
    }
    return { ran: true, error: e.message, backup: e.backup || null, next_run_at: next, schedule: await getScheduleRow(pool) };
  } finally {
    running = false;
  }
}

let timer = null;
function startBackupScheduler(pool, { intervalMs = 30000 } = {}) {
  if (timer) return timer;
  const tick = () => {
    runScheduledBackup(pool).catch((e) => console.error('[backup] scheduler tick failed:', e.message));
  };
  // First tick shortly after boot = catch-up for a missed slot.
  const boot = setTimeout(tick, 5000);
  if (boot.unref) boot.unref();
  timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
  return timer;
}

function stopBackupScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
}

// Restore-test: prove a backup file opens and is healthy WITHOUT touching
// the live database. Result is stored on the backup row's metadata.
async function testRestoreBackup(pool, backupRow) {
  const backup = publicBackup(backupRow);
  const filepath = resolveBackupPath(backup.path);
  await fs.promises.access(filepath, fs.constants.R_OK);
  let result;
  if (backup.type === 'settings') {
    const payload = JSON.parse(await fs.promises.readFile(filepath, 'utf8'));
    result = {
      ok: Array.isArray(payload.settings),
      kind: 'settings-json',
      settings_count: Array.isArray(payload.settings) ? payload.settings.length : 0,
    };
  } else if (DRIVER === 'mysql' || /\.sql$/i.test(backup.filename)) {
    const sql = await fs.promises.readFile(filepath, 'utf8');
    const check = validateSqlDump(sql);
    result = { ok: check.valid, kind: 'mysql-dump', errors: check.errors,
      note: 'Dump validated; full restore-test needs a scratch MySQL database.' };
  } else {
    const tmp = path.join(os.tmpdir(), `karobar-restore-test-${process.pid}-${Date.now()}.sqlite`);
    try {
      await fs.promises.copyFile(filepath, tmp);
      const info = inspectSqliteBackup(tmp);
      const sha256 = await sha256File(filepath);
      result = {
        ok: info.integrity === 'ok',
        kind: 'sqlite',
        ...info,
        sha256,
        checksum_matches: backup.metadata && backup.metadata.sha256
          ? backup.metadata.sha256 === sha256 : null,
      };
    } finally {
      try { await fs.promises.unlink(tmp); } catch { /* gone */ }
    }
  }
  result.tested_at = new Date().toISOString();
  const metadata = { ...(backup.metadata || {}), restore_test: result };
  await pool.query('UPDATE backup_logs SET metadata = ? WHERE id = ?',
    [JSON.stringify(metadata), backup.id]);
  return result;
}

// Restore a SQLite snapshot over the live DB. Same contract as the MySQL
// restore: current users, tokens, backup_logs and backup_schedules survive
// (the session that triggered the restore stays logged in, and the backup
// history does not rewind). A pre-restore safety snapshot is taken first;
// if anything fails after the swap, it is put back.
async function restoreSqliteBackup(pool, filepath) {
  const info = inspectSqliteBackup(filepath);
  if (info.integrity !== 'ok') throw new Error(`Backup integrity check failed: ${info.integrity}`);
  const target = sqlitePath();
  const [tokens] = await pool.query('SELECT * FROM personal_access_tokens');
  const [users] = await pool.query('SELECT * FROM users');
  const [backupLogs] = await pool.query('SELECT * FROM backup_logs');
  const [schedules] = await pool.query('SELECT * FROM backup_schedules');
  let licenses = [];
  try { [licenses] = await pool.query('SELECT * FROM licenses'); } catch { /* older DB */ }

  const safety = `${target}.pre-restore-${stamp()}-${crypto.randomBytes(3).toString('hex')}`;
  const raw = pool.__sqlite && pool.__sqlite.raw();
  if (!raw) throw new Error('SQLite driver handle unavailable for restore.');
  raw.exec(`VACUUM INTO '${safety.replace(/'/g, "''")}'`);

  await pool.end(); // closes the DatabaseSync; next query reopens
  try {
    for (const suffix of ['-wal', '-shm']) {
      try { await fs.promises.unlink(`${target}${suffix}`); } catch { /* none */ }
    }
    await fs.promises.copyFile(filepath, target);
  } catch (e) {
    await fs.promises.copyFile(safety, target).catch(() => {});
    throw e;
  }

  const jsonVal = (v) => (v === null || v === undefined || typeof v === 'string' ? v : JSON.stringify(v));
  for (const u of users) {
    await pool.query(
      `INSERT INTO users (id, name, email, password, status, email_verified_at, remember_token, preferences, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE password = VALUES(password), status = VALUES(status)`,
      [u.id, u.name, u.email, u.password, u.status || 'active', u.email_verified_at,
       u.remember_token, jsonVal(u.preferences), u.created_at, u.updated_at]);
  }
  for (const t of tokens) {
    await pool.query(
      `INSERT INTO personal_access_tokens
         (id, tokenable_type, tokenable_id, name, token, abilities, last_used_at, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE token = VALUES(token), abilities = VALUES(abilities),
         last_used_at = VALUES(last_used_at), expires_at = VALUES(expires_at)`,
      [t.id, t.tokenable_type, t.tokenable_id, t.name, t.token, jsonVal(t.abilities),
       t.last_used_at, t.expires_at, t.created_at, t.updated_at]);
  }
  for (const b of backupLogs) {
    await pool.query(
      `INSERT INTO backup_logs
         (id, filename, type, size, path, metadata, created_by, is_automated, storage_destination,
          remote_path, remote_file_id, remote_status, remote_error, status, error_message, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status = VALUES(status), size = VALUES(size)`,
      [b.id, b.filename, b.type, b.size, b.path, jsonVal(b.metadata), b.created_by, b.is_automated,
       b.storage_destination, b.remote_path, b.remote_file_id, b.remote_status, b.remote_error || null,
       b.status, b.error_message, b.created_at, b.updated_at, b.expires_at]);
  }
  // Preserve current license(s) across restore (D4: users/license survive).
  if (licenses.length) {
    try {
      await pool.query('DELETE FROM licenses');
      for (const l of licenses) {
        await pool.query(
          `INSERT INTO licenses (id, license_key, payload, valid, reason, machine_hash, activated_at, expires_at, last_verified_at, status, verified_via, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [l.id, l.license_key, jsonVal(l.payload), l.valid, l.reason, l.machine_hash, l.activated_at,
           l.expires_at, l.last_verified_at, l.status, l.verified_via, l.created_at, l.updated_at]);
      }
    } catch { /* restored DB without licenses table */ }
  }
  columnsEnsured = false; // restored DB may predate the new columns
  await ensureScheduleColumns(pool);
  for (const s of schedules) {
    await pool.query(
      `INSERT INTO backup_schedules
         (id, is_automated, frequency, time_of_day, day_of_week, day_of_month, backup_type,
          retention_days, max_backups_keep, custom_backup_path, storage_destination,
          destination_config, notify_on_failure, notification_email, last_run_at,
          last_run_status, last_error_message, next_run_at, offsite_path, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE is_automated = VALUES(is_automated), frequency = VALUES(frequency),
         time_of_day = VALUES(time_of_day), backup_type = VALUES(backup_type),
         next_run_at = VALUES(next_run_at), offsite_path = VALUES(offsite_path)`,
      [s.id, s.is_automated, s.frequency, s.time_of_day, s.day_of_week, s.day_of_month,
       s.backup_type, s.retention_days, s.max_backups_keep, s.custom_backup_path,
       s.storage_destination, jsonVal(s.destination_config), s.notify_on_failure,
       s.notification_email, s.last_run_at, s.last_run_status, s.last_error_message,
       s.next_run_at || null, s.offsite_path || null, s.created_at, s.updated_at]);
  }
  return { safety_snapshot: safety };
}

module.exports = {
  DRIVER,
  TYPE_LABELS,
  defaultBackupDir,
  sqlitePath,
  formatBytes,
  stamp,
  parseDbDate,
  nextRunAfter,
  lastScheduledAtOrBefore,
  isDue,
  sha256File,
  inspectSqliteBackup,
  validateSqlDump,
  assertSafeBackupDirectory,
  ensureScheduleColumns,
  parseSchedule,
  getScheduleRow,
  publicBackup,
  resolveBackupPath,
  createBackup,
  pruneRetention,
  runScheduledBackup,
  startBackupScheduler,
  stopBackupScheduler,
  testRestoreBackup,
  restoreSqliteBackup,
};
