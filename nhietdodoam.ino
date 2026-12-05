
#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_SHT31.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <RTClib.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <time.h>
#include <math.h>

// ============================================
// 1. CAU HINH WIFI
// ============================================

const char* WIFI_SSID = "ESP32_TEST";

const char* WIFI_PASSWORD =
  "Diuluynh@04053";

// ============================================
// 2. CAU HINH MQTT
// ============================================

const char* MQTT_SERVER = "192.168.137.1";
const int MQTT_PORT = 1883;

const char* TOPIC_DATA =
  "vaccine_system_2026_v2/temperature/data";

const char* TOPIC_STATUS =
  "vaccine_system_2026_v2/temperature/status";

const char* TOPIC_CONTROL =
  "vaccine_system_2026_v2/temperature/control";

// ============================================
// 3. KHAI BAO GPIO
// ============================================

#define SDA_PIN 21
#define SCL_PIN 22
#define DS18B20_PIN 4

#define FAN_RELAY_PIN 26
#define PELTIER_RELAY_PIN 27

// Relay kich muc LOW

#define RELAY_ON LOW
#define RELAY_OFF HIGH

// ============================================
// 4. CAU HINH NHIET DO
// ============================================

const bool ALLOW_PELTIER = true;

// Nguong giam sat

const float TEMP_MIN = 10.0f;
const float TEMP_MAX = 14.0f;

// Nguong dieu khien AUTO

const float TEMP_ON = 13.5f;
const float TEMP_OFF = 12.0f;

// Cho phep loi cam bien ngan 6 giay

const unsigned long SENSOR_GRACE = 6000;

// ============================================
// 5. CAU HINH THOI GIAN
// ============================================

const unsigned long SENSOR_INTERVAL = 2000;
const unsigned long PUBLISH_INTERVAL = 2000;
const unsigned long OLED_INTERVAL = 1000;

const unsigned long WIFI_RETRY = 20000;
const unsigned long MQTT_RETRY = 5000;

const unsigned long RTC_SYNC_INTERVAL =
  12UL * 60UL * 60UL * 1000UL;

const long GMT_OFFSET = 7L * 3600L;

// ============================================
// 6. KHOI TAO DOI TUONG
// ============================================

WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);

Adafruit_SHT31 sht31;

OneWire oneWire(DS18B20_PIN);
DallasTemperature ds18b20(&oneWire);

RTC_DS3231 rtc;

Adafruit_SSD1306 oled(128, 64, &Wire, -1);

// ============================================
// 7. BIEN TRANG THAI
// ============================================

bool shtOK = false;
bool rtcOK = false;
bool oledOK = false;

float tempSHT31 = NAN;
float tempDS18B20 = NAN;
float humidity = NAN;
float controlTemp = NAN;

unsigned long lastValidTempAt = 0;

bool hasValidTemp = false;
bool sensorGraceActive = false;

bool fanON = false;
bool peltierON = false;
bool coolingDemand = false;

// ============================================
// 8. GIAM SAT CHENH LECH HAI CAM BIEN
// ============================================

const float TEMP_DIFF_NORMAL = 1.0f;
const float TEMP_DIFF_WARN = 1.0f;

const int TEMP_DIFF_CONFIRM_COUNT = 1;

float tempDiff = NAN;

bool sensorMismatch = false;
int sensorMismatchCount = 0;

String sensorDiffStatus = "NO_DATA";

String controlMode = "AUTO";

// Bo dem thoi gian

unsigned long lastSensor = 0;
unsigned long lastPublish = 0;
unsigned long lastOLED = 0;

unsigned long lastWiFiTry = 0;
unsigned long lastMQTTTry = 0;

unsigned long lastRTCSync = 0;
unsigned long lastRTCCheck = 0;

bool rtcSynced = false;
bool ntpConfigured = false;
bool wifiWasConnected = false;

// ============================================
// 9. DIEU KHIEN RELAY
// ============================================

void driveRelays(bool fan, bool peltier) {

  if (!ALLOW_PELTIER) {
    peltier = false;
  }

  // Peltier chi duoc bat khi quat bat

  if (peltier) {
    fan = true;
  }

  // Chi cap nhat khi trang thai thay doi

  if (fanON != fan) {

    fanON = fan;

    digitalWrite(
      FAN_RELAY_PIN,
      fanON ? RELAY_ON : RELAY_OFF
    );

    Serial.print("FAN RELAY -> ");
    Serial.println(fanON ? "ON" : "OFF");
  }

  if (peltierON != peltier) {

    peltierON = peltier;

    digitalWrite(
      PELTIER_RELAY_PIN,
      peltierON ? RELAY_ON : RELAY_OFF
    );

    Serial.print("PELTIER RELAY -> ");
    Serial.println(peltierON ? "ON" : "OFF");
  }
}

// ============================================
// 10. KIEM TRA NHIET DO HOP LE
// ============================================

bool hasUsableTemperature() {

  if (isfinite(controlTemp)) {
    return true;
  }

  // Cho phep giu trang thai trong khoang
  // mat du lieu cam bien ngan.

  if (
    hasValidTemp &&
    millis() - lastValidTempAt <= SENSOR_GRACE
  ) {
    return true;
  }

  return false;
}

// ============================================
// 11. DIEU KHIEN AUTO / ON / OFF
// ============================================

void controlCooling() {

  // ----------------------------------------
  // CHE DO OFF
  // ----------------------------------------

  if (controlMode == "OFF") {

    coolingDemand = false;

    driveRelays(false, false);

    return;
  }

  // ----------------------------------------
  // CHE DO ON
  // ----------------------------------------

  if (controlMode == "ON") {

    bool sensorOK = hasUsableTemperature();

    if (!sensorOK) {

      coolingDemand = false;

      driveRelays(false, false);

      Serial.println(
        "SENSOR ERROR - COOLING OFF"
      );

      return;
    }

    // Bao ve nhiet do thap

    if (
      isfinite(controlTemp) &&
      controlTemp <= TEMP_MIN
    ) {

      controlMode = "OFF";

      coolingDemand = false;

      driveRelays(false, false);

      Serial.println(
        "LOW TEMPERATURE PROTECTION - OFF"
      );

      return;
    }

    coolingDemand = true;

    driveRelays(true, true);

    return;
  }

  // ----------------------------------------
  // CHE DO AUTO - HYSTERESIS
  // ----------------------------------------

  if (!isfinite(controlTemp)) {

    if (hasUsableTemperature()) {

      Serial.println(
        "AUTO: SENSOR TEMPORARY ERROR"
      );

    } else {

      coolingDemand = false;

      Serial.println(
        "AUTO: SENSOR ERROR - COOLING OFF"
      );
    }

  } else {

    if (controlTemp >= TEMP_ON) {

      coolingDemand = true;

    } else if (controlTemp <= TEMP_OFF) {

      coolingDemand = false;
    }

    // Neu 12 < T < 13.5
    // Giu nguyen trang thai truoc do
  }

  driveRelays(
    coolingDemand,
    coolingDemand
  );
}

// ============================================
// 12. DOC DU LIEU CAM BIEN
// ============================================

void readSensors() {

  // ----------------------------------------
  // SHT31
  // ----------------------------------------

  if (shtOK) {

    float t = sht31.readTemperature();
    float h = sht31.readHumidity();

    if (
      isfinite(t) &&
      t >= -40 &&
      t <= 125
    ) {

      tempSHT31 = t;

    } else {

      tempSHT31 = NAN;
    }

    if (
      isfinite(h) &&
      h >= 0 &&
      h <= 100
    ) {

      humidity = h;

    } else {

      humidity = NAN;
    }

  } else {

    tempSHT31 = NAN;
    humidity = NAN;
  }

  // ----------------------------------------
  // DS18B20
  // ----------------------------------------

  ds18b20.requestTemperatures();

  float t2 = ds18b20.getTempCByIndex(0);

  if (
    isfinite(t2) &&
    t2 != DEVICE_DISCONNECTED_C &&
    t2 != 85.0f &&
    t2 >= -55 &&
    t2 <= 125
  ) {

    tempDS18B20 = t2;

  } else {

    tempDS18B20 = NAN;
  }

  // ----------------------------------------
  // CHON NHIET DO DIEU KHIEN
  // ----------------------------------------

  // Uu tien SHT31.
  // Neu SHT31 khong hop le thi dung DS18B20.

  controlTemp = isfinite(tempSHT31)
    ? tempSHT31
    : tempDS18B20;

  // ----------------------------------------
  // PHAT HIEN CHENH LECH CAM BIEN
  // ----------------------------------------

  if (
    isfinite(tempSHT31) &&
    isfinite(tempDS18B20)
  ) {

    tempDiff = fabsf(
      tempSHT31 - tempDS18B20
    );

    if (tempDiff > TEMP_DIFF_WARN) {

      if (
        sensorMismatchCount <
        TEMP_DIFF_CONFIRM_COUNT
      ) {
        sensorMismatchCount++;
      }

      if (
        sensorMismatchCount >=
        TEMP_DIFF_CONFIRM_COUNT
      ) {

        sensorMismatch = true;
        sensorDiffStatus = "ABNORMAL";

      } else {

        sensorMismatch = false;
        sensorDiffStatus = "SUSPECT";
      }

    } else {

      sensorMismatchCount = 0;
      sensorMismatch = false;

      if (tempDiff <= TEMP_DIFF_NORMAL) {

        sensorDiffStatus = "NORMAL";

      } else {

        sensorDiffStatus = "SUSPECT";
      }
    }

  } else {

    tempDiff = NAN;
    sensorMismatchCount = 0;
    sensorMismatch = false;
    sensorDiffStatus = "NO_DATA";
  }

  // ----------------------------------------
  // KIEM TRA DU LIEU DIEU KHIEN
  // ----------------------------------------

  if (isfinite(controlTemp)) {

    lastValidTempAt = millis();

    hasValidTemp = true;

    sensorGraceActive = false;

  } else {

    if (hasUsableTemperature()) {

      if (!sensorGraceActive) {

        sensorGraceActive = true;

        Serial.println(
          "SENSOR TEMPORARY ERROR"
        );
      }

    } else {

      sensorGraceActive = false;
    }
  }

  // Cap nhat dieu khien lam lanh

  controlCooling();

  // ----------------------------------------
  // SERIAL MONITOR
  // ----------------------------------------

  Serial.println();

  Serial.println(
    "===== TEMPERATURE & COOLING ====="
  );

  Serial.print("SHT31: ");
  Serial.println(tempSHT31);

  Serial.print("DS18B20: ");
  Serial.println(tempDS18B20);

  Serial.print("HUMIDITY: ");
  Serial.println(humidity);

  Serial.print("CONTROL TEMP: ");
  Serial.println(controlTemp);

  Serial.print("MODE: ");
  Serial.println(controlMode);

  Serial.print("AUTO ON: ");
  Serial.println(TEMP_ON);

  Serial.print("AUTO OFF: ");
  Serial.println(TEMP_OFF);

  Serial.print("FAN: ");
  Serial.println(fanON ? "ON" : "OFF");

  Serial.print("PELTIER: ");
  Serial.println(peltierON ? "ON" : "OFF");

  Serial.print("MQTT: ");

  Serial.println(
    mqtt.connected()
      ? "CONNECTED"
      : "OFFLINE"
  );

  Serial.print("TEMP DIFF: ");
  Serial.println(tempDiff);

  Serial.print("DIFF STATUS: ");
  Serial.println(sensorDiffStatus);

  Serial.print("DIFF COUNT: ");
  Serial.println(sensorMismatchCount);

  Serial.print("SENSOR MISMATCH: ");
  Serial.println(sensorMismatch ? "YES" : "NO");

  Serial.println(
    "================================="
  );
}

// ============================================
// 13. RTC DS3231
// ============================================

String getRTCString() {

  if (!rtcOK) {
    return "";
  }

  DateTime now = rtc.now();

  if (
    now.year() < 2024 ||
    now.year() > 2099
  ) {
    return "";
  }

  char buffer[24];

  snprintf(
    buffer,
    sizeof(buffer),
    "%04d-%02d-%02d %02d:%02d:%02d",
    now.year(),
    now.month(),
    now.day(),
    now.hour(),
    now.minute(),
    now.second()
  );

  return String(buffer);
}

// ============================================
// 14. DONG BO RTC QUA INTERNET
// ============================================

void syncRTC() {

  if (!rtcOK) {
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    return;
  }

  unsigned long nowMs = millis();

  if (
    rtcSynced &&
    nowMs - lastRTCSync < RTC_SYNC_INTERVAL
  ) {
    return;
  }

  if (
    lastRTCCheck != 0 &&
    nowMs - lastRTCCheck < 10000
  ) {
    return;
  }

  lastRTCCheck = nowMs;

  if (!ntpConfigured) {

    configTime(
      GMT_OFFSET,
      0,
      "pool.ntp.org",
      "time.google.com"
    );

    ntpConfigured = true;
  }

  struct tm timeInfo;

  if (!getLocalTime(&timeInfo, 0)) {
    return;
  }

  int year = timeInfo.tm_year + 1900;

  if (year < 2024) {
    return;
  }

  rtc.adjust(
    DateTime(
      year,
      timeInfo.tm_mon + 1,
      timeInfo.tm_mday,
      timeInfo.tm_hour,
      timeInfo.tm_min,
      timeInfo.tm_sec
    )
  );

  rtcSynced = true;
  lastRTCSync = nowMs;

  Serial.println("RTC SYNCED OK");
}

// ============================================
// 15. HIEN THI OLED
// ============================================

void updateOLED() {

  if (!oledOK) {
    return;
  }

  oled.clearDisplay();

  oled.setTextSize(1);
  oled.setTextColor(SSD1306_WHITE);

  oled.setCursor(0, 0);
  oled.println("TU BAO QUAN VACCINE");

  oled.setCursor(0, 10);

  oled.print("SHT: ");

  if (isfinite(tempSHT31)) {

    oled.print(tempSHT31, 1);

  } else {

    oled.print("ERR");
  }

  oled.print(" DS: ");

  if (isfinite(tempDS18B20)) {

    oled.println(tempDS18B20, 1);

  } else {

    oled.println("ERR");
  }

  oled.setCursor(0, 20);

  oled.print("HUM: ");

  if (isfinite(humidity)) {

    oled.print(humidity, 1);

  } else {

    oled.print("ERR");
  }

  oled.println("%");

  oled.setCursor(0, 30);

  oled.print("MODE: ");
  oled.println(controlMode);

  oled.setCursor(0, 40);

  oled.print("FAN:");
  oled.print(fanON ? "ON" : "OFF");

  oled.print(" P:");
  oled.println(peltierON ? "ON" : "OFF");

  String rtcText = getRTCString();

  oled.setCursor(0, 50);

  if (rtcText.length() >= 19) {

    oled.println(
      rtcText.substring(11, 19)
    );

  } else {

    oled.println("RTC ERROR");
  }

  oled.setCursor(85, 50);

  oled.print(
    mqtt.connected() ? "MQTT" : "----"
  );

  oled.display();
}

// ============================================
// 16. GUI DU LIEU MQTT
// ============================================

void publishData() {

  if (!mqtt.connected()) {
    return;
  }

  StaticJsonDocument<1024> doc;

  // Dinh danh theo nhom chuc nang

  doc["category"] = "temperature";

  // ----------------------------------------
  // SHT31
  // ----------------------------------------

  if (isfinite(tempSHT31)) {

    doc["tempSht"] = tempSHT31;
    doc["tempSHT31"] = tempSHT31;

  } else {

    doc["tempSht"] = nullptr;
    doc["tempSHT31"] = nullptr;
  }

  // ----------------------------------------
  // DS18B20
  // ----------------------------------------

  if (isfinite(tempDS18B20)) {

    doc["tempDs"] = tempDS18B20;
    doc["tempDS18B20"] = tempDS18B20;

  } else {

    doc["tempDs"] = nullptr;
    doc["tempDS18B20"] = nullptr;
  }

  // ----------------------------------------
  // DO AM
  // ----------------------------------------

  if (isfinite(humidity)) {

    doc["humidity"] = humidity;

  } else {

    doc["humidity"] = nullptr;
  }

  // ----------------------------------------
  // NHIET DO DIEU KHIEN
  // ----------------------------------------

  if (isfinite(controlTemp)) {

    doc["controlTemp"] = controlTemp;
    doc["temp"] = controlTemp;

  } else {

    doc["controlTemp"] = nullptr;
    doc["temp"] = nullptr;
  }

  // ----------------------------------------
  // RTC
  // ----------------------------------------

  String rtcText = getRTCString();

  doc["rtcValid"] = rtcText.length() > 0;

  if (rtcText.length() > 0) {

    doc["time"] = rtcText;
    doc["rtcTime"] = rtcText;

  } else {

    doc["time"] = nullptr;
    doc["rtcTime"] = nullptr;
  }

  // ----------------------------------------
  // TRANG THAI LAM LANH
  // ----------------------------------------

  doc["fan"] = fanON ? "ON" : "OFF";

  doc["cooling"] =
    peltierON ? "ON" : "OFF";

  doc["mode"] = controlMode;

  // Nguong giam sat

  doc["tempMin"] = TEMP_MIN;
  doc["tempMax"] = TEMP_MAX;

  // Nguong dieu khien

  doc["tempOn"] = TEMP_ON;
  doc["tempOff"] = TEMP_OFF;

  doc["coolingDemand"] = coolingDemand;
  doc["peltierEnabled"] = ALLOW_PELTIER;

  // ----------------------------------------
  // CHENH LECH CAM BIEN
  // ----------------------------------------

  if (isfinite(tempDiff)) {

    doc["tempDiff"] = tempDiff;

  } else {

    doc["tempDiff"] = nullptr;
  }

  doc["sensorMismatch"] = sensorMismatch;

  doc["sensorMismatchCount"] =
    sensorMismatchCount;

  doc["sensorDiffStatus"] =
    sensorDiffStatus;

  doc["wifi"] =
    WiFi.status() == WL_CONNECTED;

  // ----------------------------------------
  // GUI BAN TIN
  // ----------------------------------------

  char payload[1024];

  size_t len = serializeJson(
    doc,
    payload,
    sizeof(payload)
  );

  if (
    len == 0 ||
    len >= sizeof(payload)
  ) {

    Serial.println("MQTT JSON TOO LARGE");

    return;
  }

  bool ok = mqtt.publish(
    TOPIC_DATA,
    (const uint8_t*)payload,
    len,
    false
  );

  Serial.print(
    "TEMPERATURE MQTT PUBLISH: "
  );

  Serial.println(ok ? "OK" : "FAIL");
}

// ============================================
// 17. NHAN LENH DIEU KHIEN TU WEB
// ============================================

void mqttCallback(
  char* topic,
  byte* payload,
  unsigned int length
) {

  if (
    strcmp(topic, TOPIC_CONTROL) != 0
  ) {
    return;
  }

  String command = "";

  for (
    unsigned int i = 0;
    i < length && i < 20;
    i++
  ) {

    command += (char)payload[i];
  }

  command.trim();
  command.toUpperCase();

  if (
    command != "AUTO" &&
    command != "ON" &&
    command != "OFF"
  ) {

    Serial.println(
      "INVALID CONTROL COMMAND"
    );

    return;
  }

  controlMode = command;

  Serial.print("WEB CONTROL RECEIVED: ");

  Serial.println(controlMode);

  controlCooling();

  publishData();
}

// ============================================
// 18. DUY TRI WIFI
// ============================================

void maintainWiFi() {

  bool connected =
    WiFi.status() == WL_CONNECTED;

  if (
    connected &&
    !wifiWasConnected
  ) {

    wifiWasConnected = true;

    Serial.println("WIFI CONNECTED");

    Serial.print("IP: ");
    Serial.println(WiFi.localIP());
  }

  if (
    !connected &&
    wifiWasConnected
  ) {

    wifiWasConnected = false;

    Serial.println("WIFI LOST");
  }

  unsigned long now = millis();

  if (
    !connected &&
    now - lastWiFiTry >= WIFI_RETRY
  ) {

    lastWiFiTry = now;

    Serial.println("WIFI RECONNECTING...");

    WiFi.reconnect();
  }
}

// ============================================
// 19. DUY TRI MQTT
// ============================================

void maintainMQTT() {

  if (
    WiFi.status() != WL_CONNECTED
  ) {
    return;
  }

  if (mqtt.connected()) {

    mqtt.loop();

    return;
  }

  unsigned long now = millis();

  if (
    lastMQTTTry != 0 &&
    now - lastMQTTTry < MQTT_RETRY
  ) {
    return;
  }

  lastMQTTTry = now;

  String clientId =
    "vaccine_temperature_v2_" +
    String(
      (uint32_t)ESP.getEfuseMac(),
      HEX
    );

  Serial.println(
    "TEMPERATURE MQTT CONNECTING..."
  );

  bool ok = mqtt.connect(
    clientId.c_str(),
    TOPIC_STATUS,
    1,
    true,
    "OFFLINE"
  );

  if (ok) {

    Serial.println(
      "TEMPERATURE MQTT CONNECTED"
    );

    mqtt.subscribe(TOPIC_CONTROL);

    mqtt.publish(
      TOPIC_STATUS,
      "ONLINE",
      true
    );

    publishData();

  } else {

    Serial.print("MQTT ERROR: ");

    Serial.println(mqtt.state());
  }
}

// ============================================
// 20. SETUP
// ============================================

void setup() {

  Serial.begin(115200);

  delay(500);

  Serial.println();

  Serial.println(
    "================================="
  );

  Serial.println(
    "VACCINE TEMPERATURE SYSTEM START"
  );

  Serial.println(
    "AUTO + MANUAL COOLING"
  );

  Serial.println(
    "================================="
  );

  // ----------------------------------------
  // RELAY MAC DINH OFF
  // ----------------------------------------

  digitalWrite(
    FAN_RELAY_PIN,
    RELAY_OFF
  );

  digitalWrite(
    PELTIER_RELAY_PIN,
    RELAY_OFF
  );

  pinMode(
    FAN_RELAY_PIN,
    OUTPUT
  );

  pinMode(
    PELTIER_RELAY_PIN,
    OUTPUT
  );

  fanON = false;
  peltierON = false;
  coolingDemand = false;

  // ----------------------------------------
  // I2C
  // ----------------------------------------

  Wire.begin(SDA_PIN, SCL_PIN);

  Wire.setClock(100000);

  Wire.setTimeOut(100);

  // ----------------------------------------
  // SHT31
  // ----------------------------------------

  shtOK = sht31.begin(0x44);

  if (!shtOK) {

    shtOK = sht31.begin(0x45);
  }

  Serial.println(
    shtOK ? "SHT31 OK" : "SHT31 ERROR"
  );

  // ----------------------------------------
  // DS18B20
  // ----------------------------------------

  ds18b20.begin();

  Serial.print("DS18B20 COUNT: ");

  Serial.println(
    ds18b20.getDeviceCount()
  );

  // ----------------------------------------
  // RTC
  // ----------------------------------------

  rtcOK = rtc.begin();

  Serial.println(
    rtcOK ? "RTC OK" : "RTC ERROR"
  );

  // ----------------------------------------
  // OLED
  // ----------------------------------------

  oledOK = oled.begin(
    SSD1306_SWITCHCAPVCC,
    0x3C
  );

  Serial.println(
    oledOK ? "OLED OK" : "OLED ERROR"
  );

  // ----------------------------------------
  // MQTT
  // ----------------------------------------

  mqtt.setServer(
    MQTT_SERVER,
    MQTT_PORT
  );

  mqtt.setCallback(mqttCallback);

  mqtt.setBufferSize(1536);

  mqtt.setKeepAlive(30);

  mqtt.setSocketTimeout(2);

  // ----------------------------------------
  // WIFI
  // ----------------------------------------

  WiFi.mode(WIFI_STA);

  WiFi.setSleep(false);

  WiFi.setAutoReconnect(true);

  WiFi.begin(
    WIFI_SSID,
    WIFI_PASSWORD
  );

  lastWiFiTry = millis();

  Serial.println(
    "DANG KET NOI WIFI..."
  );

  readSensors();

  updateOLED();
}

// ============================================
// 21. LOOP
// ============================================

void loop() {

  maintainWiFi();

  maintainMQTT();

  syncRTC();

  unsigned long now = millis();

  // Doc cam bien moi 2 giay

  if (
    now - lastSensor >= SENSOR_INTERVAL
  ) {

    lastSensor = now;

    readSensors();
  }

  // Cap nhat OLED moi 1 giay

  if (
    now - lastOLED >= OLED_INTERVAL
  ) {

    lastOLED = now;

    updateOLED();
  }

  // Gui MQTT moi 2 giay

  if (
    now - lastPublish >= PUBLISH_INTERVAL
  ) {

    lastPublish = now;

    publishData();
  }

  delay(10);
}
