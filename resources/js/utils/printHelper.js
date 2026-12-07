/**
 * Universal print helper that prints a URL or raw HTML via a popup window when allowed,
 * and seamlessly falls back to an in-page hidden <iframe> if popups are blocked.
 */

// ---- Current document print target -------------------------------------
// Printable pages set this to the Settings-template URL of the document the
// user is looking at (from the server's print-url endpoint). Electron reads
// it so Ctrl+P / Cmd+P and window.print() print the template instead of the
// on-screen app page (which is what used to come out as a "generic print").
// Pages must clear it on unmount / when the document changes, so a stale URL
// is never printed for a different screen.
export function setDocumentPrintUrl(url) {
  if (typeof window === "undefined") return;
  if (url) {
    try {
      window.__karobarPrintUrl = new URL(String(url), window.location.origin).href;
    } catch {
      window.__karobarPrintUrl = String(url);
    }
  } else {
    delete window.__karobarPrintUrl;
  }
}

export function clearDocumentPrintUrl() {
  if (typeof window !== "undefined") delete window.__karobarPrintUrl;
}

export function printUrlViaIframe(url) {
  if (typeof window !== "undefined" && window.karobarElectron?.silentPrintUrl) {
    const absUrl = new URL(url, window.location.origin).href;
    return window.karobarElectron.silentPrintUrl(absUrl);
  }
  return new Promise((resolve) => {
    try {
      const existing = document.getElementById("karobar-hidden-print-iframe");
      if (existing) {
        existing.remove();
      }

      const iframe = document.createElement("iframe");
      iframe.id = "karobar-hidden-print-iframe";
      iframe.style.position = "fixed";
      iframe.style.right = "0";
      iframe.style.bottom = "0";
      iframe.style.width = "0";
      iframe.style.height = "0";
      iframe.style.border = "0";
      iframe.style.opacity = "0";
      iframe.style.pointerEvents = "none";

      let printed = false;
      const triggerPrint = () => {
        if (printed) return;
        printed = true;
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            iframe.remove();
          } catch {
            // ignore
          }
        }, 60000);
        resolve(true);
      };

      iframe.onload = () => {
        setTimeout(triggerPrint, 250);
      };

      iframe.src = url;
      document.body.appendChild(iframe);
    } catch {
      resolve(false);
    }
  });
}

export function printHtmlViaIframe(html) {
  if (typeof window !== "undefined" && window.karobarElectron?.silentPrintHtml) {
    return window.karobarElectron.silentPrintHtml(html);
  }
  return new Promise((resolve) => {
    try {
      const existing = document.getElementById("karobar-hidden-print-iframe");
      if (existing) {
        existing.remove();
      }

      const iframe = document.createElement("iframe");
      iframe.id = "karobar-hidden-print-iframe";
      iframe.style.position = "fixed";
      iframe.style.right = "0";
      iframe.style.bottom = "0";
      iframe.style.width = "0";
      iframe.style.height = "0";
      iframe.style.border = "0";
      iframe.style.opacity = "0";
      iframe.style.pointerEvents = "none";

      document.body.appendChild(iframe);

      const doc = iframe.contentWindow?.document || iframe.contentDocument;
      if (!doc) {
        resolve(false);
        return;
      }

      doc.open();
      doc.write(html);
      doc.close();

      let printed = false;
      const triggerPrint = () => {
        if (printed) return;
        printed = true;
        try {
          iframe.contentWindow?.focus();
          iframe.contentWindow?.print();
        } catch {
          // ignore
        }
        setTimeout(() => {
          try {
            iframe.remove();
          } catch {
            // ignore
          }
        }, 60000);
        resolve(true);
      };

      iframe.onload = () => {
        setTimeout(triggerPrint, 250);
      };
      setTimeout(triggerPrint, 500);
    } catch {
      resolve(false);
    }
  });
}

export async function printSlipUrl(urlOrPayload, options = {}) {
  const isObj = urlOrPayload && typeof urlOrPayload === "object";
  const url = isObj ? String(urlOrPayload.url || "").trim() : String(urlOrPayload || "").trim();
  const inlineHtml = isObj
    ? String(urlOrPayload.html || "").trim()
    : String(options.html || "").trim();
  if (inlineHtml) return printHtmlViaIframe(inlineHtml);
  if (url) return printUrlViaIframe(url);
  return false;
}

