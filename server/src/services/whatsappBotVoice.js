'use strict';
// WhatsApp voice-note transcription (2026-12-25): customers ask by
// voice note; the bot must hear it locally. whisper.cpp CLI sidecar
// (pinned b5907, fetched in beforePack like Smart OCR) + Whisper
// small multilingual q5_1 model (~190 MB, downloaded once from
// Settings, SHA-256 verified, removable). No paid API, nothing
// leaves the computer.
//
// Safety shape mirrors Smart OCR / bot model:
// - Default OFF (wa_bot_voice_enabled); no model = no transcription,
//   the note goes to a person, never guessed.
// - One local AI job at a time via localAiLock (shared with Smart
//   OCR and the reply model); voice notes queue serially here.
// - Bounded: max 16 MB file, max 120 s audio, hard process timeout,
//   temp files deleted after. Child process only — a whisper crash
//   can never take the counter down.
// - Confidence comes from whisper token probabilities; the caller
//   hands unclear notes to a person instead of inventing a product.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const localAiLock = require('./localAiLock');

const OWNER = 'whatsapp-voice';
// OpenAI Whisper small (multilingual), ggml q5_1 quantization by the
// whisper.cpp project. Pinned HF revision; size + SHA-256 verified
// against publisher metadata and a real download on 2026-12-25
// (190,085,487 bytes).
const MODEL = {
  id: 'whisper-small-q5_1',
  name: 'ggml-small-q5_1.bin',
  url: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/'
    + '5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small-q5_1.bin',
  size: 190085487,
  sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
};
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
const MAX_AUDIO_SECONDS = 120;
// Medicine-shop vocabulary bias: helps brand/form words survive.
// Prompt only biases spelling; matching/clarification still decide.
const PROMPT = 'City Pharmacy. Panadol, Febrol, Caricef, syrup, '
  + 'capsule, tablet, cream, drops, inhaler, price, available hai, '
  + 'dawai, قیمت, دستیاب ہے';

function modelDir() {
  if (process.env.KAROBAR_WA_VOICE_MODEL_DIR) return process.env.KAROBAR_WA_VOICE_MODEL_DIR;
  if (process.env.KAROBAR_STORAGE_DIR) {
    return path.join(process.env.KAROBAR_STORAGE_DIR, 'whatsapp-bot', 'models');
  }
  return path.join(__dirname, '..', '..', '..', 'storage', 'whatsapp-bot', 'models');
}

function sidecarDir() {
  if (process.env.KAROBAR_WA_VOICE_SIDECAR_DIR) return process.env.KAROBAR_WA_VOICE_SIDECAR_DIR;
  // Packaged: electron passes the extraResources dir. Dev checkout:
  // scripts/fetch-whisper-sidecar.mjs drops it under server/.
  // Patch-updated server may run outside the asar on an older shell
  // that never set the env var — search the usual resources spots.
  const plat = `${process.platform}-${process.arch}`;
  const candidates = [
    path.join(__dirname, '..', '..', 'whisper-sidecar', plat),
    path.join(__dirname, '..', '..', '..', 'whisper-sidecar', plat),
    path.join(__dirname, '..', '..', '..', '..', 'whisper-sidecar', plat),
    path.join(process.resourcesPath || '', 'whisper-sidecar', plat),
  ];
  const exe = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  return candidates.find((d) => fs.existsSync(path.join(d, exe))) || candidates[0];
}

function sidecarExe() {
  if (process.env.KAROBAR_WA_VOICE_EXE) {
    return fs.existsSync(process.env.KAROBAR_WA_VOICE_EXE)
      ? process.env.KAROBAR_WA_VOICE_EXE : null;
  }
  const exe = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli';
  const p = path.join(sidecarDir(), exe);
  return fs.existsSync(p) ? p : null;
}

function modelPresent() {
  try {
    return fs.statSync(path.join(modelDir(), MODEL.name)).size === MODEL.size;
  } catch (_) { return false; }
}

// Small q5_1 peaks around 1 GB. Gate: 4 GB class machine + headroom,
// far lighter than the reply model, so voice works on shop PCs that
// cannot run Qwen.
function ramGate(total = os.totalmem(), free = os.freemem()) {
  if (process.env.KAROBAR_WA_VOICE_RAM_GATE === 'off') {
    return { ok: true, reason: null };
  }
  const GB = 1024 ** 3;
  if (total < 3.5 * GB) {
    return { ok: false, reason: 'Voice-note listening needs a computer with at least 4 GB RAM. Voice notes will go to your team instead.' };
  }
  if (free < 1.1 * GB) {
    return { ok: false, reason: 'Not enough free RAM right now — voice notes will go to your team instead.' };
  }
  return { ok: true, reason: null };
}

let downloadState = null;

function status(enabled) {
  const gate = ramGate();
  return {
    voice_enabled: Boolean(enabled),
    model_id: MODEL.id,
    model_present: modelPresent(),
    sidecar_present: Boolean(sidecarExe()),
    download_bytes: MODEL.size,
    downloading: Boolean(downloadState && !downloadState.done && !downloadState.error),
    download_received: downloadState ? downloadState.received : 0,
    download_error: downloadState ? downloadState.error : null,
    lock_holder: localAiLock.current(),
    ram_ok: gate.ok,
    ram_reason: gate.reason,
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

function removeModel() {
  let removed = 0;
  for (const p of [path.join(modelDir(), MODEL.name),
    `${path.join(modelDir(), MODEL.name)}.part`]) {
    if (fs.existsSync(p)) { fs.unlinkSync(p); removed++; }
  }
  downloadState = null;
  return { removed, model_present: modelPresent() };
}

// --- audio decode -------------------------------------------------
// WhatsApp voice notes are Ogg Opus. whisper-cli reads wav/mp3/flac
// itself; Opus is decoded here (WASM, bounded input) to 16 kHz mono
// WAV. m4a/aac/amr shared files are not decoded — caller hands those
// to a person with a plain reason, never a guess.
function writeWav16k(samples48k) {
  // Decimate 48k -> 16k by 3-sample average (voice band; whisper
  // resamples internally anyway, this just bounds size).
  const n = Math.floor(samples48k.length / 3);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22); buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34); buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = (samples48k[i * 3] + samples48k[i * 3 + 1]
      + samples48k[i * 3 + 2]) / 3;
    const s = Math.max(-1, Math.min(1, v));
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2);
  }
  return buf;
}

async function decodeOggOpusToWav(buffer) {
  // Lazy require: only voice-note path pays the WASM load.
  const { OggOpusDecoder } = require('ogg-opus-decoder');
  const decoder = new OggOpusDecoder();
  try {
    await decoder.ready;
    const { channelData, samplesDecoded, sampleRate } =
      await decoder.decodeFile(buffer);
    if (!samplesDecoded || !channelData?.[0]?.length) {
      throw new Error('Voice note could not be read.');
    }
    const seconds = samplesDecoded / (sampleRate || 48000);
    if (seconds > MAX_AUDIO_SECONDS) {
      throw Object.assign(
        new Error(`Voice note is longer than ${MAX_AUDIO_SECONDS} seconds.`),
        { code: 'voice_too_long' });
    }
    // Mix to mono if stereo, normalize to 48k shape for decimation.
    let mono = channelData[0];
    if (channelData.length > 1) {
      mono = new Float32Array(channelData[0].length);
      for (let i = 0; i < mono.length; i++) {
        let sum = 0;
        for (const ch of channelData) sum += ch[i] || 0;
        mono[i] = sum / channelData.length;
      }
    }
    if ((sampleRate || 48000) !== 48000) {
      // Rare: resample by nearest step to 48k before decimation.
      const ratio = 48000 / sampleRate;
      const out = new Float32Array(Math.floor(mono.length * ratio));
      for (let i = 0; i < out.length; i++) {
        out[i] = mono[Math.min(mono.length - 1, Math.floor(i / ratio))];
      }
      mono = out;
    }
    return { wav: writeWav16k(mono), seconds };
  } finally {
    try { decoder.free(); } catch (_) {}
  }
}

// --- transcription ------------------------------------------------
let queue = Promise.resolve();

function runWhisper({ exe, modelPath, audioPath, outBase, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const threads = Math.max(1, Math.min(4,
      Math.floor(os.cpus().length / 2)));
    const child = spawn(exe, [
      '-m', modelPath,
      '-f', audioPath,
      '-l', 'auto',
      '-t', String(threads),
      '--prompt', PROMPT,
      '-ojf', '-of', outBase,
      '-nt', '-np',
    ], {
      cwd: path.dirname(exe),
      windowsHide: true,
      env: {
        ...process.env,
        // Sidecar shared libs sit beside the exe.
        LD_LIBRARY_PATH: path.dirname(exe),
        DYLD_LIBRARY_PATH: path.dirname(exe),
      },
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(Object.assign(new Error('Voice note took too long to listen to.'),
        { code: 'voice_timeout' }));
    }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Voice listener stopped (${code}). ${stderr.slice(-300)}`));
      } else resolve();
    });
  });
}

function parseWhisperJson(json) {
  const segments = json?.transcription || [];
  const text = segments.map((s) => s.text || '').join(' ')
    .replace(/\s+/g, ' ').trim();
  // Confidence: mean token probability, special tokens excluded.
  const probs = [];
  for (const seg of segments) {
    for (const tok of seg.tokens || []) {
      const t = String(tok.text || '');
      if (!t || t.startsWith('[_') || t.startsWith('<|')) continue;
      if (Number.isFinite(tok.p)) probs.push(tok.p);
    }
  }
  const confidence = probs.length
    ? probs.reduce((a, b) => a + b, 0) / probs.length : 0;
  const language = json?.result?.language || null;
  return { text, confidence, language, tokenCount: probs.length };
}

async function transcribeOnce({ buffer, mime }) {
  const exe = sidecarExe();
  if (!exe) {
    throw Object.assign(
      new Error('Voice listener is not installed in this build. Install the full update.'),
      { code: 'voice_sidecar_missing' });
  }
  if (!modelPresent()) {
    throw Object.assign(
      new Error('Voice model is not downloaded yet. Download it in WhatsApp Settings.'),
      { code: 'voice_model_missing' });
  }
  const gate = ramGate();
  if (!gate.ok) throw Object.assign(new Error(gate.reason), { code: 'voice_ram' });
  if (!buffer || buffer.length === 0) throw new Error('Voice note file is empty.');
  if (buffer.length > MAX_AUDIO_BYTES) {
    throw Object.assign(new Error('Voice note file is too large.'),
      { code: 'voice_too_large' });
  }
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karobar-voice-'));
  try {
    let audioPath;
    let seconds = null;
    if (type === 'audio/ogg' || type === 'audio/opus' || type === '') {
      const decoded = await decodeOggOpusToWav(buffer);
      seconds = decoded.seconds;
      audioPath = path.join(tmpDir, 'note.wav');
      fs.writeFileSync(audioPath, decoded.wav);
    } else if (['audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/amr',
      'audio/3gpp'].includes(type)
      || /\.(m4a|aac|amr)$/i.test(String(mime || ''))) {
      // Shared iPhone audio (m4a/aac/amr): decode with ffmpeg when
      // present (KAROBAR_FFMPEG_PATH or PATH). Native WhatsApp
      // voice notes are Ogg Opus and never need this.
      const { execFileSync } = require('child_process');
      const ffmpeg = process.env.KAROBAR_FFMPEG_PATH || 'ffmpeg';
      const inPath = path.join(tmpDir, 'note-in.audio');
      fs.writeFileSync(inPath, buffer);
      audioPath = path.join(tmpDir, 'note.wav');
      try {
        execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', inPath,
          '-ar', '16000', '-ac', '1', audioPath], { timeout: 60000 });
      } catch (_) {
        throw Object.assign(
          new Error('This audio type cannot be listened to automatically.'),
          { code: 'voice_unsupported_type' });
      }
    } else if (['audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav',
      'audio/flac'].includes(type)) {
      const ext = type.includes('mpeg') || type.includes('mp3') ? 'mp3'
        : type.includes('flac') ? 'flac' : 'wav';
      audioPath = path.join(tmpDir, `note.${ext}`);
      fs.writeFileSync(audioPath, buffer);
    } else {
      throw Object.assign(
        new Error('This audio type cannot be listened to automatically.'),
        { code: 'voice_unsupported_type' });
    }
    const outBase = path.join(tmpDir, 'out');
    const started = Date.now();
    await runWhisper({
      exe,
      modelPath: path.join(modelDir(), MODEL.name),
      audioPath,
      outBase,
      timeoutMs: 240000,
    });
    const json = JSON.parse(fs.readFileSync(`${outBase}.json`, 'utf8'));
    const parsed = parseWhisperJson(json);
    return {
      ...parsed,
      seconds,
      transcribeSeconds: Math.round((Date.now() - started) / 100) / 10,
      model: MODEL.id,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

// Serial queue + shared local-AI lock: voice never runs beside Smart
// OCR or the reply model. Waits for the lock (a customer note is
// worth a short wait) but bounded, then fails soft to a person.
function transcribe(args) {
  const run = async () => {
    const deadline = Date.now() + 180000;
    while (!localAiLock.tryAcquire(OWNER)) {
      if (Date.now() > deadline) {
        throw Object.assign(new Error('Another AI job is running.'),
          { code: 'voice_busy' });
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    try {
      return await transcribeOnce(args);
    } finally {
      localAiLock.release(OWNER);
    }
  };
  queue = queue.then(run, run);
  return queue;
}

module.exports = {
  MODEL, MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS,
  status, startDownload, removeModel, modelPresent, sidecarExe,
  ramGate, transcribe, decodeOggOpusToWav, parseWhisperJson,
};
