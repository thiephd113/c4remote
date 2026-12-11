'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('agent', {
  on: (ch, cb) => {
    if (['start', 'stop', 'signal', 'clip'].includes(ch)) ipcRenderer.on(ch, (_e, d) => cb(d));
  },
  displays: () => ipcRenderer.invoke('cap:displays'),
  signal: (sid, data) => ipcRenderer.send('cap:signal', { sid, data }),
  input: (sid, msg) => ipcRenderer.send('cap:input', { sid, msg }),
  displayChanged: (sid, displayId) => ipcRenderer.send('cap:display-changed', { sid, displayId }),
  ended: (sid, reason) => ipcRenderer.send('cap:ended', { sid, reason }),
  log: (...a) => ipcRenderer.send('cap:log', ...a.map(String)),
});
