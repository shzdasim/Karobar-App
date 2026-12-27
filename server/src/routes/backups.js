// Backups — schedule, create, restore, upload, restore-test.
// Engine + scheduler live in services/backupService.js (SQLite hot
// snapshot via VACUUM INTO on the shipped app, mysqldump on MySQL).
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
const { pool } = require('../db');
const backupService = require('../services/backupService');
const {
  DRIVER, formatBytes, stamp, getScheduleRow, publicBackup, createBackup,
  runScheduledBackup, testRestoreBackup, restoreSqliteBackup,
  restoreCustomerDocuments, deleteCustomerDocumentsSidecar,
  validateCustomerDocumentsSidecar,
  validateSqlDump, assertSafeBackupDirectory, inspectSqliteBackup,
  defaultBackupDir, resolveBackupPath, nextRunAfter,
  encryptionStatus, setupEncryption, confirmEncryption, disableEncryption,
  changeEncryptionPassword, rotateRecoveryKey, decryptBackupToTemp,
} = backupService;
const backupCrypto = require('../services/backupCrypto');
const { paginate, pageParams, validationError, serialize } = require('../helpers');
const { authMiddleware, requirePerm, bcrypt } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

const DB_NAME = process.env.DB_NAME || 'karobar';
const DB_USER = process.env.DB_USER || 'root';
const DB_SOCKET = process.env.DB_SOCKET || '/var/run/mysqld/mysqld.sock';
const DB_PASSWORD = process.env.DB_PASSWORD || '';

function mysqlArgs(extra = []) {
  const args = [`--socket=${DB_SOCKET}`, `-u${DB_USER}`];
  if (DB_PASSWORD) args.push(`-p${DB_PASSWORD}`);
  return [...args, ...extra];
}


async function ensureBackupDir() {
  const dir = defaultBackupDir();
  await fs.promises.mkdir(dir, { recursive: true });
  return dir;
}
const backupFilePath = resolveBackupPath;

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


// mysql2 returns JSON columns as parsed objects (not strings), so stringify
// before re-inserting them into a JSON column.
function jsonVal(v) {
  if (v === null || v === undefined) return null;
  return typeof v === 'string' ? v : JSON.stringify(v);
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
  const access = {};
  for (const t of ['roles', 'permissions', 'role_has_permissions', 'model_has_roles', 'model_has_permissions']) {
    try { [access[t]] = await pool.query(`SELECT * FROM ${t}`); } catch { access[t] = []; }
  }
  await runMysqlRestore(sql);
  // Current access rights survive: a restore must not lock out admins
  // created after the backup or resurrect revoked access.
  for (const t of ['model_has_roles', 'model_has_permissions', 'role_has_permissions', 'permissions', 'roles']) {
    try { await pool.query(`DELETE FROM ${t}`); } catch { /* older dump */ }
  }
  for (const t of ['roles', 'permissions', 'role_has_permissions', 'model_has_roles', 'model_has_permissions']) {
    for (const row of access[t] || []) {
      const cols = Object.keys(row).filter((k) => /^[a-zA-Z0-9_]+$/.test(k));
      if (!cols.length) continue;
      try {
        await pool.query(
          `INSERT IGNORE INTO ${t} (${cols.map((c) => `\`${c}\``).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
          cols.map((c) => jsonVal(row[c])));
      } catch { /* column drift in old dump */ }
    }
  }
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

// Restore any backup file (plain or encrypted). Encrypted files decrypt
// to a temp plaintext first — wrong backup password/recovery key or a
// tampered file throws before anything is touched.
async function restoreBackupFile(backup, filepath, secret) {
  const header = await backupCrypto.readHeader(filepath).catch(() => null);
  if (header && !secret) {
    throw new Error('This backup is encrypted. Enter the backup password or recovery key to restore it.');
  }
  const decrypted = await decryptBackupToTemp(pool, filepath, secret || null);
  try {
    const effectiveName = decrypted.encrypted
      ? (decrypted.header.original_filename || backup.filename.replace(/\.enc$/i, ''))
      : backup.filename;
    if (backup.type === 'settings' || /\.json$/i.test(effectiveName)) {
      const payload = JSON.parse(await fs.promises.readFile(decrypted.path, 'utf8'));
      await restoreSettingsPayload(payload);
      return;
    }
    // Validate the customer-document bundle BEFORE rewinding the
    // database: a damaged/tampered sidecar (or wrong secret for it)
    // must fail with live data untouched, never half-restored.
    await validateCustomerDocumentsSidecar(pool, filepath, secret || null);
    if (DRIVER !== 'mysql' && /\.sqlite$/i.test(effectiveName)) {
      await restoreSqliteBackup(pool, decrypted.path);
      // Customer licence/NTN document files ride beside the backup.
      await restoreCustomerDocuments(pool, filepath, secret || null);
    } else {
      await restoreSqlFile(decrypted.path);
      await restoreCustomerDocuments(pool, filepath, secret || null);
    }
  } finally {
    await decrypted.cleanup();
  }
}

// --- Backup encryption (Phase 1, opt-in) ---
router.get('/backups/encryption', requirePerm('backup.view'), async (req, res, next) => {
  try {
    res.json({ encryption: await encryptionStatus(pool) });
  } catch (e) { next(e); }
});

router.post('/backups/encryption/setup', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const { password, password_confirmation } = req.body || {};
    if (!password || String(password).length < 10) {
      return validationError(res, { password: ['Backup encryption password must be at least 10 characters.'] });
    }
    if (password_confirmation !== undefined && password_confirmation !== password) {
      return validationError(res, { password_confirmation: ['Passwords do not match.'] });
    }
    const out = await setupEncryption(pool, String(password));
    res.json({
      message: 'Save the recovery key now — it is shown only once. '
        + 'Encryption turns ON only after you confirm it.',
      ...out,
    });
  } catch (e) { return res.status(422).json({ message: e.message, error: e.message }); }
});

router.post('/backups/encryption/confirm', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const out = await confirmEncryption(pool, {
      recoveryKey: (req.body || {}).recovery_key, userId: req.user.id,
    });
    res.json({
      message: 'Backup encryption is ON. A test encrypted backup was created and verified.',
      ...out,
    });
  } catch (e) { return res.status(422).json({ message: e.message, error: e.message }); }
});

router.post('/backups/encryption/disable', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const { password } = req.body || {};
    if (!password || !(await verifyPassword(req, String(password)))) {
      return res.status(422).json({ message: 'Invalid account password.', error: 'Invalid password' });
    }
    const encryption = await disableEncryption(pool);
    res.json({
      message: 'Backup encryption is OFF for new backups. Existing encrypted backups '
        + 'stay encrypted and restorable with the backup password / recovery key.',
      encryption,
    });
  } catch (e) { return res.status(422).json({ message: e.message, error: e.message }); }
});

router.post('/backups/encryption/change-password', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const { secret, new_password } = req.body || {};
    const encryption = await changeEncryptionPassword(pool, {
      secret, newPassword: new_password,
    });
    res.json({
      message: 'Backup encryption password changed for new backups. '
        + 'Older encrypted backups still open with the old password or the recovery key.',
      encryption,
    });
  } catch (e) { return res.status(422).json({ message: e.message, error: e.message }); }
});

router.post('/backups/encryption/rotate-recovery', requirePerm('backup.create'), async (req, res, next) => {
  try {
    const out = await rotateRecoveryKey(pool, { secret: (req.body || {}).secret });
    res.json({
      message: 'New recovery key generated — shown only once. The old recovery key '
        + 'still opens older encrypted backups.',
      ...out,
    });
  } catch (e) { return res.status(422).json({ message: e.message, error: e.message }); }
});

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
      encryption: await encryptionStatus(pool).catch(() => null),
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
    if (data.offsite_path) {
      try { assertSafeBackupDirectory(String(data.offsite_path)); } catch (e) {
        return res.status(422).json({ message: e.message, errors: { offsite_path: [e.message] } });
      }
    }
    const schedule = await withTx(async (conn) => {
      const current = await getScheduleRow(conn);
      await conn.query(
        `UPDATE backup_schedules SET is_automated = ?, frequency = ?, time_of_day = ?, day_of_week = ?,
           day_of_month = ?, backup_type = ?, retention_days = ?, max_backups_keep = ?,
           custom_backup_path = ?, storage_destination = ?, destination_config = ?,
           notify_on_failure = ?, notification_email = ?, offsite_path = ?, next_run_at = ?
         WHERE id = ?`,
        [data.is_automated ? 1 : 0, data.frequency, data.time_of_day,
         data.day_of_week ?? null, data.day_of_month ?? null, data.backup_type,
         data.retention_days, data.max_backups_keep, data.custom_backup_path ?? null,
         data.storage_destination, data.destination_config ? JSON.stringify(data.destination_config) : null,
         data.notify_on_failure ? 1 : 0, data.notification_email ?? null,
         data.offsite_path ? String(data.offsite_path) : null,
         data.is_automated ? nextRunAfter(data, new Date()).toISOString() : null,
         current.id]);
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
    const result = await runScheduledBackup(pool, { force: true, userId: req.user.id });
    if (result.error) {
      return res.status(500).json({
        message: `Scheduled backup execution failed: ${result.error}`,
        error: result.error, schedule: result.schedule, backup: result.backup,
      });
    }
    return res.json({
      message: result.warning
        ? `Scheduled backup completed. ${result.warning}`
        : 'Scheduled backup job executed successfully.',
      schedule: result.schedule,
      backup: result.backup,
      pruned: result.pruned || 0,
    });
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
      const schedule = await getScheduleRow(pool).catch(() => null);
      const backup = await createBackup(pool, {
        type: data.type, userId: req.user.id, isAutomated: false,
        customBackupPath: customPath,
        offsitePath: schedule ? schedule.offsite_path : null,
        encrypt: typeof data.encrypt === 'boolean' ? data.encrypt : null,
      });
      const warning = backup.remote_status === 'failed'
        ? ` Offsite copy failed: ${backup.remote_error || 'unknown error'}` : '';
      return res.status(201).json({ message: `Backup created successfully.${warning}`, backup });
    } catch (e) {
      return res.status(500).json({ message: `Failed to create backup: ${e.message}`, error: e.message });
    }
  } catch (e) { next(e); }
});

// GET /api/backups/:id/download
router.get('/backups/:id/download', requirePerm('backup.download'), async (req, res, next) => {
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
    const filename = backup.filename;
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
      await restoreBackupFile(backup, filepath, data.encryption_secret);
      await pool.query("UPDATE backup_logs SET status = 'restored' WHERE id = ?", [backup.id]);
      return res.json({ message: 'Backup restored successfully. Please refresh the page.' });
    } catch (e) {
      return res.status(422).json({ message: `Restore failed: ${e.message}`, error: e.message });
    }
  } catch (e) { next(e); }
});

// POST /api/backups/:id/test-restore — prove the file opens healthy
// without touching the live database; result stored on the row.
router.post('/backups/:id/test-restore', requirePerm('backup.view'), async (req, res, next) => {
  if (!/^\d+$/.test(String(req.params.id))) return next();
  try {
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Backup not found' });
    try {
      const result = await testRestoreBackup(pool, rows[0], { secret: (req.body || {}).encryption_secret || null });
      return res.json({
        message: result.ok ? 'Restore test passed — backup file is healthy.' : 'Restore test FAILED.',
        result,
      });
    } catch (e) {
      return res.status(422).json({ message: `Restore test failed: ${e.message}`, result: { ok: false, error: e.message } });
    }
  } catch (e) { next(e); }
});

// DELETE /api/backups/:id
router.delete('/backups/:id', requirePerm('backup.delete'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM backup_logs WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Backup not found' });
    try { await fs.promises.unlink(backupFilePath(rows[0].path)); } catch { /* file may be gone */ }
    await deleteCustomerDocumentsSidecar(backupFilePath(rows[0].path)).catch(() => {});
    const meta = publicBackup(rows[0]).metadata;
    if (meta && meta.offsite && meta.offsite.status === 'success' && meta.offsite.path) {
      try { await fs.promises.unlink(meta.offsite.path); } catch { /* file may be gone */ }
      await deleteCustomerDocumentsSidecar(meta.offsite.path).catch(() => {});
    }
    await pool.query('DELETE FROM backup_logs WHERE id = ?', [req.params.id]);
    res.json({ message: 'Backup deleted successfully' });
  } catch (e) { next(e); }
});

// Multipart (UI FormData) or JSON {filename, sql|content_base64} payload.
// The uploaded temp file is always removed when the response finishes.
async function backupUploadPayload(req, res) {
  const data = req.body || {};
  const file = Array.isArray(req.files) ? req.files[0] : null;
  if (!file) {
    const buffer = data.content_base64 ? Buffer.from(String(data.content_base64), 'base64') : null;
    return { data, buffer, sql: data.sql || (buffer ? buffer.toString('utf8') : null), originalName: data.filename || null };
  }
  res.on('finish', () => { fs.promises.unlink(file.path).catch(() => {}); });
  const stat = await fs.promises.stat(file.path);
  if (stat.size > 512 * 1024 * 1024) {
    const err = new Error('The file must not be greater than 512000 kilobytes.');
    err.status = 422; err.body = { message: 'Validation failed', errors: [err.message] };
    throw err;
  }
  const buffer = await fs.promises.readFile(file.path);
  return { data, buffer, sql: buffer.toString('utf8'), originalName: file.originalname || data.filename || null };
}

// POST /api/backups/upload/validate
// Laravel accepts a multipart file upload; this Node backend has no upload
// middleware, so the JSON equivalent is {filename, sql} (raw dump text) or
// {filename, content_base64}.
router.post('/backups/upload/validate', requirePerm('backup.upload'), async (req, res, next) => {
  try {
    const { data, buffer, sql } = await backupUploadPayload(req, res);
    if (!sql && !buffer) return validationError(res, { file: ['The file field is required.'] });
    if (buffer && buffer.subarray(0, backupCrypto.MAGIC.length).equals(backupCrypto.MAGIC)) {
      const tmp = path.join(os.tmpdir(), `karobar-upload-validate-${process.pid}-${Date.now()}.enc`);
      try {
        await fs.promises.writeFile(tmp, buffer);
        const parsed = await backupCrypto.readHeader(tmp);
        if (!parsed) return res.json({ valid: false, kind: 'encrypted', errors: ['Encrypted backup header is damaged.'] });
        const out = { valid: true, kind: 'encrypted', encrypted: true,
          original_filename: parsed.header.original_filename, errors: [] };
        if (data.encryption_secret) {
          const dec = await decryptBackupToTemp(pool, tmp, data.encryption_secret);
          try {
            if (/\.sqlite$/i.test(parsed.header.original_filename || '')) {
              const info = inspectSqliteBackup(dec.path);
              out.integrity = info.integrity;
              out.valid = info.integrity === 'ok' && !(info.missing_tables || []).length;
            }
            out.decrypt_verified = true;
          } finally { await dec.cleanup(); }
        }
        return res.json(out);
      } catch (e) {
        return res.json({ valid: false, kind: 'encrypted', errors: [e.message] });
      } finally {
        try { await fs.promises.unlink(tmp); } catch { /* gone */ }
      }
    }
    if (buffer && buffer.subarray(0, 15).toString('utf8').startsWith('SQLite format 3')) {
      if (DRIVER === 'mysql') {
        return res.json({ valid: false, errors: ['SQLite backup cannot be restored into MySQL.'] });
      }
      const tmp = path.join(require('os').tmpdir(), `karobar-upload-validate-${process.pid}-${Date.now()}.sqlite`);
      try {
        await fs.promises.writeFile(tmp, buffer);
        const info = inspectSqliteBackup(tmp);
        const ok = info.integrity === 'ok' && !(info.missing_tables || []).length;
        return res.json({ valid: ok, kind: 'sqlite', ...info,
          errors: ok ? [] : [info.integrity !== 'ok' ? info.integrity : `Not a Karobar backup — missing tables: ${info.missing_tables.join(', ')}`] });
      } catch (e) {
        return res.json({ valid: false, kind: 'sqlite', errors: [e.message] });
      } finally {
        try { await fs.promises.unlink(tmp); } catch { /* gone */ }
      }
    }
    const result = validateSqlDump(sql);
    res.json({ valid: result.valid, kind: 'mysql-dump', errors: result.errors });
  } catch (e) { next(e); }
});

// POST /api/backups/upload
router.post('/backups/upload', requirePerm('backup.upload'), async (req, res, next) => {
  try {
    const { data, buffer, sql, originalName: uploadedName } = await backupUploadPayload(req, res);
    if (!sql && !buffer) return validationError(res, { file: ['The file field is required.'] });
    const byteLength = buffer ? buffer.length : Buffer.byteLength(sql, 'utf8');
    if (byteLength > 512 * 1024 * 1024) {
      return res.status(422).json({ message: 'Validation failed', errors: ['The file must not be greater than 512000 kilobytes.'] });
    }
    const isEncrypted = Boolean(buffer
      && buffer.subarray(0, backupCrypto.MAGIC.length).equals(backupCrypto.MAGIC));
    const isSqlite = Boolean(buffer && buffer.subarray(0, 15).toString('utf8').startsWith('SQLite format 3'));
    if (isSqlite && DRIVER === 'mysql') {
      return res.status(422).json({ message: 'Invalid backup file', errors: ['SQLite backup cannot be restored into MySQL.'] });
    }
    if (!isSqlite && !isEncrypted) {
      const check = validateSqlDump(sql);
      if (!check.valid) return res.status(422).json({ message: 'Invalid backup file', errors: check.errors });
    }
    await ensureBackupDir();
    const filename = `upload-${stamp()}-database.${isEncrypted ? 'sqlite.enc' : isSqlite ? 'sqlite' : 'sql'}`;
    const filepath = backupFilePath(filename);
    await fs.promises.writeFile(filepath, (isSqlite || isEncrypted) ? buffer : sql,
      (isSqlite || isEncrypted) ? undefined : 'utf8');
    let uploadMeta = {};
    let uploadType = 'database';
    if (isEncrypted) {
      try {
        const parsed = await backupCrypto.readHeader(filepath);
        if (!parsed) throw new Error('Encrypted backup header is damaged.');
        uploadMeta = {
          encrypted: true,
          encryption: { alg: 'AES-256-GCM', key_id: parsed.header.key_id },
          original_filename: parsed.header.original_filename,
        };
        if ((parsed.header.original_ext || '') === 'json') uploadType = 'settings';
      } catch (e) {
        try { await fs.promises.unlink(filepath); } catch { /* gone */ }
        return res.status(422).json({ message: 'Invalid backup file', errors: [e.message] });
      }
    }
    if (isSqlite) {
      try {
        const info = inspectSqliteBackup(filepath);
        if (info.integrity !== 'ok') throw new Error(info.integrity);
        if ((info.missing_tables || []).length) throw new Error(`Not a Karobar backup — missing tables: ${info.missing_tables.join(', ')}`);
        uploadMeta = { driver: 'sqlite', integrity: 'ok', tables: info.tables };
      } catch (e) {
        try { await fs.promises.unlink(filepath); } catch { /* gone */ }
        return res.status(422).json({ message: 'Invalid backup file', errors: [e.message] });
      }
    }
    const size = (await fs.promises.stat(filepath)).size;
    const originalName = uploadedName || data.filename || filename;
    const [ins] = await pool.query(
      `INSERT INTO backup_logs
         (filename, type, size, path, metadata, created_by, is_automated, storage_destination,
          remote_status, status, error_message)
       VALUES (?, ?, ?, ?, ?, ?, 0, 'local', 'skipped', 'completed', NULL)`,
      [filename, uploadType, size, filename, JSON.stringify({ original_name: originalName, ...uploadMeta }), req.user.id ? String(req.user.id) : null]);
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
      await restoreBackupFile(backup, filepath, data.encryption_secret);
      await pool.query("UPDATE backup_logs SET status = 'restored' WHERE id = ?", [backup.id]);
      return res.json({ message: 'Backup restored successfully. Please refresh the page.' });
    } catch (e) {
      return res.status(422).json({ message: `Restore failed: ${e.message}`, error: e.message });
    }
  } catch (e) { next(e); }
});

module.exports = router;
