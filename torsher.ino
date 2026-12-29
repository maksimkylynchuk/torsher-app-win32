/*
  Умный торшер: ESP32-C3 SuperMini + 2x TTP223 + HomeSpan (HomeKit)
  ------------------------------------------------------
  Что умеет:
   - Apple «Дом» / HomePod / Siri: главная плитка — вкл/выкл + плавная яркость
     плюс 3 отдельные плитки-кнопки внутри того же устройства: Тёплый / Смешанный / Холодный
   - Кнопка 1 (сенсор): тап когда выкл = включить
                        тап когда вкл  = ярче по кругу 25 > 50 > 75 > 100 > 25 %
                        удержание      = выключить
                        удержание 5 сек = ОБНОВИТЬ ПРОШИВКУ из интернета (см. ниже)
   - Кнопка 2 (сенсор): тап = следующая точка цветовой температуры по кругу
                        (2700K > 3500K > 4500K > 6500K > по кругу)
                        удержание 10 сек = сеть настройки Wi-Fi "Torsher-Setup"
   - Обе кнопки держать 10 сек = сбросить привязку к «Дому» (чтобы добавить заново)
   - Цветовая температура — непрерывная шкала 2700..6500K: тёплый и холодный
     канал плавно смешиваются (warmFrac+coldFrac=1), поэтому суммарная нагрузка
     никогда не превышает одного канала на 100% — лампа не греется сильнее
     даже при смешанном свете
   - Помнит последнее состояние после отключения питания
   - Обновление прошивки по Wi-Fi из Arduino IDE (OTA), пароль: 123321
   - Своя веб-страница управления прямо в браузере: http://torsher.local
     (вкл/выкл, яркость, теплота, заливка прошивки файлом, QR/код для
     Apple «Дома») — работает без программы для Windows, с телефона
     или любого компьютера, пока лампа на домашней сети
   - Если после ввода пароля Wi-Fi лампа 45 сек не может подключиться
     (например, пароль неверный) — сама возвращается в режим настройки
     и снова поднимает сеть "Torsher-Setup", чтобы ввести пароль заново
   - В веб-странице управления (torsher.local) есть кнопка "Сменить
     Wi-Fi сеть" — можно переключить лампу на другую сеть прямо из
     браузера, без программы для Windows
   - На Windows также работает http://torsher/ (без ".local") через
     NetBIOS — встроенный в Windows способ, надёжнее мало предсказуемого
     mDNS/.local и не требует установки Bonjour
   - Журнал событий (Wi-Fi подключения/отключения с причиной, вход в
     режим настройки, обновления прошивки) — хранится на флешке лампы
     (переживает перезагрузку), смотреть: кнопка в веб-странице или
     напрямую http://torsher.local:8080/api/log

  ОБНОВЛЕНИЕ ИЗ ИНТЕРНЕТА (без компьютера рядом с лампой):
   1. На компьютере меняешь FW_VERSION (например "1.1" -> "1.2"),
      Скетч -> Экспорт скомпилированного бинарного файла.
   2. Загружаешь файл в GitHub-репозиторий: version.txt с номером версии
      и Release с файлом torsher.bin (ссылки ниже).
   3. Держишь кнопку 1 пять секунд. Лампа:
       - мигает тёплым         = качает новую прошивку, потом сама перезагрузится
       - 2 коротких тёплых     = новой версии нет, всё актуально
       - 3 медленных холодных  = ошибка (нет Wi-Fi / интернета / файла)

  Подключение (общий ПЛЮС у светодиодов, ключи AO3400 по минусу):
   GPIO3  -> 330 Ом -> затвор AO3400 #1, сток -> провод Y+ (тёплый)
   GPIO10 -> 330 Ом -> затвор AO3400 #2, сток -> провод W+ (холодный)
   10 кОм от каждого затвора на GND, истоки обоих AO3400 -> GND
   GPIO5  -> OUT модуля TTP223 №1 (кнопка 1, вкл/выкл + яркость)
   GPIO6  -> OUT модуля TTP223 №2 (кнопка 2, режим света)

  Настройки Arduino IDE (Инструменты):
   Плата: ESP32C3 Dev Module
   USB CDC On Boot: Enabled
   Flash Size: 4MB
   Partition Scheme: Minimal SPIFFS (1.9MB APP with OTA/190KB SPIFFS)
  Библиотека: HomeSpan (через Менеджер библиотек)
*/

#include "HomeSpan.h"
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <HTTPUpdate.h>
#include <Preferences.h>
#include <WebServer.h>
#include <DNSServer.h>
#include <ESPmDNS.h>
#include <WiFiUdp.h>
#include <Update.h>
#include <LittleFS.h>
#include <time.h>
#include "esp_system.h"

// ------------------------------------------------------------------
// Журнал событий (Wi-Fi подключения/отключения с причиной, вход/выход из
// режима настройки, обновления прошивки) — чтобы не гадать по рассказам
// "вроде отключилась сама", а смотреть точное время и причину. Пишем в
// файл на флешке (LittleFS), а не только в Serial — Serial никто не видит,
// пока лампа висит на стене, а файл переживает и перезагрузки. Объём
// небольшой (десятки строк в день), поэтому на износ флеш-памяти это не
// влияет; размер файла ограничен — старое само обрезается.
#define LOG_PATH "/log.txt"
#define LOG_MAX_BYTES 20000
#define LOG_TRIM_TO 10000

void logTrimIfNeeded() {
  File f = LittleFS.open(LOG_PATH, "r");
  if (!f) return;
  size_t sz = f.size();
  if (sz <= LOG_MAX_BYTES) { f.close(); return; }
  f.seek(sz - LOG_TRIM_TO);
  String tail = f.readString();
  f.close();
  int nl = tail.indexOf('\n');                 // не обрезаем строку посередине
  if (nl >= 0) tail = tail.substring(nl + 1);
  File out = LittleFS.open(LOG_PATH, "w");
  if (out) { out.print(tail); out.close(); }
}

// Настоящее время лампа берёт сама из интернета (NTP), а не от программы на
// ПК — программа может быть не запущена, а компьютеров/ноутбуков несколько.
// Пока время после включения ещё не получено (первые секунды после
// перезагрузки, пока Wi-Fi только подключается) — пишем время от включения,
// как и раньше; как только появляются настоящие часы — переходим на них.
bool timeIsSynced() {
  time_t t = time(nullptr);
  return t > 1700000000; // заведомо прошлая дата — признак, что NTP уже ответил
}

void logEvent(const String &msg) {
  char buf[32];
  if (timeIsSynced()) {
    time_t t = time(nullptr);
    struct tm tmInfo;
    localtime_r(&t, &tmInfo);
    strftime(buf, sizeof(buf), "[%d.%m %H:%M:%S] ", &tmInfo);
  } else {
    unsigned long s = millis() / 1000;
    snprintf(buf, sizeof(buf), "[+%lu:%02lu:%02lu] ", s / 3600, (s / 60) % 60, s % 60);
  }
  Serial.println(String(buf) + msg);
  File f = LittleFS.open(LOG_PATH, "a");
  if (!f) return;
  f.println(String(buf) + msg);
  f.close();
  logTrimIfNeeded();
}

// Числовые коды причин отключения Wi-Fi у ESP32 малопонятны сами по себе —
// переводим самые частые в обычный текст (список не полный, остальные коды
// выводим как есть числом, чтобы не терять информацию).
// Причина последнего старта чипа — отличить настоящую пропажу света
// (POWERON уже ПОСЛЕ того, как лампа какое-то время нормально работала) от
// обычной перезагрузки (например, после заливки обновления) или сбоя
// (сторожевой таймер/паника — означает баг в прошивке, а не питание).
String resetReasonText(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON:   return "включение питания (пропадал свет/была обесточена)";
    case ESP_RST_SW:        return "перезагрузка самой прошивкой (например, после обновления)";
    case ESP_RST_PANIC:     return "сбой прошивки (паника) — похоже на баг";
    case ESP_RST_INT_WDT:   return "сбой: внутренний сторожевой таймер";
    case ESP_RST_TASK_WDT:  return "сбой: сторожевой таймер задачи — похоже на зависание";
    case ESP_RST_WDT:       return "сбой: сторожевой таймер";
    case ESP_RST_BROWNOUT:  return "просадка напряжения питания (слабый блок питания/провод)";
    case ESP_RST_EXT:       return "внешний сброс (кнопка/вывод EN)";
    default:                return "неизвестна (код " + String((int)r) + ")";
  }
}

String wifiDisconnectReasonText(uint8_t reason) {
  switch (reason) {
    case 2: return "неверный пароль/аутентификация";
    case 3: return "роутер разорвал соединение";
    case 4: return "слишком много устройств / роутер отклонил";
    case 8: return "лампа сама отключилась";
    case 15: return "таймаут 4-way handshake (похоже на неверный пароль)";
    case 200: return "сеть не найдена (роутер выключен/вне зоны)";
    case 201: return "сеть не найдена (роутер выключен/вне зоны)";
    case 202: return "таймаут аутентификации";
    case 203: return "не удалось связаться с роутером";
    default: return "код " + String(reason);
  }
}

// ====== РЕЖИМ ======
// 1 = ТЕСТ на умной ленте WS2815, 0 = ЛАМПА (два AO3400)
#define TEST_STRIP 0
const int  PIN_STRIP = 7;

#define USE_TTP223 1
const int  TEST_LEDS = 10;
const bool SWAP_RG   = true;

// ====== ПРОШИВКА ======
// Меняй этот номер при каждой новой версии, иначе лампа скажет «обновлений нет»
const char *FW_VERSION = "1.21.33";
const char *MDNS_NAME  = "torsher";     // лампа будет видна в сети как torsher.local

// Часовой пояс для записей журнала (POSIX TZ, с учётом перехода на летнее
// время) — хранится во флеше и может быть выбран в веб-интерфейсе, чтобы не
// быть навсегда привязанным к Киеву. Время лампа всё равно всегда берёт из
// интернета по NTP — меняется только то, как его показывать.
const char *DEFAULT_TZ = "EET-2EEST,M3.5.0/3,M10.5.0/4"; // Киев/Украина
const int   API_PORT   = 8080;          // сюда стучится программа на компьютере
// Отдельный предельно быстрый способ выключить лампу — один UDP-пакет без
// TCP-рукопожатия, JSON и ожидания ответа. Нужен для момента выключения ПК:
// обычный HTTP-запрос может не успеть физически уйти с компьютера за то
// крошечное время, что Windows даёт процессу перед завершением (см. main.js
// в приложении). Отправка UDP — один системный вызов, почти мгновенно.
const int   OFF_UDP_PORT = 4210;
const char *OFF_UDP_MAGIC = "TORSHER-OFF";
const char *OTA_PASSWORD = "123321";   // и для Arduino IDE OTA, и для заливки .bin из программы
// Фиксированные (не случайные) код пары и Setup ID для HomeKit — чтобы
// программа на компьютере могла сама построить тот же самый настоящий QR-код
// (X-HM://...), не спрашивая лампу каждый раз заново. Заданы один раз здесь —
// при желании смени оба значения (и то же самое место в приложении само
// подтянет новые через /api/homekit).
const char *HK_PAIRING_CODE = "46637726";  // показывается как 466-37-726
const char *HK_QR_SETUP_ID  = "TRSR";      // ровно 4 буквы/цифры
const int   HK_CATEGORY     = 5;           // Category::Lighting в HAP-спецификации
// Замени ИМЯ_НА_GITHUB на свой логин. Репозиторий должен быть публичным.
// Раньше тут были адреса-заглушки ("ИМЯ_НА_GITHUB"), которые никогда не были
// настоящими — самостоятельная проверка обновлений из интернета поэтому ни
// разу реально не работала. Обычный .../releases/latest/download/... тут не
// подходит: релизы прошивки специально публикуются как pre-release (чтобы не
// мешать автообновлению самой программы для Windows, см. комментарий в
// build-firmware.yml), а "latest" у GitHub означает только НЕ-pre-release.
// Поэтому у сборки прошивки есть отдельный, не меняющий тег релиз
// "firmware-latest" — его файлы (version.txt и torsher.bin) перезаписываются
// при каждой сборке, и по ним можно обращаться постоянной, не меняющейся
// ссылкой, без необходимости лампе самой разбирать GitHub API/JSON.
const char *UPDATE_VERSION_URL = "https://github.com/maksimkylynchuk/torsher-app-win32/releases/download/firmware-latest/version.txt";
const char *UPDATE_BIN_URL     = "https://github.com/maksimkylynchuk/torsher-app-win32/releases/download/firmware-latest/torsher.bin";
const int   UPDATE_HOLD_MS     = 5000;   // держать кнопку 1 столько, чтобы запустить обновление

// ====== ПИНЫ ======
const int PIN_WARM   = 3;    // жёлтые светодиоды (Y+)
const int PIN_COLD   = 10;   // белые светодиоды  (W+)
const int PIN_TOUCH1 = 5;    // главная кнопка: вкл/выкл + яркость
const int PIN_TOUCH2 = 6;    // кнопка режима света

// ====== ЦВЕТОВАЯ ТЕМПЕРАТУРА ======
// Непрерывная шкала от тёплого до холодного (как ползунок в программе).
// warmFrac+coldFrac всегда = 1, поэтому суммарная нагрузка на оба канала
// никогда не превышает "один канал на 100%" — лампа не греется сильнее,
// даже когда оба цвета смешаны пополам.
const int KELVIN_MIN = 2700;
const int KELVIN_MAX = 6500;
const int KELVIN_PRESETS[] = {2700, 3500, 4500, 6500}; // точки-"магниты" на шкале
const int KELVIN_PRESETS_N = 4;

// ====== ПАРАМЕТРЫ ======
const int   PWM_FREQ      = 20000;
const float TOUCH_RATIO   = 1.25;
const int   LONG_PRESS_MS = 700;
const int   RESET_HOLD_MS = 10000;
const int   BRIGHT_STEPS[] = {25, 50, 75, 100};
const bool  DEBUG_TOUCH    = false;

// ------------------------------------------------------------------
struct TouchButton {
  int pin;
  float base = 0;
  bool down = false;
  uint32_t downAt = 0;
  bool longFired = false;
  bool extraFired = false;   // для удержания 5 сек (обновление)

  TouchButton(int p) : pin(p) {}

  void calibrate() {
#if USE_TTP223
    pinMode(pin, INPUT_PULLDOWN);
#else
    uint64_t sum = 0;
    for (int i = 0; i < 32; i++) { sum += touchRead(pin); delay(5); }
    base = sum / 32.0;
#endif
  }

  bool touched() {
#if USE_TTP223
    return digitalRead(pin) == HIGH;
#else
    uint32_t v = touchRead(pin);
    bool t = v > base * TOUCH_RATIO;
    if (!t) base = base * 0.995 + v * 0.005;
    return t;
#endif
  }
};

// ------------------------------------------------------------------
// Откуда пришла последняя команда вкл/выкл — выставляется прямо перед
// power->setVal(...) в каждом месте, которое может включить/выключить лампу
// (кнопка, UDP-сигнал от ПК, API программы/веб-страницы, HomeKit), а
// считывается и сбрасывается один раз в Lamp::loop(), когда реально замечено
// изменение power->getVal(). Так в журнал попадает и факт, и причина — одной
// строкой, независимо от того, кто именно инициировал включение/выключение.
String g_lastPowerReason = "";

// ---------- Админ-переключатели (временные, для проверок) ----------
// Не хранятся в памяти лампы специально — это разовые проверки, после
// перезагрузки оба всегда снова выключены.
bool g_testApOn = false;
bool g_brightCapOff = false;
DNSServer g_testApDns; // отдельный от apDns (тот используется только внутри блокирующего customSetupAP())

void setTestAp(bool on) {
  if (on == g_testApOn) return;
  g_testApOn = on;
  if (on) {
    // AP_STA — точка доступа поднимается РЯДОМ с обычной работой на домашней
    // сети, а не вместо неё: Wi-Fi-подключение и пара с HomeKit не трогаем.
    WiFi.mode(WIFI_AP_STA);
    WiFi.softAP("Torsher-Test", "torsher123");
    delay(100);
    g_testApDns.start(53, "*", IPAddress(192, 168, 4, 1)); // любое имя — сюда, чтобы ОС сама предложила открыть страницу
    logEvent("Админ: поднята тестовая точка доступа Torsher-Test (Wi-Fi и HomeKit не трогали)");
  } else {
    g_testApDns.stop();
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_STA);
    logEvent("Админ: тестовая точка доступа выключена");
  }
}

struct Lamp : Service::LightBulb {
  SpanCharacteristic *power, *level, *mireds = nullptr;
  LedPin *warmPin = nullptr, *coldPin = nullptr;
  Pixel *strip = nullptr;
  TouchButton b1{PIN_TOUCH1}, b2{PIN_TOUCH2};
  float curWarm = 0, curCold = 0;
  uint32_t lastTick = 0, bothSince = 0;
  bool updateRequested = false;
  int kelvin = 4500;
  Preferences prefs;
  int kelvinSavedVal = 4500;      // что реально лежит во флеше сейчас
  unsigned long kelvinDirtySince = 0; // 0 = сохранять нечего

  Lamp() : Service::LightBulb() {
    power = new Characteristic::On(0, true);
    level = new Characteristic::Brightness(100, true);
    level->setRange(1, 100, 1);

    prefs.begin("torsher", false);
    kelvin = prefs.getUShort("kelvin", 4500);
    kelvinSavedVal = kelvin;

    // Раньше тепло/холод выбирались тремя ОТДЕЛЬНЫМИ переключателями-
    // аксессуарами ("Тёплый"/"Смешанный"/"Холодный") — это был обходной путь,
    // пока в лампе не было настоящей характеристики температуры цвета. Теперь
    // температура — родная характеристика HomeKit прямо на самой лампе
    // (ColorTemperature, в единицах mired = 1000000/кельвины; чем холоднее
    // свет, тем МЕНЬШЕ mired, поэтому min/max переставлены местами
    // относительно KELVIN_MIN/KELVIN_MAX). Дом сам рисует для нее ползунок
    // цветовой температуры прямо на плитке лампы.
    mireds = new Characteristic::ColorTemperature(1000000 / kelvin, true);
    mireds->setRange(1000000 / KELVIN_MAX, 1000000 / KELVIN_MIN, 1);

#if TEST_STRIP
    strip = new Pixel(PIN_STRIP);
#else
    warmPin = new LedPin(PIN_WARM, 0, PWM_FREQ);
    coldPin = new LedPin(PIN_COLD, 0, PWM_FREQ);
#endif

    b1.calibrate();
    b2.calibrate();
  }

  boolean update() override {
    if (power->updated()) g_lastPowerReason = "HomeKit («Дом»/Siri/HomePod)";
    if (mireds->updated()) {
      int k = 1000000 / mireds->getNewVal();
      setKelvin(k);
    }
    return true;
  }

  // Записать уровни каналов (0..100 %) прямо на выходы
  void setRaw(float w, float c) {
#if TEST_STRIP
    float wk = w / 100.0, ck = c / 100.0;
    uint8_t r = min(255.0f, 255 * wk + 200 * ck);
    uint8_t g = min(255.0f, 130 * wk + 220 * ck);
    uint8_t b = min(255.0f,  30 * wk + 255 * ck);
    Pixel::Color colors[TEST_LEDS];
    for (int i = 0; i < TEST_LEDS; i++) colors[i] = SWAP_RG ? Pixel::RGB(g, r, b) : Pixel::RGB(r, g, b);
    strip->set(colors, TEST_LEDS);
#else
    warmPin->set(w < 0.05 ? 0 : w);
    coldPin->set(c < 0.05 ? 0 : c);
#endif
  }

  // Мигнуть n раз тёплым или холодным
  void flash(bool cold, int n, int ms) {
    for (int i = 0; i < n; i++) {
      setRaw(cold ? 0 : 40, cold ? 40 : 0); delay(ms);
      setRaw(0, 0);                         delay(ms);
    }
  }

  void setKelvin(int k) {
    if (k < KELVIN_MIN) k = KELVIN_MIN;
    if (k > KELVIN_MAX) k = KELVIN_MAX;
    kelvin = k;
    // setKelvin() вызывается и НЕ из update() этой же характеристики — из
    // кнопки на самой лампе (nextKelvinPreset) и из HTTP API программы на
    // компьютере, — так что тут же подтягиваем значение в саму характеристику
    // ColorTemperature, иначе после смены температуры не через HomeKit в
    // приложении "Дом" был бы виден старый ползунок до следующего опроса.
    if (mireds) mireds->setVal(1000000 / kelvin);
    // Запись во флеш (prefs.putUShort) занимает десятки миллисекунд и блокирует
    // loop() — а значит и обработку HomeKit/HTTP в это время. Раньше она
    // выполнялась на КАЖДЫЙ вызов, а при перетаскивании ползунка температуры
    // приложение/сайт шлют новое значение каждые ~150 мс — отсюда и тормоза,
    // и "не всегда чётко меняется" на экране. Теперь просто помечаем, что
    // есть несохранённое значение, а реальная запись происходит одним разом
    // в kelvinSaveTick() после того, как значение перестало меняться.
    if (kelvin != kelvinSavedVal) kelvinDirtySince = millis() ? millis() : 1;
    if (!power->getVal()) power->setVal(true);
  }

  // Вызывается из loop(): если температура не менялась последние ~1.2 с,
  // сохраняем её во флеш один раз. Если лампу выключили из розетки раньше —
  // последнее значение не попадёт в флеш, но это тот же компромисс, что и
  // раньше был неявным (память сохранялась не на каждое микро-изменение).
  void kelvinSaveTick() {
    if (kelvinDirtySince && millis() - kelvinDirtySince > 1200) {
      prefs.putUShort("kelvin", kelvin);
      kelvinSavedVal = kelvin;
      kelvinDirtySince = 0;
    }
  }

  void targets(float &w, float &c) {
    if (!power->getNewVal()) { w = c = 0; return; }
    float b = level->getNewVal() / 100.0;
    b = b * b;
    float r = (float)(kelvin - KELVIN_MIN) / (KELVIN_MAX - KELVIN_MIN);
    if (r < 0) r = 0;
    if (r > 1) r = 1;
    float wf = 1.0 - r, cf = r;
    if (g_brightCapOff) {
      // Админ-тест: обычно тёплый+холодный вместе не превышают "один канал
      // на 100%" (см. комментарий у KELVIN_MIN выше). Здесь нормализуем так,
      // чтобы ведущий канал всегда доходил до полной мощности — оба канала
      // работают одновременно на максимум, это заметно сильнее греется.
      float m = max(wf, cf);
      if (m > 0) { wf /= m; cf /= m; }
    }
    w = 100 * b * wf;   // тёплый канал
    c = 100 * b * cf;   // холодный канал
  }

  void nextBrightness() {
    int cur = level->getVal();
    int next = BRIGHT_STEPS[0];
    for (int s : BRIGHT_STEPS) if (s > cur) { next = s; break; }
    level->setVal(next);
  }

  // Кнопка на самой лампе переключает по кругу те же 4 "магнитные" точки,
  // что и в ползунке программы.
  void nextKelvinPreset() {
    int idx = 0, bestD = 999999;
    for (int i = 0; i < KELVIN_PRESETS_N; i++) {
      int d = abs(kelvin - KELVIN_PRESETS[i]);
      if (d < bestD) { bestD = d; idx = i; }
    }
    idx = (idx + 1) % KELVIN_PRESETS_N;
    setKelvin(KELVIN_PRESETS[idx]);
  }

  // ---------- обновление прошивки из интернета ----------
  // Спросить у сервера номер последней версии. true = есть новая.
  bool newVersionAvailable(String &serverVer) {
    WiFiClientSecure client;
    client.setInsecure();                     // без проверки сертификата — проще; для лампы ок
    HTTPClient http;
    http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
    if (!http.begin(client, UPDATE_VERSION_URL)) return false;
    int code = http.GET();
    if (code != 200) { Serial.printf("[ОБНОВЛЕНИЕ] version.txt: код %d\n", code); http.end(); serverVer = ""; return false; }
    serverVer = http.getString();
    serverVer.trim();
    http.end();
    Serial.printf("[ОБНОВЛЕНИЕ] у лампы %s, на сервере %s\n", FW_VERSION, serverVer.c_str());
    return serverVer.length() > 0 && serverVer != FW_VERSION;
  }

  void runUpdate() {
    Serial.println("[ОБНОВЛЕНИЕ] проверяю...");
    setRaw(0, 0);
    delay(300);

    if (WiFi.status() != WL_CONNECTED) { Serial.println("[ОБНОВЛЕНИЕ] нет Wi-Fi"); flash(true, 3, 500); return; }

    String serverVer;
    if (!newVersionAvailable(serverVer)) {
      if (serverVer.length()) flash(false, 2, 200);   // версия та же — 2 коротких тёплых
      else                    flash(true, 3, 500);    // не достучались — 3 медленных холодных
      return;
    }

    // Раньше тут мигали тёплым каждые 250мс как индикатор загрузки — но пока
    // идёт запись во флеш, процессор занят и ровного мигания не получается,
    // выходит дёрганое мерцание. Поэтому теперь просто гасим свет на время
    // всей загрузки+установки (как обычное выключение — именно через
    // setRaw, а не через power->setVal, чтобы не испортить сохранённое
    // состояние "вкл/выкл", которое HomeSpan сам восстановит после
    // перезагрузки), без мигания.
    logEvent("Обновление: найдена версия " + serverVer + ", скачиваю и устанавливаю");
    setRaw(0, 0);
    httpUpdate.onProgress([](int cur, int total) {
      static int lastPct = -1;
      int pct = total > 0 ? cur * 100 / total : 0;
      if (pct / 10 != lastPct / 10) { lastPct = pct; Serial.printf("[ОБНОВЛЕНИЕ] %d%%\n", pct); }
    });
    httpUpdate.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
    httpUpdate.rebootOnUpdate(true);          // после успешной загрузки — перезагрузка в новую версию

    WiFiClientSecure client;
    client.setInsecure();
    t_httpUpdate_return r = httpUpdate.update(client, UPDATE_BIN_URL);

    // Сюда попадаем только если не получилось
    Serial.printf("[ОБНОВЛЕНИЕ] ошибка %d: %s\n", httpUpdate.getLastError(), httpUpdate.getLastErrorString().c_str());
    (void)r;
    flash(true, 3, 500);
  }

  void handleButtons() {
    uint32_t now = millis();
    bool t1 = b1.touched(), t2 = b2.touched();

    // Обе кнопки 10 сек — сброс привязки к «Дому»
    if (t1 && t2) {
      if (!bothSince) bothSince = now;
      if (now - bothSince > RESET_HOLD_MS) { logEvent("Кнопки: удержание обеих 10с — отвязка от «Дома»"); homeSpan.processSerialCommand("U"); bothSince = 0; }
      b1.longFired = b2.longFired = true;
      b1.extraFired = b2.extraFired = true;
    } else bothSince = 0;

    // Кнопка 1
    if (t1 && !b1.down) { b1.down = true; b1.downAt = now; b1.longFired = false; b1.extraFired = false; }
    if (t1 && b1.down && !b1.longFired && !t2 && now - b1.downAt > LONG_PRESS_MS) {
      b1.longFired = true;
      if (power->getVal()) { g_lastPowerReason = "кнопка 1 на лампе (удержание)"; power->setVal(false); }            // удержание = выкл
    }
    if (t1 && b1.down && !b1.extraFired && !t2 && now - b1.downAt > UPDATE_HOLD_MS) {
      b1.extraFired = true;
      updateRequested = true;                               // удержание 5 сек = обновление
    }
    if (!t1 && b1.down) {
      b1.down = false;
      if (!b1.longFired && now - b1.downAt > 40) {
        if (!power->getVal()) { g_lastPowerReason = "кнопка 1 на лампе (тап)"; power->setVal(true); }
        else nextBrightness();
      }
    }

    // Кнопка 2
    if (t2 && !b2.down) { b2.down = true; b2.downAt = now; b2.longFired = false; }
    if (t2 && b2.down && !b2.longFired && !t1 && now - b2.downAt > RESET_HOLD_MS) {
      b2.longFired = true;
      logEvent("Кнопка 2: удержание 10с — переход в Torsher-Setup");
      homeSpan.processSerialCommand("A");
    }
    if (!t2 && b2.down) {
      b2.down = false;
      if (!b2.longFired && now - b2.downAt > 40) {
        if (!power->getVal()) { g_lastPowerReason = "кнопка 2 на лампе (тап)"; power->setVal(true); }
        nextKelvinPreset();
      }
    }
  }

  void loop() override {
    if (millis() - lastTick < 10) return;
    lastTick = millis();

    handleButtons();

    if (updateRequested) {
      updateRequested = false;
      runUpdate();
      curWarm = curCold = 0;                                // после мигания плавно вернёмся к своему свету
    }

    float w, c;
    targets(w, c);

    static int lastP = -1, lastL = -1, lastK = -1;
    int p = power->getVal(), l = level->getVal(), k = kelvin;
    if (p != lastP || l != lastL || k != lastK) {
      if (p != lastP && lastP != -1) {   // lastP == -1 — самый первый вызов после загрузки, не событие
        String reason = g_lastPowerReason.length() ? g_lastPowerReason : "причина не отслежена";
        logEvent(String(p ? "Лампа включена: " : "Лампа выключена: ") + reason);
        g_lastPowerReason = "";
      }
      lastP = p; lastL = l; lastK = k;
      Serial.printf("[ЛАМПА] %s | яркость %d%% | %d K | тёплый %.0f%% | холодный %.0f%%\n",
                    p ? "ВКЛ" : "ВЫКЛ", l, k, w, c);
    }
    curWarm += (w - curWarm) * 0.12;
    curCold += (c - curCold) * 0.12;
    setRaw(curWarm, curCold);
  }
};

// ------------------------------------------------------------------
// Локальный веб-API для программы на компьютере (трей-приложение Floor Lamp).
// Простой JSON без библиотек — ровно под то, что ждёт приложение:
//   GET  /api/status         -> {"on":..,"bright":..,"kelvin":2700..6500,"fw":"..","ip":"..","ssid":".."}
//   POST /api/set            <- любой набор ключей: {"on":bool}, {"bright":1..100}, {"kelvin":2700..6500}
//   POST /api/update/check   -> {"available":bool,"version":".."}
//   POST /api/update/run     -> {"ok":true}, само обновление запускается в loop()
//   POST /api/ota?pwd=123321 <- тело: сырые байты .bin — заливка прошивки файлом из программы
WebServer httpApi(API_PORT);
// Веб-страница управления прямо в браузере (без программы для Windows) —
// на 80 порту, чтобы открывалась просто по http://torsher.local, без номера
// порта. Сама страница ничего не умеет сама — она лишь HTML+JS, все команды
// шлёт обратно на httpApi (8080) теми же /api/..., что и программа. Поэтому
// тут нет ничего, что работает только на Windows (автозапуск, смена Wi-Fi
// сети компьютера) — только то, что одинаково доступно что из программы,
// что из любого браузера: вкл/выкл, яркость, теплота света, заливка
// прошивки файлом, код/QR для Apple «Дома».
WebServer webUi(80);
WiFiUDP offUdp;
Lamp *g_lamp = nullptr;

// Проверить, не пришёл ли "выключающий" UDP-пакет, и если да — сразу же
// погасить лампу. Вызывается из loop() на каждом обороте, парсинг пакета —
// дешёвая операция.
void pollOffUdp() {
  int size = offUdp.parsePacket();
  if (size <= 0) return;
  char buf[32];
  int len = offUdp.read(buf, sizeof(buf) - 1);
  if (len <= 0) return;
  buf[len] = '\0';
  if (g_lamp && strcmp(buf, OFF_UDP_MAGIC) == 0) {
    logEvent("Выключение по сигналу от ПК (" + offUdp.remoteIP().toString() + ") — компьютер выключается/уходит в сон");
    g_lastPowerReason = "сигнал от ПК при выключении/сне (" + offUdp.remoteIP().toString() + ")";
    g_lamp->power->setVal(false);
  }
}

void apiCors() {
  httpApi.sendHeader("Access-Control-Allow-Origin", "*");
}

String getStoredTz() {
  return g_lamp ? g_lamp->prefs.getString("tz", DEFAULT_TZ) : String(DEFAULT_TZ);
}

void applyTz(const String &tz) {
  setenv("TZ", tz.c_str(), 1);
  tzset();
}

// Программа на ПК опрашивает /api/status раз в секунду — логировать КАЖДЫЙ
// такой запрос было бы бессмысленным спамом в журнал. Вместо этого
// отмечаем только "новое" обращение: когда с прошлой отметки прошло больше
// пары минут (то есть программу открыли/компьютер проснулся заново), а не
// каждый обычный опрос по таймеру.
unsigned long g_lastApiLogMs = 0;

void apiStatus() {
  apiCors();
  if (millis() - g_lastApiLogMs > 120000) {
    g_lastApiLogMs = millis();
    logEvent("API: обращение с ПК (" + httpApi.client().remoteIP().toString() + ")");
  }
  if (!g_lamp) { httpApi.send(503, "application/json", "{\"error\":\"not ready\"}"); return; }
  String json = "{\"on\":" + String(g_lamp->power->getVal() ? "true" : "false") +
                ",\"bright\":" + String(g_lamp->level->getVal()) +
                ",\"kelvin\":" + String(g_lamp->kelvin) +
                ",\"fw\":\"" + FW_VERSION + "\"" +
                ",\"ip\":\"" + WiFi.localIP().toString() + "\"" +
                ",\"ssid\":\"" + WiFi.SSID() + "\"" +
                ",\"rssi\":" + String(WiFi.status() == WL_CONNECTED ? WiFi.RSSI() : -100) +
                ",\"tz\":\"" + getStoredTz() + "\"" +
                ",\"testAp\":" + String(g_testApOn ? "true" : "false") +
                ",\"brightCapOff\":" + String(g_brightCapOff ? "true" : "false") + "}";
  httpApi.send(200, "application/json", json);
}

// Маленький разбор JSON-тела без сторонней библиотеки — нам нужны только
// известные ключи, так что полноценный парсер не нужен.
void apiSet() {
  apiCors();
  if (!g_lamp) { httpApi.send(503, "application/json", "{\"error\":\"not ready\"}"); return; }
  String body = httpApi.arg("plain");

  String apiSrcName = httpApi.header("X-Torsher-Source") == "web" ? "веб-страница лампы" : "программа для Windows";
  String apiSrc = apiSrcName + " (" + httpApi.client().remoteIP().toString() + ")";
  if (body.indexOf("\"on\":true") >= 0)  { g_lastPowerReason = apiSrc; g_lamp->power->setVal(true); }
  if (body.indexOf("\"on\":false") >= 0) { g_lastPowerReason = apiSrc; g_lamp->power->setVal(false); }

  int bPos = body.indexOf("\"bright\":");
  if (bPos >= 0) {
    int v = body.substring(bPos + 9).toInt();
    if (v >= 1 && v <= 100) g_lamp->level->setVal(v);
  }

  int kPos = body.indexOf("\"kelvin\":");
  if (kPos >= 0) {
    int v = body.substring(kPos + 9).toInt();
    if (v > 0) g_lamp->setKelvin(v);
  }

  int tzMark = body.indexOf("\"tz\":\"");
  if (tzMark >= 0) {
    int start = tzMark + 6;
    int end = body.indexOf('"', start);
    if (end > start) {
      String tz = body.substring(start, end);
      if (tz.length() > 0 && tz.length() < 64) {
        g_lamp->prefs.putString("tz", tz);
        applyTz(tz);
        logEvent("Часовой пояс изменён: " + tz);
      }
    }
  }

  httpApi.send(200, "application/json", "{\"ok\":true}");
}

void apiUpdateCheck() {
  apiCors();
  String serverVer;
  bool avail = g_lamp && g_lamp->newVersionAvailable(serverVer);
  String json = "{\"available\":" + String(avail ? "true" : "false") +
                ",\"version\":\"" + serverVer + "\"}";
  httpApi.send(200, "application/json", json);
}

void apiUpdateRun() {
  apiCors();
  httpApi.send(200, "application/json", "{\"ok\":true}");  // отвечаем сразу, обновление — в loop()
  if (g_lamp) g_lamp->updateRequested = true;
}

// ---------- обновление прошивки файлом прямо из программы на компьютере ----------
// POST /api/ota?pwd=123321  <- тело запроса: сырые байты скомпилированного .bin
// Так же, как Arduino IDE льёт прошивку по сети, только роль "заливающего"
// теперь у приложения Floor Lamp, а не у Arduino IDE. Пароль — тот же самый,
// что и для OTA из Arduino IDE (см. homeSpan.enableOTA ниже).
bool g_otaAuthOk = false;

void apiOtaUpload() {
  HTTPUpload &upload = httpApi.upload();
  if (upload.status == UPLOAD_FILE_START) {
    g_otaAuthOk = (httpApi.arg("pwd") == String(OTA_PASSWORD));
    if (!g_otaAuthOk) { logEvent("Обновление: неверный пароль, отклонено"); return; }
    logEvent("Обновление: начата заливка файла " + upload.filename);
    if (!Update.begin(UPDATE_SIZE_UNKNOWN)) Update.printError(Serial);
  } else if (upload.status == UPLOAD_FILE_WRITE) {
    if (!g_otaAuthOk) return;
    if (Update.write(upload.buf, upload.currentSize) != upload.currentSize) Update.printError(Serial);
    // Файл идёт кусками по ~1.5КБ, то есть на 1.7МБ — больше тысячи кусков
    // подряд без единой передышки. Без yield() сторожевой таймер иногда
    // перезагружал лампу прямо посреди заливки (выглядело со стороны
    // программы как внезапный обрыв соединения, "fetch failed").
    yield();
  } else if (upload.status == UPLOAD_FILE_END) {
    if (!g_otaAuthOk) return;
    if (Update.end(true)) logEvent("Обновление: успешно, " + String(upload.totalSize) + " байт");
    else logEvent("Обновление: ошибка записи");
  }
}

void apiOtaComplete() {
  apiCors();
  if (!g_otaAuthOk) { httpApi.send(401, "application/json", "{\"error\":\"bad password\"}"); return; }
  bool ok = !Update.hasError();
  httpApi.send(ok ? 200 : 500, "application/json", ok ? "{\"ok\":true}" : "{\"ok\":false}");
  g_otaAuthOk = false;
  if (ok) { delay(300); ESP.restart(); }
}

void apiOptions() {
  apiCors();
  httpApi.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  httpApi.sendHeader("Access-Control-Allow-Headers", "Content-Type, X-Torsher-Source");
  httpApi.send(204);
}

// POST /api/wifi/forget -> то же самое, что долгое удержание кнопки 2 на
// лампе: просит HomeSpan забыть текущую Wi-Fi сеть и поднять точку доступа
// Torsher-Setup. homeSpan.processSerialCommand("A") — штатный публичный
// способ HomeSpan подать ту же команду, что обычно вводят в Serial Monitor,
// без необходимости физически нажимать кнопку.
void apiWifiForget() {
  apiCors();
  httpApi.send(200, "application/json", "{\"ok\":true}");
  logEvent("Wi-Fi: запрос на смену сети (" + httpApi.client().remoteIP().toString() + ") — переход в Torsher-Setup");
  delay(200);
  homeSpan.processSerialCommand("A");
}

// POST /api/admin/testap {"on":true/false} -> временная точка доступа
// Torsher-Test для проверок (не трогает сохранённую сеть/HomeKit, см. setTestAp).
void apiAdminTestAp() {
  apiCors();
  String body = httpApi.arg("plain");
  setTestAp(body.indexOf("\"on\":true") >= 0);
  httpApi.send(200, "application/json", "{\"ok\":true}");
}

// POST /api/admin/brightcap {"on":true/false} -> true временно отключает
// ограничение "суммарно не больше одного канала на 100%" (см. targets()).
void apiAdminBrightCap() {
  apiCors();
  String body = httpApi.arg("plain");
  bool off = body.indexOf("\"on\":true") >= 0;
  g_brightCapOff = off;
  logEvent(String("Админ: ограничение яркости ") + (off ? "отключено (тест)" : "снова включено"));
  httpApi.send(200, "application/json", "{\"ok\":true}");
}

// GET /api/homekit -> данные для построения настоящего QR-кода в приложении
// на компьютере (см. torsher-app-win32/homekit.js): {"pairingCode":"46637726","setupId":"TRSR","category":5}
void apiHomeKit() {
  apiCors();
  String json = "{\"pairingCode\":\"" + String(HK_PAIRING_CODE) + "\"" +
                ",\"setupId\":\"" + String(HK_QR_SETUP_ID) + "\"" +
                ",\"category\":" + String(HK_CATEGORY) + "}";
  httpApi.send(200, "application/json", json);
}

// ------------------------------------------------------------------
// HTML-страница управления лампой из обычного браузера, по адресу
// http://torsher.local (пока лампа на домашней сети, не в режиме
// настройки). __API_PORT__ подменяется на реальный номер порта (8080)
// при каждом запросе — чтобы страница сама обращалась за данными
// и командами к httpApi (см. apiStatus/apiSet/apiOta/apiHomeKit выше).
const char *WEBUI_HTML_TEMPLATE = R"HTMLPAGE(<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Торшер</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 96 96'%3E%3Crect width='96' height='96' rx='22' fill='%230B0B0C'/%3E%3Cg fill='none' stroke='%23F5D547' stroke-width='8' stroke-linecap='round' stroke-linejoin='round' transform='translate%28-13,0%29'%3E%3Cpath d='M48 36V90'/%3E%3Cpath d='M48 35.5L43.2049 32.9883C33.6384 27.9773 37.2005 13.5 48 13.5'/%3E%3Cpath d='M36 90H60'/%3E%3Crect x='48' y='7' width='41' height='12' rx='6'/%3E%3C/g%3E%3C/svg%3E">
<style>
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap');
:root{--bg:#0B0B0C;--card:#161618;--tile:#202023;--accent:#F5D547;--text:#F4F4F5;--muted:#8D8D93;--online:#4ADE80;--offline:#F25555}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font-family:Inter,'Segoe UI',sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:420px;margin:0 auto;padding:22px 18px 40px}
.hdr{display:flex;align-items:center;gap:12px;margin-bottom:22px}
.icon-circle{width:44px;height:44px;border-radius:22px;background:var(--card);display:flex;align-items:center;justify-content:center;flex-shrink:0}
.hdr h1{display:flex;align-items:center;gap:8px;font-size:18px;font-weight:700;margin:0}
.dot{width:9px;height:9px;border-radius:5px;background:var(--offline);flex-shrink:0}
.dot.on{background:var(--online)}
.card{background:var(--card);border-radius:22px;padding:16px;margin-bottom:14px;display:flex;flex-direction:column}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px}
.row + .row{margin-top:14px}
.label{font-size:14px;color:var(--text)}
.val{font-size:13px;color:var(--muted)}
.switch{width:50px;height:30px;border-radius:15px;background:var(--tile);border:none;display:flex;align-items:center;padding:3px;cursor:pointer;justify-content:flex-start}
.switch.on{background:var(--accent);justify-content:flex-end}
.switch .knob{width:24px;height:24px;border-radius:12px;background:var(--text)}
input[type=range]{-webkit-appearance:none;appearance:none;width:100%;height:6px;border-radius:3px;background:var(--tile);margin:10px 0 2px}
input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:20px;height:20px;border-radius:10px;background:#fff;border:2px solid var(--accent);cursor:pointer}
input[type=range]::-moz-range-thumb{width:20px;height:20px;border-radius:10px;background:#fff;border:2px solid var(--accent);cursor:pointer;border:2px solid var(--accent)}
#bright{background:linear-gradient(to right,var(--accent) var(--p,75%),var(--tile) var(--p,75%))}
#kelvin{background:linear-gradient(to right,#FFB648,#FFDDA6 55%,#FFFFFF)}
h2{font-size:14px;font-weight:600;color:var(--text);margin:0 0 12px}
.btn{display:block;width:100%;height:48px;border:none;border-radius:14px;background:var(--accent);color:#0B0B0C;font-size:14px;font-weight:700;cursor:pointer;margin-top:8px}
.btn.btn-bottom{margin-top:auto}
.btn.btn-secondary{background:var(--tile);color:var(--text)}
.btn.btn-inline{width:auto;flex:1 1 100%;margin-top:0;padding:0 20px}
.btn.btn-small{display:inline-flex;align-items:center;justify-content:center;width:auto;height:36px;font-size:12px;padding:0 14px;margin-top:10px}
.fw-row{display:flex;align-items:center;justify-content:space-between;gap:14px;padding:14px 0}
.fw-row:first-child{padding-top:0}
.fw-row.fw-row-last{padding-bottom:0}
.fw-row-label{display:flex;flex-direction:column;gap:2px;min-width:0}
.fw-row-right{display:flex;align-items:center;gap:10px;flex-shrink:0}
.fw-row-right .btn-small{margin-top:0}
.fw-row-right .file-install-row{flex-wrap:nowrap}
.fw-row-right .file-row{flex:0 0 auto}
.fw-row + .fw-row{border-top:1px solid #2a2a2e}
.fw-row .file-name{display:block;max-width:220px}
.card-center{justify-content:center}
.btn:disabled{opacity:.5;cursor:default}
.select{background:var(--tile);color:var(--text);border:none;border-radius:10px;height:36px;padding:0 10px;font-size:13px;font-family:inherit;max-width:60%}
.tz-clock{font-size:32px;font-weight:700;margin-bottom:12px}
.file-native{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.file-row{display:flex;align-items:center;gap:10px;flex:1 1 220px;min-width:0}
.file-install-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.file-label{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 14px;border-radius:10px;background:var(--tile);color:var(--text);font-size:13px;font-weight:600;cursor:pointer;flex-shrink:0}
.file-name{font-size:12px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.status-line{font-size:12px;color:var(--muted);margin-top:6px}
.status-line:empty{margin-top:0;line-height:0}
.hk-row{display:flex;gap:12px;align-items:flex-start}
.hk-qr{width:104px;height:104px;padding:8px;box-sizing:border-box;border-radius:12px;background:#fff;display:flex;align-items:center;justify-content:center;flex-shrink:0;overflow:hidden}
.hk-qr img{width:100%;height:100%;object-fit:contain}
.hk-col{flex-grow:1;height:104px;box-sizing:border-box;display:flex;flex-direction:column;gap:8px;min-width:0}
.hk-code-row{display:flex;align-items:center;gap:0}
.hk-code-tile{flex:1;height:40px;border-radius:8px;background:var(--tile);display:flex;align-items:center;justify-content:center;font-size:17px;font-weight:700;letter-spacing:1px}
.hk-code-dash{color:var(--muted);padding:0 8px;display:flex;align-items:center;flex-shrink:0}
.hk-caption-wrap{flex-grow:1;display:flex;align-items:center}
.hk-caption{font-size:11px;color:var(--muted);line-height:1.4}
/* Сам журнал — всегда просто лента записей вниз, одной колонкой (это же
   текст, читать его удобнее подряд, а не вразбивку по плиткам). Карточка
   журнала теперь отдельная, на всю ширину (см. .card-wide) — обновляется
   сама, без кнопки, так что это не плитки, а просто список. */
.log-grid{display:grid;grid-template-columns:1fr;gap:8px;max-height:360px;overflow:auto;margin-top:10px}
.log-tile{position:relative;background:var(--tile);border-radius:10px;padding:8px 44px 8px 10px;font-size:12px;line-height:1.4;word-break:break-word}
/* Дата и время — две отдельные "таблетки" в одну строку, сам текст записи —
   отдельной строкой под ними, с обычным переносом (вторая строка текста
   начинается с того же левого края, что и первая, а не из-под даты/времени). */
.log-date{position:absolute;top:7px;right:10px;font-size:10px;color:var(--muted)}
.log-time{font-size:10px;color:var(--muted);margin-bottom:3px}
.log-msg{min-width:0}
.fw-top{display:flex;flex-direction:column;gap:18px}
@media (min-width:860px){
  .btn.btn-inline{flex:0 0 auto}
  .fw-top{flex-direction:row}
  .fw-top-col{flex:1}
  /* Телефон / узкий экран — карточки идут лентой вниз, как обычная веб-
     страница. Экран шире (открыли на ПК) — сами карточки выстраиваются
     плитками по 2 в ряд, а не одной узкой телефонной колонкой по центру. */
  .wrap{max-width:860px;display:grid;grid-template-columns:1fr 1fr;gap:14px;align-items:stretch}
  .wrap > .hdr, .wrap > p.note, .card-wide{grid-column:1 / -1}
  .card{margin-bottom:0}
  /* Карточки в одной строке сетки теперь растягиваются до высоты самой
     высокой из них (например, когда открыт журнал событий) — вместо того,
     чтобы соседняя карточка оставалась маленькой, а журнал нависал ниже. */
}
.code{font-family:'SF Mono',Consolas,monospace;font-size:22px;font-weight:700;letter-spacing:.06em;text-align:center;margin:4px 0 12px;color:var(--accent)}
p.note{font-size:12px;color:var(--muted);line-height:1.5;margin:0}
.wifi-row{display:flex;align-items:center;gap:12px}
.wifi-info{flex:1 1 auto;display:flex;align-items:center;justify-content:space-between;gap:12px;min-width:0;background:var(--tile);border-radius:8px;padding:6px 10px}
.wifi-text{display:flex;flex-direction:column;gap:2px;min-width:0}
.wifi-text .n{font-size:15px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wifi-text .i{font-size:12px;color:var(--muted)}
.wifi-info svg{flex-shrink:0}
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <div class="icon-circle"><svg width="20" height="20" viewBox="0 0 96 96" fill="none" stroke="#F5D547" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"><g transform="translate(-13,0)"><path d="M48 36V90"></path><path d="M48 35.5L43.2049 32.9883C33.6384 27.9773 37.2005 13.5 48 13.5"></path><path d="M36 90H60"></path><rect x="48" y="7" width="41" height="12" rx="6"></rect></g></svg></div>
    <h1>Торшер<span class="dot" id="dot"></span></h1>
  </div>

  <div class="card card-center">
    <div class="row">
      <span class="label">Питание</span>
      <button class="switch" id="powerSwitch" aria-label="Включить или выключить"><span class="knob"></span></button>
    </div>
    <div class="row" style="margin-top:16px">
      <span class="label">Яркость</span>
      <span class="val" id="brightVal">75%</span>
    </div>
    <input type="range" id="bright" min="1" max="100" value="75">
    <div class="row" style="margin-top:14px">
      <span class="label">Теплота света</span>
      <span class="val" id="kelvinVal">4500 K</span>
    </div>
    <input type="range" id="kelvin" min="2700" max="6500" step="50" value="4500">
  </div>

  <div class="card">
    <h2>Часовой пояс</h2>
    <div class="tz-clock" id="tzClock">—:—</div>
    <select id="tzSelect" class="select" style="width:100%;max-width:none;margin-bottom:12px">
      <option value="EET-2EEST,M3.5.0/3,M10.5.0/4">Киев, Украина</option>
      <option value="GMT0BST,M3.5.0/1,M10.5.0">Лондон</option>
      <option value="CET-1CEST,M3.5.0,M10.5.0/3">Берлин, Варшава, Париж, Рим</option>
      <option value="MSK-3">Москва</option>
      <option value="&lt;+03&gt;-3">Стамбул</option>
      <option value="EST5EDT,M3.2.0,M11.1.0">Нью-Йорк</option>
      <option value="PST8PDT,M3.2.0,M11.1.0">Лос-Анджелес</option>
      <option value="&lt;+04&gt;-4">Дубай</option>
      <option value="JST-9">Токио</option>
      <option value="UTC0">UTC (без перевода времени)</option>
    </select>
    <button class="btn btn-bottom" id="tzSetBtn">Задать</button>
    <div class="status-line" id="tzStatus"></div>
  </div>

  <div class="card">
    <h2>Wi-Fi сеть</h2>
    <div class="wifi-row" style="margin-bottom:12px">
      <div class="wifi-info">
        <div class="wifi-text">
          <span class="n" id="wifiCurrentSsid">—</span>
          <span class="i" id="wifiCurrentIp">—</span>
        </div>
        <svg role="img" aria-label="Качество сети" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke-width="2.2" stroke-linecap="round">
          <path id="wifiArcOuter" d="M2 8.5a15 15 0 0 1 20 0" stroke="var(--muted)"></path>
          <path id="wifiArcMid" d="M5 12.5a10 10 0 0 1 14 0" stroke="var(--muted)"></path>
          <path id="wifiArcInner" d="M8.5 16a5 5 0 0 1 7 0" stroke="var(--muted)"></path>
          <circle id="wifiDot" cx="12" cy="19.5" r="1.2" fill="var(--muted)" stroke="none"></circle>
        </svg>
      </div>
    </div>
    <p class="note" style="margin:0 0 10px">Если торшер нужно переключить на другую домашнюю сеть (или программы для Windows сейчас нет под рукой) — можно сделать это прямо отсюда, без программы.</p>
    <button class="btn btn-bottom" id="wifiForgetBtn">Сменить Wi-Fi сеть</button>
    <div class="status-line" id="wifiForgetStatus"></div>
  </div>

  <div class="card card-center">
    <h2>Добавить в Apple «Дом»</h2>
    <div class="hk-row">
      <div class="hk-qr"><img id="hkQr" alt="QR-код HomeKit"></div>
      <div class="hk-col">
        <div class="hk-code-row">
          <span class="hk-code-tile" id="hkCode1">----</span>
          <span class="hk-code-dash"><svg width="10" height="10" viewBox="0 0 10 10"><rect x="0.9" y="4.1" width="8.2" height="1.8" rx="0.9" fill="currentColor"></rect></svg></span>
          <span class="hk-code-tile" id="hkCode2">----</span>
        </div>
        <div class="hk-caption-wrap"><span class="hk-caption">«+» → «Добавить аксессуар» → «Ввести код вручную» — или наведи камеру на QR-код.</span></div>
      </div>
    </div>
  </div>

  <div class="card card-wide">
    <div class="fw-row">
      <div class="fw-row-label">
        <span class="label">Версия прошивки</span>
      </div>
      <div class="fw-row-right">
        <span class="val" id="fwVal">—</span>
      </div>
    </div>

    <div class="fw-row">
      <div class="fw-row-label">
        <span class="label">Доступное обновление</span>
        <span class="val" id="fwLatestVal">—</span>
      </div>
      <div class="fw-row-right">
        <button class="btn btn-small" id="fwCheckBtn">Проверить</button>
      </div>
    </div>
    <div class="status-line" id="fwCheckStatus" style="text-align:right"></div>

    <div class="fw-row">
      <div class="fw-row-label">
        <span class="label">Обновить вручную</span>
        <span class="val file-name" id="fwFileName">Файл не выбран</span>
      </div>
      <div class="fw-row-right">
        <div class="file-install-row">
          <div class="file-row">
            <input type="file" id="fwFile" accept=".bin" class="file-native">
            <label for="fwFile" class="file-label">Выбрать файл</label>
          </div>
          <button class="btn btn-small" id="fwBtn">Установить</button>
        </div>
      </div>
    </div>
    <div class="status-line" id="fwStatus" style="text-align:right"></div>

    <div class="fw-row fw-row-last">
      <div class="fw-row-label">
        <span class="label">Приложение для Windows</span>
      </div>
      <div class="fw-row-right">
        <button class="btn btn-secondary btn-small" id="winAppBtn">Скачать</button>
      </div>
    </div>
    <div class="status-line" id="winAppStatus" style="text-align:right"></div>
  </div>

  <div class="card card-wide">
    <h2>Журнал событий</h2>
    <p class="note" style="margin-bottom:10px">Включения/выключения с причиной, подключения/отключения Wi-Fi, заход в режим настройки, обновления прошивки. Время — настоящее, лампа берёт его сама из интернета. Обновляется само, без кнопки.</p>
    <div id="logBox" class="log-grid"></div>
  </div>

  <div class="card card-wide">
    <h2>Админ (временно)</h2>
    <p class="note" style="margin-bottom:10px">Для проверок во время разработки. Не трогает сохранённую Wi-Fi сеть и пару с HomeKit.</p>
    <div class="row">
      <span class="label">Тестовая точка доступа «Torsher-Test»</span>
      <button class="switch" id="testApSwitch" aria-label="Тестовая точка доступа"><span class="knob"></span></button>
    </div>
    <p class="note" style="margin:6px 0 0">Поднимает отдельную Wi-Fi-точку рядом с обычной работой лампы — проверить автоматическое открытие страницы при подключении, не сбрасывая настоящую сеть.</p>
    <div class="row" style="margin-top:16px">
      <span class="label">Без ограничения яркости (греется сильнее)</span>
      <button class="switch" id="brightCapSwitch" aria-label="Без ограничения яркости"><span class="knob"></span></button>
    </div>
    <p class="note" style="margin:6px 0 0">Обычно тёплый и холодный каналы вместе не превышают яркость одного канала на 100% — панель не греется сильнее. Здесь можно на время отключить это, чтобы проверить, насколько ярче при смешанном цвете.</p>
  </div>
</div>

<script>
var API = 'http://' + location.hostname + ':__API_PORT__';
var state = { on:false, bright:75, kelvin:4500 };
var adminPending = { testAp:false, brightCap:false }; // та же защита от "дёрганья", что и у остальных переключателей
var pendingBright = null, pendingKelvin = null, pendingTz = null;

var setDot = function(ok){ document.getElementById('dot').className = 'dot' + (ok ? ' on' : ''); };

var applyStatus = function(s){
  state.on = s.on; state.bright = s.bright; state.kelvin = s.kelvin;
  document.getElementById('powerSwitch').className = 'switch' + (s.on ? ' on' : '');
  if (pendingBright === null) {
    document.getElementById('bright').value = s.bright;
    document.getElementById('brightVal').textContent = s.bright + '%';
    document.getElementById('bright').style.setProperty('--p', s.bright + '%');
  }
  if (pendingKelvin === null) {
    document.getElementById('kelvin').value = s.kelvin;
    document.getElementById('kelvinVal').textContent = s.kelvin + ' K';
  }
  document.getElementById('fwVal').textContent = s.fw || '—';
  document.getElementById('wifiCurrentSsid').textContent = s.ssid || 'нет подключения';
  document.getElementById('wifiCurrentIp').textContent = s.ssid ? s.ip : '—';
  if (!adminPending.testAp) document.getElementById('testApSwitch').className = 'switch' + (s.testAp ? ' on' : '');
  if (!adminPending.brightCap) document.getElementById('brightCapSwitch').className = 'switch' + (s.brightCapOff ? ' on' : '');
  (function(){
    var rssi = s.ssid ? s.rssi : -100;
    var level = 0;
    if (rssi >= -55) level = 4;
    else if (rssi >= -65) level = 3;
    else if (rssi >= -75) level = 2;
    else if (rssi > -100) level = 1;
    var dot = document.getElementById('wifiDot');
    var inner = document.getElementById('wifiArcInner');
    var mid = document.getElementById('wifiArcMid');
    var outer = document.getElementById('wifiArcOuter');
    dot.setAttribute('fill', level >= 1 ? 'var(--text)' : 'var(--muted)');
    inner.setAttribute('stroke', level >= 2 ? 'var(--text)' : 'var(--muted)');
    mid.setAttribute('stroke', level >= 3 ? 'var(--text)' : 'var(--muted)');
    outer.setAttribute('stroke', level >= 4 ? 'var(--text)' : 'var(--muted)');
  })();
  if (pendingTz === null && s.tz) {
    var tzSel = document.getElementById('tzSelect');
    if ([].some.call(tzSel.options, function(o){ return o.value === s.tz; })) tzSel.value = s.tz;
    if (typeof updateTzClock === 'function') updateTzClock();
  }
};

var refresh = function(){
  fetch(API + '/api/status').then(function(r){ return r.json(); }).then(function(s){
    setDot(true); applyStatus(s);
  }).catch(function(){
    setDot(false); // без связи — точка сама становится красной, отдельный текст больше не нужен
  });
};

var sendSet = function(body){
  return fetch(API + '/api/set', { method:'POST', headers:{'Content-Type':'text/plain','X-Torsher-Source':'web'}, body: JSON.stringify(body) });
};

document.getElementById('powerSwitch').addEventListener('click', function(){
  var next = !state.on;
  state.on = next;
  this.className = 'switch' + (next ? ' on' : '');
  sendSet({ on: next }).then(refresh);
});

document.getElementById('testApSwitch').addEventListener('click', function(){
  var next = !this.classList.contains('on');
  this.className = 'switch' + (next ? ' on' : '');
  adminPending.testAp = true;
  fetch(API + '/api/admin/testap', { method:'POST', headers:{'Content-Type':'text/plain'}, body: JSON.stringify({ on: next }) })
    .finally(function(){ setTimeout(function(){ adminPending.testAp = false; refresh(); }, 1500); });
});

document.getElementById('brightCapSwitch').addEventListener('click', function(){
  var next = !this.classList.contains('on');
  this.className = 'switch' + (next ? ' on' : '');
  adminPending.brightCap = true;
  fetch(API + '/api/admin/brightcap', { method:'POST', headers:{'Content-Type':'text/plain'}, body: JSON.stringify({ on: next }) })
    .finally(function(){ setTimeout(function(){ adminPending.brightCap = false; refresh(); }, 1500); });
});

var brightInput = document.getElementById('bright');
brightInput.addEventListener('input', function(){
  pendingBright = this.value;
  document.getElementById('brightVal').textContent = this.value + '%';
  this.style.setProperty('--p', this.value + '%');
});
brightInput.addEventListener('change', function(){
  sendSet({ bright: parseInt(this.value, 10) }).then(function(){ pendingBright = null; refresh(); });
});

var kelvinInput = document.getElementById('kelvin');
kelvinInput.addEventListener('input', function(){
  pendingKelvin = this.value;
  document.getElementById('kelvinVal').textContent = this.value + ' K';
});
kelvinInput.addEventListener('change', function(){
  sendSet({ kelvin: parseInt(this.value, 10) }).then(function(){ pendingKelvin = null; refresh(); });
});

// Названия часовых поясов в select — это POSIX TZ-строки для самой лампы
// (с переходом на летнее время), а здесь — те же пояса, только как IANA-
// имена, чтобы часы над списком показывали браузеру понятное живое время.
var TZ_IANA = {
  'EET-2EEST,M3.5.0/3,M10.5.0/4': 'Europe/Kyiv',
  'GMT0BST,M3.5.0/1,M10.5.0': 'Europe/London',
  'CET-1CEST,M3.5.0,M10.5.0/3': 'Europe/Berlin',
  'MSK-3': 'Europe/Moscow',
  '<+03>-3': 'Europe/Istanbul',
  'EST5EDT,M3.2.0,M11.1.0': 'America/New_York',
  'PST8PDT,M3.2.0,M11.1.0': 'America/Los_Angeles',
  '<+04>-4': 'Asia/Dubai',
  'JST-9': 'Asia/Tokyo',
  'UTC0': 'UTC'
};
var updateTzClock = function(){
  var tz = document.getElementById('tzSelect').value;
  var iana = TZ_IANA[tz] || 'UTC';
  try {
    document.getElementById('tzClock').textContent = new Date().toLocaleTimeString('ru-RU', { timeZone: iana, hour:'2-digit', minute:'2-digit' });
  } catch (e) {
    document.getElementById('tzClock').textContent = '—:—';
  }
};
updateTzClock();
setInterval(updateTzClock, 10000);

// Раньше при простом выборе в списке (до нажатия "Задать") автообновление
// статуса каждые 1.5с видело pendingTz === null и перезаписывало select
// обратно на сохранённый на лампе часовой пояс — выбор визуально "сбрасывало".
// Теперь сам факт изменения списка уже блокирует эту перезапись.
document.getElementById('tzSelect').addEventListener('change', function(){
  pendingTz = this.value;
  updateTzClock();
});

document.getElementById('tzSetBtn').addEventListener('click', function(){
  var btn = this;
  var statusEl = document.getElementById('tzStatus');
  var tz = document.getElementById('tzSelect').value;
  btn.disabled = true;
  pendingTz = tz;
  sendSet({ tz: tz }).then(function(){
    pendingTz = null;
    btn.disabled = false;
    statusEl.textContent = 'Часовой пояс задан';
    refresh();
  }).catch(function(){
    pendingTz = null;
    btn.disabled = false;
    statusEl.textContent = 'Не получилось задать часовой пояс';
  });
});

document.getElementById('fwCheckBtn').addEventListener('click', function(){
  var btn = this;
  var statusEl = document.getElementById('fwCheckStatus');
  btn.disabled = true;
  statusEl.textContent = 'Проверяю на GitHub...';
  fetch(API + '/api/update/check', { method:'POST' })
    .then(function(r){ return r.json(); })
    .then(function(j){
      if (j.version) document.getElementById('fwLatestVal').textContent = j.version;
      if (!j.available) {
        statusEl.textContent = j.version ? 'Установлена последняя версия' : 'Не удалось получить версию с сервера';
        btn.disabled = false;
        return;
      }
      statusEl.textContent = 'Найдена версия ' + j.version + ' — скачиваю, устанавливаю. Лампа выключится на время обновления и включится сама, когда обновление будет установлено.';
      fetch(API + '/api/update/run', { method:'POST' }).catch(function(){});
      // Дальше лампа перезагрузится сама — дожидаться ответа не нужно,
      // кнопку оставляем выключенной, чтобы не нажали дважды подряд.
    })
    .catch(function(){
      statusEl.textContent = 'Не получилось связаться с лампой';
      btn.disabled = false;
    });
});

document.getElementById('winAppBtn').addEventListener('click', function(){
  var btn = this;
  var statusEl = document.getElementById('winAppStatus');
  btn.disabled = true;
  statusEl.textContent = 'Ищу последнюю версию на GitHub...';
  fetch('https://api.github.com/repos/maksimkylynchuk/torsher-app-win32/releases?per_page=100', { headers: { Accept: 'application/vnd.github+json' } })
    .then(function(r){ if (!r.ok) throw new Error('bad'); return r.json(); })
    .then(function(releases){
      var winReleases = releases
        .filter(function(r){ return typeof r.tag_name === 'string' && /^v\d/.test(r.tag_name); })
        .sort(function(a, b){ return new Date(b.published_at || b.created_at) - new Date(a.published_at || a.created_at); });
      if (!winReleases.length) throw new Error('none');
      var latest = winReleases[0];
      var asset = (latest.assets || []).find(function(a){ return /^Floor-Lamp-Setup-.*\.exe$/.test(a.name); });
      if (!asset) throw new Error('none');
      statusEl.textContent = 'Версия ' + latest.tag_name.replace(/^v/, '') + ' — скачивается';
      window.location.href = asset.browser_download_url;
      setTimeout(function(){ btn.disabled = false; }, 1500);
    })
    .catch(function(){
      statusEl.textContent = 'Не удалось найти установщик на GitHub';
      btn.disabled = false;
    });
});

document.getElementById('fwFile').addEventListener('change', function(){
  var f = this.files[0];
  document.getElementById('fwFileName').textContent = f ? f.name : 'Файл не выбран';
});

document.getElementById('fwBtn').addEventListener('click', function(){
  var btn = this;
  var file = document.getElementById('fwFile').files[0];
  var statusEl = document.getElementById('fwStatus');
  if (!file) { statusEl.textContent = 'Сначала выбери .bin файл прошивки'; return; }
  btn.disabled = true;
  statusEl.textContent = 'Загружаю (' + Math.round(file.size / 1024) + ' КБ)...';
  var fd = new FormData();
  fd.append('firmware', file, file.name || 'torsher.bin');
  fetch(API + '/api/ota?pwd=123321', { method:'POST', body: fd })
    .then(function(r){ return r.json().catch(function(){ return { ok: r.ok }; }); })
    .then(function(j){
      statusEl.textContent = j.ok ? 'Готово, лампа перезагружается...' : 'Ошибка обновления (неверный файл или пароль)';
      btn.disabled = false;
    })
    .catch(function(){
      statusEl.textContent = 'Соединение прервано — похоже, лампа уже перезагружается с новой прошивкой';
      btn.disabled = false;
    });
});

document.getElementById('wifiForgetBtn').addEventListener('click', function(){
  var statusEl = document.getElementById('wifiForgetStatus');
  if (!confirm('Торшер перезагрузится и поднимет свою сеть «Torsher-Setup» для новой настройки Wi-Fi. Эта страница станет недоступна, пока он не подключится заново. Продолжить?')) return;
  this.disabled = true;
  statusEl.textContent = 'Отправляю команду...';
  fetch(API + '/api/wifi/forget', { method:'POST' })
    .then(function(){
      statusEl.textContent = 'Готово — лампа перезагружается. Подключись к сети «Torsher-Setup» (пароль torsher123) и открой http://192.168.4.1, чтобы ввести новый Wi-Fi.';
    })
    .catch(function(){
      statusEl.textContent = 'Готово — лампа перезагружается. Подключись к сети «Torsher-Setup» (пароль torsher123) и открой http://192.168.4.1, чтобы ввести новый Wi-Fi.';
    });
});

var escapeHtml = function(s){
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
};
// Журнал теперь сам обновляется в фоне, без кнопки (попросили сделать это
// "в реальном времени"): просто опрашиваем /api/log на том же интервале,
// что и общий статус. Строка в логе — "[ДД.ММ ЧЧ:ММ:СС] текст"; дата и
// время показываются отдельными "таблетками", а сам текст — уже обычным
// абзацем на следующей строке (переносится как обычный текст, без
// нависания под дату/время).
var lastLogText = null;
var loadLog = function(){
  fetch(API + '/api/log')
    .then(function(r){ return r.text(); })
    .then(function(text){
      if (text === lastLogText) return; // не дёргаем вёрстку и скролл без нужды
      lastLogText = text;
      var box = document.getElementById('logBox');
      var wasAtBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 20;
      var lines = text.split('\n').filter(function(l){ return l.trim().length; });
      box.innerHTML = lines.map(function(line){
        var m = line.match(/^\[(\d\d\.\d\d)\s+(\d\d:\d\d:\d\d)\]\s*(.*)$/);
        var date = m ? m[1] : '';
        var time = m ? m[2] : '';
        var msg = escapeHtml(m ? m[3] : line);
        var dateEl = date ? '<span class="log-date">' + escapeHtml(date) + '</span>' : '';
        var timeEl = time ? '<div class="log-time">' + escapeHtml(time) + '</div>' : '';
        return '<div class="log-tile">' + dateEl + timeEl + '<div class="log-msg">' + msg + '</div></div>';
      }).join('');
      if (wasAtBottom) box.scrollTop = box.scrollHeight;
    })
    .catch(function(){});
};
loadLog();
setInterval(loadLog, 2000);

var base36Padded = function(value, length){
  var chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  var v = value, out = '';
  for (var i = 0; i < length; i++) { var d = v % 36n; out = chars[Number(d)] + out; v /= 36n; }
  return out;
};
var buildSetupUri = function(pairingCode, setupId, category){
  var code = String(pairingCode).replace(/\D/g, '');
  var value = 0n;
  value |= BigInt(category & 0xff) << 31n;
  value |= 1n << 28n;
  value |= BigInt(parseInt(code, 10));
  return 'X-HM://' + base36Padded(value, 9) + String(setupId).toUpperCase();
};
// Код из 8 цифр делим на 2 блока по 4 — так же, как в самой программе, а не
// стандартным форматом Apple (3-2-3 с двумя дефисами).
var splitPairingCode = function(code){
  var c = String(code).replace(/\D/g, '').padStart(8, '0');
  return [c.slice(0, 4), c.slice(4, 8)];
};

fetch(API + '/api/homekit').then(function(r){ return r.json(); }).then(function(hk){
  var parts = splitPairingCode(hk.pairingCode);
  document.getElementById('hkCode1').textContent = parts[0];
  document.getElementById('hkCode2').textContent = parts[1];
  var uri = buildSetupUri(hk.pairingCode, hk.setupId, hk.category);
  document.getElementById('hkQr').src = 'https://api.qrserver.com/v1/create-qr-code/?size=200x200&margin=8&data=' + encodeURIComponent(uri);
}).catch(function(){});

refresh();
setInterval(refresh, 1500);
</script>
</body>
</html>
)HTMLPAGE";

void webUiHome() {
  logEvent("Веб-интерфейс: открыта страница управления (" + webUi.client().remoteIP().toString() + ")");
  String html = String(WEBUI_HTML_TEMPLATE);
  html.replace("__API_PORT__", String(API_PORT));
  // Страница меняется с каждой прошивкой — запрещаем браузеру (и особенно
  // встроенному вьюеру captive-портала на телефоне) кэшировать её вообще,
  // иначе после обновления видна старая вёрстка, даже после "очистки кэша".
  webUi.sendHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  webUi.sendHeader("Pragma", "no-cache");
  webUi.send(200, "text/html", html);
}

// ------------------------------------------------------------------
// NetBIOS Name Service (порт 137) — чтобы на Windows открывался
// http://torsher/ (БЕЗ ".local"!) штатным, всегда работающим механизмом
// самого Windows, без Bonjour и без программы. В отличие от mDNS/.local,
// который Windows поддерживает лишь частично (см. комментарий у MDNS.begin
// ниже) — NetBIOS есть в Windows "из коробки" ещё с 90-х и работает
// надёжно всегда, пока комп и лампа в одной локальной сети (не через VPN).
WiFiUDP nbnsUdp;
const char *NBNS_NAME = "TORSHER"; // Windows: http://torsher/

void nbnsHandle() {
  int len = nbnsUdp.parsePacket();
  if (len <= 0) return;
  if (len < 50 || len > 256) { nbnsUdp.flush(); return; }  // не похоже на NBNS-запрос — игнор
  uint8_t buf[256];
  int got = nbnsUdp.read(buf, len);
  if (got < 50) return;

  // Вопрос начинается с байта 12: 1 байт длины имени (всегда 0x20 = 32 для
  // стандартной NetBIOS-кодировки), затем 32 закодированных байта.
  if (buf[12] != 0x20) return;

  // Декодируем имя: каждая пара символов A-P кодирует один исходный байт
  // (старший и младший полубайт + 'A'). Нас интересуют первые 7 символов
  // (имя "TORSHER"), остальное — заполнение пробелами и служебный суффикс.
  char decoded[16];
  for (int i = 0; i < 15; i++) {
    uint8_t hi = buf[13 + i * 2] - 'A';
    uint8_t lo = buf[13 + i * 2 + 1] - 'A';
    decoded[i] = (char)((hi << 4) | lo);
  }
  decoded[15] = 0;
  while (strlen(decoded) > 0 && decoded[strlen(decoded) - 1] == ' ') decoded[strlen(decoded) - 1] = 0;
  if (strcasecmp(decoded, NBNS_NAME) != 0) return;

  IPAddress ip = WiFi.localIP();
  uint8_t resp[64];
  memset(resp, 0, sizeof(resp));
  resp[0] = buf[0]; resp[1] = buf[1];      // тот же Transaction ID, что в запросе
  resp[2] = 0x84; resp[3] = 0x00;          // флаги: ответ, authoritative
  resp[6] = 0x00; resp[7] = 0x01;          // ANCOUNT = 1
  memcpy(resp + 12, buf + 12, 34);         // то же закодированное имя (34 байта: длина+имя+терминатор)
  resp[46] = 0x00; resp[47] = 0x20;        // TYPE = NB (0x0020)
  resp[48] = 0x00; resp[49] = 0x01;        // CLASS = IN
  // resp[50..53] = TTL = 0 (не кэшировать — уже обнулено выше memset'ом)
  resp[54] = 0x00; resp[55] = 0x06;        // RDLENGTH = 6 (2 байта флагов + 4 байта IP)
  resp[56] = 0x00; resp[57] = 0x00;        // NB_FLAGS = 0 (обычное уникальное имя)
  resp[58] = ip[0]; resp[59] = ip[1]; resp[60] = ip[2]; resp[61] = ip[3];

  nbnsUdp.beginPacket(nbnsUdp.remoteIP(), nbnsUdp.remotePort());
  nbnsUdp.write(resp, 62);
  nbnsUdp.endPacket();
}

// ------------------------------------------------------------------
// Своя страница точки доступа "Torsher-Setup" для телефона, вместо
// стандартной (и некрасивой) страницы HomeSpan — тёмная/янтарная, в стиле
// самого приложения. Поднимаем Wi-Fi AP, DNS-редирект (чтобы телефон сам
// показал страницу как "captive portal") и отдельный веб-сервер на 80 порту
// (сам API-сервер лампы (httpApi) занимает порт 8080 и тут не используется —
// в режиме точки доступа лампа ещё не подключена к домашней сети, так что
// порт не пересекается).
WebServer apPage(80);
DNSServer apDns;
const IPAddress AP_IP(192, 168, 4, 1);

// Та же иконка-лампа, что и на основной странице управления — чтобы
// вкладка браузера выглядела одинаково и во время настройки.
const char *FAVICON_LINK =
  "<link rel=\"icon\" href=\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 96 96'%3E"
  "%3Crect width='96' height='96' rx='22' fill='%230B0B0C'/%3E"
  "%3Cg fill='none' stroke='%23F5D547' stroke-width='8' stroke-linecap='round' stroke-linejoin='round' transform='translate%28-13,0%29'%3E"
  "%3Cpath d='M48 36V90'/%3E%3Cpath d='M48 35.5L43.2049 32.9883C33.6384 27.9773 37.2005 13.5 48 13.5'/%3E"
  "%3Cpath d='M36 90H60'/%3E%3Crect x='48' y='7' width='41' height='12' rx='6'/%3E%3C/g%3E%3C/svg%3E\">";

const char *AP_PAGE_CSS =
  "body{margin:0;background:#0B0B0C;color:#F4F4F5;font-family:'Segoe UI',Inter,sans-serif}"
  ".wrap{max-width:380px;margin:0 auto;padding:24px 18px}"
  "h1{font-size:18px;font-weight:700;margin:0 0 4px}"
  "p{font-size:13px;color:#8D8D93;margin:0 0 18px;line-height:1.4}"
  ".net{display:block;width:100%;box-sizing:border-box;text-align:left;padding:14px 16px;"
  "margin-bottom:8px;border-radius:14px;border:2px solid #161618;background:#161618;"
  "color:#F4F4F5;font-size:14px;text-decoration:none}"
  ".net:active{border-color:#F5D547}"
  "input{width:100%;box-sizing:border-box;height:48px;padding:0 14px;margin-bottom:12px;"
  "border-radius:14px;border:none;background:#202023;color:#F4F4F5;font-size:14px}"
  "button{width:100%;height:52px;border:none;border-radius:16px;background:#F5D547;"
  "color:#0B0B0C;font-size:15px;font-weight:700}"
  ".pwd-wrap{position:relative}"
  ".pwd-wrap input{padding-right:46px}"
  ".eye-btn{position:absolute;right:4px;top:4px;width:40px;height:40px;border:none;"
  "background:none;color:#8D8D93;display:flex;align-items:center;justify-content:center;padding:0}";

void apHome() {
  int n = WiFi.scanNetworks();
  String list = "";
  for (int i = 0; i < n; i++) {
    String ssid = WiFi.SSID(i);
    if (ssid.length() == 0) continue;
    list += "<a class=\"net\" href=\"/pick?ssid=" + ssid + "\">" + ssid + "</a>";
  }
  String html = "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>Torsher</title>" + String(FAVICON_LINK) + "<style>" + String(AP_PAGE_CSS) + "</style></head><body><div class=\"wrap\">"
    "<h1>Настройка торшера</h1><p>Выбери домашнюю сеть, к которой подключить лампу.</p>" +
    list + "</div></body></html>";
  apPage.send(200, "text/html", html);
}

void apPick() {
  String ssid = apPage.arg("ssid");
  String html = "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>Torsher</title>" + String(FAVICON_LINK) + "<style>" + String(AP_PAGE_CSS) + "</style></head><body><div class=\"wrap\">"
    "<h1>" + ssid + "</h1><p>Введи пароль от этой сети.</p>"
    "<form action=\"/save\" method=\"POST\">"
    "<input type=\"hidden\" name=\"ssid\" value=\"" + ssid + "\">"
    "<div class=\"pwd-wrap\">"
    "<input type=\"password\" id=\"pwdInput\" name=\"pwd\" placeholder=\"Пароль Wi-Fi\" autofocus>"
    "<button type=\"button\" class=\"eye-btn\" id=\"pwdEyeBtn\" aria-label=\"Показать пароль\">"
    "<svg id=\"pwdEyeIcon\" width=\"20\" height=\"20\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z\"></path><circle cx=\"12\" cy=\"12\" r=\"3\"></circle></svg>"
    "</button></div>"
    "<button type=\"submit\">Подключить</button></form>"
    "<script>document.getElementById('pwdEyeBtn').addEventListener('click',function(){"
    "var i=document.getElementById('pwdInput'),show=i.type==='password';i.type=show?'text':'password';"
    "document.getElementById('pwdEyeIcon').innerHTML=show"
    "?'<path d=\"M3 3l18 18\"></path><path d=\"M10.58 10.58a2 2 0 1 0 2.84 2.84\"></path><path d=\"M9.88 4.24A10.9 10.9 0 0 1 12 4c7 0 11 8 11 8a18.3 18.3 0 0 1-3.17 4.24M6.6 6.6C3.9 8.3 2 11 2 11s4 8 11 8a10.6 10.6 0 0 0 4.17-.84\"></path>'"
    ":'<path d=\"M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z\"></path><circle cx=\"12\" cy=\"12\" r=\"3\"></circle>';"
    "});</script>"
    "</div></body></html>";
  apPage.send(200, "text/html", html);
}

void apSave() {
  String ssid = apPage.arg("ssid");
  String pwd = apPage.arg("pwd");
  String html = "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>Torsher</title>" + String(FAVICON_LINK) + "<style>" + String(AP_PAGE_CSS) + "</style></head><body><div class=\"wrap\">"
    "<h1>Готово</h1><p>Торшер перезагружается и подключается к «" + ssid + "».</p>"
    "</div></body></html>";
  apPage.send(200, "text/html", html);
  if (ssid.length()) {
    logEvent("Настройка: получена новая сеть \"" + ssid + "\", перезагрузка");
    delay(300);
    homeSpan.setWifiCredentials(ssid.c_str(), pwd.c_str());
    delay(300);
    ESP.restart();
  }
}

// Вызывается HomeSpan вместо своей стандартной страницы настройки (см.
// homeSpan.setApFunction ниже) — когда лампа не привязана ни к одной сети
// (или долгое удержание кнопки 2, см. handleButtons).
void customSetupAP() {
  logEvent("Режим настройки: поднимаю точку доступа Torsher-Setup");
  // Страница управления (порт 80) и страница точки доступа ниже (тоже порт
  // 80) никогда не работают одновременно, но пока обе — просто C++ объекты,
  // сокет на 80 порту реально занят только у той, что уже вызвала begin().
  // Освобождаем порт перед тем, как точка доступа возьмёт его себе.
  webUi.stop();
  WiFi.mode(WIFI_AP);
  WiFi.softAPConfig(AP_IP, AP_IP, IPAddress(255, 255, 255, 0));
  WiFi.softAP("Torsher-Setup", "torsher123");
  delay(200);

  apDns.start(53, "*", AP_IP);            // любое DNS-имя ведёт сюда — телефон сам предложит открыть страницу
  apPage.on("/", HTTP_GET, apHome);
  apPage.on("/pick", HTTP_GET, apPick);
  apPage.on("/save", HTTP_POST, apSave);
  apPage.onNotFound(apHome);              // стандартные captive-portal запросы ОС тоже ведём на главную
  apPage.begin();
  Serial.println("[НАСТРОЙКА] точка доступа Torsher-Setup поднята, страница на 192.168.4.1");

  // HomeSpan ждёт от нас, что мы не выйдем из функции, пока не вызовем
  // setWifiCredentials() (внутри apSave) — тот сам перезапускает устройство,
  // так что этот цикл просто крутит DNS и веб-страницу до самого рестарта.
  while (true) {
    apDns.processNextRequest();
    apPage.handleClient();
    homeSpan.poll();  // без этого сенсорные кнопки не работали, пока лампа
                       // раздаёт "Torsher-Setup" — они обрабатываются внутри
                       // TouchButton::loop() у HomeSpan-сервиса, а он
                       // опрашивается только через homeSpan.poll(), которого
                       // в этом отдельном цикле раньше не было вовсе
    delay(2);
  }
}

// ------------------------------------------------------------------
void wifiBegin(const char *ssid, const char *pwd) {
  WiFi.begin(ssid, pwd);
  WiFi.setAutoReconnect(true);  // кратковременные разрывы (роутер моргнул и т.п.) чинятся сами
  WiFi.setTxPower(WIFI_POWER_19_5dBm);   // максимум — пробуем перебить металл и провода у антенны
  // Без этого ESP32 по умолчанию усыпляет Wi-Fi-радио между пакетами (power save),
  // и из-за этого периодически пропускает входящие mDNS-запросы (torsher.local) —
  // домен тогда отвечает через раз или вообще не находится с телефона/компьютера.
  // Отключаем энергосбережение Wi-Fi — лампа всё равно питается от сети, а не от
  // батарейки, так что экономить тут нечего, зато torsher.local будет находиться
  // быстро и стабильно.
  WiFi.setSleep(false);
  // Проверено отдельно: дребезг mDNS-объявления был НЕ из-за IPv6 (отключали —
  // дребезг остался тем же), а из-за того, что HomeSpan сам переименовывал
  // mDNS-хост лампы при первом подключении к Wi-Fi (см. комментарий у
  // homeSpan.begin() ниже) — это и было настоящей причиной, почему
  // torsher.local не резолвился на Mac/iPhone. IPv6 тут ни при чём и не
  // мешает, так что включаем обратно — лишним не будет.
  WiFi.STA.enableIPv6(true);
}

void setup() {
  Serial.begin(115200);
  LittleFS.begin(true);   // true = отформатировать, если файловой системы ещё нет
  logEvent("--- Включение / перезагрузка лампы, прошивка " + String(FW_VERSION) + " ---");
  logEvent("Причина перезагрузки: " + resetReasonText(esp_reset_reason()));

  WiFi.onEvent([](WiFiEvent_t event, WiFiEventInfo_t info) {
    if (event == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
      logEvent("Wi-Fi: отключение (" + wifiDisconnectReasonText(info.wifi_sta_disconnected.reason) + ")");
    } else if (event == ARDUINO_EVENT_WIFI_STA_GOT_IP) {
      logEvent("Wi-Fi: подключено, IP " + WiFi.localIP().toString());
      // Настоящее время лампа берёт сама из интернета по NTP — не зависит от
      // того, включён ли в этот момент какой-то конкретный компьютер.
      // Часовой пояс — тот, что выбран в веб-интерфейсе (по умолчанию Киев).
      applyTz(getStoredTz());
      configTime(0, 0, "pool.ntp.org", "time.google.com", "time.cloudflare.com");
    }
  });
  pinMode(8, OUTPUT);
  digitalWrite(8, HIGH);   // синий светодиод на плате — постоянно выключен
  homeSpan.setWifiBegin(wifiBegin);

  homeSpan.setApSSID("Torsher-Setup");
  homeSpan.setApPassword("torsher123");
  homeSpan.setApFunction(customSetupAP);                       // своя страница вместо стандартной HomeSpan
  homeSpan.enableOTA(OTA_PASSWORD);                            // прошивка по Wi-Fi из Arduino IDE
  homeSpan.setSketchVersion(FW_VERSION);

  // ВАЖНО: своё mDNS (torsher.local + доп. http-сервисы) нужно поднимать
  // ДО homeSpan.begin() — так рекомендует сам HomeSpan: если он обнаруживает
  // уже запущенный mDNS, то добавляет свою HAP-службу (для сопряжения с
  // Apple «Дом») поверх неё, с тем же именем хоста. Раньше это делалось
  // ПОСЛЕ homeSpan.begin() — то есть mDNS с именем "torsher" запускался уже
  // ПОВТОРНО поверх того, что HomeSpan успел поднять сам под своё имя, и
  // ломал/подменял то, что телефон видит при сопряжении — отсюда и ошибка
  // "Не удается добавить аксессуар" (-6756), не зависящая от QR/кода вручную.
  if (MDNS.begin(MDNS_NAME)) {
    MDNS.addService("http", "tcp", API_PORT);
    MDNS.addService("http", "tcp", 80);
    Serial.printf("[ЛАМПА] mDNS: %s.local\n", MDNS_NAME);
  } else {
    Serial.println("[ЛАМПА] mDNS не запустился");
  }

  // По умолчанию HomeSpan сам слушает HomeKit-сопряжение на порту 80 — а мы
  // этот же порт 80 заняли под свою веб-страницу управления (WebServer
  // webUi(80)). Из-за конфликта телефон при сопряжении попадал не на
  // настоящий HomeKit-сервер, а на нашу HTML-страницу — отсюда и ошибка
  // "Не удается добавить аксессуар" (-6756), не исчезавшая ни от сброса
  // привязки, ни от переустановки mDNS. Отдаём HomeKit отдельный порт.
  homeSpan.setPortNum(1201);
  homeSpan.setPairCallback([](boolean status) {
    logEvent(status ? "HomeKit: лампа привязана к «Дому»" : "HomeKit: лампа отвязана от «Дома»");
  });
  // НАЙДЕНА НАСТОЯЩАЯ ПРИЧИНА, почему torsher.local не резолвился ни на
  // Mac, ни на iPhone (а IP и служба Wi-Fi-сканеров — видны): HomeSpan при
  // первом подключении к Wi-Fi сам повторно вызывает MDNS.begin(), но уже
  // СО СВОИМ именем — hostNameBase (по умолчанию, раз мы не передавали
  // третий параметр в begin()) плюс 6 байт ID аксессуара, то есть что-то
  // вроде "HomeSpan-AABBCCDDEEFF". Так как mDNS-хост на ESP32 общий на
  // всё устройство, это молча ПЕРЕИМЕНОВЫВАЕТ лампу, затирая "torsher",
  // который мы сами подняли чуть выше в setup(). Explicitly задаём и базу
  // имени, и пустой суффикс — тогда повторный begin() внутри HomeSpan
  // поднимет mDNS с тем же именем "torsher", что и было, без переименования.
  homeSpan.setHostNameSuffix("");
  homeSpan.begin(Category::Lighting, "Floor Lamp", MDNS_NAME);

  // Фиксированные код пары и Setup ID — см. комментарий у HK_PAIRING_CODE
  // выше. Вызываются ПОСЛЕ homeSpan.begin(): до этого момента NVS ещё не
  // инициализирована, и сохранение кода могло не выполниться.
  homeSpan.setPairingCode(HK_PAIRING_CODE);
  homeSpan.setQRID(HK_QR_SETUP_ID);

  // Раньше тут были ещё три отдельных аксессуара-переключателя ("Тёплый" /
  // "Смешанный" / "Холодный") как обходной путь для выбора температуры цвета
  // без родной характеристики ColorTemperature. Теперь она есть прямо на
  // самой лампе (см. Lamp()), и три лишних плитки в "Доме" больше не нужны —
  // их придётся один раз вручную удалить из "Дома" на телефоне, сама лампа
  // их больше не публикует.
  new SpanAccessory();
    new Service::AccessoryInformation();
      new Characteristic::Identify();
      new Characteristic::Name("Floor Lamp");
      new Characteristic::FirmwareRevision(FW_VERSION);
    Lamp *lamp = new Lamp();

  g_lamp = lamp;

  // mDNS и его http-службы уже подняты выше, до homeSpan.begin() — см. комментарий там.
  // Нужно явно подписаться на этот заголовок — иначе httpApi.header() ниже
  // всегда будет возвращать пустую строку, даже если браузер/программа его
  // прислали. По нему отличаем, кто именно прислал команду: программа для
  // Windows или собственная веб-страница лампы (см. apiSet/apiSrcLabel) —
  // с одного и того же ПК у них может быть один и тот же IP, так что по
  // IP отличить их нельзя, только по этому заголовку.
  const char *apiHeaderKeys[] = {"X-Torsher-Source"};
  httpApi.collectHeaders(apiHeaderKeys, 1);

  httpApi.on("/api/log", HTTP_GET, []() {
    apiCors();
    File f = LittleFS.open(LOG_PATH, "r");
    if (!f) { httpApi.send(200, "text/plain; charset=utf-8", "(журнал пока пуст)"); return; }
    httpApi.streamFile(f, "text/plain; charset=utf-8");
    f.close();
  });
  httpApi.on("/api/status", HTTP_GET, apiStatus);
  httpApi.on("/api/set", HTTP_POST, apiSet);
  httpApi.on("/api/set", HTTP_OPTIONS, apiOptions);
  httpApi.on("/api/update/check", HTTP_POST, apiUpdateCheck);
  httpApi.on("/api/update/run", HTTP_POST, apiUpdateRun);
  httpApi.on("/api/ota", HTTP_POST, apiOtaComplete, apiOtaUpload);
  httpApi.on("/api/homekit", HTTP_GET, apiHomeKit);
  httpApi.on("/api/wifi/forget", HTTP_POST, apiWifiForget);
  httpApi.on("/api/admin/testap", HTTP_POST, apiAdminTestAp);
  httpApi.on("/api/admin/brightcap", HTTP_POST, apiAdminBrightCap);
  httpApi.begin();
  Serial.printf("[ЛАМПА] локальный API на порту %d\n", API_PORT);

  nbnsUdp.begin(137);
  Serial.println("[ЛАМПА] NetBIOS: http://torsher/ (для Windows, без .local)");

  webUi.on("/", HTTP_GET, webUiHome);
  webUi.onNotFound(webUiHome);
  webUi.begin();
  Serial.println("[ЛАМПА] страница управления: http://torsher.local (без программы)");

  offUdp.begin(OFF_UDP_PORT);
  Serial.printf("[ЛАМПА] быстрое выключение по UDP на порту %d\n", OFF_UDP_PORT);

  Serial.printf("[ЛАМПА] прошивка версии %s\n", FW_VERSION);
}

// (Было предположение, что HomeSpan время от времени "перехватывает" mDNS
// под себя, и из-за этого раньше тут стоял периодический повторный
// MDNS.begin() каждые 15 сек. На деле всё было наоборот: именно повторный
// begin() поверх уже работающего mDNS ломал HomeKit-сопряжение — см.
// комментарий у MDNS.begin() в setup(). Правильно — поднять mDNS один раз,
// ДО homeSpan.begin(), и после этого его не трогать; HomeSpan сам
// переанонсирует свою службу на уровне ниже, без полного begin().)

// Если ПОСЛЕ ПЕРЕЗАГРУЗКИ лампа так и не смогла ни разу подключиться к
// сохранённой сети (например, в captive-портале ввели неверный пароль) —
// Wi-Fi-модуль молча остаётся в состоянии "не подключено" без каких-либо
// признаков этого: лампа не на домашней сети, но и свою "Torsher-Setup"
// тоже не поднимает, то есть пропадает из вида полностью. Чтобы не висеть
// так молча, через WIFI_RETRY_MS после загрузки принудительно возвращаемся
// в режим настройки (то же самое, что долгое удержание кнопки 2).
//
// ВАЖНО: это должно срабатывать ТОЛЬКО пока за весь этот запуск лампа ещё
// ни разу не подключалась (wifiEverConnected == false) — то есть именно
// при подозрении на неверный пароль сразу после перезагрузки. Раньше
// проверка не учитывала это и срабатывала при ЛЮБОМ разрыве связи дольше
// 45 сек, даже если лампа уже нормально работала в сети — а это у любого
// роутера бывает (перезагрузка роутера, помехи, роуминг) и само
// восстанавливается — в такой момент лампа зря сбрасывалась в
// "Torsher-Setup", хотя пароль был верным и всё бы само переподключилось.
// Обычный кратковременный разрыв связи после первого успешного
// подключения ESP32 чинит сам (встроенный автопереподключ), без нашего
// вмешательства.
const unsigned long WIFI_RETRY_MS = 45000;
unsigned long wifiDisconnectedSince = 0;
bool wifiEverConnected = false;

void loop() {
  homeSpan.poll();
  httpApi.handleClient();
  webUi.handleClient();
  pollOffUdp();
  nbnsHandle();
  if (g_testApOn) g_testApDns.processNextRequest();
  if (g_lamp) g_lamp->kelvinSaveTick();

  static bool timeSyncLogged = false;
  if (!timeSyncLogged && timeIsSynced()) {
    timeSyncLogged = true;
    logEvent("Время: получено точное время из интернета (NTP)");
  }

  if (WiFi.status() == WL_CONNECTED) {
    wifiEverConnected = true;
    wifiDisconnectedSince = 0;
  } else if (!wifiEverConnected) {
    if (!wifiDisconnectedSince) {
      wifiDisconnectedSince = millis();
    } else if (millis() - wifiDisconnectedSince > WIFI_RETRY_MS) {
      logEvent("Wi-Fi: после перезагрузки 45с нет соединения — похоже на неверный пароль, возврат в Torsher-Setup");
      wifiDisconnectedSince = 0;
      homeSpan.processSerialCommand("A");   // блокирует loop() внутри customSetupAP() до перезагрузки
    }
  }
  // else: уже подключались в этом запуске — обычный разрыв связи оставляем
  // штатному автопереподключению Wi-Fi, в "Torsher-Setup" больше не лезем.

  // Периодического MDNS.begin() здесь больше нет: повторный begin() поверх
  // уже работающего mDNS — ровно то, что ломало сопряжение с HomeKit (см.
  // комментарий в setup()); он к тому же ничего не делал полезного — после
  // первого успешного begin() второй всегда возвращал false и ничего не
  // переанонсировал, то есть был мёртвым кодом.
}
