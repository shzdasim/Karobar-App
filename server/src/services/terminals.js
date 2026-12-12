// Terminal registry + seat enforcement + server mode (multi-terminal
// Phase 1A — identity/licensing foundation; pairing/discovery/TLS are 1B).
//
// Canonical terminal statuses ONLY: pending / authorized / blocked /
// revoked. (Phase 0 plumbing used 'active' before the registry existed;
// the Phase 1A migration converts any such row to 'authorized'.)
//   pending    — created, not yet approved. Consumes NO seat and holds
//                NO permanent credential (ChatGPT Phase 1A correction 3:
//                a credential issued before approval could be copied
//                during the pending period and would become active on
//                authorization). The permanent credential is generated
//                at authorize time and shown exactly once; in 1B it is
//                delivered only through the authenticated TLS pairing
//                session after admin approval, and the pairing
//                challenge is a different, short-lived single-use
//                secret. Any secret presented for a pending row is
//                simply invalid — nothing was ever issued to refuse.
//   authorized — approved counter (or the server row). Consumes 1 seat.
//                Only an authorized credential stamps attribution.
//   blocked    — temporarily disabled by admin, re-enableable. The
//                credential is still the terminal's own (hash retained)
//                but refused: no attribution, financial mutations
//                presenting it are rejected, never silently downgraded
//                to unattributed. Still consumes its seat until revoked.
//   revoked    — credential permanently invalidated by status (the
//                hash is retained ONLY so a presented revoked credential
//                is recognised and refused, never downgraded to
//                unattributed), seat released. Must re-pair (new registry
//                row in 1B); a revoked row can never be re-authorized,
//                so its history stays attributable and closed.
//
// The server PC is a first-class registry row (kind='server',
// server_key='server', unique) created when server mode is first
// enabled. It counts as 1 seat and can never be blocked/revoked via
// the API/UI. The registry lives in the shop database, so it survives
// reinstall via database import: `terminals` is a protected table for
// the in-app SQLite import (never overwritten by an import), and the
// installer first-run import adopts the imported DB wholesale (D4:
// users/licenses preserved) — registry rows and credentials come with
// it, counters keep working. If a shop restores an OLD backup taken
// before server mode existed, the server row is simply re-created on
// next enable and counters re-pair; no data is lost either way.
//
// Seat allocation is atomic: every registry mutation runs through one
// in-process queue AND a database transaction that counts seats and
// flips the status together, so two admins authorizing two pending
// terminals with one seat left cannot both succeed. Enforcement is at
// authorize time only — never per-request, never mid-sale.
//
// Server mode: settings.server_mode (default off). Enabling requires a
// valid Platinum licence with the server_terminals module (seat policy
// in services/licenseVerifier.js resolveSeatEntitlement — legacy
// Platinum with seats unset/0 stays unlimited, grandfathered). On the
// MySQL driver enabling is REFUSED: MySQL multi-terminal is explicitly
// disabled until independently tested (idempotency records are not
// atomic with mutations on MySQL — see services/idempotency.js).
// Standalone behaviour is unchanged while server mode is off.
const crypto = require('crypto');
const os = require('os');
const { pool } = require('../db');
const { seatEntitlementForRecord } = require('./licenseVerifier');

const DB_DRIVER = (process.env.DB_DRIVER || 'sqlite').toLowerCase();
const isSqlite = DB_DRIVER !== 'mysql';

const TERMINAL_STATUSES = ['pending', 'authorized', 'blocked', 'revoked'];

class TerminalError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// --- Runtime self-creation (live shop DB is not migrated at boot) ---
let tableReady = null;
function ensureTerminalsTable() {
  if (!tableReady) {
    tableReady = (async () => {
      const ddl = isSqlite
        ? `CREATE TABLE IF NOT EXISTS terminals (
             id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
             uuid VARCHAR(64) NOT NULL,
             name VARCHAR(255) NOT NULL,
             kind VARCHAR(16) NOT NULL DEFAULT 'counter',
             server_key VARCHAR(16) NULL,
             credential_hash VARCHAR(64) NULL,
             credential_version INTEGER NOT NULL DEFAULT 1,
             pending_credential_hash VARCHAR(64) NULL,
             pending_credential_expires_at TEXT NULL,
             status VARCHAR(16) NOT NULL DEFAULT 'pending',
             hostname VARCHAR(255) NULL,
             shell_version VARCHAR(64) NULL,
             device_info TEXT NULL,
             printer_config TEXT NULL,
             whatsapp_toast INTEGER NOT NULL DEFAULT 0,
             fbr_pos_id VARCHAR(255) NULL,
             last_seen_at TEXT NULL,
             last_ip VARCHAR(45) NULL,
             authorized_at TEXT NULL,
             blocked_at TEXT NULL,
             revoked_at TEXT NULL,
             created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
           )`
        : `CREATE TABLE IF NOT EXISTS terminals (
             id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
             uuid VARCHAR(64) NOT NULL,
             name VARCHAR(255) NOT NULL,
             kind VARCHAR(16) NOT NULL DEFAULT 'counter',
             server_key VARCHAR(16) NULL,
             credential_hash VARCHAR(64) NULL,
             credential_version INT NOT NULL DEFAULT 1,
             pending_credential_hash VARCHAR(64) NULL,
             pending_credential_expires_at DATETIME NULL,
             status VARCHAR(16) NOT NULL DEFAULT 'pending',
             hostname VARCHAR(255) NULL,
             shell_version VARCHAR(64) NULL,
             device_info TEXT NULL,
             printer_config TEXT NULL,
             whatsapp_toast TINYINT(1) NOT NULL DEFAULT 0,
             fbr_pos_id VARCHAR(255) NULL,
             last_seen_at DATETIME NULL,
             last_ip VARCHAR(45) NULL,
             authorized_at DATETIME NULL,
             blocked_at DATETIME NULL,
             revoked_at DATETIME NULL,
             created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
             PRIMARY KEY (id),
             UNIQUE KEY terminals_uuid_unique (uuid),
             UNIQUE KEY terminals_server_key_unique (server_key),
             KEY idx_terminals_status (status)
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
      await pool.query(ddl);
      // Legacy adoption: real shop DBs may already carry the .NET-era
      // terminals table (terminal_uid/mode/is_authorized, no
      // uuid/status/credential_hash), where CREATE above no-ops. Add
      // every Phase 1A column that is missing, then backfill: uuid
      // from terminal_uid when present (else synthetic), legacy rows
      // stay pending counters until an admin re-authorizes them
      // (authorize issues their first credential), and a legacy
      // mode='server' row becomes the server registry row.
      const [cols] = await pool.query('SHOW COLUMNS FROM terminals');
      const existing = new Set(cols.map((c) => c.Field));
      const wanted = isSqlite
        ? [['uuid', 'VARCHAR(64) NULL'], ['kind', "VARCHAR(16) NOT NULL DEFAULT 'counter'"],
           ['server_key', 'VARCHAR(16) NULL'], ['credential_hash', 'VARCHAR(64) NULL'],
           ['credential_version', 'INTEGER NOT NULL DEFAULT 1'],
           ['pending_credential_hash', 'VARCHAR(64) NULL'],
           ['pending_credential_expires_at', 'TEXT NULL'],
           ['status', "VARCHAR(16) NOT NULL DEFAULT 'pending'"],
           ['hostname', 'VARCHAR(255) NULL'], ['shell_version', 'VARCHAR(64) NULL'],
           ['device_info', 'TEXT NULL'], ['printer_config', 'TEXT NULL'],
           ['whatsapp_toast', 'INTEGER NOT NULL DEFAULT 0'], ['fbr_pos_id', 'VARCHAR(255) NULL'],
           ['last_seen_at', 'TEXT NULL'], ['last_ip', 'VARCHAR(45) NULL'],
           ['authorized_at', 'TEXT NULL'], ['blocked_at', 'TEXT NULL'], ['revoked_at', 'TEXT NULL']]
        : [['uuid', 'VARCHAR(64) NULL'], ['kind', "VARCHAR(16) NOT NULL DEFAULT 'counter'"],
           ['server_key', 'VARCHAR(16) NULL'], ['credential_hash', 'VARCHAR(64) NULL'],
           ['credential_version', 'INT NOT NULL DEFAULT 1'],
           ['pending_credential_hash', 'VARCHAR(64) NULL'],
           ['pending_credential_expires_at', 'DATETIME NULL'],
           ['status', "VARCHAR(16) NOT NULL DEFAULT 'pending'"],
           ['hostname', 'VARCHAR(255) NULL'], ['shell_version', 'VARCHAR(64) NULL'],
           ['device_info', 'TEXT NULL'], ['printer_config', 'TEXT NULL'],
           ['whatsapp_toast', 'TINYINT(1) NOT NULL DEFAULT 0'], ['fbr_pos_id', 'VARCHAR(255) NULL'],
           ['last_seen_at', 'DATETIME NULL'], ['last_ip', 'VARCHAR(45) NULL'],
           ['authorized_at', 'DATETIME NULL'], ['blocked_at', 'DATETIME NULL'], ['revoked_at', 'DATETIME NULL']];
      for (const [col, def] of wanted) {
        if (!existing.has(col)) {
          try { await pool.query(`ALTER TABLE terminals ADD COLUMN ${col} ${def}`); } catch { /* raced */ }
          existing.add(col);
        }
      }
      if (existing.has('terminal_uid')) {
        try {
          await pool.query(
            "UPDATE terminals SET uuid = terminal_uid WHERE (uuid IS NULL OR uuid = '') AND terminal_uid IS NOT NULL AND terminal_uid != ''"
          );
        } catch { /* duplicate legacy uids: synthetic fallback below */ }
      }
      try {
        await pool.query(isSqlite
          ? "UPDATE terminals SET uuid = 'legacy-' || id WHERE uuid IS NULL OR uuid = ''"
          : "UPDATE terminals SET uuid = CONCAT('legacy-', id) WHERE uuid IS NULL OR uuid = ''");
      } catch { /* uuid backfill retried next boot */ }
      try {
        await pool.query("UPDATE terminals SET status = 'authorized' WHERE status = 'active'");
      } catch { /* canonical-status conversion retried next boot */ }
      if (existing.has('mode')) {
        try {
          const [serverRows] = await pool.query("SELECT COUNT(*) AS n FROM terminals WHERE server_key = 'server'");
          if (Number(serverRows[0].n) === 0) {
            await pool.query(
              `UPDATE terminals SET kind = 'server', server_key = 'server', status = 'authorized',
                      authorized_at = COALESCE(authorized_at, NOW())
               WHERE mode = 'server' AND id = (SELECT MIN(id) FROM terminals WHERE mode = 'server')`
            );
          }
        } catch { /* legacy server mapping retried next boot */ }
      }
      // Correction 3 migration: pending rows created before the fix may
      // carry a credential_hash issued at creation. Those credentials
      // were never legitimately issued — null them so they can never
      // authenticate. Authorize always mints a fresh secret.
      try {
        await pool.query(
          "UPDATE terminals SET credential_hash = NULL WHERE status = 'pending' AND credential_hash IS NOT NULL"
        );
      } catch { /* retried next boot */ }
      if (isSqlite) {
        for (const idx of [
          'CREATE UNIQUE INDEX IF NOT EXISTS terminals_uuid_unique ON terminals (uuid)',
          'CREATE UNIQUE INDEX IF NOT EXISTS terminals_server_key_unique ON terminals (server_key)',
          'CREATE INDEX IF NOT EXISTS idx_terminals_status ON terminals (status)',
        ]) {
          try { await pool.query(idx); } catch { /* already exists */ }
        }
      }
    })().catch((e) => { tableReady = null; throw e; });
  }
  return tableReady;
}

let serverModeColReady = null;
function ensureServerModeColumn() {
  if (!serverModeColReady) {
    serverModeColReady = (async () => {
      try {
        await pool.query('SELECT server_mode FROM settings LIMIT 1');
      } catch {
        const def = isSqlite ? 'INTEGER NOT NULL DEFAULT 0' : 'TINYINT(1) NOT NULL DEFAULT 0';
        try { await pool.query(`ALTER TABLE settings ADD COLUMN server_mode ${def}`); } catch { /* already exists */ }
      }
    })().catch((e) => { serverModeColReady = null; throw e; });
  }
  return serverModeColReady;
}

// Current server-mode flag. Read fresh on every financial mutation by
// the idempotency middleware (one indexed row on SQLite); a read
// failure answers "off" so standalone behaviour is never broken by the
// check itself.
async function isServerModeOn() {
  try {
    await ensureServerModeColumn();
    const [rows] = await pool.query('SELECT server_mode FROM settings ORDER BY id ASC LIMIT 1');
    return rows.length > 0 && Number(rows[0].server_mode) === 1;
  } catch {
    return false;
  }
}

async function currentEntitlement() {
  try {
    const [rows] = await pool.query('SELECT * FROM licenses ORDER BY id DESC LIMIT 1');
    return seatEntitlementForRecord(rows[0] || null);
  } catch {
    return seatEntitlementForRecord(null);
  }
}

// Pure gate for enabling server mode (exported for tests: the MySQL
// refusal must be provable without a MySQL server).
function assertCanEnableServerMode({ driver, entitlement }) {
  if (String(driver || '').toLowerCase() === 'mysql') {
    return {
      ok: false, status: 422,
      message: 'Server mode (multi-terminal) is not available on the MySQL database driver yet. '
        + 'It requires the SQLite database, where financial idempotency and terminal attribution '
        + 'are transactionally guaranteed. MySQL multi-terminal stays disabled until independently tested.',
    };
  }
  if (!entitlement || !entitlement.allowed) {
    return {
      ok: false, status: 422,
      message: (entitlement && entitlement.reason)
        || 'Multi-terminal (server mode) requires the Platinum license (Server & Multi-PC Terminals).',
    };
  }
  return { ok: true };
}

// Seats consumed right now: authorized + blocked (server row included
// as an authorized row). Pending = 0, revoked = 0.
async function seatsUsed(conn) {
  const [rows] = await conn.query(
    "SELECT COUNT(*) AS n FROM terminals WHERE status IN ('authorized', 'blocked')"
  );
  return Number(rows[0].n || 0);
}

function publicTerminal(row) {
  if (!row) return null;
  const { credential_hash, pending_credential_hash, server_key, ...rest } = row;
  return {
    ...rest,
    id: Number(row.id),
    is_server: row.kind === 'server',
    has_credential: Boolean(credential_hash),
    rotation_pending: Boolean(pending_credential_hash),
    whatsapp_toast: Number(row.whatsapp_toast || 0) === 1,
  };
}

async function listTerminals() {
  await ensureTerminalsTable();
  // Correction 3 sweep also runs on registry reads (infrequent admin
  // path): a pre-fix pending row inserted/restored after boot loses
  // its never-legitimately-issued credential hash here too.
  await pool.query(
    "UPDATE terminals SET credential_hash = NULL WHERE status = 'pending' AND credential_hash IS NOT NULL"
  ).catch(() => {});
  const [rows] = await pool.query(
    "SELECT * FROM terminals ORDER BY (kind = 'server') DESC, id ASC"
  );
  return rows.map(publicTerminal);
}

async function getTerminalRow(conn, id) {
  const [rows] = await conn.query('SELECT * FROM terminals WHERE id = ? LIMIT 1', [Number(id)]);
  return rows[0] || null;
}

// One queue for registry mutations (seat atomicity on the shared
// SQLite connection; see header).
let registryChain = Promise.resolve();
function withRegistryLock(fn) {
  const run = registryChain.then(fn, fn);
  registryChain = run.then(() => {}, () => {});
  return run;
}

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

function newCredentialSecret() {
  return crypto.randomBytes(32).toString('hex');
}
function hashSecret(secret) {
  return crypto.createHash('sha256').update(secret).digest('hex');
}

// Create a pending counter row. NO permanent credential is issued
// (correction 3): credential_hash stays NULL until an admin authorizes
// the terminal, at which point the secret is generated and returned
// exactly once (only its sha256 hash is stored). Phase 1B pairing will
// drive creation from the join handshake (short-lived pairing
// challenge, a different secret) and deliver the permanent credential
// only after approval, over the authenticated TLS pairing session; in
// 1A the admin API creates rows so the registry/seat machinery is real
// and testable.
async function createPendingTerminal({ name, uuid, hostname, shellVersion, deviceInfo } = {}) {
  const cleanName = String(name || '').trim().slice(0, 255);
  if (!cleanName) throw new TerminalError(422, 'Terminal name is required.');
  const cleanUuid = uuid ? String(uuid).trim().slice(0, 64) : crypto.randomUUID();
  await ensureTerminalsTable();
  return withRegistryLock(() => withTx(async (conn) => {
    const [dup] = await conn.query(
      "SELECT id, status FROM terminals WHERE uuid = ? AND status != 'revoked' LIMIT 1", [cleanUuid]
    );
    if (dup.length) {
      throw new TerminalError(409,
        'A terminal with this device identity already exists. Revoke the old terminal first, or re-pair it.');
    }
    // Re-pair after revoke (Phase 1B): the revoked row keeps its
    // history but releases the device uuid (unique index) by taking a
    // suffixed archival uuid, so the new row can carry the device
    // identity. Approval is still required — never silent.
    await conn.query(
      "UPDATE terminals SET uuid = CONCAT(uuid, '#revoked-', id) WHERE uuid = ? AND status = 'revoked'",
      [cleanUuid]
    ).catch(async () => {
      // SQLite shim may not translate CONCAT with column refs in all
      // paths; fall back to the || form.
      await conn.query(
        "UPDATE terminals SET uuid = uuid || '#revoked-' || id WHERE uuid = ? AND status = 'revoked'",
        [cleanUuid]
      );
    });
    const [res] = await conn.query(
      `INSERT INTO terminals
         (uuid, name, kind, credential_hash, status, hostname, shell_version, device_info)
       VALUES (?, ?, 'counter', NULL, 'pending', ?, ?, ?)`,
      [cleanUuid, cleanName,
       hostname ? String(hostname).slice(0, 255) : null,
       shellVersion ? String(shellVersion).slice(0, 64) : null,
       deviceInfo ? JSON.stringify(deviceInfo).slice(0, 4000) : null]
    );
    const row = await getTerminalRow(conn, res.insertId);
    return { terminal: publicTerminal(row), credential: null };
  }));
}

// The server PC's own registry row. Created on first server-mode
// enable; idempotent afterwards (unique server_key). Correction 1:
// the server is a first-class terminal WITH a credential, exactly like
// a counter — there is no NULL-attribution exception in server mode.
// The credential is issued/rotated explicitly by an admin
// (rotateTerminalCredential, shown once, hash only stored); the 1C
// Electron shell will hold it in safeStorage and present it on every
// local request, so server-PC sales stamp the server terminal id. It
// is deliberately NOT auto-issued at enable time: a secret nobody has
// stored anywhere would be a credential nobody can present, and
// re-issuing silently would invalidate the shell's stored copy. Until
// the admin issues it (and 1C stores it), server-mode financial
// mutations from this PC without a credential are rejected like any
// other unattributed counter — fail closed, never downgraded.
async function ensureServerTerminal(conn) {
  const [rows] = await conn.query("SELECT * FROM terminals WHERE server_key = 'server' LIMIT 1");
  if (rows.length) return rows[0];
  let storeName = null;
  try {
    const [s] = await conn.query('SELECT store_name FROM settings ORDER BY id ASC LIMIT 1');
    storeName = s.length && s[0].store_name ? String(s[0].store_name) : null;
  } catch { /* settings may not exist on a bare DB */ }
  const [res] = await conn.query(
    `INSERT INTO terminals
       (uuid, name, kind, server_key, status, hostname, authorized_at)
     VALUES (?, ?, 'server', 'server', 'authorized', ?, NOW())`,
    [crypto.randomUUID(), storeName ? `${storeName} (Server)` : 'Shop Server', os.hostname()]
  );
  return getTerminalRow(conn, res.insertId);
}

async function setServerMode(enabled) {
  await ensureTerminalsTable();
  await ensureServerModeColumn();
  return withRegistryLock(async () => {
    if (enabled) {
      const entitlement = await currentEntitlement();
      const gate = assertCanEnableServerMode({ driver: DB_DRIVER, entitlement });
      if (!gate.ok) throw new TerminalError(gate.status, gate.message);
      return withTx(async (conn) => {
        const server = await ensureServerTerminal(conn);
        await conn.query('UPDATE settings SET server_mode = 1 WHERE id = 1');
        return { server_mode: true, server_terminal: publicTerminal(server), entitlement };
      });
    }
    // Disabling never touches the registry: pairings and credentials
    // are retained, re-enabling restores them (downgrade path).
    await pool.query('UPDATE settings SET server_mode = 0 WHERE id = 1');
    return { server_mode: false };
  });
}

async function transitionTerminal(id, action) {
  await ensureTerminalsTable();
  return withRegistryLock(() => withTx(async (conn) => {
    const row = await getTerminalRow(conn, id);
    if (!row) throw new TerminalError(404, 'Terminal not found.');
    if (row.kind === 'server' && ['block', 'revoke'].includes(action)) {
      throw new TerminalError(422,
        'The shop server terminal cannot be blocked or revoked. Disable server mode instead if this PC should stop being the server.');
    }
    let credential = null;
    if (action === 'authorize') {
      if (row.status === 'revoked') {
        throw new TerminalError(422, 'This terminal was revoked and its credential permanently invalidated. It must pair again as a new terminal.');
      }
      if (row.status !== 'pending') {
        throw new TerminalError(422, `Only a pending terminal can be authorized (this one is ${row.status}).`);
      }
      const entitlement = await currentEntitlement();
      if (!entitlement.allowed) {
        throw new TerminalError(422, entitlement.reason
          || 'Multi-terminal requires the Platinum license (Server & Multi-PC Terminals).');
      }
      // Atomic seat check: count + flip inside this transaction, under
      // the registry lock. Blocked terminals still hold their seat.
      const used = await seatsUsed(conn);
      if (!entitlement.unlimited && used >= entitlement.seats) {
        throw new TerminalError(422,
          `This license includes ${entitlement.seats} terminals (server + counters) and all seats are in use. `
          + 'Add seats to connect another counter, or revoke a terminal that is no longer used.');
      }
      // Correction 3: authorization is the moment the permanent
      // credential comes into existence — always freshly generated
      // here (a pending row holds none; any pre-fix hash was nulled by
      // ensure/migration and would be overwritten regardless), returned
      // exactly once for 1B pairing delivery / admin storage.
      const secret = newCredentialSecret();
      await conn.query(
        `UPDATE terminals
         SET credential_hash = ?,
             credential_version = CASE WHEN credential_hash IS NULL THEN credential_version
                                       ELSE credential_version + 1 END,
             status = 'authorized', authorized_at = NOW()
         WHERE id = ?`,
        [hashSecret(secret), row.id]
      );
      credential = `${row.id}|${secret}`;
    } else if (action === 'block') {
      if (row.status !== 'authorized') {
        throw new TerminalError(422, `Only an authorized terminal can be blocked (this one is ${row.status}).`);
      }
      await conn.query(
        "UPDATE terminals SET status = 'blocked', blocked_at = NOW() WHERE id = ?", [row.id]
      );
    } else if (action === 'unblock') {
      if (row.status !== 'blocked') {
        throw new TerminalError(422, `Only a blocked terminal can be unblocked (this one is ${row.status}).`);
      }
      // No seat check: a blocked terminal never released its seat, and
      // re-enabling must not strand a counter because the licence was
      // downgraded while it was blocked (never lock out mid-shift).
      await conn.query(
        "UPDATE terminals SET status = 'authorized', blocked_at = NULL WHERE id = ?", [row.id]
      );
    } else if (action === 'revoke') {
      if (row.status === 'revoked') {
        throw new TerminalError(422, 'This terminal is already revoked.');
      }
      // Credential permanently invalidated by status; seat released;
      // row + hash retained so historical attribution keeps resolving
      // to a named terminal and a presented revoked credential is
      // recognised and refused (see header). It can never authorize
      // again — re-pairing creates a new row with a new credential.
      await conn.query(
        "UPDATE terminals SET status = 'revoked', revoked_at = NOW() WHERE id = ?",
        [row.id]
      );
    } else {
      throw new TerminalError(422, `Unknown terminal action: ${action}`);
    }
    const fresh = await getTerminalRow(conn, row.id);
    return { terminal: publicTerminal(fresh), credential };
  }));
}

// Issue/rotate the permanent credential of an AUTHORIZED terminal
// (admin recovery; also how the server row gets its credential —
// correction 1). The new secret is returned exactly once; only its
// sha256 hash is stored. Transition is IMMEDIATE: the old secret stops
// working the moment this commits. That is acceptable pre-1B (no
// paired counters in the field yet; the admin performing rotation is
// present to store the new secret), and it is the safe default for a
// suspected-compromised credential. Routine rotation over the
// authenticated TLS session uses the confirm-transition below
// (beginCredentialRotation / confirmCredentialRotation, Phase 1B):
// the old secret stays valid until the terminal proves it stored the
// new one, so a counter is never stranded by a rotation it did not
// receive. Pending terminals
// cannot rotate (they hold no credential — authorize issues the first
// one); blocked/revoked cannot rotate (unblock first / re-pair).
async function rotateTerminalCredential(id) {
  await ensureTerminalsTable();
  return withRegistryLock(() => withTx(async (conn) => {
    const row = await getTerminalRow(conn, id);
    if (!row) throw new TerminalError(404, 'Terminal not found.');
    if (row.status !== 'authorized') {
      throw new TerminalError(422,
        `Only an authorized terminal can be issued a credential (this one is ${row.status}). `
        + (row.status === 'pending'
          ? 'Authorize it first — authorization issues its first credential.'
          : row.status === 'blocked'
            ? 'Unblock it first.'
            : 'It must pair again as a new terminal.'));
    }
    const secret = newCredentialSecret();
    await conn.query(
      `UPDATE terminals
       SET credential_hash = ?,
           pending_credential_hash = NULL,
           pending_credential_expires_at = NULL,
           credential_version = CASE WHEN credential_hash IS NULL THEN credential_version
                                     ELSE credential_version + 1 END
       WHERE id = ?`,
      [hashSecret(secret), row.id]
    );
    const fresh = await getTerminalRow(conn, row.id);
    return { terminal: publicTerminal(fresh), credential: `${row.id}|${secret}` };
  }));
}

// --- Credential rotation confirm-transition (Phase 1B) ---
// Routine rotation: begin issues a new secret and stores only its
// hash as PENDING (10-minute window); the current credential keeps
// working. The terminal stores the new secret (1C safeStorage) and
// confirms by presenting it; only then does it become current
// (credential_version increments) and the old secret dies. No confirm
// within the window => pending discarded, old credential untouched.
// Immediate rotation above remains the compromise path.
const ROTATION_CONFIRM_WINDOW_MS = 10 * 60 * 1000;

async function beginCredentialRotation(id) {
  await ensureTerminalsTable();
  return withRegistryLock(() => withTx(async (conn) => {
    const row = await getTerminalRow(conn, id);
    if (!row) throw new TerminalError(404, 'Terminal not found.');
    if (row.status !== 'authorized') {
      throw new TerminalError(422,
        `Only an authorized terminal can rotate its credential (this one is ${row.status}).`);
    }
    const secret = newCredentialSecret();
    const expiresAt = new Date(Date.now() + ROTATION_CONFIRM_WINDOW_MS).toISOString();
    await conn.query(
      `UPDATE terminals
       SET pending_credential_hash = ?, pending_credential_expires_at = ?
       WHERE id = ?`,
      [hashSecret(secret), expiresAt, row.id]
    );
    const fresh = await getTerminalRow(conn, row.id);
    return {
      terminal: publicTerminal(fresh),
      credential: `${row.id}|${secret}`,
      confirm_by: expiresAt,
    };
  }));
}

async function confirmCredentialRotation(id, secret) {
  await ensureTerminalsTable();
  return withRegistryLock(() => withTx(async (conn) => {
    const row = await getTerminalRow(conn, id);
    if (!row) throw new TerminalError(404, 'Terminal not found.');
    if (!row.pending_credential_hash) {
      throw new TerminalError(422, 'No credential rotation is waiting for confirmation on this terminal.');
    }
    const expires = row.pending_credential_expires_at
      ? new Date(String(row.pending_credential_expires_at).replace(' ', 'T')).getTime()
      : NaN;
    if (!Number.isFinite(expires) || expires <= Date.now()) {
      await conn.query(
        `UPDATE terminals
         SET pending_credential_hash = NULL, pending_credential_expires_at = NULL
         WHERE id = ?`, [row.id]);
      throw new TerminalError(422, 'The rotation confirmation window expired. The existing credential still works; start rotation again.');
    }
    const presented = hashSecret(String(secret || ''));
    const a = Buffer.from(presented);
    const b = Buffer.from(String(row.pending_credential_hash));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new TerminalError(403, 'That credential does not match the pending rotation.');
    }
    await conn.query(
      `UPDATE terminals
       SET credential_hash = pending_credential_hash,
           pending_credential_hash = NULL,
           pending_credential_expires_at = NULL,
           credential_version = credential_version + 1
       WHERE id = ?`, [row.id]);
    const fresh = await getTerminalRow(conn, row.id);
    return { terminal: publicTerminal(fresh) };
  }));
}

async function registrySummary() {
  await ensureTerminalsTable();
  const [serverMode, entitlement, terminals, used] = await Promise.all([
    isServerModeOn(),
    currentEntitlement(),
    listTerminals(),
    seatsUsed(pool),
  ]);
  return {
    server_mode: serverMode,
    entitlement: {
      allowed: entitlement.allowed,
      unlimited: entitlement.unlimited,
      seats: entitlement.seats,
      source: entitlement.source,
      tier: entitlement.tier || null,
      license_status: entitlement.status,
      reason: entitlement.reason,
    },
    seats: {
      used,
      allowed: entitlement.unlimited ? null : entitlement.seats,
      unlimited: entitlement.unlimited,
    },
    terminals,
  };
}

module.exports = {
  TERMINAL_STATUSES,
  TerminalError,
  ensureTerminalsTable,
  ensureServerModeColumn,
  isServerModeOn,
  currentEntitlement,
  assertCanEnableServerMode,
  seatsUsed,
  publicTerminal,
  listTerminals,
  createPendingTerminal,
  ensureServerTerminal,
  setServerMode,
  transitionTerminal,
  rotateTerminalCredential,
  beginCredentialRotation,
  confirmCredentialRotation,
  ROTATION_CONFIRM_WINDOW_MS,
  registrySummary,
  DB_DRIVER,
};
