// Phase 0.4: authenticated /storage file route — replaces the public
// express.static mount. A stored file (shop logo, product/brand image,
// prescription, receipt upload) is served only with a valid Bearer token
// or a short-lived HMAC-signed URL scoped to that exact path (the <img>
// surfaces; see services/signedUrls.js). No directory listing, dotfiles
// (incl. the signing secret) are never served, and path traversal /
// symlink escape outside the storage root is refused.
const express = require('express');
const fs = require('fs');
const path = require('path');
const { verify } = require('../services/signedUrls');

const router = express.Router();

function storageRoot() {
  return process.env.KAROBAR_STORAGE_DIR
    || path.join(__dirname, '..', '..', '..', 'public', 'storage');
}

// Resolve a request path to an absolute file inside the storage root, or
// null when it escapes (../, absolute, dotfile segment, symlink out).
function resolveStorageFile(root, relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel) return null;
  const segments = rel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return null;
  const rootAbs = path.resolve(root);
  const full = path.resolve(rootAbs, ...segments);
  if (full !== rootAbs && !full.startsWith(rootAbs + path.sep)) return null;
  let real;
  try {
    real = fs.realpathSync(full);
  } catch (_) {
    return null; // does not exist
  }
  let realRoot;
  try { realRoot = fs.realpathSync(rootAbs); } catch (_) { realRoot = rootAbs; }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
  try {
    if (!fs.statSync(real).isFile()) return null;
  } catch (_) { return null; }
  return { full: real, rel: segments.join('/') };
}

router.get('/*', async (req, res, next) => {
  try {
    // req.path is percent-decoded by Express; decode again defensively so
    // %252e%252e cannot smuggle a traversal past the segment check (the
    // resolved-path containment below is the real guard either way).
    let relPath = req.path;
    try { relPath = decodeURIComponent(relPath); } catch (_) { /* keep raw */ }
    const rel = relPath.replace(/^\/+/, '');

    const signed = verify(`storage:${rel}`, req.query.exp, req.query.sig);
    if (!signed) {
      const header = req.headers.authorization || '';
      const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      let authed = false;
      if (bearer) {
        const { findTokenRow, tokenExpired } = require('../auth');
        const row = await findTokenRow(bearer);
        authed = !!row && row.name !== 'booker_device' && !tokenExpired(row);
      }
      if (!authed) return res.status(401).json({ message: 'Unauthenticated.' });
    }

    const resolved = resolveStorageFile(storageRoot(), rel);
    if (!resolved) return res.status(404).json({ message: 'File not found' });
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.sendFile(resolved.full);
  } catch (e) { return next(e); }
});

module.exports = router;
module.exports.resolveStorageFile = resolveStorageFile;
module.exports.storageRoot = storageRoot;
