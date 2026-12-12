'use strict';
const { contextBridge, ipcRenderer } = require('electron');
// Minimal bridge: no credential ever crosses into the renderer.
contextBridge.exposeInMainWorld('karobarTerminal', {
  getState: () => ipcRenderer.invoke('terminal:getState'),
  chooseStandalone: () => ipcRenderer.invoke('terminal:chooseStandalone'),
  discover: () => ipcRenderer.invoke('terminal:discover'),
  join: (serverUuid, code, counterName) => ipcRenderer.invoke('terminal:join', serverUuid, code, counterName),
  confirmFingerprint: () => ipcRenderer.invoke('terminal:confirmFingerprint'),
  resetPairing: () => ipcRenderer.invoke('terminal:resetPairing'),
  onState: (cb) => {
    const h = (_e, s) => cb(s);
    ipcRenderer.on('terminal:state', h);
    return () => ipcRenderer.removeListener('terminal:state', h);
  },
});
