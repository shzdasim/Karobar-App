// WhatsApp Vocabulary Phase 2 — merged suite §6, pure recognisers.
//
// Deterministic assertions for the Phase 2 vocabulary and grammars
// (spec §§2–5, §7 defaults): lexicon v2 minor (783 entries, 26
// categories, 1,212 surface forms), the P-1 context-aware follow-up
// recogniser, the >100-packs sane limit, fractions, the greeting /
// thanks / confirmation / delivery / payment / human / medical
// grammars, and the collision guards. No DB, no sends. Engine-level
// behaviour (P-1 pricing, intent handovers, the pending-selection
// guard) lives in whatsapp-vocabulary-phase2-engine.test.mjs.
//
// Out of scope here (still pending, see the Phase 2 report): NQ-1
// ("Mujhe aik box chahiye", §7 decision #4), the 110 NEEDS-REVIEW
// tokens, §2.14 misspellings, free/office, carton/blister/container,
// zero (sifr/zero), English replies, and Phase 3.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseFollowUp, parseFollowUpWithProductName, MAX_PACK_QTY } = require('../src/services/whatsappConversationContext');
const productMatch = require('../src/services/whatsappProductMatch');
const { parseInquiry } = productMatch;
const romanUrdu = require('../src/services/whatsappRomanUrdu');
const intents = require('../src/services/whatsappRomanUrduIntents');
const lexicon = require('../src/services/whatsappRomanUrduLexicon');
const review = require('../src/data/whatsapp-roman-urdu-review.json');

const followUp = (text) => parseFollowUp(text);
const intent = (text) => intents.detectConversationalIntent(text);

// ---------------------------------------------------------------------------
// Lexicon v2 minor — counts, categories, fields
// ---------------------------------------------------------------------------

test('(P2) lexicon v2 minor: 783 entries, 26 categories, 1,212 surfaces, version stays 2', () => {
  assert.equal(lexicon.LEXICON.version, 2, 'v2 minor — no meaning change to any existing entry');
  assert.equal(lexicon.LEXICON.entries.length, 783);
  assert.equal(review.counts.canonicalEntries, 783);
  assert.equal(review.counts.approvedVariants, 429);
  assert.equal(review.counts.totalSurfaceForms, 1212);
  const categories = new Set(lexicon.LEXICON.entries.map((e) => e.category));
  assert.equal(categories.size, 26);
  for (const c of ['RESPECTFUL_ADDRESS', 'DELIVERY_TIME', 'ORDER_INTENT', 'PAYMENT_METHOD',
    'MEDICAL_URGENT', 'PRESCRIPTION', 'LARGE_NUMBER', 'FRACTION']) {
    assert.ok(categories.has(c), `missing new category ${c}`);
  }
  // Every new entry carries the three Phase 2 fields; no existing
  // entry lost its id or changed its canonical (the v1→v2 diff proved
  // 0 changed against the v1 backup; the v2→v2-minor build asserts the
  // same for the 513).
  for (const entry of lexicon.LEXICON.entries.slice(513)) {
    assert.ok(Array.isArray(entry.intentScope), `${entry.id}: new entries carry intentScope`);
    assert.ok(typeof entry.collisionClass === 'string', `${entry.id}: new entries carry collisionClass`);
    assert.ok(typeof entry.action === 'string', `${entry.id}: new entries carry action`);
  }
  assert.equal(lexicon.LEXICON.entries.length, 513 + 270);
});

// ---------------------------------------------------------------------------
// P-1 recogniser — parseFollowUpWithProductName
// ---------------------------------------------------------------------------

test('(P2) P-1 recogniser: "Risek kitne ka hai?" strips the context product name', () => {
  const name = 'RISEK CAPSULE 20MG';
  assert.deepEqual(parseFollowUpWithProductName('Risek kitne ka hai?', name),
    { kind: 'pack_price', packs: 1, normalized: 'kitne ka hai' });
  // Strength / form tokens in the name strip with it.
  assert.deepEqual(parseFollowUpWithProductName('Risek 20mg kitne ka hai?', name),
    { kind: 'pack_price', packs: 1, normalized: 'kitne ka hai' });
  assert.deepEqual(parseFollowUpWithProductName('Risek capsule 20mg kitne ka hai?', name),
    { kind: 'pack_price', packs: 1, normalized: 'kitne ka hai' });
  // Availability and unit price work the same way.
  assert.deepEqual(parseFollowUpWithProductName('Risek available hai?', name),
    { kind: 'availability', packs: null, normalized: 'available hai' });
  assert.deepEqual(parseFollowUpWithProductName('Risek 2 packs price?', name),
    { kind: 'pack_price', packs: 2, normalized: '2 packs price' });
  // A different product's name fails the guard — no hijack.
  assert.equal(parseFollowUpWithProductName('Panadol kitne ka hai?', name), null);
  // A different strength fails the guard — the matcher resolves the
  // variant instead (never silently picks one).
  assert.equal(parseFollowUpWithProductName('Risek 40mg kitne ka hai?', name), null);
  // A bare product name is not a follow-up — the engine clarifies
  // rather than quoting a price for a bare name.
  assert.equal(parseFollowUpWithProductName('Risek', name), null);
  // No name, no context: null.
  assert.equal(parseFollowUpWithProductName('Risek kitne ka hai?', ''), null);
  assert.equal(parseFollowUpWithProductName('Risek kitne ka hai?', null), null);
  // The plain follow-up still rejects product names (unchanged).
  assert.equal(followUp('Risek kitne ka hai?'), null);
});

// ---------------------------------------------------------------------------
// Large numbers + fractions — §7 decision #3 default (100 packs)
// ---------------------------------------------------------------------------

test('(P2) >100 packs clarifies, never prices (§7 decision #3 default applied, decision stays open)', () => {
  assert.equal(MAX_PACK_QTY, 100);
  assert.deepEqual(followUp('100 packs'), { kind: 'pack_price', packs: 100, normalized: '100 packs' });
  assert.deepEqual(followUp('101 packs'), { kind: 'ambiguous_quantity', normalized: '101 packs' });
  assert.deepEqual(followUp('150 packs'), { kind: 'ambiguous_quantity', normalized: '150 packs' });
  assert.deepEqual(followUp('500 packs chahiye'), { kind: 'ambiguous_quantity', normalized: '500 packs chahiye' });
  // The limit is PACKS only: a 200-tablet request is an ordinary unit
  // quantity and is unaffected.
  assert.deepEqual(followUp('200 tablets'), { kind: 'unit_price', packs: null, normalized: '200 tablets' });
  assert.deepEqual(followUp('500 tablets'), { kind: 'unit_price', packs: null, normalized: '500 tablets' });
  // Large-number words are recognised as quantities-that-clarify,
  // never priced: 'sau' (100) is a LARGE_NUMBER word, not a NUMBER
  // word, so it fails the follow-up guard.
  assert.equal(followUp('sau packs'), null);
  assert.equal(lexicon.lookupDiscourseToken('sau').category, 'LARGE_NUMBER');
  assert.equal(lexicon.lookupDiscourseToken('lakh').category, 'LARGE_NUMBER');
  assert.equal(lexicon.lookupDiscourseToken('crore').category, 'LARGE_NUMBER');
});

test('(P2) fractions clarify, never silently convert', () => {
  for (const word of ['aadha', 'pauna', 'sawa', 'dedh', 'dhai', 'half']) {
    const ref = lexicon.lookupDiscourseToken(word);
    assert.ok(ref, `"${word}" is a FRACTION entry`);
    assert.equal(ref.category, 'FRACTION');
    assert.equal(lexicon.lookupEntryById(ref.id).action, 'clarify');
    assert.equal(followUp(`${word} pack chahiye`), null, `"${word} pack chahiye" clarifies`);
  }
});

// ---------------------------------------------------------------------------
// Greeting / thanks / confirmation — whole-message rule kept
// ---------------------------------------------------------------------------

test('(P2) greeting/thanks/confirmation: whole-message rule, greeting + product is a product inquiry', () => {
  // Thanks shorthand (Phase 2).
  assert.equal(intent('thx').intent, 'thanks');
  assert.equal(intent('tq').intent, 'thanks');
  assert.equal(intent('thank you very much').intent, 'thanks');
  assert.equal(intent('bohat shukriya').intent, 'thanks');
  assert.equal(intent('jazakallah').intent, 'thanks');
  // A greeting followed by a product query is a product inquiry
  // (greeting stripped at the edge by stripEdgeDiscourseTokens, never
  // the whole message — the matcher FILLER does not strip greetings,
  // the engine's edge strip does).
  assert.equal(intent('Salam, Panadol chahiye'), null);
  assert.equal(romanUrdu.stripEdgeDiscourseTokens('Salam, Panadol chahiye'), 'panadol chahiye');
  assert.equal(parseInquiry(romanUrdu.stripEdgeDiscourseTokens('Salam, Panadol chahiye')).productText, 'panadol chahiye');
  assert.equal(romanUrdu.stripEdgeDiscourseTokens('Assalam o alaikum, mujhe Panadol chahiye'), 'mujhe panadol chahiye');
  // 'khush rahiye' is a farewell, not thanks and not a greeting.
  assert.equal(intent('khush rahiye').intent, 'farewell');
  assert.equal(romanUrdu.isGreeting('khush rahiye'), false);
  assert.equal(lexicon.GREETING_WORDS.has('khush rahiye'), false);
  // Confirmation: the §4.7 allowlist, including the Phase 2 words.
  for (const w of ['yes', 'yeah', 'yep', 'sure', 'alright', 'confirm', 'pakka', 'final', 'correct', 'right']) {
    assert.equal(intent(w).intent, 'confirmation', `"${w}" is confirmation`);
  }
});

// ---------------------------------------------------------------------------
// Delivery / payment / human — phrase markers, human redesign
// ---------------------------------------------------------------------------

test('(P2) delivery/payment: a phrase is its own marker; a bare word still needs one', () => {
  assert.equal(intent('home delivery?').intent, 'delivery');
  assert.equal(intent('cash on delivery?').intent, 'payment');
  assert.equal(intent('Do you deliver?').intent, 'delivery');
  assert.equal(intent('Home delivery available hai?').intent, 'delivery');
  assert.equal(intent('Can you deliver ghar par?').intent, 'delivery');
  assert.equal(intent('Delivery kab tak aayegi?').intent, 'delivery');
  assert.equal(intent('Ghar bhej sakte hain?').intent, 'delivery');
  // A bare delivery/payment word has no marker and stays unrecognised.
  assert.equal(intent('delivery'), null);
  assert.equal(intent('payment'), null);
  assert.equal(intent('cash'), null);
  // 'charge' has no payment scope: a delivery-charge question stays
  // delivery, never payment.
  assert.equal(intent('Delivery charges kitne hain?').intent, 'delivery');
  // A product token keeps it a product inquiry.
  assert.equal(intent('Panadol delivery chahiye'), null);
});

test('(P2) human support: mapped human words + phrasing only; a product token blocks it', () => {
  assert.equal(intent('can I talk to staff?').intent, 'human_support');
  assert.equal(intent('Please staff se baat karwa dein').intent, 'human_support');
  assert.equal(intent('call me please').intent, 'human_support');
  assert.equal(intent('insaan se baat karwa dein').intent, 'human_support');
  assert.equal(intent('agent se baat karwa dein').intent, 'human_support');
  assert.equal(intent('staff').intent, 'human_support', 'a bare "staff" is a human request');
  assert.equal(intent('Panadol call'), null, '"Panadol call" is a product inquiry');
});

// ---------------------------------------------------------------------------
// Medical — closed patterns, product-name guards
// ---------------------------------------------------------------------------

test('(P2) medical: take/use + safe/allergy/pregnancy/children/doctor/emergency hand over', () => {
  for (const m of [
    'how do i take this?', 'is it safe?', 'what is this medicine for?',
    'can children take it?', 'How many tablets should I take?',
    'Can I take this with another medicine?', 'Pregnancy mein safe hai?',
    'Bachay ko kitni deni hai?', 'Doctor ne ye likhi hai?',
    'emergency', 'overdose ho gaya', 'parchi chahiye', 'dosage kya hai?',
    'allergy hai', 'doctor se baat karni hai', 'kitni leni hai?',
    'medical advice chahiye', 'dawa ka mashwara chahiye',
  ]) {
    assert.equal(romanUrdu.detectMedicalQuestion(m), true, `"${m}" is a medical question`);
  }
});

test('(P2) medical: symptom words and product names are NOT triggers', () => {
  for (const m of [
    'medicine for fever', 'medicine for sardi', 'medicine for pain',
    'medicine for cough', 'Bukhar ki dawa chahiye', 'baby safe feeder',
    'doctor tooth paste', 'doctor hair fall solution', 'pregnancy test',
    'pregnancy test kit', 'emergency pill', 'allergy ki dawa',
    'allergy medicine hai?', 'bachay ki dawa chahiye', 'take 2 tablets',
    'take panadol', 'Panadol 500mg',
  ]) {
    assert.equal(romanUrdu.detectMedicalQuestion(m), false, `"${m}" is not a medical question`);
  }
  // Case 31: the product text keeps the symptom words.
  assert.equal(parseInquiry('medicine for fever').productText, 'medicine for fever');
});

// ---------------------------------------------------------------------------
// RESPECTFUL_ADDRESS + order vocabulary (no order action)
// ---------------------------------------------------------------------------

test('(P2) RESPECTFUL_ADDRESS is edge-strip only, discourse scope', () => {
  for (const w of ['bhai', 'sir', 'madam', 'janab', 'sahab', 'sahib', 'baji', 'bhaijan']) {
    const ref = lexicon.lookupDiscourseToken(w);
    assert.ok(ref, `"${w}" is a lexicon word`);
    assert.equal(ref.category, 'RESPECTFUL_ADDRESS');
    assert.deepEqual(lexicon.lookupEntryById(ref.id).intentScope, ['discourse']);
  }
  assert.equal(parseInquiry('bhai panadol chahiye').productText, 'panadol chahiye');
  assert.equal(parseInquiry('madam, risek chahiye').productText, 'risek chahiye');
  assert.equal(intent('bhai'), null, 'a bare respectful address is not an intent');
});

test('(P2) order vocabulary exists but there is no order action (awaits B2.4)', () => {
  assert.equal(lexicon.lookupDiscourseToken('order').category, 'ORDER_INTENT');
  assert.equal(followUp('i want to order'), null);
  assert.equal(intent('i want to order'), null);
});

// ---------------------------------------------------------------------------
// Collision guards — the Phase 1 regressions stay fixed, new words safe
// ---------------------------------------------------------------------------

test('(P2) collision guards: locked words, para/padi/pari, Phase 1 regressions', () => {
  // Locked collisions (spec §2 / §7 Phase 3 list): the canonical
  // number spellings, and the lookalikes that must NOT be numbers.
  // 'do' is 2, 'saat' is 7, 'saath' is 60, 'terah' is 13, 'teen' is 3,
  // 'nau' is 9, 'chay' is 6, 'pandrah' is 15, 'solah' is 16,
  // 'atharah' is 18. The lookalikes: 'sath' REJECTED (h-deletion
  // merges saat 7 and saath 60, and sath is also "with"); 'tera' is a
  // REQUEST_PRONOUN ("your"), never 13; 'tin' REJECTED (English
  // collision, metal/container); 'no' is not a number word; 'chai'
  // (tea) is rejected; 'pandra'/'sola'/'athara' are not lexicon words
  // (the canonicals carry the 'h').
  assert.equal(lexicon.NUMBER_WORDS.do, 2);
  assert.equal(lexicon.NUMBER_WORDS.saat, 7);
  assert.equal(lexicon.NUMBER_WORDS.saath, 60);
  assert.equal(lexicon.NUMBER_WORDS.terah, 13);
  assert.equal(lexicon.NUMBER_WORDS.teen, 3);
  assert.equal(lexicon.NUMBER_WORDS.nau, 9);
  assert.equal(lexicon.NUMBER_WORDS.chay, 6);
  assert.equal(lexicon.NUMBER_WORDS.pandrah, 15);
  assert.equal(lexicon.NUMBER_WORDS.solah, 16);
  assert.equal(lexicon.NUMBER_WORDS.atharah, 18);
  assert.equal(lexicon.lookupDiscourseToken('sath'), null, '"sath" stays rejected');
  assert.equal(lexicon.lookupDiscourseToken('tera').category, 'REQUEST_PRONOUN', '"tera" is a pronoun, never 13');
  assert.equal(lexicon.lookupDiscourseToken('tin'), null, '"tin" stays rejected');
  assert.equal(lexicon.lookupDiscourseToken('no'), null, '"no" is not a number word');
  assert.equal(lexicon.lookupDiscourseToken('chai'), null);
  assert.equal(lexicon.lookupDiscourseToken('pandra'), null);
  assert.equal(lexicon.lookupDiscourseToken('sola'), null);
  assert.equal(lexicon.lookupDiscourseToken('athara'), null);
  assert.equal(lexicon.lookupDiscourseToken('bara'), null, '"bara" (12) stays rejected');
  assert.equal(lexicon.lookupDiscourseToken('bais'), null, '"bais" (22) stays rejected');
  assert.equal(lexicon.lookupDiscourseToken('so'), null, '"so" (100) stays rejected');
  // Context-only words (mapGlobally false) stay unmapped.
  assert.equal(lexicon.lookupDiscourseToken('para'), null);
  assert.equal(lexicon.lookupDiscourseToken('padi'), null);
  assert.equal(lexicon.lookupDiscourseToken('pari'), null);
  // Phase 1 regression 1: "available or not?" still works.
  assert.deepEqual(followUp('available or not?'), { kind: 'availability', packs: null, normalized: 'available or not' });
  // Phase 1 regression 2: UNIT_FORM stays out of SPELLING_MAP.
  assert.equal(romanUrdu.SPELLING_MAP.tab, undefined);
  assert.equal(romanUrdu.SPELLING_MAP.tablet, undefined);
  // 'lac' is a canonical, never rewritten: "10 lac injection" survives.
  assert.equal(romanUrdu.normalizeMessage('10 lac injection'), '10 lac injection');
  assert.equal(romanUrdu.normalizeMessage('5 lac injection'), '5 lac injection');
  assert.equal(lexicon.lookupDiscourseToken('lac').category, 'LARGE_NUMBER');
  // Out-of-scope tokens stay out of the lexicon.
  for (const w of ['sifr', 'zero', 'carton', 'blister', 'container', 'free', 'office', 'my']) {
    assert.equal(lexicon.lookupDiscourseToken(w), null, `"${w}" stays out of the lexicon`);
  }
  // 'sure' collides with two catalogue names but is safe: the matcher
  // receives the original text unchanged and CONFIRMATION is not a
  // matcher FILLER category, so "MAXI SURE 400G" still matches.
  assert.equal(parseInquiry('maxi sure 400g').productText, 'maxi sure 400g');
});

// ---------------------------------------------------------------------------
// Loader derivation — no hand sets for the Phase 2 intents
// ---------------------------------------------------------------------------

test('(P2) derived views: thanks / payment / human sets come from the lexicon', () => {
  // THANKS_CORE is the POLITENESS scope-thanks single surfaces + 'thank'.
  assert.ok(lexicon.THANKS_CORE.has('thanks'));
  assert.ok(lexicon.THANKS_CORE.has('thx'));
  assert.ok(lexicon.THANKS_CORE.has('shukriya'));
  assert.ok(lexicon.THANKS_CORE.has('thank'));
  assert.ok(lexicon.THANKS_WORDS.has('so'));
  assert.ok(lexicon.THANKS_WORDS.has('much'));
  assert.ok(lexicon.THANKS_WORDS.has('you'));
  // PAYMENT_WORDS is PAYMENT_METHOD + DELIVERY_PAYMENT scope-payment;
  // 'charge' is deliberately absent.
  assert.ok(lexicon.PAYMENT_WORDS.has('cash'));
  assert.ok(lexicon.PAYMENT_WORDS.has('jazzcash'));
  assert.ok(lexicon.PAYMENT_WORDS.has('cod'));
  assert.ok(!lexicon.PAYMENT_WORDS.has('charge'));
  // HUMAN_WORDS is DELIVERY_PAYMENT scope-human + the three exceptions.
  assert.ok(lexicon.HUMAN_WORDS.has('staff'));
  assert.ok(lexicon.HUMAN_WORDS.has('call'));
  assert.ok(lexicon.HUMAN_WORDS.has('agent'));
  assert.ok(lexicon.HUMAN_WORDS.has('insaan'));
  // NEGATION phrases are all derived now — no hand additions.
  assert.ok(lexicon.NEGATION_MARKER_PHRASES.has('another one'));
  assert.ok(lexicon.NEGATION_MARKER_PHRASES.has('different one'));
  assert.ok(lexicon.NEGATION_MARKER_PHRASES.has('doosri wali'));
  assert.ok(lexicon.NEGATION_MARKER_PHRASES.has('ye nahi'));
  // 'khush rahiye' is excluded from the greeting words.
  assert.ok(!lexicon.GREETING_WORDS.has('khush rahiye'));
});
