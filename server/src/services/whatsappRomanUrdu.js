// WhatsApp Roman Urdu language layer — deterministic only (Phase B2.2-RU,
// Roman Urdu First Language, 2026-12-09). NO AI, NO fuzzy matching, NO
// edit distance, NO semantic/spelling similarity for medicine selection.
//
// This module owns everything language-shaped so the product matcher,
// pricing, stock and queue services never learn a language:
//   1. normalizeMessage(text) — closed spelling normalisation + number-
//      word conversion, applied by the engine ONCE to the raw inbound
//      text before any parse decision (selection number, follow-up,
//      product inquiry, greeting, medical). The raw text stays in the
//      whatsapp_messages row; the audit log's normalized_inquiry records
//      the normalised form the engine acted on.
//   2. isGreeting(text) — the message is ONLY greeting words.
//   3. detectMedicalQuestion(text) — closed patterns for dosage /
//      purpose / side-effect questions; anything else is NOT medical.
//
// What is deliberately NOT here (and why):
//   - Product-name, strength and formulation tokens are never changed,
//     translated or dropped by normalisation. A spelling map entry only
//     ever fires on a whole token that is a known Roman Urdu discourse
//     / question word; medicine names are not in any map.
//   - Number words become digits ONLY when immediately followed by a
//     unit word ("do pack" -> "2 pack"). "do you have panadol" is
//     untouched ('do' is not followed by a unit word), and "do" on its
//     own never becomes a digit — so a bare number word can never
//     select a variant (numeric selection stays digits-only, prompt
//     section 6) and a strength can never become a quantity.
//   - Variants that the existing closed vocabularies already recognise
//     (qeemat/keemat/kimat, daam, aik/ek/ik, dastiyab, available) are
//     NOT re-mapped here — they already work in parseFollowUp, and a
//     redundant map would only add drift. Only variants that CHANGE a
//     recognition outcome are mapped: chahye/chahie/chaiye,
//     kitna, hay/he, milay gi / mil jaegi.
//   - No language-preference storage and no English switching: Roman
//     Urdu is the default reply language for every automated message;
//     English understanding is preserved (the matcher and the
//     follow-up recogniser still accept English phrasing), and an
//     explicit English reply mode is a documented later enhancement,
//     not attempted here.
'use strict';

const { normalizeInquiry } = require('./whatsappProductMatch');

// ---------------------------------------------------------------------------
// Spelling normalisation — closed whole-token map only.
// ---------------------------------------------------------------------------

// Only variants that change a recognition outcome (see the header):
// chahiye is the only 'want' word parseFollowUp knows; kitne is the
// only 'how much' word it knows; hai is the only 'is' word it knows.
const SPELLING_MAP = {
  chahye: 'chahiye',
  chahie: 'chahiye',
  chaiye: 'chahiye',
  kitna: 'kitne',
  hay: 'hai',
  he: 'hai',
};

// Multi-word phrases, checked on the token stream before the
// single-token map: 'milay gi' / 'mil jaegi' are the same "will it be
// available" as 'mil jayegi', which parseFollowUp already knows.
function applyPhraseMap(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === 'milay' && tokens[i + 1] === 'gi') {
      out.push('mil', 'jayegi');
      i += 1;
    } else if (tokens[i] === 'mil' && tokens[i + 1] === 'jaegi') {
      out.push('mil', 'jayegi');
      i += 1;
    } else {
      out.push(tokens[i]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Number words 1-12 — converted to digits ONLY before a unit word.
// ---------------------------------------------------------------------------

// Roman Urdu 1-12 (prompt section 4D) plus the English 1-12, so a mixed
// message ("two packs chahiye") converts under the same guard. The guard
// is the whole safety story: a number word with no unit word after it
// is left alone — "do you have panadol" keeps its 'do', a bare "do"
// never becomes "2", and a strength digit is never touched (digits are
// not in this map at all).
const NUMBER_WORDS = {
  aik: 1, ek: 1, ik: 1, do: 2, teen: 3, chaar: 4, char: 4, paanch: 5, panch: 5,
  chay: 6, cheh: 6, chhe: 6, che: 6, saat: 7, aath: 8, nau: 9, das: 10, dus: 10,
  gayarah: 11, gyarah: 11, barah: 12,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12,
};

// Unit words that make a preceding number word a quantity. Mirrors the
// matcher's UNIT_WORDS (whatsappProductMatch.js) — strips included:
// the conversion is about the NUMBER, and the engine's strip handling
// applies to the resulting digit phrase exactly as it does to a typed
// digit ("2 strips" and "do strips" must behave identically).
const UNIT_WORDS = new Set([
  'pack', 'packs', 'packet', 'packets', 'box', 'boxes',
  'strip', 'strips', 'unit', 'units', 'pc', 'pcs', 'piece', 'pieces',
  'tablet', 'tablets', 'capsule', 'capsules',
]);

function convertNumberWords(tokens) {
  const out = [...tokens];
  for (let i = 0; i + 1 < out.length; i++) {
    const n = NUMBER_WORDS[out[i]];
    if (n !== undefined && UNIT_WORDS.has(out[i + 1])) out[i] = String(n);
  }
  return out;
}

// The single normalisation entry point. Tokenisation reuses
// normalizeInquiry (lowercase + punctuation cleanup) so this layer and
// the matcher agree on what a token is; the maps above then run on the
// clean token stream. Idempotent: normalising an already-normalised
// message returns it unchanged.
function normalizeMessage(text) {
  const normalized = normalizeInquiry(text);
  if (!normalized) return '';
  let tokens = normalized.split(' ').filter(Boolean);
  tokens = applyPhraseMap(tokens);
  tokens = tokens.map((t) => SPELLING_MAP[t] || t);
  tokens = convertNumberWords(tokens);
  return tokens.join(' ');
}

// ---------------------------------------------------------------------------
// Greeting — the message is ONLY greeting words (prompt section 7).
// ---------------------------------------------------------------------------

const GREETING_WORDS = new Set([
  'assalam', 'alaikum', 'salam', 'aoa', 'hello', 'hi', 'hey', 'adaab',
  'wa', 'o', 'salam-o-alaikum', 'assalam-o-alaikum',
]);

// True only when EVERY token is a greeting word — "Assalam o alaikum,
// Novidat chahiye" is a product inquiry, not a greeting, because it
// carries a product token. A greeting never supersedes a pending
// selection (the engine checks it after the selection/follow-up
// branches and returns before matching, so the list survives).
function isGreeting(text) {
  const normalized = normalizeInquiry(text);
  if (!normalized) return false;
  const tokens = normalized.split(' ').filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => GREETING_WORDS.has(t));
}

// ---------------------------------------------------------------------------
// Medical questions — closed patterns only (prompt section 10).
// ---------------------------------------------------------------------------

// 'Take' words for "when/how should I take it" questions. Symptom
// words are deliberately NOT here: "Bukhar ki dawa chahiye" (want
// fever medicine) is a product inquiry, not a medical question, and
// must reach the matcher, not the handover.
const TAKE_WORDS = new Set([
  'lena', 'lene', 'loon', 'khana', 'khaon', 'khaoon', 'khani', 'khaani',
  'peena', 'pina',
]);
const USE_WORDS = new Set([
  'lena', 'lene', 'khana', 'khaon', 'istemal', 'istamal', 'lagana', 'lagani',
]);

// Returns true only for one of the closed patterns below. Anything
// else — including a product inquiry that merely mentions a symptom —
// is not a medical question and goes through the normal pipeline.
function detectMedicalQuestion(text) {
  const normalized = normalizeInquiry(text);
  if (!normalized) return false;
  const tokens = normalized.split(' ').filter(Boolean);
  const has = (w) => tokens.includes(w);
  // "Panadol kis liye hai?" — what is it for (purpose question).
  if (has('kisliye')) return true;
  if (has('kis') && has('liye')) return true;
  // "Is ki dose kya hai?" / "Khurak kitni hai?" — dosage.
  if (has('dose') || has('khurak')) return true;
  // "Is se koi nuqsan to nahi?" / "Is ke side effects kya hain?" —
  // harm / side effects.
  if (has('nuqsan')) return true;
  if (has('side') && (has('effect') || has('effects'))) return true;
  // "Brufen kab lena chahiye?" — when to take it. 'kab' alone is not
  // enough: "Dawa kab milegi?" (when will it be available) is an
  // availability question, not a medical one.
  if (has('kab') && tokens.some((t) => TAKE_WORDS.has(t))) return true;
  // "Ye kaise lena hai?" — how to take / use it.
  if (has('kaise') && tokens.some((t) => USE_WORDS.has(t))) return true;
  return false;
}

module.exports = {
  normalizeMessage,
  isGreeting,
  detectMedicalQuestion,
  SPELLING_MAP,
  NUMBER_WORDS,
  GREETING_WORDS,
};
