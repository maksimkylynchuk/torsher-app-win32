const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lampApi', {
  getStatus: () => ipcRenderer.invoke('lamp:getStatus'),
  setState: (partial) => ipcRenderer.invoke('lamp:setState', partial),
  checkUpdate: () => ipcRenderer.invoke('lamp:checkUpdate'),
  runUpdate: () => ipcRenderer.invoke('lamp:runUpdate'),
  getHost: () => ipcRenderer.invoke('lamp:getHost'),
  setHost: (host) => ipcRenderer.invoke('lamp:setHost', host),
  onStatus: (cb) => ipcRenderer.on('lamp:status', (e, status) => cb(status)),

  getAutostart: () => ipcRenderer.invoke('app:getAutostart'),
  setAutostart: (v) => ipcRenderer.invoke('app:setAutostart', v),
  hideWindow: () => ipcRenderer.invoke('app:hideWindow'),
  quit: () => ipcRenderer.invoke('app:quit'),
  resizeWindow: (height) => ipcRenderer.invoke('app:resizeWindow', height)
});
