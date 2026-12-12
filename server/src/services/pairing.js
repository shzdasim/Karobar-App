// Secure pairing (multi-terminal Phase 1B).
//
// Join flow (no typed address, no permanent credential before approval):
//   1. Admin on the shop server opens pairing: a 6-digit code is
//      generated, shown on the server screen, valid 5 minutes,
//      single-use, invalidated after 5 wrong attempts. Only its hash
//      is stored. Generating a new code invalidates the previous one.
//   2. The counter (which discovered the server by mDNS and whose
//      human picked this shop by name + fingerprint) presents the code
//      over the TLS listener with its device uuid + counter name.
//      Correct code => a PENDING registry row (no permanent credential,
//      1A correction 3) + a pairing request holding a short-lived
//      pairing-session secret (returned once, hash stored). The code
//      is consumed. Wrong code => attempt counted, rate limited per IP.
//   3. Admin approves or rejects the named request on the server.
//      Approval runs the 1A authorize transition (atomic seat check).
//      The credential generated there is DISCARDED — nothing secret is
//      stored for delivery. At claim time the credential is rotated
//      and the fresh secret delivered exactly once over TLS, so a
//      database read during the claim window yields no usable
//      credential, and the admin response never contains one.
//      Rejection revokes the pending row.
//   4. The counter claims with its pairing secret over TLS: pending =>
//      keep waiting; approved => credential delivered exactly once,
//      claim closed; rejected/expired => plain refusal, re-pair
//      from scratch. Requests expire after 30 minutes.
//
// A revoked device re-pairing is NOT silent: the new request is
// flagged previously_revoked for the admin, approval is still
// required, and it lands as a NEW registry row with a NEW credential
// (the revoked row stays closed for attribution history).
//
// Pairing tables are import-protected like `terminals`
// (routes/sqliteImport.js): an import must never resurrect pairing
// state.
const crypto = require('crypto');
const { pool } = require('../db');
const terminals = require('./terminals');
const { TerminalError } = terminals;

const DB_DRIVER = terminals.DB_DRIVER;
const isSqlite = DB_DRIVER !== 'mysql';

const CODE_TTL_MS = 5 * 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
const REQUEST_TTL_MS = 30 * 60 * 1000;
// Per-IP join rate limit: failures in a rolling window.
const JOIN_FAIL_LIMIT = 10;
const JOIN_FAIL_WINDOW_MS = 10 * 60 * 1000;
const joinFailures = new Map(); // ip -> [timestamps]

let tablesReady = null;
function ensurePairingTables() {
  if (!tablesReady) {
    tablesReady = (async () => {
      const codeDdl = isSqlite
        ? `CREATE TABLE IF NOT EXISTS terminal_pairing_codes (
             id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
             code_hash VARCHAR(64) NOT NULL,
             status VARCHAR(16) NOT NULL DEFAULT 'active',
             attempts INTEGER NOT NULL DEFAULT 0,
             expires_at TEXT NOT NULL,
             created_by INTEGER NULL,
             created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
             used_at TEXT NULL
           )`
        : `CREATE TABLE IF NOT EXISTS terminal_pairing_codes (
             id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
             code_hash VARCHAR(64) NOT NULL,
             status VARCHAR(16) NOT NULL DEFAULT 'active',
             attempts INT NOT NULL DEFAULT 0,
             expires_at DATETIME NOT NULL,
             created_by BIGINT UNSIGNED NULL,
             created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
             used_at DATETIME NULL,
             PRIMARY KEY (id), KEY idx_pairing_codes_status (status)
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
      const reqDdl = isSqlite
        ? `CREATE TABLE IF NOT EXISTS terminal_pairing_requests (
             id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
             terminal_id INTEGER NULL,
             device_uuid VARCHAR(64) NOT NULL,
             name VARCHAR(255) NOT NULL,
             hostname VARCHAR(255) NULL,
             shell_version VARCHAR(64) NULL,
             pairing_secret_hash VARCHAR(64) NOT NULL,
             status VARCHAR(16) NOT NULL DEFAULT 'pending',
             previously_revoked INTEGER NOT NULL DEFAULT 0,
             ip VARCHAR(45) NULL,
             expires_at TEXT NOT NULL,
             approved_at TEXT NULL,
             rejected_at TEXT NULL,
             delivered_at TEXT NULL,
             created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
           )`
        : `CREATE TABLE IF NOT EXISTS terminal_pairing_requests (
             id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
             terminal_id BIGINT UNSIGNED NULL,
             device_uuid VARCHAR(64) NOT NULL,
             name VARCHAR(255) NOT NULL,
             hostname VARCHAR(255) NULL,
             shell_version VARCHAR(64) NULL,
             pairing_secret_hash VARCHAR(64) NOT NULL,
             status VARCHAR(16) NOT NULL DEFAULT 'pending',
             previously_revoked TINYINT(1) NOT NULL DEFAULT 0,
             ip VARCHAR(45) NULL,
             expires_at DATETIME NOT NULL,
             approved_at DATETIME NULL,
             rejected_at DATETIME NULL,
             delivered_at DATETIME NULL,
             created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
             PRIMARY KEY (id), KEY idx_pairing_requests_status (status)
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
      await pool.query(codeDdl);
      await pool.query(reqDdl);
      if (isSqlite) {
        for (const idx of [
          'CREATE INDEX IF NOT EXISTS idx_pairing_codes_status ON terminal_pairing_codes (status)',
          'CREATE INDEX IF NOT EXISTS idx_pairing_requests_status ON terminal_pairing_requests (status)',
        ]) {
          try { await pool.query(idx); } catch { /* already exists */ }
        }
      }
    })().catch((e) => { tablesReady = null; throw e; });
  }
  return tablesReady;
}

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
function timingSafeEqualHex(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
const iso = (ms) => new Date(ms).toISOString();
const parseTime = (v) => {
  if (!v) return NaN;
  const s = String(v);
  // SQLite CURRENT_TIMESTAMP is UTC without zone; our own writes are ISO.
  return new Date(s.endsWith('Z') || s.includes('+') ? s : s.replace(' ', 'T') + 'Z').getTime();
};

function recordJoinFailure(ip, now = Date.now()) {
  const key = String(ip || 'unknown');
  const list = (joinFailures.get(key) || []).filter((t) => now - t < JOIN_FAIL_WINDOW_MS);
  list.push(now);
  joinFailures.set(key, list);
  if (joinFailures.size > 10000) joinFailures.clear();
  return list.length;
}
function joinRateLimited(ip, now = Date.now()) {
  const list = (joinFailures.get(String(ip || 'unknown')) || [])
    .filter((t) => now - t < JOIN_FAIL_WINDOW_MS);
  return list.length >= JOIN_FAIL_LIMIT;
}

// Admin opens pairing. Returns the code ONCE (hash stored); any prior
// active code is invalidated so exactly one code is live at a time.
async function createPairingCode({ createdBy } = {}) {
  await ensurePairingTables();
  if (!(await terminals.isServerModeOn())) {
    throw new TerminalError(422, 'Turn on server mode before pairing a counter.');
  }
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const expiresAt = Date.now() + CODE_TTL_MS;
  await pool.query("UPDATE terminal_pairing_codes SET status = 'invalidated' WHERE status = 'active'");
  await pool.query(
    `INSERT INTO terminal_pairing_codes (code_hash, status, attempts, expires_at, created_by)
     VALUES (?, 'active', 0, ?, ?)`,
    [sha256(code), iso(expiresAt), createdBy ? Number(createdBy) : null],
  );
  return { code, expires_at: iso(expiresAt), ttl_seconds: CODE_TTL_MS / 1000 };
}

async function pairingOpen() {
  try {
    await ensurePairingTables();
    const [rows] = await pool.query(
      "SELECT expires_at FROM terminal_pairing_codes WHERE status = 'active' ORDER BY id DESC LIMIT 1");
    return rows.length > 0 && parseTime(rows[0].expires_at) > Date.now();
  } catch { return false; }
}

async function activeCodeRow() {
  const [rows] = await pool.query(
    "SELECT * FROM terminal_pairing_codes WHERE status = 'active' ORDER BY id DESC LIMIT 1");
  return rows[0] || null;
}

// Counter presents the code. On success: pending registry row +
// pairing request; the pairing secret is returned once. The permanent
// credential does not exist yet.
async function joinPairing({ code, name, uuid, hostname, shellVersion, deviceInfo, ip } = {}) {
  await ensurePairingTables();
  await terminals.ensureTerminalsTable();
  if (!(await terminals.isServerModeOn())) {
    throw new TerminalError(422, 'This PC is not in server mode, so it is not accepting counters.');
  }
  const cleanName = String(name || '').trim().slice(0, 255);
  const cleanUuid = String(uuid || '').trim().slice(0, 64);
  if (!cleanName) throw new TerminalError(422, 'Counter name is required.');
  if (!cleanUuid) throw new TerminalError(422, 'Device identity is required.');
  if (joinRateLimited(ip)) {
    throw new TerminalError(429, 'Too many failed pairing attempts from this device. Wait a few minutes and try again.');
  }
  const row = await activeCodeRow();
  const presented = String(code || '').trim();
  const fail = async (message) => {
    recordJoinFailure(ip);
    throw new TerminalError(403, message);
  };
  if (!row) await fail('Pairing is not open on the shop server. Ask the admin to open pairing and show the code.');
  if (parseTime(row.expires_at) <= Date.now()) {
    await pool.query("UPDATE terminal_pairing_codes SET status = 'expired' WHERE id = ?", [row.id]);
    await fail('That pairing code has expired. Ask the admin for a fresh code.');
  }
  if (!/^\d{6}$/.test(presented) || !timingSafeEqualHex(sha256(presented), row.code_hash)) {
    const attempts = Number(row.attempts || 0) + 1;
    if (attempts >= CODE_MAX_ATTEMPTS) {
      await pool.query(
        "UPDATE terminal_pairing_codes SET attempts = ?, status = 'invalidated' WHERE id = ?",
        [attempts, row.id]);
      await fail('Too many wrong codes — pairing is closed. Ask the admin to open pairing again.');
    }
    await pool.query('UPDATE terminal_pairing_codes SET attempts = ? WHERE id = ?', [attempts, row.id]);
    await fail('That pairing code is not correct.');
  }
  // Correct code: consume it (single-use) before creating anything.
  await pool.query(
    "UPDATE terminal_pairing_codes SET status = 'used', used_at = NOW() WHERE id = ? AND status = 'active'",
    [row.id]);

  const [revoked] = await pool.query(
    "SELECT id FROM terminals WHERE uuid = ? AND status = 'revoked' LIMIT 1", [cleanUuid]);
  const { terminal } = await terminals.createPendingTerminal({
    name: cleanName, uuid: cleanUuid, hostname, shellVersion, deviceInfo,
  });
  const pairingSecret = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + REQUEST_TTL_MS;
  const [res] = await pool.query(
    `INSERT INTO terminal_pairing_requests
       (terminal_id, device_uuid, name, hostname, shell_version, pairing_secret_hash,
        status, previously_revoked, ip, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [terminal.id, cleanUuid, cleanName,
     hostname ? String(hostname).slice(0, 255) : null,
     shellVersion ? String(shellVersion).slice(0, 64) : null,
     sha256(pairingSecret), revoked.length ? 1 : 0,
     ip ? String(ip).slice(0, 45) : null, iso(expiresAt)],
  );
  return {
    request_id: Number(res.insertId),
    pairing_secret: pairingSecret,
    terminal_id: terminal.id,
    status: 'pending',
    expires_at: iso(expiresAt),
  };
}

function publicRequest(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    terminal_id: row.terminal_id ? Number(row.terminal_id) : null,
    device_uuid: row.device_uuid,
    name: row.name,
    hostname: row.hostname,
    shell_version: row.shell_version,
    status: row.status,
    previously_revoked: Number(row.previously_revoked || 0) === 1,
    ip: row.ip,
    expires_at: row.expires_at,
    created_at: row.created_at,
    approved_at: row.approved_at,
    delivered_at: row.delivered_at,
  };
}

async function expireStaleRequests() {
  const [rows] = await pool.query(
    "SELECT id, terminal_id, expires_at FROM terminal_pairing_requests WHERE status IN ('pending', 'approved')");
  const now = Date.now();
  for (const row of rows) {
    if (parseTime(row.expires_at) <= now) {
      await pool.query(
        "UPDATE terminal_pairing_requests SET status = 'expired' WHERE id = ?",
        [row.id]);
      // A never-approved pending row is revoked so the device can
      // pair again cleanly (createPendingTerminal refuses duplicate
      // live uuids). An approved-but-unclaimed terminal keeps its
      // seat/credential state — admin rotates or revokes explicitly.
      if (row.terminal_id) {
        await pool.query(
          "UPDATE terminals SET status = 'revoked', revoked_at = NOW() WHERE id = ? AND status = 'pending'",
          [row.terminal_id]).catch(() => {});
      }
    }
  }
}

async function listPairingRequests() {
  await ensurePairingTables();
  await expireStaleRequests();
  const [rows] = await pool.query(
    'SELECT * FROM terminal_pairing_requests ORDER BY id DESC LIMIT 50');
  return rows.map(publicRequest);
}

// Admin approval: 1A authorize (atomic seat check). The credential
// generated by authorize is discarded; claim rotates + delivers.
async function approvePairingRequest(id) {
  await ensurePairingTables();
  await expireStaleRequests();
  const [rows] = await pool.query('SELECT * FROM terminal_pairing_requests WHERE id = ? LIMIT 1', [Number(id)]);
  const row = rows[0];
  if (!row) throw new TerminalError(404, 'Pairing request not found.');
  if (row.status !== 'pending') {
    throw new TerminalError(422, `This pairing request is ${row.status} and cannot be approved.`);
  }
  const { terminal } = await terminals.transitionTerminal(row.terminal_id, 'authorize');
  await pool.query(
    `UPDATE terminal_pairing_requests
     SET status = 'approved', approved_at = NOW() WHERE id = ?`,
    [row.id]);
  const [fresh] = await pool.query('SELECT * FROM terminal_pairing_requests WHERE id = ?', [row.id]);
  return { request: publicRequest(fresh[0]), terminal };
}

async function rejectPairingRequest(id) {
  await ensurePairingTables();
  const [rows] = await pool.query('SELECT * FROM terminal_pairing_requests WHERE id = ? LIMIT 1', [Number(id)]);
  const row = rows[0];
  if (!row) throw new TerminalError(404, 'Pairing request not found.');
  if (row.status !== 'pending') {
    throw new TerminalError(422, `This pairing request is ${row.status} and cannot be rejected.`);
  }
  await pool.query(
    "UPDATE terminal_pairing_requests SET status = 'rejected', rejected_at = NOW() WHERE id = ?",
    [row.id]);
  if (row.terminal_id) {
    await pool.query(
      "UPDATE terminals SET status = 'revoked', revoked_at = NOW() WHERE id = ? AND status = 'pending'",
      [row.terminal_id]).catch(() => {});
  }
  const [fresh] = await pool.query('SELECT * FROM terminal_pairing_requests WHERE id = ?', [row.id]);
  return { request: publicRequest(fresh[0]) };
}

// Counter claim: pairing secret proves this is the device that joined.
// Credential generated at claim and delivered exactly once.
async function claimPairing({ requestId, pairingSecret } = {}) {
  await ensurePairingTables();
  await expireStaleRequests();
  const [rows] = await pool.query(
    'SELECT * FROM terminal_pairing_requests WHERE id = ? LIMIT 1', [Number(requestId)]);
  const row = rows[0];
  if (!row || !pairingSecret
    || !timingSafeEqualHex(sha256(pairingSecret), row.pairing_secret_hash)) {
    throw new TerminalError(403, 'Pairing session not recognised. Start pairing again.');
  }
  if (row.status === 'pending') return { status: 'pending' };
  if (row.status === 'rejected') {
    return { status: 'rejected', message: 'The shop admin did not approve this counter. Ask them, then pair again.' };
  }
  if (row.status === 'expired') {
    return { status: 'expired', message: 'This pairing request expired. Pair again with a fresh code.' };
  }
  if (row.status === 'delivered') {
    throw new TerminalError(410, 'This pairing credential was already delivered. If the counter lost it, the admin must rotate the credential or re-pair.');
  }
  if (row.status === 'approved') {
    // Rotate-and-deliver: the only copy of this secret leaves over
    // this TLS session; only its hash is stored (1A rule).
    const { credential } = await terminals.rotateTerminalCredential(row.terminal_id);
    await pool.query(
      `UPDATE terminal_pairing_requests
       SET status = 'delivered', delivered_at = NOW() WHERE id = ?`,
      [row.id]);
    return { status: 'approved', credential, terminal_id: Number(row.terminal_id) };
  }
  throw new TerminalError(422, `Unknown pairing state: ${row.status}`);
}

module.exports = {
  CODE_TTL_MS,
  CODE_MAX_ATTEMPTS,
  REQUEST_TTL_MS,
  ensurePairingTables,
  createPairingCode,
  pairingOpen,
  joinPairing,
  listPairingRequests,
  approvePairingRequest,
  rejectPairingRequest,
  claimPairing,
};
