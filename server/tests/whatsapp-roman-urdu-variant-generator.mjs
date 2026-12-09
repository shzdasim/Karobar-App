// WhatsApp B2.2-RU Phase 1 — OFFLINE-ONLY variant candidate generator.
//
// Developer / test-only utility. It applies the six research rules
// (research report §3.2) to a canonical Roman Urdu word and returns
// CANDIDATE spellings for human review. It NEVER approves a candidate,
// NEVER writes production lexicon data, and is NEVER imported by any
// runtime module (the runtime lookup in whatsappRomanUrduLexicon.js is
// exact-token only, against the reviewed JSON map).
//
// The six rules:
//   R1  short-vowel omission — delete one short vowel (a/i/u)
//   R2  similar-vowel substitution — one vowel replaced by a similar sound
//   R3  homophone substitution — q/k, ph/f, z/x, w/v (one substitution)
//   R4  aspirated-h omission — drop the h of bh/ch/dh/gh/jh/kh/ph/rh/th/zh
//   R5  final-nasal-n omission — drop a trailing n
//   R6  doubled/long-vowel variation — collapse a doubled letter, or
//       double a single long vowel (a/e/o) once
//
// Limits (deterministic, bounded): exactly ONE edit per candidate, one
// position at a time. No unbounded permutations, no chained rules — a
// spelling that needs two rules (e.g. "mjhy" from "mujhe") is NOT
// generated; it can only enter the lexicon as an explicitly reviewed
// MANUAL variant with a note. Candidates are returned in a fixed order
// (rule, then position) so output is reproducible.
'use strict';

export const RULES = {
  R1: 'short-vowel omission',
  R2: 'similar-vowel substitution',
  R3: 'homophone substitution',
  R4: 'aspirated-h omission',
  R5: 'final-nasal-n omission',
  R6: 'doubled/long-vowel variation',
};

// Vowel swaps that keep a similar sound (one position only). The
// digraph table below handles two-letter vowel sequences (ai/ay/au/ee/
// oo/ei/ou) and glide changes (y<->i, i<->y, e->ay) as single edits.
const VOWEL_SWAPS = {
  a: ['e', 'u'],
  e: ['a', 'i'],
  i: ['e'],
  o: ['u'],
  u: ['o', 'a'],
};

// One-position vowel-sequence substitutions. A sequence is replaced
// whole (e.g. "ai" -> "e" turns "hai" into "he"; "ee" -> "i" turns
// "theek" into "thik"; "oo" -> "u" turns "doosra" into "dusra").
const DIGRAPH_SWAPS = {
  ai: ['e', 'i', 'ay'],
  ay: ['e', 'ai'],
  au: ['o'],
  ee: ['i', 'e'],
  oo: ['u', 'o'],
  aa: ['a'],
  ei: ['ye', 'e'],
  ou: ['u'],
};

// Single-vowel expansions (one position): a vowel becomes a two-letter
// sequence with a similar sound (e -> ay turns "milega" into
// "milayga"; o -> ou turns "to" into "tou").
const VOWEL_EXPANSIONS = {
  a: ['ay'],
  e: ['ay', 'ye'],
  i: ['y'],
  o: ['ou', 'au'],
  u: [],
};

// Homophone pairs (one substitution only). Both directions are
// generated; the reviewer rejects the direction that collides.
const HOMOPHONES = [
  ['q', 'k'],
  ['ph', 'f'],
  ['z', 'x'],
  ['w', 'v'],
];

function dedupe(candidates) {
  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    const key = `${c.rule}:${c.candidate}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

// generateCandidates(canonical) -> [{ candidate, rule, source }]
// `source` is the canonical word the candidate was generated from.
// Single-token words only: phrases are reviewed as whole phrases in
// the lexicon data and are never passed through this generator.
export function generateCandidates(canonical) {
  if (!canonical || typeof canonical !== 'string') return [];
  const word = canonical.toLowerCase().trim();
  if (!word || /\s/.test(word) || word.includes('-')) return [];
  const out = [];
  const push = (candidate, rule) => {
    if (!candidate || candidate === word) return;
    if (candidate.length < 2) return;
    out.push({ candidate, rule, source: word });
  };

  // R1 — delete one short vowel (a/e/i/o/u), any position.
  for (let i = 0; i < word.length; i += 1) {
    if ('aeiou'.includes(word[i])) push(word.slice(0, i) + word.slice(i + 1), 'R1');
  }
  // R1b — delete ALL short vowels at once (one candidate, length-guarded
  // at 2 so attested two-letter shorthands like "mn" (main) survive).
  const noVowels = word.replace(/[aeiou]/g, '');
  if (noVowels.length >= 2) push(noVowels, 'R1');
  // R1c — drop a 'y' glide sitting between two vowels
  // ("chahiye" -> "chahie", "dikhaye" -> "dikhae").
  for (let i = 1; i + 1 < word.length; i += 1) {
    if (word[i] === 'y' && 'aeiou'.includes(word[i - 1]) && 'aeiou'.includes(word[i + 1])) {
      push(word.slice(0, i) + word.slice(i + 1), 'R1');
    }
  }

  // R2 — substitute one vowel for a similar sound.
  for (let i = 0; i < word.length; i += 1) {
    // Glide change: y -> i ("kya" -> "kia", "zyada" -> "ziada").
    if (word[i] === 'y') push(word.slice(0, i) + 'i' + word.slice(i + 1), 'R2');
    const swaps = VOWEL_SWAPS[word[i]];
    if (!swaps) continue;
    for (const s of swaps) push(word.slice(0, i) + s + word.slice(i + 1), 'R2');
    for (const s of (VOWEL_EXPANSIONS[word[i]] || [])) push(word.slice(0, i) + s + word.slice(i + 1), 'R2');
  }
  // R2b — one digraph substitution.
  for (let i = 0; i + 1 < word.length; i += 1) {
    const swaps = DIGRAPH_SWAPS[word.slice(i, i + 2)];
    if (!swaps) continue;
    for (const s of swaps) push(word.slice(0, i) + s + word.slice(i + 2), 'R2');
  }

  // R3 — one homophone substitution.
  for (const [a, b] of HOMOPHONES) {
    let idx = word.indexOf(a);
    while (idx !== -1) {
      push(word.slice(0, idx) + b + word.slice(idx + a.length), 'R3');
      idx = word.indexOf(a, idx + 1);
    }
    idx = word.indexOf(b);
    while (idx !== -1) {
      // 'f' -> 'ph' only where the 'f' is not already part of 'ph'.
      if (!(b === 'f' && word[idx - 1] === 'p')) {
        push(word.slice(0, idx) + a + word.slice(idx + b.length), 'R3');
      }
      idx = word.indexOf(b, idx + 1);
    }
  }

  // R4 — drop one 'h' that is not word-initial. This covers aspirated
  // consonants (bh/ch/dh/gh/jh/kh/ph/rh/th/zh losing the h), intervocalic
  // h ("nahi" -> "nai", "sahi" -> "sai", "chahiye" -> "chaiye") and
  // "sh" -> "s" ("shukriya" -> "sukriya") and "wh" -> "w".
  for (let i = 1; i < word.length; i += 1) {
    if (word[i] === 'h') push(word.slice(0, i) + word.slice(i + 1), 'R4');
  }

  // R5 — drop a trailing n, or an n before a consonant (nasalised vowel:
  // "khansi" -> "khasi").
  if (word.endsWith('n')) push(word.slice(0, -1), 'R5');
  for (let i = 0; i + 1 < word.length; i += 1) {
    if (word[i] === 'n' && !'aeiou'.includes(word[i + 1])) push(word.slice(0, i) + word.slice(i + 1), 'R5');
  }

  // R6 — collapse one doubled letter; double one single long vowel
  // (a/e/i/o/u -> aa/ee/ee/oo/oo or a similar doubled vowel:
  // "salam" -> "slaam", "ji" -> "jee", "ki" -> "kee"); double an 'h'
  // after a consonant ("acha" -> "achha").
  for (let i = 0; i + 1 < word.length; i += 1) {
    if (word[i] === word[i + 1]) push(word.slice(0, i) + word.slice(i + 1), 'R6');
  }
  const DOUBLE_SIMILAR = { a: ['aa'], e: ['ee', 'aa'], i: ['ee'], o: ['oo'], u: ['oo', 'aa'] };
  for (let i = 0; i < word.length; i += 1) {
    for (const d of (DOUBLE_SIMILAR[word[i]] || [])) push(word.slice(0, i) + d + word.slice(i + 1), 'R6');
    if (word[i] === 'h' && i > 0 && !'aeiou'.includes(word[i - 1])) {
      push(word.slice(0, i) + 'hh' + word.slice(i + 1), 'R6');
    }
  }

  return dedupe(out);
}
