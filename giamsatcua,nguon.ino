
#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

// ============================================
// HE THONG GIAM SAT CUA VA NGUON DIEN
//
// REED SWITCH + LED + BUZZER
// PC817 + OLED + WIFI/MQTT
// SIM A7680C SMS
//
// ESP32 GPIO27 RX <-- SIM TX
// ESP32 GPIO26 TX --> SIM RX
// SIM va ESP32 noi chung GND
// ============================================


// ============================================
// 1. CAU HINH WIFI VA MQTT
// ============================================

const char* WIFI_SSID = "ESP32_TEST";

const char* WIFI_PASS =
  "Diuluynh@04053";

const char* MQTT_HOST = "192.168.137.1";

const uint16_t MQTT_PORT = 1883;

const char* TOPIC_STATUS =
  "vaccine_system_2026_v2/door_power/status";

const char* TOPIC_EVENT =
  "vaccine_system_2026_v2/door_power/event";

const char* TOPIC_ONLINE =
  "vaccine_system_2026_v2/door_power/availability";

// ============================================
// 2. CAU HINH SMS
// ============================================

// Nhap lai so dien thoai trong code cu

const char* SMS_PHONE = "0328167419";

const bool ENABLE_SMS = true;

const uint32_t SIM_BAUD = 115200;

// ============================================
// 3. CAU HINH PHAN CUNG
// ============================================

const bool POWER_SENSOR_INSTALLED = true;

const bool ENABLE_BUZZER_DRIVER = true;

const int BUZZER_ON = HIGH;
const int BUZZER_OFF = LOW;

const bool ENABLE_LEDS = true;

#define REED_1 32
#define REED_2 33

#define GREEN_1 18
#define RED_1 19

#define GREEN_2 16
#define RED_2 17

#define OLED_SDA 21
#define OLED_SCL 22

#define PC817_PIN 25
#define BUZZER_PIN 23

#define SIM_RX_PIN 27
#define SIM_TX_PIN 26

const int DOOR_OPEN_LEVEL = HIGH;

const int POWER_LOST_LEVEL = HIGH;

// ============================================
// 4. CAU HINH THOI GIAN
// ============================================

const uint32_t DEBOUNCE_MS = 150;

const uint32_t DOOR_ALARM_DELAY_MS = 30000;

const uint32_t MQTT_INTERVAL = 2000;

const uint32_t OLED_INTERVAL = 300;

const uint32_t WIFI_RETRY_MS = 10000;

const uint32_t MQTT_RETRY_MS = 5000;

const uint32_t DEBUG_INTERVAL = 10000;

const uint32_t SIM_RETRY_MS = 30000;

const uint32_t SMS_SPACING_MS = 15000;

// ============================================
// 5. KHOI TAO DOI TUONG
// ============================================

WiFiClient wifiClient;

PubSubClient mqtt(wifiClient);

HardwareSerial simSerial(2);

Adafruit_SSD1306 oled(
  128,
  64,
  &Wire,
  -1
);

// ============================================
// 6. CAU TRUC TRANG THAI NGO VAO
// ============================================

struct InputState {

  int pin;

  int raw;

  int stable;

  uint32_t changedAt;
};

InputState reed1;
InputState reed2;
InputState powerInput;

// ============================================
// 7. BIEN TRANG THAI
// ============================================

bool oledOK = false;

bool door1Open = false;
bool door2Open = false;

bool powerLost = false;

bool alarmActive = false;
bool buzzerOn = false;

// Trang thai canh bao mo cua qua 30 giay

bool door1Alarm = false;
bool door2Alarm = false;

uint32_t door1OpenedAt = 0;
uint32_t door2OpenedAt = 0;

bool statusPending = true;

bool wifiWasConnected = false;

bool simOK = false;

// Bo dem thoi gian

uint32_t lastMQTT = 0;
uint32_t lastOLED = 0;
uint32_t lastDebug = 0;

uint32_t lastWiFiTry = 0;
uint32_t lastMQTTTry = 0;
uint32_t lastSIMTry = 0;

uint32_t lastSMSTry = 0;

bool smsEverTried = false;

// ============================================
// 8. HANG DOI TIN NHAN SMS
// ============================================

const uint8_t SMS_QUEUE_SIZE = 8;

String smsQueue[SMS_QUEUE_SIZE];

uint8_t smsHead = 0;
uint8_t smsTail = 0;
uint8_t smsCount = 0;

// ============================================
// 9. KHOI TAO NGO VAO
// ============================================

void initInput(InputState &s, int pin) {

  s.pin = pin;

  pinMode(
    pin,
    INPUT_PULLUP
  );

  s.raw = digitalRead(pin);

  s.stable = s.raw;

  s.changedAt = millis();
}

// ============================================
// 10. LOC DOI TRANG THAI NGO VAO
// DEBOUNCE 150 MS
// ============================================

bool updateInput(InputState &s) {

  int v = digitalRead(s.pin);

  uint32_t now = millis();

  if (v != s.raw) {

    s.raw = v;

    s.changedAt = now;
  }

  if (
    s.stable != s.raw &&
    now - s.changedAt >= DEBOUNCE_MS
  ) {

    s.stable = s.raw;

    return true;
  }

  return false;
}

// ============================================
// 11. DIEU KHIEN LED VA BUZZER
// ============================================

void updateOutputs() {

  // Mo cua hoac mat nguon thi canh bao ngay

  alarmActive =

    door1Open ||

    door2Open ||

    (
      POWER_SENSOR_INSTALLED &&
      powerLost
    );

  // ----------------------------------------
  // DEN LED
  // ----------------------------------------

  if (ENABLE_LEDS) {

    digitalWrite(
      GREEN_1,
      door1Open ? LOW : HIGH
    );

    digitalWrite(
      RED_1,
      door1Open ? HIGH : LOW
    );

    digitalWrite(
      GREEN_2,
      door2Open ? LOW : HIGH
    );

    digitalWrite(
      RED_2,
      door2Open ? HIGH : LOW
    );
  }

  // ----------------------------------------
  // BUZZER
  // ----------------------------------------

  buzzerOn =
    ENABLE_BUZZER_DRIVER &&
    alarmActive;

  if (ENABLE_BUZZER_DRIVER) {

    digitalWrite(
      BUZZER_PIN,
      buzzerOn ? BUZZER_ON : BUZZER_OFF
    );
  }
}

// ============================================
// 12. HIEN THI OLED
// ============================================

void updateOLED() {

  if (!oledOK) {
    return;
  }

  oled.clearDisplay();

  oled.setTextSize(1);

  oled.setTextColor(SSD1306_WHITE);

  oled.setTextWrap(false);

  oled.setCursor(0, 0);

  oled.print("TU BAO QUAN VACCINE");

  oled.setCursor(0, 9);

  oled.print("CUA 1: ");

  oled.print(
    door1Open ? "MO" : "DONG"
  );

  oled.setCursor(0, 18);

  oled.print("CUA 2: ");

  oled.print(
    door2Open ? "MO" : "DONG"
  );

  oled.setCursor(0, 27);

  oled.print("DEN 1:");

  oled.print(
    door1Open ? "DO" : "XANH"
  );

  oled.print(" 2:");

  oled.print(
    door2Open ? "DO" : "XANH"
  );

  oled.setCursor(0, 36);

  oled.print("NGUON 12V: ");

  if (!POWER_SENSOR_INSTALLED) {

    oled.print("CHUA KT");

  } else {

    oled.print(
      powerLost ? "MAT DIEN" : "CO DIEN"
    );
  }

  oled.setCursor(0, 45);

  oled.print("CANH BAO: ");

  oled.print(
    alarmActive ? "BAT" : "TAT"
  );

  oled.setCursor(0, 54);

  oled.print("SIM:");

  oled.print(
    simOK ? "OK" : "LOI"
  );

  oled.print(" MQTT:");

  oled.print(
    mqtt.connected() ? "OK" : "LOI"
  );

  oled.display();
}

// ============================================
// 13. HIEN THI SERIAL MONITOR
// ============================================

void printStatus() {

  Serial.println(
    "\n========== DOOR & POWER =========="
  );

  Serial.printf(
    "GPIO32 REED1: %d | GPIO33 REED2: %d\n",
    digitalRead(REED_1),
    digitalRead(REED_2)
  );

  Serial.printf(
    "DOOR1: %s | DOOR2: %s\n",
    door1Open ? "OPEN" : "CLOSED",
    door2Open ? "OPEN" : "CLOSED"
  );

  Serial.printf(
    "DOOR ALARM (>=30s): %s | %s\n",
    door1Alarm ? "ON" : "OFF",
    door2Alarm ? "ON" : "OFF"
  );

  Serial.printf(
    "POWER: %s\n",
    !POWER_SENSOR_INSTALLED
      ? "NOT MONITORED"
      : (powerLost ? "LOST" : "NORMAL")
  );

  Serial.printf(
    "BUZZER: %s | OLED: %s\n",
    buzzerOn ? "ON" : "OFF",
    oledOK ? "OK" : "ERROR"
  );

  Serial.printf(
    "WIFI: %s | MQTT: %s | SIM AT: %s | SMS QUEUE: %u\n",
    WiFi.status() == WL_CONNECTED
      ? "CONNECTED"
      : "DISCONNECTED",
    mqtt.connected()
      ? "ONLINE"
      : "OFFLINE",
    simOK ? "OK" : "FAIL",
    smsCount
  );

  if (WiFi.status() == WL_CONNECTED) {

    Serial.println(
      WiFi.localIP()
    );
  }

  Serial.println(
    "=================================="
  );
}

// ============================================
// 14. GUI TRANG THAI MQTT
// ============================================

void publishStatus() {

  if (!mqtt.connected()) {
    return;
  }

  char payload[700];

  snprintf(

    payload,

    sizeof(payload),

    "{\"category\":\"door_power\","

    "\"door1\":\"%s\","

    "\"door2\":\"%s\","

    "\"door1Open\":%s,"

    "\"door2Open\":%s,"

    "\"door1Alarm\":%s,"

    "\"door2Alarm\":%s,"

    "\"power\":\"%s\","

    "\"powerLost\":%s,"

    "\"powerMonitored\":%s,"

    "\"ledGreen1\":%s,"

    "\"ledRed1\":%s,"

    "\"ledGreen2\":%s,"

    "\"ledRed2\":%s,"

    "\"buzzer\":%s,"

    "\"simReady\":%s,"

    "\"online\":true,"

    "\"uptime\":%lu}",

    door1Open ? "OPEN" : "CLOSED",

    door2Open ? "OPEN" : "CLOSED",

    door1Open ? "true" : "false",

    door2Open ? "true" : "false",

    door1Alarm ? "true" : "false",

    door2Alarm ? "true" : "false",

    powerLost ? "LOST" : "NORMAL",

    powerLost ? "true" : "false",

    POWER_SENSOR_INSTALLED
      ? "true"
      : "false",

    ENABLE_LEDS && !door1Open
      ? "true"
      : "false",

    ENABLE_LEDS && door1Open
      ? "true"
      : "false",

    ENABLE_LEDS && !door2Open
      ? "true"
      : "false",

    ENABLE_LEDS && door2Open
      ? "true"
      : "false",

    buzzerOn ? "true" : "false",

    simOK ? "true" : "false",

    (unsigned long)(millis() / 1000)

  );

  bool ok = mqtt.publish(

    TOPIC_STATUS,

    payload,

    true

  );

  if (ok) {

    statusPending = false;
  }

  Serial.println(

    ok

      ? "DOOR & POWER MQTT PUBLISH: OK"

      : "DOOR & POWER MQTT PUBLISH: FAIL"

  );
}

// ============================================
// 15. GUI SU KIEN MQTT
// ============================================

void publishEvent(const char* eventName) {

  Serial.print("DOOR & POWER EVENT: ");

  Serial.println(eventName);

  if (!mqtt.connected()) {
    return;
  }

  char payload[180];

  snprintf(

    payload,

    sizeof(payload),

    "{\"category\":\"door_power\","

    "\"event\":\"%s\","

    "\"uptime\":%lu}",

    eventName,

    (unsigned long)(millis() / 1000)

  );

  mqtt.publish(

    TOPIC_EVENT,

    payload,

    false

  );
}

// ============================================
// 16. DOC PHAN HOI TU MODULE SIM
// ============================================

String readSIMUntil(

  const char* token,

  uint32_t timeoutMs

) {

  String resp;

  uint32_t t0 = millis();

  while (millis() - t0 < timeoutMs) {

    while (simSerial.available()) {

      char c = (char)simSerial.read();

      resp += c;

      if (resp.length() > 1200) {

        resp.remove(0, 600);
      }

      if (
        resp.indexOf(token) >= 0 ||
        resp.indexOf("ERROR") >= 0 ||
        resp.indexOf("+CMS ERROR") >= 0
      ) {

        Serial.println(resp);

        return resp;
      }
    }

    delay(2);
  }

  Serial.println(resp);

  return resp;
}

// Xoa du lieu cu trong UART

void flushSIMInput() {

  while (simSerial.available()) {

    simSerial.read();
  }
}

// ============================================
// 17. GUI LENH AT
// ============================================

bool sendAT(

  const String& cmd,

  const char* wanted,

  uint32_t timeoutMs = 2000

) {

  flushSIMInput();

  Serial.print("SIM CMD: ");

  Serial.println(cmd);

  simSerial.println(cmd);

  String r = readSIMUntil(

    wanted,

    timeoutMs

  );

  return

    r.indexOf(wanted) >= 0 &&

    r.indexOf("ERROR") < 0;
}

// ============================================
// 18. KIEM TRA MODULE SIM
// ============================================

bool checkSIM() {

  bool ok = sendAT(

    "AT",

    "OK",

    1500

  );

  if (!ok) {
    return false;
  }

  sendAT(

    "ATE0",

    "OK",

    1500

  );

  return sendAT(

    "AT+CMGF=1",

    "OK",

    2000

  );
}

// ============================================
// 19. THEM TIN NHAN VAO HANG DOI
// ============================================

bool queueSMS(const String& msg) {

  if (
    !ENABLE_SMS ||
    strlen(SMS_PHONE) == 0
  ) {
    return false;
  }

  if (smsCount >= SMS_QUEUE_SIZE) {

    Serial.println(
      "SMS QUEUE FULL: KHONG THEM DUOC"
    );

    return false;
  }

  smsQueue[smsTail] = msg;

  smsTail =

    (smsTail + 1) % SMS_QUEUE_SIZE;

  smsCount++;

  Serial.print("SMS QUEUED: ");

  Serial.println(msg);

  return true;
}

// ============================================
// 20. GUI SMS
// ============================================

bool sendSMS(const String& message) {

  if (
    !simOK ||
    strlen(SMS_PHONE) == 0
  ) {
    return false;
  }

  if (
    !sendAT(
      "AT+CMGF=1",
      "OK",
      2500
    )
  ) {
    return false;
  }

  flushSIMInput();

  simSerial.print("AT+CMGS=\"");

  simSerial.print(SMS_PHONE);

  simSerial.println("\"");

  String prompt = readSIMUntil(

    ">",

    5000

  );

  if (
    prompt.indexOf('>') < 0 ||
    prompt.indexOf("ERROR") >= 0
  ) {

    Serial.println(
      "SMS: KHONG CO DAU >"
    );

    return false;
  }

  simSerial.print(message);

  // Ctrl + Z

  simSerial.write((uint8_t)26);

  String result = readSIMUntil(

    "OK",

    25000

  );

  bool ok =

    result.indexOf("+CMGS:") >= 0 &&

    result.indexOf("OK") >= 0 &&

    result.indexOf("ERROR") < 0;

  Serial.println(

    ok

      ? "SMS DA GUI (MODEM XAC NHAN)"

      : "SMS GUI THAT BAI"

  );

  return ok;
}

// ============================================
// 21. DUY TRI MODULE SIM
// ============================================

void maintainSIM() {

  uint32_t now = millis();

  if (
    !simOK &&
    (
      lastSIMTry == 0 ||
      now - lastSIMTry >= SIM_RETRY_MS
    )
  ) {

    lastSIMTry = now;

    simOK = checkSIM();

    statusPending = true;

    Serial.println(

      simOK

        ? "SIM AT OK"

        : "SIM AT FAIL, SE THU LAI"

    );
  }

  if (
    simOK &&
    smsCount > 0 &&
    (
      !smsEverTried ||
      now - lastSMSTry >= SMS_SPACING_MS
    )
  ) {

    smsEverTried = true;

    lastSMSTry = millis();

    if (sendSMS(smsQueue[smsHead])) {

      smsQueue[smsHead] = "";

      smsHead =

        (smsHead + 1) % SMS_QUEUE_SIZE;

      smsCount--;

    } else {

      simOK = false;

      lastSIMTry = millis();
    }
  }
}

// ============================================
// 22. CANH BAO CUA MO QUA 30 GIAY
// ============================================

void updateDoorAlarmTimers() {

  uint32_t now = millis();

  bool changed = false;

  // CUA 1

  if (
    door1Open &&
    !door1Alarm &&
    now - door1OpenedAt >= DOOR_ALARM_DELAY_MS
  ) {

    door1Alarm = true;

    changed = true;

    publishEvent(
      "DOOR1_OPEN_OVER_30S"
    );

    queueSMS(
      "CANH BAO VACCINE: Cua 1 mo qua 30 giay!"
    );
  }

  // CUA 2

  if (
    door2Open &&
    !door2Alarm &&
    now - door2OpenedAt >= DOOR_ALARM_DELAY_MS
  ) {

    door2Alarm = true;

    changed = true;

    publishEvent(
      "DOOR2_OPEN_OVER_30S"
    );

    queueSMS(
      "CANH BAO VACCINE: Cua 2 mo qua 30 giay!"
    );
  }

  if (changed) {

    updateOutputs();

    statusPending = true;

    publishStatus();

    updateOLED();

    printStatus();
  }
}

// ============================================
// 23. DOC TRANG THAI CUA VA NGUON
// ============================================

void updateSensors() {

  bool change1 = updateInput(reed1);

  bool change2 = updateInput(reed2);

  bool changePower =

    POWER_SENSOR_INSTALLED

      ? updateInput(powerInput)

      : false;

  if (
    change1 ||
    change2 ||
    changePower
  ) {

    uint32_t now = millis();

    door1Open =

      reed1.stable == DOOR_OPEN_LEVEL;

    door2Open =

      reed2.stable == DOOR_OPEN_LEVEL;

    powerLost =

      POWER_SENSOR_INSTALLED &&

      powerInput.stable == POWER_LOST_LEVEL;

    // --------------------------------------
    // SU KIEN CUA 1
    // --------------------------------------

    if (change1) {

      if (door1Open) {

        door1OpenedAt = now;

        door1Alarm = false;

        publishEvent("DOOR1_OPEN");

      } else {

        door1Alarm = false;

        publishEvent("DOOR1_CLOSED");
      }
    }

    // --------------------------------------
    // SU KIEN CUA 2
    // --------------------------------------

    if (change2) {

      if (door2Open) {

        door2OpenedAt = now;

        door2Alarm = false;

        publishEvent("DOOR2_OPEN");

      } else {

        door2Alarm = false;

        publishEvent("DOOR2_CLOSED");
      }
    }

    // --------------------------------------
    // SU KIEN NGUON DIEN
    // --------------------------------------

    if (changePower) {

      if (powerLost) {

        publishEvent("POWER_LOST");

        queueSMS(
          "CANH BAO VACCINE: Mat nguon 12V!"
        );

      } else {

        publishEvent("POWER_RESTORED");
      }
    }

    updateOutputs();

    statusPending = true;

    publishStatus();

    updateOLED();

    printStatus();
  }

  // Cap nhat bo dem ngay ca khi
  // khong co thay doi tin hieu ngo vao.

  updateDoorAlarmTimers();
}

// ============================================
// 24. DUY TRI WIFI VA MQTT
// ============================================

void maintainNetwork() {

  uint32_t now = millis();

  // ----------------------------------------
  // WIFI
  // ----------------------------------------

  if (WiFi.status() != WL_CONNECTED) {

    if (wifiWasConnected) {

      wifiWasConnected = false;

      Serial.println(
        "DOOR & POWER WIFI DISCONNECTED"
      );
    }

    if (
      now - lastWiFiTry >= WIFI_RETRY_MS
    ) {

      lastWiFiTry = now;

      Serial.println(
        "DANG KET NOI LAI WIFI..."
      );

      WiFi.disconnect();

      WiFi.begin(
        WIFI_SSID,
        WIFI_PASS
      );
    }

    return;
  }

  if (!wifiWasConnected) {

    wifiWasConnected = true;

    Serial.println(
      "DOOR & POWER WIFI CONNECTED"
    );

    Serial.println(
      WiFi.localIP()
    );
  }

  // ----------------------------------------
  // MQTT
  // ----------------------------------------

  if (!mqtt.connected()) {

    if (
      now - lastMQTTTry >= MQTT_RETRY_MS
    ) {

      lastMQTTTry = now;

      String clientId =

        "vaccine_door_power_v2_" +

        String(
          (uint32_t)ESP.getEfuseMac(),
          HEX
        );

      bool connected = mqtt.connect(

        clientId.c_str(),

        TOPIC_ONLINE,

        1,

        true,

        "OFFLINE"

      );

      if (connected) {

        Serial.println(
          "DOOR & POWER MQTT CONNECTED"
        );

        mqtt.publish(

          TOPIC_ONLINE,

          "ONLINE",

          true

        );

        statusPending = true;

        publishStatus();

        lastMQTT = now;

      } else {

        Serial.print(
          "MQTT CONNECT FAILED: "
        );

        Serial.println(
          mqtt.state()
        );
      }
    }

    return;
  }

  mqtt.loop();

  if (
    statusPending ||
    now - lastMQTT >= MQTT_INTERVAL
  ) {

    lastMQTT = now;

    publishStatus();
  }
}

// ============================================
// 25. SETUP
// ============================================

void setup() {

  Serial.begin(115200);

  delay(500);

  Serial.println(
    "\nVACCINE DOOR & POWER SYSTEM"
  );

  Serial.println(
    "SIM A7680C + SMS + MQTT"
  );

  // Khoi tao ngo vao

  initInput(reed1, REED_1);

  initInput(reed2, REED_2);

  if (POWER_SENSOR_INSTALLED) {

    initInput(
      powerInput,
      PC817_PIN
    );

  } else {

    pinMode(
      PC817_PIN,
      INPUT
    );

    powerLost = false;
  }

  // LED

  pinMode(GREEN_1, OUTPUT);
  pinMode(RED_1, OUTPUT);

  pinMode(GREEN_2, OUTPUT);
  pinMode(RED_2, OUTPUT);

  // BUZZER

  if (ENABLE_BUZZER_DRIVER) {

    digitalWrite(
      BUZZER_PIN,
      BUZZER_OFF
    );

    pinMode(
      BUZZER_PIN,
      OUTPUT
    );
  }

  // OLED

  Wire.begin(
    OLED_SDA,
    OLED_SCL
  );

  oledOK = oled.begin(

    SSD1306_SWITCHCAPVCC,

    0x3C

  );

  Serial.println(

    oledOK

      ? "OLED OK"

      : "OLED ERROR"

  );

  // Doc trang thai ban dau

  door1Open =

    reed1.stable == DOOR_OPEN_LEVEL;

  door2Open =

    reed2.stable == DOOR_OPEN_LEVEL;

  powerLost =

    POWER_SENSOR_INSTALLED &&

    powerInput.stable == POWER_LOST_LEVEL;

  // Khoi tao bo dem mo cua

  door1OpenedAt = millis();

  door2OpenedAt = millis();

  door1Alarm = false;

  door2Alarm = false;

  updateOutputs();

  // Canh bao neu khoi dong khi mat nguon

  if (
    POWER_SENSOR_INSTALLED &&
    powerLost
  ) {

    queueSMS(
      "CANH BAO VACCINE: Mat nguon 12V (luc khoi dong)!"
    );
  }

  // Khoi tao SIM

  simSerial.begin(

    SIM_BAUD,

    SERIAL_8N1,

    SIM_RX_PIN,

    SIM_TX_PIN

  );

  Serial.println(
    "SIM UART: ESP32 RX=27 TX=26"
  );

  lastSIMTry = millis();

  simOK = checkSIM();

  Serial.println(

    simOK

      ? "SIM AT OK"

      : "SIM AT FAIL"

  );

  if (strlen(SMS_PHONE) == 0) {

    Serial.println(
      "CHUA NHAP SMS_PHONE: CHUA GUI SMS"
    );
  }

  // WIFI

  WiFi.mode(WIFI_STA);

  WiFi.setAutoReconnect(true);

  WiFi.setSleep(false);

  WiFi.begin(

    WIFI_SSID,

    WIFI_PASS

  );

  lastWiFiTry = millis();

  // MQTT

  mqtt.setServer(

    MQTT_HOST,

    MQTT_PORT

  );

  mqtt.setBufferSize(768);

  mqtt.setKeepAlive(30);

  mqtt.setSocketTimeout(2);

  updateOLED();

  printStatus();

  Serial.println(
    "CANH BAO: CUA MO >=30S HOAC MAT NGUON 12V"
  );

  Serial.println(
    "LENH SERIAL: STATUS | SIM | SIMTEST"
  );
}

// ============================================
// 26. LOOP
// ============================================

void loop() {

  updateSensors();

  maintainNetwork();

  maintainSIM();

  uint32_t now = millis();

  if (
    now - lastOLED >= OLED_INTERVAL
  ) {

    lastOLED = now;

    updateOLED();
  }

  if (
    now - lastDebug >= DEBUG_INTERVAL
  ) {

    lastDebug = now;

    printStatus();
  }

  // ----------------------------------------
  // LENH KIEM TRA SERIAL
  // ----------------------------------------

  if (Serial.available()) {

    String cmd =

      Serial.readStringUntil('\n');

    cmd.trim();

    if (cmd.equalsIgnoreCase("STATUS")) {

      printStatus();

      statusPending = true;

    } else if (cmd.equalsIgnoreCase("SIM")) {

      simOK = checkSIM();

      Serial.println(

        simOK

          ? "SIM AT OK"

          : "SIM AT FAIL"

      );

      statusPending = true;

    } else if (
      cmd.equalsIgnoreCase("SIMTEST")
    ) {

      if (strlen(SMS_PHONE) == 0) {

        Serial.println(
          "NHAP SMS_PHONE TRUOC"
        );

      } else {

        queueSMS(
          "TEST SMS HE THONG CUA VA NGUON VACCINE."
        );
      }
    }
  }

  delay(5);
}
