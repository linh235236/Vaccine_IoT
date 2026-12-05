
require("dotenv").config();

const express = require("express");
const mqtt = require("mqtt");
const ExcelJS = require("exceljs");
const fs = require("fs");
const path = require("path");

// =============================================
// VACCINE MONITORING DASHBOARD
// NODE 1 + NODE 2
// MQTT + HISTORY + EXCEL + TELEGRAM
// =============================================

const app = express();
app.use(express.json());

const PORT = 3001;
const MQTT_URL = "mqtt://127.0.0.1:1883";
const BASE = "vaccine_system_2026_v2";

const TOPIC_NODE1_DATA = `${BASE}/node1/data`;
const TOPIC_NODE1_CONTROL = `${BASE}/node1/control`;

const TOPIC_NODE2_STATUS = `${BASE}/node2/status`;
const TOPIC_NODE2_EVENT = `${BASE}/node2/event`;
const TOPIC_NODE2_ONLINE = `${BASE}/node2/availability`;

const NODE_TIMEOUT = 12000;
const CONTROL_TIMEOUT = 5000;

// =============================================
// TELEGRAM NODE 1
// =============================================

const TELEGRAM_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;

const TEMP_LOW = 2;
const TEMP_HIGH = 8;

const TELEGRAM_DELAY = 30000;
const TELEGRAM_RETRY = 60000;
// CANH BAO DO AM NODE 1

const HUMIDITY_HIGH = 70;
const HUMIDITY_DELAY = 30000;

let humidityAlarmStart = 0;
let humidityTelegramSent = false;
let humidityTelegramSending = false;
let lastHumidityTelegramTry = 0;

let tempAlarmType = "NORMAL";
let tempAlarmStart = 0;
let lastTempData = 0;
let telegramSent = false;
let telegramSending = false;
let lastTelegramTry = 0;
let telegramGeneration = 0;

async function sendTelegram(message) {
  if (!TELEGRAM_TOKEN || !TELEGRAM_CHAT_ID) {
    console.log("TELEGRAM: CHUA CAU HINH");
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

    console.log("TELEGRAM: DA GUI CANH BAO NODE 1");
    return true;

  } catch (error) {
    console.log("TELEGRAM ERROR:", error.message);
    return false;
  }
}

function checkTelegramTemperature(temp) {
  const now = Date.now();

  let type = "NORMAL";

  if (temp === null || !Number.isFinite(temp)) {
    type = "INVALID";
  } else if (temp > TEMP_HIGH) {
    type = "HIGH";
  } else if (temp < TEMP_LOW) {
    type = "LOW";
  }

  const dataInterrupted =
    lastTempData !== 0 &&
    now - lastTempData > NODE_TIMEOUT;

  lastTempData = now;

  if (type !== tempAlarmType || dataInterrupted) {
    tempAlarmType = type;
    tempAlarmStart = now;
    telegramSent = false;
    lastTelegramTry = 0;
    telegramGeneration++;
  }

  if (type === "NORMAL" || type === "INVALID") {
    return;
  }

  if (now - tempAlarmStart < TELEGRAM_DELAY) {
    return;
  }

  if (telegramSent || telegramSending) {
    return;
  }

  if (
    lastTelegramTry !== 0 &&
    now - lastTelegramTry < TELEGRAM_RETRY
  ) {
    return;
  }

  const message = type === "HIGH"
    ? `⚠️ CANH BAO NODE 1\n🌡️ Nhiet do: ${temp.toFixed(1)}°C\nNhiet do vuot 8°C lien tuc 30 giay!\nVui long kiem tra he thong lam lanh.`
    : `⚠️ CANH BAO NODE 1\n🌡️ Nhiet do: ${temp.toFixed(1)}°C\nNhiet do duoi 2°C lien tuc 30 giay!\nVui long kiem tra he thong lam lanh.`;

  const generation = telegramGeneration;

  telegramSending = true;
  lastTelegramTry = now;

  sendTelegram(message)
    .then(ok => {
      if (ok && generation === telegramGeneration) {
        telegramSent = true;
      }
    })
    .finally(() => {
      telegramSending = false;
    });
}
function checkTelegramHumidity(humidity) {

  const now = Date.now();

  // Du lieu do am khong hop le
  if (
    humidity === null ||
    !Number.isFinite(humidity)
  ) {
    humidityAlarmStart = 0;
    humidityTelegramSent = false;
    return;
  }

  // Do am binh thuong
  if (humidity <= HUMIDITY_HIGH) {
    humidityAlarmStart = 0;
    humidityTelegramSent = false;
    return;
  }

  // Bat dau vuot nguong
  if (humidityAlarmStart === 0) {
    humidityAlarmStart = now;
    return;
  }

  // Chua du 30 giay
  if (now - humidityAlarmStart < HUMIDITY_DELAY) {
    return;
  }

  // Da gui hoac dang gui
  if (humidityTelegramSent || humidityTelegramSending) {
    return;
  }

  // Chong thu lai qua nhanh
  if (
    lastHumidityTelegramTry !== 0 &&
    now - lastHumidityTelegramTry < TELEGRAM_RETRY
  ) {
    return;
  }

  lastHumidityTelegramTry = now;
  humidityTelegramSending = true;

  const message =
    `⚠️ CANH BAO DO AM - NODE 1\n` +
    `💧 Do am: ${humidity.toFixed(1)}%\n` +
    `Do am vuot 70% lien tuc 30 giay!\n` +
    `Vui long kiem tra tu bao quan.`;

  sendTelegram(message)
    .then(ok => {
      if (ok && humidityAlarmStart !== 0) {
        humidityTelegramSent = true;
      }
    })
    .finally(() => {
      humidityTelegramSending = false;
    });
}

// =============================================
// THU MUC LUU LICH SU
// =============================================

const DATA_DIR = path.join(__dirname, "data");

fs.mkdirSync(DATA_DIR, {
  recursive: true
});

const HISTORY_FILE = path.join(DATA_DIR, "history.jsonl");
const NODE2_HISTORY_FILE = path.join(DATA_DIR, "node2_history.jsonl");
const ALERTS_FILE = path.join(DATA_DIR, "alerts.jsonl");

function loadLines(file) {
  if (!fs.existsSync(file)) return [];

  return fs.readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

const history = loadLines(HISTORY_FILE);
const node2History = loadLines(NODE2_HISTORY_FILE);
const alerts = loadLines(ALERTS_FILE);

function saveLine(file, item) {
  try {
    fs.appendFileSync(
      file,
      JSON.stringify(item) + "\n",
      "utf8"
    );
  } catch (error) {
    console.error("SAVE ERROR:", error.message);
  }
}

function recordAlert(message, node) {
  const item = {
    time: new Date().toISOString(),
    node,
    message
  };

  alerts.push(item);
  saveLine(ALERTS_FILE, item);

  console.log("CANH BAO:", node, message);
}

// =============================================
// HAM HO TRO
// =============================================

function numberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : null;
}

function validMode(value) {
  return ["AUTO", "ON", "OFF"].includes(value);
}

function online(lastTime) {
  return mqttOnline &&
    lastTime > 0 &&
    Date.now() - lastTime <= NODE_TIMEOUT;
}

function getHistory(items, queryLimit) {
  const limit = Number(queryLimit ?? 200);

  if (limit === 0) return [...items].reverse();

  const safeLimit = Math.max(
    1,
    Math.min(Number.isFinite(limit) ? limit : 200, 2000)
  );

  return items.slice(-safeLimit).reverse();
}

// =============================================
// TRANG THAI HE THONG
// =============================================

let mqttOnline = false;

let node1 = null;
let node2 = null;

let lastNode1At = 0;
let lastNode2At = 0;

let node2Availability = "UNKNOWN";
let lastNode2Event = null;

let previousNode1Warning = "";
let previousDoors = null;
let previousPowerLost = null;

let pendingControl = null;
let lastControlResult = null;

// =============================================
// KET NOI MQTT
// =============================================

console.log("================================");
console.log("VACCINE WEB - NODE 1 + NODE 2");
console.log("MQTT:", MQTT_URL);
console.log("BASE:", BASE);
console.log("================================");

const client = mqtt.connect(MQTT_URL, {
  clientId: "vaccine_web_full_" + process.pid,
  reconnectPeriod: 3000,
  connectTimeout: 10000,
  clean: true
});

client.on("connect", () => {
  mqttOnline = true;
  console.log("MQTT CONNECTED");

  client.subscribe([
    TOPIC_NODE1_DATA,
    TOPIC_NODE2_STATUS,
    TOPIC_NODE2_EVENT,
    TOPIC_NODE2_ONLINE
  ], { qos: 0 }, error => {
    if (error) {
      console.error("MQTT SUBSCRIBE ERROR:", error.message);
    } else {
      console.log("MQTT SUBSCRIBED NODE 1 + NODE 2");
    }
  });
});

client.on("close", () => {
  mqttOnline = false;
  console.log("MQTT DISCONNECTED");
});

client.on("error", error => {
  console.error("MQTT ERROR:", error.message);
});

// =============================================
// XAC NHAN LENH NODE 1
// =============================================

function confirmControl(mode, receivedAt) {
  if (!pendingControl) return;
  if (receivedAt <= pendingControl.sentAt) return;
  if (mode !== pendingControl.mode) return;

  const control = pendingControl;

  clearTimeout(control.timer);
  pendingControl = null;

  lastControlResult = {
    mode,
    status: "CONFIRMED",
    time: new Date().toISOString()
  };

  console.log("ESP32 CONFIRMED:", mode);

  control.resolve({
    ok: true,
    confirmed: true,
    mode,
    message: "ESP32 da xac nhan che do " + mode
  });
}

// =============================================
// NHAN DU LIEU MQTT
// =============================================

client.on("message", (topic, message) => {
  const body = message.toString();

  // NODE 2 AVAILABILITY

  if (topic === TOPIC_NODE2_ONLINE) {
    node2Availability = body.trim().toUpperCase();

    console.log(
      "NODE 2 AVAILABILITY:",
      node2Availability
    );

    return;
  }

  let raw;

  try {
    raw = JSON.parse(body);
  } catch {
    console.error("MQTT JSON ERROR:", topic);
    return;
  }

  if (!raw || typeof raw !== "object") return;

  // =========================================
  // NODE 1 DATA
  // =========================================

  if (topic === TOPIC_NODE1_DATA) {
    if (String(raw.node).toUpperCase() !== "NODE1") {
      return;
    }

    const receivedMode = validMode(raw.mode)
      ? raw.mode
      : null;

    node1 = {
      node: "NODE1",

      tempSht: numberOrNull(raw.tempSht),
      tempDs: numberOrNull(raw.tempDs),
      humidity: numberOrNull(raw.humidity),
      controlTemp: numberOrNull(raw.controlTemp),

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

      rtcValid: raw.rtcValid === true,

      fan: raw.fan === "ON" ? "ON" : "OFF",
      cooling: raw.cooling === "ON" ? "ON" : "OFF",
      mode: receivedMode
    };

    lastNode1At = Date.now();

    const entry = {
      ...node1,
      receivedAt: new Date(lastNode1At).toISOString()
    };

    history.push(entry);
    saveLine(HISTORY_FILE, entry);

    console.log(
      "NODE 1 |",
      "MODE:", node1.mode,
      "| FAN:", node1.fan,
      "| PELTIER:", node1.cooling,
      "| TEMP:", node1.tempSht
    );

    confirmControl(receivedMode, lastNode1At);

    // CANH BAO WEB - NODE 1

    const warnings = [];

    if (node1.controlTemp === null) {
      warnings.push("Loi du lieu nhiet do");
    } else if (
      node1.controlTemp < 2 ||
      node1.controlTemp > 8
    ) {
      warnings.push("Nhiet do ngoai 2-8 do C");
    }

    if (
      node1.humidity !== null &&
      node1.humidity > 70
    ) {
      warnings.push("Do am vuot 70%");
    }

    const warningKey = warnings.join(" | ");

    if (
      warningKey &&
      warningKey !== previousNode1Warning
    ) {
      recordAlert(warningKey, "NODE1");
    }

    previousNode1Warning = warningKey;

    // CANH BAO TELEGRAM - NODE 1
    checkTelegramTemperature(node1.controlTemp);
    checkTelegramHumidity(node1.humidity);
console.log(
  "TELEGRAM DEBUG:",
  "CONTROL TEMP =", node1.controlTemp,
  "| ALARM =", tempAlarmType,
  "| DA GUI =", telegramSent,
  "| DANG GUI =", telegramSending,
  "| THOI GIAN =", (Date.now() - tempAlarmStart) / 1000
);
    return;
  }

  // =========================================
  // NODE 2 STATUS
  // =========================================

  if (topic === TOPIC_NODE2_STATUS) {
    const nodeName = String(
      raw.node || raw.nodeId
    ).toLowerCase();

    if (nodeName !== "node2") return;

    const door1Open =
      typeof raw.door1Open === "boolean"
        ? raw.door1Open
        : raw.door1 === "OPEN";

    const door2Open =
      typeof raw.door2Open === "boolean"
        ? raw.door2Open
        : raw.door2 === "OPEN";

    node2 = {
      node: "node2",

      door1: door1Open ? "OPEN" : "CLOSED",
      door2: door2Open ? "OPEN" : "CLOSED",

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

      buzzer: raw.buzzer === true,

      powerMonitored: raw.powerMonitored === true,
      powerLost: raw.powerLost === true,

      uptime: numberOrNull(raw.uptime)
    };

    lastNode2At = Date.now();

    const node2Record = {
      ...node2,
      receivedAt: new Date(lastNode2At).toISOString()
    };

    node2History.push(node2Record);
    saveLine(NODE2_HISTORY_FILE, node2Record);

    console.log(
      "NODE 2 |",
      "DOOR1:", node2.door1,
      "| DOOR2:", node2.door2,
      "| BUZZER:", node2.buzzer ? "ON" : "OFF"
    );

    // LICH SU CANH BAO CUA NODE 2
    // Giu nguyen logic web cu

    if (previousDoors) {
      if (!previousDoors.door1Open && door1Open) {
        recordAlert("Cua 1 mo", "NODE2");
      }

      if (!previousDoors.door2Open && door2Open) {
        recordAlert("Cua 2 mo", "NODE2");
      }
    }

    if (
      previousPowerLost === false &&
      node2.powerMonitored &&
      node2.powerLost
    ) {
      recordAlert("Mat nguon 12V", "NODE2");
    }

    previousDoors = {
      door1Open,
      door2Open
    };

    previousPowerLost = node2.powerMonitored
      ? node2.powerLost
      : null;

    return;
  }

  // =========================================
  // NODE 2 EVENT
  // =========================================

  if (topic === TOPIC_NODE2_EVENT) {
    if (typeof raw.event !== "string") return;

    lastNode2Event = {
      event: raw.event,
      time: new Date().toISOString()
    };

    console.log("NODE 2 EVENT:", raw.event);
  }
});

// =============================================
// API STATUS
// =============================================

app.get("/api/status", (req, res) => {
  res.set("Cache-Control", "no-store");

  res.json({
    mqttOnline,

    node1Online: online(lastNode1At),

    node2Online:
      online(lastNode2At) &&
      node2Availability !== "OFFLINE",

    node1,
    node2,
    node2Availability,
    lastNode2Event,
    lastControlResult,

    controlPending: pendingControl
      ? pendingControl.mode
      : null,

    lastNode1At: lastNode1At
      ? new Date(lastNode1At).toISOString()
      : null,

    lastNode2At: lastNode2At
      ? new Date(lastNode2At).toISOString()
      : null,

    receivedAt: lastNode1At
      ? new Date(lastNode1At).toISOString()
      : null,

    node2ReceivedAt: lastNode2At
      ? new Date(lastNode2At).toISOString()
      : null
  });
});

// =============================================
// API HISTORY
// =============================================

app.get("/api/history", (req, res) => {
  res.set("Cache-Control", "no-store");

  res.json(getHistory(history, req.query.limit));
});

app.get("/api/node2/history", (req, res) => {
  res.set("Cache-Control", "no-store");

  res.json(getHistory(node2History, req.query.limit));
});

app.get("/api/alerts", (req, res) => {
  res.set("Cache-Control", "no-store");

  res.json(getHistory(alerts, req.query.limit));
});

// =============================================
// API CONTROL AUTO / ON / OFF
// =============================================

app.post("/api/control", async (req, res) => {
  const mode = req.body?.mode;

  if (!validMode(mode)) {
    return res.status(400).json({
      ok: false,
      message: "Lenh khong hop le"
    });
  }

  if (!online(lastNode1At) || !client.connected) {
    return res.status(503).json({
      ok: false,
      message: "NODE 1 CHUA KET NOI"
    });
  }

  if (pendingControl) {
    return res.status(409).json({
      ok: false,
      message:
        "Dang cho ESP32 phan hoi lenh " +
        pendingControl.mode
    });
  }

  console.log("WEB CONTROL REQUEST:", mode);

  let resolveControl;

  const controlPromise = new Promise(resolve => {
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
    if (pendingControl !== control) return;

    pendingControl = null;

    lastControlResult = {
      mode,
      status: "TIMEOUT",
      time: new Date().toISOString()
    };

    console.log("CONTROL TIMEOUT:", mode);

    resolveControl({
      ok: false,
      confirmed: false,
      mode,
      message:
        "Da gui lenh " + mode +
        " nhung chua thay ESP32 xac nhan"
    });

  }, CONTROL_TIMEOUT);

  try {
    client.publish(
      TOPIC_NODE1_CONTROL,
      mode,
      {
        qos: 1,
        retain: false
      },
      error => {
        if (!error) {
          console.log("MQTT CONTROL PUBLISHED:", mode);
          return;
        }

        if (pendingControl === control) {
          clearTimeout(control.timer);
          pendingControl = null;

          resolveControl({
            ok: false,
            confirmed: false,
            mode,
            message: "MQTT GUI LENH THAT BAI"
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

  res.status(result.ok ? 200 : 504).json(result);
});

// =============================================
// XUAT EXCEL
// =============================================

app.get("/api/export.xlsx", async (req, res) => {
  try {
    const workbook = new ExcelJS.Workbook();

    workbook.creator = "Vaccine Monitoring Dashboard";

    // SHEET 1 - NODE 1

    const sheet1 = workbook.addWorksheet(
      "Lich su Node 1",
      {
        views: [{ state: "frozen", ySplit: 1 }]
      }
    );

    sheet1.columns = [
      { header: "Thoi gian nhan", key: "receivedAt", width: 25 },
      { header: "RTC", key: "rtcTime", width: 25 },
      { header: "SHT31 (C)", key: "tempSht", width: 17 },
      { header: "DS18B20 (C)", key: "tempDs", width: 18 },
      { header: "Do am (%)", key: "humidity", width: 17 },
      { header: "Nhiet do dieu khien", key: "controlTemp", width: 24 },
      { header: "Quat", key: "fan", width: 15 },
      { header: "Peltier", key: "cooling", width: 15 },
      { header: "Che do", key: "mode", width: 15 }
    ];

    history.forEach(item => sheet1.addRow(item));

    // SHEET 2 - NODE 2

    const sheet2 = workbook.addWorksheet(
      "Lich su Node 2",
      {
        views: [{ state: "frozen", ySplit: 1 }]
      }
    );

    sheet2.columns = [
      { header: "Thoi gian nhan", key: "receivedAt", width: 25 },
      { header: "Cua 1", key: "door1", width: 17 },
      { header: "Cua 2", key: "door2", width: 17 },
      { header: "LED xanh 1", key: "ledGreen1", width: 17 },
      { header: "LED do 1", key: "ledRed1", width: 17 },
      { header: "LED xanh 2", key: "ledGreen2", width: 17 },
      { header: "LED do 2", key: "ledRed2", width: 17 },
      { header: "Buzzer", key: "buzzer", width: 17 },
      { header: "Giam sat nguon", key: "powerMonitored", width: 21 },
      { header: "Mat nguon", key: "powerLost", width: 17 }
    ];

    node2History.forEach(item => sheet2.addRow(item));

    // SHEET 3 - CANH BAO

    const sheet3 = workbook.addWorksheet(
      "Lich su canh bao",
      {
        views: [{ state: "frozen", ySplit: 1 }]
      }
    );

    sheet3.columns = [
      { header: "Thoi gian", key: "time", width: 27 },
      { header: "Node", key: "node", width: 17 },
      { header: "Noi dung canh bao", key: "message", width: 65 }
    ];

    alerts.forEach(item => sheet3.addRow(item));

    // DINH DANG EXCEL

    [sheet1, sheet2, sheet3].forEach(sheet => {
      sheet.getRow(1).font = {
        bold: true,
        color: { argb: "FFFFFFFF" }
      };

      sheet.getRow(1).fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF17365D" }
      };

      sheet.getRow(1).alignment = {
        vertical: "middle"
      };

      sheet.getRow(1).height = 25;

      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: 1, column: sheet.columnCount }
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

    console.log("EXCEL EXPORTED");

  } catch (error) {
    console.error("EXCEL ERROR:", error.message);

    if (!res.headersSent) {
      res.status(500).json({
        ok: false,
        message: "Khong xuat duoc Excel"
      });
    }
  }
});

// =============================================
// GIAO DIEN WEB
// =============================================

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

// =============================================
// CHAY SERVER
// =============================================

app.listen(PORT, "0.0.0.0", () => {
  console.log("================================");
  console.log("VACCINE WEB - NODE 1 + NODE 2");
  console.log("WEB SERVER DA CHAY");
  console.log("http://localhost:" + PORT);
  console.log("TELEGRAM NODE 1:", 
    TELEGRAM_TOKEN && TELEGRAM_CHAT_ID
      ? "DA CAU HINH"
      : "CHUA CAU HINH"
  );
  console.log("================================");
});
