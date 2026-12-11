'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('c4', {
  state: () => ipcRenderer.invoke('ui:state'),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  setPassword: (pw) => ipcRenderer.invoke('ui:set-password', pw),
  regenPassword: () => ipcRenderer.invoke('ui:regen-password'),
  setServer: (server, agentKey) => ipcRenderer.invoke('ui:set-server', { server, agentKey }),
  setAutostart: (on) => ipcRenderer.invoke('ui:set-autostart', on),
  setAllowGuest: (on) => ipcRenderer.invoke('ui:set-allow-guest', on),
  endSession: (sid) => ipcRenderer.invoke('ui:end-session', sid),
  copy: (t) => ipcRenderer.invoke('ui:copy', t),
  openPerm: (k) => ipcRenderer.invoke('ui:open-perm', k),
});
