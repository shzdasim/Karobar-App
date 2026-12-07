'use strict';

const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('karobarElectron', {
  isElectron: true,
  platform: process.platform,
  silentPrint: () => ipcRenderer.invoke('tab:silentPrint'),
  silentPrintUrl: (url) => ipcRenderer.invoke('tab:silentPrintUrl', url),
  silentPrintHtml: (html) => ipcRenderer.invoke('tab:silentPrintHtml', html),
});

function patchWindowPrint() {
  webFrame
    .executeJavaScript(
      `(function () {
        if (window.karobarElectron && !window.__karobarPrintPatched) {
          window.__karobarPrintPatched = true;
          window.print = function () {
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
