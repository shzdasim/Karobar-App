// Regression (2026-12-20, Malik shop PC): "Error invoking remote
// method 'watcher:install': No handler registered". Cause: a patch
// update delivers electron/shell (tab-preload exposes
// window.karobarWatcher) but NOT electron/main.cjs, and
// minShellVersion was not bumped when the watcher handlers landed —
// so an older installed shell showed the panel with dead buttons.
// These tests pin the three-way contract: preload channels == main
// handlers, and the patch gate refuses shells older than the first
// watcher-capable shell (3.1.49).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const CHANNELS = [
  'watcher:getStatus',
  'watcher:install',
  'watcher:start',
  'watcher:stop',
  'watcher:restart',
  'watcher:logs',
];

test('main registers a handler for every watcher channel the preloads invoke', () => {
  const main = read('electron/main.cjs');
  // getStatus + logs are literal; install/start/stop/restart register
  // in a loop over the action list.
  assert.match(main, /ipcMain\.handle\('watcher:getStatus'/);
  assert.match(main, /ipcMain\.handle\('watcher:logs'/);
  assert.match(
    main,
    /for \(const action of \['install', 'start', 'stop', 'restart'\]\) \{\s*\n\s*ipcMain\.handle\(`watcher:\$\{action\}`/,
  );
  for (const preload of ['electron/shell/tab-preload.cjs', 'electron/preload.cjs']) {
    const src = read(preload);
    for (const channel of CHANNELS) {
      assert.ok(
        src.includes(`ipcRenderer.invoke('${channel}'`),
        `${preload} must invoke ${channel}`,
      );
    }
  }
});

test('patch gate: minShellVersion is at least the first watcher shell (3.1.49)', () => {
  const pkg = JSON.parse(read('package.json'));
  const parts = String(pkg.minShellVersion).split('.').map(Number);
  const floor = [3, 1, 49];
  const cmp = parts.reduce((acc, n, i) => acc || Math.sign(n - (floor[i] || 0)), 0);
  assert.ok(
    cmp >= 0,
    `minShellVersion ${pkg.minShellVersion} would let a pre-watcher shell ` +
      'patch-update into a dead watcher panel (no handler registered)',
  );
  // The patch tarball ships electron/shell but not electron/main.cjs —
  // that asymmetry is exactly why the gate above must hold.
  const workflow = read('.github/workflows/city-pharmacy-desktop.yml');
  assert.match(workflow, /electron\/shell/);
  assert.doesNotMatch(workflow, /electron\/main\.cjs/);
});

test('panel fallback: missing handler = shell-too-old, buttons disabled, plain wording', () => {
  const panel = read('resources/js/components/settings/CustomerAppSetting.jsx');
  assert.match(panel, /No handler registered for 'watcher:/);
  assert.match(panel, /setShellTooOld\(true\)/);
  assert.match(panel, /disabled=\{!bridgeUsable \|\| Boolean\(busy\)/);
  assert.match(panel, /updated by patch, which cannot add the watcher service/);
  assert.match(panel, /Install the full City Pharmacy desktop installer/);
});
