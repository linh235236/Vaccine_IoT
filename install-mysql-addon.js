"use strict";
// Chay: node install-mysql-addon.js (ngay trong thu muc vaccine-web-new)
// Tao ban sao app.js truoc khi chen, KHONG thay the app.js bang ban cu.
const fs = require("fs");
const path = require("path");
const appPath = path.join(__dirname, "app.js");
if (!fs.existsSync(appPath)) {
  console.error("KHONG TIM THAY app.js. Hay de file nay cung thu muc app.js.");
  process.exit(1);
}
let s = fs.readFileSync(appPath, "utf8");
if (s.includes('require("./mysql-store")') || s.includes("require('./mysql-store')")) {
  console.log("Da co module mysql-store trong app.js, khong chen lap.");
  process.exit(0);
}
const re = /function\s+saveLine\s*\(\s*file\s*,\s*item\s*\)\s*\{/;
const match = re.exec(s);
if (!match) {
  console.error("Khong tim thay ham saveLine(file,item). CHUA sua app.js. Gui file app.js cho minh de ghep truc tiep.");
  process.exit(1);
}
// Khong lam doi phan saveLine cu; chi ghi them DB song song khi saveLine duoc goi.
const addonHeader = 'const mysqlStore = require("./mysql-store");\nvoid mysqlStore.init();\n';
let withImport;
const dotenvCall = /require\(["']dotenv["']\)\.config\(\);?/;
const dotenvMatch = dotenvCall.exec(s);
if (dotenvMatch) {
  const end = dotenvMatch.index + dotenvMatch[0].length;
  withImport = s.slice(0, end) + '\n' + addonHeader + s.slice(end);
} else {
  withImport = 'require("dotenv").config();\n' + addonHeader + s;
}
const match2 = re.exec(withImport);
const pos = match2.index + match2[0].length;
const inserted = withImport.slice(0, pos) + '\n  void mysqlStore.saveRecord(file, item);\n' + withImport.slice(pos);
const backup = path.join(__dirname, "app.backup-before-mysql-" + new Date().toISOString().replace(/[:.]/g, "-") + ".js");
fs.writeFileSync(backup, s, "utf8");
fs.writeFileSync(appPath, inserted, "utf8");
console.log("DA TAO BACKUP:", backup);
console.log("DA THEM MYSQL VAO app.js (giu nguyen phan con lai).");
console.log("Da su dung lai saveLine de ghi ca Node 1, Node 2 va Alerts vao MySQL.");
