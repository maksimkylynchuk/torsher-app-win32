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

function baseUrl() {
  return `http://${lampHost()}:${DEFAULT_PORT}`;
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
  try {
    const res = await withTimeout((signal) =>
      fetch(`${baseUrl()}/api/status`, { signal })
    );
    if (!res.ok) throw new Error('bad status');
    return await res.json();
  } catch (e) {
    return null; // лампа не отвечает — считаем офлайн
  }
}

async function setState(partial) {
  try {
    const res = await withTimeout((signal) =>
      fetch(`${baseUrl()}/api/set`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial),
        signal
      })
    );
    return res.ok;
  } catch (e) {
    return false;
  }
}

async function checkUpdate() {
  try {
    const res = await withTimeout((signal) =>
      fetch(`${baseUrl()}/api/update/check`, { method: 'POST', signal }), 4000
    );
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  }
}

async function runUpdate() {
  try {
    const res = await withTimeout((signal) =>
      fetch(`${baseUrl()}/api/update/run`, { method: 'POST', signal }), 4000
    );
    return res.ok;
  } catch (e) {
    return false;
  }
}

module.exports = { getStatus, setState, checkUpdate, runUpdate, lampHost, setLampHost };
