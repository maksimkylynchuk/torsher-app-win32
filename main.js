const { app, BrowserWindow, Tray, ipcMain, screen, nativeImage, dialog, shell } = require('electron');
const path = require('path');
const lamp = require('./lamp');
const wifi = require('./wifi');
const setupWizard = require('./setupWizard');
const { autoUpdater } = require('electron-updater');

let win = null;
let tray = null;
let pollTimer = null;
let lastStatus = null; // для пункта меню "Включить/Выключить лампу" в трее
let statusSeq = 0; // счётчик запросов статуса — чтобы устаревший (запоздавший) ответ не перезаписывал более новый

const WIN_WIDTH = 380; // ровно ширина карточки из дизайна, без лишних полей

// Собственный журнал программы (отдельно от журнала лампы) — хранится в
// папке профиля пользователя, переживает перезапуск программы и перезагрузку
// ПК. Пишем СИНХРОННО (fs.appendFileSync): при выключении ПК (session-end)
// Windows даёт процессу очень мало времени и может убить его в любой
// момент — асинхронная запись рискует просто не успеть долететь до диска.
// У ПК есть собственные часы (в отличие от лампы), так что время тут —
// обычное локальное время компьютера.
const fs = require('fs');
function appLog(msg) {
  try {
    const line = `[${new Date().toLocaleString('ru-RU')}] ${msg}\n`;
    fs.appendFileSync(path.join(app.getPath('userData'), 'app-log.txt'), line);
  } catch (e) { /* журнал — не главное, не должен мешать основной работе */ }
}
function readAppLog(maxBytes = 20000) {
  try {
    const p = path.join(app.getPath('userData'), 'app-log.txt');
    const data = fs.readFileSync(p, 'utf8');
    return data.length > maxBytes ? data.slice(-maxBytes) : data;
  } catch (e) { return ''; }
}

// Нужно для корректной работы уведомлений/автозапуска/группировки в Windows.
if (process.platform === 'win32') app.setAppUserModelId('com.maksim.torsher');

// Защита от запуска второй копии программы одновременно. Если при включении
// ПК автозапуск почему-то сработал дважды (например, задвоилась запись
// автозагрузки между версиями) — без этой защиты Windows реально поднимет
// два отдельных процесса, и у каждого будет своя иконка в трее. Вторая
// копия теперь сразу же завершает себя при старте.
if (!app.requestSingleInstanceLock()) {
  // Уже есть работающая копия — эта лишняя сразу выходит, не создавая
  // ни окна, ни второй иконки в трее.
  app.quit();
  return;
}
app.on('second-instance', () => {
  // Кто-то (или автозагрузка) попытался запустить второй экземпляр —
  // просто открываем окно уже работающей копии вместо запуска новой.
  if (win) { win.show(); win.focus(); }
});

function iconPath() {
  return path.join(__dirname, 'build', 'icon.png');
}

function createWindow() {
  win = new BrowserWindow({
    width: WIN_WIDTH,
    height: 400, // стартовая высота, дальше окно подстраивается под контент само
    show: false,
    frame: false,
    // Возвращено обратно по просьбе Максима: окно без обводки и со
    // скруглёнными углами 28px, как в дизайне. Раньше это убирали —
    // опасались, что transparent:true как-то задевает "выключать лампу при
    // выключении ПК" (гипотеза, не подтверждённая), но фича после этого
    // сработала и на обычном выключении, и повторно проверялась — так что
    // риска себя не оправдал, а угловатое окно с видимой рамкой — реальная
    // претензия к виду программы прямо сейчас.
    transparent: true,
    resizable: false,
    movable: false, // всплывающее окно у трея не должно двигаться мышкой
    skipTaskbar: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('blur', () => { if (!win.webContents.isDevToolsOpened()) win.hide(); });

  // "Выключать лампу при выключении ПК". ВАЖНО: powerMonitor.on('shutdown')
  // (как было раньше) в Electron в принципе не поддерживается на Windows —
  // только на Linux/macOS, поэтому раньше это вообще никогда не срабатывало,
  // дело было не в таймауте. Настоящее windows-событие — session-end
  // (WM_ENDSESSION) на самом окне. У него нет preventDefault()/отсрочки —
  // ОС уже решила завершать сессию, — так что шлём команду лампе СИНХРОННО
  // (setStateSync, см. lamp.js), чтобы максимально успеть до завершения
  // процесса. query-session-end регистрируем тоже на случай, если версия
  // Electron его поддерживает — тогда есть и преимущество preventDefault().
  const onSessionEnd = () => {
    // Пишем в журнал ДО проверки флага "выключать лампу при выключении ПК" —
    // если флаг выключен, это тоже важно видеть в журнале (объясняет,
    // почему лампа не погасла — так и должно было быть).
    appLog('Выключение/перезагрузка Windows: получено событие session-end' +
           (lamp.getPcOff() ? '' : ' (настройка "выключать лампу" выключена — ничего не отправляю)'));
    if (!lamp.getPcOff()) return;
    // Сначала самый быстрый вариант (один UDP-пакет, без процесса и без
    // TCP) — это основной путь. HTTP следом — просто подстраховка, вдруг
    // порт 4210 закрыт файрволом; если быстрый вариант уже сработал, лишняя
    // команда "выключить" лампе не повредит.
    lamp.sendOffUdpFast();
    appLog('Выключение: UDP-команда отправлена лампе (без подтверждения — так устроен этот способ)');
    const ok = lamp.setStateSync({ on: false });
    appLog('Выключение: резервный HTTP-запрос ' + (ok ? 'подтверждён (лампа ответила)' : 'НЕ подтверждён — лампа не ответила вовремя'));
  };
  win.on('session-end', onSessionEnd);
  win.on('query-session-end', onSessionEnd);
}

// Иконка в трее может быть видимой или спрятанной в стрелочке "^" — её
// координаты оттуда не всегда совпадают с настоящим углом экрана, поэтому
// просто всегда открываем окно у нижнего правого угла рабочей области
// (над панелью задач), с небольшим отступом от края — как у большинства
// трей-программ в Windows. Всегда на ГЛАВНОМ (основном) экране — при
// нескольких мониторах трей/панель задач могут физически отображаться на
// дополнительном экране, но окно всё равно должно открываться на основном,
// а не "прыгать" на тот монитор, где в этот раз оказался трей.
function positionWindowBottomRight() {
  const { workArea } = screen.getPrimaryDisplay();
  const winBounds = win.getBounds();
  const margin = 10;

  // Считаем правую и нижнюю границы рабочей области ЦЕЛЫМИ числами по
  // отдельности (а не вычитаем дробную ширину/высоту одним выражением) —
  // при дробном масштабировании экрана (125%, 150%) округление x и y
  // по отдельности раньше могло отличаться на 1-2 пикселя, и отступ
  // справа визуально получался чуть больше, чем снизу.
  const right = Math.round(workArea.x + workArea.width);
  const bottom = Math.round(workArea.y + workArea.height);
  const x = right - winBounds.width - margin;
  const y = bottom - winBounds.height - margin;

  win.setPosition(x, y, false);
}

function toggleWindow() {
  if (win.isVisible()) { win.hide(); return; }
  positionWindowBottomRight();
  win.show();
  win.focus();
  // Окно могли открыть спустя какое-то время после того, как статус поменяли
  // из браузера (torsher.local) — не ждём следующего обычного опроса,
  // сверяем реальное состояние лампы сразу же, пока окно показывается.
  refreshStatus();
  // Статус обновления программы мог прийти, пока окно было скрыто (фоновая
  // проверка раз в 4 часа) — досылаем его сейчас, чтобы не теряться и не
  // показывать системное окно, но и не остаться незамеченным насовсем.
  if (lastAppUpdateStage) win.webContents.send('app:updateStage', lastAppUpdateStage);
}

// Контент меняет высоту (главный экран / экран настроек, развёрнутые блоки),
// поэтому высота окна подстраивается под реальный контент, а не зашита жёстко —
// иначе снизу остаётся пустое пространство или наоборот обрезается содержимое.
function resizeToContent(height) {
  if (!win) return;
  const { workArea } = screen.getPrimaryDisplay();
  const margin = 10;
  // Никогда не вылезаем за рабочую область экрана — иначе окно не влезает
  // и часть контента оказывается за пределами видимой области.
  const maxH = Math.max(200, workArea.height - margin * 2);
  const h = Math.max(200, Math.min(maxH, Math.round(height)));
  // Известная особенность Electron/Windows: у окна с resizable:false
  // setSize() может свободно УВЕЛИЧИВАТЬ размер, но не давать окну
  // уменьшиться обратно ниже однажды достигнутой высоты. Обходим это,
  // на миг включая resizable именно на время самого вызова.
  win.setResizable(true);
  win.setSize(WIN_WIDTH, h, false);
  win.setResizable(false);
  positionWindowBottomRight();
}

// Своё окошко-меню вместо нативного Menu.buildFromTemplate — у нативного
// контекстного меню в Windows нет способа перекрасить его в свои цвета
// и убрать разделители между пунктами, а именно это и нужно (чтобы выглядело
// как в Telegram: один тёмный блок, пункты вплотную, подсвечивается только
// пункт под курсором, без линий-разделителей).
// Пункт "Проверить обновление программы" убран (индикатор прогресса для него
// был только в самой программе, а тут — ничего не видно, что он делает) —
// теперь самый длинный пункт это "Выключить лампу" (~130px), и пунктов 3,
// а не 4: ширина и высота окошка меню уменьшены вслед за этим.
const TRAY_MENU_W = 200;
const TRAY_MENU_H = 116;
let trayMenuWin = null;

function createTrayMenuWindow() {
  trayMenuWin = new BrowserWindow({
    width: TRAY_MENU_W,
    height: TRAY_MENU_H,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'traymenu-preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  trayMenuWin.loadFile(path.join(__dirname, 'renderer', 'traymenu.html'));
  trayMenuWin.on('blur', () => { if (trayMenuWin && !trayMenuWin.isDestroyed()) trayMenuWin.hide(); });
}

function positionTrayMenu(bounds) {
  const point = bounds ? { x: bounds.x + bounds.width / 2, y: bounds.y } : screen.getCursorScreenPoint();
  const { workArea } = screen.getDisplayNearestPoint(point);
  const margin = 8;
  const x = Math.round(Math.min(
    Math.max(point.x - TRAY_MENU_W / 2, workArea.x + margin),
    workArea.x + workArea.width - TRAY_MENU_W - margin
  ));
  const y = Math.round(workArea.y + workArea.height - TRAY_MENU_H - margin);
  trayMenuWin.setPosition(x, y, false);
}

function showTrayMenu(bounds) {
  const justCreated = !trayMenuWin || trayMenuWin.isDestroyed();
  if (justCreated) createTrayMenuWindow();
  positionTrayMenu(bounds);
  trayMenuWin.show();
  trayMenuWin.focus();
  // Окно не перезагружается между показами — само перечитывает статус
  // лампы только один раз, при первой загрузке страницы (justCreated), а
  // дальше так и держит прежний текст "Включить/Выключить лампу", даже
  // если лампу включили/выключили в это время где-то ещё. Досылаем сигнал
  // на каждый повторный показ, чтобы надпись была актуальной.
  if (!justCreated) trayMenuWin.webContents.send('traymenu:refresh');
}

function createTray() {
  const image = nativeImage.createFromPath(iconPath());
  tray = new Tray(image.isEmpty() ? nativeImage.createEmpty() : image);
  tray.setToolTip('Floor Lamp');
  tray.on('click', toggleWindow);
  tray.on('right-click', () => showTrayMenu(tray.getBounds()));
}

// ----- Обновление самой программы через GitHub Releases -----
// Работает только в собранной (установленной через NSIS) версии — в
// portable или при запуске "electron ." просто ничего не делает.
//
// Раньше каждый шаг (найдено/скачиваю/готово) показывался отдельным
// системным диалоговым окном Windows поверх всего экрана — лишние окна,
// лишние подтверждения, и это ещё и всплывало само по себе при фоновой
// проверке раз в 4 часа, даже если программу никто не трогал. Теперь вместо
// диалогов статус и процент скачивания шлются прямо в уже открытое окно
// программы — точно так же, как прогресс заливки прошивки на лампу — и
// показываются только внутри раздела "Обновление ПО", без всплывающих окон.
autoUpdater.autoDownload = true;
autoUpdater.autoInstallOnAppQuit = true;

// Ручная проверка (из трея или из программы) должна показать результат, даже
// если обновлений нет — иначе кажется, что кнопка вообще ничего не делает.
// Фоновая же проверка (раз в 4 часа) молчит, пока реально нечего скачивать —
// и не прерывает работу лишними всплытиями, пока пользователь не заглянет
// в программу сам.
let manualCheck = false;
let appUpdateReady = false; // скачано и ждёт установки (кнопкой пользователя)
let lastAppUpdateStage = null; // чтобы повторно показать статус при следующем открытии окна

function sendAppUpdateStage(stage, extra = {}) {
  lastAppUpdateStage = { stage, ...extra };
  if (win) win.webContents.send('app:updateStage', lastAppUpdateStage);
}

function checkForAppUpdate(manual = false) {
  if (!app.isPackaged) {
    if (manual) sendAppUpdateStage('not-packaged');
    return;
  }
  manualCheck = manual;
  if (manual) sendAppUpdateStage('checking');
  autoUpdater.checkForUpdates().catch((e) => {
    console.log('[обновление программы]', e.message);
    if (manualCheck) sendAppUpdateStage('error', { error: e.message });
    manualCheck = false;
  });
}

autoUpdater.on('error', (e) => {
  console.log('[обновление программы]', e && e.message);
  if (manualCheck) sendAppUpdateStage('error', { error: e && e.message });
  manualCheck = false;
});

autoUpdater.on('update-not-available', () => {
  if (manualCheck) sendAppUpdateStage('not-available');
  manualCheck = false;
});

autoUpdater.on('update-available', (info) => {
  // Нашли версию и уже начали качать (autoDownload=true) — показываем сразу
  // полосу прогресса, не дожидаясь первого события download-progress.
  sendAppUpdateStage('downloading', { percent: 0, version: info.version });
});

autoUpdater.on('download-progress', (p) => {
  sendAppUpdateStage('downloading', { percent: Math.round(p.percent) });
});

autoUpdater.on('update-downloaded', (info) => {
  manualCheck = false;
  appUpdateReady = true;
  sendAppUpdateStage('ready', { version: info.version });
});

// Установка — только по явному нажатию в самой программе, никогда сама по себе.
ipcMain.handle('app:installUpdate', () => {
  if (appUpdateReady) autoUpdater.quitAndInstall();
});

// Единая точка опроса реального статуса лампы. Запросы к лампе не всегда
// возвращаются в том порядке, в котором были отправлены (не самый быстрый Wi-Fi,
// запрос мог "зависнуть" в очереди на самой лампе и т д) — из-за этого бывало,
// что более ранний (и уже неактуальный) ответ приходил ПОСЛЕ более нового и
// перезаписывал верное состояние неверным (лампа уже выключена, а в программе и
// трее опять "включена"). Поэтому каждый запрос помечается номером, и
// применяется только самый свежий ИЗ ОТПРАВЛЕННЫХ на момент его ответа — если
// пока мы ждали ответ, успел уйти ещё один запрос, этот ответ просто отбрасывается.
// Пока лампа реально офлайн, getStatus() перебирает НЕСКОЛЬКО адресов
// последовательно (резолвленный хост, сохранённый, последний известный IP,
// скан подсети), и на каждый уходит до ~1.5с таймаута — то есть один такой
// вызов может идти 3-6+ секунд. Раньше опрос шёл раз в 4 секунды, и этого
// почти всегда хватало. Когда его ускорили до раза в секунду, это привело к
// затору: новый запрос стартовал каждую секунду быстрее, чем предыдущие
// успевали ответить, и по счётчику mySeq/statusSeq КАЖДЫЙ ответ оказывался
// уже "устаревшим" к моменту прихода — экран программы навсегда замирал на
// последнем успешном статусе (лампа давно офлайн, а программа как будто не
// замечает). Простое и надёжное решение — не запускать новый опрос, пока
// предыдущий ещё не завершился.
let statusInFlight = false;

async function refreshStatus() {
  if (statusInFlight) return;
  statusInFlight = true;
  const mySeq = ++statusSeq;
  try {
    const status = await lamp.getStatus();
    if (mySeq !== statusSeq) return; // пока ждали ответ, ушёл более новый запрос — этот уже не актуален
    lastStatus = status ? { ...status, online: true } : { online: false };
    if (win && !win.isDestroyed()) win.webContents.send('lamp:status', status);
  } finally {
    statusInFlight = false;
  }
}

function startPolling() {
  refreshStatus();
  // Раз в секунду, а не раз в 4 — чтобы изменения, сделанные из браузера
  // (torsher.local) пока программа открыта, подхватывались в программе
  // почти сразу, а не с заметной задержкой. Если лампа офлайн и один опрос
  // реально длится дольше секунды — следующий тик просто пропускается
  // (statusInFlight), а не копится очередью поверх предыдущего.
  pollTimer = setInterval(refreshStatus, 1000);
}

app.whenReady().then(() => {
  appLog('Программа запущена (ПК включён/пользователь вошёл в систему)');
  createWindow();
  createTray();
  startPolling();

  // Автозапуск вместе с Windows — через собственный реестровый ключ
  // пользователя (HKCU), прав администратора не требует.
  app.setLoginItemSettings({ openAtLogin: app.getLoginItemSettings().openAtLogin });

  checkForAppUpdate();
  setInterval(checkForAppUpdate, 4 * 60 * 60 * 1000); // и дальше раз в 4 часа

  // "Включать лампу вместе с ПК" — программа стартует при входе в Windows
  // (автозапуск), и если флаг включён, сразу шлёт команду "включить".
  if (lamp.getPcOn()) { appLog('Запуск: настройка "включать лампу вместе с ПК" — отправляю "включить"'); lamp.setState({ on: true }); }
});

// Обработка "выключать лампу при выключении ПК" теперь в createWindow()
// (через win.on('session-end', ...) — настоящее windows-событие; см.
// комментарий там, почему powerMonitor.on('shutdown') для этого не годился).

app.on('window-all-closed', (e) => e.preventDefault()); // живём в трее

ipcMain.handle('lamp:getStatus', () => lamp.getStatus());
ipcMain.handle('lamp:setState', async (e, partial) => {
  const ok = await lamp.setState(partial);
  refreshStatus(); // не ждём следующего опроса раз в 4с — сверяем реальный статус сразу
  return ok;
});
ipcMain.handle('lamp:updateFirmwareFromGithub', async () => {
  const sendStage = (s) => { if (win && !win.isDestroyed()) win.webContents.send('lamp:otaStage', s); };
  sendStage('downloading');
  return lamp.downloadAndUploadLatestFirmware(sendStage);
});
ipcMain.handle('lamp:uploadFirmware', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Выбери файл прошивки (.bin)',
    filters: [{ name: 'Прошивка ESP32', extensions: ['bin'] }],
    properties: ['openFile']
  });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  if (win && !win.isDestroyed()) win.webContents.send('lamp:otaStage', 'uploading');
  return lamp.uploadFirmwareFile(result.filePaths[0]);
});
ipcMain.handle('lamp:getPcOn', () => lamp.getPcOn());
ipcMain.handle('lamp:setPcOn', (e, v) => lamp.setPcOn(v));
ipcMain.handle('lamp:getPcOff', () => lamp.getPcOff());
ipcMain.handle('lamp:setPcOff', (e, v) => lamp.setPcOff(v));

ipcMain.handle('lamp:getHomeKitQr', () => setupWizard.getHomeKitQr());

ipcMain.handle('wifi:hasAdapter', () => wifi.hasAdapter());
ipcMain.handle('wifi:startSearch', () => setupWizard.startSearch());
ipcMain.handle('wifi:resetSearch', () => setupWizard.resetSearch());
ipcMain.handle('wifi:listNetworks', () => setupWizard.listNetworks());
ipcMain.handle('wifi:connectHome', (e, ssid, password) => setupWizard.connectHome(ssid, password));
ipcMain.handle('wifi:continueWithoutNetwork', () => setupWizard.continueWithoutNetwork());
// Без включённых служб геолокации Windows не даёт ни одной программе без
// админ-прав узнать, к какой Wi-Fi сети подключён компьютер (см. комментарий
// в setupWizard.js/startSearch) — открываем пользователю нужную страницу
// параметров Windows одной кнопкой, вместо того чтобы объяснять словами, куда
// идти самому.
ipcMain.handle('wifi:openLocationSettings', () => shell.openExternal('ms-settings:privacy-location'));

ipcMain.handle('app:getVersion', () => app.getVersion());
ipcMain.handle('app:checkForUpdate', () => checkForAppUpdate(true));

ipcMain.handle('app:getAutostart', () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle('app:setAutostart', (e, value) => {
  app.setLoginItemSettings({ openAtLogin: value });
  return app.getLoginItemSettings().openAtLogin;
});
ipcMain.handle('app:quit', () => app.quit());
ipcMain.handle('app:resizeWindow', (e, height) => resizeToContent(height));

ipcMain.handle('traymenu:getState', () => ({
  online: !!(lastStatus && lastStatus.online !== false),
  isOn: !!(lastStatus && lastStatus.on)
}));
ipcMain.handle('traymenu:action', (e, name) => {
  if (trayMenuWin && !trayMenuWin.isDestroyed()) trayMenuWin.hide();
  if (name === 'open') {
    toggleWindow();
  } else if (name === 'toggle') {
    const next = !(lastStatus && lastStatus.on);
    // Обновляем для меню сразу (оптимистично), но затем ещё и сверяем с
    // реальным статусом лампы, не дожидаясь обычного опроса раз в 4с — иначе
    // при быстром клацании оптимистичное значение могло остаться неверным.
    lastStatus = { ...(lastStatus || {}), online: true, on: next };
    lamp.setState({ on: next }).catch(() => {}).finally(() => refreshStatus());
  } else if (name === 'quit') {
    app.quit();
  }
});
