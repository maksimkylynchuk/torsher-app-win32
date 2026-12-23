const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lampApi', {
  getStatus: () => ipcRenderer.invoke('lamp:getStatus'),
  setState: (partial) => ipcRenderer.invoke('lamp:setState', partial),
  uploadFirmware: () => ipcRenderer.invoke('lamp:uploadFirmware'),
  updateFirmwareFromGithub: () => ipcRenderer.invoke('lamp:updateFirmwareFromGithub'),
  getAppVersion: () => ipcRenderer.invoke('app:getVersion'),
  checkForAppUpdate: () => ipcRenderer.invoke('app:checkForUpdate'),
  installAppUpdate: () => ipcRenderer.invoke('app:installUpdate'),
  onAppUpdateStage: (cb) => ipcRenderer.on('app:updateStage', (e, stage) => cb(stage)),
  getPcOn: () => ipcRenderer.invoke('lamp:getPcOn'),
  setPcOn: (v) => ipcRenderer.invoke('lamp:setPcOn', v),
  getPcOff: () => ipcRenderer.invoke('lamp:getPcOff'),
  setPcOff: (v) => ipcRenderer.invoke('lamp:setPcOff', v),
  onStatus: (cb) => ipcRenderer.on('lamp:status', (e, status) => cb(status)),
  onOtaStage: (cb) => ipcRenderer.on('lamp:otaStage', (e, stage) => cb(stage)),

  getAutostart: () => ipcRenderer.invoke('app:getAutostart'),
  setAutostart: (v) => ipcRenderer.invoke('app:setAutostart', v),
  quit: () => ipcRenderer.invoke('app:quit'),
  resizeWindow: (height) => ipcRenderer.invoke('app:resizeWindow', height),

  getHomeKitQr: () => ipcRenderer.invoke('lamp:getHomeKitQr'),

  wifiHasAdapter: () => ipcRenderer.invoke('wifi:hasAdapter'),
  wifiStartSearch: () => ipcRenderer.invoke('wifi:startSearch'),
  wifiResetSearch: () => ipcRenderer.invoke('wifi:resetSearch'),
  wifiListNetworks: () => ipcRenderer.invoke('wifi:listNetworks'),
  wifiConnectHome: (ssid, password) => ipcRenderer.invoke('wifi:connectHome', ssid, password),
  wifiContinueWithoutNetwork: () => ipcRenderer.invoke('wifi:continueWithoutNetwork'),
  wifiOpenLocationSettings: () => ipcRenderer.invoke('wifi:openLocationSettings')
});
