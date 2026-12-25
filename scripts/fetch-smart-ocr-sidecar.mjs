#!/usr/bin/env node
// Fetch pinned llama.cpp sidecar for Smart OCR help (b12823 — last
// line with macOS x64 builds; MiniCPM-OCR Hafiz-proven on it).
// Downloads only the platform being packaged, SHA-256 verified,
// into server/smart-ocr-sidecar/<platform>-<arch>/ (gitignored,
// shipped via extraResources). Model itself is NOT here: user
// downloads it once from Settings (1.43GB, removable).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://github.com/ggml-org/llama.cpp/releases/download/b12823';
const ASSETS = {
  'win32-x64': { file: 'llama-b12823-bin-win-cpu-x64.zip', sha256: '1988ce5b0945f404b19c7dd7778ce64a489983f7ee0f9b0957c016496d380a91' },
  'darwin-x64': { file: 'llama-b12823-bin-macos-x64.tar.gz', sha256: 'ba5ca91d1017e620e1725f86fe713038ddec8cc377c57325017e129bbb732df8' },
  'darwin-arm64': { file: 'llama-b12823-bin-macos-arm64.tar.gz', sha256: '709005367a1fa0e3bc025355a956b8cdb0e9eeea70f70ed9e9c5b1a04fff483a' },
  'linux-x64': { file: 'llama-b12823-bin-ubuntu-x64.tar.gz', sha256: '7f5a7c2ea9fe5b4ec3ef2af1ece4841f7dd9d82d07f8f96e6f0b4ac4ec46e16e' },
};

const arg = process.argv.find((a) => a.startsWith('--platform='));
const key = arg ? arg.split('=')[1] : `${process.platform}-${process.arch}`;
const asset = ASSETS[key];
if (!asset) { console.error(`No Smart OCR sidecar for ${key}`); process.exit(1); }
const dest = path.join(ROOT, 'server', 'smart-ocr-sidecar', key);
const exe = path.join(dest, key.startsWith('win32') ? 'llama-mtmd-cli.exe' : 'llama-mtmd-cli');
if (fs.existsSync(exe) && process.argv.includes('--check')) {
  console.log(`Smart OCR sidecar present: ${exe}`); process.exit(0);
}
fs.mkdirSync(dest, { recursive: true });
const archive = path.join(dest, asset.file);
if (!fs.existsSync(archive)) {
  console.log(`Downloading ${asset.file}…`);
  const res = await fetch(`${BASE}/${asset.file}`, { redirect: 'follow' });
  if (!res.ok) { console.error(`Download failed ${res.status}`); process.exit(1); }
  fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
}
const digest = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
if (digest !== asset.sha256) {
  fs.unlinkSync(archive);
  console.error('Smart OCR sidecar SHA-256 mismatch — deleted, retry.');
  process.exit(1);
}
if (asset.file.endsWith('.zip')) {
  // Windows zip: bsdtar ships with Windows 10+ and macOS/Linux.
  execFileSync('tar', ['-xf', archive, '-C', dest], { stdio: 'inherit' });
} else {
  execFileSync('tar', ['-xzf', archive, '-C', dest, '--strip-components=1'], { stdio: 'inherit' });
}
fs.unlinkSync(archive);
// Flatten one nested dir if the archive had one (win zip layout).
if (!fs.existsSync(exe)) {
  for (const entry of fs.readdirSync(dest, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const nested = path.join(dest, entry.name);
    if (fs.existsSync(path.join(nested, path.basename(exe)))) {
      for (const f of fs.readdirSync(nested)) fs.renameSync(path.join(nested, f), path.join(dest, f));
      fs.rmdirSync(nested);
      break;
    }
  }
}
if (!fs.existsSync(exe)) { console.error(`Sidecar exe missing after extract: ${exe}`); process.exit(1); }
if (!key.startsWith('win32')) fs.chmodSync(exe, 0o755);
// WhatsApp AI reply assistant (2026-12-25) runs llama-server from the
// same pinned bundle (text-only Qwen rewording, idle-killed). The
// archive already contains it; make it executable and say plainly if
// a future archive ever drops it (bot then uses template wording).
const serverExe = path.join(dest, key.startsWith('win32') ? 'llama-server.exe' : 'llama-server');
if (fs.existsSync(serverExe)) {
  if (!key.startsWith('win32')) fs.chmodSync(serverExe, 0o755);
  console.log(`WhatsApp bot sidecar ready: ${serverExe}`);
} else {
  console.warn(`llama-server missing in sidecar bundle: ${serverExe} (WhatsApp bot will use standard wording)`);
}
console.log(`Smart OCR sidecar ready: ${exe}`);
