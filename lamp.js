// Общение с лампой по локальной сети.
//
// ВАЖНО: это клиент под маленький HTTP-API, которого в прошивке торшера
// (torsher.ino) пока нет — там сейчас только HomeKit/HomeSpan и OTA.
// Чтобы это приложение реально управляло лампой, в прошивку нужно добавить
// веб-сервер на порту 8080 с этими путями:
//   GET  /api/status         -> {"on":true,"bright":75,"kelvin":3500,"fw":"1.2"}
//   POST /api/set            <- {"on":true} и/или {"bright":75} и/или {"kelvin":3500}
//   POST /api/update/check   -> {"available":true,"version":"1.3"}
//   POST /api/update/run     -> запускает тот же runUpdate(), что и кнопка на лампе
// Пока этого эндпоинта нет, приложение будет показывать "Не в сети".
// Как будет готово на стороне лампы — здесь менять ничего не нужно.

const Store = require('electron-store');
const store = new Store();

const DEFAULT_PORT = 8080;
const DEFAULT_HOST = 'torsher.local'; // лампа отвечает на это имя, если включён mDNS

function lampHost() {
  return store.get('lampHost', DEFAULT_HOST);
}

function setLampHost(host) {
  store.set('lampHost', host);
}

function baseUrl(host) {
  return `http://${host}:${DEFAULT_PORT}`;
}

// Обычный Windows без установленного Bonjour/iTunes не умеет резолвить
// имена ".local" (mDNS) через системный DNS — поэтому резолвим их сами,
// отправляя mDNS-запрос напрямую по UDP (без прав администратора и без
// Bonjour: это просто multicast-сокет внутри самого приложения).
let mdns = null;
try { mdns = require('multicast-dns')(); } catch (e) { mdns = null; }

let mdnsCache = { name: null, ip: null, expiresAt: 0 };
const MDNS_TTL_MS = 60000; // не слать запрос чаще раза в минуту, пока всё ок

function resolveMdnsOnce(name, timeoutMs = 1200) {
  if (!mdns) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ip) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      mdns.removeListener('response', onResponse);
      resolve(ip);
    };
    const onResponse = (packet) => {
      const a = (packet.answers || []).find(
        (r) => r.type === 'A' && r.name.toLowerCase() === name.toLowerCase()
      );
      if (a) finish(a.data);
    };
    mdns.on('response', onResponse);
    mdns.query({ questions: [{ name, type: 'A' }] });
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
}

// Если текущий адрес лампы — это ".local"-имя, пробуем узнать его реальный
// IP сами (с небольшим кэшем, чтобы не слать запрос на каждый опрос).
async function resolveConfiguredHost() {
  const host = lampHost();
  if (!host.endsWith('.local')) return null;
  const now = Date.now();
  if (mdnsCache.name === host && mdnsCache.ip && now < mdnsCache.expiresAt) {
    return mdnsCache.ip;
  }
  const ip = await resolveMdnsOnce(host);
  if (ip) {
    mdnsCache = { name: host, ip, expiresAt: now + MDNS_TTL_MS };
    store.set('lampLastIp', ip);
  }
  return ip;
}

async function candidateHosts() {
  const host = lampHost();
  const resolved = await resolveConfiguredHost();
  const lastIp = store.get('lampLastIp', null);
  const list = [];
  if (resolved) list.push(resolved);   // свежерезолвленный IP — первый в очереди
  list.push(host);                      // вдруг системный резолвер всё же справится
  if (lastIp && !list.includes(lastIp)) list.push(lastIp); // последний рабочий IP про запас
  return list;
}

async function withTimeout(promise, ms = 1500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await promise(ctrl.signal);
  } finally {
    clearTimeout(t);
  }
}

async function getStatus() {
  for (const host of await candidateHosts()) {
    try {
      const res = await withTimeout((signal) =>
        fetch(`${baseUrl(host)}/api/status`, { signal })
      );
      if (!res.ok) continue;
      const data = await res.json();
      if (data && data.ip) store.set('lampLastIp', data.ip);   // запомнили рабочий IP на будущее
      return data;
    } catch (e) {
      continue; // пробуем следующий адрес из списка
    }
  }
  return null; // ни один адрес не ответил — лампа офлайн
}

async function setState(partial) {
  for (const host of await candidateHosts()) {
    try {
      const res = await withTimeout((signal) =>
        fetch(`${baseUrl(host)}/api/set`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(partial),
          signal
        })
      );
      if (res.ok) return true;
    } catch (e) {
      continue;
    }
  }
  return false;
}

// Для события выключения ПК (см. main.js) — самый быстрый возможный способ:
// один UDP-пакет напрямую с прошивкой (см. torsher.ino, OFF_UDP_PORT), без
// запуска отдельного процесса (curl/powershell тратят время на свой
// собственный старт — иногда сотни миллисекунд, которых при выключении
// сессии Windows может просто не быть) и без TCP-рукопожатия/JSON. Это
// fire-and-forget: ответа не ждём и не можем ждать.
function sendOffUdpFast() {
  const host = store.get('lampLastIp', null) || lampHost();
  if (!host) return;
  try {
    const dgram = require('dgram');
    const sock = dgram.createSocket('udp4');
    const msg = Buffer.from('TORSHER-OFF');
    sock.send(msg, 0, msg.length, 4210, host, () => {
      try { sock.close(); } catch (e) {}
    });
  } catch (e) {
    // молча — это лучшая попытка, а не гарантия
  }
}

// Запасной путь (HTTP, через curl/PowerShell) — медленнее UDP, но оставляем
// как резерв на случай, если порт 4210 почему-то заблокирован файрволом.
// Тоже синхронный/блокирующий вызов, чтобы успеть до завершения процесса.
function setStateSync(partial, timeoutMs = 1200) {
  const host = store.get('lampLastIp', null) || lampHost();
  if (!host) return false;
  const { execFileSync } = require('child_process');
  const url = `${baseUrl(host)}/api/set`;
  const body = JSON.stringify(partial);
  try {
    execFileSync('curl', [
      '-s', '-m', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
      '-X', 'POST', '-H', 'Content-Type: application/json', '-d', body, url
    ], { timeout: timeoutMs, windowsHide: true, stdio: 'ignore' });
    return true;
  } catch (e) {
    try {
      execFileSync('powershell', [
        '-NoProfile', '-Command',
        `Invoke-WebRequest -Uri '${url}' -Method POST -ContentType 'application/json' -Body '${body}' -TimeoutSec ${Math.max(1, Math.ceil(timeoutMs / 1000))} | Out-Null`
      ], { timeout: timeoutMs + 500, windowsHide: true, stdio: 'ignore' });
      return true;
    } catch (e2) {
      return false;
    }
  }
}

async function checkUpdate() {
  for (const host of await candidateHosts()) {
    try {
      const res = await withTimeout((signal) =>
        fetch(`${baseUrl(host)}/api/update/check`, { method: 'POST', signal }), 4000
      );
      if (res.ok) return await res.json();
    } catch (e) {
      continue;
    }
  }
  return null;
}

async function runUpdate() {
  for (const host of await candidateHosts()) {
    try {
      const res = await withTimeout((signal) =>
        fetch(`${baseUrl(host)}/api/update/run`, { method: 'POST', signal }), 4000
      );
      if (res.ok) return true;
    } catch (e) {
      continue;
    }
  }
  return false;
}

// Залить прошивку .bin-файлом прямо из программы (без Arduino IDE) —
// POST с сырыми байтами файла на /api/ota, с тем же паролем, что и у OTA
// Arduino IDE. Прошивка может весить ~1-1.5 МБ, так что таймаут побольше.
const OTA_PASSWORD = '123321';

// Репозиторий, куда GitHub Actions выкладывает собранные .bin (релизы с
// тегом "firmware-x.y") — тот же репозиторий, что и у самой программы.
const FW_GITHUB_OWNER = 'maksimkylynchuk';
const FW_GITHUB_REPO = 'torsher-app-win32';

// Найти свежий релиз прошивки на GitHub и скачать его .bin во временный
// файл, без участия Arduino IDE и без ручного выбора файла пользователем.
async function fetchLatestFirmwareAsset() {
  const res = await withTimeout((signal) =>
    fetch(`https://api.github.com/repos/${FW_GITHUB_OWNER}/${FW_GITHUB_REPO}/releases`, {
      headers: { Accept: 'application/vnd.github+json' },
      signal
    }), 8000
  );
  if (!res.ok) throw new Error(`GitHub ответил ошибкой (${res.status})`);
  const releases = await res.json();
  const fwReleases = releases
    .filter((r) => typeof r.tag_name === 'string' && r.tag_name.startsWith('firmware-'))
    .sort((a, b) => new Date(b.published_at || b.created_at) - new Date(a.published_at || a.created_at));
  if (!fwReleases.length) throw new Error('На GitHub ещё нет ни одного релиза прошивки');
  const latest = fwReleases[0];
  const asset = (latest.assets || []).find((a) => a.name === 'torsher.bin');
  if (!asset) throw new Error('В последнем релизе нет файла torsher.bin');
  return { version: latest.tag_name.replace(/^firmware-v?/, ''), url: asset.browser_download_url };
}

async function downloadAndUploadLatestFirmware(onStage) {
  const emit = (s) => { try { if (onStage) onStage(s); } catch (e) {} };
  let info;
  try {
    info = await fetchLatestFirmwareAsset();
  } catch (e) {
    return { ok: false, error: e.message || 'Не удалось получить список релизов' };
  }
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const tmpFile = path.join(os.tmpdir(), `torsher-${info.version}.bin`);
  try {
    const fileRes = await withTimeout((signal) => fetch(info.url, { signal }), 15000);
    if (!fileRes.ok) return { ok: false, error: `Не удалось скачать прошивку (${fileRes.status})` };
    const buf = Buffer.from(await fileRes.arrayBuffer());
    fs.writeFileSync(tmpFile, buf);
  } catch (e) {
    return { ok: false, error: 'Не удалось скачать прошивку с GitHub' };
  }
  emit('uploading');
  const result = await uploadFirmwareFile(tmpFile);
  try { fs.unlinkSync(tmpFile); } catch (e) {}
  return { ...result, version: info.version };
}

async function uploadFirmwareFile(filePath) {
  const fs = require('fs');
  const data = fs.readFileSync(filePath);
  for (const host of await candidateHosts()) {
    try {
      const res = await withTimeout((signal) =>
        fetch(`${baseUrl(host)}/api/ota?pwd=${OTA_PASSWORD}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: data,
          signal
        }), 30000
      );
      if (res.ok) return { ok: true };
      if (res.status === 401) return { ok: false, error: 'Неверный пароль OTA на лампе' };
      return { ok: false, error: `Лампа ответила ошибкой (${res.status})` };
    } catch (e) {
      continue;
    }
  }
  return { ok: false, error: 'Лампа не в сети' };
}

// Настройки "включать/выключать лампу вместе с ПК" — просто пара
// персистентных флагов, используются из main.js.
function getPcOn() { return store.get('pcOn', false); }
function setPcOn(v) { store.set('pcOn', !!v); }
function getPcOff() { return store.get('pcOff', false); }
function setPcOff(v) { store.set('pcOff', !!v); }

module.exports = {
  getStatus, setState, setStateSync, sendOffUdpFast, checkUpdate, runUpdate, uploadFirmwareFile,
  downloadAndUploadLatestFirmware, lampHost, setLampHost, getPcOn, setPcOn, getPcOff, setPcOff
};
