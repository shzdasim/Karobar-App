// Phase 0.4: short-lived HMAC-signed URLs for print pages, print previews
// and stored files (<img> surfaces that cannot send a Bearer header).
//
// Scope binds the signature to exactly one resource + its render params
// (e.g. "print:sale_invoice:42:type=thermal:template=standard" or
// "storage:uploads/123-logo.png"), so a signed URL for one document/file
// cannot be replayed for another by swapping the id/path. Expiry is part
// of the signed payload. Print URLs live 5 minutes; stored-file URLs 1h.
//
// Secret: per-install, generated once and stored server-side only —
// KAROBAR_SIGNING_SECRET env wins, else a 0600 file in the storage dir
// (KAROBAR_SIGNING_SECRET_FILE to override the location). Never hardcoded,
// never logged, never returned by any endpoint. If the file cannot be
// written the process falls back to an ephemeral in-memory secret (signed
// URLs then die on restart, which is safe — they are short-lived anyway).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PRINT_TTL_SECONDS = 5 * 60;
const STORAGE_TTL_SECONDS = 60 * 60;

let cachedSecret = null;

function secretFilePath() {
  if (process.env.KAROBAR_SIGNING_SECRET_FILE) return process.env.KAROBAR_SIGNING_SECRET_FILE;
  const base = process.env.KAROBAR_STORAGE_DIR
    || path.join(__dirname, '..', '..', '..', 'public', 'storage');
  return path.join(base, '.signing-secret');
}

function getSecret() {
  if (cachedSecret) return cachedSecret;
  if (process.env.KAROBAR_SIGNING_SECRET) {
    cachedSecret = String(process.env.KAROBAR_SIGNING_SECRET);
    return cachedSecret;
  }
  const file = secretFilePath();
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing.length >= 32) {
      cachedSecret = existing;
      return cachedSecret;
    }
  } catch (_) { /* not generated yet */ }
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // 'wx': never clobber a secret another process just generated.
    fs.writeFileSync(file, generated + '\n', { mode: 0o600, flag: 'wx' });
    cachedSecret = generated;
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      try {
        const existing = fs.readFileSync(file, 'utf8').trim();
        if (existing.length >= 32) { cachedSecret = existing; return cachedSecret; }
      } catch (_) { /* fall through to ephemeral */ }
    }
    console.warn('[signed-urls] could not persist signing secret; using an ephemeral per-process secret');
    cachedSecret = generated;
  }
  return cachedSecret;
}

// Test hook: forget the cached secret (env/file re-read on next use).
function _resetSecretCache() { cachedSecret = null; }

function sign(scope, ttlSeconds = PRINT_TTL_SECONDS, nowMs = Date.now()) {
  const exp = Math.floor(nowMs / 1000) + ttlSeconds;
  const sig = crypto.createHmac('sha256', getSecret())
    .update(`${scope}.${exp}`).digest('hex');
  return { exp, sig };
}

function verify(scope, exp, sig, nowMs = Date.now()) {
  const expNum = Number(exp);
  if (!scope || !Number.isInteger(expNum) || !sig || typeof sig !== 'string') return false;
  if (expNum < Math.floor(nowMs / 1000)) return false;
  const expected = crypto.createHmac('sha256', getSecret())
    .update(`${scope}.${expNum}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Append exp/sig to a path-or-URL that may already carry a query string.
function signedUrl(url, scope, ttlSeconds = PRINT_TTL_SECONDS) {
  const { exp, sig } = sign(scope, ttlSeconds);
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}exp=${exp}&sig=${sig}`;
}

// Signed /storage URL for a stored relative path (logo, product image,
// prescription, receipt...). Returns null for empty/external values so
// callers can keep their existing null/http handling.
function signedStorageUrl(relPath, ttlSeconds = STORAGE_TTL_SECONDS) {
  if (!relPath || typeof relPath !== 'string') return null;
  if (/^https?:\/\//i.test(relPath)) return relPath;
  const rel = relPath.replace(/^\/+/, '').replace(/^storage\//, '');
  if (!rel) return null;
  const encoded = rel.split('/').map(encodeURIComponent).join('/');
  return signedUrl(`/storage/${encoded}`, `storage:${rel}`, ttlSeconds);
}

// Express guard for print/preview pages: a valid signature for the scope
// this request resolves to, OR a valid Bearer token (API clients/tests).
// Anything else — unsigned, expired, tampered, id-swapped — is a 403.
// scopeFn(req) must rebuild the scope from the request exactly as the
// minting endpoint built it (same normalisation of type/template/etc).
function requireSignedOrBearer(scopeFn) {
  return async (req, res, next) => {
    try {
      const scope = scopeFn(req);
      if (scope && verify(scope, req.query.exp, req.query.sig)) return next();
      const header = req.headers.authorization || '';
      const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      if (bearer) {
        // Lazy require: auth.js does not depend on this module, but keep
        // the load order obvious and cycle-free.
        const { findTokenRow, tokenExpired } = require('../auth');
        const row = await findTokenRow(bearer);
        if (row && row.name !== 'booker_device' && !tokenExpired(row)) return next();
      }
      return res.status(403).send('This print link is invalid or has expired. Please open it again from the app.');
    } catch (e) { return next(e); }
  };
}

module.exports = {
  PRINT_TTL_SECONDS,
  STORAGE_TTL_SECONDS,
  sign,
  verify,
  signedUrl,
  signedStorageUrl,
  requireSignedOrBearer,
  _resetSecretCache,
};
