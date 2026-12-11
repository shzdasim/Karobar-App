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
// Phase 1 (spec §4.0): the spelling map is derived from the lexicon
// at load time (whatsappRomanUrduLexicon.js) — every single-token
// variant spelling -> its canonical ("chahye" -> "chahiye",
// "milligram" -> "mg", "keemat" -> "qeemat", "one" -> "aik"). The
// canonical itself is never a key. normalizeMessage applies it before
// any parse decision, so the matcher sees the canonical form. Phrases
// are not in this map (they are matched by the phrase map).
const SPELLING_MAP = lexicon.SPELLING_MAP;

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
// Phase 1 (spec §4.0): the number words are derived from the lexicon
// at load time (whatsappRomanUrduLexicon.js) — NUMBER category entries
// (Roman Urdu 1-99, individual vocabulary, Phase 3 §25 — never a
// tens+units formula, plus the English 1-19 and the tens). A plain
// object (not a Map): the measurement loop reads it by bracket access
// (romanUrdu.NUMBER_WORDS[token] !== undefined). The guard is the
// whole safety story: a number word with no unit word after it is
// left alone — "do you have panadol" keeps its 'do', a bare "do"
// never becomes "2", and a strength digit is never touched (digits are
// not in this map at all).
const NUMBER_WORDS = lexicon.NUMBER_WORDS;

// Unit words that make a preceding number word a quantity. Mirrors the
// matcher's UNIT_WORDS (whatsappProductMatch.js) — strips included:
// the conversion is about the NUMBER, and the engine's strip handling
// applies to the resulting digit phrase exactly as it does to a typed
// digit ("2 strips" and "do strips" must behave identically).
// Unit words that make a preceding number word a quantity (Phase 1,
// spec §4.0): the follow-up unit words + the strip words + the
// MEASUREMENT single-token spellings — so "das mg" -> "10 mg" (and
// the join in the matcher then yields the strength "10mg"), "do
// strips" -> "2 strips", "das goli" -> "10 goli". Mirrors the
// matcher's UNIT_WORDS (whatsappProductMatch.js) — strips included:
// the conversion is about the NUMBER, and the engine's strip handling
// applies to the resulting digit phrase exactly as it does to a typed
// digit ("2 strips" and "do strips" must behave identically).
const UNIT_WORDS = new Set([
  ...lexicon.PACK_WORDS,
  ...lexicon.FOLLOW_UP_UNIT_WORDS,
  ...lexicon.STRIP_WORDS,
  ...lexicon.MEASUREMENT_UNITS.map((u) => u.spelling),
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

// Phase 1 (spec §4.0): the greeting words are derived from the
// lexicon's GREETING category at load time. 'wa'/'o' are fragments,
// not lexicon tokens, so they are not here — a bare "wa" is not a
// greeting. 'salam-o-alaikum' is a variant of assalam-o-alaikum.
const GREETING_WORDS = lexicon.GREETING_WORDS;

// True only when EVERY token is a greeting word — "Assalam o alaikum,
// Novidat chahiye" is a product inquiry, not a greeting, because it
// carries a product token. Recognised through the discourse view, so
// spelling variants ('slaam' -> 'salam', 'assalam o alaikum' -> the
// hyphenated phrase) count as the greeting words they are. A greeting
// never supersedes a pending selection (the engine checks it after the
// selection/follow-up branches and returns before matching, so the list
// survives).
function isGreeting(text) {
  // Phrase-aware tokens (not a space split of the discourse string):
  // "Wa alaikum assalam" is ONE discourse token (the phrase), and it
  // is a greeting word — splitting it would leave the fragment "wa",
  // which is not a greeting word on its own.
  const { tokens } = lexicon.normalizeDiscourseView(text);
  if (!tokens.length) return false;
  return tokens.every((t) => GREETING_WORDS.has(t));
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

// Phase 2 (spec §4.9) closed sets for the medical patterns above.
// These are exact-token sets (same discipline as TAKE_WORDS /
// USE_WORDS), not lexicon derivations: they combine lexicon words
// ('take', 'safe', 'doctor') with non-lexicon function words
// ('this', 'it', 'how', 'can') that the patterns need as the second
// half of a closed combination.
// 'take'/'use' — the English verbs (MEDICAL entries, scope medical).
const TAKE_USE_WORDS = new Set(['take', 'use']);
// Demonstratives — "this / that / it / ye / wo" point at the medicine
// the customer is asking about. 'is'/'us' are deliberately NOT here:
// 'is' is the English copula ("what is this medicine for?") and
// would fire on any 'is' + medical word.
const DEMONSTRATIVE_WORDS = new Set(['this', 'that', 'it', 'ye', 'yeh', 'wo', 'woh', 'wahi']);
// Question / modal words that make a medical noun a medical question.
const MEDICAL_QUESTION_WORDS = new Set([
  'how', 'how many', 'kaise', 'kitne', 'kitni', 'kya', 'should', 'can',
  'could', 'kab', 'what', 'why', 'sakta', 'sakti', 'sakte',
]);
// Product words — their presence means the message is a product
// inquiry, not a medical question ("allergy ki dawa", "pregnancy ki
// dawa", "emergency pill"). 'dawa'/'medicine' are MEDICAL entries
// (scope medical) but here they are product words: a customer asking
// for a medicine by name is buying, not asking for advice.
const PRODUCT_WORDS = new Set(['dawa', 'dawai', 'dawaiyan', 'medicine', 'med']);
// Pregnancy / breastfeeding words.
const PREGNANCY_WORDS = new Set(['pregnancy', 'pregnant', 'hamal', 'breastfeeding']);
// Child words (MEDICAL entries, scope medical).
const CHILD_WORDS = new Set(['child', 'children', 'baby', 'bacha', 'bachay']);
// Dosage words for the child pattern ("Bachay ko kitni deni hai?").
const CHILD_DOSAGE_WORDS = new Set([
  'take', 'use', 'kitni', 'kitne', 'how many', 'deni', 'dena',
  'dose', 'khurak', 'kaise',
]);
// Symptom / condition words — their presence in a "medicine for X"
// message makes it a product inquiry, not a medical question. The
// spec §4.9 list (bukhar, dard, fever, pain, khansi, cough) plus the
// common Roman Urdu symptom/condition words a customer asks medicine
// for (sardi, zukam, nazla, ulti, dast, kharish, jalan, pait, gala,
// daant, kamar, sar, sugar, bp, pressure, diabetes, asthma, dama,
// khoon, neend, thakan, sujan, zakham, chot, baal, jild, skin, munh,
// naak, kaan, aankh, seenay, peet, badan). 'allergy' / 'pregnancy' /
// 'reaction' are deliberately NOT here: they are medical triggers,
// not symptoms.
const SYMPTOM_WORDS = new Set([
  'bukhar', 'dard', 'fever', 'pain', 'khansi', 'cough', 'sardi', 'zukam',
  'nazla', 'ulti', 'dast', 'kharish', 'jalan', 'pait', 'gala', 'daant',
  'kamar', 'sar', 'sugar', 'bp', 'pressure', 'diabetes', 'asthma', 'dama',
  'khoon', 'neend', 'thakan', 'sujan', 'zakham', 'chot', 'baal', 'jild',
  'skin', 'munh', 'naak', 'kaan', 'aankh', 'seenay', 'peet', 'badan',
]);
// Prescription words (PRESCRIPTION entries, scope medical).
const PRESCRIPTION_WORDS = new Set(['prescription', 'rx', 'parcha', 'parchi', 'nuskha']);
// Form words — their presence means the message names a product form,
// not an urgent situation ("emergency pill").
const FORM_WORDS = new Set([
  'pill', 'tablet', 'capsule', 'injection', 'syrup', 'drops', 'cream',
  'gel', 'spray', 'tab', 'cap', 'susp', 'suspension', 'ointment', 'lotion',
]);
// Medical nouns that give 'urgent'/'foran' a medical context.
const MEDICAL_NOUN_WORDS = new Set([
  'dose', 'khurak', 'dosage', 'nuqsan', 'side', 'effect', 'effects',
  'allergy', 'pregnancy', 'pregnant', 'hamal', 'breastfeeding', 'doctor',
  'dawa', 'medicine', 'reaction', 'emergency', 'overdose',
]);

// Returns true only for one of the closed patterns below. Anything
// else — including a product inquiry that merely mentions a symptom —
// is not a medical question and goes through the normal pipeline.
// Recognised through the discourse view, so spelling variants ('kesy'
// -> 'kaise', 'doz' -> 'dose', 'kis liye' -> 'kisliye') count as the
// words they are. The patterns themselves are unchanged.
//
// Phase 2 (spec §4.9): English verbs take/use and the medical nouns
// safe / allergy / pregnancy / children / doctor / emergency — all
// handover, never advice. Every Phase 2 pattern is a CLOSED
// combination, never a single keyword alone: a lone 'take' / 'use' /
// 'safe' / 'doctor' is a product name or a fragment, not a question
// ('TAKE ONE TABLET', 'BABY SAFE FEEDER', 'DOCTOR TOOTH PASTE' are
// real catalogue products). Symptom words are deliberately NOT
// triggers: "medicine for fever" stays a product inquiry (the
// SYMPTOM_WORDS guard on the medicine+for pattern).
function detectMedicalQuestion(text) {
  // Phrase-aware tokens (not a space split of the discourse string):
  // "medical advice" / "dawa ka mashwara" / "kitni leni" / "how many"
  // / "side effect" are ONE discourse token each, and splitting the
  // string would tear them apart (the same reason isGreeting uses
  // lexicon.normalizeDiscourseView). Single words are unaffected.
  const { tokens } = lexicon.normalizeDiscourseView(text);
  if (!tokens.length) return false;
  const has = (w) => tokens.includes(w);
  const hasAny = (set) => tokens.some((t) => set.has(t));
  // "Panadol kis liye hai?" — what is it for (purpose question).
  if (has('kisliye')) return true;
  if (has('kis') && has('liye')) return true;
  // "Is ki dose kya hai?" / "Khurak kitni hai?" — dosage.
  if (has('dose') || has('khurak')) return true;
  // "Is se koi nuqsan to nahi?" / "Is ke side effects kya hain?" —
  // harm / side effects. 'side effect' is one phrase token; the split
  // form ('side' + 'effect'/'effects') is kept for a message where the
  // phrase did not match.
  if (has('nuqsan')) return true;
  if (has('side effect') || (has('side') && (has('effect') || has('effects')))) return true;
  // "Brufen kab lena chahiye?" — when to take it. 'kab' alone is not
  // enough: "Dawa kab milegi?" (when will it be available) is an
  // availability question, not a medical one.
  if (has('kab') && tokens.some((t) => TAKE_WORDS.has(t))) return true;
  // "Ye kaise lena hai?" — how to take / use it.
  if (has('kaise') && tokens.some((t) => USE_WORDS.has(t))) return true;
  // Phase 2 patterns (spec §4.9). Demonstratives and question words
  // are the second half of every pattern: they are what makes a
  // medical NOUN a medical QUESTION.
  // "kitni leni hai?" / "medical advice" / "health question" /
  // "dawa ka mashwara" — phrase entries, one discourse token each.
  if (has('kitni leni') || has('medical advice') || has('health question') || has('dawa ka mashwara')) return true;
  // "dosage" / "reaction" — never a product name, so the word alone
  // is a medical question ("Panadol dosage" is a dosage question
  // about Panadol, not a product called 'dosage').
  if (has('dosage') || has('reaction')) return true;
  // take/use + a demonstrative ("how do i take this?", "can i take
  // this with another medicine?", "can i take it in pregnancy?") or
  // a question word ("How many tablets should I take?"). A bare
  // 'take' + a number ("take 2 tablets") is a quantity request, not
  // medical, and 'take' + a product name ("take panadol") is a
  // product inquiry — neither has a demonstrative or question word.
  if (hasAny(TAKE_USE_WORDS) && (hasAny(DEMONSTRATIVE_WORDS) || hasAny(MEDICAL_QUESTION_WORDS))) return true;
  // ("kitni"/"kitne") + a take word ("kitni tablet leni hai?").
  if ((has('kitni') || has('kitne')) && tokens.some((t) => TAKE_WORDS.has(t))) return true;
  // 'safe' + a demonstrative / question word / pregnancy /
  // breastfeeding ("is it safe?", "Pregnancy mein safe hai?", "is it
  // safe for children?"). 'baby'/'children' ALONE is not enough:
  // 'BABY SAFE FEEDER' is a product, and "baby safe feeder" must
  // reach the matcher.
  if (has('safe') && (hasAny(DEMONSTRATIVE_WORDS) || hasAny(MEDICAL_QUESTION_WORDS) ||
      has('pregnancy') || has('pregnant') || has('hamal') || has('breastfeeding'))) return true;
  // 'allergy' + a demonstrative / question word / 'hai' — but never
  // with a product word ("allergy ki dawa", "allergy medicine hai?"
  // are product inquiries, not medical questions).
  if (has('allergy') && !hasAny(PRODUCT_WORDS) &&
      (hasAny(DEMONSTRATIVE_WORDS) || hasAny(MEDICAL_QUESTION_WORDS) || has('hai') || has('hain'))) return true;
  // 'pregnancy'/'pregnant'/'hamal'/'breastfeeding' + a demonstrative /
  // question word / 'safe' / 'take' / 'hai' — but never with a product
  // or test word ("pregnancy test", "pregnancy test kit" are product
  // inquiries for the HCG strips; "pregnancy ki dawa" is a product
  // inquiry too).
  if (hasAny(PREGNANCY_WORDS) && !hasAny(PRODUCT_WORDS) && !has('test') && !has('strip') && !has('kit') &&
      (hasAny(DEMONSTRATIVE_WORDS) || hasAny(MEDICAL_QUESTION_WORDS) ||
       has('safe') || hasAny(TAKE_USE_WORDS) || has('hai') || has('hain'))) return true;
  // 'doctor' + a demonstrative / question word / 'ne' / 'se' /
  // 'likhi' ("Doctor ne ye likhi hai?", "doctor se baat karni hai").
  // 'doctor' + a product word ("doctor tooth paste", "doctor hair
  // fall solution") has none of those and reaches the matcher.
  if (has('doctor') && (hasAny(DEMONSTRATIVE_WORDS) || hasAny(MEDICAL_QUESTION_WORDS) ||
      has('ne') || has('se') || has('likhi') || has('likha'))) return true;
  // A child word + a dosage word ("Bachay ko kitni deni hai?", "can
  // children take it?"). "bachay ki dawa chahiye" has no dosage word
  // and is a product inquiry (children's medicine).
  if (hasAny(CHILD_WORDS) && hasAny(CHILD_DOSAGE_WORDS)) return true;
  // 'medicine'/'dawa' + 'for' with NO symptom word ("what is this
  // medicine for?"). A symptom/condition word makes it a product
  // inquiry ("medicine for fever", "medicine for sardi").
  if ((has('medicine') || has('dawa')) && has('for') && !hasAny(SYMPTOM_WORDS)) return true;
  // Prescription words + a question word / demonstrative / 'chahiye'
  // / 'likhi' / 'doctor', or alone ("prescription", "parchi") — a
  // prescription is a document, never a product. Never with a
  // receipt/payment word ("parchi" can also mean a receipt: "bill ki
  // parchi" is a payment question, not medical).
  if (hasAny(PRESCRIPTION_WORDS) && !has('bill') && !has('receipt') && !has('payment') &&
      (tokens.length === 1 || hasAny(DEMONSTRATIVE_WORDS) || hasAny(MEDICAL_QUESTION_WORDS) ||
       has('chahiye') || has('likhi') || has('likha') || has('doctor'))) return true;
  // Urgent words — an urgent cry for help, not a product — unless a
  // form/product word or a delivery/payment/order word is present
  // ("emergency pill" is a product; "emergency delivery" is a
  // delivery request; "foran bhej dein" is a delivery request too,
  // so 'foran'/'urgent' need a medical context while 'emergency'/
  // 'overdose' trigger on their own).
  if (has('emergency') || has('overdose')) {
    if (!hasAny(PRODUCT_WORDS) && !hasAny(FORM_WORDS) && !has('delivery') && !has('payment') && !has('order')) return true;
  }
  if ((has('urgent') || has('foran')) &&
      (hasAny(DEMONSTRATIVE_WORDS) || hasAny(MEDICAL_QUESTION_WORDS) ||
       has('hai') || has('hain') || has('madad') || has('help') || has('doctor') ||
       hasAny(MEDICAL_NOUN_WORDS))) return true;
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
