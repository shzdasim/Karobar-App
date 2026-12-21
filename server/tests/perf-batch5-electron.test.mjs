// Perf Batch 5 lane 4 (Electron/runtime/package, audit M11/M12/M15):
// tab cap, lazy UI-only modules (watcher slimming on City), heap
// caps, bounded script output, package pruning. Static + pure
// checks only — no Electron, no Windows, no service touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const main = fs.readFileSync(path.join(root, 'electron', 'main.cjs'), 'utf8');
const builder = fs.readFileSync(path.join(root, 'electron-builder.yml'), 'utf8');
const isCity = fs.existsSync(path.join(root, 'electron', 'watcherService.cjs'));

test('tab cap: generous, plain message, never closes a tab', () => {
  const { MAX_TABS, canOpenTab, tabCapMessage } = require('../../electron/tabPolicy.cjs');
  assert.equal(MAX_TABS, 12);
  assert.equal(canOpenTab(0), true);
  assert.equal(canOpenTab(11), true);
  assert.equal(canOpenTab(12), false);
  const msg = tabCapMessage();
  assert.match(msg.message, /12 tabs open/);
  assert.match(msg.detail, /no unsaved work is lost/);
  // createTab refuses at the cap; it must not splice/close/discard.
  const createTab = main.slice(main.indexOf('function createTab'));
  const guard = createTab.slice(0, createTab.indexOf('const baseUrl'));
  assert.match(guard, /canOpenTab\(tabs\.length\)/);
  assert.doesNotMatch(guard, /tabs\.splice|closeTab\(|webContents\.close/);
});

test('UI-only modules are lazy: no top-level updater/license/setup/print/terminal loads', () => {
  const head = main.slice(0, main.indexOf('function reportFatalError'));
  for (const mod of [
    'electron-updater', 'licenseVerifier', 'setupService',
    'printerChoice', 'printPool', 'discoveryClient', 'pairingClient',
    ...(isCity ? ['fullInstallerUpdater'] : []),
  ]) {
    // Only inside a lazy getter function, never a top-level const require.
    assert.doesNotMatch(head, new RegExp(`^const .*require\\([^)]*${mod}`, 'm'), mod);
  }
  assert.match(main, /function getAutoUpdater\(\)/);
  if (isCity) assert.match(main, /function getFullInstallerUpdater\(\)/);
  // Quit must not create the print pool just to destroy it.
  assert.doesNotMatch(main, /(?<!_)\bprintWindowPool\.destroyAll/);
  assert.match(main, /_printWindowPool\?\.destroyAll\(\)/);
});

test('heap caps bound backend, migrate/seed and WhatsApp sidecar', () => {
  assert.match(main, /execArgv: \['--max-old-space-size=768'\]/); // backend
  assert.match(main, /execArgv: \['--max-old-space-size=512'\]/); // migrate/seed
  const agent = fs.readFileSync(
    path.join(root, 'server', 'src', 'services', 'whatsappAgent.js'), 'utf8');
  assert.match(agent, /'--max-old-space-size=512', AGENT_SCRIPT/);
});

test('runServerScript keeps only a bounded output tail (M15)', () => {
  assert.match(main, /OUTPUT_TAIL_BYTES = 64 \* 1024/);
  assert.doesNotMatch(main, /stdout \+= d\.toString\(\)/);
});

test('package pruning: types/maps out, mysql2 stays (MySQL mode supported)', () => {
  for (const pattern of [
    '!**/node_modules/@types/**',
    '!**/node_modules/undici-types/**',
    '!**/node_modules/**/*.d.ts',
    '!**/node_modules/**/*.map',
  ]) {
    assert.ok(builder.includes(pattern), pattern);
  }
  // mysql2 is a supported mode (DB_DRIVER=mysql) — never pruned.
  assert.doesNotMatch(builder, /!.*mysql2/);
  const db = fs.readFileSync(path.join(root, 'server', 'src', 'db.js'), 'utf8');
  assert.match(db, /DB_DRIVER/);
});

test('require-graph: nothing in app code loads @types, .d.ts or .map at runtime', () => {
  const scanDirs = ['server/src', 'electron', 'scripts', 'resources/js'];
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|cjs|mjs|jsx)$/.test(entry.name)) {
        const text = fs.readFileSync(full, 'utf8');
        if (/(require\(|from\s+)['"][^'"]*(@types\/|\.d\.ts|\.map['"])/.test(text)
          || /source-map-support|enable-source-maps/.test(text)) {
          offenders.push(path.relative(root, full));
        }
      }
    }
  };
  for (const d of scanDirs) walk(path.join(root, d));
  assert.deepEqual(offenders, []);
});
