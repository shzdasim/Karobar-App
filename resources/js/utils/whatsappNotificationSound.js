// WhatsApp notification sound (Malik, 2026-12-12: "add notification
// sound like real whatsapp").
//
// A short, pleasant two-tone chime SYNTHESIZED with the WebAudio API —
// no audio asset, no network fetch, and deliberately NOT WhatsApp's
// actual notification sound (that file is theirs; this is our own
// generic messaging chime in the same spirit).
//
// Gating mirrors the Phase 1D toast rule
// (resources/js/utils/whatsappToastRule.js): the sound plays only
// where the arrival toast is permitted — default ON on the server PC /
// standalone / browser, OFF on a paired counter terminal, per-device
// alerts toggle respected — AND only while this device's own sound
// toggle (localStorage, default ON) is on. Badge stays unconditional.
//
// Only LIVE inbound arrivals chime: own sent messages, history-sync
// and offline catch-up rows, and already-seen arrivals never do. The
// Topbar path and the in-inbox path both call
// notifyWhatsAppArrivalSound(); a shared played-id set means the same
// message can never chime twice, and a batch chimes once, not per
// message.
//
// Autoplay policy: the AudioContext is created/resumed on the first
// user gesture (installWhatsAppNotificationSoundUnlock). If audio is
// still blocked when a message arrives, the chime is skipped silently
// — it never throws and never blocks the toast/badge.
//
// Pure + injectable (window/storage/AudioContext) so tests/Frontend
// can cover it without a DOM or real audio.
import { currentWhatsAppToastEnabled } from "./whatsappToastRule.js";

export const WHATSAPP_SOUND_STORAGE_KEY = "karobar.whatsappNotificationSound";

// Two soft sine tones a fourth apart (D6 -> G6), second slightly
// longer — a gentle "ding-dong" that reads as a message arrival
// without startling a shop counter. Peak gain is modest; each tone
// fades in fast and decays exponentially so there are no clicks.
export const WHATSAPP_CHIME_NOTES = [
  { frequency: 1174.66, startOffset: 0, duration: 0.22, peakGain: 0.14 },
  { frequency: 1567.98, startOffset: 0.12, duration: 0.34, peakGain: 0.16 },
];
export const WHATSAPP_CHIME_TOTAL_SECONDS = 0.5;

// Stored toggle: "on" / "off"; anything else = no override (default on).
export function parseStoredWhatsAppSoundToggle(raw) {
  if (raw === "on") return true;
  if (raw === "off") return false;
  return null;
}

export function resolveWhatsAppSoundEnabled(stored = null) {
  const override = parseStoredWhatsAppSoundToggle(stored);
  return override !== null ? override : true;
}

function safeStorage(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

export function readStoredWhatsAppSoundToggle(storage) {
  try {
    return safeStorage(storage)?.getItem(WHATSAPP_SOUND_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function writeStoredWhatsAppSoundToggle(enabled, storage) {
  try {
    safeStorage(storage)?.setItem(WHATSAPP_SOUND_STORAGE_KEY, enabled ? "on" : "off");
    return true;
  } catch {
    return false;
  }
}

// This device's sound toggle alone (default ON). The toast rule is a
// separate gate applied at play time.
export function currentWhatsAppSoundEnabled({ storage } = {}) {
  return resolveWhatsAppSoundEnabled(readStoredWhatsAppSoundToggle(storage));
}

// Full play decision for one arrival batch: toast rule permits the
// interruption AND the sound toggle is on.
export function decideWhatsAppSound({ toastEnabled = true, storedSound = null } = {}) {
  if (!toastEnabled) return { play: false, reason: "toast-rule-off" };
  if (!resolveWhatsAppSoundEnabled(storedSound)) {
    return { play: false, reason: "sound-toggle-off" };
  }
  return { play: true, reason: "allowed" };
}

// A row may chime only if it is a live inbound arrival. Rows from the
// Topbar hook carry no direction/source (the hook already fetched
// direction=inbound&source=live); inbox rows may carry them, and any
// explicit non-inbound / non-live marker disqualifies the row.
export function isChimeableWhatsAppMessage(msg) {
  if (!msg || msg.id === null || msg.id === undefined || msg.id === "") return false;
  if (msg.direction && msg.direction !== "inbound") return false;
  if (msg.source && msg.source !== "live") return false;
  return true;
}

// Shared dedupe across the Topbar and in-inbox arrival paths (and two
// mounted inbox instances): a message id chimes at most once per page
// session. Bounded so a long-lived till tab cannot grow it forever.
const MAX_REMEMBERED_IDS = 500;
const playedMessageIds = new Set();

export function claimWhatsAppChimeIds(messages) {
  const claimed = [];
  for (const msg of messages || []) {
    if (!isChimeableWhatsAppMessage(msg)) continue;
    const id = String(msg.id);
    if (playedMessageIds.has(id)) continue;
    playedMessageIds.add(id);
    claimed.push(id);
  }
  while (playedMessageIds.size > MAX_REMEMBERED_IDS) {
    playedMessageIds.delete(playedMessageIds.values().next().value);
  }
  return claimed;
}

// Test seam: forget which ids have chimed.
export function resetWhatsAppChimeDedupe() {
  playedMessageIds.clear();
}

// --- Audio engine ---------------------------------------------------

let sharedContext = null;
let sharedContextCtor = null;
const unlockInstalledFor = new WeakSet();

function audioContextCtor(win) {
  try {
    return win?.AudioContext || win?.webkitAudioContext || null;
  } catch {
    return null;
  }
}

function ensureContext(win) {
  const Ctx = audioContextCtor(win);
  if (!Ctx) return null;
  if (sharedContext && sharedContextCtor === Ctx) return sharedContext;
  try {
    sharedContext = new Ctx();
    sharedContextCtor = Ctx;
  } catch {
    sharedContext = null;
    sharedContextCtor = null;
  }
  return sharedContext;
}

// Browsers only let an AudioContext start after a user gesture.
// Install one-time pointer/key listeners that create + resume the
// context on the first interaction, so later arrivals can chime.
// Idempotent per window; safe to call from several components.
export function installWhatsAppNotificationSoundUnlock(win = globalThis) {
  try {
    if (!win || typeof win.addEventListener !== "function") return false;
    if (unlockInstalledFor.has(win)) return true;
    unlockInstalledFor.add(win);
    const unlock = () => {
      try {
        const ctx = ensureContext(win);
        if (ctx && ctx.state === "suspended") {
          const p = ctx.resume();
          if (p && typeof p.catch === "function") p.catch(() => {});
        }
      } catch {
        /* audio is best-effort */
      }
    };
    win.addEventListener("pointerdown", unlock, { passive: true });
    win.addEventListener("keydown", unlock);
    return true;
  } catch {
    return false;
  }
}

// Schedule the two-tone chime on a running context. Exported for tests
// with a mock context; returns true only if tones were scheduled.
export function scheduleWhatsAppChime(ctx) {
  try {
    if (!ctx || typeof ctx.createOscillator !== "function") return false;
    const startAt = Number(ctx.currentTime || 0) + 0.01;
    for (const note of WHATSAPP_CHIME_NOTES) {
      const t0 = startAt + note.startOffset;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(note.frequency, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(note.peakGain, t0 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + note.duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + note.duration + 0.05);
    }
    return true;
  } catch {
    return false;
  }
}

// Play the chime now (no gating/dedupe — callers use
// notifyWhatsAppArrivalSound). If the context is suspended by the
// autoplay policy, try to resume and play only if it starts promptly;
// a chime minutes late on the next click would be worse than silence.
// Never throws; returns true if scheduled or promptly pending.
export function playWhatsAppNotificationSound({ win = globalThis } = {}) {
  try {
    const ctx = ensureContext(win);
    if (!ctx) return false;
    if (ctx.state === "running") return scheduleWhatsAppChime(ctx);
    if (ctx.state === "suspended" && typeof ctx.resume === "function") {
      const requestedAt = Date.now();
      const p = ctx.resume();
      if (p && typeof p.then === "function") {
        p.then(() => {
          try {
            if (ctx.state === "running" && Date.now() - requestedAt < 2000) {
              scheduleWhatsAppChime(ctx);
            }
          } catch {
            /* silent */
          }
        }).catch(() => {});
        return true;
      }
      return ctx.state === "running" ? scheduleWhatsAppChime(ctx) : false;
    }
    return false;
  } catch {
    return false;
  }
}

// The one entry point for arrival paths. `messages` is the fresh
// inbound batch; plays at most one chime per batch and never repeats
// an id. Options are injectable for tests; by default the live toast
// rule + stored sound toggle decide. Returns true if a chime was
// claimed (scheduled or promptly pending), false if gated/deduped.
export function notifyWhatsAppArrivalSound(messages, options = {}) {
  try {
    const { win = globalThis, storage } = options;
    const toastEnabled =
      options.toastEnabled !== undefined
        ? options.toastEnabled
        : currentWhatsAppToastEnabled({ win, storage });
    const decision = decideWhatsAppSound({
      toastEnabled,
      storedSound:
        options.storedSound !== undefined
          ? options.storedSound
          : readStoredWhatsAppSoundToggle(storage),
    });
    if (!decision.play) return false;
    const claimed = claimWhatsAppChimeIds(messages);
    if (!claimed.length) return false;
    return playWhatsAppNotificationSound({ win });
  } catch {
    return false;
  }
}
