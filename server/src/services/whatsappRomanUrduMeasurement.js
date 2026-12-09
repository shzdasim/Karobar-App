// WhatsApp Roman Urdu — Phase 4 (B2.2-RU §§30–35): privacy-safe
// unknown-token measurement loop.
//
// The research found NO real inbound corpus on this machine, so the
// Phase 1–3 lexicon was built from language research + fixtures + 7
// real messages. This module measures what real customers actually
// write that the lexicon does NOT cover — so the lexicon can be
// corrected against reality — WITHOUT storing customer conversations.
//
// PRIVACY (spec §§31–32) — what is NEVER stored:
//   full messages, phone numbers, contact identifiers, customer names,
//   addresses, prescription content, medical histories, product
//   inquiry text, message-to-customer relationships, message IDs,
//   token sequences, sentence structure. There is NO per-message and
//   NO per-customer row anywhere in this module: the stored form is
//   ONE aggregate row per (token, week) — token, weekly count, first /
//   last seen — e.g. token="pari", token_count=12, period_start=Monday.
//   A token is counted at most ONCE per message (presence, not
//   occurrences), so one long message can never push a token over the
//   review threshold on its own.
//
// ELIGIBILITY (spec §32) — a token is counted only if it survives
// every exclusion below. Where a token could itself be sensitive or
// identify a person / product, it is EXCLUDED rather than stored
// (safe direction — over-exclusion only loses measurement, never
// leaks):
//   whole-message exclusions (nothing from the message is counted):
//     - classified as a medical question (detectMedicalQuestion)
//     - contains a 5+ digit run (phone / CNIC / barcode-like), '@'
//       (email), a URL, an address word, or a sensitive keyword
//       (prescription, cnic, report, password, otp, bank, account,
//       address) — a message carrying personal information that cannot
//       be safely filtered contributes nothing at all.
//   token exclusions (exact lookups only — NO fuzzy / phonetic /
//   edit-distance matching anywhere in this module):
//     - recognised lexicon word (exact-token lookup, including
//       phrase-surface tokens) or context-only availability word
//       (para / padi / pari — known Roman Urdu, meaning exists only
//       inside a supported sentence pattern)
//     - number words (lexicon 1–99 + NUMBER_WORDS) and any token
//       containing a digit (strengths like 500mg, 2/500mg included)
//     - tokens containing '.' or '/' (email / URL remnants after
//       normalisation, e.g. gmail.com)
//     - strength tokens (the matcher's STRENGTH_RE, via
//       strengthTokensInText) and bare strength units (mg, ml, ...)
//     - formulation tokens (the matcher's FORM_WORDS, via parseInquiry)
//     - unit words (pack, box, unit, strip, ...)
//     - product candidates: the token appears inside a catalogue
//       product name (DB path: read-only LIKE over products.name;
//       pure path: an injected product-name token set). A token that
//       could be a product / brand is excluded, never stored.
//     - likely names: a closed list of common Pakistani first /
//       family names, plus a token capitalised mid-message (not
//       sentence-initial) or written ALL-CAPS in the raw text
//     - address-like tokens, English function words (the, and, for,
//       ...), tokens shorter than 3 or longer than 32 chars.
//
// CONFIGURATION (spec §33) — its OWN settings, DISABLED by default:
//   settings.whatsapp_ru_measurement_enabled (0/1, default 0) and
//   settings.whatsapp_ru_measurement_min_count (default 5, clamped
//   1–100). Independent of automated replies: the engine hook runs
//   before the automation-enabled gate, so measurement works whether
//   automation is on or off, and turning measurement off writes
//   NOTHING and cannot affect messaging. No telemetry, no aggregate
//   tokens sent anywhere, no cloud language API.
//
// REVIEW (spec §34) — listReviewableTokens() exposes a token ONLY
// once its total across retained weeks reaches the minimum count.
// reviewToken() records a human approve / reject decision (+ an
// optional suggested canonical meaning) in the reviews table. It
// NEVER modifies the production lexicon: an approved token still
// goes through the normal lexicon review process (data edit +
// full lexicon + safety tests) by a human.
//   resemblesLexicon(token) is a REVIEW-TIME hint only, computed by
//   EXACT lookups (a rejected Phase 1 candidate with the same
//   spelling, or a shared ≥4-char prefix with an approved surface
//   form). It is never consulted by the eligibility path and never
//   feeds matching, selection, pricing or the lexicon.
//
// RETENTION — weekly buckets (period_start = Monday, local date).
// Rows older than RETENTION_DAYS (30) are pruned, best-effort, on
// each recording call and via pruneOldAggregates().
//
// HOOK — the engine calls recordInboundMeasurement(pool, body) in
// processAutomationJob right after the inbound row is loaded and
// BEFORE the automation-enabled gate. recordInboundMeasurement NEVER
// throws (every failure is swallowed and reported in its return
// value), reads only the message text + its own setting + the
// products table, and writes only the aggregate tables — so counting
// can never change a reply, a selection, a price or a queue outcome.
// Disabled-by-default means ZERO writes when off (tested).
'use strict';

const { normalizeInquiry, parseInquiry, strengthTokensInText } = require('./whatsappProductMatch');
const lexicon = require('./whatsappRomanUrduLexicon');
const { lookupDiscourseToken, PARA_WORDS } = lexicon;
const romanUrdu = require('./whatsappRomanUrdu');
const REVIEW = require('../data/whatsapp-roman-urdu-review.json');

// ---------------------------------------------------------------------------
// Constants (spec §§32–34; all documented here, no hidden tuning).
// ---------------------------------------------------------------------------

const RETENTION_DAYS = 30; // ~30-day retention for aggregate buckets (§32).
const DEFAULT_MIN_COUNT = 5; // minimum frequency before human review (§32).
const MIN_TOKEN_LENGTH = 3;
const MAX_TOKEN_LENGTH = 32;
const MAX_TOKENS_PER_MESSAGE = 10; // one message contributes at most 10 tokens.

// ---------------------------------------------------------------------------
// Closed exclusion sets (exact match only).
// ---------------------------------------------------------------------------

// Bare strength units (tokens WITH a number, e.g. 500mg, are already
// excluded by the contains-a-digit rule).
const STRENGTH_UNIT_WORDS = new Set(['mg', 'gm', 'ml', 'mcg', 'iu']);

// Unit words, mirroring the matcher's UNIT_WORDS (whatsappProductMatch /
// whatsappRomanUrdu). A unit word is never an unknown-token candidate.
const UNIT_WORDS = new Set([
  'pack', 'packs', 'packet', 'packets', 'box', 'boxes',
  'unit', 'units', 'pc', 'pcs', 'piece', 'pieces',
  'tablet', 'tablets', 'capsule', 'capsules', 'strip', 'strips',
]);

// Address-like tokens (whole-message exclusion also fires on these —
// see isSensitiveMessage — so this set is belt-and-braces for the
// token path).
const ADDRESS_WORDS = new Set([
  'gali', 'mohalla', 'mohallah', 'colony', 'chowk', 'bazaar', 'street',
  'sector', 'town', 'village', 'gaon', 'house', 'makaan', 'makan',
  'road', 'tehsil', 'district', 'zila', 'address',
]);

// Sensitive keywords: a message containing one is excluded whole
// (isSensitiveMessage). Prescription / medical-history / identity /
// payment content must never contribute tokens.
const SENSITIVE_WORDS = new Set([
  'prescription', 'cnic', 'report', 'password', 'otp', 'bank', 'account',
]);

// Common Pakistani first / family names (exact match only). A token
// that is plausibly a person's name is excluded rather than stored.
const COMMON_NAMES = new Set([
  'ahmed', 'ahmad', 'ali', 'hassan', 'hussain', 'hussein', 'fatima',
  'ayesha', 'aisha', 'bilal', 'usman', 'umar', 'omar', 'sana', 'maryam',
  'zain', 'zara', 'hamza', 'ibrahim', 'yusuf', 'abdullah', 'muhammad',
  'mohammad', 'mohammed', 'asim', 'ajmal', 'malik', 'khan', 'raza',
  'noor', 'hira', 'iqra', 'sidra', 'farhan', 'kamran', 'shahid',
  'naveed', 'tariq', 'rashid', 'saleem', 'salman', 'imran', 'waqas',
  'faisal', 'nabeel', 'saima', 'rukhsana', 'shazia', 'nasir', 'javed',
  'arshad', 'anwar', 'latif', 'habib', 'yasin', 'dawood', 'ismail',
  'musa', 'haroon', 'qasim', 'abbas', 'mehmood', 'mahmood', 'ashraf',
  'akram', 'shabbir', 'munir', 'azhar', 'shafiq', 'rafique', 'hanif',
  'younus', 'zakir', 'saeed', 'khalid', 'majid', 'adil', 'danish',
  'omair', 'osama', 'rayyan', 'talha', 'huzaifa', 'abdul', 'rehman',
  'gul', 'jan',
]);

// English function words: they carry no pharmacy-discourse meaning
// and are never Roman Urdu lexicon gaps.
const ENGLISH_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'have', 'has',
  'you', 'your', 'are', 'was', 'were', 'will', 'would', 'can', 'could',
  'should', 'not', 'but', 'what', 'when', 'where', 'which', 'who',
  'how', 'why', 'all', 'any', 'then', 'than', 'them', 'they', 'their',
  'there', 'here', 'just', 'only', 'also', 'more', 'most', 'some',
  'such', 'into', 'over', 'under', 'after', 'before', 'about',
  'between', 'through', 'during', 'each', 'other', 'same', 'too',
  'very', 'its', 'his', 'her', 'our', 'out', 'off', 'now',
]);

// ---------------------------------------------------------------------------
// Date helpers (weekly buckets, local dates throughout).
// ---------------------------------------------------------------------------

function formatDateLocal(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Monday of the week containing `date` (local time), 'YYYY-MM-DD'.
function weekStart(date = new Date()) {
  const d = new Date(date);
  const diff = (d.getDay() + 6) % 7; // days since Monday
  d.setDate(d.getDate() - diff);
  return formatDateLocal(d);
}

function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

// ---------------------------------------------------------------------------
// Whole-message sensitivity screen (spec §32).
// ---------------------------------------------------------------------------

const SENSITIVE_PATTERNS = [
  /\d{5,}/, // phone / CNIC / barcode-like digit run
  /@/, // email address
  /https?:\/\/|www\./i, // URL
];

// True when the message contains personal information that cannot be
// safely filtered: the whole message contributes NOTHING to
// measurement. The check runs on the RAW text (before normalisation
// strips '@' and punctuation).
function isSensitiveMessage(text) {
  const raw = String(text || '');
  if (!raw.trim()) return false;
  if (SENSITIVE_PATTERNS.some((re) => re.test(raw))) return true;
  const words = raw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  return words.some((w) => SENSITIVE_WORDS.has(w) || ADDRESS_WORDS.has(w));
}

// Likely-name tokens from the RAW text's capitalisation: a word
// capitalised mid-message (not sentence-initial) or written ALL-CAPS
// (length >= 3) is plausibly a person / brand name. Sentence-initial
// capitals are normal and are NOT flagged. Returns a Set of
// lower-cased tokens.
function capitalisedNameTokens(raw) {
  const out = new Set();
  const words = String(raw || '').split(/\s+/).filter(Boolean);
  let sentenceStart = true;
  for (const word of words) {
    const clean = word.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
    if (!clean) {
      sentenceStart = /[.!?]$/.test(word);
      continue;
    }
    if (/^[A-Z]{3,}$/.test(clean)) out.add(clean.toLowerCase());
    else if (!sentenceStart && /^[A-Z][a-z]+$/.test(clean)) out.add(clean.toLowerCase());
    sentenceStart = /[.!?]$/.test(word);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Resemblance hints for the review report (spec §34) — EXACT lookups
// only. Never consulted by eligibility, matching, selection or the
// lexicon. A prefix hint is a weak human-review aid, not evidence.
// ---------------------------------------------------------------------------

// Rejected Phase 1 candidates: candidate -> [{ canonical, rule, reason }].
const REJECTED_MAP = new Map();
for (const r of REVIEW.rejected || []) {
  const candidate = String(r.candidate || '').toLowerCase();
  if (!candidate) continue;
  if (!REJECTED_MAP.has(candidate)) REJECTED_MAP.set(candidate, []);
  REJECTED_MAP.get(candidate).push({ canonical: r.canonical, rule: r.rule, reason: r.reason });
}

// Approved single-token surface forms: [{ surface, canonical }].
const APPROVED_SURFACES = [];
for (const entry of lexicon.LEXICON.entries || []) {
  const push = (surface) => {
    if (surface && !surface.includes(' ')) APPROVED_SURFACES.push({ surface, canonical: entry.canonical });
  };
  push(entry.canonical);
  for (const v of entry.variants || []) push(v.spelling);
}

function commonPrefixLength(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n;
}

// resemblesLexicon(token) -> [{ kind, ... }]. 'rejected_candidate'
// entries are exact matches against the Phase 1 review file;
// 'prefix_hint' entries share a >= 4-char prefix with an approved
// surface form and differ in length by <= 2 (max 3, first found).
function resemblesLexicon(token) {
  const out = [];
  const rejected = REJECTED_MAP.get(String(token || '').toLowerCase());
  if (rejected) {
    for (const r of rejected) {
      out.push({ kind: 'rejected_candidate', canonical: r.canonical, rule: r.rule, reason: r.reason });
    }
  }
  const t = String(token || '').toLowerCase();
  let hints = 0;
  for (const { surface, canonical } of APPROVED_SURFACES) {
    if (hints >= 3) break;
    if (surface === t) continue;
    if (commonPrefixLength(surface, t) >= 4 && Math.abs(surface.length - t.length) <= 2) {
      out.push({ kind: 'prefix_hint', surface, canonical });
      hints += 1;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pure eligibility: extractEligibleUnknownTokens(text, opts)
// ---------------------------------------------------------------------------
// opts.productNameTokens (optional Set of lower-cased product-name
// tokens): when supplied, a token appearing inside any name token is
// a product candidate and is excluded. When omitted, the catalogue
// check is the caller's job (recordInboundMeasurement does it via a
// read-only LIKE). Returns:
//   { tokens, skippedMessage, excluded }
//   tokens: distinct eligible tokens, message order, max 10.
//   skippedMessage: 'empty' | 'medical' | 'sensitive' | null — when
//     set, the whole message contributes nothing.
//   excluded: { token: reason } for every token that did not qualify.
function extractEligibleUnknownTokens(text, { productNameTokens = null } = {}) {
  const raw = String(text || '');
  if (!raw.trim()) return { tokens: [], skippedMessage: 'empty', excluded: {} };
  if (romanUrdu.detectMedicalQuestion(raw)) return { tokens: [], skippedMessage: 'medical', excluded: {} };
  if (isSensitiveMessage(raw)) return { tokens: [], skippedMessage: 'sensitive', excluded: {} };

  const tokens = normalizeInquiry(raw).split(' ').filter(Boolean);
  // Surface forms the discourse view recognised (phrases split into
  // their component tokens, e.g. 'khuda hafiz' -> 'khuda', 'hafiz').
  const knownSurface = new Set();
  try {
    const { mapped } = lexicon.normalizeDiscourseView(raw);
    for (const m of mapped || []) {
      for (const t of String(m.token).split(' ')) knownSurface.add(t);
    }
  } catch { /* a discourse-view failure must not kill measurement; the exact lookup below still applies */ }
  let strengthTokens = new Set();
  try { strengthTokens = new Set(strengthTokensInText(raw)); } catch { /* ignore */ }
  let formTokens = new Set();
  try { formTokens = new Set(parseInquiry(raw).formTokens || []); } catch { /* ignore */ }
  const nameTokens = capitalisedNameTokens(raw);

  const excluded = {};
  const out = [];
  const seen = new Set();
  for (const token of tokens) {
    let reason = null;
    if (knownSurface.has(token) || lookupDiscourseToken(token)) reason = 'known_lexicon';
    else if (PARA_WORDS.has(token)) reason = 'known_context_word';
    else if (romanUrdu.NUMBER_WORDS[token] !== undefined) reason = 'number_word';
    else if (/\d/.test(token)) reason = 'numeric';
    else if (token.includes('.') || token.includes('/')) reason = 'url_or_decimal';
    else if (strengthTokens.has(token)) reason = 'strength';
    else if (STRENGTH_UNIT_WORDS.has(token)) reason = 'strength_unit';
    else if (formTokens.has(token)) reason = 'formulation';
    else if (UNIT_WORDS.has(token)) reason = 'unit';
    else if (token.length < MIN_TOKEN_LENGTH) reason = 'too_short';
    else if (token.length > MAX_TOKEN_LENGTH) reason = 'too_long';
    else if (COMMON_NAMES.has(token)) reason = 'likely_name';
    else if (ADDRESS_WORDS.has(token)) reason = 'address_like';
    else if (ENGLISH_STOPWORDS.has(token)) reason = 'english_stopword';
    else if (nameTokens.has(token)) reason = 'likely_name';
    else if (productNameTokens && isProductCandidate(token, productNameTokens)) reason = 'product_candidate';
    if (reason) {
      excluded[token] = reason;
      continue;
    }
    if (seen.has(token)) continue; // counted once per message, never per occurrence
    seen.add(token);
    out.push(token);
    if (out.length >= MAX_TOKENS_PER_MESSAGE) break;
  }
  return { tokens: out, skippedMessage: null, excluded };
}

function isProductCandidate(token, productNameTokens) {
  for (const nameToken of productNameTokens) {
    if (nameToken.includes(token)) return true;
  }
  return false;
}

function escapeLike(s) {
  return String(s).replace(/[%_\\]/g, (c) => `\\${c}`);
}

// ---------------------------------------------------------------------------
// Settings (spec §33) — fresh read every time, no caching; a missing
// column/table means "off" (same fail-closed shape as the automation
// state route).
// ---------------------------------------------------------------------------

async function isMeasurementEnabled(pool) {
  try {
    const [rows] = await pool.query('SELECT whatsapp_ru_measurement_enabled FROM settings WHERE id = 1 LIMIT 1');
    return Number(rows?.[0]?.whatsapp_ru_measurement_enabled) === 1;
  } catch {
    return false;
  }
}

async function getMinCount(pool) {
  try {
    const [rows] = await pool.query('SELECT whatsapp_ru_measurement_min_count FROM settings WHERE id = 1 LIMIT 1');
    const n = Number(rows?.[0]?.whatsapp_ru_measurement_min_count);
    if (!Number.isInteger(n)) return DEFAULT_MIN_COUNT;
    return Math.min(100, Math.max(1, n));
  } catch {
    return DEFAULT_MIN_COUNT;
  }
}

// ---------------------------------------------------------------------------
// Recording — the engine hook. NEVER throws.
// ---------------------------------------------------------------------------

// recordInboundMeasurement(pool, text, { now }) -> result. When the
// setting is off, performs ZERO writes. Counts at most one per token
// per message into the current weekly bucket, prunes buckets older
// than RETENTION_DAYS (best-effort), and never throws: any failure is
// swallowed and reported in the returned { error } instead, so the
// messaging pipeline can never break because of measurement.
async function recordInboundMeasurement(pool, text, { now = new Date() } = {}) {
  try {
    if (!(await isMeasurementEnabled(pool))) {
      return { recorded: 0, enabled: false, tokens: [] };
    }
    const periodStart = weekStart(now);
    const { tokens, skippedMessage } = extractEligibleUnknownTokens(text);
    if (skippedMessage) {
      return { recorded: 0, enabled: true, tokens: [], skippedMessage, periodStart };
    }
    // Catalogue check (the one DB read): a token that could be a
    // product / brand is excluded rather than stored. If the catalogue
    // cannot be read, the token is excluded (safe direction) and the
    // failure is reported — measurement degrades to silence, never to
    // a leak.
    const eligible = [];
    let productCheckFailed = false;
    for (const token of tokens) {
      let isProduct = false;
      try {
        const [rows] = await pool.query(
          'SELECT 1 AS found FROM products WHERE LOWER(name) LIKE ? LIMIT 1',
          [`%${escapeLike(token.toLowerCase())}%`],
        );
        isProduct = Boolean(rows?.length);
      } catch {
        productCheckFailed = true;
        isProduct = true;
      }
      if (!isProduct) eligible.push(token);
    }
    for (const token of eligible) {
      await pool.query(
        'INSERT INTO whatsapp_roman_urdu_unknown_tokens (shop_id, token, period_start, token_count, first_seen, last_seen) ' +
        'VALUES (1, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) ' +
        'ON DUPLICATE KEY UPDATE token_count = token_count + 1, last_seen = CURRENT_TIMESTAMP',
        [token, periodStart],
      );
    }
    try {
      await pruneOldAggregates(pool, { now });
    } catch { /* retention is best-effort; a prune failure must not fail the count */ }
    return { recorded: eligible.length, enabled: true, tokens: eligible, periodStart, productCheckFailed };
  } catch (e) {
    return { recorded: 0, enabled: false, tokens: [], error: String(e?.message || e) };
  }
}

// ---------------------------------------------------------------------------
// Retention (spec §32) — prune weekly buckets older than retentionDays.
// ---------------------------------------------------------------------------

async function pruneOldAggregates(pool, { retentionDays = RETENTION_DAYS, now = new Date() } = {}) {
  const cutoff = formatDateLocal(addDays(now, -retentionDays));
  const [res] = await pool.query(
    'DELETE FROM whatsapp_roman_urdu_unknown_tokens WHERE period_start < ?',
    [cutoff],
  );
  return { deleted: Number(res?.affectedRows || 0), cutoff };
}

// ---------------------------------------------------------------------------
// Review workflow (spec §34) — list + decide. NOTHING here modifies
// the lexicon; an approved token still needs a human to add it
// through the normal lexicon review process (data edit + full
// lexicon + safety tests).
// ---------------------------------------------------------------------------

// listReviewableTokens(pool, { minCount }) -> { tokens, minCount,
// retentionDays, period }. Only tokens whose TOTAL across retained
// weeks reaches the threshold are exposed to human review. Each row:
// token, totalCount, first/last period, first/last seen, review
// status ('new' when never reviewed), suggested canonical meaning,
// review note, reviewed_at, and resemblesLexicon() hints.
async function listReviewableTokens(pool, { minCount = null } = {}) {
  const threshold = minCount === null || minCount === undefined
    ? await getMinCount(pool)
    : Math.min(100, Math.max(1, Number(minCount) || DEFAULT_MIN_COUNT));
  const [rows] = await pool.query(
    'SELECT t.token AS token, SUM(t.token_count) AS total_count, ' +
    'MIN(t.period_start) AS first_period, MAX(t.period_start) AS last_period, ' +
    'MIN(t.first_seen) AS first_seen, MAX(t.last_seen) AS last_seen, ' +
    'r.review_status AS review_status, r.suggested_canonical AS suggested_canonical, ' +
    'r.review_note AS review_note, r.reviewed_at AS reviewed_at ' +
    'FROM whatsapp_roman_urdu_unknown_tokens t ' +
    'LEFT JOIN whatsapp_roman_urdu_token_reviews r ON r.token = t.token ' +
    'GROUP BY t.token, r.review_status, r.suggested_canonical, r.review_note, r.reviewed_at ' +
    'HAVING SUM(t.token_count) >= ? ORDER BY total_count DESC, t.token ASC',
    [threshold],
  );
  const tokens = (rows || []).map((row) => ({
    token: row.token,
    totalCount: Number(row.total_count) || 0,
    firstPeriod: row.first_period,
    lastPeriod: row.last_period,
    firstSeen: row.first_seen,
    lastSeen: row.last_seen,
    reviewStatus: row.review_status || 'new',
    suggestedCanonical: row.suggested_canonical || null,
    reviewNote: row.review_note || null,
    reviewedAt: row.reviewed_at || null,
    resembles: resemblesLexicon(row.token),
  }));
  return { tokens, minCount: threshold, retentionDays: RETENTION_DAYS, period: 'weekly' };
}

// reviewToken(pool, { token, decision, suggestedCanonical, note }):
// persist a human decision — 'approved' or 'rejected' — for a token.
// This writes ONLY the reviews table. It does NOT add anything to
// the production lexicon and does NOT change what the bot
// understands; that step is the separate, human lexicon review.
async function reviewToken(pool, { token, decision, suggestedCanonical = null, note = null }) {
  const clean = normalizeInquiry(String(token || '')).split(' ').filter(Boolean);
  if (clean.length !== 1) throw new TypeError('reviewToken requires a single token');
  const t = clean[0];
  if (t.length < MIN_TOKEN_LENGTH || t.length > MAX_TOKEN_LENGTH) {
    throw new TypeError('reviewToken token length out of range');
  }
  if (decision !== 'approved' && decision !== 'rejected') {
    throw new TypeError("reviewToken decision must be 'approved' or 'rejected'");
  }
  let canonical = null;
  if (suggestedCanonical !== null && suggestedCanonical !== undefined && String(suggestedCanonical).trim() !== '') {
    const c = normalizeInquiry(String(suggestedCanonical)).split(' ').filter(Boolean);
    if (c.length !== 1) throw new TypeError('suggestedCanonical must be a single token');
    canonical = c[0];
  }
  await pool.query(
    'INSERT INTO whatsapp_roman_urdu_token_reviews (token, review_status, suggested_canonical, review_note, reviewed_at, updated_at) ' +
    'VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) ' +
    'ON DUPLICATE KEY UPDATE review_status = VALUES(review_status), suggested_canonical = VALUES(suggested_canonical), ' +
    'review_note = VALUES(review_note), reviewed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP',
    [t, decision, canonical, note === null || note === undefined ? null : String(note).slice(0, 255)],
  );
  return { token: t, reviewStatus: decision, suggestedCanonical: canonical, reviewNote: note };
}

module.exports = {
  RETENTION_DAYS,
  DEFAULT_MIN_COUNT,
  MIN_TOKEN_LENGTH,
  MAX_TOKEN_LENGTH,
  MAX_TOKENS_PER_MESSAGE,
  weekStart,
  formatDateLocal,
  isSensitiveMessage,
  capitalisedNameTokens,
  resemblesLexicon,
  extractEligibleUnknownTokens,
  isMeasurementEnabled,
  getMinCount,
  recordInboundMeasurement,
  pruneOldAggregates,
  listReviewableTokens,
  reviewToken,
};
