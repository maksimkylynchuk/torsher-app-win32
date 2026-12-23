// Мастер первого подключения лампы (когда она не в сети и раздаёт свою
// собственную точку доступа "Torsher-Setup") — см. дизайн в Claude ("Торшер —
// приложение в трее Windows", шаги 1-3). Склеивает wifi.js (Wi-Fi на стороне
// компьютера) и lamp.js (сам торшер) в один сценарий, которым управляют экраны
// в renderer/app.js через IPC в main.js.

const wifi = require('./wifi');
const lamp = require('./lamp');
const homekit = require('./homekit');

const SETUP_AP_URL = 'http://192.168.4.1';
let originalSsid = null; // сеть, на которой был компьютер ДО начала настройки — чтобы вернуться на неё

// Шаг 1: запомнить текущую сеть компьютера и подключиться к точке доступа
// лампы. Если Wi-Fi-адаптера нет вовсе — сразу говорим об этом (экран с
// инструкцией для телефона вместо автопоиска).
let forgetRequested = false;

async function startSearch() {
  // Вся функция в try/catch: это дёргается каждые 3 секунды из app.js, пока
  // экран "Ищем лампу рядом" открыт, и ЛЮБАЯ необработанная ошибка здесь
  // (а не просто "не нашли") раньше тихо убивала весь цикл повторных попыток
  // в renderer — экран замирал навсегда на "Ищем лампу рядом", хотя на вид
  // всё ещё "искал". Теперь любая внутренняя ошибка — это просто ещё одна
  // неудачная попытка, а не остановка поиска.
  try {
    // Настоящая и единственная подтверждённая причина "вечного поиска" в этом
    // сеансе отладки: на компьютере выключены службы геолокации Windows, из-за
    // чего Windows отказывает ЛЮБОЙ программе без админ-прав в доступе к имени
    // и состоянию Wi-Fi сети (ошибка WlanQueryInterface/5). Из-за этого ни одна
    // наша проверка "уже подключились?" не могла сработать, даже когда
    // компьютер был реально подключён к Torsher-Setup. Проверяем это явно и
    // сразу говорим пользователю, что включить, а не тонем в бесполезных
    // повторах "не нашли сеть".
    const locationBlocked = await wifi.locationPermissionBlocked();
    if (locationBlocked) return { ok: false, reason: 'location-blocked' };

    const hasAdapter = await wifi.hasAdapter();
    if (!hasAdapter) return { ok: false, reason: 'no-adapter' };

    // Если лампа ещё привязана к какой-то сети — один раз, в самом начале
    // мастера, просим её забыть её и поднять точку доступа (то же самое, что
    // долгое удержание кнопки на самой лампе). Дальше это только пробуем
    // подключиться к уже поднятой точке доступа — без повторных запросов на
    // забывание сети при каждой попытке поиска.
    if (!forgetRequested) {
      forgetRequested = true;
      await lamp.forgetWifi();
      await new Promise((r) => setTimeout(r, 2000)); // дать лампе время перезапуститься в режим AP
    }

    originalSsid = await wifi.getCurrentSsid();
    const r = await wifi.connectToSetupAp();
    if (!r.ok) return { ok: false, reason: 'ap-not-found', error: r.error };
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'error', error: String(e && e.message || e) };
  }
}

// Сбрасывается при каждом новом заходе в мастер с начала (кнопка "Сменить
// сеть"), чтобы забывание сети запрашивалось заново.
function resetSearch() {
  forgetRequested = false;
}

// Шаг 2: список сетей рядом — сканирует сам компьютер (он в этот момент уже
// подключён к Torsher-Setup, но Windows разрешает сканировать эфир и так).
async function listNetworks() {
  const nets = await wifi.scanNetworks();
  return nets.filter((n) => n.ssid && n.ssid !== wifi.SETUP_AP_SSID);
}

// Шаг 2 -> "Подключить": отдаём лампе выбранную сеть и пароль (та же самая
// форма, что видит телефон на 192.168.4.1/save — см. apSave() в torsher.ino),
// затем возвращаем компьютер на его прежнюю сеть и ждём, пока лампа сама
// появится в ней.
async function connectHome(ssid, password) {
  try {
    const body = new URLSearchParams({ ssid, pwd: password || '' }).toString();
    await fetch(`${SETUP_AP_URL}/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
  } catch (e) {
    // Лампа часто рвёт соединение сама (отправляет ответ и сразу уходит в
    // перезагрузку) — это нормально и не значит, что запрос не дошёл.
  }

  // Лампе нужно время перезагрузиться и подключиться к домашней сети.
  await new Promise((r) => setTimeout(r, 3000));

  if (originalSsid) {
    await wifi.connect(originalSsid).catch(() => {});
    await wifi.waitForSsid(originalSsid, 15000);
  }

  // Ждём, пока лампа найдётся в обычной сети (mDNS/последний IP/скан подсети —
  // см. candidateHosts в lamp.js), с запасом по времени на перезагрузку ESP32.
  const start = Date.now();
  while (Date.now() - start < 25000) {
    const status = await lamp.getStatus();
    if (status) return { ok: true };
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { ok: false, reason: 'timeout' };
}

// "Продолжить без подключения к сети" — компьютер остаётся на Torsher-Setup,
// лампой управляем напрямую по её адресу точки доступа, без интернета.
function continueWithoutNetwork() {
  lamp.setLampHost('192.168.4.1');
}

async function getHomeKitQr() {
  const viaSetupAp = (await wifi.getCurrentSsid()) === wifi.SETUP_AP_SSID;
  const info = await lamp.getHomeKitInfo({ viaSetupAp });
  if (!info) return null;
  const uri = homekit.buildSetupUri({
    pairingCode: info.pairingCode,
    setupId: info.setupId,
    category: info.category || 5
  });
  const svg = await homekit.renderQrSvg(uri);
  return { code: homekit.formatPairingCode(info.pairingCode), uri, svg };
}

function getOriginalSsid() {
  return originalSsid;
}

module.exports = {
  startSearch, resetSearch, listNetworks, connectHome, continueWithoutNetwork, getHomeKitQr, getOriginalSsid
};
