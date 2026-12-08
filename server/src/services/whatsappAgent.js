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

let agentChild = null;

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

async function getStatus() {
  const res = await callAgent('/status', { timeoutMs: 2500 });
  if (res.status === 0) {
    return { running: false, agent_running: false, status: 'stopped', connected: false, agent_url: AGENT_URL };
  }
  const data = res.data || {};
  return {
    running: true,
    agent_running: true,
    agent_url: AGENT_URL,
    connected: data.status === 'connected',
    ...data,
  };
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

async function startAgent() {
  const cur = await getStatus();
  if (cur.running) return { ok: true, already_running: true, ...cur };
  if (!fs.existsSync(AGENT_SCRIPT)) {
    return { ok: false, message: `WhatsApp agent script not found: ${AGENT_SCRIPT}` };
  }
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
  const retentionDays = await getMediaRetentionDays();
  agentChild = spawn(process.execPath, [AGENT_SCRIPT], {
    // cwd must be a REAL directory: in the packaged app ROOT_DIR is inside
    // the asar (chdir into it fails), so use the storage dir instead. The
    // sidecar resolves all of its own paths from env vars, not from cwd.
    cwd: STORAGE_DIR,
    detached: true,
    stdio: 'ignore',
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
  agentChild.unref();
  agentChild.on('exit', () => { agentChild = null; });
  await new Promise((r) => setTimeout(r, 1200));
  const after = await getStatus();
  return { ok: after.running, ...after };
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

async function requestPairCode(phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (!clean) throw Object.assign(new Error('Phone number is required.'), { status: 422 });
  await startAgent();
  const res = await callAgent('/pair-code', { method: 'POST', body: { phone: clean }, timeoutMs: 12000 });
  if (!res.ok) {
    throw Object.assign(new Error(res.data?.message || res.error || 'Failed to generate pairing code.'), { status: 422 });
  }
  return res.data;
}

async function logoutAgent() {
  const res = await callAgent('/logout', { method: 'POST', timeoutMs: 5000 });
  return { ok: res.ok, ...(res.data || {}) };
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('92')) return digits;
  if (digits.startsWith('0')) return `92${digits.slice(1)}`;
  return digits;
}

// Best-effort outbound record. The whatsapp_messages table only exists after
// the Phase 1 migration; on an unmigrated DB this must never break sending.
async function recordOutboundMessage({ phone, remoteJid, body, messageType, providerMessageId, status, error }) {
  try {
    const [result] = await pool.query(
      'INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, error) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        providerMessageId || null,
        remoteJid || `${phone}@s.whatsapp.net`,
        phone || '',
        'outbound',
        messageType || 'text',
        body ? String(body).slice(0, 65535) : null,
        Math.floor(Date.now() / 1000),
        status,
        error ? String(error).slice(0, 500) : null,
      ],
    );
    return result?.insertId || null;
  } catch (err) {
    // Duplicate provider_message_id (a retried send that did dispatch) is
    // not an error — the first row stands.
    if (err?.errno === 1062) return null;
    console.error('[whatsapp] failed to record outbound message:', err?.message || err);
    return null;
  }
}

async function sendWhatsAppMessage({ phone, message, filename = null, documentBase64 = null }) {
  const normalized = normalizePhone(phone);
  if (!normalized) {
    throw Object.assign(new Error('Valid phone number is required.'), { status: 422 });
  }
  const messageType = documentBase64 && filename ? 'document' : 'text';
  const status = await getStatus();
  if (status.running && (status.connected || status.status === 'connected')) {
    const endpoint = documentBase64 && filename ? '/send-document' : '/send-text';
    const payload = documentBase64 && filename
      ? { phone: normalized, filename, document_base64: documentBase64, caption: message }
      : { phone: normalized, message };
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
        body: message,
        messageType,
        providerMessageId,
        status: 'sent',
        error: null,
      });
      return { ok: true, status: 'sent', channel: 'local_agent', normalized_phone: normalized, provider_message_id: providerMessageId, recorded_message_id: recordedId };
    }
    // Sidecar answered with an error (or stayed unreachable after the one
    // allowed retry): ambiguous-or-failed, record it and surface the reason.
    const reason = res.data?.message || res.error || `Local WhatsApp agent error (${res.status || 'unreachable'})`;
    const recordedId = await recordOutboundMessage({
      phone: normalized,
      body: message,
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
      wa_me_url: `https://wa.me/${normalized}?text=${encodeURIComponent(String(message || ''))}`,
    };
  }
  const reason = 'Local WhatsApp agent is not connected and Cloud API is not configured. Use wa.me link or connect the agent in Settings.';
  const recordedId = await recordOutboundMessage({
    phone: normalized,
    body: message,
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
    wa_me_url: `https://wa.me/${normalized}?text=${encodeURIComponent(String(message || ''))}`,
  };
}

// ---------------------------------------------------------------------------
// Supervisor: keep the sidecar alive while WhatsApp is enabled in settings.
// ---------------------------------------------------------------------------
let supervisorTimer = null;
let supervisorFailures = 0;
let supervisorRunning = false;

async function isWhatsappEnabled() {
  try {
    const [rows] = await pool.query('SELECT whatsapp_enabled FROM settings WHERE id = 1 LIMIT 1');
    return Number(rows?.[0]?.whatsapp_enabled) === 1;
  } catch {
    return false;
  }
}

// One supervision pass: start the sidecar when enabled and dead, stop it
// when disabled. Exported so index.js (and tests) can drive it directly.
async function ensureAgent() {
  let enabled = false;
  try { enabled = await isWhatsappEnabled(); } catch { enabled = false; }
  const status = await getStatus();
  if (enabled && !status.running) {
    const delay = supervisorFailures === 0 ? 0 : computeSupervisorDelay(supervisorFailures - 1);
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    const started = await startAgent();
    if (started.ok) supervisorFailures = 0;
    else supervisorFailures += 1;
    return { ensured: true, enabled, running: started.ok === true };
  }
  if (!enabled && status.running && agentChild) {
    // Server-managed sidecar only: never kill a sidecar the server did not
    // spawn (e.g. a standalone `npm run whatsapp:agent`).
    await stopAgent();
    supervisorFailures = 0;
    return { ensured: true, enabled, running: false };
  }
  if (enabled && status.running) supervisorFailures = 0;
  return { ensured: false, enabled, running: status.running };
}

function startSupervisor({ intervalMs = 30000 } = {}) {
  if (supervisorRunning) return true;
  supervisorRunning = true;
  // Lazy by design: the first pass runs now, but it only spawns the sidecar
  // when whatsapp_enabled is 1 — shops that never use WhatsApp pay nothing.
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

module.exports = {
  getStatus,
  startAgent,
  stopAgent,
  restartAgent,
  requestPairCode,
  logoutAgent,
  normalizePhone,
  sendWhatsAppMessage,
  getAgentApiKey,
  getAgentStorageDir,
  getEventsUrl,
  ensureAgent,
  startSupervisor,
  stopSupervisor,
  shutdownAgent,
  computeSupervisorDelay,
  recordOutboundMessage,
};
