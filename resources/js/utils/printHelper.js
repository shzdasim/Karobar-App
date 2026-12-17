// Universal print entry — Malik 2026-12-16: popup preview first;
// Enter/Print prints directly silent:true, NO native dialog. Lifecycle: idle -> printing -> printed closes the
// popup (resolve true); cancel returns to the preview, still open and
// unresolved, so the user can retry or close manually; failure shows
// an error banner and keeps the preview. Nothing here prints directly.
import { isPrintShortcut, stripAutoPrintScripts } from "./printTemplates.js";

export const OPEN_PRINT_POPUP_EVENT = "karobar:open-print-popup";
export const PRINT_SHORTCUT_EVENT = "karobar:print-shortcut";

// ---- Synchronous printing lock -----------------------------------------
// Set by PrintPopup BEFORE any await when Print is pressed, cleared when
// the popup closes or returns to the preview (cancel/failure). While it
// is held, openPrintPopup and the Ctrl+P shortcut are ignored instead of
// replacing the popup mid-print. Module state: popup and helper ship in
// the same bundle, so this is one shared lock.
let printPopupPrinting = false;
export function isPrintPopupPrinting() {
  return printPopupPrinting;
}
export function setPrintPopupPrinting(value) {
  printPopupPrinting = Boolean(value);
}

// Electron detection for the popup: the preload bridge, or the Electron
// user-agent marker if the bridge failed to load. In Electron there is
// NO browser-iframe fallback — a missing dialogPrint is a visible error.
export function isElectronPrintEnvironment({ karobarElectron, userAgent } = {}) {
  return Boolean(karobarElectron) || /Electron\//.test(String(userAgent || ""));
}

// Normalize Electron direct-print result to the lifecycle status.
// Structured {status:'printed'|'cancelled'|'error', error?} is the
// contract; a legacy boolean is handled defensively (true = printed,
// false = error, since cancel is reported structurally now).
export function normalizeDialogPrintResult(result) {
  if (result === true) return { status: "printed" };
  if (result && typeof result === "object") {
    if (result.status === "printed") return { status: "printed" };
    if (result.status === "cancelled") {
      return { status: "cancelled", error: result.error ? String(result.error) : undefined };
    }
    if (result.status === "error") {
      return { status: "error", error: result.error ? String(result.error) : "Printing failed." };
    }
  }
  return { status: "error", error: "Printing did not complete." };
}

// ---- Current document print target -------------------------------------
// Printable pages publish the Settings-template URL of the document on
// screen so Ctrl+P / Cmd+P and window.print() open the popup for
// THAT document, never the on-screen app page. mintUrl (the print-url
// endpoint) lets the popup re-mint a signed URL when the template
// changes. Pages must clear it on unmount.
export function setDocumentPrintUrl(url, meta = {}) {
  if (typeof window === "undefined") return;
  if (url) {
    let abs = String(url);
    try { abs = new URL(abs, window.location.origin).href; } catch { /* keep raw */ }
    window.__karobarPrintUrl = abs;
    // Stamp the publishing page: a context left behind by a page that
    // forgot to clear it (e.g. ledgers) must never hijack Ctrl+P on a
    // later page (audit 2026-12-17).
    window.__karobarPrintContext = { url: abs, pathname: window.location.pathname, ...meta };
  } else {
    delete window.__karobarPrintUrl;
    delete window.__karobarPrintContext;
  }
}

export function clearDocumentPrintUrl() {
  if (typeof window === "undefined") return;
  delete window.__karobarPrintUrl;
  delete window.__karobarPrintContext;
}

export function getDocumentPrintContext() {
  if (typeof window === "undefined") return null;
  const ctx = window.__karobarPrintContext;
  if (ctx?.url) {
    if (ctx.pathname && ctx.pathname !== window.location.pathname) {
      clearDocumentPrintUrl(); // stale: published by another page
      return null;
    }
    return ctx;
  }
  if (window.__karobarPrintUrl) return { url: window.__karobarPrintUrl };
  return null;
}

// Open the global print popup. Resolves true if the user printed,
// false if they closed it without printing. Cancelling the system
// dialog does NOT resolve — the popup returns to the preview and only
// resolves on a later successful print or a manual close. A second
// request while printing is rejected (false) and never replaces the
// popup mid-print. Options:
//   { url, html, title, template, mintUrl, mintParams, allowTemplate }
export function openPrintPopup(options = {}) {
  if (isPrintPopupPrinting()) return Promise.resolve(false);
  if (typeof window === "undefined") return Promise.resolve(false);
  const detail = { ...options };
  if (detail.html) detail.html = stripAutoPrintScripts(detail.html);
  if (!detail.url && !detail.html) return Promise.resolve(false);
  return new Promise((resolve) => {
    detail.resolve = resolve;
    window.dispatchEvent(new CustomEvent(OPEN_PRINT_POPUP_EVENT, { detail }));
  });
}

// Legacy names kept for every existing caller — they now OPEN THE POPUP
// instead of printing. Extra options ({title, template, mintUrl}) pass
// through.
export function printUrlViaIframe(url, options = {}) {
  if (!url) return Promise.resolve(false);
  return openPrintPopup({ ...options, url: String(url) });
}

export function printHtmlViaIframe(html, options = {}) {
  if (!html) return Promise.resolve(false);
  return openPrintPopup({ ...options, html: String(html), allowTemplate: false });
}

export async function printSlipUrl(urlOrPayload, options = {}) {
  const isObj = urlOrPayload && typeof urlOrPayload === "object";
  const url = isObj ? String(urlOrPayload.url || "").trim() : String(urlOrPayload || "").trim();
  const inlineHtml = isObj
    ? String(urlOrPayload.html || "").trim()
    : String(options.html || "").trim();
  if (inlineHtml) return printHtmlViaIframe(inlineHtml, options);
  if (url) return printUrlViaIframe(url, options);
  return false;
}

// Snapshot of the current page for report screens with no document URL:
// shown in the popup like everything else (user still presses Print).
function snapshotCurrentPageHtml() {
  try {
    const clone = document.documentElement.cloneNode(true);
    clone.querySelectorAll("script").forEach((s) => s.remove());
    const base = document.createElement("base");
    base.href = window.location.origin + "/";
    clone.querySelector("head")?.prepend(base);
    return "<!DOCTYPE html>\n" + clone.outerHTML;
  } catch {
    return null;
  }
}

export function openPrintPopupForCurrentDocument() {
  const ctx = getDocumentPrintContext();
  if (ctx?.url) return openPrintPopup({ ...ctx });
  const html = snapshotCurrentPageHtml();
  if (html) {
    return openPrintPopup({ html, title: document.title || "Print", allowTemplate: false });
  }
  return Promise.resolve(false);
}

let installed = false;
// Global Ctrl+P / Cmd+P + window.print() override. Capture phase
// so no page handler or browser default can print the app page.
export function installPrintPopupShortcuts() {
  if (installed || typeof window === "undefined") return;
  installed = true;

  window.print = () => {
    if (isPrintPopupPrinting()) return; // duplicate while printing: ignore
    openPrintPopupForCurrentDocument();
  };

  window.addEventListener(
    "keydown",
    (e) => {
      if (e.__karobarPrintHandled) return;
      if (!isPrintShortcut(e)) return;
      e.__karobarPrintHandled = true;
      e.preventDefault();
      e.stopPropagation();
      if (isPrintPopupPrinting()) return; // duplicate Ctrl+P while printing
      openPrintPopupForCurrentDocument();
    },
    true
  );

  // Electron menu accelerator (CmdOrCtrl+P) dispatches this instead of
  // printing from the main process.
  window.addEventListener(PRINT_SHORTCUT_EVENT, () => {
    if (isPrintPopupPrinting()) return; // duplicate while printing: ignore
    openPrintPopupForCurrentDocument();
  });
}
