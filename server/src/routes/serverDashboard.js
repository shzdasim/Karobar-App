// Server Dashboard (web-adapted) — port of the .NET TerminalController's
// server-side endpoints (GET /api/terminals, GET /api/server/diagnostics,
// GET|POST /api/server/export-database, POST /api/server/import-database).
//
// WEB-ADAPTED SCOPE (per task): no multi-terminal machine management, no LAN
// terminal discovery, no network-terminal settings. Instead:
//   - server diagnostics (Node runtime, MySQL status + table counts, disk
//     usage of the data/backup dir),
//   - connected-session overview (active Sanctum personal_access_tokens:
//     user, token name, last used, expiry — read-only list + revoke),
//   - database export/import, which DELEGATE to the existing backups module
//     (server/src/routes/backups.js) over an internal loopback HTTP call —
//     the same pattern invoiceDrafts.js already uses to post drafts to the
//     invoice routers. No mysqldump/restore logic is duplicated here:
//     export = POST /api/backups {type:'database'} then stream
//     GET /api/backups/:id/download; import = POST /api/backups/upload then
//     POST /api/backups/upload/restore (password-verified, auth-preserving).
//   - GET /api/terminals + registry/seats/server-mode live in
//     routes/terminals.js (multi-terminal Phase 1A real registry).
//
// Permissions (NEW — coordinator must add them to the PERMISSIONS array in
// server/src/seed.js; Admin bypasses via isAdmin, so admin works today):
//   server.view   — diagnostics, sessions list, terminals list
//   server.manage — revoke a session, export / import the database
// Export/import delegation additionally requires the caller's token to pass
// the backups module's own gates (backup.create / backup.view /
// backup.upload / backup.restore); Admin holds all of those.
//
// No new table is needed: sessions read the existing personal_access_tokens
// table. Token values are NEVER exposed: only a prefix/last-4 of the stored
// sha256 hash is shown (the plain token is not stored anywhere).
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { pool } = require('../db');
const { authMiddleware, requirePerm, deleteUserTokens } = require('../auth');
const { serialize, validationError } = require('../helpers');
const terminalsSvc = require('../services/terminals');
const pairingSvc = require('../services/pairing');
const lanTransport = require('../services/lanTransport');

// SQ2-BUG-05: the dashboard labelled the database "MySQL" even on SQLite
// (driver + hints hardcoded). Report the real driver, like db.js does.
const DB_DRIVER = (process.env.DB_DRIVER || 'sqlite').toLowerCase();
const DB_LABEL = DB_DRIVER === 'mysql' ? 'MySQL' : 'SQLite';

const router = express.Router();
router.use(authMiddleware);

const BACKUP_DIR = path.join(os.homedir(), 'workspace', 'karobar-backups');
const UPLOAD_DIR = path.join(__dirname, '..', '..', 'public', 'storage', 'uploads');
const DB_NAME = process.env.DB_NAME || 'karobar';
const PORT = process.env.PORT || 3001;
// Same loopback base invoiceDrafts.js uses for its internal POSTs.
const LOOPBACK = `http://127.0.0.1:${PORT}`;

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return 'Unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)));
  return `${Math.round((bytes / Math.pow(1024, i)) * 100) / 100} ${units[i]}`;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// Never expose a token value: the stored value is a sha256 hash, and even
// that is shown only as first-8 … last-4.
function tokenPreview(stored) {
  if (!stored || typeof stored !== 'string') return null;
  if (stored.length <= 12) return `${stored.slice(0, 4)}…`;
  return `${stored.slice(0, 8)}…${stored.slice(-4)}`;
}

function publicSession(row, currentTokenId) {
  return {
    id: row.id,
    name: row.name,
    token_preview: tokenPreview(row.token),
    abilities: (() => { try { return JSON.parse(row.abilities || '[]'); } catch { return []; } })(),
    user: row.tokenable_id ? { id: row.tokenable_id, name: row.user_name || null, email: row.user_email || null } : null,
    terminal_id: row.terminal_id ?? null,
    device_label: row.device_label ?? null,
    last_ip: row.last_ip ?? null,
    last_used_at: row.last_used_at,
    expires_at: row.expires_at,
    created_at: row.created_at,
    is_current: currentTokenId ? Number(row.id) === Number(currentTokenId) : false,
    is_expired: row.expires_at ? new Date(row.expires_at).getTime() < Date.now() : false,
  };
}

// Forward the caller's bearer token to an internal backups-module endpoint.
async function callBackups(req, method, url, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (req.headers.authorization) headers.Authorization = req.headers.authorization;
  const res = await fetch(`${LOOPBACK}${url}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res;
}

// Multi-terminal diagnostics (Phase 1D): registry/seats, pairing, TLS +
// discovery state, server fingerprint, idempotency record counts and
// the writer-coordination inventory summary. Every sub-read is
// best-effort: a failure reports nulls/zeros for that slice instead of
// breaking the whole diagnostics page (standalone included).
let writerInventoryCache = null;
async function writerInventorySummarySafe() {
  if (writerInventoryCache) return writerInventoryCache;
  try {
    // Lazy require: the inventory module is Phase 1D work; if it is
    // absent (older build) diagnostics still renders with nulls.
    const mod = require('../services/writerInventory');
    const fn = mod.writerInventorySummary || mod.summary
      || (mod.default && (mod.default.writerInventorySummary || mod.default.summary));
    if (typeof fn !== 'function') return null;
    const summary = await fn();
    if (summary && typeof summary === 'object') writerInventoryCache = summary;
    return summary || null;
  } catch {
    return null;
  }
}

function terminalOnline(t) {
  if (t.is_server) return true;
  if (!t.last_seen_at) return false;
  const seen = new Date(t.last_seen_at).getTime();
  return Number.isFinite(seen) && Date.now() - seen < 5 * 60 * 1000;
}

async function multiTerminalDiagnostics() {
  const out = {
    server_mode: false,
    terminals: [],
    seats: { used: 0, allowed: null, unlimited: false },
    entitlement: null,
    pairing: { code_open: false, pending_requests: 0 },
    tls: { listening: false, port: null, error: null, started_at: null },
    discovery: { advertising: false, port: null, error: null, started_at: null, service: null },
    server_fingerprint: null,
    idempotency: { total: 0, tombstones: 0, bodies_retained: 0 },
    writer_inventory: null,
    live_billing: { events_total: 0, unpublished: 0, latest_seq: 0, subscribers: 0 },
  };
  try {
    const summary = await terminalsSvc.registrySummary();
    out.server_mode = Boolean(summary.server_mode);
    out.seats = summary.seats;
    out.entitlement = summary.entitlement || null;
    out.terminals = (summary.terminals || []).map((t) => ({
      id: Number(t.id),
      name: t.name,
      status: t.status,
      is_server: Boolean(t.is_server),
      last_seen_at: t.last_seen_at || null,
      online: terminalOnline(t),
    }));
  } catch { /* registry unreadable: report defaults above */ }
  try {
    const [codeOpen, requests] = await Promise.all([
      pairingSvc.pairingOpen(),
      pairingSvc.listPairingRequests(),
    ]);
    out.pairing = {
      code_open: Boolean(codeOpen),
      pending_requests: (requests || []).filter((r) => r.status === 'pending').length,
    };
  } catch { /* pairing tables absent pre-1B */ }
  try {
    const transport = await lanTransport.transportStatus();
    if (transport.tls) {
      out.tls = {
        listening: Boolean(transport.tls.listening),
        port: transport.tls.port ?? null,
        error: transport.tls.error || null,
        started_at: transport.tls.started_at || null,
      };
    }
    if (transport.discovery) {
      out.discovery = {
        advertising: Boolean(transport.discovery.advertising),
        port: transport.discovery.port ?? null,
        error: transport.discovery.error || null,
        started_at: transport.discovery.started_at || null,
        service: transport.discovery.service || null,
      };
    }
    out.server_fingerprint = transport.identity?.fingerprint
      || transport.tls?.fingerprint || null;
  } catch { /* identity/TLS unavailable: null fingerprint */ }
  try {
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN tombstoned_at IS NOT NULL THEN 1 ELSE 0 END) AS tombstones,
              SUM(CASE WHEN response_body IS NOT NULL THEN 1 ELSE 0 END) AS bodies_retained
         FROM idempotency_records`);
    const row = rows[0] || {};
    out.idempotency = {
      total: Number(row.total || 0),
      tombstones: Number(row.tombstones || 0),
      bodies_retained: Number(row.bodies_retained || 0),
    };
  } catch { /* table not created yet: zeros */ }
  try {
    const [rows] = await pool.query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN published_at IS NULL THEN 1 ELSE 0 END) AS unpublished,
              COALESCE(MAX(id), 0) AS latest_seq
         FROM live_billing_events`);
    const row = rows[0] || {};
    out.live_billing = {
      events_total: Number(row.total || 0),
      unpublished: Number(row.unpublished || 0),
      latest_seq: Number(row.latest_seq || 0),
      subscribers: require('../services/liveBilling').liveBillingSubscriberCount(),
    };
  } catch { /* outbox not created yet: zeros */ }
  out.writer_inventory = await writerInventorySummarySafe();
  return out;
}

// GET /api/server/diagnostics — mirrors the .NET Diagnostics() checks, but
// for the Node/MySQL web server: runtime, MySQL, storage. No LAN/firewall
// checks (web-adapted: this server is not a Windows LAN host).
router.get('/server/diagnostics', requirePerm('server.view'), async (req, res, next) => {
  try {
    const mem = process.memoryUsage();
    const uptimeSec = Math.floor(process.uptime());

    // 1. MySQL latency + version + table counts + size.
    let dbStatus = 'ok';
    let dbLatencyMs = 0;
    let dbVersion = 'unknown';
    let dbHint = `${DB_LABEL} connection healthy.`;
    let tables = 0;
    let approxRows = 0;
    let dbSizeBytes = 0;
    try {
      const t0 = Date.now();
      await pool.query('SELECT 1 AS one');
      dbLatencyMs = Date.now() - t0;
      const [[v]] = await pool.query('SELECT VERSION() AS v');
      dbVersion = v.v || 'unknown';
      const [[counts]] = await pool.query(
        `SELECT COUNT(*) AS tables, COALESCE(SUM(TABLE_ROWS), 0) AS row_count,
                COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS bytes
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`,
        [DB_NAME]);
      tables = Number(counts.tables || 0);
      approxRows = Number(counts.row_count || 0);
      dbSizeBytes = Number(counts.bytes || 0);
      if (dbLatencyMs > 1000) {
        dbStatus = 'warn';
        dbHint = `MySQL responded slowly (${dbLatencyMs} ms). Check the database server load.`;
      }
    } catch (e) {
      dbStatus = 'error';
      dbHint = e.message;
    }

    // 2. Disk free space + writability of the data (backup) directory.
    let storageStatus = 'ok';
    let storageSummary = 'All directories writable';
    let storageHint = 'Required for database backups and exports.';
    let diskFreeBytes = null;
    let diskTotalBytes = null;
    try {
      await fs.promises.mkdir(BACKUP_DIR, { recursive: true });
      const probe = path.join(BACKUP_DIR, `.write-probe-${Date.now()}`);
      await fs.promises.writeFile(probe, 'ok');
      await fs.promises.unlink(probe);
      try {
        const st = await fs.promises.statfs(BACKUP_DIR);
        diskFreeBytes = st.bfree * st.bsize;
        diskTotalBytes = st.blocks * st.bsize;
      } catch { /* statfs unavailable on this platform */ }
      if (diskFreeBytes !== null) {
        storageSummary = `Writable • ${formatBytes(diskFreeBytes)} free of ${formatBytes(diskTotalBytes)} (${BACKUP_DIR})`;
        if (diskFreeBytes < 1024 * 1024 * 1024) {
          storageStatus = 'warn';
          storageHint = 'Low disk space (< 1 GB free). Clear old backups or free space on the server drive.';
        }
      } else {
        storageSummary = `Writable (${BACKUP_DIR})`;
      }
    } catch (e) {
      storageStatus = 'error';
      storageSummary = 'Storage write test failed';
      storageHint = e.message;
    }

    // 3. Node runtime.
    const runtimeStatus = 'ok';
    const heapMb = Math.round(mem.heapUsed / 1024 / 1024);
    const heapTotalMb = Math.round(mem.heapTotal / 1024 / 1024);

    const checks = [
      {
        id: 'database',
        title: `Database Engine (${DB_LABEL})`,
        status: dbStatus,
        latency_ms: dbLatencyMs,
        summary: `${DB_LABEL} ${dbVersion} (${dbLatencyMs} ms • ${tables} tables • ~${approxRows.toLocaleString()} rows • ${formatBytes(dbSizeBytes)})`,
        hint: dbHint,
      },
      {
        id: 'runtime',
        title: 'Node.js Runtime',
        status: runtimeStatus,
        latency_ms: 0,
        summary: `${process.version} • uptime ${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m • heap ${heapMb} / ${heapTotalMb} MB • PID ${process.pid}`,
        hint: `Express + ${DB_LABEL} backend serving the React SPA on port ${PORT}.`,
      },
      {
        id: 'storage',
        title: 'Disk Space & Storage Permissions',
        status: storageStatus,
        summary: storageSummary,
        hint: storageHint,
      },
      {
        id: 'sessions',
        title: 'Connected Sessions',
        status: 'ok',
        summary: 'Active Sanctum tokens listed below; revoke any session you do not recognise.',
        hint: 'Sessions expire automatically (default 20 minutes, 24h with Remember Me).',
      },
    ];

    const [lastBackup] = await pool.query(
      "SELECT id, filename, type, size, created_at FROM backup_logs WHERE status = 'completed' ORDER BY created_at DESC, id DESC LIMIT 1").catch(() => [[]]);

    const multiTerminal = await multiTerminalDiagnostics();
    const onlineCount = multiTerminal.terminals.filter((t) => t.online && t.status === 'authorized').length;
    checks.push({
      id: 'multi_terminal',
      title: 'Multi-Terminal (Server Mode)',
      status: multiTerminal.server_mode
        && (!multiTerminal.tls.listening || (multiTerminal.writer_inventory && multiTerminal.writer_inventory.unclassified > 0))
        ? 'warn' : 'ok',
      summary: multiTerminal.server_mode
        ? `Server mode ON • ${onlineCount} terminal(s) online • seats ${multiTerminal.seats.used}/${multiTerminal.seats.unlimited ? 'unlimited' : (multiTerminal.seats.allowed ?? '—')} • TLS ${multiTerminal.tls.listening ? `listening :${multiTerminal.tls.port}` : 'not listening'} • discovery ${multiTerminal.discovery.advertising ? 'advertising' : 'off'}`
        : 'Server mode OFF — standalone. Counters are not connected.',
      hint: multiTerminal.server_mode
        ? 'Browser POS mutations are refused server-side; counters sell with their terminal credential. Back-office reads keep working.'
        : 'Turn server mode on from Terminals & Server Mode above (Platinum) to connect counters.',
    });

    res.json(serialize({
      ok: true,
      checked_at: new Date().toISOString(),
      node_version: process.version,
      platform: `${os.platform()} ${os.arch()}`,
      os_release: os.release(),
      hostname: os.hostname(),
      uptime_seconds: uptimeSec,
      memory: {
        rss: mem.rss, heap_used: mem.heapUsed, heap_total: mem.heapTotal,
        external: mem.external, rss_formatted: formatBytes(mem.rss),
        heap_used_formatted: formatBytes(mem.heapUsed),
      },
      database: {
        driver: DB_DRIVER, name: DB_NAME, status: dbStatus, latency_ms: dbLatencyMs,
        version: dbVersion, tables, approx_rows: approxRows, size_bytes: dbSizeBytes,
        size_formatted: formatBytes(dbSizeBytes),
      },
      disk: {
        path: BACKUP_DIR, status: storageStatus,
        free_bytes: diskFreeBytes, total_bytes: diskTotalBytes,
        free_formatted: diskFreeBytes !== null ? formatBytes(diskFreeBytes) : null,
        total_formatted: diskTotalBytes !== null ? formatBytes(diskTotalBytes) : null,
      },
      last_backup: lastBackup && lastBackup.length ? lastBackup[0] : null,
      multi_terminal: multiTerminal,
      checks,
    }));
  } catch (e) { next(e); }
});

// GET /api/server/sessions — active (unexpired) Sanctum token sessions.
router.get('/server/sessions', requirePerm('server.view'), async (req, res, next) => {
  try {
    // NOTE: tokenable_type is stored as 'AppModelsUser' in this DB (the
    // inline 'App\Models\User' literal in auth.js loses its backslashes to
    // MySQL escape handling), so match both spellings. And compare expiry
    // against UTC_TIMESTAMP(), not NOW(): expires_at is stored in UTC while
    // this MySQL server's NOW() runs on local (PKT) time.
    const [rows] = await pool.query(
      `SELECT pat.*, u.name AS user_name, u.email AS user_email
         FROM personal_access_tokens pat
         LEFT JOIN users u ON u.id = pat.tokenable_id
        WHERE pat.tokenable_type IN (?, ?)
          AND (pat.expires_at IS NULL OR pat.expires_at > UTC_TIMESTAMP())
        ORDER BY pat.last_used_at DESC, pat.id DESC`,
      ['App\\Models\\User', 'AppModelsUser']);
    const currentId = req.tokenRow ? req.tokenRow.id : null;
    res.json({
      sessions: serialize(rows.map((r) => publicSession(r, currentId))),
      total: rows.length,
      current_session_id: currentId ? Number(currentId) : null,
    });
  } catch (e) { next(e); }
});

// POST /api/server/sessions/:id/revoke — delete one token (log that session out).
router.post('/server/sessions/:id/revoke', requirePerm('server.manage'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(404).json({ message: 'Session not found' });
    if (req.tokenRow && Number(req.tokenRow.id) === id) {
      return res.status(422).json({ message: 'You cannot revoke the session you are currently using. Log out from that device instead, or use another session.' });
    }
    const [rows] = await pool.query('SELECT id FROM personal_access_tokens WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Session not found' });
    await pool.query('DELETE FROM personal_access_tokens WHERE id = ?', [id]);
    res.json({ message: 'Session revoked successfully.', id });
  } catch (e) { next(e); }
});

// POST /api/server/users/:id/logout-everywhere — admin revokes every
// session of a user (Phase 0.2: login no longer kicks, so this explicit
// action is how a lost counter / departed cashier is cut off everywhere).
router.post('/server/users/:id/logout-everywhere', requirePerm('server.manage'), async (req, res, next) => {
  try {
    const targetId = Number(req.params.id);
    const [rows] = await pool.query('SELECT id FROM users WHERE id = ? LIMIT 1', [targetId]);
    if (!rows.length) return res.status(404).json({ message: 'User not found' });
    await deleteUserTokens(targetId);
    res.json({ message: 'All sessions for this user have been revoked.', user_id: targetId });
  } catch (e) { next(e); }
});

// GET /api/terminals lives in routes/terminals.js (Phase 1A real registry;
// the old hardcoded fake single-terminal response is gone).

// GET|POST /api/server/export-database — delegates to the backups module:
// create a 'database' backup, then stream its file back as a download.
// (Same mysqldump + backup_logs logic as POST /api/backups + download;
// nothing duplicated here.)
async function exportDatabase(req, res, next) {
  try {
    let created;
    try {
      created = await callBackups(req, 'POST', '/api/backups', { type: 'database' });
    } catch (e) {
      return res.status(503).json({ message: `Database export failed: ${e.message}` });
    }
    const createdBody = await created.json().catch(() => ({}));
    if (!created.ok || !createdBody.backup || !createdBody.backup.id) {
      return res.status(created.status || 500).json({
        message: createdBody.message || 'Failed to generate database export file.',
        error: createdBody.error || createdBody.message,
      });
    }
    const backupId = createdBody.backup.id;
    let fileRes;
    try {
      fileRes = await callBackups(req, 'GET', `/api/backups/${backupId}/download`);
    } catch (e) {
      return res.status(503).json({ message: `Database export failed: ${e.message}` });
    }
    if (!fileRes.ok) {
      const errBody = await fileRes.json().catch(() => ({}));
      return res.status(fileRes.status || 500).json({ message: errBody.message || 'Failed to generate database export file.' });
    }
    const filename = `karobar-database-${stamp()}.sql`;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (fileRes.headers.get('content-length')) {
      res.setHeader('Content-Length', fileRes.headers.get('content-length'));
    }
    // Stream the download through instead of buffering the whole dump.
    Readable.fromWeb(fileRes.body).pipe(res);
  } catch (e) { next(e); }
}
router.get('/server/export-database', requirePerm('server.manage'), exportDatabase);
router.post('/server/export-database', requirePerm('server.manage'), exportDatabase);

// POST /api/server/import-database — delegates to the backups module:
// upload the dump (POST /api/backups/upload) then restore it
// (POST /api/backups/upload/restore, password-verified, current auth rows
// preserved — same as the Backups page). Accepts either a multipart file
// upload (field "file"; the global multer middleware caps files at 10 MB)
// or JSON { filename, sql } / { filename, content_base64 } for larger dumps.
router.post('/server/import-database', requirePerm('server.manage'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const password = String(data.password || '');
    if (!password || password.length < 6) {
      return validationError(res, { password: ['The password field is required and must be at least 6 characters.'] });
    }
    let sql = data.sql || (data.content_base64 ? Buffer.from(String(data.content_base64), 'base64').toString('utf8') : null);
    let filename = data.filename || null;
    let uploadedPath = null;
    if (!sql && Array.isArray(req.files)) {
      const f = req.files.find((x) => x.fieldname === 'file') || req.files[0];
      if (f) {
        uploadedPath = f.path;
        filename = f.originalname || f.filename;
        sql = await fs.promises.readFile(f.path, 'utf8').catch(() => null);
      }
    }
    // The global multipart middleware mirrors the stored path into
    // req.body.file as "uploads/<name>" when no req.files entry matched.
    if (!sql && typeof data.file === 'string' && data.file.startsWith('uploads/')) {
      uploadedPath = path.join(UPLOAD_DIR, path.basename(data.file));
      filename = path.basename(data.file);
      sql = await fs.promises.readFile(uploadedPath, 'utf8').catch(() => null);
    }
    try {
      if (!sql) return validationError(res, { file: ['The file field is required.'] });
      if (Buffer.byteLength(sql, 'utf8') > 512 * 1024 * 1024) {
        return res.status(422).json({ message: 'Validation failed', errors: ['The file must not be greater than 512000 kilobytes.'] });
      }
      // 1. Upload the dump into backup_logs via the backups module.
      const upRes = await callBackups(req, 'POST', '/api/backups/upload', {
        filename: filename || `import-${stamp()}.sql`,
        sql,
      });
      const upBody = await upRes.json().catch(() => ({}));
      if (!upRes.ok || !upBody.backup || !upBody.backup.id) {
        return res.status(upRes.status || 422).json({
          message: upBody.message || 'Invalid backup file',
          errors: upBody.errors || [upBody.message || 'Invalid backup file'],
        });
      }
      // 2. Restore it (password-verified, preserves current tokens/users).
      const rsRes = await callBackups(req, 'POST', '/api/backups/upload/restore', {
        file_id: upBody.backup.id,
        password,
      });
      const rsBody = await rsRes.json().catch(() => ({}));
      if (!rsRes.ok) {
        return res.status(rsRes.status || 422).json({
          message: rsBody.message || 'Restore failed',
          error: rsBody.error || rsBody.message,
        });
      }
      return res.json({
        ok: true,
        message: 'Database imported successfully. Please refresh the page.',
        backup_id: upBody.backup.id,
        filename: upBody.backup.filename,
      });
    } finally {
      if (uploadedPath) fs.promises.unlink(uploadedPath).catch(() => {});
    }
  } catch (e) { next(e); }
});

module.exports = router;
