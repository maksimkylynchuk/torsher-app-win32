// Логика окна. Повторяет состояния из дизайна: онлайн+вкл, онлайн+выкл, офлайн.

// Непрерывная шкала 2700..6500K (как в прошивке: тёплый/холодный каналы
// плавно смешиваются). 4 точки на шкале — ориентиры с "магнитом": когда
// тащишь ползунок близко к одной из них, он к ней прилипает.
const KELVIN_MIN = 2700, KELVIN_MAX = 6500;
const KELVIN_PRESETS = [2700, 3500, 4500, 6500];
const KELVIN_LABELS = ['2700K', '3500K', '4500K', '6500K'];
// Точки на шкале стоят не по реальному значению в кельвинах, а на равном
// расстоянии друг от друга (0%, 33.33%, 66.67%, 100%) — так попросили
// визуально выровнять подписи. Чтобы магнит ползунка всегда срабатывал
// ровно под точкой/подписью (а не где-то сбоку), kelvinToPct/pctToKelvin
// ниже переведены на кусочно-линейное отображение по этим же точкам:
// внутри каждого отрезка между соседними пресетами значение в кельвинах
// меняется линейно, но положение на шкале (в %) считается от равных долей,
// а не от реальных кельвинов.
const KELVIN_POS = [0, 100 / 3, 200 / 3, 100];
// Магнита при перетаскивании больше нет (мешал точному контролю — см.
// комментарий у обработчика 'input' ниже): к опорной точке теперь попадают
// кликом по подписи под шкалой, а не "доворотом" ползунка.

let state = { online: false, on: false, bright: 75, kelvin: 4500, fw: null };
let pendingSet = null, pendingTimer = null, sendingSet = false;
// Раньше render() решал "ползунок сейчас тащат?" по document.activeElement —
// но ползунок остаётся "в фокусе" и просто после одного клика/отпускания,
// без реального перетаскивания. Из-за этого, стоило хоть раз кликнуть по
// нему, render() больше НИКОГДА не обновлял его позицию (например, когда
// температуру меняют не из программы, а через HomeKit/Siri) — обновлялся
// только текст рядом, а сам кружок замирал навсегда. Настоящее состояние
// "держат ли ползунок" отслеживаем явно, по pointerdown/pointerup.
let brDragging = false, tpDragging = false;

const el = (id) => document.getElementById(id);

function kelvinToPct(k) {
  k = Math.min(KELVIN_MAX, Math.max(KELVIN_MIN, k));
  let i = 0;
  while (i < KELVIN_PRESETS.length - 2 && k > KELVIN_PRESETS[i + 1]) i++;
  const t = (k - KELVIN_PRESETS[i]) / (KELVIN_PRESETS[i + 1] - KELVIN_PRESETS[i]);
  return KELVIN_POS[i] + t * (KELVIN_POS[i + 1] - KELVIN_POS[i]);
}
function pctToKelvin(p) {
  p = Math.min(100, Math.max(0, p));
  let i = 0;
  while (i < KELVIN_POS.length - 2 && p > KELVIN_POS[i + 1]) i++;
  const t = (p - KELVIN_POS[i]) / (KELVIN_POS[i + 1] - KELVIN_POS[i]);
  return Math.round(KELVIN_PRESETS[i] + t * (KELVIN_PRESETS[i + 1] - KELVIN_PRESETS[i]));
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
  // Реальный размер кружка-ползунка — 18px (см. input[type=range]::...-thumb
  // в style.css), то есть половина — 9px, а не 15. Со старым числом 15px
  // точки на шкале были смещены относительно того места, где ползунок
  // реально магнитится — особенно заметно у краёв (2700K/6500K), где ошибка
  // в 6px не компенсируется, в отличие от середины шкалы.
  const centers = KELVIN_PRESETS.map((k) => `calc(9px + (100% - 18px) * ${kelvinToPct(k) / 100})`);

  for (let i = 0; i < 4; i++) {
    const dot = document.createElement('span');
    dot.className = 'kelvin-dot';
    dot.style.left = centers[i];
    // Активная точка/подпись красится ярко только пока лампа в сети —
    // иначе шкала выглядит рабочей, хотя ползунок на самом деле неактивен
    // (как и text в #kelvinVal, который в это время тоже уходит в "—").
    const active = i === idx && state.online;
    dot.style.background = active ? 'transparent' : 'rgba(11,11,12,0.5)';
    dotsWrap.appendChild(dot);

    const tick = document.createElement('span');
    tick.className = 'kelvin-tick';
    tick.style.left = centers[i];
    tick.style.background = active ? '#F4F4F5' : 'var(--line)';
    labelsWrap.appendChild(tick);

    const label = document.createElement('span');
    label.className = 'kelvin-text';
    label.textContent = KELVIN_LABELS[i];
    label.style.color = active ? 'var(--text)' : 'var(--muted)';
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
    // Клик по подписи — ползунок прыгает прямо на эту точку (вместо
    // магнита при перетаскивании, который попросили убрать: мешал точно
    // попасть между точками).
    const presetKelvin = KELVIN_PRESETS[i];
    label.addEventListener('click', () => {
      el('tp').value = Math.round(kelvinToPct(presetKelvin));
      state.kelvin = presetKelvin;
      kelvinGuardUntil = Date.now() + 1500;
      render();
      queueSet({ kelvin: state.kelvin });
    });
    labelsWrap.appendChild(label);
  }
}

function render() {
  const icon = el('lampIcon'), stroke = el('lampIconStroke'), dot = el('statusDot');
  const powerBtn = el('powerBtn'), powerLabel = el('powerLabel'), card = el('mainCard');
  const brInput = el('br'), tpInput = el('tp');

  icon.classList.toggle('on', state.online && state.on);
  stroke.setAttribute('fill', state.online ? '#F5D547' : '#8D8D93');
  dot.classList.toggle('online', state.online);
  dot.setAttribute('aria-label', state.online ? 'В сети' : 'Не в сети');
  dot.title = state.online ? 'В сети' : 'Не в сети';

  card.classList.toggle('dim', state.online && !state.on);

  powerBtn.classList.remove('on', 'off', 'offline');
  // Раньше ползунки были неактивны, только если лампа совсем офлайн — а
  // когда лампа просто ВЫКЛЮЧЕНА (но на связи), карточка лишь тускнела
  // (.dim), а сами ползунки оставались живыми: потянул за яркость/теплоту
  // при выключенной лампе — она включалась сама, что было неожиданно.
  // Теперь ползунки неактивны и когда лампа выключена тоже — сначала
  // включи лампу, потом настраивай яркость/теплоту.
  brInput.disabled = tpInput.disabled = !state.online || !state.on;

  // Лампа офлайн — заливать на неё прошивку (с GitHub или вручную файлом)
  // или даже проверять обновление бессмысленно: всё равно упрётся в
  // connect timeout, а до этого успевает мигнуть "скачивается 1%" —
  // выглядит как баг. Поэтому обе кнопки просто неактивны, пока нет связи.
  const fwGithubBtn = el('fwGithubBtn'), fwUploadBtnEl = el('fwUploadBtn');
  if (!fwBusy) { fwGithubBtn.disabled = fwUploadBtnEl.disabled = !state.online; }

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
    el('brightVal').classList.toggle('muted', !state.on);
    el('kelvinVal').textContent = state.kelvin + ' K';
    el('kelvinVal').classList.toggle('muted', !state.on);
  }

  // Пока ползунок реально тащат мышью, его value нельзя переустанавливать
  // программно — Chromium из-за этого теряет "захват" курсора и перетаскивание
  // превращается в одиночные клики. Трогаем value только когда ползунок не
  // является активным (т.е. его не держат прямо сейчас).
  // Та же защита, что и для value чуть выше: --p красит жёлтую полоску
  // заливки под ползунком. Раньше она обновлялась от state.bright всегда,
  // даже пока ползунок реально тащат — а поскольку опрос статуса идёт
  // каждую секунду и может на мгновение вернуть ещё не применившееся старое
  // значение, полоска заливки дёргалась назад-вперёд отдельно от самого
  // кружка (который Chromium не трогает, пока его держат). Теперь полоска
  // тоже замирает на время перетаскивания и не дёргается.
  if (!brDragging) {
    brInput.value = state.bright;
    brInput.style.setProperty('--p', state.bright + '%');
  }
  brInput.style.setProperty('--f', (state.online && state.on) ? '#F5D547' : '#3A3A3E');
  if (!tpDragging) tpInput.value = Math.round(kelvinToPct(state.kelvin));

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

let onGuardUntil = 0; // пока не истекло — не даём опросу статуса перетирать state.on
// Та же защита нужна была и ползункам: опрос статуса идёт раз в секунду и
// может застать лампу ещё за применением только что отправленной команды —
// тогда он на долю секунды возвращал ползунок на старое значение, и было
// видно некрасивый "прыжок туда-обратно". До этого защищали только во
// время самого перетаскивания (tpDragging/brDragging) — но один клик по
// шкале тоже шлёт команду и тоже попадал в это окно уже ПОСЛЕ отпускания.
let kelvinGuardUntil = 0, brightGuardUntil = 0;

el('powerBtn').addEventListener('click', () => {
  if (!state.online) return;
  state.on = !state.on;
  onGuardUntil = Date.now() + 1500; // см. onStatus ниже: та же причина мигания, что и у ползунка
  render();
  queueSet({ on: state.on });
});

el('br').addEventListener('pointerdown', () => { brDragging = true; });
el('tp').addEventListener('pointerdown', () => { tpDragging = true; });
// На отпускание (или отмену — например, курсор ушёл с окна во время
// перетаскивания) слушаем на всём window, а не только на самом ползунке:
// отпустить кнопку мыши можно и за пределами элемента.
window.addEventListener('pointerup', () => {
  brDragging = false;
  if (tpDragging) {
    tpDragging = false;
    // Магнит сам по себе ничего не переставляет во время перетаскивания
    // (см. ниже) — ползунок визуально "доезжает" до примагниченной точки
    // только сейчас, в момент отпускания, одним движением.
    el('tp').value = Math.round(kelvinToPct(state.kelvin));
  }
});
window.addEventListener('pointercancel', () => { brDragging = false; tpDragging = false; });

el('br').addEventListener('input', (e) => {
  state.bright = +e.target.value;
  brightGuardUntil = Date.now() + 1500;
  render();
  // render() намеренно не трогает --p, пока ползунок в фокусе (см. комментарий
  // там) — это защита от того, что опрос статуса собьёт полоску во время
  // перетаскивания. Но из-за этого полоска переставала двигаться и во время
  // самого перетаскивания тоже — обновляем её здесь напрямую, по живому
  // движению мышки, а не через render().
  e.target.style.setProperty('--p', state.bright + '%');
  queueSet({ bright: state.bright });
});

// Магнит при перетаскивании убирали совсем (мешал точному контролю), но
// без него почти невозможно попасть РОВНО на 3500/4500 — у них, в отличие
// от краёв шкалы (2700/6500), нет физического упора, который помогал бы
// остановиться именно там. Возвращаем магнит, но маленький — границы
// сильно уже, чем были, просто чтобы точку можно было нащупать, не отбирая
// контроль на промежутке между точками. Точный прыжок на точку по-прежнему
// доступен и напрямую — кликом по её подписи под шкалой.
const KELVIN_SNAP = 15; // кельвинов в каждую сторону от опорной точки
el('tp').addEventListener('input', (e) => {
  const rawPct = +e.target.value;
  const rawKelvin = pctToKelvin(rawPct);
  let snapped = rawKelvin;
  for (const p of KELVIN_PRESETS) {
    if (Math.abs(rawKelvin - p) <= KELVIN_SNAP) { snapped = p; break; }
  }
  // Значение ползунка (e.target.value) здесь НЕ трогаем, даже если точка
  // примагнитила — перестановка value во время самого перетаскивания и
  // давала ощутимую заминку при быстром движении туда-сюда. Ползунок
  // визуально доезжает до точки уже после отпускания (см. pointerup выше).
  state.kelvin = snapped;
  kelvinGuardUntil = Date.now() + 1500;
  render();
  queueSet({ kelvin: state.kelvin });
});

el('lampIcon').addEventListener('click', () => {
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

  const autostart = await window.lampApi.getAutostart();
  el('autoSwitch').classList.toggle('on', autostart);
  el('autoSwitch').setAttribute('aria-pressed', String(autostart));

  const pcOn = await window.lampApi.getPcOn();
  el('pcOnSwitch').classList.toggle('on', pcOn);
  el('pcOnSwitch').setAttribute('aria-pressed', String(pcOn));

  const pcOff = await window.lampApi.getPcOff();
  el('pcOffSwitch').classList.toggle('on', pcOff);
  el('pcOffSwitch').setAttribute('aria-pressed', String(pcOff));

  loadDeviceHomeKitQr();
}

// Версия ПО обычно живёт в своей строке (#appVersion), но пока идёт
// проверка/скачивание обновления, туда же временно пишется статус
// ("Проверяю...", "У вас уже последняя версия" и т.п.) вместо номера —
// отдельной строки под версией больше нет. Сам номер версии запоминаем
// отдельно, чтобы вернуть его на место, когда статус исчезнет.
let appVersionReal = '—';
let appVersionStatusTimer = null;
function setAppVersionStatus(text, revertAfterMs) {
  if (appVersionStatusTimer) { clearTimeout(appVersionStatusTimer); appVersionStatusTimer = null; }
  el('appVersion').textContent = text || appVersionReal;
  if (text && revertAfterMs) {
    appVersionStatusTimer = setTimeout(() => { el('appVersion').textContent = appVersionReal; }, revertAfterMs);
  }
}
window.lampApi.getAppVersion().then((v) => {
  appVersionReal = v || '—';
  if (!appVersionStatusTimer) el('appVersion').textContent = appVersionReal;
});

// Раньше каждый шаг обновления программы (найдено/скачиваю/готово) всплывал
// отдельным системным окном Windows поверх всего экрана — лишние окна и
// подтверждения, плюс это внезапно всплывало само по себе при тихой фоновой
// проверке. Теперь весь прогресс — прямо в этой кнопке и в строке версии,
// без единого системного диалога; "перезапустить и установить" — тоже
// просто повторное нажатие на ту же кнопку, когда она станет готова.
// Кнопка в покое — просто квадратная иконка (см. .btn-sq в style.css), как и
// у прошивки: сохраняем исходную разметку иконки, чтобы вернуть её после
// busy-состояния, когда показываем текст (во время проверки/скачивания, у
// иконки на 40px текст всё равно не влезет — на время статуса кнопка как
// fwUploadBtn раздвигается классом .busy).
const appUpdateIconHtml = el('appUpdateBtn').innerHTML;
let appUpdateBusy = false;
let appUpdateReadyToInstall = false;

function setAppUpdateBtnIcon() {
  const btn = el('appUpdateBtn');
  clearBtnProgress(btn);
  btn.classList.remove('busy');
  btn.innerHTML = appUpdateIconHtml;
}
function setAppUpdateBtnText(text) {
  const btn = el('appUpdateBtn');
  btn.classList.add('busy');
  btn.textContent = text;
}

el('appUpdateBtn').addEventListener('click', async () => {
  if (appUpdateReadyToInstall) {
    window.lampApi.installAppUpdate();
    return;
  }
  if (appUpdateBusy) return;
  appUpdateBusy = true;
  setAppVersionStatus('Проверяю...');
  setAppUpdateBtnText('Проверяю...');
  await window.lampApi.checkForAppUpdate();
});

window.lampApi.onAppUpdateStage((s = {}) => {
  const btn = el('appUpdateBtn');
  if (s.stage === 'checking') {
    appUpdateBusy = true;
    setAppUpdateBtnText('Проверяю...');
    setAppVersionStatus('Проверяю...');
  } else if (s.stage === 'not-packaged') {
    appUpdateBusy = false;
    setAppUpdateBtnIcon();
    setAppVersionStatus('Доступно только в установленной версии', 4000);
  } else if (s.stage === 'not-available') {
    appUpdateBusy = false;
    setAppUpdateBtnIcon();
    setAppVersionStatus('У вас уже последняя версия', 4000);
  } else if (s.stage === 'error') {
    appUpdateBusy = false;
    setAppUpdateBtnIcon();
    setAppVersionStatus('Не получилось: ' + (s.error || 'неизвестная ошибка'), 4000);
  } else if (s.stage === 'downloading') {
    appUpdateBusy = true;
    btn.classList.add('busy');
    setBtnProgress(btn, 'Скачиваю', typeof s.percent === 'number' ? s.percent : undefined);
    setAppVersionStatus(s.version ? ('Версия ' + s.version) : 'Скачиваю...');
  } else if (s.stage === 'ready') {
    appUpdateBusy = false;
    appUpdateReadyToInstall = true;
    clearBtnProgress(btn);
    setAppUpdateBtnText('Перезапустить и установить');
    setAppVersionStatus(s.version ? ('Готово — версия ' + s.version) : 'Готово', 4000);
  }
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

// Версия прошивки (#fwVersion) точно так же временно уступает место статусу
// ("Готово — залита версия X", "Не получилось: ..." и т.п.), а не пишет его
// отдельной строкой снизу — после паузы текст возвращается к номеру версии.
let fwStatusTimer = null;
function setFwStatus(text) {
  if (fwStatusTimer) { clearTimeout(fwStatusTimer); fwStatusTimer = null; }
  el('fwVersion').textContent = text || (state.fw || '—');
  if (text) fwStatusTimer = setTimeout(() => { el('fwVersion').textContent = state.fw || '—'; }, 10000);
}

window.lampApi.onOtaStage(({ stage, percent } = {}) => {
  if (!fwActiveBtn) return;
  // Короткие подписи — кнопка узкая (половина ширины карточки), на полной
  // фразе с процентом текст просто обрежется и процента не будет видно.
  if (stage === 'downloading') setBtnProgress(fwActiveBtn, 'Скачиваю', percent);
  else if (stage === 'uploading') setBtnProgress(fwActiveBtn, 'Заливаю', percent);
  else if (stage === 'verifying') setBtnProgress(fwActiveBtn, 'Проверяю...', undefined);
});

// fwGithubBtn — тоже просто квадратная иконка в покое (см. комментарий у
// fwUploadIconHtml чуть ниже): сохраняем её разметку, чтобы вернуть после
// busy-текста с процентом, который иконка 40px сама по себе не показывает.
const fwGithubIconHtml = el('fwGithubBtn').innerHTML;

el('fwGithubBtn').addEventListener('click', async () => {
  if (fwBusy || !state.online) return;
  fwBusy = true;
  fwActiveBtn = el('fwGithubBtn');
  fwActiveBtn.classList.add('busy');
  setFwStatus('');
  fwActiveBtn.textContent = 'Проверяю версию...';
  const r = await window.lampApi.updateFirmwareFromGithub();
  fwBusy = false;
  clearBtnProgress(fwActiveBtn);
  fwActiveBtn.classList.remove('busy');
  fwActiveBtn.innerHTML = fwGithubIconHtml;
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

// fwUploadBtn обычно — просто квадратная иконка (см. .btn-sq в style.css), а
// не текстовая кнопка. Пока идёт выбор файла/заливка, ей нужно показать текст
// с процентом — сохраняем исходную разметку иконки здесь один раз, чтобы
// вернуть её на место после, не руками собирая SVG заново.
const fwUploadIconHtml = el('fwUploadBtn').innerHTML;

el('fwUploadBtn').addEventListener('click', async () => {
  if (fwBusy || !state.online) return;
  fwBusy = true;
  fwActiveBtn = el('fwUploadBtn');
  fwActiveBtn.classList.add('busy');
  setFwStatus('');
  fwActiveBtn.textContent = 'Открываю...';
  const r = await window.lampApi.uploadFirmware();
  fwBusy = false;
  clearBtnProgress(fwActiveBtn);
  fwActiveBtn.classList.remove('busy');
  fwActiveBtn.innerHTML = fwUploadIconHtml;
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


// Если на компьютере нет Wi-Fi-адаптера вовсе (редко, но бывает на десктопах
// без встроенного модуля) — автопоиск точки доступа невозможен, показываем
// инструкцию для телефона вместо автоматического мастера.
const HELP_CONTENT = {
  network: {
    title: 'Настройка с телефона',
    steps: [
      'На лампе зажми и держи кнопку 2 (справа) 10 секунд — лампа поднимет свою точку доступа «Torsher-Setup».',
      'На телефоне подключись к Wi-Fi «Torsher-Setup» (пароль: torsher123).',
      'Откроется страница лампы со списком доступных сетей — выбери нужную и введи пароль.',
      'Лампа перезагрузится уже в новой сети, и программа сама найдёт её там.'
    ]
  }
};
function showHelp(key) {
  const info = HELP_CONTENT[key];
  el('helpTitle').textContent = info.title;
  el('helpSteps').innerHTML = info.steps.map((s) => `<li>${s}</li>`).join('');
  // Раньше тут прятался только view-device — но showHelp() вызывается и прямо
  // из мастера настройки (когда нет Wi-Fi адаптера), с экрана view-setup1, и
  // этот экран так и оставался видимым под подсказкой: два заголовка со
  // своими стрелками "назад" одновременно. showSetupView() прячет вообще все
  // экраны мастера разом, какой бы из них ни был открыт до этого.
  showSetupView('view-help');
}
el('helpBackBtn').addEventListener('click', () => {
  el('view-help').classList.add('hidden');
  el('view-device').classList.remove('hidden');
  requestAnimationFrame(reportSize);
});

// ===== Мастер настройки Wi-Fi (лампа не привязана ни к одной сети) =====
function showSetupView(name) {
  ['view-main', 'view-device', 'view-help', 'view-setup1', 'view-setup2', 'view-setup3'].forEach((id) => {
    el(id).classList.toggle('hidden', id !== name);
  });
  requestAnimationFrame(reportSize);
}

let setupPollTimer = null;
function stopSetupPoll() { if (setupPollTimer) { clearTimeout(setupPollTimer); setupPollTimer = null; } }

function setSetup1Found(found) {
  el('spinWrap').classList.toggle('found', found);
  el('spinWrap').querySelector('.found-ring').style.display = found ? '' : 'none';
  el('searchGlyph').style.display = found ? 'none' : '';
  el('foundGlyph').style.display = found ? '' : 'none';
  el('s1Title').textContent = found ? 'Лампа найдена' : 'Ищем лампу рядом';
  el('s1Sub').innerHTML = found
    ? 'Torsher-Setup · подключено'
    : 'Включи торшер и подожди подключения.<br>Без знакомой сети он сам раздаёт<br>Wi-Fi «Torsher-Setup».';
  el('s1Continue').classList.toggle('hidden', !found);
}

async function runSetup1({ fresh = false } = {}) {
  setSetup1Found(false);
  showSetupView('view-setup1');
  stopSetupPoll();
  if (fresh) await window.lampApi.wifiResetSearch();

  // Раньше при отсутствии Wi-Fi адаптера мастер переключался на отдельный
  // экран "Настройка с телефона" (showHelp) — а проверка hasAdapter() иногда
  // ошибочно решала, что адаптера нет (например, пока Windows как раз
  // переключает сеть), и экран "Ищем лампу рядом" подменялся инструкцией
  // прямо посреди работающего мастера, да ещё и накладывался на него. Теперь
  // при любой проблеме с адаптером просто пишем об этом тут же, под
  // спиннером, и продолжаем пробовать — без переключения экрана.
  const hasAdapter = await window.lampApi.wifiHasAdapter();
  if (!hasAdapter) {
    el('s1Sub').innerHTML = 'Включи торшер и подожди подключения.<br>' +
      '<span style="opacity:.6">не найден Wi-Fi адаптер компьютера</span>';
  }

  const tryOnce = async () => {
    // Одна попытка (поднять профиль, подключиться, дождаться) может занимать
    // десятки секунд, особенно если служба Wi-Fi на компьютере отвечает не
    // сразу — а текст под спиннером до сих пор всё это время не менялся,
    // выглядело так, будто программа зависла, хотя она просто ещё не
    // закончила текущую попытку. Теперь сразу видно, что идёт попытка.
    el('s1Sub').innerHTML = 'Включи торшер и подожди подключения.<br>' +
      '<span style="opacity:.6">подключаемся к Torsher-Setup…</span>';
    try {
      const r = await window.lampApi.wifiStartSearch();
      if (r.ok) { setSetup1Found(true); return; }
      if (r.reason === 'no-adapter') {
        el('s1Sub').innerHTML = 'Включи торшер и подожди подключения.<br>' +
          '<span style="opacity:.6">не найден Wi-Fi адаптер компьютера</span>';
        setupPollTimer = setTimeout(tryOnce, 3000);
        return;
      }
      // Найденная настоящая причина "вечного поиска": без включённых служб
      // геолокации Windows не даёт НИ ОДНОЙ программе без админ-прав узнать,
      // к какой Wi-Fi сети подключён компьютер (ошибка WlanQueryInterface) —
      // поэтому вместо расплывчатой ошибки сразу говорим, что включить, и
      // даём кнопку, открывающую нужную страницу параметров Windows.
      if (r.reason === 'location-blocked') {
        el('s1Sub').innerHTML = 'Включи службы геолокации в Windows —<br>' +
          'без них Windows не даёт программе видеть<br>Wi-Fi сети.<br>' +
          '<a href="#" id="s1LocationLink" style="color:var(--accent)">Открыть параметры Windows</a>';
        const link = el('s1LocationLink');
        if (link) link.addEventListener('click', (e) => {
          e.preventDefault();
          window.lampApi.wifiOpenLocationSettings();
        });
        setupPollTimer = setTimeout(tryOnce, 3000);
        return;
      }
      // Было видно только вечный спиннер "Ищем лампу рядом" без единой зацепки,
      // на чём именно застряло — reason/error из startSearch() теперь выводится
      // прямо под спиннером, чтобы было понятно, где конкретно затык (не нашли
      // точку доступа, Windows не даёт подключиться и т.д.), а не гадать.
      el('s1Sub').innerHTML = 'Включи торшер и подожди подключения.<br>' +
        '<span style="opacity:.6">' + (r.reason || '?') + (r.error ? (': ' + String(r.error).slice(0, 140)) : '') + '</span>';
    } catch (e) {
      console.error('[Мастер Wi-Fi] ошибка при попытке поиска, пробуем ещё раз:', e);
      el('s1Sub').innerHTML = 'Включи торшер и подожди подключения.<br>' +
        '<span style="opacity:.6">ошибка: ' + String(e && e.message || e).slice(0, 140) + '</span>';
    }
    // Лампа ещё не подняла точку доступа (например, не включена/не нажали
    // кнопку), либо сама попытка поиска споткнулась об ошибку — в обоих
    // случаях пробуем ещё раз, пока пользователь не уйдёт с экрана, а не
    // замираем молча на "Ищем лампу рядом".
    setupPollTimer = setTimeout(tryOnce, 3000);
  };
  tryOnce();
}

el('setup1BackBtn').addEventListener('click', () => { stopSetupPoll(); showSetupView('view-device'); });
el('s1ContinueBtn').addEventListener('click', (e) => { e.preventDefault(); stopSetupPoll(); runSetup2(); });

// ----- Шаг 2: список сетей -----
let currentNets = [];
let openNet = null;

function renderNets() {
  const wrap = el('netsScroll');
  wrap.innerHTML = '';
  currentNets.forEach((n) => {
    const item = document.createElement('div');
    item.className = 'net-item' + (openNet === n.ssid ? ' open' : '');
    const bars = (() => {
      const lvl = n.signal >= 70 ? 3 : n.signal >= 35 ? 2 : 1;
      const bar = (k) => lvl >= k ? 'var(--text)' : 'var(--line)';
      return `<svg role="img" aria-label="Сигнал" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke-width="2.2" stroke-linecap="round">
        <path d="M2 8.5a15 15 0 0 1 20 0" stroke="${bar(3)}"></path>
        <path d="M5 12.5a10 10 0 0 1 14 0" stroke="${bar(2)}"></path>
        <path d="M8.5 16a5 5 0 0 1 7 0" stroke="${bar(1)}"></path>
        <circle cx="12" cy="19.5" r="1.2" fill="${bar(1)}" stroke="none"></circle></svg>`;
    })();
    item.innerHTML = `
      <button class="net-btn" data-ssid="${n.ssid}"><span>${n.ssid}</span>${bars}</button>
      ${openNet === n.ssid ? `<div class="net-expand">
        <input type="password" placeholder="Пароль Wi-Fi от «${n.ssid}»" id="pwInput">
        <a class="cta" href="#" id="connectBtn" style="height:48px;margin-top:4px">Подключить</a>
      </div>` : ''}`;
    wrap.appendChild(item);
  });

  wrap.querySelectorAll('.net-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ssid = btn.getAttribute('data-ssid');
      openNet = openNet === ssid ? null : ssid;
      renderNets();
    });
  });
  const connectBtn = el('connectBtn');
  if (connectBtn) {
    connectBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      const ssid = openNet;
      const pwd = el('pwInput').value;
      connectBtn.textContent = 'Подключаю...';
      const r = await window.lampApi.wifiConnectHome(ssid, pwd);
      if (r.ok) { runSetup3(); }
      else { connectBtn.textContent = 'Не получилось, попробовать ещё раз'; }
    });
  }
  updateNetsFade();
}

function updateNetsFade() {
  const el2 = el('netsScroll');
  const top = el2.scrollTop > 2;
  const bottom = (el2.scrollHeight - el2.scrollTop - el2.clientHeight) > 2;
  el('netsFadeTop').classList.toggle('show', top);
  el('netsFadeBottom').classList.toggle('show', bottom);
}
el('netsScroll').addEventListener('scroll', updateNetsFade);
new ResizeObserver(updateNetsFade).observe(el('netsScroll'));

async function loadNets() {
  el('netsRefreshBtn').textContent = '...';
  currentNets = await window.lampApi.wifiListNetworks();
  el('netsRefreshBtn').textContent = 'Обновить';
  renderNets();
}

function runSetup2() {
  showSetupView('view-setup2');
  openNet = null;
  loadNets();
}
el('setup2BackBtn').addEventListener('click', () => runSetup1());
el('netsRefreshBtn').addEventListener('click', loadNets);
el('skipNetBtn').addEventListener('click', async () => {
  await window.lampApi.wifiContinueWithoutNetwork();
  showSetupView('view-main');
});

// ----- Шаг 3: готово + HomeKit -----
async function runSetup3() {
  showSetupView('view-setup3');
  el('hkDigits').innerHTML = '<span>—</span><span>—</span><span>—</span>';
  el('hkQr').innerHTML = '';
  // Шаг 3 открывается сразу же, как только лампа перезагрузилась в домашнюю
  // сеть — в этот самый момент она может ещё не успеть поднять HomeKit
  // (тот же самый QR в "Настройках", открытых позже отдельно, к тому времени
  // уже показывается нормально — значит дело не в прошивке, а именно в этой
  // гонке на шаге 3). Поэтому вместо одной попытки — несколько, с паузой.
  for (let i = 0; i < 8; i++) {
    const qr = await window.lampApi.getHomeKitQr();
    if (qr) {
      const parts = qr.code.split('-');
      el('hkDigits').innerHTML = parts.map((p) => `<span>${p}</span>`).join('');
      el('hkQr').innerHTML = qr.svg;
      return;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}
el('s3DoneBtn').addEventListener('click', (e) => { e.preventDefault(); showSetupView('view-main'); });

// ----- HomeKit-код в настройках (для повторного добавления в «Дом») -----
// Код HomeKit — 8 цифр (обычно печатается как XXX-XX-XXX), но на этом
// экране показываем их двумя ровными блоками по 4 цифры с тире между ними
// (см. .hk-digits-pair в style.css) — так попросили сделать визуально.
async function loadDeviceHomeKitQr() {
  const qr = await window.lampApi.getHomeKitQr();
  if (!qr) return;
  const digits = qr.code.replace(/-/g, '');
  const dash = '<span class="hk-dash" aria-hidden="true"><svg width="10" height="10" viewBox="0 0 10 10"><rect x="0.9" y="4.1" width="8.2" height="1.8" rx="0.9" fill="currentColor"></rect></svg></span>';
  el('deviceHkDigits').innerHTML = `<span>${digits.slice(0, 4)}</span>${dash}<span>${digits.slice(4, 8)}</span>`;
  el('deviceHkQr').innerHTML = qr.svg;
}

// ----- Получение статуса от лампы -----
window.lampApi.onStatus((status) => {
  if (status) {
    state.online = true;
    // Быстрые два клика вкл/выкл: опрос статуса идёт раз в секунду и может
    // вернуть ещё не применившееся на лампе значение — кнопка из-за этого
    // мигала (жёлтая-серая-жёлтая) при частых нажатиях. Как и с ползунком,
    // короткое время после клика не даём серверному значению перетирать то,
    // что только что нажали сами, пока лампа не подтвердит именно его.
    if (Date.now() > onGuardUntil || status.on === state.on) state.on = status.on;
    if (Date.now() > brightGuardUntil) state.bright = status.bright;
    if (Date.now() > kelvinGuardUntil) state.kelvin = status.kelvin || state.kelvin;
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
