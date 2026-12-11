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
// Module-local closed sets: the lexicon does not cover a few words
// these intents need ('bye', 'goodbye', 'rahiye', 'karte'/'karni',
// 'hoon', 'baat', 'product', 'can', 'could', the pronouns 'i'/'you'/
// 'me'/'it'/'us'). They live here as explicit closed sets — the same
// discipline as whatsappRomanUrdu.js's own SPELLING_MAP / TAKE_WORDS
// sets — and are matched EXACTLY, never approximately. Phase 2: the
// thanks / payment / human vocabularies are DERIVED from the lexicon
// (THANKS_CORE / THANKS_WORDS / PAYMENT_WORDS / HUMAN_WORDS in
// whatsappRomanUrduLexicon.js), not hand sets; only the unmapped
// allowances below stay hand lists, because by definition an unmapped
// word is not in the lexicon. No lexicon data is changed by this phase.
'use strict';

const { normalizeInquiry } = require('./whatsappProductMatch');
const lexicon = require('./whatsappRomanUrduLexicon');

// The greeting-word set (Phase 1, spec §4.0): derived from the
// lexicon's GREETING category at load time, so this module does not
// require whatsappRomanUrdu.js — the engine re-exports this module
// through whatsappRomanUrdu.js, and a require cycle would leave the
// set undefined at load time. Greeting words carry no intent of their
// own here; they are set aside before the whole-message checks so
// 'Salam, shukriya' still reads as thanks. 'wa'/'o' are fragments,
// not lexicon tokens, so they are not here.
const GREETING_WORDS = lexicon.GREETING_WORDS;

// ---------------------------------------------------------------------------
// Module-local closed vocabularies (exact-token only; see header).
// ---------------------------------------------------------------------------

// Thanks (Phase 2, spec §4.8): derived from the lexicon —
// POLITENESS entries with intentScope "thanks" (shukriya, meherbani,
// bohat, thanks, thx, jazakallah, shukran, ...) plus the split-words
// and intensifiers in THANKS_WORDS ('thank', 'so', 'much', 'very',
// 'a', 'lot', 'many', 'you'). 'meherbani' counts as thanks ONLY as
// the whole message (possibly with 'bohat'): 'meherbani karke ...' is
// a request ("please ..."), not thanks.
const THANKS_CORE = lexicon.THANKS_CORE;
const THANKS_WORDS = lexicon.THANKS_WORDS;

// Farewell markers: a pair ('allah'/'khuda' + 'hafiz', 'phir' +
// 'milenge', 'khush' + 'rahiye') or a single English word. 'hafiz' or
// 'allah' alone is NOT a farewell (it can be a name); the pair is
// required. 'khush rahiye' (Phase 2, spec §2.3) is a blessing/farewell
// phrase, not thanks: 'rahiye' is not a lexicon entry, so it lives in
// this hand set; 'khush' is a POLITENESS entry.
const FAREWELL_WORDS = new Set(['allah', 'khuda', 'hafiz', 'phir', 'milenge', 'bye', 'goodbye', 'khush', 'rahiye']);

// Confirmation (Phase 1, spec §4.0): derived from the lexicon's
// CONFIRMATION category at load time. The whole message must be
// confirmation words, and at least one core word must be present —
// 'hai' alone is not a confirmation ('theek hai' is; 'hai' is not).
const CONFIRMATION_CORE = lexicon.CONFIRMATION_CORE;
const CONFIRMATION_WORDS = lexicon.CONFIRMATION_WORDS;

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

// Negation / correction markers (Phase 1, spec §4.0, G6): derived
// from the lexicon (NEGATION entries with intentScope "negation",
// action "none") — nahi, galat, wrong, incorrect, nope, change,
// another, different, instead, other, not, cancel — plus the
// correction patterns below. stop/radd/khatam/repeat/again are NOT
// bare markers (action "clarify" in the lexicon): they clarify,
// never re-show. 'wo wali' / 'doosri wali' alone are correction
// references; 'galat' needs no second word; 'badal' needs 'dein'
// ("badal dein" = change it). Bare 'na' is deliberately NOT a marker:
// on its own it is ambiguous.
const NEGATION_MARKER_WORDS = lexicon.NEGATION_MARKER_WORDS;
// Negation phrases (Phase 2): derived from the lexicon only —
// 'doosri wali', 'ye nahi', 'another one' and 'different one' are
// NEGATION entries with intentScope "negation" now (Phase 1 kept
// them as hand additions here because the lexicon did not have them
// as phrases; the Phase 2 lexicon does, so the hand additions are
// gone — the loader is the single authority).
const NEGATION_MARKER_PHRASES = [...lexicon.NEGATION_MARKER_PHRASES];

// Delivery / payment: the message must carry a DELIVERY_PAYMENT
// lexicon token AND a question/request marker, and every unmapped
// token must be a verb-form auxiliary or pronoun from this set.
// 'delivery' on its own has no marker and stays unrecognised
// (clarification, not a guessed handover); 'Panadol delivery
// chahiye' has the product token 'panadol' left over and is a product
// inquiry, not delivery. Phase 2: a mapped DELIVERY_PAYMENT PHRASE
// token counts as its own marker ("home delivery", "cash on
// delivery", "do you deliver", "ghar par") — except a human-scope
// phrase ("talk to staff", "staff se baat"), which is human support,
// never delivery. The marker check lives in isDeliveryPayment, which
// reads the mapped entries' scopes.
const DELIVERY_QUESTION_MARKERS = new Set([
  'hai', 'hain', 'kya', 'kitna', 'kitne', 'kaise', 'kab', 'kahan',
  'chahiye', 'mil', 'sakta', 'sakti', 'sakte', 'ho', 'ga', 'gi', 'ge',
  'bata', 'dein',
]);
const DELIVERY_ALLOWED_UNMAPPED = new Set([
  'karte', 'karti', 'karna', 'karni', 'karo', 'karwa', 'hoon',
  // Pronouns / auxiliaries in a delivery question ("Can you deliver
  // ghar par?"): function words, never product names.
  'can', 'could', 'i', 'you', 'me', 'it', 'us',
  // The "to come / arrive" verb forms and the "until" postposition in
  // a delivery question ("Delivery kab tak aayegi?" — when will the
  // delivery arrive?). Function words, never product names. (Not a §6
  // case — a robustness addition so a natural delivery question does
  // not clarify.)
  'tak', 'aayegi', 'aayega', 'aaye', 'aayenge',
]);
// Payment words (Phase 2, spec §4.8): derived from the lexicon — the
// PAYMENT_METHOD category plus DELIVERY_PAYMENT entries with
// intentScope "payment". 'charge' is deliberately NOT here (a
// DELIVERY_PAYMENT entry with no scope): "Delivery charges kitne
// hain?" stays delivery, not payment.
const PAYMENT_WORDS = lexicon.PAYMENT_WORDS;

// Human support (Phase 2, spec §4.8): derived from the lexicon —
// DELIVERY_PAYMENT entries with intentScope "human" (staff, call,
// human, chemist, pharmacist, ...) plus the 'agent'/'operator'/
// 'insaan' parser exceptions in the loader. isHumanSupport checks
// the mapped entries' scopes, so a human word plus only
// handover-phrasing leftovers counts. 'call' + a product token
// ('Panadol call') is not human support: the product token is not in
// the allowed set.
const HUMAN_WORDS = lexicon.HUMAN_WORDS;
// Unmapped tokens allowed in a human-support message: verb forms,
// pronouns, and 'baat' (the word "talk" — it only ever appears inside
// the mapped phrases 'staff se baat' / 'talk to staff', so on its own
// it arrives unmapped). Words that ARE lexicon entries (staff, human,
// madad, rabta, ...) are mapped and never appear here.
const HUMAN_ALLOWED_UNMAPPED = new Set([
  'baat', 'karwa', 'karte', 'karti', 'karna', 'karni', 'karo', 'hoon',
  'can', 'could', 'i', 'you', 'me', 'it', 'us',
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
  // Phase 2: the thanks PHRASE canonicals. 'thank you' is a phrase
  // entry now (Phase 2 lexicon), so the discourse view matches it as
  // ONE token — the single word 'you' is no longer a separate mapped
  // token, and without the phrase here "Thank you, Panadol chahiye"
  // strips to "you panadol chahiye" instead of "panadol chahiye".
  // The other thanks phrases are added for the same reason.
  'thank you', 'thank you very much', 'many thanks', 'thanks a lot',
  'bohat meherbani', 'no problem', 'youre welcome', 'koi baat nahi',
  'koi masla nahi',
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
// A strength-like token (a number WITH a unit) — the only
// product-shaped token a negation may carry ("Nahi, 5mg wali
// chahiye"). A bare digit is not strength-like ("nahi 2" is not a
// negation).
const STRENGTH_LIKE_RE = /mg|ml|mcg|iu|%/;

// ---------------------------------------------------------------------------
// Analysis: one pass over the raw + discourse representations.
// ---------------------------------------------------------------------------

function analyze(text) {
  const rawTokens = normalizeInquiry(text).split(' ').filter(Boolean);
  const { discourse, mapped } = lexicon.normalizeDiscourseView(text);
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
  return { rawTokens, discourse, discourseWords, unmapped, mappedCategories, mapped };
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
    || (has('khush') && has('rahiye'))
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
  // "one" canonicalises to "aik" in the discourse view ("one" is a
  // variant of ek), so the (wrong/other/not)+(one) and
  // (pehli/first)+(one) patterns check for "aik" as well as "one".
  const marker =
    words.some((w) => NEGATION_MARKER_WORDS.has(w))
    || (has('badal') && has('dein'))
    || ((has('doosra') || has('doosri')) && (has('wala') || has('wali')))
    || ((has('ye') || has('yeh') || has('wo') || has('woh') || has('wahi')) && (has('wala') || has('wali')))
    || ((has('wrong') || has('other') || has('not')) && (has('one') || has('aik') || has('wala') || has('wali')))
    || (has('not') && has('this'))
    || ((has('pehli') || has('first')) && (has('wali') || has('wala') || has('one') || has('aik')))
    || NEGATION_MARKER_PHRASES.some((p) => discourse.includes(p));
  if (!marker) return false;
  // No leftover product tokens: the only unmapped words a negation
  // may carry are the generic word 'product' ("galat product hai"),
  // 'medicine' ("Galat medicine"), thanks words ("Nahi chahiye,
  // thanks" — 'thanks' is not in the lexicon, so it arrives
  // unmapped), and a STRENGTH token being corrected ("Nahi, 5mg wali
  // chahiye" — the strength is not a product name). A bare digit is
  // NOT allowed: "nahi 2" is not a negation (a digit is a selection,
  // and the bare-digit branch owns it). 'Nahi, Panadol chahiye'
  // leaves 'panadol' and is a product inquiry, not a bare negation;
  // 'Nahi, Panadol 500mg chahiye' still fails because 'panadol' is
  // unmapped and not allowed.
  if (!unmapped.every((t) =>
    t === 'product' || t === 'thank' || t === 'thanks' || t === 'medicine' ||
    STRENGTH_LIKE_RE.test(t))) return false;
  return true;
}

// A mapped entry's intentScope (Phase 2): the loader is the single
// authority for what a discourse token means. A phrase token's scope
// is read from its entry — a phrase canonical ("talk to staff") is
// one discourse word, so the scope cannot be read off the word alone.
function entryScope(entryId) {
  const entry = lexicon.lookupEntryById(entryId);
  return (entry && Array.isArray(entry.intentScope)) ? entry.intentScope : [];
}
function hasEntryScope(entryId, scope) {
  return entryScope(entryId).includes(scope);
}

function isDeliveryPayment(words, unmapped, mappedCategories, mapped) {
  // Delivery AND payment: the message must carry a DELIVERY_PAYMENT
  // or PAYMENT_METHOD lexicon token. (Phase 2: 'online payment' is a
  // PAYMENT_METHOD phrase, not a DELIVERY_PAYMENT word — requiring
  // DELIVERY_PAYMENT alone would miss it.)
  if (!mappedCategories.has('DELIVERY_PAYMENT') && !mappedCategories.has('PAYMENT_METHOD')) return false;
  if (!unmapped.every((t) => DELIVERY_ALLOWED_UNMAPPED.has(t))) return false;
  // The DELIVERY_PAYMENT / PAYMENT_METHOD tokens must include at least
  // one NON-human one: a message whose only delivery-category token is
  // a human-scope word/phrase ("talk to staff", "staff se baat",
  // "call") is a human request, not a delivery question — it must fall
  // through to isHumanSupport, not be claimed here by a generic marker
  // ('dein' in "Please staff se baat karwa dein" would otherwise make
  // it delivery). A PAYMENT_METHOD token is never human, so it always
  // counts here.
  const hasNonHumanDelivery = (mapped || []).some((m) =>
    m.category === 'PAYMENT_METHOD' ||
    (m.category === 'DELIVERY_PAYMENT' && !hasEntryScope(m.id, 'human')));
  if (!hasNonHumanDelivery) return false;
  // A question/request marker, OR a mapped DELIVERY_PAYMENT /
  // PAYMENT_METHOD phrase token that IS its own marker ("home
  // delivery", "cash on delivery", "do you deliver", "ghar par",
  // "online payment"). A human-scope phrase ("talk to staff",
  // "staff se baat", "dawa wala") is NOT a delivery marker — it is
  // human support and must fall through to isHumanSupport.
  // A single DELIVERY_PAYMENT / PAYMENT_METHOD word ("delivery",
  // "payment", "cash") still needs a marker: 'delivery' alone stays
  // unrecognised.
  const hasPhraseMarker = (mapped || []).some((m) =>
    (m.category === 'PAYMENT_METHOD' ||
     (m.category === 'DELIVERY_PAYMENT' && !hasEntryScope(m.id, 'human'))) &&
    String(m.canonical).includes(' '));
  if (!words.some((w) => DELIVERY_QUESTION_MARKERS.has(w)) && !hasPhraseMarker) return false;
  return true;
}

// A mapped token is handover phrasing (allowed inside a human-support
// message) when its entry is discourse/human-scoped, or its category
// is one of the phrasing categories (POLITENESS, REQUEST_ACTION,
// GREETING, CONNECTOR, ENGLISH_FUNCTION), or it is the copula
// 'hai'/'hain' ("staff se baat karni hai" — 'hai' is the sentence's
// copula, not an availability question; the AVAILABILITY words that
// ASK about stock — 'available', 'mil', 'mojood', 'para' — are NOT
// phrasing and still block it). A product, price, medical, order,
// quantity or negation token is never phrasing — it means the message
// is about something else, not a human.
function isHandoverPhrasing(mappedToken) {
  if (mappedToken.canonical === 'hai' || mappedToken.canonical === 'hain') return true;
  if (hasEntryScope(mappedToken.id, 'human') || hasEntryScope(mappedToken.id, 'discourse')) return true;
  return ['POLITENESS', 'REQUEST_ACTION', 'GREETING', 'CONNECTOR', 'ENGLISH_FUNCTION'].includes(mappedToken.category);
}

function isHumanSupport(words, unmapped, mapped) {
  // A human word: a HUMAN_WORDS discourse token, or a mapped phrase
  // whose entry has intentScope "human" ("talk to staff",
  // "staff se baat", "dawa wala"). Phase 1 only looked at UNMAPPED
  // tokens, which worked while staff/human/call were unmapped words;
  // Phase 2 made them lexicon entries, so the check must read the
  // mapped entries too.
  const hasHuman = words.some((w) => HUMAN_WORDS.has(w)) ||
    (mapped || []).some((m) => m.category === 'DELIVERY_PAYMENT' && hasEntryScope(m.id, 'human'));
  if (!hasHuman) return false;
  // Every mapped token must be handover phrasing, and every unmapped
  // token must be in the closed allowance — or itself a human word
  // ('insaan' / 'agent' / 'operator' are HUMAN_WORDS exceptions, not
  // lexicon entries, so they arrive unmapped and must be allowed
  // here). 'Panadol call' fails here: 'panadol' is unmapped, not a
  // human word, and not allowed.
  if (!(mapped || []).every(isHandoverPhrasing)) return false;
  return unmapped.every((t) => HUMAN_ALLOWED_UNMAPPED.has(t) || HUMAN_WORDS.has(t));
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
  const { rawTokens, discourse, discourseWords, unmapped, mappedCategories, mapped } = analyze(text);
  if (!rawTokens.length) return null;
  // Negation FIRST — before the product-token disqualifier: "Nahi,
  // 5mg wali chahiye" is a correction (the strength is being
  // corrected, not selected), never a selection. isNegation's own
  // unmapped allowance keeps product names out ("Nahi, Panadol
  // chahiye" is a product inquiry, not a negation), so the reorder
  // cannot turn a product inquiry into a negation.
  if (isNegation(discourseWords, discourse, unmapped)) {
    return { intent: 'negation', thanks: hasThanksCore(discourseWords) };
  }
  // Product content disqualifies the whole message as conversational.
  if (rawTokens.some((t) => PRODUCT_TOKEN_RE.test(t))) return null;
  // Farewell before thanks: "Shukriya, Allah hafiz" is a closing.
  if (isFarewell(discourseWords)) return { intent: 'farewell' };
  if (isThanks(discourseWords)) return { intent: 'thanks' };
  if (isSmallTalk(discourseWords)) return { intent: 'small_talk' };
  if (isConfirmation(discourseWords)) return { intent: 'confirmation' };
  if (isDeliveryPayment(discourseWords, unmapped, mappedCategories, mapped)) {
    // Payment when a payment word is present, OR a mapped phrase/entry
    // with intentScope "payment" ("cash on delivery" is one discourse
    // token, so the single-word PAYMENT_WORDS set cannot see it).
    const isPayment = discourseWords.some((w) => PAYMENT_WORDS.has(w)) ||
      (mapped || []).some((m) =>
        m.category === 'PAYMENT_METHOD' ||
        (m.category === 'DELIVERY_PAYMENT' && hasEntryScope(m.id, 'payment')));
    return { intent: isPayment ? 'payment' : 'delivery' };
  }
  if (isHumanSupport(discourseWords, unmapped, mapped)) return { intent: 'human_support' };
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
