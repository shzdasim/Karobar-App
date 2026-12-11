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
const lexicon = require('./whatsappRomanUrduLexicon');

// Derived views (Phase 1, spec §4.0) — the lexicon is the single
// authority; these are derived at load time in whatsappRomanUrduLexicon.js,
// never hand lists. The loader still throws on any double-mapping.
const NUMBER_WORDS = lexicon.NUMBER_WORDS;
const NUMBER_WORD_SET = lexicon.NUMBER_WORD_SET;
const PACK_WORDS = lexicon.PACK_WORDS;
const UNIT_WORDS = lexicon.FOLLOW_UP_UNIT_WORDS;
const STRIP_WORDS = lexicon.STRIP_WORDS;
const PRICE_WORDS = lexicon.PRICE_WORDS;
const AVAIL_WORDS = lexicon.AVAIL_WORDS;
const FILLER_WORDS = lexicon.FILLER_WORDS;
const REAL_PRICE_WORDS = lexicon.REAL_PRICE_WORDS;
const CURRENCY_WORDS = lexicon.CURRENCY_WORDS;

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

// Number words, bounded and closed. English 1-19 + tens, Roman Urdu
// 1-99 (13-99 are individual vocabulary, Phase 3 §25 — never a
// tens+units formula). Anything outside this dictionary is NOT a
// safely recognisable quantity — the recogniser returns ambiguous
// instead of guessing.
// 'do' is Urdu 2 (it is also an English filler word; as a quantity it
// still means 2, and the closed-vocabulary guard below admits it
// either way). B2.1: 'aik'/'ik' are Urdu 1 (variant spellings of 'ek');
// 'gayarah'/'barah' are Urdu 11/12.
// Follow-up recogniser (pure — no I/O, no catalogue access)
//
// Phase 1 (spec §4.0): the closed vocabulary is derived from the
// lexicon at load time (see the imports at the top of this file), not
// hand-maintained. The tokens come from the DISCOURSE view
// (phrase-aware): a phrase such as "pack ki qeemat" or "do you have"
// is ONE token, and every token is its canonical form ("kitna" ->
// "kitne", "kemat" -> "qeemat", "one" -> "aik"). A number word counts
// as a quantity ONLY immediately before a pack/unit reference — the
// same guard normalizeMessage already has ("do you have it?" must not
// count its "do" as a quantity; "do hai" / "saath hai" stays
// ambiguous_quantity by the Phase 3 §27 guard, never a pack price).
//
// Number words are bounded and closed: English 1-19 + tens, Roman Urdu
// 1-99 (13-99 are individual vocabulary, Phase 3 §25 — never a
// tens+units formula). Anything outside this dictionary is NOT a
// safely recognisable quantity — the recogniser returns ambiguous
// instead of guessing.
// 'do' is Urdu 2 (it is also an English filler word; as a quantity it
// still means 2, and the closed-vocabulary guard below admits it
// either way). B2.1: 'aik'/'ik' are Urdu 1 (variant spellings of 'ek');
// 'gayarah'/'barah' are Urdu 11/12.
// A bare digit is a quantity only in this range: 0 packs is meaningless,
// and a huge number is not a safely recognisable pack count.
const MAX_FOLLOW_UP_QTY = 10000;

// Phase 2 (merged spec §7 decision #3, proposed default applied — the
// decision itself stays open): the sane pack limit is 100 packs. A pack
// quantity above it clarifies, never prices — 500 packs is almost
// certainly a misunderstanding, not an order. The limit is PACKS only:
// a 200-tablet request is an ordinary unit quantity and is unaffected.
// One named constant — Malik can adjust it here and the recogniser and
// tests all follow.
const MAX_PACK_QTY = 100;

const DIGIT_RE = /^\d+(?:\.\d+)?$/;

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
  // Tokenise through the DISCOURSE view (phrase-aware): a phrase such
  // as "pack ki qeemat" or "do you have" is ONE token, and every token
  // is its canonical form. The `normalized` returned to the caller is
  // still the normalizeInquiry output — the discourse view is only
  // used for recognition, never for what is recorded.
  const { tokens } = lexicon.normalizeDiscourseView(text);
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

  // A pack/unit reference can be a bare word ("pack") or a phrase
  // ("pack ki qeemat", "price per pack", "per tablet"): a phrase token
  // counts as a reference when it contains a pack/unit word.
  const isPackRef = (t) => PACK_WORDS.has(t) ||
    (t.includes(' ') && t.split(' ').some((w) => PACK_WORDS.has(w)));
  const isUnitRef = (t) => UNIT_WORDS.has(t) ||
    (t.includes(' ') && t.split(' ').some((w) => UNIT_WORDS.has(w)));
  const isUnitRefWord = (t) => isPackRef(t) || isUnitRef(t);

  // Quantity extraction: digits always count; a number word counts
  // ONLY immediately before a pack/unit reference (the same guard
  // normalizeMessage already has) — "do you have it?" must not count
  // its "do" as a quantity. 'a'/'an' immediately before a pack/unit
  // reference is 1. Two DIFFERENT quantities in one message is
  // ambiguous, never the first or the last. A number word that was
  // present but NOT counted (no unit follows) is remembered as
  // sawNumberWord: "do hai" / "saath hai" is a number with no unit
  // and no real price word, and must stay ambiguous_quantity (Phase 3
  // §27), not fall through to pack_price 1.
  const quantities = new Set();
  let sawNumberWord = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    // Currency amounts are not follow-ups at all: a number immediately
    // before a currency word ("bees rupay", "2 rs", "10 rupay") is a
    // price the customer is stating, never a quantity — the message
    // goes to the normal pipeline. (A real price word next to a
    // currency word, "kitne rupay?", is still a price question and
    // reaches the pack_price branch below; it has no number.)
    if ((isDigitToken(t) || NUMBER_WORD_SET.has(t)) &&
        i + 1 < tokens.length && CURRENCY_WORDS.has(tokens[i + 1])) {
      return null;
    }
    if (isDigitToken(t)) {
      const v = Number(t);
      if (!Number.isFinite(v) || v <= 0 || v > MAX_FOLLOW_UP_QTY) {
        return { kind: 'ambiguous_quantity', normalized };
      }
      quantities.add(v);
    } else if (NUMBER_WORD_SET.has(t)) {
      sawNumberWord = true;
      if (i + 1 < tokens.length && isUnitRefWord(tokens[i + 1])) {
        quantities.add(NUMBER_WORDS[t]);
      }
    } else if ((t === 'a' || t === 'an') && i + 1 < tokens.length && isUnitRefWord(tokens[i + 1])) {
      quantities.add(1);
    }
  }
  if (quantities.size > 1) return { kind: 'ambiguous_quantity', normalized };
  const qty = quantities.size === 1 ? [...quantities][0] : null;

  const hasAvail = tokens.some((t) => AVAIL_WORDS.has(t));
  const hasUnit = tokens.some((t) => isUnitRef(t));
  const hasPack = tokens.some((t) => isPackRef(t));
  const hasBarePack = tokens.some((t) => PACK_WORDS.has(t));
  const hasPrice = tokens.some((t) => PRICE_WORDS.has(t));
  // Phase 3 (§27): a bare number + the copula is NOT a quantity.
  // 'hai'/'hain' are price words (so "kitne ka hai?" reaches the
  // pack_price branch), but on their own they do not ask about price:
  // "saath hai" / "do hai" is a number followed only by "is" — it is
  // not a request for N packs. Before Phase 3 "do hai" fell through
  // to pack_price 2; with 13-99 in NUMBER_WORDS "saath hai" would
  // have become pack_price 60. A number with no unit, no pack and no
  // real price word stays ambiguous_quantity — the engine clarifies,
  // never guesses — exactly like a bare number alone. Words that do
  // ask about price (kitne, qeemat, daam, rate, ...) keep the old
  // pack_price behaviour.
  const hasRealPriceWord = tokens.some((t) => REAL_PRICE_WORDS.has(t));

  // Phase 2 (spec §7 decision #3, proposed default applied): a pack
  // quantity above the sane pack limit (100 packs) clarifies, never
  // prices. Packs only — a 200-tablet request is an ordinary unit
  // quantity (hasUnit, no pack) and is unaffected, and a bare number is
  // already ambiguous. The check sits before the availability branch:
  // "150 packs available hain?" is a stock question, but quoting stock
  // for 150 packs is not what the customer asked — the engine clarifies.
  if (qty !== null && qty > MAX_PACK_QTY && hasPack && !hasUnit) {
    return { kind: 'ambiguous_quantity', normalized };
  }

  // Availability wins when the customer asks about stock: the reply
  // states the stock, which answers "is it available?" and "how many
  // packs are there?" alike. ("Kitne packs available hain?" carries
  // 'kitne' too — availability is still the question being asked.)
  if (hasAvail) return { kind: 'availability', packs: null, normalized };
  if (hasUnit) return { kind: 'unit_price', packs: null, normalized };
  if (hasPack) {
    // B2.2-RU: "Kitne packs hain?" / "Kitni packs hain?" asks how many
    // packs exist — a stock question, not a request for 1 pack. A pack
    // mention with 'kitne'/'kitni' and NO explicit quantity is
    // availability; the pack_price default of 1 would falsely claim the
    // customer asked for one pack. The rule fires only for a BARE pack
    // word: "Pack ki kimat kitni hai?" is a price question about the
    // pack (the pack mention sits inside the price phrase), so it must
    // reach pack_price.
    if (qty === null && hasBarePack && (tokens.includes('kitne') || tokens.includes('kitni'))) {
      return { kind: 'availability', packs: null, normalized };
    }
    return { kind: 'pack_price', packs: qty ?? 1, normalized };
  }
  if (hasPrice) {
    // Bare price question ("price?", "kitne ka hai?"): the previous
    // reply already quoted the unit price, so the open question is the
    // pack total. One pack by default — unless the message carries a
    // number with no real price word ("do hai", "saath hai"): that is
    // not a price question at all (see the §27 guard above).
    if ((qty !== null || sawNumberWord) && !hasRealPriceWord) return { kind: 'ambiguous_quantity', normalized };
    return { kind: 'pack_price', packs: qty ?? 1, normalized };
  }
  if (qty !== null || sawNumberWord) {
    // A bare number with no unit ("3", "do") — 3 what? Ambiguous.
    return { kind: 'ambiguous_quantity', normalized };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Context-aware follow-up (Phase 2, spec §6 P-1)
// ---------------------------------------------------------------------------
//
// A follow-up that NAMES the context product: "Risek kitne ka hai?"
// with a live RISEK context. parseFollowUp rejects product names by
// design (its closed-vocabulary guard), so this function strips the
// context product's name tokens from the discourse tokens first and
// runs parseFollowUp on the remainder. Pure recogniser — no DB, no
// catalogue lookup.
//
// Rules:
//   - The message must contain at least one token of the context
//     product's name, and that token must be an exact token of the
//     stored product name (not a substring, not a fuzzy match).
//   - EVERY product-name token present must belong to the context
//     product's name: "Panadol kitne ka hai?" with a RISEK context
//     fails (a different product's name is not stripped), and the
//     message falls through to the normal product-matching pipeline.
//   - Strength/form tokens in the product name ("20mg", "capsule") are
//     part of the name: they are stripped with it, so "Risek 20mg
//     kitne ka hai?" also works. A DIFFERENT strength
//     ("Risek 40mg kitne ka hai?") does NOT strip — "40mg" is not in
//     the name — and the message falls through to the matcher, which
//     resolves the variant (never silently picks one).
//   - The remainder after stripping must itself parse as a follow-up
//     (parseFollowUp on the remainder, so "Risek" alone returns null
//     and the engine clarifies rather than quoting a price for a bare
//     product name).
//   - The caller (engine) must skip this branch while a pending
//     selection is live: answering about one variant while a list is
//     pending would violate R6 (never auto-select a variant not clearly
//     identified).
function parseFollowUpWithProductName(text, productName) {
  if (!text || !productName) return null;
  const { tokens } = lexicon.normalizeDiscourseView(text);
  if (!tokens.length) return null;
  const nameTokens = lexicon.normalizeDiscourseView(productName).tokens;
  if (!nameTokens.length) return null;
  // Product-name tokens, flattened to single words: a phrase token in
  // the name ("capsule 20mg") is split, because the discourse view
  // tokenises the MESSAGE by phrase and the name tokens must be
  // matched word by word. Product-name tokens are compared as whole
  // words only — "risek" must not match "risek-plus".
  const nameWords = new Set();
  for (const t of nameTokens) {
    for (const w of t.split(' ')) {
      if (w) nameWords.add(w);
    }
  }
  // Which message tokens belong to the product name? A token matches
  // when it IS a name word, or when it is a phrase token whose words
  // are all name words ("capsule 20mg" inside "Risek capsule 20mg
  // kitne ka hai?"). Any other token stays for the remainder.
  const remainder = [];
  let removed = 0;
  for (const t of tokens) {
    if (nameWords.has(t)) {
      removed++;
    } else if (t.includes(' ') && t.split(' ').every((w) => nameWords.has(w))) {
      removed++;
    } else {
      remainder.push(t);
    }
  }
  if (removed === 0) return null;
  // The remainder is re-joined and parsed as a plain follow-up. The
  // join is safe: remainder tokens are discourse canonicals (single
  // words or already-matched phrases), and parseFollowUp re-tokenises
  // through the same discourse view.
  return parseFollowUp(remainder.join(' '));
}

module.exports = {
  CONTEXT_TTL_SECONDS,
  nowEpoch,
  getContext,
  setContext,
  touchContext,
  clearContext,
  parseFollowUp,
  parseFollowUpWithProductName,
  NUMBER_WORDS,
  MAX_FOLLOW_UP_QTY,
  MAX_PACK_QTY,
};
