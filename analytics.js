
"use strict";

// =====================================================
// ANALYTICS.JS
// CAC THUAT TOAN PHAN TICH DU LIEU VACCINECARE
//
// BAI TOAN 1:
// DANH GIA MUC DO NHAT QUAN VA PHAT HIEN
// BAT THUONG CUA HAI CAM BIEN NHIET DO
//
// BAI TOAN 8:
// DANH GIA DO TIN CAY VA TINH LIEN TUC
// CUA TRUYEN THONG MQTT
// =====================================================


// =====================================================
// PHAN I. CAU HINH THAM SO
// =====================================================

const SENSOR_CONFIG = Object.freeze({

  // Nguong chenh lech hai cam bien
  DIFF_LIMIT: 1.0,

  // Khoang cach ban tin hop le toi da
  MAX_GAP_MS: 12000,

  // Thoi gian phan tich mac dinh: 60 phut
  DEFAULT_WINDOW_MS: 60 * 60 * 1000,

  // Nguong bien dong dot ngot: do C / giay
  SPIKE_RATE: 0.5,

  // Thoi gian quan sat dung gia tri
  STUCK_WINDOW_MS: 120000,

  // Bien do toi da cua cam bien nghi ngo
  STUCK_RANGE: 0.05,

  // Bien do toi thieu cua cam bien con lai
  OTHER_SENSOR_RANGE: 0.5,

  // Thoi gian bat thuong keo dai
  ABNORMAL_DURATION_MS: 30000

});


const MQTT_ANALYSIS_CONFIG = Object.freeze({

  // Chu ky gui ban tin danh dinh: 2 giay
  EXPECTED_INTERVAL_MS: 2000,

  // Nguong phat hien gian doan: 12 giay
  MAX_GAP_MS: SENSOR_CONFIG.MAX_GAP_MS,

  // Khoang thoi gian phan tich mac dinh
  DEFAULT_WINDOW_MS: SENSOR_CONFIG.DEFAULT_WINDOW_MS

});


// =====================================================
// PHAN II. CAC HAM TOAN HOC DUNG CHUNG
// =====================================================

// Kiem tra gia tri so hop le

function isValidNumber(value) {

  return (
    typeof value === "number" &&
    Number.isFinite(value)
  );

}


// Lam tron so khi tra ket qua

function round(value, digits = 3) {

  if (!isValidNumber(value)) {
    return null;
  }

  return Number(value.toFixed(digits));

}


// Tinh tong

function sum(values) {

  return values.reduce(
    (total, value) => total + value,
    0
  );

}


// Tinh trung binh cong

function mean(values) {

  if (!values.length) {
    return null;
  }

  return sum(values) / values.length;

}


// Tinh phuong sai

function variance(values) {

  if (!values.length) {
    return null;
  }

  const average = mean(values);

  return mean(
    values.map(value =>
      Math.pow(value - average, 2)
    )
  );

}


// Tinh do lech chuan

function standardDeviation(values) {

  const result = variance(values);

  return result === null
    ? null
    : Math.sqrt(result);

}


// Tinh RMSE giua hai cam bien

function calculateRMSE(differences) {

  if (!differences.length) {
    return null;
  }

  return Math.sqrt(
    mean(
      differences.map(value => value * value)
    )
  );

}


// Tinh ty le phan tram

function percentage(part, total) {

  if (
    !isValidNumber(part) ||
    !isValidNumber(total) ||
    total <= 0
  ) {
    return null;
  }

  return part / total * 100;

}


// Tim gia tri nho nhat

function minimum(values) {

  if (!values.length) {
    return null;
  }

  return values.reduce(
    (result, value) =>
      Math.min(result, value),
    Infinity
  );

}


// Tim gia tri lon nhat

function maximum(values) {

  if (!values.length) {
    return null;
  }

  return values.reduce(
    (result, value) =>
      Math.max(result, value),
    -Infinity
  );

}


// Tinh bien do dao dong

function calculateRange(values) {

  if (!values.length) {
    return null;
  }

  return maximum(values) - minimum(values);

}


// Chuyen thoi gian ve milliseconds

function parseTimestamp(value) {

  if (
    typeof value === "number" &&
    Number.isFinite(value)
  ) {
    return value;
  }

  if (typeof value !== "string") {
    return null;
  }

  const time = Date.parse(value);

  return Number.isFinite(time)
    ? time
    : null;

}


// =====================================================
// PHAN III. BAI TOAN 1
// DANH GIA MUC DO NHAT QUAN VA PHAT HIEN
// BAT THUONG CUA HAI CAM BIEN NHIET DO
// =====================================================


// =====================================================
// 1. KIEM TRA VA CHUAN HOA DU LIEU
// =====================================================

function normalizeSensorHistory(
  history,
  from,
  to
) {

  if (!Array.isArray(history)) {
    return [];
  }

  const records = new Map();

  history.forEach(item => {

    if (
      !item ||
      typeof item !== "object"
    ) {
      return;
    }

    // Su dung thoi diem Server nhan MQTT
    // Khong su dung RTC de tinh khoang cach

    const time = parseTimestamp(
      item.receivedAt
    );

    if (
      time === null ||
      time < from ||
      time > to
    ) {
      return;
    }

    const tempSht =
      isValidNumber(item.tempSht)
        ? item.tempSht
        : null;

    const tempDs =
      isValidNumber(item.tempDs)
        ? item.tempDs
        : null;

    const pairValid =
      tempSht !== null &&
      tempDs !== null;

    const difference =
      pairValid
        ? Math.abs(tempSht - tempDs)
        : null;

    // Chi giu ban ghi cuoi neu trung
    // thoi diem nhan du lieu

    records.set(time, {

      time,

      receivedAt:
        new Date(time).toISOString(),

      tempSht,

      tempDs,

      pairValid,

      difference,

      cooling:
        item.cooling === "ON"
          ? "ON"
          : item.cooling === "OFF"
            ? "OFF"
            : "UNKNOWN"

    });

  });

  // Sap xep theo thu tu thoi gian

  return Array.from(records.values())
    .sort((a, b) => a.time - b.time);

}


// =====================================================
// 2. KIEM TRA KHOANG THOI GIAN HOP LE
// =====================================================

function validInterval(previous, current) {

  if (!previous || !current) {
    return false;
  }

  const gap =
    current.time - previous.time;

  return (
    gap > 0 &&
    gap <= SENSOR_CONFIG.MAX_GAP_MS
  );

}


// =====================================================
// 3. THONG KE CHAT LUONG DU LIEU TUNG CAM BIEN
// =====================================================

function evaluateSensorQuality(records, key) {

  const totalSamples = records.length;

  const values = records
    .map(item => item[key])
    .filter(isValidNumber);

  const validSamples = values.length;

  const invalidSamples =
    totalSamples - validSamples;

  return {

    totalSamples,

    validSamples,

    invalidSamples,

    validRate: round(
      percentage(validSamples, totalSamples),
      2
    ),

    averageTemperature: round(
      mean(values)
    ),

    minTemperature: round(
      minimum(values)
    ),

    maxTemperature: round(
      maximum(values)
    ),

    standardDeviation: round(
      standardDeviation(values)
    )

  };

}


// =====================================================
// 4. DANH GIA DO CHENH LECH HAI CAM BIEN
// =====================================================

function evaluateDifference(records) {

  const validPairs = records.filter(
    item => item.pairValid
  );

  const differences = validPairs.map(
    item => item.difference
  );

  const abnormalPairs = validPairs.filter(
    item =>
      item.difference >
      SENSOR_CONFIG.DIFF_LIMIT
  );

  const totalPairs = validPairs.length;

  const abnormalSamples = abnormalPairs.length;

  const normalSamples =
    totalPairs - abnormalSamples;

  return {

    totalRecords: records.length,

    totalPairs,

    invalidPairs:
      records.length - totalPairs,

    normalSamples,

    abnormalSamples,

    averageDifference: round(
      mean(differences)
    ),

    minDifference: round(
      minimum(differences)
    ),

    maxDifference: round(
      maximum(differences)
    ),

    variance: round(
      variance(differences)
    ),

    standardDeviation: round(
      standardDeviation(differences)
    ),

    rmse: round(
      calculateRMSE(differences)
    ),

    abnormalRate: round(
      percentage(abnormalSamples, totalPairs),
      2
    ),

    normalRate: round(
      percentage(normalSamples, totalPairs),
      2
    )

  };

}


// =====================================================
// 5. DANH GIA THOI GIAN BAT THUONG
// =====================================================

function evaluateAbnormalDuration(records) {

  let observedMs = 0;

  let abnormalMs = 0;

  let normalMs = 0;

  let currentEvent = null;

  let interruptedIntervals = 0;

  const events = [];


  // Ket thuc mot dot bat thuong

  function finishEvent(reason, endAt) {

    if (!currentEvent) {
      return;
    }

    currentEvent.endAt =
      new Date(endAt).toISOString();

    currentEvent.endReason = reason;

    events.push(currentEvent);

    currentEvent = null;

  }


  records.forEach((current, index) => {

    const previous =
      index > 0
        ? records[index - 1]
        : null;


    // Kiem tra khoang thoi gian
    // giua hai mau lien tiep

    const continuous =
      previous !== null &&
      validInterval(previous, current) &&
      previous.pairValid &&
      current.pairValid;


    if (continuous) {

      const gap =
        current.time - previous.time;

      observedMs += gap;


      // Gia thiet mau truoc dai dien
      // cho khoang den mau ke tiep

      if (
        previous.difference >
        SENSOR_CONFIG.DIFF_LIMIT
      ) {

        abnormalMs += gap;

        if (currentEvent) {

          currentEvent.durationMs += gap;

        }

      } else {

        normalMs += gap;

      }

    } else if (previous) {

      interruptedIntervals++;

      // Khong cong thoi gian mat du lieu

      finishEvent(
        "DATA_INTERRUPTED",
        previous.time
      );

    }


    if (!current.pairValid) {
      return;
    }


    const abnormal =
      current.difference >
      SENSOR_CONFIG.DIFF_LIMIT;


    if (abnormal) {

      if (!currentEvent) {

        currentEvent = {

          startAt: current.receivedAt,

          endAt: null,

          durationMs: 0,

          maxDifference:
            current.difference,

          samples: 1,

          endReason: null

        };

      } else {

        currentEvent.samples++;

        currentEvent.maxDifference =
          Math.max(
            currentEvent.maxDifference,
            current.difference
          );

      }

    } else {

      finishEvent(
        "RECOVERED",
        current.time
      );

    }

  });


  // Neu dot bat thuong van dang dien ra
  // thi giu ket qua den mau hop le cuoi

  const activeEvent = currentEvent
    ? { ...currentEvent }
    : null;


  const allEvents = activeEvent
    ? [...events, activeEvent]
    : [...events];


  const longestEventMs =
    allEvents.length
      ? maximum(
          allEvents.map(
            event => event.durationMs
          )
        )
      : records.some(item => item.pairValid)
        ? 0
        : null;


  const longEvents = allEvents.filter(
    event =>
      event.durationMs >=
      SENSOR_CONFIG.ABNORMAL_DURATION_MS
  ).length;


  return {

    observedSeconds: round(
      observedMs / 1000
    ),

    abnormalSeconds: round(
      abnormalMs / 1000
    ),

    normalSeconds: round(
      normalMs / 1000
    ),

    abnormalTimeRate: round(
      percentage(abnormalMs, observedMs),
      2
    ),

    abnormalEvents: allEvents.length,

    completedEvents: events.length,

    recoveredEvents: events.filter(
      event =>
        event.endReason === "RECOVERED"
    ).length,

    interruptedEvents: events.filter(
      event =>
        event.endReason === "DATA_INTERRUPTED"
    ).length,

    longEvents,

    longestEventSeconds:
      longestEventMs === null
        ? null
        : round(longestEventMs / 1000),

    interruptedIntervals,

    lastObservedAbnormal:
      activeEvent !== null,

    currentEventSeconds:
      activeEvent
        ? round(activeEvent.durationMs / 1000)
        : null,

    events: allEvents.map(event => ({

      startAt: event.startAt,

      endAt: event.endAt,

      durationSeconds: round(
        event.durationMs / 1000
      ),

      maxDifference: round(
        event.maxDifference
      ),

      samples: event.samples,

      status:
        event.endReason ||
        "OPEN_AT_LAST_SAMPLE"

    }))

  };

}


// =====================================================
// 6. PHAT HIEN BIEN DONG NHIET DO DOT NGOT
// =====================================================

function detectTemperatureSpikes(records) {

  const result = {

    sht31Count: 0,

    ds18b20Count: 0,

    simultaneousCount: 0,

    events: []

  };


  for (let i = 1; i < records.length; i++) {

    const previous = records[i - 1];

    const current = records[i];


    if (!validInterval(previous, current)) {
      continue;
    }


    const seconds =
      (current.time - previous.time) / 1000;


    let rateSht = null;

    let rateDs = null;


    // Toc do bien thien SHT31

    if (
      previous.tempSht !== null &&
      current.tempSht !== null
    ) {

      rateSht =
        (
          current.tempSht -
          previous.tempSht
        ) / seconds;

    }


    // Toc do bien thien DS18B20

    if (
      previous.tempDs !== null &&
      current.tempDs !== null
    ) {

      rateDs =
        (
          current.tempDs -
          previous.tempDs
        ) / seconds;

    }


    const shtSpike =
      rateSht !== null &&
      Math.abs(rateSht) >
      SENSOR_CONFIG.SPIKE_RATE;


    const dsSpike =
      rateDs !== null &&
      Math.abs(rateDs) >
      SENSOR_CONFIG.SPIKE_RATE;


    if (shtSpike) {
      result.sht31Count++;
    }

    if (dsSpike) {
      result.ds18b20Count++;
    }


    let sensor = null;

    let message = null;


    if (shtSpike && dsSpike) {

      result.simultaneousCount++;

      sensor = "BOTH";

      message =
        "Cả hai cảm biến ghi nhận biến động nhanh.";

    } else if (shtSpike) {

      sensor = "SHT31";

      message =
        rateDs === null

          ? "SHT31 biến động nhanh, thiếu dữ liệu đối chiếu."

          : "SHT31 có dấu hiệu biến động đột ngột.";

    } else if (dsSpike) {

      sensor = "DS18B20";

      message =
        rateSht === null

          ? "DS18B20 biến động nhanh, thiếu dữ liệu đối chiếu."

          : "DS18B20 có dấu hiệu biến động đột ngột.";

    }


    if (sensor) {

      result.events.push({

        time: current.receivedAt,

        sensor,

        tempSht: current.tempSht,

        tempDs: current.tempDs,

        rateSht: round(rateSht),

        rateDs: round(rateDs),

        cooling: current.cooling,

        message

      });

    }

  }


  return result;

}


// =====================================================
// 7. PHAT HIEN DAU HIEU DUNG GIA TRI
// =====================================================

function detectStuckSensors(records) {

  let sht31Count = 0;

  let ds18b20Count = 0;

  let previousShtStuck = false;

  let previousDsStuck = false;

  let windowStart = 0;

  let latestShtStuck = false;

  let latestDsStuck = false;

  let evaluated = false;

  const events = [];


  for (let i = 0; i < records.length; i++) {

    const current = records[i];

    const previous =
      i > 0
        ? records[i - 1]
        : null;


    // Khong phan tich qua khoang mat du lieu

    if (

      !current.pairValid ||

      (
        previous &&
        (
          !previous.pairValid ||
          !validInterval(previous, current)
        )
      )

    ) {

      windowStart = i;

      previousShtStuck = false;

      previousDsStuck = false;

      latestShtStuck = false;

      latestDsStuck = false;

      evaluated = false;

    }


    if (!current.pairValid) {
      continue;
    }


    const cutoff =
      current.time -
      SENSOR_CONFIG.STUCK_WINDOW_MS;


    // Dich cua so quan sat theo thoi gian

    while (

      windowStart + 1 < i &&

      records[windowStart + 1].time <= cutoff

    ) {

      windowStart++;

    }


    const first = records[windowStart];


    if (

      current.time - first.time <
      SENSOR_CONFIG.STUCK_WINDOW_MS

    ) {

      latestShtStuck = false;

      latestDsStuck = false;

      evaluated = false;

      continue;

    }


    const window = records.slice(
      windowStart,
      i + 1
    );


    if (
      !window.every(item => item.pairValid)
    ) {

      evaluated = false;

      continue;

    }


    const shtValues = window.map(
      item => item.tempSht
    );

    const dsValues = window.map(
      item => item.tempDs
    );


    const shtRange =
      calculateRange(shtValues);

    const dsRange =
      calculateRange(dsValues);


    // Chi nghi ngo dung gia tri neu
    // cam bien con lai bien thien ro ret

    const shtStuck =

      shtRange <=
        SENSOR_CONFIG.STUCK_RANGE &&

      dsRange >=
        SENSOR_CONFIG.OTHER_SENSOR_RANGE;


    const dsStuck =

      dsRange <=
        SENSOR_CONFIG.STUCK_RANGE &&

      shtRange >=
        SENSOR_CONFIG.OTHER_SENSOR_RANGE;


    evaluated = true;


    if (shtStuck && !previousShtStuck) {

      sht31Count++;

      events.push({

        time: current.receivedAt,

        sensor: "SHT31",

        shtRange: round(shtRange),

        dsRange: round(dsRange),

        message:
          "SHT31 có dấu hiệu đứng giá trị."

      });

    }


    if (dsStuck && !previousDsStuck) {

      ds18b20Count++;

      events.push({

        time: current.receivedAt,

        sensor: "DS18B20",

        shtRange: round(shtRange),

        dsRange: round(dsRange),

        message:
          "DS18B20 có dấu hiệu đứng giá trị."

      });

    }


    previousShtStuck = shtStuck;

    previousDsStuck = dsStuck;

    latestShtStuck = shtStuck;

    latestDsStuck = dsStuck;

  }


  return {

    evaluated,

    sht31Count,

    ds18b20Count,

    latestShtStuck,

    latestDsStuck,

    events

  };

}


// =====================================================
// 8. NHAN XET TU DONG VE CAM BIEN
// =====================================================

function buildSensorDiagnosis(

  records,

  statistics,

  duration,

  spikes,

  stuck,

  sht31,

  ds18b20,

  now

) {

  const latest =
    records.length
      ? records[records.length - 1]
      : null;


  if (!latest) {

    return {

      status: "NO_DATA",

      sht31Status: "NO_DATA",

      ds18b20Status: "NO_DATA",

      messages: [

        "Chưa có dữ liệu để đánh giá cảm biến."

      ]

    };

  }


  // Kiem tra tuoi du lieu gan nhat

  const fresh =

    now - latest.time >= 0 &&

    now - latest.time <=
      SENSOR_CONFIG.MAX_GAP_MS;


  if (!fresh) {

    return {

      status: "STALE_DATA",

      sht31Status: "STALE_DATA",

      ds18b20Status: "STALE_DATA",

      messages: [

        "Dữ liệu gần nhất đã quá thời gian hợp lệ.",

        "Chỉ sử dụng kết quả để xem lại lịch sử."

      ]

    };

  }


  const messages = [];

  let status = "NORMAL";

  let sht31Status = "VALID";

  let ds18b20Status = "VALID";


  if (latest.tempSht === null) {

    sht31Status = "INVALID";

    messages.push(

      "SHT31 không cung cấp dữ liệu nhiệt độ hợp lệ."

    );

  }


  if (latest.tempDs === null) {

    ds18b20Status = "INVALID";

    messages.push(

      "DS18B20 không cung cấp dữ liệu nhiệt độ hợp lệ."

    );

  }


  // Phan tich dau hieu dung gia tri

  if (

    latest.tempSht !== null &&

    stuck.latestShtStuck

  ) {

    sht31Status = "SUSPECT";

    messages.push(

      "SHT31 có dấu hiệu đứng giá trị, cần kiểm tra."

    );

  }


  if (

    latest.tempDs !== null &&

    stuck.latestDsStuck

  ) {

    ds18b20Status = "SUSPECT";

    messages.push(

      "DS18B20 có dấu hiệu đứng giá trị, cần kiểm tra."

    );

  }


  // Phan tich bien dong cua mau gan nhat

  const lastSpike =

    spikes.events.length

      ? spikes.events[spikes.events.length - 1]

      : null;


  if (

    lastSpike &&

    lastSpike.time === latest.receivedAt

  ) {

    messages.push(lastSpike.message);


    if (

      lastSpike.sensor === "SHT31" &&

      sht31Status === "VALID"

    ) {

      sht31Status = "SUSPECT";

    }


    if (

      lastSpike.sensor === "DS18B20" &&

      ds18b20Status === "VALID"

    ) {

      ds18b20Status = "SUSPECT";

    }


    if (lastSpike.sensor === "BOTH") {

      status = "SUSPECT";

    }

  }


  // Danh gia chenh lech hien tai

  if (!latest.pairValid) {

    status = "NO_DATA";

    messages.push(

      "Không đủ dữ liệu để đối chiếu hai cảm biến."

    );

  } else if (

    latest.difference >
    SENSOR_CONFIG.DIFF_LIMIT

  ) {

    status = "ABNORMAL";

    messages.push(

      "Chênh lệch giữa hai cảm biến vượt ngưỡng 1°C."

    );


    if (

      duration.currentEventSeconds !== null &&

      duration.currentEventSeconds * 1000 >=
        SENSOR_CONFIG.ABNORMAL_DURATION_MS

    ) {

      messages.push(

        "Chênh lệch bất thường kéo dài, cần ưu tiên kiểm tra."

      );

    }

  } else if (

    sht31Status === "SUSPECT" ||

    ds18b20Status === "SUSPECT" ||

    status === "SUSPECT"

  ) {

    status = "SUSPECT";

  }


  // Thong ke lich su

  if (statistics.abnormalRate !== null) {

    messages.push(

      `Tỷ lệ cặp mẫu có chênh lệch bất thường: ` +

      `${statistics.abnormalRate}%.`

    );

  }


  if (

    sht31.invalidSamples >
    ds18b20.invalidSamples

  ) {

    messages.push(

      "SHT31 có nhiều mẫu không hợp lệ hơn DS18B20."

    );

  } else if (

    ds18b20.invalidSamples >
    sht31.invalidSamples

  ) {

    messages.push(

      "DS18B20 có nhiều mẫu không hợp lệ hơn SHT31."

    );

  }


  if (status === "NORMAL") {

    messages.unshift(

      "Chênh lệch hiện tại nằm trong giới hạn thiết lập."

    );

  }


  if (!stuck.evaluated) {

    messages.push(

      "Chưa đủ dữ liệu liên tục để đánh giá dấu hiệu đứng giá trị."

    );

  }


  messages.push(

    "Kết quả chỉ hỗ trợ phát hiện dấu hiệu bất thường, " +

    "không xác định độ chính xác tuyệt đối của cảm biến."

  );


  return {

    status,

    sht31Status,

    ds18b20Status,

    messages

  };

}


// =====================================================
// 9. HAM TONG HOP BAI TOAN 1
// =====================================================

function analyzeSensors(history, options = {}) {

  const now =

    parseTimestamp(options.now) ??

    Date.now();


  const to =

    parseTimestamp(options.to) ??

    now;


  const from =

    parseTimestamp(options.from) ??

    (
      to -
      SENSOR_CONFIG.DEFAULT_WINDOW_MS
    );


  if (from >= to) {

    throw new RangeError(

      "Khoảng thời gian phân tích không hợp lệ."

    );

  }


  // BUOC 1: CHUAN HOA DU LIEU

  const records = normalizeSensorHistory(

    history,

    from,

    to

  );


  // BUOC 2: THONG KE DO CHENH LECH

  const statistics =
    evaluateDifference(records);


  // BUOC 3: THONG KE THOI GIAN BAT THUONG

  const duration =
    evaluateAbnormalDuration(records);


  // BUOC 4: DANH GIA TUNG CAM BIEN

  const sht31 =
    evaluateSensorQuality(records, "tempSht");

  const ds18b20 =
    evaluateSensorQuality(records, "tempDs");


  // BUOC 5: PHAT HIEN BIEN DONG DOT NGOT

  const spikes =
    detectTemperatureSpikes(records);


  // BUOC 6: PHAT HIEN DUNG GIA TRI

  const stuck =
    detectStuckSensors(records);


  // BUOC 7: NHAN XET TU DONG

  const diagnosis = buildSensorDiagnosis(

    records,

    statistics,

    duration,

    spikes,

    stuck,

    sht31,

    ds18b20,

    now

  );


  const latest =

    records.length

      ? records[records.length - 1]

      : null;


  // BUOC 8: TAO DU LIEU BIEU DO

  const chartData = records

    .slice(-300)

    .map(item => ({

      time: item.receivedAt,

      tempSht: item.tempSht,

      tempDs: item.tempDs,

      difference: round(item.difference),

      threshold: SENSOR_CONFIG.DIFF_LIMIT

    }));


  // BUOC 9: TRA KET QUA VE SERVER

  return {

    problem: "SENSOR_ANALYSIS",

    calculatedAt:
      new Date(now).toISOString(),

    period: {

      from:
        new Date(from).toISOString(),

      to:
        new Date(to).toISOString(),

      durationSeconds:
        (to - from) / 1000

    },

    config: {
      ...SENSOR_CONFIG
    },

    current: latest

      ? {

          receivedAt:
            latest.receivedAt,

          tempSht:
            latest.tempSht,

          tempDs:
            latest.tempDs,

          difference:
            round(latest.difference),

          valid:
            latest.pairValid,

          fresh:

            now - latest.time >= 0 &&

            now - latest.time <=
              SENSOR_CONFIG.MAX_GAP_MS,

          status:

            !latest.pairValid

              ? "NO_DATA"

              : latest.difference >
                  SENSOR_CONFIG.DIFF_LIMIT

                ? "ABNORMAL"

                : "NORMAL"

        }

      : null,

    statistics,

    duration,

    sensors: {

      sht31: {

        ...sht31,

        spikeCount:
          spikes.sht31Count,

        stuckCount:
          stuck.sht31Count,

        status:
          diagnosis.sht31Status

      },

      ds18b20: {

        ...ds18b20,

        spikeCount:
          spikes.ds18b20Count,

        stuckCount:
          stuck.ds18b20Count,

        status:
          diagnosis.ds18b20Status

      }

    },

    spikes: {

      ...spikes,

      events:
        spikes.events.slice(-100).reverse()

    },

    stuck: {

      ...stuck,

      events:
        stuck.events.slice(-100).reverse()

    },

    diagnosis,

    chartData

  };

}


// =====================================================
// PHAN IV. BAI TOAN 8
// DANH GIA DO TIN CAY VA TINH LIEN TUC
// CUA TRUYEN THONG MQTT
// =====================================================


// =====================================================
// 1. KIEM TRA MOC THOI GIAN MQTT
// =====================================================

function mqttTimestamp(value) {

  const time = parseTimestamp(value);

  if (

    time === null ||

    Math.abs(time) > 8640000000000000

  ) {

    return null;

  }

  return time;

}


// =====================================================
// 2. HAM PHAN TICH MQTT TONG HOP
// =====================================================

function analyzeMqtt(history, options = {}) {

  if (!Array.isArray(history)) {

    throw new TypeError(

      "history phải là một mảng dữ liệu."

    );

  }


  const config = MQTT_ANALYSIS_CONFIG;


  const now =

    mqttTimestamp(options.now) ??

    Date.now();


  const to = Math.min(

    mqttTimestamp(options.to) ?? now,

    now

  );


  const from =

    mqttTimestamp(options.from) ??

    (
      to -
      config.DEFAULT_WINDOW_MS
    );


  if (from >= to) {

    throw new RangeError(

      "Khoảng thời gian phân tích không hợp lệ."

    );

  }


  // ===================================================
  // BUOC 1. CHUAN HOA DU LIEU LICH SU
  // ===================================================

  // Chi su dung thoi diem Server nhan ban tin.
  // Ban tin co nhiet do null van la mot ban tin
  // duoc truyen den Server.
  //
  // Khong gop cac luong ban tin MQTT khac nhau.

  const timestamps = new Set();

  let invalidTimestamps = 0;

  let sameTimestampRecords = 0;


  for (const item of history) {

    const time =
      mqttTimestamp(item?.receivedAt);


    // Kiem tra moc thoi gian hop le

    if (time === null) {

      invalidTimestamps++;

      continue;

    }


    // Loc theo khoang thoi gian da chon

    if (time < from || time > to) {

      continue;

    }


    // Loai bo moc thoi gian trung nhau
    // Khong khang dinh day la goi MQTT trung lap

    if (timestamps.has(time)) {

      sameTimestampRecords++;

      continue;

    }


    timestamps.add(time);

  }


  // Sap xep thoi gian tang dan

  const times = [...timestamps].sort(

    (a, b) => a - b

  );


  const iso = time =>

    new Date(time).toISOString();


  const intervals = [];

  const interruptionEvents = [];

  const gaps = [];


  let missing = 0;

  let interruptedMs = 0;

  let continuousMs = 0;

  let longestMs = 0;


  // ===================================================
  // BUOC 2. TINH KHOANG CACH BAN TIN
  // ===================================================

  for (let i = 1; i < times.length; i++) {

    // Delta t = t(i) - t(i-1)

    const gap =

      times[i] - times[i - 1];


    // Uoc tinh so ban tin bi thieu
    //
    // M(i) = max(0, round(Delta t / Ts) - 1)

    const estimatedMissingMessages = Math.max(

      0,

      Math.round(

        gap / config.EXPECTED_INTERVAL_MS

      ) - 1

    );


    // Phat hien gian doan neu khoang cach > 12s

    const interrupted =

      gap > config.MAX_GAP_MS;


    missing += estimatedMissingMessages;


    gaps.push(gap / 1000);


    const previousTime =

      iso(times[i - 1]);


    const time =

      iso(times[i]);


    intervals.push({

      time,

      previousTime,

      gapSeconds:
        round(gap / 1000),

      estimatedMissingMessages,

      interrupted,

      status:

        interrupted

          ? "INTERRUPTED"

          : "CONTINUOUS"

    });


    // =================================================
    // THONG KE KHOANG GIAN DOAN
    // =================================================

    if (interrupted) {

      interruptedMs += gap;


      longestMs = Math.max(

        longestMs,

        gap

      );


      interruptionEvents.push({

        lastMessageAt:
          previousTime,

        nextMessageAt:
          time,

        durationSeconds:
          round(gap / 1000),

        estimatedMissingMessages,

        status:
          "DATA_RESUMED"

      });

    } else {

      continuousMs += gap;

    }

  }


  // ===================================================
  // BUOC 3. THONG KE CHAT LUONG TRUYEN NHAN
  // ===================================================

  const receivedMessages =

    times.length;


  const totalIntervals =

    gaps.length;


  // N du kien = N nhan duoc + N thieu uoc tinh
  //
  // Can it nhat 2 ban tin de danh gia

  const expectedMessages =

    totalIntervals

      ? receivedMessages + missing

      : null;


  const statistics = {

    // Tong so ban tin nhan duoc

    receivedMessages,


    // So ban tin du kien

    expectedMessages,


    // So ban tin thieu uoc tinh

    estimatedMissingMessages:

      totalIntervals

        ? missing

        : null,


    // Ty le nhan ban tin uoc tinh

    estimatedReceiveRate: round(

      percentage(

        receivedMessages,

        expectedMessages

      ),

      2

    ),


    // Ty le thieu ban tin uoc tinh

    estimatedMissingRate: round(

      percentage(

        missing,

        expectedMessages

      ),

      2

    ),


    // So khoang giua cac ban tin

    totalIntervals,


    // Khoang cach trung binh

    averageIntervalSeconds: round(

      mean(gaps)

    ),


    // Khoang cach nho nhat

    minIntervalSeconds: round(

      minimum(gaps)

    ),


    // Khoang cach lon nhat

    maxIntervalSeconds: round(

      maximum(gaps)

    ),


    // Phuong sai khoang cach ban tin

    intervalVariance: round(

      variance(gaps)

    ),


    // Do lech chuan khoang cach ban tin

    intervalStandardDeviation: round(

      standardDeviation(gaps)

    ),


    // Chu ky gui danh dinh

    expectedIntervalSeconds:

      config.EXPECTED_INTERVAL_MS / 1000

  };


  // ===================================================
  // BUOC 4. DANH GIA TINH LIEN TUC
  // ===================================================

  // Tong thoi gian tu ban tin dau den ban tin cuoi

  const observedMs =

    totalIntervals

      ? times[times.length - 1] - times[0]

      : 0;


  const continuity = {

    // Thoi gian quan sat

    observedSeconds:

      round(observedMs / 1000),


    // Thoi gian truyen nhan lien tuc

    continuousSeconds:

      round(continuousMs / 1000),


    // Tong thoi luong cac khoang gian doan

    interruptedSeconds:

      round(interruptedMs / 1000),


    // So khoang gian doan da ket thuc

    interruptionCount:

      interruptionEvents.length,


    // Khoang gian doan dai nhat

    longestInterruptionSeconds:

      round(longestMs / 1000),


    // Ty le thoi gian lien tuc

    continuousRate: round(

      percentage(

        continuousMs,

        observedMs

      ),

      2

    ),


    // Ty le thoi gian gian doan

    interruptionRate: round(

      percentage(

        interruptedMs,

        observedMs

      ),

      2

    )

  };


  // ===================================================
  // BUOC 5. DANH GIA TRANG THAI HIEN TAI
  // ===================================================

  const latest =

    times.length

      ? times[times.length - 1]

      : null;


  // Thoi gian ke tu ban tin cuoi cung
  // den cuoi khoang phan tich

  const elapsedMs =

    latest === null

      ? null

      : to - latest;


  const stale =

    elapsedMs !== null &&

    elapsedMs > config.MAX_GAP_MS;


  const current = {

    status:

      latest === null

        ? "NO_DATA"

        : stale

          ? "STALE_DATA"

          : "RECEIVING",


    lastMessageAt:

      latest === null

        ? null

        : iso(latest),


    secondsSinceLastMessage:

      elapsedMs === null

        ? null

        : round(elapsedMs / 1000),


    // Khoang gian doan dang dien ra
    // duoc hien thi rieng.
    //
    // Khong cong vao thong ke cac khoang
    // da ket thuc de tranh tinh trung.

    ongoingInterruption: stale

      ? {

          lastMessageAt:
            iso(latest),

          detectedAfterSeconds:
            config.MAX_GAP_MS / 1000,

          elapsedSeconds:
            round(elapsedMs / 1000),

          status:
            "WAITING_FOR_DATA"

        }

      : null

  };


  // ===================================================
  // BUOC 6. NHAN XET TU DONG
  // ===================================================

  const messages = [];


  let status = "CONTINUOUS";


  if (latest === null) {

    status = "NO_DATA";

    messages.push(

      "Không có dữ liệu truyền thông trong khoảng thời gian phân tích."

    );

  } else {


    // Kiem tra dang gian doan

    if (stale) {

      status = "INTERRUPTED";

      messages.push(

        `Chưa nhận bản tin mới trong ${current.secondsSinceLastMessage} giây tính đến cuối khoảng phân tích.`

      );

    }


    // Kiem tra so luong mau

    if (!totalIntervals) {

      if (!stale) {

        status = "INSUFFICIENT_DATA";

      }

      messages.push(

        "Chưa đủ bản tin để đánh giá tính liên tục."

      );

    }


    // Nhan xet cac khoang gian doan da ket thuc

    if (continuity.interruptionCount) {

      if (!stale) {

        status = "INTERRUPTION_DETECTED";

      }


      messages.push(

        `Phát hiện ${continuity.interruptionCount} khoảng gián đoạn vượt ngưỡng ${config.MAX_GAP_MS / 1000} giây.`

      );


      messages.push(

        `Tổng thời lượng các khoảng gián đoạn đã kết thúc: ${continuity.interruptedSeconds} giây.`

      );

    } else if (totalIntervals) {

      messages.push(

        `Chưa ghi nhận khoảng cách giữa hai bản tin vượt ngưỡng ${config.MAX_GAP_MS / 1000} giây.`

      );

    }


    // Nhan xet chu ky truyen va ty le nhan

    if (totalIntervals) {

      messages.push(

        `Khoảng cách bản tin trung bình: ${statistics.averageIntervalSeconds} giây.`

      );


      messages.push(

        `Tỷ lệ nhận bản tin ước tính: ${statistics.estimatedReceiveRate}%.`

      );

    }

  }


  // Giai thich gioi han cua phuong phap

  messages.push(

    "Thống kê chỉ xét khoảng giữa bản tin đầu và cuối; khoảng đang gián đoạn được hiển thị riêng."

  );


  messages.push(

    "Đánh giá dựa trên thời điểm Server nhận dữ liệu, không phải phép đo chính xác tỷ lệ mất gói MQTT hay uptime của Broker."

  );


  // ===================================================
  // BUOC 7. TRA KET QUA VE SERVER
  // ===================================================

  return {

    problem:

      "MQTT_RELIABILITY_ANALYSIS",


    calculatedAt:

      iso(now),


    period: {

      from:

        iso(from),

      to:

        iso(to),

      durationSeconds:

        (to - from) / 1000,

      firstMessageAt:

        times.length

          ? iso(times[0])

          : null,

      lastMessageAt:

        current.lastMessageAt

    },


    config: {

      ...config

    },


    // Chat luong du lieu thoi gian

    dataQuality: {

      invalidTimestamps,

      sameTimestampRecords

    },


    // Thong ke ban tin MQTT

    statistics,


    // Danh gia tinh lien tuc

    continuity,


    // Trang thai truyen nhan hien tai

    current,


    // Nhan xet tu dong

    diagnosis: {

      status,

      messages

    },


    // Du lieu ve bieu do
    // Hien thi 300 khoang gan nhat

    chartData:

      intervals.slice(-300),


    // Lich su cac khoang gian doan

    interruptionEvents

  };

}


// =====================================================
// PHAN V. EXPORT CAC HAM DE APP.JS SU DUNG
// =====================================================

module.exports = {

  // BAI TOAN 1

  SENSOR_CONFIG,

  analyzeSensors,


  // BAI TOAN 8

  MQTT_ANALYSIS_CONFIG,

  analyzeMqtt,


  // CAC HAM TOAN HOC DUNG CHUNG

  isValidNumber,

  mean,

  variance,

  standardDeviation,

  calculateRMSE,

  percentage,

  calculateRange

};


// =====================================================
// BAI TOAN 3 - DANH GIA NGUON DU PHONG
// =====================================================
const BACKUP_ANALYSIS_CONFIG = Object.freeze({
  MAX_GAP_MS: SENSOR_CONFIG.MAX_GAP_MS,
  DEFAULT_WINDOW_MS: 24 * 60 * 60 * 1000
});

function analyzeBackupPower(history, options = {}) {
  if (!Array.isArray(history)) {
    throw new TypeError("history phải là một mảng dữ liệu.");
  }

  const config = BACKUP_ANALYSIS_CONFIG;
  const now = mqttTimestamp(options.now) ?? Date.now();
  const to = Math.min(mqttTimestamp(options.to) ?? now, now);
  const from = mqttTimestamp(options.from) ??
    (to - config.DEFAULT_WINDOW_MS);
  if (from >= to) {
    throw new RangeError("Khoảng phân tích không hợp lệ.");
  }
  const iso = t => new Date(t).toISOString();
  const records = new Map();
  let invalidTimestamps = 0;
  let duplicateTimestamps = 0;

  for (const item of history) {
    const time = mqttTimestamp(item?.receivedAt);
    if (time === null) {
      invalidTimestamps++;
      continue;
    }
    if (time > to) continue;

    let state = item.powerMonitored === true &&
      typeof item.powerLost === "boolean"
      ? (item.powerLost ? "LOST" : "NORMAL")
      : "UNKNOWN";

    if (records.has(time)) {
      duplicateTimestamps++;
      if (records.get(time).state !== state) {
        state = "UNKNOWN";
      }
    }
    records.set(time, { time, state });
  }

  const rows = [...records.values()].sort((a,b) => a.time-b.time);
  const sessions = [];
  let active = null;
  let previous = null;

  function summarize(event, end, completed) {
    const start = Math.max(event.start, from);
    const total = end - start;
    // Clip intervals only AFTER classification using original gap length.
    const intervals = event.intervals.flatMap(i => {
      const left = Math.max(Date.parse(i.from), start);
      const right = Math.min(Date.parse(i.to), end);
      return right > left ? [{...i, from: iso(left), to: iso(right),
        seconds: (right-left)/1000}] : [];
    });
    const valid = intervals.reduce((n,i) => n + (i.valid ? Date.parse(i.to)-Date.parse(i.from) : 0), 0);
    const gap = total - valid;
    return {
      startTime: iso(start),
      originalStartTime: iso(event.start),
      clippedAtStart: start > event.start,
      endTime: completed ? iso(end) : null,
      lastObservedAt: iso(end),
      startUncertain: event.startUncertain,
      totalSeconds: round(total / 1000),
      observedSeconds: round(valid / 1000),
      interruptedSeconds: round(gap / 1000),
      monitoringRate: round(percentage(valid, total), 2),
      interruptionRate: round(percentage(gap, total), 2),
      interruptionCount: intervals.filter(i => !i.valid).length,
      interrupted: gap > 0,
      result: !completed ? "ACTIVE" : total === 0
        ? "INSUFFICIENT_DATA" : gap > 0
        ? "POWER_RESTORED_WITH_GAPS" : "POWER_RESTORED",
      intervals
    };
  }

  for (const current of rows) {
    if (active && previous) {
      const gap = current.time - previous.time;
      const valid = previous.state === "LOST" &&
        current.state !== "UNKNOWN" &&
        gap > 0 && gap <= config.MAX_GAP_MS;
      if (valid) active.validMs += gap;
      else active.interruptionCount++;
      active.intervals.push({
        from: iso(previous.time), to: iso(current.time),
        seconds: round(gap / 1000), valid
      });
      if (current.state === "NORMAL") {
        if (current.time > from) sessions.push(summarize(active, current.time, true));
        active = null;
      }
    } else if (current.state === "LOST") {
      active = {
        start: current.time,
        startUncertain: !previous || previous.state !== "NORMAL" ||
          current.time - previous.time > config.MAX_GAP_MS,
        validMs: 0,
        interruptionCount: 0,
        intervals: []
      };
    }
    previous = current;
  }

  const currentSession = active && previous && previous.time >= from
    ? summarize(active, previous.time, false) : null;
  const latest = previous;
  const fresh = !!latest && to - latest.time <= config.MAX_GAP_MS;
  const totalSeconds = sum(sessions.map(x => x.totalSeconds));
  const observedSeconds = sum(sessions.map(x => x.observedSeconds));
  const interruptedSeconds = sum(sessions.map(x => x.interruptedSeconds));
  const statistics = {
    completedSessions: sessions.length,
    continuousSessions: sessions.filter(x => x.result === "POWER_RESTORED").length,
    interruptedSessions: sessions.filter(x => x.interrupted).length,
    uncertainStartSessions: sessions.filter(x => x.startUncertain).length,
    totalSeconds: round(totalSeconds),
    observedSeconds: round(observedSeconds),
    interruptedSeconds: round(interruptedSeconds),
    averageObservedSeconds: round(mean(sessions.map(x => x.observedSeconds))),
    longestObservedSeconds: maximum(sessions.map(x => x.observedSeconds)),
    monitoringRate: round(percentage(observedSeconds, totalSeconds), 2),
    interruptionRate: round(percentage(interruptedSeconds, totalSeconds), 2)
  };
  const messages = [];
  if (!sessions.length) messages.push("Chưa có đợt mất nguồn đã kết thúc trong kỳ phân tích.");
  else messages.push(`Đã ghi nhận ${sessions.length} đợt mất nguồn kết thúc trong kỳ.`);
  if (statistics.monitoringRate !== null) {
    messages.push(`Tỷ lệ duy trì giám sát tổng hợp: ${statistics.monitoringRate}%.`);
  }
  if (active && !currentSession) messages.push("Đợt mất nguồn chưa xác nhận phục hồi nhưng bản tin cuối nằm ngoài kỳ; không có thời lượng quan sát trong kỳ.");
  if (sessions.some(x => x.clippedAtStart) || currentSession?.clippedAtStart) messages.push("Đợt bắt đầu trước kỳ: chỉ tính phần giao với kỳ phân tích; mốc đầu kỳ không phải mốc mất điện thực tế.");
  if (currentSession) messages.push("Đợt mất nguồn chưa xác nhận phục hồi; chỉ tính đến bản tin cuối.");
  if (!fresh) messages.push("Chưa có bản tin mới hợp lệ về thời gian; không xác nhận trạng thái nguồn hiện tại.");
  if (statistics.uncertainStartSessions || currentSession?.startUncertain) {
    messages.push("Có đợt chưa xác định được thời điểm chuyển từ có nguồn sang mất nguồn.");
  }
  messages.push("Kết quả đánh giá luồng trạng thái nguồn, không phải dung lượng pin hay thời gian cấp điện tối đa.");

  return {
    problem: "BACKUP_POWER_ANALYSIS",
    calculatedAt: iso(now),
    period: { from: iso(from), to: iso(to) },
    config: { ...config },
    dataQuality: { invalidTimestamps, duplicateTimestamps },
    current: {
      status: !latest ? "NO_DATA" : !fresh ? "STALE_DATA" : latest.state,
      lastMessageAt: latest ? iso(latest.time) : null,
      secondsSinceLastMessage: latest ? round((to-latest.time)/1000) : null,
      sessionPending: !!active,
      session: currentSession
    },
    statistics,
    sessions,
    chartData: sessions.slice(-30).map(({intervals, ...event}) => event),
    diagnosis: { messages }
  };
}

// Them export ma khong thay doi cac export cu.
module.exports.BACKUP_ANALYSIS_CONFIG = BACKUP_ANALYSIS_CONFIG;
module.exports.analyzeBackupPower = analyzeBackupPower;
