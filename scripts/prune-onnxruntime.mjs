#!/usr/bin/env node
// Prune node_modules/onnxruntime-node native binaries to the ONE
// platform/arch being packaged. The npm package ships every platform
// (~294MB under bin/napi-v6/: win32 x64+arm64, darwin arm64, linux
// x64+arm64); electron-builder would pack all of it into every
// installer. CI runs this after `npm ci`, before electron-builder,
// once per matrix job (release.yml / city-pharmacy-desktop.yml).
//
// Usage:
//   node scripts/prune-onnxruntime.mjs --platform win|mac|linux [--arch x64|arm64] [--dry-run] [--root <repoRoot>]
//
// Default arch matches the electron-builder targets: win x64,
// linux x64, mac arm64. NOTE: onnxruntime-node 1.31 ships NO
// darwin/x64 binary (Intel Mac dropped upstream), so the mac x64 dmg
// carries the arm64 binary and OCR is unavailable on Intel Macs;
// the rest of the app is unaffected (ocrEngine fails soft).
//
// Windows: DirectML.dll + dxcompiler.dll (~36MB) are also deleted.
// The OCR engine uses the CPU execution provider only, and
// onnxruntime.dll loads DirectML lazily only when the DML EP is
// requested — but this has NOT been proven on a real Windows machine
// yet. If OCR breaks on Windows with a missing-DLL error, remove
// WIN_CPU_ONLY_DROP below and rebuild.
//
// macOS: the package contains libonnxruntime.1.dylib AND a full-size
// duplicate libonnxruntime.<version>.dylib (the upstream symlink is
// dereferenced in the npm tarball). onnxruntime_binding.node links
// @rpath/libonnxruntime.1.dylib (verified with `strings`), so the
// versioned duplicate (~45MB) is deleted, keeping the .1 name.
//
// NEVER run this against a shared dev node_modules you still need for
// other platforms — it deletes binaries. Re-run `npm ci` to restore.
import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PLATFORMS = {
  win: { dir: 'win32', defaultArch: 'x64' },
  mac: { dir: 'darwin', defaultArch: 'arm64' },
  linux: { dir: 'linux', defaultArch: 'x64' },
};
// CPU-EP-only: DirectML execution provider binaries (see header).
const WIN_CPU_ONLY_DROP = ['DirectML.dll', 'dxcompiler.dll'];

const args = process.argv.slice(2);
function opt(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const platform = opt('--platform');
const dryRun = args.includes('--dry-run');
if (!PLATFORMS[platform]) {
  console.error('usage: prune-onnxruntime.mjs --platform win|mac|linux [--arch x64|arm64] [--dry-run] [--root <repoRoot>]');
  process.exit(2);
}
const keepDir = PLATFORMS[platform].dir;
const keepArch = opt('--arch') || PLATFORMS[platform].defaultArch;
const repoRoot = opt('--root')
  ? path.resolve(opt('--root'))
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binDir = path.join(repoRoot, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v6');

async function dirSize(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    total += entry.isDirectory() ? await dirSize(p) : (await stat(p)).size;
  }
  return total;
}
const mb = (n) => `${(n / 1024 / 1024).toFixed(1)}MB`;

let before;
try {
  before = await dirSize(binDir);
} catch {
  console.error(`prune-onnxruntime: ${binDir} not found — run npm ci first.`);
  process.exit(1);
}

const deletions = [];
for (const plat of await readdir(binDir)) {
  if (plat !== keepDir) {
    deletions.push(path.join(binDir, plat));
    continue;
  }
  for (const arch of await readdir(path.join(binDir, plat))) {
    if (arch !== keepArch) deletions.push(path.join(binDir, plat, arch));
  }
}
const keepArchDir = path.join(binDir, keepDir, keepArch);
try {
  for (const file of await readdir(keepArchDir)) {
    if (platform === 'win' && WIN_CPU_ONLY_DROP.includes(file)) {
      deletions.push(path.join(keepArchDir, file));
    }
    // darwin duplicate: keep libonnxruntime.1.dylib (the @rpath name
    // the binding links), drop libonnxruntime.<x.y.z>.dylib copies.
    if (platform === 'mac' && /^libonnxruntime\.\d+\.\d+\.\d+\.dylib$/.test(file)) {
      deletions.push(path.join(keepArchDir, file));
    }
  }
} catch {
  console.error(`prune-onnxruntime: no ${keepDir}/${keepArch} binary in this onnxruntime-node version — OCR would be unavailable on ${platform}/${keepArch}. Refusing to prune everything.`);
  process.exit(1);
}

let removed = 0;
for (const target of deletions) {
  const size = await dirSize(target).catch(async () => (await stat(target)).size);
  removed += size;
  console.log(`${dryRun ? 'would delete' : 'delete'}  ${path.relative(repoRoot, target)} (${mb(size)})`);
  if (!dryRun) await rm(target, { recursive: true, force: true });
}
console.log(`\nprune-onnxruntime (${platform}/${keepArch}${dryRun ? ', dry-run' : ''}): bin/napi-v6 ${mb(before)} -> ${mb(before - removed)} (removed ${mb(removed)})`);
