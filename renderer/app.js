// Логика окна. Повторяет состояния из дизайна: онлайн+вкл, онлайн+выкл, офлайн.

// Непрерывная шкала 2700..6500K (как в прошивке: тёплый/холодный каналы
// плавно смешиваются). 4 точки на шкале — ориентиры с "магнитом": когда
// тащишь ползунок близко к одной из них, он к ней прилипает.
const KELVIN_MIN = 2700, KELVIN_MAX = 6500;
const KELVIN_PRESETS = [2700, 3500, 4500, 6500];
const KELVIN_LABELS = ['2700K', '3500K', '4500K', '6500K'];
const MAGNET_PCT = 6; // ширина "магнитной" зоны вокруг точки, в % шкалы

let state = { online: false, on: false, bright: 75, kelvin: 4500, fw: null };
let pendingSet = null, pendingTimer = null, sendingSet = false;

const el = (id) => document.getElementById(id);

function kelvinToPct(k) {
  return ((k - KELVIN_MIN) / (KELVIN_MAX - KELVIN_MIN)) * 100;
}
function pctToKelvin(p) {
  return Math.round(KELVIN_MIN + (p / 100) * (KELVIN_MAX - KELVIN_MIN));
}
function nearestPreset(k) {
  let bi = 0, bd = Infinity;
  KELVIN_PRESETS.forEach((pk, i) => { const d = Math.abs(k - pk); if (d < bd) { bd = d; bi = i; } });
  return { i: bi, preset: KELVIN_PRESETS[bi], d: bd };
}
// Подсветка точки — только когда значение РОВНО на ней (реально
// примагнитилось), а не просто "ближайшая" точка на шкале.
function exactPresetIndex(k) {
  return KELVIN_PRESETS.indexOf(k);
}

function renderKelvinScale() {
  const dotsWrap = el('kelvinDots');
  const labelsWrap = el('kelvinLabels');
  dotsWrap.innerHTML = '';
  labelsWrap.innerHTML = '';
  const idx = exactPresetIndex(state.kelvin);
  // Центр каждой точки — по её РЕАЛЬНОМУ месту на шкале 2700..6500K (не
  // поровну!), иначе подписи не совпадают с местом, где ползунок на самом
  // деле магнитится. Та же самая формула центра используется и для кружка
  // на шкале, и для чёрточки под ним — чтобы они всегда были строго друг
  // под другом, включая крайние точки 2700K и 6500K.
  const centers = KELVIN_PRESETS.map((k) => `calc(15px + (100% - 30px) * ${kelvinToPct(k) / 100})`);

  for (let i = 0; i < 4; i++) {
    const dot = document.createElement('span');
    dot.className = 'kelvin-dot';
    dot.style.left = centers[i];
    dot.style.background = i === idx ? 'transparent' : 'rgba(11,11,12,0.5)';
    dotsWrap.appendChild(dot);

    const tick = document.createElement('span');
    tick.className = 'kelvin-tick';
    tick.style.left = centers[i];
    tick.style.background = i === idx ? '#F4F4F5' : 'var(--line)';
    labelsWrap.appendChild(tick);

    const label = document.createElement('span');
    label.className = 'kelvin-text';
    label.textContent = KELVIN_LABELS[i];
    label.style.color = i === idx ? 'var(--text)' : 'var(--muted)';
    // Подпись у крайних точек прижимаем к краю шкалы (иначе текст вылезет
    // за пределы карточки), у средних — центрируем точно под чёрточкой.
    if (i === 0) {
      label.style.left = '0';
    } else if (i === 3) {
      label.style.right = '0';
    } else {
      label.style.left = centers[i];
      label.style.transform = 'translateX(-50%)';
    }
    labelsWrap.appendChild(label);
  }
}

function render() {
  const icon = el('lampIcon'), stroke = el('lampIconStroke'), dot = el('statusDot');
  const powerBtn = el('powerBtn'), powerLabel = el('powerLabel'), card = el('mainCard');
  const brInput = el('br'), tpInput = el('tp');

  icon.classList.toggle('on', state.online && state.on);
  stroke.setAttribute('stroke', state.online ? '#F5D547' : '#8D8D93');
  dot.classList.toggle('online', state.online);
  dot.setAttribute('aria-label', state.online ? 'В сети' : 'Не в сети');
  dot.title = state.online ? 'В сети' : 'Не в сети';

  card.classList.toggle('dim', state.online && !state.on);

  powerBtn.classList.remove('on', 'off', 'offline');
  brInput.disabled = tpInput.disabled = !state.online;

  if (!state.online) {
    powerBtn.classList.add('offline');
    powerBtn.disabled = true;
    powerLabel.textContent = 'Нет связи';
    el('brightVal').textContent = '—';
    el('brightVal').classList.add('muted');
    el('kelvinVal').textContent = '—';
    el('kelvinVal').classList.add('muted');
  } else {
    powerBtn.disabled = false;
    powerBtn.classList.add(state.on ? 'on' : 'off');
    powerLabel.textContent = state.on ? 'Включён' : 'Выключен';
    el('brightVal').textContent = state.bright + '%';
    el('brightVal').classList.remove('muted');
    el('kelvinVal').textContent = state.kelvin + ' K';
    el('kelvinVal').classList.remove('muted');
  }

  // Пока ползунок реально тащат мышью, его value нельзя переустанавливать
  // программно — Chromium из-за этого теряет "захват" курсора и перетаскивание
  // превращается в одиночные клики. Трогаем value только когда ползунок не
  // является активным (т.е. его не держат прямо сейчас).
  if (document.activeElement !== brInput) brInput.value = state.bright;
  brInput.style.setProperty('--p', state.bright + '%');
  brInput.style.setProperty('--f', state.online ? '#F5D547' : '#3A3A3E');
  if (document.activeElement !== tpInput) tpInput.value = Math.round(kelvinToPct(state.kelvin));

  renderKelvinScale();
}

// Шлём на лампу не чаще раза в 150 мс, чтобы не заспамить при перетаскивании ползунка.
// Важно: запросы к лампе идут строго по одному (не параллельно) — если
// клацать быстро, второй запрос мог уйти раньше, чем придёт ответ на первый,
// и из-за нестабильного Wi-Fi ответы иногда приходили не в том порядке, что
// отправлялись. Из-за этого на лампе в итоге применялось не то значение,
// которое было последним по факту нажато, а кнопка/статус потом "залипали"
// неверными до следующего опроса. Поэтому пока один запрос ещё выполняется,
// следующий не отправляется, а просто копится в pendingSet и уходит сразу
// после того, как предыдущий завершится.
function queueSet(partial) {
  pendingSet = Object.assign(pendingSet || {}, partial);
  if (pendingTimer || sendingSet) return;
  pendingTimer = setTimeout(flushPendingSet, 150);
}

async function flushPendingSet() {
  pendingTimer = null;
  if (!pendingSet) return;
  const toSend = pendingSet;
  pendingSet = null;
  sendingSet = true;
  try {
    await window.lampApi.setState(toSend);
  } finally {
    sendingSet = false;
    // Пока отправляли, успели накопиться новые клики — шлём их следующим шагом.
    if (pendingSet && !pendingTimer) pendingTimer = setTimeout(flushPendingSet, 0);
  }
}

el('powerBtn').addEventListener('click', () => {
  if (!state.online) return;
  state.on = !state.on;
  render();
  queueSet({ on: state.on });
});

el('br').addEventListener('input', (e) => {
  state.bright = +e.target.value;
  render();
  queueSet({ bright: state.bright });
});

// Ползунок "магнитится" к одной из 3 реальных точек: у лампы нет плавного
// перехода между ними (это два включаемых/выключаемых канала светодиодов),
// так что step=1 заставляет браузер сам прилипать к ближайшему паттерну
// при перетаскивании — ровно нужный эффект.
// Ползунок двигается плавно от 2700 до 6500K, но притягивается ("магнитится")
// к одной из 4 опорных точек, когда палец/курсор оказывается рядом с ней —
// как в оригинальном дизайне.
el('tp').addEventListener('input', (e) => {
  const rawPct = +e.target.value;
  const rawKelvin = pctToKelvin(rawPct);
  const { preset, d } = nearestPreset(rawKelvin);
  const presetPct = kelvinToPct(preset);
  let finalKelvin = rawKelvin;
  if (Math.abs(rawPct - presetPct) <= MAGNET_PCT) {
    e.target.value = Math.round(presetPct); // визуально "прилипает"
    finalKelvin = preset;
  }
  state.kelvin = finalKelvin;
  render();
  queueSet({ kelvin: state.kelvin });
});

el('openDevice').addEventListener('click', () => {
  el('view-main').classList.add('hidden');
  el('view-device').classList.remove('hidden');
  refreshDeviceScreen();
  requestAnimationFrame(reportSize);
});
el('backBtn').addEventListener('click', () => {
  el('view-device').classList.add('hidden');
  el('view-main').classList.remove('hidden');
  requestAnimationFrame(reportSize);
});

// ----- Экран настроек -----
async function refreshDeviceScreen() {
  el('fwVersion').textContent = state.fw || '—';
  el('wifiSsid').textContent = state.online ? (state.ssid || 'Подключено') : 'Нет связи';
  el('wifiIp').textContent = state.online ? (state.ip || '') : '';

  const autostart = await window.lampApi.getAutostart();
  el('autoSwitch').classList.toggle('on', autostart);
  el('autoSwitch').setAttribute('aria-pressed', String(autostart));

  const pcOn = await window.lampApi.getPcOn();
  el('pcOnSwitch').classList.toggle('on', pcOn);
  el('pcOnSwitch').setAttribute('aria-pressed', String(pcOn));

  const pcOff = await window.lampApi.getPcOff();
  el('pcOffSwitch').classList.toggle('on', pcOff);
  el('pcOffSwitch').setAttribute('aria-pressed', String(pcOff));
}

window.lampApi.getAppVersion().then((v) => { el('appVersion').textContent = v || '—'; });

let appUpdateBusy = false;
el('appUpdateBtn').addEventListener('click', async () => {
  if (appUpdateBusy) return;
  appUpdateBusy = true;
  el('appUpdateStatus').textContent = '';
  el('appUpdateBtn').textContent = 'Проверяю...';
  // Результат (найдено/не найдено/скачалось) приходит отдельным системным
  // диалогом из main.js — тут только запускаем проверку и возвращаем кнопку
  // в обычный вид, не дожидаясь результата.
  await window.lampApi.checkForAppUpdate();
  setTimeout(() => {
    el('appUpdateBtn').textContent = 'Обновление ПО';
    appUpdateBusy = false;
  }, 1200);
});

let fwBusy = false;
let fwActiveBtn = null;

// Заливаем кнопку слева направо через CSS-переменную --p (тот же приём, что
// и у ползунков громкости/яркости) и дописываем % прямо в текст кнопки.
function setBtnProgress(btn, label, percent) {
  if (typeof percent === 'number') {
    btn.textContent = `${label} ${percent}%`;
    btn.classList.add('progress');
    btn.style.setProperty('--p', percent + '%');
  } else {
    btn.textContent = label;
    btn.classList.remove('progress');
    btn.style.removeProperty('--p');
  }
}

function clearBtnProgress(btn) {
  btn.classList.remove('progress');
  btn.style.removeProperty('--p');
}

let fwStatusTimer = null;
function setFwStatus(text) {
  if (fwStatusTimer) { clearTimeout(fwStatusTimer); fwStatusTimer = null; }
  el('fwUploadStatus').textContent = text;
  if (text) fwStatusTimer = setTimeout(() => { el('fwUploadStatus').textContent = ''; }, 10000);
}

window.lampApi.onOtaStage(({ stage, percent } = {}) => {
  if (!fwActiveBtn) return;
  // Короткие подписи — кнопка узкая (половина ширины карточки), на полной
  // фразе с процентом текст просто обрежется и процента не будет видно.
  if (stage === 'downloading') setBtnProgress(fwActiveBtn, 'Скачиваю', percent);
  else if (stage === 'uploading') setBtnProgress(fwActiveBtn, 'Заливаю', percent);
  else if (stage === 'verifying') setBtnProgress(fwActiveBtn, 'Проверяю...', undefined);
});

el('fwGithubBtn').addEventListener('click', async () => {
  if (fwBusy) return;
  fwBusy = true;
  fwActiveBtn = el('fwGithubBtn');
  setFwStatus('');
  fwActiveBtn.textContent = 'Проверяю версию...';
  const r = await window.lampApi.updateFirmwareFromGithub();
  fwBusy = false;
  clearBtnProgress(fwActiveBtn);
  fwActiveBtn.textContent = 'Обновить';
  fwActiveBtn = null;
  if (r.ok && r.upToDate) {
    setFwStatus(`На лампе уже последняя версия (${r.version})`);
  } else if (r.ok) {
    setFwStatus(`Готово — залита версия ${r.version}, лампа перезагружается`);
    el('fwVersion').textContent = r.version;
  } else {
    setFwStatus('Не получилось: ' + (r.error || 'неизвестная ошибка'));
  }
});

el('fwUploadBtn').addEventListener('click', async () => {
  if (fwBusy) return;
  fwBusy = true;
  fwActiveBtn = el('fwUploadBtn');
  setFwStatus('');
  fwActiveBtn.textContent = 'Открываю выбор файла...';
  const r = await window.lampApi.uploadFirmware();
  fwBusy = false;
  clearBtnProgress(fwActiveBtn);
  fwActiveBtn.textContent = 'Выбрать файл';
  fwActiveBtn = null;
  if (r.canceled) return;
  if (r.ok) {
    setFwStatus('Готово — лампа перезагружается с новой прошивкой');
  } else {
    setFwStatus('Не получилось: ' + (r.error || 'неизвестная ошибка'));
  }
});

el('pcOnSwitch').addEventListener('click', async () => {
  const next = !el('pcOnSwitch').classList.contains('on');
  await window.lampApi.setPcOn(next);
  el('pcOnSwitch').classList.toggle('on', next);
  el('pcOnSwitch').setAttribute('aria-pressed', String(next));
});

el('pcOffSwitch').addEventListener('click', async () => {
  const next = !el('pcOffSwitch').classList.contains('on');
  await window.lampApi.setPcOff(next);
  el('pcOffSwitch').classList.toggle('on', next);
  el('pcOffSwitch').setAttribute('aria-pressed', String(next));
});

el('autoSwitch').addEventListener('click', async () => {
  const cur = el('autoSwitch').classList.contains('on');
  const next = await window.lampApi.setAutostart(!cur);
  el('autoSwitch').classList.toggle('on', next);
  el('autoSwitch').setAttribute('aria-pressed', String(next));
});


// Ни отвязка от HomeKit, ни смена сети лампы не делаются по сети — это
// физические действия прямо на лампе (так устроена прошивка). Вместо
// немой кнопки показываем, что именно нужно сделать.
const HELP_CONTENT = {
  unlink: {
    title: 'Как отвязать от «Дома»',
    steps: [
      'Подойди к лампе.',
      'Зажми обе сенсорные кнопки одновременно и держи 10 секунд.',
      'Лампа отвяжется от Apple «Дом» — после этого её можно добавить заново как новое устройство.'
    ]
  },
  network: {
    title: 'Как сменить сеть',
    steps: [
      'На лампе зажми и держи кнопку 2 (справа) 10 секунд — лампа поднимет свою точку доступа «Torsher-Setup».',
      'На телефоне или компьютере подключись к Wi-Fi «Torsher-Setup».',
      'Открой в браузере 192.168.4.1 — откроется страница лампы со списком доступных сетей.',
      'Выбери нужную сеть, введи пароль и сохрани — лампа перезагрузится уже в новой сети и программа сама найдёт её там.'
    ]
  }
};
function showHelp(key) {
  const info = HELP_CONTENT[key];
  el('helpTitle').textContent = info.title;
  el('helpSteps').innerHTML = info.steps.map((s) => `<li>${s}</li>`).join('');
  el('view-device').classList.add('hidden');
  el('view-help').classList.remove('hidden');
  requestAnimationFrame(reportSize);
}
el('unlinkBtn').addEventListener('click', () => showHelp('unlink'));
el('changeNetBtn').addEventListener('click', () => showHelp('network'));
el('helpBackBtn').addEventListener('click', () => {
  el('view-help').classList.add('hidden');
  el('view-device').classList.remove('hidden');
  requestAnimationFrame(reportSize);
});

// ----- Получение статуса от лампы -----
window.lampApi.onStatus((status) => {
  if (status) {
    state.online = true;
    state.on = status.on;
    state.bright = status.bright;
    state.kelvin = status.kelvin || state.kelvin;
    state.fw = status.fw || state.fw;
    state.ip = status.ip || status.ip;
    state.ssid = status.ssid || state.ssid;
  } else {
    state.online = false;
  }
  render();
});

// ----- Высота окна под реальный контент -----
// Окно не заводится на фиксированную высоту: то, что видно (главный экран
// или экран настроек с раскрытыми блоками), каждый раз измеряется и окно
// подгоняется под него, иначе снизу/сверху остаётся пустое место.
const DRAG_H = 18;
let lastReportedH = 0;
function reportSize() {
  // scrollHeight — это полная высота содержимого, независимо от того,
  // влезает ли оно в текущий размер окна (getBoundingClientRect может
  // показать меньше и обрезать контент, если окно ещё не подросло).
  const h = Math.ceil(el('root').scrollHeight) + DRAG_H;
  if (Math.abs(h - lastReportedH) < 2) return;
  lastReportedH = h;
  window.lampApi.resizeWindow(h);
}
new ResizeObserver(() => reportSize()).observe(el('root'));
window.addEventListener('DOMContentLoaded', reportSize);

render();
reportSize();
