// Автоматизация Wi-Fi на стороне компьютера (Windows) для мастера настройки
// торшера: найти и подключиться к точке доступа "Torsher-Setup", которую
// лампа поднимает сама, когда не привязана ни к одной сети; затем переключить
// компьютер на домашнюю сеть, которую выбрал пользователь; затем — вернуть
// компьютер обратно на его исходную сеть после того, как лампа подключилась
// к ней сама. Всё через `netsh wlan` (child_process), без сторонних библиотек
// и без прав администратора — ровно то же самое, что пользователь делает
// руками через "Параметры -> Сеть и Интернет -> Wi-Fi".

const { execFile } = require('child_process');

// Пароль той же самой точки доступа, что лампа поднимает в прошивке —
// см. homeSpan.setApPassword("torsher123") и WiFi.softAP(...) в torsher.ino.
const SETUP_AP_SSID = 'Torsher-Setup';
const SETUP_AP_PASSWORD = 'torsher123';

function run(args, timeoutMs = 10000) {
  return new Promise((resolve) => {
    execFile('netsh', args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

// Windows показывает вывод netsh в кодировке системной локали (обычно
// CP866/CP1251 на русской Windows при запуске не из консоли) — execFile сам
// получает Buffer, который Node по умолчанию трактует как utf8 и из-за этого
// портит кириллические подписи полей ("Имя профиля" и т.п.). Сами значения,
// которые нам нужны (SSID, проценты сигнала), почти всегда ASCII, так что
// парсим построчно и не полагаемся на кириллические подписи — только на их
// английские аналоги, которые Windows выводит, если системный язык — English,
// ЛИБО на характерные позиции/знаки (двоеточие, проценты), работающие в обеих
// локализациях.

function looksLikeNoAdapter(stdout) {
  const low = stdout.toLowerCase();
  return low.includes('no wireless interface') || low.includes('нет беспроводных интерфейсов');
}

// Настоящая причина "вечного поиска лампы", найденная по точному тексту
// ошибки (ERROR: WlanQueryInterface function was returned error 5. ...
// требуется повышение прав / "Включите службы определения местоположения"):
// начиная с определённой версии Windows, "netsh wlan show interfaces"
// (и любая другая программа без админ-прав) не получает SSID/состояние
// сети, если в Windows выключены службы геолокации — это их способ не
// давать приложениям вычислять местоположение по имени сети. Из-за этого
// КАЖДЫЙ наш запрос "видит ли компьютер сеть" молча проваливался (r.ok
// false), и мастер настройки никогда не мог подтвердить, что компьютер уже
// подключился к Torsher-Setup — даже когда это было видно в самой Windows.
function isLocationPermissionError(r) {
  const t = ((r.stdout || '') + ' ' + (r.stderr || '')).toLowerCase();
  return t.includes('wlanqueryinterface') || t.includes('privacy-location');
}

async function locationPermissionBlocked() {
  const r = await run(['wlan', 'show', 'interfaces']);
  return !r.ok && isLocationPermissionError(r);
}

async function hasAdapter() {
  // Без адаптера netsh явно говорит, что беспроводных интерфейсов нет —
  // текст отличается по языку системы, поэтому проверяем код возврата тоже:
  // с адаптером команда всегда завершается успешно (code 0), даже если он
  // выключен или не подключён; без адаптера — отдельная ошибка.
  //
  // НО: пока мастер настройки параллельно дёргает другие команды netsh
  // (delete/add profile, connect), служба WLAN на миг может быть занята, и
  // ЭТОТ конкретный запрос может не выполниться без всякого отношения к
  // тому, есть ли вообще адаптер — а это ошибочно показывало "не найден
  // Wi-Fi адаптер" прямо посреди успешно идущего подключения. Поэтому сбой
  // самой команды (в отличие от явного текста "нет интерфейсов") — повод
  // попробовать ещё раз, а не сразу решить, что адаптера нет.
  let r = await run(['wlan', 'show', 'interfaces']);
  if (!r.ok) {
    await sleep(800);
    r = await run(['wlan', 'show', 'interfaces']);
  }
  if (!r.ok) return true; // не смогли точно проверить — не блокируем мастер ложным "нет адаптера"
  if (looksLikeNoAdapter(r.stdout)) return false;
  return r.stdout.trim().length > 0;
}

function parseField(block, labelsEnRu) {
  const lines = block.split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const label = line.slice(0, idx).trim().toLowerCase();
    // Расчёт был на то, что "SSID" как техническое слово не переводится — но
    // на части русских сборок Windows подпись на самом деле "Имя сети (SSID)",
    // и такая строка НЕ начинается с "ssid", так что искали и не находили
    // (отсюда, похоже, мастер не замечал уже состоявшееся подключение к
    // Torsher-Setup). Теперь считаем совпадением и метку, которая просто
    // заканчивается на "(ssid)" — а не только начинается с "ssid" — при этом
    // "bssid" по-прежнему не подходит ни под один из двух вариантов.
    const hit = labelsEnRu.some((l) => label.startsWith(l) || label.endsWith(`(${l})`));
    if (hit) return line.slice(idx + 1).trim();
  }
  return null;
}

async function getInterfaceName() {
  const r = await run(['wlan', 'show', 'interfaces']);
  if (!r.ok) return null;
  return parseField(r.stdout, ['name']) || 'Wi-Fi';
}

async function getCurrentSsid() {
  const r = await run(['wlan', 'show', 'interfaces']);
  if (!r.ok) return null;
  const ssid = parseField(r.stdout, ['ssid']);
  // У "SSID" и "BSSID" общий суффикс — отфильтруем по точному совпадению label,
  // parseField уже возвращает по первому совпавшему полю "SSID" (BSSID не
  // начинается с "ssid", так что коллизии нет).
  return ssid || null;
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function scanNetworksOnce() {
  await run(['wlan', 'show', 'networks', 'mode=bssid']); // форсируем пересканирование
  const r = await run(['wlan', 'show', 'networks', 'mode=bssid'], 15000);
  if (!r.ok) return [];
  const blocks = r.stdout.split(/\r?\n\r?\n/);
  const nets = [];
  const seen = new Set();
  for (const block of blocks) {
    const m = block.match(/SSID\s+\d+\s*:\s*(.*)/i);
    if (!m) continue;
    const ssid = m[1].trim();
    // Сеть "Torsher-Setup" — это сама лампа в режиме настройки, а не домашняя
    // сеть, выбирать её как "домашнюю" бессмысленно — не показываем в списке.
    if (!ssid || ssid === SETUP_AP_SSID || seen.has(ssid)) continue;
    seen.add(ssid);
    const sigMatch = block.match(/Signal\s*:\s*(\d+)%/i);
    const signal = sigMatch ? parseInt(sigMatch[1], 10) : null;
    nets.push({ ssid, signal });
  }
  return nets.sort((a, b) => (b.signal || 0) - (a.signal || 0));
}

// mode=bssid даёт более подробный and надёжный разбор (один блок на SSID, с
// процентом сигнала) — обычный "show networks" без параметра иногда не
// обновляет список, если точка доступа появилась только что. Сразу после
// подключения к "Torsher-Setup" Windows иногда отдаёт пустой/ещё не
// обновлённый список на первый запрос — поэтому если первая попытка ничего
// не нашла, пробуем ещё пару раз с небольшой паузой, прежде чем показать
// пользователю пустой экран (раньше единственным способом обновить список
// была ручная кнопка "Обновить").
async function scanNetworks() {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const nets = await scanNetworksOnce();
    if (nets.length > 0 || attempt === 2) return nets;
    await sleep(1500);
  }
  return [];
}

function escapeXml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function profileXml(ssid, password) {
  const name = escapeXml(ssid);
  const open = !password;
  // Важно: Windows требует, чтобы <authentication>/<encryption> лежали ВНУТРИ
  // <authEncryption>, а не прямо в <security> — без этой обёртки netsh
  // принимает XML как синтаксически валидный (сам файл записывается без
  // ошибок), но на "add profile" отдаёт 0x8031xxxx "недопустимый профиль для
  // данной схемы конфигурации подключения", потому что он не соответствует
  // официальной схеме WLAN-профиля. Это и было настоящей причиной, почему
  // "Сменить сеть" зависал на "Ищем лампу рядом" — тут навсегда проваливался
  // самый первый шаг (подключение компьютера к точке лампы Torsher-Setup).
  const authEncryption = open
    ? '<authentication>open</authentication><encryption>none</encryption><useOneX>false</useOneX>'
    : '<authentication>WPA2PSK</authentication><encryption>AES</encryption><useOneX>false</useOneX>';
  const sharedKey = open ? '' : `
      <sharedKey>
        <keyType>passPhrase</keyType>
        <protected>false</protected>
        <keyMaterial>${escapeXml(password)}</keyMaterial>
      </sharedKey>`;
  return `<?xml version="1.0"?>
<WLANProfile xmlns="http://www.microsoft.com/networking/WLAN/profile/v1">
  <name>${name}</name>
  <SSIDConfig>
    <SSID>
      <name>${name}</name>
    </SSID>
  </SSIDConfig>
  <connectionType>ESS</connectionType>
  <connectionMode>manual</connectionMode>
  <MSM>
    <security>
      <authEncryption>
        ${authEncryption}
      </authEncryption>${sharedKey}
    </security>
  </MSM>
</WLANProfile>`;
}

// Берём короткое пояснение из настоящего вывода netsh (stderr обычно
// информативнее stdout), чтобы в экране диагностики было видно НАСТОЯЩУЮ
// причину ("служба занята", "профиль уже существует" и т.п.), а не только
// наш общий перевод "не удалось". Вывод netsh иногда приходит в кириллице
// не в той кодировке (см. комментарий выше про CP866/CP1251) — это ломает
// только кириллические буквы, латиница/коды ошибок остаются читаемыми.
function netshDetail(r) {
  const msg = String(r.stderr || r.stdout || '').trim();
  return msg ? ` (netsh: ${msg.slice(0, 200)})` : '';
}

// Подключиться к сети по имени: создаёт/обновляет Wi-Fi профиль и
// подключается к нему. password = '' или null -> открытая сеть.
async function connect(ssid, password) {
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const tmpFile = path.join(os.tmpdir(), `torsher-wifi-${Date.now()}.xml`);
  fs.writeFileSync(tmpFile, profileXml(ssid, password), 'utf16le');
  try {
    // Если профиль с таким именем уже остался от прошлой попытки (мастер
    // ведь мог запускаться раньше и уже создавать "Torsher-Setup"), "add
    // profile" на уже существующее имя отвечает ошибкой "профиль уже
    // существует" вместо того, чтобы его обновить. Поэтому сперва стираем
    // возможный старый профиль — ошибку удаления (если профиля и не было)
    // просто игнорируем, это не повод останавливаться.
    await run(['wlan', 'delete', 'profile', `name=${ssid}`]);

    // Если пользователь в это же время сам лезет в Wi-Fi-настройки Windows
    // (или просто служба WLAN на миг занята другим запросом), "add profile"
    // может разово не пройти — раньше это сразу считалось неудачей. Теперь
    // одна короткая повторная попытка после паузы, прежде чем сдаться.
    let add = await run(['wlan', 'add', 'profile', `filename=${tmpFile}`, 'user=current']);
    if (!add.ok) {
      await sleep(1200);
      add = await run(['wlan', 'add', 'profile', `filename=${tmpFile}`, 'user=current']);
    }
    if (!add.ok) return { ok: false, error: 'Не удалось сохранить профиль сети' + netshDetail(add) };

    let conn = await run(['wlan', 'connect', `name=${ssid}`, `ssid=${ssid}`]);
    if (!conn.ok) {
      await sleep(1200);
      conn = await run(['wlan', 'connect', `name=${ssid}`, `ssid=${ssid}`]);
    }
    if (!conn.ok) return { ok: false, error: 'Не удалось начать подключение' + netshDetail(conn) };
    return { ok: true };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch (e) {}
  }
}

async function waitForSsid(ssid, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cur = await getCurrentSsid();
    if (cur && cur === ssid) return true;
    await new Promise((r) => setTimeout(r, 800));
  }
  return false;
}

async function connectToSetupAp(timeoutMs = 40000) {
  // Если пользователь уже сам вручную подключил компьютер к "Torsher-Setup"
  // (например, из обычных настроек Wi-Fi Windows) — ничего переподключать не
  // нужно и не стоит: повторный "netsh wlan connect" к уже активной сети
  // иногда сам же на миг рвёт соединение или возвращает ошибку "уже
  // подключено", и каждая повторная попытка мастера (каждые 3 секунды) как
  // раз на это и натыкалась, застревая на "Ищем лампу рядом" бесконечно.
  const already = await getCurrentSsid();
  if (already === SETUP_AP_SSID) return { ok: true };

  const r = await connect(SETUP_AP_SSID, SETUP_AP_PASSWORD);
  if (!r.ok) return r;
  // Точка доступа лампы (ESP32 softAP) иногда ассоциируется заметно дольше,
  // чем обычный домашний роутер — 25 секунд не всегда хватало, хотя netsh
  // сам шаг "connect" уже принял без ошибки. Подняли запас по времени и,
  // если всё равно не дождались, показываем, какую сеть компьютер видит
  // СЕЙЧАС вместо просто "не удалось" — это и есть конкретная зацепка, а не
  // гадание (как и остальные ошибки в этом мастере).
  const ok = await waitForSsid(SETUP_AP_SSID, timeoutMs);
  if (ok) return { ok: true };
  const seen = await getCurrentSsid();
  const seenTxt = seen ? `сейчас видит «${seen}»` : 'сейчас не видит ни одной сети';
  return { ok: false, error: `Не удалось подключиться к Torsher-Setup (${seenTxt})` };
}

module.exports = {
  SETUP_AP_SSID,
  hasAdapter,
  getInterfaceName,
  getCurrentSsid,
  scanNetworks,
  connect,
  waitForSsid,
  connectToSetupAp,
  locationPermissionBlocked
};
