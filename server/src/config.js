'use strict';
// Đọc cấu hình từ biến môi trường hoặc file .env (cạnh thư mục server/)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function loadDotEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 0) continue;
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

const ROOT = path.resolve(__dirname, '..');
loadDotEnv(path.join(ROOT, '.env'));

const env = process.env;
const DATA_DIR = path.resolve(ROOT, env.DATA_DIR || 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// SESSION_SECRET: nếu không đặt thì tự sinh và lưu lại để cookie không bị mất khi restart
function persistentSecret(name) {
  const f = path.join(DATA_DIR, `.${name}`);
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}

const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

module.exports = {
  ROOT,
  DATA_DIR,
  PORT: parseInt(env.PORT || '8095', 10),
  HOST: env.HOST || '0.0.0.0',
  // Đứng sau reverse proxy (Caddy/nginx) thì tin header X-Forwarded-For
  TRUST_PROXY: bool(env.TRUST_PROXY, true),
  SESSION_SECRET: env.SESSION_SECRET || persistentSecret('session_secret'),
  // Khóa để agent được phép đăng ký vào server (để trống = ai cũng đăng ký được)
  AGENT_KEY: env.AGENT_KEY || '',
  // Máy cài agent có đúng AGENT_KEY tự vào danh sách team (không cần "+ Thêm máy").
  // Chỉ có tác dụng khi AGENT_KEY được đặt.
  AUTO_CLAIM: bool(env.AUTO_CLAIM, true),
  // Cho phép người không đăng nhập kết nối bằng ID + mật khẩu (giống RustDesk)
  ALLOW_GUEST: bool(env.ALLOW_GUEST, true),
  // TURN (coturn, use-auth-secret)
  TURN_HOST: env.TURN_HOST || '',
  TURN_PORT: parseInt(env.TURN_PORT || '3478', 10),
  TURN_SECRET: env.TURN_SECRET || '',
  TURN_TLS_PORT: env.TURN_TLS_PORT ? parseInt(env.TURN_TLS_PORT, 10) : 0,
  STUN_URLS: (env.STUN_URLS || 'stun:stun.l.google.com:19302').split(',').map((s) => s.trim()).filter(Boolean),
  // Chống dò mật khẩu
  MAX_FAILS: parseInt(env.MAX_FAILS || '5', 10),
  LOCK_MINUTES: parseInt(env.LOCK_MINUTES || '10', 10),
  SESSION_DAYS: parseInt(env.SESSION_DAYS || '30', 10),
};
