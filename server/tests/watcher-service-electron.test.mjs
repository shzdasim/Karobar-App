// City Pharmacy watcher Windows service — Electron pure helpers
// (electron/watcherService.cjs). No Electron, no Windows, no service
// is touched: config/XML/script builders, probe attach decision,
// sc.exe parsing, action planning and log sanitizing only.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const w = require('../../electron/watcherService.cjs');

const SQLITE = 'C:\\Users\\Shop\\Documents\\KarobarApp\\karobar.db';
const STORAGE = 'C:\\Users\\Shop\\Documents\\KarobarApp\\storage';

test('watcher mode arg detection', () => {
  assert.equal(w.isWatcherServiceMode(['app.exe', '--city-watcher-service']), true);
  assert.equal(w.isWatcherServiceMode(['app.exe']), false);
  assert.equal(w.isWatcherServiceMode(null), false);
  assert.equal(w.isWatcherServiceMode('--city-watcher-service'), false);
});

test('dbFingerprint matches backend: sha256(path.resolve(p)) first 16 hex', () => {
  const expected = crypto.createHash('sha256')
    .update(path.resolve(SQLITE)).digest('hex').slice(0, 16);
  assert.equal(w.dbFingerprint(SQLITE), expected);
  assert.equal(w.dbFingerprint(SQLITE).length, 16);
  assert.notEqual(w.dbFingerprint(SQLITE), w.dbFingerprint('C:\\other\\db.db'));
});

test('config builder whitelists fields — secrets can never be written', () => {
  const cfg = w.buildWatcherConfig({
    sqlitePath: SQLITE, storageDir: STORAGE, port: 3001,
    licenseKey: 'KRBL-SECRET', token: 'abc', adminPassword: 'hunter2',
  });
  assert.deepEqual(cfg, { sqlitePath: SQLITE, storageDir: STORAGE, port: 3001 });
  assert.equal(JSON.stringify(cfg).includes('SECRET'), false);
  assert.equal(w.buildWatcherConfig({ sqlitePath: SQLITE, storageDir: STORAGE }).port, 3001);
  assert.throws(() => w.buildWatcherConfig({ storageDir: STORAGE }), /sqlitePath/);
  assert.throws(() => w.buildWatcherConfig({ sqlitePath: SQLITE }), /storageDir/);
  assert.throws(
    () => w.buildWatcherConfig({ sqlitePath: SQLITE, storageDir: STORAGE, port: 70000 }),
    /port/);
});

test('config parser drops stray fields and validates', () => {
  const ok = w.parseWatcherConfig(JSON.stringify({
    sqlitePath: SQLITE, storageDir: STORAGE, port: 3001, secret: 'x',
  }));
  assert.equal(ok.ok, true);
  assert.deepEqual(Object.keys(ok.config).sort(), ['port', 'sqlitePath', 'storageDir']);
  assert.equal(w.parseWatcherConfig('not json').ok, false);
  assert.equal(w.parseWatcherConfig('{}').ok, false);
  assert.equal(w.parseWatcherConfig(null).ok, false);
  assert.equal(
    w.parseWatcherConfig({ sqlitePath: SQLITE, storageDir: STORAGE }).config.port, 3001);
});

test('ProgramData paths', () => {
  const p = w.programDataPaths({ ProgramData: 'D:\\ProgramData' }, 'win32');
  assert.equal(p.configPath, 'D:\\ProgramData\\CityPharmacy\\watcher-config.json');
  assert.equal(p.logPath, 'D:\\ProgramData\\CityPharmacy\\logs\\watcher.log');
  const fallback = w.programDataPaths({}, 'win32');
  assert.equal(fallback.root, 'C:\\ProgramData\\CityPharmacy');
});

test('WinSW wrapper paths beside the app resources', () => {
  const packaged = w.watcherResourcePaths({
    resourcesPath: 'C:\\Program Files\\Karobar App\\resources',
    appRoot: 'C:\\ignored', isPackaged: true, platform: 'win32',
  });
  assert.equal(packaged.exePath,
    'C:\\Program Files\\Karobar App\\resources\\watcher\\CityPharmacyWatcher.exe');
  assert.equal(packaged.xmlPath,
    'C:\\Program Files\\Karobar App\\resources\\watcher\\CityPharmacyWatcher.xml');
  const dev = w.watcherResourcePaths({
    appRoot: 'C:\\repo', isPackaged: false, platform: 'win32',
  });
  assert.equal(dev.exePath, 'C:\\repo\\resources\\watcher\\CityPharmacyWatcher.exe');
});

test('WinSW XML wraps this exe headless, restart on failure, no secrets', () => {
  const xml = w.buildWinSwXml({
    executable: 'C:\\Program Files\\Karobar & Co\\Karobar App.exe',
    workingDirectory: 'C:\\Program Files\\Karobar & Co',
    logDir: 'C:\\ProgramData\\CityPharmacy\\logs',
  });
  assert.match(xml, /<id>CityPharmacyWatcher<\/id>/);
  assert.match(xml, /Karobar &amp; Co\\Karobar App\.exe/);
  assert.match(xml, /<arguments>--city-watcher-service<\/arguments>/);
  assert.match(xml, /<logpath>C:\\ProgramData\\CityPharmacy\\logs<\/logpath>/);
  assert.match(xml, /<onfailure action="restart" delay="10 sec"\/>/);
  assert.match(xml, /<startmode>Automatic<\/startmode>/);
  assert.equal(/password|token|license/i.test(xml), false);
  assert.throws(() => w.buildWinSwXml({}), /executable/);
});

function scriptFor(action) {
  return w.buildElevatedScript({
    action,
    exePath: 'C:\\Program Files\\Karobar App\\resources\\watcher\\CityPharmacyWatcher.exe',
    xmlPath: 'C:\\Program Files\\Karobar App\\resources\\watcher\\CityPharmacyWatcher.xml',
    xmlContent: w.buildWinSwXml({
      executable: 'C:\\Program Files\\Karobar App\\Karobar App.exe',
      logDir: 'C:\\ProgramData\\CityPharmacy\\logs',
    }),
    configPath: 'C:\\ProgramData\\CityPharmacy\\watcher-config.json',
    configContent: JSON.stringify(
      w.buildWatcherConfig({ sqlitePath: SQLITE, storageDir: STORAGE, port: 3001 })),
    logDir: 'C:\\ProgramData\\CityPharmacy\\logs',
    resultPath: 'C:\\Users\\Shop\\AppData\\Roaming\\Karobar\\watcher-result.json',
    adminLogPath: 'C:\\ProgramData\\CityPharmacy\\logs\\watcher-admin.log',
  });
}

test('install script: write config+xml, WinSW install, delayed-auto, failure actions, start', () => {
  const s = scriptFor('install');
  assert.match(s, /Write-WatcherFiles/);
  assert.match(s, /watcher-config\.json/);
  assert.match(s, /CityPharmacyWatcher\.xml/);
  assert.match(s, /@\('install'\)/);
  assert.match(s, /'config', \$serviceName, 'start=', 'delayed-auto'/);
  assert.match(s, /'failure', \$serviceName, 'reset=', '86400', 'actions=',\s*'restart\/10000\/restart\/30000\/restart\/60000'/);
  assert.match(s, /Start-WatcherService/);
  assert.match(s, /WinSW wrapper not found/);
  assert.equal(/KRBL|Bearer|password\s*=/i.test(s), false);
});

test('start/stop/restart scripts guard on installed state', () => {
  for (const action of ['start', 'restart']) {
    const s = scriptFor(action);
    assert.match(s, /not installed yet - install it first/);
    assert.match(s, /Start-WatcherService/);
  }
  assert.match(scriptFor('restart'), /Stop-WatcherService[\s\S]*Start-WatcherService/);
  const stop = scriptFor('stop');
  assert.match(stop, /Stop-WatcherService/);
  assert.equal(/Write-WatcherFiles\r?\n  Stop/.test(stop), false);
  assert.throws(() => scriptFor('uninstall'), /Unknown watcher action/);
});

test('paths with apostrophes are PowerShell-escaped', () => {
  assert.equal(w.psQuote("C:\\O'Brien\\db.db"), "'C:\\O''Brien\\db.db'");
  const s = w.buildElevatedScript({
    action: 'stop', exePath: "C:\\O'Brien\\CityPharmacyWatcher.exe",
    xmlPath: 'x', xmlContent: '', configPath: 'y', configContent: '',
    logDir: 'z', resultPath: 'r', adminLogPath: 'a',
  });
  assert.match(s, /O''Brien/);
});

test('elevation command is one RunAs prompt and propagates exit code', () => {
  const cmd = w.buildElevationCommand('C:\\Users\\Shop\\watcher-admin-install.ps1');
  assert.equal(cmd.file, 'powershell.exe');
  assert.equal(cmd.args[cmd.args.length - 2], '-EncodedCommand');
  const decoded = Buffer.from(cmd.args[cmd.args.length - 1], 'base64')
    .toString('utf16le');
  assert.match(decoded, /-Verb RunAs -Wait -PassThru/);
  assert.match(decoded, /exit \$p\.ExitCode/);
  assert.equal((decoded.match(/RunAs/g) || []).length, 1);
});

test('sc.exe query parsing', () => {
  const running = w.parseScQuery(
    'SERVICE_NAME: CityPharmacyWatcher\n        STATE              : 4  RUNNING\n');
  assert.deepEqual(running,
    { installed: true, state: 'RUNNING', stateCode: 4, running: true });
  const stopped = w.parseScQuery('        STATE              : 1  STOPPED\n');
  assert.equal(stopped.installed, true);
  assert.equal(stopped.running, false);
  const missing = w.parseScQuery(
    '[SC] OpenService FAILED 1060:\nThe specified service does not exist.', 1060);
  assert.deepEqual(missing,
    { installed: false, state: null, stateCode: null, running: false });
});

test('probe attach only for watcher service serving THIS database', () => {
  const fp = w.dbFingerprint(SQLITE);
  assert.equal(w.evaluateProbe(
    { watcher_service: true, db_fingerprint: fp }, SQLITE).attach, true);
  assert.equal(w.evaluateProbe(
    { watcher_service: true, db_fingerprint: fp.toUpperCase() }, SQLITE).attach, true);
  const otherDb = w.evaluateProbe(
    { watcher_service: true, db_fingerprint: w.dbFingerprint('C:\\other\\db.db') },
    SQLITE);
  assert.equal(otherDb.attach, false);
  assert.equal(otherDb.reason, 'fingerprint-mismatch');
  assert.equal(w.evaluateProbe(
    { watcher_service: false, db_fingerprint: fp }, SQLITE).reason,
    'not-watcher-service');
  assert.equal(w.evaluateProbe({ ok: true }, SQLITE).attach, false);
  assert.equal(w.evaluateProbe(null, SQLITE).reason, 'unreachable');
});

test('action planning around own/attached backend', () => {
  // Install while UI spawned its own backend on 3001: stop it first,
  // restore it if UAC is declined / install fails.
  assert.deepEqual(w.planWatcherAction('install',
    { attached: false, ownBackendRunning: true }), {
    stopOwnBackendFirst: true, detachFirst: false, afterSuccess: 'attach',
    restoreOwnBackendOnFailure: true, reattachOnFailure: false,
  });
  // Stop the service we are attached to: UI must get its own backend.
  assert.deepEqual(w.planWatcherAction('stop',
    { attached: true, ownBackendRunning: false }), {
    stopOwnBackendFirst: false, detachFirst: true, afterSuccess: 'spawn-own',
    restoreOwnBackendOnFailure: false, reattachOnFailure: true,
  });
  // Restart while attached: re-probe/attach afterwards.
  assert.equal(w.planWatcherAction('restart',
    { attached: true, ownBackendRunning: false }).afterSuccess, 'attach');
  // Stop with nothing attached: no backend juggling.
  assert.equal(w.planWatcherAction('stop',
    { attached: false, ownBackendRunning: true }).afterSuccess, 'none');
});

test('log sanitizing and tail', () => {
  const dirty = [
    'starting watcher',
    'Authorization: Bearer abc.def.ghi',
    'license_key=KRBL-1234-SECRET',
    'token: eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart',
    'ready on 3001',
  ].join('\n');
  const clean = w.sanitizeLogText(dirty);
  assert.equal(clean.includes('KRBL-1234'), false);
  assert.equal(clean.includes('abc.def.ghi'), false);
  assert.equal(clean.includes('eyJhbGci'), false);
  assert.match(clean, /ready on 3001/);
  const tail = w.tailLines(
    Array.from({ length: 500 }, (_, i) => `line ${i}`).join('\n'),
    { maxLines: 3 });
  assert.equal(tail, 'line 497\nline 498\nline 499');
});

test('status shape is stable for the UI', () => {
  const s = w.buildWatcherStatus({
    supported: true, platform: 'win32',
    sc: { installed: true, state: 'RUNNING', running: true },
    attached: true, exePresent: true,
    probe: { reachable: true, watcherService: true, fingerprintMatch: true, reason: 'ok' },
  });
  assert.equal(s.serviceName, 'CityPharmacyWatcher');
  assert.equal(s.running, true);
  assert.equal(s.attached, true);
  assert.equal(s.port, 3001);
  assert.equal(s.error, null);
});

test('elevation quotes spaced script path, hidden + non-interactive (3.1.53 idle prompt)', () => {
  const cmd = w.buildElevationCommand(
    'C:\\Users\\Malik Asim\\AppData\\Roaming\\City Pharmacy Karobar\\watcher-admin-start.ps1');
  const decoded = Buffer.from(cmd.args[cmd.args.length - 1], 'base64')
    .toString('utf16le');
  // ArgumentList element carries embedded double quotes so
  // Start-Process joining cannot split the path at its spaces.
  assert.match(decoded,
    /'-File', '"C:\\Users\\Malik Asim\\AppData\\Roaming\\City Pharmacy Karobar\\watcher-admin-start\.ps1"'/);
  assert.match(decoded, /-NonInteractive/);
  assert.match(decoded, /-WindowStyle Hidden/);
  assert.ok(cmd.args.includes('-NonInteractive'));
  assert.ok(cmd.args.includes('Hidden'));
});

test('start failure throws plain reason with watcher log tail', () => {
  const s = scriptFor('start');
  assert.match(s, /Get-WatcherLogTail/);
  assert.match(s, /CityPharmacyWatcher\.err\.log/);
  assert.match(s, /watcher service did not start \(state:/);
  assert.match(s, /watcher service started then stopped/);
  // Native output captured into admin log, not lost to hidden console.
  assert.match(s, /\$output = & \$file @arguments 2>&1/);
});
