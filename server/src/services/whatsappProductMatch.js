// WhatsApp product matching — deterministic only (Phase 2.1 Phase A).
// NO AI, NO fuzzy matching, NO edit distance, NO synonyms, NO transliteration,
// NO Roman Urdu mappings. Every decision below is an exact token / prefix /
// equality check, and the matcher NEVER silently takes the first DB result.
//
// Verified against live code:
// - Prefix search mirrors GET /api/products/search (routes/products.js:78-105):
//   `p.name LIKE ?` with `q + '%'` (no leading wildcard), ORDER BY name.
//   LIKE is case-insensitive on both drivers (MySQL default collation;
//   SQLite LIKE is ASCII case-insensitive), so the lower-cased query matches
//   stored UPPER-CASE names. The pattern is escaped (\, %, _) + ESCAPE '\'.
// - DB names contain irregular spacing ("BRUFEN  400MG TAB" — double space),
//   so exact-name comparison normalises BOTH sides with normalizeInquiry()
//   (whitespace collapsed) instead of relying on LOWER(name) = ?.
// - Strength numbers (500mg) are never quantities: the quantity regex only
//   fires on a number immediately preceding a unit word (pack/box/strip/unit
//   ...), and "mg"/"ml" are not unit words.
//
// Cascade (matchProduct):
//   1. exact barcode  (LOWER(p.barcode) = ? OR LOWER(p.product_code) = ?)
//       — unique row only (LOWER() because SQLite `=` is case-sensitive)
//   2. exact name     (normalised name equality over the prefix result set)
//   3. name prefix    (SQL fetch by first token only — DB names have
//                      irregular internal spacing, so the real prefix check
//                      is a JS startsWith on normalised names; progressive
//                      trailing-token drop, then a first-token fallback;
//                      narrowed by the strength / form tokens in the
//                      message. A prefix match selects ONLY when exactly
//                      one survivor remains — the customer named that one
//                      product. Availability / price NEVER select a
//                      variant: when several survivors remain, the result
//                      is ambiguous even if exactly one of them is
//                      in-stock + priced (R6 safety correction).)
//   4. unmatched / ambiguous / unsafe_match — never a silent first-row pick.
//
// "Unsafe" means: the catalogue has look-alikes but NONE of them matches the
// requested strength/form, so picking one would be a guess (e.g. asking for
// Brufen 300mg when only 200mg and 400mg exist). The pre-narrowing
// candidates are returned so the engine can clarify ("we have 200mg and
// 400mg") instead of answering wrongly.
//
// Every result also carries `matchedQuery`: the product query that actually
// matched — the successful prefix attempt text (e.g. 'brufen 400' for
// "Brufen 400 ka rate kya hai?", where the raw productText still holds the
// trailing Roman Urdu filler words), the exact name for exact matches, or
// the most specific attempt tried for the prefix_first_token fallback
// (e.g. 'panadol 500mg'). It is null when
// nothing matched (unmatched). The engine uses it for its
// ambiguous/unmatched replies so it echoes the product query, never the
// whole incoming message. It never affects a matching decision.
'use strict';

const { getSellableStock } = require('./whatsappStock');
const { getRetailPrices } = require('./whatsappRetailPricing');

// Phase 1 (spec §4.0): the parser views are derived from the lexicon
// JSON at load time — the same single authority as the loader. This
// module requires the JSON DIRECTLY, not the loader module: the loader
// requires this module for normalizeInquiry, so requiring the loader
// here would be a require cycle. The derivation rules are identical to
// the loader's and must not drift (see whatsappRomanUrduLexicon.js).
const LEXICON = require('../data/whatsapp-roman-urdu-lexicon.json');
const LEXICON_ENTRIES = LEXICON.entries;

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function lexiconHasScope(entry, scope) {
  return Array.isArray(entry.intentScope) && entry.intentScope.includes(scope);
}
function lexiconIsInert(entry) {
  return Array.isArray(entry.intentScope) &&
    entry.intentScope.length === 1 && entry.intentScope[0] === 'none';
}
// Single-token spellings of an entry (canonical + variants). Phrase
// spellings (multi-word) are excluded — they are not single tokens.
// mapGlobally=false entries contribute no single token (their bare
// word is not a discourse token).
function lexiconSingleSurfaces(entry) {
  if (entry.mapGlobally === false) return [];
  const out = [entry.canonical];
  for (const v of entry.variants || []) {
    if (!v.spelling.includes(' ')) out.push(v.spelling);
  }
  return out;
}

const PRODUCT_COLS = `p.id, p.name, p.product_code, p.barcode, p.formulation,
  p.pack_size, p.unit_sale_price, p.pack_sale_price, p.quantity`;
// `quantity` is carried so the pricing adapter can price unbatched stock
// (final gate, Item 1): the unbatched segment is
// MAX(0, quantity - SUM(batch quantities)). It is a stock fact for the
// pricing breakdown only — availability still comes from the stock service,
// never from this field.

// The SQL fetch is deliberately by FIRST TOKEN only. The DB has irregular
// internal spacing — 1,185 of 14,122 names contain 2+ consecutive spaces
// (up to 6 in a row: "BUTAMOL SYRUP 2MG/5ML     60ML") — so a SQL prefix
// like 'brufen 400%' can never match the stored 'BRUFEN  400MG TAB'. The
// real prefix check therefore happens in JS on normalised names (see
// matchProduct); SQL only narrows to names starting with the first token,
// which has no spaces by definition. LIMIT 100 covers the largest
// first-token group in the catalogue (49 for 'keune', measured 2026-12-09)
// with headroom; the JS filter then does the precise work.
const FIRST_TOKEN_LIMIT = 100;

// Reverse map: any single surface of a lexicon entry -> that entry's
// single surfaces. A token is a surface of at most one entry (the
// loader throws on double-mapping), so first-wins is safe. Used by
// the F-1 full-text name attempt: the query's first token is the
// REWRITTEN form ("saat"), but the catalogue name starts with the
// original spelling ("seven") — fetching by the entry's surfaces
// finds the name. Map is built from the same JSON the loader uses.
const TOKEN_ENTRY_SURFACES = new Map();
for (const e of LEXICON_ENTRIES) {
  const surfaces = lexiconSingleSurfaces(e);
  for (const s of surfaces) {
    if (!TOKEN_ENTRY_SURFACES.has(s)) TOKEN_ENTRY_SURFACES.set(s, surfaces);
  }
}

// ---------------------------------------------------------------------------
// Normalisation / parsing
// ---------------------------------------------------------------------------

// Lowercase, trim, collapse repeated whitespace. Punctuation that carries no
// meaning in a drug inquiry (?, !, ,, ;, :, ', ", (, )) becomes a space;
// characters that CAN carry meaning are kept: '.' (0.5mg), '/' (150/500),
// '+' (Paracetamol + Codeine), '-' (PRD-03116), '%' (0.5%). A trailing dot
// on a token ("500mg.") is stripped; a leading dot before a letter
// (".tablet") is stripped too. Strength / formulation info is never removed.
function normalizeInquiry(text) {
  const cleaned = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s./+\-%]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^\.(?=[a-z])/, '').replace(/\.+$/, ''))
    .filter(Boolean);
  return cleaned.join(' ');
}

// A strength token: a number with a unit (500mg, 0.5%, 20ml, 150/500,
// 500mg/5ml) or a COMPOUND strength (2/500mg, 2mg/500mg — Phase
// B2.2-strength). Customers write compound strengths shorthand,
// dropping the first unit when it repeats the second ("2/500mg" for
// the catalogue's "2MG/500MG"), so each part of a slash token may
// carry its own unit or none. A BARE number (500, 400) is deliberately
// NOT a strength token: without a unit it could be a strength, a
// volume, or a price, and treating it as a strength would silently
// mis-narrow.
//
// Phase 1 (spec §4.2, G2): the unit alternation is derived from the
// MEASUREMENT category at load time — the lexicon is the single
// authority for which units exist. The regex-only units {gm, g, l,
// %, µg, u} are NOT lexicon tokens (spec §3: g/l/%/µg/u rejected as
// tokens; gm is pre-existing regex behaviour) and are appended here,
// so the alternation is the lexicon units + the regex-only units.
const STRENGTH_REGEX_ONLY_UNITS = ['gm', 'g', 'l', '%', 'µg', 'u'];
// spelling -> shortUnit ("milligram" -> "mg", "gram" -> "g", ...),
// from the MEASUREMENT entries' shortUnit field.
const MEASUREMENT_SHORT_UNITS = new Map();
for (const e of LEXICON_ENTRIES) {
  if (e.category !== 'MEASUREMENT') continue;
  const short = e.shortUnit || e.canonical;
  for (const s of lexiconSingleSurfaces(e)) MEASUREMENT_SHORT_UNITS.set(s, short);
}
const STRENGTH_UNIT_ALTERNATION = [
  ...MEASUREMENT_SHORT_UNITS.keys(),
  ...STRENGTH_REGEX_ONLY_UNITS,
].map(escapeRegExp).sort((a, b) => b.length - a.length).join('|');
const STRENGTH_RE = new RegExp(
  `^(?:\\d+(?:\\.\\d+)?(?:${STRENGTH_UNIT_ALTERNATION})|` +
  `\\d+(?:\\.\\d+)?(?:${STRENGTH_UNIT_ALTERNATION})?\\/\\d+(?:\\.\\d+)?(?:${STRENGTH_UNIT_ALTERNATION})?)$`,
);

// Canonical strength form (Phase B2.2-strength): the shorthand
// "2/500mg" and the catalogue's "2MG/500MG" are the same strength.
// A bare number part takes the unit of its nearest neighbour part
// (right first, then left); a part that already has a unit keeps it.
// Single-part tokens are already canonical ("500mg"). The comparison
// is still EXACT equality on the canonical form: a wrong guess can
// only miss (ambiguous / unsafe → list), never pick a different
// variant, because the canonical form must equal a token that
// literally appears in the catalogue name.
// Phase 1: a long-form unit is mapped to its short form via
// shortUnit ("500milligram" -> "500mg", "2/500milligram" ->
// "2mg/500mg"), so the equivalence holds across spellings.
const STRENGTH_PART_RE = new RegExp(`^(\\d+(?:\\.\\d+)?)(${STRENGTH_UNIT_ALTERNATION})?$`);

function canonicalStrengthToken(token) {
  if (!token) return token;
  if (token.indexOf('/') === -1) {
    const m = STRENGTH_PART_RE.exec(token);
    if (m && m[2]) {
      const short = MEASUREMENT_SHORT_UNITS.get(m[2]);
      if (short) return m[1] + short;
    }
    return token;
  }
  const parts = token.split('/');
  const parsed = parts.map((p) => {
    const m = STRENGTH_PART_RE.exec(p);
    if (!m) return null;
    return { num: m[1], unit: m[2] ? (MEASUREMENT_SHORT_UNITS.get(m[2]) || m[2]) : null };
  });
  if (parsed.some((p) => !p)) return token;
  // Right-to-left: a bare part takes the next unit to its right
  // ("2/500mg" -> "2mg/500mg").
  let unit = null;
  for (let i = parsed.length - 1; i >= 0; i -= 1) {
    if (parsed[i].unit) unit = parsed[i].unit;
    else if (unit) parsed[i].unit = unit;
  }
  // Left-to-right: a bare part with no unit to its right takes the
  // nearest unit to its left ("2mg/500" -> "2mg/500mg").
  unit = null;
  for (let i = 0; i < parsed.length; i += 1) {
    if (parsed[i].unit) unit = parsed[i].unit;
    else if (unit) parsed[i].unit = unit;
  }
  return parsed.map((p) => p.num + (p.unit || '')).join('/');
}

// Strength join (spec §4.2, G2): a strength can be written as two
// tokens — a number and a unit ("10 mg", "das mg") — or as a two-token
// unit ("international unit", "per cent"). This joins adjacent pairs
// into one canonical strength token ("10mg", "10iu", "10%") before
// testing STRENGTH_RE, so a catalogue name written "MONTEKAST 10 MG"
// yields the strength "10mg" and a strength-only reply "10mg"
// matches it. A bare number alone is NEVER joined into a strength
// (no unit follows). Spaced compounds ("2 / 500 mg") and the "+"
// form ("2 mg + 500 mg") are NOT joined — a known gap, no §6 case
// uses them.
const NUMBER_WORD_MAP = new Map();
for (const e of LEXICON_ENTRIES) {
  if (e.category !== 'NUMBER') continue;
  const value = Number(e.id.slice(4));
  if (!Number.isFinite(value)) continue;
  NUMBER_WORD_MAP.set(e.canonical, value);
  for (const v of e.variants || []) NUMBER_WORD_MAP.set(v.spelling, value);
}
const TWO_TOKEN_UNITS = new Map([
  ['international unit', 'iu'],
  ['international units', 'iu'],
  ['per cent', '%'],
]);
function isDigitTokenLike(t) {
  return /^\d+(?:\.\d+)?$/.test(t);
}
function joinStrengthTokens(tokens) {
  const out = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    const num = isDigitTokenLike(t) ? t : NUMBER_WORD_MAP.get(t);
    if (num !== undefined) {
      // Two-token unit first ("international unit", "per cent").
      if (i + 2 < tokens.length) {
        const short = TWO_TOKEN_UNITS.get(tokens[i + 1] + ' ' + tokens[i + 2]);
        if (short) { out.push(String(num) + short); i += 3; continue; }
      }
      // One-token unit ("mg", "milligram", "gm", "g", "%", ...).
      if (i + 1 < tokens.length) {
        const next = tokens[i + 1];
        const short = MEASUREMENT_SHORT_UNITS.get(next) ||
          (STRENGTH_REGEX_ONLY_UNITS.includes(next) ? next : undefined);
        if (short) { out.push(String(num) + short); i += 2; continue; }
      }
    }
    out.push(t);
    i += 1;
  }
  return out;
}

// The strength tokens in a text (a normalised catalogue name or an
// inquiry): every token matching STRENGTH_RE, after joining adjacent
// "<number> <unit>" pairs (see joinStrengthTokens). Used by the engine
// to match a strength-only reply against the pending selection's
// candidates (Phase B2.2-strength).
function strengthTokensInText(text) {
  const normalized = normalizeInquiry(text);
  if (!normalized) return [];
  return joinStrengthTokens(normalized.split(' ')).filter((t) => STRENGTH_RE.test(t));
}

// Dosage-form words (derived from the lexicon's UNIT_FORM category at
// load time, spec §4.0). Only these words are treated as "form" for
// narrowing; anything else in the message stays a plain name token.
// "goli" is NOT a form word (Appendix A: quantity position only, never
// form narrowing — no catalogue name contains "goli", so narrowing by
// it would empty the candidate list), so it is excluded here; see
// FORM_UNIT_WORDS below.
const FORM_WORDS = new Set();
const FORM_CLASS = {};
// The lexicon holds singular and plural as SEPARATE entries
// ("tablet" and "tablets" are distinct entries), so the class of a
// plural entry is its singular: "tablets" -> "tablet", "capsules" ->
// "capsule", "drops" -> "drop", "injections" -> "injection",
// "sachets" -> "sachet". The strip applies only when the singular is
// itself a UNIT_FORM canonical (so a word that happens to end in "s"
// is never mangled). Without this, "tablets" and "tablet" would be
// different classes and form narrowing would empty the candidate list.
const FORM_CANONICALS = new Set(
  LEXICON_ENTRIES.filter((e) => e.category === 'UNIT_FORM').map((e) => e.canonical),
);
function formClassOf(canonical) {
  if (canonical.endsWith('s')) {
    const singular = canonical.slice(0, -1);
    if (FORM_CANONICALS.has(singular)) return singular;
  }
  return canonical;
}
for (const e of LEXICON_ENTRIES) {
  if (e.category !== 'UNIT_FORM' || lexiconIsInert(e)) continue;
  for (const s of lexiconSingleSurfaces(e)) {
    FORM_WORDS.add(s);
    // Morphological equivalence: the class is the (singular)
    // canonical; every surface of the entry (canonical + variants)
    // maps to it, so "tab" and "tablet" are the same dosage form
    // spelled two ways in the catalogue, likewise cap/capsule,
    // syp/syrup, inj/injection, drop/drops, susp/suspension,
    // soln/solution.
    FORM_CLASS[s] = formClassOf(e.canonical);
  }
}

// Leading/trailing filler, English + Roman Urdu (derived from the
// lexicon at load time, spec §4.0). Stripped ONLY at the edges of the
// message, never from the middle (a filler word inside a product name
// would be left alone). Roman Urdu words are here for the same reason
// the English ones are: "Mujhe Brufen 400mg chahiye" and "Aap ke paas
// Calpol hai?" cannot reach the first-token fetch with a pronoun in
// front, and "Panadol hai?" / "Kya Panadol hai?" cannot match with a
// question word at the edge. None of these can ever be a product token
// (no catalogue name contains a standalone 'mujhe', 'aap', 'ke',
// 'paas', 'kya', 'ye', 'hai' or 'hain'), so edge-stripping them cannot
// hide a product. Words like "ka", "kya", "hai" that sit in the MIDDLE
// are still NOT stripped — they are handled instead by the progressive
// trailing-token drop in matchProduct, which needs no knowledge of any
// language. B2.2-RU side effect (tested): 'mujhe' in FILLER also fixes
// the B2.1 known limitation — "mujhe 2 tablets chahiye" now yields
// quantity 2, because the strength-vs-quantity guard judges "precedes"
// after ignoring leading FILLER words.
//
// Derivation (see whatsappRomanUrduLexicon.js): ENGLISH_FUNCTION +
// CONNECTOR + REQUEST_PRONOUN + QUESTION + AVAILABILITY + PRICE +
// entries with intentScope "discourse" + REQUEST_ACTION entries with
// language "english" only (give, send — Roman Urdu request verbs
// chahiye/dein/bata are deliberately EXCLUDED so the B2.1 guard's
// "product token before" test stays conservative) + the documented
// exception constant {a, an, can, had, i, s} ('can' is §3.2-rejected;
// 'had' is a recorded rejection; 'i'/'a'/'s' are single letters).
// POLITENESS is NOT a category here: only the grammar words (please,
// zara, kindly — intentScope "price" or "discourse") are edge filler;
// the thanks/apology words (shukriya, sorry, bohat, meherbani, ...)
// are NOT — "Sorry, do you have Panadol?" keeps "sorry" in the
// product text (B2.2-variant test). "ka"/"ki" are excluded by entry id:
// they are possessive markers that stay in the product text ("Brufen
// 400 ka rate" — the matcher handles them by progressive
// trailing-token drop). "ke" stays in (needed for "ke paas").
// "my" is deliberately NOT here (MY MYO TAB starts with MY —
// stripping it would hide the product). B2.2-variant: 'actually'
// only (ChatGPT Research Plan (3) decision). "Actually Novidat syrup"
// is a change-of-mind inquiry, not a new product word — stripping it
// at the edge lets the matcher supersede a pending selection and list
// the Novidat variants. Do NOT add 'sorry', 'ok', 'okay' or other
// discourse words without separate testing and justification.
const FILLER = new Set();
const FILLER_EXCLUDED_IDS = new Set(['ka', 'ki']);
// PRICE entries that describe a price rather than ask for one
// (cheap / expensive / currency / amount) are NOT edge filler: they
// can sit inside a product name ("OMEPRAZOLE SASTA"), and stripping
// them would break the exact match. This mirrors the loader's
// REAL_PRICE_EXCLUDED_IDS (see whatsappRomanUrduLexicon.js) — the two
// lists must stay in sync. Only the price-question words (price,
// rate, cost, qeemat, daam, total, per, ...) are edge filler.
const FILLER_PRICE_EXCLUDED_IDS = new Set([
  'kam', 'zyada', 'sasta', 'sasti', 'mehnga', 'mehngi',
  'rupay', 'rupees', 'paisa', 'paisay', 'rs', 'pkr', 'amount',
  'expensive', 'costly', 'cheap', 'cheaper',
]);
for (const e of LEXICON_ENTRIES) {
  if (lexiconIsInert(e) || FILLER_EXCLUDED_IDS.has(e.id)) continue;
  if (e.category === 'PRICE' && FILLER_PRICE_EXCLUDED_IDS.has(e.id)) continue;
  const inCats = ['ENGLISH_FUNCTION', 'CONNECTOR', 'REQUEST_PRONOUN',
    'QUESTION', 'AVAILABILITY', 'PRICE'].includes(e.category);
  const isDiscourse = lexiconHasScope(e, 'discourse');
  const isEnglishRequest = e.category === 'REQUEST_ACTION' && e.language === 'english';
  const isGrammarPoliteness = e.category === 'POLITENESS' &&
    (lexiconHasScope(e, 'price') || lexiconHasScope(e, 'discourse'));
  if (!inCats && !isDiscourse && !isEnglishRequest && !isGrammarPoliteness) continue;
  for (const s of lexiconSingleSurfaces(e)) FILLER.add(s);
}
for (const w of ['a', 'an', 'can', 'had', 'i', 's']) FILLER.add(w);

// Unit words for the quantity phrase (derived from the lexicon at
// load time, spec §4.0): PACK (unitKind "pack") + UNIT (unitKind
// "unit", quantityUsable true) + STRIP (unitKind "strip") +
// UNIT_FORM (quantityUsable true) — the union, longest-first for the
// regex alternation. The task brief names only STRENGTH_RE / FILLER /
// FORM_WORDS for productMatch, but deriving UNIT_WORDS is within the
// layering-fix spirit and makes "2 bottles" extract as a quantity in
// fresh inquiries. Container entries (dabba/dabbi/dabbe) are in NO
// follow-up set and are not unit words here either (a dabba has no
// known size). "goli" IS a unit word here (the B2.1 guard covers it
// via formUnit — see FORM_UNIT_WORDS below).
//
// A number IMMEDIATELY preceding one of these words is the requested
// quantity. "mg"/"ml" are not in this list, so "500mg" can never be
// read as a quantity. 'packet'/'packets' are pack words (B2.1):
// "2 packet chahiye" is a request for 2 packs.
//
// B2.1 exception (see parseInquiry): a bare "<number> tablet(s)/
// capsule(s)" phrase is NOT always a quantity. Tablet/capsule words are
// dosage forms that also sit in product names, so "BRUFEN 400 TABLET"
// is a strength-less product mention (400 = the strength), not a request
// for 400 tablets. Pack/box/strip/unit/pc/piece phrases are always
// quantities — those words never carry a strength.
const UNIT_WORDS = [];
for (const e of LEXICON_ENTRIES) {
  if (lexiconIsInert(e)) continue;
  const isPackOrStrip = e.category === 'UNIT' && (e.unitKind === 'pack' || e.unitKind === 'strip');
  const isUnit = e.category === 'UNIT' && e.unitKind === 'unit' && e.quantityUsable;
  const isFormUnit = e.category === 'UNIT_FORM' && e.quantityUsable;
  if (!isPackOrStrip && !isUnit && !isFormUnit) continue;
  UNIT_WORDS.push(...lexiconSingleSurfaces(e));
}
UNIT_WORDS.sort((a, b) => b.length - a.length);
const UNIT_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS.map(escapeRegExp).join('|')})\\b`);
// Dosage-form unit words (see the B2.1 note above): only these are subject
// to the strength-vs-quantity guard in parseInquiry. UNIT_FORM entries
// with quantityUsable true + UNIT entries with formUnit true (goli/goliyan).
const FORM_UNIT_WORDS = new Set();
for (const e of LEXICON_ENTRIES) {
  if (lexiconIsInert(e)) continue;
  if ((e.category === 'UNIT_FORM' && e.quantityUsable) || e.formUnit) {
    for (const s of lexiconSingleSurfaces(e)) FORM_UNIT_WORDS.add(s);
  }
}

// Barcode-shaped tokens: the shop's own codes (PD00003116, PRD-03116) and
// EAN-style all-digit codes (8-14 digits). Minimum lengths keep ordinary
// words and strengths out: "500mg" starts with a digit, "abc" is too short.
const BARCODE_RE = /^(?:prd-\d{3,}|\d{8,14}|[a-z]{1,4}\d{5,})$/;

// Extraction rules (deterministic regex only):
//  - barcode: the FIRST barcode-shaped token, if any (removed from the
//    product text — it is an identifier, not part of the name).
//  - quantity/unit: the FIRST "<number> <unit word>" phrase that is a real
//    purchase quantity ("2 packs", "5 strips", "10 tablets"). The number
//    is the requested quantity and the phrase is removed from the product
//    text. A strip has no known size in the catalogue (no strip_size
//    column), so it is reported as unit 'unit' with the raw word
//    preserved in `unitWord` — the engine must NOT treat "5 strips" as 5
//    single units or 5 packs; see the NOTE in
//    whatsapp-automation/NOTES-matching-pricing.md.
//    B2.1 strength-vs-quantity guard: a bare "<number> tablet(s)/
//    capsule(s)" phrase is a quantity ONLY when no product-name token
//    precedes the number, or when a strength token is already present
//    in the message. "BRUFEN 400 TABLET" → no quantity (400 is the
//    strength, productText keeps "brufen 400 tablet"); "2 tablets
//    chahiye" → quantity 2; "BRUFEN 400MG 2 TABLETS" → quantity 2
//    (400mg is already the strength, so 2 cannot be one). If no phrase
//    qualifies, quantity stays null and the tokens are left untouched —
//    the matcher then clarifies instead of answering about a guessed
//    quantity.
//  - strengthTokens / formTokens: every token in the message matching
//    STRENGTH_RE / FORM_WORDS (kept in the product text — "panadol tablet
//    500mg" only matches as a prefix with them in place).
//  - strengthTokens / formTokens: every token in the message matching
//    STRENGTH_RE / FORM_WORDS (kept in the product text — "panadol tablet
//    500mg" only matches as a prefix with them in place).
//  - productText: what is left after removing the barcode token and the
//    quantity phrase, with leading/trailing English filler stripped.
function parseInquiry(text) {
  const normalized = normalizeInquiry(text);
  let tokens = normalized ? normalized.split(' ') : [];

  let barcode = null;
  const barcodeIdx = tokens.findIndex((t) => BARCODE_RE.test(t));
  if (barcodeIdx !== -1) {
    barcode = tokens[barcodeIdx];
    tokens = tokens.filter((_, i) => i !== barcodeIdx);
  }

  // Strength / form tokens are read BEFORE the quantity phrase is removed:
  // "10 tablets" is both a quantity phrase and a form word, and the form
  // must survive for narrowing. Phase 1: the strength tokens are read
  // from the JOINED tokens ("10 mg" -> "10mg", "das mg" -> "10mg"),
  // so a spaced strength is a strength token here too — but the main
  // token list (and the productText) keeps the original spacing
  // ("PREMARIN 0.3 MG TABS" stays "premarin 0.3 mg tabs"); the join
  // is a recognition step, not a rewrite of what the customer wrote.
  const strengthTokens = [...new Set(joinStrengthTokens(tokens).filter((t) => STRENGTH_RE.test(t)))];
  const formTokens = [...new Set(tokens.filter((t) => FORM_WORDS.has(t)))];

  // Scan every "<number> <unit word>" phrase in order and take the first
  // one that is a real purchase quantity (B2.1 guard — see the
  // extraction-rules comment above).
  let quantity = null;
  let unit = null;
  let unitWord = null;
  const joined = tokens.join(' ');
  const qtyRe = new RegExp(UNIT_RE.source, 'g');
  let qm = null;
  let m;
  while ((m = qtyRe.exec(joined)) !== null) {
    const word = m[2];
    if (FORM_UNIT_WORDS.has(word)) {
      const before = joined.slice(0, m.index).trim().split(' ').filter(Boolean);
      const hasProductTokenBefore = before.some((t) => !FILLER.has(t));
      if (hasProductTokenBefore && strengthTokens.length === 0) continue;
    }
    qm = m;
    break;
  }
  if (qm) {
    quantity = Number(qm[1]);
    unitWord = qm[2];
    if (unitWord === 'pack' || unitWord === 'packs' || unitWord === 'packet' || unitWord === 'packets' || unitWord === 'box' || unitWord === 'boxes') {
      unit = 'pack';
    } else {
      // unit(s), pc(s), piece(s), tablet(s), capsule(s) — and strip(s), which
      // is a lossy approximation: see the extraction-rules comment above.
      unit = 'unit';
    }
    tokens = normalizeInquiry(joined.slice(0, qm.index) + ' ' + joined.slice(qm.index + qm[0].length)).split(' ').filter(Boolean);
  }

  // Edge filler only (see FILLER comment). If the whole message was filler,
  // productText is '' and the matcher returns unmatched.
  while (tokens.length && FILLER.has(tokens[0])) tokens.shift();
  while (tokens.length && FILLER.has(tokens[tokens.length - 1])) tokens.pop();

  return {
    normalized,
    barcode,
    quantity,
    unit,
    unitWord,
    strengthTokens,
    formTokens,
    productText: tokens.join(' '),
  };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function toCandidate(row, availableUnits) {
  const c = {
    id: Number(row.id),
    name: row.name,
    formulation: row.formulation ?? null,
    pack_size: row.pack_size !== null && row.pack_size !== undefined ? Number(row.pack_size) : null,
    unit_sale_price: row.unit_sale_price !== null && row.unit_sale_price !== undefined
      ? Number(row.unit_sale_price) : null,
    pack_sale_price: row.pack_sale_price !== null && row.pack_sale_price !== undefined
      ? Number(row.pack_sale_price) : null,
    // Carried for the pricing adapter's unbatched segment (see
    // PRODUCT_COLS). Null when the row has none — never defaulted, so a
    // caller can tell "unknown" from "zero stock".
    quantity: row.quantity !== null && row.quantity !== undefined
      ? Number(row.quantity) : null,
  };
  // Candidates carry real DB names for the engine's clarification replies.
  // Internal IDs are never put into a customer-facing string by this module;
  // `id` here is the engine's key, not display text.
  if (availableUnits !== undefined) c.available_units = availableUnits;
  return c;
}

function escapeLike(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

async function firstTokenQuery(conn, firstToken) {
  const [rows] = await conn.query(
    `SELECT ${PRODUCT_COLS} FROM products p WHERE p.name LIKE ? ESCAPE '\\' ORDER BY p.name LIMIT ${FIRST_TOKEN_LIMIT}`,
    [`${escapeLike(firstToken)}%`]
  );
  return rows;
}

// One narrowing token matches a candidate when some token of the candidate's
// normalised name is in the same form class (tab ~ tablet), or is exactly
// equal (strength tokens: "500mg" must not match "5000mg"). Strength
// tokens compare on the CANONICAL form (Phase B2.2-strength): the
// customer's shorthand "2/500mg" must match the catalogue's
// "2mg/500mg". A strength token only ever matches a token that is
// itself a strength in the name — "500mg" does not match "1mg/500mg",
// so a strength shared by several variants never narrows to one.
function tokenMatchesName(token, nameTokens) {
  const cls = FORM_CLASS[token];
  if (cls) return nameTokens.some((n) => FORM_CLASS[n] === cls || n === token);
  if (STRENGTH_RE.test(token)) {
    const want = canonicalStrengthToken(token);
    return nameTokens.some((n) => STRENGTH_RE.test(n) && canonicalStrengthToken(n) === want);
  }
  return nameTokens.includes(token);
}

function narrowByTokens(rows, parsed) {
  const narrowing = [...new Set([...parsed.strengthTokens, ...parsed.formTokens])];
  if (!narrowing.length) return rows;
  return rows.filter((r) => {
    const nameTokens = normalizeInquiry(r.name).split(' ').filter(Boolean);
    return narrowing.every((t) => tokenMatchesName(t, nameTokens));
  });
}

// Progressive trailing-token drop: "brufen 400 ka rate kya hai" tries
// "brufen 400 ka rate kya hai", "... kya", "... rate", "... ka", then
// "brufen 400". A trailing token that is a strength or form token is NEVER
// dropped — it is part of the product name ("panadol tablet 500mg" must not
// degrade to "panadol tablet").
function prefixAttempts(parsed) {
  const tokens = parsed.productText ? parsed.productText.split(' ') : [];
  const attempts = [];
  let cur = [...tokens];
  while (cur.length) {
    attempts.push(cur.join(' '));
    const last = cur[cur.length - 1];
    if (STRENGTH_RE.test(last) || FORM_WORDS.has(last)) break;
    cur = cur.slice(0, -1);
  }
  return attempts;
}

function unmatched(method) {
  return { decision: 'unmatched', method, candidates: [], selectedId: null, matchedQuery: null };
}

// matchProduct(conn, parsed, opts) — `parsed` is a parseInquiry() result (a raw
// string is parsed first for convenience). `conn` is any object with a
// mysql2-style .query() (a pool, or a connection from pool.getConnection(),
// exactly as bookerOrders' callers obtain one — see routes/booker.js).
// `opts.normalizeName` (optional): the function that normalised the
// customer's message (the engine passes romanUrdu.normalizeMessage).
// When supplied, the F-1 full-text name attempt runs as a FALLBACK
// (see matchByFullText) — only when the existing flow below finds
// nothing. Callers that pass no opts keep exactly the old behaviour.
//
// FALLBACK, not first: the full-text attempt drops trailing tokens to
// reach a name, and a genuine quantity phrase is a trailing token —
// running it first would drop "do packs" from "Panadol do packs",
// prefix-match the bare brand, and clear the genuine quantity 2
// (and "novidat tablet 2" would prefix-match the 250mg variant).
// The existing flow already handles every message it can see; the
// full-text attempt exists only for names it cannot see (the quantity
// phrase ate the name, or the spelling map rewrote its first token).
async function matchProduct(conn, parsed, opts) {
  if (!conn || typeof conn.query !== 'function') {
    throw new TypeError('matchProduct requires a conn with a .query() method');
  }
  if (typeof parsed === 'string') parsed = parseInquiry(parsed);
  if (!parsed || typeof parsed !== 'object') {
    throw new TypeError('matchProduct requires a parseInquiry() result or a string');
  }

  // F-1 fallback (see the header): the whole normalised message as a
  // product name, tried ONLY when the existing flow below returns
  // 'unmatched'. Returns the full-text match, or null.
  const fullTextFallback = async () => {
    if (!opts || typeof opts.normalizeName !== 'function') return null;
    return matchByFullText(conn, parsed, opts.normalizeName);
  };

  // (1) Exact barcode / product code. A barcode that matches nothing falls
  // through to name matching when name text remains ("PD99999999 panadol"
  // still finds Panadol by name); with no name text it is unmatched.
  if (parsed.barcode) {
    // LOWER() on both sides: the parsed token is lower-cased, the stored
    // codes are UPPER-CASE, and SQLite `=` is case-sensitive while MySQL
    // `=` is not — without LOWER() this lookup would fail on SQLite.
    const [rows] = await conn.query(
      `SELECT ${PRODUCT_COLS} FROM products p WHERE LOWER(p.barcode) = ? OR LOWER(p.product_code) = ?`,
      [parsed.barcode, parsed.barcode]
    );
    if (rows.length === 1) {
      return {
        decision: 'exact_barcode', method: 'barcode',
        candidates: [toCandidate(rows[0])], selectedId: Number(rows[0].id),
        matchedQuery: parsed.productText || parsed.barcode,
      };
    }
    if (rows.length > 1) {
      return {
        decision: 'ambiguous', method: 'barcode',
        candidates: rows.map((r) => toCandidate(r)), selectedId: null,
        matchedQuery: parsed.productText || parsed.barcode,
      };
    }
    if (!parsed.productText) return unmatched('barcode');
  }

  // The quantity phrase may already have eaten the name
  // ("DO ONE TAB" -> "do 1 tab" -> quantity 1, empty productText):
  // the existing flow has nothing to work with, so the full-text
  // fallback is the only chance.
  if (!parsed.productText) {
    return (await fullTextFallback()) || unmatched(null);
  }

  // One first-token fetch serves the exact-name and prefix steps: every
  // candidate name starts with the first token, and all further checks
  // (exact equality, prefix) run on normalised names in JS, where the
  // irregular DB spacing is already collapsed (see FIRST_TOKEN_LIMIT).
  const firstToken = parsed.productText.split(' ')[0];
  const tokenRows = await firstTokenQuery(conn, firstToken);

  // (2) Exact name (normalised both sides — see the module header).
  const exact = tokenRows.filter((r) => normalizeInquiry(r.name) === parsed.productText);
  if (exact.length === 1) {
    return {
      decision: 'exact_name', method: 'exact_name',
      candidates: [toCandidate(exact[0])], selectedId: Number(exact[0].id),
      matchedQuery: parsed.productText,
    };
  }
  if (exact.length > 1) {
    return {
      decision: 'ambiguous', method: 'exact_name',
      candidates: exact.map((r) => toCandidate(r)), selectedId: null,
      matchedQuery: parsed.productText,
    };
  }

  // (3) Name prefix: progressive trailing-token drop, evaluated as a JS
  // startsWith on normalised names. If no attempt matches, fall back to
  // the whole first-token set and let strength/form narrowing decide —
  // this is what resolves non-adjacent strengths ("panadol 500mg":
  // "tablet" sits between brand and strength in the stored name, so no
  // prefix of the full text can match; the brand prefix + strength
  // narrowing finds it).
  let rows = [];
  let method = 'prefix';
  let matchedQuery = null;
  const attempts = prefixAttempts(parsed);
  for (const attempt of attempts) {
    rows = tokenRows.filter((r) => normalizeInquiry(r.name).startsWith(attempt));
    if (rows.length) {
      matchedQuery = attempt;
      break;
    }
  }
  if (!rows.length) {
    rows = tokenRows;
    method = 'prefix_first_token';
    // No prefix attempt matched: report the MOST SPECIFIC query tried
    // (the last attempt — trailing filler is already dropped by
    // construction, and a trailing strength/form token is part of the
    // product description, e.g. 'brufen 300mg tablet'). That is more
    // accurate than the bare first token for the clarification reply.
    if (rows.length) matchedQuery = attempts.length ? attempts[attempts.length - 1] : firstToken;
  }
  // The first token fetched nothing ("Seven Seas" -> "saat seas",
  // but no catalogue name starts with "saat"): the existing flow has
  // nothing to work with, so the full-text fallback is the only chance.
  if (!rows.length) return (await fullTextFallback()) || unmatched(method);

  return resolvePrefixCandidates(conn, rows, method, matchedQuery, parsed);
}

// Shared tail of the prefix flow: narrow the rows by the strength /
// form tokens in the parse, then annotate the survivors with stock +
// retail price (annotation only — it NEVER selects) and return the
// unique / ambiguous / unsafe outcome. Extracted verbatim so the F-1
// full-text attempt below reuses exactly the same outcome rules.
async function resolvePrefixCandidates(conn, rows, method, matchedQuery, parsed) {
  const survivors = narrowByTokens(rows, parsed);
  if (!survivors.length) {
    // Look-alikes exist but none matches the requested strength/form.
    // Returning them (unpicked) lets the engine clarify; picking one would
    // be a guess — e.g. Brufen 300mg when only 200mg/400mg exist.
    return {
      decision: 'unsafe_match', method,
      candidates: rows.map((r) => toCandidate(r)), selectedId: null,
      matchedQuery,
    };
  }

  // Stock and effective retail price are fetched for the survivors only
  // (one stock query + one batch query, via the sibling adapters — no
  // wholesale price is ever consulted). They ANNOTATE the candidates with
  // available_units for the engine's clarification reply; they NEVER
  // select a variant. In particular there is NO unique-viable pick: when
  // several survivors remain, exactly one in-stock + priced survivor is
  // still ambiguous — the customer has not clearly identified that
  // variant, so the engine must ask, never answer about it (R6).
  const stock = await getSellableStock(conn, survivors.map((r) => Number(r.id)));
  const prices = await getRetailPrices(conn, survivors);
  const withAvailability = survivors.map((r) => {
    const s = stock.get(Number(r.id));
    const p = prices.get(Number(r.id));
    return {
      row: r,
      availableUnits: s ? s.available_units : 0,
      priced: Boolean(p && (p.unit_price !== null || p.pack_price !== null)),
    };
  });

  const pick = (v) => ({
    decision: 'unique_prefix', method,
    candidates: [toCandidate(v.row, v.availableUnits)],
    selectedId: Number(v.row.id),
    matchedQuery,
  });

  // A single survivor is selected even when out of stock / unpriced — the
  // engine still needs to answer "out of stock" / "price on request" for
  // exactly that product, and exactly one survivor means the customer's
  // prefix identified ONE product. With several survivors the result is
  // ambiguous, however many of them are in stock or priced: no
  // availability/price filter may pick a variant the customer did not
  // clearly name.
  if (withAvailability.length === 1) return pick(withAvailability[0]);
  return {
    decision: 'ambiguous', method,
    candidates: withAvailability.map((v) => toCandidate(v.row, v.availableUnits)),
    selectedId: null,
    matchedQuery,
  };
}

// Progressive trailing-token drop over a token list — the same rule as
// prefixAttempts: a trailing token that is a strength or form token is
// NEVER dropped (it is part of the product name); anything else may
// drop. Used by the F-1 full-text attempt so "DO ONE TAB chahiye"
// reaches the "do 1 tab" attempt.
function fullTextAttempts(fullText) {
  const tokens = fullText ? fullText.split(' ') : [];
  const attempts = [];
  let cur = [...tokens];
  while (cur.length) {
    attempts.push(cur.join(' '));
    const last = cur[cur.length - 1];
    if (STRENGTH_RE.test(last) || FORM_WORDS.has(last)) break;
    cur = cur.slice(0, -1);
  }
  return attempts;
}

// F-1 fix (2026-12-10): match the customer's WHOLE normalised message
// against catalogue names normalised with the SAME function that
// normalised the message (opts.normalizeName — the engine passes
// romanUrdu.normalizeMessage, so query and name can never drift
// apart). The existing flow can never see these names: the quantity
// phrase eats them ("DO ONE TAB" -> "do 1 tab" -> quantity 1, empty
// productText) or the spelling map rewrote their first token
// ("Seven Seas" -> "saat seas", but no catalogue name starts with
// "saat"). The first-token fetch is expanded to the entry's surfaces
// ("saat" also fetches "seven%") for the same reason. Runs ONLY as a
// fallback, when the existing flow found nothing (see matchProduct):
// a genuine quantity phrase is a trailing token, and dropping it to
// force a prefix match would clear a real quantity. When it finds
// nothing the caller returns 'unmatched'.
// Exact-name first, per attempt, then a single prefix attempt per
// attempt — mirroring the existing flow's two-phase structure and its
// narrowing / unique / ambiguous / unsafe outcomes. Returns null when
// nothing matches (the caller then runs the existing flow).
//
// The exact phase is shared (exactFullText) with the exported
// matchExactProductName below, which the engine calls BEFORE the
// follow-up branch: a message that IS a product name ("DO ONE TAB" ->
// "do 1 tab") is read by the follow-up grammar as a unit-price request
// and would otherwise never reach the matcher at all.

// Fetch the catalogue rows whose name starts with the given first
// token (or any surface of the same lexicon entry) and convert each
// name with the message normaliser. One fetch serves every attempt:
// trailing-token drops never change the first token.
async function fetchConvertedRows(conn, firstToken, normalizeName) {
  const fetchTokens = new Set([firstToken, ...(TOKEN_ENTRY_SURFACES.get(firstToken) || [])]);
  const rowsById = new Map();
  for (const tok of fetchTokens) {
    const rows = await firstTokenQuery(conn, tok);
    for (const r of rows) rowsById.set(Number(r.id), r);
  }
  const rows = [...rowsById.values()];
  if (!rows.length) return [];
  return rows.map((r) => ({ row: r, name: normalizeName(r.name) }));
}

// Pure exact-name comparison over already-fetched, already-converted
// rows. One converted name per attempt, in order: a unique exact name
// is an exact_name match; two products sharing one converted name
// are ambiguous (the engine lists them — never a guess).
function exactFullText(converted, attempts) {
  for (const attempt of attempts) {
    const exact = converted.filter((c) => c.name === attempt);
    if (exact.length === 1) {
      return {
        decision: 'exact_name', method: 'full_text_name',
        candidates: [toCandidate(exact[0].row)], selectedId: Number(exact[0].row.id),
        matchedQuery: attempt,
      };
    }
    if (exact.length > 1) {
      return {
        decision: 'ambiguous', method: 'full_text_name',
        candidates: exact.map((c) => toCandidate(c.row)), selectedId: null,
        matchedQuery: attempt,
      };
    }
  }
  return null;
}

// Exact whole-message name lookup. Exported for the engine's
// follow-up pre-check (resolveFollowUp in whatsappAutomation.js):
// exact only, so a bare form word ("cap", "1 tab") never exactly
// equals a product name and a genuine follow-up is unaffected.
// Returns an exact_name/ambiguous match, or null.
async function matchExactProductName(conn, normalizedText, normalizeName) {
  if (!normalizedText || typeof normalizeName !== 'function') return null;
  const attempts = fullTextAttempts(normalizedText);
  if (!attempts.length) return null;
  const firstToken = attempts[0].split(' ')[0];
  if (!firstToken) return null;
  const converted = await fetchConvertedRows(conn, firstToken, normalizeName);
  if (!converted.length) return null;
  return exactFullText(converted, attempts);
}

async function matchByFullText(conn, parsed, normalizeName) {
  const fullText = parsed.normalized;
  if (!fullText || typeof normalizeName !== 'function') return null;
  const attempts = fullTextAttempts(fullText);
  if (!attempts.length) return null;
  const firstToken = attempts[0].split(' ')[0];
  if (!firstToken) return null;
  const converted = await fetchConvertedRows(conn, firstToken, normalizeName);
  if (!converted.length) return null;
  // Exact first, per attempt, in order.
  const exact = exactFullText(converted, attempts);
  if (exact) return exact;
  // Prefix, per attempt, in order.
  for (const attempt of attempts) {
    const prefixed = converted.filter((c) => c.name.startsWith(attempt));
    if (!prefixed.length) continue;
    return resolvePrefixCandidates(conn, prefixed.map((c) => c.row), 'full_text_name', attempt, parsed);
  }
  return null;
}

module.exports = {
  normalizeInquiry,
  parseInquiry,
  matchProduct,
  matchExactProductName,
  canonicalStrengthToken,
  strengthTokensInText,
  FIRST_TOKEN_LIMIT,
};
