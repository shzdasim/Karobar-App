// Shared helpers: Laravel-compatible pagination, validation errors, CSV, dates.
const DATETIME_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

// Convert a MySQL DATETIME string ("2026-12-01 07:00:00") to ISO 8601 like Laravel.
function toISO(v) {
  if (typeof v === 'string' && DATETIME_RE.test(v)) {
    return v.replace(' ', 'T') + '.000Z';
  }
  return v;
}

// Deep-convert datetime strings in an object/array (leaves YYYY-MM-DD dates alone).
// Phase 0.4: stored-file references gain a short-lived signed URL sibling
// (image -> image_url, logo_path -> logo_url, prescription_image_path ->
// prescription_image_url) because /storage is no longer public and <img>
// tags cannot send a Bearer header. The raw path fields are unchanged.
const { signedStorageUrl } = require('./services/signedUrls');
function serialize(value) {
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = serialize(v);
    if (typeof value.image === 'string' && value.image && !out.image_url) {
      out.image_url = signedStorageUrl(value.image);
    }
    if (typeof value.logo_path === 'string' && value.logo_path && !out.logo_url) {
      out.logo_url = signedStorageUrl(value.logo_path);
    }
    if (typeof value.prescription_image_path === 'string' && value.prescription_image_path) {
      out.prescription_image_url = signedStorageUrl(value.prescription_image_path);
    }
    return out;
  }
  return toISO(value);
}

// Laravel paginator JSON shape.
function paginate(req, total, rows, perPage, page) {
  const lastPage = Math.max(1, Math.ceil(total / perPage));
  const from = total === 0 ? null : (page - 1) * perPage + 1;
  const to = total === 0 ? null : Math.min(page * perPage, total);
  const base = `${req.protocol}://${req.get('host')}${req.baseUrl}${req.path}`;
  const mkUrl = (p) => {
    if (p === null || p < 1 || p > lastPage) return null;
    const qs = new URLSearchParams({ ...req.query, page: String(p) });
    return `${base}?${qs.toString()}`;
  };
  // Windowed links (Laravel paginator style): first, current +/-2, last,
  // with '...' gaps. One link per page made a 25-row list over 60k rows
  // ship 2,406 link objects (~300 KB) that no screen renders.
  const links = [];
  links.push({ url: page > 1 ? mkUrl(page - 1) : null, label: '&laquo; Previous', active: false });
  const windowPages = new Set([1, lastPage]);
  for (let p = page - 2; p <= page + 2; p++) {
    if (p >= 1 && p <= lastPage) windowPages.add(p);
  }
  let prevPage = 0;
  for (const p of [...windowPages].sort((a, b) => a - b)) {
    if (prevPage && p > prevPage + 1) links.push({ url: null, label: '...', active: false });
    links.push({ url: mkUrl(p), label: String(p), active: p === page });
    prevPage = p;
  }
  links.push({ url: page < lastPage ? mkUrl(page + 1) : null, label: 'Next &raquo;', active: false });
  return {
    current_page: page,
    data: serialize(rows),
    first_page_url: mkUrl(1),
    from,
    last_page: lastPage,
    last_page_url: mkUrl(lastPage),
    links,
    next_page_url: page < lastPage ? mkUrl(page + 1) : null,
    path: base,
    per_page: perPage,
    prev_page_url: page > 1 ? mkUrl(page - 1) : null,
    to,
    total,
  };
}

// Parse pagination params the way Laravel does.
function pageParams(req, defaultPerPage = 25, maxPerPage = 100) {
  const perPage = Math.max(1, Math.min(parseInt(req.query.per_page, 10) || defaultPerPage, maxPerPage));
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  return { perPage, page, offset: (page - 1) * perPage };
}

// 422 validation error in Laravel's shape.
function validationError(res, errors) {
  return res.status(422).json({
    message: 'The given data was invalid.',
    errors,
  });
}

// Simple required-field validation. `rules` = {field: 'required'|'nullable'|'integer'|'numeric'|'string'|'email'|'boolean'}.
// Returns {data} (validated/coerced) or sends 422 and returns null.
function validateBody(req, res, rules) {
  const body = req.body || {};
  const errors = {};
  const data = {};
  for (const [field, rule] of Object.entries(rules)) {
    const parts = rule.split('|');
    const required = parts.includes('required');
    let val = body[field];
    const present = val !== undefined && val !== null && val !== '';
    if (!present) {
      if (required) errors[field] = [`The ${field} field is required.`];
      continue;
    }
    if (parts.includes('integer')) {
      const n = Number(val);
      if (!Number.isInteger(n)) { errors[field] = [`The ${field} must be an integer.`]; continue; }
      val = n;
    } else if (parts.includes('numeric')) {
      const n = Number(val);
      if (Number.isNaN(n)) { errors[field] = [`The ${field} must be a number.`]; continue; }
      val = n;
    } else if (parts.includes('boolean')) {
      val = val === true || val === 'true' || val === 1 || val === '1';
    } else if (parts.includes('email')) {
      if (typeof val !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) {
        errors[field] = [`The ${field} must be a valid email address.`]; continue;
      }
    } else if (parts.includes('string')) {
      val = String(val);
    }
    if (parts.includes('in:')) {
      // handled by caller for enums; skip here
    }
    data[field] = val;
  }
  if (Object.keys(errors).length) {
    validationError(res, errors);
    return null;
  }
  return data;
}

// CSV escaping (same sanitisation as the Laravel exporters).
function csvCell(v) {
  let s = v === null || v === undefined ? '' : String(v);
  if (s !== '' && ['=', '+', '-', '@', '\t', '\r'].includes(s[0]) && !/^[+-]?\d+(\.\d+)?$/.test(s)) {
    s = "'" + s;
  }
  return s;
}

function sendCsv(res, filename, headers, rows) {
  res.setHeader('Content-Type', 'text/csv; charset=UTF-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  const out = ['\uFEFF'];
  const esc = (v) => {
    const s = csvCell(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  out.push(headers.map(esc).join(','));
  for (const r of rows) out.push(r.map(esc).join(','));
  res.send(out.join('\r\n'));
}

function todayStr() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Strict calendar-date check: YYYY-MM-DD that is a real calendar date.
// SQ3-BUG-01 / SQ8-BUG-01: Date.parse rolls impossible dates over
// (2026-02-30 parses as Mar-02, 2026-02-29 parses in a non-leap year), so a
// format-only or Date.parse check accepts them. Verify the parsed components
// match the input. Same logic as reports.js isDateStr, shared so HR and any
// other route can use the one contract: impossible dates -> 422.
function isCalendarDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

// Document-number sequences (OPTIMIZATION — replaces MAX+REGEXP full scans).
// The old generators did `SELECT MAX(CAST(SUBSTRING(code, N) AS UNSIGNED)) …
// WHERE code REGEXP '^PREFIX-[0-9]+$'` on every create/preview — a full scan
// of the table (53,884 sale invoices, ~35 ms typical, 460 ms spikes) with the
// shim's JS regexp() called per row. The `document_sequences` table (one row
// per prefix, unique) holds the last issued number instead: allocation is a
// single indexed UPDATE (+ a SELECT), atomic inside the caller's transaction
// (BEGIN IMMEDIATE serializes writers), so concurrent creates can never get
// the same number. A failed/rolled-back transaction rolls the increment back
// too — no burned numbers. Numbers stay unique via the existing unique index
// on the document column + the caller's taken-skip loop, which is kept as a
// safety net (it also self-heals the sequence past numbers imported above
// it — see nextSalePostedNumber).
// Seeding: migrations seed each prefix from the table MAX; the runtime
// fallback below covers DBs that never ran migrate (e.g. the live shop DB,
// which the server does not migrate at boot). The seed MAX scan then runs at
// most once per DB lifetime. Plain SQL only — works on both drivers.
const DOCUMENT_NUMBER_SOURCES = {
  // prefix: { table, column, start (1-based index after the prefix+'-') }
  SI: { table: 'sale_invoices', column: 'posted_number', start: 4 },
  PRD: { table: 'products', column: 'product_code', start: 5 },
  // Return sequences are immutable: deleting the last return must
  // never reissue its number. Legacy PR-/SL- numbers seed the same
  // sequence so PRRET- never collides with an old PR- number.
  PRRET: {
    table: 'purchase_returns', column: 'posted_number', start: 7,
    legacy: [{ prefix: 'PR', start: 4 }],
  },
  SLRET: {
    table: 'sale_returns', column: 'posted_number', start: 7,
    legacy: [{ prefix: 'SL', start: 4 }],
  },
};

// Atomically allocate the next number for `prefix`. Returns the integer, or
// null when the sequence row is missing and seeding failed (caller falls
// back to the old MAX scan). Must be called with the connection that owns
// the surrounding transaction when one exists.
async function allocDocumentNumber(conn, prefix) {
  const src = DOCUMENT_NUMBER_SOURCES[prefix];
  if (!src) return null;
  const [upd] = await conn.query(
    'UPDATE document_sequences SET last_number = last_number + 1 WHERE prefix = ?',
    [prefix]
  );
  if (upd.affectedRows === 0) {
    const seeded = await seedDocumentSequence(conn, prefix);
    if (!seeded) return null;
    await conn.query(
      'UPDATE document_sequences SET last_number = last_number + 1 WHERE prefix = ?',
      [prefix]
    );
  }
  const [[row]] = await conn.query(
    'SELECT last_number FROM document_sequences WHERE prefix = ? LIMIT 1',
    [prefix]
  );
  return row ? Number(row.last_number) : null;
}

// Seed a missing sequence row from the table MAX (once per DB). Returns
// false when the prefix is unknown. A concurrent seeder wins the INSERT
// race (unique prefix key) — the ER_DUP_ENTRY is swallowed and the row is
// then known to exist.
async function seedDocumentSequence(conn, prefix) {
  const src = DOCUMENT_NUMBER_SOURCES[prefix];
  if (!src) return false;
  let maxSeen = 0;
  for (const variant of [{ prefix, start: src.start }, ...(src.legacy || [])]) {
    const [[m]] = await conn.query(
      `SELECT COALESCE(MAX(CAST(SUBSTRING(${src.column}, ${variant.start}) AS UNSIGNED)), 0) AS m ` +
      `FROM ${src.table} WHERE ${src.column} REGEXP ?`,
      [`^${variant.prefix}-[0-9]+$`]
    );
    maxSeen = Math.max(maxSeen, Number(m?.m) || 0);
  }
  const m = { m: maxSeen };
  try {
    await conn.query(
      'INSERT INTO document_sequences (prefix, last_number) VALUES (?, ?)',
      [prefix, Number(m?.m) || 0]
    );
  } catch (e) {
    if (e.code !== 'ER_DUP_ENTRY') throw e;
  }
  return true;
}

// Preview the next number for `prefix` WITHOUT allocating it (new-code
// endpoints). Returns last_number + 1, or null when no sequence row exists
// (caller falls back to the old MAX scan).
async function peekDocumentNumber(conn, prefix) {
  if (DOCUMENT_NUMBER_SOURCES[prefix]) {
    const [[existing]] = await conn.query(
      'SELECT last_number FROM document_sequences WHERE prefix = ? LIMIT 1', [prefix])
      .catch(() => [[null]]);
    if (!existing) await seedDocumentSequence(conn, prefix).catch(() => false);
  }
  const [[row]] = await conn.query(
    'SELECT last_number FROM document_sequences WHERE prefix = ? LIMIT 1',
    [prefix]
  );
  return row ? Number(row.last_number) + 1 : null;
}

// SWEEP2-A1-BUG-10: shared email + credit-limit validation for the party
// master data (customers/suppliers — the users endpoint already validates
// email, these did not). Returns an errors object ({} when valid); the
// caller sends it as a 422. Empty email / absent credit_limit are fine
// (both fields are optional).
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
function validatePartyContact(data) {
  const errors = {};
  if (data.email !== undefined && data.email !== null && String(data.email).trim() !== '') {
    if (!EMAIL_RE.test(String(data.email).trim())) {
      errors.email = ['The email must be a valid email address.'];
    }
  }
  if (data.credit_limit !== undefined && data.credit_limit !== null && data.credit_limit !== '') {
    const v = Number(data.credit_limit);
    if (!Number.isFinite(v) || v < 0) {
      errors.credit_limit = ['The credit limit must be greater than or equal to 0.'];
    }
  }
  return errors;
}

module.exports = {
  toISO,
  serialize,
  paginate,
  pageParams,
  validationError,
  validateBody,
  sendCsv,
  todayStr,
  isCalendarDate,
  allocDocumentNumber,
  peekDocumentNumber,
  seedDocumentSequence,
  validatePartyContact,
};
