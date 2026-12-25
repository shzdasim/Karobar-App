'use strict';
// Purchase-invoice OCR product matching + alias learning (Phase 1 backend).
// CJS port of karobar-ocr-phase0/src/productMatch.mjs (proven on Premier
// 73841 + CH 600596). Rules (Malik, 2026-12-22): never guess blindly,
// never auto-create duplicates. Supplier alias hit -> exact confidence 1
// (overrides pack/strength blockers: master pack sizes can be stale).
// Auto only >=0.90, no blockers, clear margin. Else human review.
const FORM_WORDS = new Set([
  'TABLET','TABLETS','TAB','TABS','CAPSULE','CAPSULES','CAP','CAPS','CP','SYRUP','SUSPENSION',
  'SUSP','SUS','INJECTION','INJ','CREAM','OINTMENT','OINT','DROPS','DROP','REGULAR','FORTE',
  'PLUS','EXTRA','SR','MR','XR','ER','DS','PAEDIATRIC','PEDIATRIC','ORAL','SOLUTION',
  'SOL','POWDER','SACHET','SACH','SPRAY','GEL','LOTION','SHAMPOO','SOAP','STRIP','PACK','BOX',
  'LIQUID','SATCHE','JELLY','PAK','BLIS','BLISTER','SYP','SUSPENTION','VEG','VAGINAL','OF','SPANSULE','AMP','VIAL','INFUSION','CAPULES','TA8','TA8S','MDI','HFA',
  'MG','ML','MCG','GM','G','IU','%','W','V',
]);
// NOTE: FORTE/PLUS/EXTRA/SR can distinguish products (Panadol Extra != Panadol).
// They are stripped for candidate generation but kept as "variant tokens":
// a variant mismatch blocks auto-match (see scoreCandidate).

const SYNONYMS={DIAPER:'PAMPER',PAMPERS:'PAMPER',S:'SMALL',M:'MEDIUM',L:'LARGE',XL:'XL',VASLINE:'VASELINE',REFIL:'REFILL',COLOUR:'COLOR',NEBULISER:'NEBULIZER'};
const VARIANT_WORDS = new Set(['FORTE','PLUS','EXTRA','SR','MR','XR','ER','DS','REGULAR']);
// Dosage form is identity (Amoxil Drop != Amoxil Syrup, Novidat Susp
// != Novidat Tablet): both sides printed and different blocks auto.
const FORM_MAP = { TABLET:'TAB',TABLETS:'TAB',TAB:'TAB',TABS:'TAB',CAPSULE:'CAP',CAPSULES:'CAP',CAP:'CAP',CAPS:'CAP',CP:'CAP',SPANSULE:'CAP',
  SYRUP:'LIQ',SYP:'LIQ',SUSPENSION:'LIQ',SUSP:'LIQ',SUS:'LIQ',SUSPENTION:'LIQ',DROP:'DROP',DROPS:'DROP',
  INJECTION:'INJ',INJ:'INJ',INFUSION:'INJ',CAPULES:'CAP',TA8:'TAB',TA8S:'TAB',CREAM:'CREAM',OINTMENT:'OINT',OINT:'OINT',GEL:'GEL',JELLY:'GEL',
  SACHET:'SACHET',SACH:'SACHET',SATCHE:'SACHET',SPRAY:'SPRAY',LOTION:'LOTION',POWDER:'POWDER',LIQUID:'LIQ',SOLUTION:'LIQ',SOL:'LIQ' };
function formOf(tokens) {
  for (const t of tokens) if (FORM_MAP[t]) return FORM_MAP[t];
  for (const t of tokens) if (/TAB$/.test(t) && t.length > 3) return 'TAB';
  return null;
}

function parseStrength(name) {
  const s = String(name).toUpperCase();
  let m = s.match(/(\d+(?:\.\d+)?\s*[\/+]\s*\d+(?:\.\d+)?(?:\s*[\/+]\s*\d+(?:\.\d+)?)?)\s*(MG|MCG|ML|GM|G|IU)?/);
  if (m) return { value: m[1].replace(/\s+/g, '').replace(/\+/g, '/'), unit: m[2] === 'GM' ? 'G' : (m[2] || '') }; // 12.5+500MG = 12.5/500MG
  m = s.match(/(\d+(?:\.\d+)?)\s*(MG|MCG|ML|GM|G|IU)\b/);
  if (m) return { value: parseFloat(m[1]), unit: m[2] === 'GM' ? 'G' : m[2] };
  return null;
}

function normalizeName(name) {
  const raw = String(name || '').toUpperCase()
    .replace(/\bRS\.?\s*\d+(?:\.\d+)?\b/g, ' ')   // printed MRP in name (RS.210) is not identity
    .replace(/\b(\d+)GM\b/g, '$1G')
    .replace(/[^A-Z0-9./+ ]+/g, ' ') // keep + : 12.5+500MG strength
    .replace(/\b(\d+)\s+(MG|MCG|ML|GM|G|IU)\b/g, '$1$2')
    .replace(/\b(\d+)GM\b/g, '$1G')
    .replace(/VAGINALTABLET/g, 'VAGINAL TABLET')
    .replace(/\b(\d+)\s+S\b/g, '$1')
    .replace(/\s+/g, ' ').trim();
  const tokens = raw.split(' ').filter(Boolean);
  const core = tokens.map(t=>(t==='M'&&!/PAMPER|DIAPER/.test(raw))?t:(SYNONYMS[t]||t))
    .map(t=>/[A-Z]/.test(t)&&/\d/.test(t)&&!/^\d/.test(t)?t.replace(/8/g,'B').replace(/0/g,'O'):t) // SAL80->SALBO OCR confusable
    .map(t=>t.replace(/\+/g,'/'))
    .filter(t => /[A-Z0-9]/.test(t) && !FORM_WORDS.has(t) && !/^\d+ML\d+ML$/.test(t) && !/^\d+(MG|MCG|ML|GM|G|IU)$/.test(t) && !/^\d+(?:\.\d+)?$/.test(t) && !/^\d+\/\d+(MG|MCG|ML|GM|G|IU)?(TAB|CAP)?$/.test(t) && !/^\d+S$/.test(t)).map(t=>t.length>3&&t.endsWith('S')?t.slice(0,-1):t);
  const variants = tokens.filter(t => VARIANT_WORDS.has(t) && t !== 'REGULAR');
  return { raw, tokens, core, variants, form: formOf(tokens), strength: parseStrength(raw),
           key: core.join(' ') + (parseStrength(raw) ? ' ' + parseStrength(raw).value + parseStrength(raw).unit : '') };
}

function levenshtein(a, b) {
  const d = Array.from({length: a.length+1}, (_,i)=>[i, ...Array(b.length).fill(0)]);
  for (let j=1;j<=b.length;j++) d[0][j]=j;
  for (let i=1;i<=a.length;i++) for (let j=1;j<=b.length;j++)
    d[i][j] = Math.min(d[i-1][j]+1, d[i][j-1]+1, d[i-1][j-1]+(a[i-1]===b[j-1]?0:1));
  return d[a.length][b.length];
}
const sim = (a,b) => !a && !b ? 1 : 1 - levenshtein(a,b)/Math.max(a.length,b.length,1);

/**
 * Score one master product against an OCR invoice line.
 * product: {id,name,brand,pack_size}  line: {name,pack}
 * Returns {score 0..1, reasons[], blockers[]} — blockers forbid auto-match.
 */
function scoreCandidate(line, product, pre = null) {
  const L = (pre && pre.L) || normalizeName(line.name);
  const P = (pre && pre.P) || normalizeName(product.name);
  const reasons = [], blockers = [];
  const lt=new Set(L.core), pt=new Set(P.core);
  const inter=[...lt].filter(t=>pt.has(t)).length;
  const dice = lt.size+pt.size ? 2*inter/(lt.size+pt.size) : 0;
  let score = Math.max(sim(L.key, P.key), dice) * 0.78;
  if (L.core.join(' ') === P.core.join(' ') && L.core.length) { score = Math.max(score, 0.92); reasons.push('core name exact'); }
  const contained = inter>=1 && (inter===lt.size || inter===pt.size) && (inter>=2 || lt.size===1 || pt.size===1);
  // strength is identity: 500mg != 250mg, missing on either side blocks auto
  if (L.strength && P.strength) {
    if (String(L.strength.value) === String(P.strength.value) &&
        (!L.strength.unit || !P.strength.unit || L.strength.unit === P.strength.unit)) { score += 0.10; reasons.push('strength match'); }
    else if (L.strength.unit && P.strength.unit &&
        ((L.strength.unit === 'ML') !== (P.strength.unit === 'ML'))) {
      // One side prints strength (125MG), other only volume (20ML):
      // not evidence of a different product.
      blockers.push('strength missing on one side');
    } else blockers.push(`strength ${L.strength.value}${L.strength.unit} != ${P.strength.value}${P.strength.unit}`);
  } else if (L.strength || P.strength) blockers.push('strength missing on one side');

  const lv = new Set(L.variants), pv = new Set(P.variants);
  if ([...lv].some(v=>!pv.has(v)) || [...pv].some(v=>!lv.has(v)))
    blockers.push(`variant differs (${[...lv].join(',')||'-'} vs ${[...pv].join(',')||'-'})`);
  else if (lv.size) { score += 0.04; reasons.push('variant match'); }

  if (L.form && P.form && L.form !== P.form) blockers.push(`form differs (${L.form} vs ${P.form})`);
  else if (L.form && L.form === P.form) { score += 0.03; reasons.push('form match'); }

  const pack = parseInt(line.pack, 10), ppack = parseInt(product.pack_size, 10);
  if (pack && ppack) {
    if (pack === ppack) { score += 0.08; reasons.push('pack match'); }
    else blockers.push(`pack ${pack} != ${ppack}`);
  }
  if (line.rate && product.pack_purchase_price) {
    const pp=parseFloat(product.pack_purchase_price);
    if (pp>0 && Math.abs(pp-line.rate)<=Math.max(1,line.rate*0.02)) { score+=0.08; reasons.push('purchase price match'); }
    else if (pp>0 && Math.abs(pp-line.rate)/line.rate>0.40) { score-=0.05; blockers.push('purchase price differs >40%'); }
    else if (pp>0 && Math.abs(pp-line.rate)/line.rate>0.25) score-=0.05;
  }
  if (!contained && inter===1 && lt.size<=2 && pt.size<=2 &&
      [...lt].some(t=>pt.has(t)&&t.length>=4)) score=Math.max(score,0.70);
  if (contained && (reasons.includes('strength match') || reasons.includes('purchase price match') || inter>=2)) { score=Math.max(score,(reasons.includes('purchase price match')&&(reasons.includes('strength match')||inter>=2))?0.92:0.80); reasons.push('core tokens contained'); }
  else if (contained && reasons.includes('purchase price match') && pt.size===1) { score=Math.max(score,0.80); reasons.push('core tokens contained'); }
  // Distinctive exact core (FERFER, ATEM) is strong identity even when the
  // master name drops strength/form words; blockers still force review.
  if (L.core.length && L.core.join(' ')===P.core.join(' ')) score=Math.max(score,0.88);
  if (reasons.includes('purchase price match')) {
    const lNums = new Set(L.tokens.filter(t=>/^\d+$/.test(t)));
    const sharedNums = P.tokens.filter(t=>lNums.has(t)).length;
    if (sharedNums >= 2) { score = Math.max(score, 0.55); reasons.push('price + numeric tokens match'); }
  }
  if (line.brand && product.brand) {
    const lb=String(line.brand).toUpperCase(), pb=String(product.brand).toUpperCase();
    const brandTokens=new Set(pb.replace(/[^A-Z0-9 ]+/g,' ').split(' ').filter(Boolean));
    if (sim(lb,pb)>0.85 || lb.split(' ').some(t=>t.length>2&&brandTokens.has(t))) { score += 0.04; reasons.push('brand match'); }
    else blockers.push('brand differs');
  }
  return { product, score: Math.min(1, score), reasons, blockers };
}

const AUTO_THRESHOLD = 0.90;   // + no blockers + clear margin over #2
const AUTO_MARGIN = 0.08;

/**
 * Product index (speed, 2026-12-23): scoring every one of ~14k products
 * per invoice row cost ~250ms/row (3.3s for 13 rows) — most of it
 * re-normalizing the same product names. Build once per scan: each
 * product normalized once + token inverted index. matchLine then scores
 * only plausible candidates (exact core-token overlap, or a fuzzy token
 * for OCR misreads like ZENTH->ZENITH). A product with no exact/fuzzy
 * token in common cannot reach the auto threshold, so auto/review
 * decisions are unchanged; unknown lines return no junk candidates.
 */
function buildProductIndex(products) {
  const entries = products.map((product) => ({ product, norm: normalizeName(product.name) }));
  const byId = new Map(entries.map((e) => [Number(e.product.id), e]));
  const byToken = new Map();
  const byPrice = new Map();
  entries.forEach((e, i) => {
    const pp = parseFloat(e.product.pack_purchase_price);
    if (pp > 0) {
      const k = Math.round(pp * 100);
      if (!byPrice.has(k)) byPrice.set(k, []);
      byPrice.get(k).push(i);
    }
    const toks = new Set([...e.norm.core, ...e.norm.variants]);
    for (const t of toks) {
      if (!t || t.length < 2) continue;
      if (!byToken.has(t)) byToken.set(t, []);
      byToken.get(t).push(i);
    }
  });
  return { isProductIndex: true, entries, byId, byToken, byPrice, vocab: [...byToken.keys()] };
}

function candidateEntries(index, L, rate) {
  const cap = Math.max(300, Math.floor(index.entries.length * 0.08));
  const overlap = new Map(); // entry idx -> weight
  const add = (idxs, w) => { for (const i of idxs) overlap.set(i, (overlap.get(i) || 0) + w); };
  const coreToks = [...new Set(L.core)];
  let usedExact = false;
  for (const t of coreToks) {
    const idxs = index.byToken.get(t);
    if (idxs && idxs.length <= cap) {
      // Rare tokens (DARVIN, GRAVINATE) must outrank common ones
      // (20, SMALL, LIQUID) or the true product falls out of the cap.
      add(idxs, 2 + Math.log(index.entries.length / idxs.length));
      usedExact = true;
    }
  }
  if (!usedExact && coreToks.length) {
    // Every token is very common (e.g. CREAM): use the rarest one.
    const rarest = coreToks
      .map((t) => [t, index.byToken.get(t)])
      .filter(([, idxs]) => idxs && idxs.length)
      .sort((a, b) => a[1].length - b[1].length)[0];
    if (rarest) add(rarest[1], 2);
  }
  // Fuzzy tokens for OCR misreads (no exact token in common).
  for (const t of coreToks) {
    if (t.length < 4) continue;
    for (const v of index.vocab) {
      if (v === t || Math.abs(v.length - t.length) > 2) continue;
      // First-letter OCR confusable (OIAMPA->DIAMPA) needs high sim.
      if (v[0] !== t[0] && !(t.length >= 5 && sim(t, v) >= 0.8)) continue;
      if (sim(t, v) >= 0.72) {
        const idxs = index.byToken.get(v);
        if (idxs && idxs.length <= cap) add(idxs, 1);
      }
    }
  }
  // Exact purchase-price candidates: brand renamed in master
  // (SAMULIN -> INSUGET 70/30, OMEGA RAPID -> OMEGA SATCHE) or
  // name tokens too common to surface the true product.
  if (rate && index.byPrice) {
    const k = Math.round(Number(rate) * 100);
    for (let kk = k - 5; kk <= k + 5; kk++) {
      const hits = index.byPrice.get(kk);
      if (hits && hits.length <= 40) add(hits, 3);
    }
  }
  let idxs = [...overlap.entries()];
  if (idxs.length > 1500) {
    idxs = idxs.sort((a, b) => b[1] - a[1]).slice(0, 1500);
  }
  return idxs.map(([i]) => index.entries[i]);
}

/**
 * aliases: Map key `${supplierId}|${normalizeName(lineName).raw}` -> productId
 * products: array of products, or a buildProductIndex() index (fast path)
 * Returns {status:'alias'|'auto'|'review'|'none', product?, candidates[], confidence}
 */
function matchLine(line, products, aliases = new Map(), supplierId = null) {
  const L = normalizeName(line.name);
  const aliasKey = `${supplierId}|${L.raw}`;
  const index = products && products.isProductIndex ? products : null;
  if (supplierId && aliases.has(aliasKey)) {
    const product = index
      ? (index.byId.get(Number(aliases.get(aliasKey))) || {}).product
      : products.find(p => p.id === aliases.get(aliasKey));
    if (product) return { status:'alias', product, confidence:1, candidates:[], aliasKey };
  }
  const pool = index ? candidateEntries(index, L, line.rate)
    : products.map((product) => ({ product, norm: null }));
  const ranked = pool.map(e => scoreCandidate(line, e.product, { L, P: e.norm || undefined }))
    .sort((a,b)=>((b.score-b.blockers.length*0.15)-(a.score-a.blockers.length*0.15)) ||
      ((b.reasons.includes('purchase price match')?1:0)-(a.reasons.includes('purchase price match')?1:0))).slice(0,5);
  const [top, second] = ranked;
  if (top && top.score >= AUTO_THRESHOLD && !top.blockers.length &&
      (!second || top.score - second.score >= AUTO_MARGIN || second.blockers.length))
    return { status:'auto', product: top.product, confidence: top.score, candidates: ranked, aliasKey };
  if (top && top.score >= 0.40)
    return { status:'review', confidence: top.score, candidates: ranked, aliasKey };
  return { status:'none', confidence: top?.score ?? 0, candidates: ranked, aliasKey };
}

/** Human picked a product in review -> remember for this supplier forever. */
function learnAlias(aliases, supplierId, lineName, productId) {
  const key = `${supplierId}|${normalizeName(lineName).raw}`;
  aliases.set(key, productId);
  return key; // persisted as ocr_product_aliases(supplier_id, invoice_name_raw, normalized, product_id, times_used, last_used_at)
}

module.exports = { parseStrength, normalizeName, scoreCandidate, matchLine, learnAlias, buildProductIndex, AUTO_THRESHOLD, AUTO_MARGIN };
