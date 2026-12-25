'use strict';
// WhatsApp reply assistant model (Phase 1, 2026-12-25): optional
// Qwen3.5-2B text-only Q4_K_M GGUF (~1.28 GB), downloaded once from
// Settings (size shown first, SHA-256 verified, removable), run in
// the SAME pinned llama.cpp sidecar bundle as Smart OCR help
// (llama-server beside llama-mtmd-cli in smart-ocr-sidecar/).
//
// Safety shape, per research_notes/local-ai-sidecar-ram-20261225:
// - Default OFF everywhere; no model = deterministic templates only.
// - RAM gate: 8 GB class minimum + free headroom for model peak
//   (~1.9 GB at ctx 4096) + 1.5 GB reserve for Karobar/OS.
// - One model at a time via localAiLock, shared with Smart OCR.
//   Chat only try-acquires (busy = template fallback, never a wait);
//   Smart OCR preempts chat by killing this sidecar.
// - Context 4096, --parallel 1, threads capped below physical cores,
//   --prio -1 (below-normal), mmap default, never mlock.
// - Idle kill after 90 s: process exit returns every byte to the OS,
//   so idle RAM is literally zero. Kill switch / toggle off / model
//   remove also stop it immediately.
// - The model only REWORDS a fact-locked template. The caller
//   validates numbers/names/URLs and falls back to the template on
//   any change, error or timeout. It never answers from memory.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { spawn, execFile } = require('child_process');
const localAiLock = require('./localAiLock');

const OWNER = 'whatsapp-bot';
// Unsloth Q4_K_M quantization of Qwen/Qwen3.5-2B (Apache-2.0),
// pinned revision; size + SHA-256 verified against the publisher
// file metadata on 2026-12-25 (1,280,835,840 bytes = 1.28 GB).
const MODEL = {
  id: 'qwen3.5-2b-q4_k_m',
  name: 'Qwen3.5-2B-Q4_K_M.gguf',
  url: 'https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/'
    + 'f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf',
  size: 1280835840,
  sha256: 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
};
const IDLE_KILL_MS = 90 * 1000;
const CONTEXT_SIZE = 4096;

function modelDir() {
  if (process.env.KAROBAR_WA_BOT_MODEL_DIR) return process.env.KAROBAR_WA_BOT_MODEL_DIR;
  if (process.env.KAROBAR_STORAGE_DIR) {
    return path.join(process.env.KAROBAR_STORAGE_DIR, 'whatsapp-bot', 'models');
  }
  return path.join(__dirname, '..', '..', '..', 'storage', 'whatsapp-bot', 'models');
}

function sidecarDir() {
  if (process.env.KAROBAR_WA_BOT_SIDECAR_DIR) return process.env.KAROBAR_WA_BOT_SIDECAR_DIR;
  if (process.env.KAROBAR_SMART_OCR_SIDECAR_DIR) {
    return process.env.KAROBAR_SMART_OCR_SIDECAR_DIR;
  }
  return path.join(__dirname, '..', '..', '..', 'smart-ocr-sidecar',
    `${process.platform}-${process.arch}`);
}

function sidecarExe() {
  if (process.env.KAROBAR_WA_BOT_SIDECAR_EXE) {
    return fs.existsSync(process.env.KAROBAR_WA_BOT_SIDECAR_EXE)
      ? process.env.KAROBAR_WA_BOT_SIDECAR_EXE : null;
  }
  const exe = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const p = path.join(sidecarDir(), exe);
  return fs.existsSync(p) ? p : null;
}

function modelPresent() {
  try {
    return fs.statSync(path.join(modelDir(), MODEL.name)).size === MODEL.size;
  } catch (_) { return false; }
}

// Same gate shape as Smart OCR: total < 8 GB class = unavailable;
// free must cover the model peak (~1.9 GB) + 1.5 GB Karobar reserve.
function ramGate(total = os.totalmem(), free = os.freemem()) {
  const GB = 1024 ** 3;
  if (total < 7.5 * GB) {
    return { ok: false, reason: 'The AI reply assistant needs a computer with at least 8 GB RAM. Replies will use the built-in wording instead.' };
  }
  if (free < 3.4 * GB) {
    return { ok: false, reason: 'Not enough free RAM right now — replies will use the built-in wording instead.' };
  }
  return { ok: true, reason: null };
}

let downloadState = null; // {received,total,error,done}
let server = null; // {child, port, apiKey, idleTimer, startedAt, requests}

function status(enabled) {
  const gate = ramGate();
  return {
    model_enabled: Boolean(enabled),
    model_id: MODEL.id,
    model_present: modelPresent(),
    sidecar_present: Boolean(sidecarExe()),
    download_bytes: MODEL.size,
    downloading: Boolean(downloadState && !downloadState.done && !downloadState.error),
    download_received: downloadState ? downloadState.received : 0,
    download_error: downloadState ? downloadState.error : null,
    running: Boolean(server),
    lock_holder: localAiLock.current(),
    ram_ok: gate.ok,
    ram_reason: gate.reason,
    total_ram_gb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    context_size: CONTEXT_SIZE,
    idle_kill_seconds: IDLE_KILL_MS / 1000,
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

async function downloadModel(state) {
  const dest = path.join(modelDir(), MODEL.name);
  if (fs.existsSync(dest) && fs.statSync(dest).size === MODEL.size) {
    state.received = MODEL.size;
    return;
  }
  const part = `${dest}.part`;
  let offset = fs.existsSync(part) ? fs.statSync(part).size : 0;
  if (offset > MODEL.size) { fs.unlinkSync(part); offset = 0; }
  state.received = offset;
  const headers = offset ? { Range: `bytes=${offset}-` } : {};
  const res = await fetch(MODEL.url, { headers, redirect: 'follow' });
  if (!res.ok && res.status !== 206) {
    throw new Error(`Download failed (${res.status}). Check internet and try again.`);
  }
  if (offset && res.status !== 206) { state.received = 0; offset = 0; }
  const out = fs.createWriteStream(part, { flags: offset ? 'a' : 'w' });
  for await (const chunk of res.body) {
    out.write(chunk);
    state.received += chunk.length;
  }
  await new Promise((resolve, reject) => out.end((e) => (e ? reject(e) : resolve())));
  if (fs.statSync(part).size !== MODEL.size) {
    throw new Error('Download incomplete. Press Download again to continue.');
  }
  const digest = await sha256File(part);
  if (digest !== MODEL.sha256) {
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
  const state = { received: 0, total: MODEL.size, error: null, done: false };
  downloadState = state;
  downloadModel(state)
    .then(() => { state.done = true; })
    .catch((e) => { state.error = e.message; });
  return state;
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

// Stop the sidecar now (idle timer, kill switch, toggle off, Smart
// OCR preemption, model remove). Releases the shared AI lock.
function stopServer() {
  if (!server) { localAiLock.release(OWNER); return false; }
  const { child, idleTimer } = server;
  server = null;
  if (idleTimer) clearTimeout(idleTimer);
  killTree(child);
  localAiLock.release(OWNER);
  return true;
}
localAiLock.registerPreemptor(OWNER, async () => { stopServer(); });

function removeModel() {
  stopServer();
  let removed = 0;
  for (const p of [path.join(modelDir(), MODEL.name),
    `${path.join(modelDir(), MODEL.name)}.part`]) {
    if (fs.existsSync(p)) { fs.unlinkSync(p); removed++; }
  }
  downloadState = null;
  return { removed, model_present: modelPresent() };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function armIdleTimer() {
  if (!server) return;
  if (server.idleTimer) clearTimeout(server.idleTimer);
  const ms = Number(process.env.KAROBAR_WA_BOT_IDLE_MS) || IDLE_KILL_MS;
  server.idleTimer = setTimeout(() => { stopServer(); }, ms);
  if (server.idleTimer.unref) server.idleTimer.unref();
}

async function waitHealthy(port, apiKey, child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`AI reader stopped while starting (${child.exitCode}).`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) return;
      lastErr = new Error(`health ${res.status}`);
    } catch (e) { lastErr = e; }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`AI reader did not start in time. ${lastErr ? lastErr.message : ''}`.trim());
}

// Start (or reuse) the llama-server sidecar. Throws with a plain
// reason on any gate failure — the caller falls back to templates.
async function ensureServer({ timeoutMs = 120000, ramGateFn = ramGate } = {}) {
  if (server && server.child.exitCode === null) { armIdleTimer(); return server; }
  const exe = sidecarExe();
  if (!exe) throw new Error('AI reader is not installed in this build. Install the full update.');
  if (!modelPresent()) throw new Error('AI model is not downloaded yet.');
  const gate = ramGateFn();
  if (!gate.ok) throw new Error(gate.reason);
  if (!localAiLock.tryAcquire(OWNER)) {
    throw new Error('Another AI job is running right now.');
  }
  try {
    const port = await freePort();
    const apiKey = crypto.randomBytes(24).toString('hex');
    const physical = Math.max(1, Math.floor(os.cpus().length / 2));
    const threads = Math.max(2, physical - 2);
    const args = [
      '--host', '127.0.0.1', '--port', String(port),
      '--api-key', apiKey,
      '-m', path.join(modelDir(), MODEL.name),
      '--ctx-size', String(CONTEXT_SIZE),
      '--parallel', '1',
      '--threads', String(threads), '--threads-batch', String(threads + 1),
      '--batch-size', '512', '--ubatch-size', '256',
      '--gpu-layers', '0', '--fit', 'off', '--no-warmup', '--prio', '-1',
      '--jinja',
    ];
    const child = spawn(exe, args, {
      cwd: fs.existsSync(sidecarDir()) ? sidecarDir() : os.tmpdir(),
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: { ...process.env, LD_LIBRARY_PATH: sidecarDir(), DYLD_LIBRARY_PATH: sidecarDir() },
    });
    let errTail = '';
    child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
    child.stdout.on('data', () => {});
    server = { child, port, apiKey, idleTimer: null, startedAt: Date.now(), requests: 0 };
    child.on('close', () => {
      if (server && server.child === child) {
        if (server.idleTimer) clearTimeout(server.idleTimer);
        server = null;
        localAiLock.release(OWNER);
      }
    });
    child.on('error', () => {});
    await waitHealthy(port, apiKey, child, timeoutMs);
    server.errTail = () => errTail;
    armIdleTimer();
    return server;
  } catch (e) {
    stopServer();
    throw e;
  }
}

// Ask the model to reword ONE fact-locked template reply. Returns
// the raw model text; the caller MUST validate it against the facts
// before anything customer-facing uses it.
async function reword({ template, language, facts, timeoutMs = 60000 } = {}) {
  const srv = await ensureServer();
  srv.requests += 1;
  armIdleTimer();
  const langName = language === 'ur' ? 'Urdu script'
    : language === 'roman_ur' ? 'Roman Urdu' : 'English';
  const prompt = [
    'You reword one short pharmacy WhatsApp reply.',
    `Reply language: ${langName}. Keep the same language.`,
    'Rules: keep every number, price, name, order reference and link EXACTLY as written.',
    'Do not add any new fact, price, time, promise or medical advice.',
    'Keep it short and polite. Output only the reworded reply, nothing else.',
    `Facts (locked): ${JSON.stringify(facts || {})}`,
    `Reply to reword: ${template}`,
  ].join('\n');
  const res = await fetch(`http://127.0.0.1:${srv.port}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${srv.apiKey}`,
    },
    body: JSON.stringify({
      model: MODEL.id,
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      top_k: 1,
      seed: 42,
      max_tokens: 220,
      // Qwen3.5 non-thinking: an empty think block keeps it direct.
      chat_template_kwargs: { enable_thinking: false },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  armIdleTimer();
  if (!res.ok) throw new Error(`AI reader answered ${res.status}.`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content;
  if (!text || !String(text).trim()) throw new Error('AI reader returned no text.');
  return String(text).trim()
    .replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

module.exports = {
  MODEL, OWNER, IDLE_KILL_MS, CONTEXT_SIZE,
  modelDir, sidecarDir, sidecarExe, modelPresent, ramGate, status,
  startDownload, removeModel, ensureServer, stopServer, reword,
  isRunning: () => Boolean(server),
};
