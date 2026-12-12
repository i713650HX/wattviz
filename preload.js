'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('PS', {
  onSample: (fn) => ipcRenderer.on('sample', (_e, d) => fn(d)),
  getHistory: () => ipcRenderer.invoke('get-history'),
  getSnapshot: () => ipcRenderer.invoke('get-snapshot'),
  getSchemes: () => ipcRenderer.invoke('get-schemes'),
  start: () => ipcRenderer.invoke('start'),
  stop: () => ipcRenderer.invoke('stop'),
  setScheme: (guid) => ipcRenderer.invoke('set-scheme', guid),
  setGpuLimit: (w) => ipcRenderer.invoke('set-gpu-limit', w),
  isAdmin: () => ipcRenderer.invoke('is-admin'),
  restartAdmin: () => ipcRenderer.invoke('restart-admin'),
  // Stress test
  onStressSample: (fn) => ipcRenderer.on('stress-sample', (_e, d) => fn(d)),
  onStressState: (fn) => ipcRenderer.on('stress-state', (_e, d) => fn(d)),
  stressStart: (opts) => ipcRenderer.invoke('stress-start', opts),
  stressStop: () => ipcRenderer.invoke('stress-stop'),
  stressWorkerReady: () => ipcRenderer.invoke('stress-worker-ready'),
  winMin: () => ipcRenderer.send('win-min'),
  winMax: () => ipcRenderer.send('win-max'),
  winClose: () => ipcRenderer.send('win-close'),
  openUrl: (url) => ipcRenderer.send('open-url', url)
});
