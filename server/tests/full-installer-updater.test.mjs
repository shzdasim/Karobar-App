import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  resolveFullInstaller,
  parseExpandedAssets,
  downloadFullInstaller,
  launchInstaller,
} = require('../../electron/fullInstallerUpdater.cjs');

const CHANNEL = {
  fullInstallerNameTemplate: 'CityPharmacyKarobar-Setup-{version}.exe',
  fullInstallerUrlTemplate:
    'https://github.com/shzdasim/Karobar-App/releases/download/city-pharmacy-desktop-latest/CityPharmacyKarobar-Setup-{version}.exe',
  expandedAssetsUrl:
    'https://github.com/shzdasim/Karobar-App/releases/expanded_assets/city-pharmacy-desktop-latest',
};

function fakeInstallerBytes(size = 2 * 1024 * 1024) {
  const buf = Buffer.alloc(size, 7);
  buf.write('MZ', 0, 'ascii');
  return buf;
}

function serve(bytes, { honorRange = true } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.range || null);
    const m = honorRange && /^bytes=(\d+)-$/.exec(req.headers.range || '');
    if (m) {
      const from = Number(m[1]);
      if (from >= bytes.length) {
        res.writeHead(416).end();
        return;
      }
      res.writeHead(206, { 'content-length': bytes.length - from });
      res.end(bytes.subarray(from));
      return;
    }
    res.writeHead(200, { 'content-length': bytes.length });
    res.end(bytes);
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/setup.exe` })
    )
  );
}

test('resolve: derives versioned City installer from manifest + channel, no GitHub page', () => {
  const inst = resolveFullInstaller({ version: '3.1.52' }, CHANNEL, 'win32');
  assert.equal(inst.fileName, 'CityPharmacyKarobar-Setup-3.1.52.exe');
  assert.match(inst.url, /city-pharmacy-desktop-latest\/CityPharmacyKarobar-Setup-3\.1\.52\.exe$/);
  assert.equal(resolveFullInstaller({ version: '3.1.52' }, CHANNEL, 'darwin'), null);
  const explicit = resolveFullInstaller(
    { version: '3.1.52', installerUrl: 'https://example.com/s.exe', installerSize: 5, installerSha256: 'sha256:AB' },
    CHANNEL,
    'win32'
  );
  assert.equal(explicit.url, 'https://example.com/s.exe');
  assert.equal(explicit.sha256, 'ab');
});

test('parseExpandedAssets: digest for the named asset only', () => {
  const hex = 'a'.repeat(64);
  const html = `<a>CityPharmacyKarobar-Setup-3.1.52.exe</a> sha256:${hex} 170 MB`;
  assert.deepEqual(parseExpandedAssets(html, 'CityPharmacyKarobar-Setup-3.1.52.exe'), { sha256: hex });
  assert.equal(parseExpandedAssets(html, 'other.exe'), null);
});

test('download: progress, size+sha256 verify, rename from .part', async () => {
  const bytes = fakeInstallerBytes();
  const { server, url } = await serve(bytes);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'full-inst-'));
  try {
    const progress = [];
    const res = await downloadFullInstaller(
      {
        version: '3.1.52',
        fileName: 'CityPharmacyKarobar-Setup-3.1.52.exe',
        url,
        size: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      },
      dir,
      (p) => progress.push(p.percent)
    );
    assert.equal(res.bytes, bytes.length);
    assert.ok(fs.existsSync(res.filePath));
    assert.ok(!fs.existsSync(`${res.filePath}.part`));
    assert.equal(progress.at(-1), 100);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download: resumes an interrupted .part with Range', async () => {
  const bytes = fakeInstallerBytes();
  const { server, seen, url } = await serve(bytes);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'full-inst-'));
  try {
    const fileName = 'CityPharmacyKarobar-Setup-3.1.52.exe';
    fs.writeFileSync(path.join(dir, `${fileName}.part`), bytes.subarray(0, 500000));
    const res = await downloadFullInstaller(
      { version: '3.1.52', fileName, url, size: bytes.length, sha256: '' },
      dir
    );
    assert.equal(res.bytes, bytes.length);
    assert.deepEqual(seen, ['bytes=500000-']);
    assert.ok(fs.readFileSync(res.filePath).equals(bytes));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('download: checksum mismatch discards .part and errors plainly', async () => {
  const bytes = fakeInstallerBytes();
  const { server, url } = await serve(bytes);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'full-inst-'));
  try {
    await assert.rejects(
      downloadFullInstaller(
        {
          version: '3.1.52',
          fileName: 'CityPharmacyKarobar-Setup-3.1.52.exe',
          url,
          size: bytes.length,
          sha256: 'b'.repeat(64),
        },
        dir
      ),
      /checksum verification failed/
    );
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launch: detached spawn, resolves on spawn, rejects on error', async () => {
  const { EventEmitter } = await import('node:events');
  const okChild = new EventEmitter();
  okChild.unref = () => {};
  const p = launchInstaller('C:\\setup.exe', () => {
    process.nextTick(() => okChild.emit('spawn'));
    return okChild;
  });
  assert.equal(await p, okChild);
  const badChild = new EventEmitter();
  badChild.unref = () => {};
  await assert.rejects(
    launchInstaller('C:\\setup.exe', () => {
      process.nextTick(() => badChild.emit('error', new Error('nope')));
      return badChild;
    }),
    /nope/
  );
});

test('main wiring: full-shell downloads in-app, no manual GitHub dialog', () => {
  const main = fs.readFileSync(new URL('../../electron/main.cjs', import.meta.url), 'utf8');
  assert.match(main, /requiresFullShell[\s\S]{0,400}resolveFullInstaller/);
  assert.match(main, /downloadFullInstaller\(installer/);
  assert.match(main, /launchInstaller\(installerPath\)/);
  assert.doesNotMatch(main, /manualDownloadUrl/);
  assert.doesNotMatch(main, /release page/);
  const channel = JSON.parse(
    fs.readFileSync(new URL('../../electron/build-channel.json', import.meta.url), 'utf8')
  );
  assert.match(channel.fullInstallerUrlTemplate, /\{version\}/);
  assert.equal(channel.manualDownloadUrl, undefined);
  const popup = fs.readFileSync(
    new URL('../../electron/updater-popup/index.html', import.meta.url),
    'utf8'
  );
  assert.match(popup, /kind === 'full'/);
  assert.match(popup, /Install Now/);
});
