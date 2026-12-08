/**
 * WhatsApp agent shared helpers (Phase 1).
 *
 * Pure, side-effect-free helpers used by scripts/whatsapp-agent.mjs AND by
 * the node:test suite (server/tests/whatsapp-agent-lib.test.mjs). Nothing in
 * this file opens a socket, touches the network or starts a server — importing
 * it is safe in tests.
 *
 * Logging rule (audit §11.6): never log message bodies or full payloads.
 * Only provider message IDs and SHA-256 hashes of identifiers leave here.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Reconnect / retry backoff
// ---------------------------------------------------------------------------
// Exponential backoff: base 2s, x2 per attempt, cap 60s, jitter +/-20%,
// reset to attempt 0 on a successful `open`. The same shape is mirrored by
// the server supervisor in server/src/services/whatsappAgent.js (CJS side
// cannot import this ESM module on Node 20 — keep the constants in sync).
export const BACKOFF_BASE_MS = 2000;
export const BACKOFF_CAP_MS = 60000;
export const BACKOFF_JITTER = 0.2;

export function computeBackoffDelay(attempt, { baseMs = BACKOFF_BASE_MS, capMs = BACKOFF_CAP_MS, jitter = BACKOFF_JITTER, random = Math.random } = {}) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  const raw = Math.min(capMs, baseMs * 2 ** n);
  const spread = raw * jitter;
  return Math.round(raw + (random() * 2 - 1) * spread);
}

// ---------------------------------------------------------------------------
// JIDs / phones
// ---------------------------------------------------------------------------
export function extractPhoneFromJid(jid) {
  if (!jid) return "";
  const part = String(jid).split("@")[0] || "";
  return part.split(":")[0].replace(/\D+/g, "");
}

// A LID (Linked Identity) JID: the account's routing identity, NOT a phone
// number. Its user part is a long numeric ID (e.g. 28110661619765) that looks
// like a phone number but is not one — +28 is not a country code.
export function isLidJid(jid) {
  return String(jid || "").endsWith("@lid");
}

// The phone number behind a Baileys message key. When the sender uses LID
// addressing (increasingly common), key.remoteJid is `<lid>@lid` and the
// real phone JID is key.remoteJidAlt (`<phone>@s.whatsapp.net`, populated by
// Baileys' decode-wa-message from the addressing context). Using remoteJid
// alone stores the LID digits as the "phone" — and every reply then goes to
// `<lid-digits>@s.whatsapp.net`, a JID that does not exist, which Baileys
// still acks with an ID (sendMessage resolves on socket write) so the
// message shows a false ✓ sent and is never delivered. Prefer the alt JID
// for @lid remotes; fall back to remoteJid when there is no alt (the LID
// digits are then the only identifier we have — the send path must use the
// @lid JID itself, never the digits as a phone number).
export function extractPhoneFromKey(key) {
  const remoteJid = String(key?.remoteJid || "");
  const remoteJidAlt = String(key?.remoteJidAlt || "");
  if (isLidJid(remoteJid) && remoteJidAlt) return extractPhoneFromJid(remoteJidAlt);
  return extractPhoneFromJid(remoteJid);
}

export function isGroupJid(jid) {
  return String(jid || "").endsWith("@g.us");
}

export function isBroadcastJid(jid) {
  return String(jid || "").endsWith("@broadcast");
}

export function isStatusJid(jid) {
  return String(jid || "").endsWith("@status");
}

// SHA-256 hex of a string — for log-safe identifiers (never log raw JIDs).
export function hashId(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// Inbound message extraction (Baileys WAMessage shape)
// ---------------------------------------------------------------------------
const TEXT_KEYS = ["conversation", "extendedTextMessage"];

export function extractMessageText(wamessage) {
  const content = wamessage?.message || {};
  if (typeof content.conversation === "string" && content.conversation) return content.conversation;
  if (typeof content.extendedTextMessage?.text === "string" && content.extendedTextMessage.text) {
    return content.extendedTextMessage.text;
  }
  // Media captions carry the human text for image/video/document messages.
  for (const key of ["imageMessage", "videoMessage", "documentMessage"]) {
    const caption = content[key]?.caption;
    if (typeof caption === "string" && caption) return caption;
  }
  return "";
}

const TYPE_KEYS = [
  "imageMessage",
  "videoMessage",
  "audioMessage",
  "documentMessage",
  "stickerMessage",
  "contactMessage",
  "locationMessage",
  "liveLocationMessage",
  "reactionMessage",
  "pollCreationMessage",
  "pollUpdateMessage",
  "extendedTextMessage",
  "conversation",
];

export function extractMessageType(wamessage) {
  const content = wamessage?.message || {};
  for (const key of TYPE_KEYS) {
    if (content[key]) {
      if (key === "conversation" || key === "extendedTextMessage") return "text";
      if (key === "stickerMessage") return "sticker";
      return key.replace(/Message$/, "");
    }
  }
  // Ephemeral / view-once wrappers hide the inner message one level down.
  const wrapped = content.ephemeralMessage?.message || content.viewOnceMessage?.message || content.viewOnceMessageV2?.message;
  if (wrapped) return extractMessageType({ message: wrapped });
  return "other";
}

export function hasMedia(wamessage) {
  const content = wamessage?.message || {};
  return Boolean(
    content.imageMessage || content.videoMessage || content.audioMessage || content.documentMessage || content.stickerMessage,
  );
}

// ---------------------------------------------------------------------------
// Media limits (audit §11.8: size + type allow-list, never execute)
// ---------------------------------------------------------------------------
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024; // 16 MB — abort the stream over this

// MIME allow-list -> file extension. Anything else is rejected with a reason.
export const ALLOWED_MEDIA_MIME = Object.freeze({
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "application/pdf": "pdf",
});

export function validateMediaMime(mime) {
  const clean = String(mime || "").split(";")[0].trim().toLowerCase();
  const ext = ALLOWED_MEDIA_MIME[clean];
  if (!ext) return { ok: false, ext: null, reason: `disallowed_mime:${clean || "unknown"}` };
  return { ok: true, ext, mime: clean };
}

// Consume a readable stream, aborting (and destroying it) once maxBytes is
// exceeded. Resolves with the full Buffer, rejects with `media_too_large`.
export function collectStreamWithLimit(stream, maxBytes = MAX_MEDIA_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { stream.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    stream.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(Object.assign(new Error(`media_too_large:${total}>${maxBytes}`), { code: "MEDIA_TOO_LARGE" }));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    stream.on("error", (err) => fail(err));
  });
}

export function mediaDayDir(date = new Date()) {
  return date.toISOString().slice(0, 10); // yyyy-mm-dd (UTC day bucket)
}

export function mediaFileName(providerMessageId, ext) {
  const safe = String(providerMessageId || "unknown").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 128);
  return `${safe}.${ext}`;
}

// ---------------------------------------------------------------------------
// Outbox — at-least-once delivery of sidecar events to the main backend.
// ---------------------------------------------------------------------------
// Persisted as JSON next to the auth dir; writes are atomic (tmp + rename)
// so a crash mid-write never leaves a torn file. Events are retried with
// exponential backoff; after MAX_ATTEMPTS failures an event moves to `dead`
// (still persisted and surfaced in /status) — never silently dropped.
export const OUTBOX_MAX_ATTEMPTS = 10;

export class Outbox {
  constructor({ filePath, postEvent, maxAttempts = OUTBOX_MAX_ATTEMPTS, onError = null } = {}) {
    if (!filePath) throw new Error("Outbox requires filePath");
    if (typeof postEvent !== "function") throw new Error("Outbox requires postEvent");
    this.filePath = filePath;
    this.postEvent = postEvent;
    this.maxAttempts = maxAttempts;
    this.onError = onError;
    this.items = [];
    this.dead = [];
    this.lastError = null;
    this.flushing = false;
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.items = [];
        this.dead = [];
        return;
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      this.items = Array.isArray(parsed?.items) ? parsed.items : [];
      this.dead = Array.isArray(parsed?.dead) ? parsed.dead : [];
    } catch (err) {
      // A corrupt outbox must not kill the agent: keep the file aside and
      // start empty (the orphaned file is preserved for manual inspection).
      this.lastError = `outbox_load_failed: ${err?.message || err}`;
      try {
        fs.renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
      } catch { /* ignore */ }
      this.items = [];
      this.dead = [];
    }
  }

  // Atomic persist: write tmp in the same dir, fsync, rename over the file.
  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ items: this.items, dead: this.dead }, null, 2), "utf8");
    const fd = fs.openSync(tmp, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.filePath);
    try { fs.chmodSync(this.filePath, 0o600); } catch { /* best-effort */ }
  }

  get pendingCount() {
    return this.items.length;
  }

  get deadCount() {
    return this.dead.length;
  }

  enqueue(event) {
    const item = {
      id: event?.provider_message_id || `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      event,
      attempts: 0,
      next_retry_at: 0,
      last_error: null,
      enqueued_at: new Date().toISOString(),
    };
    this.items.push(item);
    try { this.save(); } catch (err) { this.lastError = `outbox_save_failed: ${err?.message || err}`; }
    return item;
  }

  // Deliver every due item, oldest first. Returns { delivered, failed, dead }.
  // A 4xx from the backend (other than 429) means the payload itself is bad
  // — retrying it forever would never help, so it still counts attempts and
  // eventually moves to `dead` instead of looping.
  async flush() {
    if (this.flushing) return { delivered: 0, failed: 0, dead: 0, skipped: true };
    this.flushing = true;
    const result = { delivered: 0, failed: 0, dead: 0 };
    try {
      const now = Date.now();
      const due = this.items.filter((i) => (i.next_retry_at || 0) <= now);
      for (const item of due) {
        let outcome;
        try {
          outcome = await this.postEvent(item.event);
        } catch (err) {
          outcome = { ok: false, error: err?.message || String(err) };
        }
        if (outcome?.ok) {
          this.items = this.items.filter((i) => i !== item);
          result.delivered += 1;
          continue;
        }
        item.attempts += 1;
        item.last_error = String(outcome?.error || outcome?.message || `http_${outcome?.status || "?"}`);
        this.lastError = item.last_error;
        if (this.onError) { try { this.onError(item); } catch { /* ignore */ } }
        if (item.attempts >= this.maxAttempts) {
          this.items = this.items.filter((i) => i !== item);
          this.dead.push({ ...item, dead_at: new Date().toISOString() });
          result.dead += 1;
        } else {
          item.next_retry_at = Date.now() + computeBackoffDelay(item.attempts);
          result.failed += 1;
        }
      }
      try { this.save(); } catch (err) { this.lastError = `outbox_save_failed: ${err?.message || err}`; }
    } finally {
      this.flushing = false;
    }
    return result;
  }
}
