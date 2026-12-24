const { contextBridge, ipcRenderer } = require('electron');

// Отдельный preload для окна-меню трея (см. main.js createTrayMenuWindow) —
// у него своя, гораздо более узкая поверхность: только прочитать состояние
// лампы и сообщить, какой пункт нажали.
contextBridge.exposeInMainWorld('trayMenuApi', {
  getState: () => ipcRenderer.invoke('traymenu:getState'),
  action: (name) => ipcRenderer.invoke('traymenu:action', name),
  // Окно меню не перезагружается между показами (просто show/hide) — свой
  // getState() оно само вызывало только один раз, при самой первой загрузке
  // страницы, поэтому надпись "Включить/Выключить лампу" потом так и
  // оставалась как в первый раз, даже если состояние лампы успело
  // поменяться. Теперь главный процесс шлёт этот сигнал каждый раз перед
  // показом меню (см. showTrayMenu в main.js), и страница перечитывает
  // актуальное состояние заново.
  onRefresh: (cb) => ipcRenderer.on('traymenu:refresh', cb)
});
