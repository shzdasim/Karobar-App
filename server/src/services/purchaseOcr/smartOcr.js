'use strict';
// Smart OCR help (Malik 2026-12-25): optional local MiniCPM-OCR
// exception reader. Default OFF, model downloaded once (size shown,
// SHA-256 verified, removable), runs ONLY when normal OCR rows do
// not add up to the printed invoice total, in a short-lived
// llama.cpp sidecar process that is killed after the job so zero
// RAM stays resident. It returns candidate numbers only; Karobar's
// total solver validates them and human review stays mandatory.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const localAiLock = require('../localAiLock');

const MODEL_FILES = [
  {
    name: 'MiniCPM-OCR-1_0-Q4_K_M.gguf',
    url: 'https://huggingface.co/openbmb/MiniCPM-OCR-1.0-gguf/resolve/main/MiniCPM-OCR-1_0-Q4_K_M.gguf',
    size: 529106816,
    sha256: 'c80a703400633f298cc2fddf6d493a541be36918c0801c0b1bf3f14c5703ce49',
  },
  {
    name: 'mmproj-model-f16-4x.gguf',
    url: 'https://huggingface.co/openbmb/MiniCPM-OCR-1.0-gguf/resolve/main/mmproj-model-f16-4x.gguf',
    size: 901017536,
    sha256: 'ceed82261b3b1380c3165f8b37c10117a50093be1362cbfeeb692fa036444682',
  },
];
const DOWNLOAD_BYTES = MODEL_FILES.reduce((s, f) => s + f.size, 0);
const PROMPT = 'Table Recognition:';

function modelDir() {
  if (process.env.KAROBAR_SMART_OCR_DIR) return process.env.KAROBAR_SMART_OCR_DIR;
  if (process.env.KAROBAR_STORAGE_DIR) {
    return path.join(process.env.KAROBAR_STORAGE_DIR, 'smart-ocr', 'models');
  }
  return path.join(__dirname, '..', '..', '..', 'storage', 'smart-ocr', 'models');
}

function sidecarDir() {
  if (process.env.KAROBAR_SMART_OCR_SIDECAR_DIR) {
    return process.env.KAROBAR_SMART_OCR_SIDECAR_DIR;
  }
  // Packaged: electron passes the extraResources dir. Dev checkout:
  // scripts/fetch-smart-ocr-sidecar.mjs drops it under server/.
  return path.join(__dirname, '..', '..', '..', 'smart-ocr-sidecar',
    `${process.platform}-${process.arch}`);
}

function sidecarExe() {
  const exe = process.platform === 'win32' ? 'llama-mtmd-cli.exe' : 'llama-mtmd-cli';
  const p = path.join(sidecarDir(), exe);
  return fs.existsSync(p) ? p : null;
}

function modelPresent() {
  return MODEL_FILES.every((f) => {
    try { return fs.statSync(path.join(modelDir(), f.name)).size === f.size; }
    catch (_) { return false; }
  });
}

// RAM gate: never start if it could push the shop PC into swap.
// Total < 8GB class = unavailable; free must cover model peak
// (~2GB measured) + 1.5GB reserve for Karobar/OS.
function ramGate(total = os.totalmem(), free = os.freemem()) {
  const GB = 1024 ** 3;
  if (total < 7.5 * GB) {
    return { ok: false, reason: 'Smart OCR help needs a computer with at least 8 GB RAM.' };
  }
  if (free < 3.5 * GB) {
    return { ok: false, reason: 'Not enough free RAM right now — Smart OCR help skipped, please check the rows manually.' };
  }
  return { ok: true, reason: null };
}

let downloadState = null; // {received,total,error,done}
let running = false;

function status(enabled) {
  const gate = ramGate();
  return {
    smart_ocr_enabled: Boolean(enabled),
    model_present: modelPresent(),
    sidecar_present: Boolean(sidecarExe()),
    download_bytes: DOWNLOAD_BYTES,
    downloading: Boolean(downloadState && !downloadState.done && !downloadState.error),
    download_received: downloadState ? downloadState.received : 0,
    download_error: downloadState ? downloadState.error : null,
    running,
    ram_ok: gate.ok,
    ram_reason: gate.reason,
    total_ram_gb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
  };
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    fs.createReadStream(file).on('data', (d) => hash.update(d))
      .on('end', resolve).on('error', reject);
  });
  return hash.digest('hex');
}

async function downloadOne(file, state) {
  const dest = path.join(modelDir(), file.name);
  if (fs.existsSync(dest) && fs.statSync(dest).size === file.size) {
    state.received += file.size;
    return;
  }
  const part = `${dest}.part`;
  let offset = fs.existsSync(part) ? fs.statSync(part).size : 0;
  if (offset > file.size) { fs.unlinkSync(part); offset = 0; }
  state.received += offset;
  const headers = offset ? { Range: `bytes=${offset}-` } : {};
  const res = await fetch(file.url, { headers, redirect: 'follow' });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Download failed (${res.status}). Check internet and try again.`);
  }
  if (offset && res.status !== 206) { // server ignored Range: restart
    state.received -= offset; offset = 0;
  }
  const out = fs.createWriteStream(part, { flags: offset ? 'a' : 'w' });
  for await (const chunk of res.body) {
    out.write(chunk);
    state.received += chunk.length;
  }
  await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
  if (fs.statSync(part).size !== file.size) {
    throw new Error('Download incomplete. Press Download again to continue.');
  }
  const digest = await sha256File(part);
  if (digest !== file.sha256) {
    fs.unlinkSync(part);
    throw new Error('Downloaded file did not verify. Please download again.');
  }
  fs.renameSync(part, dest);
}

function startDownload() {
  if (downloadState && !downloadState.done && !downloadState.error) {
    return downloadState;
  }
  fs.mkdirSync(modelDir(), { recursive: true });
  const state = { received: 0, total: DOWNLOAD_BYTES, error: null, done: false };
  downloadState = state;
  (async () => {
    for (const file of MODEL_FILES) await downloadOne(file, state);
    state.done = true;
  })().catch((e) => { state.error = e.message; });
  return state;
}

function removeModel() {
  if (running) throw Object.assign(new Error('Smart OCR is reading right now.'), { status: 409 });
  let removed = 0;
  for (const f of MODEL_FILES) {
    for (const p of [path.join(modelDir(), f.name), `${path.join(modelDir(), f.name)}.part`]) {
      if (fs.existsSync(p)) { fs.unlinkSync(p); removed++; }
    }
  }
  downloadState = null;
  return { removed, model_present: modelPresent() };
}

// Exception test: normal OCR result does not prove itself against
// the printed total, so a second reader may help. Exact-total
// scans never pay the AI cost.
function needsSmartHelp(reviewOut) {
  if (!reviewOut) return false;
  const rows = reviewOut.rows || [];
  if (!rows.length) return true;
  if ((reviewOut.warnings || []).some((w) => /more than one special-price/.test(w))) return true;
  const total = reviewOut.invoice && reviewOut.invoice.total;
  if (total == null || !(Number(total) > 0)) return false;
  if (reviewOut.totals && reviewOut.totals.special_total_matched) return false;
  const net = Number(reviewOut.totals && reviewOut.totals.net) || 0;
  const adv = reviewOut.totals && reviewOut.totals.adv_in_net
    ? 0 : (Number(reviewOut.totals && reviewOut.totals.adv) || 0);
  const diff = Math.abs(net + adv - Number(total));
  return diff > Math.max(2, Number(total) * 0.005);
}

// Parse MiniCPM table output (OTSL <fcel> cells or markdown) into
// per-row candidate amounts. Candidates only — solver decides.
//
// Candidate filtering (Malik 2026-12-25, all-14-invoice forced test):
// Smart reads EVERY number on the row — serial, supplier code, batch
// fragments, expiry month/year/day, qty, pack size, strength — and
// attaching all of them as special prices polluted the solver
// (Hafiz specials destroyed, Sameel Caricef 344.25 -> 283 from its
// batch 283P059). So a Smart number is only a candidate when it is
// money-like and cannot be explained by a known row field. Old OCR
// specials keep their existing (trusted) path; Smart candidates are
// tagged separately (row.smart_prices) and the solver applies
// stricter rules to them (exact total proof or very close saved
// price; never a partial match, never a lone guess).
const FOOTER_NAME = /gross|adjustment|advance tax|net receivable|pak rupees|sub ?total|grand total|total items|amount in words/i;

function parseSmartCandidates(text) {
  const rows = [];
  const lines = String(text || '')
    .replace(/<nl>/g, '\n')
    .split(/\r?\n/);
  for (const line of lines) {
    const cells = line.includes('<fcel>')
      ? line.split(/<fcel>|<ecel>|<lcel>|<ucel>|<xcel>/).map((c) => c.trim()).filter(Boolean)
      : line.split('|').map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    const name = cells.find((c) => /[A-Za-z]{3,}/.test(c) && !/description|product|item|batch|expiry|qty|rate|amount|total/i.test(c));
    if (!name || FOOTER_NAME.test(name)) continue;
    const candidates = [];
    cells.forEach((cell, cellIndex) => {
      if (cell === name) return;
      // Date cells (2028-07-30, 07/2028, Sep-28): no money inside.
      if (/\b20\d{2}\b/.test(cell) || /^\d{1,2}[-/]\d{2,4}$|^\d{1,2}\.\d{4}$/.test(cell) ||
          /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/i.test(cell)) return;
      // Alphanumeric cells are batch/pack/strength (283P059, 1*S,
      // 120ML, 50MG) or deal text (2+1) — never a plain price.
      if (/[A-Za-z]/.test(cell) || /^\d+\s*\+\s*\d+$/.test(cell)) return;
      for (const m of cell.replace(/,/g, '').matchAll(/\d+(?:\.\d{1,2})?/g)) {
        const v = Number(m[0]);
        if (!(v > 0 && v < 1000000)) continue;
        const decimal = m[0].includes('.');
        // First cell before the name is serial/supplier code unless
        // it is written as money (51.00).
        if (cellIndex === 0 && cells.indexOf(name) > 0 && !decimal) continue;
        candidates.push({ value: v, raw: m[0], decimal, cell: cellIndex });
      }
    });
    if (candidates.length) {
      rows.push({ name, numbers: candidates.map((c) => c.value), candidates });
    }
  }
  return rows;
}

function nameTokens(s) {
  return new Set(String(s || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/).filter((t) => t.length >= 3));
}

function digitRuns(s) {
  return (String(s || '').match(/\d+(?:\.\d+)?/g) || []).map(Number);
}

// Every number already explained by this row: serial position, qty,
// bonus/deal, pack, discount/tax amounts and percents, printed
// rate/MRP/amount/net (and unit-price lookalikes), batch fragments,
// expiry components, strength/pack numbers in the product name and
// supplier-code numbers in the Smart row name.
function explainedNumbers(row, index, smartName) {
  const set = new Set();
  const add = (v) => {
    const n = Number(v);
    if (Number.isFinite(n)) set.add(Math.round(n * 100));
  };
  add(index + 1); // serial
  for (const k of ['qty', 'bonus', 'pack', 'disc_pct', 'disc_amt', 'gst',
    'gst_pct', 'further', 'further_pct', 'add_gst', 'adv', 'mrp', 'tp',
    'amount', 'net']) add(row[k]);
  for (const v of row.bonus_candidates || []) add(v);
  if (row.bonus_deal) { add(row.bonus_deal.buy); add(row.bonus_deal.free); }
  for (const v of row.special_prices || []) add(v);
  for (const v of digitRuns(row.batch)) add(v);
  for (const v of digitRuns(row.expiry)) {
    add(v); add(2000 + v); // 7-28 -> month 7, year 28 and 2028
    add(Math.floor((2000 + v) / 10)); // truncated year fragment 202
  }
  for (const v of digitRuns(row.invoice_name)) add(v);
  for (const v of digitRuns(smartName)) add(v);
  const pack = Math.max(1, Number(row.pack) || 1);
  if (pack > 1) { add((Number(row.tp) || 0) / pack); add((Number(row.mrp) || 0) / pack); }
  if (Number(row.qty) > 0) {
    add((Number(row.amount) || 0) / Number(row.qty));
    add((Number(row.net) || 0) / Number(row.qty));
  }
  return set;
}

// Bare integers that are structural on pharmacy invoices (pack
// counts, expiry day, tablet counts) unless written as money.
const STRUCTURAL_INTEGERS = new Set([14, 15, 20, 27, 28, 29, 30, 31]);

function plausibleSmartCandidate(cand, row, explained) {
  const v = cand.value;
  const tp = Number(row.tp) || 0;
  if (!(v > 10)) return false; // serial/qty/bonus ambiguity
  if (v >= 2020 && v <= 2039) return false; // expiry year
  if (explained.has(Math.round(v * 100))) return false;
  if (!cand.decimal && STRUCTURAL_INTEGERS.has(v)) return false;
  // A special price must be a real discount on the printed rate,
  // not a tiny structural number beside a large rate.
  if (tp > 0 && (v >= tp * 0.98 || v < tp * 0.05)) return false;
  return true;
}

// Attach filtered Smart candidate amounts to parsed rows as
// row.smart_prices (separate provenance from old-OCR specials) so
// the total solver can pick only a combination that proves itself
// against the printed total. Never overwrites printed rate/amount.
const GENERIC_TOKENS = new Set(['TAB', 'TABS', 'TABLET', 'TABLETS', 'CAP',
  'CAPSULE', 'CAPSULES', 'SYRUP', 'SYP', 'SUSP', 'SUSPENSION', 'INJ',
  'INJECTION', 'SOLUTION', 'ORAL', 'LIQUID', 'DROPS', 'CREAM', 'OINTMENT',
  'PLUS', 'FORTE', 'ADVANCE', 'PAK', 'MG', 'ML', 'MCG', 'GM']);

function attachCandidates(parsedRows, smartRows) {
  let attached = 0;
  parsedRows.forEach((row, index) => {
    const tokens = nameTokens(row.invoice_name);
    // Distinctive tokens only for identity: TAB/TABLETS/SYRUP ties
    // attached one Smart row to every tablet row in the 14-invoice
    // replay (Al Aziz, Sameel 0118866, Premier).
    const distinctive = [...tokens].filter((t) => t.length >= 3 && !GENERIC_TOKENS.has(t));
    if (!distinctive.length) return;
    let best = null; let bestScore = 0;
    for (const sr of smartRows) {
      const st = nameTokens(sr.name);
      const dScore = distinctive.filter((t) => st.has(t)).length;
      if (!dScore) continue;
      const score = dScore * 10 + [...tokens].filter((t) => st.has(t)).length;
      if (score > bestScore) { bestScore = score; best = sr; }
    }
    if (!best) return;
    // Merge only duplicate Smart rows of the same product (Hafiz
    // Shine-D printed twice, merged by old parser to qty 30).
    const norm = (x) => String(x || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const matched = smartRows.filter((sr) => norm(sr.name) === norm(best.name));
    const explained = explainedNumbers(row, index, best.name);
    const byValue = new Map();
    for (const sr of matched) {
      const cands = sr.candidates && sr.candidates.length
        ? sr.candidates
        : (sr.numbers || []).map((v) => ({ value: v, decimal: !Number.isInteger(v) }));
      for (const cand of cands) {
        if (!plausibleSmartCandidate(cand, row, explained)) continue;
        const key = Math.round(cand.value * 100);
        if (!byValue.has(key) || cand.decimal) byValue.set(key, cand);
      }
    }
    // Cap per row, money-written candidates first, so a dense page
    // cannot explode the solver's combination search.
    const fresh = [...byValue.values()]
      .sort((a, b) => (b.decimal - a.decimal) || (a.value - b.value))
      .slice(0, 4)
      .map((c) => c.value);
    if (!fresh.length) return;
    row.smart_prices = [...new Set([...(row.smart_prices || []), ...fresh])];
    row.flags = [...(row.flags || []),
      'Smart OCR read extra amount(s) on this row — picked only if the printed total matches'];
    attached++;
  });
  return attached;
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], () => {});
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (_) {
      try { child.kill('SIGKILL'); } catch (_) {}
    }
  }
}

// One job = one process, killed in finally. Single-flight: OCR
// help never runs beside another model job.
async function runSmartRead(imageBuffer, { timeoutMs = 10 * 60 * 1000, ramGateFn = ramGate } = {}) {
  if (running) throw new Error('Smart OCR is already reading another invoice.');
  const exe = sidecarExe();
  if (!exe) throw new Error('Smart OCR reader is not installed in this build. Install the full update.');
  if (!modelPresent()) throw new Error('Smart OCR model is not downloaded yet.');
  const gate = ramGateFn();
  if (!gate.ok) throw new Error(gate.reason);
  // One local AI model at a time (shared with the WhatsApp reply
  // assistant): preempt the chat sidecar — it falls back to
  // templates — so MiniCPM and Qwen are never resident together.
  if (!(await localAiLock.acquireWithPreempt('smart-ocr'))) {
    throw new Error('Another AI job is running right now.');
  }
  running = true;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'karobar-smart-ocr-'));
  const imagePath = path.join(tmp, 'page.jpg');
  fs.writeFileSync(imagePath, imageBuffer);
  const physical = Math.max(1, Math.floor(os.cpus().length / 2));
  const threads = Math.max(2, physical - 2);
  const args = [
    '-m', path.join(modelDir(), MODEL_FILES[0].name),
    '--mmproj', path.join(modelDir(), MODEL_FILES[1].name),
    '--image', imagePath,
    '-p', PROMPT,
    '--jinja', '--ctx-size', '4096', '--predict', '1200',
    '--threads', String(threads), '--threads-batch', String(threads + 1),
    '--batch-size', '512', '--ubatch-size', '256',
    '--temp', '0', '--top-k', '1', '--seed', '42',
    '--gpu-layers', '0', '--device', 'none', '--no-mmproj-offload',
    '--fit', 'off', '--no-warmup', '--prio', '-1',
  ];
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(exe, args, {
        cwd: sidecarDir(),
        detached: process.platform !== 'win32',
        windowsHide: true,
        env: { ...process.env, LD_LIBRARY_PATH: sidecarDir(), DYLD_LIBRARY_PATH: sidecarDir() },
      });
      let out = ''; let err = '';
      const timer = setTimeout(() => {
        killTree(child);
        reject(new Error('Smart OCR took too long and was stopped. Please check the rows manually.'));
      }, timeoutMs);
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0 && !out.trim()) {
          reject(new Error(`Smart OCR reader failed (${code}). ${err.split('\n').pop() || ''}`.trim()));
        } else resolve(out);
      });
    });
  } finally {
    running = false;
    localAiLock.release('smart-ocr');
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = {
  MODEL_FILES, DOWNLOAD_BYTES, modelDir, sidecarDir, sidecarExe,
  modelPresent, ramGate, status, startDownload, removeModel,
  needsSmartHelp, parseSmartCandidates, attachCandidates, runSmartRead,
  isRunning: () => running,
};
