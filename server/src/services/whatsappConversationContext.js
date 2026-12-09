// WhatsApp conversation follow-up context — deterministic only
// (Phase 2.1 Phase B1, 2026-12-09). NO AI, NO fuzzy matching, NO
// synonyms, NO transliteration beyond the small bounded number-word
// dictionaries below.
//
// Problem (Malik, 2026-12-09): a customer asked "Panadol 500mg", the
// engine identified PANADOL TABLET 500MG and quoted stock + unit price,
// then the customer asked "One pack price?" and the engine searched the
// word "one" as a new product. This module remembers the last
// UNAMBIGUOUSLY identified product per contact so follow-up questions
// ("One pack price?", "2 packs price?", "1 pack kitne ka hai?") are
// answered about THAT product instead of being re-matched as new
// product inquiries.
//
// Two parts, both deterministic:
//   1. Context store (whatsapp_conversation_context, durable SQLite /
//      MySQL row per phone): product id + name snapshot, last inquiry
//      epoch, expiry epoch. One row per (shop_id, phone) — context is
//      isolated per contact and never shared between customers.
//   2. Follow-up recogniser (parseFollowUp, pure): a message is a
//      follow-up ONLY when every token belongs to a closed vocabulary
//      (numbers, pack/unit words, price/availability words, question
//      filler). Any other token — a product name, a strength, an
//      unrelated word — means "not a follow-up" and the normal
//      product-matching pipeline runs instead. No catalogue lookup is
//      involved in this decision, so a follow-up can never accidentally
//      match a product.
//
// Context lifecycle:
//   - Established ONLY after an unambiguous product match (the engine
//     calls setContext right after selecting a product; ambiguous /
//     unsafe / unmatched results never establish context — the R6 rule
//     is preserved: availability or price never picks a variant).
//   - A newly identified product REPLACES the previous context
//     (upsert on (shop_id, phone)).
//   - A follow-up use refreshes the window (touchContext): the TTL is
//     sliding inactivity, not wall-clock since first mention.
//   - Expired rows are deleted lazily on read (getContext) and never
//     answer a follow-up; the engine then asks the customer to name
//     the product again.
//   - A stored product that no longer exists in `products` is invalid:
//     the engine clears the row and asks for the product again.
//   - clearContext is also wired to the LID-merge contact delete in
//     routes/whatsapp.js, so a deleted contact never leaves a live
//     context row behind.
//
// Timestamps are EPOCH SECONDS (INTEGER), never DATETIME strings: the
// stock/pricing adapters already disagree about CURDATE() vs UTC around
// midnight on MySQL, and an epoch comparison cannot. CURRENT_TIMESTAMP
// is used only for the audit columns (created_at / updated_at).
//
// Requiring this module starts NOTHING (no timers, no sends). All
// functions take a mysql2-style pool (the SQLite shim included).
'use strict';

const { normalizeInquiry } = require('./whatsappProductMatch');

// Context lives this long after the last relevant inquiry (inactivity
// window, sliding: every identified product or answered follow-up
// refreshes it). 30 minutes: long enough for a real back-and-forth
// ("Panadol 500mg" -> "One pack price?" -> "What about two packs?"),
// short enough that a stale product cannot surprise a customer who
// returns hours later. One named constant — Malik can adjust it here
// and the engine, store and tests all follow.
const CONTEXT_TTL_SECONDS = 30 * 60;

function nowEpoch() {
  return Math.floor(Date.now() / 1000);
}

function toRow(r) {
  if (!r) return null;
  return {
    shop_id: Number(r.shop_id),
    phone: String(r.phone),
    product_id: Number(r.product_id),
    product_name: String(r.product_name ?? ''),
    last_inquiry_at: Number(r.last_inquiry_at),
    expires_at: Number(r.expires_at),
    created_at: r.created_at ?? null,
    updated_at: r.updated_at ?? null,
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

// Read the live (unexpired) context for a phone, or null. An expired row
// is deleted lazily and returns null — callers treat "no context" and
// "expired context" identically (ask the customer to name the product).
// A missing table (a DB the B1 migration has not touched yet) is also
// null, never a throw: the engine then asks for the product instead of
// failing the whole job for a store it can live without.
async function getContext(pool, phone, now = nowEpoch()) {
  try {
    const [rows] = await pool.query(
      'SELECT shop_id, phone, product_id, product_name, last_inquiry_at, expires_at, created_at, updated_at ' +
      'FROM whatsapp_conversation_context WHERE shop_id = 1 AND phone = ? LIMIT 1',
      [String(phone)],
    );
    const row = toRow(rows?.[0]);
    if (!row) return null;
    if (Number(row.expires_at) <= Number(now)) {
      try {
        await pool.query(
          'DELETE FROM whatsapp_conversation_context WHERE shop_id = 1 AND phone = ? AND expires_at <= ?',
          [String(phone), Number(now)],
        );
      } catch { /* best-effort cleanup; the row is expired either way */ }
      return null;
    }
    return row;
  } catch (e) {
    console.error('[whatsapp-context] getContext failed:', e?.message || e);
    return null;
  }
}

// Establish (or replace) the context for a phone after an unambiguous
// product match. Upsert on (shop_id, phone): a newly identified product
// replaces the previous one. Throws on DB failure — the engine calls
// this best-effort (a store failure must never lose the customer's
// reply), so the throw is the caller's to swallow, never silent here.
async function setContext(pool, phone, product, now = nowEpoch()) {
  if (!product || product.id === null || product.id === undefined) {
    throw new TypeError('setContext requires a product with an id');
  }
  const at = Number(now);
  await pool.query(
    'INSERT INTO whatsapp_conversation_context ' +
    '(shop_id, phone, product_id, product_name, last_inquiry_at, expires_at) VALUES (1, ?, ?, ?, ?, ?) ' +
    'ON DUPLICATE KEY UPDATE product_id = VALUES(product_id), product_name = VALUES(product_name), ' +
    'last_inquiry_at = VALUES(last_inquiry_at), expires_at = VALUES(expires_at), updated_at = CURRENT_TIMESTAMP',
    [String(phone), Number(product.id), String(product.name ?? ''), at, at + CONTEXT_TTL_SECONDS],
  );
}

// Refresh the window after a follow-up was answered about this product.
// Only live rows are touched; an expired row stays expired (getContext
// deletes it on the next read). last_inquiry_at moves to the follow-up
// time: it is the last RELEVANT inquiry about this product, not the
// identification time (the brief's field). Returns true when a row was
// refreshed.
async function touchContext(pool, phone, now = nowEpoch()) {
  const at = Number(now);
  const [res] = await pool.query(
    'UPDATE whatsapp_conversation_context SET last_inquiry_at = ?, expires_at = ?, updated_at = CURRENT_TIMESTAMP ' +
    'WHERE shop_id = 1 AND phone = ? AND expires_at > ?',
    [at, at + CONTEXT_TTL_SECONDS, String(phone), at],
  );
  const affected = res?.affectedRows ?? res?.changes ?? 0;
  return Number(affected) > 0;
}

// Drop the context for a phone (conversation reset / contact deleted /
// stored product no longer valid). Never throws for a missing row.
async function clearContext(pool, phone) {
  await pool.query(
    'DELETE FROM whatsapp_conversation_context WHERE shop_id = 1 AND phone = ?',
    [String(phone)],
  );
}

// ---------------------------------------------------------------------------
// Follow-up recogniser (pure — no I/O, no catalogue access)
// ---------------------------------------------------------------------------

// Number words, bounded and closed. English 1-12, Roman Urdu 1-12.
// Anything outside this dictionary is NOT a safely recognisable
// quantity — the recogniser returns ambiguous instead of guessing.
// 'do' is Urdu 2 (it is also an English filler word; as a quantity it
// still means 2, and the closed-vocabulary guard below admits it
// either way). B2.1: 'aik'/'ik' are Urdu 1 (variant spellings of 'ek');
// 'gayarah'/'barah' are Urdu 11/12.
const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  ek: 1, aik: 1, ik: 1, do: 2, teen: 3, chaar: 4, char: 4, paanch: 5, panch: 5,
  chhe: 6, che: 6, saat: 7, aath: 8, nau: 9, dus: 10, das: 10,
  gayarah: 11, barah: 12,
  // B2.2-RU: 'chay'/'cheh' are the 6 spellings the brief lists, 'gyarah'
  // the 11 variant. Same closed dictionary — nothing outside 1-12 is
  // ever a safely recognisable quantity.
  chay: 6, cheh: 6, gyarah: 11,
};
const NUMBER_WORD_SET = new Set(Object.keys(NUMBER_WORDS));

const PACK_WORDS = new Set(['pack', 'packs', 'packet', 'packets', 'box', 'boxes']);
const UNIT_WORDS = new Set([
  'unit', 'units', 'pc', 'pcs', 'piece', 'pieces',
  'tablet', 'tablets', 'capsule', 'capsules',
]);
// Strips have NO known size in the catalogue (no strip_size column), so
// a strip follow-up is never converted — it is not a follow-up at all
// and falls through to the normal pipeline (general availability).
const STRIP_WORDS = new Set(['strip', 'strips', 'patta', 'pattay']);
const PRICE_WORDS = new Set([
  'price', 'rate', 'cost', 'costs', 'kitne', 'ka', 'ki', 'ke',
  'kya', 'hai', 'hain', 'ho', 'ga', 'gi', 'ge',
  'batao', 'bataein', 'batayen', 'zara', 'please', 'much', 'total', 'per',
  // B2.1: Roman Urdu price words — qeemat/keemat/kimat (price), daam (price).
  'qeemat', 'keemat', 'kimat', 'daam',
  // B2.2-RU: 'bata' (tell, imperative) — "Iska rate bata dein" is a
  // price question; the batao/bataein/batayen family was already here
  // but the bare imperative was missing.
  'bata',
]);
const AVAIL_WORDS = new Set([
  'available', 'avail', 'availability', 'stock',
  'mil', 'milega', 'milegi', 'milenge',
  'jayega', 'jayegi', 'jayenge',
  // B2.1: 'dastiyab' is Roman Urdu for "available".
  'dastiyab',
]);
// Question / connector filler. Every token of a follow-up must be in
// one of these sets (or a digit) — that is the whole guard: a product
// name, a strength ("500mg"), or any unrelated word fails it and the
// message goes to the normal pipeline.
const FILLER_WORDS = new Set([
  'what', 'about', 'is', 'it', 'there', 'any', 'aur', 'or', 'and',
  'bhi', 'to', 'mein', 'main', 'mujhe', 'chahiye', 'the', 'you',
  'have', 'for', 'of', 'in', 'on', 'me', 'my', 'a', 'an',
  // B2.2-RU: Roman Urdu connectors / auxiliaries that carry no product
  // meaning — without them "Kya ye available hai?", "Iska rate bata
  // dein", "Teen packet de dein", "Mil sakti hai?" and "Abhi mil sakti
  // hai?" fail the closed-vocabulary guard and fall through to the
  // matcher, which searches them as product names. 'de'/'dein' are the
  // "give" imperative ("de dein" = please give); 'sakti'/'sakta'/
  // 'sakte' the "can" modal; 'hoga'/'hogi'/'honge' future auxiliaries;
  // 'ye'/'yeh'/"iska"/'iski' demonstratives ("this" / "its").
  'ye', 'yeh', 'iska', 'iski', 'de', 'dein', 'den',
  'sakti', 'sakta', 'sakte', 'hoga', 'hogi', 'honge', 'abhi',
]);

const DIGIT_RE = /^\d+(?:\.\d+)?$/;
// A bare digit is a quantity only in this range: 0 packs is meaningless,
// and a huge number is not a safely recognisable pack count.
const MAX_FOLLOW_UP_QTY = 10000;

function isDigitToken(t) {
  return DIGIT_RE.test(t);
}

// parseFollowUp(text) ->
//   null                                            — not a follow-up; run the normal pipeline.
//   { kind: 'pack_price', packs, normalized }       — price for N packs of the context product.
//   { kind: 'unit_price', packs: null, normalized } — the per-unit price of the context product.
//   { kind: 'availability', packs: null, normalized } — is it in stock / how many packs?
//   { kind: 'ambiguous_quantity', normalized }      — follow-up phrasing, but the quantity
//                                                     cannot be established safely (two
//                                                     different quantities, a bare number
//                                                     with no unit, an out-of-range number).
//                                                     The engine clarifies, never guesses.
function parseFollowUp(text) {
  const normalized = normalizeInquiry(text);
  if (!normalized) return null;
  const tokens = normalized.split(' ').filter(Boolean);
  if (!tokens.length) return null;

  // Strip requests are never follow-ups (no known strip size).
  if (tokens.some((t) => STRIP_WORDS.has(t))) return null;

  // Closed-vocabulary guard: EVERY token must be a digit, a number
  // word, a pack/unit word, a price/availability word, or filler.
  // Anything else (a product name, a strength, an unrelated word)
  // disqualifies the message as a follow-up.
  const allowed = (t) =>
    isDigitToken(t) ||
    NUMBER_WORD_SET.has(t) ||
    PACK_WORDS.has(t) ||
    UNIT_WORDS.has(t) ||
    PRICE_WORDS.has(t) ||
    AVAIL_WORDS.has(t) ||
    FILLER_WORDS.has(t);
  if (!tokens.every(allowed)) return null;

  // Quantity extraction: digits + number words + 'a'/'an' immediately
  // before a pack/unit word ("a pack" = 1). Two DIFFERENT quantities
  // in one message is ambiguous, never the first or the last.
  const quantities = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isDigitToken(t)) {
      const v = Number(t);
      if (!Number.isFinite(v) || v <= 0 || v > MAX_FOLLOW_UP_QTY) {
        return { kind: 'ambiguous_quantity', normalized };
      }
      quantities.add(v);
    } else if (NUMBER_WORD_SET.has(t)) {
      quantities.add(NUMBER_WORDS[t]);
    } else if ((t === 'a' || t === 'an') && i + 1 < tokens.length &&
        (PACK_WORDS.has(tokens[i + 1]) || UNIT_WORDS.has(tokens[i + 1]))) {
      quantities.add(1);
    }
  }
  if (quantities.size > 1) return { kind: 'ambiguous_quantity', normalized };
  const qty = quantities.size === 1 ? [...quantities][0] : null;

  const hasAvail = tokens.some((t) => AVAIL_WORDS.has(t));
  const hasUnit = tokens.some((t) => UNIT_WORDS.has(t));
  const hasPack = tokens.some((t) => PACK_WORDS.has(t));
  const hasPrice = tokens.some((t) => PRICE_WORDS.has(t));

  // Availability wins when the customer asks about stock: the reply
  // states the stock, which answers "is it available?" and "how many
  // packs are there?" alike. ("Kitne packs available hain?" carries
  // 'kitne' too — availability is still the question being asked.)
  if (hasAvail) return { kind: 'availability', packs: null, normalized };
  if (hasUnit) return { kind: 'unit_price', packs: null, normalized };
  if (hasPack) {
    // B2.2-RU: "Kitne packs hain?" asks how many packs exist — a stock
    // question, not a request for 1 pack. A pack mention with 'kitne'
    // (or 'kitna', when the caller did not normalise first) and NO
    // explicit quantity is availability; the pack_price default of 1
    // would falsely claim the customer asked for one pack.
    if (qty === null && (tokens.includes('kitne') || tokens.includes('kitna'))) {
      return { kind: 'availability', packs: null, normalized };
    }
    return { kind: 'pack_price', packs: qty ?? 1, normalized };
  }
  if (hasPrice) {
    // Bare price question ("price?", "kitne ka hai?"): the previous
    // reply already quoted the unit price, so the open question is the
    // pack total. One pack by default.
    return { kind: 'pack_price', packs: qty ?? 1, normalized };
  }
  if (qty !== null) {
    // A bare number with no unit ("3", "do") — 3 what? Ambiguous.
    return { kind: 'ambiguous_quantity', normalized };
  }
  return null;
}

module.exports = {
  CONTEXT_TTL_SECONDS,
  nowEpoch,
  getContext,
  setContext,
  touchContext,
  clearContext,
  parseFollowUp,
  NUMBER_WORDS,
  MAX_FOLLOW_UP_QTY,
};
