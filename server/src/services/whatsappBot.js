'use strict';
// WhatsApp AI intelligent auto-reply bot — Phase 1 (Malik, 2026-12-25;
// this project explicitly reverses the earlier no-auto-replies rule
// for this bot only).
//
// Shape: deterministic intent + fact tools FIRST. Karobar DB/settings
// supply every fact (hours/address, app link/offer, product
// availability/price, order status, delivery). The optional local
// Qwen model may only reword a fact-locked template, and a validator
// rejects any changed number/name/link back to the template. Default
// is draft-approve: nothing is sent until staff approve. Auto-send
// needs mode=auto AND the per-intent toggle AND a proven-safe intent
// with complete facts. Medical/dosage, prescription/narcotic,
// complaint/refund/angry, unknown and ambiguous messages always go
// to a human. Business WhatsApp only; Baileys is unofficial and
// auto-replies raise ban risk on the shop number (warned in UI).
const crypto = require('crypto');
const { pool } = require('../db');
const botModel = require('./whatsappBotModel');
const productMatch = require('./whatsappProductMatch');
const botProduct = require('./whatsappBotProduct');
const botCards = require('./whatsappBotCards');
const botCardImage = require('./whatsappBotCardImage');
const botRx = require('./whatsappBotPrescription');
const botVoice = require('./whatsappBotVoice');
const { signedStorageUrl } = require('./signedUrls');
const { getSellableStock } = require('./whatsappStock');
const { getRetailPrice } = require('./whatsappRetailPricing');
const { detectMedicalQuestion } = require('./whatsappRomanUrdu');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const SAFE_AUTO_INTENTS = ['shop_info', 'app_offer', 'product', 'order_status', 'delivery'];
const HANDOFF_INTENTS = ['medical', 'prescription', 'complaint', 'unknown'];

const BOT_SETTING_COLUMNS = [
  ['wa_bot_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_kill_switch', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_mode', "VARCHAR(16) NOT NULL DEFAULT 'draft'"],
  ['wa_bot_model_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_auto_shop_info', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_auto_app_offer', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_auto_product', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_auto_order_status', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_auto_delivery', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_prescription_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_auto_prescription', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_voice_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_auto_voice', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['wa_bot_disclosure_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['wa_bot_disclosure_text', 'TEXT NULL'],
  ['wa_bot_handoff_behavior', "VARCHAR(24) NOT NULL DEFAULT 'draft_notice'"],
  ['wa_bot_rate_per_contact_hour', 'INT NOT NULL DEFAULT 10'],
  ['wa_bot_rate_global_hour', 'INT NOT NULL DEFAULT 60'],
  ['wa_bot_shop_hours', 'TEXT NULL'],
  ['wa_bot_app_download_url', 'VARCHAR(1024) NULL'],
  ['wa_bot_app_offer_text', 'TEXT NULL'],
  ['wa_bot_delivery_info', 'TEXT NULL'],
];

const BOT_DEFAULTS = {
  wa_bot_enabled: 0, wa_bot_kill_switch: 0, wa_bot_mode: 'draft',
  wa_bot_model_enabled: 0,
  wa_bot_auto_shop_info: 0, wa_bot_auto_app_offer: 0, wa_bot_auto_product: 0,
  wa_bot_auto_order_status: 0, wa_bot_auto_delivery: 0,
  wa_bot_prescription_enabled: 0, wa_bot_auto_prescription: 0,
  wa_bot_voice_enabled: 0, wa_bot_auto_voice: 0,
  wa_bot_disclosure_enabled: 1, wa_bot_disclosure_text: null,
  wa_bot_handoff_behavior: 'draft_notice',
  wa_bot_rate_per_contact_hour: 10, wa_bot_rate_global_hour: 60,
  wa_bot_shop_hours: null, wa_bot_app_download_url: null,
  wa_bot_app_offer_text: null, wa_bot_delivery_info: null,
};

function bool(v) { return v === true || Number(v) === 1 || v === '1'; }

function normalizeSettings(row) {
  const s = { ...(row || {}) };
  for (const [k, v] of Object.entries(BOT_DEFAULTS)) {
    if (s[k] === undefined || s[k] === null) s[k] = v;
  }
  for (const k of Object.keys(BOT_DEFAULTS)) {
    if (k.endsWith('_enabled') || k.includes('_auto_') || k === 'wa_bot_kill_switch') {
      s[k] = bool(s[k]) ? 1 : 0;
    }
  }
  s.wa_bot_mode = s.wa_bot_mode === 'auto' ? 'auto' : 'draft';
  s.wa_bot_handoff_behavior = s.wa_bot_handoff_behavior === 'silent'
    ? 'silent' : 'draft_notice';
  s.wa_bot_rate_per_contact_hour = Math.max(1, Math.min(100,
    Number(s.wa_bot_rate_per_contact_hour) || 10));
  s.wa_bot_rate_global_hour = Math.max(1, Math.min(1000,
    Number(s.wa_bot_rate_global_hour) || 60));
  return s;
}

let schemaReady = null;
function ensureBotSchema() {
  if (schemaReady) return schemaReady;
  schemaReady = (async () => {
    // Settings columns (runtime backstop for unmigrated DBs; the
    // migration is primary). SHOW COLUMNS works on both drivers via
    // the SQLite shim, same as routes/settings.js.
    try {
      const [cols] = await pool.query('SHOW COLUMNS FROM settings');
      const existing = new Set(cols.map((c) => c.Field));
      for (const [col, def] of BOT_SETTING_COLUMNS) {
        if (!existing.has(col)) {
          const d = isSqlite ? def.replace('TINYINT(1)', 'INTEGER') : def;
          await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${d}`)
            .catch(() => {});
        }
      }
    } catch (_) { /* settings table missing: defaults keep bot OFF */ }
    const idCol = isSqlite
      ? 'id INTEGER PRIMARY KEY AUTOINCREMENT'
      : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
    const engine = isSqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4';
    await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_bot_drafts (
      ${idCol},
      shop_id INT NOT NULL DEFAULT 1,
      provider_message_id VARCHAR(160) NOT NULL,
      phone VARCHAR(32) NOT NULL,
      incoming_message_id BIGINT NULL,
      incoming_text TEXT NULL,
      intent VARCHAR(32) NOT NULL DEFAULT 'unknown',
      language VARCHAR(16) NOT NULL DEFAULT 'en',
      confidence DECIMAL(4,2) NOT NULL DEFAULT 0,
      reason VARCHAR(255) NULL,
      facts_json TEXT NULL,
      draft_text TEXT NULL,
      final_text TEXT NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'pending',
      source VARCHAR(24) NOT NULL DEFAULT 'template',
      model_name VARCHAR(80) NULL,
      simulated TINYINT(1) NOT NULL DEFAULT 0,
      decided_by BIGINT NULL,
      decided_at DATETIME NULL,
      sent_message_id BIGINT NULL,
      error TEXT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE ${isSqlite ? '' : 'KEY whatsapp_bot_drafts_provider_unique'} (provider_message_id)
    )${engine}`);
    await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_bot_audit (
      ${idCol},
      draft_id BIGINT NULL,
      phone VARCHAR(32) NULL,
      provider_message_id VARCHAR(160) NULL,
      event VARCHAR(40) NOT NULL,
      intent VARCHAR(32) NULL,
      language VARCHAR(16) NULL,
      facts_json TEXT NULL,
      detail_json TEXT NULL,
      actor_user_id BIGINT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )${engine}`);
    await pool.query(`CREATE TABLE IF NOT EXISTS whatsapp_bot_conversations (
      phone VARCHAR(32) NOT NULL PRIMARY KEY,
      human_takeover TINYINT(1) NOT NULL DEFAULT 0,
      takeover_by BIGINT NULL,
      takeover_at DATETIME NULL,
      resumed_by BIGINT NULL,
      resumed_at DATETIME NULL,
      context_json TEXT NULL,
      context_updated_at DATETIME NULL,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    )${engine}`);
    // Conversation context columns (product inquiry follow-ups,
    // numbered clarification, order-request collection).
    try {
      const [ccols] = await pool.query('SHOW COLUMNS FROM whatsapp_bot_conversations');
      const cexisting = new Set(ccols.map((c) => c.Field));
      if (!cexisting.has('context_json')) {
        await pool.query('ALTER TABLE whatsapp_bot_conversations ADD COLUMN context_json TEXT NULL').catch(() => {});
      }
      if (!cexisting.has('context_updated_at')) {
        await pool.query('ALTER TABLE whatsapp_bot_conversations ADD COLUMN context_updated_at DATETIME NULL').catch(() => {});
      }
    } catch (_) {}
    if (isSqlite) {
      await pool.query('CREATE INDEX IF NOT EXISTS whatsapp_bot_drafts_phone_idx ON whatsapp_bot_drafts (phone, created_at)');
      await pool.query('CREATE INDEX IF NOT EXISTS whatsapp_bot_drafts_status_idx ON whatsapp_bot_drafts (status, created_at)');
      await pool.query('CREATE INDEX IF NOT EXISTS whatsapp_bot_audit_draft_idx ON whatsapp_bot_audit (draft_id, created_at)');
    }
  })();
  return schemaReady;
}

async function loadSettings() {
  await ensureBotSchema();
  try {
    const [[row]] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    return normalizeSettings(row || {});
  } catch (_) {
    return normalizeSettings({});
  }
}

async function audit({ draftId = null, phone = null, providerMessageId = null,
  event, intent = null, language = null, facts = null, detail = null,
  actorUserId = null }) {
  try {
    await ensureBotSchema();
    await pool.query(
      'INSERT INTO whatsapp_bot_audit (draft_id, phone, provider_message_id, event, intent, language, facts_json, detail_json, actor_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [draftId, phone, providerMessageId, event, intent, language,
        facts ? JSON.stringify(facts) : null,
        detail ? JSON.stringify(detail) : null, actorUserId]);
  } catch (_) { /* audit must never break the inbox */ }
}

// ---- Language -------------------------------------------------------------
const ROMAN_MARKERS = /\b(kya|hai|hain|chahiye|mil|jayega|jayegi|jayenge|kab|kahan|mera|meri|aap|shukriya|assalam|walaikum|salam|rate|price\s+kya|kitna|kitne|kitni|bata|batain|batao|kar|karo|ho|hoga|nahi|nahin|bhai|ghar|dukan|shop\s+band|khulti|khulta|band|waqt|pata|address\s+kya|order\s+kahan|pohncha|pohnchega|wapas|shikayat|parchi|dawai|goli|khani|leni|dena|dein|please\s+bata)\b/i;
function detectLanguage(text) {
  const t = String(text || '');
  if (/[\u0600-\u06FF]/.test(t)) return 'ur';
  if (ROMAN_MARKERS.test(t)) return 'roman_ur';
  return 'en';
}

// ---- Intent classification (deterministic, unsafe first) ------------------
const RX_PATTERNS = [
  /prescription/i, /doctor('s)?\s+(slip|note|parchi)/i, /bina\s+parchi/i,
  /parchi\s+(ke\s+)?baghair/i, /narcotic/i, /controlled\s+(drug|medicine)/i,
  /نسخہ/, /نشہ/, /منشیات/,
];
const MEDICAL_PATTERNS = [
  /\b(dosage|dose|side\s*effects?|diagnos\w*|symptoms?|how\s+(to\s+use|many|much|often)|can\s+i\s+take|should\s+i\s+take|is\s+it\s+safe|pregnan\w*|breastfeed\w*|allergy|allergic)\b/i,
  /\b(kitni|kitne)\s+(goli|goliyan|tablet|dawai)/i,
  /\b(goli|dawai)\s+(khani|leni|khaon|lon|kab\s+khani)/i,
  /\b(dard|bukhar|khansi|nazla|zukaam|ulti|dast)\s+(hai|ho|mein)/i,
  /خوراک/, /درد/, /بخار/, /استعمال\s*کیسے/, /کتنی\s*گولی/,
];
const COMPLAINT_PATTERNS = [
  /\b(refund|complaint|complain|angry|fraud|cheat\w*|scam|worst|bakwas|dhoka|shikayat|gussa|naraz)\b/i,
  /pais[ae]y?\s+wapas/i, /money\s+back/i, /wrong\s+(medicine|item|order)/i,
  /expired\s+(medicine|dawai)/i, /شکایت/, /واپس\s*کرو/, /غصہ/, /دھوکا/,
];
const ORDER_PATTERNS = [
  /\border\b/i, /mera\s+order/i, /parcel/i, /delivery\s+status/i,
  /آرڈر/, /پارسل/, /\b[A-Z]{2,4}-\d{4}-\d{3,}\b/,
];
const APP_PATTERNS = [
  /\bapp\b/i, /download/i, /offer/i, /discount/i, /ایپ/, /ڈاؤن\s*لوڈ/, /آفر/,
  /app\s+(link|download|order)/i, /online\s+order/i,
];
const DELIVERY_PATTERNS = [
  /deliver(y|ed)?\b/i, /home\s+delivery/i, /ghar\s+(par|pe|tak)/i,
  /pohncha/i, /ڈیلیوری/, /گھر\s*پہنچا/,
];
const SHOP_PATTERNS = [
  /\b(timing|timings|hours|open|close|closed|address|location|where\s+is|shop\s+time)\b/i,
  /kab\s+(khulti|khulta|band)/i, /dukan\s+(kahan|kab)/i, /pata\s+kya/i,
  /اوقات/, /پتہ/, /کھلتی/, /بند\s*ہوتی/, /کہاں\s*ہے/,
];
const PRODUCT_PATTERNS = [
  /\b(price|rate|available|availability|in\s+stock|do\s+you\s+have|have\s+you\s+got)\b/i,
  /mil\s+(jayega|jayegi|jayenge|sakta)/i, /hai\s+kya/i, /kitne\s+ka/i,
  /قیمت/, /دستیاب/, /مل\s*جائے/, /ہے\s*کیا/,
  // Punjabi (Roman + Shahmukhi): kinne di hai, mil jayegi, chahidi
  // hai, hai ga, rate ki hai, dawai labh jayegi.
  /\b(kinne|kine)\s+(di|da|de)\b/i, /\b(chahidi|chahida|labh|mil\s+jayegi|hai\s+ga|rate\s+ki|dawai\s+chahidi)\b/i,
  /کنے/, /چاہیدی/, /لبھ/, /مل جائے گی/,
];
const GREETING_ONLY = /^\s*(assalam[-\s]?o[-\s]?alaikum|salam|hello|hi|hey|السلام\s*علیکم|سلام)[\s!.]*$/i;

function classifyIntent(text) {
  const t = String(text || '').trim();
  if (!t) return { intent: 'unknown', confidence: 0.2, reason: 'empty_message' };
  if (RX_PATTERNS.some((re) => re.test(t))) {
    return { intent: 'prescription', confidence: 0.92, reason: 'prescription_or_narcotic' };
  }
  if (MEDICAL_PATTERNS.some((re) => re.test(t)) || detectMedicalQuestion(t)) {
    return { intent: 'medical', confidence: 0.9, reason: 'medical_question' };
  }
  if (COMPLAINT_PATTERNS.some((re) => re.test(t))) {
    return { intent: 'complaint', confidence: 0.9, reason: 'complaint_or_refund' };
  }
  if (GREETING_ONLY.test(t)) {
    return { intent: 'greeting', confidence: 0.9, reason: 'greeting_only' };
  }
  if (botProduct.isDemandRequest(t)) {
    return { intent: 'product_demand', confidence: 0.88, reason: 'demand_request' };
  }
  // App/download asks are not product orders ("app download link
  // bhej dein" must not become an order for "download link"), and
  // delivery-info asks are not app offers ("do you offer home
  // delivery?"). Explicit app/download words win over order words;
  // delivery words win over a bare "offer".
  if (/\b(download|app\s+(link|download)|link\s+bhej)\b/i.test(t)
    || /ڈاؤن\s*لوڈ|ایپ.*لنک/.test(t)
    || (/\bapp\b/i.test(t) && /\b(offer|discount)\b/i.test(t)
      && !PRODUCT_PATTERNS.some((re) => re.test(t)))) {
    return { intent: 'app_offer', confidence: 0.86, reason: 'app_or_download_words' };
  }
  if ((/home\s+delivery|delivery\s+(charge|charges|fee|available|ho\s+jayegi|hoti|kab|kitne)|do\s+you\s+deliver|ghar\s+(par|pe)\s+delivery/i.test(t)
      || /ڈیلیوری/.test(t))
    && !/\b(app|download)\b/i.test(t)) {
    return { intent: 'delivery', confidence: 0.86, reason: 'delivery_words' };
  }
  if (botProduct.isOrderRequest(t)
    && !/\b(status|kahan|kab pohnch|track)\b/i.test(t)) {
    return { intent: 'product_order', confidence: 0.88, reason: 'order_request' };
  }
  if (ORDER_PATTERNS.some((re) => re.test(t))) {
    return { intent: 'order_status', confidence: 0.88, reason: 'order_words' };
  }
  if (PRODUCT_PATTERNS.some((re) => re.test(t))
    && !/\b(app|download|delivery|deliver)\b/i.test(t)
    && !/ڈیلیوری|ایپ|ڈاؤن/.test(t)) {
    return { intent: 'product', confidence: 0.85, reason: 'product_words' };
  }
  if (APP_PATTERNS.some((re) => re.test(t))) {
    return { intent: 'app_offer', confidence: 0.86, reason: 'app_or_offer_words' };
  }
  if (DELIVERY_PATTERNS.some((re) => re.test(t))) {
    return { intent: 'delivery', confidence: 0.86, reason: 'delivery_words' };
  }
  if (SHOP_PATTERNS.some((re) => re.test(t))) {
    return { intent: 'shop_info', confidence: 0.88, reason: 'shop_info_words' };
  }
  if (PRODUCT_PATTERNS.some((re) => re.test(t))) {
    return { intent: 'product', confidence: 0.85, reason: 'product_words' };
  }
  return { intent: 'unknown', confidence: 0.35, reason: 'no_intent_matched' };
}

// ---- Templates (EN / Urdu script / Roman Urdu) ----------------------------
const T = {
  en: {
    greeting: (f) => `Assalam-o-Alaikum, welcome to ${f.store_name || 'our pharmacy'}. How can we help you?`,
    shop_info: (f) => [f.hours ? `Our shop hours are ${f.hours}.` : null,
      f.address ? `Our address is ${f.address}.` : null].filter(Boolean).join(' '),
    app_offer: (f) => [f.offer_text || null,
      f.app_url ? `Download our app here: ${f.app_url}` : null].filter(Boolean).join(' '),
    delivery: (f) => f.delivery_info,
    product_available: (f) => `${f.product_name} is Available. Price: ${f.price_text}.`,
    product_unavailable: (f) => `${f.product_name} is Not Available right now. Price: ${f.price_text}.`,
    product_clarify: (f) => `We found more than one match: ${f.candidates.join(', ')}. Please tell us the exact name and strength.`,
    order_status: (f) => `Your order ${f.reference} status is: ${f.status_label}.`,
    order_clarify: () => 'Please share your order number so we can check the exact order.',
    handoff: () => 'Thank you for your message. A member of our team will help you personally shortly.',
    disclosure: 'This reply was prepared by our automated assistant.',
  },
  ur: {
    greeting: (f) => `السلام علیکم، ${f.store_name || 'ہماری فارمیسی'} میں خوش آمدید۔ ہم آپ کی کیا مدد کر سکتے ہیں؟`,
    shop_info: (f) => [f.hours ? `ہماری دکان کے اوقات ${f.hours} ہیں۔` : null,
      f.address ? `ہمارا پتہ ${f.address} ہے۔` : null].filter(Boolean).join(' '),
    app_offer: (f) => [f.offer_text || null,
      f.app_url ? `ہماری ایپ یہاں سے ڈاؤن لوڈ کریں: ${f.app_url}` : null].filter(Boolean).join(' '),
    delivery: (f) => f.delivery_info,
    product_available: (f) => `${f.product_name} دستیاب ہے (Available)۔ قیمت: ${f.price_text}۔`,
    product_unavailable: (f) => `${f.product_name} اس وقت دستیاب نہیں ہے (Not Available)۔ قیمت: ${f.price_text}۔`,
    product_clarify: (f) => `ایک سے زیادہ دوائیں ملتی ہیں: ${f.candidates.join('، ')}۔ براہ کرم صحیح نام اور طاقت بتائیں۔`,
    order_status: (f) => `آپ کے آرڈر ${f.reference} کی صورتحال یہ ہے: ${f.status_label}۔`,
    order_clarify: () => 'براہ کرم اپنا آرڈر نمبر بتائیں تاکہ ہم صحیح آرڈر دیکھ سکیں۔',
    handoff: () => 'آپ کے پیغام کا شکریہ۔ ہماری ٹیم کا ایک فرد جلد ذاتی طور پر آپ کی مدد کرے گا۔',
    disclosure: 'یہ جواب ہمارے خودکار معاون نے تیار کیا ہے۔',
  },
  roman_ur: {
    greeting: (f) => `Assalam-o-Alaikum, ${f.store_name || 'hamari pharmacy'} mein khush amdeed. Hum aap ki kya madad kar sakte hain?`,
    shop_info: (f) => [f.hours ? `Hamari dukan ke auqaat ${f.hours} hain.` : null,
      f.address ? `Hamara pata ${f.address} hai.` : null].filter(Boolean).join(' '),
    app_offer: (f) => [f.offer_text || null,
      f.app_url ? `Hamari app yahan se download karein: ${f.app_url}` : null].filter(Boolean).join(' '),
    delivery: (f) => f.delivery_info,
    product_available: (f) => `${f.product_name} Available hai. Price: ${f.price_text}.`,
    product_unavailable: (f) => `${f.product_name} is waqt Not Available hai. Price: ${f.price_text}.`,
    product_clarify: (f) => `Aik se zyada matches mile hain: ${f.candidates.join(', ')}. Barah-e-karam sahi naam aur strength bata dein.`,
    order_status: (f) => `Aap ke order ${f.reference} ka status hai: ${f.status_label}.`,
    order_clarify: () => 'Barah-e-karam apna order number bata dein taake hum sahi order check kar saken.',
    handoff: () => 'Aap ke message ka shukriya. Hamari team ka aik fard jald zaati tor par aap ki madad karega.',
    disclosure: 'Yeh jawab hamare automated assistant ne tayyar kiya hai.',
  },
};

const ORDER_STATUS_LABELS = {
  received: { en: 'Received', ur: 'موصول ہو گیا', roman_ur: 'Received (mil gaya hai)' },
  under_review: { en: 'Under review', ur: 'جائزے میں ہے', roman_ur: 'Under review (check ho raha hai)' },
  accepted: { en: 'Accepted', ur: 'قبول کر لیا گیا', roman_ur: 'Accepted (qabool kar liya gaya)' },
  packing: { en: 'Being packed', ur: 'پیک ہو رہا ہے', roman_ur: 'Packing ho rahi hai' },
  invoiced: { en: 'Invoiced', ur: 'بل بن گیا ہے', roman_ur: 'Bill ban gaya hai' },
  dispatched: { en: 'Dispatched', ur: 'روانہ کر دیا گیا', roman_ur: 'Dispatched (rawana kar diya gaya)' },
  delivered: { en: 'Delivered', ur: 'پہنچا دیا گیا', roman_ur: 'Delivered (pohncha diya gaya)' },
  rejected: { en: 'Rejected', ur: 'مسترد کر دیا گیا', roman_ur: 'Rejected' },
  cancelled: { en: 'Cancelled', ur: 'منسوخ کر دیا گیا', roman_ur: 'Cancelled' },
};

function money(settings, value) {
  const dec = Math.max(0, Math.min(6, Number(settings.currency_decimal_places ?? 2)));
  const sym = String(settings.currency_symbol || 'Rs.').trim();
  const num = Number(value).toFixed(dec);
  return settings.currency_position === 'after' ? `${num} ${sym}` : `${sym} ${num}`;
}

function phoneKey(p) {
  const d = String(p || '').replace(/\D/g, '');
  return d.length > 10 ? d.slice(-10) : d;
}

// City customer-app facts (table exists only on the city branch /
// migrated DBs). Every read is try/catch: absent table = no fact,
// never an invented one.
async function cityAppFacts() {
  try {
    const [[row]] = await pool.query(
      'SELECT * FROM customer_app_settings WHERE id = 1 LIMIT 1');
    if (!row) return {};
    let merch = {};
    try { merch = JSON.parse(row.merchandising_json || '{}') || {}; } catch (_) {}
    const banner = (Array.isArray(merch.banners) ? merch.banners : [])
      .find((b) => b && b.active !== false && Number(b.percent_off) > 0);
    return {
      shop_open_time: row.shop_open_time || null,
      shop_close_time: row.shop_close_time || null,
      accept_orders_24_7: bool(row.accept_orders_24_7),
      delivery_enabled: bool(row.delivery_enabled),
      delivery_fee: row.delivery_fee === null ? null : Number(row.delivery_fee),
      free_delivery_above: row.free_delivery_above === null
        ? null : Number(row.free_delivery_above),
      min_order: row.min_order === null ? null : Number(row.min_order),
      delivery_areas_note: row.delivery_areas_note || null,
      display_address: row.display_address || null,
      offer_percent: banner ? Number(banner.percent_off) : null,
      offer_title: banner ? String(banner.title || '').trim() || null : null,
    };
  } catch (_) {
    return {};
  }
}

async function gatherFacts(intent, text, phone, settings, businessProfile) {
  const facts = { protected_names: [] };
  const storeName = String(settings.store_name || '').trim() || null;
  if (storeName) { facts.store_name = storeName; facts.protected_names.push(storeName); }

  if (intent === 'shop_info' || intent === 'greeting') {
    const city = await cityAppFacts();
    let hours = String(settings.wa_bot_shop_hours || '').trim() || null;
    if (!hours && city.shop_open_time && city.shop_close_time) {
      hours = `${city.shop_open_time} to ${city.shop_close_time}`;
    }
    if (!hours && businessProfile?.hours?.config?.length) {
      const open = businessProfile.hours.config
        .filter((c) => c.mode === 'open_24h' || (c.open_time != null && c.close_time != null));
      if (open.length && open.every((c) => c.mode === 'open_24h')) hours = 'Open 24 hours';
      else if (open.length) {
        const fmt = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        const first = open[0];
        if (open.every((c) => c.open_time === first.open_time
          && c.close_time === first.close_time)) {
          hours = `${fmt(first.open_time)} to ${fmt(first.close_time)}`;
        }
      }
    }
    const address = String(settings.address || '').trim()
      || city.display_address
      || String(businessProfile?.address || '').trim() || null;
    if (hours) facts.hours = hours;
    if (address) { facts.address = address; facts.protected_names.push(address); }
    const wantsHours = /timing|hours|open|close|kab|اوقات|کھلتی|بند/i.test(text);
    const wantsAddress = /address|location|where|kahan|pata|پتہ|کہاں/i.test(text);
    facts.complete = Boolean(
      (!wantsHours || hours) && (!wantsAddress || address) && (hours || address));
    return facts;
  }

  if (intent === 'app_offer') {
    const city = await cityAppFacts();
    const url = String(settings.wa_bot_app_download_url || '').trim() || null;
    let offer = String(settings.wa_bot_app_offer_text || '').trim() || null;
    if (!offer && city.offer_percent) {
      offer = city.offer_title
        || `${city.offer_percent}% OFF on app orders`;
    }
    if (url) facts.app_url = url;
    if (offer) facts.offer_text = offer;
    const wantsDownload = /download|link|ڈاؤن/i.test(text);
    const wantsOffer = /offer|discount|آفر/i.test(text);
    facts.complete = Boolean((!wantsDownload || url)
      && (!wantsOffer || offer) && (url || offer));
    return facts;
  }

  if (intent === 'delivery') {
    const city = await cityAppFacts();
    let info = String(settings.wa_bot_delivery_info || '').trim() || null;
    if (!info && city.delivery_enabled
      && (city.delivery_fee !== null || city.delivery_areas_note)) {
      const parts = ['Home delivery is available.'];
      if (city.delivery_fee !== null) {
        parts.push(`Delivery charge: ${money(settings, city.delivery_fee)}.`);
      }
      if (city.free_delivery_above) {
        parts.push(`Free delivery on orders above ${money(settings, city.free_delivery_above)}.`);
      }
      if (city.min_order) {
        parts.push(`Minimum order: ${money(settings, city.min_order)}.`);
      }
      if (city.delivery_areas_note) parts.push(String(city.delivery_areas_note));
      info = parts.join(' ');
    }
    if (info) facts.delivery_info = info;
    facts.complete = Boolean(info);
    return facts;
  }

  if (intent === 'product' || intent === 'product_order'
    || intent === 'product_demand') {
    const city = await cityAppFacts();
    let offer = String(settings.wa_bot_app_offer_text || '').trim() || null;
    if (!offer && city.offer_percent) {
      offer = city.offer_title || `${city.offer_percent}% OFF on app orders`;
    }
    const pf = await botProduct.gatherProductInquiry(pool, {
      text, settings, moneyFn: money, offerText: offer,
    });
    Object.assign(facts, pf);
    facts.protected_names = [...new Set([
      ...(facts.protected_names || []), ...(pf.protected_names || []),
    ])];
    return facts;
  }

  if (intent === 'order_status') {
    const refMatch = String(text).toUpperCase().match(/\b[A-Z]{2,4}-\d{4}-\d{3,}\b/);
    facts.reference_asked = refMatch ? refMatch[0] : null;
    let rows = [];
    try {
      // customer_phone exists on city; booker-only DBs fall back to
      // the customers table phone. Either way identity must match
      // the WhatsApp sender before any status is revealed.
      try {
        [rows] = await pool.query(
          'SELECT reference, status, customer_phone, customer_id FROM order_requests ORDER BY id DESC LIMIT 200');
      } catch (_) {
        [rows] = await pool.query(
          'SELECT reference, status, NULL AS customer_phone, customer_id FROM order_requests ORDER BY id DESC LIMIT 200');
      }
    } catch (_) {
      facts.complete = false; facts.error = 'orders_unavailable';
      return facts;
    }
    const mine = [];
    for (const r of rows || []) {
      let ownerPhone = r.customer_phone || null;
      if (!ownerPhone && r.customer_id) {
        try {
          const [[c]] = await pool.query(
            'SELECT phone FROM customers WHERE id = ? LIMIT 1', [r.customer_id]);
          ownerPhone = c?.phone || null;
        } catch (_) {}
      }
      if (ownerPhone && phoneKey(ownerPhone) === phoneKey(phone)) mine.push(r);
    }
    let order = null;
    if (facts.reference_asked) {
      order = mine.find((r) => String(r.reference).toUpperCase()
        === facts.reference_asked) || null;
      if (!order) {
        // Reference exists (or not) but identity did not match:
        // reveal nothing, human handles it.
        facts.identity_mismatch = true;
        facts.complete = false;
        return facts;
      }
    } else if (mine.length === 1) {
      order = mine[0];
    } else {
      facts.clarification = true;
      facts.complete = false;
      return facts;
    }
    facts.reference = String(order.reference);
    facts.protected_names.push(facts.reference);
    facts.status = String(order.status || '');
    facts.complete = Boolean(facts.status);
    return facts;
  }

  facts.complete = false;
  return facts;
}

// ---- Reword validator -------------------------------------------------------
function numbersOf(s) {
  return (String(s || '').replace(/,/g, '').match(/\d+(?:\.\d+)?/g) || [])
    .map((n) => String(Number(n))).sort();
}
function urlsOf(s) {
  return (String(s || '').match(/https?:\/\/[^\s)]+/gi) || [])
    .map((u) => u.replace(/[.,;]+$/, '')).sort();
}
// The model may reword, never change facts: identical number multiset,
// identical URLs, every protected name present verbatim.
function validateReword(template, candidate, facts) {
  const c = String(candidate || '').trim();
  if (!c || c.length > 1000) return { ok: false, reason: 'empty_or_too_long' };
  if (JSON.stringify(numbersOf(template)) !== JSON.stringify(numbersOf(c))) {
    return { ok: false, reason: 'numbers_changed' };
  }
  if (JSON.stringify(urlsOf(template)) !== JSON.stringify(urlsOf(c))) {
    return { ok: false, reason: 'urls_changed' };
  }
  for (const name of (facts?.protected_names || [])) {
    if (name && template.includes(name) && !c.includes(name)) {
      return { ok: false, reason: 'name_changed' };
    }
  }
  return { ok: true, reason: null };
}

function withDisclosure(text, settings, language) {
  if (!text || !settings.wa_bot_disclosure_enabled) return text;
  const custom = String(settings.wa_bot_disclosure_text || '').trim();
  const line = custom || T[language].disclosure;
  return `${text}\n${line}`;
}

async function isTakeover(phone) {
  try {
    const [[row]] = await pool.query(
      'SELECT human_takeover FROM whatsapp_bot_conversations WHERE phone = ? LIMIT 1',
      [phone]);
    return bool(row?.human_takeover);
  } catch (_) { return false; }
}

async function setTakeover(phone, on, actorUserId) {
  await ensureBotSchema();
  const [[existing]] = await pool.query(
    'SELECT phone FROM whatsapp_bot_conversations WHERE phone = ? LIMIT 1', [phone]);
  if (existing) {
    await pool.query(
      `UPDATE whatsapp_bot_conversations SET human_takeover = ?,
       takeover_by = CASE WHEN ? = 1 THEN ? ELSE takeover_by END,
       takeover_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE takeover_at END,
       resumed_by = CASE WHEN ? = 0 THEN ? ELSE resumed_by END,
       resumed_at = CASE WHEN ? = 0 THEN CURRENT_TIMESTAMP ELSE resumed_at END,
       updated_at = CURRENT_TIMESTAMP WHERE phone = ?`,
      [on ? 1 : 0, on ? 1 : 0, actorUserId || null, on ? 1 : 0,
        on ? 1 : 0, actorUserId || null, on ? 1 : 0, phone]);
  } else {
    await pool.query(
      'INSERT INTO whatsapp_bot_conversations (phone, human_takeover, takeover_by, takeover_at) VALUES (?, ?, ?, ?)',
      [phone, on ? 1 : 0, on ? (actorUserId || null) : null,
        on ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null]);
  }
  await audit({ phone, event: on ? 'human_takeover' : 'bot_resumed', actorUserId });
}

function cutoffHourAgo(now = new Date()) {
  return new Date(now.getTime() - 3600 * 1000)
    .toISOString().slice(0, 19).replace('T', ' ');
}

async function insertDraft(row) {
  const [result] = await pool.query(
    `INSERT INTO whatsapp_bot_drafts
     (provider_message_id, phone, incoming_message_id, incoming_text, intent,
      language, confidence, reason, facts_json, draft_text, status, source,
      model_name, simulated, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.provider_message_id, row.phone, row.incoming_message_id || null,
      row.incoming_text || null, row.intent, row.language, row.confidence,
      row.reason || null, row.facts ? JSON.stringify(row.facts) : null,
      row.draft_text || null, row.status, row.source || 'template',
      row.model_name || null, row.simulated ? 1 : 0, row.error || null]);
  return result?.insertId || null;
}

async function getDraft(id) {
  const [[row]] = await pool.query(
    'SELECT * FROM whatsapp_bot_drafts WHERE id = ? LIMIT 1', [id]);
  return row ? presentDraft(row) : null;
}

function presentDraft(row) {
  let facts = null;
  try { facts = row.facts_json ? JSON.parse(row.facts_json) : null; } catch (_) {}
  // Fresh signed preview URL for each card's real catalogue image
  // (stored signed URLs would expire while a draft waits).
  if (facts?.cards?.cards) {
    for (const c of facts.cards.cards) {
      c.image_preview_url = c.image_path
        ? signedStorageUrl(c.image_path) : null;
      c.card_image_preview_url = c.card_image_path
        ? signedStorageUrl(c.card_image_path) : null;
    }
  }
  return { ...row, facts, facts_json: undefined };
}

// Send one bot reply without duplicate text either side of the
// card (Malik live test 2026-12-25: full text + card caption +
// interactive body repeated the same reply three times).
// Reliable order now:
//   1. elegant card IMAGES first (normal WhatsApp image messages,
//      proven Read on Malik's phone) with a short name caption —
//      the card itself carries availability/price/details;
//   2. interactive buttons/list with a SHORT tap prompt;
//   3. full numbered TEXT only when card images fail/are absent
//      (or choices exceed the image cap), so delivery is still
//      guaranteed and never duplicated.
// Native-flow alone can be silently dropped, so it is never the
// only vehicle; image or text always carries the facts.
async function sendBotReply({ sender, phone, text, cards, remoteJid = null, auditCtx = {} }) {
  const send = sender || (async ({ phone: p, message, cards: c, image, remoteJid: jid }) => {
    const whatsappAgent = require('./whatsappAgent');
    if (image) {
      return whatsappAgent.sendWhatsAppImage({
        phone: p, jid, imagePath: image.image_path, caption: image.caption,
      });
    }
    if (c) {
      return whatsappAgent.sendWhatsAppInteractive({
        phone: p, message, cards: c, jid,
      });
    }
    return whatsappAgent.sendWhatsAppMessage({ phone: p, message, jid });
  });
  const sendText = async (message = text) => {
    const r = await send({ phone, message, cards: null, remoteJid });
    if (!r || r.ok === false) {
      throw Object.assign(
        new Error(r?.message || r?.error || 'send_failed'),
        { code: r?.code || null });
    }
    return r;
  };
  if (!cards?.cards?.length) {
    return { result: await sendText(), channel: 'text' };
  }
  if (cards.cards.slice(0, botCardImage.MAX_IMAGE_CARDS)
    .some((c) => !c.card_image_path)) {
    await botCardImage.attachFullCardImages(cards, {
      storeLabel: cards.store_label || 'City Pharmacy',
    }).catch(() => {});
  }
  const choosing = cards.mode === 'choose' || cards.cards.length > 1;
  const expectedImages = Math.min(cards.cards.length,
    botCardImage.MAX_IMAGE_CARDS);
  const imageResults = [];
  for (let i = 0; i < expectedImages; i += 1) {
    const card = cards.cards[i];
    if (!card.card_image_path) continue;
    // Short caption only: the card image already shows the details.
    const caption = `${choosing ? `${i + 1}. ` : ''}${card.display_name || card.name}`;
    try {
      const r = await send({ phone, message: caption, cards: null,
        image: { image_path: card.card_image_path, caption,
          product_id: card.product_id, index: choosing ? i + 1 : null },
        remoteJid });
      if (!r || r.ok === false) {
        throw Object.assign(new Error(r?.message || r?.error || 'send_failed'),
          { code: r?.code || null });
      }
      imageResults.push(r);
    } catch (e) {
      await audit({ ...auditCtx, event: 'card_image_failed_text_fallback',
        detail: { product_id: card.product_id, error: e.message,
          code: e.code || null } });
    }
  }
  const imagesComplete = imageResults.length === expectedImages
    && expectedImages > 0;
  let textResult = null;
  if (!imagesComplete || cards.cards.length > expectedImages) {
    // Facts not fully carried by images: full text guarantees them.
    textResult = await sendText();
  }
  if (imageResults.length) {
    await audit({ ...auditCtx, event: 'card_images_sent',
      detail: { count: imageResults.length,
        provider_sent_ids: imageResults.map((r) => r.provider_message_id || null),
        delivery: 'server_ack_only' } });
  }
  const lang = cards.language || 'en';
  const tapPrompt = choosing
    ? (lang === 'ur' ? 'براہ کرم پروڈکٹ منتخب کریں یا نمبر لکھیں۔'
      : lang === 'roman_ur' ? 'Barah-e-karam product choose karein ya number likhein.'
        : 'Please tap a product or reply with the number.')
    : (lang === 'ur' ? 'براہ کرم ایک آپشن منتخب کریں۔'
      : lang === 'roman_ur' ? 'Barah-e-karam aik option choose karein.'
        : 'Please tap an option.');
  try {
    const cardResult = await send({ phone, message: tapPrompt, cards, remoteJid });
    if (!cardResult || cardResult.ok === false) {
      throw Object.assign(
        new Error(cardResult?.message || cardResult?.error || 'send_failed'),
        { code: cardResult?.code || null });
    }
    await audit({ ...auditCtx, event: 'card_sent_after_card_image',
      detail: { provider_sent_id: cardResult.provider_message_id || null,
        delivery: 'server_ack_only' } });
    return { result: textResult || imageResults[0] || cardResult,
      imageResults, cardResult,
      channel: imagesComplete && !textResult
        ? 'card-images+interactive' : 'text+card-images+interactive' };
  } catch (e) {
    await audit({ ...auditCtx,
      event: textResult ? 'card_failed_text_delivered'
        : 'card_failed_card_delivered',
      detail: { error: e.message, code: e.code || null } });
    return { result: textResult || imageResults[0], imageResults,
      channel: imagesComplete && !textResult
        ? 'card-images' : 'text+card-images' };
  }
}

async function listDrafts({ status = null, phone = null, limit = 100 } = {}) {
  await ensureBotSchema();
  const where = [];
  const params = [];
  if (status) { where.push('status = ?'); params.push(status); }
  if (phone) { where.push('phone = ?'); params.push(String(phone).replace(/\D/g, '')); }
  const [rows] = await pool.query(
    `SELECT * FROM whatsapp_bot_drafts ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY id DESC LIMIT ${Math.max(1, Math.min(500, Number(limit) || 100))}`,
    params);
  return (rows || []).map(presentDraft);
}

// ---- Conversation context (product follow-ups / order collection) -------
const CONTEXT_TTL_MS = 12 * 3600 * 1000;
async function getBotContext(phone) {
  try {
    const [[row]] = await pool.query(
      'SELECT context_json, context_updated_at FROM whatsapp_bot_conversations WHERE phone = ? LIMIT 1',
      [phone]);
    if (!row?.context_json) return {};
    const updated = row.context_updated_at
      ? new Date(String(row.context_updated_at).replace(' ', 'T') + 'Z').getTime() : 0;
    if (updated && Date.now() - updated > CONTEXT_TTL_MS) return {};
    return JSON.parse(row.context_json) || {};
  } catch (_) { return {}; }
}
async function saveBotContext(phone, context) {
  try {
    await ensureBotSchema();
    const [[existing]] = await pool.query(
      'SELECT phone FROM whatsapp_bot_conversations WHERE phone = ? LIMIT 1', [phone]);
    const json = JSON.stringify(context || {});
    if (existing) {
      await pool.query(
        `UPDATE whatsapp_bot_conversations
         SET context_json = ?, context_updated_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP WHERE phone = ?`, [json, phone]);
    } else {
      await pool.query(
        `INSERT INTO whatsapp_bot_conversations
         (phone, human_takeover, context_json, context_updated_at)
         VALUES (?, 0, ?, CURRENT_TIMESTAMP)`, [phone, json]);
    }
  } catch (_) { /* context must never break the inbox */ }
}
async function clearBotPending(phone, contextKey = null) {
  const ctx = await getBotContext(phone);
  if (contextKey && ctx.context_key && ctx.context_key !== contextKey) return;
  delete ctx.pending_candidates;
  delete ctx.pending_order;
  await saveBotContext(phone, ctx);
}

async function offerTextFor(settings) {
  const city = await cityAppFacts();
  let offer = String(settings.wa_bot_app_offer_text || '').trim() || null;
  if (!offer && city.offer_percent) {
    offer = city.offer_title || `${city.offer_percent}% OFF on app orders`;
  }
  return offer;
}
async function productFactsByIds(ids, settings, requested = null) {
  const facts = await botProduct.gatherProductInquiry(pool, {
    productIds: ids, settings, moneyFn: money,
    offerText: await offerTextFor(settings), requested,
  });
  return facts;
}

const ORDER_T = {
  en: {
    askQty: (items) => `How many do you need of ${items}? Please reply like "2 packs" or "10 tablets".`,
    askDetails: (summary) => `Noted: ${summary}. Please share your name, and tell us pickup or your delivery address.`,
    askAddress: (name) => `Thank you${name ? `, ${name}` : ''}. Is this pickup from the shop, or should we deliver? If delivery, please share the address.`,
    askName: () => 'Please share your name for this order request.',
    received: (summary, name, fulfilment) => `Your order request is noted: ${summary}${name ? ` for ${name}` : ''}${fulfilment ? ` (${fulfilment})` : ''}. Our team will confirm availability, price, payment and delivery/pickup with you. Nothing is confirmed or reserved yet.`,
    cancelled: () => 'Okay, this order request is cancelled. How else can we help you?',
    unavailable: (reply) => `${reply}\nWe cannot take an order for a Not Available item. Reply "demand note kar dein" and we will note your demand, or our team can help personally.`,
  },
  ur: {
    askQty: (items) => `آپ کو ${items} کتنے چاہئیں؟ براہ کرم "2 packs" یا "10 tablets" لکھ کر بتائیں۔`,
    askDetails: (summary) => `نوٹ کر لیا: ${summary}۔ براہ کرم اپنا نام بتائیں، اور یہ بھی کہ دکان سے لیں گے یا ڈیلیوری کا پتہ کیا ہے۔`,
    askAddress: (name) => `شکریہ${name ? `، ${name}` : ''}۔ دکان سے لیں گے یا ڈیلیوری چاہیے؟ ڈیلیوری ہو تو پتہ بتا دیں۔`,
    askName: () => 'براہ کرم اس آرڈر درخواست کے لیے اپنا نام بتا دیں۔',
    received: (summary, name, fulfilment) => `آپ کی آرڈر درخواست نوٹ کر لی گئی ہے: ${summary}${name ? `، نام: ${name}` : ''}${fulfilment ? ` (${fulfilment})` : ''}۔ ہماری ٹیم دستیابی، قیمت، ادائیگی اور ڈیلیوری/پک اپ کی تصدیق کرے گی۔ ابھی کچھ بھی کنفرم یا ریزرو نہیں ہے۔`,
    cancelled: () => 'ٹھیک ہے، یہ آرڈر درخواست منسوخ کر دی گئی ہے۔ اور کیا مدد کر سکتے ہیں؟',
    unavailable: (reply) => `${reply}\nجو چیز دستیاب نہیں، اس کا آرڈر نہیں لیا جا سکتا۔ "demand note kar dein" لکھیں تو ہم آپ کی ڈیمانڈ نوٹ کر لیں گے، یا ہماری ٹیم ذاتی طور پر مدد کرے گی۔`,
  },
  roman_ur: {
    askQty: (items) => `Aap ko ${items} kitne chahiye? Barah-e-karam "2 packs" ya "10 tablets" likh kar bata dein.`,
    askDetails: (summary) => `Note kar liya: ${summary}. Barah-e-karam apna naam bata dein, aur yeh bhi ke shop se pickup hoga ya delivery address kya hai.`,
    askAddress: (name) => `Shukriya${name ? `, ${name}` : ''}. Shop se pickup hoga ya delivery chahiye? Delivery ho to address bata dein.`,
    askName: () => 'Barah-e-karam is order request ke liye apna naam bata dein.',
    received: (summary, name, fulfilment) => `Aap ki order request note kar li gayi hai: ${summary}${name ? `, naam: ${name}` : ''}${fulfilment ? ` (${fulfilment})` : ''}. Hamari team availability, price, payment aur delivery/pickup confirm karegi. Abhi kuch bhi confirm ya reserve nahi hai.`,
    cancelled: () => 'Theek hai, yeh order request cancel kar di gayi hai. Aur kya madad kar sakte hain?',
    unavailable: (reply) => `${reply}\nJo cheez Not Available hai, us ka order nahi liya ja sakta. "demand note kar dein" likhein to hum aap ki demand note kar lenge, ya hamari team zaati tor par madad karegi.`,
  },
};
function orderItemsSummary(items) {
  return (items || []).map((i) => `${i.product_name}${i.quantity
    ? ` — ${i.quantity} ${i.unit}${i.quantity > 1 ? 's' : ''}` : ''}`).join(', ');
}
function orderItemsFromFacts(facts, priorItems = []) {
  const items = [...priorItems];
  for (const p of facts.products || []) {
    if (p.status !== 'selected') continue;
    const existingItem = items.find((i) => i.product_id === p.product_id);
    if (existingItem) {
      // A fresh explicit quantity ("two packs") fills a prior
      // quantity-less item instead of being dropped.
      if (!existingItem.quantity && p.requested_quantity) {
        existingItem.quantity = p.requested_quantity;
        existingItem.unit = p.requested_unit || existingItem.unit;
      }
      continue;
    }
    items.push({
      product_id: p.product_id, product_name: p.product_name,
      quantity: p.requested_quantity || null,
      unit: p.requested_unit || null,
      availability: p.availability, price_text: p.price_text || null,
    });
  }
  return items;
}

// Start/continue an order request from product facts. Returns
// {decision,status,draftText,context} — never confirms an order.
function startOrderFromFacts(facts, language, context) {
  const t = ORDER_T[language] || ORDER_T.en;
  const prior = context.pending_order?.items || [];
  const items = orderItemsFromFacts(facts, prior);
  const unavailable = items.filter((i) => i.availability !== 'Available');
  if (facts.clarification) {
    return {
      decision: 'clarification', status: 'pending',
      draftText: botProduct.productReply(facts, language),
      context: {
        ...context, last_product_ids: facts.last_product_ids,
        pending_candidates: { ...facts.pending_candidates, purpose: 'order' },
        pending_order: { items, stage: 'select_product' },
      },
    };
  }
  if (!items.length || facts.partial) {
    return {
      decision: 'handoff', status: 'handoff',
      draftText: botProduct.productReply(facts, language) || null,
      context: { ...context, last_product_ids: facts.last_product_ids },
    };
  }
  if (unavailable.length) {
    return {
      decision: 'draft', status: 'pending',
      draftText: t.unavailable(botProduct.productReply(facts, language)),
      context: {
        ...context, last_product_ids: facts.last_product_ids,
        last_alternative_ids: facts.last_alternative_ids,
      },
    };
  }
  const missingQty = items.filter((i) => !i.quantity);
  const order = {
    items, stage: missingQty.length ? 'quantity' : 'details',
    name: context.pending_order?.name || null,
    address: context.pending_order?.address || null,
    fulfilment: context.pending_order?.fulfilment || null,
  };
  return {
    decision: 'draft', status: 'pending',
    draftText: missingQty.length
      ? t.askQty(missingQty.map((i) => i.product_name).join(', '))
      : t.askDetails(orderItemsSummary(items)),
    context: {
      ...context, last_product_ids: facts.last_product_ids,
      pending_candidates: null, pending_order: order,
    },
  };
}

function continueOrderReply(text, language, context) {
  const t = ORDER_T[language] || ORDER_T.en;
  const order = { ...(context.pending_order || {}) };
  order.items = [...(order.items || [])];
  if (/\b(cancel|rehne dein|nahi chahiye|mat bhejein)\b/i.test(text)
    || /منسوخ/.test(text)) {
    return {
      decision: 'draft', status: 'pending', draftText: t.cancelled(),
      context: { ...context, pending_order: null, pending_candidates: null },
      factsExtra: { order_cancelled: true },
    };
  }
  if (order.stage === 'quantity') {
    const q = botProduct.parseQuantityReply(text);
    if (q) {
      const missing = order.items.find((i) => !i.quantity);
      if (missing) { missing.quantity = q.quantity; missing.unit = q.unit; }
    }
    const stillMissing = order.items.filter((i) => !i.quantity);
    if (stillMissing.length) {
      return {
        decision: 'draft', status: 'pending',
        draftText: t.askQty(stillMissing.map((i) => i.product_name).join(', ')),
        context: { ...context, pending_order: order },
        factsExtra: { order_request: order },
      };
    }
    order.stage = 'details';
    return {
      decision: 'draft', status: 'pending',
      draftText: t.askDetails(orderItemsSummary(order.items)),
      context: { ...context, pending_order: order },
      factsExtra: { order_request: order },
    };
  }
  // Details stage: name / pickup / delivery address.
  const raw = String(text || '').trim();
  const nameMatch = raw.match(/\b(?:name|naam)\s*[:\-]\s*([^,\n]+)/i);
  const addrMatch = raw.match(/\b(?:address|pata)\s*[:\-]\s*([^\n]+)/i);
  if (nameMatch) order.name = nameMatch[1].trim().slice(0, 80);
  if (addrMatch) {
    order.address = addrMatch[1].trim().slice(0, 300);
    order.fulfilment = 'delivery';
  }
  if (/\b(pickup|pick up|shop se|dukan se|khud le|le jaonga|le jaungi)\b/i.test(raw)
    || /دکان\s*سے/.test(raw)) {
    order.fulfilment = 'pickup';
  }
  if (!order.name && !addrMatch) {
    const parts = raw.split(',').map((x) => x.trim()).filter(Boolean);
    if (parts.length >= 2 && parts[0].split(/\s+/).length <= 4
      && !/\b(pickup|delivery)\b/i.test(parts[0])) {
      order.name = parts[0].slice(0, 80);
      if (!order.address && order.fulfilment !== 'pickup') {
        order.address = parts.slice(1).join(', ').slice(0, 300);
        order.fulfilment = 'delivery';
      }
    } else if (parts.length === 1 && parts[0].split(/\s+/).length <= 3
      && !/\b(pickup|delivery|address)\b/i.test(parts[0])) {
      order.name = parts[0].slice(0, 80);
    } else if (!order.address && order.fulfilment !== 'pickup'
      && raw.split(/\s+/).length >= 4) {
      order.address = raw.slice(0, 300);
      order.fulfilment = 'delivery';
    }
  }
  if (!order.name) {
    return {
      decision: 'draft', status: 'pending', draftText: t.askName(),
      context: { ...context, pending_order: order },
      factsExtra: { order_request: order },
    };
  }
  if (!order.fulfilment && !order.address) {
    return {
      decision: 'draft', status: 'pending',
      draftText: t.askAddress(order.name),
      context: { ...context, pending_order: order },
      factsExtra: { order_request: order },
    };
  }
  const fulfilmentText = order.fulfilment === 'pickup'
    ? 'pickup' : `delivery: ${order.address || ''}`.trim();
  return {
    decision: 'handoff', status: 'handoff',
    draftText: t.received(orderItemsSummary(order.items), order.name, fulfilmentText),
    context: {
      ...context, pending_order: null, pending_candidates: null,
      last_order_request: order,
    },
    factsExtra: { order_request: order, order_request_complete: true },
  };
}

async function createDemand({ phone, product, quantityUnits, language }) {
  // Explicit customer demand only. Dedupe a pending demand for the
  // same product + phone; never promise procurement or a date.
  try {
    let customerId = null; let customerName = null;
    try {
      const [customers] = await pool.query(
        'SELECT id, name, phone FROM customers LIMIT 5000');
      const found = (customers || [])
        .find((c) => phoneKey(c.phone) === phoneKey(phone));
      if (found) { customerId = found.id; customerName = found.name; }
    } catch (_) {}
    const [[existing]] = await pool.query(
      `SELECT id FROM user_demands
       WHERE product_id = ? AND status = 'pending'
         AND (customer_id = ? OR notes LIKE ?)
       ORDER BY id DESC LIMIT 1`,
      [product.product_id, customerId, `%${phone}%`]).catch(() => [[]]);
    if (existing) return { demand_id: existing.id, duplicate: true };
    const [result] = await pool.query(
      `INSERT INTO user_demands
       (product_id, requested_by, requested_name, requested_quantity, notes, status, customer_id)
       VALUES (?, NULL, ?, ?, ?, 'pending', ?)`,
      [product.product_id,
        customerName || `WhatsApp customer ${phone}`,
        Math.max(1, Number(quantityUnits) || 1),
        `WhatsApp bot demand (${language}) from ${phone}. Customer asked to note demand; no procurement promised.`,
        customerId]);
    return { demand_id: result?.insertId || null, duplicate: false };
  } catch (_) {
    return { demand_id: null, error: 'demand_create_failed' };
  }
}

// Core entry: one incoming customer message -> one decision.
// sender({phone, message}) is injectable; tests/simulate pass a
// capturing sender so NO real WhatsApp message can ever leave.
async function processMessage({
  phone, text, providerMessageId = null, incomingMessageId = null,
  accountType = 'unknown', businessProfile = null, sender = null,
  simulated = false, actorUserId = null, now = new Date(),
  selectionId = null, remoteJid = null, voiceMeta = null,
} = {}) {
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(0, 32);
  // A card tap may arrive with only a selection id (display text is
  // client-dependent); the id alone is a complete customer message.
  const cardSelection = botCards.parseCardSelection(selectionId)
    || botCards.parseCardSelection(String(text || '').trim());
  const body = String(text || '').trim()
    || (cardSelection ? cardSelection.id : '');
  if (!cleanPhone || !body) return { ok: false, decision: 'ignored_empty' };
  const settings = await loadSettings();
  let language = detectLanguage(body);
  const providerId = providerMessageId
    ? String(providerMessageId).slice(0, 160)
    : `hash-${crypto.createHash('sha256')
      .update(`${cleanPhone}|${body}|${incomingMessageId || ''}`).digest('hex').slice(0, 40)}`;

  // Duplicate delivery: one provider message = one decision, ever.
  const [[existing]] = await pool.query(
    'SELECT * FROM whatsapp_bot_drafts WHERE provider_message_id = ? LIMIT 1',
    [providerId]).catch(() => [[]]);
  if (existing) {
    await audit({ draftId: existing.id, phone: cleanPhone,
      providerMessageId: providerId, event: 'duplicate_ignored',
      intent: existing.intent, language, actorUserId });
    return { ok: true, decision: 'duplicate', draft: presentDraft(existing) };
  }

  if (settings.wa_bot_kill_switch) {
    await audit({ phone: cleanPhone, providerMessageId: providerId,
      event: 'kill_switch_blocked', language, actorUserId });
    return { ok: true, decision: 'kill_switch' };
  }
  if (!settings.wa_bot_enabled) {
    return { ok: true, decision: 'bot_disabled' };
  }
  if (accountType !== 'business') {
    await audit({ phone: cleanPhone, providerMessageId: providerId,
      event: 'business_gate_blocked', language,
      detail: { account_type: accountType }, actorUserId });
    return { ok: true, decision: 'business_gate', account_type: accountType };
  }

  const classified = classifyIntent(body);
  let { intent, confidence, reason } = classified;

  // Card tap: match it to the card session that issued it. A repeat
  // tap of the same button (double-tap / redelivery with a new
  // provider id) is ignored once processed — no second draft/send.
  const earlyContext = await getBotContext(cleanPhone);
  let cardSession = null;
  if (cardSelection) {
    const clickKey = `${cardSelection.token}:${cardSelection.action}:${cardSelection.product_id}`;
    if ((earlyContext.processed_card_clicks || []).includes(clickKey)) {
      await audit({ phone: cleanPhone, providerMessageId: providerId,
        event: 'duplicate_card_click_ignored', intent: 'product', language,
        detail: { selection_id: cardSelection.id }, actorUserId });
      return { ok: true, decision: 'duplicate_card_click' };
    }
    cardSession = (earlyContext.card_sessions || [])
      .find((x) => x.token === cardSelection.token) || null;
    if (cardSession?.language) language = cardSession.language;
    intent = 'product'; confidence = 0.9; reason = 'card_click';
  }

  // Human takeover: bot stays silent for this conversation.
  if (await isTakeover(cleanPhone)) {
    const id = await insertDraft({
      provider_message_id: providerId, phone: cleanPhone,
      incoming_message_id: incomingMessageId, incoming_text: body,
      intent, language, confidence, reason: 'human_takeover_active',
      facts: {}, draft_text: null, status: 'handoff', simulated,
    });
    await audit({ draftId: id, phone: cleanPhone, providerMessageId: providerId,
      event: 'handoff_takeover', intent, language, actorUserId });
    return { ok: true, decision: 'handoff', draft: await getDraft(id) };
  }

  // Rate limits (per contact + global, rolling hour, actionable
  // drafts only — rate-limited rows do not count against themselves).
  const cutoff = cutoffHourAgo(now);
  const [[perContact]] = await pool.query(
    `SELECT COUNT(*) AS c FROM whatsapp_bot_drafts
     WHERE phone = ? AND created_at >= ? AND status IN ('pending','handoff','auto_sent','approved_sent')`,
    [cleanPhone, cutoff]);
  const [[globalCount]] = await pool.query(
    `SELECT COUNT(*) AS c FROM whatsapp_bot_drafts
     WHERE created_at >= ? AND status IN ('pending','handoff','auto_sent','approved_sent')`,
    [cutoff]);
  if (Number(perContact?.c || 0) >= settings.wa_bot_rate_per_contact_hour
    || Number(globalCount?.c || 0) >= settings.wa_bot_rate_global_hour) {
    const id = await insertDraft({
      provider_message_id: providerId, phone: cleanPhone,
      incoming_message_id: incomingMessageId, incoming_text: body,
      intent, language, confidence, reason: 'rate_limited',
      facts: {}, draft_text: null, status: 'rate_limited', simulated,
    });
    await audit({ draftId: id, phone: cleanPhone, providerMessageId: providerId,
      event: 'rate_limited', intent, language,
      detail: { per_contact: Number(perContact?.c || 0),
        global: Number(globalCount?.c || 0) }, actorUserId });
    return { ok: true, decision: 'rate_limited', draft: await getDraft(id) };
  }

  // Conversation context: numbered clarification, follow-ups
  // ("price?", "doosra wala", "2 pack"), order collection.
  let context = earlyContext;
  if (language === 'en' && context.language
    && context.language !== 'en'
    && (botProduct.followUpKind(body) || context.pending_order
      || context.pending_candidates)) {
    language = context.language;
  }
  let facts = {};
  let decision = 'draft';
  let status = 'pending';
  let draftText = null;
  let contextToSave = null;
  const t = T[language];
  const unsafeIntent = ['medical', 'prescription', 'complaint'].includes(intent);
  const followKind = botProduct.followUpKind(body);
  const explicitProductWords = PRODUCT_PATTERNS.some((re) => re.test(body));

  const applyProductFacts = (pf, purpose = 'product') => {
    facts = pf;
    if (pf.controlled) {
      intent = 'prescription'; confidence = 0.95; reason = 'narcotic_product';
      decision = 'handoff'; status = 'handoff';
      draftText = settings.wa_bot_handoff_behavior === 'silent'
        ? null : t.handoff(facts);
      contextToSave = { ...context, pending_candidates: null };
      return;
    }
    if (purpose === 'order') {
      const out = startOrderFromFacts(pf, language, context);
      decision = out.decision; status = out.status;
      draftText = out.draftText; contextToSave = out.context;
      return;
    }
    draftText = botProduct.productReply(pf, language);
    if (pf.clarification) {
      decision = 'clarification'; status = 'pending';
      confidence = Math.min(confidence, 0.65);
      contextToSave = {
        ...context, last_product_ids: pf.last_product_ids,
        last_alternative_ids: pf.last_alternative_ids,
        pending_candidates: { ...pf.pending_candidates, purpose },
      };
    } else if (pf.partial) {
      // Some products answered, some not found: useful draft for
      // staff, never auto-sent (facts.complete is false). Nothing
      // matched at all = human handoff with the not-found wording.
      const anySelected = (pf.products || [])
        .some((x) => x.status === 'selected');
      decision = anySelected ? 'draft' : 'handoff';
      status = anySelected ? 'pending' : 'handoff';
      contextToSave = {
        ...context, last_product_ids: pf.last_product_ids,
        last_alternative_ids: pf.last_alternative_ids,
        pending_candidates: null,
      };
    } else {
      decision = 'draft'; status = 'pending';
      contextToSave = {
        ...context, last_product_ids: pf.last_product_ids,
        last_alternative_ids: pf.last_alternative_ids,
        pending_candidates: null,
      };
    }
  };

  let handled = false;
  if (cardSelection && !unsafeIntent) {
    const clickKey = `${cardSelection.token}:${cardSelection.action}:${cardSelection.product_id}`;
    const processed = [...(context.processed_card_clicks || []), clickKey].slice(-20);
    if (!cardSession
      || !(cardSession.product_ids || []).includes(cardSelection.product_id)) {
      // Stale/foreign card (old list, another chat's token): never
      // quote from it — ask again, staff approve the wording.
      decision = 'clarification'; status = 'pending';
      reason = 'stale_card_click';
      draftText = language === 'ur'
        ? 'یہ پروڈکٹ لسٹ پرانی ہو گئی ہے۔ براہ کرم دوائی کا نام دوبارہ لکھ کر بھیجیں۔'
        : language === 'roman_ur'
          ? 'Yeh product list purani ho gayi hai. Barah-e-karam dawa ka naam dobara likh kar bhejein.'
          : 'That product list is old now. Please type the medicine name again.';
      facts = { protected_names: [], complete: false,
        card_click: { ...cardSelection, stale: true } };
      contextToSave = { ...context, processed_card_clicks: processed };
      handled = true;
    } else {
      const purpose = cardSession.purpose || 'product';
      const pf = await productFactsByIds([cardSelection.product_id],
        settings, cardSession.requested || null);
      facts = pf;
      facts.card_click = { ...cardSelection, purpose };
      if (cardSelection.action === 'order' || purpose === 'order') {
        intent = 'product_order';
        applyProductFacts(pf, 'order');
        handled = true;
      } else if (purpose === 'demand' && cardSelection.action === 'view') {
        intent = 'product_demand';
        handled = false; // demand block below uses facts
      } else {
        // view / alternative: full details for the tapped product
        // (alternatives ride along when Not Available).
        intent = 'product';
        applyProductFacts(pf, 'product');
        if (contextToSave && cardSelection.action === 'alternative') {
          contextToSave.last_reply_was_alternative = true;
        }
        handled = true;
      }
      if (handled && contextToSave) {
        contextToSave.processed_card_clicks = processed;
      } else if (!handled) {
        // Demand path: remember the click on the context it saves.
        context.pending_card_click_key = clickKey;
      }
    }
  }
  if (!handled && !unsafeIntent && context.pending_order
    && context.pending_order.stage !== 'select_product'
    && !explicitProductWords
    && !['shop_info', 'app_offer', 'delivery', 'order_status'].includes(intent)) {
    intent = 'product_order'; confidence = Math.max(confidence, 0.85);
    reason = 'order_collection_reply';
    const out = continueOrderReply(body, language, context);
    decision = out.decision; status = out.status;
    draftText = out.draftText; contextToSave = out.context;
    facts = {
      protected_names: (out.factsExtra?.order_request?.items || [])
        .map((i) => i.product_name),
      complete: false, ...(out.factsExtra || {}),
    };
    handled = true;
  } else if (!handled && !unsafeIntent && context.pending_candidates?.candidates?.length) {
    const choice = botProduct.resolveCandidateChoice(
      body, context.pending_candidates.candidates);
    if (choice) {
      const purpose = context.pending_candidates.purpose || 'product';
      intent = purpose === 'order' ? 'product_order'
        : purpose === 'demand' ? 'product_demand' : 'product';
      confidence = 0.88; reason = 'clarification_choice';
      const pf = await productFactsByIds([choice.product_id], settings,
        context.pending_candidates.requested || null);
      if (purpose === 'demand') {
        facts = pf;
        handled = false; // demand handling below uses facts
      } else {
        applyProductFacts(pf, purpose);
        handled = true;
      }
    }
  }

  if (!handled && !unsafeIntent && followKind
    && (context.last_product_ids?.length || context.last_alternative_ids?.length)
    && intent !== 'product_order' && intent !== 'product_demand') {
    if (followKind === 'ordinal') {
      const list = (context.last_alternative_ids?.length
        && context.last_reply_was_alternative)
        ? context.last_alternative_ids : context.last_product_ids;
      const choice = botProduct.resolveCandidateChoice(body,
        (list || []).map((id) => ({ product_id: id, product_name: '' })));
      if (choice) {
        intent = 'product'; confidence = 0.85; reason = 'followup_ordinal';
        applyProductFacts(await productFactsByIds([choice.product_id], settings));
        handled = true;
      }
    } else if (followKind === 'price' || followKind === 'availability') {
      intent = 'product'; confidence = 0.85; reason = `followup_${followKind}`;
      applyProductFacts(await productFactsByIds(context.last_product_ids, settings));
      handled = true;
    } else if (followKind === 'quantity') {
      const q = botProduct.parseQuantityReply(body);
      if (q && context.last_product_ids?.length) {
        intent = 'product'; confidence = 0.85; reason = 'followup_quantity';
        applyProductFacts(await productFactsByIds(
          [context.last_product_ids[0]], settings, q));
        handled = true;
      }
    } else if (followKind === 'alternative') {
      intent = 'product'; confidence = 0.85; reason = 'followup_alternative';
      const pf = await productFactsByIds(context.last_product_ids, settings);
      applyProductFacts(pf);
      if (contextToSave) contextToSave.last_reply_was_alternative = true;
      handled = true;
    } else if (followKind === 'order') {
      intent = 'product_order'; confidence = 0.88; reason = 'followup_order';
      applyProductFacts(
        await productFactsByIds(context.last_product_ids, settings), 'order');
      handled = true;
    } else if (followKind === 'demand') {
      intent = 'product_demand'; confidence = 0.88; reason = 'followup_demand';
      facts = await productFactsByIds(context.last_product_ids, settings);
      // handled below in demand block
    }
  }

  if (!handled && intent === 'product_demand' && !unsafeIntent) {
    if (!Object.keys(facts).length) {
      facts = await gatherFacts('product_demand', body, cleanPhone, settings, businessProfile);
      if ((!facts.products?.length || facts.partial)
        && context.last_product_ids?.length
        && !facts.clarification) {
        facts = await productFactsByIds(context.last_product_ids, settings);
      }
    }
    if (facts.controlled) {
      intent = 'prescription'; confidence = 0.95; reason = 'narcotic_product';
      decision = 'handoff'; status = 'handoff';
      draftText = settings.wa_bot_handoff_behavior === 'silent'
        ? null : t.handoff(facts);
      contextToSave = { ...context, pending_candidates: null };
    } else if (facts.clarification) {
      decision = 'clarification'; status = 'pending';
      draftText = botProduct.productReply(facts, language);
      contextToSave = {
        ...context, last_product_ids: facts.last_product_ids,
        pending_candidates: { ...facts.pending_candidates, purpose: 'demand' },
      };
    } else {
      const unavailable = (facts.products || [])
        .filter((p) => p.status === 'selected' && p.availability !== 'Available');
      const available = (facts.products || [])
        .filter((p) => p.status === 'selected' && p.availability === 'Available');
      if (unavailable.length) {
        const demands = [];
        for (const p of unavailable) {
          const units = p.requested_quantity
            ? (p.requested_unit === 'pack'
              ? p.requested_quantity * p.pack_size : p.requested_quantity)
            : 1;
          demands.push(await createDemand({
            phone: cleanPhone, product: p, quantityUnits: units, language,
          }));
        }
        facts.demands = demands;
        facts.demand_created = demands.some((d) => d.demand_id);
        const names = unavailable.map((p) => p.product_name).join(', ');
        draftText = language === 'ur'
          ? `${names} کے لیے آپ کی ڈیمانڈ نوٹ کر لی گئی ہے۔ ہم یہ وعدہ نہیں کر سکتے کہ یہ کب آئے گی؛ ہماری ٹیم آپ سے رابطہ کرے گی۔`
          : language === 'roman_ur'
            ? `${names} ke liye aap ki demand note kar li gayi hai. Hum yeh wada nahi kar sakte ke yeh kab aayegi; hamari team aap se rabta karegi.`
            : `Your demand for ${names} is noted. We cannot promise when it will arrive; our team will contact you.`;
        decision = 'draft'; status = 'pending';
        facts.complete = false;
      } else if (available.length) {
        draftText = botProduct.productReply(facts, language);
        decision = 'draft'; status = 'pending';
      } else {
        decision = 'handoff'; status = 'handoff';
        draftText = settings.wa_bot_handoff_behavior === 'silent'
          ? null : t.handoff(facts);
      }
      contextToSave = {
        ...context, last_product_ids: facts.last_product_ids,
        last_alternative_ids: facts.last_alternative_ids,
        pending_candidates: null,
      };
    }
    handled = true;
  }

  if (!handled && intent === 'product_order' && !unsafeIntent) {
    facts = await gatherFacts('product_order', body, cleanPhone, settings, businessProfile);
    if ((!facts.products?.length || (facts.partial && !facts.clarification))
      && context.last_product_ids?.length
      && botProduct.splitProductSegments(body)
        .every((seg) => !botProduct.meaningfulTokens(seg).length)) {
      facts = await productFactsByIds(context.last_product_ids, settings);
    }
    applyProductFacts(facts, 'order');
    handled = true;
  }

  if (!handled) {
    // Unknown text may still be a bare product name ("Panadol Extra").
    if (intent === 'unknown') {
      let probe = await gatherFacts('product', body, cleanPhone, settings, businessProfile);
      if (voiceMeta && !probe.complete && !probe.clarification && !probe.controlled) {
        // Misheard medicine name (Malik: "rising 20mg capsule" =
        // likely RISEK): phonetic DB candidates as clarification
        // choices, never a confident wrong quote.
        const phon = await botProduct.phoneticClarificationFacts(
          pool, body, settings, money).catch(() => null);
        if (phon) probe = phon;
      }
      if (probe.complete || probe.clarification
        || probe.controlled
        || (probe.products || []).some((p) => p.status === 'selected')) {
        intent = 'product'; confidence = 0.8; reason = 'bare_product_name';
        applyProductFacts(probe);
        handled = true;
      }
    }
  }
  if (!handled && intent === 'product') {
    facts = await gatherFacts('product', body, cleanPhone, settings, businessProfile);
    if (voiceMeta && !facts.complete && !facts.clarification && !facts.controlled
      && !(facts.products || []).some((x) => x.status === 'selected')) {
      const phon = await botProduct.phoneticClarificationFacts(
        pool, body, settings, money).catch(() => null);
      if (phon) facts = phon;
    }
    applyProductFacts(facts);
    handled = true;
  }
  if (!handled) {
    if (intent !== 'unknown' && !Object.keys(facts).length
      && !HANDOFF_INTENTS.includes(intent)) {
      facts = await gatherFacts(intent, body, cleanPhone, settings, businessProfile);
    }
    if (facts.narcotic || facts.controlled) {
      intent = 'prescription'; confidence = 0.95; reason = 'narcotic_product';
    }
    if (HANDOFF_INTENTS.includes(intent)) {
      decision = 'handoff'; status = 'handoff';
      draftText = settings.wa_bot_handoff_behavior === 'silent'
        ? null : t.handoff(facts);
    } else if (intent === 'greeting') {
      draftText = t.greeting(facts);
    } else if (facts.clarification) {
      decision = 'clarification';
      draftText = intent === 'order_status'
        ? t.order_clarify(facts) : botProduct.productReply(facts, language);
      confidence = Math.min(confidence, 0.65);
    } else if (!facts.complete) {
      decision = 'handoff'; status = 'handoff';
      reason = facts.identity_mismatch ? 'order_identity_mismatch'
        : facts.error || 'fact_missing';
      draftText = settings.wa_bot_handoff_behavior === 'silent'
        ? null : t.handoff(facts);
    } else if (intent === 'shop_info') {
      draftText = t.shop_info(facts);
    } else if (intent === 'app_offer') {
      draftText = t.app_offer(facts);
    } else if (intent === 'delivery') {
      draftText = t.delivery(facts);
    } else if (intent === 'order_status') {
      const label = ORDER_STATUS_LABELS[facts.status]?.[language]
        || ORDER_STATUS_LABELS[facts.status]?.en || facts.status;
      facts.status_label = label;
      draftText = t.order_status(facts);
    }
  }
  if (draftText !== null && !String(draftText).trim()) {
    decision = 'handoff'; status = 'handoff'; reason = 'fact_missing';
    draftText = settings.wa_bot_handoff_behavior === 'silent'
      ? null : t.handoff(facts);
  }
  if (contextToSave) {
    contextToSave.language = language;
    contextToSave.context_key = providerId;
    facts.context_key = providerId;
    facts.context_summary = {
      last_product_ids: contextToSave.last_product_ids || [],
      pending_candidates: Boolean(contextToSave.pending_candidates),
      pending_order_stage: contextToSave.pending_order?.stage || null,
    };
  }

  // Optional model reword of a fact-locked template (safe drafts
  // only — never handoff/unsafe text). Any failure = template.
  let source = 'template';
  let modelName = null;
  if (draftText && decision === 'draft' && SAFE_AUTO_INTENTS.includes(intent)
    && facts.complete === true && settings.wa_bot_model_enabled) {
    try {
      const reworded = await botModel.reword({
        template: draftText, language, facts,
      });
      const verdict = validateReword(draftText, reworded, facts);
      if (verdict.ok) {
        draftText = reworded;
        source = 'model';
        modelName = botModel.MODEL.id;
      } else {
        source = 'model_fallback';
        await audit({ phone: cleanPhone, providerMessageId: providerId,
          event: 'model_reword_rejected', intent, language, facts,
          detail: { reason: verdict.reason }, actorUserId });
      }
    } catch (e) {
      source = 'model_fallback';
      await audit({ phone: cleanPhone, providerMessageId: providerId,
        event: 'model_unavailable_fallback', intent, language, facts,
        detail: { error: e.message }, actorUserId });
    }
  }

  const finalText = draftText ? withDisclosure(draftText, settings, language) : null;

  // Clickable product cards ride on the draft. Draft-approve staff
  // preview the exact cards; Approve sends the interactive payload.
  // Clarification cards auto-send only under Auto-send mode +
  // product tick (gate below); otherwise staff approve the draft.
  let cardPayload = null;
  const orderCollecting = Boolean(contextToSave?.pending_order
    && contextToSave.pending_order.stage !== 'select_product');
  if (finalText && ['product', 'product_order', 'product_demand'].includes(intent)
    && ['draft', 'clarification'].includes(decision)
    && !orderCollecting && !facts.demand_created) {
    cardPayload = botCards.buildProductCards(facts, language, {
      token: botCards.cardToken(providerId),
      fallbackText: finalText,
    });
  }
  if (cardPayload) {
    // No catalogue picture -> elegant generated name card (deep
    // green, white writing). Real image always wins; failure = no
    // image, never a blocked reply.
    await botCardImage.attachFullCardImages(cardPayload, {
      storeLabel: settings.store_name || 'City Pharmacy',
    });
    facts.cards = cardPayload;
    facts.card_token = cardPayload.token;
    if (!contextToSave) contextToSave = { ...context };
    const purpose = facts.pending_candidates?.purpose
      || (intent === 'product_order' ? 'order'
        : intent === 'product_demand' ? 'demand' : 'product');
    const sessions = [...(contextToSave.card_sessions
      || context.card_sessions || [])];
    sessions.push({
      token: cardPayload.token,
      product_ids: cardPayload.cards.map((c) => c.product_id),
      purpose,
      requested: facts.pending_candidates?.requested || null,
      language,
    });
    contextToSave.card_sessions = sessions.slice(-5);
    contextToSave.language = language;
    contextToSave.context_key = providerId;
  }
  if (context.pending_card_click_key && contextToSave
    && !(contextToSave.processed_card_clicks || [])
      .includes(context.pending_card_click_key)) {
    contextToSave.processed_card_clicks = [
      ...(contextToSave.processed_card_clicks
        || context.processed_card_clicks || []),
      context.pending_card_click_key,
    ].slice(-20);
    delete contextToSave.pending_card_click_key;
  }

  if (voiceMeta) facts.voice = voiceMeta;

  // Clarification choices are safe facts (candidate names only, no
  // quote until customer picks): in Auto-send mode + product tick
  // they send without staff permission (Malik 2026-12-25). Draft
  // remains for unsure/medical/prescription/complaint/unknown/order.
  const clarificationAuto = decision === 'clarification'
    && intent === 'product'
    && !facts.controlled && !facts.narcotic
    && Boolean(cardPayload?.cards?.length || facts.pending_candidates?.candidates?.length
      || facts.candidates?.length);
  // Auto-send gate: every condition, no exceptions.
  const autoToggle = {
    shop_info: settings.wa_bot_auto_shop_info,
    app_offer: settings.wa_bot_auto_app_offer,
    product: settings.wa_bot_auto_product,
    order_status: settings.wa_bot_auto_order_status,
    delivery: settings.wa_bot_auto_delivery,
  }[intent];
  const autoEligible = (decision === 'draft' || clarificationAuto)
    && SAFE_AUTO_INTENTS.includes(intent)
    && (facts.complete === true || clarificationAuto)
    && (confidence >= 0.8 || clarificationAuto)
    && settings.wa_bot_mode === 'auto'
    && bool(autoToggle)
    && Boolean(finalText)
    // Voice replies auto-send only with the voice tick AND a clear
    // transcript; otherwise staff approve the draft first.
    && (!voiceMeta || (bool(settings.wa_bot_auto_voice)
      && voiceMeta.confidence >= 0.6));

  let draftId;
  try {
    draftId = await insertDraft({
      provider_message_id: providerId, phone: cleanPhone,
      incoming_message_id: incomingMessageId,
      incoming_text: voiceMeta ? `[Voice note] ${body}` : body,
      intent, language, confidence, reason, facts,
      draft_text: finalText, status: autoEligible ? 'auto_sending' : status,
      source, model_name: modelName, simulated,
    });
  } catch (e) {
    if (e?.errno === 1062 || /UNIQUE/i.test(e?.message || '')) {
      const [[dup]] = await pool.query(
        'SELECT * FROM whatsapp_bot_drafts WHERE provider_message_id = ? LIMIT 1',
        [providerId]);
      return { ok: true, decision: 'duplicate', draft: dup ? presentDraft(dup) : null };
    }
    throw e;
  }
  await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
    event: decision === 'handoff' ? 'handoff_created'
      : decision === 'clarification' ? 'clarification_draft_created'
        : 'draft_created',
    intent, language, facts,
    detail: { confidence, reason, source, model: modelName, simulated },
    actorUserId });

  if (contextToSave) await saveBotContext(cleanPhone, contextToSave);
  if (!autoEligible) {
    return { ok: true, decision, draft: await getDraft(draftId) };
  }

  // Auto-send through the injected sender (real WhatsApp send path
  // in production, capturing sender in simulate/tests). Cards go
  // interactive; explicit unsupported falls back to numbered text.
  try {
    const { result, channel } = await sendBotReply({
      sender, phone: cleanPhone, text: finalText, cards: cardPayload, remoteJid,
      auditCtx: { draftId, phone: cleanPhone,
        providerMessageId: providerId, intent, language, facts, actorUserId },
    });
    if (!result || result.ok === false) {
      throw new Error(result?.message || result?.error || 'send_failed');
    }
    facts.sent_channel = channel;
    await pool.query(
      `UPDATE whatsapp_bot_drafts SET status = 'auto_sent', final_text = ?,
       sent_message_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [finalText, result.recorded_message_id || null, draftId]);
    await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
      event: 'auto_sent', intent, language, facts,
      detail: { source, model: modelName, simulated,
        channel: facts.sent_channel || 'text',
        card_token: cardPayload?.token || null,
        provider_sent_id: result.provider_message_id || null }, actorUserId });
    return { ok: true, decision: 'auto_sent', draft: await getDraft(draftId) };
  } catch (e) {
    // Send failed: keep as a human draft, never retry automatically.
    await pool.query(
      `UPDATE whatsapp_bot_drafts SET status = 'pending', error = ?,
       updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [String(e.message || e).slice(0, 500), draftId]);
    await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
      event: 'auto_send_failed_draft_kept', intent, language, facts,
      detail: { error: e.message, simulated }, actorUserId });
    return { ok: true, decision: 'draft', draft: await getDraft(draftId) };
  }
}

// ---- Prescription photo reading (Malik, 2026-12-25) ---------------------
// Customer sends a prescription photo/document; local PP-OCR reads
// it, medicines match Karobar products strictly, cards reply. Any
// uncertainty/controlled/dosage/unknown -> pharmacist handoff, no
// quote until pharmacist approves. Separate toggles, both default
// OFF: wa_bot_prescription_enabled (read photos at all) and
// wa_bot_auto_prescription (auto-send only when every line is
// high-confidence, non-controlled, no instructions).
async function runPrescriptionOcr({ imageBuffer, mediaMime, ocrLines }) {
  if (Array.isArray(ocrLines)) {
    return { lines: ocrLines, engine: 'injected', seconds: 0 };
  }
  const ocrEngine = require('./purchaseOcr/ocrEngine');
  if (!ocrEngine.modelsPresent()) {
    throw Object.assign(new Error('OCR models are not installed on this computer.'),
      { code: 'ocr_models_missing' });
  }
  const isPdf = mediaMime === 'application/pdf'
    || (imageBuffer && imageBuffer.slice(0, 5).toString() === '%PDF-');
  if (isPdf) {
    const text = ocrEngine.extractPdfText(imageBuffer);
    if (text && text.trim().length > 20) {
      return {
        lines: text.split(/\r?\n/).filter((x) => x.trim())
          .map((x) => ({ text: x.trim(), conf: 0.99 })),
        engine: 'pdf_text', seconds: 0,
      };
    }
    const images = await ocrEngine.extractPdfImages(imageBuffer);
    const all = [];
    let seconds = 0;
    for (const img of (images || []).slice(0, 3)) {
      const out = await ocrEngine.ocrImage(img);
      seconds += out.seconds || 0;
      all.push(...(out.lines || []));
    }
    return { lines: all, engine: 'pp-ocr-pdf', seconds };
  }
  let out = await ocrEngine.ocrImage(imageBuffer);
  let lines = out.lines || [];
  // Sideways phone photo: retry rotations when almost nothing read
  // or the read is garbled (low mean confidence) — a rotated
  // prescription still yields garbage boxes, so line count alone
  // is not enough (same lesson as purchase-invoice OCR).
  const score = (ls) => (ls.length
    ? ls.reduce((a, l) => a + (Number(l.conf) || 0), 0) : 0);
  const meanConf = lines.length ? score(lines) / lines.length : 0;
  if ((lines.length < 2 || meanConf < 0.8) && ocrEngine.rotateImage) {
    for (const deg of [90, -90, 180]) {
      try {
        const rotated = await ocrEngine.rotateImage(imageBuffer, deg);
        const retry = await ocrEngine.ocrImage(rotated);
        if (score(retry.lines || []) > score(lines)) {
          lines = retry.lines; out = retry;
        }
      } catch (_) {}
    }
  }
  return { lines, engine: 'pp-ocr', seconds: out.seconds || 0 };
}

async function buildPrescriptionCards(facts, language, providerId, settings, finalText) {
  const selected = (facts.products || [])
    .filter((p) => p.status === 'selected' && p.availability && p.price_text);
  const pendingCands = (facts.pending_candidates?.candidates || [])
    .filter((c) => !c.controlled && c.availability && c.price_text);
  if (!selected.length && !pendingCands.length) return null;
  const cardFacts = {
    products: [
      ...selected,
      ...pendingCands.map((c) => ({ ...c, status: 'selected' })),
    ],
    pending_candidates: null,
    clarification: false,
    controlled: false,
  };
  const payload = botCards.buildProductCards(cardFacts, language, {
    token: botCards.cardToken(providerId),
    fallbackText: finalText,
  });
  if (payload) {
    await botCardImage.attachFullCardImages(payload, {
      storeLabel: settings.store_name || 'City Pharmacy',
    });
  }
  return payload;
}

async function processPrescriptionMessage({
  phone, caption = '', providerMessageId = null, incomingMessageId = null,
  mediaPath = null, mediaMime = null, imageBuffer = null, ocrLines = null,
  accountType = 'unknown', sender = null, simulated = false,
  actorUserId = null, now = new Date(), remoteJid = null,
} = {}) {
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(0, 32);
  if (!cleanPhone) return { ok: false, decision: 'ignored_empty' };
  const settings = await loadSettings();
  const context = await getBotContext(cleanPhone);
  let language = detectLanguage(caption);
  if (language === 'en' && context.language && context.language !== 'en') {
    language = context.language;
  }
  const providerId = providerMessageId
    ? String(providerMessageId).slice(0, 160)
    : `rx-${crypto.createHash('sha256')
      .update(`${cleanPhone}|${incomingMessageId || ''}|${mediaPath || ''}`)
      .digest('hex').slice(0, 40)}`;
  const [[existing]] = await pool.query(
    'SELECT * FROM whatsapp_bot_drafts WHERE provider_message_id = ? LIMIT 1',
    [providerId]).catch(() => [[]]);
  if (existing) {
    await audit({ draftId: existing.id, phone: cleanPhone,
      providerMessageId: providerId, event: 'duplicate_ignored',
      intent: 'prescription_photo', language, actorUserId });
    return { ok: true, decision: 'duplicate', draft: presentDraft(existing) };
  }
  if (settings.wa_bot_kill_switch) return { ok: true, decision: 'kill_switch' };
  if (!settings.wa_bot_enabled) return { ok: true, decision: 'bot_disabled' };
  if (!settings.wa_bot_prescription_enabled) {
    await audit({ phone: cleanPhone, providerMessageId: providerId,
      event: 'prescription_disabled', intent: 'prescription_photo',
      language, actorUserId });
    return { ok: true, decision: 'prescription_disabled' };
  }
  if (accountType !== 'business') {
    await audit({ phone: cleanPhone, providerMessageId: providerId,
      event: 'business_gate_blocked', intent: 'prescription_photo',
      language, detail: { account_type: accountType }, actorUserId });
    return { ok: true, decision: 'business_gate', account_type: accountType };
  }

  const takeover = await isTakeover(cleanPhone);
  const cutoff = cutoffHourAgo(now);
  const [[perContact]] = await pool.query(
    `SELECT COUNT(*) AS c FROM whatsapp_bot_drafts
     WHERE phone = ? AND created_at >= ? AND status IN ('pending','handoff','auto_sent','approved_sent')`,
    [cleanPhone, cutoff]);
  const [[globalCount]] = await pool.query(
    `SELECT COUNT(*) AS c FROM whatsapp_bot_drafts
     WHERE created_at >= ? AND status IN ('pending','handoff','auto_sent','approved_sent')`,
    [cutoff]);
  const rateLimited = Number(perContact?.c || 0) >= settings.wa_bot_rate_per_contact_hour
    || Number(globalCount?.c || 0) >= settings.wa_bot_rate_global_hour;

  let facts;
  let ocrError = null;
  if (takeover || rateLimited) {
    facts = {
      protected_names: [], products: [], complete: false,
      prescription: {
        lines: [], medicine_line_count: 0, matched_count: 0,
        needs_human: true,
        reasons: [takeover ? 'human_takeover_active' : 'rate_limited'],
        all_high_confidence: false,
      },
    };
  } else {
    try {
      let buffer = imageBuffer;
      if (!buffer && !ocrLines && mediaPath) {
        const fs = require('fs');
        const path = require('path');
        const whatsappAgent = require('./whatsappAgent');
        const storageDir = whatsappAgent.getAgentStorageDir();
        const resolved = path.resolve(storageDir, mediaPath);
        const mediaRoot = path.resolve(storageDir, 'media');
        if (!resolved.startsWith(mediaRoot + path.sep)) {
          throw Object.assign(new Error('Invalid media path.'), { code: 'bad_media_path' });
        }
        buffer = fs.readFileSync(resolved);
      }
      if (!buffer && !ocrLines) {
        throw Object.assign(new Error('Prescription image file is not available.'),
          { code: 'media_missing' });
      }
      const ocr = await runPrescriptionOcr({
        imageBuffer: buffer, mediaMime, ocrLines,
      });
      facts = await botRx.analyzePrescription(pool, {
        ocrLines: ocr.lines, settings, moneyFn: money,
        offerText: await offerTextFor(settings),
      });
      facts.prescription.ocr_engine = ocr.engine;
      facts.prescription.ocr_seconds = ocr.seconds;
      facts.prescription.ocr_line_count = (ocr.lines || []).length;
    } catch (e) {
      ocrError = e;
      facts = {
        protected_names: [], products: [], complete: false,
        prescription: {
          lines: [], medicine_line_count: 0, matched_count: 0,
          needs_human: true, reasons: ['ocr_unavailable'],
          all_high_confidence: false, ocr_error: e.message,
        },
      };
    }
  }
  facts.prescription.image_message_id = incomingMessageId || null;
  facts.prescription.media_path = mediaPath || null;
  facts.prescription.media_mime = mediaMime || null;
  facts.prescription.caption = String(caption || '').slice(0, 500) || null;

  const rx = facts.prescription;
  const needsHuman = rx.needs_human;
  const draftText = withDisclosure(
    botRx.prescriptionReply(facts, language), settings, language);
  const cardPayload = takeover || rateLimited ? null
    : await buildPrescriptionCards(facts, language, providerId, settings, draftText);
  if (cardPayload) {
    facts.cards = cardPayload;
    facts.card_token = cardPayload.token;
  }
  const confidence = rx.all_high_confidence ? 0.95
    : rx.matched_count > 0 ? 0.7 : 0.4;
  const reason = needsHuman ? rx.reasons.join(',') : 'prescription_read_clearly';
  const autoEligible = !needsHuman && rx.all_high_confidence
    && facts.complete === true
    && settings.wa_bot_mode === 'auto'
    && bool(settings.wa_bot_auto_prescription)
    && Boolean(cardPayload);
  const status = takeover || needsHuman ? 'handoff'
    : rateLimited ? 'rate_limited' : 'pending';

  let draftId;
  try {
    draftId = await insertDraft({
      provider_message_id: providerId, phone: cleanPhone,
      incoming_message_id: incomingMessageId,
      incoming_text: caption ? String(caption).slice(0, 1000)
        : '[Prescription photo]',
      intent: 'prescription_photo', language, confidence, reason,
      facts, draft_text: draftText,
      status: autoEligible ? 'auto_sending' : status,
      source: 'prescription_ocr', simulated,
      error: ocrError ? String(ocrError.message).slice(0, 500) : null,
    });
  } catch (e) {
    if (e?.errno === 1062 || /UNIQUE/i.test(e?.message || '')) {
      const [[dup]] = await pool.query(
        'SELECT * FROM whatsapp_bot_drafts WHERE provider_message_id = ? LIMIT 1',
        [providerId]);
      return { ok: true, decision: 'duplicate', draft: dup ? presentDraft(dup) : null };
    }
    throw e;
  }
  await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
    event: needsHuman ? 'prescription_handoff_created' : 'prescription_draft_created',
    intent: 'prescription_photo', language, facts,
    detail: { reasons: rx.reasons, matched: rx.matched_count,
      medicine_lines: rx.medicine_line_count, simulated,
      ocr_engine: rx.ocr_engine || null }, actorUserId });

  // Card session so taps on prescription cards resolve in this chat;
  // order taps still go through human-confirmed order collection.
  if (cardPayload) {
    const sessions = [...(context.card_sessions || [])];
    sessions.push({
      token: cardPayload.token,
      product_ids: cardPayload.cards.map((c) => c.product_id),
      purpose: 'product', requested: null, language,
    });
    await saveBotContext(cleanPhone, {
      ...context, language, context_key: providerId,
      last_product_ids: facts.last_product_ids || [],
      card_sessions: sessions.slice(-5),
    });
  }

  if (autoEligible) {
    try {
      const { result, channel } = await sendBotReply({
        sender, phone: cleanPhone, text: draftText, cards: cardPayload, remoteJid,
        auditCtx: { draftId, phone: cleanPhone, providerMessageId: providerId,
          intent: 'prescription_photo', language, facts, actorUserId },
      });
      if (!result || result.ok === false) {
        throw new Error(result?.message || result?.error || 'send_failed');
      }
      facts.sent_channel = channel;
      await pool.query(
        `UPDATE whatsapp_bot_drafts SET status = 'auto_sent', final_text = ?,
         sent_message_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [draftText, result.recorded_message_id || null, draftId]);
      await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
        event: 'prescription_auto_sent', intent: 'prescription_photo',
        language, facts, detail: { channel, simulated }, actorUserId });
      return { ok: true, decision: 'auto_sent', draft: await getDraft(draftId) };
    } catch (e) {
      await pool.query(
        `UPDATE whatsapp_bot_drafts SET status = 'pending', error = ?,
         updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [String(e.message || e).slice(0, 500), draftId]);
      await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
        event: 'auto_send_failed_draft_kept', intent: 'prescription_photo',
        language, facts, detail: { error: e.message, simulated }, actorUserId });
      return { ok: true, decision: 'draft', draft: await getDraft(draftId) };
    }
  }

  // Auto mode acknowledgement: customer hears back immediately that
  // the pharmacist is checking; medicines/prices still wait for the
  // pharmacist-approved draft. Draft mode sends nothing by itself.
  if (settings.wa_bot_mode === 'auto' && !takeover && !rateLimited) {
    try {
      const ack = withDisclosure(botRx.acknowledgement(language), settings, language);
      const { result } = await sendBotReply({
        sender, phone: cleanPhone, text: ack, cards: null, remoteJid,
        auditCtx: { draftId, phone: cleanPhone, providerMessageId: providerId,
          intent: 'prescription_photo', language, facts, actorUserId },
      });
      if (result && result.ok !== false) {
        facts.acknowledgement_sent = true;
        await pool.query(
          'UPDATE whatsapp_bot_drafts SET facts_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
          [JSON.stringify(facts), draftId]);
        await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
          event: 'prescription_acknowledgement_sent',
          intent: 'prescription_photo', language, facts,
          detail: { simulated }, actorUserId });
      }
    } catch (e) {
      await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
        event: 'prescription_acknowledgement_failed',
        intent: 'prescription_photo', language, facts,
        detail: { error: e.message, simulated }, actorUserId });
    }
  }
  return {
    ok: true,
    decision: needsHuman || takeover ? 'handoff' : 'draft',
    draft: await getDraft(draftId),
  };
}

// Pharmacist edits extracted lines before approving: remove a line,
// set the correct product for a line, or add a product the OCR
// missed. Rebuilds facts/text/cards; controlled products stay
// unquoted and keep the draft in handoff.
async function updatePrescriptionDraft(id, {
  lines = [], addProductIds = [], actorUserId = null,
} = {}) {
  await ensureBotSchema();
  const draft = await getDraft(id);
  if (!draft) throw Object.assign(new Error('Draft not found.'), { status: 404 });
  if (draft.intent !== 'prescription_photo') {
    throw Object.assign(new Error('This draft is not a prescription draft.'),
      { status: 422 });
  }
  if (!['pending', 'handoff'].includes(draft.status)) {
    throw Object.assign(new Error(`This draft is already ${draft.status}.`),
      { status: 409 });
  }
  const settings = await loadSettings();
  const facts = draft.facts || {};
  const rx = facts.prescription || { lines: [] };
  const rxLines = (rx.lines || []).map((l) => ({ ...l }));
  for (const edit of lines || []) {
    const idx = Number(edit.index);
    if (!rxLines[idx]) continue;
    if (edit.remove) {
      rxLines[idx].status = 'removed_by_pharmacist';
      rxLines[idx].product_id = null;
      rxLines[idx].candidates = [];
      continue;
    }
    if (edit.product_id) {
      const row = await botProduct.fetchProduct(pool, edit.product_id);
      if (!row) {
        throw Object.assign(new Error(`Product ${edit.product_id} not found.`),
          { status: 422 });
      }
      rxLines[idx].product_id = Number(row.id);
      rxLines[idx].product_name = String(row.name || '').trim();
      rxLines[idx].candidates = [];
      rxLines[idx].status = botProduct.isControlled(row)
        ? 'controlled' : 'matched';
      rxLines[idx].reason = botProduct.isControlled(row)
        ? 'controlled_medicine' : 'pharmacist_confirmed';
      rxLines[idx].pharmacist_confirmed = true;
    }
  }
  for (const pid of addProductIds || []) {
    const row = await botProduct.fetchProduct(pool, pid);
    if (!row) {
      throw Object.assign(new Error(`Product ${pid} not found.`), { status: 422 });
    }
    rxLines.push({
      raw_text: '(added by pharmacist)', ocr_confidence: null,
      query: String(row.name || '').trim(), quantity: null,
      quantity_unit: null, duration: null, dosage_instruction: false,
      status: botProduct.isControlled(row) ? 'controlled' : 'matched',
      product_id: Number(row.id),
      product_name: String(row.name || '').trim(),
      candidates: [],
      reason: botProduct.isControlled(row)
        ? 'controlled_medicine' : 'pharmacist_added',
      pharmacist_confirmed: true,
    });
  }
  // Rebuild product facts from the surviving matched lines.
  const products = [];
  for (const l of rxLines) {
    if (l.status === 'matched' && l.product_id) {
      const row = await botProduct.fetchProduct(pool, l.product_id);
      if (!row) continue;
      const fact = await botProduct.productFact(pool, row, settings, money, {});
      fact.status = fact.controlled ? 'controlled' : 'selected';
      fact.query = l.query;
      if (l.quantity) {
        fact.prescription_quantity = l.quantity;
        fact.prescription_quantity_unit = l.quantity_unit;
      }
      products.push(fact);
      if (fact.controlled) l.status = 'controlled';
    } else if (l.status === 'ambiguous' && l.candidates?.length) {
      products.push({
        status: 'ambiguous', query: l.query, candidates: l.candidates,
      });
    } else if (l.status === 'unknown') {
      products.push({ status: 'unmatched', query: l.query });
    }
  }
  const reasons = [];
  for (const l of rxLines) {
    if (l.status === 'controlled') reasons.push('controlled_medicine');
    else if (l.status === 'ambiguous') reasons.push('ambiguous_line');
    else if (l.status === 'unknown') reasons.push('unknown_medicine');
    else if (l.status === 'uncertain') reasons.push('uncertain_line');
    else if (l.status === 'unreadable') reasons.push('unreadable_line');
    else if (l.status === 'instruction') reasons.push('dosage_instruction');
    else if (l.status === 'matched' && l.dosage_instruction
      && !l.pharmacist_confirmed) reasons.push('dosage_instruction');
  }
  const selected = products.filter((p) => p.status === 'selected');
  if (selected.some((p) => !p.price_text)) reasons.push('price_missing');
  if (!rxLines.some((l) => ['matched', 'controlled', 'ambiguous',
    'unknown', 'uncertain', 'unreadable'].includes(l.status))) {
    reasons.push('no_medicine_read');
  }
  const uniqReasons = [...new Set(reasons)];
  facts.products = products;
  facts.pending_candidates = null;
  facts.clarification = false;
  facts.controlled = rxLines.some((l) => l.status === 'controlled');
  facts.complete = uniqReasons.length === 0 && selected.length > 0
    && selected.every((p) => p.complete);
  facts.partial = uniqReasons.length > 0;
  facts.last_product_ids = selected.map((p) => p.product_id);
  facts.protected_names = selected.map((p) => p.product_name);
  facts.prescription = {
    ...rx, lines: rxLines,
    medicine_line_count: rxLines.filter(
      (l) => !['header', 'ignored', 'removed_by_pharmacist'].includes(l.status)).length,
    matched_count: rxLines.filter((l) => l.status === 'matched').length,
    needs_human: uniqReasons.length > 0,
    reasons: uniqReasons,
    all_high_confidence: uniqReasons.length === 0
      && rxLines.some((l) => l.status === 'matched'),
    pharmacist_edited: true,
  };
  const draftText = withDisclosure(
    botRx.prescriptionReply(facts, draft.language), settings, draft.language);
  const cardPayload = await buildPrescriptionCards(
    facts, draft.language, draft.provider_message_id, settings, draftText);
  if (cardPayload) {
    facts.cards = cardPayload;
    facts.card_token = cardPayload.token;
  } else {
    delete facts.cards;
    delete facts.card_token;
  }
  const status = facts.prescription.needs_human ? 'handoff' : 'pending';
  await pool.query(
    `UPDATE whatsapp_bot_drafts SET facts_json = ?, draft_text = ?,
     status = ?, reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [JSON.stringify(facts), draftText, status,
      uniqReasons.join(',') || 'prescription_read_clearly', id]);
  await audit({ draftId: id, phone: draft.phone,
    providerMessageId: draft.provider_message_id,
    event: 'prescription_lines_edited', intent: 'prescription_photo',
    language: draft.language, facts,
    detail: { reasons: uniqReasons }, actorUserId });
  if (cardPayload) {
    const context = await getBotContext(draft.phone);
    const sessions = [...(context.card_sessions || [])];
    sessions.push({
      token: cardPayload.token,
      product_ids: cardPayload.cards.map((c) => c.product_id),
      purpose: 'product', requested: null, language: draft.language,
    });
    await saveBotContext(draft.phone, {
      ...context, language: draft.language,
      last_product_ids: facts.last_product_ids,
      card_sessions: sessions.slice(-5),
    });
  }
  return getDraft(id);
}

async function approveDraft(id, { text = null, accountType = 'unknown',
  sender = null, actorUserId = null } = {}) {
  await ensureBotSchema();
  const draft = await getDraft(id);
  if (!draft) throw Object.assign(new Error('Draft not found.'), { status: 404 });
  if (!['pending', 'handoff'].includes(draft.status)) {
    throw Object.assign(new Error(`This draft is already ${draft.status}.`),
      { status: 409 });
  }
  const settings = await loadSettings();
  if (settings.wa_bot_kill_switch) {
    throw Object.assign(new Error(
      'The bot kill switch is ON. Turn it off in WhatsApp Settings, or reply manually in the chat.'),
    { status: 409 });
  }
  if (accountType !== 'business') {
    throw Object.assign(new Error(
      'WhatsApp Business is not confirmed for the linked number, so the bot cannot send. Link a WhatsApp Business account first.'),
    { status: 409 });
  }
  const finalText = String(text || draft.draft_text || '').trim();
  if (!finalText) {
    throw Object.assign(new Error(
      'This handoff has no reply text. Reply manually in the chat, then reject this draft.'),
    { status: 422 });
  }
  const edited = finalText !== String(draft.draft_text || '').trim();
  // Unedited approval sends the exact previewed cards; an edited
  // reply is staff wording, so it goes as plain text only.
  const cards = edited ? null : (draft.facts?.cards || null);
  // Prescription handoff drafts carry acknowledgement wording; the
  // pharmacist's approval is what releases the medicine list +
  // cards, so unedited approval sends the approved list wording.
  let sendText = finalText;
  if (!edited && draft.intent === 'prescription_photo' && cards) {
    sendText = withDisclosure(
      botRx.prescriptionReply(draft.facts || {}, draft.language,
        { pharmacistApproved: true }),
      settings, draft.language);
  }
  let result; let channel = 'text';
  let remoteJid = null;
  try {
    const [[msg]] = await pool.query(
      'SELECT remote_jid FROM whatsapp_messages WHERE id = ? LIMIT 1',
      [draft.incoming_message_id || 0]).catch(() => [[]]);
    remoteJid = msg?.remote_jid || null;
    if (!remoteJid) {
      const [[contact]] = await pool.query(
        'SELECT remote_jid FROM whatsapp_contacts WHERE phone = ? LIMIT 1',
        [draft.phone]).catch(() => [[]]);
      remoteJid = contact?.remote_jid || null;
    }
  } catch (_) { remoteJid = null; }
  if (!/^\d+@(lid|s\.whatsapp\.net)$/.test(String(remoteJid || ''))) remoteJid = null;
  try {
    ({ result, channel } = await sendBotReply({
      sender, phone: draft.phone, text: sendText, cards, remoteJid,
      auditCtx: { draftId: draft.id, phone: draft.phone,
        providerMessageId: draft.provider_message_id,
        intent: draft.intent, language: draft.language,
        facts: draft.facts, actorUserId },
    }));
  } catch (e) {
    result = { ok: false, message: e.message };
  }
  if (!result || result.ok === false) {
    await audit({ draftId: draft.id, phone: draft.phone,
      providerMessageId: draft.provider_message_id,
      event: 'approve_send_failed', intent: draft.intent,
      language: draft.language, facts: draft.facts,
      detail: { error: result?.message || result?.error || 'send_failed' },
      actorUserId });
    throw Object.assign(new Error(
      result?.message || 'WhatsApp send failed. The draft is kept for retry.'),
    { status: 502 });
  }
  await pool.query(
    `UPDATE whatsapp_bot_drafts SET status = 'approved_sent', final_text = ?,
     sent_message_id = ?, decided_by = ?, decided_at = CURRENT_TIMESTAMP,
     updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [sendText, result.recorded_message_id || null, actorUserId || null, id]);
  await audit({ draftId: draft.id, phone: draft.phone,
    providerMessageId: draft.provider_message_id,
    event: edited ? 'draft_edited_and_approved' : 'draft_approved',
    intent: draft.intent, language: draft.language, facts: draft.facts,
    detail: { source: draft.source, model: draft.model_name, channel,
      card_token: cards?.token || null,
      provider_sent_id: result.provider_message_id || null }, actorUserId });
  return getDraft(id);
}

async function rejectDraft(id, { actorUserId = null } = {}) {
  await ensureBotSchema();
  const draft = await getDraft(id);
  if (!draft) throw Object.assign(new Error('Draft not found.'), { status: 404 });
  if (!['pending', 'handoff'].includes(draft.status)) {
    throw Object.assign(new Error(`This draft is already ${draft.status}.`),
      { status: 409 });
  }
  await pool.query(
    `UPDATE whatsapp_bot_drafts SET status = 'rejected', decided_by = ?,
     decided_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [actorUserId || null, id]);
  await clearBotPending(draft.phone, draft.facts?.context_key || null);
  await audit({ draftId: draft.id, phone: draft.phone,
    providerMessageId: draft.provider_message_id, event: 'draft_rejected',
    intent: draft.intent, language: draft.language, facts: draft.facts,
    actorUserId });
  return getDraft(id);
}

async function takeoverDraft(id, { actorUserId = null } = {}) {
  const draft = await getDraft(id);
  if (!draft) throw Object.assign(new Error('Draft not found.'), { status: 404 });
  await setTakeover(draft.phone, true, actorUserId);
  await clearBotPending(draft.phone);
  if (['pending', 'handoff'].includes(draft.status)) {
    await pool.query(
      `UPDATE whatsapp_bot_drafts SET status = 'handoff', reason = 'human_takeover',
       decided_by = ?, decided_at = CURRENT_TIMESTAMP,
       updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [actorUserId || null, id]);
  }
  await audit({ draftId: draft.id, phone: draft.phone,
    providerMessageId: draft.provider_message_id, event: 'draft_human_takeover',
    intent: draft.intent, language: draft.language, facts: draft.facts,
    actorUserId });
  return getDraft(id);
}


// Voice notes (2026-12-25): transcribe locally, then run the exact
// same intent/product/card/draft/auto path as typed text. Unclear,
// noisy or unsupported notes become a person-must-help handoff with
// the transcript (if any) for staff — never an invented product.
// Gates mirror prescription: bot ON, voice tick ON (default OFF),
// kill switch, Business account, dedupe, takeover, rate limits are
// enforced inside processMessage for the transcript path; the
// handoff path inserts its own draft.
async function processVoiceMessage({
  phone, providerMessageId = null, incomingMessageId = null,
  mediaPath = null, mediaMime = null, audioBuffer = null,
  transcriptOverride = null,
  accountType = 'unknown', sender = null, simulated = false,
  actorUserId = null, now = new Date(), remoteJid = null,
} = {}) {
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(0, 32);
  if (!cleanPhone) return { ok: false, decision: 'ignored_empty' };
  const settings = await loadSettings();
  const providerId = providerMessageId
    ? String(providerMessageId).slice(0, 160)
    : `voice-${crypto.createHash('sha256')
      .update(`${cleanPhone}|${incomingMessageId || ''}|${mediaPath || ''}`)
      .digest('hex').slice(0, 40)}`;
  const [[existing]] = await pool.query(
    'SELECT * FROM whatsapp_bot_drafts WHERE provider_message_id = ? LIMIT 1',
    [providerId]).catch(() => [[]]);
  if (existing) {
    await audit({ draftId: existing.id, phone: cleanPhone,
      providerMessageId: providerId, event: 'duplicate_ignored',
      intent: existing.intent, actorUserId });
    return { ok: true, decision: 'duplicate', draft: presentDraft(existing) };
  }
  if (settings.wa_bot_kill_switch) return { ok: true, decision: 'kill_switch' };
  if (!settings.wa_bot_enabled) return { ok: true, decision: 'bot_disabled' };
  if (!settings.wa_bot_voice_enabled) {
    await audit({ phone: cleanPhone, providerMessageId: providerId,
      event: 'voice_disabled', intent: 'voice_note', actorUserId });
    return { ok: true, decision: 'voice_disabled' };
  }
  if (accountType !== 'business') {
    await audit({ phone: cleanPhone, providerMessageId: providerId,
      event: 'business_gate_blocked', intent: 'voice_note',
      detail: { account_type: accountType }, actorUserId });
    return { ok: true, decision: 'business_gate', account_type: accountType };
  }

  let heard = null;
  let hearError = null;
  try {
    if (transcriptOverride) {
      heard = transcriptOverride;
    } else {
      let buffer = audioBuffer;
      if (!buffer && mediaPath) {
        const fs = require('fs');
        const path = require('path');
        const whatsappAgent = require('./whatsappAgent');
        const storageDir = whatsappAgent.getAgentStorageDir();
        const resolved = path.resolve(storageDir, mediaPath);
        const mediaRoot = path.resolve(storageDir, 'media');
        if (!resolved.startsWith(mediaRoot + path.sep)) {
          throw Object.assign(new Error('Invalid media path.'), { code: 'bad_media_path' });
        }
        buffer = fs.readFileSync(resolved);
      }
      if (!buffer) {
        throw Object.assign(new Error('Voice note file is not available.'),
          { code: 'media_missing' });
      }
      heard = await botVoice.transcribe({ buffer, mime: mediaMime });
    }
  } catch (e) {
    hearError = e;
  }

  const transcript = String(heard?.text || '').trim();
  const confidence = Number(heard?.confidence || 0);
  const meaningful = botProduct.meaningfulTokens(
    botProduct.cleanSegment(transcript));
  const unclear = Boolean(hearError) || !transcript
    || meaningful.length < 1 || confidence < 0.45;

  await audit({ phone: cleanPhone, providerMessageId: providerId,
    event: hearError ? 'voice_transcribe_failed' : 'voice_transcribed',
    intent: 'voice_note',
    detail: {
      transcript: transcript.slice(0, 500) || null,
      confidence: Math.round(confidence * 1000) / 1000,
      language: heard?.language || null,
      seconds: heard?.seconds ?? null,
      transcribe_seconds: heard?.transcribeSeconds ?? null,
      model: heard?.model || null,
      error: hearError ? hearError.message : null,
      error_code: hearError?.code || null,
    }, actorUserId });

  if (unclear) {
    const context = await getBotContext(cleanPhone);
    const language = detectLanguage(transcript)
      || context.language || 'en';
    const t = T[language] || T.en;
    const facts = {
      protected_names: [], products: [], complete: false,
      voice: {
        transcript: transcript || null,
        confidence: Math.round(confidence * 1000) / 1000,
        language: heard?.language || null,
        seconds: heard?.seconds ?? null,
        unclear: true,
        error: hearError ? hearError.message : null,
        error_code: hearError?.code || null,
      },
    };
    const draftText = settings.wa_bot_handoff_behavior === 'silent'
      ? null : withDisclosure(t.handoff(facts), settings, language);
    const draftId = await insertDraft({
      provider_message_id: providerId, phone: cleanPhone,
      incoming_message_id: incomingMessageId,
      incoming_text: transcript ? `[Voice note] ${transcript}`
        : '[Voice note — could not be heard clearly]',
      intent: 'voice_note', language,
      confidence: Math.min(confidence, 0.44),
      reason: hearError ? `voice_${hearError.code || 'failed'}`
        : 'voice_unclear',
      facts, draft_text: draftText, status: 'handoff', simulated,
    });
    await audit({ draftId, phone: cleanPhone, providerMessageId: providerId,
      event: 'handoff_created', intent: 'voice_note', language, facts,
      detail: { reason: 'voice_unclear' }, actorUserId });
    return { ok: true, decision: 'handoff', draft: await getDraft(draftId),
      transcript, confidence };
  }

  const out = await processMessage({
    phone: cleanPhone, text: transcript,
    providerMessageId: providerId, incomingMessageId,
    accountType, sender, simulated, actorUserId, now, remoteJid,
    voiceMeta: {
      transcript,
      confidence: Math.round(confidence * 1000) / 1000,
      language: heard?.language || null,
      seconds: heard?.seconds ?? null,
      transcribe_seconds: heard?.transcribeSeconds ?? null,
      model: heard?.model || null,
    },
  });
  return { ...out, transcript, confidence };
}

async function botStatus(accountType = 'unknown') {
  const settings = await loadSettings();
  let pending = 0; let handoffs = 0; let takeovers = 0;
  try {
    const [[p]] = await pool.query(
      "SELECT COUNT(*) AS c FROM whatsapp_bot_drafts WHERE status = 'pending'");
    const [[h]] = await pool.query(
      "SELECT COUNT(*) AS c FROM whatsapp_bot_drafts WHERE status = 'handoff'");
    const [[tk]] = await pool.query(
      'SELECT COUNT(*) AS c FROM whatsapp_bot_conversations WHERE human_takeover = 1');
    pending = Number(p?.c || 0); handoffs = Number(h?.c || 0);
    takeovers = Number(tk?.c || 0);
  } catch (_) {}
  return {
    enabled: bool(settings.wa_bot_enabled),
    kill_switch: bool(settings.wa_bot_kill_switch),
    mode: settings.wa_bot_mode,
    account_type: accountType,
    business_ok: accountType === 'business',
    pending_drafts: pending,
    handoffs,
    human_takeovers: takeovers,
    model: botModel.status(settings.wa_bot_model_enabled),
    voice: botVoice.status(settings.wa_bot_voice_enabled),
    settings: {
      wa_bot_enabled: settings.wa_bot_enabled,
      wa_bot_kill_switch: settings.wa_bot_kill_switch,
      wa_bot_mode: settings.wa_bot_mode,
      wa_bot_model_enabled: settings.wa_bot_model_enabled,
      wa_bot_auto_shop_info: settings.wa_bot_auto_shop_info,
      wa_bot_auto_app_offer: settings.wa_bot_auto_app_offer,
      wa_bot_auto_product: settings.wa_bot_auto_product,
      wa_bot_auto_order_status: settings.wa_bot_auto_order_status,
      wa_bot_auto_delivery: settings.wa_bot_auto_delivery,
      wa_bot_prescription_enabled: settings.wa_bot_prescription_enabled,
      wa_bot_auto_prescription: settings.wa_bot_auto_prescription,
      wa_bot_voice_enabled: settings.wa_bot_voice_enabled,
      wa_bot_auto_voice: settings.wa_bot_auto_voice,
      wa_bot_disclosure_enabled: settings.wa_bot_disclosure_enabled,
      wa_bot_disclosure_text: settings.wa_bot_disclosure_text,
      wa_bot_handoff_behavior: settings.wa_bot_handoff_behavior,
      wa_bot_rate_per_contact_hour: settings.wa_bot_rate_per_contact_hour,
      wa_bot_rate_global_hour: settings.wa_bot_rate_global_hour,
      wa_bot_shop_hours: settings.wa_bot_shop_hours,
      wa_bot_app_download_url: settings.wa_bot_app_download_url,
      wa_bot_app_offer_text: settings.wa_bot_app_offer_text,
      wa_bot_delivery_info: settings.wa_bot_delivery_info,
    },
  };
}

module.exports = {
  BOT_SETTING_COLUMNS, BOT_DEFAULTS, SAFE_AUTO_INTENTS, HANDOFF_INTENTS,
  normalizeSettings, ensureBotSchema, loadSettings, detectLanguage,
  classifyIntent, gatherFacts, validateReword, processMessage,
  approveDraft, rejectDraft, takeoverDraft, setTakeover, isTakeover,
  listDrafts, getDraft, botStatus, audit, money, getBotContext, saveBotContext,
  processPrescriptionMessage, updatePrescriptionDraft, processVoiceMessage,
  sendBotReply,
};
