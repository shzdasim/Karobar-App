'use strict';
// Layout-agnostic purchase-invoice parser.
//
// Supplier invoice formats differ per shop, so this parser must not
// depend on one supplier's exact header words. It combines:
//  1. a header synonym ontology with fuzzy (OCR-misspelling tolerant)
//     matching,
//  2. geometry: OCR box x-clusters become columns, y-clusters (with a
//     deskew slope) become rows,
//  3. arithmetic: qty x rate ~= amount identifies those columns even
//     when headers are missing or unknown,
//  4. pattern columns: batch/lot tokens and expiry date shapes.
// It is a fallback: proven layout parsers run first. Uncertain cells
// are flagged for human review, never invented; a table-like page
// returns best-effort rows instead of zero rows.

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function num(s) {
  if (s == null) return null;
  let t = String(s).replace(/[Oo]/g, '0').replace(/,/g, '').replace(/[^0-9.\-]/g, '');
  if (/^\d{1,3}(\.\d{3})+\.\d{2}$/.test(t)) t = t.replace(/\.(?=\d{3}\.)/g, '');
  if (!t || t === '-' || t === '.') return null;
  const v = parseFloat(t);
  return Number.isFinite(v) ? v : null;
}
const cx = (l) => (l.x + (l.x1 ?? l.x)) / 2;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9%+]+/g, ' ').replace(/\s+/g, ' ').trim();
const compact = (s) => norm(s).replace(/ /g, '');

function lev(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  const d = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]; d[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const t = d[j];
      d[j] = Math.min(d[j] + 1, d[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = t;
    }
  }
  return d[b.length];
}
function tokenFuzzy(textTok, synTok) {
  if (textTok === synTok) return true;
  if (synTok.length <= 3) return false; // abbreviations must be exact
  const tol = synTok.length >= 9 ? 2 : 1;
  return lev(textTok, synTok) <= tol;
}

// Header synonym ontology. Order matters: specific phrases first so
// "net amount" wins over "amount", "tp value" over "tp", etc.
const CONCEPTS = [
  ['net', ['net amount', 'net amt', 'net value', 'net total', 'payable', 'val incl', 'amount payable', 'net']],
  ['amount', ['tp value', 'gross amount', 'gross value', 'extended amount', 'extended price', 'line amount', 'goods value', 'line total', 'value', 'amount', 'amt', 'gross', 'total']],
  ['name', ['product description', 'item description', 'medicine name', 'product name', 'item name', 'description', 'particulars', 'products', 'product', 'medicine', 'item', 'items', 'goods', 'article']],
  ['code', ['item code', 'product code', 'sku', 'code']],
  ['serial', ['s no', 'sr no', 'serial', 'sno', 'sr', 'no']],
  ['pack', ['pack size', 'packing', 'pack', 'units per pack', 'uom']],
  ['batch', ['batch no', 'batch number', 'lot no', 'lot number', 'batch', 'lot', 'b no']],
  ['expiry', ['expiry date', 'exp date', 'e date', 'expiry', 'expire', 'exp', 'validity']],
  ['qty', ['quantity', 'qty', 'units', 'nos', 'pcs', 'pieces', 'packs', 'inv qty', 'order qty', 'supplied']],
  ['bonus', ['bonus qty', 'free qty', 'free units', 'scheme qty', 'free scheme', 'bonus', 'bonu', 'bon', 'bns', 'free']],
  ['special', ['special price', 'deal price', 'offer price', 'scheme price', 'sp rate', 'special', 'deal']],
  ['mrp', ['m r p', 'mrp', 'retail price', 'retail', 'sale price', 'list price']],
  ['tp', ['trade price', 'unit price', 'unit rate', 'cost price', 'purchase price', 't p', 'tp', 'rate', 'price', 'cost', 'per unit']],
  ['disc_amt', ['discount amount', 'disc amount', 'discount amt', 'disc amt', 'scheme amount', 'scheme discount', 'allowance amount', 'rebate amount', 'concession amount']],
  ['disc_pct', ['discount %', 'disc %', 'discount percent', 'disc percent', 'scheme %', 'allowance %', 'rebate %', '%age', 'discount', 'disc']],
  ['disc_extra', ['scheme', 'allowance', 'rebate', 'concession']],
  ['gst_pct', ['gst %', 'sales tax %', 's tax %', 'vat %', 'tax %']],
  ['further_pct', ['further tax %', 'further %', 'f tax %']],
  ['gst', ['sales tax amount', 'gst amount', 'vat amount', 'sales tax', 'sale tax', 's tax', 'gst', 'vat', 'tax amount', 'tax']],
  ['further', ['further tax amount', 'further amount', 'further tax', 'f tax', 'further']],
  ['add_gst', ['add gst', 'add tax', 'additional tax', 'add s tax']],
  ['adv_pct', ['advance tax %', 'a i tax %', 'ait %', 'wht %', 'adv %']],
  ['adv', ['advance tax amount', 'a i tax amount', 'ait amount', 'advance tax', 'a i tax', 'ai tax', 'adv tax', 'ady tax', 'advance', 'adv', 'ait', '236h']],
  ['wht', ['wht amount', 'wht', 'withholding tax', 'withholding']],
  ['fed', ['fed', 'excise']],
];
const CONCEPT_KEYS = CONCEPTS.map(([k]) => k);

function conceptForText(text) {
  const t = norm(text);
  const tc = compact(text);
  if (!t) return null;
  const toks = t.split(' ');
  let best = null;
  for (const [key, syns] of CONCEPTS) {
    for (const syn of syns) {
      const sc = compact(syn);
      let score = 0;
      if (tc === sc) score = 100 + sc.length;
      else if (tc.includes(sc) && sc.length >= 3) score = 60 + sc.length;
      else {
        const st = syn.split(' ');
        if (st.length === toks.length && st.every((s, i) => tokenFuzzy(toks[i], s))) score = 80 + sc.length;
        else if (st.length === 1 && toks.some((x) => tokenFuzzy(x, st[0]))) score = 50 + sc.length;
      }
      // Percent sign distinguishes rate columns from money columns.
      if (/%/.test(text) && !/_pct$/.test(key) && ['gst', 'further', 'disc_pct'].includes(key)) score -= 30;
      if (score && (!best || score > best.score)) best = { key, score };
    }
  }
  return best && best.score >= 50 ? best.key : null;
}

function parseExpiry(text) {
  const s = String(text || '').replace(/0CT/gi, 'OCT');
  let m = s.match(/\b(20\d{2})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (m && +m[2] >= 1 && +m[2] <= 12) return `${+m[2]}-${m[1].slice(-2)}`;
  m = s.match(/(\d{1,2})[-\/]([A-Za-z]{3,9})[-\/](\d{2,4})/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) return `${MONTHS[m[2].slice(0, 3).toLowerCase()]}-${String(m[3]).slice(-2)}`;
  m = s.match(/([A-Za-z]{3,9})[-\/.\s](\d{2,4})\b/);
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) return `${MONTHS[m[1].slice(0, 3).toLowerCase()]}-${String(m[2]).slice(-2)}`;
  m = s.match(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/);
  if (m && +m[2] >= 1 && +m[2] <= 12) return `${+m[2]}-${String(m[3]).slice(-2)}`;
  m = s.match(/\b(20\d{2})[-\/.](\d{1,2})\b/);
  if (m && +m[2] >= 1 && +m[2] <= 12) return `${+m[2]}-${m[1].slice(-2)}`;
  m = s.match(/\b(\d{1,2})[-\/.](20\d{2})\b/);
  if (m && +m[1] >= 1 && +m[1] <= 12) return `${+m[1]}-${m[2].slice(-2)}`;
  m = s.match(/\b(\d{1,2})[-\/.](\d{2})\b/);
  if (m && +m[1] >= 1 && +m[1] <= 12 && +m[2] >= 24 && +m[2] <= 45) return `${+m[1]}-${m[2]}`;
  return null;
}
const isExpiryCell = (t) => !!parseExpiry(t) &&
  /^(20\d{2}|\d{1,2}[-\/.]|[A-Za-z]{3,9}[-\/.\s]\d)/.test(String(t).trim());
const isBatchCell = (t) => {
  const s = String(t || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9-]{2,}$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s) &&
    !/^\d+(mg|ml|gm|g)$/i.test(s) && !parseExpiry(s);
};
const isNumericCell = (t) => /^[✓Vv]?\s*\(?-?[\d,]+(?:\.\d+)*(?:\.\d+)?\)?%?$/.test(String(t || '').trim()); // dot-thousands 3.864.00
const FOOTER_RE = /grand total|net payable|payable amount|invoice total|total items|total quantity|sub ?total|total amount|amount in words|rupees only|warranty|terms|signature|continued|page \d|queries|feedback|form 2a|form-5|please check|bank|account no|iban/i;
const SUBTOTAL_RE = /\b(sub ?total|group total|manufacturer total|company total|brand total)\b|\btotal\s*:/i;
const GROUP_RE = /^\d+\s*\/\s*[A-Z].*\b(PVT|PHARMAC\w*|PHARMA|LABORATORIES|ENTERPRISES|DISTRIBUTORS|LIMITED)\b/i;

function groupRows(lines, slope) {
  const tol = Math.abs(slope) > 0.04 ? 26 : 19; // rotated rows spread wider
  const sorted = [...lines].sort((a, b) => (a.y - slope * cx(a)) - (b.y - slope * cx(b)) || a.x - b.x);
  const groups = [];
  for (const l of sorted) {
    const ay = l.y - slope * cx(l);
    const g = groups[groups.length - 1];
    if (g && Math.abs(ay - g.ay) <= tol) { g.lines.push(l); g.ay = (g.ay * (g.lines.length - 1) + ay) / g.lines.length; }
    else groups.push({ ay, y: l.y, lines: [l] });
  }
  for (const g of groups) g.lines.sort((a, b) => a.x - b.x);
  return groups;
}
function estimateSlope(lines) {
  let best = 0; let bestScore = -Infinity;
  for (let s = -0.22; s <= 0.2201; s += 0.005) {
    const groups = groupRows(lines, s);
    let score = 0;
    for (const g of groups) {
      const numeric = g.lines.filter((l) => isNumericCell(l.text)).length;
      const alpha = g.lines.some((l) => /[A-Za-z]{3,}/.test(l.text));
      if (alpha && numeric >= 2) score += 10 + numeric;
      // Arithmetic triple qty x rate = amount in one deskewed row
      // is the strongest slope evidence (rotated invoice).
      const vals = g.lines.filter((l) => isNumericCell(l.text))
        .map((l) => num(l.text)).filter((v) => v != null && v > 0);
      let triple = false;
      for (const q of vals) {
        if (!Number.isInteger(q) || q > 999) continue;
        for (const r of vals) for (const a of vals) {
          if (r !== q && a !== r && Math.abs(q * r - a) <= Math.max(1.5, a * 0.02)) triple = true;
        }
      }
      if (triple) score += 30;
      if (g.lines.length > 14) score -= 20;
    }
    score -= Math.abs(s) * 120; // prefer flat unless skew clearly explains rows
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return best;
}

function findHeader(lines, slope) {
  const groups = groupRows(lines, slope);
  let best = null;
  for (let i = 0; i < groups.length; i++) {
    // Header may span two printed lines (stacked words).
    for (const span of [1, 2]) {
      const gs = groups.slice(i, i + span);
      if (gs.length < span) continue;
      const cols = [];
      for (const g of gs) {
        for (const l of g.lines) {
          if (l.text.trim().length > 34 || FOOTER_RE.test(l.text)) continue;
          // A header box may contain several words ("Qty Batch Rate"):
          // split by word with interpolated x when it maps to >1 concept.
          const words = l.text.trim()
            .replace(/(qty|oty)(bonus)/gi, '$1 $2')
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .split(/\s+/);
          const whole = conceptForText(l.text);
          if (words.length >= 2 && whole) {
            // try word-pair concepts
            const found = [];
            for (let w = 0; w < words.length; w++) {
              const pair = words.slice(w, w + 2).join(' ');
              const c2 = conceptForText(pair);
              const c1 = conceptForText(words[w]);
              const c = c2 && pair.length > words[w].length ? c2 : c1;
              if (c && !found.some((f) => f.key === c)) {
                const frac = (w + 0.5) / words.length;
                found.push({ key: c, x: l.x + frac * ((l.x1 ?? l.x) - l.x), right: l.x + ((w + 1) / words.length) * ((l.x1 ?? l.x) - l.x), y: l.y, text: words[w] });
                if (c2 && c === c2) w++;
              }
            }
            if (found.length >= 2) { cols.push(...found); continue; }
          }
          if (whole) cols.push({ key: whole, x: cx(l), right: l.x1 ?? l.x, y: l.y, text: l.text });
        }
      }
      const distinct = new Set(cols.map((c) => c.key));
      const score = distinct.size * 10 + (distinct.has('name') ? 15 : 0) +
        (distinct.has('qty') ? 8 : 0) + (distinct.has('tp') ? 8 : 0) +
        (distinct.has('amount') || distinct.has('net') ? 8 : 0);
      const core = ['name','qty','tp','amount','net'].filter((k) => distinct.has(k)).length;
      if (distinct.size >= 3 && core >= 2 && (!best || score > best.score)) {
        best = { cols, score, topY: gs[0].ay, bottomY: gs[gs.length - 1].ay + 14, groups: gs };
      }
    }
  }
  return best;
}

function clusterColumns(cells) {
  const sorted = [...cells].sort((a, b) => cx(a) - cx(b));
  const clusters = [];
  for (const c of sorted) {
    const cl = clusters[clusters.length - 1];
    if (cl && Math.abs(cx(c) - cl.x) <= 55) { cl.cells.push(c); cl.x = cl.cells.reduce((s, x) => s + cx(x), 0) / cl.cells.length; }
    else clusters.push({ x: cx(c), cells: [c] });
  }
  return clusters;
}

function parseAgnosticPage(lines, state) {
  if (!lines || lines.length < 4) return false;
  const slope = estimateSlope(lines);
  const header = findHeader(lines, slope);
  const headerCols = header ? header.cols : [];
  // Dedupe header concepts: keep first per key (leftmost specific).
  const colByKey = {};
  for (const c of [...headerCols].sort((a, b) => a.x - b.x)) {
    if (!colByKey[c.key]) colByKey[c.key] = c;
  }
  const tableTop = header ? header.bottomY : -Infinity;
  const body = lines.filter((l) => (l.y - slope * cx(l)) > tableTop);
  const groups = groupRows(body, slope);

  // Footer / printed totals first (labels anywhere below table start).
  const footerValue = (re) => {
    for (const g of groups) {
      const text = g.lines.map((l) => l.text).join(' ');
      if (!re.test(text)) continue;
      const nums = g.lines.filter((l) => isNumericCell(l.text)).map((l) => num(l.text)).filter((v) => v != null);
      const inLine = text.match(/[:=]\s*\(?([+-]?[\d,]+(?:\.\d+)?)\)?\s*$/);
      if (nums.length) return nums[nums.length - 1];
      if (inLine) return num(inLine[1]);
    }
    return null;
  };
  const grand = footerValue(/net payable|payable amount|grand total|net total|invoice total/i) ??
    footerValue(/^\s*total\s*[:=]/i);
  if (grand != null && grand > 0) state.printed.grand = grand;
  const advFooter = footerValue(/advance (?:wh)?tax|advance tax u\/s/i);
  if (advFooter != null) state.printed.advance_tax = advFooter;
  const adjVal = footerValue(/adjustment|adiustment/i);
  if (adjVal != null && adjVal > 0) state.printed.adjustment = adjVal;
  const rounded = footerValue(/paisas rounded|rounded off|rounding off|rounding/i);
  if (rounded != null) { state.printed.rounding = rounded; state.warnings.push(`printed rounding ${rounded} — small Diff vs row net sum is expected`); }
  const billDisc = footerValue(/bill discount|invoice discount|discount amount/i);
  if (billDisc != null && billDisc > 0) state.printed.bill_discount = billDisc;
  const whtFooter = footerValue(/wht total|withholding tax total/i);
  if (whtFooter != null) state.printed.wht = whtFooter;

  // Candidate row groups: alphabetic name + at least 2 numeric cells,
  // or name + batch/expiry + 1 numeric. Skip footers/subtotals/groups.
  const rawRows = [];
  const nameOnlyGroups = [];
  for (const g of groups) {
    const text = g.lines.map((l) => l.text).join(' ').trim();
    if (!text) continue;
    if (FOOTER_RE.test(text) || SUBTOTAL_RE.test(text) || GROUP_RE.test(text)) continue;
    if (/continued on next|page\s*1\s*of\s*[2-9]/i.test(text)) {
      state.warnings.push('invoice continues on next page — scan every page, totals are on the last page');
      state.incompletePage = true;
      continue;
    }
    const numeric = g.lines.filter((l) => isNumericCell(l.text) &&
        !(colByKey.batch && Math.abs(cx(l) - colByKey.batch.x) < 70 && /^\d{4,}$/.test(l.text.trim())) &&
        !(colByKey.code && Math.abs(cx(l) - colByKey.code.x) < 70) &&
        !(colByKey.serial && Math.abs(cx(l) - colByKey.serial.x) < 55));
    const alpha = g.lines.filter((l) => /[A-Za-z]{3,}/.test(l.text) && !isBatchCell(l.text) && !isExpiryCell(l.text));
    const deal = text.match(/\b(\d{1,3})\s*\+\s*(\d{1,3})\b/);
    if (alpha.length && (numeric.length >= 2 || (numeric.length >= 1 && g.lines.some((l) => isBatchCell(l.text) || isExpiryCell(l.text))))) {
      rawRows.push({ ...g, numeric, alpha, deal });
    } else if (alpha.length && numeric.length === 0 &&
               /^\d+\s+[A-Za-z]{3,}/.test(text)) {
      nameOnlyGroups.push({ ...g, alpha });
    } else if (alpha.length && rawRows.length && numeric.length === 0 &&
               !/^\d+\s+[A-Za-z]{3,}/.test(text) &&
               !FOOTER_RE.test(text) && text.length < 60 &&
               g.ay - rawRows[rawRows.length - 1].ay < 55) {
      // Wrapped product description continuation line.
      rawRows[rawRows.length - 1].cont = `${rawRows[rawRows.length - 1].cont || ''} ${text}`.trim();
    }
  }
  if (rawRows.length < 1) return false;
  // Detector duplicate name box stole the last row's cells; the true
  // name box (serial = row position) sits just below it.
  rawRows.forEach((raw, i) => {
    const text = raw.alpha.map((l) => l.text).join(' ');
    const serial = text.match(/^(\d+)\s+/);
    if (serial && Number(serial[1]) === i + 1) return;
    const cand = nameOnlyGroups.find((g) => {
      const m = g.alpha.map((l) => l.text).join(' ').match(/^(\d+)\s+/);
      return m && Number(m[1]) === i + 1 && Math.abs(g.ay - raw.ay) < 90;
    });
    if (cand) raw.alpha = cand.alpha;
  });

  // Numeric column clusters across rows (geometry), then map clusters
  // to header concepts by x proximity; unmapped clusters stay for
  // arithmetic identification.
  const allNumeric = rawRows.flatMap((r) => r.numeric);
  const clusters = clusterColumns(allNumeric);
  const clusterOf = new Map();
  clusters.forEach((cl, i) => cl.cells.forEach((c) => clusterOf.set(c, i)));
  const clusterKey = clusters.map((cl) => {
    let best = null; let bd = Infinity;
    for (const [key, col] of Object.entries(colByKey)) {
      if (['name', 'code', 'serial', 'pack', 'batch', 'expiry'].includes(key)) continue;
      const d = Math.min(Math.abs(cl.x - col.x), Math.abs(cl.x - (col.right ?? col.x)));
      if (d < bd) { bd = d; best = key; }
    }
    return bd <= 85 ? best : null;
  });
  // A header concept claimed by two clusters: closest cluster keeps it.
  {
    const claimed = {};
    clusterKey.forEach((k, i) => { if (k) (claimed[k] = claimed[k] || []).push(i); });
    for (const [k, idxs] of Object.entries(claimed)) {
      if (idxs.length < 2) continue;
      const col = colByKey[k];
      idxs.sort((a, b) => Math.abs(clusters[a].x - col.x) - Math.abs(clusters[b].x - col.x));
      idxs.slice(1).forEach((i) => { clusterKey[i] = null; });
    }
  }
  const valueIn = (row, ci) => {
    const cell = row.numeric.find((c) => clusterOf.get(c) === ci);
    return cell ? num(cell.text) : null;
  };
  // Arithmetic identification for unmapped clusters: find qty/rate/
  // amount triple maximising qty*rate ~= amount across rows.
  const unmapped = clusters.map((_, i) => i).filter((i) => !clusterKey[i]);
  const mapped = (k) => clusterKey.indexOf(k);
  const arithScore = (qi, ri, ai) => {
    let ok = 0; let seen = 0;
    for (const row of rawRows) {
      const q = qi >= 0 ? valueIn(row, qi) : null;
      const r = ri >= 0 ? valueIn(row, ri) : null;
      const a = ai >= 0 ? valueIn(row, ai) : null;
      if (q == null || r == null || a == null || q <= 0 || r <= 0) continue;
      seen++;
      const expect = q * r;
      if (Math.abs(expect - a) <= Math.max(1.5, a * 0.02)) ok++;
      else if (a < expect && a > expect * 0.5) ok += 0.5; // discount/tax adjusted
    }
    return seen ? ok / seen : 0;
  };
  if (mapped('qty') < 0 || mapped('tp') < 0 || (mapped('amount') < 0 && mapped('net') < 0)) {
    let best = null;
    const cand = clusters.map((_, i) => i);
    for (const qi of cand) for (const ri of cand) for (const ai of cand) {
      if (qi === ri || ri === ai || qi === ai) continue;
      if (clusterKey[qi] && clusterKey[qi] !== 'qty') continue;
      if (clusterKey[ri] && clusterKey[ri] !== 'tp') continue;
      if (clusterKey[ai] && !['amount', 'net'].includes(clusterKey[ai])) continue;
      const qVals = rawRows.map((r) => valueIn(r, qi)).filter((v) => v != null);
      if (!qVals.length || qVals.some((v) => !Number.isInteger(v) || v <= 0 || v > 9999)) continue;
      const s = arithScore(qi, ri, ai);
      if (s >= 0.5 && (!best || s > best.s)) best = { qi, ri, ai, s };
    }
    if (best) {
      if (!clusterKey[best.qi]) clusterKey[best.qi] = 'qty';
      if (!clusterKey[best.ri]) clusterKey[best.ri] = 'tp';
      if (!clusterKey[best.ai]) clusterKey[best.ai] = 'amount';
    }
  }
  // Serial column: leftmost integer cluster counting 1,2,3... is Sr,
  // never bonus (Calpol serial 5 read as bonus 5).
  clusters.forEach((cl, ci) => {
    if (clusterKey[ci] && clusterKey[ci] !== 'bonus') return;
    const vals = rawRows.map((r) => valueIn(r, ci));
    const present = vals.filter((v) => v != null);
    const qtyX = mapped('qty') >= 0 ? clusters[mapped('qty')].x : Infinity;
    if ((present.length >= 3 && present.every((v, i) => v === i + 1) && cl.x < qtyX) ||
        (present.length >= 1 && vals.every((v, i) => v == null || v === i + 1) &&
         cl.x < qtyX - 150)) {
      clusterKey[ci] = 'serial';
    }
  });
  // Qty/bonus swap: arithmetic wins — if the bonus column satisfies
  // bonus x rate = amount and qty is missing/implausible, it is qty.
  {
    const qi = mapped('qty'); const bi = mapped('bonus');
    const ri = mapped('tp'); const ai = mapped('amount') >= 0 ? mapped('amount') : mapped('net');
    if (bi >= 0 && ri >= 0 && ai >= 0 && arithScore(bi, ri, ai) >= 0.6 &&
        (qi < 0 || arithScore(qi, ri, ai) < 0.4)) {
      clusterKey[bi] = 'qty';
      if (qi >= 0) clusterKey[qi] = 'bonus';
    }
  }
  // Remaining unmapped clusters: classify by value shape vs rate.
  const tpIdx = mapped('tp');
  for (const ci of unmapped) {
    if (clusterKey[ci]) continue;
    const vals = rawRows.map((r) => valueIn(r, ci)).filter((v) => v != null);
    if (!vals.length) continue;
    const rates = tpIdx >= 0 ? rawRows.map((r) => valueIn(r, tpIdx)).filter((v) => v != null) : [];
    const medRate = rates.length ? rates.sort((a, b) => a - b)[Math.floor(rates.length / 2)] : null;
    const med = [...vals].sort((a, b) => a - b)[Math.floor(vals.length / 2)];
    if (mapped('mrp') < 0 && medRate && med >= medRate && vals.every((v) => v > 0)) clusterKey[ci] = 'mrp';
    else if (mapped('bonus') < 0 && vals.every((v) => Number.isInteger(v) && v >= 0 && v <= 999) &&
             !vals.every((v, i) => v === i + 1) &&
             clusters[ci].x < (tpIdx >= 0 ? clusters[tpIdx].x : Infinity)) clusterKey[ci] = 'bonus';
    else if (mapped('disc_pct') < 0 && vals.every((v) => v >= 0 && v <= 90)) clusterKey[ci] = 'disc_pct';
  }

  const nameColX = colByKey.name ? colByKey.name.x : null;
  const rows = [];
  for (const raw of rawRows) {
    const byKey = {};
    const specials = [];
    for (const cell of raw.numeric) {
      const ci = clusterOf.get(cell);
      const key = clusterKey[ci];
      const v = num(cell.text);
      if (v == null) continue;
      if (key && byKey[key] == null) byKey[key] = v;
      else if (!key) specials.push(v);
    }
    // Name: alphabetic cells, preferring those near/left of name
    // column; strip serial/code prefixes and deal text.
    let nameCells = raw.alpha.filter((l) => !conceptForText(l.text) || l.text.length > 18);
    if (nameColX != null) {
      const near = nameCells.filter((l) => cx(l) < nameColX + 260);
      if (near.length) nameCells = near;
    }
    let name = nameCells.map((l) => l.text).join(' ').replace(/\s+/g, ' ').trim();
    name = name.replace(/^\d{1,3}\s+(?=[A-Za-z])/, '')
      .replace(/^\d{3,}\s+(?=[A-Za-z])/, '')
      .replace(/\s+/g, ' ').trim(); // plus-strength (70+30) stays in name
    if (raw.cont) name = `${name} ${raw.cont}`.replace(/\s+/g, ' ').trim();
    if (!name || name.length < 3) continue;
    // Batch / expiry pattern cells anywhere in the row.
    let batch = null; let expiry = null;
    const batchCands = [];
    for (const l of raw.lines) {
      const t = l.text.trim();
      if (colByKey.code && Math.abs(cx(l) - colByKey.code.x) < 60) continue; // product code, not batch
      if (!expiry && isExpiryCell(t)) expiry = parseExpiry(t);
      else if (isBatchCell(t) && !name.toUpperCase().includes(t.toUpperCase())) {
        batchCands.push({ t, d: colByKey.batch ? Math.abs(cx(l) - colByKey.batch.x) : cx(l) });
      }
      const be = t.match(/^([A-Za-z0-9][A-Za-z0-9-]{2,})[\s\/~-]+(.+)$/);
      if (be && parseExpiry(be[2])) { batchCands.push({ t: be[1], d: 0 }); if (!expiry) expiry = parseExpiry(be[2]); }
    }
    if (batchCands.length) batch = batchCands.sort((a, b) => a.d - b.d)[0].t;
    const qty = byKey.qty != null && Number.isInteger(byKey.qty) ? byKey.qty : null;
    const tp = byKey.tp ?? null;
    let amount = byKey.amount ?? byKey.net ?? null;
    const flags = ['layout inferred — check row'];
    if (!header) flags.push('no printed header recognised — columns inferred from arithmetic');
    if (qty != null && tp != null && amount != null &&
        Math.abs(qty * tp - amount) > Math.max(1.5, amount * 0.02)) {
      flags.push(`amount mismatch: qty*tp=${r2(qty * tp)} vs printed ${amount} — check invoice`);
    }
    if (amount == null && qty != null && tp != null) { amount = r2(qty * tp); flags.push('amount derived from qty*tp (cell missing)'); }
    if (qty == null) flags.push('qty missing — check invoice');
    if (tp == null) flags.push('tp missing — check invoice');
    if (colByKey.batch && !batch) flags.push('batch missing — check invoice');
    if (colByKey.expiry && !expiry) flags.push('expiry missing — check invoice');
    if (!colByKey.expiry && !expiry) flags.push('expiry not printed on this invoice');
    const pctToAmt = (pct, amt) => (amt != null && amt > 0) ? amt
      : (pct > 0 && amount != null ? r2(amount * pct / 100) : 0);
    const gst = pctToAmt(byKey.gst_pct, byKey.gst);
    const further = pctToAmt(byKey.further_pct, byKey.further);
    let discAmt = byKey.disc_amt || 0;
    let discPct = byKey.disc_pct ?? null;
    {
      const gross0 = qty > 0 && tp > 0 ? qty * tp : amount;
      const taxAdv = gst + further + (byKey.add_gst || 0) + (byKey.adv || 0) - (byKey.wht || 0);
      if (discPct > 0 && !(discAmt > 0)) { // mixed Discount column
        const v = discPct;
        const amtFits = amount != null && byKey.net != null &&
          Math.abs(amount - v + taxAdv - byKey.net) <= 1.5;
        const pctFits = v <= 100 && amount != null && byKey.net != null &&
          Math.abs(amount * (1 - v / 100) + taxAdv - byKey.net) <= 1.5;
        if (v > 100 || (amtFits && !pctFits)) {
          discAmt = v; discPct = 0;
          flags.push(`discount ${v} read as Rs amount (mixed Discount column) — check invoice`);
        }
      }
      if (byKey.disc_extra > 0 && amount != null) {
        const v = byKey.disc_extra;
        const amtErr = byKey.net != null ? Math.abs(amount - v + taxAdv - byKey.net) : Infinity;
        const pctErr = byKey.net != null && v <= 90
          ? Math.abs(amount * (1 - v / 100) + taxAdv - byKey.net) : Infinity;
        if (pctErr <= 1.5 && pctErr < amtErr) {
          if (!discPct) discPct = v;
          flags.push(`scheme/allowance ${v} read as discount % — check invoice`);
        } else {
          discAmt = r2(discAmt + v);
          if (amtErr > 1.5) flags.push(`scheme/allowance ${v} ambiguous (% or amount) — read as discount amount on this product, check invoice`);
        }
      }
      if (discPct > 0 && !(discAmt > 0) && gross0 > 0) discAmt = r2(gross0 * discPct / 100);
      else if (discAmt > 0 && discPct > 0 && gross0 > 0 &&
          Math.abs(gross0 * discPct / 100 - discAmt) > 0.011) {
        flags.push(`discount % and amount disagree (${discPct}% vs ${discAmt}) — amount kept on product row, check invoice`);
        discPct = discAmt / gross0 * 100;
      } else if (discAmt > 0 && gross0 > 0 && !(discPct > 0)) discPct = discAmt / gross0 * 100;
    }
    let net = byKey.net ?? null;
    // Amount cell replaced by net (double discount): qty x tp is
    // gross, printed amount equals net after discount.
    if (qty > 0 && tp > 0 && amount != null && net != null && discAmt > 0 &&
        Math.abs(amount - net) <= 1.5 && Math.abs(qty * tp - amount) > 1.5 &&
        Math.abs(qty * tp - discAmt + gst + further + (byKey.add_gst || 0) +
          (byKey.adv || 0) - (byKey.wht || 0) - net) <= 1.5) {
      flags.push(`amount repaired to qty*tp gross (${amount} -> ${r2(qty * tp)}), net cell had leaked into amount — check invoice`);
      amount = r2(qty * tp);
    }
    // Grand total leaked into last row amount.
    if (qty > 0 && tp > 0 && amount != null && state.printed.grand != null &&
        Math.abs(amount - state.printed.grand) <= 1.5 && amount > qty * tp * 1.5) {
      flags.push(`amount was printed grand total — repaired to qty*tp (${amount} -> ${r2(qty * tp)}) — check invoice`);
      amount = r2(qty * tp);
      if (net != null && Math.abs(net - state.printed.grand) <= 1.5) net = null;
    }
    if (net == null && amount != null) {
      net = r2(amount - discAmt + gst + further + (byKey.add_gst || 0) + (byKey.adv || 0) - (byKey.wht || 0));
      flags.push('net derived from amount+taxes (cell missing)');
    }
    rows.push({
      invoice_name: name, brand: state.brand || null,
      special_prices: [...specials, ...(byKey.special != null ? [byKey.special] : [])].filter((v) => tp == null || (v > 0 && v < tp)),
      bonus_candidates: [],
      bonus_deal: raw.deal ? { buy: Number(raw.deal[1]), free: Number(raw.deal[2]), context: /deal|scheme|bonus|free|offer/i.test(raw.lines.map((l) => l.text).join(' ')) } : null,
      pack: null,
      mrp: byKey.mrp ?? null, tp, qty,
      bonus: byKey.bonus != null && Number.isInteger(byKey.bonus) ? byKey.bonus : 0,
      batch, expiry, amount,
      disc_pct: discPct ?? 0,
      disc_amt: discAmt,
      gst, gst_pct: byKey.gst_pct ?? null,
      further, further_pct: byKey.further_pct ?? null,
      add_gst: byKey.add_gst || 0,
      adv: byKey.adv ?? (byKey.adv_pct > 0 && amount != null ? r2(amount * byKey.adv_pct / 100) : null),
      adv_pct: byKey.adv_pct ?? null,
      wht: byKey.wht ?? null,
      net,
      conf: Math.min(...raw.lines.map((l) => l.conf ?? 0.8)),
      flags,
    });
  }
  if (!rows.length) return false;
  state.rows.push(...rows);
  state.warnings.push('supplier layout inferred from headers/geometry/arithmetic — review every row');
  return true;
}

module.exports = { parseAgnosticPage, conceptForText, parseExpiry };
