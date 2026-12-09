// WhatsApp Roman Urdu conversational intents — Phase B2.2-RU Phase 2
// (spec §§15–24, 2026-12-09). Deterministic only. NO AI, NO fuzzy
// matching, NO edit distance, NO phonetic similarity, NO runtime
// spelling correction.
//
// What this module owns:
//   1. detectConversationalIntent(text) — pure recogniser for the
//      conversational intents the engine answers WITHOUT product
//      matching: thanks, confirmation, negation/correction, farewell,
//      small talk, delivery inquiry, payment inquiry, human-support
//      request. Greeting and medical questions are NOT re-implemented
//      here: whatsappRomanUrdu.js already owns isGreeting and
//      detectMedicalQuestion, and the engine checks those first.
//   2. stripEdgeDiscourseTokens(text) — for the product path only:
//      removes exactly the recognised greeting / thanks /
//      acknowledgement discourse tokens at the LEADING and TRAILING
//      edges of a message ("Assalam o alaikum, mujhe Panadol chahiye"
//      -> "mujhe panadol chahiye"), so a pleasantry never enters
//      product matching as a medicine name. Middle tokens are never
//      removed (a discourse word inside a product name stays put),
//      and the strip never produces an empty query — it returns ''
//      when everything was stripped and the caller falls back to the
//      original text.
//
// Recognition rules (spec §15 — whole supported phrase pattern +
// context, never one keyword alone):
//   - Every check runs on the DISCOURSE view (lexicon
//     normalizeDiscourseView: exact-token lookup only, approved
//     variants map to their canonical form). A message is an intent
//     only when its discourse words fit the whole pattern for that
//     intent — e.g. a message containing 'nahi' is NOT automatically
//     a rejection (it must fit a negation pattern with no leftover
//     product tokens), 'hai' is NOT automatically availability, and a
//     number is NOT automatically a quantity.
//   - A digit or strength-like token anywhere in the message ('2',
//     '500mg') disqualifies it as conversational: it is product
//     content, and the normal pipeline (digit selection / matcher)
//     owns it.
//   - Unmapped (non-lexicon) tokens are allowed only inside the small
//     closed sets each intent declares. Any other leftover token —
//     above all a product name — means "not this intent" and the
//     message falls through to the matcher. That is what keeps
//     "Panadol delivery chahiye" a product inquiry and "Nahi,
//     Panadol chahiye" a correction to a product inquiry, not a
//     bare negation.
//
// Module-local closed sets: the Phase 1 lexicon does not cover a few
// words these intents need ('thank', 'thanks', 'bye', 'goodbye',
// 'staff', 'human', 'insaan', 'agent', 'call', 'karte'/'karni',
// 'hoon', 'madad', 'rabta', 'baat', 'product'). They live here as
// explicit closed sets — the same discipline as whatsappRomanUrdu.js's
// own SPELLING_MAP / TAKE_WORDS sets — and are matched EXACTLY, never
// approximately. No lexicon data is changed by this phase.
'use strict';

const { normalizeInquiry } = require('./whatsappProductMatch');
const lexicon = require('./whatsappRomanUrduLexicon');

// The greeting-word set (same words as whatsappRomanUrdu.js's
// GREETING_WORDS, kept here as a local copy so this module does not
// require whatsappRomanUrdu.js — the engine re-exports this module
// through whatsappRomanUrdu.js, and a require cycle would leave the
// set undefined at load time). Greeting words carry no intent of
// their own here; they are set aside before the whole-message
// checks so 'Salam, shukriya' still reads as thanks.
const GREETING_WORDS = new Set([
  'assalam', 'alaikum', 'salam', 'aoa', 'hello', 'hi', 'hey', 'adaab',
  'wa', 'o', 'salam-o-alaikum', 'assalam-o-alaikum', 'was', 'ws',
]);

// ---------------------------------------------------------------------------
// Module-local closed vocabularies (exact-token only; see header).
// ---------------------------------------------------------------------------

// Thanks: canonical 'shukriya' (+ variants via the lexicon) and the
// English 'thank you' / 'thanks'. 'meherbani' counts as thanks ONLY as
// the whole message (possibly with 'bohat'): 'meherbani karke ...' is
// a request ("please ..."), not thanks.
const THANKS_CORE = new Set(['shukriya', 'thank', 'thanks']);
const THANKS_WORDS = new Set([
  'shukriya', 'thank', 'thanks', 'you', 'bohat', 'meherbani',
  // Polite intensifiers that only ever accompany thanks.
  'so', 'much', 'a', 'lot',
]);

// Farewell markers: a pair ('allah'/'khuda' + 'hafiz', 'phir' +
// 'milenge') or a single English word. 'hafiz' or 'allah' alone is
// NOT a farewell (it can be a name); the pair is required.
const FAREWELL_WORDS = new Set(['allah', 'khuda', 'hafiz', 'phir', 'milenge', 'bye', 'goodbye']);

// Confirmation: the whole message must be confirmation words, and at
// least one core word must be present — 'hai' alone is not a
// confirmation ('theek hai' is; 'hai' is not).
const CONFIRMATION_CORE = new Set(['haan', 'ji', 'bilkul', 'theek', 'acha', 'sahi', 'ok', 'zaroor']);
const CONFIRMATION_WORDS = new Set([...CONFIRMATION_CORE, 'hai']);

// Small talk: exact whole-message phrases (after greeting words are
// set aside, so 'Salam, kya haal hai?' still counts). 'haal' alone is
// not small talk; the phrase is.
const SMALL_TALK_PHRASES = new Set([
  'kya haal hai',
  'kya haal',
  'aap kaise hain',
  'main theek hoon',
  'theek hoon',
  'alhamdulillah',
  'kya chal raha hai',
  'kya chal raha',
  'sab theek hai',
]);

// Negation / correction markers (spec §19). 'wo wali' / 'doosri wali'
// alone are correction references; 'galat' needs no second word;
// 'badal' needs 'dein' ("badal dein" = change it). Bare 'na' is
// deliberately NOT a marker: on its own it is ambiguous.
const NEGATION_MARKER_WORDS = new Set(['nahi', 'galat']);

// Delivery / payment: the message must carry a DELIVERY_PAYMENT
// lexicon token AND a question/request marker, and every unmapped
// token must be a verb-form auxiliary from this set. 'delivery' on
// its own has no marker and stays unrecognised (clarification, not a
// guessed handover); 'Panadol delivery chahiye' has the product
// token 'panadol' left over and is a product inquiry, not delivery.
const DELIVERY_QUESTION_MARKERS = new Set([
  'hai', 'hain', 'kya', 'kitna', 'kitne', 'kaise', 'kab', 'kahan',
  'chahiye', 'mil', 'sakta', 'sakti', 'sakte', 'ho', 'ga', 'gi', 'ge',
  'bata', 'dein',
]);
const DELIVERY_ALLOWED_UNMAPPED = new Set(['karte', 'karti', 'karna', 'karni', 'karo', 'hoon']);
const PAYMENT_WORDS = new Set(['payment', 'online', 'udhaar', 'cash', 'cod']);

// Human support: a human word plus only handover-phrasing leftovers.
// 'call' + a product token ('Panadol call') is not human support:
// the product token is not in the allowed set.
const HUMAN_WORDS = new Set(['staff', 'human', 'insaan', 'agent', 'operator', 'call']);
const HUMAN_ALLOWED_UNMAPPED = new Set([
  'staff', 'human', 'insaan', 'agent', 'operator', 'call',
  'madad', 'rabta', 'baat', 'karte', 'karti', 'karna', 'karni', 'karo', 'hoon',
]);

// Edge strip (product path only): greeting-category tokens, plus
// these canonical thanks / acknowledgement forms, plus these raw
// English forms. Strengths, numbers, product tokens and question
// words ('hai', 'kya', 'kitne') are NEVER stripped — the matcher
// already handles those at its own edges.
const STRIP_CANONICALS = new Set([
  'shukriya', 'meherbani', 'haan', 'ji', 'acha', 'ok', 'theek',
  'bilkul', 'sahi', 'zaroor', 'you',
  'ji haan', 'theek hai', 'bohat shukriya', 'allah hafiz', 'khuda hafiz',
]);
// Leading edge ONLY: a correction marker in front of a product
// inquiry ("Nahi, Panadol chahiye" = "No — Panadol"). Trailing
// 'nahi' is never stripped: "Panadol nahi chahiye" ("I don't want
// Panadol") is a refusal, not an inquiry, and must not become one.
const LEADING_ONLY_CANONICALS = new Set(['nahi', 'ye nahi']);
const STRIP_RAW = new Set(['thank', 'thanks', 'bye', 'goodbye']);

// A token that looks like a number, a strength or a barcode is
// product content, never conversational.
const PRODUCT_TOKEN_RE = /^\d|mg|ml/;

// ---------------------------------------------------------------------------
// Analysis: one pass over the raw + discourse representations.
// ---------------------------------------------------------------------------

function analyze(text) {
  const rawTokens = normalizeInquiry(text).split(' ').filter(Boolean);
  const { discourse } = lexicon.normalizeDiscourseView(text);
  const discourseWords = discourse.split(' ').filter(Boolean);
  // Covered raw positions: every token/phrase the lexicon recognised,
  // so the leftovers are exactly the unrecognised tokens.
  const covered = new Set();
  let mappedCategories = new Set();
  for (const found of lexicon.findDiscourseTokens(text)) {
    const len = String(found.token).split(' ').filter(Boolean).length;
    for (let k = 0; k < len; k += 1) covered.add(found.index + k);
    if (found.category) mappedCategories.add(found.category);
  }
  const unmapped = rawTokens.filter((_, i) => !covered.has(i));
  return { rawTokens, discourse, discourseWords, unmapped, mappedCategories };
}

// Greeting words carry no intent of their own here (the greeting
// branch owns them); set them aside before the whole-message checks
// so 'Salam, shukriya' still reads as thanks.
function withoutGreetings(words) {
  return words.filter((w) => !GREETING_WORDS.has(w));
}

function hasThanksCore(words) {
  return words.some((w) => THANKS_CORE.has(w));
}

function isThanks(words) {
  const rest = withoutGreetings(words);
  if (!rest.length) return false;
  if (!rest.every((w) => THANKS_WORDS.has(w))) return false;
  // 'meherbani' alone (or with 'bohat') is thanks; 'meherbani karke'
  // never reaches here — 'karke' is not in THANKS_WORDS.
  if (hasThanksCore(rest)) return true;
  return rest.every((w) => w === 'meherbani' || w === 'bohat');
}

function isFarewell(words) {
  const rest = withoutGreetings(words);
  if (!rest.length) return false;
  if (!rest.every((w) => FAREWELL_WORDS.has(w))) return false;
  const has = (w) => rest.includes(w);
  return (has('hafiz') && (has('allah') || has('khuda')))
    || (has('phir') && has('milenge'))
    || has('bye')
    || has('goodbye');
}

function isSmallTalk(words) {
  const rest = withoutGreetings(words);
  if (!rest.length) return false;
  return SMALL_TALK_PHRASES.has(rest.join(' '));
}

function isConfirmation(words) {
  const rest = withoutGreetings(words);
  if (!rest.length) return false;
  if (!rest.every((w) => CONFIRMATION_WORDS.has(w))) return false;
  return rest.some((w) => CONFIRMATION_CORE.has(w));
}

function isNegation(words, discourse, unmapped) {
  const has = (w) => words.includes(w);
  const marker =
    has('nahi')
    || has('galat')
    || (has('badal') && has('dein'))
    || ((has('doosra') || has('doosri')) && (has('wala') || has('wali')))
    || ((has('ye') || has('yeh') || has('wo') || has('woh')) && (has('wala') || has('wali')))
    || discourse.includes('doosri wali')
    || discourse.includes('ye nahi');
  if (!marker) return false;
  // No leftover product tokens: the only unmapped words a negation
  // may carry are the generic word 'product' ("galat product hai")
  // and thanks words ("Nahi chahiye, thanks" — 'thanks' is not in
  // the lexicon, so it arrives unmapped). 'Nahi, Panadol chahiye'
  // leaves 'panadol' and is a product inquiry, not a bare negation.
  if (!unmapped.every((t) => t === 'product' || t === 'thank' || t === 'thanks')) return false;
  return true;
}

function isDeliveryPayment(words, unmapped, mappedCategories) {
  if (!mappedCategories.has('DELIVERY_PAYMENT')) return false;
  if (!unmapped.every((t) => DELIVERY_ALLOWED_UNMAPPED.has(t))) return false;
  if (!words.some((w) => DELIVERY_QUESTION_MARKERS.has(w))) return false;
  return true;
}

function isHumanSupport(unmapped) {
  if (!unmapped.some((t) => HUMAN_WORDS.has(t))) return false;
  return unmapped.every((t) => HUMAN_ALLOWED_UNMAPPED.has(t));
}

// ---------------------------------------------------------------------------
// Public recogniser.
// ---------------------------------------------------------------------------

// detectConversationalIntent(text) ->
//   null, or { intent, thanks? } where intent is one of:
//   'thanks' | 'confirmation' | 'negation' | 'farewell' |
//   'small_talk' | 'delivery' | 'payment' | 'human_support'.
// 'negation' carries `thanks: true` when the message also thanks
// ("Nahi chahiye, shukriya") — the engine uses it for the polite
// close when there is no pending selection. The recogniser itself
// knows nothing about pending selections or B1 context: the engine
// supplies that when it acts on a negation.
function detectConversationalIntent(text) {
  if (!text || typeof text !== 'string') return null;
  const { rawTokens, discourse, discourseWords, unmapped, mappedCategories } = analyze(text);
  if (!rawTokens.length) return null;
  // Product content disqualifies the whole message as conversational.
  if (rawTokens.some((t) => PRODUCT_TOKEN_RE.test(t))) return null;
  // Negation first: "Nahi chahiye, shukriya" is a negation that also
  // thanks — the engine, not the recogniser, decides by context
  // whether it re-shows a list or closes politely.
  if (isNegation(discourseWords, discourse, unmapped)) {
    return { intent: 'negation', thanks: hasThanksCore(discourseWords) };
  }
  // Farewell before thanks: "Shukriya, Allah hafiz" is a closing.
  if (isFarewell(discourseWords)) return { intent: 'farewell' };
  if (isThanks(discourseWords)) return { intent: 'thanks' };
  if (isSmallTalk(discourseWords)) return { intent: 'small_talk' };
  if (isConfirmation(discourseWords)) return { intent: 'confirmation' };
  if (isDeliveryPayment(discourseWords, unmapped, mappedCategories)) {
    const isPayment = discourseWords.some((w) => PAYMENT_WORDS.has(w));
    return { intent: isPayment ? 'payment' : 'delivery' };
  }
  if (isHumanSupport(unmapped)) return { intent: 'human_support' };
  return null;
}

// ---------------------------------------------------------------------------
// Edge strip for the product path (see header).
// ---------------------------------------------------------------------------

// stripEdgeDiscourseTokens(text) -> the message with recognised
// greeting / thanks / acknowledgement discourse tokens removed from
// the leading and trailing edges, or '' when everything was stripped
// (caller falls back to the original text). Removal is by exact
// position: only tokens findDiscourseTokens recognised (or the small
// STRIP_RAW set) are removed, and only while the run continues from
// the edge — a strippable token in the middle is left alone.
function stripEdgeDiscourseTokens(text) {
  const rawTokens = normalizeInquiry(text).split(' ').filter(Boolean);
  if (!rawTokens.length) return '';
  const mapped = lexicon.findDiscourseTokens(text);
  // strippable[i]: the raw token at i may be removed from an edge.
  // leadingOnly[i]: it may be removed from the LEADING edge only.
  const strippable = new Array(rawTokens.length).fill(false);
  const leadingOnly = new Array(rawTokens.length).fill(false);
  for (const found of mapped) {
    const len = String(found.token).split(' ').filter(Boolean).length;
    const strip = found.category === 'GREETING' || STRIP_CANONICALS.has(found.canonical);
    const lead = LEADING_ONLY_CANONICALS.has(found.canonical);
    if (!strip && !lead) continue;
    for (let k = 0; k < len; k += 1) {
      if (strip) strippable[found.index + k] = true;
      if (lead) leadingOnly[found.index + k] = true;
    }
  }
  for (let i = 0; i < rawTokens.length; i += 1) {
    if (STRIP_RAW.has(rawTokens[i])) strippable[i] = true;
  }
  let start = 0;
  while (start < rawTokens.length && (strippable[start] || leadingOnly[start])) start += 1;
  let end = rawTokens.length;
  while (end > start && strippable[end - 1]) end -= 1;
  if (start === 0 && end === rawTokens.length) return rawTokens.join(' ');
  return rawTokens.slice(start, end).join(' ');
}

module.exports = {
  detectConversationalIntent,
  stripEdgeDiscourseTokens,
  THANKS_CORE,
  FAREWELL_WORDS,
  CONFIRMATION_WORDS,
  SMALL_TALK_PHRASES,
  HUMAN_WORDS,
};
