// WhatsApp B2.2-RU Phase 1 — canonical lexicon tests (pure, no DB).
//
// Covers the lexicon data, the exact-token runtime lookup and the two
// representations (spec §§9, 10, 13, 14). No catalogue access here —
// the catalogue collision proof lives in whatsapp-roman-urdu-variants.
// No real messages are sent; nothing here touches the matcher input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lexicon = require('../src/services/whatsappRomanUrduLexicon');
const romanUrdu = require('../src/services/whatsappRomanUrdu');
const { LEXICON, VARIANT_MAP, PHRASE_MAP, lookupDiscourseToken, normalizeDiscourseView, splitRepresentations, findDiscourseTokens, matchesAvailabilityPattern } = lexicon;
const review = require('../src/data/whatsapp-roman-urdu-review.json');

const EXPECTED_CATEGORIES = new Set([
  'REQUEST_PRONOUN', 'REQUEST_ACTION', 'QUESTION', 'AVAILABILITY', 'PRICE',
  'POLITENESS', 'NEGATION', 'CONFIRMATION', 'GREETING', 'SMALL_TALK',
  'MEDICAL', 'DELIVERY_PAYMENT', 'NUMBER', 'UNIT', 'UNIT_FORM',
  'CONNECTOR', 'ENGLISH_FUNCTION', 'MEASUREMENT',
  // Phase 2 (spec §5): 8 new categories. The lexicon version stays 2
  // ("v2 minor") — no meaning change to any existing entry.
  'RESPECTFUL_ADDRESS', 'DELIVERY_TIME', 'ORDER_INTENT', 'PAYMENT_METHOD',
  'MEDICAL_URGENT', 'PRESCRIPTION', 'LARGE_NUMBER', 'FRACTION',
]);

// ---------------------------------------------------------------------------
// 1. Schema — every entry is complete and well-formed
// ---------------------------------------------------------------------------

test('(B2.2-RU P1) lexicon schema: every entry has all §9 fields, unique ids, valid categories', () => {
  assert.equal(LEXICON.version, 2);
  assert.equal(LEXICON.reviewStatus, 'approved');
  assert.ok(LEXICON.entries.length >= 150, `expected >=150 canonical entries, got ${LEXICON.entries.length}`);
  const ids = new Set();
  for (const entry of LEXICON.entries) {
    assert.ok(entry.id && typeof entry.id === 'string', `missing id: ${JSON.stringify(entry)}`);
    assert.ok(!ids.has(entry.id), `duplicate id ${entry.id}`);
    ids.add(entry.id);
    assert.ok(entry.canonical && entry.canonical === entry.canonical.toLowerCase(), `${entry.id}: bad canonical`);
    assert.ok(EXPECTED_CATEGORIES.has(entry.category), `${entry.id}: bad category ${entry.category}`);
    assert.ok(['roman-urdu', 'english', 'abbreviation'].includes(entry.language), `${entry.id}: bad language ${entry.language}`);
    assert.equal(typeof entry.quantityUsable, 'boolean', `${entry.id}: quantityUsable must be boolean`);
    assert.equal(typeof entry.contextDependent, 'boolean', `${entry.id}: contextDependent must be boolean`);
    assert.equal(typeof entry.mapGlobally, 'boolean', `${entry.id}: mapGlobally must be boolean`);
    assert.ok(Array.isArray(entry.variants), `${entry.id}: variants must be an array`);
    for (const variant of entry.variants) {
      assert.ok(variant.spelling && typeof variant.spelling === 'string', `${entry.id}: variant without spelling`);
      assert.ok(variant.source, `${entry.id}: variant ${variant.spelling} without source`);
      if (variant.source === 'manual') assert.ok(variant.note, `${entry.id}: manual variant ${variant.spelling} without note`);
    }
  }
  // Every §10 category A–L (+ numbers/units/connectors/English) is present.
  const present = new Set(LEXICON.entries.map((entry) => entry.category));
  for (const category of EXPECTED_CATEGORIES) assert.ok(present.has(category), `missing category ${category}`);
});

test('(B2.2-RU P1) lexicon counts match the review file', () => {
  assert.equal(review.counts.canonicalEntries, LEXICON.entries.length);
  const variantCount = LEXICON.entries.reduce((n, entry) => n + entry.variants.length, 0);
  assert.equal(review.counts.approvedVariants, variantCount);
  assert.ok(review.rejected.length > 0, 'rejections must be recorded');
  assert.equal(review.rejected.length, review.counts.rejectedCandidates);
  for (const rejected of review.rejected) {
    assert.ok(rejected.candidate && rejected.canonical && rejected.rule && rejected.reason,
      `rejected entry without full reason: ${JSON.stringify(rejected)}`);
  }
  for (const collision of review.catalogueCollisions) {
    assert.ok(collision.token && collision.entry && collision.resolution,
      `collision without resolution: ${JSON.stringify(collision)}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Invariant — every approved variant resolves to exactly one canonical
// ---------------------------------------------------------------------------

test('(B2.2-RU P1) invariant: every canonical word and every approved variant resolves to exactly one entry', () => {
  for (const entry of LEXICON.entries) {
    if (entry.mapGlobally === false) continue; // para/padi/pari: context-only, tested below
    const check = (spelling, what) => {
      const ref = lookupDiscourseToken(spelling);
      assert.ok(ref, `${entry.id}: ${what} "${spelling}" must resolve`);
      assert.equal(ref.canonical, entry.canonical, `${entry.id}: "${spelling}" must resolve to ${entry.canonical}`);
      assert.equal(ref.id, entry.id, `${entry.id}: "${spelling}" must resolve to entry ${entry.id}`);
      assert.equal(ref.category, entry.category);
    };
    if (!entry.canonical.includes(' ')) check(entry.canonical, 'canonical');
    for (const variant of entry.variants) {
      if (variant.spelling.includes(' ')) continue; // phrases: tested via the phrase map
      check(variant.spelling, 'variant');
    }
  }
  // Phrase entries resolve through the phrase map, not the token map —
  // except a single-token variant of a phrase entry ('wsalam' for 'wa
  // alaikum assalam', 'khushamdeed' for 'khush amdeed', Phase 2),
  // which is a token and resolves through the token map (the loader
  // routes it there; the first loop above already asserts it).
  for (const entry of LEXICON.entries) {
    if (!entry.canonical.includes(' ')) continue;
    assert.ok(PHRASE_MAP.get(entry.canonical), `phrase "${entry.canonical}" must be in the phrase map`);
    for (const variant of entry.variants) {
      if (!variant.spelling.includes(' ')) continue;
      assert.ok(PHRASE_MAP.get(variant.spelling), `phrase variant "${variant.spelling}" must be in the phrase map`);
    }
  }
});

test('(B2.2-RU P1) invariant: the runtime map holds no rejected or ambiguous candidate', () => {
  for (const rejected of review.rejected) {
    if (rejected.candidate.includes(' ')) continue;
    const ref = lookupDiscourseToken(rejected.candidate);
    // A rejected spelling may exist in the map only as the approved
    // spelling of a DIFFERENT canonical (e.g. "he" is rejected as a
    // spelling of "hey" but approved as a spelling of "hai"); it must
    // never resolve to the canonical it was rejected for.
    if (ref) assert.notEqual(ref.canonical, rejected.canonical,
      `"${rejected.candidate}" must not resolve to ${rejected.canonical} (rejected: ${rejected.reason})`);
  }
  // Spot-check the headline rejections.
  assert.equal(lookupDiscourseToken('sath'), null, 'sath must stay unrecognised (saat 7 vs saath 60)');
  assert.equal(lookupDiscourseToken('chai'), null, 'chai (tea) must not resolve to chay (6)');
  assert.equal(lookupDiscourseToken('tin'), null, 'tin must not resolve to teen (3)');
  assert.equal(lookupDiscourseToken('no'), null, 'no must not resolve to nau (9)');
  assert.equal(lookupDiscourseToken('mill'), null, 'mill must not resolve to mil');
  // Phase 3: numbers 13-99 are in the lexicon now — and saath (60)
  // still resolves to itself, never to saat (7).
  assert.equal(lookupDiscourseToken('saath').canonical, 'saath', 'saath (60) must resolve to 60, never to saat (7)');
  assert.equal(lookupDiscourseToken('saath').id, 'num-60');
  assert.equal(lookupDiscourseToken('terah').canonical, 'terah');
  assert.equal(lookupDiscourseToken('terah').id, 'num-13');
  assert.equal(lookupDiscourseToken('nabbe').canonical, 'nabbe');
  assert.equal(lookupDiscourseToken('naway').canonical, 'nabbe', 'naway (research spelling of 90) resolves to nabbe');
  assert.equal(lookupDiscourseToken('zzquill'), null, 'unknown spellings stay unrecognised');
});

// ---------------------------------------------------------------------------
// 3. Existing mappings preserved (SPELLING_MAP + NUMBER_WORDS 1-12)
// ---------------------------------------------------------------------------

test('(B2.2-RU P1) preserved: every existing spelling mapping still works, in both representations', () => {
  // normalizeMessage is unchanged (the matcher input).
  assert.equal(romanUrdu.normalizeMessage('Panadol chahye'), 'panadol chahiye');
  assert.equal(romanUrdu.normalizeMessage('Panadol chahie'), 'panadol chahiye');
  assert.equal(romanUrdu.normalizeMessage('Panadol chaiye'), 'panadol chahiye');
  assert.equal(romanUrdu.normalizeMessage('Mjhe aik box chahiye'), 'mujhe 1 box chahiye');
  assert.equal(romanUrdu.normalizeMessage('Aik pack kitne ka he?'), '1 pack kitne ka hai');
  // The discourse view carries the same mappings (words, not digits).
  assert.equal(normalizeDiscourseView('Panadol chahye').discourse, 'panadol chahiye');
  assert.equal(normalizeDiscourseView('Mjhe aik box chahiye').discourse, 'mujhe aik box chahiye');
  assert.equal(normalizeDiscourseView('Kitna stock hai?').discourse, 'kitne stock hai');
  assert.equal(normalizeDiscourseView('Milay gi?').discourse, 'milay gi');
  // Number words 1-12 resolve to their canonical spelling, never digits.
  for (const [spelling, canonical] of [['ek', 'aik'], ['ik', 'aik'], ['do', 'do'], ['char', 'chaar'], ['panch', 'paanch'], ['cheh', 'chay'], ['dus', 'das'], ['gyarah', 'gayarah']]) {
    assert.equal(lookupDiscourseToken(spelling).canonical, canonical, spelling);
  }
  for (const spelling of ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']) {
    assert.ok(lookupDiscourseToken(spelling), `English number "${spelling}" must resolve`);
    assert.equal(lookupDiscourseToken(spelling).category, 'NUMBER', spelling);
  }
  assert.equal(normalizeDiscourseView('Do pack chahiye').discourse, 'do pack chahiye', 'number words stay words in the discourse view');
  assert.equal(normalizeDiscourseView('One pack ki qeemat?').discourse, 'aik pack ki qeemat', 'English numbers canonicalise to the Roman Urdu number word');
});

// ---------------------------------------------------------------------------
// 4. Two representations — original immutable, discourse normalised only
// ---------------------------------------------------------------------------

test('(B2.2-RU P1) two representations: original is immutable, discourse maps only approved tokens', () => {
  const { original, discourse } = splitRepresentations('Mjhe Panadol 500mg chahye, kitne ka hai?');
  assert.equal(original, 'mjhe panadol 500mg chahye kitne ka hai');
  assert.equal(discourse, 'mujhe panadol 500mg chahiye kitne ka hai');
  // Product names, strengths and forms pass through byte-identical —
  // except approved form-word spellings, which the discourse view
  // canonicalises (tab -> tablet) while the original keeps them.
  for (const body of ['Panadol 500mg tablet', 'Brufen 400mg', 'Novidat 2/500mg', 'Getformin 1/500mg tablet']) {
    const r = splitRepresentations(body);
    assert.equal(r.original, r.discourse, `${body}: nothing in a product mention may be rewritten`);
  }
  const tab = splitRepresentations('BRUFEN 400MG TAB');
  assert.equal(tab.original, 'brufen 400mg tab', 'the original keeps the catalogue form word');
  assert.equal(tab.discourse, 'brufen 400mg tablet', 'the discourse view canonicalises the approved form-word spelling');
  // Punctuation, whitespace and case variations normalise the same way.
  assert.equal(normalizeDiscourseView('  PANADOL   Chahye?? ').discourse, 'panadol chahiye');
  assert.equal(normalizeDiscourseView('SHUKRIYA!!!').discourse, 'shukriya');
  assert.equal(normalizeDiscourseView('Assalam-o-Alaikum').discourse, 'assalam-o-alaikum');
  assert.equal(normalizeDiscourseView('').discourse, '');
  // Idempotent: normalising the discourse view again changes nothing.
  const once = normalizeDiscourseView('Mjhe kesy ho? aap kaise hain');
  assert.equal(normalizeDiscourseView(once.discourse).discourse, once.discourse);
});

test('(B2.2-RU P1) phrases: approved multi-word phrases resolve as a whole', () => {
  assert.equal(normalizeDiscourseView('kya haal hai').discourse, 'kya haal hai');
  assert.equal(normalizeDiscourseView('kia haal hai').discourse, 'kya haal hai');
  assert.equal(normalizeDiscourseView('khuda hafiz').discourse, 'khuda hafiz');
  assert.equal(normalizeDiscourseView('allah hafiz').discourse, 'allah hafiz');
  assert.equal(normalizeDiscourseView('Assalam o alaikum').discourse, 'assalam-o-alaikum');
  assert.equal(normalizeDiscourseView('Wa alaikum assalam').discourse, 'wa alaikum assalam');
  assert.equal(normalizeDiscourseView('nahi chahiye').discourse, 'nahi chahiye');
  assert.equal(normalizeDiscourseView('doosri wali').discourse, 'doosri wali');
  assert.equal(normalizeDiscourseView('de dein').discourse, 'de dein');
  assert.equal(normalizeDiscourseView('bata dein').discourse, 'bata dein');
  assert.equal(normalizeDiscourseView('kitne ka hai').discourse, 'kitne ka hai');
  assert.equal(normalizeDiscourseView('main theek hoon').discourse, 'main theek hoon');
  assert.equal(normalizeDiscourseView('cash on delivery hai?').discourse, 'cash on delivery hai');
});

test('(B2.2-RU P1) findDiscourseTokens: only recognised discourse tokens, at the right positions', () => {
  assert.deepEqual(findDiscourseTokens('Mujhe Panadol chahiye'), [
    { token: 'mujhe', canonical: 'mujhe', id: 'mujhe', category: 'REQUEST_PRONOUN', index: 0 },
    { token: 'chahiye', canonical: 'chahiye', id: 'chahiye', category: 'REQUEST_ACTION', index: 2 },
  ]);
  // Product tokens are never reported as discourse tokens.
  assert.deepEqual(findDiscourseTokens('Panadol 500mg'), []);
  // The bare word is context-only, but the PHRASE "pari hai" is a
  // recognised discourse token (Phase 1: the phrase entries "pari hai"
  // / "para hai" are pattern-only availability phrases, §3).
  assert.deepEqual(findDiscourseTokens('Risek pari hai?'), [
    { token: 'pari hai', canonical: 'pari hai', id: 'pari-hai', category: 'AVAILABILITY', index: 1 },
  ], 'the phrase "pari hai" is a discourse token; bare "pari" alone is context-only');
  // A phrase occupies its tokens as one entry.
  assert.deepEqual(findDiscourseTokens('kya haal hai'), [
    { token: 'kya haal hai', canonical: 'kya haal hai', id: 'kya-haal-hai', category: 'SMALL_TALK', index: 0 },
  ]);
});

// ---------------------------------------------------------------------------
// 5. para / padi / pari — context-only availability (real customer words)
// ---------------------------------------------------------------------------

test('(B2.2-RU P1) para/padi/pari: in the lexicon, NOT in the flat map, recognised only by sentence pattern', () => {
  for (const word of ['para', 'padi', 'pari']) {
    const entry = LEXICON.entries.find((e) => e.id === word);
    assert.ok(entry, `${word} must be a lexicon entry`);
    assert.equal(entry.mapGlobally, false, `${word} must not be globally mapped`);
    assert.equal(entry.contextDependent, true, `${word} must be context-dependent`);
    assert.equal(lookupDiscourseToken(word), null, `${word} must not resolve by flat lookup`);
    assert.equal(normalizeDiscourseView(`Risek ${word} hai?`).discourse, `risek ${word} hai`,
      `${word} must pass through the discourse view unchanged`);
  }
  // Supported patterns: para/padi/pari + hai/hain, or trailing after a product token.
  assert.equal(matchesAvailabilityPattern('Risek para hai?'), true);
  assert.equal(matchesAvailabilityPattern('Risek pari hai?'), true);
  assert.equal(matchesAvailabilityPattern('Getformin tablet pari hai?'), true);
  assert.equal(matchesAvailabilityPattern('pari hai?'), true);
  assert.equal(matchesAvailabilityPattern('padi hai?'), true);
  assert.equal(matchesAvailabilityPattern('Risek pari'), true);
  // No pattern, no meaning.
  assert.equal(matchesAvailabilityPattern('pari'), false);
  assert.equal(matchesAvailabilityPattern('para'), false);
  assert.equal(matchesAvailabilityPattern('Panadol chahiye'), false);
  assert.equal(matchesAvailabilityPattern('pari chahiye'), false);
  assert.equal(matchesAvailabilityPattern(''), false);
});

// ---------------------------------------------------------------------------
// 6. Mixed English / Roman Urdu + safety flags
// ---------------------------------------------------------------------------

test('(B2.2-RU P1) mixed English/Roman Urdu: English words resolve, Roman Urdu replies stay Roman Urdu', () => {
  assert.equal(normalizeDiscourseView('Do you have Panadol?').discourse, 'do you have panadol');
  assert.equal(normalizeDiscourseView('One pack price?').discourse, 'aik pack price');
  assert.equal(normalizeDiscourseView('Thank you, shukriya').discourse, 'thank you shukriya');
  assert.equal(normalizeDiscourseView('Please, mujhe Panadol chahiye').discourse, 'please mujhe panadol chahiye');
  assert.equal(normalizeDiscourseView('hello, aap kaise hain').discourse, 'hello aap kaise hain');
});

test('(B2.2-RU P1) safety flags: strip/patta/dabba are recognised but never quantity-usable', () => {
  for (const word of ['strip', 'strips', 'patta', 'pattay']) {
    const ref = lookupDiscourseToken(word);
    assert.ok(ref, `${word} must resolve`);
    assert.equal(ref.quantityUsable, false, `${word} must not be quantity-usable`);
    assert.equal(ref.contextDependent, true, `${word} must be context-dependent`);
  }
  for (const word of ['dabba', 'dabbi', 'dabbe']) {
    const ref = lookupDiscourseToken(word);
    assert.ok(ref, `${word} must resolve`);
    assert.equal(ref.quantityUsable, false, `${word} must not auto-convert to packs`);
    assert.equal(ref.contextDependent, true, `${word} must be context-dependent`);
  }
  // Supported units ARE quantity-usable; number words are too.
  for (const word of ['pack', 'packs', 'packet', 'box', 'unit', 'pc', 'piece', 'tablet', 'capsule']) {
    assert.equal(lookupDiscourseToken(word).quantityUsable, true, word);
  }
  assert.equal(lookupDiscourseToken('saat').quantityUsable, true);
  // Strength tokens are never lexicon words.
  assert.equal(lookupDiscourseToken('500mg'), null);
  assert.equal(lookupDiscourseToken('2/500mg'), null);
  // Phase 1: "mg" alone IS a lexicon word now (MEASUREMENT) — a
  // measurement unit, never a strength on its own. A strength token
  // is a number WITH a unit; the bare unit is just the unit.
  const mg = lookupDiscourseToken('mg');
  assert.ok(mg, '"mg" must resolve as a measurement word');
  assert.equal(mg.canonical, 'mg');
  assert.equal(mg.category, 'MEASUREMENT');
  assert.equal(mg.quantityUsable, false, '"mg" must never be a quantity');
});

test('(B2.2-RU P1) greeting/medical recognisers use the discourse view (safe normalisation only)', () => {
  assert.equal(romanUrdu.isGreeting('WAS'), true);
  assert.equal(romanUrdu.isGreeting('WS'), true);
  assert.equal(romanUrdu.isGreeting('Slaam'), true);
  assert.equal(romanUrdu.isGreeting('Assalam o alaikum'), true);
  assert.equal(romanUrdu.isGreeting('Shukriya'), false);
  assert.equal(romanUrdu.isGreeting('Assalam o alaikum, Novidat chahiye'), false);
  assert.equal(romanUrdu.detectMedicalQuestion('Ye kesy lena hai?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Is ki doz kya hai?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Panadol kis liye hai?'), true);
  assert.equal(romanUrdu.detectMedicalQuestion('Dawa kab milegi?'), false);
  assert.equal(romanUrdu.detectMedicalQuestion('Panadol chahiye'), false);
  assert.equal(romanUrdu.detectMedicalQuestion('Kaise ho?'), false);
});

test('(B2.2-RU P1) every intent category has at least one entry', () => {
  const byCategory = {};
  for (const entry of LEXICON.entries) byCategory[entry.category] = (byCategory[entry.category] || 0) + 1;
  for (const category of EXPECTED_CATEGORIES) {
    assert.ok(byCategory[category] >= 1, `category ${category} is empty`);
  }
  assert.ok(byCategory.NUMBER === 99, `expected 99 number entries (1-99), got ${byCategory.NUMBER}`);
  assert.ok(LEXICON.entries.every((entry) => entry.category !== 'NUMBER' ||
    (Number(entry.id.replace('num-', '')) >= 1 && Number(entry.id.replace('num-', '')) <= 99)),
    'number entries must be exactly num-1..num-99 (Phase 3)');
});
