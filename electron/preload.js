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
