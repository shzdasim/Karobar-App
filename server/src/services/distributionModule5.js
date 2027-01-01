// Distribution Module 5 (2026-12-27, Malik-approved design): licence
// packaging for the paid Distribution add-on, 30-day start-empty
// trial (customer's OWN data only, plus the necessary Walk-In
// counter default — never ship sample data), setup
// wizard state, Help & Training content (EN/Urdu), go-live checklist.
//
// Rules honoured:
//  * One Karobar, one licence: `distribution` is an extra module on
//    the signed key payload (modules:["distribution"], bookers:N,
//    seats:N, exp co-termed with the base licence, optional
//    shop_name / machine_id binding). No price is ever hardcoded in
//    customer UI — the WhatsApp request number/message are blank
//    configurable settings; price is confirmed on WhatsApp.
//  * Expiry warnings at 30 / 7 / 1 days. After expiry: 7-day grace
//    (full working), then distribution READ-ONLY. Retail counter is
//    never blocked, collecting old dues is always allowed, viewing /
//    printing / reports / export of own data stay allowed, data is
//    never deleted. Renewing (enter new key, same install) restores
//    exactly where they left off.
//  * Trial: 30 days, one per licence/install, no sample data, customer
//    enters or imports their own data; expiry = read-only + export;
//    buying keeps the identical data (no copy, no reset).
//  * Grandfathered legacy wholesale shops keep working, no key
//    change, no expiry. Non-buyers: distribution menus hidden and
//    distribution API blocked (mode-neutral books/dead-stock/period
//    close/Urdu printing stay available to everyone).
'use strict';

const { pool } = require('../db');

const TRIAL_DAYS = 30;
const GRACE_DAYS = 7;
const DEFAULT_BOOKERS_INCLUDED = 2;

const MODULE5_SETTINGS_COLUMNS = [
  ['distribution_trial_started_at', 'TEXT NULL'],
  ['distribution_trial_ends_at', 'TEXT NULL'],
  ['distribution_trial_used', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_setup_state', 'TEXT NULL'],
  ['distribution_request_whatsapp_number', 'VARCHAR(60) NULL'],
  ['distribution_request_whatsapp_message', 'TEXT NULL'],
  ['distribution_help_language', "VARCHAR(16) NOT NULL DEFAULT 'english'"],
];
const MODULE5_SETTINGS_FIELDS = [
  'distribution_request_whatsapp_number',
  'distribution_request_whatsapp_message',
  'distribution_help_language',
];

let schemaReady = null;
function ensureModule5Schema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      try {
        const [existing] = await pool.query('SHOW COLUMNS FROM settings');
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of MODULE5_SETTINGS_COLUMNS) {
          if (!have.has(col)) {
            // eslint-disable-next-line no-await-in-loop
            try { await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* migrator backstop */ }
          }
        }
      } catch (_) { /* settings table absent on a bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ---- Pure add-on state (unit-tested) ----

const DAY_MS = 86400000;

// Warning level for an expiry instant: 1 (<=1 day), 7 (<=7), 30
// (<=30), null otherwise. Boundaries are inclusive: exactly 30 days
// left warns at 30, exactly 7 at 7, exactly 1 at 1, 31+ is quiet.
function warningLevel(daysLeft) {
  if (daysLeft === null || daysLeft === undefined || !Number.isFinite(daysLeft)) return null;
  if (daysLeft < 0) return null;
  if (daysLeft <= 1) return 1;
  if (daysLeft <= 7) return 7;
  if (daysLeft <= 30) return 30;
  return null;
}

function parsePayload(rec) {
  if (!rec) return null;
  let payload = null;
  try { payload = rec.payload ? JSON.parse(rec.payload) : null; } catch (_) { payload = null; }
  if (payload && payload._seal) { const { _seal, ...rest } = payload; payload = rest; }
  return payload;
}

function payloadHasDistribution(payload) {
  if (!payload) return false;
  const { resolveModules } = require('./licenseVerifier');
  return resolveModules(payload).includes('distribution');
}

function bookersIncluded(payload, grandfathered) {
  const n = Number(payload?.bookers ?? payload?.distribution_bookers);
  if (Number.isInteger(n) && n >= 0) return n;
  return (payloadHasDistribution(payload) || grandfathered) ? DEFAULT_BOOKERS_INCLUDED : 0;
}

// The one state machine. Inputs are plain values so boundaries are
// testable without a DB or a clock mock.
//   status: grandfathered | active | trial | grace | read_only |
//           not_included
// entitled (legacy field) = distribution screens exist (incl.
// read-only, so menus stay and data stays visible). can_write is
// the posting gate. Retail / collect-dues / export are ALWAYS true.
function addonState({
  grandfathered = false,
  licencePayload = null,
  licenceStatus = 'none',
  trialStartedAt = null,
  trialEndsAt = null,
  trialUsed = false,
  nowMs = Date.now(),
} = {}) {
  const base = {
    retail_allowed: true,
    collect_dues_allowed: true,
    export_allowed: true,
    data_deleted: false,
    grace_days: GRACE_DAYS,
    trial_days: TRIAL_DAYS,
    bookers_included: bookersIncluded(licencePayload, grandfathered),
    seats: Number.isInteger(licencePayload?.seats) ? licencePayload.seats : null,
    expires_at: null,
    days_left: null,
    warning_level: null,
    trial: null,
  };
  if (grandfathered) {
    return {
      ...base, status: 'grandfathered', entitled: true, can_write: true,
      can_view: true, read_only: false, grandfathered: true,
      message: 'Distribution is included for your shop (existing wholesale shop). No extra key needed.',
    };
  }
  const hasModule = payloadHasDistribution(licencePayload)
    && ['valid', 'expired'].includes(licenceStatus);
  if (hasModule) {
    const expMs = licencePayload.exp && Number(licencePayload.exp) > 0
      ? Number(licencePayload.exp) * 1000 : null;
    if (!expMs) {
      return {
        ...base, status: 'active', entitled: true, can_write: true,
        can_view: true, read_only: false, grandfathered: false,
        message: 'Distribution add-on is active on your licence.',
      };
    }
    const daysLeft = Math.ceil((expMs - nowMs) / DAY_MS);
    const common = {
      ...base, entitled: true, can_view: true, grandfathered: false,
      expires_at: new Date(expMs).toISOString(),
      days_left: daysLeft,
      warning_level: warningLevel(daysLeft),
    };
    if (nowMs <= expMs) {
      return {
        ...common, status: 'active', can_write: true, read_only: false,
        message: 'Distribution add-on is active on your licence.',
      };
    }
    if (nowMs <= expMs + GRACE_DAYS * DAY_MS) {
      return {
        ...common, status: 'grace', can_write: true, read_only: false,
        grace_ends_at: new Date(expMs + GRACE_DAYS * DAY_MS).toISOString(),
        message: 'Your Distribution add-on has expired. You have a 7-day grace period — everything still works. Please renew.',
      };
    }
    return {
      ...common, status: 'read_only', can_write: false, read_only: true,
      message: 'Distribution is read-only because the add-on expired. You can still view, print, export and collect old dues. Retail billing is not affected. Renew to start new distribution work.',
    };
  }
  // Trial (only when no paid module): active trial writes; expired
  // trial is read-only + export, data intact.
  const trialEndMs = trialEndsAt ? new Date(trialEndsAt).getTime() : null;
  if (trialEndMs && Number.isFinite(trialEndMs)) {
    const startMs = trialStartedAt ? new Date(trialStartedAt).getTime() : trialEndMs - TRIAL_DAYS * DAY_MS;
    const dayOfTrial = Math.min(TRIAL_DAYS,
      Math.max(1, Math.floor((nowMs - startMs) / DAY_MS) + 1));
    const daysLeft = Math.ceil((trialEndMs - nowMs) / DAY_MS);
    const trial = {
      started_at: new Date(startMs).toISOString(),
      ends_at: new Date(trialEndMs).toISOString(),
      day: dayOfTrial, of_days: TRIAL_DAYS, used: true,
    };
    if (nowMs <= trialEndMs) {
      return {
        ...base, status: 'trial', entitled: true, can_write: true,
        can_view: true, read_only: false, grandfathered: false,
        expires_at: trial.ends_at, days_left: daysLeft,
        warning_level: warningLevel(daysLeft), trial,
        bookers_included: DEFAULT_BOOKERS_INCLUDED,
        message: `Free trial — your own data only. Trial day ${dayOfTrial} of ${TRIAL_DAYS}. Buying keeps this same data.`,
      };
    }
    return {
      ...base, status: 'read_only', entitled: true, can_write: false,
      can_view: true, read_only: true, grandfathered: false,
      expires_at: trial.ends_at, days_left: daysLeft, trial,
      bookers_included: DEFAULT_BOOKERS_INCLUDED,
      message: 'Your free trial has ended. Distribution is read-only — view, print and export your own data any time, and collect old dues. Nothing is deleted. Enter a licence key to continue with the same data.',
    };
  }
  return {
    ...base, status: 'not_included', entitled: false, can_write: false,
    can_view: false, read_only: false, grandfathered: false,
    trial: trialUsed ? { used: true } : null,
    message: 'Distribution is a paid add-on and is not on your licence yet. Start a 30-day free trial with your own data, or request the add-on.',
  };
}

async function addonStateFor(conn = pool, settingsRow = null, nowMs = Date.now()) {
  await ensureModule5Schema().catch(() => {});
  let s = settingsRow;
  if (!s) {
    try {
      const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
      s = rows[0] || {};
    } catch (_) { s = {}; }
  }
  // Legacy derivation mirror (business_mode NULL + wholesale legacy
  // sale_system = grandfathered), without persisting from here.
  let grandfathered = Number(s.distribution_grandfathered || 0) === 1;
  if (!s.business_mode && ['wholesale', 'retail_wholesale'].includes(String(s.sale_system || ''))) {
    grandfathered = true;
  }
  let rec = null;
  try {
    const [rows] = await conn.query('SELECT * FROM licenses ORDER BY id DESC LIMIT 1');
    rec = rows[0] || null;
  } catch (_) { rec = null; }
  const { licenseRecordStatus } = require('./licenseVerifier');
  const payload = parsePayload(rec);
  // A stored 'valid' row whose payload exp passed reads 'expired'
  // via licenseRecordStatus; a payload with the module but a
  // pending/invalid stored status never entitles.
  let status = rec ? licenseRecordStatus(rec, nowMs) : 'none';
  if (status === 'valid' && payload?.exp && Number(payload.exp) > 0
      && nowMs > Number(payload.exp) * 1000) status = 'expired';
  const state = addonState({
    grandfathered,
    licencePayload: payload,
    licenceStatus: status,
    trialStartedAt: s.distribution_trial_started_at || null,
    trialEndsAt: s.distribution_trial_ends_at || null,
    trialUsed: Number(s.distribution_trial_used || 0) === 1,
    nowMs,
  });
  return {
    ...state,
    shop_name: s.store_name || null,
    request_whatsapp_number: String(s.distribution_request_whatsapp_number || '').trim() || null,
    request_whatsapp_message: String(s.distribution_request_whatsapp_message || '').trim() || null,
    help_language: String(s.distribution_help_language || 'english') === 'urdu' ? 'urdu' : 'english',
  };
}

// WhatsApp request link: configurable number/message, shop name +
// licence reference pre-written, NO price anywhere.
function whatsappRequestLink(state, { licenceMasked = null } = {}) {
  const number = String(state?.request_whatsapp_number || '').replace(/[^\d]/g, '');
  if (!number) return null;
  const shop = state?.shop_name || 'our shop';
  const fallback = `Assalam o Alaikum, I want the Karobar Distribution add-on for ${shop}`
    + `${licenceMasked ? ` (licence ${licenceMasked})` : ''}. Please share price and payment details.`;
  const text = state?.request_whatsapp_message || fallback;
  return `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
}

// ---- API guard ----
// Distribution-gated path prefixes. Mode-neutral surfaces (books,
// dead-stock, period close, Urdu print, widgets, context, module5
// help/trial/wizard/export) are NOT gated here.
const GATED_PREFIXES = [
  '/distribution/towns', '/distribution/areas', '/distribution/salesmen',
  '/distribution/companies', '/distribution/claims',
  '/distribution/recovery', '/distribution/reports',
  '/distribution/supply', '/distribution/gatepasses',
  '/distribution/backorders', '/distribution/schemes',
  '/distribution/price-list', '/distribution/rest-bonus',
  '/distribution/late-discounts', '/distribution/excel-pack',
  '/distribution/claims-documents', '/distribution/company-ledger',
  '/distribution/med-reps', '/distribution/doctors',
  '/distribution/visits', '/distribution/spo-orders',
  '/distribution/medrep-reports', '/distribution/medrep-migration',
  '/distribution/urdu-reports', '/distribution/excel-formats',
  '/distribution/warranty', '/distribution/cheques',
  '/distribution/samples', '/distribution/shifts',
  '/distribution/invoice-books', '/distribution/opening',
  // Block & Zone Routes (Module 2): same add-on gate as towns —
  // a Retail/non-buyer licence must not create zones/blocks/routes
  // or run the PD2010 route import (full-test A-01, 2027-01-01).
  '/distribution/zones', '/distribution/blocks', '/distribution/routes',
];
// Writes that stay allowed in read-only: collecting money owed and
// exporting own data. Everything else that mutates pauses.
const READ_ONLY_WRITE_ALLOW = [
  /^POST \/distribution\/recovery\/collect$/,
  /^POST \/distribution\/claims\/\d+\/settle$/,
  /^POST \/distribution\/claims\/settlements\/\d+\/apply$/,
  /^POST \/distribution\/excel-pack\/(preview|download|share\/email|share\/whatsapp)$/,
  /^POST \/distribution\/reports\/saved$/,
  /^POST \/distribution\/medrep-migration\/preview$/,
  /^DELETE \/distribution\/reports\/saved\/\d+$/,
];

function guardDecision({ method, path: p, state }) {
  const clean = String(p || '').split('?')[0];
  const gated = GATED_PREFIXES.some((pre) => clean === pre || clean.startsWith(`${pre}/`));
  if (!gated) return { allowed: true };
  if (!state || state.status === 'not_included' || !state.can_view) {
    return {
      allowed: false, status: 403, code: 'distribution_addon_required',
      message: 'Distribution is a paid add-on and is not on your licence yet. '
        + 'Start a 30-day free trial with your own data, or add it from Settings → License.',
    };
  }
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(String(method || 'GET').toUpperCase());
  if (isWrite && !state.can_write) {
    const key = `${String(method).toUpperCase()} ${clean}`;
    if (READ_ONLY_WRITE_ALLOW.some((re) => re.test(key))) return { allowed: true };
    return {
      allowed: false, status: 403, code: 'distribution_read_only',
      message: state.message
        || 'Distribution is read-only. Renew the add-on to start new distribution work. Retail billing and collecting old dues still work.',
    };
  }
  return { allowed: true };
}

// Express middleware: mount inside each distribution router AFTER
// authMiddleware so unauthenticated calls still 401 first.
function distributionAddonGuard(req, res, next) {
  const clean = String(req.path || '').split('?')[0];
  if (!GATED_PREFIXES.some((pre) => clean === pre || clean.startsWith(`${pre}/`))) {
    return next();
  }
  (async () => {
    const state = await addonStateFor(pool);
    const decision = guardDecision({ method: req.method, path: req.path, state });
    if (!decision.allowed) {
      return res.status(decision.status).json({
        message: decision.message, code: decision.code,
        addon_status: state.status,
      });
    }
    req.distributionAddon = state;
    return next();
  })().catch(next);
}

// ---- Setup wizard / go-live (pure shapes) ----

const WIZARD_STEPS = [
  { id: 'business_mode', title: 'Business Mode', title_ur: 'کاروبار کا طریقہ',
    help: 'Choose Distribution, or Retail + Distribution if you also run a counter.',
    help_ur: 'ڈسٹری بیوشن منتخب کریں، یا اگر کاؤنٹر بھی ہے تو ریٹیل + ڈسٹری بیوشن۔' },
  { id: 'towns_salesmen', title: 'Towns & Salesmen', title_ur: 'شہر اور سیلزمین',
    help: 'Add your own towns, areas and salesmen. Nothing is pre-loaded.',
    help_ur: 'اپنے شہر، علاقے اور سیلزمین خود شامل کریں۔ کچھ پہلے سے بھرا ہوا نہیں ہے۔' },
  { id: 'companies', title: 'Companies', title_ur: 'کمپنیاں',
    help: 'Add the companies (principals) you actually buy from, so claims track per company.',
    help_ur: 'وہ کمپنیاں شامل کریں جن سے آپ واقعی خریدتے ہیں، تاکہ کلیم ہر کمپنی کے حساب سے رہے۔' },
  { id: 'customer_types', title: 'Customer Types', title_ur: 'کسٹمر کی اقسام',
    help: 'Check the editable customer type list, then add or import your own customers with licence/NTN.',
    help_ur: 'کسٹمر اقسام کی فہرست دیکھیں، پھر اپنے کسٹمر لائسنس/این ٹی این کے ساتھ شامل یا امپورٹ کریں۔' },
  { id: 'opening_balances', title: 'Opening Balances', title_ur: 'ابتدائی بقایا جات',
    help: 'Enter customer dues, supplier payables and claims waiting from your old software prints. They must match the prints.',
    help_ur: 'پرانے سافٹ ویئر کی پرنٹ سے کسٹمر بقایا، سپلائر ادائیگی اور زیر التواء کلیم درج کریں۔ پرنٹ سے ملنا ضروری ہے۔' },
  { id: 'done', title: 'Done — Go Live', title_ur: 'مکمل — آغاز کریں',
    help: 'Check the go-live list, then make your first real distribution bill.',
    help_ur: 'آغاز کی فہرست دیکھیں، پھر اپنا پہلا اصل ڈسٹری بیوشن بل بنائیں۔' },
];

function parseSetupState(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (_) { obj = null; }
  }
  const ids = new Set(WIZARD_STEPS.map((s) => s.id));
  const cleanList = (v) => [...new Set((Array.isArray(v) ? v : [])
    .map(String).filter((x) => ids.has(x)))];
  const step = ids.has(obj?.step) ? obj.step : 'business_mode';
  return {
    step,
    completed: cleanList(obj?.completed),
    skipped: cleanList(obj?.skipped),
    updated_at: obj?.updated_at || null,
  };
}

const GO_LIVE_ITEMS = [
  { id: 'addon_active', label: 'Distribution add-on active (or trial running)', label_ur: 'ڈسٹری بیوشن ایڈ آن فعال ہے (یا ٹرائل چل رہا ہے)' },
  { id: 'business_mode', label: 'Business Mode chosen', label_ur: 'کاروبار کا طریقہ منتخب ہے' },
  { id: 'masters', label: 'Your towns, salesmen and companies entered', label_ur: 'آپ کے شہر، سیلزمین اور کمپنیاں درج ہیں' },
  { id: 'customers', label: 'Your customers entered with licence / NTN where needed', label_ur: 'آپ کے کسٹمر لائسنس / این ٹی این کے ساتھ درج ہیں' },
  { id: 'products', label: 'Your products and stock entered or imported', label_ur: 'آپ کی مصنوعات اور اسٹاک درج یا امپورٹ ہے' },
  { id: 'opening_balances', label: 'Opening balances matched to old software prints', label_ur: 'ابتدائی بقایا جات پرانے سافٹ ویئر کی پرنٹ سے ملتے ہیں' },
  { id: 'opening_claims', label: 'Opening claims explained by you first (nothing invented)', label_ur: 'ابتدائی کلیم پہلے آپ نے سمجھائے ہیں (کچھ ایجاد نہیں)' },
  { id: 'schemes', label: 'Current schemes declared', label_ur: 'موجودہ اسکیمیں درج ہیں' },
  { id: 'printers', label: 'Printers tested on your real printer', label_ur: 'آپ کے اصل پرنٹر پر ٹیسٹ ہو گیا ہے' },
  { id: 'staff_trained', label: 'Staff trained — first gatepass close supervised on a real route', label_ur: 'عملہ تربیت یافتہ ہے — پہلا گیٹ پاس اصل روٹ پر نگرانی میں بند ہوا' },
  { id: 'phone_upload', label: 'Phone Upload paired (if you use it)', label_ur: 'فون اپلوڈ منسلک ہے (اگر استعمال کرتے ہیں)' },
  { id: 'cutover', label: 'Cutover date fixed and final old-software copy taken', label_ur: 'منتقلی کی تاریخ طے اور پرانے سافٹ ویئر کی آخری کاپی لی گئی' },
];

// ---- Help & Training content (9 topics, EN + Urdu) ----
// Short steps + one common mistake each. Video links are blank
// until Malik records them (to-record list in the design); no fake
// video is linked.
const HELP_TOPICS = [
  { id: 'start', category: 'Setup', minutes: 6, video: null,
    title: 'Start Distribution in 20 Minutes', title_ur: '20 منٹ میں ڈسٹری بیوشن شروع کریں',
    summary: 'Business Mode, towns, salesmen, companies, customer types, opening balances.',
    summary_ur: 'کاروبار کا طریقہ، شہر، سیلزمین، کمپنیاں، کسٹمر اقسام، ابتدائی بقایا جات۔',
    steps: ['Open the Setup Wizard and pick your Business Mode.', 'Add your own towns, salesmen and companies — no sample data is pre-loaded (only the Walk-In counter default exists).', 'Add or import your own customers and products.', 'Enter opening balances from your old prints and match them before go-live.'],
    steps_ur: ['سیٹ اپ وزرڈ کھولیں اور کاروبار کا طریقہ منتخب کریں۔', 'اپنے شہر، سیلزمین اور کمپنیاں خود شامل کریں — دکان خالی شروع ہوتی ہے، کچھ پہلے سے بھرا نہیں۔', 'اپنے کسٹمر اور مصنوعات شامل یا امپورٹ کریں۔', 'پرانی پرنٹ سے ابتدائی بقایا درج کریں اور آغاز سے پہلے ملائیں۔'],
    mistake: 'Skipping opening balances — then every ledger looks wrong from day one.',
    mistake_ur: 'ابتدائی بقایا چھوڑ دینا — پھر ہر لیجر پہلے دن سے غلط لگتا ہے۔',
    keywords: 'setup start wizard towns salesmen companies opening balances سیٹ اپ شروع شہر سیلزمین' },
  { id: 'bill', category: 'Daily work', minutes: 5, video: null,
    title: 'Make a Distribution Bill', title_ur: 'ڈسٹری بیوشن بل بنائیں',
    summary: 'Same product search you know. Town, salesman, licence, scheme bonus on the line.',
    summary_ur: 'وہی پروڈکٹ سرچ جو آپ جانتے ہیں۔ شہر، سیلزمین، لائسنس، اسکیم بونس لائن پر۔',
    steps: ['Pick the customer — town and salesman fill from the customer.', 'Search products exactly like retail; batch is picked from existing batches.', 'Check scheme bonus on the line, then save and print.'],
    steps_ur: ['کسٹمر منتخب کریں — شہر اور سیلزمین کسٹمر سے خود آ جائیں گے۔', 'ریٹیل کی طرح پروڈکٹ تلاش کریں؛ بیچ موجودہ بیچوں سے منتخب ہوتا ہے۔', 'لائن پر اسکیم بونس دیکھیں، پھر محفوظ کر کے پرنٹ کریں۔'],
    mistake: 'Saving with the wrong salesman — recovery then chases the wrong route.',
    mistake_ur: 'غلط سیلزمین کے ساتھ محفوظ کرنا — پھر وصولی غلط روٹ کے پیچھے جاتی ہے۔',
    keywords: 'bill invoice distribution wholesale supply بل انوائس سپلائی' },
  { id: 'claims', category: 'Claims', minutes: 7, video: null,
    title: 'Company Claims — Expiry to Settlement', title_ur: 'کمپنی کلیم — ایکسپائری سے تصفیے تک',
    summary: 'Draft → Sent → Approved → Settled. Money moves only at settlement.',
    summary_ur: 'ڈرافٹ ← بھیجا گیا ← منظور ← تصفیہ۔ پیسہ صرف تصفیے پر حرکت کرتا ہے۔',
    steps: ['Create the claim from near-expiry or damaged stock of that company.', 'Send it to the company and record approval (full or part).', 'Settle only when money or credit note actually arrives — part-settle is allowed.'],
    steps_ur: ['اس کمپنی کے قریب ایکسپائری یا خراب اسٹاک سے کلیم بنائیں۔', 'کمپنی کو بھیجیں اور منظوری درج کریں (مکمل یا جزوی)۔', 'تصفیہ صرف تب کریں جب پیسہ یا کریڈٹ نوٹ واقعی آ جائے — جزوی تصفیہ ممکن ہے۔'],
    mistake: 'Settling before the company pays — the claim looks closed but money never came.',
    mistake_ur: 'کمپنی کی ادائیگی سے پہلے تصفیہ کرنا — کلیم بند لگتا ہے مگر پیسہ کبھی نہیں آیا۔',
    keywords: 'claim claims expiry damage settlement company کلیم ایکسپائری کمپنی تصفیہ' },
  { id: 'recovery', category: 'Recovery', minutes: 5, video: null,
    title: 'Town-Wise Recovery Sheet', title_ur: 'شہر وار وصولی شیٹ',
    summary: 'Print for the supply man, collect oldest-bill-first, short stays visible.',
    summary_ur: 'سپلائی مین کے لیے پرنٹ کریں، سب سے پرانا بل پہلے وصول کریں، کمی نظر آتی رہے۔',
    steps: ['Pick town and salesman, print the recovery sheet.', 'Collect against the oldest bill first unless the customer says otherwise.', 'Short collection stays in the ledger — never hide it.'],
    steps_ur: ['شہر اور سیلزمین منتخب کر کے وصولی شیٹ پرنٹ کریں۔', 'سب سے پرانے بل کے خلاف وصولی کریں جب تک کسٹمر کچھ اور نہ کہے۔', 'کم وصولی لیجر میں رہتی ہے — اسے کبھی نہ چھپائیں۔'],
    mistake: 'Collecting cash without entering it the same day.',
    mistake_ur: 'نقد وصول کر کے اسی دن درج نہ کرنا۔',
    keywords: 'recovery udhar collection wasooli sheet وصولی ادھار شیٹ' },
  { id: 'gatepass', category: 'Gatepass', minutes: 8, video: null,
    title: 'Gatepass & Supply', title_ur: 'گیٹ پاس اور سپلائی',
    summary: 'Pack cartons, builty, out for delivery, partial delivery, damaged goods.',
    summary_ur: 'کارٹن پیک، بلٹی، ڈیلیوری کے لیے روانگی، جزوی ڈیلیوری، خراب مال۔',
    steps: ['Make the gatepass from waiting distribution bills.', 'Pack cartons, add builty/freight, mark out for delivery.', 'Close on return: delivered, partial, or damaged — stock adjusts only where it should.'],
    steps_ur: ['منتظر ڈسٹری بیوشن بلوں سے گیٹ پاس بنائیں۔', 'کارٹن پیک کریں، بلٹی/کرایہ شامل کریں، روانگی نشان زد کریں۔', 'واپسی پر بند کریں: پہنچ گیا، جزوی، یا خراب — اسٹاک صرف وہیں بدلے گا جہاں چاہیے۔'],
    mistake: 'Closing a gatepass before the supply man returns with cash and undelivered goods.',
    mistake_ur: 'سپلائی مین کی نقدی اور واپس مال سمیت واپسی سے پہلے گیٹ پاس بند کرنا۔',
    keywords: 'gatepass supply challan builty delivery carton گیٹ پاس سپلائی بلٹی ڈیلیوری' },
  { id: 'schemes', category: 'Schemes', minutes: 6, video: null,
    title: 'Schemes, Rates & Rest-Bonus', title_ur: 'اسکیمیں، ریٹ اور ریسٹ بونس',
    summary: 'Buy 10 Get 2 worked example. Rate order: customer → type → company → default.',
    summary_ur: '10 خریدیں 2 مفت کی مثال۔ ریٹ ترتیب: کسٹمر ← قسم ← کمپنی ← عمومی۔',
    steps: ['Declare the scheme with company, dates and bonus rule.', 'Bonus appears on the bill line automatically when it applies.', 'Rest-bonus left over settles at scheme end — check the report before settling.'],
    steps_ur: ['کمپنی، تاریخوں اور بونس اصول کے ساتھ اسکیم درج کریں۔', 'جب اسکیم لگے تو بونس بل کی لائن پر خود آ جاتا ہے۔', 'بچا ہوا ریسٹ بونس اسکیم کے اختتام پر تصفیہ ہوتا ہے — پہلے رپورٹ دیکھیں۔'],
    mistake: 'Declaring a scheme with wrong dates — old bills never change, only new ones.',
    mistake_ur: 'غلط تاریخوں کے ساتھ اسکیم درج کرنا — پرانے بل کبھی نہیں بدلتے، صرف نئے۔',
    keywords: 'scheme bonus rate price list rest bonus discount اسکیم بونس ریٹ رعایت' },
  { id: 'reports', category: 'Reports', minutes: 5, video: null,
    title: 'Reports by Town, Salesman, Company', title_ur: 'شہر، سیلزمین، کمپنی کے حساب سے رپورٹ',
    summary: 'Group-by reports, compare last month, Excel/PDF/print. Totals match your other reports.',
    summary_ur: 'گروپ رپورٹ، پچھلے مہینے سے موازنہ، ایکسل/پی ڈی ایف/پرنٹ۔ کل آپ کی دوسری رپورٹوں سے ملتا ہے۔',
    steps: ['Pick the grouping: town, salesman, company or customer type.', 'Pick dates and compare period if needed.', 'Export Excel or print — totals are the same money as your ledgers.'],
    steps_ur: ['گروپ منتخب کریں: شہر، سیلزمین، کمپنی یا کسٹمر قسم۔', 'تاریخیں اور ضرورت ہو تو موازنے کا دورانیہ منتخب کریں۔', 'ایکسل برآمد یا پرنٹ کریں — کل وہی پیسہ ہے جو آپ کے لیجر میں ہے۔'],
    mistake: 'Comparing different date ranges and thinking sales fell.',
    mistake_ur: 'مختلف تاریخوں کا موازنہ کر کے سمجھنا کہ فروخت گر گئی۔',
    keywords: 'report group town salesman company excel profit رپورٹ شہر سیلزمین کمپنی' },
  { id: 'urdu-excel', category: 'Printing', minutes: 5, video: null,
    title: 'Urdu Bill & Principal Excel Pack', title_ur: 'اردو بل اور پرنسپل ایکسل پیک',
    summary: 'Urdu A4/thermal printing. Monthly company pack: sales, stock, expiry, claims, scheme.',
    summary_ur: 'اردو A4/تھرمل پرنٹنگ۔ ماہانہ کمپنی پیک: فروخت، اسٹاک، ایکسپائری، کلیم، اسکیم۔',
    steps: ['Choose English, اردو or Both in the print popup.', 'For the Excel pack, pick company and month, preview, then download or send manually.', 'Nothing auto-sends — you always press send yourself.'],
    steps_ur: ['پرنٹ پاپ اپ میں English، اردو یا دونوں منتخب کریں۔', 'ایکسل پیک کے لیے کمپنی اور مہینہ منتخب کریں، جھلک دیکھیں، پھر ڈاؤن لوڈ یا خود بھیجیں۔', 'کچھ خودکار نہیں بھیجا جاتا — بھیجنے کا بٹن ہمیشہ آپ دباتے ہیں۔'],
    mistake: 'Sending the pack without previewing the month.',
    mistake_ur: 'مہینے کی جھلک دیکھے بغیر پیک بھیج دینا۔',
    keywords: 'urdu print excel pack principal monthly اردو پرنٹ ایکسل کمپنی' },
  { id: 'licence', category: 'Licence', minutes: 4, video: null,
    title: 'Licence, Trial & Renewal', title_ur: 'لائسنس، ٹرائل اور تجدید',
    summary: 'Add-on status, enter a new key, expiry warnings, what pauses and what never stops.',
    summary_ur: 'ایڈ آن کی حالت، نئی کلید درج کرنا، ختم ہونے کی تنبیہ، کیا رکتا ہے اور کیا کبھی نہیں رکتا۔',
    steps: ['Settings → License shows the add-on in one line.', 'Trial is 30 days with your own data and no sample data (only the Walk-In counter default); buying keeps the same data.', 'After expiry plus 7 grace days, distribution is read-only — retail and collecting old dues never stop, data is never deleted.'],
    steps_ur: ['Settings → License ایڈ آن ایک سطر میں دکھاتا ہے۔', 'ٹرائل 30 دن آپ کے اپنے ڈیٹا کے ساتھ خالی دکان میں ہے؛ خریدنے پر وہی ڈیٹا رہتا ہے۔', 'ختم ہونے اور 7 دن مہلت کے بعد ڈسٹری بیوشن صرف دیکھنے کے لیے ہے — ریٹیل اور پرانے بقایا کی وصولی کبھی نہیں رکتی، ڈیٹا کبھی حذف نہیں ہوتا۔'],
    mistake: 'Waiting until read-only to renew during a busy supply week.',
    mistake_ur: 'مصروف سپلائی ہفتے میں صرف دیکھنے کی حالت تک تجدید کا انتظار کرنا۔',
    keywords: 'licence license trial renewal expiry addon key لائسنس ٹرائل تجدید کلید' },
];

function searchHelp(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return HELP_TOPICS;
  return HELP_TOPICS.filter((t) => [t.title, t.title_ur, t.summary, t.summary_ur,
    t.category, t.keywords].join(' ').toLowerCase().includes(q));
}

module.exports = {
  TRIAL_DAYS, GRACE_DAYS, DEFAULT_BOOKERS_INCLUDED,
  MODULE5_SETTINGS_COLUMNS, MODULE5_SETTINGS_FIELDS,
  ensureModule5Schema, warningLevel, addonState, addonStateFor,
  whatsappRequestLink, guardDecision, distributionAddonGuard,
  GATED_PREFIXES, WIZARD_STEPS, parseSetupState, GO_LIVE_ITEMS,
  HELP_TOPICS, searchHelp, parsePayload, payloadHasDistribution,
};
