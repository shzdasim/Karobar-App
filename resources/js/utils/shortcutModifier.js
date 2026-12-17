/**
 * Shortcut modifier truthfulness (audit 2026-12-17).
 *
 * App shortcuts are Alt+<key> on EVERY platform — web, Windows and
 * macOS Electron alike. They are never relabelled or bridged to
 * Ctrl/Cmd: Ctrl+W closes the tab, Ctrl+1/2 switch tabs and Ctrl+P
 * prints, so a guide (or bridge) claiming "Ctrl+W = new wholesale
 * invoice" is actively dangerous. Ctrl+P / Cmd+P keep their native
 * meaning and are owned by the print popup (utils/printHelper.js).
 *
 * The single source of truth for which keys exist is
 * utils/shortcutRegistry.js.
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

// Always "Alt" — the label must match the key that actually works.
export function getPrimaryModifierLabel() {
  return "Alt";
}

export function isPrimaryShortcut(e) {
  if (!e) return false;
  return Boolean(e.altKey && !e.ctrlKey && !e.metaKey);
}

// Kept as a no-op for the existing app.jsx call site. There is no
// Ctrl/Cmd -> Alt bridging anymore (see header).
export function installElectronIntegration() {}
