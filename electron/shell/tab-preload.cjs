'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('karobarElectron', {
  isElectron: true,
  platform: process.platform,
  silentPrint: () => ipcRenderer.invoke('tab:silentPrint'),
  silentPrintUrl: (url) => ipcRenderer.invoke('tab:silentPrintUrl', url),
  silentPrintHtml: (html) => ipcRenderer.invoke('tab:silentPrintHtml', html),
});
