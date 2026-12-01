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

const storageDir = path.join(__dirname, '..', '..', 'public', 'storage', 'uploads');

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
  limits: { fileSize: 10 * 1024 * 1024, files: 10 },
});

function multipart(req, res, next) {
  const ct = String(req.headers['content-type'] || '');
  if (!ct.startsWith('multipart/form-data')) return next();
  upload.any()(req, res, (err) => {
    if (err) return next(err);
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
