// Общение с лампой по локальной сети.
//
// ВАЖНО: это клиент под маленький HTTP-API, которого в прошивке торшера
// (torsher.ino) пока нет — там сейчас только HomeKit/HomeSpan и OTA.
// Чтобы это приложение реально управляло лампой, в прошивку нужно добавить
// веб-сервер на порту 8080 с этими путями:
//   GET  /api/status         -> {"on":true,"bright":75,"kelvin":3500,"fw":"1.2"}
//   POST /api/set            <- {"on":true} и/или {"bright":75} и/или {"kelvin":3500}
//   POST /api/ota?pwd=...    <- заливка нового .bin (см. uploadFirmwareFile ниже)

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

// Последний резерв, если mDNS, системное имя и последний известный IP —
// все три не сработали (например, роутер режет multicast, а лампа после
// переподключения получила по DHCP новый адрес): перебираем всю локальную
// подсеть ПК параллельными короткими запросами на /api/status и ищем, кто
// реально отвечает как лампа (по форме JSON-ответа, не только по порту).
// Дорого по времени (секунда-две), поэтому не чаще раза в SCAN_COOLDOWN_MS.
const SCAN_COOLDOWN_MS = 20000;
let lastScanAttempt = 0;

function localSubnetPrefixes() {
  const os = require('os');
  const ifaces = os.networkInterfaces();
  const prefixes = new Set();
  for (const list of Object.values(ifaces)) {
    for (const addr of list || []) {
      if (addr.family === 'IPv4' && !addr.internal) {
        const parts = addr.address.split('.');
        if (parts.length === 4) prefixes.add(parts.slice(0, 3).join('.'));
      }
    }
  }
  return [...prefixes];
}

async function scanSubnetForLamp() {
  const prefixes = localSubnetPrefixes();
  if (!prefixes.length) return null;
  const candidates = [];
  for (const prefix of prefixes) {
    for (let i = 1; i <= 254; i++) candidates.push(`${prefix}.${i}`);
  }
  const CONCURRENCY = 40;
  const PROBE_TIMEOUT = 350;
  let found = null;
  let idx = 0;
  async function worker() {
    while (idx < candidates.length && !found) {
      const ip = candidates[idx++];
      try {
        const res = await withTimeout((signal) =>
          fetch(`${baseUrl(ip)}/api/status`, { signal }), PROBE_TIMEOUT
        );
        if (!res.ok) continue;
        const data = await res.json();
        // Отличаем лампу от случайного другого устройства на том же порту —
        // у неё точно есть все эти поля в ответе.
        if (data && typeof data.on === 'boolean' && 'bright' in data && 'kelvin' in data) {
          found = ip;
        }
      } catch (e) {
        continue;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, worker));
  if (found) store.set('lampLastIp', found);
  return found;
}

// Асинхронный генератор, а не обычный массив: подсеть сканируем ЛЕНИВО —
// только если вызывающий код дошёл до конца быстрых вариантов (значит, все
// они уже не сработали), а не на каждый опрос статуса раз в 4 секунды.
// forceScan: игнорировать таймаут между сканами подсети. Обычный опрос
// статуса раз в 4с не должен запускать скан при каждом тике, а вот
// однократное действие по клику пользователя (например заливка прошивки)
// должно иметь право просканировать сеть, даже если недавно уже сканировали
// по другому поводу — иначе быстрые варианты могли все не сработать, а
// единственный реальный способ найти лампу (скан) молча пропускался из-за
// кулдауна, и получалось "лампа не в сети", хотя лампа была на связи.
async function* candidateHosts({ forceScan = false } = {}) {
  const seen = new Set();
  // Последний рабочий IP — пробуем ПЕРВЫМ. В обычном случае (лампа не
  // меняла адрес) именно он сразу и сработает, без единого обращения к
  // mDNS. Раньше первым пунктом всегда был resolveConfiguredHost() — то
  // есть mDNS-резолв "torsher.local" ждали (до 1.2с) ПЕРЕД тем, как вообще
  // попробовать уже известный рабочий IP, а если mDNS не отвечал (так и
  // было на этой сети), шли пробовать ещё и host напрямую через системный
  // DNS, который для ".local" без Bonjour может повиснуть на несколько
  // секунд — и так на КАЖДОЕ действие в программе, хотя в браузере
  // ("torsher" напрямую или по IP) всё было мгновенно. Теперь mDNS и имя
  // хоста — это просто резерв на случай, если последний IP не ответил.
  const lastIp = store.get('lampLastIp', null);
  if (lastIp && !seen.has(lastIp)) { seen.add(lastIp); yield lastIp; }
  const host = lampHost();
  const resolved = await resolveConfiguredHost();
  for (const h of [resolved, host]) {
    if (h && !seen.has(h)) { seen.add(h); yield h; }
  }
  const now = Date.now();
  if (forceScan || now - lastScanAttempt >= SCAN_COOLDOWN_MS) {
    lastScanAttempt = now;
    const found = await scanSubnetForLamp();
    if (found && !seen.has(found)) { seen.add(found); yield found; }
  }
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
  for await (const host of candidateHosts()) {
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
  for await (const host of candidateHosts()) {
    try {
      const res = await withTimeout((signal) =>
        fetch(`${baseUrl(host)}/api/set`, {
          method: 'POST',
          // По этому заголовку лампа в журнале отличает команды от программы
          // от команд с её же собственной веб-страницы (см. torsher.ino,
          // apiSet) — IP тут не поможет, у программы и браузера на одном ПК
          // он может быть одинаковый.
          headers: { 'Content-Type': 'application/json', 'X-Torsher-Source': 'app' },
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
  // Релизов в репозитории много (программа публикует свой релиз почти на
  // каждую сборку), а GitHub по умолчанию отдаёт только первую страницу
  // (30 штук) — и не строго по дате: более старый релиз иногда оказывается
  // внутри первых 30, а свежий релиз прошивки вылетает за пределы страницы.
  // Из-за этого программа писала "на GitHub ещё нет ни одного релиза
  // прошивки", хотя он был — просто не попал в эту первую страницу. Просим
  // сразу 100 штук (с запасом), этого достаточно, чтобы точно его захватить.
  const res = await withTimeout((signal) =>
    fetch(`https://api.github.com/repos/${FW_GITHUB_OWNER}/${FW_GITHUB_REPO}/releases?per_page=100`, {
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
  // Везде шлём { stage, percent } — percent может быть не указан (undefined),
  // тогда на кнопке просто текст стадии без процента и без заливки.
  const emit = (stage, percent) => { try { if (onStage) onStage({ stage, percent }); } catch (e) {} };
  let info;
  try {
    info = await fetchLatestFirmwareAsset();
  } catch (e) {
    return { ok: false, error: e.message || 'Не удалось получить список релизов' };
  }
  // Сравниваем с тем, что прямо сейчас реально работает на лампе — если
  // версия та же самая, не перезаливаем просто так: Update.begin/write
  // занимает время и держит лампу недоступной, а итог был бы тем же самым.
  const status = await getStatus();
  if (status && status.fw && String(status.fw) === String(info.version)) {
    return { ok: true, upToDate: true, version: info.version };
  }
  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const tmpFile = path.join(os.tmpdir(), `torsher-${info.version}.bin`);
  emit('downloading', 0);
  try {
    const buf = await fetchBufferWithProgress(info.url, (p) => emit('downloading', p));
    fs.writeFileSync(tmpFile, buf);
  } catch (e) {
    return { ok: false, error: 'Не удалось скачать прошивку с GitHub' };
  }
  emit('uploading', 0);
  const result = await uploadFirmwareFile(tmpFile, (p) => emit('uploading', p));
  try { fs.unlinkSync(tmpFile); } catch (e) {}
  if (result.ok) return { ...result, version: info.version };
  // Лампа перезагружается сразу после успешной заливки — иногда она рвёт
  // соединение чуть раньше, чем успевает прислать ответ "ок", и заливка,
  // которая на самом деле прошла, выглядит как ошибка сети. Прежде чем
  // сообщать о неудаче, даём лампе несколько секунд на перезагрузку и
  // сверяем её настоящую версию — если она уже та, что мы заливали,
  // значит заливка удалась, просто ответ не дошёл.
  emit('verifying');
  await new Promise((r) => setTimeout(r, 4000));
  try {
    const after = await getStatus();
    if (after && after.fw && String(after.fw) === String(info.version)) {
      return { ok: true, version: info.version };
    }
  } catch (e) {}
  return { ...result, version: info.version };
}

// Node/undici при сетевых ошибках fetch() часто кидает общее "fetch failed",
// пряча настоящую причину в e.cause (ECONNRESET, ETIMEDOUT, EHOSTUNREACH и
// т.п.) — разворачиваем её, чтобы видеть, что реально произошло.
function describeNetworkError(e) {
  if (e && e.name === 'AbortError') return 'не дождались ответа от лампы (таймаут)';
  // У http.request() код ошибки лежит прямо в e.code; у fetch/undici —
  // часто спрятан глубже, в e.cause.
  const code = (e && e.code) || (e && e.cause && e.cause.code);
  const causeMsg = e && e.cause && e.cause.message;
  const base = (e && e.message) || String(e);
  if (code || causeMsg) return `${base} (${code || causeMsg})`;
  return base;
}

// Шлём файл "вручную" через http.request, а не fetch+FormData: кусками по
// 1КБ, дожидаясь, пока лампа реально примет предыдущий кусок (backpressure —
// req.write() возвращает false, если внутренний буфер сокета ещё не
// опустошён, и тогда ждём событие 'drain'). fetch отправляет тело разом,
// как получится по скорости сети — слабый ESP32 с его маленьким TCP-стеком
// на не самом уверенном Wi-Fi не всегда с этим справляется и рвёт
// соединение (UND_ERR_SOCKET) на большом файле. Пауза между кусками даёт
// лампе время разгрести буфер и записать во флеш, не захлёбываясь.
// Скачивает файл с явным прогрессом (для заливки кнопки процентом) — fetch
// сам по себе отдаёт тело только целиком, поэтому читаем поток вручную.
async function fetchBufferWithProgress(url, onProgress) {
  const res = await withTimeout((signal) => fetch(url, { signal }), 15000);
  if (!res.ok) throw new Error(`Не удалось скачать (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !total) {
    // Нет длины или потока — просто скачиваем целиком, без процента.
    return Buffer.from(await res.arrayBuffer());
  }
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (onProgress) onProgress(Math.min(99, Math.round((received / total) * 100)));
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

function postFirmwareRaw(host, data, onProgress) {
  const http = require('http');
  return new Promise((resolve) => {
    const boundary = '----torsherfw' + Date.now();
    const pre = Buffer.from(
      `--${boundary}\r\n` +
      'Content-Disposition: form-data; name="firmware"; filename="torsher.bin"\r\n' +
      'Content-Type: application/octet-stream\r\n\r\n'
    );
    const post = Buffer.from(`\r\n--${boundary}--\r\n`);
    const full = Buffer.concat([pre, data, post]);

    const req = http.request({
      host,
      port: DEFAULT_PORT,
      path: `/api/ota?pwd=${OTA_PASSWORD}`,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': full.length,
        'Connection': 'close'
      },
      timeout: 120000
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ ok: res.statusCode === 200, status: res.statusCode, body }));
    });
    req.on('timeout', () => req.destroy(new Error('таймаут')));
    req.on('error', (e) => resolve({ ok: false, netError: describeNetworkError(e) }));

    const CHUNK = 1024;
    let offset = 0;
    function writeNext() {
      if (offset >= full.length) { req.end(); return; }
      const slice = full.subarray(offset, Math.min(offset + CHUNK, full.length));
      offset += slice.length;
      const canContinue = req.write(slice);
      if (onProgress) onProgress(Math.min(99, Math.round((offset / full.length) * 100)));
      if (canContinue) setImmediate(writeNext);
      else req.once('drain', writeNext);
    }
    writeNext();
  });
}

async function uploadFirmwareFile(filePath, onProgress) {
  const fs = require('fs');
  const data = fs.readFileSync(filePath);
  let lastError = null;
  let tried = 0;
  for await (const host of candidateHosts({ forceScan: true })) {
    tried++;
    const r = await postFirmwareRaw(host, data, onProgress);
    if (r.ok) return { ok: true };
    if (r.status === 401) return { ok: false, error: 'Неверный пароль OTA на лампе' };
    if (r.status) return { ok: false, error: `Лампа ответила ошибкой (${r.status})` };
    // Сетевая ошибка (а не ответ лампы) — не глотаем причину молча, иначе
    // всё подряд превращается в неинформативное "лампа не в сети".
    lastError = `[${host}] ${r.netError}`;
  }
  if (tried > 0) {
    return { ok: false, error: `Не удалось связаться с лампой: ${lastError}` };
  }
  return { ok: false, error: 'Лампа не в сети' };
}

// Настройки "включать/выключать лампу вместе с ПК" — просто пара
// персистентных флагов, используются из main.js.
function getPcOn() { return store.get('pcOn', false); }
function setPcOn(v) { store.set('pcOn', !!v); }
function getPcOff() { return store.get('pcOff', false); }
function setPcOff(v) { store.set('pcOff', !!v); }

// Данные для HomeKit QR-кода — см. /api/homekit в torsher.ino. Берём их с
// самой лампы (не хардкодим в двух местах), пока она доступна либо по уже
// известному адресу, либо (во время мастера настройки) напрямую по
// 192.168.4.1 — адресу точки доступа Torsher-Setup.
async function getHomeKitInfo({ viaSetupAp = false } = {}) {
  const hosts = viaSetupAp ? ['192.168.4.1'] : null;
  for await (const host of (hosts ? (async function* () { for (const h of hosts) yield h; })() : candidateHosts())) {
    try {
      const res = await withTimeout((signal) => fetch(`${baseUrl(host)}/api/homekit`, { signal }));
      if (!res.ok) continue;
      return await res.json();
    } catch (e) {
      continue;
    }
  }
  return null;
}

// Просим лампу забыть текущую Wi-Fi сеть и поднять точку доступа
// Torsher-Setup — то же самое, что долгое удержание кнопки 2 на самой лампе
// (см. /api/wifi/forget в torsher.ino). Лампа отвечает и сразу после этого
// рвёт соединение сама, так что ошибку сети здесь считаем нормальным исходом,
// а не сбоем.
async function forgetWifi() {
  // Полностью оборачиваем в try/catch: если лампа уже отвалилась от сети сама
  // (это и есть обычный случай, когда запускают мастер настройки заново),
  // поиск кандидатов (mDNS/скан подсети) может и споткнуться об ошибку, а не
  // просто ничего не найти — такую ошибку нельзя давать наружу: её никто не
  // ловит в setupWizard.startSearch(), и мастер молча переставал повторять
  // попытки вместо того, чтобы продолжать искать точку доступа лампы.
  try {
    for await (const host of candidateHosts()) {
      try {
        await withTimeout((signal) => fetch(`${baseUrl(host)}/api/wifi/forget`, { method: 'POST', signal }));
        return true;
      } catch (e) {
        return true; // лампа уже начала отключаться — тоже успех
      }
    }
    return false; // лампу вообще не нашли в сети — возможно, уже не привязана
  } catch (e) {
    return false;
  }
}

module.exports = {
  getStatus, setState, setStateSync, sendOffUdpFast, uploadFirmwareFile,
  downloadAndUploadLatestFirmware, lampHost, setLampHost, getPcOn, setPcOn, getPcOff, setPcOff,
  getHomeKitInfo, forgetWifi
};
