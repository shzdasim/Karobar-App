// City Pharmacy customer app settings (Phase 1 Slice A, 2026-12-15).
// Single row (id = 1) in customer_app_settings, booker_firebase_settings /
// field_force_settings pattern. Ordering defaults OFF — nothing in this
// module publishes a catalogue or accepts an order; it only stores the
// shop's choices for the publisher/desk slices. Controlled/narcotic
// products are NEVER listed for customers: that is a hard publisher rule,
// deliberately not a setting here (no toggle exists to turn it off).
//
// Branding display_* fields are NULL = fall back to the main settings row
// (store_name / phone_number / address / license_number). getSettings()
// returns both the raw fields and an `effective` block with fallbacks
// applied, so the publisher and Settings UI never re-implement the rule.
'use strict';

const { pool } = require('../db');
const { recordHistory } = require('./documentHistory');

const DEFAULTS = {
  ordering_enabled: 0,
  delivery_fee: 150,
  free_delivery_above: 2500, // 0 = no free-delivery threshold
  min_order: 300,
  pickup_enabled: 1,
  delivery_enabled: 1,
  shop_open_time: '08:00',
  shop_close_time: '23:00',
  accept_orders_24_7: 1,
  rx_listed: 1,
  strict_rx_pickup_only: 1,
  safety_buffer: 0,
  include_not_available: 1,
  hide_no_price: 1,
  excluded_category_ids: [],
  stale_pause_hours: 12, // 0 = never pause ordering for a stale snapshot
  prescription_retention_days: 365,
  per_phone_daily_cap: 5,
  high_value_confirm_threshold: 10000,
  delivery_areas_note: null,
  display_name: null,
  tagline: null,
  display_phone: null,
  display_whatsapp: null,
  display_address: null,
  show_license_number: 1,
  last_published_at: null,
  last_published_version: null,
  last_published_count: 0,
};

const BOOL_FIELDS = [
  'ordering_enabled', 'pickup_enabled', 'delivery_enabled',
  'accept_orders_24_7', 'rx_listed', 'strict_rx_pickup_only',
  'include_not_available', 'hide_no_price', 'show_license_number',
];
const MONEY_FIELDS = [
  'delivery_fee', 'free_delivery_above', 'min_order',
  'high_value_confirm_threshold',
];
// field -> [min, max]
const INT_FIELDS = {
  safety_buffer: [0, 10000],
  stale_pause_hours: [0, 720],
  prescription_retention_days: [1, 3650],
  per_phone_daily_cap: [1, 1000],
};
const TIME_FIELDS = ['shop_open_time', 'shop_close_time'];
// field -> max length (nullable strings; empty string stores NULL)
const STRING_FIELDS = {
  display_name: 255,
  tagline: 255,
  display_phone: 32,
  display_whatsapp: 32,
  display_address: 1000,
  delivery_areas_note: 1000,
};
const WRITABLE_FIELDS = [
  ...BOOL_FIELDS, ...MONEY_FIELDS, ...Object.keys(INT_FIELDS),
  ...TIME_FIELDS, ...Object.keys(STRING_FIELDS), 'excluded_category_ids',
];

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseCategoryIds(value) {
  if (value === null || value === undefined || value === '') return [];
  let arr = value;
  if (typeof value === 'string') {
    try { arr = JSON.parse(value); } catch { return null; }
  }
  if (!Array.isArray(arr)) return null;
  const ids = [];
  for (const v of arr) {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) return null;
    if (!ids.includes(n)) ids.push(n);
  }
  return ids;
}

// DB row (either driver) -> one API shape: bools as 0/1, money as numbers,
// excluded_category_ids always an array.
function normalizeSettings(row) {
  const r = row || {};
  const out = {};
  for (const f of BOOL_FIELDS) out[f] = r[f] === undefined || r[f] === null
    ? DEFAULTS[f] : (Number(r[f]) ? 1 : 0);
  for (const f of MONEY_FIELDS) {
    const n = Number(r[f]);
    out[f] = r[f] === undefined || r[f] === null || !Number.isFinite(n)
      ? DEFAULTS[f] : Math.round(n * 100) / 100;
  }
  for (const f of Object.keys(INT_FIELDS)) {
    const n = Number(r[f]);
    out[f] = r[f] === undefined || r[f] === null || !Number.isFinite(n)
      ? DEFAULTS[f] : Math.trunc(n);
  }
  for (const f of TIME_FIELDS) {
    out[f] = typeof r[f] === 'string' && TIME_RE.test(r[f]) ? r[f] : DEFAULTS[f];
  }
  for (const f of Object.keys(STRING_FIELDS)) {
    out[f] = r[f] === undefined || r[f] === null || r[f] === '' ? null : String(r[f]);
  }
  out.excluded_category_ids = parseCategoryIds(r.excluded_category_ids) || [];
  out.last_published_at = r.last_published_at || null;
  out.last_published_version = r.last_published_version || null;
  out.last_published_count = Number(r.last_published_count) || 0;
  out.updated_at = r.updated_at || null;
  return out;
}

async function loadRow() {
  const [rows] = await pool.query(
    'SELECT * FROM customer_app_settings WHERE id = 1 LIMIT 1');
  if (rows.length) return rows[0];
  await pool.query('INSERT IGNORE INTO customer_app_settings (id) VALUES (1)');
  const [again] = await pool.query(
    'SELECT * FROM customer_app_settings WHERE id = 1 LIMIT 1');
  return again[0] || { id: 1 };
}

async function effectiveBranding(settings) {
  let main = {};
  try {
    const [rows] = await pool.query(
      'SELECT store_name, phone_number, address, license_number FROM settings WHERE id = 1 LIMIT 1');
    main = rows[0] || {};
  } catch { /* main settings unavailable: raw display_* only */ }
  return {
    name: settings.display_name || main.store_name || null,
    tagline: settings.tagline || null,
    phone: settings.display_phone || main.phone_number || null,
    whatsapp_phone: settings.display_whatsapp || settings.display_phone
      || main.phone_number || null,
    address: settings.display_address || main.address || null,
    license_number: settings.show_license_number
      ? (main.license_number || null) : null,
  };
}

async function getSettings() {
  const settings = normalizeSettings(await loadRow());
  settings.effective = await effectiveBranding(settings);
  return settings;
}

// Validate a PUT patch. Returns { patch } with DB-ready values (bools 0/1,
// excluded_category_ids as a JSON string) or throws a 422 with .errors in
// the codebase's validation shape. Unknown/read-only fields are ignored
// (allowed-list pattern, routes/settings.js).
function validatePatch(body) {
  const b = body && typeof body === 'object' ? body : {};
  const errors = {};
  const patch = {};
  const fail = (field, msg) => { (errors[field] = errors[field] || []).push(msg); };

  for (const f of BOOL_FIELDS) {
    if (b[f] === undefined) continue;
    if (b[f] === true || b[f] === 1 || b[f] === '1') patch[f] = 1;
    else if (b[f] === false || b[f] === 0 || b[f] === '0') patch[f] = 0;
    else fail(f, `The ${f} field must be true or false.`);
  }
  for (const f of MONEY_FIELDS) {
    if (b[f] === undefined) continue;
    const n = Number(b[f]);
    if (b[f] === null || b[f] === '' || !Number.isFinite(n)) {
      fail(f, `The ${f} field must be a number.`);
    } else if (n < 0) {
      fail(f, `The ${f} field must be at least 0.`);
    } else {
      patch[f] = Math.round(n * 100) / 100;
    }
  }
  for (const [f, [min, max]] of Object.entries(INT_FIELDS)) {
    if (b[f] === undefined) continue;
    const n = Number(b[f]);
    if (b[f] === null || b[f] === '' || !Number.isInteger(n)) {
      fail(f, `The ${f} field must be a whole number.`);
    } else if (n < min || n > max) {
      fail(f, `The ${f} field must be between ${min} and ${max}.`);
    } else {
      patch[f] = n;
    }
  }
  for (const f of TIME_FIELDS) {
    if (b[f] === undefined) continue;
    if (typeof b[f] !== 'string' || !TIME_RE.test(b[f])) {
      fail(f, `The ${f} field must be a time in HH:MM (24-hour) format.`);
    } else {
      patch[f] = b[f];
    }
  }
  for (const [f, maxLen] of Object.entries(STRING_FIELDS)) {
    if (b[f] === undefined) continue;
    if (b[f] === null || b[f] === '') { patch[f] = null; continue; }
    if (typeof b[f] !== 'string') { fail(f, `The ${f} field must be a string.`); continue; }
    const v = b[f].trim();
    if (v.length > maxLen) fail(f, `The ${f} field must not exceed ${maxLen} characters.`);
    else patch[f] = v === '' ? null : v;
  }
  if (b.excluded_category_ids !== undefined) {
    const ids = parseCategoryIds(b.excluded_category_ids);
    if (ids === null) {
      fail('excluded_category_ids',
        'The excluded_category_ids field must be an array of category ids.');
    } else {
      patch.excluded_category_ids = JSON.stringify(ids);
    }
  }

  if (Object.keys(errors).length) {
    const err = new Error('The given data was invalid.');
    err.status = 422;
    err.errors = errors;
    throw err;
  }
  return patch;
}

// Apply a validated patch and write the audit event (architecture §5.3:
// every settings change is audited). The auditTrail middleware does not
// cover /api/customer-app/*, so the event is recorded explicitly here.
// An audit failure propagates: the PUT is idempotent and safe to retry,
// and a silent unaudited settings change is worse than a visible 500.
async function updateSettings(body, { userId = null, terminalId = null } = {}) {
  const patch = validatePatch(body);
  const before = normalizeSettings(await loadRow());
  if (Object.keys(patch).length) {
    const cols = Object.keys(patch);
    await pool.query(
      `UPDATE customer_app_settings SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = 1`,
      cols.map((c) => patch[c]));
  }
  const after = normalizeSettings(await loadRow());
  await recordHistory({
    userId,
    terminalId,
    entityType: 'customer_app_setting',
    entityId: 1,
    action: 'updated',
    reason: 'Customer app settings updated',
    before,
    after,
  });
  after.effective = await effectiveBranding(after);
  return after;
}

module.exports = {
  DEFAULTS,
  WRITABLE_FIELDS,
  normalizeSettings,
  validatePatch,
  getSettings,
  updateSettings,
};
