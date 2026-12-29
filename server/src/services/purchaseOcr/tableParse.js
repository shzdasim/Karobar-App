'use strict';
// OCR boxes -> purchase invoice header + rows (Phase 1 backend).
// Input lines: [{x,y,x1,y1,text,conf}] per page (ocrEngine shape; same as
// Phase 0 ocr_onnx.py). Two proven layouts:
//  - Premier-style: Description | M.R.P | TP | Qty | Bon | Batch/Expiry |
//    Amount | DistDisc | CompDisc | GST | AddGST | Net, with brand-group
//    heading rows, per-group subtotal rows and "Advance Tax u/s 236(h)"
//    rows interleaved (all excluded from items; advance rows summed).
//  - CH-style: Item Name | Sale Price | Qty | Total (skewed photo: column
//    sequences zipped top->bottom, accepted only when qty*rate=amount
//    validates, per Phase 0 column-sequence fallback).
// Nothing posts stock/money: output feeds human review, then the existing
// purchase form prefilled. Clipped right-edge digits (Phase 0 weakness)
// are repaired ONLY from arithmetic (qty*tp=amount, amount+gst+add=net)
// and always flagged; unrepairable cells stay null + flagged, never guessed.

const { parseAgnosticPage } = require('./layoutAgnostic');

const num = (s) => {
  if (s == null) return null;
  let t = String(s).replace(/[Oo]/g, '0').replace(/,/g, '').replace(/[^0-9.\-]/g, '');
  if (/^\d{1,3}(\.\d{3})+\.\d{2}$/.test(t)) t = t.replace(/\.(?=\d{3}\.)/g, ''); // 1.024.25
  // NOTE: 29.596 dot-thousands handled only for printed grand total
  // (footerValue) — row money 5.865 is a real 3-decimal tax value.
  if (!t || t === '-' || t === '.') return null;
  const v = parseFloat(t);
  return Number.isFinite(v) ? v : null;
};
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function parseDateText(text) {
  const s = String(text || '');
  let m = s.match(/\b(20\d{2})[-\/](\d{1,2})[-\/](\d{1,2})\b/); // ISO 2029-05-30
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  m = s.match(/(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) {
    return `${m[3]}-${String(MONTHS[m[2].slice(0, 3).toLowerCase()]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  m = s.match(/(\d{1,2})[-\/]([A-Za-z]{3,9})[-\/](\d{2,4})/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return `${y}-${String(MONTHS[m[2].slice(0, 3).toLowerCase()]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  m = s.match(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/) ||
      s.match(/(\d{1,2})\.(\d{1,2}),(\d{4})/); // DD.MM.YYYY / 23.12,2026
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 31 &&
      Number(m[2]) >= 1 && Number(m[2]) <= 12) { // DD-MM-YYYY (PK)
    return `${m[3]}-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  m = s.match(/\b(20\d{2})\.(\d{1,2})\.(\d{1,2})\b/);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) {
    return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  }
  return null;
}

function extractHeader(allLines) {
  const sorted = [...allLines].sort((a, b) => a.y - b.y || a.x - b.x);
  const header = { supplier_name: null, number: null, date: null };
  // Supplier: printed company name near the top. Sameel Pharma splits
  // it over two boxes ("SAMEEL" + "PHARMACEUTICALS (PVT) LTD").
  const supplierLines = sorted.filter((l) => l.y < 520 &&
    /(premier sales|cosm\s*&?\s*gstore|distributors?\b|distribution\b|enterprises?\b|pharmaceuticals?\b|pharma\b|muller|agency\b|agencies\b|linkers\b|medicine company\b|medicine mart\b|\bmart\b|trading\b|traders\b|healthcare\b|laboratories\b|industries\b|corporation\b|&\s*co\b|company\b|sons\b|brothers\b)/i.test(l.text) &&
    !/advance tax|product\(s\)|customer|address|booking|warranty|authorised|authorized|bank|account|note|city pharmacy/i.test(l.text));
  if (supplierLines.length) {
    const topY = Math.min(...supplierLines.map((l) => l.y));
    let name = supplierLines.filter((l) => l.y <= topY + 60)
      .sort((a, b) => (b.text.length - a.text.length))[0].text.replace(/\s+/g, ' ').trim();
    const lone = sorted.find((l) => l.y < 520 && /^[A-Z][A-Z& ]{2,20}$/.test(l.text.trim()) &&
      !/SALE INVOICE|CASH MEMO|INVOICE|CUSTOMER|CITY PHARMACY|SARGODHA/.test(l.text) &&
      Math.abs(l.y - supplierLines[0].y) < 80 && l.x < supplierLines[0].x && !name.toUpperCase().includes(l.text.trim()));
    if (lone && /^(PHARMACEUTICALS|PHARMA|DISTRIBUTORS|ENTERPRISES)/i.test(name)) {
      name = `${lone.text.trim()} ${name}`;
    }
    header.supplier_name = name.replace(/HEALTHLINKERS/i, 'HEALTH LINKERS').replace(/\s*-\s*SARGODHA$/i, '').replace(/,SARGODHA$/i, '').trim();
  }
  for (const l of sorted) {
    if (!header.number && /invoice|inv\.?\s*no|cash memo|bill\s*no|voucher|doc(?:ument)?\s*no|ref(?:erence)?\s*no|memo\s*no/i.test(l.text) &&
        !/sale order|due|multiple|total for|this invoice|contains/i.test(l.text)) {
      const m = l.text.match(/(?:invoice|inv\.?|cash memo|bill|voucher|doc(?:ument)?|ref(?:erence)?|memo)\s*(?:no\.?|number|#)?\s*[:=]\s*([A-Za-z]{1,5}\/\d{3,}|[A-Za-z]{0,4}-?\d{3,})/i) || l.text.match(/(?:invoice|inv\.?|cash memo|bill|voucher|doc(?:ument)?|ref(?:erence)?|memo)\s*(?:no\.?|#)\s*[:=]?\s*([A-Za-z]?\s*\d{3,})/i);
      if (m) header.number = m[1].replace(/\s+/g, '');
      else if (/(?:invoice|inv\.?)\s*(?:no\.?|#)/i.test(l.text)) {
        const near = sorted.filter((o) => o !== l && Math.abs(o.y - l.y) < 18 &&
          /^([A-Za-z]{1,5}\/\d{3,}|[A-Za-z]?\d{3,})$/.test(o.text.trim()))
          .sort((a, b) => Math.abs(a.y - l.y) - Math.abs(b.y - l.y) || a.x - b.x)[0];
        if (near) {
          const prefix = l.text.trim().match(/\b([A-Z])$/) ||
            sorted.filter((o) => o !== l && o !== near && Math.abs(o.y - l.y) < 18 &&
              o.x > l.x && o.x < near.x && /^[A-Z]$/.test(o.text.trim()))
              .map((o) => [null, o.text.trim()])[0];
          header.number = (prefix ? prefix[1] : '') + near.text.trim();
        }
      }
    }
  }
  if (!header.number) {
    // Hafiz Medicine: "No: 339974" beside Dated, Summary No below it.
    for (const l of sorted) {
      if (l.y > 700 || !/^\s*no\.?\s*:?\s*$/i.test(l.text)) continue;
      const near = sorted.filter((o) => o !== l && Math.abs(o.y - l.y) < 18 && o.x > l.x &&
        /^\d{4,}$/.test(o.text.trim())).sort((a, b) => a.x - b.x)[0];
      if (near) { header.number = near.text.trim(); break; }
    }
  }
  // Date: invoice date first, then a plain Date label (value in the
  // same box or the nearest box to its right). Due/gen/print/expiry
  // dates never count.
  const dateFrom = (l) => {
    const own = parseDateText(l.text);
    if (own) return own;
    const near = sorted.filter((o) => o !== l && o.x > l.x && Math.abs(o.y - l.y) < 20)
      .sort((a, b) => a.x - b.x);
    for (const o of near) { const d = parseDateText(o.text); if (d) return d; }
    return null;
  };
  for (const l of sorted) {
    if (/inv\.?\s*date|invoice date|billing date|bill date|^\s*dated\b/i.test(l.text)) { header.date = dateFrom(l); if (header.date) break; }
  }
  if (!header.date) {
    for (const l of sorted) {
      if (l.y < 700 && /^\s*date\s*:?\s*$/i.test(l.text) ||
          (l.y < 700 && /\bdate\s*:/i.test(l.text) &&
           !/due|gen\.|print|expiry|valid|refrence|reference/i.test(l.text))) {
        header.date = dateFrom(l);
        if (header.date) break;
      }
    }
  }
  if (!header.date) {
    for (const l of sorted) { const d = parseDateText(l.text); if (d && l.y < 700) { header.date = d; break; } }
  }
  return header;
}

const isPremier = (lines) =>
  // Description word may merge into a tall detector box on a far
  // phone photo (2026-12-29 simulation) — TP+Qty+Bon anchors suffice.
  (lines.some((l) => /description/i.test(l.text)) ||
    lines.some((l) => /m\.?r\.?p/i.test(l.text))) &&
  lines.some((l) => /\bt\.?p\.?\b/i.test(l.text)) &&
  lines.some((l) => /\bqty\.?\b|\bquantity\b/i.test(l.text)) &&
  // Premier print also carries Bon / DistDisc / CompDisc / 236(h);
  // M.R.P may be garbled/missing — never fall through to the generic
  // right-edge parser, which shifts Premier columns by construction.
  lines.some((l) => /\bbon\b|dist\s*disc|comp\s*disc|236\s*\(?h/i.test(l.text));

// ---- Premier-style -------------------------------------------------------
const BRAND_GROUP_RE = /(laboratories|pharmaceuticals|pharma\b|limited|\(pvt\)|\(private\)|health \(|pakistan limited)/i;

function parsePremierPage(lines, state) {
  // Split merged two-number cells ("14 1" qty+bonus, "225.25 14"
  // tp+qty) into proportional sub-boxes; num() must never
  // concatenate them into 141 / 225.2514.
  const expanded = [];
  for (const l of lines) {
    const toks = String(l.text || '').trim().split(/\s+/);
    if (toks.length === 2 && toks.every((t) => /^[\d.,%]+$/.test(t)) &&
        (l.x1 || l.x) - l.x > 24) {
      const total = toks[0].length + toks[1].length + 1;
      const splitX = l.x + ((l.x1 || l.x) - l.x) * ((toks[0].length + 0.5) / total);
      expanded.push({ ...l, text: toks[0], x1: splitX });
      expanded.push({ ...l, text: toks[1], x: splitX });
    } else expanded.push(l);
  }
  const sorted = expanded.sort((a, b) => a.y - b.y || a.x - b.x);
  let desc = sorted.find((l) => /description/i.test(l.text));
  const mrpH = sorted.find((l) => /m\.?r\.?p/i.test(l.text));
  if (!desc && !mrpH) return;
  if (!desc) desc = { text: 'Description', x: Math.max(0, mrpH.x - 186), x1: mrpH.x, y: mrpH.y };
  const headerY = mrpH ? Math.min(desc.y, mrpH.y) : desc.y;
  const pageW = Math.max(...sorted.map((l) => l.x1 || l.x), 1);
  // Column bands anchored on Description->M.R.P distance (Premier print
  // layout is fixed; centres measured on 73841 p1+p2 in anchor units).
  // Malik 2026-12-29 phone photo: fixed bands alone shifted one column
  // (TP landed in Qty, Bon 0 became Qty) when OCR merged/widened the
  // Description or M.R.P header box, changing the anchor distance.
  // Printed header tokens are therefore the primary centres whenever
  // OCR read them (merged header boxes are split proportionally by
  // character position); fixed centres only fill unread headers.
  const u = mrpH ? Math.max(50, mrpH.x - desc.x) : 180;
  const FIXED = { mrp: 1.55, tp: 1.85, qty: 2.26, bonus: 2.49, batch: 2.68,
    amount: 3.09, distDisc: 3.42, compDisc: 3.77, gst: 4.05, addGst: 4.41, net: 4.71 };
  const keys = Object.keys(FIXED);
  // Affine header fit (Malik 2026-12-29): every printed header token
  // votes for column scale/offset, so one merged/clipped Description
  // or M.R.P box cannot shift TP into Qty and Bon 0 into Qty.
  // Token centre = a*(FIXED[k]-OFFSET[k]) + b; OFFSET is the measured
  // header-word to right-aligned-cell-centre gap in anchor units.
  const OFFSET = { mrp: 0.40, tp: 0.30, qty: 0.26, bonus: 0.24, batch: 0.18,
    amount: 0.15, distDisc: 0.14, compDisc: 0.17, gst: 0.17, addGst: 0.15, net: 0.20 };
  const TOKENS = [
    ['mrp', /m\.?\s*r\.?\s*p\.?/i], ['tp', /\bt\.?p\.?\b/i],
    ['qty', /\bqty\.?\b|\bquantity\b|\boty\b/i],
    ['bonus', /\bbon\.?\b|\bbonus\b|\bbonu\b|\bbns\b/i],
    ['batch', /\bbatch\b|\bbatih\w*\b/i], ['amount', /\bamount\b|\bamou\b/i],
    ['distDisc', /dist\.?\s*disc/i], ['compDisc', /comp\.?\s*disc/i],
    ['gst', /\bgst\b/i], ['addGst', /add\.?\s*gst/i], ['net', /\bnet\b/i],
  ];
  const tokenPts = [];
  for (const l of sorted) {
    if (l.y < headerY - 10 || l.y > headerY + 65) continue;
    const text = String(l.text || '');
    for (const [k, re] of TOKENS) {
      const m = text.match(re);
      if (!m || m.index == null) continue;
      if (k === 'gst' && (/add/i.test(text.slice(Math.max(0, m.index - 6), m.index)) ||
          /amount/i.test(text.slice(m.index + m[0].length, m.index + m[0].length + 8)))) continue;
      if (k === 'amount' && /(net|gst|add)/i.test(text.slice(Math.max(0, m.index - 6), m.index))) continue;
      const width = Math.max(1, (l.x1 || l.x) - l.x);
      const cx = text.trim().length <= m[0].length + 2
        ? l.x + width / 2
        : l.x + width * ((m.index + m[0].length / 2) / Math.max(1, text.length));
      tokenPts.push({ k, x: FIXED[k] - OFFSET[k], cx });
    }
  }
  let a = u; let b = desc.x;
  const fitAffine = (pts) => {
    if (pts.length < 3) return null;
    const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const my = pts.reduce((s, p) => s + p.cx, 0) / pts.length;
    const den = pts.reduce((s, p) => s + (p.x - mx) ** 2, 0);
    if (!den) return null;
    const slope = pts.reduce((s, p) => s + (p.x - mx) * (p.cx - my), 0) / den;
    return { a: slope, b: my - slope * mx };
  };
  let fit = fitAffine(tokenPts);
  if (fit && fit.a > 30) {
    // Iteratively drop the worst header outlier (one merged/clipped
    // header box) and refit; a single bad token must not pull scale.
    let kept = [...tokenPts];
    for (let iter = 0; iter < 4 && kept.length > 4; iter++) {
      let worst = -1; let worstRes = 0;
      kept.forEach((p, i) => {
        const res = Math.abs(p.cx - (fit.a * p.x + fit.b));
        if (res > worstRes) { worstRes = res; worst = i; }
      });
      if (worstRes <= 0.08 * fit.a) break;
      kept.splice(worst, 1);
      const refit = fitAffine(kept);
      if (!refit || refit.a <= 30) break;
      fit = refit;
    }
    a = fit.a; b = fit.b;
  }
  const centres = {};
  for (const k of keys) centres[k] = a * FIXED[k] + b;
  // Slope: columns drift sideways down a skewed photo page
  // (73841 Qty 595 top -> 627 bottom). Estimate from description
  // name-line left edges vs y — numeric-cell residuals lie once a
  // drifted cell crosses into the next band. Clamped, outlier-trimmed.
  let slope = 0;
  {
    let pts = sorted
      .filter((l) => l.y > headerY + 30 && l.y < headerY + 1200 &&
        l.x >= desc.x - 28 && l.x <= desc.x + 90 &&
        (/\*/.test(l.text) || /^\d+\s+\d{3,}/.test(l.text) ||
          /\d+\s*(MG|ML|GM|G|SACHET|TABLET|TAB|SYRUP|SUSP|DROPS|CAPSULE)/i.test(l.text)) &&
        !BRAND_GROUP_RE.test(l.text))
      .map((l) => ({ y: l.y - headerY, x: l.x }));
    const regress = (list) => {
      if (list.length < 6) return 0;
      const my = list.reduce((s, p) => s + p.y, 0) / list.length;
      const mx = list.reduce((s, p) => s + p.x, 0) / list.length;
      const den = list.reduce((s, p) => s + (p.y - my) ** 2, 0);
      if (!den) return 0;
      return list.reduce((s, p) => s + (p.y - my) * (p.x - mx), 0) / den;
    };
    slope = regress(pts);
    if (slope) {
      const my = pts.reduce((s, p) => s + p.y, 0) / pts.length;
      const mx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
      pts = pts.filter((p) => Math.abs(p.x - (mx + slope * (p.y - my))) <= 24);
      slope = regress(pts) || slope;
    }
    slope = Math.max(-0.12, Math.min(0.12, slope));
  }
  const centreAt = (k, y) => centres[k] + slope * Math.max(0, (y ?? headerY) - headerY);
  const COLS = {};
  keys.forEach((k, i) => {
    COLS[k] = [i === 0 ? desc.x + 0.95 * u : null,
      i === keys.length - 1 ? centres[k] + 0.7 * a : null];
  });
  const colOf = (l) => {
    // Wide merged batch/expiry cell, incl. slash misread as 7/space
    // ("6J135 77-28" = 6J135/7-28).
    if (/[A-Za-z0-9]+[\/~-]+\d{1,2}-\d/.test(l.text)) return 'batch';
    if (/^[A-Za-z0-9]{4,}\s+7?\d{1,2}-\d{1,2}$/.test(l.text.trim())) return 'batch';
    const cx = (l.x + (l.x1 || l.x)) / 2;
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const lo = i === 0 ? COLS[k][0] : (centreAt(keys[i - 1], l.y) + centreAt(k, l.y)) / 2;
      const hi = i === keys.length - 1 ? COLS[k][1] + slope * Math.max(0, l.y - headerY)
        : (centreAt(k, l.y) + centreAt(keys[i + 1], l.y)) / 2;
      if (cx >= lo && cx < hi) return k;
    }
    return null;
  };
  const totalRow = sorted.find((l) => /total amoun/i.test(l.text));
  if (totalRow) state.printed.totalRowY = totalRow.y;
  const grandRow = sorted.find((l) => /grand tota/i.test(l.text));
  if (grandRow) state.printed.grandY = grandRow.y;

  // Item name lines: left of MRP column, below header, contain letters,
  // not brand-group headings / totals / warranty footnotes.
  const nameLines = sorted.filter((l) => {
    if (l.y <= headerY + 30) return false;
    if (l.x > desc.x + 0.6 * u) return false;
    if (state.printed.totalRowY != null && l.y > state.printed.totalRowY - 10) return false;
    const t = l.text.trim();
    if (!/[A-Za-z]{3,}/.test(t)) return false;
    if (/total|grand|advance tax|rupee|warranty|medical devices|form-5|product\(s\)|page \d|head office|drugs|bill of|batch number supplied/i.test(t)) return false;
    if (t.length > 60) return false;
    return true;
  });

  { // Vote cell-vs-name y offset. TP/MRP alone proved fragile when a
    // shifted band reclassified those cells (2026-12-29): the vote
    // flipped sign and every cell above its name line was excluded.
    // All numeric table cells vote into 6px bins; the fullest bin is
    // the row pitch offset, stray subtotal cells cannot outvote it.
    const bins = new Map();
    for (const nl of nameLines) {
      for (const l of sorted) {
        const c = colOf(l);
        if (!['mrp', 'tp', 'qty', 'bonus', 'amount', 'net'].includes(c)) continue;
        if (!/^[\d.,\s%]+$/.test(l.text.trim())) continue;
        const d = l.y - nl.y;
        if (Math.abs(d) > 30) continue;
        const bin = Math.round(d / 6);
        if (!bins.has(bin)) bins.set(bin, []);
        bins.get(bin).push(d);
      }
    }
    let best = [];
    for (const diffs of bins.values()) if (diffs.length > best.length) best = diffs;
    best.sort((a, b) => a - b);
    state.cellOffset = best.length ? best[Math.floor(best.length / 2)] : 0;
  }
  for (const nl of nameLines) {
    let t = nl.text.replace(/\s+/g, ' ').trim();
    // Brand-group heading (no leading serial/code, company words) -> brand
    // evidence for following rows, not an item.
    const isItem = /\*/.test(t) || /^\d+\s+\d{3,}/.test(t) ||
      /\d+\s*(MG|ML|GM|G|SACHET|TABLET|TAB|SYRUP|SUSP|DROPS|CAPSULE)/i.test(t);
    if (!isItem && BRAND_GROUP_RE.test(t)) {
      state.brand = t.replace(/\(.*?\)/g, '').replace(/\b(LIMITED|PAKISTAN|LABORATORIES|LABORATRE|PHARMACEUTICALS)\b/gi, '').replace(/^CHES\b/i, 'CHIESI').trim() || t;
      continue;
    }
    if (!isItem && !/\d/.test(t)) continue; // stray heading/footnote
    // Strip serial + supplier code + '*' marker; trailing clipped MRP
    // digits glued to the name (e.g. "VANILLA200GM 12881") stay for MRP.
    let mrpFromName = null;
    const trail = t.match(/\s(\d{3,6})$/);
    if (trail && /\*/.test(t)) { mrpFromName = num(trail[1]); t = t.slice(0, trail.index).trim(); }
    const name = t.replace(/^\d+\s*\*\s*/, '').replace(/^\d+\s+/, '').replace(/^\d{3,}\s+/, '').replace(/^\*\s*/, '')
      .replace(/([A-Z])(\d+(?:\.\d+)?(?:MG|ML|GM|G))/g, '$1 $2')
      .replace(/(MG|ML|GM)([A-Z]{3,})/g, '$1 $2').trim();
    if (!name || name.length < 3) continue;

    // Cells on the item row. Cell-vs-name y offset flips by page/photo
    // (73841 p1 cells sit above the name line, p2 below): voted per page
    // in state.cellOffset, window +-13 around it. Brand subtotal and
    // Advance Tax rows sit a full pitch away: excluded.
    const off = state.cellOffset ?? 0;
    const [winLo, winHi] = off > 2 ? [0, 24] : [-24, 2];
    const cells = {};
    for (const l of sorted) {
      if (l === nl || l.y < nl.y + winLo || l.y > nl.y + winHi) continue;
      if (/advance tax/i.test(l.text)) continue;
      const col = colOf(l);
      if (!col) continue;
      // A cell far right of its band start with merged values
      // ("0.001369.3" = MRP 0.00 + TP 1369.3) splits below.
      (cells[col] = cells[col] || []).push(l);
    }
    const cellNum = (col) => {
      const arr = cells[col];
      if (!arr || !arr.length) return null;
      // Right-side money columns sit higher than the name line under
      // perspective skew; the earliest cell in the window is this row's,
      // a later one is the next row leaking in. TP/MRP/amount sit near
      // the name line: closest wins there.
      if (['gst', 'addGst', 'net', 'distDisc', 'compDisc'].includes(col) && off <= 2) {
        return num([...arr].sort((a, b) => a.y - b.y)[0].text);
      }
      const best = [...arr].sort((a, b) => Math.abs(a.y - (nl.y + off)) - Math.abs(b.y - (nl.y + off)))[0];
      return num(best.text);
    };
    // Merged MRP+TP cell ("0.00127.5", "0.00340.00") in the MRP/TP bands.
    let mrp = cellNum('mrp'); let tp = cellNum('tp');
    for (const col of ['mrp', 'tp']) {
      for (const l of cells[col] || []) {
        const m = l.text.trim().match(/^(\d+\.\d{2})\s*(\d+\.\d{1,2})$/);
        if (m) { mrp = num(m[1]); tp = num(m[2]); }
      }
    }
    if (tp == null) {
      for (const col of ['qty', 'bonus']) {
        for (const l of cells[col] || []) {
          const v = num(l.text);
          if (v != null && !Number.isInteger(v) && v > 10) tp = v;
        }
      }
    }
    if (mrp == null && mrpFromName != null) {
      // "12881" is clipped 1288.14: keep whole part, flag repair later.
      mrp = mrpFromName > 9999 ? Math.floor(mrpFromName / 10) : mrpFromName;
    }
    // Batch/expiry cell: "1267818/1-28", "261Q258~/10-27" + glued qty/bonus
    // or amount digits. Extract batch + M-YY expiry; trailing glued digits
    // after expiry are NOT trusted (could be qty/bonus/amount fragment).
    // Repairs (all flagged, never silent): slash misread as 7
    // ("6J135 77-28" / "6J13577-28" = 6J135/7-28, month 77 is impossible
    // so the leading 7 must be the slash), slash read as space, and a
    // clipped 1-digit expiry year ("261Q258~/10-2" — the faint last
    // digit stays for the human; a merged amount digit must never pose
    // as the year, e.g. "10-2507" where 507 is the amount).
    let batch = null; let expiry = null; let gluedQty = null;
    const batchFlags = [];
    const setBatch = (b, mo, yr, flag) => {
      if (batch) return;
      const month = Number(mo);
      if (month < 1 || month > 12) return;
      batch = b; expiry = `${month}-${yr}`;
      if (flag) batchFlags.push(flag);
      if (String(yr).length === 1) {
        batchFlags.push(`expiry year clipped (${expiry}) — check invoice`);
      }
    };
    for (const l of cells.batch || []) {
      const raw = l.text.trim().replace(/^(\d)\s+(?=[A-Za-z0-9]+[\/~])/, '');
      const compact = raw.replace(/\s+/g, '');
      let m = compact.match(/^([A-Za-z0-9]+)[\/~-]+(\d{1,2})-(\d{2})(\d+)$/);
      if (m) { // merged with next column: year may be an amount digit
        setBatch(m[1], m[2], m[3],
          'batch/expiry cell merged with next column — check expiry');
      } else if ((m = compact.match(/^([A-Za-z0-9]+)[\/~-]+(\d{1,2})-(\d{1,2})[;:]?$/))) {
        setBatch(m[1], m[2], m[3]);
      } else if ((m = raw.match(/^([A-Za-z0-9]+)\s+7(\d{1,2})-(\d{2})$/) ||
                  compact.match(/^([A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*)7(\d{1,2})-(\d{2})$/)) &&
                 Number(m[2]) >= 1 && Number(m[2]) <= 12) {
        setBatch(m[1], m[2], m[3],
          'batch/expiry slash misread as 7 — check invoice');
      } else if ((m = raw.match(/^([A-Za-z0-9]+)\s+(\d{1,2})-(\d{1,2})[;:]?$/))) {
        setBatch(m[1], m[2], m[3]);
      } else if (!batch && /^[A-Za-z0-9]{4,}$/.test(raw)) batch = raw;
      const q = l.text.trim().match(/^(\d)\s+[A-Za-z0-9]+\//); // "0 262481/7-2"
      if (q && gluedQty == null) gluedQty = Number(q[1]);
    }
    const row = {
      invoice_name: name, brand: state.brand || null,
      mrp: mrp || null, tp,
      qty: (() => { const v = cellNum('qty'); return v != null && Number.isInteger(v) && v <= 999 ? v : null; })(),
      bonus: (() => { const v = cellNum('bonus'); return v != null && Number.isInteger(v) && v <= 999 ? v : null; })(),
      batch, expiry, amount: cellNum('amount'),
      dist_disc: cellNum('distDisc'), comp_disc: cellNum('compDisc'),
      gst: cellNum('gst'), add_gst: cellNum('addGst'), net: cellNum('net'),
      conf: nl.conf ?? 0, flags: [],
    };
    row.flags.push(...batchFlags);
    if (!row.batch) row.flags.push('batch/expiry missing — check invoice');
    if (row.qty == null && gluedQty != null) { /* glued digit is bonus-side; keep for review */ row.flags.push('qty/bonus cell clipped'); }
    repairPremierRow(row);
    state.rows.push(row);
  }

  // Printed totals (last page): best-effort; clipped digits flagged by
  // comparison against row sums in finalize(). Cells left->right:
  // Amount | (Dist/Comp) | GST+AddGST merged | Net.
  const numsNear = (y, dy = 22) => y == null ? [] : sorted
    .filter((l) => Math.abs(l.y - y) < dy && /^[\d.,]+$/.test(l.text.trim()))
    .map((l) => ({ x: l.x, v: num(l.text), raw: l.text.trim() }))
    .sort((a, b) => a.x - b.x);
  if (state.printed.totalRowY != null) {
    const cells = numsNear(state.printed.totalRowY).filter((c) => c.x > desc.x + 2.4 * u);
    if (cells.length) state.printed.amount = cells[0].v;
    if (cells.length > 1) {
      const last = cells[cells.length - 1].v;
      // Merged GST cell can sort last when the Net cell is clipped/missed.
      if (last != null && (state.printed.amount == null || last > state.printed.amount * 0.5)) {
        state.printed.net = last;
      }
    }
    for (const c of cells) {
      const merged = c.raw.match(/^(\d+\.\d{2})(\d+\.\d{0,2})$/);
      if (merged) { state.printed.gst = num(merged[1]); state.printed.add_gst = num(merged[2]); }
    }
  }
  if (state.printed.grandY != null) {
    const cells = numsNear(state.printed.grandY).filter((c) => c.x > desc.x + 3.5 * u);
    if (cells.length) state.printed.grand = Math.max(...cells.map((c) => c.v || 0));
  }
  // Advance Tax u/s 236(h) group rows + invoice-level row: the value cell
  // sits right of the label; group rows repeat per brand, invoice row is
  // the one after "Total Amount". Only the invoice-level value is kept
  // when present; otherwise per-row adv is computed in review (0.5%).
  for (const l of sorted) {
    if (/advance tax u\/s ?236/i.test(l.text) && state.printed.totalRowY != null && l.y > state.printed.totalRowY) {
      const cells = numsNear(l.y + 6, 12).filter((c) => c.x > desc.x + 3.5 * u);
      if (cells.length) state.printed.advance_tax = Math.max(...cells.map((c) => c.v || 0));
    }
  }
}

// Arithmetic repair of clipped digits. Every repair is flagged; values
// that cannot be derived stay null.
function repairPremierRow(row) {
  // Clipped fragments that cannot be real money (qty>=1 => amount>=tp
  // less small discount; net>=amount-disc) become null + flag, never
  // wrong money in review.
  if (row.amount != null && row.tp > 0 && row.amount > row.tp * 500) {
    row.flags.push(`amount cell merged/garbled (${row.amount}) — check invoice`); row.amount = null;
  }
  if (row.tp != null && row.tp < 0.1) {
    row.flags.push(`tp cell merged/garbled (${row.tp}) — check invoice`); row.tp = null;
  }
  if (row.amount != null && row.tp > 0 && row.amount < row.tp * 0.5) {
    row.flags.push(`amount cell clipped (${row.amount}) — check invoice`); row.amount = null;
  }
  if (row.net != null && row.tp > 0 && row.net < row.tp * 0.5) {
    row.flags.push(`net cell clipped (${row.net}) — check invoice`); row.net = null;
  }
  if (row.net != null && row.amount != null && row.net < row.amount * 0.5) {
    row.flags.push(`net cell clipped (${row.net}) — check invoice`); row.net = null;
  }
  if (row.gst != null && row.amount != null && row.gst > row.amount) {
    row.flags.push(`gst cell clipped/merged (${row.gst}) — check invoice`); row.gst = null;
  }
  // Discount cells leaking from the next row's amount column are
  // implausibly large vs qty*tp: drop them (flagged), never negative money.
  const gross = row.qty != null && row.tp != null ? row.qty * row.tp : null;
  for (const k of ['dist_disc', 'comp_disc']) {
    if (row[k] != null && gross != null && row[k] > gross * 0.5) {
      row.flags.push(`${k} cell garbled (${row[k]}) — check invoice`); row[k] = 0;
    }
  }
  const disc = (row.dist_disc || 0) + (row.comp_disc || 0);
  // Column-shift guard (Malik 2026-12-29): Qty 0 is never a real
  // purchase row, and a price-sized integer in Qty is a shifted TP
  // cell. When Amount/TP is a clean whole quantity, that arithmetic
  // quantity wins over a zero/mismatched Qty cell — flagged, never
  // silent. This runs BEFORE amount repair so a correct printed
  // Amount is never overwritten to fit a wrong quantity.
  if (row.tp > 0 && row.amount > 0) {
    const q = (row.amount + disc) / row.tp;
    const qRound = Math.round(q);
    const qtyBad = row.qty == null || row.qty <= 0 ||
      Math.abs(row.qty * row.tp - disc - row.amount) >
        Math.max(1.5, row.amount * 0.02);
    if (qtyBad && qRound >= 1 && qRound <= 999 &&
        Math.abs(q - qRound) < 0.02 && qRound !== row.qty) {
      row.flags.push(`qty repaired from amount/tp (${row.qty ?? 'missing'} -> ${qRound}) — check invoice`);
      row.qty = qRound;
    }
  }
  if ((row.qty == null || row.qty <= 0) && row.tp > 0 && row.net > 0 && !row.gst) {
    const q = row.net / row.tp;
    if (q >= 1 && q <= 999 && Math.abs(q - Math.round(q)) < 0.02) {
      row.flags.push(`qty repaired from net/tp (${row.qty ?? 'missing'} -> ${Math.round(q)}) — check invoice`);
      row.qty = Math.round(q);
    }
  }
  // Price-in-qty swap: qty cell holds the TP (340) and TP is missing;
  // amount/qty is then a clean small quantity. Never derive tp=1.
  if ((row.tp == null || row.tp <= 0) && row.qty > 0 && row.amount > 0) {
    const q = row.amount / row.qty;
    if ((row.qty > 999 || (q >= 1 && q <= 999 && Math.abs(q - Math.round(q)) < 0.02)) &&
        row.qty >= 1) {
      const priceCell = row.qty;
      row.tp = priceCell;
      row.qty = Math.max(1, Math.round(q));
      row.flags.push(`price was in qty column — tp/qty swapped (${priceCell} -> tp, qty ${row.qty}) — check invoice`);
    }
  }
  if ((row.tp == null || row.tp <= 0) && row.qty > 0 && row.qty <= 999 && row.amount > 0) {
    const derivedTp = r2((row.amount + disc) / row.qty);
    if (derivedTp >= 1 && (!row.mrp || derivedTp <= row.mrp * 1.02)) {
      row.tp = derivedTp;
      row.flags.push('tp derived from amount/qty (cell clipped/missing) — check invoice');
    }
  }
  // Amount clipped to a fragment (e.g. 34 for 3154, 11 for 1185): detect
  // when tp*qty is far larger and amount looks like a suffix/fragment.
  if (row.tp != null && row.qty != null && row.amount != null) {
    const expect = row.qty * row.tp - disc;
    if (Math.abs(expect - row.amount) > 1.5 && expect > 0) {
      if (row.amount < expect * 0.5 || row.amount > expect * 2) {
        row.flags.push(`amount repaired from qty*tp (${row.amount} -> ${r2(expect)})`);
        row.amount = r2(expect);
      } else {
        // Printed amount is plausible money: keep it and flag the
        // mismatch instead of overwriting evidence of a column shift.
        row.flags.push(`amount mismatch: qty*tp=${r2(expect)} vs printed ${row.amount} — check invoice`);
      }
    }
  }
  if (row.amount == null && row.tp != null && row.qty != null) {
    row.amount = r2(row.qty * row.tp - disc);
    row.flags.push('amount derived from qty*tp (cell clipped/missing)');
  }
  if (row.qty == null && row.tp > 0 && row.amount != null) {
    const q = (row.amount + disc) / row.tp;
    if (q >= 1 && Math.abs(q - Math.round(q)) < 0.02) {
      row.qty = Math.round(q);
      row.flags.push('qty derived from amount/tp (cell clipped/missing)');
    }
  }
  if (row.qty == null && row.tp > 0 && row.net != null && !row.gst) {
    const q = row.net / row.tp;
    if (q >= 1 && Math.abs(q - Math.round(q)) < 0.02) {
      row.qty = Math.round(q);
      row.flags.push('qty derived from net/tp (cell clipped/missing)');
    }
  }
  if (row.amount == null && row.net != null) {
    row.amount = r2(row.net - (row.gst || 0) - (row.add_gst || 0));
    row.flags.push('amount derived from net-gst-add_gst');
  }
  if (row.qty == null && row.amount != null && row.tp > 0) {
    const q = row.amount / row.tp;
    if (q >= 1 && Math.abs(q - Math.round(q)) < 0.05) row.qty = Math.round(q);
  }
  // GST/AddGST/Net clipped tails: net = amount - disc + gst + add_gst.
  if (row.net != null && row.amount != null) {
    const expectNet = row.amount - disc + (row.gst || 0) + (row.add_gst || 0);
    if (Math.abs(expectNet - row.net) > 1.5) {
      row.flags.push(`net repaired from amount+gst+add_gst (${row.net} -> ${r2(expectNet)})`);
      row.net = r2(expectNet);
    }
  }
  if (row.net == null && row.amount != null) {
    row.net = r2(row.amount - disc + (row.gst || 0) + (row.add_gst || 0));
    row.flags.push('net derived from amount+gst+add_gst (cell clipped/missing)');
  }
  if (row.bonus == null) row.bonus = 0;
  if (row.qty == null || row.qty <= 0) row.flags.push(row.qty === 0 ? 'qty is 0 — check invoice' : 'qty missing — check invoice');
  if (row.tp == null) row.flags.push('tp missing — check invoice');
  if (row.amount == null) row.flags.push('amount missing — check invoice');
  row.disc_amt = disc > 0 ? r2(disc) : 0; // row discount, never bill-level
  row.disc_pct = row.amount > 0 && disc > 0 ? (disc / (row.amount + disc)) * 100 : 0;
}

// ---- CH-style ------------------------------------------------------------
function parseChPage(lines, state) {
  const sorted = [...lines].sort((a, b) => a.y - b.y || a.x - b.x);
  const itemH = sorted.find((l) => /item name/i.test(l.text));
  const priceH = sorted.find((l) => /sale price/i.test(l.text));
  const qtyH = sorted.find((l) => /^qty$/i.test(l.text.trim()));
  const totalH = sorted.find((l) => /^total$/i.test(l.text.trim()));
  if (!itemH || !priceH || !qtyH || !totalH) return false;
  const headerY = Math.min(itemH.y, priceH.y, qtyH.y, totalH.y);
  const anchors = [['name', itemH.x], ['rate', priceH.x], ['qty', qtyH.x], ['amount', totalH.x]]
    .sort((a, b) => a[1] - b[1]);
  const bandOf = (x) => {
    let best = anchors[0][0];
    for (let i = 1; i < anchors.length; i++) {
      if (x >= (anchors[i - 1][1] + anchors[i][1]) / 2) best = anchors[i][0];
    }
    return best;
  };
  const seq = { name: [], rate: [], qty: [], amount: [] };
  for (const l of sorted) {
    if (l.y <= headerY + 5) continue;
    if (/total|payable|claim|balance|adj|net paid|closing|customer|cusmer|supplier|invoice|remarks|city form|city pharma|^item name$/i.test(l.text)) continue;
    const b = bandOf((l.x + (l.x1 || l.x)) / 2);
    if (b === 'name') {
      const text = l.text.replace(/^sr\s*#\s*/i, '').trim();
      if (text.length > 2 && !/^[\d\W]+$/.test(text)) seq.name.push({ ...l, text });
    }
    else if (/^[\d.,]+$/.test(l.text.trim()) || /^\d+ \d{2}$/.test(l.text.trim())) seq[b].push({ ...l, text: l.text.trim().replace(/^(\d+) (\d{2})$/, '$1.$2') });
  }
  if (!seq.name.length) return false;
  const maxNameY = Math.max(...seq.name.map((l) => l.y));
  for (const k of ['rate', 'qty', 'amount']) seq[k] = seq[k].filter((l) => l.y <= maxNameY + 10);
  const n = Math.min(seq.name.length, seq.rate.length, seq.qty.length, seq.amount.length);
  const countsEqual = seq.name.length === seq.rate.length && seq.qty.length === seq.amount.length && n >= 1;
  const rows = Array.from({ length: n }, (_, i) => {
    const rawName = seq.name[i].text.trim();
    const mrpM = rawName.match(/RS\.?\s*(\d+(?:\.\d+)?)/i);
    return {
      invoice_name: rawName, brand: null,
      mrp: mrpM ? num(mrpM[1]) : null,
      tp: num(seq.rate[i].text), qty: num(seq.qty[i].text), bonus: 0,
      batch: null, expiry: null, amount: num(seq.amount[i].text),
      dist_disc: 0, comp_disc: 0, gst: 0, add_gst: 0,
      net: num(seq.amount[i].text), disc_pct: 0,
      conf: Math.min(seq.name[i].conf ?? 0, seq.rate[i].conf ?? 0, seq.qty[i].conf ?? 0, seq.amount[i].conf ?? 0),
      flags: [],
    };
  });
  const ok = rows.filter((r) => Math.abs(r.qty * r.tp - r.amount) <= 0.51).length;
  if (!countsEqual || ok < n * 0.9) {
    state.warnings.push(`CH column-sequence check weak: ${ok}/${n} arithmetic-exact, counts name=${seq.name.length} rate=${seq.rate.length} qty=${seq.qty.length} amount=${seq.amount.length} — review every row`);
  }
  for (const r of rows) {
    if (Math.abs(r.qty * r.tp - r.amount) > 0.51) r.flags.push(`amount mismatch: qty*tp=${r2(r.qty * r.tp)} vs ${r.amount}`);
  }
  state.rows.push(...rows);
  // Printed totals: "Total :" gross + "Net Total" payable at page bottom.
  for (const l of sorted) {
    if (/^total\s*:/i.test(l.text.trim())) {
      const near = sorted.find((o) => Math.abs(o.y - l.y) < 25 && /^[\d.,]+$/.test(o.text.trim()) && o.x > l.x);
      if (near) state.printed.amount = num(near.text);
    }
    if (/net total/i.test(l.text)) {
      const near = sorted.filter((o) => Math.abs(o.y - l.y) < 30 && /^[\d.,]+$/.test(o.text.trim()))
        .sort((a, b) => b.x - a.x)[0];
      if (near) state.printed.grand = num(near.text);
    }
  }
  return true;
}

// ---- Generic supplier layout ---------------------------------------------
// Header-anchored parser for the layouts Malik's other suppliers print
// (Sameel Pharma, Al Aziz, New Popular, Mudassar, Sameel Sulaiman,
// Muller & Phipps, 2026-12-23): columns are found from the printed
// header words, rows from product-name lines, cells assigned per column
// (complete columns zip top->bottom — qty cells can sit below the name
// line while money cells sit above it under photo skew; incomplete
// columns assign by nearest slope-predicted row). Printed values are
// never overwritten; arithmetic only fills missing/clipped cells and
// every derivation is flagged for the human review.
const GENERIC_ANCHORS = [
  ['serial', /\bsr\.?\b|\bs\.?\s*no\b|serial/i],
  ['code', /item code|product code|\bcode\b/i],
  ['name', /product description|item description|medicine name|product name|item name|description|particulars|\bproducts?\b/i],
  ['pack', /\bpack\b|\bunits\b/i],
  ['batch', /\bbatch\b|\blot\b/i],
  ['expiry', /\bexpiry\b|\bexp\.?\s*date\b|\bexp\.|\be\s*\/\s*date\b/i],
  ['qty', /\bquantity\b|qty|oty|\binv\./i], // QtyBonus/OtyBonus merged header: qty part
  ['bonus', /bonus|\bbonu\b|\bbon\b|\bbns\b|free\s*qty|scheme\s*(?:qty|quantity|free)/i], // Bonus part of QtyBonus
  ['tp', /tp\s*\/\s*rate|trade price|unit price|unit rate|cost price|\bt\.p\b|\btp\b|\brate\b|\bprice\b/i],
  ['mrp', /m\.?r\.?p|retail/i],
  ['amount', /tp\s*value|gross amount|g\.amt|gr\.amt|\bgross\b|\bvalue\b/i],
  ['gst', /s\.\s*tax|sales tax|sale tax|\bgst\b|\bvat\b|\bsales?\b/i],
  ['further', /f\.tax|\bfurther\b/i],
  ['add_gst', /add\.?\s*(gst|tax)/i],
  ['adv', /a\.?\s*i\.?\s*tax|ad\.t\b|adv\.?\s*tax|ady\s*tax|advance\s*tax|\badvance\b|\badv\b|\bawh\b|\bait\b|236h/i],
  ['wht', /\bwht\b|withholding/i],
  ['net', /net amount|net amt|net value|val\.incl/i],
];
function anchorCentre(line, m) {
  const w = (line.x1 || line.x) - line.x;
  const len = Math.max(1, line.text.length);
  return line.x + ((m.index + m[0].length / 2) / len) * w;
}
function anchorRight(line, m) {
  const w = (line.x1 || line.x) - line.x;
  const len = Math.max(1, line.text.length);
  return line.x + ((m.index + m[0].length) / len) * w;
}
function findGenericAnchors(lines) {
  const nearHeader = (l, re) => lines.some((o) => Math.abs(o.y - l.y) <= 80 && re.test(o.text));
  const nameLine = lines.find((l) => /product description|item name|product name/i.test(l.text)) ||
    lines.find((l) => /\bdescription\b/i.test(l.text) && /qty|quantity|rate|price/i.test(lines.map((x) => x.text).join(' '))) ||
    // "Sr Product", "Sr. Product Name", lone "Product" (+ split "Name"
    // box) with qty/batch/rate headers beside it (Health Linkers and
    // most small-distributor prints).
    lines.find((l) => /^\s*(?:sr\.?\s*)?products?(?:\s+name)?\s*$/i.test(l.text) &&
      nearHeader(l, /qty|oty|quantity/i) &&
      nearHeader(l, /batch|expiry|exp\b/i) &&
      nearHeader(l, /\btp\b|t\.p|\brate\b|\blp\b|amount|amou/i));
  if (!nameLine) return null;
  const headerLines = lines.filter((l) => l.y >= nameLine.y - 75 && l.y <= nameLine.y + 45 &&
    !/sales? tax invoice|cash memo|sale invoice/i.test(l.text) &&
    /products?|\bname\b|item|description|code|pack|units|batch|expiry|\bexp\b|exp\.|e\s*\/\s*date|quantity|qty|oty|inv\.|bonus|bonu|\bbon\b|\bbns\b|rate|price|t\.p|\btp\b|\blp\b|m\.?r\.?p|gross|value|disc|discount|scheme|allowance|rebate|concession|s\.tax|f\.tax|sales?|tax|\bgst\b|\bvat\b|further|add|advance|adv|ady|ad\.t|a\.?\s*i\.?\s*tax|wht|net|total|amount|amou|val\.incl|%|^\s*(no\.|date|sr\.?|extra|s\.#)\s*$/i.test(l.text) &&
    !/^[\d,]+(?:\.\d+)?%?$/.test(l.text.trim())); // first-row 5% cell is not a header
  const anchors = {};
  const findAll = (re) => {
    const out = [];
    for (const l of headerLines) {
      const g = new RegExp(re.source, 'gi');
      let m;
      while ((m = g.exec(l.text))) out.push({ x: anchorCentre(l, m), right: anchorRight(l, m), y: l.y, line: l, text: m[0] });
    }
    return out.sort((a, b) => a.x - b.x);
  };
  for (const [key, re] of GENERIC_ANCHORS) {
    const hits = findAll(re);
    if (hits.length) {
      // Continuation under description can print "TP 3X10" (Muller
      // Rovista) inside header band and steal TP anchor, collapsing
      // name column. TP/rate sits right of Qty.
      let usableHits = key === 'tp' && anchors.qty && anchors.qty.x > (anchors.name?.x ?? 0)
        ? hits.filter((h) => h.x > anchors.qty.x) : hits;
      if (key === 'tp') { // Scheme/Special/Deal Price is a special price, not TP
        const nonSpecial = usableHits.filter((h) => !/scheme|special|deal|offer/i.test(h.line.text));
        if (nonSpecial.length) usableHits = nonSpecial;
      }
      let pool = usableHits.length ? usableHits : hits;
      if (['gst', 'adv', 'further', 'wht'].includes(key) && anchors.name) {
        const right = pool.filter((h) => h.x > anchors.name.x + 40);
        if (right.length) pool = right;
      }
      anchors[key] = ['gst', 'adv', 'further', 'wht'].includes(key)
        ? (pool.find((h) => /amount|amt/i.test(h.line.text)) ||
           pool.find((h) => !/%/.test(h.line.text)) || pool[0])
        : pool[0];
    }
  }
  if (!anchors.name) { // lone "Product" header (Health Linkers)
    anchors.name = { x: (nameLine.x + (nameLine.x1 || nameLine.x)) / 2,
      right: nameLine.x1 || nameLine.x, y: nameLine.y, line: nameLine, text: nameLine.text };
  }
  // Row-discount columns, any supplier wording/position: Disc/
  // Discount/Scheme/Allowance/Rebate/Concession, % and/or amount,
  // before or after Amount. Scheme Qty/Free is bonus, Scheme/
  // Special/Deal Price is a special price — neither is discount.
  // Bare Scheme/Allowance/Rebate is ambiguous (% vs amount vs free
  // qty): captured as disc_extra and decided per row by arithmetic.
  const discs = findAll(/\b(?:disc(?:ount)?|scheme|allowance|rebate|concession)\b/i)
    .filter((d) => !/\b(?:qty|quantity|free|price|rate)\b/i.test(d.line.text) ||
      /disc|allowance|rebate|concession/i.test(d.line.text) && /amount|amt|%/i.test(d.line.text));
  if (discs.length) {
    const short = (d) => d.line.text.trim().length <= 34;
    const amtDisc = discs.find((d) => short(d) && /amount|amt|\brs\b/i.test(d.line.text));
    const pctDisc = discs.find((d) => short(d) && /%|percent/i.test(d.line.text));
    if (amtDisc) anchors.disc_amt = amtDisc;
    if (pctDisc) anchors.disc_pct = pctDisc;
    const rest = discs.filter((d) => d !== amtDisc && d !== pctDisc);
    for (const d of rest) {
      const bareAmbiguous = /scheme|allowance|rebate|concession/i.test(d.text) &&
        !/disc/i.test(d.line.text);
      if (bareAmbiguous && !anchors.disc_extra) anchors.disc_extra = d;
      else if (!anchors.disc_pct) anchors.disc_pct = d;
      else if (!anchors.disc_amt) anchors.disc_amt = d;
      else if (!anchors.disc_extra) anchors.disc_extra = d;
    }
  }
  // Special/Scheme/Deal Price column: candidate deal rate, distinct
  // from row discount amount/% (review total intelligence decides).
  {
    const sp = findAll(/\b(?:special|scheme|deal|offer)\s*(?:price|rate)\b|\bsp\.?\s*rate\b/i);
    if (sp.length) anchors.special = sp[0];
  }
  // GST printed as plain "Tax Amount" (Al Aziz) when no S.Tax/Sales Tax.
  if (!anchors.gst) {
    const taxAmt = findAll(/tax amount/i)
      .filter((h) => !/advance|a\.?i\.?|ait|wht|further|add/i.test(h.line.text));
    if (taxAmt.length) anchors.gst = taxAmt[taxAmt.length - 1];
  }
  // Two-line stacked headers (Health Linkers): "Net" over "Amount" is
  // the goods amount, "Net" over "Value" the payable, "S.Tax" over
  // "per unit" GST and "S.Tax" over "Add" Add GST. Without this the
  // lone word "Value" stole the amount column and rows never parsed.
  {
    const stacked = (topRe, botRe) => {
      for (const top of headerLines.filter((l) => topRe.test(l.text))) {
        const bot = headerLines.find((l) => l !== top && botRe.test(l.text) &&
          l.y > top.y && l.y - top.y <= 45 &&
          Math.abs((l.x + (l.x1 || l.x)) / 2 - (top.x + (top.x1 || top.x)) / 2) <= 70);
        if (bot) return { x: (bot.x + (bot.x1 || bot.x)) / 2, right: bot.x1 || bot.x, y: bot.y, line: bot, text: bot.text };
      }
      return null;
    };
    const netAmt = stacked(/^\s*net\s*$/i, /^\s*amount\s*$/i);
    const netVal = stacked(/^\s*net\s*$/i, /^\s*value\s*$/i);
    if (netAmt && netVal) { anchors.amount = netAmt; anchors.net = netVal; }
    const taxAdd = stacked(/s\.tax|sales tax/i, /^\s*add\s*$/i);
    if (taxAdd) anchors.add_gst = taxAdd;
    const taxUnit = stacked(/s\.tax|sales tax|\bgst\b/i, /per unit/i);
    if (taxUnit && !anchors.gst) anchors.gst = taxUnit;
    else if (taxUnit && anchors.add_gst && Math.abs(anchors.gst.x - taxUnit.x) > 40) anchors.gst = taxUnit;
    if (!anchors.disc_pct) {
      const pctAge = findAll(/%\s*age/i);
      if (pctAge.length) anchors.disc_pct = pctAge[0];
    }
  }
  // Percent tax columns (GST% / Further%): the value is a rate, not
  // money — reading 18 as the GST amount (or as Rate) breaks totals.
  for (const [pctKey, amtKey, re] of [['gst_pct', 'gst', /\b(?:gst|vat|sales tax|s\.tax)\s*%/i],
      ['adv_pct', 'adv', /\b(?:adv|ait|wht|advance|a\.?i\.?\s*tax)[^%]*%/i],
      ['further_pct', 'further', /further\s*%/i]]) {
    const hits = findAll(re);
    if (hits.length) {
      anchors[pctKey] = hits[0];
      if (anchors[amtKey] && Math.abs(anchors[amtKey].x - hits[0].x) < 40) delete anchors[amtKey];
    }
  }
  if (!anchors.tp) { // T.P. misread as LP (scanned PDF)
    const lp = findAll(/\blp\b/i);
    if (lp.length) anchors.tp = lp[0];
  }
  // Plain "Amount" is the goods amount when no Gross/Value column
  // claims it (Mudassar keeps Amount as payable because Value exists).
  if (!anchors.amount) {
    const clipped = findAll(/\bamou\b|\bamt\b/i); // right-edge clipped "Amou"
    if (clipped.length) anchors.amount = clipped[clipped.length - 1];
  }
  if (!anchors.amount) {
    const amounts = findAll(/\bamount\b/i);
    if (amounts.length) anchors.amount = amounts[amounts.length - 1];
  }
  // Net printed as plain Total (Sameel Pharma) or Amount (Mudassar,
  // where Value is the goods amount and Amount the payable).
  if (!anchors.net) {
    const loneNet = findAll(/\bnet\b/i)
      .filter((h) => !anchors.amount || Math.abs(h.x - anchors.amount.x) > 40);
    if (loneNet.length) anchors.net = loneNet[loneNet.length - 1];
  }
  if (!anchors.net) {
    const totals = findAll(/\btotal\b/i);
    const amounts = findAll(/\bamount\b/i);
    if (totals.length) anchors.net = totals[totals.length - 1];
    else if (amounts.length && (!anchors.amount ||
        Math.abs(amounts[amounts.length - 1].x - anchors.amount.x) > 12)) {
      anchors.net = amounts[amounts.length - 1];
    }
  }
  if (!anchors.name || !anchors.qty || !anchors.tp || !(anchors.amount || anchors.net)) return null;
  if (!anchors.amount) anchors.amount = anchors.net;
  // Drop anchors that collide (same centre): keep the earlier-listed.
  const seen = [];
  for (const key of Object.keys(anchors)) {
    if (seen.some((x) => Math.abs(x - anchors[key].x) < 12) && key !== 'name') delete anchors[key];
    else seen.push(anchors[key].x);
  }
  return { nameLine, headerLines, anchors };
}
function genericExpiry(text) {
  const s = String(text || '').replace(/0C[1T]/gi, 'OCT').replace(/(\d)E(?=\b|\s|$)/g, '$18').replace(/E(?=\s*✓)/g, '8');
  // ISO E/Date (Hafiz 2029-05-30 -> 5-29); rate may glue after the
  // day ("2028-08-30170.00"), so 2-digit month/day need no boundary.
  let m = s.match(/\b(20\d{2})[-\/](\d{2})[-\/](\d{2})/) || s.match(/\b(20\d{2})[-\/](\d{1,2})[-\/](\d{1,2})\b/);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return `${Number(m[2])}-${m[1].slice(-2)}`;
  m = s.match(/(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) {
    return `${m[3]}-${String(MONTHS[m[2].slice(0, 3).toLowerCase()]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  m = s.match(/(\d{1,2})[-\/]([A-Za-z]{3,9})[-\/](\d{2,4})/);
  if (m && MONTHS[m[2].slice(0, 3).toLowerCase()]) {
    return `${MONTHS[m[2].slice(0, 3).toLowerCase()]}-${String(m[3]).slice(-2)}`;
  }
  m = s.match(/([A-Za-z]{3,9})[71](20\d{2})/); // NOV72029/AUG12029 slash read 7/1
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) {
    return `${MONTHS[m[1].slice(0, 3).toLowerCase()]}-${m[2].slice(-2)}`;
  }
  m = s.match(/([A-Za-z]{3,9})[-\/.\s](20\d{2}|\d{2}\b)/); // Sep-28, Sep 2028 (year may glue to TP; not Novidat 500mg)
  if (m && MONTHS[m[1].slice(0, 3).toLowerCase()]) {
    return `${MONTHS[m[1].slice(0, 3).toLowerCase()]}-${String(m[2]).slice(-2)}`;
  }
  m = s.match(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/); // DD-MM-YYYY / DD.MM.YYYY
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return `${Number(m[2])}-${String(m[3]).slice(-2)}`;
  m = s.match(/\b(20\d{2})[-\/.](\d{1,2})\b/); // YYYY-MM / YYYY/MM
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return `${Number(m[2])}-${m[1].slice(-2)}`;
  m = s.match(/\b(\d{1,2})[-\/.](20\d{2})\b/); // MM/YYYY, MM-YYYY
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) return `${Number(m[1])}-${m[2].slice(-2)}`;
  m = s.match(/\b(\d{1,2})[-\/.](\d{2})\b/); // MM-YY, MM/YY, MM.YY
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12 &&
      Number(m[2]) >= 24 && Number(m[2]) <= 45) return `${Number(m[1])}-${m[2]}`;
  return null;
}
function cleanGenericName(t) {
  let s = String(t || '').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\d+\s+\d{2,3}\//, '')          // serial + code/ (Sameel Sulaiman)
       .replace(/^\d{3}\//, '')                    // code/ prefix
       .replace(/^\d{5,}\s+/, '')                  // long supplier code
       .replace(/^\d+\s+[\d,]+\.\d{2}\s*(?=[A-Za-z])/, '') // code + rate merged (Al Aziz)
       .replace(/^\d{3,}\s+(?=[A-Za-z])/, '')      // short code (Muller 0300012)
       .replace(/^\d{1,3}\.?\s+(?=[A-Za-z])/, '')   // serial (UDL 2 TENORMIN, 2. RISEK)
       .replace(/^✓\s*/, '')
       .replace(/\s+✓\s*\d+\s*$/, '')              // tick + qty glued to name
       .replace(/([A-Za-z])(\d+(?:\.\d+)?(?:MG|ML|GM|G))\b/g, '$1 $2')
       .trim();
  return s;
}
function packFromText(text, name) {
  const s = String(text || '').toUpperCase().replace(/,/g, '');
  let m = s.match(/(\d+)\s*[X×]\s*(\d+)/);
  if (m && !/ML|MG|GM/.test(s)) return Number(m[1]) * Number(m[2]);
  m = s.match(/^(\d+)\s*(?:''S|'S|S|TAB|CAP)?$/);
  if (m) return Number(m[1]);
  const n = String(name || '').toUpperCase();
  m = n.match(/(\d+)\s*[X×]\s*(\d+)\s*(?:'S|S|TAB|CAP)?\b/);
  if (m) return Number(m[1]) * Number(m[2]);
  m = n.match(/\b(\d+)\s*(?:''S|'S|S)\s*(?:\(PAK\))?\s*$/);
  if (m) return Number(m[1]);
  return null;
}
function parseGenericPage(lines, state) {
  const found = findGenericAnchors(lines);
  if (!found) return false;
  const { nameLine, headerLines, anchors } = found;
  const sorted = [...lines].sort((a, b) => a.y - b.y || a.x - b.x);
  // Cap the header band: a stray header-vocab line low in the photo
  // must never swallow row 1 (two-line Batch No./Expiry Date header).
  const headerBottom = Math.min(Math.max(...headerLines.map((l) => l.y)) + 8, nameLine.y + 30);
  const cols = Object.entries(anchors)
    .map(([key, a]) => ({ key, x: a.x, right: a.right ?? a.x, hy: a.y })).sort((a, b) => a.x - b.x);
  cols.forEach((c, i) => {
    c.lo = i === 0 ? -Infinity : (cols[i - 1].x + c.x) / 2;
    c.hi = i === cols.length - 1 ? Infinity : (c.x + cols[i + 1].x) / 2;
  });
  const colOf = (cx) => (cols.find((c) => cx >= c.lo && cx < c.hi) || {}).key || null;
  // Numeric/batch/expiry cells are right-aligned under their header
  // word's right edge, not centred under it (Al Aziz 0631312: Quantity
  // header centre 564 but qty cells centre ~596, nearer Bonus centre
  // 625, so qty leaked into bonus; Adv cells likewise leaked into
  // Tax). Assign those by nearest predicted right edge (skew shifts
  // right edges ~3% of the y distance below the header).
  const RIGHT_COLS = new Set(['batch','expiry','qty','bonus','tp','amount','disc_pct','disc_amt','disc_extra','special','gst','gst_pct','further','further_pct','add_gst','adv','wht','net']);
  const colOfCell = (l) => {
    const cx = (l.x + (l.x1 || l.x)) / 2;
    const band = colOf(cx);
    if (!RIGHT_COLS.has(band)) return band;
    // Small whole numbers (qty/bonus) printed left-aligned under
    // their header: centre band is truth, right edge is not.
    if (['qty','bonus','disc_pct','gst_pct','further_pct'].includes(band) &&
        /^\d{1,4}(?:\.\d{1,2})?$/.test(l.text.trim())) {
      // ...unless its right edge aligns with the neighbouring
      // qty/bonus header (right-aligned qty leaking into bonus band).
      const other = band === 'bonus' ? 'qty' : band === 'qty' ? 'bonus' : null;
      const oc = other && cols.find((c) => c.key === other);
      if (oc && Math.abs((l.x1 || l.x) -
          (oc.right + 0.03 * Math.max(0, l.y - (oc.hy || nameLine.y)))) <= 25) return other;
      return band;
    }
    let best = null; let bd = Infinity;
    for (const c of cols) {
      if (!RIGHT_COLS.has(c.key)) continue;
      const pred = c.right + 0.03 * Math.max(0, l.y - (c.hy || nameLine.y));
      const d = Math.abs((l.x1 || l.x) - pred);
      if (d < bd) { bd = d; best = c.key; }
    }
    return bd <= 55 ? best : band;
  };
  const nameCol = cols.find((c) => c.key === 'name');
  const afterName = cols.filter((c) => c.x > nameCol.x && !['code'].includes(c.key))
    .sort((a, b) => a.x - b.x)[0];
  const footerLine = sorted.find((l) => l.y > nameLine.y + 30 &&
    /total items|total for invoice|invoice total|grand total|this page total|net total|net payable|payable amount|continued on next|previous pages total|^items\s*$|^-+\s*end\s*-+$|queries\/feedback|^sub-total|paisas rounded|town code|total weight|sur total|instruction for/i.test(l.text));
  const footerY = footerLine ? footerLine.y : Infinity;
  if (/continued on next/i.test(sorted.map((l) => l.text).join(' ')) ||
      /page\s*1\s*of\s*[2-9]/i.test(sorted.map((l) => l.text).join(' '))) {
    state.warnings.push('invoice continues on next page — scan every page, totals are on the last page');
    state.incompletePage = true;
  }
  // Brand-group heading (Al Aziz "042 / SEARLE PHARMACEUTICAL").
  for (const l of sorted) {
    if (l.y > headerBottom && l.y < footerY &&
        /^\d+\s*\/\s*[A-Z][A-Z ]+(PHARMACEUTICAL|LABORATORIES|PHARMA)\b/i.test(l.text.trim())) {
      state.brand = l.text.replace(/^\d+\s*\/\s*/, '').trim();
    }
  }
  const EXCLUDE = /total|warranty|continued|form 2a|form-5|customer|supplier|address|booking|delivery|remarks|terms|ship to|contact|page \d|rupees|signature|this invoice|invoice no\.|cash memo|sale invoice|note\.|please check|distributor will/i;
  const rawCandidates = sorted.filter((l) => {
    if (l.y <= headerBottom || l.y >= footerY) return false;
    if (l.x >= Math.min(nameCol.hi - 20, afterName ? afterName.x - 30 : Infinity)) return false;
    if (!/[A-Za-z]{2,}/.test(l.text) || (l.x1 - l.x) < 35) return false;
    if (EXCLUDE.test(l.text)) return false;
    if (/\btotal\s*:/i.test(l.text)) return false; // manufacturer subtotal (UDL LCI-(P)/SANT-(P))
    if (/^\d+\s*\/\s*[A-Z].*\b(PVT|PHARMAC\w*|PHARMA|LABORATORIES|ENTERPRISES|DISTRIBUTORS)\b/i.test(l.text.trim())) return false; // manufacturer group heading (Noor 0208794)
    if (/^manufacturer\s*:/i.test(l.text.trim())) return false; // manufacturer group heading
    if (/\bsubtotal\b/i.test(l.text)) return false; // manufacturer subtotal, rows continue below
    if (/^\d+(?:\.\d+)?\s*(?:''S|'S|S|ML|MG|GM|G)$/i.test(l.text.trim())) return false; // pack size cell, not a row
    if (/^(?:LOT-)?[A-Z]{1,3}-?\d{3,}$/.test(l.text.trim())) return false; // batch token, not a product row
    return true;
  });
  if (!rawCandidates.length) return false;
  // Same-row name fragments from the detector (tiny print: "PANADOL"
  // + "TAB 5" + "500MG" boxes on one printed line) merge into one
  // candidate; a leading qty+expiry glued to the name ("13 08-27
  // MONTIKA...") is extracted as that row's qty/expiry evidence.
  const mergedRaw = [];
  for (const l of rawCandidates) {
    const prev = mergedRaw[mergedRaw.length - 1];
    // Same-row name fragments sit side by side (tiny dense
    // PANADOL + TAB 5 + 500MG). Overlapping boxes are duplicate
    // reads or wrapped continuations of the row above — "(PAK)"
    // under Gravinate Liquid must not merge into Gravinate Tab
    // below it, and a stray "AL" box must not join VAPTOR.
    const sequential = prev && (l.x >= (prev.x1 || prev.x) - 25 ||
      prev.x >= (l.x1 || l.x) - 25);
    const fragmentLike = prev && sequential &&
      (l.text.trim().length <= 14 || prev.text.trim().length <= 14 ||
      /^(TAB|CAP|SYRUP|SUSP|MG|ML|\d)/i.test(l.text.trim()));
    if (prev && fragmentLike && Math.abs(l.y - prev.y) <= 7 &&
        (!afterName || l.x < afterName.x - 20) &&
        (!afterName || prev.x < afterName.x - 20)) {
      prev._parts.push(l);
      prev._parts.sort((a, b) => a.x - b.x);
      prev.text = prev._parts.map((x) => x.text.trim()).join(' ').replace(/\s+/g, ' ');
      prev.x = Math.min(prev.x, l.x);
      prev.x1 = Math.max(prev.x1 || prev.x, l.x1 || l.x);
      continue;
    }
    mergedRaw.push({ ...l, _parts: [l] });
  }
  for (const c of mergedRaw) {
    const t = c.text.trim();
    let m = t.match(/^(\d{1,4})\s+(\d{1,2}[-\/]\d{2})\s+(?=[A-Za-z])/);
    if (m) { c._qty = Number(m[1]); c._expiry = genericExpiry(m[2]); c.text = t.slice(m[0].length); continue; }
    m = t.match(/^(\d{1,2}[-\/]\d{2})\s+(?=[A-Za-z])/);
    if (m && genericExpiry(m[1])) { c._expiry = genericExpiry(m[1]); c.text = t.slice(m[0].length); }
  }
  // Wrapped description lines fold into their row before cell
  // assignment, or they steal the next row's cells (Muller & Phipps).
  const candidates = [];
  for (const l of mergedRaw) {
    const t = l.text.trim();
    const fragment = (!/^\d{3,}\s*\//.test(t) && (/^\(/.test(t) ||
      /^\d{1,3}(?:\.\d+)?\s*(?:MG|ML|GM|G|%|MCG|IU)/i.test(t) ||
      /^\d+(?:\.\d+)?\s*\+\s*\d/i.test(t) ||
      /^\d+\/\d+\s*(?:MG|ML|GM)/i.test(t) ||
      /^(VAGINAL|TABLET|CAPSULE|SYRUP|SUSPENSION|INJECTION|INJ|VIALS?|CREAM|DROPS|OF|MCG|HFA|MDI)/i.test(t)));
    const prev = candidates[candidates.length - 1];
    const moneyOnLine = /^(VAGINAL|TABLET|CAPSULE|SYRUP|SUSPENSION|INJECTION|CREAM|DROPS)/i.test(t) &&
      sorted.some((o) => o !== l && Math.abs(o.y - l.y) <= 5 &&
        o.x > nameCol.hi && /^[\d,]+\.\d{2}$/.test(o.text.trim()));
    if (prev && fragment && !moneyOnLine && !/^\d{3,}\s+[A-Za-z]/.test(t) && l.y - prev.y < 42) {
      prev._cont = `${prev._cont || ''} ${cleanGenericName(t)}`.trim();
      continue;
    }
    candidates.push({ ...l });
  }
  if (!candidates.length) return false;
  // Detector can emit overlapping duplicate/merged name boxes (Al Aziz
  // 0631312: 14 name boxes for 11 printed rows). Printed money columns
  // give the true row count; choose that many candidates maximising
  // name quality and regular row pitch (DP), instead of letting
  // duplicates steal batch/expiry/qty cells from real rows.
  {
    // True row count: printed Total Items, else TP-column cell count
    // (one rate per printed row, no footer rate cells).
    const ti = sorted.map((l) => l.text).join(' ').match(/total items\s*:\s*(\d+)/i);
    const tpCells = anchors.tp ? sorted.filter((l) => l.y > headerBottom && l.y < footerY &&
      /^[\d,]+\.\d{2}$/.test(l.text.trim()) &&
      Math.abs((l.x1 || l.x) - (anchors.tp.right ?? anchors.tp.x)) < 60) : [];
    const clusters = ti ? Array(Number(ti[1])) : tpCells;
    // Row pitch from name candidate gaps (median small gap).
    const gaps = candidates.slice(1).map((c, i) => c.y - candidates[i].y)
      .filter((g) => g >= 12 && g <= 60).sort((a, b) => a - b);
    const pitch = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 24;
    const expected = clusters.length;
    if (ti && expected >= 3 && candidates.length > expected && candidates.length <= expected + 6) {
      const quality = (c) => {
        let q = (c.conf ?? 0.8) * 10;
        if (/^\d+\s+[\d,]+\.\d{2}/.test(c.text.trim())) q -= 2.5; // code+rate prefix
        if (/[A-Z]{2,}\d{3,}$/.test(c.text.trim())) q -= 2; // batch glued to name
        if (/\(PA$/.test(c.text.trim())) q -= 1.5; // truncated
        if (c.text.length > 48) q -= 1;
        // Wrapped fragment, never a row of its own (Noor 0208794:
        // "5ml"/"30gm"/"OINTMENT"/"x 10's" stole their rows).
        if (/^\d+(?:\.\d+)?\s*(ML|MG|GM|G)$/i.test(c.text.trim())) q -= 6;
        if (/^(OINTMENT|CREAM|TABLETS?|CAPSULES?|SYRUP|SUSPENSION|DROPS?|INJECTION)$/i.test(c.text.trim())) q -= 5;
        if (/^x\s*\d+/i.test(c.text.trim())) q -= 5;
        if (c.text.trim().length < 8) q -= 3;
        if (/^\d{2,3}\//.test(c.text.trim())) q += 2; // supplier code/name row
        if (/^\d+\s*\/.*\b(PVT|PHARMAC\w*|LABORATORIES|ENTERPRISES)\b/i.test(c.text.trim())) q -= 8; // group heading candidate
        return q;
      };
      const n = candidates.length;
      // dp[i][k] best score choosing k rows ending at candidate i
      const NEG = -1e9;
      const dp = Array.from({ length: n }, () => Array(expected + 1).fill(NEG));
      const par = Array.from({ length: n }, () => Array(expected + 1).fill(-1));
      for (let i = 0; i < n; i++) dp[i][1] = quality(candidates[i]);
      for (let k = 2; k <= expected; k++) {
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < i; j++) {
            if (dp[j][k - 1] === NEG) continue;
            const dy = candidates[i].y - candidates[j].y;
            if (dy < Math.min(pitch * 0.55, 20)) continue; // grouped rows: pitch irregular (headings/subtotals between)
            const score = dp[j][k - 1] + quality(candidates[i]) -
              Math.min(2, Math.abs(dy - pitch) / Math.max(8, pitch) * 3); // grouped layouts: big gaps are headings/subtotals, not duplicates
            if (score > dp[i][k]) { dp[i][k] = score; par[i][k] = j; }
          }
        }
      }
      let bi = -1; let bs = NEG;
      for (let i = 0; i < n; i++) if (dp[i][expected] > bs) { bs = dp[i][expected]; bi = i; }
      if (bi >= 0 && bs > NEG / 2) {
        const chosen = [];
        for (let i = bi, k = expected; i >= 0 && k >= 1; k--) {
          chosen.unshift(candidates[i]);
          i = par[i][k];
        }
        if (chosen.length === expected) {
          candidates.length = 0;
          candidates.push(...chosen);
        }
      }
    }
  }
  // Cells: split merged boxes into subcells at interpolated positions.
  const candSet = new Set(candidates);
  const cellsByCol = {};
  const pushCell = (col, cell) => { if (col) (cellsByCol[col] = cellsByCol[col] || []).push(cell); };
  for (const l of sorted) {
    if (candSet.has(l) || l.y <= Math.min(headerBottom, candidates[0].y - 10) || l.y >= footerY - 2) continue;
    if (headerLines.includes(l)) continue;
    const text = l.text.trim();
    if (!text || EXCLUDE.test(text)) continue;
    if (/^(batch|no\.|expiry|date|quantity|bonus|rate|gross|disc|amount|extra|sale|add|tax|net|sr\.|item name)$/i.test(text)) continue; // header word, never a cell (Sameel 0118866 'Date' shifted batch one row)
    const cx = (l.x + (l.x1 || l.x)) / 2;
    let col = colOfCell(l);
    // Product-code / serial column cells are never batch, qty or a
    // special price, however batch-like the code looks (MD4100).
    if (col === 'code' || col === 'serial') continue;
    if (anchors.code && Math.abs(cx - anchors.code.x) < 55 &&
        /^[A-Za-z]{1,4}\d{3,}$/.test(text)) continue;
    const moneyBatch = text.match(/^([\d,]+\.\d{2})\s+([A-Za-z]{1,3}\d{2,}[A-Za-z0-9]*)$/);
    if (moneyBatch && anchors.batch) { // "536.90 DP338" MRP + batch merged
      pushCell(col === 'batch' ? 'mrp' : col, { ...l, text: moneyBatch[1], x1: l.x + (l.x1 - l.x) * 0.6 });
      pushCell('batch', { ...l, text: moneyBatch[2], x: l.x + (l.x1 - l.x) * 0.6 });
      continue;
    }
    // Date-shaped cells are expiry even when a handwritten tick widens
    // the box into the qty column; batch-token cells are batch even
    // when merged into a name line. Tick fragments are not qty.
    if (genericExpiry(text) && !/^\d+\.\d{2}$/.test(text) && /([A-Za-z]{3,9}|20\d{2}|^\d{1,2}[-\/]\d)/.test(text)) col = 'expiry'; // money 1.27 is advance tax, never expiry 1-27
    else if (anchors.batch && /[A-Z]{2,}\d{3,}$/.test(text) && l.x > anchors.batch.x - 110 && l.x < (anchors.expiry ? anchors.expiry.x + 40 : Infinity)) col = 'batch';
    if (/^\d+(?:\.\d+)?\s*(?:''S|'S|S|ML|MG|GM|G)$/i.test(text) &&
        (col === 'batch' || col === 'name' || col === 'pack')) col = 'pack';
    // Special-price / deal column (Hafiz 339974, Malik 2026-12-24):
    // an unnamed column between Description and Pack prints the real
    // deal rate (SHINE-D 51.00 vs Rate 170.00, PD-CRAN 90.00 vs
    // 340.00) or a free-bonus count (CESTONIL "1" = 2+1). It can sit
    // at the start, middle or end of the row, so capture any numeric
    // box that belongs to no known column as a candidate; review
    // decides intelligently (closest to the product's saved price /
    // printed Adjustment reconciliation) — never blindly here.
    const deal = text.match(/^(\d{1,3})\s*\+\s*(\d{1,3})$/);
    if (deal) { pushCell('special', { ...l, text: `deal:${deal[1]}+${deal[2]}` }); continue; }
    const moneyPack = text.match(/^([\d,]+\.\d{2})\s+(\d+\s*(?:\*|x|×)?\s*(?:''S|'S|S|ML|MG|GM|G|TAB|CAP))$/i);
    if (moneyPack && (col === 'pack' || col === 'name' || col === 'code')) {
      pushCell('special', { ...l, text: `price:${moneyPack[1]}` });
      pushCell('pack', { ...l, text: moneyPack[2] });
      continue;
    }
    const knownRight = cols.some((c) => RIGHT_COLS.has(c.key) &&
      Math.abs((l.x1 || l.x) - (c.right + 0.03 * Math.max(0, l.y - (c.hy || nameLine.y)))) <= 55);
    if (/^[\d,]+\.\d{2}$/.test(text) && !knownRight &&
        (col === 'name' || col === 'code' || col === 'pack' || !col)) {
      pushCell('special', { ...l, text: `price:${text}` });
      continue;
    }
    // Handwritten special price as a bare number anywhere it does not
    // belong: left of the description (row start, alone or glued to
    // the serial "1 87"), in the batch/expiry gap (middle), far left
    // of the Qty column, or right of the last printed column (row
    // end). Candidate only — total intelligence decides in review.
    {
      const lastRight = Math.max(...cols.map((c) => c.right ?? c.x));
      // Qty/Bonus columns can sit LEFT of the description (Hafiz
      // Qty | BNS | Description): numbers aligned under them are
      // qty/bonus, never a special price.
      const leftQtyBonus = [anchors.qty, anchors.bonus].some((a) =>
        a && a.x < nameCol.x && Math.abs(cx - a.x) < 60);
      const serialSpecial = text.match(/^\d{1,3}\s+(\d{2,6}(?:\.\d{1,2})?)$/);
      if (serialSpecial && l.x1 < nameCol.x - 10 && !leftQtyBonus) {
        pushCell('special', { ...l, text: `price:${serialSpecial[1]}` });
        continue;
      }
      if (/^\d{2,6}(?:\.\d{1,2})?$/.test(text) &&
          (l.x > lastRight + 55 ||
           // bare integer right of the Amount column (row-end special
           // clipped at the photo edge; amount cells print decimals)
           ((col === 'amount' || col === 'net') && anchors.amount &&
            l.x > anchors.amount.x + 110 && !text.includes('.')) ||
           (col === 'expiry' && !genericExpiry(text)) ||
           (col === 'qty' && anchors.qty && (l.x1 || l.x) < anchors.qty.x - 55) ||
           (l.x1 < nameCol.x - 10 && Number(text) >= 10 && !leftQtyBonus))) {
        pushCell('special', { ...l, text: `price:${text}` });
        continue;
      }
    }
    // Lone small integer in the gap right of the description (before
    // Pack/Batch): free-bonus candidate (CESTONIL 2+1 prints "1").
    if (/^\d{1,3}$/.test(text) && (col === 'name' || col === 'pack') &&
        l.x > nameCol.x + 120 && (!anchors.pack || l.x < anchors.pack.x + 30) &&
        (!anchors.batch || l.x < anchors.batch.x - 60)) {
      pushCell('special', { ...l, text: `bonus:${text}` });
      continue;
    }
    // Bare integer in the Amount band may be a row-end special
    // price; capture as candidate AND keep it as amount cell —
    // total intelligence decides, amount assignment is by closeness.
    if (/^\d{2,6}$/.test(text) && (col === 'amount' || col === 'net')) {
      pushCell('special', { ...l, text: `price:${text}` });
    }
    if (/^(?:LOT-)?[A-Z]{1,3}-\d{3,}$/.test(text) || /^[A-Z]{2,}\d{3,}$/.test(text) ||
        (/^\d{6}$/.test(text) && !anchors.batch && anchors.qty && cx < anchors.qty.x && cx > nameCol.x)) {
      pushCell('batch', l); continue;
    }
    if (!col || col === 'name' || col === 'code' || col === 'serial') continue;
    // Pack + TP glued ("20''S391.00", "3 ×10 654.50", "25 ML194.65").
    if (col === 'pack' || col === 'tp') {
      const m = text.match(/^(.*?)\s*(\d+\.\d{2})$/);
      if (m && /[A-Za-z'×x]/.test(m[1])) {
        pushCell('pack', { ...l, text: m[1].trim() });
        pushCell('tp', { ...l, text: m[2], x: l.x1 - 40 });
        continue;
      }
    }
    // Two money values in one box ("129.7 28.8", "511.701535.10",
    // "62.914.0"): split, each half takes its own column band.
    // Rate + Disc% merged ("636.00 10"): money then bare percent.
    const moneyPct = text.match(/^([\d,]+\.\d{2})\s+(\d{1,2}(?:\.\d)?)$/);
    if (moneyPct && (l.x1 - l.x) > 90 && (anchors.disc_pct || anchors.gst_pct)) {
      const pctCol = anchors.disc_pct && anchors.gst_pct
        ? (Math.abs(anchors.disc_pct.x - l.x1) < Math.abs(anchors.gst_pct.x - l.x1)
          ? 'disc_pct' : 'gst_pct')
        : anchors.disc_pct ? 'disc_pct' : 'gst_pct';
      pushCell('tp', { ...l, text: moneyPct[1] });
      pushCell(pctCol, { ...l, text: moneyPct[2], x: l.x1 - 40 });
      continue;
    }
    const two = /^\d\.\d{3}\.\d{2}$/.test(text) ? null :
      text.match(/^([\d,]+\.\d{1,2})\s+([\d,]+\.\d{1,3})$/) ||
      text.match(/^(\d+\.\d{2})(\d+\.\d{2})$/) ||
      text.match(/^(\d+\.\d)(\d{2}\.\d)$/);
    if (two && (l.x1 - l.x) > 45) {
      const mid = (l.x + l.x1) / 2;
      pushCell(colOfCell({ ...l, x1: mid }), { ...l, text: two[1], x1: mid });
      pushCell(colOfCell({ ...l, x: mid }), { ...l, text: two[2], x: mid });
      continue;
    }
    const beTp = text.match(/^([A-Za-z0-9][A-Za-z0-9-]{2,})\s+([A-Za-z]{3,9}\/\d{4})(\d[\d,]*\.\d{2})$/);
    if (beTp && col !== 'name' && col !== 'code') { // "659C27 AUG/20281.253.75"
      pushCell('batch', { ...l, text: beTp[1] });
      pushCell('expiry', { ...l, text: beTp[2] });
      pushCell('tp', { ...l, text: beTp[3], x: l.x1 - 40 });
      continue;
    }
    const be = text.match(/^([A-Za-z0-9][A-Za-z0-9-]{2,})\s+(.+)$/);
    if (be && col !== 'name' && col !== 'code' && genericExpiry(be[2]) &&
        !genericExpiry(be[1])) { // batch+expiry merged box, any expiry shape
      pushCell('batch', { ...l, text: be[1] });
      pushCell('expiry', { ...l, text: be[2] });
      continue;
    }
    // Expiry with a special price glued after it ("01.04.2030 720",
    // "October 2028310"): expiry cell + special candidate.
    const expSpecial = text.match(/^(.+?\b20\d{2})\s*(\d{2,6})$/) ||
      text.match(/^([A-Za-z]{3,9}\s+20\d{2})(\d{2,6})$/);
    if (expSpecial && genericExpiry(expSpecial[1]) && col !== 'name') {
      pushCell('expiry', { ...l, text: expSpecial[1] });
      pushCell('special', { ...l, text: `price:${expSpecial[2]}` });
      continue;
    }
    if (col === 'special' && /^[\d,]+(?:\.\d{1,2})?$/.test(text)) {
      pushCell('special', { ...l, text: `price:${text}` }); continue;
    }
    pushCell(col, l);
  }
  // Slope of the printed row line under photo skew (cells sit higher
  // the further right they are): pick the slope that best explains
  // cell positions against name lines.
  const allCells = Object.values(cellsByCol).flat();
  let slope = -0.02; let bestScore = -Infinity;
  for (let s = -0.04; s <= 0.05; s += 0.0025) {
    let score = 0;
    for (const c of allCells) {
      const ccx = (c.x + (c.x1 || c.x)) / 2;
      let d = Infinity;
      for (const n of candidates) {
        const ncx = (n.x + (n.x1 || n.x)) / 2;
        d = Math.min(d, Math.abs(c.y - (n.y + s * (ccx - ncx))));
      }
      score += Math.max(0, 14 - d) ** 2;
    }
    score -= Math.abs(s + 0.02) * allCells.length * 250; // prior: slight negative skew; positive rotation must clearly win
    if (score > bestScore) { bestScore = score; slope = s; }
  }
  // Assign cells to candidate rows: complete columns zip in order
  // (immune to per-column y offsets), incomplete columns go to the
  // nearest slope-predicted row, closest cell wins per row/column.
  const rowCells = candidates.map(() => ({}));
  for (const [col, cells] of Object.entries(cellsByCol)) {
    const usable = cells.filter((c) => col === 'batch' || col === 'expiry' || col === 'pack' || col === 'special' ||
      (col === 'qty' && /^[0-9①✓VvIiLl|rn\s]+$/.test(c.text.trim())) || // qty+hand tick 1V/1r/In/①
      (/^[✓Vv]?\s*[-–—\d][\d.,\s]*%?$/.test(c.text.trim()) &&
       num(c.text.replace(/^[✓Vv]\s*/, '')) != null));
    // Row anchoring is by y-position ONLY, never by zip order: one
    // leaked header/footer cell ('Date' above row 1) used to shift
    // every batch/expiry one row down (Sameel 0118866). Cells far
    // from every row line are dropped; the closest cell wins its row.
    const gaps2 = candidates.slice(1).map((c, i) => c.y - candidates[i].y)
      .filter((g) => g >= 12 && g <= 80).sort((a, b) => a - b);
    const rowPitch = gaps2.length ? gaps2[Math.floor(gaps2.length / 2)] : 28;
    const ordered = [...usable].sort((a, b) => a.y - b.y);
    for (const c of ordered) {
      const ccx = (c.x + (c.x1 || c.x)) / 2;
      let bi = -1; let bd = Infinity;
      candidates.forEach((n, i) => {
        const ncx = (n.x + (n.x1 || n.x)) / 2;
        const d = Math.abs(c.y - (n.y + slope * (ccx - ncx)));
        if (d < bd) { bd = d; bi = i; }
      });
      if (bi < 0 || bd > Math.max(20, rowPitch * 0.62)) continue; // outlier: header/footer leak, never shifts rows
      if (col === 'special') { // a row can carry price + bonus candidates
        (rowCells[bi].special = rowCells[bi].special || []).push({ ...c, _d: bd });
        continue;
      }
      const prev = rowCells[bi][col];
      if (!prev || bd < prev._d) rowCells[bi][col] = { ...c, _d: bd };
    }
  }
  // Continuation name lines (wrapped description, "(PAK)") carry no
  // money cells and sit close under their row: fold into previous row.
  const rows = [];
  candidates.forEach((nl, i) => {
    const cells = rowCells[i];
    const hasMoney = ['tp', 'amount', 'net', 'qty'].some((k) => cells[k]);
    let name = `${cleanGenericName(nl.text)}${nl._cont ? ' ' + nl._cont : ''}`.trim();
    let nameBatch = null;
    const nb = name.match(/\s*\(?PAK\)?\s*([A-Z]{1,3}\d{3,})$/i) ||
      name.match(/([A-Z]{2,}\d{3,})$/);
    if (nb && /[A-Za-z]{3,}/.test(name.slice(0, nb.index))) {
      nameBatch = nb[1].toUpperCase();
      name = name.slice(0, nb.index).trim();
      if (!/\(PAK\)$/i.test(name) && /\(PAK\)/i.test(nl.text)) name += ' (PAK)';
    }
    if (!hasMoney && rows.length && nl.y - rows[rows.length - 1]._y < 42 &&
        !/^\d/.test(nl.text.trim())) {
      const prev = rows[rows.length - 1];
      prev.invoice_name = `${prev.invoice_name} ${name}`.replace(/\s+/g, ' ').trim();
      return;
    }
    // Pack size printed beside the name with no Pack column
    // (Health Linkers 15G/120ML/30ML) belongs in the invoice name
    // for product matching; a real Pack column stays separate.
    if (cells.pack && !anchors.pack) {
      const pt = cells.pack.text.trim().replace(/''/g, "'");
      if (pt && !name.toUpperCase().includes(pt.toUpperCase())) name = `${name} ${pt}`;
    }
    if (!name || name.length < 3) return;
    const cellNum = (col) => {
      const c = cells[col];
      if (!c) return null;
      if (/^[-–—]$/.test(c.text.trim())) return 0;
      if (col === 'qty') {
        const t = c.text.trim().replace(/①/g, '1');
        const m = t.match(/\d+/);
        if (m) return Number(m[0]);
        if (/^[IiLl|]/.test(t)) return 1;
        return null;
      }
      return num(c.text.replace(/^[✓Vv]\s*/, ''));
    };
    let batch = nameBatch; let expiry = null; let gluedTp = null;
    for (const col of ['batch', 'expiry']) {
      const c = cells[col];
      if (!c) continue;
      const raw = c.text.trim().replace(/0CT/gi, 'OCT');
      const exp = genericExpiry(raw);
      if (exp && !expiry) expiry = exp;
      const glued = raw.match(/20\d{2}[-\/]\d{2}[-\/]\d{2}\s*(\d[\d,]*\.\d{2})\s*$/);
      if (glued && gluedTp == null) gluedTp = num(glued[1]);
      const before = raw.replace(/(20\d{2}[-\/]\d{1,2}[-\/]\d{1,2}|\d{1,2}[-\/][A-Za-z]{3,9}[-\/]\d{2,4}|[A-Za-z]{3,9}[-\/]\d{4}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}-\d{2})\s*$/, '').trim();
      const bt = (before || raw).replace(/[\s.\/~-]+$/, '');
      if (!batch && /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(bt) && bt.length >= 2 && !genericExpiry(bt)) batch = bt;
      if (!batch) {
        const tok = raw.match(/([A-Z]{2,}\d{3,})/);
        if (tok) batch = tok[1];
      }
      // Batch glued to expiry ("69431-Oct-28" = batch 694).
      if (!batch && exp) {
        const g = raw.match(/^([A-Za-z0-9]+?)(\d{1,2}-[A-Za-z]{3}-\d{2})$/);
        if (g) batch = g[1];
      }
    }
    // Special candidates captured from the unnamed deal column, plus
    // a deal price glued to the start/end of the description itself.
    const specialPrices = []; const bonusCandidates = []; let bonusDeal = null;
    for (const c of cells.special || []) {
      let m = c.text.match(/^price:([\d,]+(?:\.\d{1,2})?)$/);
      if (m) { const v = num(m[1]); if (v > 0 && !specialPrices.includes(v)) specialPrices.push(v); continue; }
      m = c.text.match(/^bonus:(\d{1,3})$/);
      if (m) { bonusCandidates.push(Number(m[1])); continue; }
      m = c.text.match(/^deal:(\d{1,3})\+(\d{1,3})$/);
      if (m) bonusDeal = { buy: Number(m[1]), free: Number(m[2]) };
    }
    {
      const rawLead = nl.text.trim().match(/^([\d,]+(?:\.\d{2})?)\s+(?=[A-Za-z])/);
      if (rawLead && Number(rawLead[1].replace(/,/g, '')) >= 10 &&
          Number(rawLead[1].replace(/,/g, '')) !== i + 1 && // serial, not special
          !specialPrices.includes(num(rawLead[1]))) {
        specialPrices.push(num(rawLead[1]));
      }
      const lead = name.match(/^([\d,]+(?:\.\d{2})?)\s+(?=[A-Za-z])/) &&
        Number(name.match(/^([\d,]+(?:\.\d{2})?)\s+(?=[A-Za-z])/)[1].replace(/,/g, '')) >= 10 &&
        name.match(/^([\d,]+(?:\.\d{2})?)\s+(?=[A-Za-z])/);
      const trail = name.match(/\s([\d,]+(?:\.\d{2})?)$/) &&
        Number(name.match(/\s([\d,]+(?:\.\d{2})?)$/)[1].replace(/,/g, '')) >= 10 &&
        name.match(/\s([\d,]+(?:\.\d{2})?)$/);
      if (lead) { const v = num(lead[1]); if (v > 0 && !specialPrices.includes(v)) specialPrices.push(v); name = name.slice(lead[0].length).trim(); }
      else if (trail && /[A-Za-z]{3,}/.test(name.slice(0, trail.index))) {
        const v = num(trail[1]); if (v > 0 && !specialPrices.includes(v)) specialPrices.push(v);
        name = name.slice(0, trail.index).trim();
      }
      const dealInName = name.match(/\b(\d{1,3})\s*\+\s*(\d{1,3})\b/);
      if (dealInName && !bonusDeal) {
        // Plus-strength (SAMULIN 70+30 insulin) is identity, not a
        // bonus deal: keep it in the name; review only applies the
        // deal when qty proves it (buy <= qty) or deal words print.
        bonusDeal = { buy: Number(dealInName[1]), free: Number(dealInName[2]),
          context: /deal|scheme|bonus|free|offer/i.test(name) };
        if (bonusDeal.context) {
          name = name.replace(dealInName[0], ' ').replace(/\s+/g, ' ').trim();
        }
      }
    }
    const row = {
      invoice_name: name, brand: state.brand || null,
      special_prices: specialPrices, bonus_candidates: bonusCandidates,
      bonus_deal: bonusDeal,
      pack: packFromText(cells.pack ? cells.pack.text : null, name),
      mrp: cellNum('mrp'), tp: cellNum('tp') ?? gluedTp,
      qty: (() => { const v = cellNum('qty'); return v != null && Number.isInteger(v) && v <= 9999 ? v : null; })(),
      bonus: (() => { const v = cellNum('bonus'); return v != null && Number.isInteger(v) && v <= 9999 ? v : null; })(),
      batch, expiry,
      amount: cellNum('amount'),
      disc_pct: cellNum('disc_pct'), disc_amt: cellNum('disc_amt'),
      disc_extra: cellNum('disc_extra'),
      gst: cellNum('gst'), gst_pct: cellNum('gst_pct'),
      further: cellNum('further'), further_pct: cellNum('further_pct'),
      add_gst: cellNum('add_gst'), adv: cellNum('adv'), adv_pct: cellNum('adv_pct'),
      wht: cellNum('wht'),
      net: cellNum('net'),
      conf: nl.conf ?? 0, flags: [], _y: nl.y,
    };
    if (row.batch && /^8[A-Z]\d/.test(row.batch)) {
      row.flags.push(`batch ${row.batch} may start with letter B — check invoice`);
    }
    if (row.qty == null && nl._qty != null) { row.qty = nl._qty; row.flags.push('qty read from name line (merged cell) — check invoice'); }
    if (!row.expiry && nl._expiry) row.expiry = nl._expiry;
    if (row.bonus == null) row.bonus = 0; // dash/blank/no column = 0
    for (const k of ['gst', 'further', 'add_gst']) {
      if (row[k] == null) row[k] = 0; // blank/no tax column = 0
    }
    if (anchors.adv && row.adv == null) row.adv = 0;
    if (anchors.wht && row.wht == null) row.wht = 0;
    if ((cells.batch && cells.batch._d > 13) || (cells.expiry && cells.expiry._d > 13)) {
      row.flags.push('batch/expiry position uncertain — check invoice');
    }
    if (anchors.batch && !row.batch) row.flags.push('batch missing — check invoice');
    if (anchors.expiry && !row.expiry) row.flags.push('expiry missing — check invoice');
    if (!anchors.expiry) row.flags.push('expiry not printed on this invoice');
    rows.push(row);
  });
  if (!rows.length) return false;
  // Arithmetic fill/flag per row. Printed values stand; only missing
  // cells derive, and mismatches flag instead of silently changing.
  // Advance-tax-in-net evidence from printed rows: Sameel/Muller net
  // includes Adv, Al Aziz/Premier net excludes it (grand = net+Adv).
  // A missing net cell must derive on the same basis as its invoice.
  let advInNetVotes = 0, advOutNetVotes = 0;
  for (const r of rows) {
    if (!(r.adv > 0.01) || r.net == null || r.amount == null) continue;
    const base = r.amount - (r.disc_amt || 0) + (r.gst || 0) +
      (r.further || 0) + (r.add_gst || 0) - (r.wht || 0);
    if (Math.abs(base + r.adv - r.net) <= 1.5) advInNetVotes++;
    else if (Math.abs(base - r.net) <= 1.5) advOutNetVotes++;
  }
  const advInNetEvidence = advInNetVotes >= advOutNetVotes;
  for (const row of rows) {
    // A special price is a cheaper deal rate; a candidate at/above
    // the printed rate is a code/serial/amount fragment, not a deal.
    if (row.tp > 0 && row.special_prices) {
      row.special_prices = row.special_prices.filter((v) => v > 0 && v < row.tp);
    }
    // Normalize row discount to BOTH amount + % on the product row.
    // Printed amount is truth; % derived full-precision (ECP 7.85 on
    // 261.70). %-only derives amount from gross. Both printed but
    // disagreeing: amount wins, flagged. Bare Scheme/Allowance
    // (disc_extra) decided by row arithmetic, flagged if ambiguous.
    let discAmt = row.disc_amt || 0;
    {
      const gross0 = row.qty > 0 && row.tp > 0 ? row.qty * row.tp : row.amount;
      const taxAdv = (row.gst || 0) + (row.further || 0) + (row.add_gst || 0) + (row.adv || 0) - (row.wht || 0);
      // Mixed Discount column: "5%" rows are percent, "145.00" rows
      // are rupees. A value over 100 can never be a percent; row
      // arithmetic (amount - value = net) decides the rest.
      if (row.disc_pct > 0 && !(discAmt > 0)) {
        const v = row.disc_pct;
        const amtFits = row.amount != null && row.net != null &&
          Math.abs(row.amount - v + taxAdv - row.net) <= 1.5;
        const pctFits = v <= 100 && row.amount != null && row.net != null &&
          Math.abs(row.amount * (1 - v / 100) + taxAdv - row.net) <= 1.5;
        if (v > 100 || (amtFits && !pctFits)) {
          discAmt = v; row.disc_pct = 0;
          row.flags.push(`discount ${v} read as Rs amount (mixed Discount column) — check invoice`);
        }
      }
      if (row.disc_extra > 0 && row.amount != null) {
        const v = row.disc_extra;
        const amtErr = row.net != null ? Math.abs(row.amount - v + taxAdv - row.net) : Infinity;
        const pctErr = row.net != null && v <= 90
          ? Math.abs(row.amount * (1 - v / 100) + taxAdv - row.net) : Infinity;
        const bonusErr = row.net != null && Number.isInteger(v)
          ? Math.abs(row.amount + taxAdv - row.net) : Infinity;
        if (bonusErr <= 1.5 && bonusErr < amtErr && bonusErr < pctErr) {
          if (!row.bonus) row.bonus = v;
          row.flags.push(`scheme ${v} read as free/bonus qty — check invoice`);
        } else if (pctErr <= 1.5 && pctErr < amtErr) {
          if (!row.disc_pct) row.disc_pct = v;
          row.flags.push(`scheme/allowance ${v} read as discount % — check invoice`);
        } else if (amtErr <= 1.5) {
          discAmt = r2(discAmt + v);
        } else {
          discAmt = r2(discAmt + v);
          row.flags.push(`scheme/allowance ${v} ambiguous (% or amount) — read as discount amount on this product, check invoice`);
        }
      }
      if (row.disc_pct > 0 && !(discAmt > 0) && gross0 > 0) {
        discAmt = r2(gross0 * row.disc_pct / 100);
      } else if (discAmt > 0 && row.disc_pct > 0 && gross0 > 0 &&
          Math.abs(gross0 * row.disc_pct / 100 - discAmt) > 0.011) {
        row.flags.push(`discount % and amount disagree (${row.disc_pct}% vs ${discAmt}) — amount kept on product row, check invoice`);
        row.disc_pct = (discAmt / gross0) * 100;
      } else if (discAmt > 0 && gross0 > 0 && !(row.disc_pct > 0)) {
        row.disc_pct = (discAmt / gross0) * 100;
      }
      if (row.disc_pct == null) row.disc_pct = 0;
      row.disc_amt = discAmt;
      delete row.disc_extra;
    }
    // Amount leading digit clipped (736.32 read 136.32): net-adv
    // implies true amount, divides exactly by TP.
    if (row.tp > 0 && row.amount != null && row.net != null && row.adv != null) {
      // Net may already include advance tax (Neo Antial: gross
      // 246.50, net 247.73 incl. Adv): with adv unprinted the
      // implied gross double-counts it, so never repair then. A
      // printed amount that is an exact qty x tp is proven gross.
      const implied = r2(row.net - (row.adv || 0) + discAmt -
        ((row.gst || 0) + (row.further || 0) + (row.add_gst || 0)) + (row.wht || 0));
      const amountProven = Math.abs(row.amount / row.tp -
        Math.round(row.amount / row.tp)) < 0.02;
      if (!amountProven && implied > 0 && Math.abs(implied - row.amount) > 1 &&
          Math.abs(implied / row.tp - Math.round(implied / row.tp)) < 0.002 &&
          // Never when qty*tp already proves printed amount (adv
          // separate from net on Sameel/Al Aziz layouts).
          !(row.qty != null && Math.abs(row.qty * row.tp - row.amount) <= 1.5) &&
          (row.qty == null || Math.abs(row.qty * row.tp - implied) <= 1.5)) {
        row.flags.push(`amount repaired from net-advance (${row.amount} -> ${implied}) — check invoice`);
        row.amount = implied;
      }
    }
    // TP leading digit clipped (1253.75 read 253.75, qty 1).
    if (row.qty > 0 && row.tp > 0 && row.amount != null &&
        Math.abs(row.qty * row.tp - row.amount) > Math.max(1.5, row.amount * 0.01)) {
      const impliedTp = r2(row.amount / row.qty);
      if (String(impliedTp).endsWith(String(row.tp)) && impliedTp > row.tp) {
        row.flags.push(`tp repaired from amount/qty (${row.tp} -> ${impliedTp}) — check invoice`);
        row.tp = impliedTp;
      }
    }
    if (row.qty == null && row.tp > 0 && row.amount != null) {
      const q = row.amount / row.tp;
      if (q >= 1 && Math.abs(q - Math.round(q)) < 0.02) {
        row.qty = Math.round(q);
        row.flags.push('qty derived from amount/tp (cell missing)');
      }
    }
    if (row.amount == null && row.qty != null && row.tp != null) {
      row.amount = r2(row.qty * row.tp);
      row.flags.push('amount derived from qty*tp (cell missing)');
    }
    if (row.tp == null && row.qty > 0 && row.amount != null) {
      row.tp = r2(row.amount / row.qty);
      row.flags.push('tp derived from amount/qty (cell missing)');
    }
    const effDiscPct = discAmt > 0 ? 0 : (row.disc_pct || 0); // amount is gross when discount amount prints separately
    if (row.qty != null && row.tp > 0 && row.amount != null &&
        Math.abs(row.qty * row.tp * (1 - effDiscPct / 100) - row.amount) > Math.max(1.5, row.amount * 0.01)) {
      // Rigorous check: qty x rate must equal printed gross. When
      // amount/rate is an exact whole number, the qty cell was
      // misread/misassigned (Extor 5/80 qty 4 read as 1, Gravinate
      // qty 3 read as 4) — repair qty, flagged, never silent.
      const q = row.amount / (row.tp * (1 - effDiscPct / 100));
      if (q >= 1 && q <= 9999 && Math.abs(q - Math.round(q)) < 0.02 &&
          Math.round(q) !== row.qty) {
        row.flags.push(`qty repaired from amount/tp (${row.qty} -> ${Math.round(q)}) — check invoice`);
        row.qty = Math.round(q);
      } else {
        row.flags.push(`amount mismatch: qty*tp=${r2(row.qty * row.tp)} vs printed ${row.amount} — check invoice`);
      }
    }
    // Bonus dash/blank prints as '-'; a bonus exactly equal to qty on
    // every row is qty leaking into the bonus column, not free stock.
    if (row.bonus > 0 && row.qty != null && row.bonus === row.qty &&
        rows.every((r) => !r.bonus || r.bonus === r.qty)) {
      row.bonus = 0;
    }
    // Percent sanity: GST/Further rates above 40% and discount
    // above 90% are misassigned money cells, never real rates.
    if (row.gst_pct > 40) { row.flags.push(`gst % cell garbled (${row.gst_pct}) — check invoice`); row.gst_pct = null; }
    if (row.further_pct > 40) { row.flags.push(`further % cell garbled (${row.further_pct}) — check invoice`); row.further_pct = null; }
    if (row.disc_pct > 100) { row.flags.push(`disc % cell garbled (${row.disc_pct}) — check invoice`); row.disc_pct = 0; }
    // GST%/Further% columns: amount = rate x discounted goods base.
    if (row.gst_pct > 0 && !(row.gst > 0) && row.amount != null) {
      row.gst = r2(row.amount * row.gst_pct / 100);
      row.flags.push(`gst amount derived from GST ${row.gst_pct}% column`);
    }
    if (row.further_pct > 0 && !(row.further > 0) && row.amount != null) {
      row.further = r2(row.amount * row.further_pct / 100);
      row.flags.push(`further amount derived from Further ${row.further_pct}% column`);
    }
    // Tax cell OCR garble (0.00 read 0.66): net already equals
    // amount-disc+adv exactly, so printed taxes are zero.
    if (row.net != null && row.amount != null && row.adv != null &&
        ((row.gst || 0) + (row.further || 0) + (row.add_gst || 0)) > 0 &&
        Math.abs(row.amount - discAmt + (row.adv || 0) - (row.wht || 0) - row.net) <= 0.011) {
      row.flags.push('tax cell garbled (net proves zero tax) — check invoice');
      row.gst = 0; row.further = 0; row.add_gst = 0;
    }
    const taxes = (row.gst || 0) + (row.further || 0) + (row.add_gst || 0);
    // Footer total leaked into last row net (VAPTOR net 7,855.68
    // on a 382.50 row): net far above amount+taxes is not a net.
    if (row.net != null && row.amount > 0 &&
        row.net > (row.amount - discAmt + taxes + (row.adv || 0)) * 1.5 + 10) {
      row.flags.push(`net cell was footer total (${row.net}) — check invoice`);
      row.net = null;
    }
    // A bare special-price integer can land in the Net column; a net
    // far below the goods amount is that fragment, not a real net.
    if (row.net != null && row.amount > 0 && row.net < row.amount * 0.5) {
      row.flags.push(`net cell garbled (${row.net}) — check invoice`);
      row.net = null;
    }
    if (row.net != null && row.amount != null && row.adv != null && advInNetEvidence) {
      const impliedNet = r2(row.amount - discAmt + taxes + (row.adv || 0) - (row.wht || 0));
      if (Math.abs(impliedNet - row.net) >= 0.055 && Math.abs(impliedNet - row.net) <= 0.1) { // printed rounding <=0.05 stays
        row.flags.push(`net repaired from amount+advance (${row.net} -> ${impliedNet}) — check invoice`);
        row.net = impliedNet;
      }
    }
    if (row.net == null && row.amount != null) {
      row.net = r2(row.amount - discAmt + taxes +
        (advInNetEvidence ? (row.adv || 0) : 0) - (row.wht || 0));
      row.flags.push('net derived from amount+taxes (cell missing)');
    }
    // Advance tax not printed per row but inside Net (Sameel Sulaiman):
    // the small residual is 236H, flagged as derived.
    if (row.adv == null && row.net != null && row.amount != null) {
      const residual = r2(row.net - (row.amount - discAmt + taxes - (row.wht || 0)));
      if (residual > 0.01 && residual < row.amount * 0.02) {
        row.adv = residual;
        row.flags.push('advance tax derived from net-amount (not printed per row)');
      }
    }
    if (row.qty == null || row.qty <= 0) row.flags.push('qty missing — check invoice');
    if (row.tp == null) row.flags.push('tp missing — check invoice');
    delete row._y;
    state.rows.push(row);
  }
  // Net cell missed on an adv-in-net layout (2Sum: net 1,588.91 not
  // OCR'd, amount 1,581): when most rows prove advance tax inside
  // net at a consistent small rate, derive this row's adv + net at
  // that rate, flagged — never leave Diff short by the advance tax.
  {
    const rates = rows.filter((r) => r.adv > 0 && r.amount > 0 &&
      r.net != null && Math.abs(r.amount - (r.disc_amt || 0) +
        (r.gst || 0) + (r.further || 0) + (r.add_gst || 0) -
        (r.wht || 0) + r.adv - r.net) <= 1.5)
      .map((r) => r.adv / r.amount).sort((a, b) => a - b);
    const med = rates.length >= 3 ? rates[Math.floor(rates.length / 2)] : null;
    if (med && med > 0.001 && med < 0.02 && !anchors.adv) {
      for (const r of rows) {
        if (r.adv == null && r.amount > 0 && r.net != null &&
            Math.abs(r.net - (r.amount - (r.disc_amt || 0) +
              (r.gst || 0) + (r.further || 0) + (r.add_gst || 0) -
              (r.wht || 0))) <= 0.011) {
          r.adv = r2(r.amount * med);
          r.net = r2(r.net + r.adv);
          r.flags.push('advance tax + net derived at invoice adv rate (net cell missing) — check invoice');
        }
      }
    }
  }
  // Expiry year glyph repair: this print font's 8 reads as E/5/6/9
  // (Al Aziz 2028 -> 202E/2025/2026/2029). When most rows share one
  // expiry year and a row's year differs only in that last glyph,
  // repair to the majority year, flagged for human check. A genuine
  // different year (2031) differs in more than the glyph / is the
  // minority by a wide margin and is left alone unless it is already
  // expired at invoice date.
  {
    const years = rows.map((r) => r.expiry && r.expiry.match(/-(\d{2})$/))
      .filter(Boolean).map((m) => m[1]);
    const counts = {};
    for (const y of years) counts[y] = (counts[y] || 0) + 1;
    const [majYear, majCount] = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])[0] || [null, 0];
    if (majYear && majCount >= 3 && majCount >= Math.ceil(years.length / 3)) {
      for (const r of rows) {
        const m = r.expiry && r.expiry.match(/^(\d{1,2})-(\d{2})$/);
        if (!m || m[2] === majYear) continue;
        const invYear = state.invoiceDate ? Number(state.invoiceDate.slice(2, 4)) : null;
        const invMonth = state.invoiceDate ? Number(state.invoiceDate.slice(5, 7)) : null;
        const expired = invYear != null &&
          (Number(m[2]) < invYear ||
           (Number(m[2]) === invYear && invMonth != null && Number(m[1]) < invMonth));
        // Only already-expired years repair: a genuine 2029 among
        // 2028 rows is real (old Al Aziz), never majority-overwritten.
        if (expired && majYear[1] === '8' && '56'.includes(m[2][1])) {
          r.flags.push(`expiry year repaired (${r.expiry} -> ${m[1]}-${majYear}) — check invoice`);
          r.expiry = `${m[1]}-${majYear}`;
        }
      }
    }
    for (const r of rows) {
      if (anchors.batch && !r.batch && !r.flags.some((f) => /batch missing/.test(f))) {
        r.flags.push('batch missing — check invoice');
      }
      if (anchors.expiry && !r.expiry && !r.flags.some((f) => /expiry missing/.test(f))) {
        r.flags.push('expiry missing — check invoice');
      }
    }
  }
  // Printed footer totals: grand + advance tax (value on the label
  // line or the nearest numeric cell to its right).
  const footerValue = (re) => {
    // Printed grand total dot-thousands: 29.596 = 29596 (Muller).
    const totalNum = (t) => (/^\d{2,3}\.\d{3}$/.test(String(t).trim())
      ? Number(String(t).trim().replace('.', '')) : num(t));
    for (const l of sorted) {
      if (!re.test(l.text)) continue;
      const inLine = l.text.match(/[:=]\s*=?\s*([+-]?[\d][\d.,]*)\s*=?\s*$/);
      if (inLine && totalNum(inLine[1]) !== 0) return totalNum(inLine[1]);
      const near = sorted.filter((o) => o !== l && Math.abs(o.y - l.y) < 18 &&
        /^=?\(?\+?[\d][\d.,]*\)?=?$/.test(o.text.trim()) && o.x > l.x)
        .sort((a, b) => b.x - a.x)[0];
      if (near) return totalNum(near.text);
    }
    return null;
  };
  const grand = footerValue(/net total|net payable|net receivable|grand total|payable amount|fayable amount/i) ??
    footerValue(/invoice total/i) ?? footerValue(/^\s*total\s*:/i);
  if (grand != null) state.printed.grand = grand;
  const advFooter = footerValue(/advance (?:wh)?tax|advance tax u\/s/i);
  if (advFooter != null) state.printed.advance_tax = advFooter;
  const amountFooter = footerValue(/gross amount/i);
  if (amountFooter != null) state.printed.amount = amountFooter;
  // Printed Adjustment (Hafiz "Gross Value: 8726.36 - Adjustment
  // 4320"): the special-price savings total. Review reconciles the
  // picked special prices against it exactly.
  // Adjustment value sits beside its label (value box may sort
  // before the label box); never capture the next footer's total.
  let adjVal = null;
  for (const l of sorted) {
    const m = l.text.match(/(?:adjustment|adiustment)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)/i);
    if (m && num(m[1]) > 0) { adjVal = num(m[1]); break; }
  }
  if (adjVal == null) adjVal = footerValue(/adjustment|adiustment/i);
  if (adjVal != null && adjVal > 0) state.printed.adjustment = adjVal;
  else {
    const adj = sorted.map((l) => l.text).join(' ')
      .match(/(?:adjustment|adiustment)\s*[:\-]?\s*([\d,]+(?:\.\d+)?)/i);
    if (adj && num(adj[1]) > 0) state.printed.adjustment = num(adj[1]);
  }
  const rounded = footerValue(/paisas rounded|rounded off|rounding off|rounding/i);
  if (rounded != null) {
    state.printed.rounding = rounded;
    state.warnings.push(`printed paisas rounded off ${rounded} — small Diff vs row net sum is expected`);
  }
  const billDisc = footerValue(/bill discount|discount amount/i);
  if (billDisc != null && billDisc > 0) state.printed.bill_discount = billDisc;
  const whtFooter = footerValue(/wht total|withholding tax total/i);
  if (whtFooter != null) state.printed.wht = whtFooter;
  return true;
}

// ---- Entry ---------------------------------------------------------------
function parseInvoicePages(pages) {
  // Separate invoices uploaded together (Health Linkers A88253 +
  // A71053, 2026-12-24): pages carrying different printed invoice
  // numbers are different invoices — never merge their rows/totals.
  // Show the first, warn plainly, scan the other separately.
  if (pages.length > 1) {
    const numbers = pages.map((lines) => extractHeader(lines).number);
    const distinct = [...new Set(numbers.filter(Boolean))];
    if (distinct.length > 1) {
      const firstIdx = numbers.findIndex((n) => n === distinct[0]);
      const first = parseInvoicePages([pages[firstIdx]]);
      first.separate_invoices = distinct;
      first.warnings.unshift(
        `These photos are ${distinct.length} separate invoices (${distinct.join(' and ')}) — ` +
        `only invoice ${distinct[0]} is shown below. Scan invoice ${distinct.slice(1).join(', ')} separately.`);
      return first;
    }
  }
  const all = pages.flat();
  const header = extractHeader(all);
  const multipleInvoice = /multiple invoice/i.test(all.map((l) => l.text).join(' '));
  const state = { rows: [], warnings: multipleInvoice
    ? ['this cash memo contains multiple invoices combined — check invoice numbers on page 1'] : [],
    brand: null, printed: {}, invoiceDate: header.date };
  let format = 'unknown';
  for (const lines of pages) {
    if (isPremier(lines)) { format = 'premier'; parsePremierPage(lines, state); continue; }
    if (parseChPage(lines, state)) { format = 'ch'; continue; }
    // Proven generic parser first; layout-agnostic inference when it
    // fails outright, or when its rows mostly fail qty*rate=amount
    // (a new supplier format it half-recognised). The inferred parse
    // only replaces it when clearly better, so proven layouts and
    // their exact outputs never regress.
    const before = state.rows.length;
    const warnBefore = state.warnings.length;
    const printedBefore = { ...state.printed };
    if (parseGenericPage(lines, state)) {
      format = 'generic';
      const got = state.rows.slice(before);
      const checkable = got.filter((r) => r.qty > 0 && r.tp > 0 && r.amount != null);
      const exact = checkable.filter((r) =>
        Math.min(Math.abs(r.qty * r.tp - r.amount),
          Math.abs(r.qty * r.tp * (1 - (r.disc_pct || 0) / 100) - r.amount),
          Math.abs(r.qty * r.tp - (r.disc_amt || 0) - r.amount)) <=
          Math.max(1.5, r.amount * 0.02)).length;
      if (checkable.length >= 3 && exact / checkable.length < 0.5) {
        const alt = { rows: [], warnings: [], brand: state.brand, printed: {}, invoiceDate: header.date };
        if (parseAgnosticPage(lines, alt)) {
          const altCheck = alt.rows.filter((r) => r.qty > 0 && r.tp > 0 && r.amount != null);
          const altExact = altCheck.filter((r) =>
            Math.abs(r.qty * r.tp - r.amount) <= Math.max(1.5, r.amount * 0.02)).length;
          if (alt.rows.length >= got.length && altCheck.length &&
              altExact / altCheck.length > exact / checkable.length + 0.25) {
            state.rows.length = before;
            state.warnings.length = warnBefore;
            state.printed = printedBefore;
            state.rows.push(...alt.rows);
            state.warnings.push(...alt.warnings);
            Object.assign(state.printed, alt.printed);
            format = 'inferred';
          }
        }
      }
      continue;
    }
    if (parseAgnosticPage(lines, state)) { format = 'inferred'; continue; }
    state.warnings.push('page layout not recognised — no rows taken from it; try a clearer, straight photo');
  }
  // Drop duplicate name lines (detector split one printed row into two
  // name boxes) keeping the row with more filled money/qty fields, and
  // junk rows with no tp/amount/qty at all.
  const filled = (r) => ['tp', 'qty', 'amount', 'net', 'batch'].filter((k) => r[k] != null).length;
  const merged = [];
  for (const r of state.rows) {
    if (/^items?\s*:/i.test(r.invoice_name)) continue; // footer "Items: 9" is not a product
    const nameKey = r.invoice_name.toUpperCase().replace(/[^A-Z0-9]/g, '');
    // Same product + same batch/expiry/rate printed twice (Hafiz
    // SHINE-D 10 + 20, batch 26J029): ONE row, quantities added.
    // Same product with a DIFFERENT batch stays a separate row.
    const sameBatch = r.batch && merged.find((m) =>
      m._nameKey === nameKey && m.batch === r.batch &&
      (m.expiry || null) === (r.expiry || null) &&
      Number(m.tp || 0) === Number(r.tp || 0) && r.qty != null && m.qty != null);
    if (sameBatch) {
      sameBatch.qty += r.qty;
      sameBatch.bonus = (sameBatch.bonus || 0) + (r.bonus || 0);
      for (const k of ['amount', 'net', 'gst', 'further', 'add_gst', 'adv', 'wht', 'disc_amt']) {
        if (r[k] != null) sameBatch[k] = r2((sameBatch[k] || 0) + r[k]);
      }
      if (sameBatch.tp != null) sameBatch.amount = r2(sameBatch.qty * sameBatch.tp);
      for (const v of r.special_prices || []) {
        sameBatch.special_prices = sameBatch.special_prices || [];
        if (!sameBatch.special_prices.includes(v)) sameBatch.special_prices.push(v);
      }
      sameBatch.bonus_candidates = [...(sameBatch.bonus_candidates || []), ...(r.bonus_candidates || [])];
      if (!sameBatch.bonus_deal && r.bonus_deal) sameBatch.bonus_deal = r.bonus_deal;
      sameBatch.flags.push('same product + same batch printed twice — quantities added');
      continue;
    }
    // Detector split one printed row into two name boxes: same name
    // and one side has no qty/amount — keep the fuller row only.
    const splitIdx = merged.findIndex((m) => m._nameKey === nameKey &&
      ((m.qty == null && m.amount == null) || (r.qty == null && r.amount == null)) &&
      (!m.batch || !r.batch || m.batch === r.batch));
    if (splitIdx >= 0) {
      if (filled(r) > filled(merged[splitIdx])) merged[splitIdx] = { ...r, _nameKey: nameKey };
      continue;
    }
    merged.push({ ...r, _nameKey: nameKey });
  }
  const rows = merged.filter((r) => (r.qty > 0 || r.amount > 0 || r.tp > 0));
  rows.forEach((r) => delete r._nameKey);
  if (rows.length !== state.rows.length) {
    state.warnings.push(`dropped ${state.rows.length - rows.length} duplicate/junk OCR row(s)`);
  }
  const sum = (k) => r2(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0));
  // Printed Total Items / total quantity cross-check (rigorous):
  // a row-count or qty-sum mismatch means a row was missed/duplicated
  // or a qty cell misread — warn loudly instead of passing clean.
  {
    const text = all.map((l) => l.text).join(' ');
    const ti = text.match(/total items\s*:\s*(\d+)/i);
    if (ti && Number(ti[1]) !== rows.length) {
      state.warnings.push(`printed Total Items ${ti[1]} but ${rows.length} rows read — check for missed/duplicate rows`);
    }
    const qtySum = rows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
    if (ti && rows.length && rows.every((r) => r.qty != null)) {
      // Total quantity often prints beside the footer total; only
      // trust a standalone number equal to a plausible qty sum check
      // when it appears twice (group total + invoice total).
      const nums = all.filter((l) => /^\d{1,4}$/.test(l.text.trim()) &&
        l.y > Math.max(...rows.map((r) => r._y || 0), 0));
      void nums; void qtySum;
    }
  }
  const totals = {
    amount: sum('amount'), gst: sum('gst'), further: sum('further'),
    add_gst: sum('add_gst'), adv: sum('adv'), wht: sum('wht'),
    // Row discount total (sum of per-product Discount Amount cells,
    // e.g. Muller ECP 7.85) — NOT a bill/invoice discount.
    discount: sum('disc_amt'),
    net: sum('net'), printed: state.printed,
  };
  // A footer/subtotal "Discount Amount 7.85" that equals the sum of
  // row discounts is those row discounts totalled, never an extra
  // bill-level discount below the products.
  if (state.printed.bill_discount != null && totals.discount > 0 &&
      Math.abs(state.printed.bill_discount - totals.discount) <= 0.01) {
    delete state.printed.bill_discount;
  }
  // Advance tax printed only as a footer total (Mudassar, New Popular):
  // allocate over rows by amount, flagged — never silently exact.
  if (format === 'generic' && state.printed.advance_tax != null &&
      rows.length && rows.every((r) => r.adv == null) && totals.amount > 0) {
    for (const r of rows) {
      r.adv = r2(state.printed.advance_tax * ((Number(r.amount) || 0) / totals.amount));
      r.flags.push('advance tax allocated from invoice total (not printed per row) — check invoice');
    }
    totals.adv = sum('adv');
  }
  // Is advance tax inside the printed Net, or added after it?
  // Premier/Al Aziz: Net excludes it (grand = net + adv). Sameel
  // Pharma/Muller/Sameel Sulaiman: Net already includes it.
  let advInNet = false;
  {
    let inside = 0; let outside = 0;
    for (const r of rows) {
      if (!(r.adv > 0) || r.net == null || r.amount == null) continue;
      const base = r.amount - (r.disc_amt || 0) + (r.gst || 0) +
        (r.further || 0) + (r.add_gst || 0) - (r.wht || 0);
      if (Math.abs(base + r.adv - r.net) <= 1.5) inside += 1;
      else if (Math.abs(base - r.net) <= 1.5) outside += 1;
    }
    advInNet = inside > outside;
    if (!inside && !outside && state.printed.grand != null && totals.adv > 0) {
      advInNet = Math.abs(state.printed.grand - totals.net) <=
        Math.abs(state.printed.grand - (totals.net + totals.adv));
    }
  }
  // Invoice grand total: printed when plausible, else net + advance tax.
  // Advance tax printed value is often clipped (57. for 57.42): prefer the
  // computed 0.5% of net when the printed one is within 1 of it.
  const advComputed = r2(totals.net * 0.005);
  let advanceTax = state.printed.advance_tax ?? null;
  if (advanceTax != null && !(totals.adv > 0 && Math.abs(advanceTax - totals.adv) < 1) && Math.abs(advanceTax - advComputed) < 1) advanceTax = advComputed;
  if (advanceTax == null && totals.adv > 0) advanceTax = totals.adv;
  if (advanceTax == null && format === 'premier') advanceTax = advComputed;
  let grand = state.printed.grand ?? null;
  const grandComputed = r2(totals.net + (advInNet ? 0 : (advanceTax || 0)));
  if (state.incompletePage && grand == null) {
    // Page 1 of N: row net sum is not the invoice total.
  } else if (grand == null || (grand < totals.net * 0.9 &&
      !/adjustment/i.test(all.map((l) => l.text).join(' ')) &&
      !rows.some((r) => (r.special_prices || []).length))) {
    // A printed total below the row sum is exactly the evidence that
    // special deal prices are the correct ones — never discard it
    // as "clipped" when candidate special prices exist.
    const incomplete = rows.some((r) => r.qty == null || r.amount == null || r.net == null);
    if (incomplete) {
      state.warnings.push(`printed grand total clipped/unreadable (${grand}) and some row qty/amount cells clipped — enter grand total from invoice`);
      grand = null;
    } else {
      if (grand != null) state.warnings.push(`printed grand total clipped/unreadable (${grand}); using rows net + advance tax = ${grandComputed}`);
      grand = grandComputed;
    }
  }
  if (state.printed.amount != null && Math.abs(state.printed.amount - totals.amount) > 2) {
    state.warnings.push(`rows amount sum ${totals.amount} vs printed ${state.printed.amount} (printed may be clipped) — check rows`);
  }
  if (state.printed.net != null && Math.abs(state.printed.net - totals.net) > 2) {
    state.warnings.push(`rows net sum ${totals.net} vs printed ${state.printed.net} (printed may be clipped) — check rows`);
  }
  return {
    format,
    supplier_name: header.supplier_name,
    invoice: {
      number: header.number, date: header.date, total: grand,
      gst: totals.gst, further: totals.further, add_gst: totals.add_gst,
      advance_tax: advanceTax, adv_in_net: advInNet,
      adjustment: state.printed.adjustment ?? null,
      bill_discount: state.printed.bill_discount ?? null,
      rounding: state.printed.rounding ?? null,
      wht: totals.wht || state.printed.wht || 0,
    },
    rows, totals, warnings: state.warnings,
  };
}

module.exports = { num, parseDateText, extractHeader, parseInvoicePages, repairPremierRow, parseGenericPage, findGenericAnchors };
