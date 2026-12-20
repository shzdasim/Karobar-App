// Regression (2026-12-20, Malik shop PC): City Desktop 3.1.50 setup
// aborted with "The City Pharmacy Watcher service could not be
// stopped" on a PC where the watcher had never been installed and
// nothing was running. Cause: the NSIS stop one-liner ended in
// `if ($null -ne $s) { ... }` with no explicit exit. Absent service
// -> Get-Service fails silently -> $? stays False -> the empty if
// does not reset it -> powershell.exe exits 1 -> NSIS aborts.
// The stop command must therefore exit EXPLICITLY on every path:
//   0 absent / already stopped / now stopped
//   2 stop denied (not elevated)
//   3 still not stopped after the deadline / unexpected error
// and only 2/3 may show a MessageBox.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const nsh = fs.readFileSync(path.join(ROOT, 'watcher/installer.nsh'), 'utf8');

// The PowerShell command as Windows will see it ($$ -> literal $).
const define = nsh.match(/!define CITY_WATCHER_STOP_CMD `([^`]+)`/);
assert.ok(define, 'CITY_WATCHER_STOP_CMD define must exist and be backtick-quoted');
const cmd = define[1].replaceAll('$$', '$');

test('absent service exits 0 explicitly (never relies on $?)', () => {
  assert.match(cmd, /\$s = Get-Service -Name CityPharmacyWatcher -ErrorAction SilentlyContinue/);
  assert.match(cmd, /if \(\$null -eq \$s\) \{ exit 0 \}/);
  // The buggy shape must never come back: a trailing conditional
  // with no exit statement after it.
  assert.doesNotMatch(cmd, /if \(\$null -ne \$s\)/);
});

test('already-stopped service exits 0 explicitly', () => {
  assert.match(cmd, /\$s\.Refresh\(\); if \(\$s\.Status -eq 'Stopped'\) \{ exit 0 \}/);
});

test('running/pending service is retried until stopped or 60s deadline (exit 3)', () => {
  // Loop, not WaitForStatus: Stop-Service throws while the service
  // is StartPending (delayed auto-start right after a reboot), so
  // a single stop+wait can fail on a healthy service.
  assert.match(cmd, /while \(\$true\)/);
  assert.match(cmd, /Stop-Service -Name CityPharmacyWatcher -Force -ErrorAction Stop/);
  assert.match(cmd, /Start-Sleep -Seconds 2/);
  assert.match(cmd, /if \(\(Get-Date\) -gt \$deadline\) \{ exit 3 \}/);
  assert.match(cmd, /\$deadline = \(Get-Date\)\.AddSeconds\(60\)/);
  assert.doesNotMatch(cmd, /WaitForStatus/);
  // 60s budget must stay above WinSW's graceful-stop timeout.
  const xml = fs.readFileSync(
    path.join(ROOT, 'watcher/CityPharmacyWatcher.xml.template'),
    'utf8',
  );
  const stopTimeout = Number(xml.match(/<stoptimeout>(\d+)sec<\/stoptimeout>/)[1]);
  assert.ok(60 > stopTimeout, `NSIS wait 60s must exceed WinSW stoptimeout ${stopTimeout}s`);
});

test('access denied (non-elevated) exits 2, unexpected error exits 3', () => {
  assert.match(
    cmd,
    /catch \{ if \(\$_.Exception\.Message -match 'Cannot open\|Access is denied\|denied'\) \{ exit 2 \} \}/,
  );
  assert.match(cmd, /\} catch \{ exit 3 \}"$/);
  // No other exit codes may leak into the NSIS contract.
  const codes = [...cmd.matchAll(/exit (\d+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(codes)].sort(), ['0', '2', '3']);
});

test('NSIS: only exit 2/3 abort, with plain distinct messages; install+uninstall share it', () => {
  assert.match(nsh, /!macro CityWatcherStopOrAbort VERB/);
  assert.match(nsh, /ExecWait `\$\{CITY_WATCHER_STOP_CMD\}` \$0/);
  assert.match(nsh, /\$\{If\} \$0 == 2/);
  assert.match(nsh, /not running as administrator/);
  assert.match(nsh, /'Run as administrator'/);
  assert.match(nsh, /\$\{ElseIf\} \$0 != 0/);
  assert.match(nsh, /still running and could not be stopped/);
  // Both entry points use the shared macro; neither re-implements
  // the old any-nonzero abort.
  assert.match(nsh, /!macro customInit[\s\S]*?!insertmacro CityWatcherStopOrAbort "setup"/);
  assert.match(nsh, /!macro customUnInit[\s\S]*?!insertmacro CityWatcherStopOrAbort "uninstall"/);
  assert.equal((nsh.match(/^\s+ExecWait `\$\{CITY_WATCHER_STOP_CMD\}`/gm) || []).length, 1);
});

test('state machine: every service state maps to the documented exit code', () => {
  // Mirror of the PowerShell loop's decision table. The regex tests
  // above pin the shipped command to this table; this test pins the
  // table itself so a future edit must update both deliberately.
  const decide = ({ exists, status, denied, pastDeadline }) => {
    if (!exists) return 0;
    if (status === 'Stopped') return 0;
    if (pastDeadline) return 3;
    if (denied) return 2;
    return 'retry';
  };
  assert.equal(decide({ exists: false }), 0); // Malik's PC: never installed
  assert.equal(decide({ exists: true, status: 'Stopped' }), 0);
  assert.equal(decide({ exists: true, status: 'Running', denied: true }), 2);
  assert.equal(decide({ exists: true, status: 'Running', pastDeadline: true }), 3);
  assert.equal(decide({ exists: true, status: 'StartPending' }), 'retry');
  assert.equal(decide({ exists: true, status: 'StopPending' }), 'retry');
  assert.equal(decide({ exists: true, status: 'Running' }), 'retry');
});
