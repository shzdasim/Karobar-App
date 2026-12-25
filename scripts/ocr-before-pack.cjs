// electron-builder beforePack hook: purchase-invoice OCR packaging.
//
// The OCR models (38MB .onnx) are gitignored and ship via
// extraResources; onnxruntime-node ships ~294MB of all-platform
// binaries. This hook runs inside electron-builder (locally and in
// CI) so no workflow step is needed:
//   1. fetch + SHA-256-verify the models (fails loud —
//      electron-builder only warns on a missing extraResources
//      source, which would ship an installer with broken OCR);
//   2. prune onnxruntime-node to the platform being packaged.
//
// Wired from electron-builder.yml (`beforePack:`), which the City
// config extends, so both channels get it.
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const PLATFORM = { win32: 'win', darwin: 'mac', linux: 'linux' };

module.exports = async function ocrBeforePack(context) {
  const root = context.packager.projectDir;
  const platform = PLATFORM[context.electronPlatformName];
  if (!platform) {
    throw new Error(`OCR beforePack: unknown platform ${context.electronPlatformName}`);
  }
  const run = (script, args) =>
    execFileSync(process.execPath, [path.join(root, 'scripts', script), ...args], {
      cwd: root,
      stdio: 'inherit',
    });
  run('fetch-ocr-models.mjs', []);
  const arch = context.arch === 1 ? 'x64' : context.arch === 3 ? 'arm64' : process.arch;
  const plat = { win: 'win32', mac: 'darwin', linux: 'linux' }[platform];
  run('fetch-smart-ocr-sidecar.mjs', [`--platform=${plat}-${arch}`]);
  run('fetch-whisper-sidecar.mjs', [`--platform=${plat}-${arch}`]);
  run('prune-onnxruntime.mjs', ['--platform', platform]);
};
