"use strict";
// Luu MySQL bo sung, khong thay the file JSONL / MQTT / Telegram / SIM.
const mysql = require("mysql2/promise");
const crypto = require("crypto");
const path = require("path");

const config = {
  host: process.env.MYSQL_HOST || "127.0.0.1",
  port: Number(process.env.MYSQL_PORT || 3306),
  user: process.env.MYSQL_USER || "root",
  password: process.env.MYSQL_PASSWORD || "",
  database: process.env.MYSQL_DATABASE || "vaccine_iot",
  timezone: "Z", // ghi DATETIME theo UTC
  waitForConnections: true,
  connectionLimit: 5,
  queueLimit: 0,
  connectTimeout: 4000,
};
let pool;
let nextWarningAt = 0;
const epoch = 60_000;
function warn(error) {
  if (Date.now() >= nextWarningAt) {
    console.error("MYSQL CHUA SAN SANG (JSONL VAN DUOC LUU):", error.message);
    nextWarningAt = Date.now() + epoch;
  }
}
function getPool() {
  if (!pool) pool = mysql.createPool(config);
  return pool;
}
function getTime(value) {
  const date = new Date(value || Date.now());
  return Number.isNaN(date.getTime()) ? new Date() : date;
}
function nullableNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function onOff(value) {
  if (value === "ON" || value === true) return 1;
  if (value === "OFF" || value === false) return 0;
  return null;
}
function bit(value) { return value === true ? 1 : value === false ? 0 : null; }
function hashFor(file, item) {
  return crypto.createHash("sha256").update(path.basename(file) + "\n" + JSON.stringify(item)).digest("hex");
}
async function init() {
  try {
    const [rows] = await getPool().query("SELECT 1 AS ok");
    if (rows?.[0]?.ok === 1) console.log("MYSQL CONNECTED:", config.database);
    return true;
  } catch (e) { warn(e); return false; }
}
async function saveRecord(file, item) {
  const name = path.basename(file).toLowerCase();
  const h = hashFor(file, item);
  try {
    const db = getPool();
    if (name === "history.jsonl") {
      await db.execute(
        `INSERT IGNORE INTO temperature_history
        (source_hash, received_at, rtc_time, temp_sht, temp_ds, humidity, control_temp, fan, peltier, mode, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [h, getTime(item.receivedAt), String(item.rtcTime ?? "--").slice(0, 80),
          nullableNumber(item.tempSht), nullableNumber(item.tempDs), nullableNumber(item.humidity),
          nullableNumber(item.controlTemp), onOff(item.fan), onOff(item.cooling),
          item.mode || null, JSON.stringify(item)]
      );
    } else if (name === "door_power_history.jsonl") {
      await db.execute(
        `INSERT IGNORE INTO door_power_history
        (source_hash, received_at, door1_open, door2_open, buzzer, power_monitored, power_lost,
         led_green1, led_red1, led_green2, led_red2, uptime, payload)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [h, getTime(item.receivedAt), bit(item.door1Open), bit(item.door2Open),
          bit(item.buzzer), bit(item.powerMonitored), bit(item.powerLost),
          bit(item.ledGreen1), bit(item.ledRed1), bit(item.ledGreen2), bit(item.ledRed2),
          nullableNumber(item.uptime), JSON.stringify(item)]
      );
    } else if (name === "alerts.jsonl") {
      await db.execute(
        `INSERT IGNORE INTO alerts (source_hash, occurred_at, category, message)
         VALUES (?, ?, ?, ?)`,
        [h, getTime(item.time), String(item.category || "system").toLowerCase().slice(0, 20), String(item.message || "")]
      );
    }
    return true;
  } catch (e) { warn(e); return false; }
}
async function saveEvent(event, at = new Date()) {
  try {
    await getPool().execute("INSERT INTO door_power_events (occurred_at, event_name) VALUES (?, ?)", [getTime(at), String(event).slice(0, 255)]);
    return true;
  } catch (e) { warn(e); return false; }
}
async function saveControl(mode, outcome, at = new Date()) {
  try {
    await getPool().execute("INSERT INTO control_logs (occurred_at, mode, outcome) VALUES (?, ?, ?)",
      [getTime(at), String(mode).slice(0, 16), String(outcome).slice(0, 32)]);
    return true;
  } catch (e) { warn(e); return false; }
}
module.exports = {init, saveRecord, saveEvent, saveControl};
