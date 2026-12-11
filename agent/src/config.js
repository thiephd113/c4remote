'use strict';
// Cấu hình agent: lưu ở thư mục userData (Windows: %APPDATA%\C4 Remote\config.json)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { app, safeStorage } = require('electron');

const defaults = require('../defaults.json');
let file;
let data;

function load() {
  file = path.join(app.getPath('userData'), 'config.json');
  data = {};
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* lần đầu chạy */ }
  data = {
    server: defaults.server,
    agentKey: defaults.agentKey || '',
    deviceId: '',
    secret: '',
    password: null, // {enc|plain}
    autostart: true,
    allowGuest: true, // cho phép kết nối bằng mật khẩu (ngoài người trong team)
    ...data,
  };
  if (!data.password) setPassword(randomPassword());
  save();
  return data;
}

function save() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
}

function randomPassword() {
  // bỏ các ký tự dễ nhầm (0/O, 1/l/I)
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += chars[crypto.randomInt(chars.length)];
  return s;
}

function setPassword(pw) {
  if (safeStorage.isEncryptionAvailable()) {
    data.password = { enc: safeStorage.encryptString(pw).toString('base64') };
  } else {
    data.password = { plain: pw };
  }
  save();
}

function getPassword() {
  const p = data.password || {};
  if (p.enc) {
    try {
      return safeStorage.decryptString(Buffer.from(p.enc, 'base64'));
    } catch {
      return '';
    }
  }
  return p.plain || '';
}

function checkPassword(input) {
  const real = getPassword();
  if (!real || typeof input !== 'string') return false;
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(real).digest();
  return crypto.timingSafeEqual(a, b);
}

module.exports = {
  load,
  save,
  get: () => data,
  set(patch) {
    Object.assign(data, patch);
    save();
  },
  setPassword,
  getPassword,
  checkPassword,
  randomPassword,
};
