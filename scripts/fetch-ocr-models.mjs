#!/usr/bin/env node
// Fetch the purchase-invoice OCR models (38MB of .onnx, gitignored —
// see server/ocr-models/README.md) from the pinned official PaddlePaddle
// Hugging Face repos, verifying SHA-256 against the pinned hashes below
// (same table as server/ocr-models/README.md; keep the two in sync).
//
// Usage:
//   node scripts/fetch-ocr-models.mjs           download missing files
//   node scripts/fetch-ocr-models.mjs --check   verify only, no download
//   node scripts/fetch-ocr-models.mjs --dir <path>   target dir override
//
// A file already present with the correct hash is skipped. A hash
// mismatch (present or freshly downloaded) fails loud with exit 1 —
// electron-builder only WARNS on a missing extraResources source, so
// this script is the gate that stops an installer shipping without
// models (or with corrupted/substituted ones). CI runs it before
// electron-builder in release.yml / city-pharmacy-desktop.yml.
// Patch updates cannot carry models; they ship in the full installer
// via extraResources (ocr-models/) — see electron-builder.yml.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

const HF = 'https://huggingface.co/PaddlePaddle';

// Pinned revisions (immutable commit SHAs, never `main`).
const FILES = [
  {
    dest: 'v6_small_det.onnx',
    url: `${HF}/PP-OCRv6_small_det_onnx/resolve/28fe5895c24fd108c19eb3e8479f4ab385fbfc62/inference.onnx`,
    sha256: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e',
  },
  {
    dest: 'v6_small_rec.onnx',
    url: `${HF}/PP-OCRv6_small_rec_onnx/resolve/b8f84f0b80c529de40b4fbb3544b84fa7233a513/inference.onnx`,
    sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
  },
  {
    dest: 'v6_small_rec.yml',
    url: `${HF}/PP-OCRv6_small_rec_onnx/resolve/b8f84f0b80c529de40b4fbb3544b84fa7233a513/inference.yml`,
    sha256: 'ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1',
  },
  {
    dest: 'v5_arabic_rec.onnx',
    url: `${HF}/arabic_PP-OCRv5_mobile_rec_onnx/resolve/14aaedcd75825982689ecf5cd64ab33ee083215a/inference.onnx`,
    sha256: '799113ebf267fbe742deb99eb36e8d42c9ddc5291ceacf92add41b4d52a59110',
  },
  {
    dest: 'v5_arabic_rec.yml',
    url: `${HF}/arabic_PP-OCRv5_mobile_rec_onnx/resolve/14aaedcd75825982689ecf5cd64ab33ee083215a/inference.yml`,
    sha256: '21368419e6c016c31db55d316d59e11c128e1913e6e6fe10287084710043d3a6',
  },
];

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const dirIdx = args.indexOf('--dir');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modelsDir = dirIdx >= 0
  ? path.resolve(args[dirIdx + 1])
  : path.join(repoRoot, 'server', 'ocr-models');

async function sha256Of(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}

async function download(url, destFile) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`GET ${url} -> HTTP ${res.status}`);
  }
  const tmp = `${destFile}.download`;
  await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));
  return tmp;
}

let failures = 0;
await mkdir(modelsDir, { recursive: true });

for (const f of FILES) {
  const destFile = path.join(modelsDir, f.dest);
  if (await exists(destFile)) {
    const actual = await sha256Of(destFile);
    if (actual === f.sha256) {
      console.log(`ok      ${f.dest} (present, sha256 verified)`);
      continue;
    }
    console.error(`MISMATCH ${f.dest}: sha256 ${actual}, expected ${f.sha256}`);
    if (checkOnly) { failures++; continue; }
    console.error(`         re-downloading pinned copy...`);
  } else if (checkOnly) {
    console.error(`MISSING ${f.dest} (run without --check to download)`);
    failures++;
    continue;
  }

  let tmp;
  try {
    console.log(`fetch   ${f.dest} <- ${f.url}`);
    tmp = await download(f.url, destFile);
    const actual = await sha256Of(tmp);
    if (actual !== f.sha256) {
      console.error(`MISMATCH ${f.dest} after download: sha256 ${actual}, expected ${f.sha256}`);
      console.error('Refusing to install it. The pinned upstream file changed or the download is corrupt.');
      await rm(tmp, { force: true });
      failures++;
      continue;
    }
    await rename(tmp, destFile);
    console.log(`ok      ${f.dest} (downloaded, sha256 verified)`);
  } catch (err) {
    console.error(`FAILED  ${f.dest}: ${err.message}`);
    if (tmp) await rm(tmp, { force: true }).catch(() => {});
    failures++;
  }
}

if (failures > 0) {
  console.error(`\nfetch-ocr-models: ${failures} file(s) failed. OCR models are NOT ready; do not package.`);
  process.exit(1);
}
console.log(`\nfetch-ocr-models: all ${FILES.length} model files verified in ${modelsDir}`);
