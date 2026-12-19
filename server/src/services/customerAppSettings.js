// City Pharmacy customer app settings (Phase 1 Slice A, 2026-12-15).
// Single row (id = 1) in customer_app_settings, booker_firebase_settings /
// field_force_settings pattern. Ordering defaults OFF — nothing in this
// module publishes a catalogue or accepts an order; it only stores the
// shop's choices for the publisher/desk slices. Malik policy
// 2026-12-16: ALL medicines are listed (no controlled/Rx/category
// exclusion) and only narcotics require a prescription. The legacy
// rx_listed / strict_rx_pickup_only / excluded_category_ids columns stay
// in the DB for migration safety but are not exposed, writable or read
// anywhere — there is no toggle that can re-create an exclusion.
//
// Branding display_* fields are NULL = fall back to the main settings row
// (store_name / phone_number / address / license_number). getSettings()
// returns both the raw fields and an `effective` block with fallbacks
// applied, so the publisher and Settings UI never re-implement the rule.
//
// Merchandising (DVAGO-matching Phase 1, 2026-12-18): home-screen
// banners, a short promise line and the category tile order, stored as
// one JSON document in merchandising_json (NULL = safe empty defaults).
// The API shape is `merchandising: { banners: [{ title, subtitle,
// percent_off, category, active }], promise_text, category_order }` and
// the publisher copies that shape into the profile + manifest with
// only the active banners (inactive ones stay on the shop PC).
// Phase 4 additions ride the same JSON: google_review_url (the shop's
// own Google Business review link, https Google/Maps hosts only,
// empty = no review prompt — never invented) and pharmacist_hours
// (plain text, e.g. "Pharmacist available 9am-11pm").
// Banners are display-only in Phase 1 — percent_off advertises an offer,
// it does not change any price. Every string is plain text: HTML is
// stripped on save and again on read/publish, lengths are capped, and
// unknown banner keys are dropped by whitelist rebuild, so no quantity /
// stock field can ever be stored here or reach the relay.
'use strict';

const { pool } = require('../db');
const { recordHistory } = require('./documentHistory');

const DEFAULTS = {
  ordering_enabled: 0,
  // Delivery charges have NO hardcoded code default (2026-12-19): the
  // customer_app_settings row is the single source (edited in Online
  // Orders -> App Content -> Delivery charges, saved via the partial
  // PUT). The row's initial values come from the table definition
  // once, at install; after that only the shop's saved values exist.
  // A missing/malformed stored value normalizes to null — never an
  // invented charge — so the desk fields show blank, the publisher
  // sends null ("confirmed by the pharmacy" in the app, not Rs. 0),
  // and repricing treats it as no fee / no minimum.
  // free_delivery_above = 0 in the row means no free-delivery threshold.
  delivery_fee: null,
  free_delivery_above: null,
  min_order: null,
  pickup_enabled: 1,
  delivery_enabled: 1,
  shop_open_time: '08:00',
  shop_close_time: '23:00',
  accept_orders_24_7: 1,
  // Shop PC stays live 24/7 (Malik 2026-12-19, instead of Oracle):
  // Electron reads these from the DB — auto-start on Windows login +
  // prevent-app-suspension while ordering is ON. Default ON; the
  // Settings toggle is the off switch. Order alert: WhatsApp message
  // to Malik on every new app order; blank phone = shop WhatsApp
  // self-chat (effective whatsapp number).
  keep_shop_pc_on_24_7: 1,
  order_alert_whatsapp_enabled: 1,
  order_alert_whatsapp_phone: null,
  safety_buffer: 0,
  include_not_available: 1,
  hide_no_price: 1,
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
  'accept_orders_24_7', 'keep_shop_pc_on_24_7',
  'order_alert_whatsapp_enabled',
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
  order_alert_whatsapp_phone: 32,
  delivery_areas_note: 1000,
};
const WRITABLE_FIELDS = [
  ...BOOL_FIELDS, ...MONEY_FIELDS, ...Object.keys(INT_FIELDS),
  ...TIME_FIELDS, ...Object.keys(STRING_FIELDS), 'merchandising',
];

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// ---- Merchandising ---------------------------------------------------------

const MERCHANDISING_LIMITS = {
  google_review_url: 500,
  pharmacist_hours: 120,
  max_banners: 5,
  banner_title: 60,
  banner_subtitle: 120,
  banner_category: 80,
  percent_off_max: 90,
  promise_text: 120,
  max_category_order: 50,
  category_name: 80,
};

function defaultMerchandising() {
  return {
    banners: [], promise_text: '', category_order: [],
    google_review_url: '', pharmacist_hours: '',
  };
}

// Google review link (Phase 4): the shop pastes its OWN Google
// Business review link — never invented here. Empty = no review
// prompt in the app. Only https Google/Maps hosts are accepted, so
// the app can open it without trusting an arbitrary URL from the DB.
const GOOGLE_REVIEW_HOSTS = new Set([
  'maps.app.goo.gl', 'g.page', 'maps.google.com',
]);
function normalizeGoogleReviewUrl(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return '';
  let url;
  try { url = new URL(v); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  const host = url.hostname.toLowerCase();
  const googleHost = /(^|\.)google\.(com|com\.pk|pk)$/.test(host);
  if (!googleHost && !GOOGLE_REVIEW_HOSTS.has(host)) return null;
  if (v.length > MERCHANDISING_LIMITS.google_review_url) return null;
  return v;
}

// Plain text only: drop tags/comments, stray angle brackets and control
// characters, collapse whitespace. Applied on save (validation measures
// the stripped text) and again on read/publish, so even a hand-edited
// DB row cannot smuggle markup into the app.
function stripHtmlText(value) {
  return String(value ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/[<>]/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function merchBool(value, fallback) {
  if (value === true || value === 1 || value === '1') return true;
  if (value === false || value === 0 || value === '0') return false;
  return fallback;
}

// Tolerant banner cleanup for stored / caller-supplied data: anything
// unusable is dropped, never thrown. Whitelist rebuild — only the five
// published keys survive.
function normalizeBanner(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = stripHtmlText(raw.title)
    .slice(0, MERCHANDISING_LIMITS.banner_title);
  if (!title) return null;
  const pct = Number(raw.percent_off);
  return {
    title,
    subtitle: stripHtmlText(raw.subtitle)
      .slice(0, MERCHANDISING_LIMITS.banner_subtitle),
    percent_off: raw.percent_off === null || raw.percent_off === undefined
      || raw.percent_off === '' || !Number.isFinite(pct)
      || pct < 0 || pct > MERCHANDISING_LIMITS.percent_off_max
      ? null : Math.round(pct * 100) / 100,
    category: stripHtmlText(raw.category)
      .slice(0, MERCHANDISING_LIMITS.banner_category) || null,
    active: merchBool(raw.active, true),
  };
}

// Stored JSON string / object / anything -> the one published shape.
// Invalid JSON or wrong types degrade to the safe empty defaults; an
// old DB without the column (undefined) does the same.
function normalizeMerchandising(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = null; }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return defaultMerchandising();
  }
  const banners = Array.isArray(value.banners)
    ? value.banners.map(normalizeBanner).filter(Boolean)
      .slice(0, MERCHANDISING_LIMITS.max_banners)
    : [];
  const seen = new Set();
  const categoryOrder = [];
  if (Array.isArray(value.category_order)) {
    for (const entry of value.category_order) {
      if (typeof entry !== 'string') continue;
      const name = stripHtmlText(entry)
        .slice(0, MERCHANDISING_LIMITS.category_name);
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      categoryOrder.push(name);
      if (categoryOrder.length >= MERCHANDISING_LIMITS.max_category_order) break;
    }
  }
  return {
    banners,
    promise_text: typeof value.promise_text === 'string'
      ? stripHtmlText(value.promise_text)
        .slice(0, MERCHANDISING_LIMITS.promise_text)
      : '',
    category_order: categoryOrder,
    // Re-validated on every read/publish: a hand-edited DB row with
    // a non-Google or non-https URL publishes as '' (no prompt).
    google_review_url: normalizeGoogleReviewUrl(value.google_review_url) || '',
    pharmacist_hours: typeof value.pharmacist_hours === 'string'
      ? stripHtmlText(value.pharmacist_hours)
        .slice(0, MERCHANDISING_LIMITS.pharmacist_hours)
      : '',
  };
}

// Strict validation for a PUT `merchandising` value. Returns a PARTIAL
// merchandising patch (only the keys the caller sent; updateSettings
// merges it over the stored value) or null for an explicit reset.
// Errors are collected through `fail` in the 422 shape.
function validateMerchandising(input, fail) {
  if (input === null) return defaultMerchandising();
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('merchandising', 'The merchandising field must be an object.');
    return null;
  }
  const patch = {};
  if (input.banners !== undefined) {
    if (!Array.isArray(input.banners)) {
      fail('merchandising.banners', 'Banners must be a list.');
    } else if (input.banners.length > MERCHANDISING_LIMITS.max_banners) {
      fail('merchandising.banners',
        `You can show at most ${MERCHANDISING_LIMITS.max_banners} banners. Remove one first.`);
    } else {
      const banners = [];
      input.banners.forEach((raw, i) => {
        const at = `Banner ${i + 1}`;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          fail('merchandising.banners', `${at} is not valid.`);
          return;
        }
        const title = typeof raw.title === 'string' ? stripHtmlText(raw.title) : '';
        if (!title) {
          fail('merchandising.banners', `${at} needs a title.`);
        } else if (title.length > MERCHANDISING_LIMITS.banner_title) {
          fail('merchandising.banners',
            `${at} title must not exceed ${MERCHANDISING_LIMITS.banner_title} characters.`);
        }
        let subtitle = '';
        if (raw.subtitle !== undefined && raw.subtitle !== null) {
          if (typeof raw.subtitle !== 'string') {
            fail('merchandising.banners', `${at} subtitle must be text.`);
          } else {
            subtitle = stripHtmlText(raw.subtitle);
            if (subtitle.length > MERCHANDISING_LIMITS.banner_subtitle) {
              fail('merchandising.banners',
                `${at} subtitle must not exceed ${MERCHANDISING_LIMITS.banner_subtitle} characters.`);
            }
          }
        }
        let percentOff = null;
        if (raw.percent_off !== undefined && raw.percent_off !== null
          && raw.percent_off !== '') {
          const n = Number(raw.percent_off);
          if (!Number.isFinite(n) || n < 0
            || n > MERCHANDISING_LIMITS.percent_off_max) {
            fail('merchandising.banners',
              `${at} percent off must be a number between 0 and ${MERCHANDISING_LIMITS.percent_off_max}, or blank.`);
          } else {
            percentOff = Math.round(n * 100) / 100;
          }
        }
        let category = null;
        if (raw.category !== undefined && raw.category !== null
          && raw.category !== '') {
          if (typeof raw.category !== 'string') {
            fail('merchandising.banners', `${at} category must be text.`);
          } else {
            category = stripHtmlText(raw.category) || null;
            if (category
              && category.length > MERCHANDISING_LIMITS.banner_category) {
              fail('merchandising.banners',
                `${at} category must not exceed ${MERCHANDISING_LIMITS.banner_category} characters.`);
            }
          }
        }
        let active = true;
        if (raw.active !== undefined) {
          active = merchBool(raw.active, null);
          if (active === null) {
            fail('merchandising.banners', `${at} show/hide must be true or false.`);
            active = true;
          }
        }
        // Whitelist rebuild: unknown keys (quantity, stock, ...) die here.
        banners.push({
          title, subtitle, percent_off: percentOff, category, active,
        });
      });
      patch.banners = banners;
    }
  }
  if (input.promise_text !== undefined) {
    if (input.promise_text === null) {
      patch.promise_text = '';
    } else if (typeof input.promise_text !== 'string') {
      fail('merchandising.promise_text', 'The promise line must be text.');
    } else {
      const v = stripHtmlText(input.promise_text);
      if (v.length > MERCHANDISING_LIMITS.promise_text) {
        fail('merchandising.promise_text',
          `The promise line must not exceed ${MERCHANDISING_LIMITS.promise_text} characters.`);
      } else {
        patch.promise_text = v;
      }
    }
  }
  if (input.category_order !== undefined) {
    if (!Array.isArray(input.category_order)) {
      fail('merchandising.category_order', 'Category order must be a list of category names.');
    } else if (input.category_order.length
      > MERCHANDISING_LIMITS.max_category_order) {
      fail('merchandising.category_order',
        `Category order can list at most ${MERCHANDISING_LIMITS.max_category_order} categories.`);
    } else {
      const seen = new Set();
      const order = [];
      for (const entry of input.category_order) {
        if (typeof entry !== 'string' || !stripHtmlText(entry)) {
          fail('merchandising.category_order',
            'Every entry in the category order must be a category name.');
          break;
        }
        const name = stripHtmlText(entry);
        if (name.length > MERCHANDISING_LIMITS.category_name) {
          fail('merchandising.category_order',
            `Category names in the order must not exceed ${MERCHANDISING_LIMITS.category_name} characters.`);
          break;
        }
        if (seen.has(name.toLowerCase())) continue;
        seen.add(name.toLowerCase());
        order.push(name);
      }
      patch.category_order = order;
    }
  }
  if (input.google_review_url !== undefined) {
    if (input.google_review_url === null || input.google_review_url === '') {
      patch.google_review_url = '';
    } else if (typeof input.google_review_url !== 'string') {
      fail('merchandising.google_review_url', 'The Google review link must be text.');
    } else {
      const v = normalizeGoogleReviewUrl(input.google_review_url);
      if (v === null) {
        fail('merchandising.google_review_url',
          'Paste the shop\'s own Google review link (an https link from Google Maps / Google Business, e.g. https://g.page/... or https://maps.app.goo.gl/...), or leave it blank.');
      } else {
        patch.google_review_url = v;
      }
    }
  }
  if (input.pharmacist_hours !== undefined) {
    if (input.pharmacist_hours === null) {
      patch.pharmacist_hours = '';
    } else if (typeof input.pharmacist_hours !== 'string') {
      fail('merchandising.pharmacist_hours', 'Pharmacist hours must be text.');
    } else {
      const v = stripHtmlText(input.pharmacist_hours);
      if (v.length > MERCHANDISING_LIMITS.pharmacist_hours) {
        fail('merchandising.pharmacist_hours',
          `Pharmacist hours must not exceed ${MERCHANDISING_LIMITS.pharmacist_hours} characters.`);
      } else {
        patch.pharmacist_hours = v;
      }
    }
  }
  return patch;
}

// DB row (either driver) -> one API shape: bools as 0/1, money as numbers.
// Legacy exclusion columns on the row are not copied into the API shape.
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
  out.merchandising = normalizeMerchandising(
    r.merchandising_json !== undefined ? r.merchandising_json : r.merchandising);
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

// Validate a PUT patch. Returns { patch } with DB-ready values (bools 0/1)
// or throws a 422 with .errors in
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
  if (b.merchandising !== undefined) {
    const merch = validateMerchandising(b.merchandising, fail);
    if (merch) patch.merchandising = merch;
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
  // `merchandising` is a partial object patch, not a column: merge it
  // over the stored value (sending only promise_text must not wipe the
  // banners) and persist the merged document as JSON.
  const { merchandising: merchPatch, ...columnPatch } = patch;
  if (merchPatch) {
    columnPatch.merchandising_json = JSON.stringify(normalizeMerchandising({
      ...before.merchandising, ...merchPatch,
    }));
  }
  if (Object.keys(columnPatch).length) {
    const cols = Object.keys(columnPatch);
    await pool.query(
      `UPDATE customer_app_settings SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = 1`,
      cols.map((c) => columnPatch[c]));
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
  MERCHANDISING_LIMITS,
  defaultMerchandising,
  stripHtmlText,
  normalizeMerchandising,
  validateMerchandising,
  normalizeGoogleReviewUrl,
  normalizeSettings,
  validatePatch,
  getSettings,
  updateSettings,
};
