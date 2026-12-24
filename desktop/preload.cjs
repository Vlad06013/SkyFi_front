'use strict';

/** Мост рендерера десктопа: window.skyfiDesktop (см. src/lib/desktop.ts). */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('skyfiDesktop', {
  getInfo: () => ipcRenderer.invoke('skyfi:info'),
  getDeviceInfo: () => ipcRenderer.invoke('skyfi:device-info'),
  download: (options) => ipcRenderer.invoke('skyfi:download', options),
  applyUpdate: () => ipcRenderer.invoke('skyfi:apply-update'),
  notifyAppReady: () => ipcRenderer.invoke('skyfi:notify-app-ready'),
  openExternal: (url) => ipcRenderer.invoke('skyfi:open-external', url),
  onProgress: (callback) => {
    const listener = (_event, percent) => callback(percent);
    ipcRenderer.on('skyfi:progress', listener);
    return () => {
      ipcRenderer.removeListener('skyfi:progress', listener);
    };
  },
});
