'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('karobarShell', {
  newTab: (urlPath) => ipcRenderer.invoke('tabs:new', urlPath),
  switchTab: (tabId) => ipcRenderer.invoke('tabs:switch', tabId),
  closeTab: (tabId) => ipcRenderer.invoke('tabs:close', tabId),
  navAction: (action) => ipcRenderer.invoke('tabs:nav', action),
  getState: () => ipcRenderer.invoke('tabs:getState'),
  onTabsUpdated: (cb) => {
    const handler = (_e, state) => cb(state);
    ipcRenderer.on('tabs:updated', handler);
    return () => ipcRenderer.removeListener('tabs:updated', handler);
  },
  updateAction: (action) => ipcRenderer.invoke('updater:action', action),
  onUpdateStatus: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('updater:status', handler);
    return () => ipcRenderer.removeListener('updater:status', handler);
  },
});
