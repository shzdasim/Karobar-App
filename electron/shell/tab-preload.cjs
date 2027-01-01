'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Print: dialogPrint ONLY (name kept for compat). Called by popup
// Enter/Print with { url } or { html }; main prints directly (silent)
// directly, NO native dialog, and resolves
// {status:'printed'|'cancelled'|'error', error?}. Only url/html cross
// the bridge — a payload.silent or similar is stripped here.
contextBridge.exposeInMainWorld('karobarElectron', {
  isElectron: true,
  platform: process.platform,
  dialogPrint: (payload) => ipcRenderer.invoke('tab:dialogPrint', {
    url: payload && typeof payload.url === 'string' ? payload.url : '',
    html: payload && typeof payload.html === 'string' ? payload.html : '',
  }),
  // Settings → Help "Check for updates": same manual check as the
  // app menu; main shows the up-to-date dialog / update popup.
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
});

// Counter-terminal identity + printer choice (Phase 1D). This preload
// runs in standalone tabs AND the paired counter window; main answers
// synchronously whether THIS renderer is the counter window. Boolean
// and printer names only — no credential/server detail crosses. The
// listPrinters is read-only and also answers the Settings calibration
// page on the standalone/server PC; get/choose stay counter-only.
const isCounterTerminal = (() => {
  try {
    return ipcRenderer.sendSync('terminal:isCounterTerminal') === true;
  } catch {
    return false;
  }
})();
contextBridge.exposeInMainWorld('karobarTerminalInfo', {
  isCounterTerminal,
  listPrinters: () => ipcRenderer.invoke('terminal:listPrinters'),
  getPrinterChoice: () => ipcRenderer.invoke('terminal:getPrinterChoice'),
  choosePrinter: (choice) => ipcRenderer.invoke('terminal:choosePrinter', choice),
});

// Pending-operation recovery bridge (Phase 1C): shell persists the
// idempotency key+payload before send; no credential crosses here.
contextBridge.exposeInMainWorld('karobarTerminalPending', {
  begin: (op) => ipcRenderer.invoke('terminal:pendingBegin', op),
  complete: (id) => ipcRenderer.invoke('terminal:pendingComplete', id),
  uncertain: (id) => ipcRenderer.invoke('terminal:pendingUncertain', id),
  unresolved: () => ipcRenderer.invoke('terminal:pendingUnresolved'),
});


// City Pharmacy watcher Windows service control (Settings ->
// Customer App panel). Main owns all service/elevation logic and
// refuses counter-terminal senders; only status/actions/log text
// cross here — no paths beyond log location, no secrets.
contextBridge.exposeInMainWorld('karobarWatcher', {
  getStatus: () => ipcRenderer.invoke('watcher:getStatus'),
  install: () => ipcRenderer.invoke('watcher:install'),
  start: () => ipcRenderer.invoke('watcher:start'),
  stop: () => ipcRenderer.invoke('watcher:stop'),
  restart: () => ipcRenderer.invoke('watcher:restart'),
  logs: (options) => ipcRenderer.invoke('watcher:logs', options || {}),
  getLogs: (options) => ipcRenderer.invoke('watcher:logs', options || {}),
});
