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
    // are phrases too. The hyphenated greeting 'assalam-o-alaikum' is a
    // single token (normalizeInquiry keeps '-') and is handled below.
    addPhrase(entry.canonical);
    for (const variant of entry.variants || []) addPhrase(variant.spelling);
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
const PARA_WORDS = new Set(['para', 'padi', 'pari']);
const HAI_WORDS = new Set(['hai', 'hain', 'hay', 'he']);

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
};
