// Local Baileys WhatsApp agent manager + Cloud API fallback (Phase 1).
//
// Owns the sidecar child process (scripts/whatsapp-agent.mjs), the per-boot
// API key that authenticates BOTH directions (server -> sidecar HTTP and
// sidecar -> /api/whatsapp/agent/events), the supervisor loop, and the
// outbound message record.
//
// RETRY RULE (recorded here and in the Phase 1 report — do not weaken it):
// a send is retried ONLY when it definitively failed BEFORE dispatch, i.e.
// the sidecar is confirmed down at retry time (dispatch was impossible).
// After an AMBIGUOUS failure (the sidecar was up but the send request
// errored — the message may already have gone out) we NEVER retry, because
// a retry could double-send to the customer. Ambiguous failures are recorded
// with their reason and surfaced, not retried.
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { pool } = require('../db');
const { invalidateSettingsCache } = require('./settingsCache');
const { ensureLastMessageColumns, refreshContactLastMessage } = require('./whatsappLastMessage');

// Denormalized last-message refresh after an outbound record (Perf
// Batch 4, audit M10). Best-effort like the record itself: a refresh
// failure never turns a sent message into a reported failure, and the
// boot-time heal repairs drift. No contact row (failed send to a new
// number) = UPDATE matches nothing, exactly as the old EXISTS-driven
// conversations list behaved.
async function refreshOutboundLastMessage(phone) {
  if (!phone) return;
  try {
    await ensureLastMessageColumns();
    await refreshContactLastMessage(pool, phone);
  } catch { /* unmigrated DB — conversations heal on next boot */ }
}

const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
// Electron passes WHATSAPP_AGENT_SCRIPT for the packaged app (the sidecar is
// unpacked from the asar — see electron-builder.yml `asarUnpack`). In dev
// the script lives at the repo-root scripts/ dir.
const AGENT_SCRIPT = process.env.WHATSAPP_AGENT_SCRIPT || path.join(ROOT_DIR, 'scripts', 'whatsapp-agent.mjs');
const AGENT_PORT = Number(process.env.WHATSAPP_AGENT_PORT || 3002);
const AGENT_HOST = process.env.WHATSAPP_AGENT_HOST || '127.0.0.1';
const AGENT_URL = `http://${AGENT_HOST}:${AGENT_PORT}`;
// Per-boot API key: the env override wins; otherwise a random 32-byte key is
// generated once per server boot (in-memory only, never logged, never stored
// in the DB). The same key authenticates the sidecar HTTP API and the
// /api/whatsapp/agent/events endpoint (constant-time compare there).
const AGENT_KEY = (process.env.WHATSAPP_AGENT_API_KEY || '').trim() || crypto.randomBytes(32).toString('hex');
const SERVER_PORT = Number(process.env.PORT || 3001);
const EVENTS_URL = `http://127.0.0.1:${SERVER_PORT}/api/whatsapp/agent/events`;
// In the packaged app the storage dir comes from Electron (KAROBAR_STORAGE_DIR);
// in dev it is the repo storage/ dir. Never the asar (read-only) and never the DB.
const STORAGE_DIR = process.env.KAROBAR_STORAGE_DIR
  ? path.join(process.env.KAROBAR_STORAGE_DIR, 'app', 'whatsapp-agent')
  : path.join(ROOT_DIR, 'storage', 'app', 'whatsapp-agent');

const LOG_FILE = path.join(STORAGE_DIR, 'whatsapp-agent.log');
// Sidecar log (F1): the sidecar's stdout/stderr are piped here, and the
// server appends its own spawn/exit/supervisor lines. On Windows the
// Electron main console has no file, so without this there is NO record of
// why the sidecar died — this file is the diagnostic source of truth.
// Path on a shop PC: <installDir>\storage\app\whatsapp-agent\whatsapp-agent.log
let agentChild = null;
let logFd = null;
let lastSpawnExit = null;
let startInFlight = null;
let ensureInFlight = false;

function getLogPath() {
  return LOG_FILE;
}

function rotateLogIfNeeded() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > 5 * 1024 * 1024) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    }
  } catch { /* no log yet, or rotation failed — append anyway */ }
}

function logLine(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { fs.appendFileSync(LOG_FILE, line); } catch { /* logging must never break the agent */ }
}

// Synchronously opened append fd: spawn's stdio needs an already-open fd
// (a createWriteStream has fd null until its async open completes).
function getLogFd() {
  if (logFd === null) {
    rotateLogIfNeeded();
    try {
      logFd = fs.openSync(LOG_FILE, 'a');
    } catch { logFd = null; }
  }
  return logFd;
}

// Supervisor backoff — mirrors scripts/whatsapp-agent-lib.mjs
// (computeBackoffDelay): base 2s, x2, cap 60s, jitter +/-20%, reset on open.
// The CJS server cannot import the ESM lib on Node 20; keep the constants
// in sync with the lib.
const SUPERVISOR_BASE_MS = 2000;
const SUPERVISOR_CAP_MS = 60000;
const SUPERVISOR_JITTER = 0.2;
function computeSupervisorDelay(attempt, random = Math.random) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  const raw = Math.min(SUPERVISOR_CAP_MS, SUPERVISOR_BASE_MS * 2 ** n);
  const spread = raw * SUPERVISOR_JITTER;
  return Math.round(raw + (random() * 2 - 1) * spread);
}

function getAgentApiKey() {
  return AGENT_KEY;
}

function getAgentStorageDir() {
  return STORAGE_DIR;
}

function getEventsUrl() {
  return EVENTS_URL;
}

function agentHeaders() {
  return { 'Content-Type': 'application/json', 'x-api-key': AGENT_KEY };
}

async function callAgent(endpoint, { method = 'GET', body = null, timeoutMs = 6000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(`${AGENT_URL}${endpoint}`, {
      method,
      headers: agentHeaders(),
      body: body !== null ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const json = await resp.json().catch(() => ({}));
    return { ok: resp.ok, status: resp.status, data: json };
  } catch (e) {
    return { ok: false, status: 0, error: e.message };
  } finally {
    clearTimeout(t);
  }
}

const REQUIRED_AGENT_API_VERSION = 2;
function agentOutdated(data) {
  return !(Number(data?.agent_api_version) >= REQUIRED_AGENT_API_VERSION
    && Array.isArray(data?.agent_features)
    && data.agent_features.includes('send_image')
    && data.agent_features.includes('send_interactive'));
}
async function getStatus() {
  const res = await callAgent('/status', { timeoutMs: 2500 });
  if (res.status === 0) {
    return { running: false, agent_running: false, status: 'stopped', connected: false, linked: hasLinkedSession(), agent_url: AGENT_URL, log_path: LOG_FILE };
  }
  if (res.status === 401) {
    // A sidecar IS listening, but it answers with a key from an EARLIER boot
    // (a zombie that survived a server restart). It is NOT our sidecar: the
    // server cannot talk to it, so report it as not-running + stale, so the
    // supervisor can recover it instead of believing it is alive.
    return { running: false, agent_running: false, status: 'stale', connected: false, linked: hasLinkedSession(), stale_sidecar: true, agent_url: AGENT_URL, log_path: LOG_FILE };
  }
  const data = res.data || {};
  // A sidecar may explicitly report itself not-running in its payload:
  // the test stub does this to simulate a down sidecar while its HTTP
  // server still answers (reportDown), and the send-retry rule depends on
  // that answer. Otherwise, answering /status with our key means running.
  // (The real sidecar never sends `running`, so it always takes the
  // default true here.)
  const sidecarRunning = data.running !== false;
  return {
    // The sidecar's own fields first; the server's derived flags after, so
    // the derivation below always wins over anything the sidecar sends.
    ...data,
    running: sidecarRunning,
    agent_running: sidecarRunning,
    agent_url: AGENT_URL,
    log_path: LOG_FILE,
    connected: sidecarRunning && data.status === 'connected',
    // Linked = a session exists, live or persisted. A running sidecar that
    // reports 'connected' is linked by definition; a sidecar that is only
    // qr_ready / connecting has no session yet. When the sidecar is down
    // its status cannot say anything, so the persisted Baileys creds on
    // disk answer instead (see hasLinkedSession). This is what lets the
    // dropdown "Live" pill distinguish "linked" from "agent running":
    // Live needs running AND connected; linked-but-down is "Agent
    // stopped", running-but-unlinked is "Not linked".
    linked: data.status === 'connected' || hasLinkedSession(),
    agent_api_version: Number(data.agent_api_version) || 1,
    agent_features: Array.isArray(data.agent_features) ? data.agent_features : [],
    agent_outdated: sidecarRunning && agentOutdated(data),
  };
}

// A linked session survives a sidecar restart as Baileys auth creds on
// disk (<storage>/auth/creds.json). `registered: true` is Baileys' own
// marker that the phone completed pairing — a creds file written before
// pairing (registered false/absent) is NOT a link. Never throws: an
// unreadable or unparsable file means "not linked", never a crash.
function hasLinkedSession() {
  try {
    const raw = fs.readFileSync(path.join(STORAGE_DIR, 'auth', 'creds.json'), 'utf8');
    return JSON.parse(raw)?.registered === true;
  } catch {
    return false;
  }
}

async function getMediaRetentionDays() {
  try {
    const [rows] = await pool.query('SELECT whatsapp_media_retention_days FROM settings WHERE id = 1 LIMIT 1');
    const v = Number(rows?.[0]?.whatsapp_media_retention_days);
    return Number.isFinite(v) && v >= 0 ? v : 90;
  } catch {
    return 90;
  }
}

// Probe the agent port WITHOUT the API key: a live sidecar answers 401 with
// its marker body; a free port refuses the connection; anything else is a
// different program holding the port.
async function probePortHolder() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2000);
    let resp;
    try {
      resp = await fetch(`${AGENT_URL}/status`, { signal: ctrl.signal });
    } finally { clearTimeout(t); }
    const text = await resp.text().catch(() => '');
    if (resp.status === 401 && text.includes('Invalid Local WhatsApp Agent API Key')) return 'sidecar';
    return 'other';
  } catch {
    return 'free';
  }
}

// Kill a stale (zombie) sidecar and free the port, ONCE. Only ever kills a
// pid recorded in OUR agent-runtime.json AND only when the port probe proves
// a sidecar is listening. Never kills an arbitrary process.
async function recoverStaleSidecar() {
  const holder = await probePortHolder();
  if (holder !== 'sidecar') return { recovered: false, reason: `port holder is ${holder}, not a sidecar` };
  let pid = null;
  try {
    pid = JSON.parse(fs.readFileSync(path.join(STORAGE_DIR, 'agent-runtime.json'), 'utf8'))?.pid;
  } catch { /* no runtime meta */ }
  if (!Number.isInteger(pid) || pid <= 0) return { recovered: false, reason: 'no sidecar pid recorded' };
  if (pid === process.pid) return { recovered: false, reason: 'refusing to kill the server itself' };
  try { process.kill(pid, 0); } catch { return { recovered: false, reason: `recorded pid ${pid} is not alive` }; }
  try { process.kill(pid, 'SIGTERM'); } catch (e) { return { recovered: false, reason: `could not stop pid ${pid}: ${e.message}` }; }
  logLine(`killed stale sidecar pid ${pid} (EADDRINUSE recovery)`);
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if ((await probePortHolder()) === 'free') return { recovered: true, pid };
    await new Promise((r) => setTimeout(r, 200));
  }
  return { recovered: false, reason: `pid ${pid} stopped but the port did not free within 3s` };
}

function describeStartFailure(exit) {
  if (exit && exit.code === 42) {
    return `WhatsApp agent port ${AGENT_PORT} is already in use by another sidecar that could not be stopped automatically. Restart Karobar (or Windows) and try again.`;
  }
  if (exit) {
    return `WhatsApp agent exited during startup (code ${exit.code}${exit.signal ? `, signal ${exit.signal}` : ''}). See ${LOG_FILE} for the last lines.`;
  }
  return `WhatsApp agent did not answer within 15 seconds of starting (slow start or stuck). See ${LOG_FILE} for the last lines.`;
}

async function waitForSidecar(child, timeoutMs) {
  const start = Date.now();
  for (;;) {
    const after = await getStatus();
    if (after.running) return after;
    if (agentChild !== child || lastSpawnExit) return { running: false, agent_running: false, status: 'exited', connected: false };
    if (Date.now() - start > timeoutMs) return { running: false, agent_running: false, status: 'timeout', connected: false };
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function doStartAgent() {
  const cur = await getStatus();
  if (cur.running && !cur.agent_outdated) return { ok: true, already_running: true, ...cur };
  if (cur.running && cur.agent_outdated) {
    // Old sidecar from before card images: /send-image and
    // /send-interactive 404 "Not found" while text works (Malik live
    // 2026-12-25). Restart it so the packaged new script takes over;
    // session creds on disk survive, no relink.
    logLine('outdated WhatsApp sidecar detected; restarting for card support');
    await callAgent('/shutdown', { method: 'POST', timeoutMs: 2500 }).catch(() => null);
    if (agentChild && !agentChild.killed) { try { agentChild.kill(); } catch {} }
    agentChild = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 5000 && (await probePortHolder()) !== 'free') {
      await new Promise((res) => setTimeout(res, 250));
    }
    if ((await probePortHolder()) !== 'free') {
      const rec = await recoverStaleSidecar();
      logLine(`outdated sidecar recovery: ${JSON.stringify(rec)}`);
      if (!rec.recovered) return { ok: true, already_running: true, agent_outdated: true, ...cur };
    }
  }
  if (!fs.existsSync(AGENT_SCRIPT)) {
    return { ok: false, message: `WhatsApp agent script not found: ${AGENT_SCRIPT}` };
  }
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
  const retentionDays = await getMediaRetentionDays();
  // Two attempts max: the second only happens when the first died during
  // startup and a stale sidecar was successfully recovered.
  for (let attempt = 0; attempt < 2; attempt++) {
    lastSpawnExit = null;
    const logFdOut = getLogFd();
    // Perf Batch 5 (M11): heap cap as a leak bound (~4x measured
    // idle RSS) — history-sync maps can no longer grow until the
    // shop PC pages; the supervisor restarts a capped-out sidecar
    // exactly as it restarts any crashed one.
    const child = spawn(process.execPath, ['--max-old-space-size=512', AGENT_SCRIPT], {
      // cwd must be a REAL directory: in the packaged app ROOT_DIR is inside
      // the asar (chdir into it fails), so use the storage dir instead. The
      // sidecar resolves all of its own paths from env vars, not from cwd.
      cwd: STORAGE_DIR,
      detached: true,
      // F1: sidecar stdout/stderr go to whatsapp-agent.log (was 'ignore' —
      // on Windows that meant the sidecar's death left no trace anywhere).
      stdio: ['ignore', logFdOut === null ? 'ignore' : logFdOut, logFdOut === null ? 'ignore' : logFdOut],
      env: {
        ...process.env,
        WHATSAPP_AGENT_PORT: String(AGENT_PORT),
        WHATSAPP_AGENT_HOST: AGENT_HOST,
        WHATSAPP_AGENT_STORAGE_DIR: STORAGE_DIR,
        WHATSAPP_AGENT_API_KEY: AGENT_KEY,
        WHATSAPP_EVENTS_URL: EVENTS_URL,
        WHATSAPP_MEDIA_RETENTION_DAYS: String(retentionDays),
      },
    });
    agentChild = child;
    child.unref();
    child.on('exit', (code, signal) => {
      // Only the CURRENT spawn may record its exit: a previous sidecar can
      // still be shutting down gracefully (exit 0) when a new one spawns,
      // and its late exit event must not be mistaken for the new child's.
      if (agentChild === child) {
        agentChild = null;
        lastSpawnExit = { code, signal };
      }
      logLine(`sidecar exited (pid ${child.pid}, code ${code}, signal ${signal || 'none'})`);
    });
    logLine(`spawning sidecar (attempt ${attempt + 1}, pid ${child.pid}, port ${AGENT_PORT})`);
    const after = await waitForSidecar(child, 15000);
    if (after.running) {
      logLine(`sidecar ready (pid ${child.pid}, status ${after.status})`);
      return { ok: true, ...after };
    }
    // A spawn that dies during startup with code 42 (current sidecar:
    // EADDRINUSE) or code 0 (a sidecar from BEFORE the exit-42 change:
    // EADDRINUSE used to exit 0 silently, with no log line) means the
    // port is probably held by a stale sidecar from an earlier boot.
    // Patch-updated installs keep the OLD sidecar file — the patch tar
    // never carries scripts/ — so on a real PC this is the shape the
    // failure takes. Try once to clear it and spawn again.
    // recoverStaleSidecar() itself proves a sidecar is listening before
    // it kills anything, so this is safe even when the exit had another
    // cause: with a free port it reports recovered:false and we fail LOUD
    // with the real exit code instead of looping forever.
    if (lastSpawnExit && (lastSpawnExit.code === 42 || lastSpawnExit.code === 0) && attempt === 0) {
      const rec = await recoverStaleSidecar();
      logLine(`EADDRINUSE recovery (exit ${lastSpawnExit.code}): ${JSON.stringify(rec)}`);
      if (rec.recovered) continue;
      // The port is still held (by a sidecar we could not stop, or by
      // something else): say so plainly instead of the bare exit code.
      // Reusing the code-42 wording keeps the one port-held message.
      const held = rec.reason !== 'port holder is free, not a sidecar';
      return {
        ok: false,
        message: held ? describeStartFailure({ code: 42 }) : describeStartFailure(lastSpawnExit),
        last_exit: lastSpawnExit,
        log_path: LOG_FILE,
      };
    }
    logLine(`sidecar start failed: ${describeStartFailure(lastSpawnExit)}`);
    return { ok: false, message: describeStartFailure(lastSpawnExit), last_exit: lastSpawnExit, log_path: LOG_FILE };
  }
  return { ok: false, message: 'WhatsApp agent did not start.', log_path: LOG_FILE };
}

// Single-flight: concurrent callers (UI Start + supervisor pass) share one
// spawn instead of racing and orphaning each other on the same port.
async function startAgent() {
  if (startInFlight) return startInFlight;
  startInFlight = doStartAgent();
  try {
    const result = await startInFlight;
    // AUTO-START RULE (2026-12-08): a successful start means WhatsApp is
    // set up, so persist whatsapp_enabled=1. The supervisor's boot pass
    // only spawns the sidecar when that flag is 1 — and until this change
    // NOTHING persisted it: pressing Start only flipped the in-memory form
    // and started the sidecar in-process, so a shop that linked WhatsApp
    // but never pressed a separate Save had a linked session and a dead
    // agent after every restart. Persisting here closes that gap at the
    // root: any start (Start button, pair-code flow, supervisor) that
    // succeeds is durable. Best-effort — a settings-write failure must
    // never fail the start itself. Fresh installs are unaffected: nothing
    // calls startAgent until the user sets WhatsApp up, and the flag
    // defaults to 0 in both schemas.
    if (result?.ok) await setWhatsappEnabled(true);
    return result;
  } finally { startInFlight = null; }
}

// Durable WhatsApp intent flag, written directly (not via the settings
// form): Start persists enabled=1 (see startAgent), Stop persists
// enabled=0 (see the /settings/whatsapp-agent/stop route) so the
// supervisor does not resurrect a deliberately stopped agent within 30s.
// Deliberately NOT "enabled OR linked": a linked session with enabled=0
// is exactly "the user stopped it" (or an old link that predates this
// rule — one Start press re-enables it, permanently). An OR-linked rule
// would defeat both the Enable toggle and Stop, and would auto-start the
// agent on machines whose owner turned WhatsApp off.
async function setWhatsappEnabled(value) {
  try {
    await pool.query('UPDATE settings SET whatsapp_enabled = ? WHERE id = 1', [value ? 1 : 0]);
    invalidateSettingsCache();
    return true;
  } catch {
    return false;
  }
}

async function stopAgent() {
  const res = await callAgent('/shutdown', { method: 'POST', timeoutMs: 2500 });
  if (agentChild && !agentChild.killed) {
    try { agentChild.kill(); } catch {}
  }
  agentChild = null;
  return { ok: true, stopped: true, ...(res.data || {}) };
}

async function restartAgent() {
  const cur = await getStatus();
  if (!cur.running) return startAgent();
  const res = await callAgent('/restart', { method: 'POST', timeoutMs: 5000 });
  return { ok: res.ok, ...(res.data || {}) };
}

// Pairing-code phone validation (2026-12-12). Mirrors
// normalizePairingPhone in scripts/whatsapp-agent-lib.mjs (CJS cannot import
// the ESM lib on Node 20 — keep the rules in sync). Pakistani mobile forms
// 03xx / +92 3xx / 0092 3xx / bare 3xx normalise to 923xx; landlines and
// malformed numbers are refused before they can burn a registration attempt.
function validatePairingPhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return { ok: false, message: 'Enter your WhatsApp mobile number first (e.g. 0300-1234567).' };
  if (digits.startsWith('0092')) digits = digits.slice(2);
  if (digits.startsWith('92')) {
    if (/^923\d{9}$/.test(digits)) return { ok: true, phone: digits };
    return { ok: false, message: 'That looks like a landline or an incomplete number. Enter the mobile number WhatsApp is registered on (e.g. 0300-1234567).' };
  }
  if (digits.startsWith('0')) {
    if (/^03\d{9}$/.test(digits)) return { ok: true, phone: `92${digits.slice(1)}` };
    return { ok: false, message: 'That looks like a landline. Enter the mobile number WhatsApp is registered on (e.g. 0300-1234567).' };
  }
  if (/^3\d{9}$/.test(digits)) return { ok: true, phone: `92${digits}` };
  if (/^[1-9]\d{7,14}$/.test(digits)) return { ok: true, phone: digits };
  return { ok: false, message: 'Enter a valid WhatsApp mobile number with country code (e.g. 0300-1234567 or +92 300 1234567).' };
}

// One pairing-code request per minute per server process, on top of the
// sidecar's own cooldown + registration circuit breaker. Each new code
// invalidates the previous one, and repeated registration attempts can
// trigger a WhatsApp rate limit.
let lastPairCodeRequestAt = 0;
const PAIR_CODE_MIN_INTERVAL_MS = 60 * 1000;

async function requestPairCode(phone) {
  const validated = validatePairingPhone(phone);
  if (!validated.ok) {
    throw Object.assign(new Error(validated.message), { status: 422, code: 'invalid_phone' });
  }
  const now = Date.now();
  const sinceLast = now - lastPairCodeRequestAt;
  if (lastPairCodeRequestAt && sinceLast < PAIR_CODE_MIN_INTERVAL_MS) {
    const retryAfterSeconds = Math.ceil((PAIR_CODE_MIN_INTERVAL_MS - sinceLast) / 1000);
    throw Object.assign(
      new Error(`A pairing code was just requested. Wait ${retryAfterSeconds} second(s) before requesting another — repeated attempts can trigger a WhatsApp rate limit.`),
      { status: 429, code: 'pairing_cooldown', retryAfterSeconds }
    );
  }
  lastPairCodeRequestAt = now;
  await startAgent();
  const res = await callAgent('/pair-code', { method: 'POST', body: { phone: validated.phone }, timeoutMs: 20000 });
  if (!res.ok) {
    throw Object.assign(
      new Error(res.data?.message || res.error || 'Failed to generate pairing code.'),
      { status: res.status || 422, code: res.data?.code || 'pairing_failed', retryAfterSeconds: res.data?.retry_after_seconds }
    );
  }
  return res.data;
}

async function logoutAgent() {
  const res = await callAgent('/logout', { method: 'POST', timeoutMs: 5000 });
  return { ok: res.ok, ...(res.data || {}) };
}

async function getLatestLidJidForPhone(phone) {
  // LID-addressed chats must be sent to their `<lid>@lid` JID, not to
  // `<lid-digits>@s.whatsapp.net` (a JID that does not exist — Baileys still
  // acks the send, producing a false ✓ sent that is never delivered).
  // The stored remote_jid of the latest message in the thread is the
  // authoritative target.
  const [rows] = await pool.query(
    `SELECT remote_jid FROM whatsapp_messages
      WHERE phone = ? AND remote_jid LIKE '%@lid'
      ORDER BY id DESC LIMIT 1`,
    [phone]
  );
  const jid = rows?.[0]?.remote_jid;
  return typeof jid === "string" && /^\d+@lid$/.test(jid) ? jid : null;
}

function normalizePhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0092')) digits = digits.slice(2);
  if (digits.startsWith('92')) return digits;
  if (digits.startsWith('0')) return `92${digits.slice(1)}`;
  // Bare Pakistani mobile (3xxxxxxxxx) typed without the leading 0.
  if (/^3\d{9}$/.test(digits)) return `92${digits}`;
  return digits;
}

// A document send is a PDF send: the sidecar already sends
// mimetype application/pdf, so the filename must agree — a bare name
// ending in .pdf (any other extension is replaced, a missing one added).
// Path separators / control characters never survive into WhatsApp or
// the stored media_name.
function ensurePdfFilename(filename) {
  const bare = String(filename || 'document.pdf')
    .split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f"]/g, '')
    .trim() || 'document.pdf';
  if (/\.pdf$/i.test(bare)) return bare.slice(0, 255);
  return `${bare.replace(/\.[A-Za-z0-9]{1,10}$/, '')}.pdf`.slice(0, 255);
}

const MAX_OUTBOUND_MEDIA_BYTES = 16 * 1024 * 1024;

// Store a successfully sent PDF under the SAME media tree inbound media
// uses (<storage>/media/<yyyy-mm-dd>/<file>), so the thread renders it
// as a PDF card and the in-chat viewer opens it exactly like a received
// PDF (GET /api/whatsapp/media/:id). The sidecar's retention sweep
// (default 90 days) covers these files too — they do not grow forever.
// Best-effort: a storage failure must never turn a sent message into a
// reported failure; the row then simply has no media, as before.
function storeOutboundDocumentPdf({ filename, documentBase64, documentBuffer = null }) {
  try {
    // Prefer the caller's Buffer: decoding the base64 copy of a PDF we
    // already hold as bytes is pure waste on the share hot path.
    const buf = Buffer.isBuffer(documentBuffer)
      ? documentBuffer
      : Buffer.from(String(documentBase64 || ''), 'base64');
    if (!buf.length || buf.length > MAX_OUTBOUND_MEDIA_BYTES) return null;
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-') return null;
    const day = new Date().toISOString().slice(0, 10);
    const file = `outbound-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.pdf`;
    const dir = path.join(STORAGE_DIR, 'media', day);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), buf);
    return {
      mediaPath: `media/${day}/${file}`,
      mediaMime: 'application/pdf',
      mediaSize: buf.length,
      mediaName: ensurePdfFilename(filename),
    };
  } catch (err) {
    console.error('[whatsapp] failed to store outbound PDF:', err?.message || err);
    return null;
  }
}

// Best-effort outbound record. The whatsapp_messages table only exists after
// the Phase 1 migration; on an unmigrated DB this must never break sending.
// Sensitive sends (OTP codes): the real body goes to WhatsApp only —
// the DB record stores this placeholder, never the code.
const SENSITIVE_BODY_PLACEHOLDER = '[OTP code hidden]';

async function recordOutboundMessage({ phone, remoteJid, body, messageType, providerMessageId, status, error, media = null, sensitive = false }) {
  const storedBody = sensitive ? SENSITIVE_BODY_PLACEHOLDER : body;
  try {
    // A successful send to a number with no conversation yet (manually
    // entered in the picker / Share modal) must create the contact, or
    // GET /conversations (contacts-driven) never shows the thread and
    // the sent document is invisible on our side. Existing names/photos
    // are never overwritten. Best-effort, sent-only: failed sends must
    // not create phantom chats.
    if (status === 'sent' && phone) {
      try {
        await pool.query(
          'INSERT INTO whatsapp_contacts (shop_id, phone, display_name) VALUES (1, ?, NULL) ON DUPLICATE KEY UPDATE updated_at = CURRENT_TIMESTAMP',
          [phone],
        );
      } catch { /* unmigrated DB — the message row below still stands */ }
    }
    const [result] = await pool.query(
      'INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, media_name, message_timestamp, status, error) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        providerMessageId || null,
        remoteJid || `${phone}@s.whatsapp.net`,
        phone || '',
        'outbound',
        messageType || 'text',
        storedBody ? String(storedBody).slice(0, 65535) : null,
        media?.mediaPath || null,
        media?.mediaMime || null,
        media?.mediaSize ?? null,
        media?.mediaName || null,
        Math.floor(Date.now() / 1000),
        status,
        error ? String(error).slice(0, 500) : null,
      ],
    );
    await refreshOutboundLastMessage(phone);
    return result?.insertId || null;
  } catch (err) {
    // Duplicate provider_message_id (a retried send that did dispatch) is
    // not an error — the first row stands.
    if (err?.errno === 1062) return null;
    // Unmigrated DB without the media columns: retry with the legacy
    // column set so the outbound row is never lost over media fields.
    try {
      const [result] = await pool.query(
        'INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, error) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          providerMessageId || null,
          remoteJid || `${phone}@s.whatsapp.net`,
          phone || '',
          'outbound',
          messageType || 'text',
          storedBody ? String(storedBody).slice(0, 65535) : null,
          Math.floor(Date.now() / 1000),
          status,
          error ? String(error).slice(0, 500) : null,
        ],
      );
      await refreshOutboundLastMessage(phone);
      return result?.insertId || null;
    } catch (err2) {
      if (err2?.errno === 1062) return null;
      console.error('[whatsapp] failed to record outbound message:', err2?.message || err2);
      return null;
    }
  }
}

// sensitive: true for OTP codes — the message is delivered as-is but
// every stored record body is '[OTP code hidden]' (local agent AND
// Cloud fallback paths). No wa.me link is ever returned for any send:
// it cannot carry the PDF and only invites a false "sent" UX.
async function sendWhatsAppMessage({ phone, message, filename = null, documentBase64 = null, documentBuffer = null, jid = null, sensitive = false }) {
  const normalized = normalizePhone(phone);
  if (!normalized) {
    throw Object.assign(new Error('Valid phone number is required.'), { status: 422 });
  }
  // Target JID: the chat's stored remote_jid when it is a real JID (passed
  // in, or the latest @lid remote_jid for this phone). A LID-addressed chat
  // MUST be sent to its @lid JID — sending the LID digits as
  // `<digits>@s.whatsapp.net` addresses a JID that does not exist, and
  // Baileys still resolves sendMessage with an ID (it only waits for the
  // socket write), producing a false ✓ sent that is never delivered.
  let sendJid = typeof jid === 'string' && /^\d+@(lid|s\.whatsapp\.net)$/.test(jid) ? jid : null;
  // LID lookup (DB) and sidecar status (HTTP) are independent — run
  // them together instead of serially on every send.
  const [lidJid, status] = await Promise.all([
    sendJid ? Promise.resolve(null) : getLatestLidJidForPhone(normalized).catch(() => null),
    getStatus(),
  ]);
  if (!sendJid) sendJid = lidJid;
  if (!documentBase64 && Buffer.isBuffer(documentBuffer) && documentBuffer.length) {
    documentBase64 = documentBuffer.toString('base64');
  }
  const isDocument = Boolean(documentBase64 && filename);
  const pdfFilename = isDocument ? ensurePdfFilename(filename) : null;
  const messageType = isDocument ? 'document' : 'text';
  if (status.running && (status.connected || status.status === 'connected')) {
    const endpoint = isDocument ? '/send-document' : '/send-text';
    const payload = isDocument
      ? { phone: normalized, filename: pdfFilename, document_base64: documentBase64, caption: message }
      : { phone: normalized, message };
    if (sendJid) payload.jid = sendJid;
    const timeoutMs = documentBase64 ? 15000 : 12000;
    let res = await callAgent(endpoint, { method: 'POST', body: payload, timeoutMs });
    // RETRY RULE (see header): retry exactly once, and ONLY when the sidecar
    // is confirmed down at retry time — dispatch was then impossible, so no
    // double-send is possible. A live sidecar that errored is ambiguous
    // (the message may already have gone out): never retry that.
    if (!res.ok && res.status === 0) {
      const recheck = await getStatus();
      if (!recheck.running) {
        res = await callAgent(endpoint, { method: 'POST', body: payload, timeoutMs });
      }
    }
    if (res.ok) {
      const providerMessageId = res.data?.message_id || null;
      const recordedId = await recordOutboundMessage({
        phone: normalized,
        // The ACTUAL target the sidecar sent to (its `recipient`), so the
        // row's remote_jid stays the @lid JID for LID chats — never the
        // constructed `<phone>@s.whatsapp.net` default.
        remoteJid: res.data?.recipient || sendJid || null,
        body: message,
        sensitive,
        messageType,
        providerMessageId,
        status: 'sent',
        error: null,
        // Keep our own copy of the sent PDF so the thread shows a PDF
        // card that opens in-chat, like a received PDF (Malik
        // 2026-12-11: "that document should open our side too").
        media: isDocument
          ? storeOutboundDocumentPdf({ filename: pdfFilename, documentBase64, documentBuffer })
          : null,
      });
      return { ok: true, status: 'sent', channel: 'local_agent', normalized_phone: normalized, provider_message_id: providerMessageId, recorded_message_id: recordedId };
    }
    // Sidecar answered with an error (or stayed unreachable after the one
    // allowed retry): ambiguous-or-failed, record it and surface the reason.
    const reason = res.data?.message || res.error || `Local WhatsApp agent error (${res.status || 'unreachable'})`;
    const recordedId = await recordOutboundMessage({
      phone: normalized,
      remoteJid: sendJid || null,
      body: message,
      sensitive,
      messageType,
      providerMessageId: null,
      status: 'failed',
      error: reason,
    });
    return { ok: false, status: 'failed', message: reason, normalized_phone: normalized, recorded_message_id: recordedId };
  }
  // Fallback: WhatsApp Cloud API if configured in settings.
  const [rows] = await pool.query('SELECT whatsapp_access_token, whatsapp_phone_number_id, whatsapp_api_version FROM settings WHERE id = 1 LIMIT 1');
  const s = rows[0] || {};
  const token = String(s.whatsapp_access_token || '').trim();
  const phoneId = String(s.whatsapp_phone_number_id || '').trim();
  if (token && phoneId) {
    // Phase 1 drift fix: the Graph API version was hardcoded v19.0 while the
    // settings default is v21.0. Use the setting (default v21.0).
    const apiVersion = String(s.whatsapp_api_version || 'v21.0').trim() || 'v21.0';
    const resp = await fetch(`https://graph.facebook.com/${encodeURIComponent(apiVersion)}/${encodeURIComponent(phoneId)}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: normalized,
        type: 'text',
        text: { body: String(message || '') },
      }),
    });
    const json = await resp.json().catch(() => ({}));
    if (resp.ok) {
      const providerMessageId = json?.messages?.[0]?.id || null;
      const recordedId = await recordOutboundMessage({
        phone: normalized,
        body: message,
        sensitive,
        messageType: 'text',
        providerMessageId,
        status: 'sent',
        error: null,
      });
      return { ok: true, status: 'sent', channel: 'cloud_api', normalized_phone: normalized, provider_message_id: providerMessageId, recorded_message_id: recordedId, response: json };
    }
    const reason = json?.error?.message || `WhatsApp Cloud API error (${resp.status})`;
    const recordedId = await recordOutboundMessage({
      phone: normalized,
      body: message,
      sensitive,
      messageType: 'text',
      providerMessageId: null,
      status: 'failed',
      error: reason,
    });
    return {
      ok: false,
      status: 'failed',
      message: reason,
      normalized_phone: normalized,
      recorded_message_id: recordedId,
    };
  }
  const reason = 'WhatsApp is not connected. Connect WhatsApp in Settings > WhatsApp, then try again.';
  const recordedId = await recordOutboundMessage({
    phone: normalized,
    body: message,
    sensitive,
    messageType,
    providerMessageId: null,
    status: 'failed',
    error: reason,
  });
  return {
    ok: false,
    status: 'not_connected',
    message: reason,
    normalized_phone: normalized,
    recorded_message_id: recordedId,
  };
}

// ---------------------------------------------------------------------------
// Supervisor: keep the sidecar alive while WhatsApp is enabled in settings.
// AUTO-START RULE (2026-12-08): on boot the first pass runs immediately
// (startSupervisor below) and spawns the sidecar iff whatsapp_enabled=1.
// That flag is the single durable record of "WhatsApp is set up": Start
// persists 1, Stop persists 0 (see setWhatsappEnabled). A fresh install
// has enabled=0 and no linked session, so nothing starts and first-run
// setup is untouched.
// ---------------------------------------------------------------------------
let supervisorTimer = null;
let supervisorFailures = 0;
let supervisorRunning = false;

async function isWhatsappEnabled() {
  try {
    const [rows] = await pool.query('SELECT whatsapp_enabled FROM settings WHERE id = 1 LIMIT 1');
    return Number(rows?.[0]?.whatsapp_enabled) === 1;
  } catch {
    // UNKNOWN, not false: a transient settings-read failure must never make
    // the supervisor kill a running sidecar (F5).
    return null;
  }
}

// One supervision pass: start the sidecar when enabled and dead, stop it
// when disabled. Exported so index.js (and tests) can drive it directly.
async function ensureAgent() {
  // Single-flight: the 30s interval can overlap a pass that is awaiting a
  // backoff delay (up to ~60s); overlapping passes double-spawn and clobber
  // agentChild. A busy pass is simply skipped.
  if (ensureInFlight) return { ensured: false, skipped: 'busy', enabled: null, running: null };
  ensureInFlight = true;
  try {
    const enabled = await isWhatsappEnabled();
    if (enabled === null) {
      // Transient settings-read failure: skip this pass. Never stop (or
      // start) the sidecar on a read we could not make.
      const status = await getStatus();
      return { ensured: false, enabled: null, running: status.running, skipped: 'settings-unreadable' };
    }
    const status = await getStatus();
    if (enabled && !status.running) {
      const delay = supervisorFailures === 0 ? 0 : computeSupervisorDelay(supervisorFailures - 1);
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      const started = await startAgent();
      if (started.ok) supervisorFailures = 0;
      else { supervisorFailures += 1; logLine(`supervisor start failed: ${started.message || 'unknown'}`); }
      return { ensured: true, enabled, running: started.ok === true };
    }
    if (!enabled && status.running && agentChild) {
      // Server-managed sidecar only: never kill a sidecar the server did not
      // spawn (e.g. a standalone `npm run whatsapp:agent`).
      await stopAgent();
      supervisorFailures = 0;
      logLine('supervisor stopped the sidecar (whatsapp disabled)');
      return { ensured: true, enabled, running: false };
    }
    if (enabled && status.running) supervisorFailures = 0;
    return { ensured: false, enabled, running: status.running };
  } finally {
    ensureInFlight = false;
  }
}

function startSupervisor({ intervalMs = 30000 } = {}) {
  if (supervisorRunning) return true;
  supervisorRunning = true;
  // Auto-start on boot: the first pass runs now, and spawns the sidecar
  // when whatsapp_enabled is 1 — shops that set WhatsApp up get a running
  // agent with nobody pressing anything. Shops that never use WhatsApp
  // (enabled=0, the fresh-install default) pay nothing.
  ensureAgent().catch((e) => console.error('[whatsapp] supervisor pass failed:', e.message));
  supervisorTimer = setInterval(() => {
    ensureAgent().catch((e) => console.error('[whatsapp] supervisor pass failed:', e.message));
  }, intervalMs);
  supervisorTimer.unref?.();
  return true;
}

function stopSupervisor() {
  if (supervisorTimer) {
    clearInterval(supervisorTimer);
    supervisorTimer = null;
  }
  supervisorRunning = false;
  return true;
}

async function shutdownAgent() {
  stopSupervisor();
  try { await stopAgent(); } catch { /* ignore */ }
}

// On-demand profile-photo refresh (2026-12-08): asks the sidecar — the
// only place with the Baileys socket — to force re-fetch one contact's
// picture. A hidden/missing photo is { ok:false, reason } (the sidecar
// answers 200 + ok:false for that), never an exception: the caller just
// keeps the initials avatar. A down/unconnected sidecar is also a soft
// { ok:false } — the frontend must never toast an error for a photo.
async function refreshProfilePhoto(phone) {
  const normalized = normalizePhone(phone);
  if (!normalized) return { ok: false, reason: 'invalid_phone' };
  const res = await callAgent('/refresh-profile-photo', {
    method: 'POST',
    body: { phone: normalized },
    timeoutMs: 8000,
  });
  if (res.ok && res.data?.ok) {
    return { ok: true, phone: normalized, profile_photo_path: res.data.profile_photo_path || null };
  }
  if (res.status === 422) return { ok: false, reason: 'sidecar_not_connected' };
  if (res.status === 0) return { ok: false, reason: 'sidecar_unreachable' };
  return { ok: false, reason: String(res.data?.reason || res.data?.message || res.error || `sidecar_http_${res.status}`) };
}

// On-demand older history (2026-12-11): relay one fetch-older request
// to the sidecar. Soft-fails like refreshProfilePhoto — the caller
// surfaces the message, nothing throws for a down sidecar.
async function fetchOlderMessages({ remoteJid, oldestMessageId, oldestTimestamp, oldestFromMe, count }) {
  const res = await callAgent('/fetch-older', {
    method: 'POST',
    body: {
      remote_jid: remoteJid,
      oldest_message_id: oldestMessageId,
      oldest_timestamp: oldestTimestamp,
      oldest_from_me: Boolean(oldestFromMe),
      count: count || 50,
    },
    timeoutMs: 15000,
  });
  if (res.ok && res.data?.ok) return { ok: true, requested: res.data.requested, message: res.data.message };
  if (res.status === 0) return { ok: false, status: 422, message: 'WhatsApp agent is not running. Start it in Settings first.' };
  return { ok: false, status: res.status || 422, message: String(res.data?.message || res.error || `sidecar_http_${res.status}`) };
}

// Read receipts (2026-12-12, unread badge fix): opening a thread clears
// the unread on the server; this asks the sidecar to tell the PHONE too
// (sock.readMessages + chatModify markRead), so the phone's stale unread
// count cannot resurrect the badge on the next chat-state/history sync.
// Best-effort by contract: never throws, a down/unlinked sidecar is just
// { ok:false, reason } and the server's read watermark still guards.
async function markChatRead({ phone, keys } = {}) {
  const list = Array.isArray(keys) ? keys.slice(0, 50) : [];
  if (!list.length) return { ok: false, reason: 'no_keys' };
  const res = await callAgent('/read-messages', {
    method: 'POST',
    body: { phone: String(phone || ''), keys: list },
    timeoutMs: 8000,
  });
  if (res.ok && res.data?.ok) {
    return { ok: true, marked: Number(res.data.marked || list.length) };
  }
  if (res.status === 0) return { ok: false, reason: 'sidecar_unreachable' };
  return { ok: false, reason: String(res.data?.reason || res.data?.message || res.error || `sidecar_http_${res.status}`) };
}

async function reviveDeadOutbox() {
  const res = await callAgent('/outbox/revive-dead', { method: 'POST', body: {}, timeoutMs: 8000 });
  if (res.ok && res.data?.ok) return { ok: true, revived: Number(res.data.revived || 0) };
  if (res.status === 0) return { ok: false, status: 422, message: 'WhatsApp agent is not running. Start it in Settings first.' };
  return { ok: false, status: res.status || 422, message: String(res.data?.message || res.error || `sidecar_http_${res.status}`) };
}

// Full-features action proxy (2026-12-18): the sidecar gains
// POST /action { action, jid?, phone?, ... } -> { ok, message_id?, data? }
// covering react/edit/star, chat state, groups, broadcast/status,
// profile/privacy, newsletters and communities. This is a thin proxy —
// the route layer owns the action allowlist, jid resolution and the
// local DB effects; here we only forward with the per-boot api key
// (callAgent/agentHeaders, same as every other sidecar call) and
// normalize the result. Never throws: a down sidecar is
// { ok:false, status:422 }, an agent refusal keeps its HTTP status.
async function agentAction(payload) {
  const res = await callAgent('/action', {
    method: 'POST',
    body: payload && typeof payload === 'object' ? payload : {},
    // Media sends / group operations can legitimately take a while.
    timeoutMs: 60000,
  });
  if (res.status === 0) {
    return { ok: false, status: 422, message: 'WhatsApp agent is not running. Start it in Settings first.', data: null };
  }
  const data = res.data && typeof res.data === 'object' ? res.data : {};
  if (res.ok && data.ok !== false) {
    return {
      ok: true,
      status: res.status,
      message_id: data.message_id || data.messageId || null,
      message: data.message || null,
      data: data.data !== undefined ? data.data : null,
      raw: data,
    };
  }
  return {
    ok: false,
    status: res.status || 422,
    message: String(data.message || data.reason || res.error || `sidecar_http_${res.status}`),
    message_id: data.message_id || null,
    data: data.data !== undefined ? data.data : null,
    raw: data,
  };
}


// Product-card images + interactive enhancement (AI reply
// assistant). The elegant full card goes as a normal image message
// (reliable on every client); native-flow buttons/list follow only
// as an enhancement because they can be silently dropped. Numbered
// text is always guaranteed by the caller.
function storageImage(relPath) {
  try {
    const rel = String(relPath || '').trim();
    if (!rel) return null;
    if (/^https:\/\//i.test(rel)) return { image_url: rel };
    const root = process.env.KAROBAR_STORAGE_DIR
      || path.join(ROOT_DIR, 'public', 'storage');
    const clean = rel.replace(/^\/+/, '').replace(/^storage\//, '');
    const resolved = path.resolve(root, clean);
    if (!resolved.startsWith(path.resolve(root) + path.sep)) return null;
    const st = fs.statSync(resolved);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    const ext = path.extname(resolved).toLowerCase();
    const mime = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.png': 'image/png', '.webp': 'image/webp' }[ext];
    if (!mime) return null;
    return {
      image_base64: fs.readFileSync(resolved).toString('base64'),
      image_mime: mime,
    };
  } catch { return null; }
}

function cardHeaderImage(cards) {
  const list = cards?.cards || [];
  if (list.length !== 1) return null;
  // The elegant full card already went as a normal image message;
  // repeating it as the interactive header would duplicate it.
  if (list[0].card_image_path) return null;
  return storageImage(list[0].image_path);
}

// Reliable product-card delivery: a NORMAL WhatsApp image message
// (green header + white details card) with caption. Unlike native-
// flow interactive cards, ordinary image messages render on every
// WhatsApp client; delivery is still only proven by receipts.
async function sendWhatsAppImage({ phone, jid = null, imagePath, caption = '' }) {
  const normalized = normalizePhone(phone);
  if (!normalized) {
    throw Object.assign(new Error('Valid phone number is required.'), { status: 422 });
  }
  const image = storageImage(imagePath);
  if (!image?.image_base64) {
    return { ok: false, status: 'failed', code: 'card_image_missing',
      message: 'Product card image is not available.' };
  }
  let sendJid = typeof jid === 'string' && /^\d+@(lid|s\.whatsapp\.net)$/.test(jid) ? jid : null;
  const [lidJid, status] = await Promise.all([
    sendJid ? Promise.resolve(null) : getLatestLidJidForPhone(normalized).catch(() => null),
    getStatus(),
  ]);
  if (!sendJid) sendJid = lidJid;
  if (status.agent_outdated) await startAgent().catch(() => null);
  if (!(status.running && (status.connected || status.status === 'connected'))) {
    return { ok: false, status: 'failed', code: 'agent_not_connected',
      message: 'WhatsApp agent is not connected for card images.' };
  }
  const payload = { phone: normalized, caption,
    image_base64: image.image_base64, image_mime: image.image_mime };
  if (sendJid) payload.jid = sendJid;
  if (!Buffer.from(image.image_base64, 'base64').length) {
    return { ok: false, status: 'failed', code: 'card_image_missing',
      message: 'Product card image is empty.' };
  }
  let res = await callAgent('/send-image',
    { method: 'POST', body: payload, timeoutMs: 30000 });
  if (res.status === 404) {
    // Old sidecar without /send-image: restart once, retry once.
    await startAgent().catch(() => null);
    res = await callAgent('/send-image',
      { method: 'POST', body: payload, timeoutMs: 30000 });
  }
  // History rendering serves only media/<date>/<file> from the agent
  // storage dir. Generated cards live in wa-bot-cards/ under public
  // storage, so copy the sent card into media history — otherwise
  // Karobar chat shows "[IMAGE] — media unavailable" for a card the
  // customer received fine (Malik live test 2026-12-25).
  let historyPath = String(imagePath).replace(/^\/+/, '')
    .replace(/^storage\//, '');
  try {
    const day = new Date().toISOString().slice(0, 10);
    const file = `wa-card-${path.basename(historyPath)}`;
    const dir = path.join(STORAGE_DIR, 'media', day);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file),
      Buffer.from(image.image_base64, 'base64'));
    historyPath = `media/${day}/${file}`;
  } catch { /* legacy path still served by the media route */ }
  const media = {
    mediaPath: historyPath,
    mediaMime: image.image_mime,
    mediaSize: Buffer.byteLength(image.image_base64, 'base64'),
    mediaName: path.basename(String(imagePath)),
  };
  if (res.ok && res.data?.ok) {
    const providerMessageId = res.data?.message_id || null;
    const recordedId = await recordOutboundMessage({
      phone: normalized,
      remoteJid: res.data?.recipient || sendJid || null,
      body: caption, messageType: 'image',
      providerMessageId, status: 'sent', error: null, media,
    });
    return { ok: true, status: 'sent', channel: 'image',
      normalized_phone: normalized,
      provider_message_id: providerMessageId,
      recorded_message_id: recordedId };
  }
  const reason = res.data?.message || res.error
    || `Local WhatsApp agent error (${res.status || 'unreachable'})`;
  if (res.status === 404) {
    // Endpoint missing on an old sidecar that could not restart
    // (patch-only install): caller falls back to numbered text.
    // No failed row pollutes the chat; status stays truthful.
    return { ok: false, status: 'failed', code: 'agent_outdated',
      message: 'WhatsApp helper is old; install the full update for card images. Text reply sent instead.',
      normalized_phone: normalized };
  }
  await recordOutboundMessage({
    phone: normalized, remoteJid: sendJid || null, body: caption,
    messageType: 'image', providerMessageId: null,
    status: 'failed', error: reason, media,
  });
  return { ok: false, status: 'failed', code: res.data?.code || null,
    message: reason, normalized_phone: normalized };
}

async function sendWhatsAppInteractive({ phone, message, cards, jid = null }) {
  const normalized = normalizePhone(phone);
  if (!normalized) {
    throw Object.assign(new Error('Valid phone number is required.'), { status: 422 });
  }
  let sendJid = typeof jid === 'string' && /^\d+@(lid|s\.whatsapp\.net)$/.test(jid) ? jid : null;
  const [lidJid, status] = await Promise.all([
    sendJid ? Promise.resolve(null) : getLatestLidJidForPhone(normalized).catch(() => null),
    getStatus(),
  ]);
  if (!sendJid) sendJid = lidJid;
  if (status.agent_outdated) await startAgent().catch(() => null);
  if (!(status.running && (status.connected || status.status === 'connected'))) {
    return { ok: false, status: 'failed', code: 'interactive_unsupported',
      message: 'WhatsApp agent is not connected for interactive cards.' };
  }
  const botCards = require('./whatsappBotCards');
  const payload = {
    phone: normalized,
    message,
    cards,
    content: botCards.toNativeFlowContent(cards),
    header_image: cardHeaderImage(cards),
  };
  if (sendJid) payload.jid = sendJid;
  let res = await callAgent('/send-interactive',
    { method: 'POST', body: payload, timeoutMs: 20000 });
  if (res.status === 404) {
    await startAgent().catch(() => null);
    res = await callAgent('/send-interactive',
      { method: 'POST', body: payload, timeoutMs: 20000 });
  }
  if (res.ok && res.data?.ok) {
    const providerMessageId = res.data?.message_id || null;
    const recordedId = await recordOutboundMessage({
      phone: normalized,
      remoteJid: res.data?.recipient || sendJid || null,
      body: message,
      messageType: 'text',
      providerMessageId,
      status: 'sent',
      error: null,
    });
    return { ok: true, status: 'sent', channel: 'interactive',
      normalized_phone: normalized,
      provider_message_id: providerMessageId,
      recorded_message_id: recordedId };
  }
  const code = res.status === 404 ? 'interactive_unsupported' : (res.data?.code || null);
  const reason = res.data?.message || res.error
    || `Local WhatsApp agent error (${res.status || 'unreachable'})`;
  if (code !== 'interactive_unsupported') {
    await recordOutboundMessage({
      phone: normalized, remoteJid: sendJid || null, body: message,
      messageType: 'text', providerMessageId: null,
      status: 'failed', error: reason,
    });
  }
  return { ok: false, status: 'failed', code, message: reason,
    normalized_phone: normalized };
}

async function resyncChatStates() {
  const res = await callAgent('/resync-app-state', { method: 'POST', body: {}, timeoutMs: 30000 });
  if (res.ok && res.data?.ok) return { ok: true, message: res.data.message };
  if (res.status === 0) return { ok: false, status: 422, message: 'WhatsApp agent is not running. Start it in Settings first.' };
  return { ok: false, status: res.status || 422, message: String(res.data?.message || res.error || `sidecar_http_${res.status}`) };
}

module.exports = {
  getStatus,
  startAgent,
  stopAgent,
  restartAgent,
  requestPairCode,
  validatePairingPhone,
  logoutAgent,
  normalizePhone,
  sendWhatsAppMessage,
  sendWhatsAppInteractive,
  sendWhatsAppImage,
  refreshProfilePhoto,
  fetchOlderMessages,
  markChatRead,
  agentAction,
  resyncChatStates,
  reviveDeadOutbox,
  getAgentApiKey,
  getAgentStorageDir,
  getEventsUrl,
  getLogPath,
  ensureAgent,
  startSupervisor,
  stopSupervisor,
  shutdownAgent,
  setWhatsappEnabled,
  computeSupervisorDelay,
  recordOutboundMessage,
  SENSITIVE_BODY_PLACEHOLDER,
  ensurePdfFilename,
  storeOutboundDocumentPdf,
};
