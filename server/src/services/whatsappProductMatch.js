// WhatsApp product matching — deterministic only (Phase 2.1 Phase A).
// NO AI, NO fuzzy matching, NO edit distance, NO synonyms, NO transliteration,
// NO Roman Urdu mappings. Every decision below is an exact token / prefix /
// equality check, and the matcher NEVER silently takes the first DB result.
//
// Verified against live code:
// - Prefix search mirrors GET /api/products/search (routes/products.js:78-105):
//   `p.name LIKE ?` with `q + '%'` (no leading wildcard), ORDER BY name.
//   LIKE is case-insensitive on both drivers (MySQL default collation;
//   SQLite LIKE is ASCII case-insensitive), so the lower-cased query matches
//   stored UPPER-CASE names. The pattern is escaped (\, %, _) + ESCAPE '\'.
// - DB names contain irregular spacing ("BRUFEN  400MG TAB" — double space),
//   so exact-name comparison normalises BOTH sides with normalizeInquiry()
//   (whitespace collapsed) instead of relying on LOWER(name) = ?.
// - Strength numbers (500mg) are never quantities: the quantity regex only
//   fires on a number immediately preceding a unit word (pack/box/strip/unit
//   ...), and "mg"/"ml" are not unit words.
//
// Cascade (matchProduct):
//   1. exact barcode  (LOWER(p.barcode) = ? OR LOWER(p.product_code) = ?)
//       — unique row only (LOWER() because SQLite `=` is case-sensitive)
//   2. exact name     (normalised name equality over the prefix result set)
//   3. name prefix    (SQL fetch by first token only — DB names have
//                      irregular internal spacing, so the real prefix check
//                      is a JS startsWith on normalised names; progressive
//                      trailing-token drop, then a first-token fallback;
//                      narrowed by the strength / form tokens in the
//                      message. A prefix match selects ONLY when exactly
//                      one survivor remains — the customer named that one
//                      product. Availability / price NEVER select a
//                      variant: when several survivors remain, the result
//                      is ambiguous even if exactly one of them is
//                      in-stock + priced (R6 safety correction).)
//   4. unmatched / ambiguous / unsafe_match — never a silent first-row pick.
//
// "Unsafe" means: the catalogue has look-alikes but NONE of them matches the
// requested strength/form, so picking one would be a guess (e.g. asking for
// Brufen 300mg when only 200mg and 400mg exist). The pre-narrowing
// candidates are returned so the engine can clarify ("we have 200mg and
// 400mg") instead of answering wrongly.
//
// Every result also carries `matchedQuery`: the product query that actually
// matched — the successful prefix attempt text (e.g. 'brufen 400' for
// "Brufen 400 ka rate kya hai?", where the raw productText still holds the
// trailing Roman Urdu filler words), the exact name for exact matches, or
// the most specific attempt tried for the prefix_first_token fallback
// (e.g. 'panadol 500mg'). It is null when
// nothing matched (unmatched). The engine uses it for its
// ambiguous/unmatched replies so it echoes the product query, never the
// whole incoming message. It never affects a matching decision.
'use strict';

const { getSellableStock } = require('./whatsappStock');
const { getRetailPrices } = require('./whatsappRetailPricing');

const PRODUCT_COLS = `p.id, p.name, p.product_code, p.barcode, p.formulation,
  p.pack_size, p.unit_sale_price, p.pack_sale_price, p.quantity`;
// `quantity` is carried so the pricing adapter can price unbatched stock
// (final gate, Item 1): the unbatched segment is
// MAX(0, quantity - SUM(batch quantities)). It is a stock fact for the
// pricing breakdown only — availability still comes from the stock service,
// never from this field.

// The SQL fetch is deliberately by FIRST TOKEN only. The DB has irregular
// internal spacing — 1,185 of 14,122 names contain 2+ consecutive spaces
// (up to 6 in a row: "BUTAMOL SYRUP 2MG/5ML     60ML") — so a SQL prefix
// like 'brufen 400%' can never match the stored 'BRUFEN  400MG TAB'. The
// real prefix check therefore happens in JS on normalised names (see
// matchProduct); SQL only narrows to names starting with the first token,
// which has no spaces by definition. LIMIT 100 covers the largest
// first-token group in the catalogue (49 for 'keune', measured 2026-12-09)
// with headroom; the JS filter then does the precise work.
const FIRST_TOKEN_LIMIT = 100;

// ---------------------------------------------------------------------------
// Normalisation / parsing
// ---------------------------------------------------------------------------

// Lowercase, trim, collapse repeated whitespace. Punctuation that carries no
// meaning in a drug inquiry (?, !, ,, ;, :, ', ", (, )) becomes a space;
// characters that CAN carry meaning are kept: '.' (0.5mg), '/' (150/500),
// '+' (Paracetamol + Codeine), '-' (PRD-03116), '%' (0.5%). A trailing dot
// on a token ("500mg.") is stripped; a leading dot before a letter
// (".tablet") is stripped too. Strength / formulation info is never removed.
function normalizeInquiry(text) {
  const cleaned = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s./+\-%]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^\.(?=[a-z])/, '').replace(/\.+$/, ''))
    .filter(Boolean);
  return cleaned.join(' ');
}

// A strength token: a number with a unit (500mg, 0.5%, 20ml, 150/500,
// 500mg/5ml) or a COMPOUND strength (2/500mg, 2mg/500mg — Phase
// B2.2-strength). Customers write compound strengths shorthand,
// dropping the first unit when it repeats the second ("2/500mg" for
// the catalogue's "2MG/500MG"), so each part of a slash token may
// carry its own unit or none. A BARE number (500, 400) is deliberately
// NOT a strength token: without a unit it could be a strength, a
// volume, or a price, and treating it as a strength would silently
// mis-narrow.
const STRENGTH_RE = /^(?:\d+(?:\.\d+)?(?:mg|gm|g|ml|l|mcg|iu|%)|\d+(?:\.\d+)?(?:mg|gm|g|ml|l|mcg|iu|%)?\/\d+(?:\.\d+)?(?:mg|gm|g|ml|l|mcg|iu|%)?)$/;

// Canonical strength form (Phase B2.2-strength): the shorthand
// "2/500mg" and the catalogue's "2MG/500MG" are the same strength.
// A bare number part takes the unit of its nearest neighbour part
// (right first, then left); a part that already has a unit keeps it.
// Single-part tokens are already canonical ("500mg"). The comparison
// is still EXACT equality on the canonical form: a wrong guess can
// only miss (ambiguous / unsafe → list), never pick a different
// variant, because the canonical form must equal a token that
// literally appears in the catalogue name.
const STRENGTH_PART_RE = /^(\d+(?:\.\d+)?)(mg|gm|g|ml|l|mcg|iu|%)?$/;

function canonicalStrengthToken(token) {
  if (!token || token.indexOf('/') === -1) return token;
  const parts = token.split('/');
  const parsed = parts.map((p) => {
    const m = STRENGTH_PART_RE.exec(p);
    return m ? { num: m[1], unit: m[2] || null } : null;
  });
  if (parsed.some((p) => !p)) return token;
  // Right-to-left: a bare part takes the next unit to its right
  // ("2/500mg" -> "2mg/500mg").
  let unit = null;
  for (let i = parsed.length - 1; i >= 0; i -= 1) {
    if (parsed[i].unit) unit = parsed[i].unit;
    else if (unit) parsed[i].unit = unit;
  }
  // Left-to-right: a bare part with no unit to its right takes the
  // nearest unit to its left ("2mg/500" -> "2mg/500mg").
  unit = null;
  for (let i = 0; i < parsed.length; i += 1) {
    if (parsed[i].unit) unit = parsed[i].unit;
    else if (unit) parsed[i].unit = unit;
  }
  return parsed.map((p) => p.num + (p.unit || '')).join('/');
}

// The strength tokens in a text (a normalised catalogue name or an
// inquiry): every token matching STRENGTH_RE. Used by the engine to
// match a strength-only reply against the pending selection's
// candidates (Phase B2.2-strength).
function strengthTokensInText(text) {
  const normalized = normalizeInquiry(text);
  if (!normalized) return [];
  return normalized.split(' ').filter((t) => STRENGTH_RE.test(t));
}

// Dosage-form words. Only these words are treated as "form" for narrowing;
// anything else in the message stays a plain name token.
const FORM_WORDS = new Set([
  'tab', 'tabs', 'tablet', 'tablets',
  'cap', 'caps', 'capsule', 'capsules',
  'syp', 'syrup',
  'inj', 'injection', 'injections',
  'cream', 'ointment', 'gel', 'drops', 'drop',
  'suspension', 'susp', 'liquid', 'lotion', 'spray',
  'solution', 'soln', 'suppository', 'neb', 'nebulizer',
  'powder', 'sachet', 'vial', 'ampoule', 'amp', 'patch', 'inhaler',
]);

// Morphological equivalences for form narrowing (closed list, not synonyms):
// "tab" and "tablet" are the same dosage form spelled two ways in the
// catalogue, likewise cap/capsule, syp/syrup, inj/injection, drop/drops,
// susp/suspension, soln/solution. Every other form word matches literally.
const FORM_CLASS = {
  tab: 'tablet', tabs: 'tablet', tablet: 'tablet', tablets: 'tablet',
  cap: 'capsule', caps: 'capsule', capsule: 'capsule', capsules: 'capsule',
  syp: 'syrup', syrup: 'syrup',
  inj: 'injection', injection: 'injection', injections: 'injection',
  drop: 'drop', drops: 'drop',
  susp: 'suspension', suspension: 'suspension',
  soln: 'solution', solution: 'solution',
};

// Leading/trailing filler, English + Roman Urdu. Stripped ONLY at the
// edges of the message, never from the middle (a filler word inside a
// product name would be left alone). Roman Urdu words are here for the
// same reason the English ones are: "Mujhe Brufen 400mg chahiye" and
// "Aap ke paas Calpol hai?" cannot reach the first-token fetch with a
// pronoun in front, and "Panadol hai?" / "Kya Panadol hai?" cannot match
// with a question word at the edge. None of these can ever be a product
// token (no catalogue name contains a standalone 'mujhe', 'aap', 'ke',
// 'paas', 'kya', 'ye', 'hai' or 'hain'), so edge-stripping them cannot
// hide a product. Words like "ka", "kya", "hai" that sit in the MIDDLE
// are still NOT stripped — they are handled instead by the progressive
// trailing-token drop in matchProduct, which needs no knowledge of any
// language. B2.2-RU side effect (tested): 'mujhe' in FILLER also fixes
// the B2.1 known limitation — "mujhe 2 tablets chahiye" now yields
// quantity 2, because the strength-vs-quantity guard judges "precedes"
// after ignoring leading FILLER words.
const FILLER = new Set([
  'do', 'does', 'did', 'you', 'have', 'has', 'had', 'got',
  'is', 'are', 'was', 'were', 'there', 'any', 'please', 'kindly',
  'can', 'could', 'i', 'want', 'need', 'needs', 'get', 'buy',
  'sell', 'stock', 'keep', 'give', 'me', 'the', 'a', 'an',
  'of', 'for', 'in', 'on', 'price', 'rate', 'cost', 'costs',
  'how', 'much', 'what', 's', 'available', 'avail',
  // B2.2-variant: 'actually' only (ChatGPT Research Plan (3) decision).
  // "Actually Novidat syrup" is a change-of-mind inquiry, not a new
  // product word — stripping it at the edge lets the matcher supersede
  // a pending selection and list the Novidat variants. Do NOT add
  // 'sorry', 'ok', 'okay' or other discourse words without separate
  // testing and justification.
  'actually',
  // B2.2-RU: Roman Urdu edge words (see the FILLER comment above).
  // Pronouns / particles that can only sit at the edge of an inquiry:
  // 'mujhe' (to me), 'aap' (you), 'ke' (of), 'paas' (with / have),
  // 'kya' (what / question marker), 'ye' (this), 'hai'/'hain' (is/are).
  'mujhe', 'aap', 'ke', 'paas', 'kya', 'ye', 'hai', 'hain',
]);

// Unit words for the quantity phrase: a number IMMEDIATELY preceding one of
// these words is the requested quantity. "mg"/"ml" are not in this list, so
// "500mg" can never be read as a quantity. 'packet'/'packets' are pack
// words (B2.1): "2 packet chahiye" is a request for 2 packs.
//
// B2.1 exception (see parseInquiry): a bare "<number> tablet(s)/
// capsule(s)" phrase is NOT always a quantity. Tablet/capsule words are
// dosage forms that also sit in product names, so "BRUFEN 400 TABLET"
// is a strength-less product mention (400 = the strength), not a request
// for 400 tablets. Pack/box/strip/unit/pc/piece phrases are always
// quantities — those words never carry a strength.
const UNIT_WORDS = [
  'packets', 'packet', 'packs', 'pack', 'boxes', 'box',
  'strips', 'strip',
  'units', 'unit', 'pcs', 'pc', 'pieces', 'piece',
  'tablets', 'tablet', 'capsules', 'capsule',
];
const UNIT_RE = new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNIT_WORDS.join('|')})\\b`);
// Dosage-form unit words (see the B2.1 note above): only these are subject
// to the strength-vs-quantity guard in parseInquiry.
const FORM_UNIT_WORDS = new Set(['tablet', 'tablets', 'capsule', 'capsules']);

// Barcode-shaped tokens: the shop's own codes (PD00003116, PRD-03116) and
// EAN-style all-digit codes (8-14 digits). Minimum lengths keep ordinary
// words and strengths out: "500mg" starts with a digit, "abc" is too short.
const BARCODE_RE = /^(?:prd-\d{3,}|\d{8,14}|[a-z]{1,4}\d{5,})$/;

// Extraction rules (deterministic regex only):
//  - barcode: the FIRST barcode-shaped token, if any (removed from the
//    product text — it is an identifier, not part of the name).
//  - quantity/unit: the FIRST "<number> <unit word>" phrase that is a real
//    purchase quantity ("2 packs", "5 strips", "10 tablets"). The number
//    is the requested quantity and the phrase is removed from the product
//    text. A strip has no known size in the catalogue (no strip_size
//    column), so it is reported as unit 'unit' with the raw word
//    preserved in `unitWord` — the engine must NOT treat "5 strips" as 5
//    single units or 5 packs; see the NOTE in
//    whatsapp-automation/NOTES-matching-pricing.md.
//    B2.1 strength-vs-quantity guard: a bare "<number> tablet(s)/
//    capsule(s)" phrase is a quantity ONLY when no product-name token
//    precedes the number, or when a strength token is already present
//    in the message. "BRUFEN 400 TABLET" → no quantity (400 is the
//    strength, productText keeps "brufen 400 tablet"); "2 tablets
//    chahiye" → quantity 2; "BRUFEN 400MG 2 TABLETS" → quantity 2
//    (400mg is already the strength, so 2 cannot be one). If no phrase
//    qualifies, quantity stays null and the tokens are left untouched —
//    the matcher then clarifies instead of answering about a guessed
//    quantity.
//  - strengthTokens / formTokens: every token in the message matching
//    STRENGTH_RE / FORM_WORDS (kept in the product text — "panadol tablet
//    500mg" only matches as a prefix with them in place).
//  - strengthTokens / formTokens: every token in the message matching
//    STRENGTH_RE / FORM_WORDS (kept in the product text — "panadol tablet
//    500mg" only matches as a prefix with them in place).
//  - productText: what is left after removing the barcode token and the
//    quantity phrase, with leading/trailing English filler stripped.
function parseInquiry(text) {
  const normalized = normalizeInquiry(text);
  let tokens = normalized ? normalized.split(' ') : [];

  let barcode = null;
  const barcodeIdx = tokens.findIndex((t) => BARCODE_RE.test(t));
  if (barcodeIdx !== -1) {
    barcode = tokens[barcodeIdx];
    tokens = tokens.filter((_, i) => i !== barcodeIdx);
  }

  // Strength / form tokens are read BEFORE the quantity phrase is removed:
  // "10 tablets" is both a quantity phrase and a form word, and the form
  // must survive for narrowing.
  const strengthTokens = [...new Set(tokens.filter((t) => STRENGTH_RE.test(t)))];
  const formTokens = [...new Set(tokens.filter((t) => FORM_WORDS.has(t)))];

  // Scan every "<number> <unit word>" phrase in order and take the first
  // one that is a real purchase quantity (B2.1 guard — see the
  // extraction-rules comment above).
  let quantity = null;
  let unit = null;
  let unitWord = null;
  const joined = tokens.join(' ');
  const qtyRe = new RegExp(UNIT_RE.source, 'g');
  let qm = null;
  let m;
  while ((m = qtyRe.exec(joined)) !== null) {
    const word = m[2];
    if (FORM_UNIT_WORDS.has(word)) {
      const before = joined.slice(0, m.index).trim().split(' ').filter(Boolean);
      const hasProductTokenBefore = before.some((t) => !FILLER.has(t));
      if (hasProductTokenBefore && strengthTokens.length === 0) continue;
    }
    qm = m;
    break;
  }
  if (qm) {
    quantity = Number(qm[1]);
    unitWord = qm[2];
    if (unitWord === 'pack' || unitWord === 'packs' || unitWord === 'packet' || unitWord === 'packets' || unitWord === 'box' || unitWord === 'boxes') {
      unit = 'pack';
    } else {
      // unit(s), pc(s), piece(s), tablet(s), capsule(s) — and strip(s), which
      // is a lossy approximation: see the extraction-rules comment above.
      unit = 'unit';
    }
    tokens = normalizeInquiry(joined.slice(0, qm.index) + ' ' + joined.slice(qm.index + qm[0].length)).split(' ').filter(Boolean);
  }

  // Edge filler only (see FILLER comment). If the whole message was filler,
  // productText is '' and the matcher returns unmatched.
  while (tokens.length && FILLER.has(tokens[0])) tokens.shift();
  while (tokens.length && FILLER.has(tokens[tokens.length - 1])) tokens.pop();

  return {
    normalized,
    barcode,
    quantity,
    unit,
    unitWord,
    strengthTokens,
    formTokens,
    productText: tokens.join(' '),
  };
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

function toCandidate(row, availableUnits) {
  const c = {
    id: Number(row.id),
    name: row.name,
    formulation: row.formulation ?? null,
    pack_size: row.pack_size !== null && row.pack_size !== undefined ? Number(row.pack_size) : null,
    unit_sale_price: row.unit_sale_price !== null && row.unit_sale_price !== undefined
      ? Number(row.unit_sale_price) : null,
    pack_sale_price: row.pack_sale_price !== null && row.pack_sale_price !== undefined
      ? Number(row.pack_sale_price) : null,
    // Carried for the pricing adapter's unbatched segment (see
    // PRODUCT_COLS). Null when the row has none — never defaulted, so a
    // caller can tell "unknown" from "zero stock".
    quantity: row.quantity !== null && row.quantity !== undefined
      ? Number(row.quantity) : null,
  };
  // Candidates carry real DB names for the engine's clarification replies.
  // Internal IDs are never put into a customer-facing string by this module;
  // `id` here is the engine's key, not display text.
  if (availableUnits !== undefined) c.available_units = availableUnits;
  return c;
}

function escapeLike(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

async function firstTokenQuery(conn, firstToken) {
  const [rows] = await conn.query(
    `SELECT ${PRODUCT_COLS} FROM products p WHERE p.name LIKE ? ESCAPE '\\' ORDER BY p.name LIMIT ${FIRST_TOKEN_LIMIT}`,
    [`${escapeLike(firstToken)}%`]
  );
  return rows;
}

// One narrowing token matches a candidate when some token of the candidate's
// normalised name is in the same form class (tab ~ tablet), or is exactly
// equal (strength tokens: "500mg" must not match "5000mg"). Strength
// tokens compare on the CANONICAL form (Phase B2.2-strength): the
// customer's shorthand "2/500mg" must match the catalogue's
// "2mg/500mg". A strength token only ever matches a token that is
// itself a strength in the name — "500mg" does not match "1mg/500mg",
// so a strength shared by several variants never narrows to one.
function tokenMatchesName(token, nameTokens) {
  const cls = FORM_CLASS[token];
  if (cls) return nameTokens.some((n) => FORM_CLASS[n] === cls || n === token);
  if (STRENGTH_RE.test(token)) {
    const want = canonicalStrengthToken(token);
    return nameTokens.some((n) => STRENGTH_RE.test(n) && canonicalStrengthToken(n) === want);
  }
  return nameTokens.includes(token);
}

function narrowByTokens(rows, parsed) {
  const narrowing = [...new Set([...parsed.strengthTokens, ...parsed.formTokens])];
  if (!narrowing.length) return rows;
  return rows.filter((r) => {
    const nameTokens = normalizeInquiry(r.name).split(' ').filter(Boolean);
    return narrowing.every((t) => tokenMatchesName(t, nameTokens));
  });
}

// Progressive trailing-token drop: "brufen 400 ka rate kya hai" tries
// "brufen 400 ka rate kya hai", "... kya", "... rate", "... ka", then
// "brufen 400". A trailing token that is a strength or form token is NEVER
// dropped — it is part of the product name ("panadol tablet 500mg" must not
// degrade to "panadol tablet").
function prefixAttempts(parsed) {
  const tokens = parsed.productText ? parsed.productText.split(' ') : [];
  const attempts = [];
  let cur = [...tokens];
  while (cur.length) {
    attempts.push(cur.join(' '));
    const last = cur[cur.length - 1];
    if (STRENGTH_RE.test(last) || FORM_WORDS.has(last)) break;
    cur = cur.slice(0, -1);
  }
  return attempts;
}

function unmatched(method) {
  return { decision: 'unmatched', method, candidates: [], selectedId: null, matchedQuery: null };
}

// matchProduct(conn, parsed) — `parsed` is a parseInquiry() result (a raw
// string is parsed first for convenience). `conn` is any object with a
// mysql2-style .query() (a pool, or a connection from pool.getConnection(),
// exactly as bookerOrders' callers obtain one — see routes/booker.js).
async function matchProduct(conn, parsed) {
  if (!conn || typeof conn.query !== 'function') {
    throw new TypeError('matchProduct requires a conn with a .query() method');
  }
  if (typeof parsed === 'string') parsed = parseInquiry(parsed);
  if (!parsed || typeof parsed !== 'object') {
    throw new TypeError('matchProduct requires a parseInquiry() result or a string');
  }

  // (1) Exact barcode / product code. A barcode that matches nothing falls
  // through to name matching when name text remains ("PD99999999 panadol"
  // still finds Panadol by name); with no name text it is unmatched.
  if (parsed.barcode) {
    // LOWER() on both sides: the parsed token is lower-cased, the stored
    // codes are UPPER-CASE, and SQLite `=` is case-sensitive while MySQL
    // `=` is not — without LOWER() this lookup would fail on SQLite.
    const [rows] = await conn.query(
      `SELECT ${PRODUCT_COLS} FROM products p WHERE LOWER(p.barcode) = ? OR LOWER(p.product_code) = ?`,
      [parsed.barcode, parsed.barcode]
    );
    if (rows.length === 1) {
      return {
        decision: 'exact_barcode', method: 'barcode',
        candidates: [toCandidate(rows[0])], selectedId: Number(rows[0].id),
        matchedQuery: parsed.productText || parsed.barcode,
      };
    }
    if (rows.length > 1) {
      return {
        decision: 'ambiguous', method: 'barcode',
        candidates: rows.map((r) => toCandidate(r)), selectedId: null,
        matchedQuery: parsed.productText || parsed.barcode,
      };
    }
    if (!parsed.productText) return unmatched('barcode');
  }

  if (!parsed.productText) return unmatched(null);

  // One first-token fetch serves the exact-name and prefix steps: every
  // candidate name starts with the first token, and all further checks
  // (exact equality, prefix) run on normalised names in JS, where the
  // irregular DB spacing is already collapsed (see FIRST_TOKEN_LIMIT).
  const firstToken = parsed.productText.split(' ')[0];
  const tokenRows = await firstTokenQuery(conn, firstToken);

  // (2) Exact name (normalised both sides — see the module header).
  const exact = tokenRows.filter((r) => normalizeInquiry(r.name) === parsed.productText);
  if (exact.length === 1) {
    return {
      decision: 'exact_name', method: 'exact_name',
      candidates: [toCandidate(exact[0])], selectedId: Number(exact[0].id),
      matchedQuery: parsed.productText,
    };
  }
  if (exact.length > 1) {
    return {
      decision: 'ambiguous', method: 'exact_name',
      candidates: exact.map((r) => toCandidate(r)), selectedId: null,
      matchedQuery: parsed.productText,
    };
  }

  // (3) Name prefix: progressive trailing-token drop, evaluated as a JS
  // startsWith on normalised names. If no attempt matches, fall back to
  // the whole first-token set and let strength/form narrowing decide —
  // this is what resolves non-adjacent strengths ("panadol 500mg":
  // "tablet" sits between brand and strength in the stored name, so no
  // prefix of the full text can match; the brand prefix + strength
  // narrowing finds it).
  let rows = [];
  let method = 'prefix';
  let matchedQuery = null;
  const attempts = prefixAttempts(parsed);
  for (const attempt of attempts) {
    rows = tokenRows.filter((r) => normalizeInquiry(r.name).startsWith(attempt));
    if (rows.length) {
      matchedQuery = attempt;
      break;
    }
  }
  if (!rows.length) {
    rows = tokenRows;
    method = 'prefix_first_token';
    // No prefix attempt matched: report the MOST SPECIFIC query tried
    // (the last attempt — trailing filler is already dropped by
    // construction, and a trailing strength/form token is part of the
    // product description, e.g. 'brufen 300mg tablet'). That is more
    // accurate than the bare first token for the clarification reply.
    if (rows.length) matchedQuery = attempts.length ? attempts[attempts.length - 1] : firstToken;
  }
  if (!rows.length) return unmatched(method);

  const survivors = narrowByTokens(rows, parsed);
  if (!survivors.length) {
    // Look-alikes exist but none matches the requested strength/form.
    // Returning them (unpicked) lets the engine clarify; picking one would
    // be a guess — e.g. Brufen 300mg when only 200mg/400mg exist.
    return {
      decision: 'unsafe_match', method,
      candidates: rows.map((r) => toCandidate(r)), selectedId: null,
      matchedQuery,
    };
  }

  // Stock and effective retail price are fetched for the survivors only
  // (one stock query + one batch query, via the sibling adapters — no
  // wholesale price is ever consulted). They ANNOTATE the candidates with
  // available_units for the engine's clarification reply; they NEVER
  // select a variant. In particular there is NO unique-viable pick: when
  // several survivors remain, exactly one in-stock + priced survivor is
  // still ambiguous — the customer has not clearly identified that
  // variant, so the engine must ask, never answer about it (R6).
  const stock = await getSellableStock(conn, survivors.map((r) => Number(r.id)));
  const prices = await getRetailPrices(conn, survivors);
  const withAvailability = survivors.map((r) => {
    const s = stock.get(Number(r.id));
    const p = prices.get(Number(r.id));
    return {
      row: r,
      availableUnits: s ? s.available_units : 0,
      priced: Boolean(p && (p.unit_price !== null || p.pack_price !== null)),
    };
  });

  const pick = (v) => ({
    decision: 'unique_prefix', method,
    candidates: [toCandidate(v.row, v.availableUnits)],
    selectedId: Number(v.row.id),
    matchedQuery,
  });

  // A single survivor is selected even when out of stock / unpriced — the
  // engine still needs to answer "out of stock" / "price on request" for
  // exactly that product, and exactly one survivor means the customer's
  // prefix identified ONE product. With several survivors the result is
  // ambiguous, however many of them are in stock or priced: no
  // availability/price filter may pick a variant the customer did not
  // clearly name.
  if (withAvailability.length === 1) return pick(withAvailability[0]);
  return {
    decision: 'ambiguous', method,
    candidates: withAvailability.map((v) => toCandidate(v.row, v.availableUnits)),
    selectedId: null,
    matchedQuery,
  };
}

module.exports = {
  normalizeInquiry,
  parseInquiry,
  matchProduct,
  canonicalStrengthToken,
  strengthTokensInText,
  FIRST_TOKEN_LIMIT,
};
