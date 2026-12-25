#!/usr/bin/env node
// Fetch pinned whisper.cpp sidecar for WhatsApp voice notes
// (b5907). Windows/Linux use upstream release archives, SHA-256
// verified. Upstream publishes NO macOS CLI binary, so darwin
// builds whisper-cli from the pinned source tarball (SHA-256
// verified) with cmake — present on GitHub mac runners and on a
// dev Mac with Xcode command-line tools + cmake. Output:
// server/whisper-sidecar/<platform>-<arch>/ (gitignored, shipped
// via extraResources). The voice MODEL is not here: the user
// downloads it once from Settings (~190 MB, removable).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAG = 'b5907';
const BASE = `https://github.com/ggml-org/whisper.cpp/releases/download/${TAG}`;
const ASSETS = {
  'win32-x64': { file: 'whisper-bin-x64.zip', sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b' },
  'linux-x64': { file: 'whisper-bin-ubuntu-x64.tar.gz', sha256: 'a6199027fe5b4239c84171d2bca4c0ff44ec86a515494d5a39b237b212d429bd' },
};
const SOURCE = {
  url: `https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${TAG}.tar.gz`,
  sha256: '6896da37782405144d9c26160d51bac9eca265dfe6b15c744b25342aa46fd56b',
};

const arg = process.argv.find((a) => a.startsWith('--platform='));
const key = arg ? arg.split('=')[1] : `${process.platform}-${process.arch}`;
const dest = path.join(ROOT, 'server', 'whisper-sidecar', key);
const exeName = key.startsWith('win32') ? 'whisper-cli.exe' : 'whisper-cli';
const exe = path.join(dest, exeName);
if (fs.existsSync(exe) && process.argv.includes('--check')) {
  console.log(`Whisper sidecar present: ${exe}`); process.exit(0);
}
fs.mkdirSync(dest, { recursive: true });

async function download(url, file, sha256) {
  if (!fs.existsSync(file)) {
    console.log(`Downloading ${path.basename(file)}…`);
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) { console.error(`Download failed ${res.status}`); process.exit(1); }
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const digest = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (digest !== sha256) {
    fs.unlinkSync(file);
    console.error('Whisper sidecar SHA-256 mismatch — deleted, retry.');
    process.exit(1);
  }
}

function flatten() {
  if (fs.existsSync(exe)) return;
  for (const entry of fs.readdirSync(dest, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(dest, entry.name);
    if (fs.existsSync(path.join(nested, exeName))) {
      for (const f of fs.readdirSync(nested)) {
        fs.renameSync(path.join(nested, f), path.join(dest, f));
      }
      fs.rmdirSync(nested);
      return;
    }
  }
}

const asset = ASSETS[key];
if (asset) {
  const archive = path.join(dest, asset.file);
  await download(`${BASE}/${asset.file}`, archive, asset.sha256);
  if (asset.file.endsWith('.zip')) {
    execFileSync('tar', ['-xf', archive, '-C', dest], { stdio: 'inherit' });
  } else {
    execFileSync('tar', ['-xzf', archive, '-C', dest], { stdio: 'inherit' });
  }
  fs.unlinkSync(archive);
  flatten();
} else if (key.startsWith('darwin-')) {
  // Build from pinned source. Static ggml so the shipped folder is
  // just whisper-cli (no dylib hunting at runtime).
  const work = path.join(dest, '.build');
  fs.mkdirSync(work, { recursive: true });
  const archive = path.join(work, 'src.tar.gz');
  await download(SOURCE.url, archive, SOURCE.sha256);
  execFileSync('tar', ['-xzf', archive, '-C', work], { stdio: 'inherit' });
  const srcDir = path.join(work, `whisper.cpp-${TAG}`);
  const arch = key.endsWith('arm64') ? 'arm64' : 'x86_64';
  execFileSync('cmake', [
    '-S', srcDir, '-B', path.join(work, 'build'),
    '-DCMAKE_BUILD_TYPE=Release',
    `-DCMAKE_OSX_ARCHITECTURES=${arch}`,
    '-DBUILD_SHARED_LIBS=OFF',
    '-DWHISPER_BUILD_TESTS=OFF',
    '-DWHISPER_BUILD_EXAMPLES=ON',
    '-DGGML_METAL=OFF',
    '-DGGML_BLAS=OFF',
  ], { stdio: 'inherit' });
  execFileSync('cmake', [
    '--build', path.join(work, 'build'),
    '--config', 'Release', '-j', '4', '--target', 'whisper-cli',
  ], { stdio: 'inherit' });
  const built = path.join(work, 'build', 'bin', 'whisper-cli');
  if (!fs.existsSync(built)) {
    console.error(`whisper-cli missing after build: ${built}`); process.exit(1);
  }
  fs.copyFileSync(built, exe);
  fs.rmSync(work, { recursive: true, force: true });
} else {
  console.error(`No Whisper sidecar for ${key}`); process.exit(1);
}

if (!fs.existsSync(exe)) {
  console.error(`Sidecar exe missing after extract: ${exe}`); process.exit(1);
}
if (!key.startsWith('win32')) fs.chmodSync(exe, 0o755);
console.log(`Whisper sidecar ready: ${exe}`);
