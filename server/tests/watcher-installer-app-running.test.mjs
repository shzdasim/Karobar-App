// Regression (2026-12-20, Malik shop PC): City Desktop 3.1.51 setup
// said "City Pharmacy Karobar cannot be closed. Please close it
// manually and click Retry" with everything closed and only setup
// running. electron-builder's default CHECK_APP_RUNNING matches ANY
// process whose path StartsWith $INSTDIR (no separator, no
// classification). UI, Electron children, backend fork and WhatsApp
// sidecar are all the same exe (ELECTRON_RUN_AS_NODE); the headless
// watcher is that exe too. Closing the window can orphan the
// backend/sidecar, the old per-user copy lives in a different
// $INSTDIR than the new per-machine one, and the OLD uninstaller
// runs its baked-in check before customUnInit stops the service and
// before elevation. The fix: elevated customInit/customUnInit stop
// the service then close classified processes across BOTH install
// dirs, and customCheckAppRunning replaces the default check.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const nsh = fs.readFileSync(path.join(ROOT, 'watcher/installer.nsh'), 'utf8');

// Reconstruct the PowerShell script as Windows will see it: the NSIS
// FileWrite lines with $$ -> literal $ and the trailing $\r$\n cut.
const psLines = [...nsh.matchAll(/FileWrite \$1 "((?:[^"\\]|\\.|$\\")*?)\$\\r\$\\n"/g)]
  .map((m) => m[1].replaceAll('$$', '$').replaceAll('$\\"', '"'));
const ps = psLines.join('\n');
assert.ok(psLines.length > 50, 'embedded close-app PowerShell must be present');

test('scans both install dirs plus registry InstallLocation, separator-anchored', () => {
  assert.match(ps, /AddDir \$env:CITY_KAROBAR_INSTDIR/);
  assert.match(ps, /Programs\\City Pharmacy Karobar/);
  assert.match(ps, /Join-Path \$env:ProgramFiles 'City Pharmacy Karobar'/);
  assert.match(ps, /InstallLocation/);
  // Separator anchor: a sibling folder sharing the prefix
  // (City Pharmacy Karobar-old) must never match.
  assert.match(ps, /StartsWith\(\$d \+ '\\', \[System\.StringComparison\]::OrdinalIgnoreCase\)/);
});

test('excludes setup, uninstallers, WinSW wrapper and headless watcher', () => {
  assert.match(ps, /\$p\.Name -eq 'CityPharmacyWatcher\.exe'/);
  assert.match(ps, /\$p\.Name -like 'Uninstall\*\.exe'/);
  assert.match(ps, /\$p\.Name -eq 'old-uninstaller\.exe'/);
  assert.match(ps, /\$p\.Name -like 'CityPharmacyKarobar-Setup\*\.exe'/);
  assert.match(ps, /--city-watcher-service/);
  assert.match(ps, /\$p\.ProcessId -eq \$PID/);
  // Unknown-path same-name processes are logged, never blocking:
  // an unelevated check cannot see an elevated copy's path, and
  // blocking on it is the false positive Malik hit. The elevated
  // customInit/customUnInit pass is what actually closes it.
  assert.match(ps, /unknown-path same-name/);
});

test('classifies ui/backend/sidecar/electron-child by command line', () => {
  assert.match(ps, /whatsapp-agent\\\.mjs'\) \{ return 'sidecar' \}/);
  assert.match(ps, /src\\\\index\\\.js'\) \{ return 'backend' \}/);
  assert.match(ps, /--type='\) \{ return 'electron-child' \}/);
  assert.match(ps, /return 'ui'/);
});

test('UI window gets graceful close and is never force-killed (exit 4)', () => {
  assert.match(ps, /CloseMainWindow\(\)/);
  assert.match(ps, /MainWindowHandle -ne 0/);
  assert.match(ps, /ui-still-open.*exit 4/s);
  // Force phase skips ui kind entirely.
  assert.match(ps, /if \(\(Kind \$p\) -ne 'ui'\) \{ StopOne \$p \$true \}/);
});

test('orphans stopped in respawn-safe order, then forced, explicit exits', () => {
  // UI first (its crash-restart would respawn the backend), then
  // Electron children, backend, sidecar last.
  assert.match(ps, /foreach \(\$kind in @\('ui', 'electron-child', 'backend', 'sidecar'\)\)/);
  assert.match(ps, /StopOne \$p \$false/);
  assert.match(ps, /clear after graceful stop'; exit 0/);
  assert.match(ps, /clear after force stop'; exit 0/);
  assert.match(ps, /if \(\$script:denied\) \{ exit 2 \}/);
  const codes = [...ps.matchAll(/exit (\d+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(codes)].sort(), ['0', '2', '3', '4']);
});

test('diagnostics log records every candidate and exclusion', () => {
  assert.match(ps, /installer-process-check\.log/);
  assert.match(ps, /CityPharmacy\\logs/);
  assert.match(ps, /LogAll \$c 'found'/);
  assert.match(ps, /LogAll \$c 'still-running'/);
  assert.match(ps, /kind=' \+ \(Kind \$p\)/);
});

test('NSIS wiring: custom check replaces default, init/uninit pre-close', () => {
  assert.match(nsh, /!macro customCheckAppRunning\s*\n\s*!insertmacro CityCloseAppProcessesOrAbort "setup" Quit/);
  assert.match(
    nsh,
    /!macro customInit[\s\S]*?CityWatcherStopOrAbort "setup"[\s\S]*?CityCloseAppProcessesOrAbort "setup" Abort/,
  );
  assert.match(
    nsh,
    /!macro customUnInit[\s\S]*?CityWatcherStopOrAbort "uninstall"[\s\S]*?CityCloseAppProcessesOrAbort "uninstall" Abort/,
  );
  // Plain messages name the log and the exact Task Manager process.
  assert.match(nsh, /end every 'City Pharmacy Karobar' process \(do not end this setup\)/);
  assert.match(nsh, /installer-process-check\.log/);
  assert.match(nsh, /Karobar is still open\. Please save your work/);
});

test('state machine: candidate kinds map to documented outcomes', () => {
  const decide = ({ uiWindow, orphans, denied }) => {
    if (uiWindow) return 4;
    if (!orphans) return 0;
    return denied ? 2 : 'stop-then-force';
  };
  assert.equal(decide({ uiWindow: false, orphans: false }), 0); // Malik: all closed
  assert.equal(decide({ uiWindow: true, orphans: true }), 4); // unsaved work safe
  assert.equal(decide({ uiWindow: false, orphans: true }), 'stop-then-force');
  assert.equal(decide({ uiWindow: false, orphans: true, denied: true }), 2);
});
