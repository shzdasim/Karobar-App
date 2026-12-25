'use strict';
// Conversational product inquiry engine for the WhatsApp AI bot.
//
// Deterministic facts only: this module searches Karobar products,
// reads sellable stock (expired batches excluded by whatsappStock)
// and retail price, and builds fact-locked replies. It never exposes
// stock quantity, never invents a product/price/alternative, and
// never treats a similar catalogue item as a medical substitute.
// Ambiguity (brand variants, strengths, forms, pack sizes, fuzzy
// spelling) becomes a numbered clarification for the customer, not
// a guess. Controlled/narcotic products are flagged for human
// handoff before any availability/price is quoted.
const productMatch = require('./whatsappProductMatch');
const { getSellableStock } = require('./whatsappStock');
const { getRetailPrice } = require('./whatsappRetailPricing');

const FILLER = new Set([
  'do', 'you', 'have', 'got', 'is', 'are', 'the', 'a', 'an', 'please',
  'tell', 'me', 'what', 'price', 'rate', 'cost', 'available',
  'availability', 'in', 'stock', 'kya', 'hai', 'hain', 'mil', 'jayega',
  'jayegi', 'jayenge', 'sakta', 'sakti', 'bata', 'batain', 'batao',
  'dein', 'den', 'chahiye', 'mujhe', 'mera', 'meri', 'aap', 'ke', 'ka',
  'ki', 'ko', 'par', 'per', 'wala', 'wali', 'order', 'karna', 'kar',
  'karo', 'karke', 'buy', 'purchase', 'reserve', 'book', 'bhej',
  'deliver', 'delivery', 'want', 'need', 'get', 'can', 'i', 'we',
  'shop', 'pharmacy', 'medicine', 'dawai', 'discount', 'offer',
  'app', 'par', 'kitne', 'kitna', 'kitni', 'rate', 'qimat', 'qeemat',
  'dastyab', 'dastiyab', 'available', 'hai', 'kya',
]);
const FORM_WORDS = new Set([
  'tab', 'tabs', 'tablet', 'tablets', 'cap', 'caps', 'capsule',
  'capsules', 'syrup', 'syp', 'suspension', 'drops', 'drop', 'cream',
  'ointment', 'gel', 'injection', 'inj', 'vial', 'ampoule', 'sachet',
  'powder', 'spray', 'inhaler', 'solution', 'lotion', 'soap', 'shampoo',
]);
const FORM_CLASS = {
  tab: 'tablet', tabs: 'tablet', tablet: 'tablet', tablets: 'tablet',
  cap: 'capsule', caps: 'capsule', capsule: 'capsule', capsules: 'capsule',
  syrup: 'syrup', syp: 'syrup', suspension: 'suspension',
  drops: 'drops', drop: 'drops', cream: 'cream', ointment: 'ointment',
  gel: 'gel', injection: 'injection', inj: 'injection',
};

function normalize(text) {
  return productMatch.normalizeInquiry(String(text || '')
    .replace(/[؟،۔]/g, ' '));
}
function tokensOf(text) {
  return normalize(text).split(' ').filter(Boolean);
}
function escapeLike(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

// Remove inquiry language around a product name, in English, Roman
// Urdu and Urdu script. Product names in Karobar are Latin-script,
// so Urdu-script inquiry words are stripped before matching.
function cleanSegment(text) {
  let t = ` ${String(text || '').trim()} `;
  const urduPhrases = [
    /کیا\s+/g, /دستیاب\s+ہے\s*؟?/g, /دستیاب\s+ہیں\s*؟?/g,
    /قیمت\s+کیا\s+ہے\s*؟?/g, /قیمت\s+بتائیں/g, /مل\s+جائے\s+گی\s*؟?/g,
    /مل\s+جائے\s+گا\s*؟?/g, /مجھے\s+/g, /چاہیے/g, /آرڈر\s+کرنا\s+ہے/g,
    /بھیج\s+دیں/g, /بتا\s+دیں/g, /براہ\s+کرم/g,
  ];
  for (const re of urduPhrases) t = t.replace(re, ' ');
  t = t.replace(/\b(do you have|have you got|is there|can i get|i want to (buy|order|reserve)|i want|i need|please tell me|what is the (price|rate|cost) of|price of|rate of|available hai|mil jayega|mil jayegi|rate kya hai|price kya hai|kitne ka hai|kitne ki hai|bata dein|batain|order karna hai|order kar dein|book kar dein|reserve kar dein|bhej dein|deliver kar dein|mujhe|chahiye)\b/gi, ' ');
  t = t.replace(/\s+/g, ' ').trim().replace(/^[?.,\s]+|[?.,\s]+$/g, '');
  // Strip trailing/leading inquiry filler tokens ("Brufen 400 price",
  // "available hai Panadol") while keeping strength/form/pack tokens.
  let toks = t.split(' ').filter((x) => x && !/^[?.!,]+$/.test(x));
  while (toks.length && FILLER.has(toks[toks.length - 1].toLowerCase()
    .replace(/[^a-z]/g, ''))) toks.pop();
  while (toks.length && FILLER.has(toks[0].toLowerCase()
    .replace(/[^a-z]/g, ''))) toks.shift();
  return toks.join(' ');
}

function splitProductSegments(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  // Split lists first, then clean each segment. "and/aur" only split
  // when both sides carry a meaningful product token.
  let parts = raw.split(/\n|;|،|,/).map((s) => s.trim()).filter(Boolean);
  const expanded = [];
  for (const part of parts) {
    const sub = part.split(/\s+(?:and|aur|&)\s+/i).map((s) => s.trim()).filter(Boolean);
    if (sub.length > 1 && sub.every((s) => meaningfulTokens(cleanSegment(s)).length)) {
      expanded.push(...sub);
    } else expanded.push(part);
  }
  parts = expanded;
  const cleaned = parts.map(cleanSegment).filter((s) => meaningfulTokens(s).length);
  return cleaned.length ? cleaned : (cleanSegment(raw) ? [cleanSegment(raw)] : []);
}

function meaningfulTokens(text) {
  return tokensOf(text).filter((t) => !FILLER.has(t));
}
function strengthTokens(text) {
  return productMatch.strengthTokensInText
    ? productMatch.strengthTokensInText(normalize(text))
    : tokensOf(text).filter((t) => /^\d+(?:\.\d+)?(?:mg|ml|gm|g|mcg|iu|%)$/i.test(t));
}
function bareNumbers(text) {
  return tokensOf(text).filter((t) => /^\d+(?:\.\d+)?$/.test(t));
}
function formClasses(text) {
  return [...new Set(tokensOf(text).map((t) => FORM_CLASS[t]).filter(Boolean))];
}
function requestedPackSize(text) {
  const t = normalize(text);
  const m = t.match(/\bpack\s+of\s+(\d+)\b/)
    || t.match(/\b(\d+)\s*(?:wala|wali|tablet|tablets|tab|tabs|capsule|capsules|cap|caps)\s+pack\b/)
    || t.match(/\bpack\s+(\d+)\b/);
  return m ? Number(m[1]) : null;
}

function editDistance(a, b) {
  // Optimal string alignment: a swapped pair ("teflast" for
  // "telfast", the commonest customer typo) costs 1, not 2.
  const m = a.length; const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const d = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1,
        d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[m][n];
}
function tokenSimilarity(a, b) {
  if (a === b) return 1;
  if (a.length >= 3 && b.length >= 3
    && (a.startsWith(b) || b.startsWith(a))) return 0.9;
  const d = editDistance(a, b);
  return Math.max(0, 1 - d / Math.max(a.length, b.length));
}

function candidateDisplay(row) {
  const name = String(row.name || '').trim();
  const pack = Number(row.pack_size) || 0;
  if (pack > 1 && !new RegExp(`\\b${pack}\\b`).test(name)) {
    return `${name} (pack of ${pack})`;
  }
  return name;
}

function isControlled(row) {
  const sched = String(row?.drug_schedule || '').toLowerCase();
  return String(row?.narcotic || '').toLowerCase() === 'yes'
    || ['narcotic', 'controlled', 'schedule_h', 'h'].includes(sched);
}

async function fetchProduct(pool, id) {
  const [[row]] = await pool.query(
    `SELECT id, name, product_code, barcode, formulation, description,
            pack_size, quantity, unit_sale_price, pack_sale_price,
            narcotic, drug_schedule, category_id, brand_id, image
     FROM products WHERE id = ? LIMIT 1`, [Number(id)]);
  return row || null;
}

function narrowCandidates(rows, segment) {
  let out = [...rows];
  const pack = requestedPackSize(segment);
  if (pack) {
    const f = out.filter((r) => Number(r.pack_size) === pack);
    if (f.length) out = f;
  }
  const strengths = strengthTokens(segment)
    .map((s) => productMatch.canonicalStrengthToken(s));
  if (strengths.length) {
    const f = out.filter((r) => {
      const nameStrengths = strengthTokens(r.name)
        .map((s) => productMatch.canonicalStrengthToken(s));
      return strengths.every((s) => nameStrengths.includes(s));
    });
    if (f.length) out = f;
  } else {
    // Bare strength number: "Panadol 500" narrows to names whose
    // strength token starts with 500 (500mg), never a pack/price.
    const nums = bareNumbers(segment)
      .filter((n) => Number(n) >= 10);
    if (nums.length) {
      const f = out.filter((r) => {
        const nameStrengths = strengthTokens(r.name);
        return nums.some((n) => nameStrengths
          .some((s) => s.startsWith(`${n}mg`) || s.startsWith(`${n}ml`)
            || s.startsWith(`${n}gm`) || s === n));
      });
      if (f.length) out = f;
    }
  }
  const forms = formClasses(segment);
  if (forms.length) {
    const f = out.filter((r) => {
      const nameForms = formClasses(`${r.name} ${r.formulation || ''}`);
      return forms.every((fc) => nameForms.includes(fc));
    });
    if (f.length) out = f;
  }
  return out;
}

async function fuzzyCandidates(pool, segment) {
  const queryTokens = meaningfulTokens(segment)
    .filter((t) => !FORM_WORDS.has(t)
      && !strengthTokens(segment).includes(t));
  if (!queryTokens.length) return [];
  const byId = new Map();
  {
    // Retrieval must survive a typo inside the first letters:
    // "teflast" shares no 3-letter prefix with "telfast". Fetch by
    // brand first-two-letters at name start, by exact strength
    // token anywhere in the name, and by other query tokens; the
    // similarity scoring below decides, retrieval only gathers.
    const brand = queryTokens.find((t) => /^[a-z]{3,}/.test(t));
    // Separate bounded queries per signal: one OR query ordered by
    // name hits its LIMIT alphabetically before the right product
    // ("eye"/"20mg" match thousands). Brand-start is the strongest
    // signal; strength/other tokens are anchored to the brand's
    // first letter.
    const groups = [];
    if (brand) {
      groups.push([['LOWER(p.name) LIKE ?'], [`${escapeLike(brand.slice(0, 2))}%`]]);
      groups.push([['LOWER(p.name) LIKE ?'], [`%${escapeLike(brand.slice(0, 3))}%`]]);
    }
    for (const st of strengthTokens(segment).slice(0, 2)) {
      const conds = ['LOWER(p.name) LIKE ?'];
      const params = [`%${escapeLike(st)}%`];
      if (brand) { conds.push('LOWER(p.name) LIKE ?'); params.push(`${brand[0]}%`); }
      groups.push([conds, params]);
    }
    for (const t of queryTokens.slice(1, 4)) {
      if (/^[a-z]{3,}/.test(t)) {
        const conds = ['LOWER(p.name) LIKE ?'];
        const params = [`%${escapeLike(t)}%`];
        if (brand) { conds.push('LOWER(p.name) LIKE ?'); params.push(`${brand[0]}%`); }
        groups.push([conds, params]);
      }
    }
    for (const [conds, params] of groups) {
      try {
        const [rows] = await pool.query(
          `SELECT p.id, p.name, p.product_code, p.barcode, p.formulation,
                  p.description, p.pack_size, p.quantity, p.unit_sale_price,
                  p.pack_sale_price, p.narcotic, p.drug_schedule,
                  p.category_id, p.brand_id, p.image
           FROM products p WHERE ${conds.join(' AND ')}
           ORDER BY p.name LIMIT 400`, params);
        for (const r of rows || []) byId.set(Number(r.id), r);
      } catch (_) {}
    }
  }
  // Supplier/customer alias evidence (OCR aliases): an exact alias
  // for the whole segment is strong evidence, still subject to
  // strength/form narrowing below.
  const aliasExact = new Set();
  try {
    const [rows] = await pool.query(
      `SELECT a.normalized, p.id, p.name, p.product_code, p.barcode,
              p.formulation, p.description, p.pack_size, p.quantity,
              p.unit_sale_price, p.pack_sale_price, p.narcotic,
              p.drug_schedule, p.category_id, p.brand_id, p.image
       FROM ocr_product_aliases a JOIN products p ON p.id = a.product_id
       WHERE a.normalized LIKE ? LIMIT 50`,
      [`%${escapeLike(queryTokens[0])}%`]);
    const segNorm = normalize(segment);
    for (const r of rows || []) {
      byId.set(Number(r.id), r);
      if (normalize(r.normalized) === segNorm) aliasExact.add(Number(r.id));
    }
  } catch (_) { /* alias table absent on some DBs */ }

  const strengths = strengthTokens(segment)
    .map((s) => productMatch.canonicalStrengthToken(s));
  const forms = formClasses(segment);
  const scored = [];
  for (const row of byId.values()) {
    const nameTokens = tokensOf(row.name);
    if (!nameTokens.length) continue;
    const nameStrengths = strengthTokens(row.name)
      .map((s) => productMatch.canonicalStrengthToken(s));
    if (strengths.length
      && !strengths.every((s) => nameStrengths.includes(s))) continue;
    if (forms.length) {
      const nameForms = formClasses(`${row.name} ${row.formulation || ''}`);
      if (!forms.every((fc) => nameForms.includes(fc))) continue;
    }
    const pack = requestedPackSize(segment);
    if (pack && Number(row.pack_size) !== pack) continue;
    let weighted = 0; let weights = 0; let brandSim = 0;
    queryTokens.forEach((qt, i) => {
      const best = Math.max(...nameTokens.map((nt) => tokenSimilarity(qt, nt)), 0);
      const w = i === 0 ? 3 : 1;
      weighted += best * w; weights += w;
      if (i === 0) brandSim = best;
    });
    let score = weights ? weighted / weights : 0;
    if (aliasExact.has(Number(row.id))) score = Math.max(score, 0.98);
    if (brandSim < 0.62 && !aliasExact.has(Number(row.id))) continue;
    scored.push({ row, score, brandSim });
  }
  scored.sort((a, b) => b.score - a.score
    || String(a.row.name).localeCompare(String(b.row.name)));
  return scored;
}

async function matchSegment(pool, segment) {
  const parsed = productMatch.parseInquiry(segment);
  let match = null;
  try { match = await productMatch.matchProduct(pool, parsed); } catch (_) {}
  const candidates = match?.candidates || [];
  if (match?.selectedId) {
    const row = await fetchProduct(pool, match.selectedId);
    if (row) {
      // A selected row that contradicts a requested pack size is
      // not a safe selection.
      const pack = requestedPackSize(segment);
      if (!pack || Number(row.pack_size) === pack) {
        return { status: 'selected', row, parsed, method: match.decision };
      }
    }
  }
  if (candidates.length) {
    const full = [];
    for (const c of candidates.slice(0, 12)) {
      const row = await fetchProduct(pool, c.id);
      if (row) full.push(row);
    }
    const narrowed = narrowCandidates(full, segment);
    if (narrowed.length === 1
      && match.decision !== 'unsafe_match') {
      return { status: 'selected', row: narrowed[0], parsed, method: 'narrowed' };
    }
    if (narrowed.length) {
      const brandToken = meaningfulTokens(segment)
        .find((t) => /^[a-z]{3,}/.test(t));
      const bestBrandSim = brandToken
        ? Math.max(...narrowed.map((r) => Math.max(
          ...tokensOf(r.name).map((nt) => tokenSimilarity(brandToken, nt)), 0)))
        : 1;
      if (bestBrandSim >= 0.75) {
        return {
          status: match.decision === 'unsafe_match' ? 'unsafe' : 'ambiguous',
          candidates: narrowed.slice(0, 4), parsed, method: match.decision,
        };
      }
      // Primary candidates do not really resemble the typed brand
      // (misspelling): fall through to fuzzy, keeping these as
      // extra clarification choices behind the fuzzy ones.
      const fuzzy = await fuzzyCandidates(pool, segment);
      const seen = new Set();
      const merged = [];
      for (const r of [...fuzzy.filter((f) => f.score >= 0.62).map((f) => f.row),
        ...narrowed]) {
        if (seen.has(Number(r.id))) continue;
        seen.add(Number(r.id)); merged.push(r);
      }
      if (merged.length) {
        return {
          status: 'ambiguous', candidates: merged.slice(0, 4),
          parsed, method: 'fuzzy_clarify',
        };
      }
    }
  }
  const fuzzy = await fuzzyCandidates(pool, segment);
  if (fuzzy.length) {
    const top = fuzzy[0];
    const second = fuzzy[1];
    if (top.score >= 0.84 && (!second || top.score - second.score >= 0.1)) {
      return { status: 'selected', row: top.row, parsed, method: 'fuzzy', score: top.score };
    }
    const close = fuzzy.filter((f) => f.score >= 0.62).slice(0, 4);
    if (close.length) {
      return {
        status: 'ambiguous', candidates: close.map((f) => f.row),
        parsed, method: 'fuzzy_clarify', score: top.score,
      };
    }
  }
  return { status: 'unmatched', candidates: [], parsed, method: match?.decision || 'unmatched' };
}

async function alternativesFor(pool, row, settings, moneyFn) {
  // Catalogue alternatives only: same category, same strength and
  // form where the name carries them, available, priced, not
  // controlled. Wording never claims medical equivalence.
  try {
    const [rows] = await pool.query(
      `SELECT id, name, product_code, barcode, formulation, description,
              pack_size, quantity, unit_sale_price, pack_sale_price,
              narcotic, drug_schedule, category_id, brand_id, image
       FROM products
       WHERE category_id = ? AND id <> ?
       ORDER BY name LIMIT 200`, [row.category_id, row.id]);
    const strengths = strengthTokens(row.name)
      .map((s) => productMatch.canonicalStrengthToken(s));
    const forms = formClasses(`${row.name} ${row.formulation || ''}`);
    const poolRows = (rows || []).filter((r) => !isControlled(r))
      .filter((r) => {
        if (strengths.length) {
          const ns = strengthTokens(r.name)
            .map((s) => productMatch.canonicalStrengthToken(s));
          if (!strengths.every((s) => ns.includes(s))) return false;
        }
        if (forms.length) {
          const nf = formClasses(`${r.name} ${r.formulation || ''}`);
          if (!forms.every((fc) => nf.includes(fc))) return false;
        }
        return true;
      });
    if (!poolRows.length) return [];
    const stock = await getSellableStock(pool, poolRows.map((r) => r.id));
    const out = [];
    for (const r of poolRows) {
      const st = stock.get(Number(r.id)) || {};
      if (!(Number(st.available_units) > 0)) continue;
      const price = await getRetailPrice(pool, r);
      const unit = price?.unit_price !== null && price?.unit_price !== undefined
        ? Number(price.unit_price) : null;
      if (!(unit > 0)) continue;
      const packSize = Math.max(1, Number(r.pack_size) || 1);
      out.push({
        product_id: Number(r.id),
        product_name: String(r.name || '').trim(),
        availability: 'Available',
        unit_price: unit,
        pack_size: packSize,
        image: r.image || null,
        price_text: packSize > 1
          ? `${moneyFn(settings, unit)} per unit, ${moneyFn(settings, unit * packSize)} per pack of ${packSize}`
          : moneyFn(settings, unit),
      });
      if (out.length >= 2) break;
    }
    return out;
  } catch (_) {
    return [];
  }
}

async function productFact(pool, row, settings, moneyFn, requested = {}) {
  const fact = {
    product_id: Number(row.id),
    product_name: String(row.name || '').trim(),
    pack_size: Math.max(1, Number(row.pack_size) || 1),
    image: row.image || null,
  };
  if (isControlled(row)) {
    fact.controlled = true;
    fact.complete = false;
    return fact;
  }
  const stock = await getSellableStock(pool, [row.id]);
  const st = stock.get(Number(row.id)) || stock.get(row.id) || {};
  const availableUnits = Number(st.available_units ?? 0);
  fact.availability = availableUnits > 0 ? 'Available' : 'Not Available';
  const price = await getRetailPrice(pool, row);
  const unitPrice = price && price.unit_price !== null
    && price.unit_price !== undefined ? Number(price.unit_price) : null;
  if (unitPrice !== null && unitPrice > 0) {
    fact.unit_price = unitPrice;
    fact.price_text = fact.pack_size > 1
      ? `${moneyFn(settings, unitPrice)} per unit, ${moneyFn(settings, unitPrice * fact.pack_size)} per pack of ${fact.pack_size}`
      : moneyFn(settings, unitPrice);
    fact.complete = true;
  } else {
    fact.complete = false;
    fact.error = 'price_missing';
  }
  const qty = Number(requested.quantity) || null;
  const unit = requested.unit === 'pack' ? 'pack' : (qty ? 'unit' : null);
  if (qty && unit) {
    fact.requested_quantity = qty;
    fact.requested_unit = unit;
    const unitsNeeded = unit === 'pack' ? qty * fact.pack_size : qty;
    fact.quantity_can_fulfil = availableUnits >= unitsNeeded;
    if (fact.quantity_can_fulfil && fact.unit_price) {
      fact.requested_total = Math.round(unitsNeeded * fact.unit_price * 100) / 100;
      fact.requested_total_text = moneyFn(settings, fact.requested_total);
    } else {
      fact.quantity_confirmation_needed = true;
      fact.complete = false;
    }
  }
  if (fact.availability === 'Not Available') {
    fact.alternatives = await alternativesFor(pool, row, settings, moneyFn);
  }
  return fact;
}

// Gather facts for a product inquiry (one or many products), or for
// explicit product ids (follow-ups / clarification choice).
async function gatherProductInquiry(pool, {
  text = '', productIds = null, settings, moneyFn, offerText = null,
  requested = null,
} = {}) {
  const facts = { protected_names: [], products: [], queries: [] };
  const segments = productIds?.length
    ? productIds.map((id) => ({ id }))
    : splitProductSegments(text).map((segment) => ({ segment }));
  if (!segments.length) {
    facts.complete = false; facts.error = 'product_query_empty';
    return facts;
  }
  let pending = null;
  for (const item of segments) {
    if (item.id) {
      const row = await fetchProduct(pool, item.id);
      if (!row) {
        facts.products.push({ status: 'unmatched', query: null });
        continue;
      }
      const fact = await productFact(pool, row, settings, moneyFn,
        requested || {});
      fact.status = fact.controlled ? 'controlled' : 'selected';
      facts.products.push(fact);
      continue;
    }
    const segment = item.segment;
    facts.queries.push(segment);
    const parsedQty = productMatch.parseInquiry(segment);
    const req = requested || {
      quantity: parsedQty.quantity, unit: parsedQty.unit,
    };
    const m = await matchSegment(pool, segment);
    if (m.status === 'selected') {
      const fact = await productFact(pool, m.row, settings, moneyFn, req);
      fact.status = fact.controlled ? 'controlled' : 'selected';
      fact.query = segment;
      fact.match_method = m.method;
      if (m.score) fact.match_score = Math.round(m.score * 100) / 100;
      facts.products.push(fact);
    } else if (m.status === 'ambiguous' || m.status === 'unsafe') {
      const cands = [];
      for (const r of m.candidates) {
        const cand = {
          product_id: Number(r.id),
          product_name: String(r.name || '').trim(),
          display_name: candidateDisplay(r),
          pack_size: Math.max(1, Number(r.pack_size) || 1),
          controlled: isControlled(r),
          image: r.image || null,
        };
        // Card facts for the tappable clarification choices. A
        // controlled candidate never gets availability/price.
        if (!cand.controlled) {
          const cf = await productFact(pool, r, settings, moneyFn, {});
          cand.availability = cf.availability || null;
          cand.unit_price = cf.unit_price ?? null;
          cand.price_text = cf.price_text || null;
          cand.alternatives = cf.alternatives || [];
        }
        cands.push(cand);
      }
      facts.products.push({
        status: m.status, query: segment, candidates: cands,
      });
      if (!pending) {
        pending = {
          query: segment,
          candidates: cands,
          requested: req,
          unsafe: m.status === 'unsafe',
        };
      }
    } else {
      facts.products.push({ status: 'unmatched', query: segment });
    }
  }
  const selected = facts.products.filter((p) => p.status === 'selected');
  const controlled = facts.products.filter((p) => p.status === 'controlled');
  facts.controlled = controlled.length > 0;
  facts.narcotic = facts.controlled;
  facts.pending_candidates = pending;
  facts.clarification = Boolean(pending);
  facts.partial = facts.products.some((p) => p.status !== 'selected');
  facts.complete = !facts.partial && selected.length > 0
    && selected.every((p) => p.complete);
  facts.query = facts.queries.join('; ') || null;
  for (const p of facts.products) {
    if (p.product_name) facts.protected_names.push(p.product_name);
    for (const c of p.candidates || []) facts.protected_names.push(c.display_name);
    for (const a of p.alternatives || []) facts.protected_names.push(a.product_name);
  }
  // Backward-compatible top-level fields for single-product drafts/UI.
  if (selected.length === 1 && facts.products.length === 1) {
    const p = selected[0];
    facts.product_id = p.product_id;
    facts.product_name = p.product_name;
    facts.availability = p.availability;
    facts.unit_price = p.unit_price ?? null;
    facts.price_text = p.price_text || null;
    facts.alternatives = p.alternatives || [];
    if (p.requested_quantity) {
      facts.requested_quantity = p.requested_quantity;
      facts.requested_unit = p.requested_unit;
      facts.requested_total_text = p.requested_total_text || null;
      facts.quantity_can_fulfil = p.quantity_can_fulfil;
    }
  }
  if (pending) {
    facts.candidates = pending.candidates.map((c) => c.display_name);
  }
  if (offerText && selected.some((p) => p.availability === 'Available')) {
    facts.offer_text = offerText;
  }
  facts.last_product_ids = selected.map((p) => p.product_id);
  facts.last_alternative_ids = selected
    .flatMap((p) => (p.alternatives || []).map((a) => a.product_id));
  return facts;
}

const L = {
  en: {
    available: (p) => `${p.product_name} is Available. Price: ${p.price_text}.`,
    unavailable: (p) => `${p.product_name} is Not Available right now.${p.price_text ? ` Price: ${p.price_text}.` : ''}`,
    priceMissing: (p) => `${p.product_name} is ${p.availability}. Our team will confirm the exact price.`,
    requested: (p) => `For ${p.requested_quantity} ${p.requested_unit}${p.requested_quantity > 1 ? 's' : ''}, total is ${p.requested_total_text}.`,
    qtyConfirm: (p) => `Our team will confirm if ${p.requested_quantity} ${p.requested_unit}${p.requested_quantity > 1 ? 's' : ''} can be provided.`,
    alternative: (a) => `A similar catalogue option is Available: ${a.product_name} — Price: ${a.price_text}. Our pharmacist/team will confirm if it is suitable for you.`,
    clarify: (q, lines, unsafe) => `${unsafe ? `We could not find the exact strength/form for "${q}".` : `We found more than one match for "${q}":`}\n${lines}\nPlease reply with the number, for example "1".`,
    unmatched: (q) => `We could not find an exact match for "${q}" in our catalogue. Our team will help you personally.`,
    offer: (t) => `App offer: ${t}`,
  },
  ur: {
    available: (p) => `${p.product_name} دستیاب ہے (Available)۔ قیمت: ${p.price_text}۔`,
    unavailable: (p) => `${p.product_name} اس وقت دستیاب نہیں ہے (Not Available)۔${p.price_text ? ` قیمت: ${p.price_text}۔` : ''}`,
    priceMissing: (p) => `${p.product_name} ${p.availability === 'Available' ? 'دستیاب ہے' : 'دستیاب نہیں ہے'}۔ صحیح قیمت ہماری ٹیم بتائے گی۔`,
    requested: (p) => `${p.requested_quantity} ${p.requested_unit === 'pack' ? 'پیک' : 'عدد'} کی کل قیمت ${p.requested_total_text} ہے۔`,
    qtyConfirm: (p) => `${p.requested_quantity} ${p.requested_unit === 'pack' ? 'پیک' : 'عدد'} مل سکیں گے یا نہیں، ہماری ٹیم تصدیق کرے گی۔`,
    alternative: (a) => `کیٹلاگ میں ایک ملتا جلتا آپشن دستیاب ہے: ${a.product_name} — قیمت: ${a.price_text}۔ یہ آپ کے لیے مناسب ہے یا نہیں، ہماری ٹیم/فارماسسٹ تصدیق کرے گا۔`,
    clarify: (q, lines, unsafe) => `${unsafe ? `"${q}" کی صحیح طاقت/قسم نہیں ملی۔` : `"${q}" کے ایک سے زیادہ matches ملے ہیں:`}\n${lines}\nبراہ کرم نمبر لکھ کر جواب دیں، مثلاً "1"۔`,
    unmatched: (q) => `"${q}" کا صحیح match ہماری کیٹلاگ میں نہیں ملا۔ ہماری ٹیم ذاتی طور پر آپ کی مدد کرے گی۔`,
    offer: (t) => `ایپ آفر: ${t}`,
  },
  roman_ur: {
    available: (p) => `${p.product_name} Available hai. Price: ${p.price_text}.`,
    unavailable: (p) => `${p.product_name} is waqt Not Available hai.${p.price_text ? ` Price: ${p.price_text}.` : ''}`,
    priceMissing: (p) => `${p.product_name} ${p.availability} hai. Sahi price hamari team confirm karegi.`,
    requested: (p) => `${p.requested_quantity} ${p.requested_unit} ka total ${p.requested_total_text} hai.`,
    qtyConfirm: (p) => `${p.requested_quantity} ${p.requested_unit} mil sakenge ya nahi, hamari team confirm karegi.`,
    alternative: (a) => `Catalogue mein aik milta julta option Available hai: ${a.product_name} — Price: ${a.price_text}. Yeh aap ke liye suitable hai ya nahi, hamari team/pharmacist confirm karega.`,
    clarify: (q, lines, unsafe) => `${unsafe ? `"${q}" ki exact strength/form nahi mili.` : `"${q}" ke aik se zyada matches mile hain:`}\n${lines}\nBarah-e-karam number likh kar jawab dein, masalan "1".`,
    unmatched: (q) => `"${q}" ka exact match hamari catalogue mein nahi mila. Hamari team zaati tor par aap ki madad karegi.`,
    offer: (t) => `App offer: ${t}`,
  },
};

function productReply(facts, language = 'en') {
  const t = L[language] || L.en;
  const lines = [];
  for (const p of facts.products || []) {
    if (p.status === 'selected') {
      lines.push(!p.price_text ? t.priceMissing(p)
        : p.availability === 'Available' ? t.available(p) : t.unavailable(p));
      if (p.requested_total_text) lines.push(t.requested(p));
      else if (p.quantity_confirmation_needed) lines.push(t.qtyConfirm(p));
      for (const a of p.alternatives || []) lines.push(t.alternative(a));
    } else if (p.status === 'ambiguous' || p.status === 'unsafe') {
      const choices = (p.candidates || [])
        .map((c, i) => `${i + 1}. ${c.display_name}`).join('\n');
      lines.push(t.clarify(p.query, choices, p.status === 'unsafe'));
    } else if (p.status === 'unmatched') {
      lines.push(t.unmatched(p.query || ''));
    }
  }
  if (facts.offer_text) lines.push(t.offer(facts.offer_text));
  return lines.filter(Boolean).join('\n');
}

// ---- Conversation helpers ---------------------------------------------------
const ORDINALS = {
  pehla: 1, pehli: 1, first: 1, doosra: 2, dusra: 2, doosri: 2,
  second: 2, teesra: 3, teesri: 3, third: 3, chotha: 4, fourth: 4,
  'پہلا': 1, 'دوسرا': 2, 'تیسرا': 3, 'چوتھا': 4,
};
function resolveCandidateChoice(text, candidates) {
  const list = candidates || [];
  if (!list.length) return null;
  const raw = String(text || '').trim();
  const num = raw.match(/^\s*(?:option\s*)?([1-9])\s*[.)]?\s*$/i)
    || raw.match(/\b(?:number|option|no\.?)\s*([1-9])\b/i);
  if (num && list[Number(num[1]) - 1]) return list[Number(num[1]) - 1];
  const toks = tokensOf(raw);
  for (const tok of toks) {
    if (ORDINALS[tok] && list[ORDINALS[tok] - 1]) return list[ORDINALS[tok] - 1];
  }
  for (const w of Object.keys(ORDINALS)) {
    if (raw.includes(w) && list[ORDINALS[w] - 1]) return list[ORDINALS[w] - 1];
  }
  // Name / strength reply: unique candidate whose distinctive tokens
  // are all present in the reply.
  const replyTokens = new Set(toks);
  const matches = list.filter((c) => {
    const nameTokens = meaningfulTokens(c.product_name || c.display_name)
      .filter((x) => !FORM_WORDS.has(x));
    return nameTokens.length
      && nameTokens.every((x) => replyTokens.has(x)
        || [...replyTokens].some((r) => tokenSimilarity(r, x) >= 0.9));
  });
  if (matches.length === 1) return matches[0];
  const strength = strengthTokens(raw);
  if (strength.length) {
    const byStrength = list.filter((c) => strengthTokens(c.product_name)
      .some((s) => strength.includes(s)));
    if (byStrength.length === 1) return byStrength[0];
  }
  return null;
}

function isOrderRequest(text) {
  const t = String(text || '');
  return /\b(order karna|order kar dein|order kar do|place (an )?order|want to (order|buy|reserve)|buy|purchase|reserve|book kar|book kar dein|bhej dein|deliver kar dein|ghar bhej|mujhe chahiye|chahiye)\b/i.test(t)
    || /آرڈر\s*کرنا|آرڈر\s*کر\s*دیں|بھیج\s*دیں|چاہیے/.test(t);
}
function isDemandRequest(text) {
  return /\b(demand note|note kar dein|jab (aye|aaye|available ho) (to )?(bata|inform)|inform kar dein|notify|khbar kar|khabar kar)\b/i.test(String(text || ''))
    || /جب\s*آئے.*بتا|نوٹ\s*کر/.test(String(text || ''));
}
function isAlternativeRequest(text) {
  return /\b(alternative|substitute|koi aur|dusri dawa|doosri dawa|similar|us jaisi|isi jaisi)\b/i.test(String(text || ''))
    || /متبادل|کوئی\s*اور/.test(String(text || ''));
}
function followUpKind(text) {
  const t = String(text || '').trim();
  const low = t.toLowerCase();
  if (isDemandRequest(t)) return 'demand';
  if (isAlternativeRequest(t)) return 'alternative';
  if (/^\s*(price|rate|qimat|qeemat|kitne ka|kitne ki|pack price|unit price|قیمت)\s*\??\s*$/i.test(t)) return 'price';
  if (/^\s*(available|available hai|hai kya|mil jayega|mil jayegi|دستیاب ہے)\s*\??\s*$/i.test(t)) return 'availability';
  if (/^\s*(order kar dein|order karna hai|book kar dein|reserve kar dein|bhej dein|آرڈر کر دیں)\s*[!.]?\s*$/i.test(t)) return 'order';
  if (/^\s*(pehla|doosra|dusra|teesra|chotha|first|second|third|fourth)(\s+wala|\s+wali)?\s*\??\s*$/i.test(t)
    || /^\s*(پہلا|دوسرا|تیسرا|چوتھا)\s*(والا|والی)?\s*؟?\s*$/.test(t)) return 'ordinal';
  if (/^\s*\d+\s*(pack|packs|packet|box|tablet|tablets|tab|tabs|capsule|capsules|unit|units|piece|pieces)?\s*(ka|ki|ke)?\s*(price|rate|total)?\s*\??\s*$/i.test(low)
    && /\d/.test(low)) return 'quantity';
  return null;
}
function parseQuantityReply(text) {
  const parsed = productMatch.parseInquiry(text);
  if (parsed.quantity) return { quantity: parsed.quantity, unit: parsed.unit || 'unit' };
  const m = String(text || '').match(/\b(\d+)\b/);
  if (m) {
    const unit = /\b(pack|packs|packet|box|dabba)\b/i.test(text) ? 'pack' : 'unit';
    return { quantity: Number(m[1]), unit };
  }
  const words = {
    aik: 1, ek: 1, do: 2, teen: 3, char: 4, paanch: 5, panch: 5,
    chhe: 6, saat: 7, aath: 8, nau: 9, das: 10,
    one: 1, two: 2, three: 3, four: 4, five: 5,
  };
  for (const tok of tokensOf(text)) {
    if (words[tok]) {
      return {
        quantity: words[tok],
        unit: /\b(pack|packs|packet|box|dabba)\b/i.test(text) ? 'pack' : 'unit',
      };
    }
  }
  return null;
}

module.exports = {
  cleanSegment, splitProductSegments, meaningfulTokens, matchSegment,
  gatherProductInquiry, productFact, productReply, fetchProduct,
  resolveCandidateChoice, isOrderRequest, isDemandRequest,
  isAlternativeRequest, followUpKind, parseQuantityReply,
  candidateDisplay, isControlled, tokenSimilarity,
};
