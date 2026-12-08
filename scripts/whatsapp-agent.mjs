#!/usr/bin/env node
/**
 * Karobar App ERP — Built-in 100% Free Local WhatsApp Multi-Device Agent
 * Powered by @whiskeysockets/baileys (Open-Source MIT, Zero Monthly Fees, No Chrome Required)
 *
 * Phase 1: send + inbound. Inbound `messages.upsert` events are extracted
 * (text/caption, sender, provider id, timestamp, type), media is downloaded
 * under strict size/type limits, and every event is delivered at-least-once
 * to the main backend via a persisted outbox (never silently dropped).
 *
 * Endpoints (127.0.0.1:3002 by default, x-api-key required on ALL of them):
 *   GET  /status         -> Live connection state, QR code Data URL, pairing code, connected phone,
 *                            outbox pending/dead counts + last error, skip counters
 *   POST /pair-code      -> Request 8-digit phone number pairing code { phone: "923001234567" }
 *   POST /send-text      -> Send a text message { phone, text }
 *   POST /send-document  -> Send actual PDF Buffer + caption { phone, filename, document_base64, caption }
 *   POST /refresh-profile-photo -> Re-fetch a contact's profile picture { phone } (force, 200 + ok:false when hidden/missing)
 *   POST /logout         -> Unlink current WhatsApp device & clear auth state
 *   POST /restart        -> Restart WhatsApp socket & refresh QR code
 *   POST /shutdown       -> Flush the outbox, close the socket, stop the agent
 *
 * Logging rule (audit §11.6): NEVER log message bodies or full payloads.
 * Logs carry provider message IDs + SHA-256 hashes only.
 *
 * Env:
 *   WHATSAPP_AGENT_PORT / WHATSAPP_AGENT_HOST — bind (loopback only)
 *   WHATSAPP_AGENT_API_KEY — required on every endpoint; when unset the
 *     server generates a random 32-byte key per boot and passes it here.
 *     A standalone run without the env var generates its own ephemeral key
 *     (the HTTP API is then only usable via the server).
 *   WHATSAPP_AGENT_STORAGE_DIR — auth + media + outbox root
 *   WHATSAPP_EVENTS_URL — main-backend event endpoint
 *     (http://127.0.0.1:<serverPort>/api/whatsapp/agent/events)
 *   WHATSAPP_MEDIA_RETENTION_DAYS — media sweep retention (default 90, 0 = keep forever)
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestWaWebVersion,
  Browsers,
  downloadMediaMessage,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import pino from "pino";
import httpsProxyAgentPkg from "https-proxy-agent";
const { HttpsProxyAgent } = httpsProxyAgentPkg;
import {
  computeBackoffDelay,
  extractPhoneFromJid,
  extractPhoneFromKey,
  extractMessageText,
  extractMessageType,
  hasMedia,
  hashId,
  isGroupJid,
  isBroadcastJid,
  isStatusJid,
  validateMediaMime,
  collectStreamWithLimit,
  mediaDayDir,
  mediaFileName,
  profilePhotoPath,
  isValidProfilePhotoPath,
  downloadProfilePhoto,
  MAX_MEDIA_BYTES,
  Outbox,
} from "./whatsapp-agent-lib.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const PORT = Number(process.env.WHATSAPP_AGENT_PORT || 3001);
const HOST = process.env.WHATSAPP_AGENT_HOST || "127.0.0.1";
// Always authed (Phase 1): the server generates a random 32-byte key per
// boot when WHATSAPP_AGENT_API_KEY is unset and passes it to this child.
// Never log this value.
const API_KEY = (process.env.WHATSAPP_AGENT_API_KEY || "").trim() || crypto.randomBytes(32).toString("hex");
const API_KEY_BUF = Buffer.from(API_KEY);

const BASE_STORAGE_DIR =
  process.env.WHATSAPP_AGENT_STORAGE_DIR ||
  path.join(ROOT_DIR, "storage", "app", "whatsapp-agent");
const AUTH_DIR = path.join(BASE_STORAGE_DIR, "auth");
const MEDIA_DIR = path.join(BASE_STORAGE_DIR, "media");
const OUTBOX_FILE = path.join(BASE_STORAGE_DIR, "outbox.json");
const META_FILE = path.join(BASE_STORAGE_DIR, "agent-runtime.json");
const EVENTS_URL = (process.env.WHATSAPP_EVENTS_URL || "").trim();
const MEDIA_RETENTION_DAYS = Math.max(0, parseInt(process.env.WHATSAPP_MEDIA_RETENTION_DAYS || "90", 10) || 0);

fs.mkdirSync(AUTH_DIR, { recursive: true });
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const logger = pino({ level: "silent" });
const startedAt = Date.now();

// Proxy support (Phase 1): Baileys' raw WebSocket does not read proxy env
// vars on its own. When the host sets HTTPS_PROXY/https_proxy (e.g. this
// sandbox, or a shop behind a corporate proxy), route the WhatsApp
// WebSocket + media fetches through it via Baileys' `agent`/`fetchAgent`
// options. The proxy URL may contain credentials — NEVER log it. When no
// proxy env is set (a normal shop PC) this is a no-op: direct connection.
function proxyAgentFor(envName) {
  const url = (process.env[envName] || "").trim();
  if (!url) return null;
  try {
    return new HttpsProxyAgent(url);
  } catch {
    return null;
  }
}
const PROXY_URL = (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "").trim();
const proxyAgent = PROXY_URL ? proxyAgentFor("HTTPS_PROXY") || proxyAgentFor("https_proxy") || proxyAgentFor("HTTP_PROXY") || proxyAgentFor("http_proxy") : null;

let sock = null;
let connectionStatus = "starting"; // 'starting' | 'connecting' | 'qr_ready' | 'connected' | 'disconnected' | 'error'
let qrRaw = null;
let qrDataUrl = null;
let qrUpdatedAt = null;
let pairingCode = null;
let connectedUser = null;
let lastError = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
let isStartingSocket = false;
let shuttingDown = false;

// Inbound skip counters — nothing is skipped silently (Phase 1 scope: no
// groups, no status broadcasts, no echoes of our own phone sends).
const skipped = { from_me: 0, group: 0, broadcast: 0, no_key: 0, no_content: 0 };
let inboundSeen = 0;
let inboundStored = 0;

// Minimal in-memory message store for Baileys retries (getMessage).
// Last ~200 messages only; a DB-backed store is a Phase 2 item.
const MESSAGE_STORE_LIMIT = 200;
const messageStore = new Map(); // providerMessageId -> proto.IMessage
function rememberMessage(wamessage) {
  const id = wamessage?.key?.id;
  const content = wamessage?.message;
  if (!id || !content) return;
  if (messageStore.has(id)) messageStore.delete(id);
  messageStore.set(id, content);
  while (messageStore.size > MESSAGE_STORE_LIMIT) {
    const oldest = messageStore.keys().next().value;
    messageStore.delete(oldest);
  }
}

// ---------------------------------------------------------------------------
// Outbox: at-least-once delivery to the main backend
// ---------------------------------------------------------------------------
async function postEventToBackend(event) {
  if (!EVENTS_URL) return { ok: false, error: "events_url_not_configured" };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetch(EVENTS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
      body: JSON.stringify(event),
      signal: ctrl.signal,
    });
    const json = await resp.json().catch(() => ({}));
    if (resp.ok) return { ok: true, status: resp.status, data: json };
    return { ok: false, status: resp.status, error: json?.message || `http_${resp.status}` };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(t);
  }
}

const outbox = new Outbox({
  filePath: OUTBOX_FILE,
  postEvent: postEventToBackend,
  onError: (item) => {
    lastError = `event_delivery_failed:${item.id}:${item.last_error || "unknown"}`;
  },
});

function scheduleOutboxFlush() {
  // Fire-and-forget: the outbox persists first, delivery retries on its own.
  outbox.flush().catch(() => {});
}

// Retry timer: picks up items whose backoff has elapsed.
const outboxTimer = setInterval(() => {
  if (outbox.pendingCount > 0) scheduleOutboxFlush();
}, 15000);
outboxTimer.unref();

// ---------------------------------------------------------------------------
// Media retention sweep (sidecar owns the files)
// ---------------------------------------------------------------------------
function sweepOldMedia() {
  if (MEDIA_RETENTION_DAYS <= 0) return { deleted: 0, kept_forever: true };
  const cutoff = Date.now() - MEDIA_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let deleted = 0;
  try {
    if (!fs.existsSync(MEDIA_DIR)) return { deleted: 0 };
    for (const day of fs.readdirSync(MEDIA_DIR)) {
      const dayDir = path.join(MEDIA_DIR, day);
      if (!fs.statSync(dayDir).isDirectory()) continue;
      for (const file of fs.readdirSync(dayDir)) {
        const full = path.join(dayDir, file);
        try {
          if (fs.statSync(full).mtimeMs < cutoff) {
            fs.rmSync(full, { force: true });
            deleted += 1;
          }
        } catch { /* ignore per-file errors */ }
      }
      try {
        if (fs.readdirSync(dayDir).length === 0) fs.rmdirSync(dayDir);
      } catch { /* ignore */ }
    }
  } catch (err) {
    lastError = `media_sweep_failed: ${err?.message || err}`;
  }
  if (deleted > 0) console.log(`[WhatsApp Agent] Media retention sweep deleted ${deleted} file(s) older than ${MEDIA_RETENTION_DAYS}d`);
  return { deleted };
}

const sweepTimer = setInterval(() => sweepOldMedia(), 24 * 60 * 60 * 1000);
sweepTimer.unref();

function writeRuntimeMeta() {
  try {
    fs.mkdirSync(BASE_STORAGE_DIR, { recursive: true });
    fs.writeFileSync(
      META_FILE,
      JSON.stringify(
        {
          pid: process.pid,
          host: HOST,
          port: PORT,
          status: connectionStatus,
          user: connectedUser,
          outbox_pending: outbox.pendingCount,
          outbox_dead: outbox.deadCount,
          updated_at: new Date().toISOString(),
        },
        null,
        2
      )
    );
  } catch {
    // ignore file write errors
  }
}

function clearAuthDirectory() {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(AUTH_DIR, { recursive: true });
  } catch (err) {
    lastError = `Failed to reset auth folder: ${err?.message || err}`;
  }
}

// Auth files are full account access — 0600, best-effort, after every save.
function chmodAuthFiles() {
  try {
    for (const file of fs.readdirSync(AUTH_DIR)) {
      try { fs.chmodSync(path.join(AUTH_DIR, file), 0o600); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function scheduleReconnect() {
  if (shuttingDown) return;
  const delay = computeBackoffDelay(reconnectAttempt);
  reconnectAttempt += 1;
  console.log(`[WhatsApp Agent] Reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempt})`);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    initWhatsAppSocket();
  }, delay);
  reconnectTimer.unref?.();
}

// Unwrap ephemeral / view-once containers to the inner message content.
function unwrapContent(wamessage) {
  const content = wamessage?.message || {};
  return (
    content.ephemeralMessage?.message ||
    content.viewOnceMessage?.message ||
    content.viewOnceMessageV2?.message ||
    content
  );
}

function contentMime(content) {
  for (const key of ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"]) {
    const mime = content?.[key]?.mimetype;
    if (typeof mime === "string" && mime) return mime;
  }
  return null;
}

async function downloadInboundMedia(wamessage, providerMessageId) {
  const content = unwrapContent(wamessage);
  const mime = contentMime(content);
  const check = validateMediaMime(mime);
  if (!check.ok) {
    return { media_path: null, media_mime: mime, media_size: null, media_error: check.reason };
  }
  try {
    const effective = content === wamessage.message ? wamessage : { ...wamessage, message: content };
    const stream = await downloadMediaMessage(effective, "stream", { logger }, {
      reuploadRequest: (msg) => sock.updateMediaMessage(msg),
      logger,
    });
    const buffer = await collectStreamWithLimit(stream, MAX_MEDIA_BYTES);
    const day = mediaDayDir();
    const dir = path.join(MEDIA_DIR, day);
    fs.mkdirSync(dir, { recursive: true });
    const fileName = mediaFileName(providerMessageId, check.ext);
    const fullPath = path.join(dir, fileName);
    fs.writeFileSync(fullPath, buffer, { mode: 0o600 });
    try { fs.chmodSync(fullPath, 0o600); } catch { /* best-effort */ }
    return {
      media_path: `media/${day}/${fileName}`,
      media_mime: check.mime,
      media_size: buffer.length,
      media_error: null,
    };
  } catch (err) {
    const code = err?.code === "MEDIA_TOO_LARGE" ? "media_too_large" : `media_download_failed:${err?.message || err}`.slice(0, 120);
    return { media_path: null, media_mime: mime, media_size: null, media_error: code };
  }
}

function buildInboundEvent(wamessage) {
  const key = wamessage.key || {};
  const remoteJid = String(key.remoteJid || "");
  const providerMessageId = String(key.id || "");
  const tsRaw = wamessage.messageTimestamp;
  const messageTimestamp = typeof tsRaw === "number" ? tsRaw : Number(tsRaw || 0) || Math.floor(Date.now() / 1000);
  return {
    event_type: "message",
    provider_message_id: providerMessageId,
    remote_jid: remoteJid,
    // LID addressing: remoteJid may be `<lid>@lid` — extractPhoneFromKey
    // prefers remoteJidAlt (the real phone JID) for those, so the stored
    // phone is a real number and replies go to a routable JID.
    phone: extractPhoneFromKey(key),
    account_phone: connectedUser?.phone || null,
    direction: "inbound",
    message_type: extractMessageType(wamessage),
    body: extractMessageText(wamessage) || null,
    push_name: typeof wamessage.pushName === "string" ? wamessage.pushName.slice(0, 255) : null,
    message_timestamp: messageTimestamp,
    media_path: null,
    media_mime: null,
    media_size: null,
    media_error: null,
    status: "received",
  };
}

async function handleUpsertMessage(wamessage) {
  inboundSeen += 1;
  const key = wamessage?.key || {};
  const remoteJid = String(key.remoteJid || "");
  if (!key.id || !remoteJid) {
    skipped.no_key += 1;
    return;
  }
  if (key.fromMe) {
    // Echo of a message sent from the linked phone itself — Phase 1 stores
    // only customer inbound + Karobar-sent outbound (recorded server-side).
    skipped.from_me += 1;
    rememberMessage(wamessage);
    return;
  }
  if (isGroupJid(remoteJid)) {
    skipped.group += 1;
    return;
  }
  if (isBroadcastJid(remoteJid) || isStatusJid(remoteJid)) {
    skipped.broadcast += 1;
    return;
  }
  rememberMessage(wamessage);
  const event = buildInboundEvent(wamessage);
  if (hasMedia(wamessage)) {
    const media = await downloadInboundMedia(wamessage, event.provider_message_id);
    Object.assign(event, media);
  }
  // Profile photo (best-effort, never blocks the message): fetch the
  // sender's picture into media/profiles/<phone>.<ext> and attach the
  // relative path to the event. A missing/hidden photo or any fetch
  // failure just leaves profile_photo_path null — the event still stores
  // and the avatar falls back to initials. Cached for 7 days per contact.
  if (event.phone) {
    try {
      const photo = await downloadProfilePhoto({ sock, phone: event.phone, mediaDir: MEDIA_DIR });
      if (photo.profile_photo_path) event.profile_photo_path = photo.profile_photo_path;
    } catch { /* best-effort only */ }
  }
  if (!event.body && !event.media_path && !event.media_error) {
    // A message with neither text nor media (e.g. a bare reaction/protocol
    // frame) — count it, do not store an empty row.
    skipped.no_content += 1;
    return;
  }
  outbox.enqueue(event);
  inboundStored += 1;
  console.log(`[WhatsApp Agent] Inbound ${event.message_type} id=${event.provider_message_id} from=${hashId(remoteJid)}`);
  scheduleOutboxFlush();
}

function receiptStatusFromCode(statusCode) {
  // proto.WebMessageInfo.Status: 2 SERVER_ACK (sent), 3 DELIVERY_ACK, 4 READ, 5 PLAYED
  if (statusCode === 3) return "delivered";
  if (statusCode === 4 || statusCode === 5) return "read";
  if (statusCode === 2) return "sent";
  return null;
}

function handleMessageUpdate(update) {
  const key = update?.key || {};
  const statusCode = update?.update?.status;
  if (!key.id || statusCode === undefined || statusCode === null) return;
  // Server REJECTION (WAMessageStatus.ERROR = 0): the server refused the
  // message (bad JID, restricted account, ...). Baileys surfaces it only
  // here — sendMessage already resolved on socket write, so without this
  // the row would sit at a false ✓ sent forever. Forward it as a failed
  // receipt so the row flips to 'failed' with the server's error code.
  if (statusCode === 0) {
    const errCode = update?.update?.messageStubParameters?.[0];
    const event = {
      event_type: "receipt",
      provider_message_id: String(key.id),
      remote_jid: String(key.remoteJid || ""),
      phone: extractPhoneFromKey(key),
      account_phone: connectedUser?.phone || null,
      status: "failed",
      error: errCode ? `server_rejected:${errCode}` : "server_rejected",
      message_timestamp: Math.floor(Date.now() / 1000),
    };
    outbox.enqueue(event);
    scheduleOutboxFlush();
    return;
  }
  const status = receiptStatusFromCode(statusCode);
  if (!status) return;
  const event = {
    event_type: "receipt",
    provider_message_id: String(key.id),
    remote_jid: String(key.remoteJid || ""),
    phone: extractPhoneFromKey(key),
    account_phone: connectedUser?.phone || null,
    status,
    message_timestamp: Math.floor(Date.now() / 1000),
  };
  outbox.enqueue(event);
  scheduleOutboxFlush();
}

function handleReceiptUpdate(update) {
  const key = update?.key || {};
  const receipt = update?.receipt || {};
  if (!key.id) return;
  const status = receipt.readTimestamp ? "read" : receipt.receiptTimestamp ? "delivered" : null;
  if (!status) return;
  const event = {
    event_type: "receipt",
    provider_message_id: String(key.id),
    remote_jid: String(key.remoteJid || ""),
    phone: extractPhoneFromKey(key),
    account_phone: connectedUser?.phone || null,
    status,
    message_timestamp: Math.floor(Date.now() / 1000),
  };
  outbox.enqueue(event);
  scheduleOutboxFlush();
}

async function initWhatsAppSocket() {
  if (isStartingSocket || shuttingDown) return;
  isStartingSocket = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  try {
    if (sock) {
      try {
        sock.ev.removeAllListeners("connection.update");
        sock.ev.removeAllListeners("creds.update");
        sock.ev.removeAllListeners("messages.upsert");
        sock.ev.removeAllListeners("messages.update");
        sock.ev.removeAllListeners("message-receipt.update");
        sock.end(undefined);
      } catch {
        // ignore cleanup error
      }
      sock = null;
    }

    connectionStatus = "connecting";
    writeRuntimeMeta();

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    let versionOption = {};
    try {
      const latest = await Promise.race([
        fetchLatestWaWebVersion(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("version_fetch_timeout")), 2500)
        ),
      ]);
      if (latest?.version && latest.isLatest) {
        versionOption = { version: latest.version };
      }
    } catch {
      // Use Baileys built-in default version when slow or offline
    }

    sock = makeWASocket({
      ...versionOption,
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: Browsers.macOS("Chrome"),
      syncFullHistory: false,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 30000,
      defaultQueryTimeoutMs: 30000,
      // Proxy (see top of file): only set when the host defines a proxy.
      ...(proxyAgent ? { agent: proxyAgent, fetchAgent: proxyAgent } : {}),
      // Minimal in-memory store for Baileys retries (Phase 2: DB-backed).
      getMessage: async (key) => messageStore.get(key?.id),
    });

    sock.ev.on("creds.update", async () => {
      try { await saveCreds(); } finally { chmodAuthFiles(); }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      // `type` is "notify" for live messages, "append" for history sync —
      // both are stored; the backend dedupes by provider_message_id.
      for (const m of messages || []) {
        try { await handleUpsertMessage(m); } catch (err) {
          lastError = `upsert_failed:${err?.message || err}`.slice(0, 200);
          console.error(`[WhatsApp Agent] ${lastError}`);
        }
      }
    });

    sock.ev.on("messages.update", (updates) => {
      for (const u of updates || []) {
        try { handleMessageUpdate(u); } catch { /* ignore */ }
      }
    });

    sock.ev.on("message-receipt.update", (updates) => {
      for (const u of updates || []) {
        try { handleReceiptUpdate(u); } catch { /* ignore */ }
      }
    });

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        qrRaw = qr;
        qrUpdatedAt = new Date().toISOString();
        try {
          qrDataUrl = await QRCode.toDataURL(qr, {
            errorCorrectionLevel: "M",
            margin: 2,
            width: 280,
            color: {
              dark: "#0f172a",
              light: "#ffffff",
            },
          });
          console.log(`[WhatsApp Agent] QR code ready at ${qrUpdatedAt}`);
        } catch (qrErr) {
          lastError = `QR generation error: ${qrErr?.message || qrErr}`;
          console.error(`[WhatsApp Agent] ${lastError}`);
        }
        connectionStatus = "qr_ready";
        lastError = null;
        writeRuntimeMeta();
      }

      if (connection === "open") {
        qrRaw = null;
        qrDataUrl = null;
        pairingCode = null;
        lastError = null;
        reconnectAttempt = 0; // backoff resets on a successful open
        connectionStatus = "connected";

        const rawId = sock?.user?.id || "";
        connectedUser = {
          id: rawId,
          phone: extractPhoneFromJid(rawId),
          name:
            sock?.user?.name ||
            sock?.user?.verifiedName ||
            "Linked WhatsApp Business",
        };
        console.log(
          `[WhatsApp Agent] Connected as +${connectedUser.phone} (${connectedUser.name})`
        );
        writeRuntimeMeta();
        // Flush anything queued while offline.
        scheduleOutboxFlush();
      }

      if (connection === "close") {
        const statusCode =
          lastDisconnect?.error?.output?.statusCode ??
          lastDisconnect?.error?.statusCode ??
          null;
        const reasonMsg =
          lastDisconnect?.error?.message || "Connection closed";

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        if (isLoggedOut) {
          connectedUser = null;
          qrRaw = null;
          qrDataUrl = null;
          pairingCode = null;
          connectionStatus = "disconnected";
          lastError = "Device was unlinked from WhatsApp. Generating a fresh QR code...";
          clearAuthDirectory();
          writeRuntimeMeta();
          scheduleReconnect();
        } else {
          connectionStatus = "connecting";
          lastError = reasonMsg;
          writeRuntimeMeta();
          scheduleReconnect();
        }
      }
    });
  } catch (err) {
    connectionStatus = "error";
    lastError = err?.message || String(err);
    writeRuntimeMeta();
    scheduleReconnect();
  } finally {
    isStartingSocket = false;
  }
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    const maxBytes = 35 * 1024 * 1024; // 35 MB max for PDF base64

    req.on("data", (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error("Invalid JSON payload"));
      }
    });

    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function isAuthorized(req) {
  // The API key is ALWAYS required (Phase 1) — loopback alone is not
  // enough. Compared in constant time so a wrong key leaks nothing.
  const headerKey = (req.headers["x-api-key"] || "").toString().trim();
  const authHeader = (req.headers["authorization"] || "").toString().trim();
  const bearerKey = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : authHeader;
  const candidate = headerKey || bearerKey;
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = API_KEY_BUF;
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    sendJson(res, 200, { ok: true });
    return;
  }

  const parsedUrl = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  const pathname = parsedUrl.pathname;

  if (!isAuthorized(req)) {
    sendJson(res, 401, {
      ok: false,
      message: "Unauthorized: Invalid Local WhatsApp Agent API Key.",
    });
    return;
  }

  // Health & Status endpoint
  if (req.method === "GET" && (pathname === "/status" || pathname === "/")) {
    sendJson(res, 200, {
      ok: true,
      status: connectionStatus,
      qr_data_url: qrDataUrl,
      qr_updated_at: qrUpdatedAt,
      pairing_code: pairingCode,
      user: connectedUser,
      last_error: lastError,
      uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
      pid: process.pid,
      port: PORT,
      outbox_pending: outbox.pendingCount,
      outbox_dead: outbox.deadCount,
      outbox_last_error: outbox.lastError,
      inbound_seen: inboundSeen,
      inbound_stored: inboundStored,
      skipped,
      media_retention_days: MEDIA_RETENTION_DAYS,
      events_url_configured: Boolean(EVENTS_URL),
      reconnect_attempt: reconnectAttempt,
    });
    return;
  }

  // Request 8-digit phone pairing code
  if (req.method === "POST" && pathname === "/pair-code") {
    try {
      const body = await parseJsonBody(req);
      const rawPhone = String(body.phone || "").replace(/\D+/g, "");
      if (!rawPhone || rawPhone.length < 8) {
        sendJson(res, 422, {
          ok: false,
          message:
            "Please enter a valid WhatsApp phone number with country code (e.g. 923001234567).",
        });
        return;
      }

      if (connectionStatus === "connected") {
        sendJson(res, 200, {
          ok: true,
          status: "connected",
          message: "WhatsApp is already connected.",
          user: connectedUser,
        });
        return;
      }

      if (!sock) {
        await initWhatsAppSocket();
      }

      if (!sock || typeof sock.requestPairingCode !== "function") {
        sendJson(res, 422, {
          ok: false,
          message: "WhatsApp socket is still initializing. Please try again in a moment.",
        });
        return;
      }

      const code = await sock.requestPairingCode(rawPhone);
      const formatted =
        code && code.length === 8
          ? `${code.slice(0, 4)}-${code.slice(4)}`
          : code;
      pairingCode = formatted;

      sendJson(res, 200, {
        ok: true,
        pairing_code: formatted,
        phone: rawPhone,
        message:
          "Open WhatsApp on your phone -> Linked Devices -> Link a Device -> Link with phone number instead, then enter this 8-digit code.",
      });
    } catch (err) {
      sendJson(res, 422, {
        ok: false,
        message: `Could not generate pairing code: ${err?.message || err}`,
      });
    }
    return;
  }

  // Resolve the JID a send goes to. Returns { jid } or { error } (error is
  // a user-facing 422 message — the send must NOT proceed).
  //
  // - `jid` (from the server, the chat's stored remote_jid) wins when it is
  //   a real JID: LID-addressed chats MUST be sent to their `<lid>@lid`
  //   JID. The LID digits are not a phone number — sending them as
  //   `<digits>@s.whatsapp.net` addresses a JID that does not exist, and
  //   Baileys still resolves sendMessage with an ID (it only waits for the
  //   socket write), producing a false ✓ sent that is never delivered.
  // - Otherwise the phone is resolved via onWhatsApp. If the lookup runs
  //   cleanly and the number is NOT on WhatsApp, refuse instead of sending
  //   to the constructed JID (same false-sent trap). A lookup that throws
  //   (timeout) keeps the old best-effort behaviour — the send proceeds,
  //   and a server rejection surfaces later via the ERROR receipt.
  async function resolveSendTarget({ phone, jid }) {
    const jidInput = String(jid || "").trim();
    if (/^\d+@(lid|s\.whatsapp\.net)$/.test(jidInput)) {
      return { jid: jidInput };
    }
    const rawPhone = String(phone || "").replace(/\D+/g, "");
    if (!rawPhone) return { error: "Recipient phone number is required." };
    let targetJid = `${rawPhone}@s.whatsapp.net`;
    let lookupSettled = false;
    let lookupFound = false;
    try {
      const [lookup] = await sock.onWhatsApp(rawPhone);
      lookupSettled = true;
      if (lookup?.exists && lookup?.jid) {
        targetJid = lookup.jid;
        lookupFound = true;
      }
    } catch {
      // Lookup timed out: proceed with the constructed JID (old behaviour).
    }
    if (lookupSettled && !lookupFound) {
      return { error: `+${rawPhone} is not on WhatsApp. Check the number and try again.` };
    }
    return { jid: targetJid };
  }

  // Send PDF Document
  if (req.method === "POST" && pathname === "/send-document") {
    try {
      const body = await parseJsonBody(req);
      const rawPhone = String(body.phone || body.to || "").replace(/\D+/g, "");
      const filename = String(body.filename || "Invoice.pdf").trim();
      const caption = String(body.caption || body.message || "").trim();
      let base64Data = String(body.document_base64 || body.document || body.media || "").trim();

      if (!rawPhone && !String(body.jid || "").trim()) {
        sendJson(res, 422, {
          ok: false,
          message: "Recipient phone number is required.",
        });
        return;
      }

      if (!base64Data) {
        sendJson(res, 422, {
          ok: false,
          message: "PDF document base64 content is required.",
        });
        return;
      }

      if (connectionStatus !== "connected" || !sock) {
        sendJson(res, 422, {
          ok: false,
          status: connectionStatus,
          message:
            "Built-in Free WhatsApp Agent is not linked yet. Open Settings -> WhatsApp API and scan the QR code with your phone.",
        });
        return;
      }

      if (base64Data.includes(",")) {
        base64Data = base64Data.split(",").pop();
      }

      const pdfBuffer = Buffer.from(base64Data, "base64");
      const resolved = await resolveSendTarget({ phone: rawPhone, jid: body.jid });
      if (resolved.error) {
        sendJson(res, 422, { ok: false, message: resolved.error });
        return;
      }
      const targetJid = resolved.jid;

      const sentMsg = await sock.sendMessage(targetJid, {
        document: pdfBuffer,
        mimetype: "application/pdf",
        fileName: filename,
        caption: caption,
      });
      rememberMessage(sentMsg);

      sendJson(res, 200, {
        ok: true,
        sent: true,
        message_id: sentMsg?.key?.id || null,
        recipient: targetJid,
        filename,
      });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        message: `Failed to send PDF via Local WhatsApp Agent: ${err?.message || err}`,
      });
    }
    return;
  }

  // Send Text Message (Refill Reminders, Notifications, etc.)
  if (req.method === "POST" && pathname === "/send-text") {
    try {
      const body = await parseJsonBody(req);
      const rawPhone = String(body.phone || body.to || "").replace(/\D+/g, "");
      const text = String(body.text || body.message || "").trim();

      if (!rawPhone && !String(body.jid || "").trim()) {
        sendJson(res, 422, {
          ok: false,
          message: "Recipient phone number is required.",
        });
        return;
      }

      if (!text) {
        sendJson(res, 422, {
          ok: false,
          message: "Message text is required.",
        });
        return;
      }

      if (connectionStatus !== "connected" || !sock) {
        sendJson(res, 422, {
          ok: false,
          status: connectionStatus,
          message:
            "Built-in Free WhatsApp Agent is not linked yet. Open Settings -> WhatsApp API and scan the QR code with your phone.",
        });
        return;
      }

      const resolved = await resolveSendTarget({ phone: rawPhone, jid: body.jid });
      if (resolved.error) {
        sendJson(res, 422, { ok: false, message: resolved.error });
        return;
      }
      const targetJid = resolved.jid;

      const sentMsg = await sock.sendMessage(targetJid, {
        text,
      });
      rememberMessage(sentMsg);

      sendJson(res, 200, {
        ok: true,
        sent: true,
        message_id: sentMsg?.key?.id || null,
        recipient: targetJid,
      });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        message: `Failed to send text via Local WhatsApp Agent: ${err?.message || err}`,
      });
    }
    return;
  }

  // Refresh a contact's profile photo on demand (2026-12-08): contacts
  // that already existed before photos shipped get no photo from inbound
  // messages until they message again, so the frontend calls this for
  // visible contacts that lack one (debounced, once per contact per
  // mount). Force re-fetch: bypasses the 7-day cache. A missing/hidden
  // photo is a 200 { ok:false, reason } — NOT an error — so the caller
  // never retries in a loop and the list never breaks. Only 422 when the
  // socket is not connected at all.
  if (req.method === "POST" && pathname === "/refresh-profile-photo") {
    try {
      const body = await parseJsonBody(req);
      const phone = String(body.phone || "").replace(/\D+/g, "");
      if (!phone) {
        sendJson(res, 422, { ok: false, message: "phone is required." });
        return;
      }
      if (!sock || connectionStatus !== "connected") {
        sendJson(res, 422, { ok: false, message: "WhatsApp is not connected." });
        return;
      }
      const photo = await downloadProfilePhoto({ sock, phone, mediaDir: MEDIA_DIR, force: true });
      if (photo.profile_photo_path && isValidProfilePhotoPath(photo.profile_photo_path)) {
        sendJson(res, 200, { ok: true, phone, profile_photo_path: photo.profile_photo_path });
      } else {
        sendJson(res, 200, { ok: false, phone, reason: photo.reason || "no_profile_photo" });
      }
    } catch (err) {
      sendJson(res, 422, { ok: false, message: `Could not refresh profile photo: ${err?.message || err}` });
    }
    return;
  }

  // Logout & unlink current WhatsApp session
  if (req.method === "POST" && pathname === "/logout") {
    try {
      if (sock) {
        try {
          await sock.logout();
        } catch {
          // ignore if already disconnected
        }
      }
      connectedUser = null;
      qrRaw = null;
      qrDataUrl = null;
      pairingCode = null;
      connectionStatus = "disconnected";
      isStartingSocket = false;
      reconnectAttempt = 0;
      clearAuthDirectory();
      writeRuntimeMeta();

      setTimeout(() => {
        initWhatsAppSocket();
      }, 500);

      sendJson(res, 200, {
        ok: true,
        status: "disconnected",
        message: "WhatsApp session unlinked. Generating a fresh QR code...",
      });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        message: err?.message || "Failed to logout",
      });
    }
    return;
  }

  // Restart socket & refresh QR code
  if (req.method === "POST" && pathname === "/restart") {
    qrRaw = null;
    qrDataUrl = null;
    pairingCode = null;
    isStartingSocket = false;
    reconnectAttempt = 0;
    initWhatsAppSocket();
    sendJson(res, 200, {
      ok: true,
      status: connectionStatus,
      message: "Refreshing WhatsApp connection...",
    });
    return;
  }

  // Graceful shutdown: flush the outbox to disk, close the socket, exit 0.
  if (req.method === "POST" && pathname === "/shutdown") {
    sendJson(res, 200, {
      ok: true,
      status: "stopped",
      message: "Stopping Local WhatsApp Agent...",
    });
    shutdown();
    return;
  }

  sendJson(res, 404, { ok: false, message: "Not found" });
});

// Graceful shutdown shared by /shutdown and SIGTERM/SIGINT: close the
// socket, flush the outbox to disk, exit 0 — within 2 seconds either way.
let shutdownPromise = null;
async function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  shutdownPromise = (async () => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    try {
      if (sock) {
        try { sock.end(undefined); } catch { /* ignore */ }
        sock = null;
      }
    } catch { /* ignore */ }
    try {
      await Promise.race([
        outbox.flush(),
        new Promise((r) => setTimeout(r, 1200)),
      ]);
    } catch { /* outbox persists on disk regardless */ }
    try { outbox.save(); } catch { /* ignore */ }
    writeRuntimeMeta();
    try { server.close(); } catch { /* ignore */ }
    process.exit(0);
  })();
  // Hard deadline: never hang shutdown past 2s.
  setTimeout(() => process.exit(0), 2000).unref();
  return shutdownPromise;
}

process.on("SIGTERM", () => { shutdown(); });
process.on("SIGINT", () => { shutdown(); });

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    // Another instance is already holding this port. Exit 42 (not 0) so the
    // server can tell "port held by a stale sidecar" apart from a clean exit
    // and recover by killing the stale instance (see whatsappAgent.js).
    // Exit 0 here used to make the death silent and indistinguishable.
    console.error(`[WhatsApp Agent] Port ${PORT} already in use (EADDRINUSE) — another sidecar instance is holding it. Exiting with code 42.`);
    process.exit(42);
  }
  console.error("WhatsApp Agent Server Error:", err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(
    `[WhatsApp Agent] Listening on http://${HOST}:${PORT} (PID: ${process.pid})`
  );
  if (!process.env.WHATSAPP_AGENT_API_KEY) {
    console.log("[WhatsApp Agent] No WHATSAPP_AGENT_API_KEY set — generated an ephemeral per-boot key (server-managed; set the env var to use the HTTP API directly).");
  }
  if (!EVENTS_URL) {
    console.log("[WhatsApp Agent] WHATSAPP_EVENTS_URL not set — inbound events will queue in the outbox until the server provides an events endpoint.");
  }
  writeRuntimeMeta();
  sweepOldMedia();
  // Flush anything queued by a previous run before (re)connecting.
  scheduleOutboxFlush();
  initWhatsAppSocket();
});

process.on("uncaughtException", (err) => {
  lastError = err?.message || String(err);
  console.error("[WhatsApp Agent] Uncaught exception:", err);
  writeRuntimeMeta();
});

process.on("unhandledRejection", (reason) => {
  lastError = reason?.message || String(reason);
  console.error("[WhatsApp Agent] Unhandled rejection:", reason);
  writeRuntimeMeta();
});
