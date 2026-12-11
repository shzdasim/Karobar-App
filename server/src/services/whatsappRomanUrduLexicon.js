// WhatsApp Roman Urdu lexicon — Phase B2.2-RU Phase 1 (2026-12-09).
// Deterministic only. NO AI, NO fuzzy matching, NO edit distance, NO
// phonetic similarity, NO runtime spelling correction.
//
// Data: server/src/data/whatsapp-roman-urdu-lexicon.json (334 canonical
// entries, 329 hand-reviewed variants — every variant approved once by
// a human reviewer; see server/src/data/whatsapp-roman-urdu-review.json
// for the 3,990 rejected candidates and the 48 catalogue collisions,
// each with an explicit resolution). Phase 3 added numbers 13-99
// (87 entries, 98 variants); see the Phase 3 review in the same file.
//
// TWO REPRESENTATIONS (spec refinement 1 + §13 design rule):
//   - Original: the exact customer text after only safe transport-level
//     cleanup (normalizeInquiry: lowercase + punctuation). This is what
//     the product matcher receives. It is NEVER rewritten here.
//   - Discourse view: approved discourse-token normalisation ONLY, used
//     for intent recognition and supported quantity parsing. Product
//     names, strengths and formulation tokens are never in the map, so
//     they pass through the discourse view byte-identical.
// Runtime lookup is EXACT-TOKEN ONLY against the approved map below.
// An unapproved spelling stays unrecognised.
//
// What is deliberately NOT in the flat runtime map:
//   - para / padi / pari (mapGlobally=false): real customer availability
//     words, but their meaning exists ONLY inside a supported sentence
//     pattern. lookupDiscourseToken('pari') returns null; use
//     matchesAvailabilityPattern() instead (see below).
//
// Number words resolve to their canonical SPELLING in the discourse view
// ('ek' -> 'aik'); they are NEVER converted to digits here. A number
// becomes a quantity only in the existing quantity contexts
// (immediately before a unit word), exactly as today. Phase 3: numbers
// 1-99 are in the lexicon; 'saath' (60) resolves to 'saath', never to
// 'saat' (7) — the two stay distinct in every map.
'use strict';

const { normalizeInquiry } = require('./whatsappProductMatch');
const LEXICON = require('../data/whatsapp-roman-urdu-lexicon.json');

// ---------------------------------------------------------------------------
// Runtime map: approved single-token surface form -> canonical entry.
// ---------------------------------------------------------------------------

const VARIANT_MAP = new Map(); // token -> { id, canonical, category, language, quantityUsable, contextDependent }
const PHRASE_MAP = new Map(); // 'token token' -> { id, canonical, category, ... } (2-4 tokens, longest first)

function entryRef(entry) {
  return {
    id: entry.id,
    canonical: entry.canonical,
    category: entry.category,
    language: entry.language,
    quantityUsable: !!entry.quantityUsable,
    contextDependent: !!entry.contextDependent,
  };
}

for (const entry of LEXICON.entries) {
  const ref = entryRef(entry);
  const addToken = (token) => {
    if (VARIANT_MAP.has(token)) {
      // The lexicon build validates this cannot happen: one spelling maps
      // to exactly one canonical entry. Fail loudly rather than silently
      // preferring one meaning.
      throw new Error(`[whatsapp-lexicon] spelling "${token}" maps to two canonical entries`);
    }
    VARIANT_MAP.set(token, ref);
  };
  const addPhrase = (phrase) => {
    if (PHRASE_MAP.has(phrase)) {
      throw new Error(`[whatsapp-lexicon] phrase "${phrase}" maps to two canonical entries`);
    }
    PHRASE_MAP.set(phrase, ref);
  };
  const isPhrase = entry.canonical.includes(' ');
  if (isPhrase) {
    // A phrase entry's canonical form is itself a phrase; its variants
    // are phrases too — EXCEPT a single-token variant ('wsalam' for
    // 'wa alaikum assalam', 'khushamdeed' for 'khush amdeed', Phase 2):
    // a single token is a token, not a phrase, and belongs in
    // VARIANT_MAP, or lookupDiscourseToken never resolves it and the
    // discourse view never recognises it. (Before Phase 2 no phrase
    // entry had a single-token variant, so the branch never needed the
    // split.)
    addPhrase(entry.canonical);
    for (const variant of entry.variants || []) {
      if (variant.spelling.includes(' ')) addPhrase(variant.spelling);
      else if (entry.mapGlobally) addToken(variant.spelling);
    }
  } else if (entry.canonical.includes('-')) {
    // Single hyphenated token (e.g. 'barah-e-karam', 'assalam-o-alaikum'):
    // a token, not a phrase. Its spaced variant (if any) is a phrase.
    if (entry.mapGlobally) addToken(entry.canonical);
    for (const variant of entry.variants || []) {
      if (variant.spelling.includes(' ')) addPhrase(variant.spelling);
      else if (entry.mapGlobally) addToken(variant.spelling);
    }
  } else if (entry.mapGlobally) {
    addToken(entry.canonical);
    for (const variant of entry.variants || []) {
      if (variant.spelling.includes(' ')) addPhrase(variant.spelling);
      else addToken(variant.spelling);
    }
  } else {
    // mapGlobally=false (para/padi/pari): present in the lexicon data
    // with their category and notes, but deliberately absent from both
    // runtime maps. See matchesAvailabilityPattern().
    for (const variant of entry.variants || []) {
      if (variant.spelling.includes(' ')) addPhrase(variant.spelling);
    }
  }
}

// Longest phrase first, so 'kya chal raha hai' wins over 'kya haal hai'
// style overlaps and a 3-token phrase is never shadowed by a 2-token one.
const PHRASES_BY_LENGTH = [...PHRASE_MAP.keys()].sort((a, b) => {
  const la = a.split(' ').length;
  const lb = b.split(' ').length;
  return lb - la || b.length - a.length;
});
const MAX_PHRASE_TOKENS = Math.max(1, ...PHRASE_MAP.keys().map((p) => p.split(' ').length));

// ---------------------------------------------------------------------------
// Derived parser views (Phase 1, spec §4.0): the lexicon JSON is the
// single authority. Every parser view below is derived at load time from
// the entries by category + intentScope; there is no hand-maintained
// local set for any of them. An entry with intentScope ["none"] is
// excluded from every view (recognition-only: it exists in the discourse
// view but never enters a grammar). Existing entries carry no
// intentScope and are included by their category alone; new entries
// carry an explicit intentScope.
//
// NOTE on the require cycle: whatsappProductMatch.js cannot require this
// module (this module requires it for normalizeInquiry), so the matcher
// derives its own views (STRENGTH units, FORM_WORDS, FILLER,
// UNIT_WORDS) from the same JSON directly — same source of truth, same
// derivation rules, documented there. Do not let the two derivations
// drift: the loader's views and the matcher's views must agree on every
// surface.
// ---------------------------------------------------------------------------

// Surfaces of one entry that are globally recognised: single-token
// spellings only when mapGlobally (para/padi/pari are context-only and
// contribute nothing here); phrase spellings always (a phrase variant
// of a mapGlobally=false entry IS in PHRASE_MAP).
function entrySurfaces(entry) {
  const out = [];
  const spellings = [entry.canonical, ...(entry.variants || []).map((v) => v.spelling)];
  for (const s of spellings) {
    if (s.includes(' ')) out.push(s);
    else if (entry.mapGlobally) out.push(s);
  }
  return out;
}

function hasScope(entry, scope) {
  return Array.isArray(entry.intentScope) && entry.intentScope.includes(scope);
}

function isInert(entry) {
  return hasScope(entry, 'none');
}

function actionOf(entry) {
  return entry.action || 'none';
}

// A Set of surfaces for entries matching `pred` (phrases included — a
// discourse token can be a phrase, e.g. "pack ki qeemat").
function surfacesWhere(pred) {
  const out = new Set();
  for (const entry of LEXICON.entries) {
    if (isInert(entry)) continue;
    if (!pred(entry)) continue;
    for (const s of entrySurfaces(entry)) out.add(s);
  }
  return out;
}

// A Set of SINGLE-token surfaces only (for views that never see a
// phrase token: the matcher sets, the number map, the spelling map).
function singleSurfacesWhere(pred) {
  const out = new Set();
  for (const entry of LEXICON.entries) {
    if (isInert(entry)) continue;
    if (!pred(entry)) continue;
    for (const s of entrySurfaces(entry)) {
      if (!s.includes(' ')) out.add(s);
    }
  }
  return out;
}

// NUMBER_WORDS: spelling -> number, from the NUMBER category. The number
// comes from the entry id (num-1..num-99). A plain object (not a Map) so
// the measurement loop's `NUMBER_WORDS[token] !== undefined` and the
// numbers test's Object.keys() keep working.
const NUMBER_WORDS = Object.create(null);
for (const entry of LEXICON.entries) {
  if (entry.category !== 'NUMBER') continue;
  const n = Number(String(entry.id).replace('num-', ''));
  if (!Number.isInteger(n) || n < 1 || n > 99) {
    throw new Error(`[whatsapp-lexicon] number entry ${entry.id} has no num-N id`);
  }
  for (const s of entrySurfaces(entry)) NUMBER_WORDS[s] = n;
}
const NUMBER_WORD_SET = new Set(Object.keys(NUMBER_WORDS));

// SPELLING_MAP: single-token variant spelling -> canonical, for every
// entry EXCEPT UNIT_FORM. normalizeMessage applies it before any parse
// decision, so the matcher sees the canonical form ("milligram" ->
// "mg", "keemat" -> "qeemat", "one" -> "aik"). Phrases are not in this
// map (they are matched by the phrase map, not by a single-token
// substitution). The canonical itself is never a key.
//
// UNIT_FORM is excluded on purpose (Phase 1 regression fix): the
// catalogue names use the short forms (TAB, CAP, SYP, INJ, SUSP,
// SOLN, OINT) and matchProduct's prefix step is a string startsWith
// against the name as stored. Mapping "tab" -> "tablet" in
// normalizeMessage turned the customer's "Watest Fefo Same 10mg tab"
// into "... 10mg tablet", which no stored name starts with, so the
// prefix fell back to the first-token set and two same-strength,
// same-form candidates became ambiguous (FEFO engine + partial
// pricing tests). Form-word equivalence is FORM_CLASS's job
// (narrowing), not the spelling map's — "tab" stays "tab" in the
// product text and FORM_CLASS["tab"] === "tablet" still narrows.
const SPELLING_MAP = Object.create(null);
for (const entry of LEXICON.entries) {
  if (!entry.mapGlobally) continue;
  if (entry.category === 'UNIT_FORM') continue;
  for (const v of entry.variants || []) {
    if (v.spelling.includes(' ')) continue;
    if (v.spelling === entry.canonical) continue;
    SPELLING_MAP[v.spelling] = entry.canonical;
  }
}

// PRICE_WORDS: the price grammar's words. PRICE category + any entry
// whose intentScope contains "price". Phrases included ("pack ki
// qeemat", "how much" are discourse tokens).
const PRICE_WORDS = surfacesWhere((e) => e.category === 'PRICE' || hasScope(e, 'price'));

// REAL_PRICE_WORDS: the price words that actually ASK about a price.
// PRICE_WORDS minus the surfaces of entries that DESCRIBE a price
// (comparatives, currency markers, amount words) rather than asking
// for one. Those words stay in PRICE_WORDS (so "kitne rupay?" still
// parses) but a bare number with only them ("10 rupay", "2 rs") is
// ambiguous, never a pack price — see the Phase 3 §27 guard in
// parseFollowUp.
const REAL_PRICE_EXCLUDED_IDS = new Set([
  'kam', 'zyada', 'sasta', 'sasti', 'mehnga', 'mehngi',
  'rupay', 'rupees', 'paisa', 'paisay', 'rs', 'pkr', 'amount',
  'expensive', 'costly', 'cheap', 'cheaper',
  // The copula, connectors, auxiliaries and politeness words that
  // carry intentScope "price" only so they pass the closed-vocabulary
  // guard — on their own they do not ask about price ("do hai" /
  // "saath hai" is a bare number + "is", never a price question; the
  // Phase 3 §27 guard depends on them NOT being real price words).
  'hai', 'hain', 'ho', 'ga', 'gi', 'ge', 'kya', 'ki', 'ka', 'ke',
  'please', 'zara',
]);
const REAL_PRICE_WORDS = new Set();
for (const entry of LEXICON.entries) {
  if (isInert(entry)) continue;
  if (REAL_PRICE_EXCLUDED_IDS.has(entry.id)) continue;
  if (entry.category !== 'PRICE' && !hasScope(entry, 'price')) continue;
  for (const s of entrySurfaces(entry)) REAL_PRICE_WORDS.add(s);
}

// CURRENCY_WORDS: the PRICE entries that are a currency or an amount
// (rupay, rupees, paisa, paisay, rs, pkr, amt, amount). A number
// immediately before one of these is a currency amount ("bees rupay",
// "2 rs"), never a quantity — parseFollowUp returns null for it, so a
// currency amount is never a follow-up. (A real price word next to
// one of these, "kitne rupay?", is still a price question.)
const CURRENCY_ENTRY_IDS = new Set([
  'rupay', 'rupees', 'paisa', 'paisay', 'rs', 'pkr', 'amount',
]);
const CURRENCY_WORDS = surfacesWhere((e) => CURRENCY_ENTRY_IDS.has(e.id));

// AVAIL_WORDS: AVAILABILITY category + intentScope "availability".
// Phrases included ("do you have", "in stock", "out of stock").
// Excluded by entry id (reproducing the hand set exactly): the copula
// "hai"/"hain" (they are price words, not availability triggers —
// "Pack ki kimat kitni hai?" must be a price question, never
// availability) and the present-tense "mojood"/"milta"/"milti" (the
// hand set deliberately left them out: a bare "milta" does not ask
// about stock the way "mil"/"milega" does). The PHRASE entries
// "milta hai" / "milti hai" are separate ids and ARE included — a
// complete "is it available?" phrase does ask about stock.
const AVAIL_EXCLUDED_IDS = new Set(['hai', 'hain', 'mojood', 'milta', 'milti']);
const AVAIL_WORDS = surfacesWhere((e) =>
  (e.category === 'AVAILABILITY' || hasScope(e, 'availability')) &&
  !AVAIL_EXCLUDED_IDS.has(e.id));

// PACK_WORDS / STRIP_WORDS / follow-up UNIT_WORDS: UNIT entries by
// unitKind. A container (dabba/dabbi/dabbe) is in NONE of them — a
// dabba follow-up fails the guard and clarifies, shipped behaviour.
// UNIT_FORM entries that are quantity-usable (tablet, capsule, sachet,
// vial) join the follow-up UNIT_WORDS.
const PACK_WORDS = singleSurfacesWhere((e) => e.category === 'UNIT' && e.unitKind === 'pack');
const STRIP_WORDS = singleSurfacesWhere((e) => e.category === 'UNIT' && e.unitKind === 'strip');
const FOLLOW_UP_UNIT_WORDS = singleSurfacesWhere((e) =>
  (e.category === 'UNIT' && e.unitKind === 'unit' && e.quantityUsable) ||
  (e.category === 'UNIT_FORM' && e.quantityUsable));

// FILLER_WORDS (follow-up closed-vocabulary guard): the discourse words
// that carry no product meaning. Categories ENGLISH_FUNCTION,
// CONNECTOR, REQUEST_PRONOUN, REQUEST_ACTION, POLITENESS + any entry
// with intentScope "discourse". Phrases included ("i need" is a phrase
// token in the discourse view). MEDICAL, DELIVERY_PAYMENT, NEGATION,
// CONFIRMATION, GREETING and SMALL_TALK are deliberately NOT here: a
// message carrying one of those words is not a follow-up ("dose kya
// hai?" must not become a pack price; "Delivery charges kitne hain?"
// must hand over, not price a pack).
// Parser-level exceptions (never lexicon tokens): 'a'/'an' (the a/an +
// unit = 1 rule), 'i' (single letter, the English pronoun — Q-1 "I
// need 3 tablets"), 'my' (NOT a lexicon entry: MY MYO TAB starts with
// MY, so it must never be a lexicon token or a matcher-FILLER word; it
// is allowed here only so "my 2 packs" still parses).
const FILLER_WORDS = surfacesWhere((e) =>
  ['ENGLISH_FUNCTION', 'CONNECTOR', 'REQUEST_PRONOUN', 'REQUEST_ACTION', 'POLITENESS'].includes(e.category) ||
  hasScope(e, 'discourse'));
for (const t of ['a', 'an', 'i', 'my']) FILLER_WORDS.add(t);

// GREETING_WORDS: GREETING category surfaces. 'wa'/'o' are fragments
// and are not lexicon tokens, so they drop out here by design.
// GREETING_WORDS: GREETING category single-token surfaces, MINUS the
// farewell words (allah, hafiz, khuda, phir and the "khuda hafiz" /
// "allah hafiz" phrases): they are GREETING entries in the lexicon
// because the category covers greetings AND farewells, but they are
// NOT greeting words — "Allah hafiz" is a farewell, and isGreeting
// must not claim it (the engine checks greeting before the
// conversational intent, so a farewell would get a greeting reply).
// withoutGreetings in the intents module must also not strip them
// before isFarewell can see them. 'khush rahiye' (Phase 2) is a
// farewell too (spec §2.3: a blessing/farewell phrase, not thanks):
// GREETING category, scope ['greeting'], but excluded here so
// isGreeting does not claim it; isFarewell gains the (khush + rahiye)
// pair in the intents module.
const GREETING_EXCLUDED_IDS = new Set(['allah', 'hafiz', 'khuda', 'phir', 'khuda-hafiz', 'allah-hafiz', 'khush-rahiye']);
const GREETING_WORDS = surfacesWhere((e) => e.category === 'GREETING' && !GREETING_EXCLUDED_IDS.has(e.id));

// CONFIRMATION_WORDS / CONFIRMATION_CORE: CONFIRMATION category
// single-token surfaces. CORE is the same set (every confirmation word
// is a core word); WORDS adds the copula 'hai' so "theek hai" / "sahi
// hai" count, while 'hai' alone is not a confirmation (the core check
// requires a CORE word). Phrase entries ("theek hai", "ji haan") split
// into words in the intent checks, so they need no separate entry here.
const CONFIRMATION_CORE = singleSurfacesWhere((e) => e.category === 'CONFIRMATION');
const CONFIRMATION_WORDS = new Set([...CONFIRMATION_CORE, 'hai']);

// THANKS_CORE / THANKS_WORDS (Phase 2, spec §4.8): POLITENESS
// entries with intentScope "thanks" (shukriya, meherbani, bohat,
// you — scope annotations, Phase 2 lexicon build). CORE is the
// single-token surfaces; WORDS adds the split-words of thanks phrases
// and intensifiers so "thanks so much" / "thank you very much" count:
// 'thank' (split-word of "thank you" / "thank you very much" — NOT a
// lexicon entry), 'so'/'much'/'very'/'a'/'lot'/'many' (intensifiers and
// the words of "thanks a lot" / "thank you so much"), 'you' (split-word
// of "thank you" — the ENGLISH_FUNCTION 'you' entry, scope ['thanks'],
// which the POLITENESS-only derivation above does not catch). 'much' is an
// ENGLISH_FUNCTION price-scope entry and 'many' a QUESTION entry —
// they enter THANKS_WORDS ONLY via this exception, never via their
// lexicon scope. 'so'/'very'/'a'/'lot' are not lexicon entries at all.
// A thanks word on its own is never a thanks intent (the core check
// requires a CORE word); WORDS exists for the whole-message rule in
// the intents module.
const THANKS_CORE = singleSurfacesWhere((e) =>
  e.category === 'POLITENESS' && hasScope(e, 'thanks'));
THANKS_CORE.add('thank');
const THANKS_WORDS = new Set([...THANKS_CORE, 'so', 'much', 'very', 'a', 'lot', 'many', 'you']);

// PAYMENT_WORDS (Phase 2, spec §4.8): the payment vocabulary. The
// PAYMENT_METHOD category (cash, online, card, jazzcash, easypaisa,
// bank, udhaar, cod, ...) plus DELIVERY_PAYMENT entries with
// intentScope "payment" (payment, cash, online, udhaar, cod,
// cash-on-delivery, ...). Replaces the hand set {payment, online,
// udhaar, cash, cod} in the intents module. 'charge' is a
// DELIVERY_PAYMENT entry with NO scope (D-4 "Delivery charges kitne
// hain?" must stay delivery, not payment), so it is deliberately not
// here.
const PAYMENT_WORDS = singleSurfacesWhere((e) =>
  e.category === 'PAYMENT_METHOD' ||
  (e.category === 'DELIVERY_PAYMENT' && hasScope(e, 'payment')));

// HUMAN_WORDS (Phase 2, spec §4.8): the human-support vocabulary.
// Single-token surfaces of DELIVERY_PAYMENT entries with intentScope
// "human" (staff, call, human, ...). Parser-level exceptions (never
// lexicon entries): 'agent'/'operator' (the English words for a human
// agent) and 'insaan' (the Roman Urdu word for "human" — the spec has
// no verdict row for it, so it lives here as an exception, same pattern
// as CONFIRMATION_WORDS' 'hai' and FILLER_WORDS' 'a'/'an'/'i'/'my').
const HUMAN_WORDS = singleSurfacesWhere((e) =>
  e.category === 'DELIVERY_PAYMENT' && hasScope(e, 'human'));
for (const t of ['agent', 'operator', 'insaan']) HUMAN_WORDS.add(t);

// NEGATION_MARKER_WORDS / NEGATION_MARKER_PHRASES: the isNegation
// markers. NEGATION entries with intentScope "negation" and action
// "none" (the default). The six NEGATION words with action "clarify"
// (stop, radd, khatam, repeat, again, phir se) are NOT markers: no
// cancel/repeat flow exists, so on their own they clarify, they never
// trigger the negation re-show. pehli/first/second have intentScope
// ["selection"] (correction references, never selections) and are not
// markers either — the (pehli/first)+(wali/wala/one) pattern in
// isNegation handles them.
const NEGATION_MARKER_WORDS = singleSurfacesWhere((e) =>
  e.category === 'NEGATION' && hasScope(e, 'negation') && actionOf(e) === 'none');
const NEGATION_MARKER_PHRASES = new Set(
  [...surfacesWhere((e) =>
    e.category === 'NEGATION' && hasScope(e, 'negation') && actionOf(e) === 'none')]
    .filter((s) => s.includes(' ')),
);

// MEASUREMENT_UNITS: the strength grammar's units (spec §4.2, G2).
// Single-token MEASUREMENT spellings + long forms, each with its
// shortUnit (mg, mcg, ml, iu, g, l, %). The matcher adds the
// regex-only units (gm, g, l, %, µg, u) — see whatsappProductMatch.js.
const MEASUREMENT_UNITS = [];
for (const entry of LEXICON.entries) {
  if (entry.category !== 'MEASUREMENT') continue;
  for (const s of entrySurfaces(entry)) {
    if (s.includes(' ')) continue; // "international unit" / "per cent": handled by the join
    MEASUREMENT_UNITS.push({ spelling: s, shortUnit: entry.shortUnit || s });
  }
}

// ---------------------------------------------------------------------------
// Exact-token lookup (the ONLY runtime lookup).
// ---------------------------------------------------------------------------

// lookupDiscourseToken(token) -> entry ref or null. Exact match against
// approved variants only. Returns null for unapproved spellings, for
// product/strength/form tokens, and for context-only words (para/padi/
// pari). The token must already be lower-cased and punctuation-cleaned
// (normalizeInquiry output); anything else is not looked up.
function lookupDiscourseToken(token) {
  if (!token || typeof token !== 'string') return null;
  return VARIANT_MAP.get(token) || null;
}

function lookupEntryById(id) {
  return LEXICON.entries.find((entry) => entry.id === id) || null;
}

// ---------------------------------------------------------------------------
// Discourse view: original + normalised representations.
// ---------------------------------------------------------------------------

// Tokenise with the same normaliser the matcher uses, then:
//   1. Greedily match the longest approved phrase at each position.
//   2. Map each remaining token through the exact-token map.
// Tokens with no approved mapping pass through unchanged — that is what
// keeps product names, strengths and forms byte-identical.
// Number words stay words ('ek' -> 'aik'); they are never digits here.
function normalizeDiscourseView(text) {
  const original = normalizeInquiry(text);
  if (!original) return { original: '', discourse: '', tokens: [], mapped: [] };
  const tokens = original.split(' ').filter(Boolean);
  const out = [];
  const mapped = [];
  let i = 0;
  while (i < tokens.length) {
    let matched = null;
    let matchedLen = 0;
    for (let len = Math.min(MAX_PHRASE_TOKENS, tokens.length - i); len >= 2; len -= 1) {
      const phrase = tokens.slice(i, i + len).join(' ');
      const ref = PHRASE_MAP.get(phrase);
      if (ref) {
        matched = ref;
        matchedLen = len;
        break;
      }
    }
    if (matched) {
      out.push(matched.canonical);
      mapped.push({ token: tokens.slice(i, i + matchedLen).join(' '), canonical: matched.canonical, id: matched.id, category: matched.category });
      i += matchedLen;
      continue;
    }
    const ref = VARIANT_MAP.get(tokens[i]);
    if (ref) {
      out.push(ref.canonical);
      mapped.push({ token: tokens[i], canonical: ref.canonical, id: ref.id, category: ref.category });
    } else {
      out.push(tokens[i]);
    }
    i += 1;
  }
  return { original, discourse: out.join(' '), tokens: out, mapped };
}

// splitRepresentations(text) -> { original, discourse }.
// The two representations the spec requires: the matcher receives
// `original`; intent recognition (Phase 2) receives `discourse`.
function splitRepresentations(text) {
  const { original, discourse } = normalizeDiscourseView(text);
  return { original, discourse };
}

// findDiscourseTokens(text) -> [{ token, canonical, id, category, index }]
// Positions of recognised discourse tokens in the ORIGINAL token stream,
// for Phase 2: when the engine needs the product query without its
// discourse words, it removes exactly these tokens and nothing else.
// `index` is the position in the normalizeInquiry token stream.
function findDiscourseTokens(text) {
  const originalTokens = normalizeInquiry(text).split(' ').filter(Boolean);
  const found = [];
  let i = 0;
  while (i < originalTokens.length) {
    let matched = null;
    let matchedLen = 0;
    for (let len = Math.min(MAX_PHRASE_TOKENS, originalTokens.length - i); len >= 2; len -= 1) {
      const phrase = originalTokens.slice(i, i + len).join(' ');
      const ref = PHRASE_MAP.get(phrase);
      if (ref) {
        matched = ref;
        matchedLen = len;
        break;
      }
    }
    if (matched) {
      found.push({
        token: originalTokens.slice(i, i + matchedLen).join(' '),
        canonical: matched.canonical,
        id: matched.id,
        category: matched.category,
        index: i,
      });
      i += matchedLen;
      continue;
    }
    const ref = VARIANT_MAP.get(originalTokens[i]);
    if (ref) {
      found.push({
        token: originalTokens[i],
        canonical: ref.canonical,
        id: ref.id,
        category: ref.category,
        index: i,
      });
    }
    i += 1;
  }
  return found;
}

// ---------------------------------------------------------------------------
// Availability pattern for para / padi / pari (context-only words).
// ---------------------------------------------------------------------------

// matchesAvailabilityPattern(tokens) — true only for a supported sentence
// pattern: para/padi/pari immediately followed by hai/hain (or by
// 'hai?' punctuation, already cleaned), optionally preceded by a product
// token. 'pari' on its own, or 'pari' in any other position, is NOT an
// availability question — it stays unrecognised and falls through to
// clarification. The matcher still receives the original message.
// PARA_WORDS / HAI_WORDS: derived, not hand sets. PARA_WORDS is the
// single-token spellings of the mapGlobally=false AVAILABILITY entries
// (para, padi, pari — plus the "parhi" variant of pari). HAI_WORDS is
// the surfaces of the "hai" / "hain" entries.
const PARA_WORDS = new Set();
for (const entry of LEXICON.entries) {
  if (entry.category !== 'AVAILABILITY' || entry.mapGlobally) continue;
  PARA_WORDS.add(entry.canonical);
  for (const v of entry.variants || []) {
    if (!v.spelling.includes(' ')) PARA_WORDS.add(v.spelling);
  }
}
const HAI_WORDS = new Set();
for (const id of ['hai', 'hain']) {
  const entry = LEXICON.entries.find((e) => e.id === id);
  if (entry) for (const s of entrySurfaces(entry)) HAI_WORDS.add(s);
}

function matchesAvailabilityPattern(textOrTokens) {
  const tokens = Array.isArray(textOrTokens)
    ? textOrTokens.map((t) => String(t).toLowerCase())
    : normalizeInquiry(textOrTokens).split(' ').filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    if (!PARA_WORDS.has(tokens[i])) continue;
    // para/padi/pari + hai/hain (end of message or followed by nothing
    // meaningful): "Risek para hai?", "pari hai?", "para hai".
    if (i + 1 < tokens.length && HAI_WORDS.has(tokens[i + 1])) return true;
    // para/padi/pari at the end, preceded by a product token:
    // "Risek pari" — the trailing availability word with no 'hai'.
    if (i === tokens.length - 1 && i > 0) return true;
  }
  return false;
}

module.exports = {
  LEXICON,
  VARIANT_MAP,
  PHRASE_MAP,
  lookupDiscourseToken,
  lookupEntryById,
  normalizeDiscourseView,
  splitRepresentations,
  findDiscourseTokens,
  matchesAvailabilityPattern,
  PARA_WORDS,
  HAI_WORDS,
  // Derived parser views (Phase 1, spec §4.0) — the lexicon is the
  // single authority; these are derived at load time, never hand lists.
  NUMBER_WORDS,
  NUMBER_WORD_SET,
  SPELLING_MAP,
  PRICE_WORDS,
  REAL_PRICE_WORDS,
  CURRENCY_WORDS,
  AVAIL_WORDS,
  PACK_WORDS,
  STRIP_WORDS,
  FOLLOW_UP_UNIT_WORDS,
  FILLER_WORDS,
  GREETING_WORDS,
  THANKS_CORE,
  THANKS_WORDS,
  PAYMENT_WORDS,
  HUMAN_WORDS,
  CONFIRMATION_WORDS,
  CONFIRMATION_CORE,
  NEGATION_MARKER_WORDS,
  NEGATION_MARKER_PHRASES,
  MEASUREMENT_UNITS,
};
