// Multipart/form-data parsing for the Node backend.
// The React frontend submits create/update forms that carry a file (brand
// logo, product image, import CSV, ...) as FormData (multipart/form-data).
// Express's built-in json/urlencoded parsers skip multipart bodies, leaving
// req.body empty — and the CRUD store hook then returned `false` without
// sending any response, so the request hung forever (save button spinning,
// nothing in the server log). Multer parses the multipart body: text fields
// land in req.body, and uploaded files are saved under public/storage/ with
// their relative path written back into req.body[fieldname] (so the `image`
// column stores e.g. "uploads/<name>" and the frontend's `/storage/<image>`
// URL serves it, since public/ is served statically).
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { findTokenRow, tokenExpired } = require('./auth');

const BLOCKED_UPLOAD_EXTS = new Set(['.html', '.htm', '.svg', '.js', '.mjs', '.cjs', '.php', '.phtml', '.xhtml', '.xml']);

function safeFileFilter(req, file, cb) {
  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  if (BLOCKED_UPLOAD_EXTS.has(ext)) {
    const err = new Error('File type is not allowed for security reasons.');
    err.status = 422;
    return cb(err);
  }
  cb(null, true);
}

const storageDir = process.env.KAROBAR_UPLOAD_DIR || path.join(__dirname, '..', '..', 'public', 'storage', 'uploads');

function ensureDir() {
  try { fs.mkdirSync(storageDir, { recursive: true }); } catch (_) {}
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    ensureDir();
    cb(null, storageDir);
  },
  filename: (req, file, cb) => {
    const safe = String(file.originalname || 'file').replace(/[^a-zA-Z0-9._-]/g, '_');
    cb(null, Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '-' + safe);
  },
});

const upload = multer({
  storage,
  fileFilter: safeFileFilter,
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
});

// Large-DB import needs far more than the 10 MB form-file cap: a legacy
// shop SQLite database is routinely tens or hundreds of MB. The SQLite
// import route reads SQLite files from disk (not into memory) and caps
// SQL/CSV text at 256 MB itself, so give its upload a 1 GB ceiling and
// keep the 10 MB cap for ordinary form files (logos, product images).
const LARGE_UPLOAD_PATHS = ['/api/settings/sqlite-import/upload', '/api/backups/upload', '/api/backups/upload/validate'];
const LARGE_FILE_LIMIT = 1024 * 1024 * 1024; // 1 GB
const largeUpload = multer({
  storage,
  fileFilter: safeFileFilter,
  limits: { fileSize: LARGE_FILE_LIMIT, files: 10 },
});

async function multipart(req, res, next) {
  const ct = String(req.headers['content-type'] || '');
  if (!ct.startsWith('multipart/form-data')) return next();
  try {
    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const tokenRow = bearer ? await findTokenRow(bearer) : null;
    if (!tokenRow || tokenExpired(tokenRow)) {
      return res.status(401).json({ message: 'Unauthenticated.' });
    }
  } catch (e) {
    return next(e);
  }
  const uploader = LARGE_UPLOAD_PATHS.includes(req.path) ? largeUpload : upload;
  uploader.any()(req, res, (err) => {
    if (err) {
      // Rejected uploads must not orphan files in uploads/.
      for (const f of req.files || []) { try { fs.unlinkSync(f.path); } catch { /* gone */ } }
      // Turn multer rejections into a clear client error instead of a
      // bare 500 (e.g. "File too large" with no size context).
      if (err.code === 'LIMIT_FILE_SIZE') {
        const maxMb = Math.round((LARGE_UPLOAD_PATHS.includes(req.path) ? LARGE_FILE_LIMIT : 10 * 1024 * 1024) / (1024 * 1024));
        return res.status(413).json({ message: `File is too large. Maximum upload size is ${maxMb} MB.` });
      }
      if (err.code === 'LIMIT_FILE_COUNT') {
        return res.status(413).json({ message: 'Too many files in this upload.' });
      }
      return next(err);
    }
    // Files land in req.files; mirror each file's stored path back into
    // req.body[fieldname] so the CRUD handlers see it as a plain value.
    if (Array.isArray(req.files)) {
      for (const f of req.files) {
        req.body[f.fieldname] = 'uploads/' + f.filename;
      }
    }
    next();
  });
}

module.exports = { multipart };
