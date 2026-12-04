// Auth: Sanctum-compatible opaque tokens.
// Token format returned to the client: "<id>|<random>" (same as Laravel Sanctum).
// Stored in personal_access_tokens as sha256(random) with expires_at.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('./db');

const REMEMBER_ME_MINUTES = 1440; // 24h
const DEFAULT_MINUTES = 20;

function newPlainToken() {
  return crypto.randomBytes(32).toString('hex'); // 64 hex chars
}

async function createTokenForUser(userId, minutes) {
  const plain = newPlainToken();
  const hashed = crypto.createHash('sha256').update(plain).digest('hex');
  const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
  const [res] = await pool.query(
    `INSERT INTO personal_access_tokens
       (tokenable_type, tokenable_id, name, token, abilities, expires_at)
     VALUES (?, ?, 'api_token', ?, '["*"]', ?)`,
    ['App\\Models\\User', userId, hashed, expiresAt]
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
function touchLastUsedAt(row) {
  const now = Date.now();
  const prev = lastUsedTouch.get(row.id);
  if (prev !== undefined && now - prev < LAST_USED_TOUCH_MS) return;
  if (lastUsedTouch.size > 1000) lastUsedTouch.clear();
  lastUsedTouch.set(row.id, now);
  pool.query('UPDATE personal_access_tokens SET last_used_at = NOW() WHERE id = ?', [row.id]).catch(() => {});
}

// Express middleware: require a valid, unexpired token. Sets req.user + req.tokenRow.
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
    touchLastUsedAt(row);
    req.user = user;
    req.tokenRow = row;
    next();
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
  tokenExpiryMiddleware,
  requirePerm,
  publicUser,
  bcrypt,
};
