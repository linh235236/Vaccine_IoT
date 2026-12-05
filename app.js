
"use strict";

require("dotenv").config();

const express = require("express");
const mqtt = require("mqtt");
const ExcelJS = require("exceljs");
const fs = require("fs");
const path = require("path");
const mysqlStore = require("./mysql-store");

// NANG CAP BAI TOAN 1
// Import module phan tich du lieu
const analytics = require("./analytics");

const app = express();

app.use(express.json());

void mysqlStore.init();

// =====================================================
// 1. CAU HINH SERVER VA MQTT
// =====================================================

const PORT = 3001;

const MQTT_URL = "mqtt://127.0.0.1:1883";

const BASE = "vaccine_system_2026_v2";

const TOPIC_TEMPERATURE_DATA =
  `${BASE}/temperature/data`;

const TOPIC_TEMPERATURE_CONTROL =
  `${BASE}/temperature/control`;

const TOPIC_DOOR_POWER_STATUS =
  `${BASE}/door_power/status`;

const TOPIC_DOOR_POWER_EVENT =
  `${BASE}/door_power/event`;

const TOPIC_DOOR_POWER_ONLINE =
  `${BASE}/door_power/availability`;

const DEVICE_TIMEOUT = 12000;
const CONTROL_TIMEOUT = 5000;

// =====================================================
// 2. NGUONG GIAM SAT VA DIEU KHIEN
// =====================================================

const TEMP_MIN = 10;
const TEMP_MAX = 14;

const AUTO_TEMP_ON = 13.5;
const AUTO_TEMP_OFF = 12.0;

const HUMIDITY_MAX = 80;

const SENSOR_DIFF_LIMIT =
  analytics.SENSOR_CONFIG.DIFF_LIMIT;

const COOLING_TARGET = 12.0;

// =====================================================
// 3. CAU HINH TELEGRAM
// =====================================================

const ALERT_DELAY = 30000;
const ALERT_REPEAT = 180000;
const TELEGRAM_RETRY = 60000;

const TELEGRAM_TOKEN =
  process.env.TELEGRAM_BOT_TOKEN;

const TELEGRAM_CHAT_ID =
  process.env.TELEGRAM_CHAT_ID;

// =====================================================
// 4. CAU HINH LUU TRU DU LIEU
// =====================================================

const DATA_DIR = path.join(__dirname, "data");

fs.mkdirSync(DATA_DIR, {
  recursive: true
});

const HISTORY_FILE =
  path.join(DATA_DIR, "history.jsonl");

const DOOR_POWER_FILE =
  path.join(DATA_DIR, "door_power_history.jsonl");

const OLD_DOOR_FILE =
  path.join(DATA_DIR, "node2_history.jsonl");

const ALERT_FILE =
  path.join(DATA_DIR, "alerts.jsonl");

// Legacy backup_sessions.jsonl is preserved on disk; raw status history is authoritative.

if (
  !fs.existsSync(DOOR_POWER_FILE) &&
  fs.existsSync(OLD_DOOR_FILE)
) {
  fs.copyFileSync(
    OLD_DOOR_FILE,
    DOOR_POWER_FILE
  );
}

// =====================================================
// 5. DOC DU LIEU LICH SU
// =====================================================

function readLines(file) {

  if (!fs.existsSync(file)) {
    return [];
  }

  return fs.readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap(line => {

      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }

    })
    .filter(item =>
      item &&
      typeof item === "object" &&
      !Array.isArray(item)
    );

}

function normalizeCategory(item) {

  const { node, ...rest } = item;

  const category =
    item.category ||
    (
      String(node).toLowerCase() === "node1"
        ? "temperature"
        : String(node).toLowerCase() === "node2"
          ? "door_power"
          : "system"
    );

  return {
    ...rest,
    category: String(category).toLowerCase()
  };

}

function cleanAlertMessage(message) {

  return String(message || "")
    .replace(/NODE\s*1/gi, "hệ thống nhiệt độ")
    .replace(/NODE\s*2/gi, "hệ thống cửa và nguồn");

}

const history =
  readLines(HISTORY_FILE)
    .map(normalizeCategory);

const doorPowerHistory =
  readLines(DOOR_POWER_FILE)
    .map(normalizeCategory);

const alerts =
  readLines(ALERT_FILE)
    .map(item => ({
      ...normalizeCategory(item),
      message: cleanAlertMessage(item.message)
    }));



// =====================================================
// 6. CAC HAM LUU TRU
// =====================================================

function saveLine(file, item) {

  try {

    fs.appendFileSync(
      file,
      JSON.stringify(item) + "\n",
      "utf8"
    );

  } catch (error) {

    console.error(
      "JSONL SAVE ERROR:",
      error.message
    );

  }

  void Promise.resolve()

    .then(() =>
      mysqlStore.saveRecord(file, item)
    )

    .catch(error => {
      console.error(
        "MYSQL SAVE ERROR:",
        error.message
      );
    });

}

function recordAlert(message, category) {

  const item = {
    time: new Date().toISOString(),
    category,
    message
  };

  alerts.push(item);

  saveLine(ALERT_FILE, item);

  console.log(
    "CANH BAO:",
    category,
    message
  );

}



function saveControl(mode, status) {

  void Promise.resolve()

    .then(() =>
      mysqlStore.saveControl(mode, status)
    )

    .catch(error => {
      console.error(
        "MYSQL CONTROL ERROR:",
        error.message
      );
    });

}

function saveEvent(event) {

  void Promise.resolve()

    .then(() =>
      mysqlStore.saveEvent(event)
    )

    .catch(error => {
      console.error(
        "MYSQL EVENT ERROR:",
        error.message
      );
    });

}

// =====================================================
// 7. CAC HAM HO TRO
// =====================================================

function numberOrNull(value) {

  return (
    typeof value === "number" &&
    Number.isFinite(value)
  ) ? value : null;

}

function validMode(mode) {

  return ["AUTO", "ON", "OFF"].includes(mode);

}

function getHistory(items, limitValue) {

  const limit = Number(limitValue ?? 200);

  if (limit === 0) {
    return [...items].reverse();
  }

  const safeLimit = Math.max(
    1,
    Math.min(
      Number.isFinite(limit)
        ? Math.floor(limit)
        : 200,
      2000
    )
  );

  return items
    .slice(-safeLimit)
    .reverse();

}

// =====================================================
// 8. TRANG THAI HE THONG
// =====================================================

let mqttOnline = false;

let temperature = null;
let doorPower = null;

let lastTemperatureAt = 0;
let lastDoorPowerAt = 0;

let doorPowerAvailability = "UNKNOWN";
let lastDoorPowerEvent = null;

let previousTemperatureWarning = "";
let previousDoors = null;
// Restore last valid observed state; no historical alert replay.
let previousPowerLost = [...doorPowerHistory].reverse().find(
  r => r.powerMonitored === true && typeof r.powerLost === "boolean"
)?.powerLost ?? null;

let pendingControl = null;
let lastControlResult = null;

// Bai toan 1: Cam bien

let previousSensorMismatch = null;
let sensorMismatchNotification = null;

// Bai toan 2: Peltier

let coolingSession = null;

// Bai toan 3: Nguon du phong



// NANG CAP BAI TOAN 1
// Cache ket qua phan tich trong 5 giay
// Tranh tinh lai lien tuc khi nhieu Web truy cap

const SENSOR_CACHE_MS = 5000;

const sensorAnalysisCache = new Map();

// =====================================================
// 9. KIEM TRA KET NOI
// =====================================================

function online(time) {

  return (
    mqttOnline &&
    time > 0 &&
    Date.now() - time <= DEVICE_TIMEOUT
  );

}

// =====================================================
// 10. GUI TELEGRAM
// =====================================================

async function sendTelegram(message) {

  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) {

    console.log(
      "TELEGRAM: CHUA CAU HINH"
    );

    return false;

  }

  try {

    const response = await fetch(

      `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`,

      {
        method: "POST",

        headers: {
          "Content-Type": "application/json"
        },

        body: JSON.stringify({
          chat_id: TELEGRAM_CHAT_ID,
          text: message
        }),

        signal: AbortSignal.timeout(10000)
      }

    );

    const result = await response.json();

    if (!response.ok || !result.ok) {

      console.log(
        "TELEGRAM GUI LOI:",
        result.description || response.status
      );

      return false;

    }

    console.log(
      "TELEGRAM: DA GUI THANH CONG"
    );

    return true;

  } catch (error) {

    console.error(
      "TELEGRAM ERROR:",
      error.message
    );

    return false;

  }

}

// =====================================================
// 11. QUAN LY CANH BAO NHIET DO VA DO AM
// =====================================================

function createAlarm() {

  return {

    type: "NORMAL",
    start: 0,
    lastSample: 0,
    lastSent: 0,
    lastTry: 0,
    sending: false,
    generation: 0

  };

}

const temperatureAlarm = createAlarm();
const humidityAlarm = createAlarm();

function resetAlarm(alarm) {

  alarm.type = "NORMAL";
  alarm.start = 0;
  alarm.lastSent = 0;
  alarm.lastTry = 0;
  alarm.generation++;

}

function checkAlarm(
  alarm,
  type,
  value,
  now,
  messageFunction,
  label
) {

  if (
    alarm.lastSample &&
    now - alarm.lastSample > DEVICE_TIMEOUT
  ) {
    resetAlarm(alarm);
  }

  alarm.lastSample = now;

  if (type === "NORMAL" || type === "INVALID") {

    if (alarm.type !== "NORMAL") {
      resetAlarm(alarm);
    }

    return;

  }

  if (alarm.type !== type) {

    resetAlarm(alarm);

    alarm.type = type;
    alarm.start = now;

  }

  if (now - alarm.start < ALERT_DELAY) {
    return;
  }

  if (alarm.sending) {
    return;
  }

  if (
    alarm.lastSent &&
    now - alarm.lastSent < ALERT_REPEAT
  ) {
    return;
  }

  if (
    alarm.lastTry &&
    now - alarm.lastTry < TELEGRAM_RETRY
  ) {
    return;
  }

  alarm.lastTry = now;
  alarm.sending = true;

  const generation = alarm.generation;

  const text = messageFunction(type, value);

  void sendTelegram(text)

    .then(ok => {

      if (
        ok &&
        generation === alarm.generation &&
        alarm.type === type
      ) {

        alarm.lastSent = Date.now();

        recordAlert(
          `Telegram ${label}: ${type}, ` +
          `giá trị ${value.toFixed(1)}`,
          "temperature"
        );

      }

    })

    .catch(error => {
      console.error(
        "TELEGRAM ALARM ERROR:",
        error.message
      );
    })

    .finally(() => {
      alarm.sending = false;
    });

}

// =====================================================
// 12. CANH BAO NHIET DO
// =====================================================

function checkTemperature(temp, now) {

  let type = "NORMAL";

  if (!Number.isFinite(temp)) {

    type = "INVALID";

  } else if (temp > TEMP_MAX) {

    type = "HIGH";

  } else if (temp < TEMP_MIN) {

    type = "LOW";

  }

  checkAlarm(

    temperatureAlarm,
    type,
    temp,
    now,

    (alarmType, value) => {

      const reason =
        alarmType === "HIGH"
          ? `Cao hơn ${TEMP_MAX}°C`
          : `Thấp hơn ${TEMP_MIN}°C`;

      return (

        "⚠️ CẢNH BÁO NHIỆT ĐỘ\n\n" +

        `🌡️ Nhiệt độ: ${value.toFixed(1)}°C\n` +

        `❗ ${reason} liên tục 30 giây.\n` +

        `Ngưỡng giám sát: ${TEMP_MIN}-${TEMP_MAX}°C.\n` +

        "Nhắc lại sau 3 phút nếu vẫn bất thường."

      );

    },

    "nhiệt độ"

  );

}

// =====================================================
// 13. CANH BAO DO AM
// =====================================================

function checkHumidity(humidity, now) {

  let type = "NORMAL";

  if (!Number.isFinite(humidity)) {

    type = "INVALID";

  } else if (humidity > HUMIDITY_MAX) {

    type = "HIGH";

  }

  checkAlarm(

    humidityAlarm,
    type,
    humidity,
    now,

    (_type, value) => (

      "⚠️ CẢNH BÁO ĐỘ ẨM\n\n" +

      `💧 Độ ẩm: ${value.toFixed(1)}%\n` +

      `❗ Vượt ${HUMIDITY_MAX}% liên tục 30 giây.\n` +

      "Nhắc lại sau 3 phút nếu vẫn bất thường."

    ),

    "độ ẩm"

  );

}

// =====================================================
// 14. BAI TOAN 1
// CANH BAO CHENH LECH HAI CAM BIEN
// =====================================================

function buildSensorMismatchMessage(data, type) {

  const sht = data.tempSht.toFixed(2);
  const ds = data.tempDs.toFixed(2);
  const diff = data.tempDiff.toFixed(2);

  if (type === "ABNORMAL") {

    return (

      "⚠️ CẢNH BÁO CHÊNH LỆCH CẢM BIẾN\n\n" +

      `🌡️ SHT31: ${sht}°C\n` +

      `🌡️ DS18B20: ${ds}°C\n` +

      `📊 Chênh lệch: ${diff}°C\n\n` +

      `❗ Chênh lệch vượt ${SENSOR_DIFF_LIMIT}°C.\n` +

      "Vui lòng kiểm tra vị trí và hoạt động của hai cảm biến."

    );

  }

  if (type === "RECOVERED") {

    return (

      "✅ CHÊNH LỆCH CẢM BIẾN ĐÃ PHỤC HỒI\n\n" +

      `🌡️ SHT31: ${sht}°C\n` +

      `🌡️ DS18B20: ${ds}°C\n` +

      `📊 Chênh lệch: ${diff}°C\n\n` +

      "Độ chênh lệch đã trở về giới hạn thiết lập."

    );

  }

  return "";

}

function notifySensorMismatch(data, type) {

  if (
    type !== "ABNORMAL" &&
    type !== "RECOVERED"
  ) {
    return;
  }

  if (type === "ABNORMAL") {

    recordAlert(

      "Cảnh báo chênh lệch hai cảm biến: " +

      `SHT31 = ${data.tempSht.toFixed(2)}°C, ` +

      `DS18B20 = ${data.tempDs.toFixed(2)}°C, ` +

      `chênh lệch = ${data.tempDiff.toFixed(2)}°C.`,

      "temperature"

    );

  } else {

    recordAlert(

      "Chênh lệch hai cảm biến đã phục hồi: " +

      `${data.tempDiff.toFixed(2)}°C.`,

      "temperature"

    );

  }

  console.log(
    "SENSOR MISMATCH EVENT:",
    type,
    "| DIFF:",
    data.tempDiff.toFixed(2)
  );

  sensorMismatchNotification = {

    type,
    sentAt: new Date().toISOString(),
    status: "SENDING"

  };

  const notification =
    sensorMismatchNotification;

  void sendTelegram(

    buildSensorMismatchMessage(data, type)

  )

    .then(ok => {

      notification.status =
        ok ? "SENT" : "FAILED";

      console.log(
        "SENSOR MISMATCH TELEGRAM:",
        notification.status
      );

    })

    .catch(error => {

      notification.status = "FAILED";

      console.error(
        "SENSOR MISMATCH TELEGRAM ERROR:",
        error.message
      );

    });

}

function checkSensorMismatch(data) {

  const valid =

    Number.isFinite(data.tempSht) &&

    Number.isFinite(data.tempDs);

  if (!valid) {

    data.tempDiff = null;

    // Null: khong the xac dinh trang thai
    // Khong dong nghia voi binh thuong

    data.sensorMismatch = null;
    data.sensorDiffStatus = "NO_DATA";
    data.sensorMismatchCount = 0;

    return;

  }

  const diff = Math.abs(
    data.tempSht - data.tempDs
  );

  const abnormal =
    diff > SENSOR_DIFF_LIMIT;

  data.tempDiff = diff;

  data.sensorMismatch = abnormal;

  data.sensorDiffStatus =
    abnormal ? "ABNORMAL" : "NORMAL";

  // Day la co trang thai cua tung mau
  // Khong phai tong so mau bat thuong

  data.sensorMismatchCount =
    abnormal ? 1 : 0;

  if (previousSensorMismatch === null) {

    previousSensorMismatch = abnormal;

    if (abnormal) {

      notifySensorMismatch(
        data,
        "ABNORMAL"
      );

    }

    return;

  }

  if (
    abnormal &&
    previousSensorMismatch === false
  ) {

    previousSensorMismatch = true;

    notifySensorMismatch(
      data,
      "ABNORMAL"
    );

    return;

  }

  if (
    !abnormal &&
    previousSensorMismatch === true
  ) {

    previousSensorMismatch = false;

    notifySensorMismatch(
      data,
      "RECOVERED"
    );

  }

}

// =====================================================
// 15. BAI TOAN 2
// DANH GIA KHA NANG LAM LANH PELTIER
// GIU NGUYEN THUAT TOAN HIEN TAI
// =====================================================

function evaluateCooling(data, now) {

  const temp = data.tempSht;

  const isCooling =
    data.cooling === "ON";

  if (
    isCooling &&
    Number.isFinite(temp) &&
    (!coolingSession || !coolingSession.active)
  ) {

    coolingSession = {

      active: true,
      interrupted: false,

      startTime:
        new Date(now).toISOString(),

      startTemp: temp,
      currentTemp: temp,
      minTemp: temp,

      targetTemp: COOLING_TARGET,

      elapsedMinutes: 0,
      tempDrop: 0,
      coolingRate: 0,

      reachedTarget: false,
      targetMinutes: null,
      targetTime: null,
      endTime: null

    };

    console.log(
      "COOLING SESSION STARTED:",
      temp,
      "do C"
    );

  }

  if (!coolingSession) {
    return null;
  }

  const session = coolingSession;

  if (!session.active) {
    return session;
  }

  const start = Date.parse(
    session.startTime
  );

  session.elapsedMinutes = Math.max(

    0,

    (now - start) / 60000

  );

  if (Number.isFinite(temp)) {

    session.currentTemp = temp;

    session.minTemp = Math.min(
      session.minTemp,
      temp
    );

    session.tempDrop =
      session.startTemp - temp;

    session.coolingRate =
      session.elapsedMinutes > 0
        ? session.tempDrop /
          session.elapsedMinutes
        : 0;

    if (
      !session.reachedTarget &&
      temp <= session.targetTemp
    ) {

      session.reachedTarget = true;

      session.targetTime =
        new Date(now).toISOString();

      session.targetMinutes =
        session.elapsedMinutes;

      console.log(
        "COOLING TARGET REACHED:",
        temp,
        "do C"
      );

    }

  } else {

    session.interrupted = true;

  }

  if (!isCooling) {

    session.active = false;

    session.endTime =
      new Date(now).toISOString();

    console.log(
      "COOLING SESSION ENDED:",
      session
    );

  }

  return session;

}

// =====================================================
// 16. BAI TOAN 3
// DANH GIA NGUON DU PHONG - XU LY TAP TRUNG TAI ANALYTICS.JS
// =====================================================



// =====================================================
// 17. NANG CAP BAI TOAN 1
// GOI THUAT TOAN TU ANALYTICS.JS
// =====================================================

function getSensorAnalysis(minutes = 60) {

  const now = Date.now();

  const cached =
    sensorAnalysisCache.get(minutes);

  if (
    cached &&
    now - cached.calculatedAt < SENSOR_CACHE_MS
  ) {

    return cached.result;

  }

  // Khoang thoi gian can phan tich

  const from =
    now - minutes * 60 * 1000;

  // Toan bo thuat toan duoc xu ly
  // trong file analytics.js

  const result = analytics.analyzeSensors(

    history,

    {
      from,
      to: now,
      now
    }

  );

  sensorAnalysisCache.set(

    minutes,

    {
      calculatedAt: now,
      result
    }

  );

  return result;

}

// =====================================================
// 18. KET NOI MQTT BROKER
// =====================================================

const client = mqtt.connect(

  MQTT_URL,

  {

    clientId:
      "vaccine_web_" + process.pid,

    reconnectPeriod: 3000,

    connectTimeout: 10000,

    clean: true

  }

);

client.on("connect", () => {

  mqttOnline = true;

  console.log(
    "MQTT CONNECTED"
  );

  client.subscribe(

    [

      TOPIC_TEMPERATURE_DATA,
      TOPIC_DOOR_POWER_STATUS,
      TOPIC_DOOR_POWER_EVENT,
      TOPIC_DOOR_POWER_ONLINE

    ],

    {
      qos: 0
    },

    error => {

      if (error) {

        console.error(
          "MQTT SUBSCRIBE ERROR:",
          error.message
        );

      } else {

        console.log(
          "MQTT SUBSCRIBED SUCCESSFULLY"
        );

      }

    }

  );

});

client.on("close", () => {

  mqttOnline = false;

  sensorAnalysisCache.clear();



  if (coolingSession?.active) {

    coolingSession.active = false;

    coolingSession.interrupted = true;

    coolingSession.endTime =

      new Date(
        lastTemperatureAt || Date.now()
      ).toISOString();

  }

  console.log(
    "MQTT DISCONNECTED"
  );

});

client.on("error", error => {

  console.error(
    "MQTT ERROR:",
    error.message
  );

});

// =====================================================
// 19. XAC NHAN LENH DIEU KHIEN
// =====================================================

function confirmControl(mode, receivedAt) {

  if (!pendingControl) {
    return;
  }

  if (receivedAt <= pendingControl.sentAt) {
    return;
  }

  if (mode !== pendingControl.mode) {
    return;
  }

  const control = pendingControl;

  clearTimeout(control.timer);

  pendingControl = null;

  lastControlResult = {

    mode,

    status: "CONFIRMED",

    time: new Date().toISOString()

  };

  console.log(
    "ESP32 CONFIRMED:",
    mode
  );

  saveControl(mode, "CONFIRMED");

  control.resolve({

    ok: true,

    confirmed: true,

    mode,

    message: "ESP32 đã xác nhận " + mode

  });

}

// =====================================================
// 20. TIEP NHAN DU LIEU MQTT
// =====================================================

client.on("message", (topic, message, packet) => {

  const body = message.toString();

  // -----------------------------------
  // TRANG THAI ONLINE CUA VA NGUON
  // -----------------------------------

  if (topic === TOPIC_DOOR_POWER_ONLINE) {

    doorPowerAvailability =
      body.trim().toUpperCase();



    console.log(
      "SYSTEM AVAILABILITY:",
      doorPowerAvailability
    );

    return;

  }

  let raw;

  try {

    raw = JSON.parse(body);

  } catch {

    console.log(
      "MQTT JSON ERROR:",
      topic
    );

    return;

  }

  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw)
  ) {
    return;
  }

  // -----------------------------------
  // DU LIEU NHIET DO VA LAM LANH
  // -----------------------------------

  if (topic === TOPIC_TEMPERATURE_DATA) {

    if (
      String(raw.node || "NODE1")
        .toUpperCase() !== "NODE1"
    ) {
      return;
    }

    const mode =

      validMode(raw.mode)

        ? raw.mode

        : null;

    temperature = {

      category: "temperature",

      tempSht: numberOrNull(raw.tempSht),

      tempDs: numberOrNull(raw.tempDs),

      humidity: numberOrNull(raw.humidity),

      controlTemp:
        numberOrNull(raw.controlTemp),

      tempDiff:
        numberOrNull(raw.tempDiff),

      sensorMismatchCount:
        Number.isInteger(raw.sensorMismatchCount)
          ? raw.sensorMismatchCount
          : 0,

      sensorMismatch:
        raw.sensorMismatch === true,

      sensorDiffStatus:

        [

          "NORMAL",
          "SUSPECT",
          "ABNORMAL",
          "NO_DATA"

        ].includes(raw.sensorDiffStatus)

          ? raw.sensorDiffStatus

          : "NO_DATA",

      rtcTime:

        typeof raw.rtcTime === "string"

          ? raw.rtcTime

          : typeof raw.time === "string"

            ? raw.time

            : "--",

      time:

        typeof raw.time === "string"

          ? raw.time

          : typeof raw.rtcTime === "string"

            ? raw.rtcTime

            : "--",

      rtcValid:
        raw.rtcValid === true,

      fan:
        raw.fan === "ON"
          ? "ON"
          : "OFF",

      cooling:
        raw.cooling === "ON"
          ? "ON"
          : "OFF",

      mode,

      tempMin: TEMP_MIN,

      tempMax: TEMP_MAX,

      tempOn:

        numberOrNull(raw.tempOn) ??

        AUTO_TEMP_ON,

      tempOff:

        numberOrNull(raw.tempOff) ??

        AUTO_TEMP_OFF,

      coolingDemand:
        raw.coolingDemand === true,

      peltierEnabled:
        raw.peltierEnabled === true

    };

    const now = Date.now();

    if (
      coolingSession?.active &&
      lastTemperatureAt > 0 &&
      now - lastTemperatureAt > DEVICE_TIMEOUT
    ) {

      coolingSession.active = false;

      coolingSession.interrupted = true;

      coolingSession.endTime =

        new Date(
          lastTemperatureAt
        ).toISOString();

      console.log(
        "COOLING SESSION INTERRUPTED"
      );

    }

    lastTemperatureAt = now;

    // Bai toan 1: Canh bao tuc thoi

    checkSensorMismatch(temperature);

    // Bai toan 2: Danh gia Peltier

    const coolingResult =
      evaluateCooling(temperature, now);

    temperature.coolingEvaluation =

      coolingResult

        ? { ...coolingResult }

        : null;

    // Luu du lieu lich su
    // analytics.js se khai thac du lieu nay

    const entry = {

      ...temperature,

      receivedAt:
        new Date(now).toISOString()

    };

    history.push(entry);

    saveLine(HISTORY_FILE, entry);

    console.log(

      "TEMPERATURE",

      "| MODE:", temperature.mode,

      "| CONTROL TEMP:", temperature.controlTemp,

      "| AUTO ON:", temperature.tempOn,

      "| AUTO OFF:", temperature.tempOff,

      "| FAN:", temperature.fan,

      "| PELTIER:", temperature.cooling,

      "| SHT31:", temperature.tempSht,

      "| DS18B20:", temperature.tempDs,

      "| DIFF:",

      Number.isFinite(temperature.tempDiff)

        ? temperature.tempDiff.toFixed(2)

        : "--",

      "| SENSOR:", temperature.sensorDiffStatus

    );

    confirmControl(mode, now);

    // Canh bao Web va lich su

    const warnings = [];

    if (temperature.controlTemp === null) {

      warnings.push(
        "Lỗi dữ liệu nhiệt độ"
      );

    } else if (

      temperature.controlTemp < TEMP_MIN ||

      temperature.controlTemp > TEMP_MAX

    ) {

      warnings.push(
        `Nhiệt độ ngoài ngưỡng ${TEMP_MIN}-${TEMP_MAX}°C`
      );

    }

    if (
      temperature.humidity !== null &&
      temperature.humidity > HUMIDITY_MAX
    ) {

      warnings.push(
        "Độ ẩm vượt ngưỡng 80%"
      );

    }

    const warningKey =
      warnings.join(" | ");

    if (
      warningKey &&
      warningKey !== previousTemperatureWarning
    ) {

      recordAlert(
        warningKey,
        "temperature"
      );

    }

    previousTemperatureWarning =
      warningKey;

    checkTemperature(
      temperature.controlTemp,
      now
    );

    checkHumidity(
      temperature.humidity,
      now
    );

    return;

  }

  // -----------------------------------
  // DU LIEU CUA VA NGUON DIEN
  // -----------------------------------

  if (topic === TOPIC_DOOR_POWER_STATUS) {

    // Retained snapshot is not a new observation. Wait for live status.
    if (packet?.retain) return;

    const deviceCategory =

      String(

        raw.node ||

        raw.nodeId ||

        "node2"

      ).toLowerCase();

    if (deviceCategory !== "node2") {
      return;
    }

    const door1Open =

      typeof raw.door1Open === "boolean"

        ? raw.door1Open

        : raw.door1 === "OPEN";

    const door2Open =

      typeof raw.door2Open === "boolean"

        ? raw.door2Open

        : raw.door2 === "OPEN";

    doorPower = {

      category: "door_power",

      door1:
        door1Open ? "OPEN" : "CLOSED",

      door2:
        door2Open ? "OPEN" : "CLOSED",

      door1Open,
      door2Open,

      ledGreen1:
        typeof raw.ledGreen1 === "boolean"
          ? raw.ledGreen1
          : !door1Open,

      ledRed1:
        typeof raw.ledRed1 === "boolean"
          ? raw.ledRed1
          : door1Open,

      ledGreen2:
        typeof raw.ledGreen2 === "boolean"
          ? raw.ledGreen2
          : !door2Open,

      ledRed2:
        typeof raw.ledRed2 === "boolean"
          ? raw.ledRed2
          : door2Open,

      buzzer:
        raw.buzzer === true,

      powerMonitored:
        raw.powerMonitored === true &&
        typeof raw.powerLost === "boolean",

      powerLost:
        raw.powerLost === true,

      uptime:
        numberOrNull(raw.uptime)

    };

    lastDoorPowerAt = Date.now();



    const record = {

      ...doorPower,

      receivedAt:

        new Date(
          lastDoorPowerAt
        ).toISOString()

    };

    doorPowerHistory.push(record);

    saveLine(DOOR_POWER_FILE, record);

    backupAnalysisCache.clear();
    notifyBackupPower(record, lastDoorPowerAt);

    console.log(

      "DOOR & POWER",

      "| DOOR1:", doorPower.door1,

      "| DOOR2:", doorPower.door2,

      "| BUZZER:",
      doorPower.buzzer ? "ON" : "OFF",

      "| POWER LOST:",
      doorPower.powerLost

    );

    if (previousDoors) {

      if (
        !previousDoors.door1Open &&
        door1Open
      ) {

        recordAlert(
          "Cửa 1 mở",
          "door_power"
        );

      }

      if (
        !previousDoors.door2Open &&
        door2Open
      ) {

        recordAlert(
          "Cửa 2 mở",
          "door_power"
        );

      }

    }

    previousDoors = {
      door1Open,
      door2Open
    };

    // Trang thai canh bao nguon duoc quan ly trong notifyBackupPower().

    return;

  }

  // -----------------------------------
  // SU KIEN CUA VA NGUON
  // -----------------------------------

  if (topic === TOPIC_DOOR_POWER_EVENT) {

    if (typeof raw.event !== "string") {
      return;
    }

    lastDoorPowerEvent = {

      event: raw.event,

      time: new Date().toISOString()

    };

    console.log(
      "SYSTEM EVENT:",
      raw.event
    );

    saveEvent(raw.event);

  }

});

// =====================================================
// 21. API TRANG THAI HE THONG
// =====================================================

app.get("/api/status", (req, res) => {

  res.set("Cache-Control", "no-store");

  res.json({

    mqttOnline,

    temperatureOnline:
      online(lastTemperatureAt),

    doorPowerOnline:

      online(lastDoorPowerAt) &&

      doorPowerAvailability !== "OFFLINE",

    temperature,

    doorPower,

    doorPowerAvailability,

    lastDoorPowerEvent,

    lastControlResult,

    controlPending:

      pendingControl

        ? pendingControl.mode

        : null,

    lastTemperatureAt:

      lastTemperatureAt

        ? new Date(lastTemperatureAt).toISOString()

        : null,

    lastDoorPowerAt:

      lastDoorPowerAt

        ? new Date(lastDoorPowerAt).toISOString()

        : null,

    sensorMismatchNotification

  });

});

// =====================================================
// 22. API MOI - NANG CAP BAI TOAN 1
// PHAN TICH HAI CAM BIEN NHIET DO
// =====================================================

app.get(
  "/api/analytics/sensors",
  (req, res) => {

    res.set("Cache-Control", "no-store");

    try {

      // Cho phep chon khoang phan tich:
      // 15 phut, 60 phut, 180 phut,
      // 720 phut hoac 1440 phut

      const allowedMinutes = [
        15,
        60,
        180,
        720,
        1440
      ];

      const minutes =
        Number(req.query.minutes ?? 60);

      if (!allowedMinutes.includes(minutes)) {

        return res.status(400).json({

          ok: false,

          message:
            "Khoảng thời gian phân tích không hợp lệ."

        });

      }

      const result =
        getSensorAnalysis(minutes);

      // Bo sung trang thai ket noi thuc te
      // Khong coi du lieu cu la du lieu online

      const deviceOnline =
        online(lastTemperatureAt);

      const diagnosis = deviceOnline

        ? result.diagnosis

        : {

            status: "STALE_DATA",

            sht31Status: "STALE_DATA",

            ds18b20Status: "STALE_DATA",

            messages: [

              "Hệ thống nhiệt độ đang mất kết nối hoặc chưa nhận dữ liệu.",

              "Các chỉ số thống kê chỉ phản ánh lịch sử đã ghi nhận."

            ]

          };

      res.json({

        ...result,

        current: result.current

          ? {

              ...result.current,

              fresh:
                deviceOnline &&
                result.current.fresh,

              status:

                deviceOnline &&
                result.current.fresh

                  ? result.current.status

                  : "STALE_DATA"

            }

          : null,

        ok: true,

        mqttOnline,

        temperatureOnline: deviceOnline,

        windowMinutes: minutes,

        diagnosis

      });

    } catch (error) {

      console.error(
        "SENSOR ANALYTICS ERROR:",
        error.message
      );

      res.status(500).json({

        ok: false,

        message:
          "Không thể phân tích dữ liệu cảm biến."

      });

    }

  }
);
// =====================================================
// BAI TOAN 8
// DANH GIA DO TIN CAY TRUYEN THONG MQTT
// =====================================================

const MQTT_ANALYSIS_CACHE_MS = 5000;

const mqttAnalysisCache = new Map();

const MQTT_ALLOWED_MINUTES = [
  15, 60, 180, 720, 1440
];

// Goi thuat toan phan tich MQTT
function getMqttAnalysis(minutes = 60) {

  const now = Date.now();

  const cached = mqttAnalysisCache.get(minutes);

  if (
    cached &&
    now - cached.calculatedAt < MQTT_ANALYSIS_CACHE_MS &&
    cached.mqttOnline === mqttOnline
  ) {
    return cached.result;
  }

  const from = now - minutes * 60 * 1000;

  // Chi phan tich luong du lieu nhiet do
  // Chu ky gui danh dinh: 2 giay
  const result = analytics.analyzeMqtt(
    history,
    {
      from,
      to: now,
      now
    }
  );

  mqttAnalysisCache.set(minutes, {
    calculatedAt: now,
    mqttOnline,
    result
  });

  return result;
}


// =====================================================
// API PHAN TICH TRUYEN THONG MQTT
// =====================================================

app.get("/api/analytics/mqtt", (req, res) => {

  res.set("Cache-Control", "no-store");

  try {

    const minutes =
      Number(req.query.minutes ?? 60);

    if (!MQTT_ALLOWED_MINUTES.includes(minutes)) {

      return res.status(400).json({
        ok: false,
        message: "Khoảng thời gian phân tích không hợp lệ."
      });

    }

    const result = getMqttAnalysis(minutes);

    const deviceOnline =
      online(lastTemperatureAt);

    res.json({

      ...result,

      ok: true,

      mqttOnline,

      temperatureOnline: deviceOnline,

      windowMinutes: minutes

    });

  } catch (error) {

    console.error(
      "MQTT ANALYTICS ERROR:",
      error.message
    );

    res.status(500).json({
      ok: false,
      message: "Không thể phân tích dữ liệu MQTT."
    });

  }

});
// =====================================================
// BAI TOAN 3 - PHAN TICH NGUON DU PHONG VA TELEGRAM
// =====================================================
const BACKUP_ALLOWED_MINUTES = [60, 180, 720, 1440, 10080];
const backupAnalysisCache = new Map();

function getBackupAnalysis(minutes = 1440, force = false, now = Date.now()) {
  const cached = backupAnalysisCache.get(minutes);
  const live = online(lastDoorPowerAt) && doorPowerAvailability !== "OFFLINE";
  if (!force && cached && now - cached.at < 5000 && cached.live === live) {
    return cached.result;
  }
  const result = analytics.analyzeBackupPower(doorPowerHistory, {
    from: minutes === 0 ? 0 : now - minutes * 60000, to: now, now
  });
  // Lich su khong dong nghia voi ket noi hien tai.
  result.current.status = !live && result.current.lastMessageAt
    ? "STALE_DATA" : result.current.status;
  // sessionPending is provided by analytics, including a last sample outside the window.
  result.current.pendingUnconfirmedSeconds = result.current.sessionPending &&
    (!live || result.current.status === "STALE_DATA" || result.current.status === "UNKNOWN")
      ? Math.min(result.current.secondsSinceLastMessage, (now-Date.parse(result.period.from))/1000) : null;
  if (!live) result.diagnosis.messages.push("Không xác nhận trạng thái nguồn hiện tại: luồng cửa và nguồn chưa kết nối.");
  result.doorPowerOnline = live;
  result.ok = true;
  result.windowMinutes = minutes;
  backupAnalysisCache.set(minutes, {at: now, live, result});
  return result;
}

app.get("/api/analytics/backup", (req, res) => {
  res.set("Cache-Control", "no-store");
  const minutes = Number(req.query.minutes ?? 1440);
  if (!BACKUP_ALLOWED_MINUTES.includes(minutes)) {
    return res.status(400).json({ok:false, message:"Khoảng phân tích không hợp lệ."});
  }
  try { res.json(getBackupAnalysis(minutes)); }
  catch (error) {
    console.error("BACKUP ANALYTICS ERROR:", error.message);
    res.status(500).json({ok:false,message:"Không thể phân tích nguồn dự phòng."});
  }
});

// Chi canh bao khi thay doi trang thai hop le; khong gui lai moi ban tin.
// Hang doi RAM, thu lai sau 60 giay neu Telegram loi.
const backupTelegramQueue = [];
let backupTelegramSending = false;
function queueBackupTelegram(message, label) {
  backupTelegramQueue.push({message,label,lastTry:0});
  void flushBackupTelegram();
}
async function flushBackupTelegram() {
  const job = backupTelegramQueue[0];
  if (!job || backupTelegramSending || Date.now()-job.lastTry < TELEGRAM_RETRY) return;
  backupTelegramSending = true;
  job.lastTry = Date.now();
  try {
    if (await sendTelegram(job.message)) {
      backupTelegramQueue.shift();
      recordAlert("Telegram: Đã gửi " + job.label + ".", "door_power");
    }
  } catch (error) { console.error("BACKUP TELEGRAM ERROR:",error.message); }
  finally { backupTelegramSending = false; }
}
setInterval(flushBackupTelegram,1000);

function notifyBackupPower(record, now) {
  if (record.powerMonitored !== true || typeof record.powerLost !== "boolean") return;
  const lost = record.powerLost;
  const before = previousPowerLost;
  previousPowerLost = lost;
  if (before === lost || (before === null && !lost)) return;
  const stamp = new Date(now).toLocaleString("vi-VN", {timeZone:"Asia/Ho_Chi_Minh"});
  if (lost) {
    recordAlert("Mất nguồn điện chính 12V.", "door_power");
    queueBackupTelegram([
      "⚠️ CẢNH BÁO MẤT NGUỒN ĐIỆN CHÍNH", "VACCINECARE", "",
      "Thời điểm ghi nhận: " + stamp,
      "Server vẫn nhận được bản tin trạng thái nguồn.",
      "Cần kiểm tra nguồn dự phòng và thiết bị.",
      "Không xác nhận dung lượng pin hoặc hoạt động làm lạnh."
    ].join("\n"), "cảnh báo mất nguồn chính");
    return;
  }
  recordAlert("Nguồn chính đã phục hồi.", "door_power");
  let session = null;
  try {
    const analysis = getBackupAnalysis(0,true,now);
    session = [...analysis.sessions].reverse().find(x => Date.parse(x.endTime) === now);
  } catch (error) { console.error("BACKUP SUMMARY ERROR:",error.message); }
  const details = session ? [
    "Thời gian mất nguồn quan sát: " + session.totalSeconds + " s",
    "Giám sát hợp lệ: " + session.observedSeconds + " s",
    "Thời gian chưa xác nhận: " + session.interruptedSeconds + " s",
    "Tỷ lệ duy trì: " + (session.monitoringRate ?? "--") + "%",
    ...(session.startUncertain ? ["Mốc bắt đầu chưa xác định rõ."] : [])
  ] : ["Chưa đủ dữ liệu để tính chỉ số đợt mất nguồn."];
  queueBackupTelegram([
    "✅ NGUỒN ĐIỆN CHÍNH ĐÃ PHỤC HỒI", "VACCINECARE", "",
    "Thời điểm ghi nhận: " + stamp, ...details,
    "Chỉ đánh giá luồng dữ liệu trạng thái nguồn."
  ].join("\n"), "thông báo phục hồi nguồn chính");
}

// =====================================================
// 23. API TRANG THAI NGUON DU PHONG
// =====================================================

app.get("/api/backup/status", (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const r = getBackupAnalysis(0);
    const x = r.current.session;
    const last = r.sessions.at(-1);
    res.json({monitored: doorPower?.powerMonitored === true,
      nodeOnline:r.doorPowerOnline, active:!!x, startTime:x?.startTime ?? null,
      elapsedSeconds:x?.observedSeconds ?? null,
      interrupted:!!x && (x.interrupted || !r.doorPowerOnline || r.current.status === "UNKNOWN"),
      lastObservedAt:x?.lastObservedAt ?? null,
      lastSession:last ? {...last,durationSeconds:last.observedSeconds} : null,
      calculatedAt:r.calculatedAt});
  } catch(e) { res.status(500).json({ok:false,message:e.message}); }
});

// =====================================================
// 24. CAC API LICH SU
// =====================================================

app.get("/api/backup/history", (req, res) => {
  res.set("Cache-Control", "no-store");
  try { res.json(getHistory(getBackupAnalysis(0).sessions.map(({intervals,...x})=>({...x,durationSeconds:x.observedSeconds})),req.query.limit)); }
  catch(e) { res.status(500).json({ok:false,message:e.message}); }
});

app.get("/api/history", (req, res) => {

  res.set("Cache-Control", "no-store");

  res.json(
    getHistory(history, req.query.limit)
  );

});

app.get("/api/door_power/history", (req, res) => {

  res.set("Cache-Control", "no-store");

  res.json(
    getHistory(doorPowerHistory, req.query.limit)
  );

});

app.get("/api/alerts", (req, res) => {

  res.set("Cache-Control", "no-store");

  res.json(
    getHistory(alerts, req.query.limit)
  );

});

// =====================================================
// 25. API DIEU KHIEN AUTO / ON / OFF
// =====================================================

app.post("/api/control", async (req, res) => {

  const mode = req.body?.mode;

  if (!validMode(mode)) {

    return res.status(400).json({

      ok: false,

      message: "Lệnh không hợp lệ"

    });

  }

  if (
    !online(lastTemperatureAt) ||
    !client.connected
  ) {

    return res.status(503).json({

      ok: false,

      message:
        "Hệ thống nhiệt độ chưa kết nối"

    });

  }

  // Bao ve nhiet do thap
  // Khong cho bat thu cong khi thieu
  // du lieu nhiet do dieu khien hop le

  if (
    mode === "ON" &&
    (
      !Number.isFinite(temperature?.controlTemp) ||
      temperature.controlTemp <= TEMP_MIN
    )
  ) {

    return res.status(409).json({

      ok: false,

      message:

        "Nhiệt độ không hợp lệ hoặc đã đạt " +

        "ngưỡng bảo vệ thấp. Không thể bật làm lạnh."

    });

  }

  if (pendingControl) {

    return res.status(409).json({

      ok: false,

      message: "Đang chờ ESP32 phản hồi"

    });

  }

  let resolveControl;

  const controlPromise =

    new Promise(resolve => {

      resolveControl = resolve;

    });

  const control = {

    mode,

    sentAt: Date.now(),

    resolve: resolveControl,

    timer: null

  };

  pendingControl = control;

  control.timer = setTimeout(() => {

    if (pendingControl !== control) {
      return;
    }

    pendingControl = null;

    lastControlResult = {

      mode,

      status: "TIMEOUT",

      time: new Date().toISOString()

    };

    saveControl(mode, "TIMEOUT");

    resolveControl({

      ok: false,

      confirmed: false,

      mode,

      message: "ESP32 chưa xác nhận lệnh"

    });

  }, CONTROL_TIMEOUT);

  try {

    client.publish(

      TOPIC_TEMPERATURE_CONTROL,

      mode,

      {

        qos: 1,

        retain: false

      },

      error => {

        if (!error) {

          console.log(
            "MQTT CONTROL:",
            mode
          );

          return;

        }

        if (pendingControl === control) {

          clearTimeout(control.timer);

          pendingControl = null;

          lastControlResult = {

            mode,

            status: "PUBLISH_ERROR",

            time: new Date().toISOString()

          };

          saveControl(
            mode,
            "PUBLISH_ERROR"
          );

          resolveControl({

            ok: false,

            confirmed: false,

            mode,

            message: "MQTT gửi lệnh thất bại"

          });

        }

      }

    );

  } catch (error) {

    if (pendingControl === control) {

      clearTimeout(control.timer);

      pendingControl = null;

    }

    return res.status(500).json({

      ok: false,

      message: error.message

    });

  }

  const result = await controlPromise;

  res.status(

    result.ok ? 200 : 504

  ).json(result);

});

// =====================================================
// 26. HAM HO TRO TAO SHEET EXCEL
// =====================================================

function createSheet(
  workbook,
  name,
  columns,
  records
) {

  const sheet =
    workbook.addWorksheet(name);

  sheet.columns = columns.map(

    ([header, key, width]) => ({

      header,
      key,
      width: width || 22

    })

  );

  records.forEach(item => {

    sheet.addRow(item);

  });

  return sheet;

}

// =====================================================
// 27. API XUAT EXCEL
// =====================================================

app.get("/api/export.xlsx", async (req, res) => {

  try {

    const workbook = new ExcelJS.Workbook();

    workbook.creator = "VaccineCare";

    // SHEET 1: LICH SU NHIET DO

    createSheet(

      workbook,

      "Lich su nhiet do",

      [

        ["Thoi gian", "receivedAt", 28],
        ["RTC", "rtcTime", 25],
        ["SHT31 (C)", "tempSht", 17],
        ["DS18B20 (C)", "tempDs", 18],
        ["Do am (%)", "humidity", 17],
        ["Chenh lech (C)", "tempDiff", 20],
        ["Trang thai cam bien", "sensorDiffStatus", 24],
        ["Co vuot nguong", "sensorMismatchCount", 22],
        ["Nhiet do dieu khien", "controlTemp", 24],
        ["Quat", "fan", 14],
        ["Peltier", "cooling", 14],
        ["Che do", "mode", 14],
        ["Nguong min", "tempMin", 15],
        ["Nguong max", "tempMax", 15],
        ["AUTO ON (C)", "tempOn", 18],
        ["AUTO OFF (C)", "tempOff", 18]

      ],

      history

    );

    // SHEET 2: LICH SU CUA VA NGUON

    createSheet(

      workbook,

      "Lich su cua va nguon",

      [

        ["Thoi gian", "receivedAt", 28],
        ["Cua 1", "door1", 16],
        ["Cua 2", "door2", 16],
        ["LED xanh 1", "ledGreen1", 16],
        ["LED do 1", "ledRed1", 16],
        ["LED xanh 2", "ledGreen2", 16],
        ["LED do 2", "ledRed2", 16],
        ["Buzzer", "buzzer", 16],
        ["Giam sat nguon", "powerMonitored", 20],
        ["Mat nguon", "powerLost", 17]

      ],

      doorPowerHistory

    );

    // SHEET 3: LICH SU CANH BAO

    createSheet(

      workbook,

      "Lich su canh bao",

      [

        ["Thoi gian", "time", 28],
        ["Hang muc", "category", 24],
        ["Noi dung", "message", 85]

      ],

      alerts

    );

    const backupRequested = Number(req.query.backupMinutes ?? 1440);
    const backupMinutes = BACKUP_ALLOWED_MINUTES.includes(backupRequested) ? backupRequested : 1440;
    const ba = getBackupAnalysis(backupMinutes,true);
    // SHEET 4: NGUON DU PHONG - CUNG KY VA THUAT TOAN VOI SHEET 14-17

    createSheet(

      workbook,

      "Nguon du phong",

      [

        ["Bat dau trong ky", "startTime", 28],
        ["Moc bat dau ghi nhan", "originalStartTime", 28],
        ["Cat theo dau ky", "clippedAtStart", 20],
        ["Nguon phuc hoi", "endTime", 28],
        ["Giam sat hop le (s)", "durationSeconds", 24],
        ["Gian doan du lieu", "interrupted", 22],
        ["Ket qua", "result", 32]

      ],

      ba.sessions.map(x=>({...x,durationSeconds:x.observedSeconds}))

    );

    

    // SHEET 5: DANH GIA PELTIER

    createSheet(

      workbook,

      "Danh gia lam lanh",

      [

        ["Bat dau", "startTime", 28],

        ["Ket thuc", "endTime", 28],

        ["Nhiet do ban dau (C)", "startTemp", 25],

        ["Nhiet do cuoi (C)", "currentTemp", 25],

        ["Nhiet do thap nhat (C)", "minTemp", 25],

        ["Muc tieu (C)", "targetTemp", 18],

        ["Muc giam nhiet do (C)", "tempDrop", 25],

        ["Thoi gian (phut)", "elapsedMinutes", 22],

        ["Toc do giam (C/phut)", "coolingRate", 28],

        ["Con cach muc tieu (C)", "remainingTemp", 26],

        ["Tien do giam nhiet do (%)", "progressRate", 28],

        ["Dat muc tieu", "reachedTarget", 18],

        ["Thoi gian dat muc tieu", "targetMinutes", 28],

        ["Moc dat muc tieu", "targetTime", 28],

        ["Gian doan du lieu", "interrupted", 22],

        ["Ket qua", "result", 28]

      ],

      getCoolingSessions()

    );



    // =================================================
    // SHEET 6 - MOI
    // KET QUA PHAN TICH CAM BIEN
    // =================================================

    const requestedMinutes =
      Number(req.query.minutes ?? 60);

    const minutes =
      [15, 60, 180, 720, 1440]
        .includes(requestedMinutes)

        ? requestedMinutes

        : 60;

    const analysis =
      getSensorAnalysis(minutes);

    const s = analysis.statistics;
    const d = analysis.duration;

    const summaryRows = [

      {
        metric: "Bắt đầu phân tích",
        value: analysis.period.from
      },

      {
        metric: "Kết thúc phân tích",
        value: analysis.period.to
      },

      {
        metric: "Khoảng phân tích",
        value: minutes,
        unit: "phút"
      },

      {
        metric: "Tổng số bản ghi",
        value: s.totalRecords,
        unit: "mẫu"
      },

      {
        metric: "Tổng số cặp hợp lệ",
        value: s.totalPairs,
        unit: "mẫu"
      },

      {
        metric: "Số mẫu trong giới hạn",
        value: s.normalSamples,
        unit: "mẫu"
      },

      {
        metric: "Số mẫu bất thường",
        value: s.abnormalSamples,
        unit: "mẫu"
      },

      {
        metric: "Chênh lệch trung bình",
        value: s.averageDifference,
        unit: "°C"
      },

      {
        metric: "Chênh lệch nhỏ nhất",
        value: s.minDifference,
        unit: "°C"
      },

      {
        metric: "Chênh lệch lớn nhất",
        value: s.maxDifference,
        unit: "°C"
      },

      {
        metric: "RMSE giữa hai phép đo",
        value: s.rmse,
        unit: "°C"
      },

      {
        metric: "Độ lệch chuẩn",
        value: s.standardDeviation,
        unit: "°C"
      },

      {
        metric: "Phương sai",
        value: s.variance,
        unit: "°C²"
      },

      {
        metric: "Tỷ lệ mẫu bất thường",
        value: s.abnormalRate,
        unit: "%"
      },

      {
        metric: "Tỷ lệ mẫu trong giới hạn",
        value: s.normalRate,
        unit: "%"
      },

      {
        metric: "Thời gian quan sát hợp lệ",
        value: d.observedSeconds,
        unit: "s"
      },

      {
        metric: "Thời gian bất thường",
        value: d.abnormalSeconds,
        unit: "s"
      },

      {
        metric: "Số đợt bất thường",
        value: d.abnormalEvents,
        unit: "đợt"
      },

      {
        metric: "Đợt bất thường dài nhất",
        value: d.longestEventSeconds,
        unit: "s"
      },

      {
        metric: "Tỷ lệ thời gian bất thường",
        value: d.abnormalTimeRate,
        unit: "%"
      }

    ];

    createSheet(

      workbook,

      "Phan tich cam bien",

      [

        ["Chỉ số đánh giá", "metric", 46],
        ["Kết quả", "value", 30],
        ["Đơn vị", "unit", 15]

      ],

      summaryRows

    );

    // SHEET 7 - MOI
    // CHAT LUONG DU LIEU TUNG CAM BIEN

    createSheet(

      workbook,

      "Chat luong cam bien",

      [

        ["Cảm biến", "name", 18],
        ["Tổng mẫu", "totalSamples", 18],
        ["Mẫu hợp lệ", "validSamples", 18],
        ["Mẫu không hợp lệ", "invalidSamples", 23],
        ["Tỷ lệ hợp lệ (%)", "validRate", 22],
        ["Biến động nhanh", "spikeCount", 22],
        ["Đợt nghi đứng giá trị", "stuckCount", 28]

      ],

      [

        {
          name: "SHT31",
          ...analysis.sensors.sht31
        },

        {
          name: "DS18B20",
          ...analysis.sensors.ds18b20
        }

      ]

    );

    // SHEET 8 - MOI
    // LICH SU CHENH LECH BAT THUONG

    createSheet(

      workbook,

      "Dot chenh lech",

      [

        ["Bắt đầu", "startAt", 28],
        ["Kết thúc", "endAt", 28],
        ["Thời gian (s)", "durationSeconds", 20],
        ["Chênh lệch lớn nhất", "maxDifference", 26],
        ["Số mẫu", "samples", 16],
        ["Trạng thái", "status", 28]

      ],

      analysis.duration.events

    );

    // SHEET 9 - MOI
    // CAC DAU HIEU BAT THUONG

    const diagnosticEvents = [

      ...analysis.spikes.events.map(e => ({

        ...e,

        type: "Biến động đột ngột"

      })),

      ...analysis.stuck.events.map(e => ({

        ...e,

        type: "Nghi ngờ đứng giá trị"

      }))

    ].sort(

      (a, b) =>
        Date.parse(b.time) - Date.parse(a.time)

    );

    createSheet(

      workbook,

      "Dau hieu bat thuong",

      [

        ["Thời gian", "time", 28],
        ["Cảm biến", "sensor", 18],
        ["Loại dấu hiệu", "type", 28],
        ["Nhận xét", "message", 75]

      ],

      diagnosticEvents

    );


        // =================================================
    // SHEET 10 - PHAN TICH TRUYEN THONG MQTT
    // =================================================

    const mqttRequestedMinutes =
      Number(req.query.mqttMinutes ?? minutes);

    const mqttMinutes =
      MQTT_ALLOWED_MINUTES.includes(mqttRequestedMinutes)
        ? mqttRequestedMinutes
        : 60;

    // Tinh lai tai thoi diem xuat Excel
    const mqttNow = Date.now();

    const mqttAnalysis = analytics.analyzeMqtt(
      history,
      {
        from: mqttNow - mqttMinutes * 60000,
        to: mqttNow,
        now: mqttNow
      }
    );

    const ms = mqttAnalysis.statistics;
    const mc = mqttAnalysis.continuity;
    const mt = mqttAnalysis.current;
    const mp = mqttAnalysis.period;

    const mqttSummaryRows = [

      ["Luồng dữ liệu", "Nhiệt độ", ""],

      ["Bắt đầu phân tích", mp.from, ""],
      ["Kết thúc phân tích", mp.to, ""],
      ["Khoảng phân tích", mqttMinutes, "phút"],

      ["Bản tin đầu tiên", mp.firstMessageAt, ""],
      ["Bản tin cuối cùng", mp.lastMessageAt, ""],

      ["Chu kỳ gửi danh định",
        ms.expectedIntervalSeconds, "s"],

      ["Ngưỡng xác định gián đoạn",
        mqttAnalysis.config.MAX_GAP_MS / 1000, "s"],

      ["Số bản tin nhận được",
        ms.receivedMessages, "bản tin"],

      ["Số bản tin dự kiến",
        ms.expectedMessages, "bản tin"],

      ["Số bản tin thiếu ước tính",
        ms.estimatedMissingMessages, "bản tin"],

      ["Tỷ lệ nhận bản tin ước tính",
        ms.estimatedReceiveRate, "%"],

      ["Tỷ lệ thiếu bản tin ước tính",
        ms.estimatedMissingRate, "%"],

      ["Số khoảng giữa các bản tin",
        ms.totalIntervals, "khoảng"],

      ["Khoảng cách bản tin trung bình",
        ms.averageIntervalSeconds, "s"],

      ["Khoảng cách bản tin nhỏ nhất",
        ms.minIntervalSeconds, "s"],

      ["Khoảng cách bản tin lớn nhất",
        ms.maxIntervalSeconds, "s"],

      ["Phương sai khoảng cách bản tin",
        ms.intervalVariance, "s²"],

      ["Độ lệch chuẩn khoảng cách bản tin",
        ms.intervalStandardDeviation, "s"],

      ["Thời gian quan sát",
        mc.observedSeconds, "s"],

      ["Thời gian truyền nhận liên tục",
        mc.continuousSeconds, "s"],

      ["Tổng thời lượng gián đoạn đã kết thúc",
        mc.interruptedSeconds, "s"],

      ["Số khoảng gián đoạn đã kết thúc",
        mc.interruptionCount, "khoảng"],

      ["Khoảng gián đoạn dài nhất",
        mc.longestInterruptionSeconds, "s"],

      ["Tỷ lệ thời gian liên tục",
        mc.continuousRate, "%"],

      ["Tỷ lệ thời gian gián đoạn",
        mc.interruptionRate, "%"],

      ["Trạng thái nhận dữ liệu",
        mt.status, ""],

      ["Thời gian từ bản tin cuối",
        mt.secondsSinceLastMessage, "s"],

      ["Gián đoạn đang diễn ra",
        mt.ongoingInterruption?.elapsedSeconds ?? null,
        "s"],

      ["Trạng thái kết nối Broker",
        mqttOnline ? "ONLINE" : "OFFLINE", ""],

      ["Kết quả đánh giá",
        mqttAnalysis.diagnosis.status, ""],

      ["Bản ghi sai thời gian",
        mqttAnalysis.dataQuality.invalidTimestamps,
        "bản ghi"],

      ["Bản ghi trùng mốc thời gian",
        mqttAnalysis.dataQuality.sameTimestampRecords,
        "bản ghi"],

      ["Phạm vi đánh giá",
        "Thống kê giữa bản tin đầu và cuối.", ""],

      ["Giới hạn phương pháp",
        "Tỷ lệ nhận bản tin chỉ là giá trị ước tính.", ""]

    ].map(([metric, value, unit]) => ({
      metric,
      value,
      unit
    }));

    createSheet(
      workbook,
      "Phan tich MQTT",
      [
        ["Chỉ số đánh giá", "metric", 48],
        ["Kết quả", "value", 60],
        ["Đơn vị", "unit", 18]
      ],
      mqttSummaryRows
    );


    // =================================================
    // SHEET 11 - LICH SU GIAN DOAN MQTT
    // =================================================

    createSheet(
      workbook,
      "Gian doan MQTT",
      [
        ["Bản tin cuối", "lastMessageAt", 30],
        ["Nhận lại dữ liệu", "nextMessageAt", 30],
        ["Khoảng gián đoạn (s)", "durationSeconds", 26],
        ["Bản tin thiếu ước tính",
          "estimatedMissingMessages", 28],
        ["Trạng thái", "status", 25]
      ],
      mqttAnalysis.interruptionEvents
    );


    // =================================================
    // SHEET 12 - KHOANG CACH BAN TIN MQTT
    // =================================================

    // Tai tao toan bo khoang cach ban tin
    // trong dung cua so phan tich da chon.
    // Khong chi lay 300 diem cua bieu do.

    const mqttFrom = Date.parse(mp.from);
    const mqttTo = Date.parse(mp.to);

    const mqttTimes = [...new Set(
      history
        .map(item => Date.parse(item.receivedAt))
        .filter(time =>
          Number.isFinite(time) &&
          time >= mqttFrom &&
          time <= mqttTo
        )
    )].sort((a, b) => a - b);

    const mqttIntervalRows = [];

    for (let i = 1; i < mqttTimes.length; i++) {

      const gapMs = mqttTimes[i] - mqttTimes[i - 1];

      mqttIntervalRows.push({

        previousTime:
          new Date(mqttTimes[i - 1]).toISOString(),

        time:
          new Date(mqttTimes[i]).toISOString(),

        gapSeconds:
          gapMs / 1000,

        estimatedMissingMessages:
          Math.max(
            0,
            Math.round(
              gapMs /
              mqttAnalysis.config.EXPECTED_INTERVAL_MS
            ) - 1
          ),

        status:
          gapMs > mqttAnalysis.config.MAX_GAP_MS
            ? "INTERRUPTED"
            : "CONTINUOUS"

      });

    }

    createSheet(
      workbook,
      "Khoang cach ban tin",
      [
        ["Bản tin trước", "previousTime", 30],
        ["Bản tin hiện tại", "time", 30],
        ["Khoảng cách (s)", "gapSeconds", 22],
        ["Số bản tin thiếu ước tính",
          "estimatedMissingMessages", 30],
        ["Trạng thái", "status", 24]
      ],
      mqttIntervalRows
    );


    // =================================================
    // SHEET 13 - NHAN XET TRUYEN THONG MQTT
    // =================================================

    createSheet(
      workbook,
      "Nhan xet MQTT",
      [
        ["STT", "id", 10],
        ["Nội dung đánh giá", "message", 100]
      ],
      mqttAnalysis.diagnosis.messages.map(
        (message, index) => ({
          id: index + 1,
          message
        })
      )
    );
    // SHEET 14-17: PHAN TICH NGUON DU PHONG
    const bs = ba.statistics;
    const bc = ba.current;
    const backupSummary = [
      ["Bắt đầu kỳ",ba.period.from,""], ["Kết thúc kỳ",ba.period.to,""],
      ["Khoảng phân tích",backupMinutes,"phút"],
      ["Ngưỡng gián đoạn",ba.config.MAX_GAP_MS/1000,"s"],
      ["Số đợt đã kết thúc",bs.completedSessions,"đợt"],
      ["Số đợt liên tục",bs.continuousSessions,"đợt"],
      ["Số đợt có gián đoạn",bs.interruptedSessions,"đợt"],
      ["Mốc bắt đầu chưa rõ",bs.uncertainStartSessions,"đợt"],
      ["Tổng thời gian mất nguồn quan sát",bs.totalSeconds,"s"],
      ["Tổng giám sát hợp lệ",bs.observedSeconds,"s"],
      ["Tổng thời gian chưa xác nhận",bs.interruptedSeconds,"s"],
      ["Giám sát trung bình",bs.averageObservedSeconds,"s"],
      ["Giám sát dài nhất",bs.longestObservedSeconds,"s"],
      ["Tỷ lệ duy trì tổng hợp",bs.monitoringRate,"%"],
      ["Tỷ lệ chưa xác nhận",bs.interruptionRate,"%"],
      ["Trạng thái hiện tại",bc.status,""],
      ["Bản tin cuối",bc.lastMessageAt,""],
      ["Thời gian từ bản tin cuối",bc.secondsSinceLastMessage,"s"],
      ["Khoảng chờ chưa xác nhận ngoài thống kê",bc.pendingUnconfirmedSeconds,"s"],
      ["Đợt chưa phục hồi: thời gian quan sát",bc.session?.totalSeconds ?? null,"s"],
      ["Đợt chưa phục hồi: giám sát hợp lệ",bc.session?.observedSeconds ?? null,"s"],
      ["Đợt chưa phục hồi: chưa xác nhận",bc.session?.interruptedSeconds ?? null,"s"],
      ["Đợt chưa phục hồi: tỷ lệ duy trì",bc.session?.monitoringRate ?? null,"%"],
      ["Mốc sai",ba.dataQuality.invalidTimestamps,"bản ghi"],
      ["Mốc trùng",ba.dataQuality.duplicateTimestamps,"bản ghi"],
      ["Phạm vi","Chỉ tính phần giao với kỳ phân tích; đợt chưa phục hồi tính tới bản tin cuối và không cộng vào tổng hợp.",""],
      ["Giới hạn","Không đo dung lượng pin hoặc xác nhận hoạt động làm lạnh.",""]
    ].map(([metric,value,unit])=>({metric,value,unit}));
    createSheet(workbook,"Phan tich nguon",[["Chỉ số","metric",52],["Kết quả","value",90],["Đơn vị","unit",15]],backupSummary);
    const backupEvents = [...ba.sessions,...(bc.session?[bc.session]:[])];
    createSheet(workbook,"Dot mat nguon",[
      ["Bắt đầu trong kỳ","startTime",30],["Mốc bắt đầu ghi nhận","originalStartTime",30],["Cắt theo đầu kỳ","clippedAtStart",20],["Phục hồi","endTime",30],["Quan sát cuối","lastObservedAt",30],
      ["Mất nguồn quan sát (s)","totalSeconds",28],["Giám sát hợp lệ (s)","observedSeconds",28],
      ["Chưa xác nhận (s)","interruptedSeconds",28],["Duy trì (%)","monitoringRate",22],
      ["Chưa xác nhận (%)","interruptionRate",24],["Số khoảng không hợp lệ","interruptionCount",28],
      ["Mốc đầu chưa rõ","startUncertain",24],["Kết quả","result",36]
    ],backupEvents);
    createSheet(workbook,"Khoang giam sat nguon",[
      ["Đợt bắt đầu","startTime",30],["Từ","from",30],["Đến","to",30],["Khoảng (s)","seconds",20],["Hợp lệ","valid",18]
    ],backupEvents.flatMap(e=>e.intervals.map(i=>({...i,startTime:e.startTime}))));
    createSheet(workbook,"Nhan xet nguon",[["STT","id",10],["Nhận xét","message",110]],
      ba.diagnosis.messages.map((message,i)=>({id:i+1,message})));

    // DINH DANG EXCEL

    workbook.worksheets.forEach(sheet => {

      sheet.views = [

        {

          state: "frozen",

          ySplit: 1

        }

      ];

      sheet.getRow(1).font = {

        bold: true,

        color: {
          argb: "FFFFFFFF"
        }

      };

      sheet.getRow(1).fill = {

        type: "pattern",

        pattern: "solid",

        fgColor: {
          argb: "FFDB5197"
        }

      };

      sheet.getRow(1).height = 25;

      sheet.autoFilter = {

        from: {
          row: 1,
          column: 1
        },

        to: {
          row: 1,
          column: sheet.columnCount
        }

      };

    });

    res.setHeader(

      "Content-Type",

      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

    );

    res.setHeader(

      "Content-Disposition",

      'attachment; filename="vaccine_history.xlsx"'

    );

    await workbook.xlsx.write(res);

    res.end();

    console.log(
      "EXCEL EXPORTED"
    );

  } catch (error) {

    console.error(
      "EXCEL ERROR:",
      error.message
    );

    if (!res.headersSent) {

      res.status(500).json({

        ok: false,

        message:
          "Không xuất được Excel"

      });

    } else {

      res.end();

    }

  }

});


// =====================================================
// BAI TOAN 2 - PHAN TICH VA LICH SU LAM LANH
// =====================================================

function enrichCoolingSession(e) {

  const valid =
    Number.isFinite(e.startTemp) &&
    Number.isFinite(e.currentTemp) &&
    Number.isFinite(e.targetTemp);

  const remaining = valid
    ? Math.max(0, e.currentTemp - e.targetTemp)
    : null;

  let progress = null;

  if (valid) {

    const required = e.startTemp - e.targetTemp;

    if (required > 0) {

      progress = Math.max(
        0,
        Math.min(
          100,
          (e.startTemp - e.currentTemp) /
          required * 100
        )
      );

    } else if (e.currentTemp <= e.targetTemp) {

      progress = 100;

    }

  }

  const result = e.interrupted

    ? "INTERRUPTED"

    : e.active

      ? "ACTIVE"

      : e.reachedTarget

        ? "TARGET_REACHED"

        : "TARGET_NOT_REACHED";

  return {
    ...e,
    remainingTemp: remaining,
    progressRate: progress,
    result
  };

}

function getCoolingSessions() {

  const records = new Map();

  for (const item of history) {

    const e = item.coolingEvaluation;

    if (e?.startTime) {

      records.set(
        e.startTime,
        { ...e }
      );

    }

  }

  if (coolingSession?.startTime) {

    records.set(
      coolingSession.startTime,
      { ...coolingSession }
    );

  }

  return [...records.values()]

    .map(e => {

      // Dot cu con active nhung Server
      // da khoi dong lai: khong coi la dang chay

      const isLiveSession =

        coolingSession?.startTime === e.startTime &&

        online(lastTemperatureAt);

      if (e.active && !isLiveSession) {

        e.active = false;
        e.interrupted = true;

        // Moc ket thuc thuc te chua xac dinh

        e.endTime = null;

      }

      return enrichCoolingSession(e);

    })

    .sort(
      (a, b) =>
        Date.parse(a.startTime) -
        Date.parse(b.startTime)
    );

}

function getCoolingAnalysis() {

  const sessions = getCoolingSessions();

  const current =
    sessions[sessions.length - 1] || null;

  let chartData = [];

  if (current) {

    const start =
      Date.parse(current.startTime);

    const end = current.endTime

      ? Date.parse(current.endTime)

      : start + current.elapsedMinutes * 60000;

    chartData = history

      .filter(item => {

        const time =
          Date.parse(item.receivedAt);

        return (

          item.coolingEvaluation?.startTime ===
            current.startTime &&

          time >= start &&

          time <= end + 1

        );

      })

      .map(item => ({

        time: item.receivedAt,

        tempSht:
          Number.isFinite(item.tempSht)
            ? item.tempSht
            : null,

        target:
          current.targetTemp

      }))

      .slice(-300);

  }

  return {

    ok: true,

    calculatedAt:
      new Date().toISOString(),

    temperatureOnline:
      online(lastTemperatureAt),

    current,

    sessions:
      sessions.slice(-50).reverse(),

    chartData

  };

}

app.get("/api/analytics/cooling", (req, res) => {

  res.set("Cache-Control", "no-store");

  try {

    res.json(getCoolingAnalysis());

  } catch (error) {

    console.error(
      "COOLING ANALYTICS ERROR:",
      error.message
    );

    res.status(500).json({

      ok: false,

      message:
        "Không thể phân tích dữ liệu làm lạnh."

    });

  }

});

// =====================================================
// KET THUC API BAI TOAN 2
// =====================================================

// =====================================================
// 28. WEB DASHBOARD
// =====================================================

app.get("/", (req, res) => {

  res.set("Cache-Control", "no-store");
  res.sendFile(

    path.join(__dirname, "index.html")

  );

});

// =====================================================
// BAI TOAN 8
// CANH BAO TELEGRAM KHI GIAN DOAN
// VA PHUC HOI TRUYEN THONG MQTT
// =====================================================

const MQTT_ALERT_CONFIG = Object.freeze({

  // Nguong phat hien gian doan: 12 giay
  TIMEOUT_MS: DEVICE_TIMEOUT,

  // Kiem tra moi 1 giay
  CHECK_INTERVAL_MS: 1000,

  // Nhac lai sau 3 phut
  REPEAT_MS: ALERT_REPEAT,

  // Thu lai neu gui that bai
  RETRY_MS: TELEGRAM_RETRY,

  // Cho Server khoi dong 30 giay
  STARTUP_GRACE_MS: 30000,

  // Chu ky gui ban tin danh dinh
  EXPECTED_INTERVAL_MS:
    analytics.MQTT_ANALYSIS_CONFIG.EXPECTED_INTERVAL_MS

});


// =====================================================
// 1. TRANG THAI GIAM SAT MQTT
// =====================================================

const mqttMonitorStartedAt = Date.now();

let mqttIncident = null;

let mqttAlertSending = false;

const mqttRecoveryQueue = [];


// =====================================================
// 2. DINH DANG THOI GIAN
// =====================================================

function mqttAlertTime(time) {

  if (!Number.isFinite(time) || time <= 0) {
    return "Chưa có dữ liệu";
  }

  return new Date(time).toLocaleString(
    "vi-VN",
    {
      timeZone: "Asia/Ho_Chi_Minh",
      hour12: false
    }
  );

}


function mqttAlertSeconds(ms) {

  return (
    Math.max(0, ms) / 1000
  ).toFixed(3);

}


// =====================================================
// 3. NOI DUNG CANH BAO GIAN DOAN
// =====================================================

function buildMqttWarningMessage(
  incident,
  now,
  reason
) {

  const title = incident.warningSent

    ? "⚠️ NHẮC LẠI CẢNH BÁO MQTT"

    : "⚠️ CẢNH BÁO GIÁN ĐOẠN MQTT";

  return [

    title,

    "",

    "HỆ THỐNG GIÁM SÁT TỦ BẢO QUẢN VACCINE",

    "",

    "📡 Luồng dữ liệu: Nhiệt độ",

    `❗ Trạng thái: ${reason}`,

    `MQTT Broker: ${
      mqttOnline ? "ONLINE" : "OFFLINE"
    }`,

    `🕒 Bản tin cuối: ${
      mqttAlertTime(incident.lastMessageAt)
    }`,

    `Thời điểm phát hiện: ${
      mqttAlertTime(incident.detectedAt)
    }`,

    `Thời gian từ mốc bắt đầu: ${
      mqttAlertSeconds(now - incident.startAt)
    } giây`,

    `Ngưỡng gián đoạn: ${
      MQTT_ALERT_CONFIG.TIMEOUT_MS / 1000
    } giây`,

    "",

    "Vui lòng kiểm tra ESP32, WiFi và MQTT Broker.",

    "Nhắc lại sau 3 phút nếu vẫn gián đoạn."

  ].join("\n");

}


// =====================================================
// 4. NOI DUNG THONG BAO PHUC HOI
// =====================================================

function buildMqttRecoveryMessage(incident) {

  const durationMs = Math.max(

    0,

    incident.recoveredAt - incident.startAt

  );

  const missing = incident.lastMessageAt > 0

    ? Math.max(

        0,

        Math.round(

          (
            incident.recoveredAt -
            incident.lastMessageAt
          ) /

          MQTT_ALERT_CONFIG.EXPECTED_INTERVAL_MS

        ) - 1

      )

    : null;

  return [

    "✅ PHỤC HỒI TRUYỀN THÔNG MQTT",

    "",

    "HỆ THỐNG GIÁM SÁT TỦ BẢO QUẢN VACCINE",

    "",

    "📡 Luồng dữ liệu: Nhiệt độ",

    "Trạng thái: Đã nhận lại dữ liệu",

    `🕒 Bản tin trước gián đoạn: ${
      mqttAlertTime(incident.lastMessageAt)
    }`,

    `Thời điểm nhận lại dữ liệu: ${
      mqttAlertTime(incident.recoveredAt)
    }`,

    `Thời lượng ghi nhận: ${
      mqttAlertSeconds(durationMs)
    } giây`,

    `Số bản tin thiếu ước tính: ${
      missing === null
        ? "Không xác định"
        : missing
    }`,

    "",

    "Hệ thống đã tiếp tục nhận dữ liệu giám sát.",

    incident.warningSent

      ? "Cảnh báo gián đoạn trước đó đã được gửi."

      : "Cảnh báo gián đoạn trước đó chưa gửi thành công.",

    "",

    "Số bản tin thiếu được ước tính theo chu kỳ gửi danh định."

  ].join("\n");

}


// =====================================================
// 5. KIEM TRA GIAN DOAN VA PHUC HOI
// =====================================================

function checkMqttCommunicationAlert() {

  const now = Date.now();

  const config = MQTT_ALERT_CONFIG;


  // Cho Server khoi dong on dinh

  if (

    now - mqttMonitorStartedAt <
    config.STARTUP_GRACE_MS

  ) {

    return;

  }


  const lastAt = lastTemperatureAt;

  const hasData =

    Number.isFinite(lastAt) &&
    lastAt > 0;


  // Kiem tra thoi gian tu ban tin cuoi

  const elapsedMs = hasData

    ? now - lastAt

    : now - mqttMonitorStartedAt;


  const brokerLost = !mqttOnline;


  const stale =

    hasData &&
    elapsedMs > config.TIMEOUT_MS;


  const noFirstData = !hasData;


  const interrupted =

    brokerLost ||
    stale ||
    noFirstData;


  // ===================================================
  // TRUONG HOP 1: PHAT HIEN GIAN DOAN
  // ===================================================

  if (interrupted) {

    const reason = brokerLost

      ? "Server mất kết nối MQTT Broker"

      : noFirstData

        ? "Chưa nhận được bản tin nhiệt độ đầu tiên"

        : "Không nhận được bản tin nhiệt độ mới";


    // Tao dot gian doan moi

    if (!mqttIncident) {

      mqttIncident = {

        startAt:

          hasData

            ? lastAt

            : mqttMonitorStartedAt,

        lastMessageAt:

          hasData ? lastAt : null,

        detectedAt: now,

        warningSent: false,

        lastSentAt: 0,

        lastAttemptAt: 0

      };


      // Ghi nhat ky canh bao

      recordAlert(

        "Gián đoạn truyền thông MQTT: " +
        reason,

        "system"

      );


      console.log(

        "MQTT ALERT: PHAT HIEN GIAN DOAN",

        reason

      );

    }


    // Gui canh bao va chong gui lap

    const incident = mqttIncident;


    const firstWarning =

      !incident.warningSent;


    const repeatWarning =

      incident.warningSent &&

      now - incident.lastSentAt >=
        config.REPEAT_MS;


    const canRetry =

      now - incident.lastAttemptAt >=
        config.RETRY_MS;


    if (

      !mqttAlertSending &&

      (firstWarning || repeatWarning) &&

      canRetry

    ) {

      mqttAlertSending = true;

      incident.lastAttemptAt = now;


      const message =

        buildMqttWarningMessage(

          incident,

          now,

          reason

        );


      void sendTelegram(message)

        .then(ok => {

          if (ok) {

            incident.warningSent = true;

            incident.lastSentAt = Date.now();


            recordAlert(

              "Telegram: Đã gửi cảnh báo gián đoạn MQTT.",

              "system"

            );


            console.log(

              "MQTT TELEGRAM: DA GUI CANH BAO"

            );

          }

        })

        .catch(error => {

          console.error(

            "MQTT TELEGRAM ERROR:",

            error.message

          );

        })

        .finally(() => {

          mqttAlertSending = false;

        });

    }

  }


  // ===================================================
  // TRUONG HOP 2: PHUC HOI TRUYEN THONG
  // ===================================================

  else if (

    mqttIncident &&

    mqttOnline &&

    hasData &&

    lastAt > mqttIncident.lastMessageAt &&

    elapsedMs <= config.TIMEOUT_MS

  ) {

    const recovered = mqttIncident;

    recovered.recoveredAt = lastAt;

    recovered.recoveryAttemptAt = 0;


    const durationSeconds =

      mqttAlertSeconds(

        recovered.recoveredAt -
        recovered.startAt

      );


    // Dua thong bao phuc hoi vao hang doi

    mqttRecoveryQueue.push(recovered);


    // Ket thuc dot gian doan

    mqttIncident = null;


    // Ghi nhat ky phuc hoi

    recordAlert(

      "Truyền thông MQTT đã phục hồi. " +

      "Thời lượng ghi nhận: " +

      durationSeconds +

      " giây.",

      "system"

    );


    console.log(

      "MQTT ALERT: DA PHUC HOI",

      durationSeconds,

      "giay"

    );

  }


  // ===================================================
  // TRUONG HOP 3: GUI THONG BAO PHUC HOI
  // ===================================================

  if (

    !mqttAlertSending &&

    mqttRecoveryQueue.length > 0

  ) {

    const recovered = mqttRecoveryQueue[0];


    const canRetry =

      now - recovered.recoveryAttemptAt >=
      config.RETRY_MS;


    if (!canRetry) {

      return;

    }


    mqttAlertSending = true;

    recovered.recoveryAttemptAt = now;


    const message =

      buildMqttRecoveryMessage(recovered);


    void sendTelegram(message)

      .then(ok => {

        if (ok) {

          mqttRecoveryQueue.shift();


          recordAlert(

            "Telegram: Đã gửi thông báo phục hồi MQTT.",

            "system"

          );


          console.log(

            "MQTT TELEGRAM: DA GUI PHUC HOI"

          );

        }

      })

      .catch(error => {

        console.error(

          "MQTT RECOVERY TELEGRAM ERROR:",

          error.message

        );

      })

      .finally(() => {

        mqttAlertSending = false;

      });

  }

}


// =====================================================
// 6. KHOI DONG GIAM SAT TRUYEN THONG MQTT
// =====================================================

setInterval(

  checkMqttCommunicationAlert,

  MQTT_ALERT_CONFIG.CHECK_INTERVAL_MS

);


console.log(

  "MQTT TELEGRAM ALERT: ENABLED"

);


console.log(

  "MQTT ALERT TIMEOUT:",

  MQTT_ALERT_CONFIG.TIMEOUT_MS / 1000,

  "GIAY"

);


console.log(

  "MQTT ALERT REPEAT:",

  MQTT_ALERT_CONFIG.REPEAT_MS / 1000,

  "GIAY"

);


// =====================================================
// KET THUC CANH BAO TELEGRAM MQTT
// =====================================================

// =====================================================
// 29. KHOI DONG WEB SERVER
// =====================================================

app.listen(PORT, "0.0.0.0", () => {

  console.log(
    "================================"
  );

  console.log(
    "VACCINECARE WEB SERVER DA CHAY"
  );

  console.log(
    "http://localhost:" + PORT
  );

  console.log(
    "================================"
  );

  console.log(
    "MQTT:",
    MQTT_URL
  );

  console.log(
    "TELEGRAM:",
    TELEGRAM_TOKEN && TELEGRAM_CHAT_ID

      ? "DA CAU HINH"

      : "CHUA CAU HINH"
  );

  console.log(
    "================================"
  );

  console.log(
    "CAU HINH HE THONG"
  );

  console.log(
    "TEMP MIN:",
    TEMP_MIN,
    "do C"
  );

  console.log(
    "TEMP MAX:",
    TEMP_MAX,
    "do C"
  );

  console.log(
    "AUTO ON:",
    AUTO_TEMP_ON,
    "do C"
  );

  console.log(
    "AUTO OFF:",
    AUTO_TEMP_OFF,
    "do C"
  );

  console.log(
    "HYSTERESIS:",
    AUTO_TEMP_ON - AUTO_TEMP_OFF,
    "do C"
  );

  console.log(
    "HUMIDITY MAX:",
    HUMIDITY_MAX,
    "%"
  );

  console.log(
    "SENSOR DIFF LIMIT:",
    SENSOR_DIFF_LIMIT,
    "do C"
  );

  console.log(
    "COOLING TARGET:",
    COOLING_TARGET,
    "do C"
  );

  console.log(
    "================================"
  );

  console.log(
    "BAI TOAN 1: SENSOR ANALYSIS"
  );

  console.log(
    "ANALYTICS MODULE: READY"
  );

  console.log(
    "API: /api/analytics/sensors"
  );

  console.log(
    "BAI TOAN 2: PELTIER COOLING"
  );

  console.log(
    "BAI TOAN 3: BACKUP POWER"
  );
  console.log("API: /api/analytics/backup");
  console.log("BACKUP TELEGRAM ALERT: ENABLED");
  console.log("BACKUP BUILD: FINAL-4 | HTML:", path.join(__dirname,"index.html"));

    console.log(
    "BAI TOAN 8: MQTT RELIABILITY ANALYSIS"
  );

  console.log(
    "API: /api/analytics/mqtt"
  );

  console.log(
    "MQTT EXPECTED INTERVAL:",
    analytics.MQTT_ANALYSIS_CONFIG.EXPECTED_INTERVAL_MS / 1000,
    "giay"
  );

  console.log(
    "MQTT INTERRUPTION LIMIT:",
    analytics.MQTT_ANALYSIS_CONFIG.MAX_GAP_MS / 1000,
    "giay"
  );
  console.log(
    "================================"
  );

});
