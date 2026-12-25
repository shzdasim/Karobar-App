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
 * History sync (2026-12-09, completeness pass 2026-12-11): on first link
 * Baileys fires `messaging-history.set` with the phone's
 * chats/contacts/messages. The sidecar accumulates each chunk (capped:
 * 500 chats / 200 msgs per chat / 10000 msgs total / 2000 contacts) and
 * POSTs it as ONE batch to /agent/history-sync. History rows are stored
 * with source='history' and never notify; fromMe history messages store
 * as outbound/sent; groups are skipped. Historical media IS downloaded
 * now — paced, age- and count-bounded (see whatsapp-agent-lib.mjs) — and
 * backfilled onto the stored rows; expired media keeps its type label.
 * Live completeness: phone-sent (fromMe) messages are captured, offline
 * catch-up ("append") messages store as source='offline' (never toast),
 * app-state read/archive/pin/mute syncs via chats.update, and
 * edits/revokes/reactions are forwarded. Older history per chat can be
 * pulled on demand (POST /fetch-older -> sock.fetchMessageHistory; the
 * phone answers via an ON_DEMAND messaging-history.set).
 *
 * Endpoints (127.0.0.1:3002 by default, x-api-key required on ALL of them):
 *   GET  /status         -> Live connection state, QR code Data URL, pairing code, connected phone,
 *                            outbox pending/dead counts + last error, skip counters
 *   POST /pair-code      -> Request 8-digit phone number pairing code { phone: "923001234567" }
 *   POST /send-text      -> Send a text message { phone, text }
 *   POST /send-image     -> Send normal image message { phone, image_base64, image_mime, caption }
 *   POST /send-interactive -> Send native-flow product cards { phone, message, cards, content, header_image? }
 *   POST /send-document  -> Send actual PDF Buffer + caption { phone, filename, document_base64, caption }
 *   POST /refresh-profile-photo -> Re-fetch a contact's profile picture { phone } (force, 200 + ok:false when hidden/missing)
 *   POST /fetch-older    -> Ask phone for older messages in one chat { remote_jid, oldest_message_id, oldest_timestamp, oldest_from_me, count } (rate-limited; answer arrives via messaging-history.set)
 *   POST /resync-app-state -> Re-pull read/archive/pin/mute chat states (rate-limited 1/min)
 *   POST /read-messages  -> Send read receipts for one chat { phone, keys[] } (sock.readMessages + chatModify markRead, best-effort)
 *   POST /action         -> Full-features action dispatch { action, jid?, phone?, ...payload }
 *                            -> { ok:true, message_id, data? } | 422 { ok:false, message }
 *                            (send-text/react/edit/delete/forward/star/pin, chat archive/mute/pin/
 *                            clear/delete/mark-unread, block/blocklist, disappearing, media/poll/
 *                            location/contact, groups, broadcast-send, status-post, profile/privacy,
 *                            presence, reject-call, newsletters, communities, Business
 *                            profile/catalog/quick-replies/labels — see
 *                            WHATSAPP_ACTIONS in whatsapp-agent-lib.mjs).
 *                            Business accounts ONLY: a personal account is unlinked
 *                            on connect (status 'personal_blocked', fresh QR).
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
  generateWAMessageFromContent,
  prepareWAMessageMedia,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import pino from "pino";
import httpsProxyAgentPkg from "https-proxy-agent";
const { HttpsProxyAgent } = httpsProxyAgentPkg;
import {
  computeBackoffDelay,
  isRegistrationRefusal,
  shouldStopRegistrationRetry,
  REGISTRATION_REFUSED_MESSAGE,
  resolveWhatsAppBrowser,
  loadBreakerState,
  saveBreakerState,
  recordRegistrationRefusal,
  resetBreakerState,
  breakerCooldownRemainingMs,
  createGenerationGuard,
  buildRegistrationDiagnostics,
  classifyConnectionClose,
  describeDisconnect,
  normalizePairingPhone,
  formatPairingCode,
  redactPairingCode,
  decidePairingRequest,
  PAIRING_CODE_TTL_MS,
  extractPhoneFromJid,
  extractPhoneFromKey,
  extractMessageText,
  extractSelectionId,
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
  withTimeout,
  unwrapMessageContent,
  MAX_MEDIA_BYTES,
  buildLidPnMap,
  resolveHistoryChatPhone,
  resolveHistoryContactPhone,
  historyContactDisplayName,
  capHistoryBatch,
  historyMediaEligible,
  clampOnDemandCount,
  sourceForUpsertType,
  chatStateFromUpdate,
  normalizeReadMessageKeys,
  buildMarkReadModification,
  extractEditedText,
  extractReaction,
  isRevokeUpdate,
  MAX_HISTORY_MEDIA_PER_RUN,
  HISTORY_MEDIA_PACE_MS,
  MAX_HISTORY_PROFILE_PHOTOS_PER_RUN,
  Outbox,
  executeWhatsAppAction,
  ActionError,
  detectAccountType,
  PERSONAL_ACCOUNT_MESSAGE,
  chatKindForJid,
  normalizeActionJid,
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
const BREAKER_FILE = path.join(BASE_STORAGE_DIR, "registration-breaker.json");
const EVENTS_URL = (process.env.WHATSAPP_EVENTS_URL || "").trim();
// History sync posts to the sibling endpoint of the events URL:
// <server>/api/whatsapp/agent/events -> <server>/api/whatsapp/agent/history-sync
const HISTORY_SYNC_URL = EVENTS_URL.endsWith("/events")
  ? EVENTS_URL.slice(0, -"/events".length) + "/history-sync"
  : "";
const CHAT_STATE_URL = EVENTS_URL.endsWith("/events")
  ? EVENTS_URL.slice(0, -"/events".length) + "/chat-state"
  : "";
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

// Platform browser identity (2026-12-12, see whatsapp-agent-lib.mjs):
// win32 -> windows Desktop (desktop-class, deep history, shop PC),
// darwin -> macOS Chrome (links; DARWIN Desktop 428s pre-QR, Windows
// identity also 428s on a Mac), linux -> ubuntu Desktop.
// KAROBAR_WHATSAPP_BROWSER overrides for diagnostics. Applies at
// registration only — an existing linked session is never forced to
// re-link by an identity change.
const browserIdentity = resolveWhatsAppBrowser({
  platform: process.platform,
  override: process.env.KAROBAR_WHATSAPP_BROWSER,
  browsers: Browsers,
});
if (browserIdentity.invalid_override) {
  console.log(
    `[WhatsApp Agent] Ignoring invalid KAROBAR_WHATSAPP_BROWSER="${browserIdentity.invalid_override}" ` +
    `(valid: windows-desktop, macos-chrome, macos-desktop, windows-chrome, ubuntu-desktop); using ${browserIdentity.key}.`
  );
}
console.log(
  `[WhatsApp Agent] Browser identity: ${browserIdentity.key} ${JSON.stringify(browserIdentity.tuple)} ` +
  `(platform=${process.platform}, source=${browserIdentity.source}, history_class=${browserIdentity.history_class})`
);

// Baileys identity for diagnostics: prove which package actually loaded
// (stale bundled sidecar vs pulled code was a prime 428 suspect).
function baileysDiagnostics() {
  let modulePath = null;
  let version = null;
  try { modulePath = import.meta.resolve("@whiskeysockets/baileys"); } catch { /* older Node */ }
  try {
    const pkgPath = path.join(ROOT_DIR, "node_modules", "@whiskeysockets", "baileys", "package.json");
    version = JSON.parse(fs.readFileSync(pkgPath, "utf8"))?.version || null;
    if (!modulePath) modulePath = pkgPath;
  } catch { /* diagnostics only */ }
  return { baileys_version: version, baileys_module_path: modulePath };
}
const BAILEYS_DIAGNOSTICS = baileysDiagnostics();

let sock = null;
let connectionStatus = "starting"; // 'starting' | 'connecting' | 'qr_ready' | 'connected' | 'disconnected' | 'error' | 'personal_blocked'
// Business-only enforcement (2026-12-18): Karobar connects WhatsApp
// Business accounts only. On every connection open the account type is
// detected via getBusinessProfile(ownJid) (lib detectAccountType):
// business -> allowed; definitively personal (void/empty profile) ->
// logout + clear auth + fresh QR in 'personal_blocked' state;
// inconclusive (network error) -> 'unknown', allowed, retried next open.
let accountType = "unknown"; // 'business' | 'personal' | 'unknown'
let businessProfile = null; // normalized summary for /status + runtime meta
let businessCoverPhotoId = null; // last cover id WE uploaded (remove needs it)
let accountDetectionPending = false;
let personalBlocked = false; // sticky until a Business account links
let personalBlockGeneration = null; // close handler must not fight teardown
let qrRaw = null;
let qrDataUrl = null;
let qrUpdatedAt = null;
let pairingCode = null;
let pairingCodeExpiresAt = null;
let lastPairingRequestAt = 0;
let authRegistered = false;
let connectedUser = null;
let lastError = null;
let reconnectTimer = null;
let reconnectAttempt = 0;
// Registration circuit breaker (2026-12-12): consecutive pre-QR closes
// with 428/403, PERSISTED across restarts (registration-breaker.json,
// 0600) so restarting the app cannot reset the hammer. Manual Connect
// does not reset during an active cooldown; QR/open resets. Auth is
// never cleared on 428. See whatsapp-agent-lib.mjs.
let breakerState = loadBreakerState(BREAKER_FILE);
let registrationRefusals = breakerState.refusals;
let sawQrOrOpen = false;
let lastDisconnectDetail = null;
let nextReconnectAt = breakerState.cooldown_until && breakerCooldownRemainingMs(breakerState) > 0
  ? breakerState.cooldown_until
  : null;
const socketGuard = createGenerationGuard();
let registrationDiagnostics = null;
let registrationAttemptStartedAt = null;

function persistBreaker() {
  registrationRefusals = breakerState.refusals;
  try { breakerState = saveBreakerState(BREAKER_FILE, breakerState); }
  catch (err) { console.error(`[WhatsApp Agent] breaker_save_failed: ${err?.message || err}`); }
}

function resetBreaker() {
  if (breakerState.refusals === 0 && !breakerState.cooldown_until) return;
  breakerState = resetBreakerState();
  nextReconnectAt = null;
  persistBreaker();
}

function refreshDiagnostics(patch = {}) {
  registrationDiagnostics = buildRegistrationDiagnostics({
    ...(registrationDiagnostics || {}),
    attempt_id: registrationDiagnostics?.attempt_id || null,
    socket_generation: socketGuard.current(),
    started_at_ms: registrationAttemptStartedAt,
    node_version: process.version,
    electron_version: process.versions.electron || null,
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
    ...BAILEYS_DIAGNOSTICS,
    browser_key: browserIdentity.key,
    browser_tuple: browserIdentity.tuple,
    browser_source: browserIdentity.source,
    history_class: browserIdentity.history_class,
    sync_full_history: true,
    proxy_enabled: Boolean(proxyAgent),
    auth_registered: authRegistered,
    saw_qr_or_open: sawQrOrOpen,
    registration_refusals: registrationRefusals,
    cooldown_until: breakerState.cooldown_until,
    ...patch,
  });
  return registrationDiagnostics;
}

function logDiagnostics(event) {
  console.log(`[WhatsApp Agent] registration_diagnostic ${JSON.stringify({ event, ...refreshDiagnostics() })}`);
}
let isStartingSocket = false;
let shuttingDown = false;

// Inbound skip counters — nothing is skipped silently. Group, status,
// newsletter and broadcast-list messages are FORWARDED as events with
// remote_jid + chat_kind + participant preserved (2026-12-18 full
// features; the server owns storage). group/broadcast stay in the shape
// for /status compatibility and now remain 0.
const skipped = { group: 0, broadcast: 0, no_key: 0, no_content: 0 };
// Sync-completeness counters (2026-12-11), surfaced in /status.
const syncCounters = {
  from_me_stored: 0,
  offline_stored: 0,
  chat_state_updates: 0,
  reactions: 0,
  edits: 0,
  revokes: 0,
  on_demand_requests: 0,
  on_demand_last_at: null,
  on_demand_last_request_id: null,
  on_demand_answers: 0,
  on_demand_empty_answers: 0,
  on_demand_last_answer_at: null,
  on_demand_last_answer_session_id: null,
  on_demand_last_answer_messages: null,
  app_state_resyncs: 0,
  group_stored: 0,
  status_stored: 0,
  newsletter_stored: 0,
  broadcast_stored: 0,
  actions_executed: 0,
  actions_failed: 0,
};
const historyMedia = { queued: 0, downloaded: 0, failed: 0, skipped_old: 0, skipped_cap: 0 };
let fetchOlderInFlight = false;
const fetchOlderLastByChat = new Map();
let lastAppStateResyncAt = 0;
const historyPhotos = { queued: 0, downloaded: 0, failed: 0 };
let inboundSeen = 0;
let inboundStored = 0;
// Live-inbound liveness (2026-12-12): "Connected" only proves a socket
// opened once. These stamps prove messages are actually flowing — a
// zombie session (socket open, nothing arriving) is visible in /status
// as connected + last_message_received_at hours old.
const liveness = {
  socket_open_at: null,
  last_connection_update_at: null,
  last_event_at: null,
  last_event_kind: null,
  last_upsert_at: null,
  last_upsert_type: null,
  last_upsert_count: 0,
  last_message_received_at: null,
  last_message_stored_at: null,
  upsert_batches: 0,
};
function touchEvent(kind) {
  liveness.last_event_at = new Date().toISOString();
  liveness.last_event_kind = kind;
}

// ---------------------------------------------------------------------------
// History sync (2026-12-09, link-time sync): on first link Baileys fires
// `messaging-history.set` with the phone's chats/contacts/messages — the
// same data WhatsApp Web shows after linking. The sidecar forwards each
// chunk as ONE batched POST to /agent/history-sync (direct fetch with
// batch-level retry, NOT the one-by-one outbox). The server stores the
// batch idempotently (UNIQUE provider_message_id) and the batch is marked
// source='history' so it can NEVER toast or desktop-notify (see the
// source=live filter on the fresh-message fetches).
//
// Reconnects do NOT re-push history (Baileys: accountSyncCounter > 0 skips
// the wait and goes Online immediately — the device already has its data).
// The gap is covered two ways: WhatsApp itself delivers messages that
// arrived while this device was offline as messages.upsert type='append'
// (stored source='offline', never toast), and older history per chat can
// be pulled on demand via POST /fetch-older (sock.fetchMessageHistory —
// the phone answers with an ON_DEMAND messaging-history.set, handled by
// the same merge below). There is no whole-account re-sync API; a fresh
// full sync still needs unlink + re-link, which we never force.
// ---------------------------------------------------------------------------
const historySync = {
  state: "idle", // 'idle' | 'syncing' | 'done' | 'paused'
  sync_type: null,
  progress: null,
  chats: 0,
  contacts: 0,
  messages: 0,
  started_at: null,
  completed_at: null,
  error: null,
  // Cumulative since sidecar start (2026-12-12): chats/messages above
  // are pending-batch sizes that reset on flush; these totals are what
  // actually arrived, so "no chunks" vs "empty chunks" vs "merged but
  // deduped" is readable from /status and the Settings panel.
  chunks_received: 0,
  messages_merged_total: 0,
  chats_merged_total: 0,
};
// Pending batch, accumulated across chunks and cleared only on a successful
// POST (a failed POST keeps everything for the retry timer). Keyed so
// overlapping chunks dedupe in memory before they reach the server.
const pendingHistory = {
  chats: new Map(), // phone -> { phone, name, unread_count, conversation_timestamp }
  contacts: new Map(), // phone -> { phone, display_name }
  messages: new Map(), // provider_message_id -> history event
};
const historySkipped = { group: 0, broadcast: 0, no_key: 0, no_content: 0 };
// Paced history-media queue: { wamessage, event } jobs drained one at a
// time with a delay; completed downloads are POSTed as a follow-up
// history batch and backfilled server-side onto rows stored without
// media (INSERT IGNORE + media UPDATE where media_path IS NULL).
const historyMediaQueue = [];
const historyMediaSeen = new Set();
let historyMediaWorkerRunning = false;
const historyPhotoQueue = [];
const historyPhotoSeen = new Set();
let historyPhotoWorkerRunning = false;
let historyRetryTimer = null;

async function postHistoryBatch(payload) {
  if (!HISTORY_SYNC_URL) return { ok: false, error: "history_sync_url_not_configured" };
  // Batch-level retry: 3 attempts, short backoff. The POST is idempotent
  // server-side (INSERT IGNORE on provider_message_id), so a retry after
  // a dropped response is safe — it re-stores nothing.
  let lastError = "unknown";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 15000);
    try {
      const resp = await fetch(HISTORY_SYNC_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
        body: JSON.stringify(payload),
        signal: ctrl.signal,
      });
      const json = await resp.json().catch(() => ({}));
      if (resp.ok) return { ok: true, status: resp.status, data: json };
      lastError = json?.message || `http_${resp.status}`;
      // A 4xx is a bad payload, not a transient failure — retrying the
      // same batch would never help, so stop and surface it.
      if (resp.status >= 400 && resp.status < 500) return { ok: false, status: resp.status, error: lastError };
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      clearTimeout(t);
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, attempt === 1 ? 500 : 1500));
  }
  return { ok: false, error: lastError };
}

async function flushHistoryBatch() {
  // Same Business-only hold as the outbox: a personal account's history
  // is never imported (the pending batch is cleared on block).
  if (accountType === "personal" || accountDetectionPending) {
    return { ok: false, held: true, error: "account_type_pending_or_personal" };
  }
  if (pendingHistory.chats.size === 0 && pendingHistory.contacts.size === 0 && pendingHistory.messages.size === 0) {
    return { ok: true, empty: true };
  }
  const batch = capHistoryBatch({
    chats: [...pendingHistory.chats.values()],
    contacts: [...pendingHistory.contacts.values()],
    messages: [...pendingHistory.messages.values()],
  });
  const payload = {
    account_phone: connectedUser?.phone || null,
    chats: batch.chats,
    contacts: batch.contacts,
    messages: batch.messages,
    sync_type: historySync.sync_type,
    progress: historySync.progress,
    is_latest: false,
    dropped: batch.dropped,
  };
  const result = await postHistoryBatch(payload);
  if (result.ok) {
    // The capped batch IS the working set: rows the cap dropped are
    // intentionally never synced, so the whole pending set clears.
    pendingHistory.chats.clear();
    pendingHistory.contacts.clear();
    pendingHistory.messages.clear();
    historySync.error = null;
    if (historyRetryTimer) {
      clearTimeout(historyRetryTimer);
      historyRetryTimer = null;
    }
    console.log(`[WhatsApp Agent] History sync batch stored: ${batch.messages.length} messages, ${batch.chats.length} chats, ${batch.contacts.length} contacts` +
      (batch.dropped.messages || batch.dropped.chats || batch.dropped.contacts
        ? ` (dropped by cap: ${batch.dropped.messages} msgs, ${batch.dropped.chats} chats, ${batch.dropped.contacts} contacts)`
        : ""));
  } else {
    historySync.error = String(result.error || "history_post_failed").slice(0, 200);
    lastError = `history_sync_failed:${historySync.error}`;
    console.error(`[WhatsApp Agent] History sync batch failed: ${historySync.error} — will retry`);
    if (!historyRetryTimer) {
      historyRetryTimer = setTimeout(() => {
        historyRetryTimer = null;
        flushHistoryBatch().catch(() => {});
      }, 30000);
      historyRetryTimer.unref?.();
    }
  }
  return result;
}

// A history WAMessage converted to the server's event shape. Same
// conversion as live (buildInboundEvent + extractMessageText/Type, LID
// resolution via extractPhoneFromKey) with ONE exception: fromMe history
// messages are the shop's own messages sent from the phone, so they are
// stored as outbound/sent (WhatsApp Web shows them in threads). The live
// rows duplicate Karobar-sent rows (dedupe by provider_message_id makes
// capturing them safe — see handleUpsertMessage). Media starts null and
// is backfilled by the paced history-media worker when the blob is
// still downloadable; a media-only history row whose media expired
// stores body=null + type and the thread renders its type label
// ("Photo"/"Video"/...) instead of empty text.
function buildHistoryEvent(wamessage) {
  const event = buildInboundEvent(wamessage);
  const fromMe = Boolean(wamessage?.key?.fromMe);
  if (fromMe) {
    event.direction = "outbound";
    event.status = "sent";
  }
  event.source = "history";
  return event;
}

// Queue a history message's media for the paced worker. Bounded three
// ways (age, per-run count, dedupe) so link-time sync stays gentle.
function queueHistoryMedia(wamessage, event) {
  if (!hasMedia(wamessage)) return;
  if (historyMediaSeen.has(event.provider_message_id)) return;
  if (!historyMediaEligible(event.message_timestamp)) {
    historyMedia.skipped_old += 1;
    return;
  }
  if (historyMedia.queued >= MAX_HISTORY_MEDIA_PER_RUN) {
    historyMedia.skipped_cap += 1;
    return;
  }
  historyMediaSeen.add(event.provider_message_id);
  historyMedia.queued += 1;
  historyMediaQueue.push({ wamessage, event: { ...event } });
  runHistoryMediaWorker().catch(() => {});
}

async function runHistoryMediaWorker() {
  if (historyMediaWorkerRunning) return;
  historyMediaWorkerRunning = true;
  const completed = [];
  try {
    while (historyMediaQueue.length > 0) {
      const job = historyMediaQueue.shift();
      // No reupload request for history media: asking the sender's
      // phone to re-upload old media would bother customers; if the
      // blob expired on WhatsApp's servers the row keeps its type
      // label, exactly like WhatsApp Web's "download failed" state.
      const media = await downloadInboundMedia(job.wamessage, job.event.provider_message_id, { reupload: false });
      if (media.media_path) {
        historyMedia.downloaded += 1;
        completed.push({ ...job.event, ...media });
      } else {
        historyMedia.failed += 1;
      }
      if (completed.length >= 20) {
        await postHistoryBatch({
          account_phone: connectedUser?.phone || null,
          chats: [], contacts: [], messages: completed.splice(0),
          sync_type: historySync.sync_type, progress: historySync.progress, is_latest: false,
        });
      }
      // Pace: one download at a time, a beat between — never a burst.
      await new Promise((r) => setTimeout(r, HISTORY_MEDIA_PACE_MS));
    }
    if (completed.length > 0) {
      await postHistoryBatch({
        account_phone: connectedUser?.phone || null,
        chats: [], contacts: [], messages: completed.splice(0),
        sync_type: historySync.sync_type, progress: historySync.progress, is_latest: false,
      });
    }
  } finally {
    historyMediaWorkerRunning = false;
  }
}

// Queue a history chat contact's profile photo (paced, capped). The
// 7-day on-disk cache inside downloadProfilePhoto makes repeats free.
function queueHistoryPhoto(phone) {
  if (!phone || historyPhotoSeen.has(phone)) return;
  if (historyPhotos.queued >= MAX_HISTORY_PROFILE_PHOTOS_PER_RUN) return;
  historyPhotoSeen.add(phone);
  historyPhotos.queued += 1;
  historyPhotoQueue.push(phone);
  runHistoryPhotoWorker().catch(() => {});
}

async function runHistoryPhotoWorker() {
  if (historyPhotoWorkerRunning) return;
  historyPhotoWorkerRunning = true;
  const completed = [];
  try {
    while (historyPhotoQueue.length > 0) {
      const phone = historyPhotoQueue.shift();
      try {
        const photo = await downloadProfilePhoto({ sock, phone, mediaDir: MEDIA_DIR });
        if (photo.profile_photo_path) {
          historyPhotos.downloaded += 1;
          completed.push({ phone, display_name: null, profile_photo_path: photo.profile_photo_path });
        } else {
          historyPhotos.failed += 1;
        }
      } catch {
        historyPhotos.failed += 1;
      }
      if (completed.length >= 20) {
        await postHistoryBatch({
          account_phone: connectedUser?.phone || null,
          chats: [], contacts: completed.splice(0), messages: [],
          sync_type: historySync.sync_type, progress: historySync.progress, is_latest: false,
        });
      }
      await new Promise((r) => setTimeout(r, HISTORY_MEDIA_PACE_MS));
    }
    if (completed.length > 0) {
      await postHistoryBatch({
        account_phone: connectedUser?.phone || null,
        chats: [], contacts: completed.splice(0), messages: [],
        sync_type: historySync.sync_type, progress: historySync.progress, is_latest: false,
      });
    }
  } finally {
    historyPhotoWorkerRunning = false;
  }
}

function mergeHistorySet({ chats, contacts, messages, lidPnMappings, isLatest, progress, syncType, peerDataRequestSessionId }) {
  const lidMap = buildLidPnMap(lidPnMappings);
  if (historySync.state !== "syncing") {
    // A new sync (e.g. after unlink + re-link) restarts the clock: the
    // previous sync's started_at must not leak into this one.
    historySync.started_at = new Date().toISOString();
  }
  historySync.state = "syncing";
  historySync.sync_type = typeof syncType === "number" ? syncType : historySync.sync_type;
  // ON_DEMAND answer accounting (2026-12-12): the phone answering with an
  // EMPTY page is still an answer ("nothing older") — record it here,
  // because an empty pending batch otherwise never reaches the server and
  // the sweep misreads it as silence and waits the full timeout per chat.
  if (syncType === 6) {
    syncCounters.on_demand_answers += 1;
    if (!(messages || []).length) syncCounters.on_demand_empty_answers += 1;
    syncCounters.on_demand_last_answer_at = new Date().toISOString();
    syncCounters.on_demand_last_answer_session_id = peerDataRequestSessionId || null;
    syncCounters.on_demand_last_answer_messages = (messages || []).length;
    console.log(`[WhatsApp Agent] On-demand history answer: ${(messages || []).length} message(s), ${(chats || []).length} chat(s), session=${peerDataRequestSessionId || "?"}`);
  }
  historySync.progress = typeof progress === "number" ? progress : historySync.progress;
  historySync.completed_at = null;

  for (const chat of chats || []) {
    const phone = resolveHistoryChatPhone(chat, lidMap);
    if (!phone) {
      // Groups are the only chats that resolve to '' with a real id;
      // count them, never crash, never store a group row.
      if (chat?.id && isGroupJid(chat.id)) historySkipped.group += 1;
      continue;
    }
    const ts = Number(chat.conversationTimestamp) || 0;
    const name = [chat.displayName, chat.name, chat.username].find((v) => typeof v === "string" && v.trim())?.trim().slice(0, 255) || null;
    const prev = pendingHistory.chats.get(phone);
    if (!prev || ts >= (prev.conversation_timestamp || 0)) {
      pendingHistory.chats.set(phone, {
        phone,
        name: name || prev?.name || null,
        unread_count: Math.max(0, Number(chat.unreadCount) || 0),
        conversation_timestamp: ts,
        // App-state carried on the history chat itself (WhatsApp Web
        // shows archived/pinned/muted chats as such from first link).
        archived: typeof chat.archived === "boolean" ? chat.archived : prev?.archived,
        pinned_at: chat.pinned ? Math.floor((Number(chat.pinned) > 1e12 ? Number(chat.pinned) / 1000 : Number(chat.pinned)) || 0) || null : prev?.pinned_at,
        mute_end_time: chat.muteEndTime ? Math.floor((Number(chat.muteEndTime) > 1e12 ? Number(chat.muteEndTime) / 1000 : Number(chat.muteEndTime)) || 0) || null : prev?.mute_end_time,
      });
      queueHistoryPhoto(phone);
    }
  }

  for (const contact of contacts || []) {
    const phone = resolveHistoryContactPhone(contact, lidMap);
    if (!phone) continue;
    const name = historyContactDisplayName(contact);
    const prev = pendingHistory.contacts.get(phone);
    if (!prev) pendingHistory.contacts.set(phone, { phone, display_name: name });
    else if (!prev.display_name && name) pendingHistory.contacts.set(phone, { phone, display_name: name });
  }

  for (const wamessage of messages || []) {
    const key = wamessage?.key || {};
    const remoteJid = String(key.remoteJid || "");
    if (!key.id || !remoteJid) {
      historySkipped.no_key += 1;
      continue;
    }
    if (isGroupJid(remoteJid)) {
      historySkipped.group += 1;
      continue;
    }
    if (isBroadcastJid(remoteJid) || isStatusJid(remoteJid)) {
      historySkipped.broadcast += 1;
      continue;
    }
    rememberMessage(wamessage);
    const histReaction = extractReaction(wamessage);
    if (histReaction) {
      syncCounters.reactions += 1;
      outbox.enqueue({
        event_type: "reaction",
        provider_message_id: histReaction.targetId,
        remote_jid: remoteJid,
        phone: extractPhoneFromKey(key),
        account_phone: connectedUser?.phone || null,
        reaction: histReaction.text || null,
        message_timestamp: Math.floor(Date.now() / 1000),
      });
      scheduleOutboxFlush();
      continue;
    }
    const event = buildHistoryEvent(wamessage);
    if (!event.phone) {
      historySkipped.no_key += 1;
      continue;
    }
    // A history row with neither text nor a meaningful media type is a
    // bare protocol frame — count it, do not store an empty row. Media
    // rows (type image/video/audio/document/sticker/...) store with
    // body=null + type; the thread renders the type label.
    const hasText = typeof event.body === "string" && event.body.length > 0;
    const hasTypeLabel = event.message_type && event.message_type !== "text" && event.message_type !== "other";
    if (!hasText && !hasTypeLabel) {
      historySkipped.no_content += 1;
      continue;
    }
    if (!pendingHistory.messages.has(event.provider_message_id)) {
      pendingHistory.messages.set(event.provider_message_id, event);
    }
    queueHistoryMedia(wamessage, event);
  }

  historySync.chats = pendingHistory.chats.size;
  historySync.contacts = pendingHistory.contacts.size;
  historySync.messages = pendingHistory.messages.size;
  historySync.chunks_received += 1;
  historySync.messages_merged_total += (messages || []).length;
  historySync.chats_merged_total += (chats || []).length;
}

function handleHistoryStatus({ syncType, status }) {
  historySync.sync_type = typeof syncType === "number" ? syncType : historySync.sync_type;
  if (status === "complete") {
    historySync.state = "done";
    historySync.progress = 100;
    historySync.completed_at = new Date().toISOString();
    // Final flush: the last chunk may still be pending.
    flushHistoryBatch().catch(() => {});
  } else if (status === "paused") {
    historySync.state = "paused";
    flushHistoryBatch().catch(() => {});
  }
}

// Live contact name arrivals after link: same merge rule as history
// (fill-empty on the server), so names keep arriving without a re-sync.
function handleLiveContacts(contacts) {
  const lidMap = new Map();
  let added = false;
  for (const contact of contacts || []) {
    const phone = resolveHistoryContactPhone(contact, lidMap);
    if (!phone) continue;
    const name = historyContactDisplayName(contact);
    const prev = pendingHistory.contacts.get(phone);
    if (!prev) {
      pendingHistory.contacts.set(phone, { phone, display_name: name });
      added = true;
    } else if (!prev.display_name && name) {
      pendingHistory.contacts.set(phone, { phone, display_name: name });
      added = true;
    }
  }
  if (added) flushHistoryBatch().catch(() => {});
}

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
    // Include WHICH fields failed — "The given data was invalid." alone
    // made dead-letter reasons useless for diagnosis.
    const fields = json?.errors && typeof json.errors === "object"
      ? Object.entries(json.errors).map(([k, v]) => `${k}: ${Array.isArray(v) ? v[0] : v}`).join("; ")
      : "";
    return { ok: false, status: resp.status, error: `${json?.message || `http_${resp.status}`}${fields ? ` (${fields})` : ""}`.slice(0, 300) };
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
  // Business-only: never deliver/flush for a personal account, and hold
  // while detection is still deciding (it flushes once allowed).
  if (accountType === "personal" || accountDetectionPending) return;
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
          account_type: accountType,
          business_profile: businessProfile,
          user: connectedUser,
          outbox_pending: outbox.pendingCount,
          outbox_dead: outbox.deadCount,
          outbox_dead_pruned: outbox.deadPrunedTotal,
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
  authRegistered = false;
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

function scheduleReconnect(delayOverrideMs = null) {
  if (shuttingDown) return;
  const delay = delayOverrideMs ?? computeBackoffDelay(reconnectAttempt);
  reconnectAttempt += 1;
  nextReconnectAt = new Date(Date.now() + delay).toISOString();
  console.log(`[WhatsApp Agent] Reconnecting in ${Math.round(delay / 1000)}s (attempt ${reconnectAttempt})`);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    nextReconnectAt = null;
    initWhatsAppSocket();
  }, delay);
  reconnectTimer.unref?.();
}

// Unwrap ephemeral / view-once containers to the inner message content
// (shared helper in the lib — one definition, so the type/media/caption
// reads and the download below can never disagree about the shape).
const unwrapContent = unwrapMessageContent;

function contentMime(content) {
  for (const key of ["imageMessage", "videoMessage", "audioMessage", "documentMessage", "stickerMessage"]) {
    const mime = content?.[key]?.mimetype;
    if (typeof mime === "string" && mime) return mime;
  }
  return null;
}

async function downloadInboundMedia(wamessage, providerMessageId, { reupload = true } = {}) {
  const content = unwrapContent(wamessage);
  const mime = contentMime(content);
  const check = validateMediaMime(mime);
  // The sender's original filename for documents (price lists, invoices):
  // basename only, no path separators or control chars, capped — the
  // server re-validates it, and the thread shows it on the download card.
  const rawName = content.documentMessage?.fileName;
  const mediaName =
    typeof rawName === "string" && rawName.trim()
      ? rawName
          .split(/[\\/]/)
          .pop()
          .replace(/[\u0000-\u001f\u007f]/g, "")
          .trim()
          .slice(0, 255) || null
      : null;
  if (!check.ok) {
    return { media_path: null, media_mime: null, media_size: null, media_name: null, media_error: check.reason }; // raw mime (params/disallowed) would 422 the whole event server-side and lose the message
  }
  try {
    const effective = content === wamessage.message ? wamessage : { ...wamessage, message: content };
    const stream = await withTimeout(downloadMediaMessage(effective, "stream", { logger }, {
      // Live media may ask the sender's phone to re-upload an expired
      // blob (WhatsApp Web does the same); history media must not.
      ...(reupload && sock ? { reuploadRequest: (msg) => sock.updateMediaMessage(msg) } : {}),
      logger,
    }), 45000, "media_download_start");
    const buffer = await withTimeout(collectStreamWithLimit(stream, MAX_MEDIA_BYTES), 45000, "media_download");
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
      media_name: mediaName,
      media_error: null,
    };
  } catch (err) {
    const code = err?.code === "MEDIA_TOO_LARGE" ? "media_too_large" : `media_download_failed:${err?.message || err}`.slice(0, 120);
    return { media_path: null, media_mime: check.ok ? check.mime : null, media_size: null, media_name: null, media_error: code };
  }
}

// Phone for an event key: only DMs have one (see buildInboundEvent).
function eventPhoneForKey(key) {
  return chatKindForJid(key?.remoteJid) === "dm" ? extractPhoneFromKey(key) : "";
}

function buildInboundEvent(wamessage) {
  const key = wamessage.key || {};
  const remoteJid = String(key.remoteJid || "");
  const providerMessageId = String(key.id || "");
  const tsRaw = wamessage.messageTimestamp;
  const messageTimestamp = typeof tsRaw === "number" ? tsRaw : Number(tsRaw || 0) || Math.floor(Date.now() / 1000);
  const chatKind = chatKindForJid(remoteJid);
  // Author inside a group/status/broadcast/newsletter chat. participantAlt
  // carries the real phone JID when participant is LID-addressed.
  const participantJid = String(key.participant || "") || null;
  const participantPhone = participantJid
    ? extractPhoneFromJid(key.participantAlt || participantJid)
    : "";
  return {
    event_type: "message",
    provider_message_id: providerMessageId,
    remote_jid: remoteJid,
    chat_kind: chatKind,
    participant_jid: participantJid,
    participant_phone: participantPhone || null,
    // LID addressing: remoteJid may be `<lid>@lid` — extractPhoneFromKey
    // prefers remoteJidAlt (the real phone JID) for those, so the stored
    // phone is a real number and replies go to a routable JID.
    // Non-DM chats have no phone: a group/status/newsletter id is NOT a
    // phone number, and storing its digits as one would collide with a
    // real customer's DM thread. The author is participant_phone.
    phone: chatKind === "dm" ? extractPhoneFromKey(key) : "",
    account_phone: connectedUser?.phone || null,
    direction: "inbound",
    message_type: extractMessageType(wamessage),
    body: extractMessageText(wamessage) || null,
    selection_id: extractSelectionId(wamessage),
    push_name: typeof wamessage.pushName === "string" ? wamessage.pushName.slice(0, 255) : null,
    message_timestamp: messageTimestamp,
    media_path: null,
    media_mime: null,
    media_size: null,
    media_name: null,
    media_error: null,
    status: "received",
    source: "live",
  };
}

async function handleUpsertMessage(wamessage, upsertType = "notify") {
  inboundSeen += 1;
  liveness.last_message_received_at = new Date().toISOString();
  const key = wamessage?.key || {};
  const remoteJid = String(key.remoteJid || "");
  if (!key.id || !remoteJid) {
    skipped.no_key += 1;
    return;
  }
  // fromMe (2026-12-11): messages the shop sends from the PHONE itself
  // are captured as outbound/sent, like WhatsApp Web shows them. Echoes
  // of Karobar-sent messages carry the same provider_message_id the
  // server already recorded, so the UNIQUE dedupe absorbs them — no
  // double row, and phone-sent messages finally appear in the thread.
  const fromMe = Boolean(key.fromMe);
  // Group / status@broadcast / newsletter / broadcast-list messages are
  // forwarded like DMs (2026-12-18): remote_jid, chat_kind and the author
  // (participant_jid/participant_phone) ride on the event and the server
  // decides storage. Dropping them here made group/status chats invisible.
  const chatKind = chatKindForJid(remoteJid);
  rememberMessage(wamessage);
  // Reaction frame (not a message): emoji on an earlier message. Forward
  // as a reaction event keyed on the TARGET id; never store a row.
  const reaction = extractReaction(wamessage);
  if (reaction) {
    syncCounters.reactions += 1;
    outbox.enqueue({
      event_type: "reaction",
      provider_message_id: reaction.targetId,
      remote_jid: remoteJid,
      chat_kind: chatKind,
      participant_jid: String(key.participant || "") || null,
      phone: chatKind === "dm" ? extractPhoneFromKey(key) : "",
      account_phone: connectedUser?.phone || null,
      reaction: reaction.text || null,
      message_timestamp: Math.floor(Date.now() / 1000),
    });
    scheduleOutboxFlush();
    return;
  }
  const event = buildInboundEvent(wamessage);
  if (fromMe) {
    event.direction = "outbound";
    event.status = "sent";
  }
  // Offline catch-up ("append") is stored but never toasts.
  event.source = sourceForUpsertType(upsertType);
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
    console.log(`[WhatsApp Agent] Skipped no-content ${event.message_type} id=${event.provider_message_id} from=${hashId(remoteJid)} keys=${Object.keys(unwrapContent(wamessage)).join(",").slice(0, 160)}`);
    return;
  }
  outbox.enqueue(event);
  inboundStored += 1;
  liveness.last_message_stored_at = new Date().toISOString();
  if (fromMe) syncCounters.from_me_stored += 1;
  if (event.source === "offline") syncCounters.offline_stored += 1;
  if (chatKind === "group") syncCounters.group_stored += 1;
  else if (chatKind === "status") syncCounters.status_stored += 1;
  else if (chatKind === "newsletter") syncCounters.newsletter_stored += 1;
  else if (chatKind === "broadcast") syncCounters.broadcast_stored += 1;
  console.log(`[WhatsApp Agent] ${fromMe ? "Outbound(phone)" : "Inbound"} ${event.message_type} id=${event.provider_message_id} from=${hashId(remoteJid)} kind=${chatKind} source=${event.source}`);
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
  // Edits + delete-for-everyone (2026-12-11): Baileys surfaces both via
  // messages.update — an edit carries the new text, a revoke carries
  // message:null + stub type REVOKE. Forward them so the thread matches
  // the phone instead of keeping stale/deleted text forever.
  if (key.id && isRevokeUpdate(update)) {
    syncCounters.revokes += 1;
    outbox.enqueue({
      event_type: "revoke",
      provider_message_id: String(key.id),
      remote_jid: String(key.remoteJid || ""),
      chat_kind: chatKindForJid(key.remoteJid),
      participant_jid: String(key.participant || "") || null,
      phone: eventPhoneForKey(key),
      account_phone: connectedUser?.phone || null,
      message_timestamp: Math.floor(Date.now() / 1000),
    });
    scheduleOutboxFlush();
    return;
  }
  const editedText = key.id ? extractEditedText(update) : null;
  if (editedText !== null) {
    syncCounters.edits += 1;
    outbox.enqueue({
      event_type: "edit",
      provider_message_id: String(key.id),
      remote_jid: String(key.remoteJid || ""),
      chat_kind: chatKindForJid(key.remoteJid),
      participant_jid: String(key.participant || "") || null,
      phone: eventPhoneForKey(key),
      account_phone: connectedUser?.phone || null,
      body: editedText,
      message_timestamp: Math.floor(Date.now() / 1000),
    });
    scheduleOutboxFlush();
    return;
  }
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
      chat_kind: chatKindForJid(key.remoteJid),
      participant_jid: String(key.participant || "") || null,
      phone: eventPhoneForKey(key),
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
    chat_kind: chatKindForJid(key.remoteJid),
    participant_jid: String(key.participant || "") || null,
    phone: eventPhoneForKey(key),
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
    chat_kind: chatKindForJid(key.remoteJid),
    participant_jid: String(key.participant || "") || null,
    phone: eventPhoneForKey(key),
    account_phone: connectedUser?.phone || null,
    status,
    message_timestamp: Math.floor(Date.now() / 1000),
  };
  outbox.enqueue(event);
  scheduleOutboxFlush();
}

// Reactions (2026-12-11): the emoji a customer (or the shop phone) put
// on a message. Empty text = reaction removed. Stored on the target row.
function handleReactionUpdate(entry) {
  const key = entry?.key || {};
  if (!key.id) return;
  const text = typeof entry?.reaction?.text === "string" ? entry.reaction.text.slice(0, 64) : "";
  syncCounters.reactions += 1;
  outbox.enqueue({
    event_type: "reaction",
    provider_message_id: String(key.id),
    remote_jid: String(key.remoteJid || ""),
    chat_kind: chatKindForJid(key.remoteJid),
    participant_jid: String(key.participant || "") || null,
    phone: eventPhoneForKey(key),
    account_phone: connectedUser?.phone || null,
    reaction: text || null,
    message_timestamp: Math.floor(Date.now() / 1000),
  });
  scheduleOutboxFlush();
}

// App-state sync (2026-12-11): read/archive/pin/mute actions taken on
// the phone arrive as chats.update (initial sync + live). Forward them
// batched to /agent/chat-state; the server applies only fields present.
// chats.delete (delete-chat on phone) is forwarded as archived — Karobar
// keeps the CRM record, it never deletes message history on a sync event.
const pendingChatStates = new Map();
let chatStateTimer = null;
async function flushChatStates() {
  if (pendingChatStates.size === 0 || !CHAT_STATE_URL) return;
  const chats = [...pendingChatStates.values()];
  pendingChatStates.clear();
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    const resp = await fetch(CHAT_STATE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": API_KEY },
      body: JSON.stringify({ chats }),
      signal: ctrl.signal,
    }).finally(() => clearTimeout(t));
    if (!resp.ok) throw new Error(`http_${resp.status}`);
    syncCounters.chat_state_updates += chats.length;
  } catch (err) {
    // Re-queue for the next flush — app-state is idempotent server-side.
    for (const c of chats) if (!pendingChatStates.has(c.phone)) pendingChatStates.set(c.phone, c);
    lastError = `chat_state_sync_failed:${err?.message || err}`.slice(0, 200);
  }
}
function queueChatStates(states) {
  let added = false;
  for (const st of states || []) {
    if (!st?.phone) continue;
    const prev = pendingChatStates.get(st.phone) || {};
    pendingChatStates.set(st.phone, { ...prev, ...st });
    added = true;
  }
  if (!added) return;
  if (chatStateTimer) clearTimeout(chatStateTimer);
  chatStateTimer = setTimeout(() => { chatStateTimer = null; flushChatStates().catch(() => {}); }, 1500);
  chatStateTimer.unref?.();
}
function handleChatUpdates(updates) {
  const states = [];
  for (const u of updates || []) {
    const st = chatStateFromUpdate(u, null);
    if (st) states.push(st);
  }
  queueChatStates(states);
}
function handleChatDeletes(ids) {
  const states = [];
  for (const id of ids || []) {
    const st = chatStateFromUpdate({ id, archived: true }, null);
    if (st) states.push(st);
  }
  queueChatStates(states);
}

// ---------------------------------------------------------------------------
// Business-only enforcement (2026-12-18). detectBusinessAccount runs on
// every connection open; blockPersonalAccount tears a personal session
// down (logout/end + clear auth) and brings up a fresh QR socket while
// the status stays 'personal_blocked' with the explanation, so the UI
// shows WHY and the next scan must be the WhatsApp Business app.
// ---------------------------------------------------------------------------
async function blockPersonalAccount(currentSock, generation) {
  personalBlocked = true;
  personalBlockGeneration = generation;
  accountType = "personal";
  businessProfile = null;
  businessCoverPhotoId = null;
  accountDetectionPending = false;
  connectionStatus = "personal_blocked";
  lastError = PERSONAL_ACCOUNT_MESSAGE;
  qrRaw = null;
  qrDataUrl = null;
  pairingCode = null;
  pairingCodeExpiresAt = null;
  // A personal account's queued history is never imported.
  pendingHistory.chats.clear();
  pendingHistory.contacts.clear();
  pendingHistory.messages.clear();
  console.log(
    `[WhatsApp Agent] Personal WhatsApp account detected (phone hash ${hashId(connectedUser?.phone || "")}) — unlinking; Karobar only connects WhatsApp Business.`
  );
  writeRuntimeMeta();
  try {
    await Promise.race([
      Promise.resolve().then(() => currentSock.logout()),
      new Promise((resolve) => setTimeout(resolve, 5000).unref?.()),
    ]);
  } catch { /* already gone — end() below still runs */ }
  try { currentSock.end(undefined); } catch { /* ignore */ }
  // Detach listeners BEFORE clearing auth: a late creds.update from the
  // personal session must not rewrite its auth files after the clear
  // (that would resurrect the personal session on the fresh socket).
  try {
    for (const ev of [
      "connection.update", "creds.update", "messages.upsert", "messages.update",
      "message-receipt.update", "messaging-history.set", "messaging-history.status",
      "contacts.upsert", "contacts.update", "chats.update", "chats.upsert",
      "chats.delete", "messages.reaction", "call",
    ]) currentSock.ev.removeAllListeners(ev);
  } catch { /* ignore */ }
  if (!socketGuard.isCurrent(generation)) return; // a newer socket owns state
  if (sock === currentSock) sock = null;
  connectedUser = null;
  clearAuthDirectory();
  connectionStatus = "personal_blocked";
  lastError = PERSONAL_ACCOUNT_MESSAGE;
  writeRuntimeMeta();
  // Fresh QR for the Business app. initWhatsAppSocket keeps the
  // personal_blocked status/message sticky until a Business (or
  // inconclusive-unknown) account actually links.
  setTimeout(() => { initWhatsAppSocket(); }, 500).unref?.();
}

async function detectBusinessAccount(currentSock, generation) {
  accountDetectionPending = true;
  const ownJid = currentSock?.user?.id || connectedUser?.id || null;
  const result = await detectAccountType({
    sock: currentSock,
    ownJid,
    ownName: connectedUser?.name || null,
  });
  // A replaced socket's late answer must not mutate the new session.
  if (!socketGuard.isCurrent(generation) || sock !== currentSock) return;
  if (result.account_type === "personal") {
    await blockPersonalAccount(currentSock, generation);
    return;
  }
  accountDetectionPending = false;
  accountType = result.account_type; // 'business' | 'unknown'
  businessProfile = result.profile;
  if (result.profile?.cover_photo_id) {
    businessCoverPhotoId = String(result.profile.cover_photo_id);
  }
  personalBlocked = false;
  personalBlockGeneration = null;
  if (result.account_type === "business") {
    console.log(
      `[WhatsApp Agent] WhatsApp Business account confirmed (category=${result.profile?.category || "unknown"})`
    );
  } else {
    // Inconclusive is allowed, never blocked — and said out loud.
    console.log(
      `[WhatsApp Agent] Business-account check inconclusive (${result.error || "unknown"}) — allowing as unknown; will retry on next connection.`
    );
  }
  writeRuntimeMeta();
  scheduleOutboxFlush();
  flushHistoryBatch().catch(() => {});
}

async function initWhatsAppSocket() {
  if (isStartingSocket || shuttingDown) return;
  // Persistent cooldown: no registration attempt (auto, manual Connect,
  // pairing, restart) may bypass it. The reconnect fires at expiry.
  const cooldownRemainingMs = breakerCooldownRemainingMs(breakerState);
  if (cooldownRemainingMs > 0 && connectionStatus !== "connected" && connectionStatus !== "qr_ready") {
    connectionStatus = shouldStopRegistrationRetry(registrationRefusals) ? "error" : "connecting";
    lastError = shouldStopRegistrationRetry(registrationRefusals)
      ? REGISTRATION_REFUSED_MESSAGE
      : `The WhatsApp connection closed before a QR code could be generated (attempt ${registrationRefusals}). Waiting before retrying; repeated attempts can trigger a rate limit.`;
    nextReconnectAt = breakerState.cooldown_until;
    writeRuntimeMeta();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      nextReconnectAt = null;
      initWhatsAppSocket();
    }, cooldownRemainingMs);
    reconnectTimer.unref?.();
    return;
  }
  isStartingSocket = true;
  const generation = socketGuard.next();
  registrationAttemptStartedAt = Date.now();
  registrationDiagnostics = null;
  refreshDiagnostics({ attempt_id: crypto.randomUUID(), qr_seen: false, opened: false, close_code: null, close_classification: null, time_to_close_ms: null });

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
        sock.ev.removeAllListeners("messaging-history.set");
        sock.ev.removeAllListeners("messaging-history.status");
        sock.ev.removeAllListeners("contacts.upsert");
        sock.ev.removeAllListeners("contacts.update");
        sock.ev.removeAllListeners("chats.update");
        sock.ev.removeAllListeners("chats.upsert");
        sock.ev.removeAllListeners("chats.delete");
        sock.ev.removeAllListeners("messages.reaction");
        sock.end(undefined);
      } catch {
        // ignore cleanup error
      }
      sock = null;
    }

    connectionStatus = personalBlocked ? "personal_blocked" : "connecting";
    if (personalBlocked) lastError = PERSONAL_ACCOUNT_MESSAGE;
    // A fresh socket has no detection running yet (open re-arms it); a
    // restart during detection must not leave sends/outbox held forever.
    accountDetectionPending = false;
    sawQrOrOpen = false;
    writeRuntimeMeta();

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    authRegistered = Boolean(state.creds?.registered);

    // Protocol version selection is explicit + logged: silently falling
    // back meant VM and Mac could run different versions unknowingly.
    let versionOption = {};
    let protocolVersion = null;
    let protocolVersionSource = "baileys_default_fallback";
    let protocolVersionFallbackReason = null;
    let versionTimer = null;
    try {
      const latest = await Promise.race([
        fetchLatestWaWebVersion(),
        new Promise((_, reject) => {
          versionTimer = setTimeout(() => reject(new Error("version_fetch_timeout")), 2500);
        }),
      ]);
      if (latest?.version && latest.isLatest) {
        versionOption = { version: latest.version };
        protocolVersion = latest.version;
        protocolVersionSource = "remote_latest";
      } else {
        protocolVersionFallbackReason = "remote_version_not_latest";
      }
    } catch (err) {
      protocolVersionFallbackReason = String(err?.message || err).slice(0, 120);
    } finally {
      if (versionTimer) clearTimeout(versionTimer);
    }
    refreshDiagnostics({
      protocol_version: protocolVersion,
      protocol_version_source: protocolVersionSource,
      protocol_version_fallback_reason: protocolVersionFallbackReason,
    });
    logDiagnostics("socket_creation_started");

    const currentSock = makeWASocket({
      ...versionOption,
      auth: state,
      logger,
      printQRInTerminal: false,
      // Platform-resolved identity (see browserIdentity above):
      // desktop-class on Windows for deep history; macOS Chrome so a
      // Mac can link at all (DARWIN Desktop and Windows identity both
      // 428 pre-QR there). Takes effect at next registration.
      browser: browserIdentity.tuple,
      // Sync completeness (2026-12-11): ask the phone for full history
      // at (re-)link time. requireFullSync is part of the REGISTRATION
      // payload only, so flipping this does not touch the existing
      // linked session — it takes effect if the shop ever re-links.
      syncFullHistory: true,
      // Baileys' DEFAULT shouldSyncHistoryMessage drops FULL chunks
      // (lib/Defaults: syncType !== FULL). Accept every sync type —
      // INITIAL_BOOTSTRAP / RECENT / FULL / ON_DEMAND / PUSH_NAME —
      // our own caps bound what is stored.
      shouldSyncHistoryMessage: () => true,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 30000,
      defaultQueryTimeoutMs: 30000,
      // Proxy (see top of file): only set when the host defines a proxy.
      ...(proxyAgent ? { agent: proxyAgent, fetchAgent: proxyAgent } : {}),
      // Minimal in-memory store for Baileys retries (Phase 2: DB-backed).
      getMessage: async (key) => messageStore.get(key?.id),
    });

    sock = currentSock;

    currentSock.ev.on("creds.update", async () => {
      // Generation guard: a replaced socket's late creds event must not
      // mutate shared state or race the new socket's auth writes.
      if (!socketGuard.isCurrent(generation)) return;
      authRegistered = Boolean(currentSock?.authState?.creds?.registered ?? authRegistered);
      try { await saveCreds(); } finally { chmodAuthFiles(); }
    });

    currentSock.ev.on("messages.upsert", async ({ messages, type }) => {
      touchEvent("messages.upsert");
      liveness.last_upsert_at = new Date().toISOString();
      liveness.last_upsert_type = type || null;
      liveness.last_upsert_count = (messages || []).length;
      liveness.upsert_batches += 1;
      console.log(`[WhatsApp Agent] messages.upsert type=${type} count=${(messages || []).length} generation=${generation}`);
      // `type` is "notify" for live messages and "append" for offline /
      // retried messages — both are stored; the backend dedupes by
      // provider_message_id. History-sync messages do NOT arrive here:
      // they come only via `messaging-history.set` (below).
      for (const m of messages || []) {
        try { await handleUpsertMessage(m, type); } catch (err) {
          lastError = `upsert_failed:${err?.message || err}`.slice(0, 200);
          console.error(`[WhatsApp Agent] ${lastError}`);
        }
      }
    });

    // History sync (2026-12-09): Baileys consolidates the phone's history
    // chunks into ONE `messaging-history.set` emit per sync type (see
    // lib/Utils/event-buffer.js) and fires it on first link; late chunks
    // still arrive via processMessage regardless of phase, so this listener
    // stays registered for the socket's whole life. Each emit is merged
    // into the pending batch (capped) and POSTed to /agent/history-sync.
    currentSock.ev.on("messaging-history.set", (payload) => {
      touchEvent("messaging-history.set");
      try {
        mergeHistorySet({
          chats: payload?.chats,
          contacts: payload?.contacts,
          messages: payload?.messages,
          lidPnMappings: payload?.lidPnMappings,
          isLatest: payload?.isLatest,
          progress: payload?.progress,
          syncType: payload?.syncType,
          peerDataRequestSessionId: payload?.peerDataRequestSessionId,
        });
        if (payload?.syncType === 6 && !(payload?.messages || []).length
          && pendingHistory.messages.size === 0 && pendingHistory.chats.size === 0) {
          // Empty ON_DEMAND answer: POST it explicitly so server
          // diagnostics/sweep see "answered, nothing older" at once.
          postHistoryBatch({
            account_phone: connectedUser?.phone || null,
            chats: [], contacts: [], messages: [],
            sync_type: 6, progress: payload?.progress ?? null, is_latest: false,
          }).catch(() => {});
        } else {
          flushHistoryBatch().catch(() => {});
        }
      } catch (err) {
        historySync.error = `history_merge_failed:${err?.message || err}`.slice(0, 200);
        console.error(`[WhatsApp Agent] ${historySync.error}`);
      }
    });

    currentSock.ev.on("messaging-history.status", (payload) => {
      try {
        handleHistoryStatus(payload || {});
      } catch { /* status is best-effort — never break the socket */ }
    });

    // Live contact arrivals after link (names / pushnames): same
    // fill-empty merge as history, so names keep arriving without a
    // re-sync. `contacts.update` carries partial contacts — the same
    // resolver + fill-empty rule applies.
    currentSock.ev.on("contacts.upsert", (contacts) => {
      try { handleLiveContacts(contacts); } catch { /* best-effort */ }
    });
    currentSock.ev.on("contacts.update", (contacts) => {
      try { handleLiveContacts(contacts); } catch { /* best-effort */ }
    });

    currentSock.ev.on("messages.update", (updates) => {
      touchEvent("messages.update");
      for (const u of updates || []) {
        try { handleMessageUpdate(u); } catch { /* ignore */ }
      }
    });

    currentSock.ev.on("message-receipt.update", (updates) => {
      touchEvent("message-receipt.update");
      for (const u of updates || []) {
        try { handleReceiptUpdate(u); } catch { /* ignore */ }
      }
    });

    // App-state: read/archive/pin/mute from the phone (initial sync +
    // live). chats.upsert carries full chat objects (unreadCount,
    // archived, pinned, muteEndTime) — same extraction applies.
    currentSock.ev.on("chats.update", (updates) => {
      touchEvent("chats.update");
      try { handleChatUpdates(updates); } catch { /* best-effort */ }
    });
    currentSock.ev.on("chats.upsert", (chats) => {
      try { handleChatUpdates(chats); } catch { /* best-effort */ }
    });
    currentSock.ev.on("chats.delete", (ids) => {
      try { handleChatDeletes(ids); } catch { /* best-effort */ }
    });
    // Call signalling (2026-12-18, Calls tab): Baileys emits `call`
    // events but cannot answer/place calls (no call-media API). Forward
    // each state change so Karobar shows honest history and can reject a
    // ringing call; never pretend a call can be taken here.
    currentSock.ev.on("call", (calls) => {
      touchEvent("call");
      for (const c of calls || []) {
        try {
          if (!c?.id) continue;
          outbox.enqueue({
            event_type: "call",
            provider_message_id: String(c.id),
            call_id: String(c.id),
            from_jid: String(c.from || c.chatId || "") || null,
            phone: extractPhoneFromJid(c.from || c.chatId || "") || "",
            call_status: String(c.status || "offer"),
            is_video: c.isVideo ? 1 : 0,
            is_group: c.isGroup ? 1 : 0,
            direction: "incoming",
            account_phone: connectedUser?.phone || null,
            message_timestamp: Math.floor((c.date ? new Date(c.date).getTime() : Date.now()) / 1000),
          });
        } catch { /* one bad call event never breaks the socket */ }
      }
      scheduleOutboxFlush();
    });
    currentSock.ev.on("messages.reaction", (entries) => {
      for (const e of entries || []) {
        try { handleReactionUpdate(e); } catch { /* ignore */ }
      }
    });

    currentSock.ev.on("connection.update", async (update) => {
      if (!socketGuard.isCurrent(generation)) return;
      liveness.last_connection_update_at = new Date().toISOString();
      touchEvent("connection.update");
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        sawQrOrOpen = true;
        resetBreaker();
        refreshDiagnostics({ qr_seen: true });
        logDiagnostics("qr_received");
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
        connectionStatus = personalBlocked ? "personal_blocked" : "qr_ready";
        lastError = personalBlocked ? PERSONAL_ACCOUNT_MESSAGE : null;
        writeRuntimeMeta();
      }

      if (connection === "open") {
        qrRaw = null;
        qrDataUrl = null;
        pairingCode = null;
      pairingCodeExpiresAt = null;
        lastError = null;
        reconnectAttempt = 0; // backoff resets on a successful open
        sawQrOrOpen = true;
        resetBreaker();
        refreshDiagnostics({ opened: true });
        logDiagnostics("connection_open");
        connectionStatus = "connected";
        liveness.socket_open_at = new Date().toISOString();

        const rawId = currentSock?.user?.id || "";
        connectedUser = {
          id: rawId,
          lid: currentSock?.user?.lid || null,
          phone: extractPhoneFromJid(rawId),
          name:
            currentSock?.user?.name ||
            currentSock?.user?.verifiedName ||
            "Linked WhatsApp Business",
        };
        console.log(
          `[WhatsApp Agent] Connected as +${connectedUser.phone} (${connectedUser.name})`
        );
        // Business-only check before anything is flushed or sent. The
        // previous account's type must not leak into this session.
        accountType = "unknown";
        businessProfile = null;
        accountDetectionPending = true;
        writeRuntimeMeta();
        detectBusinessAccount(currentSock, generation).catch((err) => {
          // detectAccountType never throws by contract; if it somehow
          // does, fail OPEN as unknown (never block a possible Business
          // account on our own bug) and say so.
          console.error(`[WhatsApp Agent] business detection failed open: ${err?.message || err}`);
          if (socketGuard.isCurrent(generation)) {
            accountDetectionPending = false;
            accountType = "unknown";
            personalBlocked = false;
            writeRuntimeMeta();
            scheduleOutboxFlush();
          }
        });
      }

      if (connection === "close") {
        if (generation === personalBlockGeneration) {
          console.log("[WhatsApp Agent] Personal-account socket closed (expected during unlink).");
          return;
        }
        const statusCode =
          lastDisconnect?.error?.output?.statusCode ??
          lastDisconnect?.error?.statusCode ??
          null;
        const reasonMsg =
          lastDisconnect?.error?.message || "Connection closed";

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        // Stale/invalid auth can never recover by reconnecting — clear
        // it and go straight to a fresh QR (403 forbidden, 411
        // multidevice mismatch, 500 bad session).
        const isStaleAuth =
          statusCode === DisconnectReason.forbidden ||
          statusCode === DisconnectReason.multideviceMismatch ||
          statusCode === DisconnectReason.badSession;

        accountDetectionPending = false;
        lastDisconnectDetail = { ...describeDisconnect(lastDisconnect?.error), at: new Date().toISOString(), saw_qr_or_open: sawQrOrOpen };
        console.log(`[WhatsApp Agent] Connection closed: ${JSON.stringify(lastDisconnectDetail)}`);
        refreshDiagnostics({
          close_code: statusCode == null ? null : Number(statusCode),
          close_classification: classifyConnectionClose(statusCode, sawQrOrOpen),
          time_to_close_ms: registrationAttemptStartedAt ? Date.now() - registrationAttemptStartedAt : null,
        });
        logDiagnostics("connection_closed");

        if (!isLoggedOut && isRegistrationRefusal(statusCode, sawQrOrOpen)) {
          // Pre-QR close (428/403): classified, not proven refusal.
          // Persist count + cooldown; back off hard, then stop auto
          // retry. Auth is NOT cleared on 428.
          const recorded = recordRegistrationRefusal(breakerState);
          breakerState = recorded.state;
          persistBreaker();
          refreshDiagnostics();
          if (recorded.stopped) {
            connectionStatus = "error";
            lastError = REGISTRATION_REFUSED_MESSAGE;
            nextReconnectAt = breakerState.cooldown_until;
            writeRuntimeMeta();
            // One timer at cooldown expiry so a rested attempt can
            // proceed without a restart; manual Connect before then
            // is refused by the cooldown guard in initWhatsAppSocket.
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              nextReconnectAt = null;
              initWhatsAppSocket();
            }, recorded.delayMs);
            reconnectTimer.unref?.();
          } else {
            connectionStatus = "connecting";
            lastError = `${reasonMsg} (code ${statusCode}) — the connection closed before a QR code could be generated (attempt ${registrationRefusals}). Retrying with a longer wait; repeated attempts can trigger a rate limit.`;
            writeRuntimeMeta();
            scheduleReconnect(recorded.delayMs);
          }
        } else if (isLoggedOut || isStaleAuth) {
          connectedUser = null;
          qrRaw = null;
          qrDataUrl = null;
          pairingCode = null;
          pairingCodeExpiresAt = null;
          connectionStatus = "disconnected";
          lastError = isLoggedOut
            ? "Device was unlinked from WhatsApp. Generating a fresh QR code..."
            : `WhatsApp rejected the saved session (${reasonMsg}, code ${statusCode}). Generating a fresh QR code...`;
          clearAuthDirectory();
          writeRuntimeMeta();
          scheduleReconnect();
        } else {
          connectionStatus = "connecting";
          // Surface the real reason + code, not a bare generic note.
          lastError = statusCode ? `${reasonMsg} (code ${statusCode})` : reasonMsg;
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
    // Pairing codes are short-lived: never surface a stale one as usable.
    if (pairingCode && pairingCodeExpiresAt && Date.now() > Date.parse(pairingCodeExpiresAt)) {
      pairingCode = null;
      pairingCodeExpiresAt = null;
    }
    sendJson(res, 200, {
      ok: true,
      agent_api_version: 2,
      agent_features: ["send_text","send_document","send_image","send_interactive"],
      status: connectionStatus,
      account_type: accountType,
      business_profile: businessProfile,
      personal_blocked: personalBlocked,
      account_detection_pending: accountDetectionPending,
      qr_data_url: qrDataUrl,
      qr_updated_at: qrUpdatedAt,
      pairing_code: pairingCode,
      pairing_code_expires_at: pairingCodeExpiresAt,
      user: connectedUser,
      last_error: lastError,
      uptime_seconds: Math.floor((Date.now() - startedAt) / 1000),
      pid: process.pid,
      port: PORT,
      outbox_pending: outbox.pendingCount,
      outbox_dead: outbox.deadCount,
      outbox_dead_pruned: outbox.deadPrunedTotal,
      outbox_last_error: outbox.lastError,
      outbox_dead_reasons: outbox.deadSummary(),
      inbound_seen: inboundSeen,
      inbound_stored: inboundStored,
      liveness: {
        ...liveness,
        socket_ws_open: sock?.ws?.isOpen ?? (sock?.ws?.readyState === 1 ? true : sock?.ws ? false : null),
        seconds_since_last_event: liveness.last_event_at
          ? Math.floor((Date.now() - Date.parse(liveness.last_event_at)) / 1000) : null,
        seconds_since_last_message: liveness.last_message_received_at
          ? Math.floor((Date.now() - Date.parse(liveness.last_message_received_at)) / 1000) : null,
      },
      skipped,
      history_sync: { ...historySync },
      history_skipped: { ...historySkipped },
      history_media: { ...historyMedia },
      history_photos: { ...historyPhotos },
      sync_counters: { ...syncCounters },
      media_retention_days: MEDIA_RETENTION_DAYS,
      events_url_configured: Boolean(EVENTS_URL),
      reconnect_attempt: reconnectAttempt,
      registration_refusals: registrationRefusals,
      registration_cooldown_until: breakerState.cooldown_until,
      registration_cooldown_remaining_ms: breakerCooldownRemainingMs(breakerState),
      next_reconnect_at: nextReconnectAt,
      last_disconnect: lastDisconnectDetail,
      browser_identity: {
        key: browserIdentity.key,
        tuple: browserIdentity.tuple,
        source: browserIdentity.source,
        history_class: browserIdentity.history_class,
        platform: process.platform,
      },
      registration_diagnostics: refreshDiagnostics(),
    });
    return;
  }

  // Request 8-digit phone pairing code ("Link with phone number instead").
  // Same registration socket + desktop-class identity as QR linking; the
  // companion_hello takes a different server path than QR scan, which is
  // why this is the fallback when QR registration is refused (428).
  // Attempts count toward the registration circuit breaker: a 428 close
  // during the attempt increments registrationRefusals via the connection
  // handler, and once the breaker has stopped auto-retry this endpoint
  // refuses too (decidePairingRequest). Code shown in UI only, logged
  // redacted.
  if (req.method === "POST" && pathname === "/pair-code") {
    try {
      const body = await parseJsonBody(req);
      const normalized = normalizePairingPhone(body.phone);
      if (!normalized.ok) {
        sendJson(res, 422, { ok: false, code: "invalid_phone", message: normalized.message });
        return;
      }
      const phone = normalized.phone;

      const gate = decidePairingRequest({
        status: connectionStatus,
        registered: authRegistered,
        registrationRefusals,
        breakerCooldownUntil: breakerState.cooldown_until,
        lastRequestAt: lastPairingRequestAt,
      });
      if (!gate.allow) {
        sendJson(res, gate.httpStatus, {
          ok: gate.code === "already_connected",
          code: gate.code,
          status: connectionStatus,
          message: gate.message,
          ...(gate.retryAfterSeconds ? { retry_after_seconds: gate.retryAfterSeconds } : {}),
          ...(gate.code === "already_connected" ? { user: connectedUser } : {}),
        });
        return;
      }
      lastPairingRequestAt = Date.now();

      // Need a live registration socket. If we are backing off after a
      // refusal (breaker not yet stopped), this one manual attempt starts
      // a fresh socket now — it counts toward the breaker if refused.
      if (!sock || connectionStatus === "error" || connectionStatus === "disconnected") {
        await initWhatsAppSocket();
      }
      // Wait briefly for the socket to reach QR-ready (ws open). Pairing
      // hello needs an open ws; sendNode throws connectionClosed otherwise.
      const deadline = Date.now() + 10000;
      while (
        connectionStatus !== "qr_ready" &&
        connectionStatus !== "personal_blocked" &&
        connectionStatus !== "connected" &&
        Date.now() < deadline
      ) {
        if (connectionStatus === "error" && shouldStopRegistrationRetry(registrationRefusals)) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      if (connectionStatus === "connected") {
        sendJson(res, 200, { ok: true, code: "already_connected", status: "connected", message: "WhatsApp is already connected.", user: connectedUser });
        return;
      }
      if (!sock || typeof sock.requestPairingCode !== "function"
        || (connectionStatus !== "qr_ready" && connectionStatus !== "personal_blocked")) {
        sendJson(res, 429, {
          ok: false,
          code: "registration_refused",
          status: connectionStatus,
          message:
            "WhatsApp has not accepted the registration connection yet, so a pairing code cannot be generated. " +
            "Wait a few minutes (repeated attempts can trigger a rate limit), check Linked devices on the phone, then try once.",
        });
        return;
      }

      const code = await Promise.race([
        sock.requestPairingCode(phone),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("pairing_code_timeout")), 10000)
        ),
      ]);
      const formatted = formatPairingCode(code);
      pairingCode = formatted;
      pairingCodeExpiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS).toISOString();
      console.log(
        `[WhatsApp Agent] Pairing code issued (${redactPairingCode(formatted)}) for phone hash ${hashId(phone)}`
      );

      sendJson(res, 200, {
        ok: true,
        pairing_code: formatted,
        pairing_code_expires_at: pairingCodeExpiresAt,
        phone,
        message:
          "On your phone: WhatsApp -> Linked Devices -> Link a Device -> Link with phone number instead, then enter this 8-digit code. It expires in a few minutes.",
      });
    } catch (err) {
      const detail = describeDisconnect(err);
      sendJson(res, 422, {
        ok: false,
        code: "pairing_failed",
        message:
          detail.code === 428 || detail.code === 403
            ? "The WhatsApp connection closed before linking could start (code " + detail.code + "). Wait 15-30 minutes before trying again — repeated attempts can trigger a rate limit."
            : `Could not generate pairing code: ${err?.message || err}`,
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
    // Explicit JID wins for every chat kind the action layer addresses:
    // DM/LID, group (@g.us), newsletter, broadcast list, status@broadcast.
    // Device suffixes are normalised away.
    const explicitJid = normalizeActionJid(jid);
    if (explicitJid) {
      return { jid: explicitJid };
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

      if (accountType === "personal") {
        sendJson(res, 422, { ok: false, status: connectionStatus, account_type: accountType, message: PERSONAL_ACCOUNT_MESSAGE });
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
      if (accountDetectionPending) {
        sendJson(res, 422, { ok: false, status: connectionStatus, message: "Verifying the WhatsApp Business account — try again in a few seconds." });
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

      if (accountType === "personal") {
        sendJson(res, 422, { ok: false, status: connectionStatus, account_type: accountType, message: PERSONAL_ACCOUNT_MESSAGE });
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
      if (accountDetectionPending) {
        sendJson(res, 422, { ok: false, status: connectionStatus, message: "Verifying the WhatsApp Business account — try again in a few seconds." });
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


  // Send a normal image message (elegant product card). Ordinary
  // image messages render on every WhatsApp client, unlike native-
  // flow interactive cards which can be silently dropped.
  if (req.method === "POST" && pathname === "/send-image") {
    try {
      const body = await parseJsonBody(req);
      const rawPhone = String(body.phone || body.to || "").replace(/\D+/g, "");
      const caption = String(body.caption || body.message || "").slice(0, 1024);
      let base64Data = String(body.image_base64 || "").trim();
      const mime = ["image/png", "image/jpeg", "image/webp"]
        .includes(body.image_mime) ? body.image_mime : "image/png";
      if (!rawPhone && !String(body.jid || "").trim()) {
        sendJson(res, 422, { ok: false, message: "Recipient phone number is required." });
        return;
      }
      if (!base64Data) {
        sendJson(res, 422, { ok: false, code: "card_image_missing",
          message: "Card image content is required." });
        return;
      }
      if (accountType === "personal") {
        sendJson(res, 422, { ok: false, status: connectionStatus, account_type: accountType, message: PERSONAL_ACCOUNT_MESSAGE });
        return;
      }
      if (connectionStatus !== "connected" || !sock) {
        sendJson(res, 422, { ok: false, status: connectionStatus,
          message: "Built-in Free WhatsApp Agent is not linked yet. Open Settings -> WhatsApp API and scan the QR code with your phone." });
        return;
      }
      if (accountDetectionPending) {
        sendJson(res, 422, { ok: false, status: connectionStatus, message: "Verifying the WhatsApp Business account — try again in a few seconds." });
        return;
      }
      if (base64Data.includes(",")) base64Data = base64Data.split(",").pop();
      const imageBuffer = Buffer.from(base64Data, "base64");
      if (!imageBuffer.length || imageBuffer.length > 5 * 1024 * 1024) {
        sendJson(res, 422, { ok: false, code: "card_image_invalid",
          message: "Card image is empty or too large." });
        return;
      }
      const resolved = await resolveSendTarget({ phone: rawPhone, jid: body.jid });
      if (resolved.error) {
        sendJson(res, 422, { ok: false, message: resolved.error });
        return;
      }
      const sentMsg = await sock.sendMessage(resolved.jid, {
        image: imageBuffer, mimetype: mime, caption,
      });
      rememberMessage(sentMsg);
      sendJson(res, 200, {
        ok: true, sent: true, channel: "image",
        delivery: "server_ack_only",
        message_id: sentMsg?.key?.id || null, recipient: resolved.jid,
      });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        message: `Failed to send card image via Local WhatsApp Agent: ${err?.message || err}`,
      });
    }
    return;
  }

  // Send interactive product cards (AI reply assistant). Native-flow
  // interactiveMessage via relayMessage with the biz/interactive
  // additional node WhatsApp clients require to render buttons/list.
  // Rendering is client-dependent on the unofficial link: an explicit
  // interactive_unsupported result lets the server fall back to the
  // numbered-text reply; ambiguous relay errors are NOT marked
  // unsupported (the message may already have gone out).
  if (req.method === "POST" && pathname === "/send-interactive") {
    try {
      const body = await parseJsonBody(req);
      const rawPhone = String(body.phone || body.to || "").replace(/\D+/g, "");
      const content = body.content?.interactiveMessage
        ? body.content : null;
      if (!rawPhone && !String(body.jid || "").trim()) {
        sendJson(res, 422, { ok: false, message: "Recipient phone number is required." });
        return;
      }
      if (!content) {
        sendJson(res, 422, { ok: false, code: "interactive_unsupported",
          message: "Interactive content is missing." });
        return;
      }
      if (accountType === "personal") {
        sendJson(res, 422, { ok: false, status: connectionStatus, account_type: accountType, message: PERSONAL_ACCOUNT_MESSAGE });
        return;
      }
      if (connectionStatus !== "connected" || !sock) {
        sendJson(res, 422, { ok: false, code: "interactive_unsupported",
          status: connectionStatus,
          message: "Built-in Free WhatsApp Agent is not linked yet." });
        return;
      }
      if (accountDetectionPending) {
        sendJson(res, 422, { ok: false, status: connectionStatus, message: "Verifying the WhatsApp Business account — try again in a few seconds." });
        return;
      }
      if (typeof sock.relayMessage !== "function"
        || typeof generateWAMessageFromContent !== "function") {
        sendJson(res, 501, { ok: false, code: "interactive_unsupported",
          message: "This WhatsApp link cannot send interactive cards." });
        return;
      }
      const resolved = await resolveSendTarget({ phone: rawPhone, jid: body.jid });
      if (resolved.error) {
        sendJson(res, 422, { ok: false, message: resolved.error });
        return;
      }
      const targetJid = resolved.jid;
      const interactive = JSON.parse(JSON.stringify(content.interactiveMessage));
      // Single-card header image: real catalogue image only, uploaded
      // through Baileys media prep. Any image failure sends the card
      // without an image — never a guessed picture.
      const headerImage = body.header_image || null;
      if (headerImage && (headerImage.image_base64 || headerImage.image_url)) {
        try {
          let buffer = null;
          if (headerImage.image_base64) {
            buffer = Buffer.from(String(headerImage.image_base64), "base64");
          } else if (/^https:\/\//i.test(String(headerImage.image_url))) {
            const resp = await fetch(String(headerImage.image_url),
              { signal: AbortSignal.timeout(8000) });
            if (resp.ok) {
              const buf = Buffer.from(await resp.arrayBuffer());
              if (buf.length && buf.length <= 2 * 1024 * 1024) buffer = buf;
            }
          }
          if (buffer && buffer.length) {
            const media = await prepareWAMessageMedia(
              { image: buffer },
              { upload: sock.waUploadToServer, mediaTypeOverride: "image" });
            if (media?.imageMessage) {
              interactive.header = {
                ...(interactive.header || {}),
                hasMediaAttachment: true,
                imageMessage: media.imageMessage,
              };
            }
          }
        } catch { /* card without image */ }
      }
      const msg = generateWAMessageFromContent(
        targetJid, { interactiveMessage: interactive },
        { userJid: sock.user?.id });
      await sock.relayMessage(targetJid, msg.message, {
        messageId: msg.key.id,
        additionalNodes: [{
          tag: "biz",
          attrs: {},
          content: [{
            tag: "interactive",
            attrs: { type: "native_flow", v: "1" },
            content: [{
              tag: "native_flow",
              attrs: { v: "2", name: "mixed" },
            }],
          }],
        }],
      });
      rememberMessage(msg);
      // relayMessage resolving = server ack only. Native-flow cards
      // can still be silently dropped/not rendered by the customer's
      // phone, so this is NEVER reported as delivered; delivery is
      // proven only by a later delivered/read receipt.
      sendJson(res, 200, {
        ok: true, sent: true, channel: "interactive",
        delivery: "server_ack_only",
        message_id: msg.key?.id || null, recipient: targetJid,
      });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        message: `Failed to send interactive cards via Local WhatsApp Agent: ${err?.message || err}`,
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

  // On-demand older history for ONE chat (2026-12-11): asks the phone
  // for messages older than our oldest stored one
  // (sock.fetchMessageHistory — a peer-data request to the primary
  // device). The answer arrives asynchronously as an ON_DEMAND
  // messaging-history.set and flows through the normal history merge
  // (dedupe + caps + paced media). Rate-limited hard: one request per
  // chat per 15s, one in flight globally — a user tap, never a scrape.
  // The phone must be online; if it is not, nothing arrives and the
  // user can tap again later (no error, no retry loop).
  if (req.method === "POST" && pathname === "/fetch-older") {
    try {
      const body = await parseJsonBody(req);
      const remoteJid = String(body.remote_jid || "").trim();
      const oldestId = String(body.oldest_message_id || "").trim();
      const oldestTs = Number(body.oldest_timestamp) || 0;
      if (!/^\d+@(lid|s\.whatsapp\.net)$/.test(remoteJid) || !oldestId || !oldestTs) {
        sendJson(res, 422, { ok: false, message: "remote_jid, oldest_message_id and oldest_timestamp are required." });
        return;
      }
      if (!sock || connectionStatus !== "connected" || typeof sock.fetchMessageHistory !== "function") {
        sendJson(res, 422, { ok: false, message: "WhatsApp is not connected." });
        return;
      }
      const now = Date.now();
      if (fetchOlderInFlight) {
        sendJson(res, 429, { ok: false, message: "An older-messages request is already in progress. Wait a few seconds." });
        return;
      }
      const lastForChat = fetchOlderLastByChat.get(remoteJid) || 0;
      if (now - lastForChat < 15000) {
        sendJson(res, 429, { ok: false, message: "Please wait a few seconds before loading more from the phone." });
        return;
      }
      fetchOlderInFlight = true;
      fetchOlderLastByChat.set(remoteJid, now);
      try {
        const count = clampOnDemandCount(body.count);
        // Baileys passes this straight into oldestMsgTimestampMs.
        const tsMs = oldestTs > 1e12 ? Math.floor(oldestTs) : Math.floor(oldestTs * 1000);
        const requestId = await sock.fetchMessageHistory(count, {
          remoteJid,
          id: oldestId,
          fromMe: Boolean(body.oldest_from_me),
        }, tsMs);
        syncCounters.on_demand_requests += 1;
        syncCounters.on_demand_last_at = new Date().toISOString();
        syncCounters.on_demand_last_request_id = requestId || null;
        console.log(`[WhatsApp Agent] On-demand history request sent: chat=${hashId(remoteJid)} count=${count} anchor_ts_ms=${tsMs} from_me=${Boolean(body.oldest_from_me)} request_id=${requestId || "?"}`);
        sendJson(res, 200, {
          ok: true,
          requested: count,
          request_id: requestId || null,
          message: "Asked the phone for older messages. They appear here in a few seconds if the phone is online.",
        });
      } finally {
        // Brief global pacing even after the request is sent.
        setTimeout(() => { fetchOlderInFlight = false; }, 3000).unref?.();
      }
    } catch (err) {
      fetchOlderInFlight = false;
      sendJson(res, 422, { ok: false, message: `Could not request older messages: ${err?.message || err}` });
    }
    return;
  }

  // Revive dead-lettered outbox events (after a backend fix).
  if (req.method === "POST" && pathname === "/outbox/revive-dead") {
    const revived = outbox.reviveDead();
    scheduleOutboxFlush();
    sendJson(res, 200, { ok: true, revived });
    return;
  }

  // Manual app-state resync (2026-12-11): re-pull read/archive/pin/mute
  // state for all chats (the same Syncd collections Baileys syncs at
  // connect). One tap in Settings; rate-limited to once a minute.
  if (req.method === "POST" && pathname === "/resync-app-state") {
    try {
      if (!sock || connectionStatus !== "connected" || typeof sock.resyncAppState !== "function") {
        sendJson(res, 422, { ok: false, message: "WhatsApp is not connected." });
        return;
      }
      const now = Date.now();
      if (now - lastAppStateResyncAt < 60000) {
        sendJson(res, 429, { ok: false, message: "Chat states were synced less than a minute ago." });
        return;
      }
      lastAppStateResyncAt = now;
      await sock.resyncAppState(
        ["critical_block", "critical_unblock_low", "regular_high", "regular_low", "regular"],
        false,
      );
      syncCounters.app_state_resyncs += 1;
      sendJson(res, 200, { ok: true, message: "Chat states (read, archived, pinned, muted) re-synced from WhatsApp." });
    } catch (err) {
      sendJson(res, 422, { ok: false, message: `Could not re-sync chat states: ${err?.message || err}` });
    }
    return;
  }

  // Read receipts (2026-12-12, unread badge fix): the app opened a
  // thread and cleared its unread — tell the PHONE too, or the phone's
  // stale unread count resurrects the badge on the next chats.update /
  // history sync. sock.readMessages sends the blue-tick receipts for
  // the given inbound keys; chatModify({ markRead: true, lastMessages })
  // clears the chat's unread on the phone / other linked devices
  // (app-state). Both best-effort and independent: either failing still
  // reports what succeeded, never crashes, and the server's read
  // watermark guards the badge even if this whole call is lost.
  // Not connected -> 200 { ok:false, reason } (a plain soft failure the
  // server records as receipt_sent:false), never an exception.
  if (req.method === "POST" && pathname === "/read-messages") {
    try {
      const body = await parseJsonBody(req);
      const phone = String(body.phone || "").replace(/\D+/g, "");
      const keys = normalizeReadMessageKeys(body.keys);
      if (!keys.length) {
        sendJson(res, 200, { ok: false, phone, reason: "no_valid_keys", marked: 0 });
        return;
      }
      if (!sock || connectionStatus !== "connected") {
        sendJson(res, 200, { ok: false, phone, reason: "not_connected", marked: 0 });
        return;
      }
      let receiptsSent = false;
      let chatMarkedRead = false;
      if (typeof sock.readMessages === "function") {
        try {
          await sock.readMessages(
            keys.map((k) => ({ remoteJid: k.remoteJid, id: k.id, fromMe: false })),
          );
          receiptsSent = true;
        } catch (err) {
          console.warn(`[whatsapp-agent] readMessages failed: ${err?.message || err}`);
        }
      }
      const markRead = buildMarkReadModification(keys);
      if (markRead && typeof sock.chatModify === "function") {
        try {
          await sock.chatModify(markRead.modification, markRead.jid);
          chatMarkedRead = true;
        } catch (err) {
          console.warn(`[whatsapp-agent] chatModify markRead failed: ${err?.message || err}`);
        }
      }
      const ok = receiptsSent || chatMarkedRead;
      sendJson(res, 200, {
        ok,
        phone,
        marked: ok ? keys.length : 0,
        receipts_sent: receiptsSent,
        chat_marked_read: chatMarkedRead,
        ...(ok ? {} : { reason: "read_receipt_failed" }),
      });
    } catch (err) {
      sendJson(res, 200, { ok: false, reason: `read_receipt_failed: ${err?.message || err}`, marked: 0 });
    }
    return;
  }

  // Full-features action dispatch (2026-12-18). Shared contract:
  // { action, jid?, phone?, ...payload }
  //   -> 200 { ok:true, message_id, data? } | 422 { ok:false, message }
  // All validation + Baileys calls live in executeWhatsAppAction
  // (whatsapp-agent-lib.mjs, unit-tested with a fake socket); this handler
  // only guards connected, injects the onWhatsApp-backed target resolver
  // and maps errors. Log carries action + hashed target + provider id —
  // never bodies or payloads.
  if (req.method === "POST" && pathname === "/action") {
    let actionName = "";
    try {
      const body = await parseJsonBody(req);
      actionName = String(body?.action || "").slice(0, 64);
      if (accountType === "personal") {
        sendJson(res, 422, {
          ok: false,
          status: connectionStatus,
          account_type: accountType,
          message: PERSONAL_ACCOUNT_MESSAGE,
        });
        return;
      }
      if (!sock || connectionStatus !== "connected") {
        sendJson(res, 422, {
          ok: false,
          status: connectionStatus,
          message: "WhatsApp is not connected. Open Settings -> WhatsApp and link the shop phone first.",
        });
        return;
      }
      if (accountDetectionPending) {
        sendJson(res, 422, {
          ok: false,
          status: connectionStatus,
          message: "Verifying the WhatsApp Business account — try again in a few seconds.",
        });
        return;
      }
      const result = await executeWhatsAppAction({
        sock,
        body,
        resolveTarget: resolveSendTarget,
        ownJid: connectedUser?.id || sock?.user?.id || null,
        ownLid: connectedUser?.lid || sock?.user?.lid || null,
        ownName: connectedUser?.name || null,
        accountType,
        coverPhotoId: businessCoverPhotoId,
        onSent: rememberMessage,
      });
      if (actionName === "business-cover-photo" && result?.data?.cover_photo_id) {
        businessCoverPhotoId = String(result.data.cover_photo_id);
      }
      if (actionName === "business-cover-remove") businessCoverPhotoId = null;
      if (actionName === "business-profile-get" && result?.data?.is_business) {
        businessProfile = result.data;
        accountType = "business";
        writeRuntimeMeta();
      }
      syncCounters.actions_executed += 1;
      console.log(
        `[WhatsApp Agent] action=${actionName} ok target=${hashId(body?.jid || body?.phone || "")} id=${result?.message_id || "-"}`,
      );
      sendJson(res, 200, {
        ok: true,
        message_id: result?.message_id ?? null,
        ...(result?.data !== undefined ? { data: result.data } : {}),
      });
    } catch (err) {
      syncCounters.actions_failed += 1;
      const status = err instanceof ActionError ? err.status : 422;
      console.log(`[WhatsApp Agent] action=${actionName || "?"} failed: ${String(err?.message || err).slice(0, 200)}`);
      sendJson(res, status, { ok: false, message: String(err?.message || err) });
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
      accountType = "unknown";
      businessProfile = null;
      businessCoverPhotoId = null;
      accountDetectionPending = false;
      personalBlocked = false;
      personalBlockGeneration = null;
      qrRaw = null;
      qrDataUrl = null;
      pairingCode = null;
      pairingCodeExpiresAt = null;
      connectionStatus = "disconnected";
      isStartingSocket = false;
      reconnectAttempt = 0;
      // Breaker deliberately NOT reset by unlink: it guards the
      // registration endpoint, and resetting here would be a bypass.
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

  // Restart socket & refresh QR code (manual Connect). During an active
  // registration cooldown this must NOT reset the breaker or start a
  // new attempt — that hammering is what the breaker exists to stop.
  if (req.method === "POST" && pathname === "/restart") {
    const cooldownRemainingMs = breakerCooldownRemainingMs(breakerState);
    if (cooldownRemainingMs > 0 && connectionStatus !== "connected" && connectionStatus !== "qr_ready") {
      const retryAfterSeconds = Math.ceil(cooldownRemainingMs / 1000);
      sendJson(res, 429, {
        ok: false,
        code: "registration_cooldown",
        status: connectionStatus,
        retry_after_seconds: retryAfterSeconds,
        registration_cooldown_until: breakerState.cooldown_until,
        message: `The WhatsApp connection closed before a QR code could be generated. Wait ${retryAfterSeconds} second(s) before pressing Connect again — repeated attempts can trigger a rate limit.`,
      });
      return;
    }
    qrRaw = null;
    qrDataUrl = null;
    pairingCode = null;
    pairingCodeExpiresAt = null;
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
        accountType === "personal" ? Promise.resolve() : outbox.flush(),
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
