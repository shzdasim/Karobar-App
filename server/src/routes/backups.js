// Backups — port of App\Http\Controllers\BackupController +
// App\Services\BackupService.
//
// REAL backups on this machine: `mysqldump` exists at /usr/bin/mysqldump, so
// database/full backups are real mysqldump dumps of the `karobar` DB written
// under ~/workspace/karobar-backups/ (never inside the git repo), recorded in
// `backup_logs` (Laravel's real table name), served by /download, and restored
// by piping the file into the `mysql` client. Settings backups are a JSON
// dump of the settings + theme_settings rows. Restore verifies the caller's
// password (bcrypt, like Laravel) and preserves the current
// personal_access_tokens + users rows so the session that triggered the
// restore survives it (Laravel preserves auth state the same way).
// `full` here is a full database dump; Laravel's full backup also zips app
// files, which has no equivalent in this Node backend.
const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');

// Pipe a SQL file into the `mysql` client via spawn with an explicit stdin
// write. (NOTE: child_process.execFile's `input` option does NOT deliver
// stdin in this Node runtime — verified: a restore via execFile({input})
// hangs forever with mysql waiting on stdin — so spawn is used here.)
function runMysqlRestore(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn('mysql', [...mysqlArgs(), DB_NAME]);
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      reject(new Error('mysql restore timed out'));
    }, 300000);
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`mysql restore failed (exit ${code}): ${stderr.slice(0, 500)}`));
    });
    child.stdin.on('error', () => { /* child may exit early; close handler reports */ });
    child.stdin.write(sql);
    child.stdin.end();
  });
}
const { promisify } = require('util');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize } = require('../helpers');
const { authMiddleware, requirePerm, bcrypt } = require('../auth');

const execFileAsync = promisify(execFile);
const router = express.Router();
router.use(authMiddleware);

const BACKUP_DIR = path.join(os.homedir(), 'workspace', 'karobar-backups');
const DB_NAME = process.env.DB_NAME || 'karobar';
const DB_USER = process.env.DB_USER || 'root';
const DB_SOCKET = process.env.DB_SOCKET || '/var/run/mysqld/mysqld.sock';
const DB_PASSWORD = process.env.DB_PASSWORD || '';

function mysqlArgs(extra = []) {
  const args = [`--socket=${DB_SOCKET}`, `-u${DB_USER}`];
  if (DB_PASSWORD) args.push(`-p${DB_PASSWORD}`);
  return [...args, ...extra];
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${Math.round((bytes / Math.pow(1024, i)) * 100) / 100} ${units[i]}`;
}

const TYPE_LABELS = { full: 'Full Backup', database: 'Database Only', settings: 'Settings Only' };

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

async function ensureBackupDir() {
  await fs.promises.mkdir(BACKUP_DIR, { recursive: true });
  return BACKUP_DIR;
}

function backupFilePath(filename) {
  return path.join(BACKUP_DIR, filename);
}

// mysql2 returns JSON columns as parsed objects (not strings), so stringify
// before re-inserting them into a JSON column.
function jsonVal(v) {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' ? v : JSON.stringify(v);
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

async function getScheduleRow(conn) {
  const [rows] = await conn.query('SELECT * FROM backup_schedules ORDER BY id LIMIT 1');
  if (rows.length) return parseSchedule(rows[0]);
  const defaults = {
    is_automated: 0, frequency: 'daily', time_of_day: '02:00', day_of_week: 0, day_of_month: 1,
    backup_type: 'full', retention_days: 30, max_backups_keep: 10, custom_backup_path: null,
    storage_destination: 'local', destination_config: '[]', notify_on_failure: 1,
    notification_email: null, last_run_status: 'none',
  };
  const [ins] = await conn.query(
    `INSERT INTO backup_schedules
       (is_automated, frequency, time_of_day, day_of_week, day_of_month, backup_type,
        retention_days, max_backups_keep, custom_backup_path, storage_destination,
        destination_config, notify_on_failure, notification_email, last_run_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    Object.values(defaults));
  const [fresh] = await conn.query('SELECT * FROM backup_schedules WHERE id = ? LIMIT 1', [ins.insertId]);
  return parseSchedule(fresh[0]);
}

function parseSchedule(row) {
  if (!row) return null;
  const out = { ...row };
  out.is_automated = Boolean(out.is_automated);
  out.notify_on_failure = Boolean(out.notify_on_failure);
  if (typeof out.destination_config === 'string') {
    try { out.destination_config = JSON.parse(out.destination_config); } catch { out.destination_config = []; }
  }
  return out;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

async function runMysqldump() {
  const { stdout } = await execFileAsync('mysqldump',
    [...mysqlArgs(), '--single-transaction', '--routines', '--triggers', DB_NAME],
    { maxBuffer: 1024 * 1024 * 512 });
  return stdout;
}

// Create a backup row + file. type: 'full' | 'database' | 'settings'.
async function createBackup(type, userId, isAutomated, customBackupPath) {
  await ensureBackupDir();
  const dir = customBackupPath || BACKUP_DIR;
  const filename = `backup-${stamp()}-${type}.sql`;
  const filepath = path.join(dir, filename);
  const relPath = path.relative(BACKUP_DIR, filepath);
  let size = 0;
  let metadata = { type, tables: null };
  let status = 'completed';
  let errorMessage = null;
  try {
    if (type === 'settings') {
      const [settings] = await pool.query('SELECT * FROM settings ORDER BY id');
      const [themes] = await pool.query('SELECT * FROM theme_settings ORDER BY id');
      const payload = JSON.stringify({ type: 'settings', exported_at: new Date().toISOString(), settings, theme_settings: themes }, null, 2);
      await fs.promises.writeFile(filepath, payload, 'utf8');
      metadata = { type, settings_count: settings.length, theme_settings_count: themes.length };
    } else {
      const dump = await runMysqldump();
      await fs.promises.writeFile(filepath, dump, 'utf8');
      const [[{ n }]] = await pool.query(
        'SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()');
      metadata = { type, tables: Number(n) };
    }
    size = (await fs.promises.stat(filepath)).size;
  } catch (e) {
    status = 'failed';
    errorMessage = e.message;
    try { await fs.promises.unlink(filepath); } catch { /* already gone */ }
    const [ins] = await pool.query(
      `INSERT INTO backup_logs
         (filename, type, size, path, metadata, created_by, is_automated, storage_destination,
          remote_status, status, error_message)
       VALUES (?, ?, 0, ?, ?, ?, ?, 'local', 'skipped', 'failed', ?)`,
      [filename, type, relPath, JSON.stringify(metadata), userId ? String(userId) : null,
       isAutomated ? 1 : 0, errorMessage]);
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [ins.insertId]);
    const err = new Error(`Failed to create backup: ${errorMessage}`);
    err.backup = publicBackup(rows[0]);
    throw err;
  }
  const [ins] = await pool.query(
    `INSERT INTO backup_logs
       (filename, type, size, path, metadata, created_by, is_automated, storage_destination,
        remote_status, status, error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 'skipped', ?, NULL)`,
    [filename, type, size, relPath, JSON.stringify(metadata), userId ? String(userId) : null,
     isAutomated ? 1 : 0, status]);
  const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [ins.insertId]);
  return publicBackup(rows[0]);
}

async function verifyPassword(req, password) {
  const [rows] = await pool.query('SELECT password FROM users WHERE id = ? LIMIT 1', [req.user.id]);
  if (!rows.length || !rows[0].password) return false;
  return bcrypt.compare(password, rows[0].password);
}

// Restore a .sql dump file into the DB, preserving current auth state.
async function restoreSqlFile(filepath) {
  const sql = await fs.promises.readFile(filepath, 'utf8');
  // Preserve the sessions/tokens that exist right now (Laravel does the same).
  const [tokens] = await pool.query('SELECT * FROM personal_access_tokens');
  const [users] = await pool.query('SELECT * FROM users');
  const [backupLogs] = await pool.query('SELECT * FROM backup_logs');
  const [schedules] = await pool.query('SELECT * FROM backup_schedules');
  await runMysqlRestore(sql);
  // Re-apply preserved auth rows (the dump may carry older tokens/users).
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
  for (const u of users) {
    await pool.query(
      `INSERT INTO users (id, name, email, password, status, email_verified_at, remember_token, preferences, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE password = VALUES(password), status = VALUES(status)`,
      [u.id, u.name, u.email, u.password, u.status || 'active', u.email_verified_at,
       u.remember_token, jsonVal(u.preferences), u.created_at, u.updated_at]);
  }
  // The dump predates the backup_logs row for the backup being restored, so
  // re-apply current backup_logs (its own row included) afterwards.
  for (const b of backupLogs) {
    await pool.query(
      `INSERT INTO backup_logs
         (id, filename, type, size, path, metadata, created_by, is_automated, storage_destination,
          remote_path, remote_file_id, remote_status, status, error_message, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE status = VALUES(status), size = VALUES(size)`,
      [b.id, b.filename, b.type, b.size, b.path, jsonVal(b.metadata), b.created_by, b.is_automated,
       b.storage_destination, b.remote_path, b.remote_file_id, b.remote_status, b.status,
       b.error_message, b.created_at, b.updated_at, b.expires_at]);
  }
  // Same for the backup schedule (the dump may predate a schedule change).
  for (const s of schedules) {
    await pool.query(
      `INSERT INTO backup_schedules
         (id, is_automated, frequency, time_of_day, day_of_week, day_of_month, backup_type,
          retention_days, max_backups_keep, custom_backup_path, storage_destination,
          destination_config, notify_on_failure, notification_email, last_run_at,
          last_run_status, last_error_message, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE frequency = VALUES(frequency), backup_type = VALUES(backup_type),
         is_automated = VALUES(is_automated), last_run_status = VALUES(last_run_status)`,
      [s.id, s.is_automated, s.frequency, s.time_of_day, s.day_of_week, s.day_of_month,
       s.backup_type, s.retention_days, s.max_backups_keep, s.custom_backup_path,
       s.storage_destination, jsonVal(s.destination_config), s.notify_on_failure,
       s.notification_email, s.last_run_at, s.last_run_status, s.last_error_message,
       s.created_at, s.updated_at]);
  }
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

// GET /api/backups/stats
router.get('/backups/stats', requirePerm('backup.view'), async (req, res, next) => {
  try {
    const [[tot]] = await pool.query('SELECT COUNT(*) AS n FROM backup_logs');
    const [[comp]] = await pool.query("SELECT COUNT(*) AS n FROM backup_logs WHERE status = 'completed'");
    const [[fail]] = await pool.query("SELECT COUNT(*) AS n FROM backup_logs WHERE status = 'failed'");
    const [[sz]] = await pool.query("SELECT COALESCE(SUM(size), 0) AS s FROM backup_logs WHERE status = 'completed'");
    const [last] = await pool.query(
      "SELECT * FROM backup_logs WHERE status = 'completed' ORDER BY created_at DESC, id DESC LIMIT 1");
    const schedule = await getScheduleRow(pool);
    res.json({
      total_backups: Number(tot.n),
      completed_backups: Number(comp.n),
      failed_backups: Number(fail.n),
      total_size: Number(sz.s),
      formatted_total_size: formatBytes(Number(sz.s)),
      last_backup_at: last.length ? last[0].created_at : null,
      schedule,
    });
  } catch (e) { next(e); }
});

// GET /api/backups/schedule
router.get('/backups/schedule', requirePerm('backup.view'), async (req, res, next) => {
  try {
    res.json({ schedule: await getScheduleRow(pool) });
  } catch (e) { next(e); }
});

// POST /api/backups/schedule
router.post('/backups/schedule', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (data.is_automated === undefined) errors.is_automated = ['The is automated field is required.'];
    if (!['daily', 'weekly', 'monthly'].includes(data.frequency)) errors.frequency = ['The selected frequency is invalid.'];
    if (!data.time_of_day || !/^([01]?[0-9]|2[0-3]):[0-5][0-9]$/.test(String(data.time_of_day))) errors.time_of_day = ['The time of day format is invalid.'];
    if (data.day_of_week !== undefined && data.day_of_week !== null && (Number(data.day_of_week) < 0 || Number(data.day_of_week) > 6)) errors.day_of_week = ['The day of week must be between 0 and 6.'];
    if (data.day_of_month !== undefined && data.day_of_month !== null && (Number(data.day_of_month) < 1 || Number(data.day_of_month) > 28)) errors.day_of_month = ['The day of month must be between 1 and 28.'];
    if (!['full', 'database', 'settings'].includes(data.backup_type)) errors.backup_type = ['The selected backup type is invalid.'];
    if (data.retention_days === undefined || Number(data.retention_days) < 1 || Number(data.retention_days) > 365) errors.retention_days = ['The retention days must be between 1 and 365.'];
    if (data.max_backups_keep === undefined || Number(data.max_backups_keep) < 1 || Number(data.max_backups_keep) > 100) errors.max_backups_keep = ['The max backups keep must be between 1 and 100.'];
    if (!['local', 'custom_folder'].includes(data.storage_destination)) errors.storage_destination = ['The selected storage destination is invalid.'];
    if (data.notification_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(data.notification_email))) errors.notification_email = ['The notification email must be a valid email address.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    if (data.custom_backup_path) {
      try { assertSafeBackupDirectory(String(data.custom_backup_path)); } catch (e) {
        return res.status(422).json({ message: e.message, errors: { custom_backup_path: [e.message] } });
      }
    }
    const schedule = await withTx(async (conn) => {
      const current = await getScheduleRow(conn);
      await conn.query(
        `UPDATE backup_schedules SET is_automated = ?, frequency = ?, time_of_day = ?, day_of_week = ?,
           day_of_month = ?, backup_type = ?, retention_days = ?, max_backups_keep = ?,
           custom_backup_path = ?, storage_destination = ?, destination_config = ?,
           notify_on_failure = ?, notification_email = ? WHERE id = ?`,
        [data.is_automated ? 1 : 0, data.frequency, data.time_of_day,
         data.day_of_week ?? null, data.day_of_month ?? null, data.backup_type,
         data.retention_days, data.max_backups_keep, data.custom_backup_path ?? null,
         data.storage_destination, data.destination_config ? JSON.stringify(data.destination_config) : null,
         data.notify_on_failure ? 1 : 0, data.notification_email ?? null, current.id]);
      return getScheduleRow(conn);
    });
    res.json({ message: 'Backup schedule and storage settings updated successfully', schedule });
  } catch (e) { next(e); }
});

// POST /api/backups/test-destination
router.post('/backups/test-destination', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (data.destination && !['local', 'custom_folder'].includes(data.destination)) errors.destination = ['The selected destination is invalid.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const destination = data.destination || 'local';
    const customPath = String(data.custom_backup_path || '').trim();
    if (destination === 'local' && customPath === '') {
      const dir = await ensureBackupDir();
      let freeBytes = null;
      try { freeBytes = (await fs.promises.statfs(dir)).bfree * (await fs.promises.statfs(dir)).bsize; } catch { /* ignore */ }
      let writable = false;
      try { await fs.promises.access(dir, fs.constants.W_OK); writable = true; } catch { writable = false; }
      return res.status(writable ? 200 : 422).json({
        success: writable,
        path: dir,
        writable,
        free_space: freeBytes !== null ? formatBytes(freeBytes) : 'Unknown',
        message: writable
          ? `Default storage folder is ready and writable (${freeBytes !== null ? formatBytes(freeBytes) : 'Unknown'} free).`
          : 'Default storage folder is not writable. Please check server permissions.',
      });
    }
    if (customPath === '') {
      return res.status(422).json({ success: false, message: 'Please enter a valid folder path to test.' });
    }
    try {
      assertSafeBackupDirectory(customPath);
      await fs.promises.mkdir(customPath, { recursive: true });
      const st = await fs.promises.stat(customPath);
      if (!st.isDirectory()) return res.status(422).json({ success: false, path: customPath, message: `The specified path is not a valid directory: ${customPath}` });
      await fs.promises.access(customPath, fs.constants.W_OK);
      const probe = path.join(customPath, `.karobar_probe_${Date.now()}.tmp`);
      await fs.promises.writeFile(probe, 'karobar_write_test');
      await fs.promises.unlink(probe);
      let freeBytes = null;
      try { const s = await fs.promises.statfs(customPath); freeBytes = s.bfree * s.bsize; } catch { /* ignore */ }
      return res.json({
        success: true, path: customPath, writable: true,
        free_space: freeBytes !== null ? formatBytes(freeBytes) : 'Available',
        message: `Folder is accessible, writable, and ready for backups (${freeBytes !== null ? formatBytes(freeBytes) : 'Available'} free).`,
      });
    } catch (e) {
      return res.status(422).json({ success: false, path: customPath, message: `Failed to access folder: ${e.message}` });
    }
  } catch (e) { next(e); }
});

// GET /api/backups/browse-directories
router.get('/backups/browse-directories', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const home = os.homedir();
    const shortcuts = [];
    if (home) {
      shortcuts.push({ name: 'Home', path: home, type: 'home' });
      for (const [name, sub, type] of [['Desktop', 'Desktop', 'desktop'], ['Documents', 'Documents', 'documents'], ['Downloads', 'Downloads', 'downloads']]) {
        const p = path.join(home, sub);
        try { if ((await fs.promises.stat(p)).isDirectory()) shortcuts.push({ name, path: p, type }); } catch { /* skip */ }
      }
    }
    for (const p of ['/media', '/mnt']) {
      try { if ((await fs.promises.stat(p)).isDirectory()) shortcuts.push({ name: `System Mounts (${p})`, path: p, type: 'drive' }); } catch { /* skip */ }
    }
    const defaultStorage = await ensureBackupDir();
    shortcuts.push({ name: 'Default App Storage', path: defaultStorage, type: 'app' });
    let currentPath = null;
    const requested = req.query.path ? String(req.query.path) : '';
    if (requested.trim() !== '') {
      try { assertSafeBackupDirectory(requested); } catch (e) {
        return res.status(422).json({ message: e.message });
      }
      try {
        const real = await fs.promises.realpath(requested);
        if ((await fs.promises.stat(real)).isDirectory()) currentPath = real;
      } catch { /* fall through */ }
    }
    if (!currentPath) {
      const schedule = await getScheduleRow(pool);
      if (schedule.custom_backup_path) {
        try {
          const real = await fs.promises.realpath(schedule.custom_backup_path);
          if ((await fs.promises.stat(real)).isDirectory()) currentPath = real;
        } catch { /* fall through */ }
      }
      if (!currentPath) currentPath = home || defaultStorage;
    }
    const directories = [];
    try {
      const items = await fs.promises.readdir(currentPath, { withFileTypes: true });
      for (const item of items) {
        if (item.name === '.' || item.name === '..') continue;
        if (item.name.startsWith('.') && !item.name.startsWith('.karobar')) continue;
        if (!item.isDirectory()) continue;
        const full = path.join(currentPath, item.name);
        let writable = false;
        try { await fs.promises.access(full, fs.constants.W_OK); writable = true; } catch { /* no */ }
        directories.push({ name: item.name, path: full, is_writable: writable });
      }
      directories.sort((a, b) => a.name.localeCompare(b.name));
    } catch { /* suppress */ }
    const parentPath = path.dirname(currentPath);
    let isWritable = false;
    try { await fs.promises.access(currentPath, fs.constants.W_OK); isWritable = true; } catch { /* no */ }
    let freeBytes = null;
    try { const s = await fs.promises.statfs(currentPath); freeBytes = s.bfree * s.bsize; } catch { /* ignore */ }
    res.json({
      current_path: currentPath,
      parent_path: parentPath && parentPath !== currentPath ? parentPath : null,
      is_writable: isWritable,
      free_space: freeBytes !== null ? formatBytes(freeBytes) : null,
      shortcuts,
      directories,
    });
  } catch (e) { next(e); }
});

// POST /api/backups/create-directory
router.post('/backups/create-directory', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!data.parent_path) errors.parent_path = ['The parent path field is required.'];
    if (!data.folder_name || !/^[a-zA-Z0-9_\-\s]+$/.test(String(data.folder_name)) || String(data.folder_name).length > 100) {
      errors.folder_name = ['The folder name format is invalid.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    try { assertSafeBackupDirectory(String(data.parent_path)); } catch (e) {
      return res.status(422).json({ message: e.message });
    }
    let parent;
    try {
      parent = await fs.promises.realpath(String(data.parent_path));
    } catch {
      return res.status(422).json({ message: 'Parent directory does not exist.' });
    }
    try {
      const st = await fs.promises.stat(parent);
      if (!st.isDirectory()) return res.status(422).json({ message: 'Parent directory does not exist.' });
      await fs.promises.access(parent, fs.constants.W_OK);
    } catch {
      return res.status(422).json({ message: 'Permission denied: Cannot create folder in this directory.' });
    }
    const newFolder = path.join(parent, String(data.folder_name).trim());
    try { assertSafeBackupDirectory(newFolder); } catch (e) {
      return res.status(422).json({ message: e.message });
    }
    try {
      if ((await fs.promises.stat(newFolder)).isDirectory()) {
        return res.json({ message: 'Folder already exists.', path: newFolder });
      }
    } catch { /* does not exist yet */ }
    await fs.promises.mkdir(newFolder, { recursive: true, mode: 0o755 });
    res.status(201).json({ message: 'Folder created successfully.', path: newFolder });
  } catch (e) { next(e); }
});

// POST /api/backups/run-now
router.post('/backups/run-now', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const schedule = await getScheduleRow(pool);
    try {
      const backup = await createBackup(schedule.backup_type || 'full', req.user.id, true, schedule.custom_backup_path || null);
      await pool.query("UPDATE backup_schedules SET last_run_at = NOW(), last_run_status = 'success', last_error_message = NULL WHERE id = ?", [schedule.id]);
      return res.json({
        message: 'Scheduled backup job executed successfully.',
        schedule: await getScheduleRow(pool),
        backup,
      });
    } catch (e) {
      await pool.query("UPDATE backup_schedules SET last_run_at = NOW(), last_run_status = 'failed', last_error_message = ? WHERE id = ?", [e.message, schedule.id]);
      return res.status(500).json({ message: `Scheduled backup execution failed: ${e.message}`, error: e.message });
    }
  } catch (e) { next(e); }
});

// GET /api/backups
router.get('/backups', requirePerm('backup.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match filename,
    // type, or the user who created it.
    const searchSql = String(req.query.search || '').trim() !== ''
      ? ` WHERE (filename LIKE ? OR type LIKE ? OR created_by LIKE ?)` : '';
    const searchParams = String(req.query.search || '').trim() !== ''
      ? [`%${String(req.query.search).trim()}%`, `%${String(req.query.search).trim()}%`, `%${String(req.query.search).trim()}%`] : [];
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM backup_logs${searchSql}`, searchParams);
    const [rows] = await pool.query(`SELECT * FROM backup_logs${searchSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [...searchParams, perPage, offset]);
    const payload = paginate(req, Number(cnt.n), rows.map(publicBackup), perPage, page);
    res.json({ backups: payload.data, total: Number(cnt.n), ...payload });
  } catch (e) { next(e); }
});

// POST /api/backups
router.post('/backups', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!['full', 'database', 'settings'].includes(data.type)) errors.type = ['The selected type is invalid.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    let customPath = null;
    if (data.custom_backup_path) {
      try {
        assertSafeBackupDirectory(String(data.custom_backup_path));
        customPath = String(data.custom_backup_path);
      } catch {
        customPath = null; // Laravel: unreachable custom path falls back to default
      }
    }
    try {
      const backup = await createBackup(data.type, req.user.id, false, customPath);
      return res.status(201).json({ message: 'Backup created successfully', backup });
    } catch (e) {
      return res.status(500).json({ message: `Failed to create backup: ${e.message}`, error: e.message });
    }
  } catch (e) { next(e); }
});

// GET /api/backups/:id/download
router.get('/backups/:id/download', requirePerm('backup.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [req.params.id]);
    const backup = rows[0];
    if (!backup || !['completed', 'restored', 'pending'].includes(backup.status)) {
      return res.status(404).json({ message: 'Backup not found or unavailable' });
    }
    const filepath = backupFilePath(backup.path);
    try {
      await fs.promises.access(filepath, fs.constants.R_OK);
    } catch {
      return res.status(404).json({ message: 'Backup file not found' });
    }
    const extension = backup.type === 'full' ? 'zip' : (backup.type === 'settings' ? 'json' : 'sql');
    // Files are stored as .sql regardless of type; keep the stored name for download.
    const filename = backup.filename.endsWith(`.${extension}`) ? backup.filename : backup.filename;
    res.download(filepath, filename, { dotfiles: 'deny' }, (err) => {
      if (err && !res.headersSent) next(err);
    });
  } catch (e) { next(e); }
});

async function restoreSettingsPayload(payload) {
  const restoreTable = async (table, rows) => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const cols = Object.keys(row).filter((k) => k !== 'id' && /^[a-zA-Z0-9_]+$/.test(k));
      if (!cols.length || row.id === undefined) continue;
      const quoted = cols.map((c) => `\`${c}\``);
      await pool.query(
        `INSERT INTO \`${table}\` (\`id\`, ${quoted.join(', ')}) VALUES (?, ${cols.map(() => '?').join(', ')})
         ON DUPLICATE KEY UPDATE ${quoted.map((q) => `${q} = VALUES(${q})`).join(', ')}`,
        [row.id, ...cols.map((c) => row[c])]
      );
    }
  };
  await restoreTable('settings', payload.settings);
  await restoreTable('theme_settings', payload.theme_settings);
}

// POST /api/backups/:id/restore
router.post('/backups/:id/restore', requirePerm('backup.restore'), async (req, res, next) => {
  // Let POST /backups/upload/restore (defined below) handle the literal
  // "upload" segment — otherwise :id would swallow it.
  if (!/^\d+$/.test(String(req.params.id))) return next();
  try {
    const data = req.body || {};
    if (!data.password || String(data.password).length < 6) {
      return validationError(res, { password: ['The password field is required and must be at least 6 characters.'] });
    }
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [req.params.id]);
    const backup = rows[0];
    if (!backup || !['completed', 'restored', 'pending'].includes(backup.status)) {
      return res.status(404).json({ message: 'Backup not found or invalid' });
    }
    if (!(await verifyPassword(req, String(data.password)))) {
      return res.status(422).json({ message: 'Restore failed: Invalid password', error: 'Invalid password' });
    }
    const filepath = backupFilePath(backup.path);
    try {
      await fs.promises.access(filepath, fs.constants.R_OK);
    } catch {
      return res.status(422).json({ message: 'Restore failed: Backup file not found', error: 'Backup file not found' });
    }
    try {
      if (backup.type === 'settings') {
        const payload = JSON.parse(await fs.promises.readFile(filepath, 'utf8'));
        await restoreSettingsPayload(payload);
      } else {
        await restoreSqlFile(filepath);
      }
      await pool.query("UPDATE backup_logs SET status = 'restored' WHERE id = ?", [backup.id]);
      return res.json({ message: 'Backup restored successfully. Please refresh the page.' });
    } catch (e) {
      return res.status(422).json({ message: `Restore failed: ${e.message}`, error: e.message });
    }
  } catch (e) { next(e); }
});

// DELETE /api/backups/:id
router.delete('/backups/:id', requirePerm('backup.delete'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Backup not found' });
    try { await fs.promises.unlink(backupFilePath(rows[0].path)); } catch { /* file may be gone */ }
    await pool.query('DELETE FROM backup_logs WHERE id = ?', [req.params.id]);
    res.json({ message: 'Backup deleted successfully' });
  } catch (e) { next(e); }
});

// POST /api/backups/upload/validate
// Laravel accepts a multipart file upload; this Node backend has no upload
// middleware, so the JSON equivalent is {filename, sql} (raw dump text) or
// {filename, content_base64}.
router.post('/backups/upload/validate', requirePerm('backup.upload'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const sql = data.sql || (data.content_base64 ? Buffer.from(String(data.content_base64), 'base64').toString('utf8') : null);
    if (!sql) return validationError(res, { file: ['The file field is required.'] });
    const result = validateSqlDump(sql);
    res.json({ valid: result.valid, errors: result.errors });
  } catch (e) { next(e); }
});

// POST /api/backups/upload
router.post('/backups/upload', requirePerm('backup.upload'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const sql = data.sql || (data.content_base64 ? Buffer.from(String(data.content_base64), 'base64').toString('utf8') : null);
    if (!sql) return validationError(res, { file: ['The file field is required.'] });
    if (Buffer.byteLength(sql, 'utf8') > 512 * 1024 * 1024) {
      return res.status(422).json({ message: 'Validation failed', errors: ['The file must not be greater than 512000 kilobytes.'] });
    }
    const check = validateSqlDump(sql);
    if (!check.valid) return res.status(422).json({ message: 'Invalid backup file', errors: check.errors });
    await ensureBackupDir();
    const filename = `upload-${stamp()}-database.sql`;
    const filepath = backupFilePath(filename);
    await fs.promises.writeFile(filepath, sql, 'utf8');
    const size = (await fs.promises.stat(filepath)).size;
    const originalName = data.filename || filename;
    const [ins] = await pool.query(
      `INSERT INTO backup_logs
         (filename, type, size, path, metadata, created_by, is_automated, storage_destination,
          remote_status, status, error_message)
       VALUES (?, 'database', ?, ?, ?, ?, 0, 'local', 'skipped', 'completed', NULL)`,
      [filename, size, filename, JSON.stringify({ original_name: originalName }), req.user.id ? String(req.user.id) : null]);
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [ins.insertId]);
    const backup = publicBackup(rows[0]);
    res.status(201).json({
      message: 'Backup uploaded successfully',
      backup: { ...backup, original_name: originalName },
    });
  } catch (e) { next(e); }
});

// POST /api/backups/upload/restore
router.post('/backups/upload/restore', requirePerm('backup.restore'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!data.file_id) errors.file_id = ['The file id field is required.'];
    if (!data.password || String(data.password).length < 6) errors.password = ['The password field is required and must be at least 6 characters.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [data.file_id]);
    const backup = rows[0];
    if (!backup || !['completed', 'restored', 'pending'].includes(backup.status)) {
      return res.status(404).json({ message: 'Backup file not found or unavailable' });
    }
    if (!(await verifyPassword(req, String(data.password)))) {
      return res.status(422).json({ message: 'Restore failed: Invalid password', error: 'Invalid password' });
    }
    const filepath = backupFilePath(backup.path);
    try {
      await fs.promises.access(filepath, fs.constants.R_OK);
    } catch {
      return res.status(404).json({ message: 'Backup file not found on server' });
    }
    try {
      if (backup.type === 'settings') {
        const payload = JSON.parse(await fs.promises.readFile(filepath, 'utf8'));
        await restoreSettingsPayload(payload);
      } else {
        await restoreSqlFile(filepath);
      }
      await pool.query("UPDATE backup_logs SET status = 'restored' WHERE id = ?", [backup.id]);
      return res.json({ message: 'Backup restored successfully. Please refresh the page.' });
    } catch (e) {
      return res.status(422).json({ message: `Restore failed: ${e.message}`, error: e.message });
    }
  } catch (e) { next(e); }
});

module.exports = router;
