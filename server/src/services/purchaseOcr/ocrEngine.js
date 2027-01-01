// Invoice OCR Health Linkers layout build (Graphite clean re-publish retrigger 2)
// Invoice OCR row-anchoring build
// Invoice OCR rigorous second read build
'use strict';
// Purchase-invoice OCR engine (Phase 1 backend): PP-OCRv6-small det+rec
// + v5 arabic rec dual-read, fully offline ONNX. Node port of
// karobar-ocr-phase0/src/ocr_onnx.py (own DB post-process: threshold +
// connected components + bbox unclip; CTC decode). No paid API.
// Models live in server/ocr-models/ (38MB, .onnx gitignored — see its
// README; packaging extraResources is a later installer step).
// Sessions lazy-load on first scan; missing models/runtime fail loud
// with a clear message, never silently.
//
// Speed (2026-12-23): recognition is BATCHED (crops bucketed by width,
// padded to the bucket width, one tensor per bucket) and crops are
// bilinear-resized by hand straight from the decoded raw image into
// the batch tensor — no per-crop sharp pipeline, no crop copies.
// Single-pass detector size (chooseDetMax): page-like photos
// (height/width <= 1.5, e.g. Premier A4-style dense tables) read at
// detMax 2048; tall strip photos (CH-style) at 1600. Measured on the
// two real invoices: Premier 1600 merges/clips rows (8+3 garbled rows)
// while 2048 gives 10+3 clean rows; CH 2048 breaks the header/columns
// (0 rows) while 1600 gives 31/31 arithmetic-exact rows. The route
// therefore OCRs each page ONCE (it used to probe at 1600 and re-OCR
// Premier pages at 2048, paying both). Arabic dual-read is skipped for
// numeric/short latin lines (it can never help a qty/amount cell).
// ocrImage returns a timing breakdown (ms) for honest speed reports.
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const MODELS_DIR = process.env.KAROBAR_OCR_MODELS_DIR ||
  path.join(__dirname, '..', '..', '..', 'ocr-models');
const MODEL_FILES = {
  det: 'v6_small_det.onnx',
  rec: 'v6_small_rec.onnx',
  recDict: 'v6_small_rec.yml',
  arabicRec: 'v5_arabic_rec.onnx',
  arabicDict: 'v5_arabic_rec.yml',
};
const REC_H = 48; // fixed by the rec model input shape
// Detector input normalization (ImageNet mean/std), byte-indexed.
const DET_LUT = [0, 1, 2].map((c) => {
  const mean = [0.485, 0.456, 0.406][c];
  const std = [0.229, 0.224, 0.225][c];
  const lut = new Float32Array(256);
  for (let v = 0; v < 256; v++) lut[v] = (v / 255 - mean) / std;
  return lut;
});

function modelsPresent() {
  return Object.values(MODEL_FILES).every((f) => {
    try { return fs.statSync(path.join(MODELS_DIR, f)).size > 0; } catch (_) { return false; }
  });
}

// Where would the models come from on this machine? Drives the panel
// guidance when they are missing (2026-12-23: a fresh git pull on a
// dev Mac showed "install the full update", which is wrong there —
// the .onnx files are gitignored, so a checkout never has them until
// `npm run ocr:models` downloads them).
//   'packaged' — full installer: main.cjs found resources/ocr-models
//                and passed KAROBAR_OCR_MODELS_DIR.
//   'dev'      — git checkout: Electron unpackaged (KAROBAR_DEV=1
//                from main.cjs) or plain `node server/...` (the
//                packaged app always sets KAROBAR_STORAGE_DIR).
//   'installed'— packaged app whose shell predates OCR (patch update
//                cannot carry models): full update is the fix.
function modelsSource(env = process.env) {
  if (env.KAROBAR_OCR_MODELS_DIR) return 'packaged';
  if (env.KAROBAR_DEV === '1' || !env.KAROBAR_STORAGE_DIR) return 'dev';
  return 'installed';
}

function loadDict(ymlPath) {
  const chars = [];
  let inDict = false;
  for (const line of fs.readFileSync(ymlPath, 'utf8').split(/\r?\n/)) {
    if (line.includes('character_dict:')) { inDict = true; continue; }
    if (inDict) {
      const m = line.match(/^\s+-\s?(.*)$/);
      if (m) {
        const v = m[1].trim();
        chars.push(v === "''" ? ' ' : v.replace(/^['"]|['"]$/g, ''));
      } else if (line.trim() && !line.startsWith(' ')) break;
    }
  }
  return chars;
}

let sessionsPromise = null;
let sessionsLoaded = false;

async function loadSessions() {
  if (sessionsPromise) return sessionsPromise;
  sessionsPromise = (async () => {
    if (!modelsPresent()) {
      throw new Error(`Purchase OCR models missing in ${MODELS_DIR} ` +
        `(need ${Object.values(MODEL_FILES).join(', ')}). ` +
        'Models are not in git (38MB); see server/ocr-models/README.md.');
    }
    let ort;
    try {
      ort = require('onnxruntime-node');
    } catch (e) {
      throw new Error('onnxruntime-node is not installed in this build ' +
        '(purchase OCR unavailable). ' + (e && e.message ? e.message : ''));
    }
    let sharp;
    try {
      sharp = require('sharp');
    } catch (e) {
      throw new Error('sharp is not installed in this build (purchase OCR unavailable).');
    }
    const threads = Math.max(1, Math.min(8, (os.cpus() || []).length || 4));
    const opts = {
      executionProviders: ['cpu'],
      intraOpNumThreads: threads,
      graphOptimizationLevel: 'all',
      logSeverityLevel: 3, // errors only; model warnings spam the log
    };
    const [det, rec, arabicRec] = await Promise.all([
      ort.InferenceSession.create(path.join(MODELS_DIR, MODEL_FILES.det), opts),
      ort.InferenceSession.create(path.join(MODELS_DIR, MODEL_FILES.rec), opts),
      ort.InferenceSession.create(path.join(MODELS_DIR, MODEL_FILES.arabicRec), opts),
    ]);
    const engine = {
      ort, sharp, det, rec, arabicRec, threads,
      chars: loadDict(path.join(MODELS_DIR, MODEL_FILES.recDict)),
      arabicChars: loadDict(path.join(MODELS_DIR, MODEL_FILES.arabicDict)),
    };
    sessionsLoaded = true;
    return engine;
  })().catch((e) => { sessionsPromise = null; throw e; });
  return sessionsPromise;
}

function engineReady() { return sessionsLoaded; }

// Warm the ONNX sessions ahead of the first scan (panel mount calls
// POST /warmup) so session load (~seconds) is not paid inside the
// user's first Scan click. Fire-and-forget safe: errors surface on scan.
async function warmup() {
  const t0 = Date.now();
  await loadSessions();
  return { ready: sessionsLoaded, ms: Date.now() - t0 };
}

// Single-pass detector size from photo shape (see header). An explicit
// detMax option always wins (tests/benchmarks).
function chooseDetMax(width, height) {
  if (!width || !height) return 1600;
  return height / width <= 1.5 ? 2048 : 1600;
}

// Arabic dual-read only where it can help: a weak latin read with real
// letters. Numeric cells (qty/amount/batch digits), percentages and
// 1-3 char fragments are never Urdu prose — skip them.
function isArabicCandidate(text, conf) {
  if (conf >= 0.75) return false;
  const t = String(text || '').trim();
  if (t.length < 4) return false;
  if (/^[\d\s.,\/~\-+%()]+$/.test(t)) return false;
  return /[A-Za-z]{3,}/.test(t);
}

// Connected components (4-connectivity, scipy ndimage.label default) on
// the DB probability mask. Returns bboxes with mean mask probability.
function detBoxes(prob, pw, ph, scale, imgW, imgH) {
  const mask = new Uint8Array(pw * ph);
  for (let i = 0; i < pw * ph; i++) mask[i] = prob[i] > 0.2 ? 1 : 0;
  const label = new Int32Array(pw * ph).fill(-1);
  const boxes = [];
  const stack = [];
  for (let start = 0; start < pw * ph; start++) {
    if (!mask[start] || label[start] !== -1) continue;
    let minX = pw, maxX = 0, minY = ph, maxY = 0, count = 0, probSum = 0;
    stack.length = 0;
    stack.push(start);
    label[start] = start;
    while (stack.length) {
      const idx = stack.pop();
      const x = idx % pw; const y = (idx / pw) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      count++; probSum += prob[idx];
      if (x > 0 && mask[idx - 1] && label[idx - 1] === -1) { label[idx - 1] = start; stack.push(idx - 1); }
      if (x < pw - 1 && mask[idx + 1] && label[idx + 1] === -1) { label[idx + 1] = start; stack.push(idx + 1); }
      if (y > 0 && mask[idx - pw] && label[idx - pw] === -1) { label[idx - pw] = start; stack.push(idx - pw); }
      if (y < ph - 1 && mask[idx + pw] && label[idx + pw] === -1) { label[idx + pw] = start; stack.push(idx + pw); }
    }
    const bw = maxX - minX + 1; const bh = maxY - minY + 1;
    if (bh < 4 || bw < 4) continue;
    if (probSum / count < 0.45) continue;
    // Unclip approx (DB rule), capped — same as Phase 0.
    const pad = Math.min(18, Math.max(3, Math.round((bh * bw) / Math.max(1, 2 * (bh + bw)) * 1.4)));
    // Extra rightward expansion: Phase 0 detector boxes clipped
    // right-edge digits (TP/Amount/GST/Net truncated). Expand the right
    // edge further so the last digit(s) fall inside the rec crop;
    // arithmetic validation in tableParse still flags any repair.
    const padRight = pad + Math.min(4, Math.max(2, Math.round(bh * 0.12)));
    boxes.push({
      x: Math.max(0, Math.round((minX - pad) / scale)),
      y: Math.max(0, Math.round((minY - pad) / scale)),
      x1: Math.min(imgW, Math.round((maxX + 1 + padRight) / scale)),
      y1: Math.min(imgH, Math.round((maxY + 1 + pad) / scale)),
    });
  }
  // Merge boxes on same line with small x-gap (word -> line), keep
  // columns apart — same rule as Phase 0.
  boxes.sort((a, b) => a.y - b.y || a.x - b.x);
  const merged = [];
  for (const b of boxes) {
    const p = merged[merged.length - 1];
    if (p) {
      const overlap = Math.min(p.y1, b.y1) - Math.max(p.y, b.y);
      if (overlap > 0.5 * Math.min(p.y1 - p.y, b.y1 - b.y) && b.x - p.x1 >= 0 && b.x - p.x1 < 28) {
        p.y = Math.min(p.y, b.y); p.x1 = b.x1; p.y1 = Math.max(p.y1, b.y1);
        continue;
      }
    }
    merged.push({ ...b });
  }
  return merged;
}

// Bilinear crop+resize from the decoded raw image straight into a
// CHW float tensor slot, normalized (v/127.5 - 1) == ((v/255-0.5)/0.5).
// `slot` is the item's base offset in `input`; the item occupies
// [3, REC_H, bucketW] and only the first `nw` columns are written
// (the rest stays 0 = mid-grey padding).
function bilinearCropToTensor(data, imgW, channels, box, nw, bucketW, input, slot) {
  const cropW = box.x1 - box.x;
  const cropH = box.y1 - box.y;
  const x0s = new Int32Array(nw);
  const xfs = new Float32Array(nw);
  for (let dx = 0; dx < nw; dx++) {
    let sx = (dx + 0.5) * cropW / nw - 0.5;
    if (sx < 0) sx = 0; else if (sx > cropW - 1) sx = cropW - 1;
    const x0 = Math.floor(sx);
    x0s[dx] = x0;
    xfs[dx] = sx - x0;
  }
  const plane = REC_H * bucketW;
  for (let dy = 0; dy < REC_H; dy++) {
    let sy = (dy + 0.5) * cropH / REC_H - 0.5;
    if (sy < 0) sy = 0; else if (sy > cropH - 1) sy = cropH - 1;
    const y0 = Math.floor(sy);
    const y1 = Math.min(y0 + 1, cropH - 1);
    const fy = sy - y0;
    const row0 = (box.y + y0) * imgW + box.x;
    const row1 = (box.y + y1) * imgW + box.x;
    const outRow = slot + dy * bucketW;
    for (let dx = 0; dx < nw; dx++) {
      const x0 = x0s[dx];
      const x1 = Math.min(x0 + 1, cropW - 1);
      const fx = xfs[dx];
      const i00 = (row0 + x0) * channels;
      const i10 = (row0 + x1) * channels;
      const i01 = (row1 + x0) * channels;
      const i11 = (row1 + x1) * channels;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;
      for (let c = 0; c < 3; c++) {
        const v = data[i00 + c] * w00 + data[i10 + c] * w10 +
          data[i01 + c] * w01 + data[i11 + c] * w11;
        input[outRow + c * plane + dx] = v / 127.5 - 1;
      }
    }
  }
}

// CTC greedy decode of one item inside a batch output.
function ctcDecode(probs, itemOffset, steps, classes, chars) {
  let text = ''; let scoreSum = 0; let scoreCount = 0; let prev = -1;
  for (let t = 0; t < steps; t++) {
    let best = 0; let bestVal = -Infinity;
    const base = itemOffset + t * classes;
    for (let c = 0; c < classes; c++) {
      if (probs[base + c] > bestVal) { bestVal = probs[base + c]; best = c; }
    }
    if (best !== 0 && best !== prev) {
      text += best - 1 < chars.length ? chars[best - 1] : ' ';
      scoreSum += bestVal; scoreCount++;
    }
    prev = best;
  }
  return { text: text.trim(), conf: scoreCount ? scoreSum / scoreCount : 0 };
}

// Tight width buckets (32px classes): padding a crop far beyond its
// natural width measurably changes CTC reads (batch/expiry tails), so
// bucket padding is kept <=31px while still batching neighbours.
function widthClass(nw) {
  return nw <= 512 ? Math.ceil(nw / 32) * 32 : Math.ceil(nw / 64) * 64;
}
function recWidth(box) {
  const cropW = box.x1 - box.x;
  const cropH = box.y1 - box.y;
  if (cropW <= 0 || cropH <= 0) return 0;
  return Math.max(16, Math.min(1600, Math.round(REC_H * cropW / cropH)));
}

// Batched recognition: bucket boxes by rec width, pad each bucket to
// its widest crop (rounded up to 16), one ORT run per chunk.
// Returns [{text, conf}] aligned with `boxes`; timing into `timing`.
async function recognizeBatch(engine, sess, chars, img, boxes, timing) {
  const results = boxes.map(() => ({ text: '', conf: 0 }));
  const items = [];
  boxes.forEach((box, i) => {
    const nw = recWidth(box);
    if (nw) items.push({ box, i, nw });
  });
  if (!items.length) return results;
  const buckets = new Map();
  for (const it of items) {
    const cls = widthClass(it.nw);
    if (!buckets.has(cls)) buckets.set(cls, []);
    buckets.get(cls).push(it);
  }
  const chunks = [];
  for (const cls of [...buckets.keys()].sort((a, b) => a - b)) {
    const group = buckets.get(cls).sort((a, b) => a.nw - b.nw);
    const maxBatch = cls <= 256 ? 32 : cls <= 512 ? 16 : 8;
    for (let s = 0; s < group.length; s += maxBatch) {
      chunks.push(group.slice(s, s + maxBatch));
    }
  }
  // Bucket chunks run concurrently (cap 4): a single ORT run does not
  // saturate the CPU, and parallel pages proved concurrency wins here.
  // Results are index-addressed, so reads are identical to sequential.
  let next = 0;
  const runWall0 = Date.now();
  async function worker() {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      const bucketW = Math.max(16, Math.ceil(Math.max(...chunk.map((c) => c.nw)) / 16) * 16);
      const input = new Float32Array(chunk.length * 3 * REC_H * bucketW);
      let t = Date.now();
      chunk.forEach((it, k) => {
        bilinearCropToTensor(img.data, img.width, img.channels, it.box,
          it.nw, bucketW, input, k * 3 * REC_H * bucketW);
      });
      if (timing) timing.rec_prep_ms += Date.now() - t;
      const tensor = new engine.ort.Tensor('float32', input, [chunk.length, 3, REC_H, bucketW]);
      const out = await sess.run({ [sess.inputNames[0]]: tensor });
      const result = out[sess.outputNames[0]];
      const [, steps, classes] = result.dims;
      t = Date.now();
      chunk.forEach((it, k) => {
        results[it.i] = ctcDecode(result.data, k * steps * classes, steps, classes, chars);
      });
      if (timing) timing.rec_decode_ms += Date.now() - t;
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(4, chunks.length) }, () => worker()));
  if (timing) timing.rec_run_ms += Date.now() - runWall0;
  return results;
}

// Second-read repairs for known clipping shapes, batched:
//  (a) tall low-confidence boxes = two printed lines merged vertically
//      (e.g. "*BRONOCHLGSUPML" h=45 vs typical 20): re-read the top
//      and bottom 65%; split into two lines when both read cleanly
//      and differ, else keep the better single read.
//  (b) batch/expiry cell merged with the amount column
//      ("261Q258~/10-2507" = batch/10-2? + amount 507): re-read the
//      left part up to the expiry year so amount digits cannot pose
//      as the expiry year; the parser then flags a clipped expiry
//      honestly instead of trusting a wrong year (10-25).
// True when `fullText` carries a complete MM-YY expiry for the same
// batch token + month that `clippedText` read with a 1-digit year.
function preferFullYearRead(fullText, clippedText) {
  const full = String(fullText || '').match(/^([A-Za-z0-9]{4,})[\/~\-]+(\d{1,2})-(\d{2})[;:]?$/);
  const clip = String(clippedText || '').match(/^([A-Za-z0-9]{4,})[\/~\-]+(\d{1,2})-(\d)[;:]?$/);
  return Boolean(full && clip && full[1] === clip[1]
    && Number(full[2]) === Number(clip[2]) && full[3].startsWith(clip[3]));
}

async function secondReads(engine, img, lines, timing) {
  const heights = lines.map((l) => l.y1 - l.y).sort((a, b) => a - b);
  const medianH = heights.length ? heights[Math.floor(heights.length / 2)] : 0;
  const batchWidths = lines
    .filter((l) => /^[A-Za-z0-9]{4,}[\/~]+\d{1,2}-\d/.test(l.text))
    .map((l) => l.x1 - l.x).sort((a, b) => a - b);
  const medianBatchW = batchWidths.length >= 3
    ? batchWidths[Math.floor(batchWidths.length / 2)] : 0;
  const jobs = []; // {lineIdx, kind, box}
  // Tall-box candidates: plausible text lines only (footer watermark
  // junk boxes are tall too and must not burn second-read time).
  const tallIdx = new Set(lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => medianH && (l.y1 - l.y) >= medianH * 1.7 &&
      (l.y1 - l.y) >= 28 && l.conf >= 0.35 && l.conf < 0.85 &&
      l.text.trim().length >= 3 && (l.x1 - l.x) >= 60)
    .sort((a, b) => b.l.conf - a.l.conf)
    .slice(0, 16)
    .map(({ i }) => i));
  lines.forEach((l, i) => {
    const h = l.y1 - l.y;
    if (tallIdx.has(i)) {
      jobs.push({ lineIdx: i, kind: 'top', box: { x: l.x, y: l.y, x1: l.x1, y1: l.y + Math.round(h * 0.65) } });
      jobs.push({ lineIdx: i, kind: 'bottom', box: { x: l.x, y: l.y + Math.round(h * 0.35), x1: l.x1, y1: l.y1 } });
    }
    const m = l.text.match(/^([A-Za-z0-9]{4,})[\/~]+(\d{1,2})-(\d{2})(\d{2,})$/);
    if (m) {
      const keepFrac = (l.text.length - m[4].length) / l.text.length;
      const x1 = l.x + Math.max(20, Math.round((l.x1 - l.x) * keepFrac));
      if (x1 < l.x1 - 8) {
        jobs.push({ lineIdx: i, kind: 'batchLeft', box: { x: l.x, y: l.y, x1, y1: l.y1 } });
        // Tight crop at the page's typical batch width: if the loose
        // crop's expiry year was really an amount digit, the tight
        // crop reads a clipped year and the parser flags it — a
        // flagged clip beats a wrong year passing clean.
        if (medianBatchW) {
          // 1.15x, not 1.05x: the tighter crop clipped the final
          // expiry-year digit ("10-27" read "10-2", full-test D4).
          const tx1 = l.x + Math.round(medianBatchW * 1.15);
          if (tx1 < x1 - 8) {
            jobs.push({ lineIdx: i, kind: 'batchTight', box: { x: l.x, y: l.y, x1: tx1, y1: l.y1 } });
          }
        }
      }
    } else if (medianBatchW && (l.x1 - l.x) > medianBatchW * 1.35 &&
        /^[A-Za-z0-9]{4,}[\/~]+\d{1,2}-\d{1,2}[;:]?$/.test(l.text)) {
      // Batch box far wider than the page's other batch boxes: it has
      // swallowed the amount column and an amount digit may be posing
      // as the expiry year ("261Q258~/10-25", box 130px vs ~80px
      // typical; true expiry 10-27, 5 is the amount's first digit).
      // Re-read at typical batch width; a clipped year then flags
      // honestly in the parser instead of a wrong year passing clean.
      const x1 = l.x + Math.round(medianBatchW * 1.15);
      jobs.push({ lineIdx: i, kind: 'batchLeft', box: { x: l.x, y: l.y, x1, y1: l.y1 } });
    }
  });
  if (!jobs.length) return lines;
  const t0 = Date.now();
  const reads = await recognizeBatch(engine, engine.rec, engine.chars, img,
    jobs.map((j) => j.box), null); // wall time counted in second_read_ms
  if (timing) timing.second_read_ms += Date.now() - t0;
  if (process.env.KAROBAR_OCR_DEBUG) {
    jobs.forEach((j, k) => console.error('[ocr second-read]', j.kind,
      JSON.stringify(lines[j.lineIdx].text), '->', JSON.stringify(reads[k].text),
      reads[k].conf.toFixed(3), JSON.stringify(j.box)));
  }
  const byLine = new Map();
  jobs.forEach((j, k) => {
    if (!byLine.has(j.lineIdx)) byLine.set(j.lineIdx, {});
    byLine.get(j.lineIdx)[j.kind] = { ...reads[k], box: j.box };
  });
  const out = [];
  lines.forEach((l, i) => {
    const r = byLine.get(i);
    if (!r) { out.push(l); return; }
    let cur = l;
    const batchToken = (t) => (String(t).match(/^([A-Za-z0-9]{4,})/) || [])[1];
    const batchOk = (read) => read &&
      /^[A-Za-z0-9]{4,}[\/~\-]+\d{1,2}-\d{1,2}[;:]?$/.test(read.text) &&
      batchToken(read.text) === batchToken(l.text);
    if (batchOk(r.batchLeft)) {
      cur = { ...cur, text: r.batchLeft.text, conf: Math.round(r.batchLeft.conf * 1000) / 1000 };
    }
    if (batchOk(r.batchTight) && r.batchTight.text !== cur.text
      && !preferFullYearRead(cur.text, r.batchTight.text)) {
      // Tight crop disagrees: trust it so the parser flags a clip
      // instead of a merged amount digit posing as the expiry year —
      // UNLESS the left crop already read a full 2-digit year for the
      // same batch+month and the tight crop merely clipped it
      // ("10-27" vs "10-2"): the full year wins, never invented.
      cur = { ...cur, text: r.batchTight.text, conf: Math.round(r.batchTight.conf * 1000) / 1000 };
    }
    if (r.top && r.bottom) {
      const norm = (s) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const bothClean = r.top.conf >= 0.9 && r.bottom.conf >= 0.9 &&
        r.top.text.length >= 3 && r.bottom.text.length >= 3 &&
        norm(r.top.text) !== norm(r.bottom.text) &&
        !norm(r.top.text).includes(norm(r.bottom.text)) &&
        !norm(r.bottom.text).includes(norm(r.top.text));
      if (bothClean) {
        out.push({ ...cur, y1: r.top.box.y1, text: r.top.text, conf: Math.round(r.top.conf * 1000) / 1000 });
        out.push({ ...cur, y: r.bottom.box.y, text: r.bottom.text, conf: Math.round(r.bottom.conf * 1000) / 1000 });
        return;
      }
      const best = r.top.conf >= r.bottom.conf ? r.top : r.bottom;
      if (best.conf > cur.conf + 0.08 && best.text.length >= 3) {
        cur = { ...cur, text: best.text, conf: Math.round(best.conf * 1000) / 1000 };
      }
    }
    out.push(cur);
  });
  return out;
}

/**
 * OCR one image buffer. Returns {lines:[{x,y,x1,y1,text,conf,arabic_alt?}],
 * seconds, width, height, detMax, timing:{..._ms}}. Throws with a clear
 * message when models or runtime are missing.
 */
async function ocrImage(buffer, { detMax = null } = {}) {
  const engine = await loadSessions();
  const t0 = Date.now();
  const timing = {
    decode_ms: 0, det_prep_ms: 0, det_run_ms: 0, det_boxes_ms: 0,
    rec_prep_ms: 0, rec_run_ms: 0, rec_decode_ms: 0,
    second_read_ms: 0, arabic_ms: 0, total_ms: 0,
  };
  let t = Date.now();
  const { data, info } = await engine.sharp(buffer).rotate()
    .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  timing.decode_ms = Date.now() - t;
  const imgW = info.width; const imgH = info.height;
  const channels = info.channels;
  const img = { data, width: imgW, height: imgH, channels };
  const usedDetMax = detMax || chooseDetMax(imgW, imgH);
  const scale = Math.min(1.25, usedDetMax / Math.max(imgW, imgH));
  const nw = Math.max(32, Math.floor(imgW * scale / 32) * 32);
  const nh = Math.max(32, Math.floor(imgH * scale / 32) * 32);
  t = Date.now();
  // Resize from the already-decoded raw image (no second JPEG decode).
  const small = await engine.sharp(data, { raw: { width: imgW, height: imgH, channels } })
    .resize(nw, nh, { kernel: 'cubic' }).raw().toBuffer({ resolveWithObject: true });
  const detInput = new Float32Array(3 * nw * nh);
  const sc = small.info.channels;
  const plane = nw * nh;
  const sd = small.data;
  // Per-channel byte->normalized lookup tables (256 entries): the det
  // tensor fill is ~3M divisions otherwise.
  for (let i = 0, base = 0; i < plane; i++, base += sc) {
    detInput[i] = DET_LUT[0][sd[base]];
    detInput[plane + i] = DET_LUT[1][sd[base + 1]];
    detInput[2 * plane + i] = DET_LUT[2][sd[base + 2]];
  }
  timing.det_prep_ms = Date.now() - t;
  const detTensor = new engine.ort.Tensor('float32', detInput, [1, 3, nh, nw]);
  t = Date.now();
  const detOut = await engine.det.run({ [engine.det.inputNames[0]]: detTensor });
  timing.det_run_ms = Date.now() - t;
  const probTensor = detOut[engine.det.outputNames[0]];
  const ph = probTensor.dims[2]; const pw = probTensor.dims[3];
  t = Date.now();
  const boxes = detBoxes(probTensor.data, pw, ph, nw / imgW, imgW, imgH);
  timing.det_boxes_ms = Date.now() - t;

  const reads = await recognizeBatch(engine, engine.rec, engine.chars, img, boxes, timing);
  let lines = [];
  boxes.forEach((b, i) => {
    const { text, conf } = reads[i];
    if (!text) return;
    lines.push({
      x: b.x, y: b.y, x1: b.x1, y1: b.y1, text,
      conf: Math.round(conf * 1000) / 1000,
    });
  });
  lines = await secondReads(engine, img, lines, timing);
  // Arabic dual-read (batched) only for plausible Urdu lines.
  const candIdx = lines.map((l, i) => (isArabicCandidate(l.text, l.conf) ? i : -1))
    .filter((i) => i >= 0);
  if (candIdx.length) {
    t = Date.now();
    const alts = await recognizeBatch(engine, engine.arabicRec, engine.arabicChars,
      img, candIdx.map((i) => lines[i]), null);
    timing.arabic_ms = Date.now() - t;
    candIdx.forEach((li, k) => {
      lines[li].arabic_alt = {
        text: alts[k].text,
        conf: Math.round(alts[k].conf * 1000) / 1000,
      };
    });
  }
  lines.sort((a, b) => a.y - b.y || a.x - b.x);
  timing.total_ms = Date.now() - t0;
  return {
    lines,
    seconds: Math.round(timing.total_ms / 10) / 100,
    width: imgW, height: imgH, detMax: usedDetMax, timing,
  };
}

// Scan PDF streams with their dictionaries, honouring /Length so
// binary image data containing "endstream"-like bytes cannot desync
// the scan. Yields {dict, data, objNum}.
function scanPdfStreams(buffer) {
  const raw = buffer.toString('latin1');
  const streams = [];
  let searchFrom = 0;
  for (;;) {
    const sIdx = raw.indexOf('stream', searchFrom);
    if (sIdx === -1) break;
    if (sIdx >= 3 && raw.slice(sIdx - 3, sIdx) === 'end') { searchFrom = sIdx + 6; continue; }
    let dataStart = sIdx + 6;
    if (raw[dataStart] === '\r' && raw[dataStart + 1] === '\n') dataStart += 2;
    else if (raw[dataStart] === '\n' || raw[dataStart] === '\r') dataStart += 1;
    else { searchFrom = sIdx + 6; continue; }
    // Dictionary: first << after the owning "N G obj" header (nested
    // dicts like /DecodeParms <<...>> must not shadow the outer dict).
    const winStart = Math.max(0, sIdx - 4000);
    const segment = raw.slice(winStart, sIdx);
    const objMatch = [...segment.matchAll(/(\d+)\s+\d+\s+obj\b/g)].pop();
    let dict = '';
    let objNum = null;
    if (objMatch) {
      objNum = Number(objMatch[1]);
      const dStart = segment.indexOf('<<', objMatch.index);
      if (dStart !== -1) dict = segment.slice(dStart);
    } else {
      const dStart = segment.lastIndexOf('<<');
      if (dStart !== -1) dict = segment.slice(dStart);
    }
    const lengthVal = pdfDictValue(dict, 'Length');
    let data;
    if (lengthVal && /^\d+$/.test(lengthVal) &&
        dataStart + Number(lengthVal) <= buffer.length) {
      data = buffer.subarray(dataStart, dataStart + Number(lengthVal));
      searchFrom = dataStart + Number(lengthVal);
    } else {
      const eIdx = raw.indexOf('endstream', dataStart);
      if (eIdx === -1) break;
      let end = eIdx;
      if (raw[end - 1] === '\n') end--;
      if (raw[end - 1] === '\r') end--;
      data = buffer.subarray(dataStart, end);
      searchFrom = eIdx + 9;
    }
    streams.push({ dict, data, objNum });
  }
  return streams;
}

// Minimal PDF text-layer extraction (FlateDecode streams, Tj/TJ strings).
// Image XObject streams are skipped (their binary data otherwise
// yields garbage "text" and a scanned PDF would never reach OCR).
// Returns '' when the PDF has no usable text layer (scanned PDF).
function extractPdfText(buffer) {
  const texts = [];
  for (const { dict, data } of scanPdfStreams(buffer)) {
    if (/\/Subtype\s*\/Image\b/.test(dict)) continue;
    if (/DCTDecode|CCITTFaxDecode|JPXDecode|JBIG2Decode/.test(dict)) continue;
    let content = data.toString('latin1');
    try {
      content = zlib.inflateSync(data).toString('latin1');
    } catch (_) { /* uncompressed stream: use as-is */ }
    if (!/(Tj|TJ|BT)/.test(content)) continue;
    const strRe = /\((?:\\.|[^\\()])*\)\s*(?:Tj|TJ|'|")|\[(?:[^\]]*)\]\s*TJ/g;
    let sm;
    while ((sm = strRe.exec(content)) !== null) {
      const parts = sm[0].match(/\((?:\\.|[^\\()])*\)/g) || [];
      const line = parts.map((p) => p.slice(1, -1)
        .replace(/\\([()\\])/g, '$1').replace(/\\n/g, ' ')).join('');
      if (line.trim()) texts.push(line.trim());
    }
    // Td/TD line moves roughly separate rows in supplier PDFs.
    if (/T[dD]/.test(content) && texts.length) texts.push('');
  }
  return texts.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---- Scanned PDF: embedded page images -----------------------------------
// Supplier scans are usually one DCTDecode (JPEG) image XObject per
// page; some scanners emit FlateDecode raw RGB/gray. We extract those
// image streams directly (no PDF renderer dependency) and OCR them.
// CCITTFax/JPX/JBIG2 images cannot be decoded here and fail with a
// plain message instead of silently returning no rows.

function pdfDictValue(dict, key) {
  const m = dict.match(new RegExp('/' + key + '\\s+(\\[[^\\]]*\\]|<<[\\s\\S]*?>>|/[^\\s<>()\\[\\]{}/%]+|\\d+\\s+\\d+\\s+R|-?\\d+(?:\\.\\d+)?)'));
  return m ? m[1].trim() : null;
}

// Undo PNG/TIFF predictors on FlateDecode image data (8-bit samples).
function undoPredictor(raw, predictor, columns, colors) {
  const rowBytes = columns * colors;
  if (!predictor || predictor === 1) return raw.subarray(0, rowBytes * Math.floor(raw.length / rowBytes));
  if (predictor === 2) { // TIFF horizontal differencing
    const out = Buffer.from(raw);
    for (let r = 0; r * rowBytes < out.length; r++) {
      for (let i = colors; i < rowBytes && r * rowBytes + i < out.length; i++) {
        out[r * rowBytes + i] = (out[r * rowBytes + i] + out[r * rowBytes + i - colors]) & 0xff;
      }
    }
    return out;
  }
  // PNG predictors (>=10): each row prefixed with a filter-type byte.
  const stride = rowBytes + 1;
  const rows = Math.floor(raw.length / stride);
  const out = Buffer.alloc(rows * rowBytes);
  for (let r = 0; r < rows; r++) {
    const filter = raw[r * stride];
    const src = r * stride + 1;
    const dst = r * rowBytes;
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= colors ? out[dst + i - colors] : 0;
      const b = r > 0 ? out[dst - rowBytes + i] : 0;
      const c = (r > 0 && i >= colors) ? out[dst - rowBytes + i - colors] : 0;
      let v = raw[src + i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      out[dst + i] = v;
    }
  }
  return out;
}

/**
 * Extract embedded page images from a scanned PDF.
 * Returns {images:[{buffer,width,height,filter}], unsupported:[filter],
 * truncated:boolean}. Throws (err.status=422, plain message) when the
 * PDF has image XObjects we cannot decode (CCITTFax/JPX/JBIG2/...) or
 * no usable page image at all. Max 6 page images (scan page limit);
 * tiny images (logos/stamps, <400px on a side) are skipped when real
 * page images exist; soft masks (/SMask targets, /ImageMask) skipped.
 */
async function extractPdfImages(buffer, { maxImages = 6 } = {}) {
  const raw = buffer.toString('latin1');
  // Soft-mask object numbers referenced anywhere: not page images.
  const smaskObjs = new Set();
  for (const m of raw.matchAll(/\/SMask\s+(\d+)\s+\d+\s+R/g)) smaskObjs.add(Number(m[1]));
  const found = [];
  const unsupported = [];
  for (const { dict, data, objNum } of scanPdfStreams(buffer)) {
    if (!/\/Subtype\s*\/Image\b/.test(dict)) continue;
    if (/\/ImageMask\s+true/.test(dict)) continue;
    if (objNum != null && smaskObjs.has(objNum)) continue;
    const width = Number(pdfDictValue(dict, 'Width'));
    const height = Number(pdfDictValue(dict, 'Height'));
    if (!width || !height) continue;
    const filterRaw = pdfDictValue(dict, 'Filter') || '';
    const filters = [...filterRaw.matchAll(/\/([A-Za-z0-9]+)/g)].map((x) => x[1]);
    const colorSpace = pdfDictValue(dict, 'ColorSpace') || '';
    const bpc = Number(pdfDictValue(dict, 'BitsPerComponent') || 8);
    if (filters.length === 1 && filters[0] === 'DCTDecode') {
      // Embedded JPEG as-is (sharp decodes RGB/CMYK/gray JPEGs).
      if (data.length > 2 && data[0] === 0xff && data[1] === 0xd8) {
        found.push({ buffer: Buffer.from(data), width, height, filter: 'DCTDecode' });
      } else unsupported.push('DCTDecode (corrupt JPEG stream)');
      continue;
    }
    if (filters.length === 1 && (filters[0] === 'FlateDecode' || filters[0] === 'Fl')) {
      const channels = /DeviceRGB/.test(colorSpace) ? 3
        : /DeviceCMYK/.test(colorSpace) ? 4
        : /DeviceGray/.test(colorSpace) ? 1 : 0;
      if (!channels || bpc !== 8) {
        unsupported.push(`FlateDecode ${colorSpace || '?'} ${bpc}bpc`);
        continue;
      }
      let inflated;
      try { inflated = zlib.inflateSync(data); } catch (_) {
        unsupported.push('FlateDecode (corrupt stream)');
        continue;
      }
      const parms = pdfDictValue(dict, 'DecodeParms') || pdfDictValue(dict, 'DP') || '';
      const predictor = Number((parms.match(/\/Predictor\s+(\d+)/) || [])[1] || 1);
      const columns = Number((parms.match(/\/Columns\s+(\d+)/) || [])[1] || width);
      const colors = Number((parms.match(/\/Colors\s+(\d+)/) || [])[1] || channels);
      const pixels = undoPredictor(inflated, predictor, columns, colors);
      if (pixels.length < width * height * channels) {
        unsupported.push('FlateDecode (short image data)');
        continue;
      }
      let sharp;
      try { sharp = require('sharp'); } catch (_) {
        throw new Error('sharp is not installed in this build (purchase OCR unavailable).');
      }
      const png = await sharp(
        pixels.subarray(0, width * height * channels),
        { raw: { width, height, channels } },
      ).png().toBuffer();
      found.push({ buffer: png, width, height, filter: 'FlateDecode' });
      continue;
    }
    unsupported.push(filters.join('+') || 'no filter');
  }
  // Page images vs logos/stamps: prefer images >=400px on both sides.
  const pageLike = found.filter((im) => im.width >= 400 && im.height >= 400);
  const usable = pageLike.length ? pageLike : found;
  if (!usable.length) {
    const err = new Error(unsupported.length
      ? `Scanned PDF uses ${[...new Set(unsupported)].join(', ')} page images, ` +
        'which invoice OCR cannot read yet \u2014 please send a photo of the invoice instead.'
      : 'No readable page image found in this PDF \u2014 please send a photo of the invoice instead.');
    err.status = 422;
    throw err;
  }
  return {
    images: usable.slice(0, maxImages),
    unsupported: [...new Set(unsupported)],
    truncated: usable.length > maxImages,
  };
}

// Rotate a photo by whole quarter-turns (90 / -90 / 180). Phone
// canvas conversion can strip EXIF orientation, leaving a sideways
// JPEG the table parser reads as 0 rows (Al Aziz, 2026-12-24); the
// scan route retries those pages rotated. EXIF is applied first so
// a correctly-tagged photo is never double-rotated.
async function rotateImage(buffer, degrees) {
  let sharp;
  try {
    sharp = require('sharp');
  } catch (_) {
    throw new Error('sharp is not installed in this build (purchase OCR unavailable).');
  }
  return sharp(buffer).rotate().rotate(degrees)
    .jpeg({ quality: 92 }).toBuffer();
}

// Enlarged table-region crop for the rigorous second pass: when the
// first parse flags missing batch/expiry or qty repairs, re-OCR just
// the table at 2x with sharpening — small batch/expiry/qty glyphs
// read cleaner enlarged (Al Aziz 0631312 expiries 202E -> 2028).
async function cropTableRegion(buffer, lines) {
  let sharp;
  try { sharp = require('sharp'); } catch (_) {
    throw new Error('sharp is not installed in this build (purchase OCR unavailable).');
  }
  const meta = await sharp(buffer).rotate().metadata();
  const header = lines.find((l) => /item name|description/i.test(l.text));
  const footer = lines.find((l) => /total items|total for|grand total/i.test(l.text));
  const top = Math.max(0, Math.floor((header ? header.y : 0) - 30));
  const bottom = Math.min(meta.height, Math.ceil((footer ? footer.y : meta.height) + 90));
  const left = Math.max(0, Math.floor(Math.min(...lines.map((l) => l.x)) - 20));
  const right = Math.min(meta.width, Math.ceil(Math.max(...lines.map((l) => l.x1 || l.x)) + 20));
  if (bottom - top < 80 || right - left < 200) return null;
  return sharp(buffer).rotate()
    .extract({ left, top, width: right - left, height: bottom - top })
    .resize((right - left) * 2, (bottom - top) * 2)
    .sharpen().jpeg({ quality: 94 }).toBuffer();
}

module.exports = {
  MODELS_DIR, MODEL_FILES, modelsPresent, modelsSource, engineReady, loadSessions, warmup,
  ocrImage, rotateImage, cropTableRegion, extractPdfText, extractPdfImages, detBoxes,
  chooseDetMax, isArabicCandidate,
  _internals: { bilinearCropToTensor, ctcDecode, recWidth, undoPredictor, recognizeBatch, secondReads, preferFullYearRead, scanPdfStreams, REC_H },
};
