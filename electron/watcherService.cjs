'use strict';

// City Pharmacy watcher Windows service (Malik 2026-12-19, 24/7 plan):
// pure decisions/builders for Electron main — unit-tested without
// Electron or Windows. The shop PC backend runs as the
// CityPharmacyWatcher Windows service (WinSW wrapper exe bundled at
// resources/watcher/CityPharmacyWatcher.exe by the installer) so
// ordering/OTP survive logoff, reboot and the UI being closed. The
// service launches this same app exe headless with
// --city-watcher-service; it reads
// %ProgramData%\CityPharmacy\watcher-config.json
// { sqlitePath, storageDir, port } — paths only, never secrets
// (license keys, tokens and passwords stay in the DB / user profile
// and must never be written to the config, the WinSW XML, the
// elevated script or the logs; builders below whitelist fields and
// sanitizeLogText scrubs anything that looks like a credential).
//
// Normal UI launch probes http://127.0.0.1:3001/api/system/version
// and attaches to the service backend (no spawn, no migrate) only
// when the payload says watcher_service === true AND db_fingerprint
// matches sha256(sqlitePath) for THIS install's DB — attaching to a
// backend serving a different database would silently show another
// shop's data, so any mismatch falls back to spawning our own
// backend exactly as before. Backend contract: when env
// KAROBAR_WATCHER_SERVICE=1 the version payload must carry
// watcher_service:true and db_fingerprint = sha256 hex of the
// SQLITE_PATH string (verbatim, utf8).

const crypto = require('crypto');
const path = require('path');

const SERVICE_NAME = 'CityPharmacyWatcher';
const SERVICE_DISPLAY_NAME = 'City Pharmacy Watcher';
const SERVICE_DESCRIPTION =
  'Keeps the City Pharmacy online-ordering backend (orders, OTP, '
  + 'WhatsApp alerts) running 24/7, even when Karobar App is closed.';
const WATCHER_ARG = '--city-watcher-service';
const DEFAULT_WATCHER_PORT = 3001;
const WATCHER_ACTIONS = ['install', 'start', 'stop', 'restart'];

function isWatcherServiceMode(argv) {
  return Array.isArray(argv) && argv.includes(WATCHER_ARG);
}

// First 16 hex chars of sha256(path.resolve(sqlitePath)) — exactly
// the backend's watcherIdentity() definition. Resolving first means
// equivalent spellings of the same DB file still attach, while a
// different shop's DB never does.
function dbFingerprint(sqlitePath) {
  return crypto.createHash('sha256')
    .update(path.resolve(String(sqlitePath || '')))
    .digest('hex').slice(0, 16);
}

// Whitelisted config: only the three path/port fields can ever be
// written, whatever the caller passes in.
function buildWatcherConfig({ sqlitePath, storageDir, port } = {}) {
  const cfg = {
    sqlitePath: String(sqlitePath || ''),
    storageDir: String(storageDir || ''),
    port: Number(port) || DEFAULT_WATCHER_PORT,
  };
  const parsed = parseWatcherConfig(cfg);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.config;
}

function parseWatcherConfig(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch (_) {
      return { ok: false, error: 'watcher-config.json is not valid JSON.' };
    }
  }
  if (!obj || typeof obj !== 'object') {
    return { ok: false, error: 'watcher-config.json is missing or empty.' };
  }
  const sqlitePath = typeof obj.sqlitePath === 'string' ? obj.sqlitePath.trim() : '';
  const storageDir = typeof obj.storageDir === 'string' ? obj.storageDir.trim() : '';
  if (!sqlitePath) {
    return { ok: false, error: 'watcher-config.json has no sqlitePath.' };
  }
  if (!storageDir) {
    return { ok: false, error: 'watcher-config.json has no storageDir.' };
  }
  let port = obj.port === undefined || obj.port === null
    ? DEFAULT_WATCHER_PORT : Number(obj.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: `watcher-config.json port is invalid: ${obj.port}` };
  }
  // Rebuild from the whitelist so stray secret fields in a hand-edited
  // file are dropped, never propagated.
  return { ok: true, config: { sqlitePath, storageDir, port } };
}

function joinFor(platform, ...parts) {
  return (platform === 'win32' ? path.win32 : path).join(...parts);
}

// %ProgramData%\CityPharmacy\ — readable by the UI user, writable
// only elevated / by the service (LocalSystem). Config + logs live
// here so the service never depends on a user profile.
function programDataPaths(env = {}, platform = process.platform) {
  const base = env.ProgramData || env.PROGRAMDATA
    || (platform === 'win32' ? 'C:\\ProgramData' : '');
  const root = joinFor(platform, base, 'CityPharmacy');
  const logDir = joinFor(platform, root, 'logs');
  return {
    root,
    configPath: joinFor(platform, root, 'watcher-config.json'),
    logDir,
    logPath: joinFor(platform, logDir, 'watcher.log'),
    adminLogPath: joinFor(platform, logDir, 'watcher-admin.log'),
    electronUserDataDir: joinFor(platform, root, 'electron'),
  };
}

// WinSW wrapper beside the app: resources/watcher/ in the packaged
// install (process.resourcesPath). The XML must sit beside the exe
// with the same basename — WinSW reads CityPharmacyWatcher.xml.
// In dev there is no bundled wrapper; point at <appRoot>/resources/
// watcher so a manually dropped WinSW exe can be exercised.
function watcherResourcePaths({
  resourcesPath, appRoot, isPackaged, platform = process.platform,
} = {}) {
  const dir = isPackaged && resourcesPath
    ? joinFor(platform, resourcesPath, 'watcher')
    : joinFor(platform, appRoot || '.', 'resources', 'watcher');
  return {
    dir,
    exePath: joinFor(platform, dir, `${SERVICE_NAME}.exe`),
    xmlPath: joinFor(platform, dir, `${SERVICE_NAME}.xml`),
  };
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function quoteArg(arg) {
  const s = String(arg);
  return /[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

// WinSW service definition. The wrapped process is this app's own
// exe in headless watcher mode — no separate backend binary, no
// secrets in the XML. Restart-on-failure is belt-and-braces here
// (<onfailure>) AND via `sc.exe failure` in the elevated script
// (spec); delayed-auto start is set by sc.exe after install.
function buildWinSwXml({
  executable, workingDirectory, logDir,
  arguments: args = [WATCHER_ARG],
} = {}) {
  if (!executable) throw new Error('buildWinSwXml requires executable.');
  const argLine = (Array.isArray(args) ? args : [args]).map(quoteArg).join(' ');
  return [
    '<service>',
    `  <id>${SERVICE_NAME}</id>`,
    `  <name>${escapeXml(SERVICE_DISPLAY_NAME)}</name>`,
    `  <description>${escapeXml(SERVICE_DESCRIPTION)}</description>`,
    `  <executable>${escapeXml(executable)}</executable>`,
    `  <arguments>${escapeXml(argLine)}</arguments>`,
    ...(workingDirectory
      ? [`  <workingdirectory>${escapeXml(workingDirectory)}</workingdirectory>`]
      : []),
    `  <logpath>${escapeXml(logDir || '')}</logpath>`,
    '  <log mode="roll-by-size">',
    '    <sizeThreshold>10240</sizeThreshold>',
    '    <keepFiles>8</keepFiles>',
    '  </log>',
    '  <onfailure action="restart" delay="10 sec"/>',
    '  <onfailure action="restart" delay="30 sec"/>',
    '  <onfailure action="restart" delay="60 sec"/>',
    '  <resetfailure>1 day</resetfailure>',
    '  <stoptimeout>15 sec</stoptimeout>',
    '  <startmode>Automatic</startmode>',
    '  <delayedAutoStart>true</delayedAutoStart>',
    '  <serviceaccount><user>LocalSystem</user></serviceaccount>',
    '</service>',
    '',
  ].join('\r\n');
}

// PowerShell single-quoted literal: '' escapes a quote, everything
// else (including $ and backticks) is literal — safe for paths.
function psQuote(value) {
  return `'${String(value ?? '').replace(/'/g, "''")}'`;
}

// The ONE elevated script per action (one UAC prompt). Written to
// the user profile by main, executed via Start-Process -Verb RunAs.
// It writes a result JSON + admin log the unelevated UI can read
// back, because an elevated child's stdout cannot be captured.
// Contains paths and the whitelisted config/XML only — no secrets.
function buildElevatedScript({
  action, exePath, xmlPath, xmlContent, configPath, configContent,
  logDir, resultPath, adminLogPath,
} = {}) {
  if (!WATCHER_ACTIONS.includes(action)) {
    throw new Error(`Unknown watcher action: ${action}`);
  }
  const lines = [
    '$ErrorActionPreference = \'Stop\'',
    `$serviceName = ${psQuote(SERVICE_NAME)}`,
    `$exePath = ${psQuote(exePath)}`,
    `$xmlPath = ${psQuote(xmlPath)}`,
    `$configPath = ${psQuote(configPath)}`,
    `$logDir = ${psQuote(logDir)}`,
    `$resultPath = ${psQuote(resultPath)}`,
    `$adminLogPath = ${psQuote(adminLogPath)}`,
    'function Write-AdminLog($message) {',
    '  $line = "{0} {1}" -f (Get-Date -Format o), $message',
    '  try { Add-Content -LiteralPath $adminLogPath -Value $line -Encoding UTF8 } catch {}',
    '  Write-Host $line',
    '}',
    'function Write-Result($ok, $errorMessage) {',
    '  $result = @{ ok = [bool]$ok; action = '
      + `${psQuote(action)}; error = $errorMessage; `
      + 'at = (Get-Date -Format o) } | ConvertTo-Json -Compress',
    '  try {',
    '    $dir = Split-Path -Parent $resultPath',
    '    if ($dir -and -not (Test-Path -LiteralPath $dir)) {',
    '      New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
    '    [IO.File]::WriteAllText($resultPath, $result,',
    '      (New-Object Text.UTF8Encoding($false)))',
    '  } catch {}',
    '}',
    'function Invoke-Native($file, $arguments, $allowFail) {',
    '  Write-AdminLog ("run: {0} {1}" -f $file, ($arguments -join \' \'))',
    '  $output = & $file @arguments 2>&1',
    '  $code = $LASTEXITCODE',
    '  foreach ($line in @($output)) {',
    '    if ("$line".Trim()) { Write-AdminLog ("  {0}" -f $line) } }',
    '  if ($code -ne 0 -and -not $allowFail) {',
    '    throw ("{0} {1} failed with exit code {2}" -f $file,'
      + ' ($arguments -join \' \'), $code)',
    '  }',
    '  return $code',
    '}',
    'function Get-ServiceState {',
    '  $out = & sc.exe query $serviceName 2>$null',
    '  if ($LASTEXITCODE -ne 0) { return $null }',
    '  foreach ($line in $out) {',
    '    if ($line -match \'STATE\\s*:\\s*\\d+\\s+(\\w+)\') { return $Matches[1] }',
    '  }',
    '  return \'UNKNOWN\'',
    '}',
    'function Wait-ServiceState($wanted, $timeoutSec) {',
    '  $deadline = (Get-Date).AddSeconds($timeoutSec)',
    '  while ((Get-Date) -lt $deadline) {',
    '    $state = Get-ServiceState',
    '    if ($state -eq $wanted) { return $true }',
    '    if ($null -eq $state -and $wanted -eq \'STOPPED\') { return $true }',
    '    Start-Sleep -Seconds 1',
    '  }',
    '  return ((Get-ServiceState) -eq $wanted)',
    '}',
    'function Write-WatcherFiles {',
    '  foreach ($dir in @((Split-Path -Parent $configPath), $logDir,',
    '      (Split-Path -Parent $xmlPath))) {',
    '    if ($dir -and -not (Test-Path -LiteralPath $dir)) {',
    '      New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
    '  }',
    `  [IO.File]::WriteAllText($configPath, ${psQuote(configContent || '')},`,
    '    (New-Object Text.UTF8Encoding($false)))',
    `  [IO.File]::WriteAllText($xmlPath, ${psQuote(xmlContent || '')},`,
    '    (New-Object Text.UTF8Encoding($false)))',
    '  Write-AdminLog "wrote watcher config and WinSW xml"',
    '}',
    'function Stop-WatcherService {',
    '  if ((Get-ServiceState) -eq \'STOPPED\') { return }',
    '  if (Test-Path -LiteralPath $exePath) {',
    '    Invoke-Native $exePath @(\'stop\') $true | Out-Null',
    '  }',
    '  if (-not (Wait-ServiceState \'STOPPED\' 45)) {',
    '    Invoke-Native \'sc.exe\' @(\'stop\', $serviceName) $true | Out-Null',
    '    if (-not (Wait-ServiceState \'STOPPED\' 30)) {',
    '      throw "service did not stop in time" }',
    '  }',
    '}',
    'function Get-WatcherLogTail {',
    '  $parts = @()',
    '  foreach ($name in @(\'CityPharmacyWatcher.err.log\',',
    '      \'CityPharmacyWatcher.out.log\', \'watcher.log\')) {',
    '    $path = Join-Path $logDir $name',
    '    try {',
    '      if (Test-Path -LiteralPath $path) {',
    '        $tail = Get-Content -LiteralPath $path -Tail 8 -ErrorAction Stop',
    '        if ($tail) { $parts += ("{0}: {1}" -f $name, ($tail -join \' | \')) }',
    '      }',
    '    } catch {}',
    '  }',
    '  if ($parts.Count -eq 0) { return \'no watcher log yet\' }',
    '  $text = $parts -join \' ;; \'',
    '  if ($text.Length -gt 1200) { $text = $text.Substring($text.Length - 1200) }',
    '  return $text',
    '}',
    'function Start-WatcherService {',
    '  if ((Get-ServiceState) -eq \'RUNNING\') {',
    '    Write-AdminLog "service already running"; return }',
    '  if (Test-Path -LiteralPath $exePath) {',
    '    Invoke-Native $exePath @(\'start\') $true | Out-Null',
    '  } else {',
    '    Invoke-Native \'sc.exe\' @(\'start\', $serviceName) $true | Out-Null',
    '  }',
    '  if (-not (Wait-ServiceState \'RUNNING\' 60)) {',
    '    throw ("watcher service did not start (state: {0}). {1}" -f',
    '      (Get-ServiceState), (Get-WatcherLogTail)) }',
    '  Start-Sleep -Seconds 5',
    '  if ((Get-ServiceState) -ne \'RUNNING\') {',
    '    throw ("watcher service started then stopped (state: {0}). {1}" -f',
    '      (Get-ServiceState), (Get-WatcherLogTail)) }',
    '}',
    'try {',
    '  $adminLogDir = Split-Path -Parent $adminLogPath',
    '  if ($adminLogDir -and -not (Test-Path -LiteralPath $adminLogDir)) {',
    '    New-Item -ItemType Directory -Force -Path $adminLogDir | Out-Null }',
    `  Write-AdminLog ${psQuote(`watcher action: ${action}`)}`,
  ];

  if (action === 'install') {
    lines.push(
      '  if (-not (Test-Path -LiteralPath $exePath)) {',
      '    throw (("WinSW wrapper not found at {0} - the installer must"'
        + ' + " bundle resources\\watcher\\CityPharmacyWatcher.exe") -f $exePath) }',
      '  Write-WatcherFiles',
      '  if ($null -ne (Get-ServiceState)) {',
      '    Write-AdminLog "existing service found - reinstalling"',
      '    Stop-WatcherService',
      '    Invoke-Native $exePath @(\'uninstall\') $true | Out-Null',
      '    $deadline = (Get-Date).AddSeconds(30)',
      '    while ($null -ne (Get-ServiceState) -and (Get-Date) -lt $deadline) {',
      '      Start-Sleep -Seconds 1 }',
      '    if ($null -ne (Get-ServiceState)) {',
      '      throw "old service registration did not clear for reinstall" }',
      '  }',
      '  Invoke-Native $exePath @(\'install\') $false | Out-Null',
      // sc.exe syntax: a space is REQUIRED after each '='.
      '  Invoke-Native \'sc.exe\' @(\'config\', $serviceName,'
        + ' \'start=\', \'delayed-auto\') $false | Out-Null',
      '  Invoke-Native \'sc.exe\' @(\'failure\', $serviceName,'
        + ' \'reset=\', \'86400\', \'actions=\','
        + ' \'restart/10000/restart/30000/restart/60000\') $false | Out-Null',
      `  Invoke-Native 'sc.exe' @('description', $serviceName, `
        + `${psQuote(SERVICE_DESCRIPTION)}) $true | Out-Null`,
      '  Start-WatcherService',
    );
  } else if (action === 'start') {
    lines.push(
      '  if ($null -eq (Get-ServiceState)) {',
      '    throw "CityPharmacyWatcher is not installed yet - install it first" }',
      '  Write-WatcherFiles',
      '  Start-WatcherService',
    );
  } else if (action === 'stop') {
    lines.push(
      '  if ($null -eq (Get-ServiceState)) {',
      '    throw "CityPharmacyWatcher is not installed" }',
      '  Stop-WatcherService',
    );
  } else if (action === 'restart') {
    lines.push(
      '  if ($null -eq (Get-ServiceState)) {',
      '    throw "CityPharmacyWatcher is not installed yet - install it first" }',
      '  Write-WatcherFiles',
      '  Stop-WatcherService',
      '  Start-WatcherService',
    );
  }

  lines.push(
    `  Write-AdminLog ${psQuote(`watcher action ${action}: ok`)}`,
    '  Write-Result $true $null',
    '  exit 0',
    '} catch {',
    '  $message = $_.Exception.Message',
    '  Write-AdminLog ("watcher action failed: {0}" -f $message)',
    '  Write-Result $false $message',
    '  exit 1',
    '}',
    '',
  );
  return lines.join('\r\n');
}

// Outer (unelevated) launcher: one UAC prompt via Start-Process
// -Verb RunAs, waits, and propagates the elevated exit code.
// EncodedCommand avoids a second script file and quoting traps.
function buildElevationCommand(scriptPath) {
  // Start-Process -ArgumentList joins elements with spaces and does
  // NOT quote them (Windows PowerShell 5.1): the script lives under
  // %APPDATA%\City Pharmacy Karobar\, so an unquoted -File path was
  // split at the first space, the elevated PowerShell never ran the
  // script and sat at an idle interactive prompt while the UI waited
  // (Malik, 3.1.53). Embed double quotes around the path element,
  // and run hidden + non-interactive so no console can ever appear
  // or wait for input.
  const quotedScript = `"${String(scriptPath).replace(/"/g, '')}"`;
  const inner = [
    '$p = Start-Process -FilePath \'powershell.exe\'',
    '  -ArgumentList @(\'-NoProfile\', \'-NonInteractive\',',
    '    \'-WindowStyle\', \'Hidden\', \'-ExecutionPolicy\', \'Bypass\',',
    `    '-File', ${psQuote(quotedScript)})`,
    '  -Verb RunAs -Wait -PassThru -WindowStyle Hidden',
    'exit $p.ExitCode',
  ].join('\r\n');
  return {
    file: 'powershell.exe',
    args: [
      '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', Buffer.from(inner, 'utf16le').toString('base64'),
    ],
    script: inner,
  };
}

// Parse `sc.exe query CityPharmacyWatcher` output.
function parseScQuery(output, exitCode = 0) {
  const text = String(output || '');
  if (exitCode !== 0 || /1060|does not exist/i.test(text)) {
    return { installed: false, state: null, stateCode: null, running: false };
  }
  const m = text.match(/STATE\s*:\s*(\d+)\s+([A-Z_]+)/i);
  if (!m) {
    return { installed: true, state: 'UNKNOWN', stateCode: null, running: false };
  }
  const state = m[2].toUpperCase();
  return {
    installed: true,
    state,
    stateCode: Number(m[1]),
    running: state === 'RUNNING',
  };
}

// Attach decision for the /api/system/version probe payload.
function evaluateProbe(payload, sqlitePath) {
  const expected = dbFingerprint(sqlitePath);
  if (!payload || typeof payload !== 'object') {
    return { attach: false, reason: 'unreachable', expectedFingerprint: expected };
  }
  const isWatcher = payload.watcher_service === true
    || payload.watcher_service === 'true';
  if (!isWatcher) {
    return { attach: false, reason: 'not-watcher-service', expectedFingerprint: expected };
  }
  const actual = String(payload.db_fingerprint || '').toLowerCase();
  if (!actual || actual !== expected) {
    return {
      attach: false, reason: 'fingerprint-mismatch',
      expectedFingerprint: expected, actualFingerprint: actual || null,
    };
  }
  return { attach: true, reason: 'ok', expectedFingerprint: expected };
}

// How an IPC action interacts with the backend the UI is currently
// using. Installing/starting the service while our own spawned
// backend holds port 3001 would make the service fail to bind, so
// our backend stops first and is restored if the action fails
// (including a declined UAC prompt). Stopping the service we are
// attached to must hand the UI back to a spawned backend, never
// leave it pointing at a dead port.
function planWatcherAction(action, { attached = false, ownBackendRunning = false } = {}) {
  if (action === 'stop') {
    return {
      stopOwnBackendFirst: false,
      detachFirst: attached,
      afterSuccess: attached ? 'spawn-own' : 'none',
      restoreOwnBackendOnFailure: false,
      reattachOnFailure: attached,
    };
  }
  // install / start / restart all end with the service running.
  return {
    stopOwnBackendFirst: ownBackendRunning,
    detachFirst: attached,
    afterSuccess: 'attach',
    restoreOwnBackendOnFailure: ownBackendRunning,
    reattachOnFailure: attached,
  };
}

// Scrub anything credential-shaped before it reaches a log file or
// the UI. Paths and service state are fine; secrets never are.
function sanitizeLogText(text) {
  return String(text ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [redacted]')
    .replace(/\b(password|passwd|token|secret|api[_-]?key|license[_-]?key|authorization)\b(\s*[:=]\s*)\S+/gi,
      '$1$2[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g,
      '[redacted-jwt]');
}

function tailLines(text, { maxLines = 200, maxChars = 20000 } = {}) {
  const lines = sanitizeLogText(text).split(/\r?\n/);
  const tail = lines.slice(-Math.max(1, maxLines)).join('\n');
  return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

// Stable status shape for the UI (Settings -> Customer App).
function buildWatcherStatus(input = {}) {
  const sc = input.sc || { installed: false, state: null, running: false };
  const probe = input.probe || {};
  return {
    ok: input.ok !== false,
    supported: Boolean(input.supported),
    platform: input.platform || process.platform,
    serviceName: SERVICE_NAME,
    displayName: SERVICE_DISPLAY_NAME,
    installed: Boolean(sc.installed),
    state: sc.state || null,
    running: Boolean(sc.running),
    attached: Boolean(input.attached),
    pid: input.pid ?? null,
    started_at: input.started_at || null,
    version: input.version || null,
    ownBackendRunning: Boolean(input.ownBackendRunning),
    port: Number(input.port) || DEFAULT_WATCHER_PORT,
    exePath: input.exePath || null,
    exePresent: Boolean(input.exePresent),
    configPath: input.configPath || null,
    configPresent: Boolean(input.configPresent),
    logPath: input.logPath || null,
    probe: {
      reachable: Boolean(probe.reachable),
      watcherService: Boolean(probe.watcherService),
      fingerprintMatch: Boolean(probe.fingerprintMatch),
      reason: probe.reason || null,
      version: probe.version || null,
    },
    error: input.error || null,
  };
}

module.exports = {
  SERVICE_NAME,
  SERVICE_DISPLAY_NAME,
  SERVICE_DESCRIPTION,
  WATCHER_ARG,
  DEFAULT_WATCHER_PORT,
  WATCHER_ACTIONS,
  isWatcherServiceMode,
  dbFingerprint,
  buildWatcherConfig,
  parseWatcherConfig,
  programDataPaths,
  watcherResourcePaths,
  escapeXml,
  buildWinSwXml,
  psQuote,
  buildElevatedScript,
  buildElevationCommand,
  parseScQuery,
  evaluateProbe,
  planWatcherAction,
  sanitizeLogText,
  tailLines,
  buildWatcherStatus,
};
