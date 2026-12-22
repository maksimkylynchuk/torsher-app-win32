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

// ====== РЕЖИМ ======
// 1 = ТЕСТ на умной ленте WS2815, 0 = ЛАМПА (два AO3400)
#define TEST_STRIP 0
const int  PIN_STRIP = 7;

#define USE_TTP223 1
const int  TEST_LEDS = 10;
const bool SWAP_RG   = true;

// ====== ПРОШИВКА ======
// Меняй этот номер при каждой новой версии, иначе лампа скажет «обновлений нет»
const char *FW_VERSION = "1.10.0";
const char *MDNS_NAME  = "torsher";     // лампа будет видна в сети как torsher.local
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
const char *UPDATE_VERSION_URL = "https://raw.githubusercontent.com/ИМЯ_НА_GITHUB/torsher-fw/main/version.txt";
const char *UPDATE_BIN_URL     = "https://github.com/ИМЯ_НА_GITHUB/torsher-fw/releases/latest/download/torsher.bin";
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
// Три плитки-сцены для HomeKit/Siri — по одной на характерную точку шкалы
const int PRESET_WARM_K = 2700, PRESET_MIX_K = 4500, PRESET_COLD_K = 6500;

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
struct Lamp : Service::LightBulb {
  SpanCharacteristic *power, *level;
  LedPin *warmPin = nullptr, *coldPin = nullptr;
  Pixel *strip = nullptr;
  TouchButton b1{PIN_TOUCH1}, b2{PIN_TOUCH2};
  float curWarm = 0, curCold = 0;
  uint32_t lastTick = 0, bothSince = 0;
  bool updateRequested = false;
  int kelvin = 4500;
  Preferences prefs;

  Lamp() : Service::LightBulb() {
    power = new Characteristic::On(0, true);
    level = new Characteristic::Brightness(100, true);
    level->setRange(1, 100, 1);

    prefs.begin("torsher", false);
    kelvin = prefs.getUShort("kelvin", 4500);

#if TEST_STRIP
    strip = new Pixel(PIN_STRIP);
#else
    warmPin = new LedPin(PIN_WARM, 0, PWM_FREQ);
    coldPin = new LedPin(PIN_COLD, 0, PWM_FREQ);
#endif

    b1.calibrate();
    b2.calibrate();
  }

  boolean update() override { return true; }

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
    prefs.putUShort("kelvin", kelvin);
    if (!power->getVal()) power->setVal(true);
  }

  void targets(float &w, float &c) {
    if (!power->getNewVal()) { w = c = 0; return; }
    float b = level->getNewVal() / 100.0;
    b = b * b;
    float r = (float)(kelvin - KELVIN_MIN) / (KELVIN_MAX - KELVIN_MIN);
    if (r < 0) r = 0;
    if (r > 1) r = 1;
    w = 100 * b * (1.0 - r);   // тёплый канал
    c = 100 * b * r;           // холодный канал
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

    // Пока качается — мигаем тёплым
    httpUpdate.onProgress([this](int cur, int total) {
      bool on = (millis() / 250) % 2;
      setRaw(on ? 30 : 0, 0);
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
      if (now - bothSince > RESET_HOLD_MS) { homeSpan.processSerialCommand("U"); bothSince = 0; }
      b1.longFired = b2.longFired = true;
      b1.extraFired = b2.extraFired = true;
    } else bothSince = 0;

    // Кнопка 1
    if (t1 && !b1.down) { b1.down = true; b1.downAt = now; b1.longFired = false; b1.extraFired = false; }
    if (t1 && b1.down && !b1.longFired && !t2 && now - b1.downAt > LONG_PRESS_MS) {
      b1.longFired = true;
      if (power->getVal()) power->setVal(false);            // удержание = выкл
    }
    if (t1 && b1.down && !b1.extraFired && !t2 && now - b1.downAt > UPDATE_HOLD_MS) {
      b1.extraFired = true;
      updateRequested = true;                               // удержание 5 сек = обновление
    }
    if (!t1 && b1.down) {
      b1.down = false;
      if (!b1.longFired && now - b1.downAt > 40) {
        if (!power->getVal()) power->setVal(true);
        else nextBrightness();
      }
    }

    // Кнопка 2
    if (t2 && !b2.down) { b2.down = true; b2.downAt = now; b2.longFired = false; }
    if (t2 && b2.down && !b2.longFired && !t1 && now - b2.downAt > RESET_HOLD_MS) {
      b2.longFired = true;
      homeSpan.processSerialCommand("A");
    }
    if (!t2 && b2.down) {
      b2.down = false;
      if (!b2.longFired && now - b2.downAt > 40) {
        if (!power->getVal()) power->setVal(true);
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
// Отдельная плитка-переключатель режима света. Нажал — лампа переключилась
// на этот режим и включилась, сама плитка через мгновение гаснет обратно
// (как кнопка-сцена), чтобы можно было нажать её снова.
struct ModeSwitch : Service::Switch {
  SpanCharacteristic *on;
  Lamp *lamp;
  int presetKelvin;
  uint32_t offAt = 0;

  ModeSwitch(Lamp *l, int k) : Service::Switch() {
    lamp = l;
    presetKelvin = k;
    on = new Characteristic::On(false);
  }

  boolean update() override {
    if (on->getNewVal()) {
      lamp->setKelvin(presetKelvin);
      offAt = millis() + 400;
    }
    return true;
  }

  void loop() override {
    if (offAt && millis() > offAt) {
      on->setVal(false);
      offAt = 0;
    }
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
    g_lamp->power->setVal(false);
  }
}

void apiCors() {
  httpApi.sendHeader("Access-Control-Allow-Origin", "*");
}

void apiStatus() {
  apiCors();
  if (!g_lamp) { httpApi.send(503, "application/json", "{\"error\":\"not ready\"}"); return; }
  String json = "{\"on\":" + String(g_lamp->power->getVal() ? "true" : "false") +
                ",\"bright\":" + String(g_lamp->level->getVal()) +
                ",\"kelvin\":" + String(g_lamp->kelvin) +
                ",\"fw\":\"" + FW_VERSION + "\"" +
                ",\"ip\":\"" + WiFi.localIP().toString() + "\"" +
                ",\"ssid\":\"" + WiFi.SSID() + "\"}";
  httpApi.send(200, "application/json", json);
}

// Маленький разбор JSON-тела без сторонней библиотеки — нам нужны только
// известные ключи, так что полноценный парсер не нужен.
void apiSet() {
  apiCors();
  if (!g_lamp) { httpApi.send(503, "application/json", "{\"error\":\"not ready\"}"); return; }
  String body = httpApi.arg("plain");

  if (body.indexOf("\"on\":true") >= 0)  g_lamp->power->setVal(true);
  if (body.indexOf("\"on\":false") >= 0) g_lamp->power->setVal(false);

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
    if (!g_otaAuthOk) { Serial.println("[ОБНОВЛЕНИЕ] неверный пароль, отклонено"); return; }
    Serial.printf("[ОБНОВЛЕНИЕ] заливка файла: %s\n", upload.filename.c_str());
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
    if (Update.end(true)) Serial.printf("[ОБНОВЛЕНИЕ] успешно, %u байт\n", upload.totalSize);
    else Update.printError(Serial);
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
  httpApi.sendHeader("Access-Control-Allow-Headers", "Content-Type");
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
  Serial.println("[WiFi] запрос на смену сети от программы");
  delay(200);
  homeSpan.processSerialCommand("A");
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
  "color:#0B0B0C;font-size:15px;font-weight:700}";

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
    "<title>Torsher</title><style>" + String(AP_PAGE_CSS) + "</style></head><body><div class=\"wrap\">"
    "<h1>Настройка торшера</h1><p>Выбери домашнюю сеть, к которой подключить лампу.</p>" +
    list + "</div></body></html>";
  apPage.send(200, "text/html", html);
}

void apPick() {
  String ssid = apPage.arg("ssid");
  String html = "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>Torsher</title><style>" + String(AP_PAGE_CSS) + "</style></head><body><div class=\"wrap\">"
    "<h1>" + ssid + "</h1><p>Введи пароль от этой сети.</p>"
    "<form action=\"/save\" method=\"POST\">"
    "<input type=\"hidden\" name=\"ssid\" value=\"" + ssid + "\">"
    "<input type=\"password\" name=\"pwd\" placeholder=\"Пароль Wi-Fi\" autofocus>"
    "<button type=\"submit\">Подключить</button></form></div></body></html>";
  apPage.send(200, "text/html", html);
}

void apSave() {
  String ssid = apPage.arg("ssid");
  String pwd = apPage.arg("pwd");
  String html = "<!doctype html><html lang=\"ru\"><head><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>Torsher</title><style>" + String(AP_PAGE_CSS) + "</style></head><body><div class=\"wrap\">"
    "<h1>Готово</h1><p>Торшер перезагружается и подключается к «" + ssid + "».</p>"
    "</div></body></html>";
  apPage.send(200, "text/html", html);
  if (ssid.length()) {
    Serial.printf("[НАСТРОЙКА] сохраняю сеть \"%s\"\n", ssid.c_str());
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
    delay(2);
  }
}

// ------------------------------------------------------------------
void wifiBegin(const char *ssid, const char *pwd) {
  WiFi.begin(ssid, pwd);
  WiFi.setTxPower(WIFI_POWER_19_5dBm);   // максимум — пробуем перебить металл и провода у антенны
  // Без этого ESP32 по умолчанию усыпляет Wi-Fi-радио между пакетами (power save),
  // и из-за этого периодически пропускает входящие mDNS-запросы (torsher.local) —
  // домен тогда отвечает через раз или вообще не находится с телефона/компьютера.
  // Отключаем энергосбережение Wi-Fi — лампа всё равно питается от сети, а не от
  // батарейки, так что экономить тут нечего, зато torsher.local будет находиться
  // быстро и стабильно.
  WiFi.setSleep(false);
}

void setup() {
  Serial.begin(115200);
  pinMode(8, OUTPUT);
  digitalWrite(8, HIGH);   // синий светодиод на плате — постоянно выключен
  homeSpan.setWifiBegin(wifiBegin);

  homeSpan.setApSSID("Torsher-Setup");
  homeSpan.setApPassword("torsher123");
  homeSpan.setApFunction(customSetupAP);                       // своя страница вместо стандартной HomeSpan
  homeSpan.enableOTA(OTA_PASSWORD);                            // прошивка по Wi-Fi из Arduino IDE
  homeSpan.setSketchVersion(FW_VERSION);
  homeSpan.begin(Category::Lighting, "Floor Lamp");

  // Фиксированные код пары и Setup ID — см. комментарий у HK_PAIRING_CODE
  // выше. Вызываются ПОСЛЕ homeSpan.begin(): до этого момента NVS ещё не
  // инициализирована, и сохранение кода могло не выполниться.
  homeSpan.setPairingCode(HK_PAIRING_CODE);
  homeSpan.setQRID(HK_QR_SETUP_ID);

  new SpanAccessory();
    new Service::AccessoryInformation();
      new Characteristic::Identify();
      new Characteristic::Name("Floor Lamp");
      new Characteristic::FirmwareRevision(FW_VERSION);
    Lamp *lamp = new Lamp();

  new SpanAccessory();
    new Service::AccessoryInformation();
      new Characteristic::Identify();
      new Characteristic::Name("Тёплый");
    new ModeSwitch(lamp, PRESET_WARM_K);

  new SpanAccessory();
    new Service::AccessoryInformation();
      new Characteristic::Identify();
      new Characteristic::Name("Смешанный");
    new ModeSwitch(lamp, PRESET_MIX_K);

  new SpanAccessory();
    new Service::AccessoryInformation();
      new Characteristic::Identify();
      new Characteristic::Name("Холодный");
    new ModeSwitch(lamp, PRESET_COLD_K);

  g_lamp = lamp;

  // Локальный веб-API для программы на компьютере + mDNS (torsher.local)
  if (MDNS.begin(MDNS_NAME)) {
    MDNS.addService("http", "tcp", API_PORT);
    Serial.printf("[ЛАМПА] mDNS: %s.local\n", MDNS_NAME);
  } else {
    Serial.println("[ЛАМПА] mDNS не запустился");
  }
  httpApi.on("/api/status", HTTP_GET, apiStatus);
  httpApi.on("/api/set", HTTP_POST, apiSet);
  httpApi.on("/api/set", HTTP_OPTIONS, apiOptions);
  httpApi.on("/api/update/check", HTTP_POST, apiUpdateCheck);
  httpApi.on("/api/update/run", HTTP_POST, apiUpdateRun);
  httpApi.on("/api/ota", HTTP_POST, apiOtaComplete, apiOtaUpload);
  httpApi.on("/api/homekit", HTTP_GET, apiHomeKit);
  httpApi.on("/api/wifi/forget", HTTP_POST, apiWifiForget);
  httpApi.begin();
  Serial.printf("[ЛАМПА] локальный API на порту %d\n", API_PORT);

  offUdp.begin(OFF_UDP_PORT);
  Serial.printf("[ЛАМПА] быстрое выключение по UDP на порту %d\n", OFF_UDP_PORT);

  Serial.printf("[ЛАМПА] прошивка версии %s\n", FW_VERSION);
}

// HomeSpan сам активно использует mDNS для анонса HomeKit-аксессуара, и
// работает с ним в своём собственном цикле (homeSpan.poll()) — есть шанс,
// что он время от времени переустанавливает mDNS-имя устройства под себя,
// из-за чего наше "torsher" могло "слетать" почти сразу после того, как мы
// один раз выставили его в setup(). Поэтому не полагаемся на один
// однократный вызов при старте, а подтверждаем своё mDNS-имя регулярно —
// MDNS.begin()/addService() безопасно вызывать повторно (не делают ничего
// плохого, если имя и так уже наше).
unsigned long lastMdnsRefresh = 0;

void loop() {
  homeSpan.poll();
  httpApi.handleClient();
  pollOffUdp();

  if (millis() - lastMdnsRefresh > 15000) {
    lastMdnsRefresh = millis();
    if (MDNS.begin(MDNS_NAME)) {
      MDNS.addService("http", "tcp", API_PORT);
    }
  }
}
