// WhatsApp toast/desktop-notification rule (multi-terminal Phase 1D).
//
// Binding decision: the unread BADGE shows on every terminal, but the
// toast + desktop notification default ON only where WhatsApp is
// actually worked — the server PC / standalone / browser back-office.
// A paired counter terminal defaults OFF so a busy counter is not
// interrupted by every inbound message. A per-device toggle persisted
// in localStorage overrides the default either way (a counter can opt
// in; the server PC can opt out). The sidecar itself stays server-only;
// this rule is purely about who gets interrupted.
//
// Counter detection: electron/shell/tab-preload.cjs exposes
// window.karobarTerminalInfo.isCounterTerminal (boolean only, answered
// by the main process for the paired counter window). Browsers and
// standalone tabs have no such flag / false, so they default ON.
//
// Pure + injectable (window/storage) so tests/Frontend can cover it
// without a DOM.

export const WHATSAPP_TOAST_STORAGE_KEY = "karobar.whatsappToastAlerts";

export function isCounterTerminal(win = globalThis) {
  try {
    return win?.karobarTerminalInfo?.isCounterTerminal === true;
  } catch {
    return false;
  }
}

export function defaultWhatsAppToastEnabled(counterTerminal) {
  return !counterTerminal;
}

// Stored toggle: "on" / "off"; anything else = no override.
export function parseStoredWhatsAppToastToggle(raw) {
  if (raw === "on") return true;
  if (raw === "off") return false;
  return null;
}

export function resolveWhatsAppToastEnabled({ counterTerminal = false, stored = null } = {}) {
  const override = parseStoredWhatsAppToastToggle(stored);
  if (override !== null) return override;
  return defaultWhatsAppToastEnabled(counterTerminal);
}

// Full decision for one arrival batch. Badge is unconditional.
export function decideWhatsAppNotification({ counterTerminal = false, stored = null } = {}) {
  const override = parseStoredWhatsAppToastToggle(stored);
  const toast = resolveWhatsAppToastEnabled({ counterTerminal, stored });
  return {
    badge: true,
    toast,
    desktop: toast,
    source:
      override !== null
        ? "per-device-toggle"
        : counterTerminal
          ? "default-counter-terminal-off"
          : "default-server-on",
  };
}

function safeStorage(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

export function readStoredWhatsAppToastToggle(storage) {
  try {
    return safeStorage(storage)?.getItem(WHATSAPP_TOAST_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function writeStoredWhatsAppToastToggle(enabled, storage) {
  try {
    safeStorage(storage)?.setItem(WHATSAPP_TOAST_STORAGE_KEY, enabled ? "on" : "off");
    return true;
  } catch {
    return false;
  }
}

// Convenience for components: current decision inputs from the live
// window + localStorage. Read fresh at notification time so a toggle
// flipped in another tab/window of the same device takes effect.
export function currentWhatsAppNotificationDecision({ win = globalThis, storage } = {}) {
  return decideWhatsAppNotification({
    counterTerminal: isCounterTerminal(win),
    stored: readStoredWhatsAppToastToggle(storage),
  });
}

export function currentWhatsAppToastEnabled(options) {
  return currentWhatsAppNotificationDecision(options).toast;
}
