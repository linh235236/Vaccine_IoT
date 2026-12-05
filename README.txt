HUONG DAN THEM MYSQL VAO WEB VACCINE - KHONG DOI CODE ESP32

1. Cai MySQL Server 8 va MySQL Workbench; dang nhap MySQL.
2. Mo vaccine_iot.sql trong Workbench, bam Execute de tao database + 5 bang.
3. Copy 3 file mysql-store.js, install-mysql-addon.js, import-history-to-mysql.js vao thu muc
   C:\Users\Admin\Desktop\vaccine-web-new\
4. O PowerShell/Terminal (trong vaccine-web-new):
   npm.cmd install mysql2
5. Bo sung vao .env HIENT CO (khong xoa token Telegram):
   MYSQL_HOST=127.0.0.1
   MYSQL_PORT=3306
   MYSQL_USER=root
   MYSQL_PASSWORD=MAT_KHAU_MYSQL_CUA_BAN
   MYSQL_DATABASE=vaccine_iot
6. Dung Web (Ctrl+C), chay node install-mysql-addon.js
   Script tu backup va them 2 dong vao app.js; khong thay the code cu.
7. Chay node app.js. Quan sat 'MYSQL CONNECTED: vaccine_iot'.
8. Co the nap lich su JSONL cu: node import-history-to-mysql.js
9. Kiem tra tren MySQL Workbench:
   USE vaccine_iot;
   SELECT * FROM node1_history ORDER BY id DESC LIMIT 10;
   SELECT * FROM node2_history ORDER BY id DESC LIMIT 10;
   SELECT * FROM alerts ORDER BY id DESC LIMIT 10;

LUU Y:
- MySQL la noi luu them, Web van doc JSONL nhu cu: khong mat bieu do, xuat Excel, MQTT, Telegram.
- Neu MySQL bi mat ket noi, JSONL van duoc luu. Sau khi sua MySQL, chay lai
  node import-history-to-mysql.js de nap bu du lieu, khong tao trung nhan ban.
- Node 2 chua gui MQTT thi MySQL cung khong co ban ghi moi cho Node 2.
- Khong chia se mat khau MySQL hay TELEGRAM_BOT_TOKEN.
