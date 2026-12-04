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
function serialize(value) {
  if (Array.isArray(value)) return value.map(serialize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = serialize(v);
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
  const links = [];
  links.push({ url: page > 1 ? mkUrl(page - 1) : null, label: '&laquo; Previous', active: false });
  for (let p = 1; p <= lastPage; p++) {
    links.push({ url: mkUrl(p), label: String(p), active: p === page });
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
};
