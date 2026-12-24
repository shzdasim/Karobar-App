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
    if (!name) continue;
    const numbers = [];
    for (const cell of cells) {
      if (cell === name) continue;
      for (const m of cell.replace(/,/g, '').matchAll(/\d+(?:\.\d{1,2})?/g)) {
        const v = Number(m[0]);
        if (v > 0 && v < 1000000) numbers.push(v);
      }
    }
    if (numbers.length) rows.push({ name, numbers });
  }
  return rows;
}

function nameTokens(s) {
  return new Set(String(s || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ')
    .split(/\s+/).filter((t) => t.length >= 3));
}

// Attach candidate amounts to parsed rows as special_prices so the
// existing total solver can pick the combination that matches the
// printed total. Never overwrites printed rate/amount directly.
function attachCandidates(parsedRows, smartRows) {
  let attached = 0;
  for (const row of parsedRows) {
    const tokens = nameTokens(row.invoice_name);
    let best = null; let bestScore = 0;
    for (const sr of smartRows) {
      const st = nameTokens(sr.name);
      let score = 0;
      for (const t of tokens) if (st.has(t)) score++;
      if (score > bestScore) { bestScore = score; best = sr; }
    }
    if (!best || bestScore === 0) continue;
    const existing = new Set([...(row.special_prices || []), row.tp, row.mrp, row.amount, row.net]
      .filter((v) => v != null).map((v) => Math.round(Number(v) * 100)));
    const fresh = [...new Set(best.numbers)]
      .filter((v) => !existing.has(Math.round(v * 100)) && v !== row.qty && v !== row.bonus);
    if (!fresh.length) continue;
    row.special_prices = [...(row.special_prices || []), ...fresh];
    row.flags = [...(row.flags || []),
      'Smart OCR read extra amount(s) on this row — picked only if the printed total matches'];
    attached++;
  }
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
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  }
}

module.exports = {
  MODEL_FILES, DOWNLOAD_BYTES, modelDir, sidecarDir, sidecarExe,
  modelPresent, ramGate, status, startDownload, removeModel,
  needsSmartHelp, parseSmartCandidates, attachCandidates, runSmartRead,
  isRunning: () => running,
};
