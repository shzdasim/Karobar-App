'use strict';

const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('karobarElectron', {
  isElectron: true,
  platform: process.platform,
  silentPrint: () => ipcRenderer.invoke('tab:silentPrint'),
  silentPrintUrl: (url) => ipcRenderer.invoke('tab:silentPrintUrl', url),
  silentPrintHtml: (html) => ipcRenderer.invoke('tab:silentPrintHtml', html),
});

// Pending-operation recovery bridge (Phase 1C): shell persists the
// idempotency key+payload before send; no credential crosses here.
contextBridge.exposeInMainWorld('karobarTerminalPending', {
  begin: (op) => ipcRenderer.invoke('terminal:pendingBegin', op),
  complete: (id) => ipcRenderer.invoke('terminal:pendingComplete', id),
  uncertain: (id) => ipcRenderer.invoke('terminal:pendingUncertain', id),
  unresolved: () => ipcRenderer.invoke('terminal:pendingUnresolved'),
});

function patchWindowPrint() {
  webFrame
    .executeJavaScript(
      `(function () {
        if (window.karobarElectron && !window.__karobarPrintPatched) {
          window.__karobarPrintPatched = true;
          window.print = function () {
            // Print the document template when the page publishes one
            // (window.__karobarPrintUrl, set by printable pages); otherwise
            // print the active tab as before. Without this check every
            // window.print() came out as a generic print of the app page.
            var u = window.__karobarPrintUrl;
            if (typeof u === 'string' && u) {
              return window.karobarElectron.silentPrintUrl(u);
            }
            return window.karobarElectron.silentPrint();
          };
        }
      })();`
    )
    .catch(() => {});
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', patchWindowPrint, { once: true });
} else {
  patchWindowPrint();
}
