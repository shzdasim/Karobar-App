'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('karobarSetup', {
  getInitInfo: () => ipcRenderer.invoke('setup:getInitInfo'),
  chooseDirectory: () => ipcRenderer.invoke('setup:chooseDirectory'),
  initDatabase: (installDir) => ipcRenderer.invoke('setup:initDatabase', installDir),
  verifyLicense: (licenseKey) => ipcRenderer.invoke('setup:verifyLicense', licenseKey),
  activateLicense: (installDir, licenseKey) => ipcRenderer.invoke('setup:activateLicense', installDir, licenseKey),
  pickLicenseFile: () => ipcRenderer.invoke('setup:pickLicenseFile'),
  createAdmin: (installDir, adminData) => ipcRenderer.invoke('setup:createAdmin', installDir, adminData),
  pickDumpFile: () => ipcRenderer.invoke('setup:pickDumpFile'),
  inspectAndImportDump: (filePath) => ipcRenderer.invoke('setup:inspectAndImportDump', filePath),
  onImportProgress: (cb) => {
    const handler = (_event, data) => cb(data);
    ipcRenderer.on('setup:importProgress', handler);
    return () => ipcRenderer.removeListener('setup:importProgress', handler);
  },
  completeAndLaunch: () => ipcRenderer.invoke('setup:completeAndLaunch'),
  windowControl: (action) => ipcRenderer.invoke('setup:windowControl', action),
});

// City Pharmacy watcher Windows service control. Main owns all
// service/elevation logic; only status/actions/log text cross here.
contextBridge.exposeInMainWorld('karobarWatcher', {
  getStatus: () => ipcRenderer.invoke('watcher:getStatus'),
  install: () => ipcRenderer.invoke('watcher:install'),
  start: () => ipcRenderer.invoke('watcher:start'),
  stop: () => ipcRenderer.invoke('watcher:stop'),
  restart: () => ipcRenderer.invoke('watcher:restart'),
  logs: (options) => ipcRenderer.invoke('watcher:logs', options || {}),
  getLogs: (options) => ipcRenderer.invoke('watcher:logs', options || {}),
});
