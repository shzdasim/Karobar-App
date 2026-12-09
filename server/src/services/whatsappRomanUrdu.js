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
//      the normalised form the engine acted on. UNCHANGED by Phase 1:
//      the matcher still receives exactly what it received before.
//   2. splitRepresentations(text) — Phase 1 (B2.2-RU lexicon): the two
//      representations the spec requires. `original` is the exact
//      customer text after only safe transport-level cleanup and is what
//      the matcher receives; `discourse` is the approved discourse-token
//      normalisation (whatsappRomanUrduLexicon.js, exact-token lookup
//      only) for intent recognition and supported quantity parsing.
//      Product names, strengths and forms pass through the discourse
//      view byte-identical. The engine wiring of `discourse` into intent
//      recognition is Phase 2; Phase 1 wires it into the two pure
//      recognisers that already consume normalised text (isGreeting,
//      detectMedicalQuestion) and nowhere else.
//   3. isGreeting(text) — the message is ONLY greeting words (now
//      recognised through the discourse view, so 'slaam', 'WAS' and 'WS'
//      count as greetings; the reply is unchanged).
//   4. detectMedicalQuestion(text) — closed patterns for dosage /
//      purpose / side-effect questions (now recognised through the
//      discourse view, so 'kesy' counts as 'kaise'; the patterns and
//      the handover are unchanged).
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
//     kitna, hay/he, mjhe, milay gi / mil jaegi.
//   - No language-preference storage and no English switching: Roman
//     Urdu is the default reply language for every automated message;
//     English understanding is preserved (the matcher and the
//     follow-up recogniser still accept English phrasing), and an
//     explicit English reply mode is a documented later enhancement,
//     not attempted here.
'use strict';

const { normalizeInquiry } = require('./whatsappProductMatch');
const lexicon = require('./whatsappRomanUrduLexicon');
const intents = require('./whatsappRomanUrduIntents');

// ---------------------------------------------------------------------------
// Spelling normalisation — closed whole-token map only.
// ---------------------------------------------------------------------------

// Only variants that change a recognition outcome (see the header):
// chahiye is the only 'want' word parseFollowUp knows; kitne is the
// only 'how much' word it knows; hai is the only 'is' word it knows.
// 'mjhe' is the common shorthand for 'mujhe', which both the follow-up
// FILLER set and the matcher FILLER set know — without this map a
// message like "Mjhe aik box chahiye" fails the closed-vocabulary
// guard ("mjhe" is in no set) and falls through to a not-found reply
// quoting "mjhe chahiye".
const SPELLING_MAP = {
  chahye: 'chahiye',
  chahie: 'chahiye',
  chaiye: 'chahiye',
  kitna: 'kitne',
  hay: 'hai',
  he: 'hai',
  mjhe: 'mujhe',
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
// Number words 1-99 — converted to digits ONLY before a unit word.
// ---------------------------------------------------------------------------

// Roman Urdu 1-99 (prompt section 4D; 13-99 are individual vocabulary,
// Phase 3 §25 — never a tens+units formula) plus the English 1-19 and
// the tens, so a mixed
// message ("two packs chahiye") converts under the same guard. The guard
// is the whole safety story: a number word with no unit word after it
// is left alone — "do you have panadol" keeps its 'do', a bare "do"
// never becomes "2", and a strength digit is never touched (digits are
// not in this map at all).
const NUMBER_WORDS = {
  aik: 1, ek: 1, ik: 1, do: 2, teen: 3, chaar: 4, char: 4, paanch: 5, panch: 5,
  chay: 6, cheh: 6, chhe: 6, che: 6, saat: 7, aath: 8, ath: 8, nau: 9, das: 10, dus: 10,
  gayarah: 11, gyarah: 11, barah: 12,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12,
  // Phase 3 (B2.2-RU §25): 10s — individual vocabulary, never a tens+units formula.
  terah: 13, teerah: 13, thirteen: 13,
  chaudah: 14, chodah: 14, fourteen: 14,
  pandrah: 15, fifteen: 15,
  solah: 16, sixteen: 16,
  satrah: 17, satarah: 17, seventeen: 17,
  atharah: 18, athaarah: 18, eighteen: 18,
  unnees: 19, unees: 19, nineteen: 19,
  // Phase 3 (B2.2-RU §25): 20s — individual vocabulary, never a tens+units formula.
  bees: 20, bis: 20, twenty: 20,
  ikkees: 21, ikees: 21,
  baaees: 22, baees: 22,
  teis: 23, teyees: 23,
  chaubees: 24, chobees: 24,
  pachees: 25, pachis: 25,
  chhabbees: 26, chhabees: 26,
  sattais: 27, satais: 27,
  athais: 28,
  untees: 29, untis: 29,
  // Phase 3 (B2.2-RU §25): 30s — individual vocabulary, never a tens+units formula.
  tees: 30, tis: 30, thirty: 30,
  iktees: 31, iktis: 31,
  battees: 32, battis: 32,
  taintis: 33, tentis: 33,
  chauntis: 34, chontis: 34,
  paintis: 35, pentis: 35,
  chhattis: 36, chhatis: 36,
  saintis: 37, sentis: 37,
  arthis: 38, artees: 38,
  untalis: 39, antalis: 39,
  // Phase 3 (B2.2-RU §25): 40s — individual vocabulary, never a tens+units formula.
  chaalees: 40, chalees: 40, forty: 40,
  iktalis: 41, ektalis: 41,
  bayalis: 42, bealis: 42,
  taintalis: 43, tentalis: 43,
  chawalis: 44, chowalis: 44,
  paintalis: 45, pentalis: 45,
  chhiyalis: 46,
  saintalis: 47, sentalis: 47,
  artalis: 48,
  unchaas: 49, unchas: 49,
  // Phase 3 (B2.2-RU §25): 50s — individual vocabulary, never a tens+units formula.
  pachaas: 50, pachas: 50, fifty: 50,
  ikyawan: 51, ekyawan: 51, ikyavan: 51,
  bawaan: 52, bawan: 52,
  tirpan: 53, terpan: 53,
  chauwan: 54, chowan: 54, chauvan: 54,
  pachpan: 55,
  chhappan: 56, chhapan: 56,
  sattawan: 57, satawan: 57, sattavan: 57,
  athawan: 58, athavan: 58,
  unsath: 59,
  // Phase 3 (B2.2-RU §25): 60s — individual vocabulary, never a tens+units formula.
  saath: 60, sixty: 60,
  iksath: 61, eksath: 61,
  baasath: 62, basath: 62,
  tirsath: 63, tersath: 63,
  chaunsath: 64, chonsath: 64,
  painsath: 65, pensath: 65,
  chhiyasath: 66,
  sarsath: 67,
  arsath: 68,
  unhattar: 69, unhatar: 69,
  // Phase 3 (B2.2-RU §25): 70s — individual vocabulary, never a tens+units formula.
  sattar: 70, satar: 70, seventy: 70,
  ikhattar: 71, ikhatar: 71,
  bahattar: 72, bahatar: 72,
  tihattar: 73, tihatar: 73,
  chauhattar: 74, chauhatar: 74, chohattar: 74,
  pachhattar: 75, pachhatar: 75,
  chihattar: 76, chihatar: 76,
  satattar: 77, satatar: 77,
  athattar: 78, athatar: 78,
  unasi: 79, unaasi: 79,
  // Phase 3 (B2.2-RU §25): 80s — individual vocabulary, never a tens+units formula.
  assi: 80, asi: 80, eighty: 80,
  ikasi: 81, ekasi: 81,
  bayasi: 82, beasi: 82,
  tirasi: 83, terasi: 83,
  chaurasi: 84, chorasi: 84,
  pachasi: 85, pechasi: 85,
  chhiyasi: 86,
  satasi: 87, sataasi: 87,
  athasi: 88, athaasi: 88,
  navasi: 89, navaasi: 89,
  // Phase 3 (B2.2-RU §25): 90s — individual vocabulary, never a tens+units formula.
  nabbe: 90, naway: 90, nawway: 90, ninety: 90,
  ikyanwe: 91, ikyanve: 91, ikaanve: 91,
  baanwe: 92, baanve: 92,
  tiranwe: 93, tiranve: 93,
  chauranwe: 94, chauranve: 94, choranwe: 94,
  pachanwe: 95, pachanve: 95,
  chhiyanwe: 96, chhiyanve: 96,
  satanwe: 97, satanve: 97,
  athanwe: 98, athanve: 98,
  ninyanwe: 99, ninyanve: 99, ninaanve: 99,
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

// The two representations (Phase 1, spec §13 design rule). The matcher
// receives `original`; intent recognition receives `discourse`. Neither
// function changes what normalizeMessage() returns or what the engine
// passes to the matcher — the engine wiring of `discourse` is Phase 2.
function splitRepresentations(text) {
  return lexicon.splitRepresentations(text);
}

function normalizeDiscourseView(text) {
  return lexicon.normalizeDiscourseView(text).discourse;
}

// ---------------------------------------------------------------------------
// Greeting — the message is ONLY greeting words (prompt section 7).
// ---------------------------------------------------------------------------

const GREETING_WORDS = new Set([
  'assalam', 'alaikum', 'salam', 'aoa', 'hello', 'hi', 'hey', 'adaab',
  'wa', 'o', 'salam-o-alaikum', 'assalam-o-alaikum',
  // Phase 1 lexicon: WAS / WS are the "wa alaikum assalam" abbreviations
  // (spec §10 I). They are greeting words only in a greeting-only
  // message, exactly like every other word in this set.
  'was', 'ws',
]);

// True only when EVERY token is a greeting word — "Assalam o alaikum,
// Novidat chahiye" is a product inquiry, not a greeting, because it
// carries a product token. Recognised through the discourse view, so
// spelling variants ('slaam' -> 'salam', 'assalam o alaikum' -> the
// hyphenated phrase) count as the greeting words they are. A greeting
// never supersedes a pending selection (the engine checks it after the
// selection/follow-up branches and returns before matching, so the list
// survives).
function isGreeting(text) {
  const discourse = normalizeDiscourseView(text);
  if (!discourse) return false;
  const tokens = discourse.split(' ').filter(Boolean);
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
  // Phase 2 (§23): 'leni' is the feminine infinitive in the spec's
  // own example "kab leni hai?" — without it that sentence is not a
  // medical question.
  'leni',
]);
const USE_WORDS = new Set([
  'lena', 'lene', 'khana', 'khaon', 'istemal', 'istamal', 'lagana', 'lagani',
]);

// Returns true only for one of the closed patterns below. Anything
// else — including a product inquiry that merely mentions a symptom —
// is not a medical question and goes through the normal pipeline.
// Recognised through the discourse view, so spelling variants ('kesy'
// -> 'kaise', 'doz' -> 'dose', 'kis liye' -> 'kisliye') count as the
// words they are. The patterns themselves are unchanged.
function detectMedicalQuestion(text) {
  const discourse = normalizeDiscourseView(text);
  if (!discourse) return false;
  const tokens = discourse.split(' ').filter(Boolean);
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
  splitRepresentations,
  normalizeDiscourseView,
  isGreeting,
  detectMedicalQuestion,
  // Phase 2 (B2.2-RU §§15–24): conversational-intent recognition and
  // the edge strip for the product path, re-exported so the engine
  // uses the same recogniser instance (same discipline as the
  // lexicon re-export in the engine).
  detectConversationalIntent: intents.detectConversationalIntent,
  stripEdgeDiscourseTokens: intents.stripEdgeDiscourseTokens,
  SPELLING_MAP,
  NUMBER_WORDS,
  GREETING_WORDS,
};
