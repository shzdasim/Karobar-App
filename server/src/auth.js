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
    if (storedBuf.length !== hashedBuf.length || !crypto.timingSafeEqual(storedBuf, hashedBuf)) return null;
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
  return names.some((n) => set.has(n));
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

// --- Terminal credential resolution (Phase 0.3 plumbing) ---
// A terminal proves itself with the X-Terminal-Credential header:
// "<terminalId>|<secret>", where sha256(secret) must match
// terminals.credential_hash and the terminal must be active. Phase 1
// creates the terminals registry and issues credentials, so today no
// valid credential exists: an absent header, a malformed/forged one, or
// a missing registry table all resolve to null and the request proceeds
// as server/standalone. A client-supplied terminal_id (body, query, or
// any other header) is NEVER trusted — this function is the only way a
// request acquires a terminal identity (no terminal impersonation).
const TERMINAL_CREDENTIAL_HEADER = 'x-terminal-credential';

async function resolveTerminalCredential(headerValue) {
  if (!headerValue || typeof headerValue !== 'string' || !headerValue.includes('|')) return null;
  const [idPart, secret] = headerValue.split('|', 2);
  const terminalId = Number(idPart);
  if (!Number.isInteger(terminalId) || terminalId <= 0 || !secret) return null;
  try {
    const [rows] = await pool.query(
      'SELECT id, credential_hash, status FROM terminals WHERE id = ? LIMIT 1',
      [terminalId]
    );
    if (!rows.length) return null;
    const row = rows[0];
    if (row.status && row.status !== 'active') return null;
    if (!row.credential_hash) return null;
    const hashed = crypto.createHash('sha256').update(secret).digest('hex');
    const storedBuf = Buffer.from(String(row.credential_hash));
    const hashedBuf = Buffer.from(hashed);
    if (storedBuf.length !== hashedBuf.length || !crypto.timingSafeEqual(storedBuf, hashedBuf)) return null;
    return { id: Number(row.id) };
  } catch {
    // Registry table does not exist yet (pre-Phase-1) or lookup failed:
    // no terminal identity, never fail the request over an optional header.
    return null;
  }
}

async function resolveRequestTerminal(req) {
  return resolveTerminalCredential(req.headers[TERMINAL_CREDENTIAL_HEADER]);
}

// Express middleware: require a valid, unexpired token. Sets req.user +
// req.tokenRow + req.terminal (null unless a valid terminal credential
// header was presented), and runs the rest of the request inside the
// actor context so money choke points can stamp user + terminal.
async function authMiddleware(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!bearer) return res.status(401).json({ message: 'Unauthenticated.' });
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
    req.terminal = await resolveRequestTerminal(req);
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
