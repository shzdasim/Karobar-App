/**
 * Platform-aware primary shortcut modifier:
 * - macOS Electron: Cmd (metaKey)
 * - Windows / Linux Electron: Ctrl (ctrlKey)
 * - Web Browser: Alt (altKey)
 */

export function isElectronApp() {
  return typeof window !== "undefined" && Boolean(window.karobarElectron?.isElectron);
}

export function isMacPlatform() {
  if (typeof window !== "undefined" && window.karobarElectron?.platform) {
    return window.karobarElectron.platform === "darwin";
  }
  if (typeof navigator !== "undefined") {
    return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  }
  return false;
}

export function getPrimaryModifierLabel() {
  if (!isElectronApp()) return "Alt";
  return isMacPlatform() ? "Cmd" : "Ctrl";
}

export function isPrimaryShortcut(e) {
  if (!e) return false;
  if (!isElectronApp()) {
    return Boolean(e.altKey && !e.ctrlKey && !e.metaKey);
  }
  if (isMacPlatform()) {
    return Boolean(e.metaKey && !e.ctrlKey && !e.altKey);
  }
  return Boolean(e.ctrlKey && !e.metaKey && !e.altKey);
}

const TEXT_EDIT_KEYS = new Set(["c", "v", "x", "a", "z", "y"]);

function isEditableElement(el) {
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  return Boolean(el.isContentEditable);
}

let installed = false;

export function installElectronIntegration() {
  if (installed || typeof window === "undefined" || !isElectronApp()) return;
  installed = true;

  // window.print() + Ctrl/Cmd+P are owned by the print popup
  // (utils/printHelper.js) — silent printing is deleted, and P is
  // never bridged to the Alt+P handlers below.

  // Bridge Cmd+<key> (Mac) / Ctrl+<key> (Win/Linux) -> existing e.altKey handlers
  const mac = isMacPlatform();
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.__karobarBridged) return;
      const modPressed = mac
        ? e.metaKey && !e.ctrlKey && !e.altKey
        : e.ctrlKey && !e.metaKey && !e.altKey;
      if (!modPressed) return;

      const keyLower = String(e.key || "").toLowerCase();
      if (!keyLower || ["meta", "control", "alt", "shift"].includes(keyLower)) return;
      if (keyLower === "p" || e.code === "KeyP") return; // print popup owns Ctrl/Cmd+P

      // Preserve native Copy/Paste/Cut/SelectAll/Undo in inputs or when text is selected
      if (TEXT_EDIT_KEYS.has(keyLower)) {
        const hasSelection = Boolean(window.getSelection && window.getSelection().toString());
        if (isEditableElement(e.target) || hasSelection) return;
      }

      const bridged = new KeyboardEvent("keydown", {
        key: e.key,
        code: e.code,
        keyCode: e.keyCode,
        which: e.which,
        shiftKey: e.shiftKey,
        altKey: true,
        ctrlKey: false,
        metaKey: false,
        repeat: e.repeat,
        bubbles: true,
        cancelable: true,
      });
      bridged.__karobarBridged = true;

      const target = e.target || document;
      const notCancelled = target.dispatchEvent(bridged);
      if (!notCancelled || bridged.defaultPrevented) {
        e.preventDefault();
      }
    },
    true
  );
}
