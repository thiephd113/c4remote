'use strict';
// Lưu dữ liệu dạng JSON (đủ cho vài chục máy / vài người dùng, không cần DB)
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./config');

class JsonFile {
  constructor(name, def) {
    this.file = path.join(DATA_DIR, name);
    this.data = def;
    if (fs.existsSync(this.file)) {
      try {
        this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (e) {
        console.error(`[store] lỗi đọc ${this.file}:`, e.message);
      }
    }
    this._timer = null;
  }
  save() {
    this._dirty = true;
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 200);
  }
  // Chỉ ghi khi có thay đổi: tránh đè dữ liệu mà cli.js vừa ghi lúc server đang tắt/restart
  flush(force = false) {
    clearTimeout(this._timer);
    if (!this._dirty && !force) return;
    this._dirty = false;
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

const users = new JsonFile('users.json', { users: {} });
const devices = new JsonFile('devices.json', { devices: {} });

process.on('exit', () => {
  try { users.flush(); devices.flush(); } catch { /* ignore */ }
});

module.exports = { users, devices, JsonFile };
