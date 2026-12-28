'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('diskForge', {
  reportExitState: state => { ipcRenderer.invoke('back-law:state', state).catch(() => {}); },
  overview: () => ipcRenderer.invoke('df:overview'),
  filesystems: () => ipcRenderer.invoke('df:filesystems'),
  devices: () => ipcRenderer.invoke('df:devices'),
  smart: () => ipcRenderer.invoke('df:smart'),
  analyze: mode => ipcRenderer.invoke('df:analyze', { mode }),
  dupes: (mode, minSize) => ipcRenderer.invoke('df:dupes', { mode, minSize }),
  cancel: () => ipcRenderer.invoke('df:cancel'),
  cleanupScan: () => ipcRenderer.invoke('df:cleanup-scan'),
  cleanupPlan: items => ipcRenderer.invoke('df:cleanup-plan', { items }),
  cleanupExecute: planId => ipcRenderer.invoke('df:cleanup-execute', { planId }),
  mountAction: (devicePath, action) =>
    ipcRenderer.invoke('df:mount-action', { devicePath, action }),
  benchmark: () => ipcRenderer.invoke('df:benchmark'),
  reveal: target => ipcRenderer.invoke('df:reveal', { target }),
  trashDuplicate: target => ipcRenderer.invoke('df:trash-duplicate', { target }),
  openHome: () => ipcRenderer.invoke('df:open-home'),
  insights: () => ipcRenderer.invoke('df:insights'),
  alertSettings: settings => ipcRenderer.invoke('df:alert-settings', { settings }),
  exportReport: format => ipcRenderer.invoke('df:export-report', { format }),
  printReport: () => ipcRenderer.invoke('df:print-report'),
  finders: (mode, minAgeDays) => ipcRenderer.invoke('df:finders', { mode, minAgeDays }),
  trashFinders: paths => ipcRenderer.invoke('df:trash-finders', { paths }),
  onProgress: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('df:progress', listener);
    return () => ipcRenderer.removeListener('df:progress', listener);
  },
});
