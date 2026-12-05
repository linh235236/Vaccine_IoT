// Chay mot lan SAU KHI dung app.js. Sao luu file JSONL goc truoc khi doi.
// Khong can nap lai firmware ESP32.
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, 'data');
function normalize(item) {
  const { node, ...clean } = item;
  const old = String(node || item.category || '').toLowerCase();
  clean.category = old === 'node1' ? 'temperature' : old === 'node2' ? 'door_power' : (item.category || 'system').toLowerCase();
  if (typeof clean.message === 'string') {
    clean.message = clean.message.replace(/node\s*1/gi, 'hệ thống nhiệt độ').replace(/node\s*2/gi, 'hệ thống cửa và nguồn');
  }
  return clean;
}
function convert(name, targetName = name) {
  const source = path.join(dir, name);
  const target = path.join(dir, targetName);
  if (!fs.existsSync(source)) { console.log('Bo qua:', name); return; }
  const backup = source + '.backup-truoc-doi-ten';
  if (fs.existsSync(backup)) throw new Error('Ban sao luu da ton tai, dung de tranh ghi de: ' + backup);
  if (source !== target && fs.existsSync(target)) throw new Error('File dich da ton tai, dung de tranh ghi de: ' + target);
  const text = fs.readFileSync(source, 'utf8');
  const lines = text.split(/\r?\n/).filter(Boolean);
  const rows = lines.map((line, i) => {
    try { return normalize(JSON.parse(line)); }
    catch { throw new Error('JSONL khong hop le ' + name + ', dong ' + (i + 1)); }
  });
  fs.copyFileSync(source, backup, fs.constants.COPYFILE_EXCL);
  fs.writeFileSync(target, rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
  if (source !== target) fs.unlinkSync(source);
  console.log('OK:', name, '->', targetName, '|', rows.length, 'ban ghi');
}
convert('history.jsonl');
convert('node2_history.jsonl', 'door_power_history.jsonl');
convert('alerts.jsonl');
console.log('XONG. File goc da duoc sao luu voi duoi .backup-truoc-doi-ten');
