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
// Registration-refusal circuit breaker (2026-12-12)
// ---------------------------------------------------------------------------
// A close BEFORE any QR/open with 428 (connectionClosed, bare transport
// drop — Baileys socket.js ws.on('close')) or 403 means WhatsApp refused
// the registration handshake itself. QR generation is pre-account (the
// registration payload carries no phone number), so this is identity/IP
// refusal, never the account's linked-device limit. Retrying every
// 2s..60s forever can only sustain an IP rate limit, so pre-QR refusals
// back off much harder (30s doubling, 15min cap) and auto-retry stops
// after REGISTRATION_REFUSAL_MAX_ATTEMPTS until a human presses Connect.
export const REGISTRATION_REFUSAL_CODES = [428, 403];
export const REGISTRATION_REFUSAL_BASE_MS = 30000;
export const REGISTRATION_REFUSAL_CAP_MS = 15 * 60 * 1000;
export const REGISTRATION_REFUSAL_MAX_ATTEMPTS = 6;

export function isRegistrationRefusal(statusCode, sawQrOrOpen) {
  return !sawQrOrOpen && REGISTRATION_REFUSAL_CODES.includes(Number(statusCode));
}

export function registrationRefusalDelay(attempt, opts = {}) {
  return computeBackoffDelay(attempt, {
    baseMs: REGISTRATION_REFUSAL_BASE_MS,
    capMs: REGISTRATION_REFUSAL_CAP_MS,
    ...opts,
  });
}

export function shouldStopRegistrationRetry(consecutiveRefusals) {
  return Number(consecutiveRefusals) >= REGISTRATION_REFUSAL_MAX_ATTEMPTS;
}

// 428 is a bare transport close with no error stanza: it proves the
// connection ended before a QR was issued, NOT that WhatsApp definitively
// refused registration (identity rejection, throttling and transport
// failure all look the same). Copy must not assert a proven refusal.
export const REGISTRATION_REFUSED_MESSAGE =
  "The WhatsApp connection closed before a QR code could be generated, and automatic retries have " +
  "stopped so repeated attempts do not make a possible rate limit worse. Wait at least 15-30 minutes, " +
  "check the phone's WhatsApp > Linked devices (remove stale sessions; max 4 companion devices), " +
  "then press Connect once. If it still fails, try a different network.";

// ---------------------------------------------------------------------------
// Platform browser identity (2026-12-12)
// ---------------------------------------------------------------------------
// Baileys getWebInfo() maps the browser tuple's OS to a webSubPlatform
// (Windows -> WIN_HYBRID, Mac OS -> DARWIN, Ubuntu -> WEB_BROWSER) and only
// advertises the desktop sub-platform when syncFullHistory is on AND
// browser[1] === 'Desktop'. Desktop-class devices receive deep history;
// browser-class (Chrome) devices receive a shallow recent window.
//
// Measured 2026-12-12: macOS "Desktop" (DARWIN) is terminated pre-QR
// (428) deterministically, even in a VM with fresh auth. Windows
// "Desktop" (WIN_HYBRID) generates QR in the VM and is platform-correct
// on the Windows shop PC, but also 428s on Malik's Mac — identity/host
// mismatch and/or rate limiting. So identity follows the host platform:
//   win32  -> windows Desktop (shop PC; deep history)
//   darwin -> macOS Chrome    (links; shallow-history trade-off)
//   linux  -> ubuntu Desktop  (desktop tuple; sub-platform WEB_BROWSER
//                              in Baileys 7.1.1, history depth unproven)
//   other  -> windows Desktop (default)
// KAROBAR_WHATSAPP_BROWSER overrides for diagnostics. Identity applies at
// registration; changing it never forces an existing linked session to
// re-link.
export const WHATSAPP_BROWSER_KEYS = Object.freeze([
  "windows-desktop",
  "macos-chrome",
  "macos-desktop",
  "windows-chrome",
  "ubuntu-desktop",
]);

const BROWSER_KEY_BUILDERS = Object.freeze({
  "windows-desktop": (Browsers) => Browsers.windows("Desktop"),
  "macos-chrome": (Browsers) => Browsers.macOS("Chrome"),
  "macos-desktop": (Browsers) => Browsers.macOS("Desktop"),
  "windows-chrome": (Browsers) => Browsers.windows("Chrome"),
  "ubuntu-desktop": (Browsers) => Browsers.ubuntu("Desktop"),
});

export function defaultBrowserKeyForPlatform(platform) {
  if (platform === "win32") return "windows-desktop";
  if (platform === "darwin") return "macos-chrome";
  if (platform === "linux") return "ubuntu-desktop";
  return "windows-desktop";
}

// Resolve the identity. `browsers` is Baileys' Browsers map (injected so
// tests can use a fake). Returns the tuple plus provenance; an invalid
// override is reported (caller logs it) and the platform default is used.
export function resolveWhatsAppBrowser({ platform, override, browsers } = {}) {
  const rawOverride = String(override || "").trim().toLowerCase();
  let key = defaultBrowserKeyForPlatform(platform);
  let source = "platform";
  let invalidOverride = null;
  if (rawOverride) {
    if (WHATSAPP_BROWSER_KEYS.includes(rawOverride)) {
      key = rawOverride;
      source = "env_override";
    } else {
      invalidOverride = rawOverride.slice(0, 64);
    }
  }
  let tuple = null;
  try {
    tuple = BROWSER_KEY_BUILDERS[key](browsers);
  } catch {
    // A Baileys build without this tuple (e.g. no ubuntu): fall back to
    // the proven windows Desktop rather than failing to start.
    key = "windows-desktop";
    source = "fallback";
    tuple = browsers.windows("Desktop");
  }
  return {
    key,
    tuple: Array.isArray(tuple) ? [...tuple] : tuple,
    source,
    invalid_override: invalidOverride,
    platform: platform || null,
    // Desktop tuple = desktop-class registration (deep history where the
    // sub-platform supports it); Chrome tuple = browser-class (shallow).
    history_class: key.endsWith("-desktop") ? "desktop" : "browser",
  };
}

// ---------------------------------------------------------------------------
// Persistent registration circuit breaker (2026-12-12)
// ---------------------------------------------------------------------------
// Refusal count + cooldown survive sidecar restarts (an in-memory counter
// let every app restart reset the hammer). Manual Connect does not reset
// during an active cooldown; only a QR/open resets. Auth is never cleared
// on 428. State file lives in agent storage, 0600, atomic tmp+rename.
export function emptyBreakerState() {
  return { refusals: 0, cooldown_until: null, last_refusal_at: null, updated_at: null };
}

export function normalizeBreakerState(raw) {
  const refusals = Math.max(0, Math.floor(Number(raw?.refusals) || 0));
  const cooldownUntil = raw?.cooldown_until && Number.isFinite(Date.parse(raw.cooldown_until))
    ? new Date(Date.parse(raw.cooldown_until)).toISOString()
    : null;
  return {
    refusals,
    cooldown_until: cooldownUntil,
    last_refusal_at: raw?.last_refusal_at || null,
    updated_at: raw?.updated_at || null,
  };
}

export function breakerCooldownRemainingMs(state, now = Date.now()) {
  const until = state?.cooldown_until ? Date.parse(state.cooldown_until) : NaN;
  if (!Number.isFinite(until)) return 0;
  return Math.max(0, until - now);
}

export function isBreakerCoolingDown(state, now = Date.now()) {
  return breakerCooldownRemainingMs(state, now) > 0;
}

// Record one pre-QR refusal. Returns { state, delayMs, stopped } —
// stopped means auto-retry must not be scheduled (manual attempt allowed
// only after the cooldown expires).
export function recordRegistrationRefusal(state, { now = Date.now(), jitter = undefined, random = undefined } = {}) {
  const prev = normalizeBreakerState(state);
  const refusals = prev.refusals + 1;
  const delayMs = registrationRefusalDelay(refusals - 1, {
    ...(jitter !== undefined ? { jitter } : {}),
    ...(random !== undefined ? { random } : {}),
  });
  const next = {
    refusals,
    cooldown_until: new Date(now + delayMs).toISOString(),
    last_refusal_at: new Date(now).toISOString(),
    updated_at: new Date(now).toISOString(),
  };
  return { state: next, delayMs, stopped: shouldStopRegistrationRetry(refusals) };
}

export function resetBreakerState(now = Date.now()) {
  return { ...emptyBreakerState(), updated_at: new Date(now).toISOString() };
}

export function loadBreakerState(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return emptyBreakerState();
    return normalizeBreakerState(JSON.parse(fs.readFileSync(filePath, "utf8")));
  } catch {
    return emptyBreakerState();
  }
}

export function saveBreakerState(filePath, state) {
  const normalized = normalizeBreakerState(state);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), { encoding: "utf8", mode: 0o600 });
  const fd = fs.openSync(tmp, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch { /* best-effort */ }
  return normalized;
}

// ---------------------------------------------------------------------------
// Socket generation guard (2026-12-12)
// ---------------------------------------------------------------------------
// Every socket gets a generation; handlers captured by an obsolete socket
// must not mutate shared state (late close/creds events from a replaced
// socket previously referenced the mutable global `sock`).
export function createGenerationGuard() {
  let generation = 0;
  return {
    next() { generation += 1; return generation; },
    isCurrent(gen) { return gen === generation; },
    current() { return generation; },
  };
}

// ---------------------------------------------------------------------------
// Registration diagnostics (2026-12-12)
// ---------------------------------------------------------------------------
// One structured record per registration attempt, surfaced in /status and
// logged as JSON. No secrets: no QR content, keys, pairing codes, proxy
// credentials or phone numbers — identity/runtime/version facts only, so
// "stale sidecar process vs identity vs rate limit" is answerable from
// the status payload instead of guesswork.
export function buildRegistrationDiagnostics(fields = {}) {
  const startedAt = fields.started_at_ms ? Number(fields.started_at_ms) : null;
  const now = fields.now_ms ? Number(fields.now_ms) : Date.now();
  return {
    attempt_id: fields.attempt_id || null,
    socket_generation: fields.socket_generation ?? null,
    started_at: startedAt ? new Date(startedAt).toISOString() : null,
    elapsed_ms: startedAt ? Math.max(0, now - startedAt) : null,
    node_version: fields.node_version || null,
    electron_version: fields.electron_version || null,
    platform: fields.platform || null,
    arch: fields.arch || null,
    cwd: fields.cwd || null,
    baileys_version: fields.baileys_version || null,
    baileys_module_path: fields.baileys_module_path || null,
    browser_key: fields.browser_key || null,
    browser_tuple: Array.isArray(fields.browser_tuple) ? [...fields.browser_tuple] : null,
    browser_source: fields.browser_source || null,
    history_class: fields.history_class || null,
    sync_full_history: fields.sync_full_history ?? null,
    protocol_version: Array.isArray(fields.protocol_version) ? [...fields.protocol_version] : null,
    protocol_version_source: fields.protocol_version_source || null,
    protocol_version_fallback_reason: fields.protocol_version_fallback_reason || null,
    proxy_enabled: Boolean(fields.proxy_enabled),
    auth_registered: Boolean(fields.auth_registered),
    qr_seen: Boolean(fields.qr_seen),
    opened: Boolean(fields.opened),
    saw_qr_or_open: Boolean(fields.saw_qr_or_open),
    close_code: fields.close_code ?? null,
    close_classification: fields.close_classification || null,
    time_to_close_ms: fields.time_to_close_ms ?? null,
    registration_refusals: fields.registration_refusals ?? null,
    cooldown_until: fields.cooldown_until || null,
  };
}

// A pre-QR 428/403 close is classified, not asserted: the payload cannot
// distinguish identity rejection, throttling or transport failure.
export function classifyConnectionClose(statusCode, sawQrOrOpen) {
  if (isRegistrationRefusal(statusCode, sawQrOrOpen)) return "pre_qr_connection_closed";
  if (Number(statusCode) === 401) return "logged_out";
  if (sawQrOrOpen) return "post_qr_or_open_close";
  return "connection_closed";
}

// ---------------------------------------------------------------------------
// Pairing-code linking fallback (2026-12-12)
// ---------------------------------------------------------------------------
// "Link with phone number instead": Baileys requestPairingCode sends a
// companion_hello over the same registration socket (different server path
// than QR scan) and returns an 8-char code the user types on the phone.
// Identity is the platform-resolved browser identity + syncFullHistory
// (desktop-class on Windows). The code is short-lived and
// single-purpose: shown in the UI only, never logged in full.
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIRING_REQUEST_MIN_INTERVAL_MS = 60 * 1000;

// Normalise a user-typed number to international digits for pairing.
// Pakistani forms: 03xx / +92 3xx / 0092 3xx / bare 3xx -> 923xx.
// Landlines and malformed numbers are refused with a plain message —
// pairing a landline can never succeed and only burns registration attempts.
export function normalizePairingPhone(raw) {
  let digits = String(raw || "").replace(/\D+/g, "");
  if (!digits) {
    return { ok: false, message: "Enter your WhatsApp mobile number first (e.g. 0300-1234567)." };
  }
  if (digits.startsWith("0092")) digits = digits.slice(2);
  if (digits.startsWith("92")) {
    if (/^923\d{9}$/.test(digits)) return { ok: true, phone: digits };
    return { ok: false, message: "That looks like a landline or an incomplete number. Enter the mobile number WhatsApp is registered on (e.g. 0300-1234567)." };
  }
  if (digits.startsWith("0")) {
    if (/^03\d{9}$/.test(digits)) return { ok: true, phone: `92${digits.slice(1)}` };
    return { ok: false, message: "That looks like a landline. Enter the mobile number WhatsApp is registered on (e.g. 0300-1234567)." };
  }
  if (/^3\d{9}$/.test(digits)) return { ok: true, phone: `92${digits}` };
  // Other international mobile: country code + subscriber, 8-15 digits total.
  if (/^[1-9]\d{7,14}$/.test(digits)) return { ok: true, phone: digits };
  return { ok: false, message: "Enter a valid WhatsApp mobile number with country code (e.g. 0300-1234567 or +92 300 1234567)." };
}

export function formatPairingCode(code) {
  const clean = String(code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  return clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
}

// Log-safe form: first 2 chars only, e.g. "AB**-****".
export function redactPairingCode(code) {
  const clean = String(code || "").replace(/[^A-Za-z0-9]/g, "");
  return clean.length >= 2 ? `${clean.slice(0, 2)}**-****` : "****-****";
}

// Gate a pairing-code request. Attempts count toward the registration
// circuit breaker (a 428 close during the attempt increments refusals via
// the connection handler); once the breaker has stopped auto-retry, pairing
// requests are refused too — no hammering a rate limit through a side door.
// A minimum interval between requests stops code-spam (each new code
// invalidates the previous one on WhatsApp's side).
export function decidePairingRequest({
  status,
  registered = false,
  registrationRefusals = 0,
  breakerCooldownUntil = null,
  lastRequestAt = 0,
  now = Date.now(),
} = {}) {
  if (status === "connected") {
    return { allow: false, code: "already_connected", httpStatus: 200, message: "WhatsApp is already connected." };
  }
  if (registered) {
    return {
      allow: false,
      code: "already_registered",
      httpStatus: 422,
      message: "A WhatsApp session is already saved on this PC. Unlink/disconnect first, then link with a pairing code.",
    };
  }
  if (shouldStopRegistrationRetry(registrationRefusals)) {
    return { allow: false, code: "registration_refused", httpStatus: 429, message: REGISTRATION_REFUSED_MESSAGE };
  }
  const breakerRemainingMs = breakerCooldownRemainingMs({ cooldown_until: breakerCooldownUntil }, now);
  if (breakerRemainingMs > 0) {
    const retryAfterSeconds = Math.ceil(breakerRemainingMs / 1000);
    return {
      allow: false,
      code: "registration_cooldown",
      httpStatus: 429,
      retryAfterSeconds,
      message: `The WhatsApp connection closed before linking could start. Wait ${retryAfterSeconds} second(s) before trying again — repeated attempts can trigger a rate limit.`,
    };
  }
  const sinceLast = now - Number(lastRequestAt || 0);
  if (lastRequestAt && sinceLast < PAIRING_REQUEST_MIN_INTERVAL_MS) {
    const retryAfterSeconds = Math.ceil((PAIRING_REQUEST_MIN_INTERVAL_MS - sinceLast) / 1000);
    return {
      allow: false,
      code: "pairing_cooldown",
      httpStatus: 429,
      retryAfterSeconds,
      message: `A pairing code was just requested. Wait ${retryAfterSeconds} second(s) before requesting another — repeated attempts can trigger a WhatsApp rate limit.`,
    };
  }
  return { allow: true };
}

// Full disconnect detail for /status + logs. Baileys Boom errors may carry
// `data` (stream-error attrs) and output.payload; a bare 428 transport
// close carries neither — that absence is itself the distinguishing signal
// (no error stanza = identity/IP refusal, not an account-level rejection).
export function describeDisconnect(error) {
  if (!error) return { code: null, message: "Connection closed", data: null };
  const code = error?.output?.statusCode ?? error?.statusCode ?? null;
  let data = null;
  try {
    const raw = error?.data ?? error?.output?.payload ?? null;
    if (raw != null) data = JSON.stringify(raw).slice(0, 300);
  } catch { data = null; }
  return {
    code: code == null ? null : Number(code),
    message: String(error?.message || "Connection closed").slice(0, 200),
    data,
  };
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

// Unwrap ephemeral / view-once containers to the inner message content.
// Baileys nests view-once inside ephemeral when both apply, so unwrap in a
// loop. The inner content carries the caption, the media keys and the
// gifPlayback flag — without this, view-once and disappearing messages
// look like empty protocol frames (hasMedia false, no caption).
export function unwrapMessageContent(wamessage) {
  let content = wamessage?.message || {};
  for (let i = 0; i < 4; i += 1) {
    const inner =
      content.ephemeralMessage?.message ||
      content.viewOnceMessage?.message ||
      content.viewOnceMessageV2?.message;
    if (!inner) break;
    content = inner;
  }
  return content;
}

export function extractMessageText(wamessage) {
  const content = unwrapMessageContent(wamessage);
  if (typeof content.conversation === "string" && content.conversation) return content.conversation;
  if (typeof content.extendedTextMessage?.text === "string" && content.extendedTextMessage.text) {
    return content.extendedTextMessage.text;
  }
  // Media captions carry the human text for image/video/document messages.
  for (const key of ["imageMessage", "videoMessage", "documentMessage"]) {
    const caption = content[key]?.caption;
    if (typeof caption === "string" && caption) return caption;
  }
  // Non-text content that still IS a message the customer sent
  // (2026-12-12 live-inbound audit): location/contact/poll/buttons/list/
  // template/interactive/order messages have no conversation/caption, so
  // they extracted to "" and handleUpsertMessage dropped them as
  // no_content — the chat simply never showed them. Extract their human
  // text, or a bracketed placeholder, so the row always stores.
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
  const loc = content.locationMessage || content.liveLocationMessage;
  if (loc) {
    const label = str(loc.name) || str(loc.address);
    const coords = [loc.degreesLatitude, loc.degreesLongitude]
      .filter((n) => typeof n === "number" && Number.isFinite(n)).join(", ");
    return label ? `[Location] ${label}` : coords ? `[Location] ${coords}` : "[Location]";
  }
  if (content.contactMessage) {
    const name = str(content.contactMessage.displayName);
    return name ? `[Contact] ${name}` : "[Contact]";
  }
  if (content.contactsArrayMessage) return "[Contacts]";
  if (content.pollCreationMessage) {
    const q = str(content.pollCreationMessage.name);
    return q ? `[Poll] ${q}` : "[Poll]";
  }
  if (content.pollUpdateMessage) return "[Poll vote]";
  const rich =
    str(content.buttonsMessage?.contentText) ||
    str(content.listMessage?.description) || str(content.listMessage?.title) ||
    str(content.templateMessage?.hydratedTemplate?.hydratedContentText) ||
    str(content.templateMessage?.hydratedFourRowTemplate?.hydratedContentText) ||
    str(content.interactiveMessage?.body?.text) ||
    str(content.buttonsResponseMessage?.selectedDisplayText) ||
    str(content.listResponseMessage?.title) ||
    str(content.templateButtonReplyMessage?.selectedDisplayText) ||
    str(content.orderMessage?.message) ||
    str(content.productMessage?.product?.title) ||
    str(content.invoiceMessage?.note) ||
    str(content.requestPaymentMessage?.noteMessage?.extendedTextMessage?.text);
  if (rich) return rich;
  for (const key of ["buttonsMessage", "listMessage", "templateMessage",
    "interactiveMessage", "orderMessage", "productMessage",
    "paymentInviteMessage", "requestPaymentMessage", "sendPaymentMessage",
    "invoiceMessage", "groupInviteMessage", "stickerMessage",
    "audioMessage", "reactionMessage"]) {
    if (content[key]) return `[${key.replace(/Message$/, "")}]`;
  }
  return "";
}

// Race a promise against a deadline. The inbound path awaits media and
// profile-photo downloads BEFORE enqueueing the message event, and
// neither Baileys' profilePictureUrl nor a bare fetch() has a deadline
// of its own — one hung CDN request silently swallowed that message
// (never enqueued, never dead-lettered, nothing in /status). Every
// pre-enqueue await now goes through a timeout.
export function withTimeout(promise, ms, label = "operation") {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}_timeout_${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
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
  const content = unwrapMessageContent(wamessage);
  for (const key of TYPE_KEYS) {
    if (content[key]) {
      if (key === "conversation" || key === "extendedTextMessage") return "text";
      if (key === "stickerMessage") return "sticker";
      // WhatsApp GIFs are videoMessage with gifPlayback — they render as
      // looping silent clips, not as videos with controls, so they get
      // their own type (server MESSAGE_TYPES + thread renderer agree).
      if (key === "videoMessage" && content[key]?.gifPlayback) return "gif";
      return key.replace(/Message$/, "");
    }
  }
  return "other";
}

export function hasMedia(wamessage) {
  const content = unwrapMessageContent(wamessage);
  return Boolean(
    content.imageMessage || content.videoMessage || content.audioMessage || content.documentMessage || content.stickerMessage,
  );
}

// ---------------------------------------------------------------------------
// Media limits (audit §11.8: size + type allow-list, never execute)
// ---------------------------------------------------------------------------
export const MAX_MEDIA_BYTES = 16 * 1024 * 1024; // 16 MB — abort the stream over this

// MIME allow-list -> file extension. Anything else is rejected with a reason.
// Covers everything WhatsApp itself allows as inbound media: images
// (incl. GIF), video (mp4/3gpp), audio/voice notes (ogg opus, mp3, m4a,
// aac, amr) and documents (pdf + the Office/text/zip files shops actually
// receive as price lists and invoices). The server keeps a mirror of this
// list in server/src/routes/whatsapp.js — keep the two in sync.
export const ALLOWED_MEDIA_MIME = Object.freeze({
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "text/plain": "txt",
  "text/csv": "csv",
  "application/zip": "zip",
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
// Contact profile photos (2026-12-08, popup-notification-panel).
//
// WhatsApp profile-picture URLs are signed CDN URLs that expire/rotate —
// storing one rots the avatar silently, and it would leak a WhatsApp token
// to the browser. So the sidecar (the only place with the Baileys socket)
// downloads the picture once into the storage media dir and only the
// relative path (same shape as media_path) ever travels to the server,
// which serves the file through its own authenticated route. The browser
// only ever sees the app's own /api/whatsapp/contacts/:phone/photo URL.
//
// Path shape: media/profiles/<digits>.<jpg|png|webp> — validated on both
// ends; anything else is rejected, never trusted.
// ---------------------------------------------------------------------------
export const PROFILE_PHOTO_MAX_BYTES = 512 * 1024; // 512 KB — a profile picture is small
export const PROFILE_PHOTO_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // re-fetch at most weekly
const PROFILE_PHOTO_EXT_BY_MIME = Object.freeze({
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
});

export function profilePhotoPath(phone, ext = "jpg") {
  const digits = String(phone || "").replace(/\D+/g, "");
  if (!digits) return null;
  const cleanExt = PROFILE_PHOTO_EXT_BY_MIME[`image/${ext}`] || String(ext || "jpg").replace(/[^a-z0-9]/gi, "").slice(0, 8) || "jpg";
  return `media/profiles/${digits}.${cleanExt}`;
}

export function isValidProfilePhotoPath(p) {
  return /^media\/profiles\/\d{1,32}\.(jpg|jpeg|png|webp)$/.test(String(p || ""));
}

// Best-effort profile-picture fetch. Returns { profile_photo_path } on
// success or { profile_photo_path: null, reason } on ANY failure — callers
// must never let a photo failure break the message event. `sock` is the
// Baileys socket (only profilePictureUrl is used); `fetchImpl` defaults to
// the global fetch and is injectable in tests. A fresh-enough file on disk
// is reused without a network call unless `force` is set (the on-demand
// refresh path). `mediaDir` is the sidecar's storage media dir.
export async function downloadProfilePhoto({ sock, phone, mediaDir, fetchImpl = fetch, force = false } = {}) {
  const digits = String(phone || "").replace(/\D+/g, "");
  if (!digits) return { profile_photo_path: null, reason: "no_phone" };
  if (!sock || typeof sock.profilePictureUrl !== "function") {
    return { profile_photo_path: null, reason: "no_socket" };
  }
  if (!mediaDir) return { profile_photo_path: null, reason: "no_media_dir" };
  const dir = path.join(mediaDir, "profiles");
  // Cache: a photo fetched within the last 7 days is reused (unless the
  // caller forced a refresh) — one network call per contact per week, not
  // one per inbound message.
  if (!force) {
    try {
      for (const ext of ["jpg", "jpeg", "png", "webp"]) {
        const existing = path.join(dir, `${digits}.${ext}`);
        const stat = fs.statSync(existing);
        if (Date.now() - stat.mtimeMs < PROFILE_PHOTO_MAX_AGE_MS) {
          return { profile_photo_path: `media/profiles/${digits}.${ext}`, reason: null, cached: true };
        }
      }
    } catch { /* no fresh file — fetch below */ }
  }
  let url;
  try {
    url = await withTimeout(sock.profilePictureUrl(`${digits}@s.whatsapp.net`), 8000, "profile_picture_url");
  } catch (err) {
    // Non-existent number, hidden photo (privacy), or a Baileys error —
    // all are ordinary, none may break the message.
    return { profile_photo_path: null, reason: `profile_url_failed:${String(err?.message || err).slice(0, 80)}` };
  }
  if (!url || typeof url !== "string") {
    return { profile_photo_path: null, reason: "no_profile_photo" };
  }
  let resp;
  try {
    resp = await withTimeout(fetchImpl(url), 8000, "profile_photo_fetch");
  } catch (err) {
    return { profile_photo_path: null, reason: `photo_download_failed:${String(err?.message || err).slice(0, 80)}` };
  }
  if (!resp || !resp.ok) {
    return { profile_photo_path: null, reason: `photo_http_${resp?.status || "?"}` };
  }
  const mime = String(resp.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
  const ext = PROFILE_PHOTO_EXT_BY_MIME[mime];
  if (!ext) return { profile_photo_path: null, reason: `disallowed_photo_mime:${mime || "unknown"}` };
  let buffer;
  try {
    const ab = await resp.arrayBuffer();
    buffer = Buffer.from(ab);
  } catch (err) {
    return { profile_photo_path: null, reason: `photo_read_failed:${String(err?.message || err).slice(0, 80)}` };
  }
  if (buffer.length === 0 || buffer.length > PROFILE_PHOTO_MAX_BYTES) {
    return { profile_photo_path: null, reason: "photo_too_large_or_empty" };
  }
  const relPath = `media/profiles/${digits}.${ext}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const fullPath = path.join(dir, `${digits}.${ext}`);
    fs.writeFileSync(fullPath, buffer, { mode: 0o600 });
    try { fs.chmodSync(fullPath, 0o600); } catch { /* best-effort */ }
    // A re-fetch that changed format (jpg -> png) leaves a stale sibling;
    // remove the other extensions so the cache check above never finds the
    // old one first.
    for (const other of ["jpg", "jpeg", "png", "webp"]) {
      if (other !== ext) { try { fs.unlinkSync(path.join(dir, `${digits}.${other}`)); } catch { /* absent */ } }
    }
  } catch (err) {
    return { profile_photo_path: null, reason: `photo_save_failed:${String(err?.message || err).slice(0, 80)}` };
  }
  return { profile_photo_path: relPath, reason: null };
}

// ---------------------------------------------------------------------------
// History sync (2026-12-09, link-time sync): when WhatsApp is linked, Baileys
// fires `messaging-history.set` with the phone's chats/contacts/messages
// (see NOTES.md §0 for the Baileys 7.1.1 research). The sidecar forwards
// those in ONE batched POST per chunk to the server's /agent/history-sync
// endpoint — never through the one-by-one outbox. Caps are enforced HERE,
// in the sidecar, before sending: the phone's RECENT volume is unbounded
// from our side, and the shop's working set is far smaller than these
// bounds (a 2000-row bulk insert is fast; the conversations list itself
// caps at 100).
// ---------------------------------------------------------------------------
// Raised 2026-12-11 (Lane B sync completeness, Malik: "pull all messages
// like whatsapp web does"): the old 100/50/2000/500 caps were OURS, not
// WhatsApp's — a busy shop chat easily holds >50 messages and the phone
// may hand over far more at link time. The new bounds still protect the
// PC (one 10k-row INSERT IGNORE batch is fast; the conversations list
// caps at 500) while keeping effectively the whole working set WhatsApp
// Web would show. Anything beyond is dropped oldest-first, never stored.
export const MAX_HISTORY_CHATS = 500; // most recent by conversationTimestamp
export const MAX_HISTORY_MESSAGES_PER_CHAT = 200; // most recent per chat
export const MAX_HISTORY_MESSAGES_TOTAL = 10000; // most recent overall
export const MAX_HISTORY_CONTACTS = 2000;

// History media (2026-12-11): historical photos/voice/documents ARE
// downloaded now, but paced and bounded so a link-time sync can never
// hammer WhatsApp's media hosts or the shop PC: at most this many files
// per sidecar run, one at a time with a delay between, and only for
// messages younger than the age limit (WhatsApp's servers drop the
// encrypted blob after delivery / a few weeks; older keys almost always
// 404/410, and we deliberately do NOT ask the sender's phone to re-upload
// for history rows — that would bother customers for old media).
export const MAX_HISTORY_MEDIA_PER_RUN = 200;
export const HISTORY_MEDIA_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const HISTORY_MEDIA_PACE_MS = 700;
export const MAX_HISTORY_PROFILE_PHOTOS_PER_RUN = 100;

export function historyMediaEligible(messageTimestampSec, nowMs = Date.now()) {
  const ts = Number(messageTimestampSec) || 0;
  if (!ts) return false;
  const ageMs = nowMs - ts * 1000;
  return ageMs >= -5 * 60 * 1000 && ageMs <= HISTORY_MEDIA_MAX_AGE_MS;
}

// On-demand older-history fetch (fetchMessageHistory): one page at a
// time, hard-clamped — a single user tap must never become a bulk scrape.
export const ON_DEMAND_PAGE_SIZE = 50;
export function clampOnDemandCount(count) {
  const n = Math.floor(Number(count) || ON_DEMAND_PAGE_SIZE);
  return Math.max(1, Math.min(ON_DEMAND_PAGE_SIZE, n));
}

// messages.upsert type -> stored source. "notify" is a live arrival;
// "append" is WhatsApp delivering messages that arrived while this
// device was offline (or a retry/placeholder resend) — those are real
// messages and must be stored, but they are NOT fresh: source='offline'
// keeps them out of the source=live toast/desktop-notification fetch, so
// reconnecting after a weekend never fires a toast storm for old chats.
export function sourceForUpsertType(type) {
  return type === 'append' ? 'offline' : 'live';
}

// App-state (Syncd) chat update -> the chat-state row the server stores.
// Baileys emits chats.update for archive/pin/mute/mark-read actions taken
// on the phone (or another linked device); fields absent from the update
// stay undefined here so the server only touches what actually changed.
// unreadCount: 0 = read on phone, -1 = explicitly marked unread, >0 =
// count from a chat upsert. Groups/broadcast/status resolve to null.
export function chatStateFromUpdate(update, lidMap) {
  if (!update || typeof update !== 'object') return null;
  const id = String(update.id || '');
  if (!id || isGroupJid(id) || isBroadcastJid(id) || isStatusJid(id)) return null;
  let phone = '';
  if (update.pnJid) phone = extractPhoneFromJid(update.pnJid);
  else if (isLidJid(id)) phone = lidMap?.get(extractPhoneFromJid(id)) || '';
  else phone = extractPhoneFromJid(id);
  if (!phone) return null;
  const state = { phone, remote_jid: id };
  if (typeof update.archived === 'boolean') state.archived = update.archived;
  if (update.pinned !== undefined) {
    const pinned = Number(update.pinned) || 0;
    state.pinned_at = pinned > 0 ? Math.floor(pinned > 1e12 ? pinned / 1000 : pinned) : null;
  }
  if (update.muteEndTime !== undefined) {
    const mute = Number(update.muteEndTime) || 0;
    state.mute_end_time = mute > 0 ? Math.floor(mute > 1e12 ? mute / 1000 : mute) : null;
  }
  if (update.unreadCount !== undefined && update.unreadCount !== null) {
    const n = Math.floor(Number(update.unreadCount));
    if (Number.isFinite(n)) state.unread_count = n;
  }
  const name = [update.displayName, update.name, update.username]
    .find((v) => typeof v === 'string' && v.trim());
  if (name) state.name = name.trim().slice(0, 255);
  // A bare id with no state fields carries nothing worth a round-trip.
  if (Object.keys(state).length <= 2) return null;
  return state;
}

// Read receipts (2026-12-12, unread badge fix): opening a thread in the
// app must tell the PHONE the chat was read — otherwise the phone keeps
// its unread count and the next chats.update / history sync resurrects
// the badge the user just cleared. The server sends the newest inbound
// keys it stored ({ remote_jid, provider_message_id, message_timestamp },
// snake_case; camelCase accepted too) and this normalises them into
// Baileys WAMessageKeys for sock.readMessages plus the single newest
// MinimalMessage for sock.chatModify({ markRead: true, lastMessages }).
// Pure + defensive: anything malformed is dropped, never thrown — a bad
// key must not crash the sidecar or block the read. Caps at 50 keys
// (the server already sends at most 50, newest first).
export const MAX_READ_RECEIPT_KEYS = 50;

export function normalizeReadMessageKeys(input) {
  const list = Array.isArray(input) ? input : [];
  const seen = new Set();
  const keys = [];
  for (const raw of list) {
    if (keys.length >= MAX_READ_RECEIPT_KEYS) break;
    if (!raw || typeof raw !== 'object') continue;
    const remoteJid = String(raw.remote_jid ?? raw.remoteJid ?? '').trim();
    const id = String(raw.provider_message_id ?? raw.id ?? '').trim();
    if (!/^\d+@(lid|s\.whatsapp\.net)$/.test(remoteJid)) continue;
    if (!id || id.length > 128) continue;
    const dedupe = `${remoteJid}\n${id}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    let ts = Number(raw.message_timestamp ?? raw.messageTimestamp ?? 0);
    if (!Number.isFinite(ts) || ts <= 0) ts = 0;
    else if (ts > 1e12) ts = Math.floor(ts / 1000); // ms -> unix seconds
    else ts = Math.floor(ts);
    keys.push({ remoteJid, id, fromMe: false, messageTimestamp: ts });
  }
  return keys;
}

// The chatModify markRead payload for the normalised keys: lastMessages
// carries ONLY the newest key (Baileys' getMessageRange derives the
// range from the list; a single newest message is unambiguous), or null
// when there is nothing valid to mark. jid is that newest key's
// remoteJid — the chat the phone should clear (LID chats keep their
// @lid JID, exactly as the messages arrived).
export function buildMarkReadModification(keys) {
  const list = (Array.isArray(keys) ? keys : []).filter(
    (k) => k && k.remoteJid && k.id && Number(k.messageTimestamp) > 0,
  );
  if (!list.length) return null;
  const newest = list.reduce((a, b) =>
    Number(b.messageTimestamp) > Number(a.messageTimestamp) ? b : a,
  );
  return {
    jid: newest.remoteJid,
    modification: {
      markRead: true,
      lastMessages: [
        {
          key: { remoteJid: newest.remoteJid, id: newest.id, fromMe: false },
          messageTimestamp: Number(newest.messageTimestamp),
        },
      ],
    },
  };
}

// Edited-message text from a messages.update payload: Baileys surfaces
// edits as update.message.editedMessage.message (a proto.IMessage) —
// reuse the normal text extraction on that inner content.
export function extractEditedText(update) {
  const inner = update?.update?.message?.editedMessage?.message;
  if (!inner) return null;
  const text = extractMessageText({ message: inner });
  return text || null;
}

export function isRevokeUpdate(update) {
  const u = update?.update || {};
  // WAMessageStubType.REVOKE = 1; Baileys sets message:null + stub type.
  return u.messageStubType === 1 || u.messageStubType === 'REVOKE';
}

// LID -> PN map from Baileys' `lidPnMappings` ({ lid, pn } JIDs): the
// lookup key/value are the DIGITS (not full JIDs) so both sides compare
// cleanly.
export function buildLidPnMap(lidPnMappings) {
  const map = new Map();
  for (const m of Array.isArray(lidPnMappings) ? lidPnMappings : []) {
    const lid = extractPhoneFromJid(m?.lid);
    const pn = extractPhoneFromJid(m?.pn);
    if (lid && pn && lid !== pn) map.set(lid, pn);
  }
  return map;
}

// The phone behind a history-sync chat (proto.IConversation): prefer the
// explicit PN JID, then the LID->PN mapping for a @lid chat id, then the id
// itself when it is a plain PN JID. Group/broadcast/status chats resolve
// to '' here — the caller skips them (the phone-keyed schema cannot
// represent group JIDs and replies would break).
export function resolveHistoryChatPhone(chat, lidMap) {
  if (!chat) return "";
  const id = String(chat.id || "");
  if (isGroupJid(id) || isBroadcastJid(id) || isStatusJid(id)) return "";
  if (chat.pnJid) return extractPhoneFromJid(chat.pnJid);
  const idDigits = extractPhoneFromJid(id);
  if (isLidJid(id) && lidMap?.get(idDigits)) return lidMap.get(idDigits);
  if (!isLidJid(id)) return idDigits;
  return "";
}

// The phone behind a history-sync contact: prefer phoneNumber, then pnJid,
// then the LID->PN mapping for a @lid id, then the id itself when it is a
// plain PN JID. A bare LID with no mapping resolves to '' (unresolvable —
// the server must not store LID digits as a phone when a mapping exists
// nowhere; the contact is skipped, never stored under a phantom number).
export function resolveHistoryContactPhone(contact, lidMap) {
  if (!contact) return "";
  if (contact.phoneNumber) return extractPhoneFromJid(contact.phoneNumber);
  if (contact.pnJid) return extractPhoneFromJid(contact.pnJid);
  const id = String(contact.id || "");
  const idDigits = extractPhoneFromJid(id);
  if (isLidJid(id)) return lidMap?.get(idDigits) || "";
  return idDigits;
}

// Contact display name, first non-empty wins: Baileys' processHistoryMessage
// already prefers displayName || name || username for chat-derived contacts;
// PUSH_NAME syncs carry notify only.
export function historyContactDisplayName(contact) {
  if (!contact) return null;
  for (const v of [contact.name, contact.notify, contact.verifiedName]) {
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 255);
  }
  return null;
}

function historyTs(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Cap a history batch to the constants above. Pure: inputs are plain
// arrays of sidecar-shaped rows (chats carry phone + conversation_timestamp,
// messages carry phone + message_timestamp + provider_message_id, contacts
// carry phone + display_name). Returns the capped arrays plus dropped
// counts — dropped rows are intentionally never synced, never retried.
// Chats: most recent first by conversationTimestamp. Messages: most recent
// per chat, then most recent overall. Contacts: first occurrence per phone
// wins (preferring one with a name), order otherwise preserved.
export function capHistoryBatch({ chats = [], contacts = [], messages = [] } = {}) {
  const sortedChats = [...chats]
    .filter((c) => c && c.phone)
    .sort((a, b) => historyTs(b.conversation_timestamp) - historyTs(a.conversation_timestamp));
  const keptChats = sortedChats.slice(0, MAX_HISTORY_CHATS);

  const seenContacts = new Map();
  for (const c of contacts || []) {
    if (!c || !c.phone) continue;
    const prev = seenContacts.get(c.phone);
    if (!prev) seenContacts.set(c.phone, c);
    else if (!prev.display_name && c.display_name) seenContacts.set(c.phone, c);
  }
  const allContacts = [...seenContacts.values()];
  const keptContacts = allContacts.slice(0, MAX_HISTORY_CONTACTS);

  const byChat = new Map();
  for (const m of messages || []) {
    if (!m || !m.provider_message_id || !m.phone) continue;
    if (!byChat.has(m.phone)) byChat.set(m.phone, new Map());
    // Same provider id twice (overlapping chunks): keep the first.
    if (!byChat.get(m.phone).has(m.provider_message_id)) {
      byChat.get(m.phone).set(m.provider_message_id, m);
    }
  }
  const perChat = [];
  for (const [, map] of byChat) {
    const sorted = [...map.values()].sort((a, b) => historyTs(b.message_timestamp) - historyTs(a.message_timestamp));
    perChat.push(...sorted.slice(0, MAX_HISTORY_MESSAGES_PER_CHAT));
  }
  perChat.sort((a, b) => historyTs(b.message_timestamp) - historyTs(a.message_timestamp));
  const keptMessages = perChat.slice(0, MAX_HISTORY_MESSAGES_TOTAL);

  const totalMessages = [...byChat.values()].reduce((n, m) => n + m.size, 0);
  return {
    chats: keptChats,
    contacts: keptContacts,
    messages: keptMessages,
    dropped: {
      chats: Math.max(0, sortedChats.length - keptChats.length),
      contacts: Math.max(0, allContacts.length - keptContacts.length),
      messages: Math.max(0, totalMessages - keptMessages.length),
    },
  };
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

  // Why events dead-lettered, grouped — surfaced in /status + Settings so
  // "6 events could not be delivered" is never a mystery count.
  deadSummary() {
    const byReason = new Map();
    for (const item of this.dead) {
      const type = item?.event?.event_type || "message";
      const reason = String(item?.last_error || "unknown").slice(0, 160);
      const key = `${type}: ${reason}`;
      byReason.set(key, (byReason.get(key) || 0) + 1);
    }
    return [...byReason.entries()].map(([reason, count]) => ({ reason, count }));
  }

  // Move dead events back to pending (attempts reset) — e.g. after a
  // backend validation fix. Returns how many were revived.
  reviveDead() {
    const n = this.dead.length;
    for (const item of this.dead) {
      const { dead_at, ...rest } = item;
      this.items.push({ ...rest, attempts: 0, next_retry_at: 0 });
    }
    this.dead = [];
    try { this.save(); } catch (err) { this.lastError = `outbox_save_failed: ${err?.message || err}`; }
    return n;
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
        // A 4xx (except 429) is a payload the backend will never accept
        // (validation) — retrying 10x only delays the dead-letter and
        // hides the reason. Dead-letter immediately with the reason kept.
        const status = Number(outcome?.status) || 0;
        if (status >= 400 && status < 500 && status !== 429) item.attempts = this.maxAttempts;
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
