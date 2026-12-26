// Phase 1D sub-task B — per-terminal printer selection (shell side).
// Pure routing/store logic from electron/terminal/printerChoice.cjs plus
// wiring assertions that main.cjs/preload actually use it: counter
// prints route to the chosen deviceName, standalone is untouched, the
// offscreen print window runs in the terminal session partition, and
// the renderer bridge carries a boolean + printer names only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  normalizePrinterChoice,
  sanitizePrinterList,
  resolvePrinterRouting,
  validatePrinterChoice,
  createPrinterChoiceStore,
} = require('../../electron/terminal/printerChoice.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'karobar-1d-'));
const printers = [
  { name: 'EPSON TM-T82', displayName: 'EPSON TM-T82 Receipt', isDefault: false, options: { secret: 'x' } },
  { name: 'HP LaserJet', displayName: 'HP LaserJet', isDefault: true },
];

test('routing: standalone/server PC never gets a deviceName (unchanged)', () => {
  const r = resolvePrinterRouting({
    isCounterTerminal: false,
    choice: { deviceName: 'EPSON TM-T82' },
    printers,
  });
  assert.equal(r.deviceName, null);
  assert.equal(r.source, 'standalone-settings');
  assert.equal(r.fallback, null);
});

test('routing: counter with a present chosen printer routes to it', () => {
  const r = resolvePrinterRouting({
    isCounterTerminal: true,
    choice: { deviceName: 'EPSON TM-T82', displayName: 'EPSON TM-T82 Receipt' },
    printers,
  });
  assert.equal(r.deviceName, 'EPSON TM-T82');
  assert.equal(r.source, 'terminal-choice');
  assert.equal(r.fallback, null);
});

test('routing: counter with no choice uses the system default', () => {
  for (const choice of [null, undefined, '', {}]) {
    const r = resolvePrinterRouting({ isCounterTerminal: true, choice, printers });
    assert.equal(r.deviceName, null);
    assert.equal(r.source, 'system-default');
    assert.equal(r.fallback, null);
  }
});

test('routing: chosen printer missing falls back plainly to system default', () => {
  const r = resolvePrinterRouting({
    isCounterTerminal: true,
    choice: { deviceName: 'Unplugged POS-80', displayName: 'POS-80' },
    printers,
  });
  assert.equal(r.deviceName, null);
  assert.equal(r.source, 'system-default');
  assert.equal(r.fallback, 'chosen-printer-missing');
  assert.match(r.message, /POS-80/);
  assert.match(r.message, /system default/);
});

test('routing: enumeration failure still tries the chosen printer, flagged', () => {
  const r = resolvePrinterRouting({
    isCounterTerminal: true,
    choice: { deviceName: 'EPSON TM-T82' },
    printers: null,
  });
  assert.equal(r.deviceName, 'EPSON TM-T82');
  assert.equal(r.unverified, true);
});

test('sanitize: only name/displayName/isDefault cross, dupes dropped', () => {
  const out = sanitizePrinterList([...printers, printers[0], { name: '  ' }, null]);
  assert.deepEqual(out, [
    { name: 'EPSON TM-T82', displayName: 'EPSON TM-T82 Receipt', isDefault: false },
    { name: 'HP LaserJet', displayName: 'HP LaserJet', isDefault: true },
  ]);
  assert.deepEqual(sanitizePrinterList(null), []);
});

test('sanitize: paper sizes parsed from options, raw options never cross', () => {
  const out = sanitizePrinterList([
    { name: 'POS-80', displayName: 'POS-80', isDefault: true,
      options: { media: 'Custom.80x297mm', driverSecret: 'nope' } },
    { name: 'POS-58', isDefault: false, paperSizes: [{ name: '58mm', widthMm: 58 }] },
  ]);
  assert.deepEqual(out[0].paperSizes, [{ name: 'Custom.80x297mm', widthMm: 80 }]);
  assert.deepEqual(out[1].paperSizes, [{ name: '58mm', widthMm: 58 }]);
  assert.ok(!JSON.stringify(out).includes('nope'), 'raw options must not cross');
  // Settings page (non-counter) may list printers read-only; the
  // counter choice IPCs stay counter-only.
  const main = fs.readFileSync(new URL('../../electron/main.cjs', import.meta.url), 'utf8');
  const listHandler = main.slice(main.indexOf("ipcMain.handle('terminal:listPrinters'"),
    main.indexOf("ipcMain.handle('terminal:getPrinterChoice'"));
  assert.ok(!listHandler.includes("error: 'not_counter_terminal'"), 'listPrinters answers settings page');
  assert.ok(listHandler.includes('choice: null') || listHandler.includes('fromCounter ?'));
  assert.match(main, /ipcMain\.handle\('terminal:choosePrinter'[\s\S]*?not_counter_terminal/);
});

test('validate: clearing always ok; unknown/invalid names refused', () => {
  assert.deepEqual(validatePrinterChoice(null, printers), { ok: true, choice: null });
  assert.deepEqual(validatePrinterChoice('', printers), { ok: true, choice: null });
  const ok = validatePrinterChoice('EPSON TM-T82', printers);
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.choice, { deviceName: 'EPSON TM-T82', displayName: 'EPSON TM-T82 Receipt' });
  assert.equal(validatePrinterChoice('No Such Printer', printers).error, 'printer_not_found');
  assert.equal(validatePrinterChoice('bad\nname', printers).error, 'invalid_printer');
  assert.equal(validatePrinterChoice({ deviceName: 42 }, printers).error, 'invalid_printer');
  assert.equal(validatePrinterChoice('EPSON TM-T82', null).unverified, true);
});

test('normalize: trims, caps, rejects control characters', () => {
  assert.deepEqual(normalizePrinterChoice('  HP LaserJet '), {
    deviceName: 'HP LaserJet',
    displayName: 'HP LaserJet',
  });
  assert.equal(normalizePrinterChoice('x'.repeat(600)), null);
  assert.equal(normalizePrinterChoice('a\u0000b'), null);
  assert.equal(normalizePrinterChoice(null), null);
});

test('store: shell-local JSON round-trip, clear, corrupt file reads null', () => {
  const file = path.join(tmp(), 'nested', 'karobar-terminal-printer.json');
  const store = createPrinterChoiceStore({ filePath: file });
  assert.equal(store.read(), null);
  store.write({ deviceName: 'EPSON TM-T82', displayName: 'EPSON TM-T82 Receipt' });
  assert.deepEqual(store.read(), { deviceName: 'EPSON TM-T82', displayName: 'EPSON TM-T82 Receipt' });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.deviceName, 'EPSON TM-T82');
  assert.ok(raw.updatedAt);
  store.clear();
  assert.equal(store.read(), null);
  assert.equal(fs.existsSync(file), false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  assert.equal(store.read(), null);
});

test('wiring: main routes counter prints, preload exposes boolean-only bridge', () => {
  const main = fs.readFileSync(new URL('../../electron/main.cjs', import.meta.url), 'utf8');
  const preload = fs.readFileSync(new URL('../../electron/shell/tab-preload.cjs', import.meta.url), 'utf8');
  // Chosen device reaches Electron print options only via routing.
  assert.match(main, /if \(routing\.deviceName\) opts\.deviceName = routing\.deviceName;/);
  assert.match(main, /wc\.getPrintersAsync\(\)/);
  assert.match(main, /karobar-terminal-printer\.json/);
  // Offscreen print window joins the terminal session (cert pin +
  // credential header) only for counter-originated prints. Perf Batch 4:
  // pooled window keyed by partition — counter prints acquire the
  // 'terminal' pool slot, whose factory sets the terminal partition.
  assert.match(main, /partitionKey === 'terminal' \? \{ partition: 'persist:karobar-terminal'/);
  assert.match(main, /const partitionKey = fromCounterTerminal \? 'terminal' : 'standalone';/);
  // Print IPCs derive counter-ness from the sender, never the renderer.
  assert.match(main, /isCounterTerminalSender\(event\.sender\)/);
  assert.match(main, /ipcMain\.on\('terminal:isCounterTerminal'/);
  // Counter window intercepts print URLs like standalone tabs: silent
  // printing was deleted (2026-12-13 print redesign) — print documents
  // open the print popup on THIS counter, and the dialog-print IPC
  // derives counter-ness from the sender for printer routing.
  assert.match(main, /karobar:open-print-popup/);
  assert.match(main, /dialogPrintUrl\(safePayload\.url, \{ fromCounterTerminal \}\)/);
  assert.doesNotMatch(main, /silentPrintUrl/);
  // Bridge: boolean flag + printer IPCs, no credential surface.
  assert.match(preload, /exposeInMainWorld\('karobarTerminalInfo'/);
  assert.match(preload, /sendSync\('terminal:isCounterTerminal'\)/);
  assert.doesNotMatch(preload, /X-Terminal-Credential|credentialEnc|safeStorage/);
});
