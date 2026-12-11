'use strict';
const crypto = require('crypto');
const { SESSION_SECRET, SESSION_DAYS } = require('./config');
const { users } = require('./store');

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  const h = crypto.scryptSync(String(pw), salt, 32).toString('hex');
  return `scrypt$${salt}$${h}`;
}

function verifyPassword(pw, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const [algo, salt, h] = stored.split('$');
  if (algo !== 'scrypt' || !salt || !h) return false;
  const calc = crypto.scryptSync(String(pw), salt, 32);
  const want = Buffer.from(h, 'hex');
  return want.length === calc.length && crypto.timingSafeEqual(calc, want);
}

// Token phiên đăng nhập: base64url(payload).hmac
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${mac}`;
}

function unsign(token) {
  if (!token || typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (p.exp && Date.now() > p.exp) return null;
    return p;
  } catch {
    return null;
  }
}

function issueSession(username) {
  const u = users.data.users[username];
  return sign({ u: username, v: u ? u.tokenVersion || 0 : 0, exp: Date.now() + SESSION_DAYS * 86400e3 });
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// Trả về user object (kèm username) hoặc null
function userFromRequest(req) {
  const cookies = parseCookies(req.headers.cookie);
  const p = unsign(cookies.c4r_session);
  if (!p) return null;
  const u = users.data.users[p.u];
  if (!u || (u.tokenVersion || 0) !== p.v || u.disabled) return null;
  return { username: p.u, role: u.role || 'user', displayName: u.displayName || p.u };
}

module.exports = { hashPassword, verifyPassword, sign, unsign, issueSession, parseCookies, userFromRequest };
