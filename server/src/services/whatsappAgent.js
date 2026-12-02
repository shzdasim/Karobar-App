// Local Baileys WhatsApp agent manager + Cloud API fallback.
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { pool } = require('../db');

const ROOT_DIR = path.resolve(__dirname, '..', '..', '..');
const AGENT_SCRIPT = path.join(ROOT_DIR, 'scripts', 'whatsapp-agent.mjs');
const AGENT_PORT = Number(process.env.WHATSAPP_AGENT_PORT || 3002);
const AGENT_HOST = process.env.WHATSAPP_AGENT_HOST || '127.0.0.1';
const AGENT_URL = `http://${AGENT_HOST}:${AGENT_PORT}`;
const AGENT_KEY = (process.env.WHATSAPP_AGENT_API_KEY || '').trim();
const STORAGE_DIR = path.join(ROOT_DIR, 'storage', 'app', 'whatsapp-agent');

let agentChild = null;

function agentHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (AGENT_KEY) h['x-api-key'] = AGENT_KEY;
  return h;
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
    return { running: false, status: 'stopped', connected: false };
  }
  return { running: true, ...(res.data || {}) };
}

async function startAgent() {
  const cur = await getStatus();
  if (cur.running) return { ok: true, already_running: true, ...cur };
  if (!fs.existsSync(AGENT_SCRIPT)) {
    return { ok: false, message: 'scripts/whatsapp-agent.mjs not found.' };
  }
  fs.mkdirSync(STORAGE_DIR, { recursive: true });
  agentChild = spawn(process.execPath, [AGENT_SCRIPT], {
    cwd: ROOT_DIR,
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      WHATSAPP_AGENT_PORT: String(AGENT_PORT),
      WHATSAPP_AGENT_HOST: AGENT_HOST,
      WHATSAPP_AGENT_STORAGE_DIR: STORAGE_DIR,
      ...(AGENT_KEY ? { WHATSAPP_AGENT_API_KEY: AGENT_KEY } : {}),
    },
  });
  agentChild.unref();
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

async function sendWhatsAppMessage({ phone, message, filename = null, documentBase64 = null }) {
  const normalized = normalizePhone(phone);
  if (!normalized) {
    throw Object.assign(new Error('Valid phone number is required.'), { status: 422 });
  }
  const status = await getStatus();
  if (status.running && (status.connected || status.status === 'connected')) {
    if (documentBase64 && filename) {
      const res = await callAgent('/send-document', {
        method: 'POST',
        body: { phone: normalized, filename, document_base64: documentBase64, caption: message },
        timeoutMs: 15000,
      });
      if (res.ok) return { ok: true, status: 'sent', channel: 'local_agent', normalized_phone: normalized };
    } else {
      const res = await callAgent('/send-text', {
        method: 'POST',
        body: { phone: normalized, message },
        timeoutMs: 12000,
      });
      if (res.ok) return { ok: true, status: 'sent', channel: 'local_agent', normalized_phone: normalized };
    }
  }
  // Fallback: WhatsApp Cloud API if configured in settings.
  const [rows] = await pool.query('SELECT whatsapp_access_token, whatsapp_phone_number_id FROM settings WHERE id = 1 LIMIT 1');
  const s = rows[0] || {};
  const token = String(s.whatsapp_access_token || '').trim();
  const phoneId = String(s.whatsapp_phone_number_id || '').trim();
  if (token && phoneId) {
    const resp = await fetch(`https://graph.facebook.com/v19.0/${encodeURIComponent(phoneId)}/messages`, {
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
      return { ok: true, status: 'sent', channel: 'cloud_api', normalized_phone: normalized, response: json };
    }
    return {
      ok: false,
      status: 'failed',
      message: json?.error?.message || `WhatsApp Cloud API error (${resp.status})`,
      normalized_phone: normalized,
      wa_me_url: `https://wa.me/${normalized}?text=${encodeURIComponent(String(message || ''))}`,
    };
  }
  return {
    ok: false,
    status: 'not_connected',
    message: 'Local WhatsApp agent is not connected and Cloud API is not configured. Use wa.me link or connect the agent in Settings.',
    normalized_phone: normalized,
    wa_me_url: `https://wa.me/${normalized}?text=${encodeURIComponent(String(message || ''))}`,
  };
}

module.exports = {
  getStatus,
  startAgent,
  stopAgent,
  requestPairCode,
  logoutAgent,
  normalizePhone,
  sendWhatsAppMessage,
};
