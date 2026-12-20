'use strict';

// Full-installer in-app update (City channel): when a release needs a
// new shell (patch manifest minShellVersion above the installed shell),
// Karobar downloads the full installer itself — progress in the updater
// popup, resume after interruption, size + SHA-256 verified — then
// launches it and closes. The user is never sent to a GitHub page.
//
// The installer asset is derived from the patch manifest version and
// the channel templates in electron/build-channel.json, so it works
// with manifests published before installer fields existed. When the
// manifest carries installerUrl/installerSize/installerSha256 those
// win. The SHA-256 can also be read from the release expanded-assets
// page (same trick as the Android updater; not rate-limited like the
// GitHub API).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { spawn } = require('child_process');

function fillTemplate(template, version) {
  return String(template || '').replace(/\{version\}/g, version);
}

function resolveFullInstaller(manifest, channel, platform = process.platform) {
  if (!manifest || !manifest.version) return null;
  const version = String(manifest.version).replace(/^v/i, '');
  // Only Windows has a single self-closing installer we can launch and
  // hand over to; other platforms keep their existing flow.
  if (platform !== 'win32') return null;
  const fileName =
    manifest.installerFileName ||
    fillTemplate(
      (channel && channel.fullInstallerNameTemplate) ||
        'CityPharmacyKarobar-Setup-{version}.exe',
      version
    );
  const url =
    manifest.installerUrl ||
    manifest.installer_url ||
    fillTemplate(channel && channel.fullInstallerUrlTemplate, version);
  if (!url || !/^https:\/\//i.test(url)) return null;
  return {
    version,
    fileName,
    url,
    size: Number(manifest.installerSize || manifest.installer_size || 0) || 0,
    sha256: String(manifest.installerSha256 || manifest.installer_sha256 || '')
      .toLowerCase()
      .replace(/^sha256:/, ''),
  };
}

// Parse GitHub's expanded-assets HTML for one asset's digest. The page
// lists each asset name followed by "sha256:<hex>" and its size.
function parseExpandedAssets(html, fileName) {
  const text = String(html || '');
  const idx = text.indexOf(fileName);
  if (idx < 0) return null;
  const windowText = text.slice(idx, idx + 4000);
  const digest = windowText.match(/sha256:([0-9a-f]{64})/i);
  if (!digest) return null;
  return { sha256: digest[1].toLowerCase() };
}

function expandedAssetsUrl(channel) {
  return (channel && channel.expandedAssetsUrl) || '';
}

async function fetchText(url, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https://') ? https : http;
    const req = client.get(
      url,
      { headers: { 'User-Agent': 'Karobar-App-Updater' }, timeout: 20000 },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (maxRedirects <= 0) return reject(new Error('Too many redirects'));
          return fetchText(new URL(res.headers.location, url).href, maxRedirects - 1).then(
            resolve,
            reject
          );
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timed out')));
  });
}

// Best-effort hash discovery; failure just means size/MZ verification.
async function discoverInstallerSha256(channel, fileName) {
  const url = expandedAssetsUrl(channel);
  if (!url) return '';
  try {
    const parsed = parseExpandedAssets(await fetchText(url), fileName);
    return parsed ? parsed.sha256 : '';
  } catch (_) {
    return '';
  }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function downloadOnce(url, partPath, resumeFrom, onProgress, maxRedirects) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https://') ? https : http;
    const headers = { 'User-Agent': 'Karobar-App-Updater' };
    if (resumeFrom > 0) headers.Range = `bytes=${resumeFrom}-`;
    const req = client.get(url, { headers, timeout: 60000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (maxRedirects <= 0) return reject(new Error('Too many redirects while downloading installer'));
        return downloadOnce(
          new URL(res.headers.location, url).href,
          partPath,
          resumeFrom,
          onProgress,
          maxRedirects - 1
        ).then(resolve, reject);
      }
      if (res.statusCode === 416 && resumeFrom > 0) {
        // Range not satisfiable: the .part is already complete (or
        // stale); caller verifies size/hash and decides.
        res.resume();
        return resolve({ total: resumeFrom, alreadyComplete: true });
      }
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} while downloading installer`));
      }
      const append = res.statusCode === 206 && resumeFrom > 0;
      const startAt = append ? resumeFrom : 0;
      const length = parseInt(res.headers['content-length'] || '0', 10) || 0;
      const total = length > 0 ? startAt + length : 0;
      let transferred = startAt;
      const out = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
      res.on('data', (chunk) => {
        transferred += chunk.length;
        if (onProgress) {
          onProgress({
            transferred,
            total,
            percent: total > 0 ? Math.min(99, (transferred / total) * 100) : 0,
          });
        }
      });
      res.pipe(out);
      out.on('finish', () => resolve({ total: total || transferred }));
      out.on('error', reject);
      res.on('error', (err) => {
        out.destroy();
        reject(err);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Installer download timed out — tap Retry to resume.')));
  });
}

// Downloads (resuming a previous .part when present), verifies, and
// renames to the final installer path. On any failure the .part is
// kept for resume, except a checksum mismatch, which discards it so a
// corrupt partial can never be resumed into a bad installer.
async function downloadFullInstaller(installer, destDir, onProgress) {
  fs.mkdirSync(destDir, { recursive: true });
  const finalPath = path.join(destDir, installer.fileName);
  const partPath = `${finalPath}.part`;

  if (fs.existsSync(finalPath)) {
    const ok = await verifyInstallerFile(finalPath, installer).catch(() => false);
    if (ok) return { filePath: finalPath, bytes: fs.statSync(finalPath).size, reused: true };
    fs.rmSync(finalPath, { force: true });
  }

  const resumeFrom = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
  if (installer.size > 0 && resumeFrom > installer.size) {
    fs.rmSync(partPath, { force: true });
  }
  const from = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
  await downloadOnce(installer.url, partPath, from, onProgress, 8);

  const bytes = fs.statSync(partPath).size;
  if (installer.size > 0 && bytes !== installer.size) {
    throw new Error(
      `Installer download incomplete (${bytes} of ${installer.size} bytes) — tap Retry to resume.`
    );
  }
  const ok = await verifyInstallerFile(partPath, installer);
  if (!ok) {
    fs.rmSync(partPath, { force: true });
    throw new Error('Installer checksum verification failed — tap Retry to download again.');
  }
  fs.renameSync(partPath, finalPath);
  if (onProgress) onProgress({ transferred: bytes, total: bytes, percent: 100 });
  return { filePath: finalPath, bytes, reused: false };
}

async function verifyInstallerFile(filePath, installer) {
  const stat = fs.statSync(filePath);
  if (stat.size < 1024 * 1024) return false;
  if (installer.size > 0 && stat.size !== installer.size) return false;
  // Windows PE executable magic.
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(2);
    fs.readSync(fd, buf, 0, 2, 0);
    if (buf.toString('ascii') !== 'MZ') return false;
  } finally {
    fs.closeSync(fd);
  }
  if (installer.sha256) {
    const actual = await sha256File(filePath);
    if (actual.toLowerCase() !== installer.sha256.toLowerCase()) return false;
  }
  return true;
}

function launchInstaller(filePath, spawnImpl = spawn) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(filePath, [], { detached: true, stdio: 'ignore' });
    let settled = false;
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.once('spawn', () => {
      if (!settled) {
        settled = true;
        child.unref();
        resolve(child);
      }
    });
  });
}

module.exports = {
  resolveFullInstaller,
  parseExpandedAssets,
  discoverInstallerSha256,
  downloadFullInstaller,
  verifyInstallerFile,
  launchInstaller,
};
