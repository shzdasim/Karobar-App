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


// Card/button tap selection id (AI reply assistant product cards).
// Native-flow taps arrive as interactiveResponseMessage with a JSON
// params blob; legacy list/button/template taps carry their own id
// fields. Returns the raw selection id string or null.
export function extractSelectionId(wamessage) {
  const content = unwrapMessageContent(wamessage);
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const native = content.interactiveResponseMessage
    ?.nativeFlowResponseMessage;
  if (native?.paramsJson) {
    try {
      const parsed = JSON.parse(native.paramsJson);
      if (str(parsed?.id)) return str(parsed.id);
    } catch { /* malformed params: fall through */ }
  }
  return str(content.listResponseMessage?.singleSelectReply?.selectedRowId)
    || str(content.buttonsResponseMessage?.selectedButtonId)
    || str(content.templateButtonReplyMessage?.selectedId)
    || null;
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
    str(content.interactiveResponseMessage?.body?.text) ||
    str(content.orderMessage?.message) ||
    str(content.productMessage?.product?.title) ||
    str(content.invoiceMessage?.note) ||
    str(content.requestPaymentMessage?.noteMessage?.extendedTextMessage?.text);
  if (rich) return rich;
  for (const key of ["buttonsMessage", "listMessage", "templateMessage",
    "interactiveMessage", "orderMessage", "productMessage",
    "paymentInviteMessage", "requestPaymentMessage", "sendPaymentMessage",
    "invoiceMessage", "groupInviteMessage", "stickerMessage",
    "audioMessage"]) {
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

// A reaction arriving as a regular messages.upsert/history frame
// (reactionMessage) is NOT a chat message: it is an emoji put on an
// earlier message (reactionMessage.key = target, .text = emoji, empty =
// removed). Malik 2026-12-18: these stored as "[reaction]" text rows, so
// the thread showed a message instead of the emoji on the target.
// Callers convert this to a reaction event and never store a row.
export function extractReaction(wamessage) {
  const content = unwrapMessageContent(wamessage);
  const r = content.reactionMessage;
  if (!r) return null;
  const targetId = typeof r.key?.id === "string" ? r.key.id : "";
  if (!targetId) return null;
  return { targetId, text: typeof r.text === "string" ? r.text.slice(0, 64) : "" };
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
// Perf Batch 4 (audit Q13/M15): the old layout kept live + dead in ONE
// pretty-printed JSON file, rewritten in full with fsync on EVERY
// enqueue — with 5,000 dead letters that was ~19 s of sync writes per
// 1,000 enqueues, and dead[] grew without bound. Layout now:
//   <file>            snapshot of the LIVE queue only: { items: [...] }
//   <file>.journal    append-only enqueue log, one JSON line per item
//   <name>-dead.json  dead letters only: { dead: [...] }, capped
// Enqueue appends one line + fsync (same durability as before: enqueue
// returns only after the event is on disk), so its cost no longer
// depends on queue or dead-letter size. save() — called at flush end,
// revive and shutdown — compacts: atomic snapshot (tmp + fsync +
// rename, as before), then journal truncate, then the dead file ONLY
// if dead changed. Crash between snapshot and truncate is safe: load
// replays the journal and dedupes by per-enqueue uid. A torn final
// journal line (power loss mid-append) is skipped on load — that
// enqueue never returned, the same loss boundary as a crash mid-save
// before. Flush is linear (one filter pass, not one per item).
// Events are retried with exponential backoff; after MAX_ATTEMPTS
// failures an event moves to `dead` (persisted, surfaced in /status,
// revivable) — never silently dropped, but capped at the most recent
// OUTBOX_MAX_DEAD so a permanently-rejecting backend cannot grow the
// file (and every save) forever. Pruned counts are logged + counted.
export const OUTBOX_MAX_ATTEMPTS = 10;
export const OUTBOX_MAX_DEAD = 200;

let outboxUidCounter = 0;
function nextOutboxUid() {
  outboxUidCounter += 1;
  return `${Date.now().toString(36)}-${process.pid}-${outboxUidCounter}-${crypto.randomBytes(4).toString("hex")}`;
}

export class Outbox {
  constructor({ filePath, postEvent, maxAttempts = OUTBOX_MAX_ATTEMPTS, maxDead = OUTBOX_MAX_DEAD, onError = null } = {}) {
    if (!filePath) throw new Error("Outbox requires filePath");
    if (typeof postEvent !== "function") throw new Error("Outbox requires postEvent");
    this.filePath = filePath;
    this.journalPath = `${filePath}.journal`;
    this.deadPath = filePath.endsWith(".json")
      ? `${filePath.slice(0, -".json".length)}-dead.json`
      : `${filePath}-dead.json`;
    this.postEvent = postEvent;
    this.maxAttempts = maxAttempts;
    this.maxDead = Math.max(0, Math.floor(Number(maxDead)) || 0);
    this.onError = onError;
    this.items = [];
    this.dead = [];
    this.deadPrunedTotal = 0;
    this.deadDirty = false;
    this.journalFd = null;
    this.lastError = null;
    this.flushing = false;
    this.load();
  }

  // Read one JSON file; corrupt -> rename aside + null (never kill the
  // agent, orphaned file preserved for manual inspection).
  readJsonFile(file) {
    try {
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      this.lastError = `outbox_load_failed: ${err?.message || err}`;
      try { fs.renameSync(file, `${file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
      return null;
    }
  }

  load() {
    const snapshot = this.readJsonFile(this.filePath);
    this.items = Array.isArray(snapshot?.items) ? snapshot.items : [];
    // Legacy single-file layout carried dead[] in the snapshot; the
    // dead sidecar is authoritative once written. Merge legacy-first
    // (it is older), dedupe by uid in case a crash interrupted the
    // migration save after the sidecar landed.
    const legacyDead = Array.isArray(snapshot?.dead) ? snapshot.dead : [];
    const sidecar = this.readJsonFile(this.deadPath);
    const sidecarDead = Array.isArray(sidecar?.dead) ? sidecar.dead : [];
    const seenDead = new Set();
    this.dead = [];
    for (const item of [...legacyDead, ...sidecarDead]) {
      if (item?.uid) {
        if (seenDead.has(item.uid)) continue;
        seenDead.add(item.uid);
      }
      this.dead.push(item);
    }
    // Items written before uids existed get one now, so journal replay
    // and future snapshots can dedupe exactly.
    for (const item of [...this.items, ...this.dead]) {
      if (item && !item.uid) item.uid = nextOutboxUid();
    }
    // Replay enqueues appended since the last snapshot compaction.
    let replayed = 0;
    try {
      if (fs.existsSync(this.journalPath)) {
        const known = new Set(this.items.map((i) => i.uid));
        for (const line of fs.readFileSync(this.journalPath, "utf8").split("\n")) {
          if (!line.trim()) continue;
          let entry;
          try { entry = JSON.parse(line); } catch { continue; } // torn tail line
          const item = entry?.item;
          if (!item || typeof item !== "object" || !item.uid || known.has(item.uid)) continue;
          known.add(item.uid);
          this.items.push(item);
          replayed += 1;
        }
      }
    } catch (err) {
      this.lastError = `outbox_load_failed: ${err?.message || err}`;
    }
    const pruned = this.pruneDead();
    // Compact once if load migrated anything (legacy dead, replayed
    // journal, pruned dead): snapshot without dead, dead sidecar,
    // empty journal — the steady-state layout from here on.
    if (legacyDead.length || replayed || pruned) {
      this.deadDirty = true;
      try { this.save(); } catch (err) { this.lastError = `outbox_save_failed: ${err?.message || err}`; }
    }
  }

  // Cap dead letters at the most recent maxDead. Returns pruned count;
  // every prune is logged (count only, never bodies) and totalled for
  // /status so the cap is visible, not silent.
  pruneDead() {
    if (this.dead.length <= this.maxDead) return 0;
    const pruned = this.dead.length - this.maxDead;
    this.dead = this.maxDead === 0 ? [] : this.dead.slice(-this.maxDead);
    this.deadPrunedTotal += pruned;
    this.deadDirty = true;
    console.log(`[WhatsApp Agent] outbox dead-letter cap ${this.maxDead}: pruned ${pruned} oldest dead event(s), ${this.deadPrunedTotal} pruned since start`);
    return pruned;
  }

  writeFileAtomic(file, contents) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, contents, "utf8");
    const fd = fs.openSync(tmp, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch { /* best-effort */ }
  }

  journalAppend(item) {
    if (this.journalFd === null) {
      fs.mkdirSync(path.dirname(this.journalPath), { recursive: true });
      const existed = fs.existsSync(this.journalPath);
      this.journalFd = fs.openSync(this.journalPath, "a", 0o600);
      if (!existed) { try { fs.chmodSync(this.journalPath, 0o600); } catch { /* best-effort */ } }
    }
    fs.writeSync(this.journalFd, `${JSON.stringify({ op: "enqueue", item })}\n`);
    fs.fsyncSync(this.journalFd);
  }

  // Compact: atomic live-queue snapshot, journal truncate, dead sidecar
  // only when dead changed since the last write. Snapshot BEFORE
  // truncate: a crash in between replays journal lines the snapshot
  // already contains, and load dedupes them by uid.
  save() {
    this.writeFileAtomic(this.filePath, JSON.stringify({ items: this.items }));
    try {
      if (this.journalFd !== null) {
        fs.ftruncateSync(this.journalFd, 0);
        fs.fsyncSync(this.journalFd);
      } else if (fs.existsSync(this.journalPath)) {
        fs.writeFileSync(this.journalPath, "", "utf8");
      }
    } catch (err) {
      // A stale journal only replays deduped uids on next load.
      this.lastError = `outbox_save_failed: ${err?.message || err}`;
    }
    if (this.deadDirty) {
      this.writeFileAtomic(this.deadPath, JSON.stringify({ dead: this.dead }));
      this.deadDirty = false;
    }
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
    this.deadDirty = true;
    try { this.save(); } catch (err) { this.lastError = `outbox_save_failed: ${err?.message || err}`; }
    return n;
  }

  enqueue(event) {
    const item = {
      uid: nextOutboxUid(),
      id: event?.provider_message_id || `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      event,
      attempts: 0,
      next_retry_at: 0,
      last_error: null,
      enqueued_at: new Date().toISOString(),
    };
    // Journal first (append + fsync), then memory: enqueue returns only
    // after the event is durable, exactly as the old full-file save
    // guaranteed — at O(1) cost regardless of backlog/dead size. On a
    // journal failure the item still queues in memory for delivery.
    try { this.journalAppend(item); } catch (err) { this.lastError = `outbox_save_failed: ${err?.message || err}`; }
    this.items.push(item);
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
      // Linear flush (was O(n^2): one full-array filter per delivered /
      // dead-lettered item). Removals collect in a Set and apply in a
      // single pass; items enqueued during the flush are not in `due`
      // and survive, as before.
      const removed = new Set();
      for (const item of due) {
        let outcome;
        try {
          outcome = await this.postEvent(item.event);
        } catch (err) {
          outcome = { ok: false, error: err?.message || String(err) };
        }
        if (outcome?.ok) {
          removed.add(item);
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
          removed.add(item);
          this.dead.push({ ...item, dead_at: new Date().toISOString() });
          this.deadDirty = true;
          result.dead += 1;
        } else {
          item.next_retry_at = Date.now() + computeBackoffDelay(item.attempts);
          result.failed += 1;
        }
      }
      if (removed.size) this.items = this.items.filter((i) => !removed.has(i));
      this.pruneDead();
      try { this.save(); } catch (err) { this.lastError = `outbox_save_failed: ${err?.message || err}`; }
    } finally {
      this.flushing = false;
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// Full-features action layer (2026-12-18): POST /action on the agent.
//
// One dispatch table over the Baileys 7.1.1 socket. Everything pure lives
// here (validators + content/modification builders) and the executor takes
// an injected `sock` + `resolveTarget`, so the whole surface is unit-tested
// with a fake socket — no network, no real account. The agent file only
// guards "connected", parses JSON and maps errors to HTTP.
//
// Contract: { action, jid?, phone?, ...payload }
//        -> { ok:true, message_id?, data? } | 422 { ok:false, message }
// Every validation failure is an ActionError with status 422 and a plain,
// user-facing message. Logging rule unchanged: no bodies in logs (the
// agent logs action name + hashed JID + provider id only).
//
// Verified against node_modules/@whiskeysockets/baileys 7.1.1 .d.ts + JS:
// - chatModify supports archive/pin/mute/clear/delete/deleteForMe/star and
//   markRead true AND false (mark-unread) — Utils/chat-utils.js.
// - sendMessage content supports react/edit/delete/pin (PinInChat.Type
//   PIN_FOR_ALL=1, UNPIN_FOR_ALL=2)/disappearingMessagesInChat/poll/
//   location/contacts/viewOnce/gifPlayback — Types/Message.d.ts.
// - No report-spam API and no call-media API exist in 7.1.1 (only
//   rejectCall + createCallLink); those actions 422 as unsupported.
// ---------------------------------------------------------------------------

export class ActionError extends Error {
  constructor(message) {
    super(message);
    this.name = "ActionError";
    this.status = 422;
  }
}

function actionFail(message) {
  throw new ActionError(message);
}

export const WHATSAPP_ACTIONS = Object.freeze([
  "send-text", "react", "edit", "delete-everyone", "delete-for-me",
  "forward", "star", "pin-message",
  "chat-archive", "chat-mute", "chat-pin", "chat-clear", "chat-delete",
  "mark-unread", "mark-read",
  "block", "unblock", "blocklist",
  "disappearing",
  "send-media", "send-poll", "send-location", "send-contact",
  "group-create", "group-participants", "group-subject", "group-description",
  "group-leave", "group-invite-code", "group-join", "group-setting",
  "group-metadata",
  "broadcast-send", "status-post",
  "profile-name", "profile-status", "profile-photo", "profile-photo-remove",
  "privacy-get", "privacy-set",
  "presence", "reject-call",
  "newsletter-create", "newsletter-follow", "newsletter-unfollow",
  "newsletter-mute", "newsletter-unmute", "newsletter-react",
  "community-create", "community-leave",
  // WhatsApp Business (2026-12-18): profile/catalog/quick-replies/labels.
  // Karobar connects Business accounts only — see detectAccountType.
  "business-profile-get", "business-profile-update",
  "business-cover-photo", "business-cover-remove",
  "catalog-get", "product-create", "product-update", "product-delete",
  "quick-reply-save", "quick-reply-remove",
  "label-save", "label-chat-add", "label-chat-remove",
  "label-message-add", "label-message-remove",
]);

// Known WhatsApp features with NO Baileys 7.1.1 API — answered honestly
// instead of faking success.
export const UNSUPPORTED_WHATSAPP_ACTIONS = Object.freeze({
  "report-spam": "Reporting spam is not supported by the WhatsApp library (Baileys 7.1.1 has no report API). Block the contact instead, or report from the phone.",
  "start-call": "Voice/video calls are not supported by the WhatsApp library (Baileys 7.1.1 has no call-media API). Only rejecting an incoming call is possible.",
  "call": "Voice/video calls are not supported by the WhatsApp library (Baileys 7.1.1 has no call-media API). Only rejecting an incoming call is possible.",
  "create-broadcast-list": "Creating a broadcast list is not supported by the WhatsApp library (Baileys 7.1.1 has no broadcast-list API). Use broadcast-send, which messages each recipient individually.",
  // Greeting/away auto-replies are deliberately NOT implemented (standing
  // no-auto-reply rule): Karobar never messages a customer on its own.
  // Answered honestly instead of faking a saved setting.
  "greeting-message": "Greeting auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.",
  "greeting-auto-reply": "Greeting auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.",
  "business-greeting": "Greeting auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.",
  "away-message": "Away auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.",
  "away-auto-reply": "Away auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.",
  "business-away": "Away auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.",
});

// Outbound media cap. The agent's JSON body limit is 35 MB, so base64 of
// ~24 MB binary is the practical ceiling; WhatsApp itself allows more for
// documents, but a bigger file cannot reach the agent in one request.
export const MAX_ACTION_MEDIA_BYTES = 24 * 1024 * 1024;
export const MAX_BROADCAST_RECIPIENTS = 256;
export const MAX_STATUS_RECIPIENTS = 1024;
export const MAX_GROUP_PARTICIPANTS = 1024;

// A JID the action layer accepts as an explicit target. Device suffixes
// (`92300...:12@s.whatsapp.net`) are normalised away by normalizeActionJid.
const ACTION_JID_RE = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|lid|g\.us|newsletter|broadcast)$/;

export function isValidActionJid(jid) {
  const s = String(jid || "").trim();
  return s === "status@broadcast" || ACTION_JID_RE.test(s);
}

export function normalizeActionJid(jid) {
  const s = String(jid || "").trim();
  if (s === "status@broadcast") return s;
  const m = s.match(ACTION_JID_RE);
  return m ? `${m[1]}@${m[2]}` : null;
}

export function isNewsletterJid(jid) {
  return String(jid || "").endsWith("@newsletter");
}

// Chat kind for an inbound remoteJid — the server keys group/status/
// newsletter storage off this + remote_jid, never off a phone number.
export function chatKindForJid(jid) {
  const s = String(jid || "");
  if (s === "status@broadcast") return "status";
  if (isGroupJid(s)) return "group";
  if (isNewsletterJid(s)) return "newsletter";
  if (isBroadcastJid(s)) return "broadcast";
  return "dm";
}

// Phone digits -> user JID, or null when it cannot be a phone number.
// Accepts an already-formed user/LID JID and passes it through normalised
// (participant lists may carry either form).
export function phoneToJid(phone) {
  const raw = String(phone || "").trim();
  const asJid = normalizeActionJid(raw);
  if (asJid && (asJid.endsWith("@s.whatsapp.net") || asJid.endsWith("@lid"))) return asJid;
  const digits = raw.replace(/\D+/g, "");
  if (!/^[1-9]\d{6,14}$/.test(digits)) return null;
  return `${digits}@s.whatsapp.net`;
}

// Validate a phone/JID list (participants, recipients, mentions).
// Returns { jids, phones, invalid } — invalid entries are reported, never
// silently dropped, so callers can fail honestly.
export function normalizePhoneList(list, { max = MAX_GROUP_PARTICIPANTS, field = "participants" } = {}) {
  if (!Array.isArray(list)) actionFail(`${field} must be a list of phone numbers.`);
  if (list.length > max) actionFail(`${field} has too many entries (max ${max}).`);
  const jids = [];
  const phones = [];
  const invalid = [];
  const seen = new Set();
  for (const entry of list) {
    const jid = phoneToJid(entry);
    if (!jid) {
      invalid.push(String(entry ?? "").slice(0, 32));
      continue;
    }
    if (seen.has(jid)) continue;
    seen.add(jid);
    jids.push(jid);
    phones.push(extractPhoneFromJid(jid));
  }
  return { jids, phones, invalid };
}

function requirePhoneList(list, opts) {
  const { jids, phones, invalid } = normalizePhoneList(list, opts);
  if (invalid.length) {
    actionFail(`Invalid phone number(s) in ${opts?.field || "participants"}: ${invalid.join(", ")}`);
  }
  if (!jids.length) actionFail(`${opts?.field || "participants"} must contain at least one phone number.`);
  return { jids, phones };
}

// Decode a base64 payload (data: prefix tolerated) with a hard size cap.
// Buffer.from(..., 'base64') silently ignores junk, so the alphabet is
// validated first — a corrupt upload must 422, not send a truncated file.
export function decodeBase64Payload(value, { field = "base64", maxBytes = MAX_ACTION_MEDIA_BYTES } = {}) {
  let s = String(value || "").trim();
  if (!s) actionFail(`${field} is required.`);
  const comma = s.indexOf(",");
  if (s.startsWith("data:") && comma > 0) s = s.slice(comma + 1);
  s = s.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || s.length % 4 === 1) {
    actionFail(`${field} is not valid base64.`);
  }
  const approxBytes = Math.floor((s.length * 3) / 4);
  if (approxBytes > maxBytes) {
    actionFail(`File is too large (max ${Math.floor(maxBytes / (1024 * 1024))} MB).`);
  }
  const buffer = Buffer.from(s, "base64");
  if (!buffer.length) actionFail(`${field} decoded to an empty file.`);
  if (buffer.length > maxBytes) {
    actionFail(`File is too large (max ${Math.floor(maxBytes / (1024 * 1024))} MB).`);
  }
  return buffer;
}

function reqString(value, field, max = 4096) {
  const s = typeof value === "string" ? value : value == null ? "" : String(value);
  if (!s.trim()) actionFail(`${field} is required.`);
  if (s.length > max) actionFail(`${field} is too long (max ${max} characters).`);
  return s;
}

function optString(value, field, max = 4096) {
  if (value == null || value === "") return "";
  const s = String(value);
  if (s.length > max) actionFail(`${field} is too long (max ${max} characters).`);
  return s;
}

function reqBool(value, field) {
  if (typeof value !== "boolean") actionFail(`${field} must be true or false.`);
  return value;
}

// Unix seconds from a seconds-or-ms timestamp; 0 when unusable.
export function toUnixSeconds(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n > 1e12 ? n / 1000 : n);
}

// WAMessageKey for a target message in a chat. `participant` matters in
// groups (the author JID); callers may pass participant/from_jid through.
export function buildMessageKey(jid, { targetId, fromMe = false, participant = null } = {}) {
  const id = reqString(targetId, "target_id", 128).trim();
  const key = { remoteJid: jid, id, fromMe: Boolean(fromMe) };
  const p = participant ? normalizeActionJid(participant) : null;
  if (p) key.participant = p;
  return key;
}

// Quoted (reply-to) WAMessage constructed from the contract's reply_to
// { provider_id, body, from_me } — the server stores no raw Baileys
// message, so the quote is rebuilt from id + body. Baileys derives the
// quote participant from key.participant/remoteJid (or our own JID when
// from_me), so a group reply should also pass participant/from_jid when
// known; without it the quote still links by stanza id.
export function buildQuotedMessage(jid, replyTo) {
  if (!replyTo || typeof replyTo !== "object") return null;
  const id = String(replyTo.provider_id ?? replyTo.id ?? "").trim();
  if (!id) actionFail("reply_to.provider_id is required to reply to a message.");
  const body = typeof replyTo.body === "string" ? replyTo.body.slice(0, 4096) : "";
  const key = {
    remoteJid: normalizeActionJid(replyTo.remote_jid) || jid,
    id,
    fromMe: Boolean(replyTo.from_me),
  };
  const participant = normalizeActionJid(replyTo.participant ?? replyTo.participant_jid ?? replyTo.from_jid);
  if (participant) key.participant = participant;
  return { key, message: { conversation: body } };
}

const MEDIA_KIND_DEFAULT_MIME = Object.freeze({
  image: "image/jpeg",
  video: "video/mp4",
  gif: "video/mp4",
  audio: "audio/mpeg",
  ptt: "audio/ogg; codecs=opus",
  document: "application/octet-stream",
  sticker: "image/webp",
});

// AnyMessageContent for one media payload. Shared by send-media, forward
// and status-post so the three can never disagree on shape.
// kind: image|video|audio|ptt|document|sticker|gif (gif = video with
// gifPlayback). view_once wraps image/video/audio/ptt only — WhatsApp has
// no view-once document/sticker, so asking for one is a 422, not a lie.
export function buildMediaContent({ kind, base64, mime, filename, caption, viewOnce = false, contextInfo = null } = {}) {
  const k = String(kind || "").trim().toLowerCase();
  if (!MEDIA_KIND_DEFAULT_MIME[k]) {
    actionFail("kind must be one of: image, video, audio, ptt, document, sticker, gif.");
  }
  if (viewOnce && !["image", "video", "audio", "ptt"].includes(k)) {
    actionFail(`View-once is not available for ${k} messages.`);
  }
  const buffer = decodeBase64Payload(base64, { field: "base64" });
  const mimetype = optString(mime, "mime", 128).trim() || MEDIA_KIND_DEFAULT_MIME[k];
  const cap = optString(caption, "caption", 1024);
  let content;
  if (k === "image") content = { image: buffer, mimetype, ...(cap ? { caption: cap } : {}) };
  else if (k === "video" || k === "gif") {
    content = { video: buffer, mimetype, ...(k === "gif" ? { gifPlayback: true } : {}), ...(cap ? { caption: cap } : {}) };
  } else if (k === "audio" || k === "ptt") {
    content = { audio: buffer, mimetype, ...(k === "ptt" ? { ptt: true } : {}) };
  } else if (k === "sticker") content = { sticker: buffer, mimetype };
  else {
    content = {
      document: buffer,
      mimetype,
      fileName: optString(filename, "filename", 255).trim() || "document",
      ...(cap ? { caption: cap } : {}),
    };
  }
  if (contextInfo) content.contextInfo = contextInfo;
  if (viewOnce) content.viewOnce = true;
  return content;
}

export function buildVCard(name, phone) {
  const displayName = reqString(name, "name", 255).trim();
  const digits = String(phone || "").replace(/\D+/g, "");
  if (!/^[1-9]\d{6,14}$/.test(digits)) actionFail("phone must be a valid phone number with country code.");
  // Escape vCard structural chars in the display name.
  const safeName = displayName.replace(/([\\;,])/g, "\\$1").replace(/\r?\n/g, " ");
  return [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `FN:${safeName}`,
    `TEL;type=CELL;type=VOICE;waid=${digits}:+${digits}`,
    "END:VCARD",
  ].join("\n");
}

// sendMessage content (+ options) for every message-shaped action.
// Returns { content, options }. Chat-shaped actions go through
// buildChatModification; socket-method actions are dispatched directly in
// executeWhatsAppAction.
export function buildActionContent(action, body = {}, { jid = null } = {}) {
  switch (action) {
    case "send-text": {
      const text = reqString(body.text, "text", 65536);
      const content = { text };
      if (body.mentions != null) {
        const { jids } = requirePhoneList(body.mentions, { field: "mentions", max: 1024 });
        content.mentions = jids;
      }
      const quoted = body.reply_to ? buildQuotedMessage(jid, body.reply_to) : null;
      return { content, options: quoted ? { quoted } : {} };
    }
    case "react": {
      if (typeof body.emoji !== "string") actionFail("emoji is required (use an empty string to remove a reaction).");
      if (body.emoji.length > 64) actionFail("emoji is too long.");
      const key = buildMessageKey(jid, {
        targetId: body.target_id, fromMe: body.from_me,
        participant: body.participant ?? body.from_jid,
      });
      return { content: { react: { text: body.emoji, key } }, options: {} };
    }
    case "edit": {
      const text = reqString(body.text, "text", 65536);
      const key = buildMessageKey(jid, {
        targetId: body.target_id, fromMe: body.from_me ?? true,
        participant: body.participant ?? body.from_jid,
      });
      return { content: { text, edit: key }, options: {} };
    }
    case "delete-everyone": {
      const key = buildMessageKey(jid, {
        targetId: body.target_id, fromMe: body.from_me,
        participant: body.participant ?? body.from_jid,
      });
      return { content: { delete: key }, options: {} };
    }
    case "pin-message": {
      const pin = body.pin == null ? true : reqBool(body.pin, "pin");
      const duration = body.duration_seconds == null ? 604800 : Number(body.duration_seconds);
      if (pin && ![86400, 604800, 2592000].includes(duration)) {
        actionFail("duration_seconds for a pinned message must be 86400 (24h), 604800 (7d) or 2592000 (30d).");
      }
      const key = buildMessageKey(jid, {
        targetId: body.target_id, fromMe: body.from_me,
        participant: body.participant ?? body.from_jid,
      });
      // proto.PinInChat.Type: PIN_FOR_ALL=1, UNPIN_FOR_ALL=2 (verified 7.1.1).
      return { content: { pin: key, type: pin ? 1 : 2, ...(pin ? { time: duration } : {}) }, options: {} };
    }
    case "forward": {
      // Forwarded marker: contextInfo isForwarded + forwardingScore, the
      // same shape Baileys' generateForwardMessageContent produces. The
      // original raw message is not stored server-side, so the content is
      // re-sent from text/media the caller supplies.
      const contextInfo = { isForwarded: true, forwardingScore: 1 };
      if (body.media_base64) {
        const content = buildMediaContent({
          kind: body.media_kind || "document",
          base64: body.media_base64,
          mime: body.mime,
          filename: body.filename,
          caption: body.caption,
          contextInfo,
        });
        return { content, options: {} };
      }
      const text = reqString(body.text, "text (or media_base64)", 65536);
      return { content: { text, contextInfo }, options: {} };
    }
    case "disappearing": {
      const seconds = Number(body.duration_seconds);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 365 * 86400) {
        actionFail("duration_seconds must be a whole number of seconds (0 turns disappearing messages off).");
      }
      return { content: { disappearingMessagesInChat: seconds }, options: {} };
    }
    case "send-media": {
      const content = buildMediaContent({
        kind: body.kind,
        base64: body.base64,
        mime: body.mime,
        filename: body.filename,
        caption: body.caption,
        viewOnce: Boolean(body.view_once),
      });
      const quoted = body.reply_to ? buildQuotedMessage(jid, body.reply_to) : null;
      return { content, options: quoted ? { quoted } : {} };
    }
    case "send-poll": {
      const name = reqString(body.name, "name", 255).trim();
      if (!Array.isArray(body.options)) actionFail("options must be a list of 2 to 12 choices.");
      const values = body.options.map((o) => String(o ?? "").trim());
      if (values.length < 2 || values.length > 12) actionFail("A poll needs 2 to 12 options.");
      if (values.some((v) => !v)) actionFail("Poll options cannot be empty.");
      if (values.some((v) => v.length > 100)) actionFail("Poll options are too long (max 100 characters each).");
      if (new Set(values).size !== values.length) actionFail("Poll options must be different from each other.");
      const selectable = body.selectable_count == null ? 1 : Number(body.selectable_count);
      if (!Number.isInteger(selectable) || selectable < 0 || selectable > values.length) {
        actionFail(`selectable_count must be between 0 (any number) and ${values.length}.`);
      }
      return { content: { poll: { name, values, selectableCount: selectable } }, options: {} };
    }
    case "send-location": {
      const latitude = Number(body.latitude);
      const longitude = Number(body.longitude);
      if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90) actionFail("latitude must be between -90 and 90.");
      if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180) actionFail("longitude must be between -180 and 180.");
      const location = { degreesLatitude: latitude, degreesLongitude: longitude };
      const name = optString(body.name, "name", 255).trim();
      const address = optString(body.address, "address", 512).trim();
      if (name) location.name = name;
      if (address) location.address = address;
      return { content: { location }, options: {} };
    }
    case "send-contact": {
      const name = reqString(body.name, "name", 255).trim();
      const vcard = buildVCard(name, body.phone);
      return {
        content: { contacts: { displayName: name, contacts: [{ displayName: name, vcard }] } },
        options: {},
      };
    }
    case "status-post": {
      // Content only; executeWhatsAppAction adds statusJidList options.
      if (body.media_base64) {
        const kind = String(body.kind || "image").toLowerCase();
        if (!["image", "video", "audio", "ptt", "gif"].includes(kind)) {
          actionFail("Status kind must be one of: image, video, audio, gif.");
        }
        return {
          content: buildMediaContent({
            kind, base64: body.media_base64, mime: body.mime, caption: body.caption,
          }),
          options: {},
        };
      }
      const text = reqString(body.text, "text (or media_base64)", 700);
      return { content: { text }, options: {} };
    }
    default:
      actionFail(`Action "${action}" does not build message content.`);
  }
}

// last_messages [{id, from_me, timestamp}] -> Baileys LastMessageList
// (MinimalMessage[]). Malformed entries are dropped; an empty list is
// passed through as [] (Baileys builds an empty message range — the
// action still applies, WhatsApp just has no anchor message).
export function normalizeLastMessages(list, jid) {
  if (list == null) return [];
  if (!Array.isArray(list)) actionFail("last_messages must be a list.");
  const out = [];
  for (const raw of list.slice(0, 50)) {
    const id = String(raw?.id ?? raw?.provider_message_id ?? "").trim();
    if (!id) continue;
    const key = { remoteJid: jid, id, fromMe: Boolean(raw?.from_me ?? raw?.fromMe) };
    const participant = normalizeActionJid(raw?.participant ?? raw?.from_jid);
    if (participant) key.participant = participant;
    out.push({ key, messageTimestamp: toUnixSeconds(raw?.timestamp ?? raw?.message_timestamp) });
  }
  return out;
}

// chatModify modification for every chat-shaped action.
export function buildChatModification(action, body = {}, jid) {
  switch (action) {
    case "star": {
      const star = reqBool(body.star, "star");
      const id = reqString(body.target_id, "target_id", 128).trim();
      return { star: { messages: [{ id, fromMe: Boolean(body.from_me) }], star } };
    }
    case "delete-for-me": {
      const key = buildMessageKey(jid, {
        targetId: body.target_id, fromMe: body.from_me,
        participant: body.participant ?? body.from_jid,
      });
      const timestamp = toUnixSeconds(body.timestamp) || Math.floor(Date.now() / 1000);
      return {
        deleteForMe: {
          deleteMedia: body.delete_media == null ? true : Boolean(body.delete_media),
          key,
          timestamp,
        },
      };
    }
    case "chat-archive":
      return { archive: reqBool(body.archive, "archive"), lastMessages: normalizeLastMessages(body.last_messages, jid) };
    case "chat-mute": {
      // mute_until_ms: epoch ms to mute until, or null to unmute. Baileys
      // passes it straight into the syncd muteEndTimestamp (ms epoch).
      if (body.mute_until_ms === null) return { mute: null };
      const until = Number(body.mute_until_ms);
      if (!Number.isFinite(until) || until <= 0) {
        actionFail("mute_until_ms must be an epoch-millisecond timestamp, or null to unmute.");
      }
      return { mute: Math.floor(until) };
    }
    case "chat-pin":
      return { pin: reqBool(body.pin, "pin") };
    case "chat-clear":
      return { clear: true, lastMessages: normalizeLastMessages(body.last_messages, jid) };
    case "chat-delete":
      // Supported in 7.1.1: chatModify { delete:true, lastMessages }
      // (deleteChatAction syncd patch, Utils/chat-utils.js) — a real
      // delete-chat, not a clear+archive substitute.
      return { delete: true, lastMessages: normalizeLastMessages(body.last_messages, jid) };
    case "mark-unread":
      // Supported: markRead:false is the markChatAsReadAction with
      // read=false (same patch WhatsApp Web sends for "mark as unread").
      return { markRead: false, lastMessages: normalizeLastMessages(body.last_messages, jid) };
    case "mark-read":
      return { markRead: true, lastMessages: normalizeLastMessages(body.last_messages, jid) };
    default:
      actionFail(`Action "${action}" does not build a chat modification.`);
  }
}

// Privacy keys (contract) -> Baileys updater + allowed values (verified
// against Types/Chat.d.ts WAPrivacy* types). Friendly synonyms accepted
// so the frontend can use WhatsApp's own wording.
export const PRIVACY_ACTIONS = Object.freeze({
  last_seen: { fn: "updateLastSeenPrivacy", category: "last", values: ["all", "contacts", "contact_blacklist", "none"] },
  online: { fn: "updateOnlinePrivacy", category: "online", values: ["all", "match_last_seen"] },
  profile_photo: { fn: "updateProfilePicturePrivacy", category: "profile", values: ["all", "contacts", "contact_blacklist", "none"] },
  status: { fn: "updateStatusPrivacy", category: "status", values: ["all", "contacts", "contact_blacklist", "contact_whitelist", "none"] },
  read_receipts: { fn: "updateReadReceiptsPrivacy", category: "readreceipts", values: ["all", "none"] },
  groups_add: { fn: "updateGroupsAddPrivacy", category: "groupadd", values: ["all", "contacts", "contact_blacklist"] },
  // Beyond the contract list but present in 7.1.1 — same shape, free to use.
  calls: { fn: "updateCallPrivacy", category: "calladd", values: ["all", "known"] },
  messages: { fn: "updateMessagesPrivacy", category: "messages", values: ["all", "contacts"] },
});

const PRIVACY_VALUE_SYNONYMS = Object.freeze({
  everyone: "all",
  nobody: "none",
  my_contacts: "contacts",
  contacts_except: "contact_blacklist",
  except: "contact_blacklist",
  only_share_with: "contact_whitelist",
  only: "contact_whitelist",
  same_as_last_seen: "match_last_seen",
});

export function normalizePrivacyValue(key, value) {
  const spec = PRIVACY_ACTIONS[key];
  if (!spec) {
    actionFail(`privacy key must be one of: ${Object.keys(PRIVACY_ACTIONS).join(", ")}.`);
  }
  const raw = String(value || "").trim().toLowerCase();
  const normalized = PRIVACY_VALUE_SYNONYMS[raw] || raw;
  if (!spec.values.includes(normalized)) {
    actionFail(`privacy value for ${key} must be one of: ${spec.values.join(", ")}.`);
  }
  return normalized;
}

// fetchPrivacySettings() returns WhatsApp's category dictionary
// ({ last, online, profile, status, readreceipts, groupadd, ... }).
// Map it onto the contract keys; unknown categories pass through so a
// new WhatsApp category is visible instead of silently dropped.
export function normalizePrivacySettings(raw) {
  const out = {};
  const byCategory = new Map(
    Object.entries(PRIVACY_ACTIONS).map(([key, spec]) => [spec.category, key]),
  );
  for (const [category, value] of Object.entries(raw || {})) {
    if (typeof value !== "string") continue;
    out[byCategory.get(category) || category] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// WhatsApp Business layer (2026-12-18). Karobar connects WhatsApp
// Business accounts ONLY: on connection open the agent asks Baileys for
// the account's own business profile (sock.getBusinessProfile(ownJid)).
// Baileys 7.1.1 (Socket/chats.js) returns the profile object when a
// <profile> node comes back and `undefined` when it does not — that
// void/empty answer is the definitive "personal account" signal. A
// thrown error (network/timeout) is INCONCLUSIVE: the account may well
// be Business, so it is allowed as 'unknown' and detection retries on
// the next connection open. Never block on a network error.
// ---------------------------------------------------------------------------

export const PERSONAL_ACCOUNT_MESSAGE =
  "This is a personal WhatsApp account. Karobar only connects WhatsApp Business — unlink and scan with the WhatsApp Business app.";

// WABusinessProfile (Types/index.d.ts) -> the contract shape. `name` is
// not part of the profile payload (it is the account/push name), so the
// caller passes the linked account's name through. Hours config entries
// arrive as raw binary-node attrs ({ day_of_week, mode, open_time,
// close_time } — strings) and are normalised to numbers-or-null.
export function normalizeBusinessProfile(raw, { name = null } = {}) {
  const empty = {
    is_business: false,
    name: name || null,
    category: null,
    description: null,
    address: null,
    email: null,
    websites: [],
    hours: { timezone: null, config: [] },
    cover_photo_id: null,
  };
  if (!raw || typeof raw !== "object" || !Object.keys(raw).length) return empty;
  const hoursRaw = raw.business_hours && typeof raw.business_hours === "object"
    ? raw.business_hours : {};
  const configRaw = Array.isArray(hoursRaw.config) ? hoursRaw.config
    : Array.isArray(hoursRaw.business_config) ? hoursRaw.business_config : [];
  const config = configRaw
    .filter((c) => c && typeof c === "object")
    .map((c) => {
      const open = Number(c.open_time ?? c.openTimeInMinutes ?? c.open);
      const close = Number(c.close_time ?? c.closeTimeInMinutes ?? c.close);
      return {
        day: String(c.day_of_week ?? c.day ?? "").trim() || null,
        mode: String(c.mode ?? "").trim() || null,
        open_time: Number.isFinite(open) ? open : null,
        close_time: Number.isFinite(close) ? close : null,
      };
    });
  const websitesRaw = Array.isArray(raw.website) ? raw.website
    : Array.isArray(raw.websites) ? raw.websites : [];
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    is_business: true,
    name: str(raw.name) || name || null,
    category: str(raw.category),
    description: str(raw.description),
    address: str(raw.address),
    email: str(raw.email),
    websites: websitesRaw.map((w) => String(w || "").trim()).filter(Boolean),
    hours: { timezone: str(hoursRaw.timezone), config },
    // Not exposed by Baileys 7.1.1's parser today; surfaced if a future
    // build (or a cover-photo upload) provides it — removeCoverPhoto
    // needs this id.
    cover_photo_id: raw.cover_photo_id ?? raw.coverPhotoId ?? null,
  };
}

// Classify one getBusinessProfile answer. Only a settled void/empty
// answer is 'personal'; anything thrown is handled by the caller as
// 'unknown' (see detectAccountType).
export function classifyBusinessProfile(raw) {
  return raw && typeof raw === "object" && Object.keys(raw).length > 0
    ? "business"
    : "personal";
}

// Detect the linked account type. Returns
// { account_type: 'business'|'personal'|'unknown', profile, error }.
// 'unknown' (missing method/JID, timeout, network error) must be
// ALLOWED by the caller and retried on the next open — blocking a
// possibly-Business shop on a network blip would be worse than the
// brief window this leaves.
export async function detectAccountType({ sock, ownJid, ownName = null, timeoutMs = 10000 } = {}) {
  const me = normalizeActionJid(ownJid);
  if (!sock || typeof sock.getBusinessProfile !== "function" || !me) {
    return {
      account_type: "unknown",
      profile: null,
      error: !me ? "own_jid_missing" : "getBusinessProfile_missing",
    };
  }
  try {
    const raw = await withTimeout(sock.getBusinessProfile(me), timeoutMs, "business_profile");
    const accountType = classifyBusinessProfile(raw);
    return {
      account_type: accountType,
      profile: accountType === "business"
        ? normalizeBusinessProfile(raw, { name: ownName })
        : null,
      error: null,
    };
  } catch (err) {
    return {
      account_type: "unknown",
      profile: null,
      error: String(err?.message || err || "business_profile_failed").slice(0, 200),
    };
  }
}

const BUSINESS_DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const BUSINESS_HOUR_MODES = Object.freeze({
  specific_hours: "specific_hours",
  specific: "specific_hours",
  open_24h: "open_24h",
  "24h": "open_24h",
  open24h: "open_24h",
  appointment_only: "appointment_only",
  appointment: "appointment_only",
});

// Minutes-from-midnight from an int or an "HH:MM" string; null if bad.
function businessMinutes(value) {
  if (typeof value === "string" && /^\d{1,2}:\d{2}$/.test(value.trim())) {
    const [h, m] = value.trim().split(":").map(Number);
    if (h > 24 || m > 59 || (h === 24 && m !== 0)) return null;
    return h * 60 + m;
  }
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 1440 ? n : null;
}

// Validate + build UpdateBussinesProfileProps (Baileys' spelling) from
// the action body. Only fields actually present are sent (an empty
// string clears address/description/email; websites: [] clears them).
// Name/category are NOT update props in Baileys: name goes through the
// existing profile-name action and category is read-only — asking for
// either is reported in `ignored`, and asking for ONLY those is a 422
// instead of a fake success.
export function buildBusinessProfileUpdate(body = {}) {
  const props = {};
  const ignored = [];
  if (body.name !== undefined) ignored.push("name");
  if (body.category !== undefined) ignored.push("category");
  for (const [field, max] of [["address", 512], ["description", 512], ["email", 255]]) {
    if (body[field] === undefined) continue;
    const value = optString(body[field], field, max).trim();
    if (field === "email" && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      actionFail("email must be a valid email address (or empty to clear it).");
    }
    props[field] = value;
  }
  if (body.websites !== undefined) {
    if (!Array.isArray(body.websites)) actionFail("websites must be a list of website addresses.");
    if (body.websites.length > 5) actionFail("websites has too many entries (max 5).");
    props.websites = body.websites.map((w) => {
      const raw = String(w || "").trim();
      if (!raw) actionFail("websites cannot contain empty entries.");
      if (raw.length > 512) actionFail("A website address is too long (max 512 characters).");
      const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
      let url;
      try { url = new URL(withScheme); } catch { actionFail(`"${raw.slice(0, 64)}" is not a valid website address.`); }
      if (!url.hostname.includes(".")) actionFail(`"${raw.slice(0, 64)}" is not a valid website address.`);
      return withScheme;
    });
  }
  const hoursIn = body.hours ?? body.business_hours;
  if (hoursIn !== undefined) {
    if (!hoursIn || typeof hoursIn !== "object" || Array.isArray(hoursIn)) {
      actionFail("hours must be an object with timezone and days.");
    }
    const timezone = optString(hoursIn.timezone, "hours.timezone", 64).trim();
    if (!timezone) actionFail("hours.timezone is required (for example Asia/Karachi).");
    const daysIn = hoursIn.days ?? hoursIn.config;
    if (!Array.isArray(daysIn) || !daysIn.length) {
      actionFail("hours.days must list at least one day.");
    }
    if (daysIn.length > 7) actionFail("hours.days has too many entries (max 7).");
    const seen = new Set();
    const days = [];
    for (const entry of daysIn) {
      const day = String(entry?.day ?? entry?.day_of_week ?? "").trim().toLowerCase().slice(0, 3);
      if (!BUSINESS_DAYS.includes(day)) {
        actionFail(`hours day must be one of: ${BUSINESS_DAYS.join(", ")}.`);
      }
      if (seen.has(day)) actionFail(`hours.days lists ${day} twice.`);
      seen.add(day);
      const modeRaw = String(entry?.mode ?? "specific_hours").trim().toLowerCase();
      if (modeRaw === "closed") continue; // a closed day is simply omitted
      const mode = BUSINESS_HOUR_MODES[modeRaw];
      if (!mode) {
        actionFail("hours mode must be one of: specific_hours, open_24h, appointment_only, closed.");
      }
      if (mode === "specific_hours") {
        const open = businessMinutes(entry.open_time ?? entry.openTimeInMinutes ?? entry.open);
        const close = businessMinutes(entry.close_time ?? entry.closeTimeInMinutes ?? entry.close);
        if (open === null || close === null) {
          actionFail(`hours for ${day} need open_time and close_time (minutes from midnight or "HH:MM").`);
        }
        if (close <= open) actionFail(`hours for ${day}: close_time must be after open_time.`);
        days.push({ day, mode, openTimeInMinutes: String(open), closeTimeInMinutes: String(close) });
      } else {
        days.push({ day, mode });
      }
    }
    props.hours = { timezone, days };
  }
  if (!Object.keys(props).length) {
    if (ignored.includes("category") && ignored.length === 1) {
      actionFail("Business category cannot be changed from Karobar (WhatsApp does not allow it here) — change it in the WhatsApp Business app. It is shown read-only.");
    }
    if (ignored.includes("name") && ignored.length === 1) {
      actionFail("Use the profile-name action to change the business name.");
    }
    actionFail("Nothing to update: send at least one of address, description, email, websites, hours.");
  }
  return { props, ignored };
}

// ProductCreate/ProductUpdate (Types/Product.d.ts). Images are optional
// base64 (images: [base64|{base64}] or image_base64) decoded to Buffers
// — WAMediaUpload accepts a Buffer. Price must be a finite number >= 0;
// currency a 3-letter code (default PKR, the shop's currency).
export function buildProductPayload(body = {}, { forCreate = true } = {}) {
  const name = reqString(body.name, "name", 255).trim();
  const price = Number(body.price);
  if (body.price === undefined || body.price === null || body.price === ""
    || !Number.isFinite(price) || price < 0) {
    actionFail("price must be a number of 0 or more.");
  }
  const currency = String(body.currency || "PKR").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    actionFail("currency must be a 3-letter code (for example PKR).");
  }
  const payload = {
    name,
    description: optString(body.description, "description", 2048),
    price,
    currency,
    isHidden: Boolean(body.is_hidden ?? body.isHidden ?? false),
    images: [],
  };
  const retailerId = optString(body.retailer_id ?? body.retailerId, "retailer_id", 255).trim();
  if (retailerId) payload.retailerId = retailerId;
  const url = optString(body.url, "url", 512).trim();
  if (url) {
    try { new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`); }
    catch { actionFail("url is not a valid web address."); }
    payload.url = url;
  }
  const imageInputs = [];
  if (body.images !== undefined) {
    if (!Array.isArray(body.images)) actionFail("images must be a list of base64 images.");
    imageInputs.push(...body.images);
  }
  if (body.image_base64) imageInputs.push(body.image_base64);
  if (imageInputs.length > 10) actionFail("A product can have at most 10 images.");
  payload.images = imageInputs.map((img, i) => decodeBase64Payload(
    typeof img === "string" ? img : img?.base64,
    { field: `images[${i}]`, maxBytes: 5 * 1024 * 1024 },
  ));
  if (forCreate) {
    const origin = String(body.origin_country_code ?? body.originCountryCode ?? "").trim().toUpperCase();
    if (origin && !/^[A-Z]{2}$/.test(origin)) {
      actionFail("origin_country_code must be a 2-letter country code (for example PK).");
    }
    payload.originCountryCode = origin || undefined;
  }
  return payload;
}

// Product (Types/Product.d.ts) -> contract shape; unknown fields are
// dropped rather than echoed raw.
export function normalizeProduct(raw) {
  if (!raw || typeof raw !== "object") return null;
  const price = Number(raw.price);
  return {
    id: raw.id != null ? String(raw.id) : null,
    name: typeof raw.name === "string" ? raw.name : null,
    description: typeof raw.description === "string" ? raw.description : null,
    price: Number.isFinite(price) ? price : null,
    currency: typeof raw.currency === "string" ? raw.currency : null,
    retailer_id: raw.retailerId ?? null,
    url: raw.url ?? null,
    is_hidden: Boolean(raw.isHidden),
    availability: raw.availability ?? null,
    image_urls: raw.imageUrls && typeof raw.imageUrls === "object" ? raw.imageUrls : {},
    review_status: raw.reviewStatus && typeof raw.reviewStatus === "object" ? raw.reviewStatus : {},
  };
}

export function normalizeCatalogCollection(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    id: raw.id != null ? String(raw.id) : null,
    name: typeof raw.name === "string" ? raw.name : null,
    status: raw.status && typeof raw.status === "object"
      ? { status: raw.status.status ?? null, can_appeal: Boolean(raw.status.canAppeal) }
      : null,
    products: (Array.isArray(raw.products) ? raw.products : [])
      .map(normalizeProduct).filter(Boolean),
  };
}

// QuickReplyAction (protococktail IQuickReplyAction + optional
// timestamp for edits). Manual saved replies only — nothing here sends.
export function buildQuickReply(body = {}) {
  const shortcut = reqString(body.shortcut, "shortcut", 64).trim();
  if (/\s/.test(shortcut)) actionFail("shortcut cannot contain spaces (for example: price).");
  const message = reqString(body.message, "message", 4096);
  const quickReply = { shortcut, message };
  if (body.keywords !== undefined) {
    if (!Array.isArray(body.keywords)) actionFail("keywords must be a list of words.");
    if (body.keywords.length > 10) actionFail("keywords has too many entries (max 10).");
    quickReply.keywords = body.keywords.map((k) => {
      const word = String(k || "").trim();
      if (!word || word.length > 64) actionFail("Each keyword must be 1 to 64 characters.");
      return word;
    });
  }
  const labelIds = body.associated_label_ids ?? body.associatedLabelIds;
  if (labelIds !== undefined) {
    if (!Array.isArray(labelIds)) actionFail("associated_label_ids must be a list of label ids.");
    quickReply.associatedLabelIds = labelIds.map((id) => String(id));
  }
  if (body.timestamp !== undefined && body.timestamp !== null && body.timestamp !== "") {
    quickReply.timestamp = String(body.timestamp);
  }
  return quickReply;
}

// LabelActionBody (Types/Label.d.ts). A new label without an id gets a
// timestamp id (WhatsApp label ids are numeric strings) which the
// caller returns so the UI can reference it afterwards.
export function buildLabel(body = {}, { now = Date.now() } = {}) {
  const deleted = Boolean(body.deleted ?? false);
  const name = deleted
    ? optString(body.name, "name", 100).trim()
    : reqString(body.name, "name", 100).trim();
  const color = body.color === undefined ? 0 : Number(body.color);
  if (!Number.isInteger(color) || color < 0 || color > 19) {
    actionFail("color must be a whole number between 0 and 19.");
  }
  const rawId = body.label_id ?? body.id;
  const id = rawId === undefined || rawId === null || rawId === ""
    ? String(now)
    : String(rawId).trim();
  if (!id || id.length > 64) actionFail("label_id is invalid.");
  const label = { id, color, deleted };
  if (name) label.name = name;
  const predefined = body.predefined_id ?? body.predefinedId;
  if (predefined !== undefined && predefined !== null) {
    const n = Number(predefined);
    if (!Number.isInteger(n) || n < 0) actionFail("predefined_id must be a whole number of 0 or more.");
    label.predefinedId = n;
  }
  return label;
}

function requireLabelId(body) {
  const raw = body.label_id ?? body.labelId;
  const id = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!id || id.length > 64) actionFail("label_id is required.");
  return id;
}


// Status audience (Malik 2026-12-18: status posted from Karobar did not
// show on the shop phone). Baileys distributes the status sender key
// ONLY to the devices of the JIDs in statusJidList — there is no
// server-side "all contacts" expansion. Two consequences the old code
// missed: (1) our OWN JID must be in the list or the primary phone /
// other linked devices never receive the key and My Status is invisible
// on mobile; (2) every recipient must be a real, resolvable WhatsApp
// JID — a local-format number (03xx…), a bare LID digit string turned
// into <digits>@s.whatsapp.net, or a number not on WhatsApp silently
// receives nothing while sendMessage still resolves. So: explicit
// PN/LID JIDs are kept as-is (LID-addressed contacts must stay @lid),
// bare phones go through the onWhatsApp-backed resolver and are
// skipped (reported) when they do not resolve, and the own PN + LID
// identities always lead the list.
export async function buildStatusJidList({ recipients, ownJid = null, ownLid = null, resolveTarget = defaultResolveTarget } = {}) {
  if (!Array.isArray(recipients)) actionFail("recipients must be a list of phone numbers.");
  if (recipients.length > MAX_STATUS_RECIPIENTS) {
    actionFail(`recipients has too many entries (max ${MAX_STATUS_RECIPIENTS}).`);
  }
  const own = [normalizeActionJid(ownJid), normalizeActionJid(ownLid)]
    .filter((j) => j && (j.endsWith("@s.whatsapp.net") || j.endsWith("@lid")));
  if (!own.length) {
    actionFail("WhatsApp account identity is not known yet — wait for the connection to finish, then post the status again.");
  }
  const jids = [...new Set(own)];
  const seen = new Set(jids);
  const skipped = [];
  let external = 0;
  for (const entry of recipients) {
    const rawJid = typeof entry === "string" ? entry
      : (entry?.jid || entry?.remote_jid || entry?.phone || "");
    const explicit = normalizeActionJid(rawJid);
    let jid = null;
    if (explicit && (explicit.endsWith("@s.whatsapp.net") || explicit.endsWith("@lid"))) {
      jid = explicit;
    } else {
      const digits = String(rawJid || "").replace(/\D+/g, "");
      // Local format (leading 0) has no country code: <digits>@s.whatsapp.net
      // is a JID that does not exist. Never guess a country code here.
      if (!/^[1-9]\d{6,14}$/.test(digits)) { skipped.push(String(rawJid).slice(0, 32)); continue; }
      const resolved = await resolveTarget({ phone: digits });
      const rj = normalizeActionJid(resolved?.jid);
      if (!rj || !(rj.endsWith("@s.whatsapp.net") || rj.endsWith("@lid"))) {
        skipped.push(digits); continue;
      }
      jid = rj;
    }
    if (seen.has(jid)) continue;
    seen.add(jid);
    jids.push(jid);
    external += 1;
  }
  if (!external) {
    actionFail(skipped.length
      ? "None of the selected contacts could be reached on WhatsApp (check the numbers include the country code) — status was not posted."
      : "Select at least one contact to show the status to.");
  }
  return { jids, external, skipped };
}

// ---------------------------------------------------------------------------
// Action executor. `sock` is the Baileys socket (fake in tests).
// `resolveTarget({phone, jid})` -> { jid } | { error } is injected by the
// agent (its onWhatsApp-backed resolver); the default here is the pure
// explicit-JID / phone-construction fallback used in tests.
// `ownJid` is our linked account JID (profile photo target).
// `onSent(sentMessage)` lets the agent remember outbound messages for
// Baileys retries. Returns { message_id?, data? }; throws ActionError
// (422) for every caller-facing failure, including socket errors wrapped
// with the action name — the HTTP layer never returns a bare 500 for
// /action, per the shared contract.
// ---------------------------------------------------------------------------
const MESSAGE_CONTENT_ACTIONS = new Set([
  "send-text", "react", "edit", "delete-everyone", "pin-message",
  "forward", "send-media", "send-poll", "send-location", "send-contact",
]);
const CHAT_MODIFY_ACTIONS = new Set([
  "star", "delete-for-me", "chat-archive", "chat-mute", "chat-pin",
  "chat-clear", "chat-delete", "mark-unread", "mark-read",
]);
const PRESENCE_TYPES = ["available", "unavailable", "composing", "recording", "paused"];

function defaultResolveTarget({ phone, jid }) {
  const explicit = normalizeActionJid(jid);
  if (explicit) return { jid: explicit };
  const fromPhone = phoneToJid(phone);
  if (fromPhone) return { jid: fromPhone };
  return { error: "Recipient phone number or jid is required." };
}

export async function executeWhatsAppAction({
  sock,
  body = {},
  resolveTarget = defaultResolveTarget,
  ownJid = null,
  ownLid = null,
  ownName = null,
  accountType = "unknown",
  coverPhotoId = null,
  onSent = null,
} = {}) {
  const action = String(body?.action || "").trim();
  if (!action) actionFail("action is required.");
  if (UNSUPPORTED_WHATSAPP_ACTIONS[action]) actionFail(UNSUPPORTED_WHATSAPP_ACTIONS[action]);
  if (!WHATSAPP_ACTIONS.includes(action)) {
    actionFail(`Unknown WhatsApp action "${action.slice(0, 64)}".`);
  }
  // Business-only: a definitively-personal account refuses every action.
  // 'unknown' (detection inconclusive) is allowed — see detectAccountType.
  if (accountType === "personal") actionFail(PERSONAL_ACCOUNT_MESSAGE);
  if (!sock) actionFail("WhatsApp is not connected.");

  const need = (fn) => {
    if (typeof sock[fn] !== "function") {
      actionFail(`"${action}" is not supported by this WhatsApp library build (${fn} missing).`);
    }
    return sock[fn].bind(sock);
  };

  const target = async () => {
    const resolved = await resolveTarget({ phone: body.phone, jid: body.jid });
    if (!resolved?.jid) actionFail(resolved?.error || "Recipient phone number or jid is required.");
    return resolved.jid;
  };

  const groupTarget = async () => {
    const jid = await target();
    if (!isGroupJid(jid)) actionFail("A group jid (…@g.us) is required for this action.");
    return jid;
  };

  const newsletterTarget = async () => {
    // Bare newsletter ids are accepted for newsletter actions only (a bare
    // digit string is unambiguous there, unlike group vs phone).
    const raw = String(body.jid || "").trim();
    if (/^\d+$/.test(raw)) return `${raw}@newsletter`;
    const jid = await target();
    if (!isNewsletterJid(jid)) actionFail("A newsletter jid (…@newsletter) is required for this action.");
    return jid;
  };

  const send = async (jid, content, options = {}) => {
    const sent = await need("sendMessage")(jid, content, options);
    try { onSent?.(sent); } catch { /* remembering must never fail a send */ }
    return { message_id: sent?.key?.id || null };
  };

  try {
    // --- Message-shaped actions (sendMessage content) ---
    if (MESSAGE_CONTENT_ACTIONS.has(action)) {
      const jid = await target();
      const { content, options } = buildActionContent(action, body, { jid });
      return await send(jid, content, options);
    }

    // --- Chat-shaped actions (chatModify app-state patches) ---
    if (CHAT_MODIFY_ACTIONS.has(action)) {
      const jid = await target();
      await need("chatModify")(buildChatModification(action, body, jid), jid);
      return {};
    }

    switch (action) {
      case "block":
      case "unblock": {
        const jid = await target();
        if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid")) {
          actionFail("Only a contact (phone number) can be blocked or unblocked.");
        }
        await need("updateBlockStatus")(jid, action);
        return { data: { jid, blocked: action === "block" } };
      }
      case "blocklist": {
        const list = await need("fetchBlocklist")();
        return { data: (Array.isArray(list) ? list : []).filter((j) => typeof j === "string" && j) };
      }
      case "disappearing": {
        const jid = await target();
        const { content } = buildActionContent(action, body, { jid }); // validates duration
        if (isGroupJid(jid)) {
          // Groups take the group-settings path, not a protocol message.
          await need("groupToggleEphemeral")(jid, content.disappearingMessagesInChat);
          return { data: { jid, duration_seconds: content.disappearingMessagesInChat } };
        }
        const sent = await send(jid, content);
        return { ...sent, data: { jid, duration_seconds: content.disappearingMessagesInChat } };
      }
      case "group-create": {
        const subject = reqString(body.subject, "subject", 100).trim();
        const { jids } = requirePhoneList(body.participants, { field: "participants" });
        const meta = await need("groupCreate")(subject, jids);
        if (!meta?.id) actionFail("WhatsApp did not return the new group. Try again.");
        return { data: { jid: meta.id, subject: meta.subject || subject } };
      }
      case "group-participants": {
        const jid = await groupTarget();
        const op = String(body.op || "").trim().toLowerCase();
        if (!["add", "remove", "promote", "demote"].includes(op)) {
          actionFail("op must be one of: add, remove, promote, demote.");
        }
        const { jids } = requirePhoneList(body.participants, { field: "participants" });
        const results = await need("groupParticipantsUpdate")(jid, jids, op);
        return {
          data: {
            jid,
            op,
            results: (Array.isArray(results) ? results : []).map((r) => ({
              jid: r?.jid || null,
              status: r?.status || null,
            })),
          },
        };
      }
      case "group-subject": {
        const jid = await groupTarget();
        const subject = reqString(body.subject, "subject", 100).trim();
        await need("groupUpdateSubject")(jid, subject);
        return { data: { jid, subject } };
      }
      case "group-description": {
        const jid = await groupTarget();
        const description = optString(body.description, "description", 2048);
        // Empty string clears the description (Baileys: undefined = remove).
        await need("groupUpdateDescription")(jid, description.trim() ? description : undefined);
        return { data: { jid, description: description.trim() ? description : null } };
      }
      case "group-leave": {
        const jid = await groupTarget();
        await need("groupLeave")(jid);
        return { data: { jid } };
      }
      case "group-invite-code": {
        const jid = await groupTarget();
        const code = await need("groupInviteCode")(jid);
        if (!code) actionFail("WhatsApp did not return an invite code (you may not be a group admin).");
        return { data: { jid, code, url: `https://chat.whatsapp.com/${code}` } };
      }
      case "group-join": {
        let code = reqString(body.code, "code", 512).trim();
        const urlMatch = code.match(/chat\.whatsapp\.com\/([A-Za-z0-9]+)/);
        if (urlMatch) code = urlMatch[1];
        if (!/^[A-Za-z0-9]{10,64}$/.test(code)) actionFail("code must be a WhatsApp group invite code or invite link.");
        const jid = await need("groupAcceptInvite")(code);
        if (!jid) actionFail("WhatsApp did not accept the invite code (it may have expired or been revoked).");
        return { data: { jid } };
      }
      case "group-setting": {
        const jid = await groupTarget();
        const setting = String(body.setting || "").trim().toLowerCase();
        if (!["announcement", "not_announcement", "locked", "unlocked"].includes(setting)) {
          actionFail("setting must be one of: announcement, not_announcement, locked, unlocked.");
        }
        await need("groupSettingUpdate")(jid, setting);
        return { data: { jid, setting } };
      }
      case "group-metadata": {
        const jid = await groupTarget();
        const meta = await need("groupMetadata")(jid);
        if (!meta) actionFail("WhatsApp did not return group details.");
        return {
          data: {
            jid: meta.id || jid,
            subject: meta.subject || null,
            description: meta.desc || null,
            size: meta.size ?? (Array.isArray(meta.participants) ? meta.participants.length : null),
            announce: Boolean(meta.announce),
            restrict: Boolean(meta.restrict),
            ephemeral_duration: meta.ephemeralDuration ?? null,
            participants: (Array.isArray(meta.participants) ? meta.participants : []).map((p) => ({
              jid: p?.id || null,
              admin: p?.admin || (p?.isSuperAdmin ? "superadmin" : p?.isAdmin ? "admin" : null),
            })),
          },
        };
      }
      case "broadcast-send": {
        // Honest broadcast: Baileys 7.1.1 has no broadcast-list API, so
        // each recipient gets an individual message (exactly what the
        // recipient sees from a real broadcast list). Sequential sends,
        // per-recipient failures reported — never a fake all-sent.
        const text = reqString(body.text, "text", 65536);
        const { phones } = requirePhoneList(body.recipients, {
          field: "recipients", max: MAX_BROADCAST_RECIPIENTS,
        });
        let sent = 0;
        const failed = [];
        for (const phone of phones) {
          try {
            const resolved = await resolveTarget({ phone });
            if (!resolved?.jid) throw new Error(resolved?.error || "unresolvable");
            const msg = await need("sendMessage")(resolved.jid, { text });
            try { onSent?.(msg); } catch { /* ignore */ }
            sent += 1;
          } catch {
            failed.push(phone);
          }
        }
        return { data: { sent, failed } };
      }
      case "status-post": {
        // Audience first: own JID(s) + verified recipient JIDs (see
        // buildStatusJidList) — without the own JID the status never
        // appears on the shop phone, and unverified numbers silently
        // receive nothing.
        const { jids, external, skipped } = await buildStatusJidList({
          recipients: body.recipients, ownJid, ownLid, resolveTarget,
        });
        const { content } = buildActionContent(action, body, { jid: "status@broadcast" });
        const options = { statusJidList: jids, broadcast: true };
        const bg = optString(body.background_color, "background_color", 32).trim();
        if (bg) options.backgroundColor = bg;
        if (body.font != null) {
          const font = Number(body.font);
          if (!Number.isInteger(font) || font < 0 || font > 10) actionFail("font must be a whole number between 0 and 10.");
          options.font = font;
        }
        // Status privacy can still hide the post from some/all of the
        // audience (e.g. "Nobody" / "Only share with…"). Never change it
        // silently — report it so the UI can warn honestly. A failed
        // privacy read must not block the post.
        let privacy = null;
        try {
          if (typeof sock.fetchPrivacySettings === "function") {
            const raw = await sock.fetchPrivacySettings(false);
            privacy = normalizePrivacySettings(raw).status || null;
          }
        } catch { privacy = null; }
        const sent = await send("status@broadcast", content, options);
        return {
          ...sent,
          data: {
            recipients: external,
            status_jid_list: jids.length,
            skipped: skipped.length,
            ...(privacy ? { privacy } : {}),
            ...(privacy === "none"
              ? { warning: "Status privacy is set to Nobody, so contacts will not see this status. Change it in WhatsApp Settings > Privacy > Status." }
              : {}),
          },
        };
      }
      case "profile-name": {
        const name = reqString(body.name, "name", 25).trim();
        await need("updateProfileName")(name);
        return { data: { name } };
      }
      case "profile-status": {
        const status = optString(body.status, "status", 139);
        if (body.status == null) actionFail("status is required (use an empty string to clear it).");
        await need("updateProfileStatus")(status);
        return { data: { status } };
      }
      case "profile-photo": {
        const me = normalizeActionJid(ownJid);
        if (!me) actionFail("WhatsApp is not connected.");
        const buffer = decodeBase64Payload(body.base64, { field: "base64", maxBytes: 5 * 1024 * 1024 });
        await need("updateProfilePicture")(me, buffer);
        return {};
      }
      case "profile-photo-remove": {
        const me = normalizeActionJid(ownJid);
        if (!me) actionFail("WhatsApp is not connected.");
        await need("removeProfilePicture")(me);
        return {};
      }
      case "privacy-get": {
        const raw = await need("fetchPrivacySettings")(true);
        return { data: normalizePrivacySettings(raw) };
      }
      case "privacy-set": {
        const key = String(body.key || "").trim().toLowerCase();
        const value = normalizePrivacyValue(key, body.value);
        await need(PRIVACY_ACTIONS[key].fn)(value);
        return { data: { key, value } };
      }
      case "presence": {
        const type = String(body.type || "").trim().toLowerCase();
        if (!PRESENCE_TYPES.includes(type)) {
          actionFail(`type must be one of: ${PRESENCE_TYPES.join(", ")}.`);
        }
        let jid = null;
        if (body.jid || body.phone) jid = await target();
        if (!jid && ["composing", "recording", "paused"].includes(type)) {
          actionFail(`A chat (jid or phone) is required for ${type} presence.`);
        }
        await need("sendPresenceUpdate")(type, jid || undefined);
        return { data: { type, jid } };
      }
      case "reject-call": {
        const callId = reqString(body.call_id, "call_id", 256).trim();
        const fromJid = normalizeActionJid(body.from_jid);
        if (!fromJid) actionFail("from_jid must be the caller's WhatsApp jid.");
        await need("rejectCall")(callId, fromJid);
        return {};
      }
      case "newsletter-create": {
        const name = reqString(body.name, "name", 100).trim();
        const description = optString(body.description, "description", 512);
        const meta = await need("newsletterCreate")(name, description || undefined);
        if (!meta?.id) actionFail("WhatsApp did not return the new channel. Try again.");
        return {
          data: {
            jid: meta.id,
            name: meta.name || name,
            description: meta.description || description || null,
            invite: meta.invite || null,
          },
        };
      }
      case "newsletter-follow":
      case "newsletter-unfollow":
      case "newsletter-mute":
      case "newsletter-unmute": {
        const jid = await newsletterTarget();
        const fn = {
          "newsletter-follow": "newsletterFollow",
          "newsletter-unfollow": "newsletterUnfollow",
          "newsletter-mute": "newsletterMute",
          "newsletter-unmute": "newsletterUnmute",
        }[action];
        await need(fn)(jid);
        return { data: { jid } };
      }
      case "newsletter-react": {
        const jid = await newsletterTarget();
        const serverId = reqString(
          body.server_id == null ? "" : String(body.server_id), "server_id", 64,
        ).trim();
        if (typeof body.emoji !== "string") actionFail("emoji is required (use an empty string to remove a reaction).");
        if (body.emoji.length > 64) actionFail("emoji is too long.");
        await need("newsletterReactMessage")(jid, serverId, body.emoji);
        return { data: { jid, server_id: serverId } };
      }
      case "community-create": {
        const subject = reqString(body.subject, "subject", 100).trim();
        const description = optString(body.body, "body", 2048);
        const meta = await need("communityCreate")(subject, description);
        if (!meta?.id) actionFail("WhatsApp did not return the new community. Try again.");
        return { data: { jid: meta.id, subject: meta.subject || subject } };
      }
      case "community-leave": {
        const raw = String(body.jid || "").trim();
        const jid = normalizeActionJid(raw) || (await target());
        if (!isGroupJid(jid)) actionFail("A community jid (…@g.us) is required for this action.");
        await need("communityLeave")(jid);
        return { data: { jid } };
      }
      // --- WhatsApp Business (2026-12-18) ---
      case "business-profile-get": {
        const me = normalizeActionJid(ownJid);
        if (!me) actionFail("WhatsApp is not connected.");
        const raw = await need("getBusinessProfile")(me);
        const profile = normalizeBusinessProfile(raw, { name: ownName });
        return {
          data: {
            ...profile,
            account_type: profile.is_business ? "business" : "personal",
          },
        };
      }
      case "business-profile-update": {
        const { props, ignored } = buildBusinessProfileUpdate(body);
        // Baileys' own spelling (updateBussinesProfile) — verified 7.1.1.
        await need("updateBussinesProfile")(props);
        return {
          data: {
            updated: Object.keys(props),
            ...(ignored.includes("category")
              ? { category_read_only: true, category_note: "Business category is read-only here — change it in the WhatsApp Business app." }
              : {}),
            ...(ignored.includes("name")
              ? { name_note: "Business name was not changed here — use the profile-name action." }
              : {}),
          },
        };
      }
      case "business-cover-photo": {
        const buffer = decodeBase64Payload(body.base64, {
          field: "base64", maxBytes: 5 * 1024 * 1024,
        });
        const id = await need("updateCoverPhoto")(buffer);
        return { data: { cover_photo_id: id == null ? null : String(id) } };
      }
      case "business-cover-remove": {
        // Baileys removeCoverPhoto(id) needs the cover id; the profile
        // payload does not expose it in 7.1.1, so it must come from the
        // caller or from the agent's last cover-photo upload.
        const rawId = body.cover_photo_id ?? body.id ?? coverPhotoId;
        const id = rawId === undefined || rawId === null ? "" : String(rawId).trim();
        if (!id) {
          actionFail("cover_photo_id is required to remove the cover photo (WhatsApp does not report the current cover id here — upload a cover photo from Karobar first, or remove it in the WhatsApp Business app).");
        }
        await need("removeCoverPhoto")(id);
        return { data: { cover_photo_id: id, removed: true } };
      }
      case "catalog-get": {
        const me = normalizeActionJid(ownJid);
        if (!me) actionFail("WhatsApp is not connected.");
        const limitRaw = body.limit === undefined ? 50 : Number(body.limit);
        if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) {
          actionFail("limit must be a whole number between 1 and 100.");
        }
        const cursor = optString(body.cursor, "cursor", 512).trim();
        const catalog = await need("getCatalog")({
          jid: me, limit: limitRaw, ...(cursor ? { cursor } : {}),
        });
        let collections = [];
        let collectionsError = null;
        if (typeof sock.getCollections === "function") {
          try {
            const raw = await sock.getCollections(me, limitRaw);
            collections = (Array.isArray(raw?.collections) ? raw.collections : [])
              .map(normalizeCatalogCollection).filter(Boolean);
          } catch (err) {
            // Products are the answer; a collections failure is reported,
            // not allowed to sink the whole catalog read.
            collectionsError = String(err?.message || err).slice(0, 200);
          }
        }
        return {
          data: {
            products: (Array.isArray(catalog?.products) ? catalog.products : [])
              .map(normalizeProduct).filter(Boolean),
            next_cursor: catalog?.nextPageCursor ?? null,
            collections,
            ...(collectionsError ? { collections_error: collectionsError } : {}),
          },
        };
      }
      case "product-create": {
        const payload = buildProductPayload(body, { forCreate: true });
        const product = await need("productCreate")(payload);
        return { data: { product: normalizeProduct(product) } };
      }
      case "product-update": {
        const rawId = body.product_id ?? body.id;
        const productId = rawId === undefined || rawId === null ? "" : String(rawId).trim();
        if (!productId || productId.length > 128) actionFail("product_id is required.");
        const payload = buildProductPayload(body, { forCreate: false });
        const product = await need("productUpdate")(productId, payload);
        return { data: { product: normalizeProduct(product) } };
      }
      case "product-delete": {
        const idsIn = Array.isArray(body.product_ids) ? body.product_ids
          : (body.product_id ?? body.id) !== undefined ? [body.product_id ?? body.id] : null;
        if (!idsIn || !idsIn.length) actionFail("product_id (or product_ids) is required.");
        if (idsIn.length > 100) actionFail("product_ids has too many entries (max 100).");
        const ids = idsIn.map((v) => String(v ?? "").trim());
        if (ids.some((id) => !id || id.length > 128)) actionFail("Every product id must be a non-empty id.");
        const result = await need("productDelete")(ids);
        return { data: { deleted: Number(result?.deleted) || 0, product_ids: ids } };
      }
      case "quick-reply-save": {
        const quickReply = buildQuickReply(body);
        await need("addOrEditQuickReply")(quickReply);
        return {
          data: {
            shortcut: quickReply.shortcut,
            ...(quickReply.timestamp ? { timestamp: quickReply.timestamp } : {}),
          },
        };
      }
      case "quick-reply-remove": {
        const raw = body.timestamp;
        const timestamp = raw === undefined || raw === null ? "" : String(raw).trim();
        if (!timestamp) actionFail("timestamp is required to remove a quick reply.");
        await need("removeQuickReply")(timestamp);
        return { data: { timestamp, removed: true } };
      }
      case "label-save": {
        const label = buildLabel(body);
        // addLabel(jid, body): the jid does not enter the syncd index
        // (label_edit + label id) — pass our own JID when known.
        await need("addLabel")(normalizeActionJid(ownJid) || "", label);
        return { data: { label } };
      }
      case "label-chat-add":
      case "label-chat-remove": {
        const jid = await target();
        const labelId = requireLabelId(body);
        await need(action === "label-chat-add" ? "addChatLabel" : "removeChatLabel")(jid, labelId);
        return { data: { jid, label_id: labelId, labeled: action === "label-chat-add" } };
      }
      case "label-message-add":
      case "label-message-remove": {
        const jid = await target();
        const labelId = requireLabelId(body);
        const messageId = reqString(
          body.target_id ?? body.provider_message_id ?? body.message_id, "message_id", 128,
        ).trim();
        await need(action === "label-message-add" ? "addMessageLabel" : "removeMessageLabel")(
          jid, messageId, labelId,
        );
        return {
          data: {
            jid, message_id: messageId, label_id: labelId,
            labeled: action === "label-message-add",
          },
        };
      }
      default:
        actionFail(`Unknown WhatsApp action "${action}".`);
    }
  } catch (err) {
    if (err instanceof ActionError) throw err;
    // Socket/protocol failure: surface WhatsApp's reason, capped, with no
    // payload echo (bodies must never reach logs or error strings).
    const detail = String(err?.message || err || "unknown error").slice(0, 300);
    throw new ActionError(`WhatsApp ${action} failed: ${detail}`);
  }
}
