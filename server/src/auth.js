// Auth: Sanctum-compatible opaque tokens.
// Token format returned to the client: "<id>|<random>" (same as Laravel Sanctum).
// Stored in personal_access_tokens as sha256(random) with expires_at.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('./db');
const { runWithActor } = require('./services/actorContext');

const REMEMBER_ME_MINUTES = 1440; // 24h
const DEFAULT_MINUTES = 20;

function newPlainToken() {
  return crypto.randomBytes(32).toString('hex'); // 64 hex chars
}

// Phase 0.2: each login mints its OWN token row (per-device session) —
// login no longer revokes the user's other sessions. terminalId is set
// only when a validated terminal credential was presented at login
// (Phase 1 issues credentials; until then it stays null). deviceLabel /
// lastIp are display metadata for the active-sessions list.
async function createTokenForUser(userId, minutes, { terminalId = null, deviceLabel = null, lastIp = null } = {}) {
  const plain = newPlainToken();
  const hashed = crypto.createHash('sha256').update(plain).digest('hex');
  const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
  const [res] = await pool.query(
    `INSERT INTO personal_access_tokens
       (tokenable_type, tokenable_id, name, token, abilities, expires_at, terminal_id, device_label, last_ip)
     VALUES (?, ?, 'api_token', ?, '["*"]', ?, ?, ?, ?)`,
    ['App\\Models\\User', userId, hashed, expiresAt,
     terminalId ? Number(terminalId) : null,
     deviceLabel ? String(deviceLabel).slice(0, 255) : null,
     lastIp ? String(lastIp).slice(0, 45) : null]
  );
  const tokenId = res.insertId;
  return { plainText: `${tokenId}|${plain}`, expiresAt, tokenId };
}

async function deleteUserTokens(userId, exceptId = null) {
  if (exceptId) {
    await pool.query(
      'DELETE FROM personal_access_tokens WHERE tokenable_type IN (?, ?) AND tokenable_id = ? AND id != ?',
      ['App\\Models\\User', 'AppModelsUser', userId, exceptId]
    );
  } else {
    await pool.query(
      'DELETE FROM personal_access_tokens WHERE tokenable_type IN (?, ?) AND tokenable_id = ?',
      ['App\\Models\\User', 'AppModelsUser', userId]
    );
  }
}

// Resolve a bearer token to its DB row (handles both "id|token" and bare token).
async function findTokenRow(bearer) {
  if (!bearer) return null;
  if (bearer.includes('|')) {
    const [id, part] = bearer.split('|', 2);
    const [rows] = await pool.query(
      'SELECT * FROM personal_access_tokens WHERE id = ? LIMIT 1',
      [Number(id) || 0]
    );
    if (!rows.length) return null;
    const row = rows[0];
    const hashed = crypto.createHash('sha256').update(part).digest('hex');
    const storedBuf = Buffer.from(String(row.token || ''));
    const hashedBuf = Buffer.from(hashed);
    if (storedBuf.length !== hashedBuf.length || !crypto.timingSafeEqual(storedBuf, hashedBuf)) return { invalid: true, reason: 'invalid' };
    return row;
  }
  const hashed = crypto.createHash('sha256').update(bearer).digest('hex');
  const [rows] = await pool.query(
    'SELECT * FROM personal_access_tokens WHERE token = ? LIMIT 1',
    [hashed]
  );
  return rows[0] || null;
}

function tokenExpired(row) {
  if (!row || !row.expires_at) return false;
  return new Date(row.expires_at).getTime() < Date.now();
}

// Load a user row (without password) plus roles + permission names.
async function loadUserWithAccess(userId) {
  const [users] = await pool.query(
    'SELECT id, name, email, status, email_verified_at, created_at, updated_at, remember_token_expires_at, preferences FROM users WHERE id = ? LIMIT 1',
    [userId]
  );
  if (!users.length) return null;
  const user = users[0];
  if (user.preferences) {
    try { user.preferences = JSON.parse(user.preferences); } catch { user.preferences = {}; }
  } else {
    user.preferences = {};
  }
  const [roles] = await pool.query(
    `SELECT r.id, r.name FROM roles r
     JOIN model_has_roles mhr ON mhr.role_id = r.id
     WHERE mhr.model_type IN (?, ?) AND mhr.model_id = ?`,
    ['App\\Models\\User', 'AppModelsUser', userId]
  );
  user.roles = roles;
  // Permissions = direct user permissions + permissions via roles.
  const [perms] = await pool.query(
    `SELECT DISTINCT p.name FROM permissions p
     WHERE p.id IN (SELECT permission_id FROM model_has_permissions WHERE model_type IN (?, ?) AND model_id = ?)
        OR p.id IN (SELECT permission_id FROM role_has_permissions WHERE role_id IN (SELECT role_id FROM model_has_roles WHERE model_type IN (?, ?) AND model_id = ?))`,
    ['App\\Models\\User', 'AppModelsUser', userId, 'App\\Models\\User', 'AppModelsUser', userId]
  );
  user.permissions = perms.map((p) => p.name);
  const [direct] = await pool.query(
    `SELECT p.name FROM permissions p
     JOIN model_has_permissions m ON m.permission_id = p.id
     WHERE m.model_type IN (?, ?) AND m.model_id = ?`,
    ['App\\Models\\User', 'AppModelsUser', userId]
  );
  user.direct_permissions = direct.map((p) => p.name);
  return user;
}

function isAdmin(user) {
  return (user.roles || []).some((r) =>
    ['Admin', 'admin', 'super-admin'].includes(r.name)
  );
}

function can(user, ...names) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  const set = new Set(user.permissions || []);
  if (names.some((n) => set.has(n))) return true;
  // user.manage is the documented umbrella for user.* in the UI;
  // align the server so manage-only users are not 403'd everywhere.
  return set.has('user.manage') && names.some((n) => String(n).startsWith('user.'));
}

// OPTIMIZATION: last_used_at is display-only metadata (the Server Dashboard
// lists sessions ordered by it; nothing uses it for security or expiry —
// expiry uses expires_at). Touching it on EVERY request cost an autocommit
// write + FULL-sync fsync per request, and auth runs on every API call, so
// throttle to once per token per 15 minutes (in-memory; a restart just means
// one extra touch). Map is capped so a flood of distinct tokens cannot grow
// it without bound.
const LAST_USED_TOUCH_MS = 15 * 60 * 1000;
const lastUsedTouch = new Map(); // token id -> epoch ms of the last touch
function touchLastUsedAt(row, ip) {
  const now = Date.now();
  const prev = lastUsedTouch.get(row.id);
  if (prev !== undefined && now - prev < LAST_USED_TOUCH_MS) return;
  if (lastUsedTouch.size > 1000) lastUsedTouch.clear();
  lastUsedTouch.set(row.id, now);
  if (ip) {
    pool.query('UPDATE personal_access_tokens SET last_used_at = NOW(), last_ip = ? WHERE id = ?',
      [String(ip).slice(0, 45), row.id]).catch(() => {});
  } else {
    pool.query('UPDATE personal_access_tokens SET last_used_at = NOW() WHERE id = ?', [row.id]).catch(() => {});
  }
}

// --- Terminal credential resolution (Phase 0.3 plumbing, Phase 1A registry) ---
// A terminal proves itself with the X-Terminal-Credential header:
// "<terminalId>|<secret>", where sha256(secret) must match
// terminals.credential_hash. Canonical statuses (Phase 1A):
// pending / authorized / blocked / revoked. ONLY an authorized
// terminal acquires a terminal identity (attribution stamping).
// A credential that MATCHES a pending/blocked/revoked terminal is a
// REFUSED identity ({ refused: true, status }): it stamps nothing, and
// financial mutations presenting it are rejected by the idempotency
// middleware — never silently downgraded to unattributed, so a blocked
// counter cannot keep selling as "the server". Absent header resolves
// to { invalid: true, reason: 'missing' }; a wrong secret, unknown id,
// malformed header, credential-less (pending) row, or missing registry
// table resolves to { invalid: true, reason: 'invalid' } — the two are
// distinguished for the server-mode identity gate in
// services/idempotency.js (ChatGPT Phase 1A correction 1): in server
// mode a covered financial mutation with a missing/invalid identity is
// REJECTED, never downgraded to unattributed. In standalone mode both
// proceed exactly as before (no identity claimed). Unknown-id and
// wrong-secret deliberately share one external category so the gate is
// not an oracle for which terminal ids exist. A
// client-supplied terminal_id (body, query, or any other header) is
// NEVER trusted — this function is the only way a request acquires a
// terminal identity (no terminal impersonation).
const TERMINAL_CREDENTIAL_HEADER = 'x-terminal-credential';

async function resolveTerminalCredential(headerValue) {
  if (headerValue === undefined || headerValue === null || headerValue === '') {
    return { invalid: true, reason: 'missing' };
  }
  if (typeof headerValue !== 'string' || !headerValue.includes('|')) {
    return { invalid: true, reason: 'invalid' };
  }
  const [idPart, secret] = headerValue.split('|', 2);
  const terminalId = Number(idPart);
  if (!Number.isInteger(terminalId) || terminalId <= 0 || !secret) {
    return { invalid: true, reason: 'invalid' };
  }
  try {
    const [rows] = await pool.query(
      'SELECT id, credential_hash, pending_credential_hash, pending_credential_expires_at, status, kind FROM terminals WHERE id = ? LIMIT 1',
      [terminalId]
    );
    if (!rows.length) return { invalid: true, reason: 'invalid' };
    const row = rows[0];
    // Pending terminals hold NO permanent credential (correction 3), so
    // any presented secret for a credential-less row is invalid — it can
    // never authenticate, and it is not a known-refused identity either
    // (nothing was ever issued to refuse).
    if (!row.credential_hash && !row.pending_credential_hash) return { invalid: true, reason: 'invalid' };
    // A pending row that still carries a hash predates correction 3;
    // that secret was never legitimately issued and is invalid even
    // before the ensure/migration sweep nulls the hash.
    if (row.status === 'pending') return { invalid: true, reason: 'invalid' };
    const hashed = crypto.createHash('sha256').update(secret).digest('hex');
    const hashedBuf = Buffer.from(hashed);
    const matches = (stored) => {
      if (!stored) return false;
      const buf = Buffer.from(String(stored));
      return buf.length === hashedBuf.length && crypto.timingSafeEqual(buf, hashedBuf);
    };
    const matchesCurrent = matches(row.credential_hash);
    // Phase 1B rotation confirm-transition: the pending credential is
    // accepted (flagged) during its short window so the terminal can
    // prove it stored the new secret; the current credential keeps
    // working until confirmation. Expired pending never authenticates.
    let matchesPending = false;
    if (!matchesCurrent && row.pending_credential_hash && row.pending_credential_expires_at) {
      const expires = new Date(
        String(row.pending_credential_expires_at).replace(' ', 'T')).getTime();
      matchesPending = Number.isFinite(expires) && expires > Date.now()
        && matches(row.pending_credential_hash);
    }
    if (!matchesCurrent && !matchesPending) return { invalid: true, reason: 'invalid' };
    if (row.status !== 'authorized') {
      return { id: Number(row.id), status: row.status, kind: row.kind || 'counter', refused: true };
    }
    return {
      id: Number(row.id), status: 'authorized', kind: row.kind || 'counter',
      ...(matchesPending ? { rotation_pending: true } : {}),
    };
  } catch {
    // Registry table does not exist yet or lookup failed: identity
    // cannot be verified. Standalone proceeds as before; the
    // server-mode gate rejects (fail closed where identity matters).
    return { invalid: true, reason: 'invalid' };
  }
}

// Authorized identity only (login token stamping, attribution).
async function resolveRequestTerminal(req) {
  const terminal = await resolveTerminalCredential(req.headers[TERMINAL_CREDENTIAL_HEADER]);
  return terminal && terminal.status === 'authorized' && !terminal.refused && !terminal.invalid
    ? terminal : null;
}

// Throttled last-seen touch for authorized terminals (display/diagnostics
// metadata only, same reasoning as touchLastUsedAt).
const terminalSeenTouch = new Map();
function touchTerminalSeen(terminal, ip) {
  if (!terminal || terminal.refused) return;
  const now = Date.now();
  const prev = terminalSeenTouch.get(terminal.id);
  if (prev !== undefined && now - prev < LAST_USED_TOUCH_MS) return;
  if (terminalSeenTouch.size > 1000) terminalSeenTouch.clear();
  terminalSeenTouch.set(terminal.id, now);
  pool.query('UPDATE terminals SET last_seen_at = NOW(), last_ip = ? WHERE id = ?',
    [ip ? String(ip).slice(0, 45) : null, terminal.id]).catch(() => {});
}

// Express middleware: require a valid, unexpired token. Sets req.user +
// req.tokenRow + req.terminal (null unless a valid terminal credential
// header was presented), and runs the rest of the request inside the
// actor context so money choke points can stamp user + terminal.
// Auth-once (perf Batch 1): ~30 routers mount at bare /api and each runs
// router.use(authMiddleware) even when nothing inside matches, so one
// request authenticated up to ~26 times (105 SQL queries for settings).
// The first successful resolution is remembered on the request (keyed by
// a hash of the exact bearer + terminal credential presented); later
// fall-through routers reuse it instead of re-querying. Same request,
// same credentials, same user/terminal — nothing is cached across
// requests, so revocation/expiry semantics are unchanged.
const AUTH_RESOLVED = Symbol('karobar.authResolved');
function authCacheKey(bearer, terminalHeader) {
  return crypto.createHash('sha256')
    .update(bearer).update('\0').update(String(terminalHeader || ''))
    .digest('hex');
}

async function authMiddleware(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!bearer) return res.status(401).json({ message: 'Unauthenticated.' });
    const cacheKey = authCacheKey(bearer, req.headers[TERMINAL_CREDENTIAL_HEADER]);
    if (req.user && req[AUTH_RESOLVED] === cacheKey) {
      return runWithActor(
        { userId: req.user.id, terminalId: req.terminal ? req.terminal.id : null },
        () => next()
      );
    }
    const row = await findTokenRow(bearer);
    if (!row) return res.status(401).json({ message: 'Unauthenticated.' });
    // Booker device tokens are not web credentials: they work only under
    // /api/booker/* (bookerAuth in routes/booker.js) — never here (plan §8).
    if (row.name === 'booker_device') {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }
    if (tokenExpired(row)) {
      return res.status(401).json({ message: 'Token has expired.' });
    }
    const user = await loadUserWithAccess(row.tokenable_id);
    if (!user) return res.status(401).json({ message: 'Unauthenticated.' });
    if ((user.status || 'active') !== 'active') {
      return res.status(403).json({ message: 'Your account has been deactivated.' });
    }
    // Touch last_used_at (fire and forget, throttled — see touchLastUsedAt).
    touchLastUsedAt(row, req.ip);
    req.user = user;
    req.tokenRow = row;
    const terminal = await resolveTerminalCredential(req.headers[TERMINAL_CREDENTIAL_HEADER]);
    req.terminal = terminal && terminal.status === 'authorized' && !terminal.refused && !terminal.invalid
      ? terminal : null;
    // Full resolution result (authorized / refused / invalid+reason) for
    // diagnostics; the server-mode money gate re-resolves in the
    // idempotency middleware, which runs before this middleware.
    req.terminalIdentity = terminal;
    // A matching-but-not-authorized credential (pending/blocked/revoked):
    // no identity is stamped, and financial mutations are refused by the
    // idempotency middleware. Reads proceed (the cashier can still see
    // why), money does not move.
    req.terminalRefused = terminal && terminal.refused ? terminal : null;
    touchTerminalSeen(req.terminal, req.ip);
    req[AUTH_RESOLVED] = cacheKey;
    runWithActor(
      { userId: user.id, terminalId: req.terminal ? req.terminal.id : null },
      () => next()
    );
  } catch (e) {
    next(e);
  }
}

// Optional: like Laravel's token.expiry middleware — same check as auth (expiry enforced above).
const tokenExpiryMiddleware = (req, res, next) => next();

// Require any of the given permissions (Admin bypasses).
function requirePerm(...names) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ message: 'Unauthenticated.' });
    if (!can(req.user, ...names)) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    next();
  };
}

// Serialize a user the way Laravel returns it (no password / remember_token).
function publicUser(user) {
  if (!user) return null;
  const { password, remember_token, ...rest } = user;
  // Laravel loads roles as [{id, name, guard_name, ...}]; keep id+name+guard_name.
  return rest;
}

module.exports = {
  REMEMBER_ME_MINUTES,
  DEFAULT_MINUTES,
  createTokenForUser,
  deleteUserTokens,
  findTokenRow,
  tokenExpired,
  loadUserWithAccess,
  isAdmin,
  can,
  authMiddleware,
  resolveTerminalCredential,
  resolveRequestTerminal,
  TERMINAL_CREDENTIAL_HEADER,
  tokenExpiryMiddleware,
  requirePerm,
  publicUser,
  bcrypt,
};
