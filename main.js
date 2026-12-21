const { app, BrowserWindow, Tray, Menu, ipcMain, screen, nativeImage } = require('electron');
const path = require('path');
const lamp = require('./lamp');

let win = null;
let tray = null;
let pollTimer = null;

const WIN_WIDTH = 416; // 380 дизайна + отступы окна

function iconPath() {
  return path.join(__dirname, 'build', 'icon.png');
}

function createWindow() {
  win = new BrowserWindow({
    width: WIN_WIDTH,
    height: 620,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    backgroundColor: '#0B0B0C',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('blur', () => { if (!win.webContents.isDevToolsOpened()) win.hide(); });
}

function positionWindowNearTray(bounds) {
  const display = screen.getDisplayNearestPoint({ x: bounds.x, y: bounds.y });
  const { workArea } = display;
  const winBounds = win.getBounds();

  const x = Math.round(Math.min(
    Math.max(bounds.x + bounds.width / 2 - WIN_WIDTH / 2, workArea.x),
    workArea.x + workArea.width - WIN_WIDTH
  ));

  // Иконка трея ниже середины рабочей области -> таскбар снизу -> окно СТАВИМ ВЫШЕ иконки.
  // Иконка выше середины -> таскбар сверху -> окно ставим ниже иконки.
  const taskbarAtBottom = bounds.y > workArea.y + workArea.height / 2;
  let y = taskbarAtBottom
    ? bounds.y - winBounds.height - 8
    : bounds.y + bounds.height + 8;

  y = Math.round(Math.min(Math.max(y, workArea.y), workArea.y + workArea.height - winBounds.height));

  win.setPosition(x, y, false);
}

function toggleWindow() {
  if (win.isVisible()) { win.hide(); return; }
  const bounds = tray.getBounds();
  positionWindowNearTray(bounds);
  win.show();
  win.focus();
}

function createTray() {
  const image = nativeImage.createFromPath(iconPath());
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.setToolTip('Floor Lamp');
  tray.on('click', toggleWindow);

  const menu = Menu.buildFromTemplate([
    { label: 'Открыть', click: toggleWindow },
    { type: 'separator' },
    { label: 'Выключить лампу', click: () => lamp.setState({ on: false }) },
    { type: 'separator' },
    { label: 'Выход', click: () => app.quit() }
  ]);
  tray.on('right-click', () => tray.popUpContextMenu(menu));
}

function startPolling() {
  const tick = async () => {
    const status = await lamp.getStatus();
    if (win && !win.isDestroyed()) win.webContents.send('lamp:status', status);
  };
  tick();
  pollTimer = setInterval(tick, 4000);
}

app.whenReady().then(() => {
  createWindow();
  createTray();
  startPolling();

  // Автозапуск вместе с Windows — через собственный реестровый ключ
  // пользователя (HKCU), прав администратора не требует.
  app.setLoginItemSettings({ openAtLogin: app.getLoginItemSettings().openAtLogin });
});

app.on('window-all-closed', (e) => e.preventDefault()); // живём в трее

ipcMain.handle('lamp:getStatus', () => lamp.getStatus());
ipcMain.handle('lamp:setState', (e, partial) => lamp.setState(partial));
ipcMain.handle('lamp:checkUpdate', () => lamp.checkUpdate());
ipcMain.handle('lamp:runUpdate', () => lamp.runUpdate());
ipcMain.handle('lamp:getHost', () => lamp.lampHost());
ipcMain.handle('lamp:setHost', (e, host) => lamp.setLampHost(host));

ipcMain.handle('app:getAutostart', () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle('app:setAutostart', (e, value) => {
  app.setLoginItemSettings({ openAtLogin: value });
  return app.getLoginItemSettings().openAtLogin;
});
ipcMain.handle('app:hideWindow', () => win && win.hide());
ipcMain.handle('app:quit', () => app.quit());
