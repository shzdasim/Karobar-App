'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const https = require('https');
const http = require('http');

// Update channel isolation: the public nodejs build has no
// electron/build-channel.json and keeps the electron-latest manifest.
// The city-pharmacy branch ships build-channel.json pointing at its own
// rolling release, so a City Pharmacy install can never patch itself
// into the public build (which has no customer-app features), and vice
// versa.
function readBuildChannel() {
  try {
    const p = path.join(__dirname, 'build-channel.json');
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (_) {}
  return null;
}

const BUILD_CHANNEL = readBuildChannel();
const PATCH_MANIFEST_URL =
  (BUILD_CHANNEL && BUILD_CHANNEL.patchManifestUrl) ||
  'https://github.com/shzdasim/Karobar-App/releases/download/electron-latest/patch-manifest.json';

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function getPatchDir(userDataDir) {
  return path.join(userDataDir, 'app-patch');
}

function readPatchMeta(userDataDir) {
  try {
    const metaPath = path.join(getPatchDir(userDataDir), 'patch-meta.json');
    if (fs.existsSync(metaPath)) {
      return JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    }
  } catch (_) {}
  return null;
}

function isPatchActive(userDataDir, baseVersion) {
  const meta = readPatchMeta(userDataDir);
  if (!meta || !meta.version) return false;
  if (compareSemver(meta.version, baseVersion) <= 0) return false;
  const patchDir = getPatchDir(userDataDir);
  return (
    fs.existsSync(path.join(patchDir, 'server', 'src', 'index.js')) &&
    fs.existsSync(path.join(patchDir, 'public', 'build', 'manifest.json'))
  );
}

function getEffectiveVersion(userDataDir, baseVersion) {
  if (isPatchActive(userDataDir, baseVersion)) {
    return readPatchMeta(userDataDir).version;
  }
  return baseVersion;
}

function resolveAppPaths(userDataDir, appRoot, baseVersion) {
  const usePatch = isPatchActive(userDataDir, baseVersion);
  const patchDir = getPatchDir(userDataDir);
  const pick = (rel) => {
    const patched = path.join(patchDir, rel);
    return usePatch && fs.existsSync(patched) ? patched : path.join(appRoot, rel);
  };
  return {
    isPatched: usePatch,
    effectiveVersion: getEffectiveVersion(userDataDir, baseVersion),
    serverDir: pick('server'),
    publicDir: pick('public'),
    shellDir: pick(path.join('electron', 'shell')),
    updaterPopupDir: pick(path.join('electron', 'updater-popup')),
    bundledServerNodeModules: path.join(appRoot, 'server', 'node_modules'),
  };
}

function fetchBuffer(url, onProgress, maxRedirects = 8) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https://') ? https : http;
    const req = client.get(
      url,
      { headers: { 'User-Agent': 'Karobar-App-Updater' }, timeout: 25000 },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (maxRedirects <= 0) return reject(new Error('Too many redirects'));
          const nextUrl = new URL(res.headers.location, url).href;
          return fetchBuffer(nextUrl, onProgress, maxRedirects - 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} while downloading update`));
        }
        const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let transferred = 0;
        const chunks = [];
        res.on('data', (chunk) => {
          chunks.push(chunk);
          transferred += chunk.length;
          if (onProgress) {
            const percent = total > 0 ? Math.min(99, (transferred / total) * 100) : 0;
            onProgress({ transferred, total, percent });
          }
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('Update download timed out'));
    });
  });
}

async function checkForPatchUpdate(currentVersion, baseShellVersion) {
  const buf = await fetchBuffer(PATCH_MANIFEST_URL);
  const manifest = JSON.parse(buf.toString('utf8'));
  if (!manifest || !manifest.version || !manifest.url) {
    throw new Error('Invalid patch-manifest.json');
  }
  const hasNewer = compareSemver(manifest.version, currentVersion) > 0;
  const requiresFullShell =
    manifest.minShellVersion && compareSemver(manifest.minShellVersion, baseShellVersion) > 0;
  return {
    updateAvailable: hasNewer,
    requiresFullShell,
    manifest,
  };
}

function extractTarGz(gzBuffer, destDir) {
  const tar = zlib.gunzipSync(gzBuffer);
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;
    // Two zero blocks mark end of archive
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const relPath = (prefix ? `${prefix}/${rawName}` : rawName).replace(/^\.\//, '');
    const sizeOctal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOctal || '0', 8) || 0;
    const typeFlag = String.fromCharCode(header[156] || 48);

    const data = tar.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (!relPath || relPath.includes('..')) continue;
    const outPath = path.join(destDir, relPath);
    if (!outPath.startsWith(destDir + path.sep) && outPath !== destDir) continue;

    if (typeFlag === '5') {
      fs.mkdirSync(outPath, { recursive: true });
    } else if (typeFlag === '0' || typeFlag === '\0') {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, data);
    }
  }
}

async function downloadAndApplyPatch(manifest, userDataDir, onProgress) {
  const gzBuf = await fetchBuffer(manifest.url, onProgress);
  if (manifest.sha256) {
    const actual = crypto.createHash('sha256').update(gzBuf).digest('hex').toLowerCase();
    if (actual !== String(manifest.sha256).toLowerCase()) {
      throw new Error('Update checksum verification failed.');
    }
  }

  const stagingDir = path.join(userDataDir, 'app-patch-staging');
  const patchDir = getPatchDir(userDataDir);
  fs.rmSync(stagingDir, { recursive: true, force: true });
  fs.mkdirSync(stagingDir, { recursive: true });

  extractTarGz(gzBuf, stagingDir);
  fs.writeFileSync(
    path.join(stagingDir, 'patch-meta.json'),
    JSON.stringify(
      {
        version: manifest.version,
        appliedAt: new Date().toISOString(),
        size: gzBuf.length,
      },
      null,
      2
    ),
    'utf8'
  );

  fs.rmSync(patchDir, { recursive: true, force: true });
  fs.renameSync(stagingDir, patchDir);
  return { version: manifest.version, bytes: gzBuf.length };
}

module.exports = {
  BUILD_CHANNEL,
  PATCH_MANIFEST_URL,
  compareSemver,
  resolveAppPaths,
  getEffectiveVersion,
  checkForPatchUpdate,
  downloadAndApplyPatch,
};
