#!/usr/bin/env node
// Purchase-invoice OCR accuracy harness (local only, no push, no posting).
//
//   node scripts/ocr-accuracy.mjs [manifest.json] [--images]
//        [--out report.md] [--json report.json]
//
// Default manifest: server/tests/fixtures/purchase-ocr/accuracy-manifest.json
// Paths inside a manifest (pages / images / products_file) are relative to
// the manifest file. Parser mode (default) replays saved OCR line fixtures
// (*.ocr.json) through tableParse.parseInvoicePages — fast and repeatable.
// --images mode OCRs real photos through ocrEngine.ocrImage and measures
// seconds/page (the only mode where the p95 speed gate has data).
//
// Scoring rules (kept honest, never guessed):
//  - A parsed row matches a ground-truth row by name only: token dice on
//    productMatch.normalizeName core tokens, character similarity of the
//    joined core (OCR misreads like ZENTH/ZENITH, COUGHSYRUP/COUGH), or an
//    exact core. Best pairs win greedily; raw-token dice and tp/qty/amount
//    closeness only break ties (PETROLEUM JELLY 100G vs 50G share a core).
//  - Per-field exact rates count matched rows only, and only fields the
//    ground truth actually carries (omit = not printed / not known).
//    Money tolerance 0.51 (printed rounding); qty exact; batch/expiry
//    exact after normalising case/spacing and expiry month padding.
//    A blank money/bonus cell counts as 0 (printed 0.00 read as blank is
//    the same money); a blank qty is missing, never 0.
//  - Per-row adv: parser rows carry no adv, review.js derives 236H as
//    0.5% of net on Premier-style invoices — the harness mirrors that.
//  - Product top-1 only when a case gives products_file and ground-truth
//    rows carry product_id (matchLine top candidate vs the true product).
// Exit code: 0 all gates with data pass, 1 a gate with data fails,
// 2 usage / IO error. Gates with no data are reported, never failed.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const { parseInvoicePages } = require(
  path.join(REPO_ROOT, 'server/src/services/purchaseOcr/tableParse.js'));
const { normalizeName, matchLine } = require(
  path.join(REPO_ROOT, 'server/src/services/purchaseOcr/productMatch.js'));

export const DEFAULT_MANIFEST = path.join(
  REPO_ROOT, 'server/tests/fixtures/purchase-ocr/accuracy-manifest.json');
export const MONEY_TOLERANCE = 0.51;
export const NAME_MATCH_THRESHOLD = 0.6;

// Phase 0 gates. `field`/`header` gates read the aggregate rate of that
// name; `special` gates read recall / top-1 / image p95.
export const GATES = [
  { id: 'qty', label: 'Qty exact', kind: 'field', field: 'qty', threshold: 0.97 },
  { id: 'tp', label: 'Rate (tp) exact', kind: 'field', field: 'tp', threshold: 0.97 },
  { id: 'amount', label: 'Amount exact', kind: 'field', field: 'amount', threshold: 0.97 },
  { id: 'row_recall', label: 'Row recall', kind: 'special', threshold: 0.95 },
  { id: 'product_top1', label: 'Product top-1', kind: 'special', threshold: 0.90 },
  { id: 'supplier', label: 'Header supplier exact', kind: 'header', field: 'supplier_name', threshold: 0.97 },
  { id: 'invoice_number', label: 'Header invoice no exact', kind: 'header', field: 'number', threshold: 0.97 },
  { id: 'invoice_date', label: 'Header date exact', kind: 'header', field: 'date', threshold: 0.97 },
  { id: 'invoice_total', label: 'Header total exact', kind: 'header', field: 'total', threshold: 0.97 },
  { id: 'batch', label: 'Batch exact', kind: 'field', field: 'batch', threshold: 0.95 },
  { id: 'expiry', label: 'Expiry exact', kind: 'field', field: 'expiry', threshold: 0.95 },
  { id: 'p95_seconds_per_page', label: 'OCR p95 seconds/page (images mode)', kind: 'special', threshold: 5, max: true },
];

export const ROW_FIELDS = ['mrp', 'tp', 'qty', 'bonus', 'batch', 'expiry',
  'amount', 'gst', 'further', 'add_gst', 'net', 'adv'];
const MONEY_FIELDS = new Set(['mrp', 'tp', 'amount', 'gst', 'further', 'add_gst', 'net', 'adv']);
const HEADER_MONEY = new Set(['total', 'gst', 'further', 'add_gst', 'advance_tax']);

// ---------- small helpers ----------
const rate = (correct, total) => ({
  correct, total, rate: total ? correct / total : null,
});
const pct = (r) => (r == null ? 'n/a' : `${(r * 100).toFixed(1)}%`);
const isBlank = (v) => v == null || v === '';

function levenshtein(a, b) {
  const d = Array.from({ length: a.length + 1 },
    (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}
const charSim = (a, b) => (!a && !b ? 1
  : 1 - levenshtein(a, b) / Math.max(a.length, b.length, 1));

function tokenDice(aTokens, bTokens) {
  const a = new Set(aTokens); const b = new Set(bTokens);
  if (!a.size && !b.size) return 1;
  if (!a.size || !b.size) return 0;
  const inter = [...a].filter((t) => b.has(t)).length;
  return (2 * inter) / (a.size + b.size);
}

/** Name similarity 0..1 between a parsed invoice_name and ground truth. */
export function nameSimilarity(parsedName, gtName) {
  const p = normalizeName(parsedName); const g = normalizeName(gtName);
  const exactCore = p.core.length > 0 && p.core.join(' ') === g.core.join(' ');
  const coreDice = tokenDice(p.core, g.core);
  const coreChar = charSim(p.core.join(''), g.core.join(''));
  return {
    similarity: exactCore ? 1 : Math.max(coreDice, coreChar),
    exactCore,
    coreDice,
    rawDice: tokenDice(p.tokens, g.tokens),
  };
}

function numericTieBreak(parsed, gt) {
  let hit = 0; let seen = 0;
  for (const f of ['tp', 'qty', 'amount']) {
    if (isBlank(gt[f]) || isBlank(parsed[f])) continue;
    seen++;
    if (Math.abs(Number(parsed[f]) - Number(gt[f])) <= MONEY_TOLERANCE) hit++;
  }
  return seen ? hit / seen : 0;
}

/**
 * Greedy best-first assignment of parsed rows to ground-truth rows.
 * Eligibility is name-only (similarity >= 0.6 or exact core).
 */
export function matchRows(parsedRows, gtRows) {
  const candidates = [];
  parsedRows.forEach((parsed, pi) => {
    gtRows.forEach((gt, gi) => {
      const s = nameSimilarity(parsed.invoice_name, gt.invoice_name);
      if (s.similarity >= NAME_MATCH_THRESHOLD || s.exactCore) {
        candidates.push({
          pi, gi, parsed, gt,
          similarity: s.similarity, rawDice: s.rawDice,
          numeric: numericTieBreak(parsed, gt),
        });
      }
    });
  });
  candidates.sort((a, b) => b.similarity - a.similarity
    || b.rawDice - a.rawDice || b.numeric - a.numeric
    || a.gi - b.gi || a.pi - b.pi);
  const usedP = new Set(); const usedG = new Set(); const pairs = [];
  for (const c of candidates) {
    if (usedP.has(c.pi) || usedG.has(c.gi)) continue;
    usedP.add(c.pi); usedG.add(c.gi); pairs.push(c);
  }
  pairs.sort((a, b) => a.gi - b.gi);
  return {
    pairs,
    unmatchedGt: gtRows.filter((_, gi) => !usedG.has(gi)),
    extraParsed: parsedRows.filter((_, pi) => !usedP.has(pi)),
  };
}

// ---------- field comparison ----------
export function normalizeBatch(v) {
  return isBlank(v) ? null : String(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
}
export function normalizeExpiry(v) {
  if (isBlank(v)) return null;
  const m = String(v).trim().match(/^(\d{1,2})[-/](\d{1,4})$/);
  if (!m) return String(v).toUpperCase().replace(/\s+/g, '');
  const year = m[2].length === 4 ? m[2].slice(2) : m[2];
  return `${Number(m[1])}-${year}`;
}
const normalizeSupplier = (v) => (isBlank(v) ? null
  : String(v).toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim());

function moneyExact(actual, expected) {
  const a = isBlank(actual) ? 0 : Number(actual); // blank money cell = 0
  return Number.isFinite(a) && Math.abs(a - Number(expected)) <= MONEY_TOLERANCE;
}

export function fieldExact(field, actual, expected) {
  if (MONEY_FIELDS.has(field)) return moneyExact(actual, expected);
  if (field === 'qty') {
    return !isBlank(actual) && Number(actual) === Number(expected);
  }
  if (field === 'bonus') { // blank bonus = 0, like money
    return (isBlank(actual) ? 0 : Number(actual)) === Number(expected);
  }
  if (field === 'batch') return normalizeBatch(actual) === normalizeBatch(expected);
  if (field === 'expiry') return normalizeExpiry(actual) === normalizeExpiry(expected);
  return String(actual ?? '') === String(expected ?? '');
}

/** Parsed per-row adv, mirroring review.js (0.5% of net, Premier-style). */
export function parsedRowAdv(parsed, row) {
  if (!isBlank(row.adv)) return row.adv;
  if (!isBlank(row.adv_236h)) return row.adv_236h;
  if (!isBlank(row.net)
      && (parsed.format === 'premier' || !isBlank(parsed.invoice?.advance_tax))) {
    return Math.round(Number(row.net) * 0.005 * 100) / 100;
  }
  return null;
}
const parsedField = (parsed, row, field) => (field === 'adv'
  ? parsedRowAdv(parsed, row) : row[field]);

function headerExact(field, actual, expected) {
  if (HEADER_MONEY.has(field)) {
    // Header money: blank is missing, not 0 — unless truth itself is 0.
    if (isBlank(actual)) return Number(expected) === 0;
    return Math.abs(Number(actual) - Number(expected)) <= MONEY_TOLERANCE;
  }
  if (field === 'supplier_name') {
    return normalizeSupplier(actual) === normalizeSupplier(expected);
  }
  return String(actual ?? '').trim() === String(expected ?? '').trim();
}

// ---------- scoring ----------
/**
 * Score one parsed invoice against its ground truth.
 * parsed: parseInvoicePages() output. groundTruth: manifest shape.
 * opts.products: optional master product list for top-1 scoring.
 */
export function scoreCase(parsed, groundTruth, { products = null } = {}) {
  const gtRows = groundTruth.rows || [];
  const parsedRows = parsed.rows || [];
  const { pairs, unmatchedGt, extraParsed } = matchRows(parsedRows, gtRows);

  const fields = {};
  const mismatches = [];
  for (const field of ROW_FIELDS) {
    let correct = 0; let total = 0;
    for (const { parsed: row, gt } of pairs) {
      if (isBlank(gt[field])) continue; // not printed / not known: not scored
      total++;
      const actual = parsedField(parsed, row, field);
      if (fieldExact(field, actual, gt[field])) correct++;
      else {
        mismatches.push({
          row: gt.invoice_name, field, expected: gt[field],
          actual: actual ?? null,
        });
      }
    }
    fields[field] = rate(correct, total);
  }

  const header = {};
  const gtInvoice = groundTruth.invoice || {};
  const headerActual = {
    supplier_name: parsed.supplier_name ?? null,
    number: parsed.invoice?.number ?? null,
    date: parsed.invoice?.date ?? null,
    total: parsed.invoice?.total ?? null,
    gst: parsed.invoice?.gst ?? null,
    add_gst: parsed.invoice?.add_gst ?? null,
    advance_tax: parsed.invoice?.advance_tax ?? null,
  };
  const headerExpected = {
    supplier_name: groundTruth.supplier_name,
    number: gtInvoice.number, date: gtInvoice.date, total: gtInvoice.total,
    gst: gtInvoice.gst, add_gst: gtInvoice.add_gst,
    advance_tax: gtInvoice.advance_tax,
  };
  for (const field of Object.keys(headerExpected)) {
    if (isBlank(headerExpected[field])) continue;
    const ok = headerExact(field, headerActual[field], headerExpected[field]);
    header[field] = { ...rate(ok ? 1 : 0, 1), expected: headerExpected[field], actual: headerActual[field] };
  }

  let top1 = rate(0, 0);
  const top1Statuses = {};
  if (products && products.length) {
    let correct = 0; let total = 0;
    for (const { parsed: row, gt } of pairs) {
      if (isBlank(gt.product_id)) continue;
      total++;
      const res = matchLine(
        { name: row.invoice_name, brand: row.brand || null, rate: row.tp },
        products);
      top1Statuses[res.status] = (top1Statuses[res.status] || 0) + 1;
      const top = res.product || res.candidates?.[0]?.product || null;
      if (top && String(top.id) === String(gt.product_id)) correct++;
      else {
        mismatches.push({
          row: gt.invoice_name, field: 'product_id',
          expected: gt.product_id, actual: top ? top.id : null,
        });
      }
    }
    top1 = rate(correct, total);
  }

  const flagged = parsedRows.filter((r) => (r.flags || []).length > 0).length;
  return {
    format: parsed.format || 'unknown',
    gt_rows: gtRows.length,
    parsed_rows: parsedRows.length,
    matched: pairs.length,
    recall: rate(pairs.length, gtRows.length),
    unmatched: unmatchedGt.map((r) => r.invoice_name),
    extra: extraParsed.map((r) => r.invoice_name),
    header,
    fields,
    product_top1: top1,
    product_top1_statuses: top1Statuses,
    flag_rate: rate(flagged, parsedRows.length),
    mismatches,
    warnings: parsed.warnings || [],
  };
}

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

/** Aggregate scored cases (each scoreCase result + timing) into totals. */
export function aggregateScores(cases) {
  const sumRate = (pick) => {
    let correct = 0; let total = 0;
    for (const c of cases) {
      const r = pick(c);
      if (r) { correct += r.correct; total += r.total; }
    }
    return rate(correct, total);
  };
  const fields = {};
  for (const f of ROW_FIELDS) fields[f] = sumRate((c) => c.fields[f]);
  const header = {};
  for (const f of ['supplier_name', 'number', 'date', 'total', 'gst', 'add_gst', 'advance_tax']) {
    header[f] = sumRate((c) => c.header[f]);
  }
  const imageSeconds = cases
    .filter((c) => c.timing?.mode === 'images')
    .flatMap((c) => c.timing.seconds_per_page || []);
  const allSeconds = cases.flatMap((c) => c.timing?.seconds_per_page || []);
  return {
    cases: cases.length,
    gt_rows: cases.reduce((s, c) => s + c.gt_rows, 0),
    parsed_rows: cases.reduce((s, c) => s + c.parsed_rows, 0),
    matched: cases.reduce((s, c) => s + c.matched, 0),
    recall: sumRate((c) => c.recall),
    header,
    fields,
    product_top1: sumRate((c) => c.product_top1),
    flag_rate: sumRate((c) => c.flag_rate),
    timing: {
      pages: allSeconds.length,
      total_seconds: Math.round(allSeconds.reduce((s, v) => s + v, 0) * 1000) / 1000,
      image_pages: imageSeconds.length,
      image_p95_seconds_per_page: percentile(imageSeconds, 95),
    },
  };
}

/** Evaluate Phase 0 gates against an aggregate. No data != fail. */
export function evaluateGates(aggregate) {
  return GATES.map((gate) => {
    let actual = null; let correct = null; let total = null;
    if (gate.kind === 'field') {
      ({ correct, total, rate: actual } = aggregate.fields[gate.field]);
    } else if (gate.kind === 'header') {
      ({ correct, total, rate: actual } = aggregate.header[gate.field]);
    } else if (gate.id === 'row_recall') {
      ({ correct, total, rate: actual } = aggregate.recall);
    } else if (gate.id === 'product_top1') {
      ({ correct, total, rate: actual } = aggregate.product_top1);
    } else if (gate.id === 'p95_seconds_per_page') {
      actual = aggregate.timing.image_p95_seconds_per_page;
      total = aggregate.timing.image_pages;
    }
    const hasData = actual != null && (total == null || total > 0);
    const pass = hasData
      ? (gate.max ? actual <= gate.threshold : actual >= gate.threshold)
      : null;
    return {
      id: gate.id, label: gate.label, threshold: gate.threshold,
      max: !!gate.max, actual: hasData ? actual : null,
      correct, total,
      status: !hasData ? 'no-data' : pass ? 'pass' : 'fail',
    };
  });
}

// ---------- running a manifest ----------
function readOcrPages(file) {
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(json)) {
    // Either one page of lines, or an array of pages.
    return Array.isArray(json[0]) ? json : [json];
  }
  if (Array.isArray(json.pages)) return json.pages;
  if (Array.isArray(json.lines)) return [json.lines];
  throw new Error(`${file}: expected {lines:[...]}, {pages:[[...]]} or an array`);
}

function readProducts(file) {
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  const products = Array.isArray(json) ? json : json.products;
  if (!Array.isArray(products)) {
    throw new Error(`${file}: expected a product array or {products:[...]}`);
  }
  return products;
}

export async function runCase(caseDef, manifestDir, { images = false } = {}) {
  const resolve = (p) => path.resolve(manifestDir, p);
  let pages; let mode; const secondsPerPage = [];
  if (images && caseDef.images?.length) {
    mode = 'images';
    const { ocrImage } = require(
      path.join(REPO_ROOT, 'server/src/services/purchaseOcr/ocrEngine.js'));
    pages = [];
    for (const imagePath of caseDef.images) {
      const buffer = fs.readFileSync(resolve(imagePath));
      const t0 = Date.now();
      const result = await ocrImage(buffer);
      secondsPerPage.push(result.seconds ?? (Date.now() - t0) / 1000);
      pages.push(result.lines);
    }
  } else if (caseDef.pages?.length) {
    mode = 'parser';
    pages = caseDef.pages.flatMap((p) => readOcrPages(resolve(p)));
    const t0 = Date.now();
    const parsed = parseInvoicePages(pages);
    const perPage = (Date.now() - t0) / 1000 / Math.max(1, pages.length);
    return finishCase(caseDef, parsed, mode, pages.length,
      pages.map(() => Math.round(perPage * 10000) / 10000), manifestDir);
  } else {
    throw new Error(`case ${caseDef.id || '?'}: no pages`
      + (caseDef.images?.length ? ' (images need --images)' : ' or images'));
  }
  const parsed = parseInvoicePages(pages);
  return finishCase(caseDef, parsed, mode, pages.length, secondsPerPage, manifestDir);
}

function finishCase(caseDef, parsed, mode, pageCount, secondsPerPage, manifestDir) {
  const products = caseDef.products_file
    ? readProducts(path.resolve(manifestDir, caseDef.products_file)) : null;
  const scored = scoreCase(parsed, caseDef.ground_truth || {}, { products });
  return {
    id: caseDef.id, supplier: caseDef.supplier || null, mode,
    ...scored,
    timing: {
      mode, pages: pageCount, seconds_per_page: secondsPerPage,
      total_seconds: Math.round(
        secondsPerPage.reduce((s, v) => s + v, 0) * 1000) / 1000,
    },
  };
}

export async function runManifest(manifestPath, { images = false } = {}) {
  const abs = path.resolve(manifestPath);
  const manifest = JSON.parse(fs.readFileSync(abs, 'utf8'));
  if (!Array.isArray(manifest.cases) || !manifest.cases.length) {
    throw new Error(`${abs}: manifest needs a non-empty "cases" array`);
  }
  const manifestDir = path.dirname(abs);
  const cases = [];
  for (const caseDef of manifest.cases) {
    cases.push(await runCase(caseDef, manifestDir, { images }));
  }
  const aggregate = aggregateScores(cases);
  const gates = evaluateGates(aggregate);
  const imageCases = cases.filter((c) => c.mode === 'images').length;
  return {
    generated_at: new Date().toISOString(),
    manifest: abs,
    // Honest mode: --images with no case images still replays fixtures.
    mode: imageCases === 0 ? 'parser'
      : imageCases === cases.length ? 'images' : 'mixed',
    cases, aggregate, gates,
    gates_passed: gates.every((g) => g.status !== 'fail'),
  };
}

// ---------- markdown report ----------
const rateCell = (r) => (r && r.total ? `${pct(r.rate)} (${r.correct}/${r.total})` : 'n/a');

export function renderMarkdown(report) {
  const a = report.aggregate;
  const lines = [];
  lines.push('# Purchase-invoice OCR accuracy');
  lines.push('');
  lines.push(`Mode: **${report.mode}** · Cases: **${a.cases}** · `
    + `Ground-truth rows: **${a.gt_rows}** · Parsed rows: **${a.parsed_rows}** · `
    + `Matched: **${a.matched}** · Flagged rows: **${rateCell(a.flag_rate)}**`);
  if (a.timing.image_pages) {
    lines.push(`OCR timing: ${a.timing.image_pages} page(s), `
      + `p95 ${a.timing.image_p95_seconds_per_page}s/page`);
  } else {
    lines.push(`Parser replay timing: ${a.timing.pages} page(s), `
      + `${a.timing.total_seconds}s total (speed gate needs --images)`);
  }
  lines.push('');
  lines.push('## Per case');
  lines.push('');
  lines.push('| Case | Supplier | Format | Recall | Qty | TP | Amount | Batch | Expiry | Flagged |');
  lines.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const c of report.cases) {
    lines.push(`| ${c.id} | ${c.supplier || ''} | ${c.format} `
      + `| ${rateCell(c.recall)} | ${rateCell(c.fields.qty)} `
      + `| ${rateCell(c.fields.tp)} | ${rateCell(c.fields.amount)} `
      + `| ${rateCell(c.fields.batch)} | ${rateCell(c.fields.expiry)} `
      + `| ${rateCell(c.flag_rate)} |`);
  }
  lines.push('');
  lines.push('## Aggregate field exact rates (matched rows)');
  lines.push('');
  lines.push('| Field | Exact |');
  lines.push('|---|---|');
  for (const f of ROW_FIELDS) lines.push(`| ${f} | ${rateCell(a.fields[f])} |`);
  lines.push(`| product_top1 | ${rateCell(a.product_top1)} |`);
  lines.push('');
  lines.push('## Aggregate header exact rates');
  lines.push('');
  lines.push('| Field | Exact |');
  lines.push('|---|---|');
  for (const [f, r] of Object.entries(a.header)) {
    lines.push(`| ${f} | ${rateCell(r)} |`);
  }
  lines.push('');
  lines.push('## Phase 0 gates');
  lines.push('');
  lines.push('| Gate | Target | Actual | Result |');
  lines.push('|---|---|---|---|');
  for (const g of report.gates) {
    const target = g.max ? `<= ${g.threshold}s` : `>= ${pct(g.threshold)}`;
    const actual = g.actual == null ? 'no data'
      : g.max ? `${g.actual}s (${g.total} page(s))`
        : `${pct(g.actual)} (${g.correct}/${g.total})`;
    const result = g.status === 'pass' ? 'PASS'
      : g.status === 'fail' ? 'FAIL' : 'NO DATA';
    lines.push(`| ${g.label} | ${target} | ${actual} | ${result} |`);
  }
  lines.push('');
  lines.push(report.gates_passed
    ? '**All gates with data pass.**'
    : '**One or more gates FAIL** (see table above).');
  for (const c of report.cases) {
    if (!c.mismatches.length && !c.unmatched.length && !c.extra.length
        && !c.warnings.length) continue;
    lines.push('');
    lines.push(`## ${c.id} — mismatches`);
    lines.push('');
    for (const name of c.unmatched) lines.push(`- Row not found: ${name}`);
    for (const name of c.extra) lines.push(`- Extra parsed row: ${name}`);
    for (const m of c.mismatches) {
      lines.push(`- ${m.row} · ${m.field}: expected ${m.expected}, got ${m.actual ?? 'blank'}`);
    }
    for (const w of c.warnings) lines.push(`- Warning: ${w}`);
  }
  lines.push('');
  return lines.join('\n');
}

// ---------- CLI ----------
export function parseArgs(argv) {
  const opts = { manifest: null, images: false, out: null, json: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--images') opts.images = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--out') opts.out = argv[++i];
    else if (arg === '--json') opts.json = argv[++i];
    else if (arg.startsWith('--out=')) opts.out = arg.slice(6);
    else if (arg.startsWith('--json=')) opts.json = arg.slice(7);
    else if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`);
    else if (!opts.manifest) opts.manifest = arg;
    else throw new Error(`unexpected argument: ${arg}`);
  }
  if ((opts.out !== null && !opts.out) || (opts.json !== null && !opts.json)) {
    throw new Error('--out and --json need a file path');
  }
  return opts;
}

const USAGE = `Usage: node scripts/ocr-accuracy.mjs [manifest.json] [--images] [--out report.md] [--json report.json]

Default manifest: server/tests/fixtures/purchase-ocr/accuracy-manifest.json
Parser mode replays saved .ocr.json fixtures; --images OCRs case photos
and measures seconds/page. Exit 1 if any Phase 0 gate with data fails.`;

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(e.message); console.error(USAGE); return 2;
  }
  if (opts.help) { console.log(USAGE); return 0; }
  let report;
  try {
    report = await runManifest(opts.manifest || DEFAULT_MANIFEST,
      { images: opts.images });
  } catch (e) {
    console.error(`ocr-accuracy: ${e.message}`);
    return 2;
  }
  const markdown = renderMarkdown(report);
  console.log(markdown);
  for (const [file, content] of [
    [opts.out, markdown],
    [opts.json, JSON.stringify(report, null, 2) + '\n'],
  ]) {
    if (!file) continue;
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return report.gates_passed ? 0 : 1;
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => { console.error(e); process.exitCode = 2; });
}
