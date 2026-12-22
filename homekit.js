// Настоящий HomeKit QR-код (Setup Payload, формат "X-HM://...") — строится из
// тех же кода пары и Setup ID, что зашиты в прошивке (см. HK_PAIRING_CODE,
// HK_QR_SETUP_ID, HK_CATEGORY в torsher.ino и эндпоинт /api/homekit).
//
// Формат (HAP, Setup Payload): "X-HM://" + 9 символов в base-36 + Setup ID.
// 9 символов кодируют одно 46-битное число, собранное из полей:
//   биты 45-43 (3)  — версия, всегда 0
//   биты 42-39 (4)  — зарезервировано, всегда 0
//   биты 38-31 (8)  — категория устройства (5 = лампа/свет)
//   бит  30    (1)  — всегда 0
//   бит  29    (1)  — поддержка BLE
//   бит  28    (1)  — поддержка IP (у нас — да, лампа работает по Wi-Fi/IP)
//   бит  27    (1)  — поддержка NFC
//   биты 26-0  (27) — код пары, 8 цифр как число 0..99999999

const QR_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function toBase36Padded(value, length) {
  let v = value;
  let out = '';
  for (let i = 0; i < length; i++) {
    const digit = v % 36n;
    out = QR_CHARS[Number(digit)] + out;
    v /= 36n;
  }
  return out;
}

function buildSetupUri({ pairingCode, setupId, category, ip = true, ble = false, nfc = false }) {
  const code = String(pairingCode).replace(/\D/g, '');
  if (code.length !== 8) throw new Error('pairingCode должен быть ровно 8 цифр');
  if (!/^[0-9A-Za-z]{4}$/.test(String(setupId))) throw new Error('setupId должен быть ровно 4 символа');

  let value = 0n;
  value |= BigInt(category & 0xff) << 31n;
  value |= BigInt(ble ? 1 : 0) << 29n;
  value |= BigInt(ip ? 1 : 0) << 28n;
  value |= BigInt(nfc ? 1 : 0) << 27n;
  value |= BigInt(parseInt(code, 10));

  const payload = toBase36Padded(value, 9);
  return `X-HM://${payload}${String(setupId).toUpperCase()}`;
}

function formatPairingCode(code) {
  const c = String(code).replace(/\D/g, '').padStart(8, '0');
  return `${c.slice(0, 3)}-${c.slice(3, 5)}-${c.slice(5, 8)}`;
}

async function renderQrSvg(text) {
  const QRCode = require('qrcode');
  // Белый фон и тёмные модули — как на любой нормальной HomeKit-наклейке
  // (а не жёлтый на жёлтом, как было раньше). margin — это "тихая зона"
  // вокруг кода, нужна сканерам; небольшая (2 модуля), чтобы сам код не
  // выглядел мелким внутри и так небольшого квадрата.
  return QRCode.toString(text, { type: 'svg', margin: 2, color: { dark: '#0B0B0C', light: '#FFFFFF' } });
}

module.exports = { buildSetupUri, formatPairingCode, renderQrSvg };
