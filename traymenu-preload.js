const { contextBridge, ipcRenderer } = require('electron');

// Отдельный preload для окна-меню трея (см. main.js createTrayMenuWindow) —
// у него своя, гораздо более узкая поверхность: только прочитать состояние
// лампы и сообщить, какой пункт нажали.
contextBridge.exposeInMainWorld('trayMenuApi', {
  getState: () => ipcRenderer.invoke('traymenu:getState'),
  action: (name) => ipcRenderer.invoke('traymenu:action', name)
});
