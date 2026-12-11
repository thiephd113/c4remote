'use strict';
/*
 * C4 Remote server
 *  - Phục vụ web client (dashboard + viewer)
 *  - REST API: đăng nhập, danh sách máy, quản lý người dùng
 *  - WebSocket signaling: /ws/agent (máy bị điều khiển) và /ws/viewer (trình duyệt)
 * Video/âm thanh/điều khiển đi thẳng P2P bằng WebRTC; khi không xuyên được NAT thì đi qua TURN (coturn).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const cfg = require('./config');
const { users, devices } = require('./store');
const auth = require('./auth');
const { iceServers } = require('./turn');

const PUBLIC_DIR = path.join(cfg.ROOT, 'public');
const VERSION = require('../package.json').version;

// ---------------------------------------------------------------- tiện ích
const now = () => Date.now();
const rid = (n = 12) => crypto.randomBytes(n).toString('base64url');

function clientIp(req) {
  if (cfg.TRUST_PROXY) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
    if (req.headers['x-real-ip']) return String(req.headers['x-real-ip']);
  }
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

function newDeviceId() {
  // 9 chữ số, không bắt đầu bằng 0, không trùng
  for (;;) {
    const id = String(100000000 + crypto.randomInt(900000000));
    if (!devices.data.devices[id]) return id;
  }
}

const formatId = (id) => String(id).replace(/\D/g, '');

// ---------------------------------------------------------------- chống dò mật khẩu
const fails = new Map(); // key -> {n, until}
function isLocked(key) {
  const f = fails.get(key);
  return f && f.until > now() ? Math.ceil((f.until - now()) / 60000) : 0;
}
function addFail(key) {
  const f = fails.get(key) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= cfg.MAX_FAILS) {
    f.until = now() + cfg.LOCK_MINUTES * 60000;
    f.n = 0;
  }
  fails.set(key, f);
}
const clearFail = (key) => fails.delete(key);
setInterval(() => {
  for (const [k, f] of fails) if (f.until < now() && f.n === 0) fails.delete(k);
}, 600000).unref();

// ---------------------------------------------------------------- trạng thái online
const agents = new Map(); // deviceId -> { ws, displays, sessions:Set }
const sessions = new Map(); // sid -> { sid, deviceId, agentWs, viewerWs, state, user, ip, startedAt }
const pendingVerify = new Map(); // reqId -> { resolve, timer }

function publicDevice(d) {
  const online = agents.get(d.id);
  return {
    id: d.id,
    name: d.alias || d.hostname || d.id,
    hostname: d.hostname || '',
    os: d.os || '',
    version: d.version || '',
    note: d.note || '',
    online: !!online,
    activeSessions: online ? online.sessions.size : 0,
    lastSeen: d.lastSeen || 0,
    lastIp: d.lastIp || '',
    claimedBy: d.claimedBy || '',
    claimedAt: d.claimedAt || 0,
  };
}

function askAgentVerify(deviceId, password) {
  const a = agents.get(deviceId);
  if (!a) return Promise.resolve({ ok: false, reason: 'offline' });
  const reqId = rid(8);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingVerify.delete(reqId);
      resolve({ ok: false, reason: 'timeout' });
    }, 8000);
    pendingVerify.set(reqId, { resolve, timer });
    send(a.ws, { t: 'verify', reqId, password: String(password || '') });
  });
}

function endSession(sid, reason, from) {
  const s = sessions.get(sid);
  if (!s) return;
  sessions.delete(sid);
  const a = agents.get(s.deviceId);
  if (a) a.sessions.delete(sid);
  if (from !== 'agent') send(s.agentWs, { t: 'session-end', sid, reason });
  if (from !== 'viewer') send(s.viewerWs, { t: 'session-end', sid, reason });
  clearTimeout(s.timer);
  if (s.state === 'active') log(`[session] end ${sid} device=${s.deviceId} reason=${reason}`);
}

// ---------------------------------------------------------------- HTTP
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'"
  );
}

function json(res, code, obj, headers = {}) {
  securityHeaders(res);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  if (rel === '/viewer' || rel.startsWith('/c/')) rel = '/viewer.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return json(res, 403, { error: 'forbidden' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      securityHeaders(res);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Không tìm thấy');
    }
    securityHeaders(res);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': /\.(html)$/.test(file) ? 'no-cache' : 'public, max-age=300',
      'Content-Length': st.size,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const cookieAttrs = (req) => {
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
  return `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
};

async function handleApi(req, res, url) {
  const p = url.pathname;
  const m = req.method;
  const ip = clientIp(req);
  const me = auth.userFromRequest(req);

  if (p === '/api/config' && m === 'GET') {
    return json(res, 200, { allowGuest: cfg.ALLOW_GUEST, version: VERSION, needSetup: Object.keys(users.data.users).length === 0 });
  }

  if (p === '/api/login' && m === 'POST') {
    const b = await readBody(req);
    const key = `login:${ip}`;
    const locked = isLocked(key);
    if (locked) return json(res, 429, { error: `Sai quá nhiều lần, thử lại sau ${locked} phút` });
    const username = String(b.username || '').trim().toLowerCase();
    const u = users.data.users[username];
    if (!u || u.disabled || !auth.verifyPassword(b.password || '', u.password)) {
      addFail(key);
      return json(res, 401, { error: 'Sai tên đăng nhập hoặc mật khẩu' });
    }
    clearFail(key);
    u.lastLogin = now();
    users.save();
    const token = auth.issueSession(username);
    log(`[auth] login ${username} from ${ip}`);
    return json(res, 200, { ok: true, user: { username, role: u.role, displayName: u.displayName || username } }, {
      'Set-Cookie': `c4r_session=${encodeURIComponent(token)}; Max-Age=${cfg.SESSION_DAYS * 86400}; ${cookieAttrs(req)}`,
    });
  }

  if (p === '/api/logout' && m === 'POST') {
    return json(res, 200, { ok: true }, { 'Set-Cookie': `c4r_session=; Max-Age=0; ${cookieAttrs(req)}` });
  }

  if (p === '/api/me' && m === 'GET') {
    return json(res, 200, { user: me });
  }

  // ---- các API cần đăng nhập
  if (!me) return json(res, 401, { error: 'Cần đăng nhập' });

  if (p === '/api/me/password' && m === 'POST') {
    const b = await readBody(req);
    const u = users.data.users[me.username];
    if (!auth.verifyPassword(b.oldPassword || '', u.password)) return json(res, 400, { error: 'Mật khẩu cũ không đúng' });
    if (String(b.newPassword || '').length < 8) return json(res, 400, { error: 'Mật khẩu mới tối thiểu 8 ký tự' });
    u.password = auth.hashPassword(b.newPassword);
    u.tokenVersion = (u.tokenVersion || 0) + 1;
    users.save();
    const token = auth.issueSession(me.username);
    return json(res, 200, { ok: true }, {
      'Set-Cookie': `c4r_session=${encodeURIComponent(token)}; Max-Age=${cfg.SESSION_DAYS * 86400}; ${cookieAttrs(req)}`,
    });
  }

  if (p === '/api/devices' && m === 'GET') {
    const list = Object.values(devices.data.devices)
      .filter((d) => d.claimed)
      .map(publicDevice)
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'vi'));
    return json(res, 200, { devices: list });
  }

  if (p === '/api/devices/claim' && m === 'POST') {
    const b = await readBody(req);
    const id = formatId(b.id);
    const d = devices.data.devices[id];
    const key = `dev:${id}:${ip}`;
    const locked = isLocked(key);
    if (locked) return json(res, 429, { error: `Sai mật khẩu quá nhiều lần, thử lại sau ${locked} phút` });
    if (!d) return json(res, 404, { error: 'Không có máy với ID này' });
    if (!agents.get(id)) return json(res, 409, { error: 'Máy đang offline, hãy bật agent trên máy đó rồi thử lại' });
    const r = await askAgentVerify(id, b.password);
    if (!r.ok) {
      if (r.reason === 'bad-password') addFail(key);
      return json(res, 400, { error: r.reason === 'bad-password' ? 'Mật khẩu máy không đúng' : 'Máy không phản hồi' });
    }
    clearFail(key);
    d.claimed = true;
    d.removedByUser = false;
    d.claimedBy = me.username;
    d.claimedAt = now();
    if (b.name) d.alias = String(b.name).slice(0, 60);
    devices.save();
    log(`[device] ${id} được thêm vào danh sách bởi ${me.username}`);
    return json(res, 200, { ok: true, device: publicDevice(d) });
  }

  let mm;
  if ((mm = p.match(/^\/api\/devices\/(\d{6,12})$/))) {
    const d = devices.data.devices[mm[1]];
    if (!d || !d.claimed) return json(res, 404, { error: 'Không tìm thấy máy' });
    if (m === 'PATCH') {
      const b = await readBody(req);
      if (typeof b.name === 'string') d.alias = b.name.trim().slice(0, 60);
      if (typeof b.note === 'string') d.note = b.note.trim().slice(0, 200);
      devices.save();
      return json(res, 200, { ok: true, device: publicDevice(d) });
    }
    if (m === 'DELETE') {
      d.claimed = false;
      d.claimedBy = '';
      d.alias = '';
      d.removedByUser = true; // không tự thêm lại; muốn thêm lại dùng "+ Thêm máy"
      devices.save();
      return json(res, 200, { ok: true });
    }
  }

  // ---- quản lý người dùng (admin)
  if (p.startsWith('/api/users')) {
    if (me.role !== 'admin') return json(res, 403, { error: 'Chỉ admin' });
    if (p === '/api/users' && m === 'GET') {
      const list = Object.entries(users.data.users).map(([username, u]) => ({
        username,
        displayName: u.displayName || username,
        role: u.role || 'user',
        disabled: !!u.disabled,
        lastLogin: u.lastLogin || 0,
      }));
      return json(res, 200, { users: list });
    }
    if (p === '/api/users' && m === 'POST') {
      const b = await readBody(req);
      const username = String(b.username || '').trim().toLowerCase();
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) return json(res, 400, { error: 'Tên đăng nhập 3–32 ký tự a-z 0-9 . _ -' });
      if (String(b.password || '').length < 8) return json(res, 400, { error: 'Mật khẩu tối thiểu 8 ký tự' });
      const existing = users.data.users[username];
      users.data.users[username] = {
        ...(existing || { createdAt: now() }),
        password: auth.hashPassword(b.password),
        role: b.role === 'admin' ? 'admin' : 'user',
        displayName: String(b.displayName || username).slice(0, 60),
        tokenVersion: existing ? (existing.tokenVersion || 0) + 1 : 0,
        disabled: false,
      };
      users.save();
      return json(res, 200, { ok: true });
    }
    if ((mm = p.match(/^\/api\/users\/([a-z0-9._-]+)$/)) && m === 'DELETE') {
      if (mm[1] === me.username) return json(res, 400, { error: 'Không thể tự xóa chính mình' });
      delete users.data.users[mm[1]];
      users.save();
      return json(res, 200, { ok: true });
    }
  }

  return json(res, 404, { error: 'Không có API này' });
}

// Lần đầu chạy: cho phép tạo admin qua web nếu chưa có người dùng nào (chỉ từ localhost hoặc có SETUP_TOKEN)
async function handleSetup(req, res) {
  if (Object.keys(users.data.users).length > 0) return json(res, 403, { error: 'Đã thiết lập rồi' });
  const b = await readBody(req);
  const ip = clientIp(req);
  const token = process.env.SETUP_TOKEN || '';
  const local = ip === '127.0.0.1' || ip === '::1';
  if (!local && (!token || b.setupToken !== token)) {
    return json(res, 403, { error: 'Tạo admin bằng lệnh: node cli.js adduser <tên> --admin (hoặc đặt SETUP_TOKEN trong .env)' });
  }
  const username = String(b.username || '').trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(username) || String(b.password || '').length < 8) {
    return json(res, 400, { error: 'Tên 3–32 ký tự, mật khẩu ≥ 8 ký tự' });
  }
  users.data.users[username] = { password: auth.hashPassword(b.password), role: 'admin', displayName: username, createdAt: now(), tokenVersion: 0 };
  users.flush(true);
  return json(res, 200, { ok: true });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/healthz') return json(res, 200, { ok: true, agents: agents.size, sessions: sessions.size });
    if (url.pathname === '/api/setup' && req.method === 'POST') return await handleSetup(req, res);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, url.pathname);
    json(res, 405, { error: 'method not allowed' });
  } catch (e) {
    log('[http] error', e.message);
    if (!res.headersSent) json(res, 400, { error: e.message });
  }
});

// ---------------------------------------------------------------- WebSocket
const wssAgent = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
const wssViewer = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://x');
  if (pathname === '/ws/agent') wssAgent.handleUpgrade(req, socket, head, (ws) => wssAgent.emit('connection', ws, req));
  else if (pathname === '/ws/viewer') wssViewer.handleUpgrade(req, socket, head, (ws) => wssViewer.emit('connection', ws, req));
  else socket.destroy();
});

function heartbeat(wss) {
  setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, 25000).unref();
}
heartbeat(wssAgent);
heartbeat(wssViewer);

// ---- agent
wssAgent.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  const ip = clientIp(req);
  let deviceId = null;

  const helloTimer = setTimeout(() => ws.close(4000, 'hello timeout'), 10000);

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (!deviceId) {
      if (msg.t !== 'hello') return ws.close(4001, 'expected hello');
      clearTimeout(helloTimer);
      if (cfg.AGENT_KEY && msg.agentKey !== cfg.AGENT_KEY) {
        send(ws, { t: 'error', code: 'bad-agent-key', msg: 'Sai AGENT_KEY, server từ chối' });
        return ws.close(4003, 'bad agent key');
      }
      let d = msg.deviceId && devices.data.devices[formatId(msg.deviceId)];
      if (d && !auth.verifyPassword(msg.secret || '', d.secretHash)) d = null; // ID bị chiếm/không khớp -> cấp ID mới
      let secret = null;
      if (!d) {
        const id = newDeviceId();
        secret = rid(24);
        d = devices.data.devices[id] = { id, secretHash: auth.hashPassword(secret), createdAt: now(), claimed: false };
        log(`[agent] cấp ID mới ${id} cho ${msg.hostname || '?'} (${ip})`);
      }
      deviceId = d.id;
      Object.assign(d, {
        hostname: String(msg.hostname || '').slice(0, 64),
        os: String(msg.os || '').slice(0, 40),
        version: String(msg.version || '').slice(0, 20),
        lastSeen: now(),
        lastIp: ip,
      });
      if (cfg.AUTO_CLAIM && cfg.AGENT_KEY && !d.claimed && !d.removedByUser) {
        d.claimed = true;
        d.claimedBy = 'tự động';
        d.claimedAt = now();
        log(`[device] ${d.id} ${d.hostname} tự vào danh sách team (AGENT_KEY hợp lệ)`);
      }
      devices.save();
      const old = agents.get(deviceId);
      if (old && old.ws !== ws) {
        for (const sid of old.sessions) endSession(sid, 'agent-replaced');
        try { old.ws.close(4004, 'replaced'); } catch { /* ignore */ }
      }
      agents.set(deviceId, { ws, sessions: new Set(), displays: [] });
      send(ws, { t: 'welcome', deviceId, secret, serverVersion: VERSION });
      log(`[agent] online ${deviceId} ${d.hostname} ${d.os} ${ip}`);
      return;
    }

    const a = agents.get(deviceId);
    if (!a || a.ws !== ws) return;

    switch (msg.t) {
      case 'verify-result': {
        const pv = pendingVerify.get(msg.reqId);
        if (pv) {
          clearTimeout(pv.timer);
          pendingVerify.delete(msg.reqId);
          pv.resolve({ ok: !!msg.ok, reason: msg.ok ? '' : 'bad-password' });
        }
        break;
      }
      case 'session-accept': {
        const s = sessions.get(msg.sid);
        if (!s || s.agentWs !== ws) break;
        clearTimeout(s.timer);
        s.state = 'active';
        a.sessions.add(s.sid);
        clearFail(`dev:${s.deviceId}:${s.ip}`);
        send(s.viewerWs, { t: 'accepted', sid: s.sid, displays: msg.displays || [], hostname: devices.data.devices[deviceId].hostname, os: devices.data.devices[deviceId].os });
        log(`[session] start ${s.sid} device=${deviceId} by=${s.user || 'guest'} ip=${s.ip}`);
        break;
      }
      case 'session-reject': {
        const s = sessions.get(msg.sid);
        if (!s || s.agentWs !== ws) break;
        if (msg.reason === 'bad-password') addFail(`dev:${s.deviceId}:${s.ip}`);
        const text = { 'bad-password': 'Sai mật khẩu', denied: 'Máy từ chối kết nối', busy: 'Máy đang bận' }[msg.reason] || 'Bị từ chối';
        send(s.viewerWs, { t: 'error', code: msg.reason || 'rejected', msg: text });
        endSession(msg.sid, 'rejected', 'agent');
        break;
      }
      case 'signal': {
        const s = sessions.get(msg.sid);
        if (s && s.agentWs === ws) send(s.viewerWs, { t: 'signal', sid: s.sid, data: msg.data });
        break;
      }
      case 'session-end':
        if (sessions.get(msg.sid)?.agentWs === ws) endSession(msg.sid, msg.reason || 'agent-closed', 'agent');
        break;
      case 'ping':
        send(ws, { t: 'pong' });
        break;
    }
  });

  ws.on('close', () => {
    clearTimeout(helloTimer);
    if (!deviceId) return;
    const a = agents.get(deviceId);
    if (a && a.ws === ws) {
      for (const sid of [...a.sessions]) endSession(sid, 'agent-offline', 'agent');
      for (const [sid, s] of sessions) if (s.agentWs === ws) endSession(sid, 'agent-offline', 'agent');
      agents.delete(deviceId);
      const d = devices.data.devices[deviceId];
      if (d) { d.lastSeen = now(); devices.save(); }
      log(`[agent] offline ${deviceId}`);
    }
  });
});

// ---- viewer
wssViewer.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  const ip = clientIp(req);
  const user = auth.userFromRequest(req);
  const mySessions = new Set();

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.t === 'connect') {
      const deviceId = formatId(msg.deviceId);
      const d = devices.data.devices[deviceId];
      const a = agents.get(deviceId);
      if (!d) return send(ws, { t: 'error', code: 'not-found', msg: 'Không có máy với ID này' });
      if (!a) return send(ws, { t: 'error', code: 'offline', msg: 'Máy đang offline' });
      const key = `dev:${deviceId}:${ip}`;
      const locked = isLocked(key);
      if (locked) return send(ws, { t: 'error', code: 'locked', msg: `Sai mật khẩu quá nhiều lần, thử lại sau ${locked} phút` });

      let mode;
      if (user && d.claimed && !msg.password) mode = 'trusted'; // người trong team -> không cần mật khẩu
      else if (!user && !cfg.ALLOW_GUEST) return send(ws, { t: 'error', code: 'login-required', msg: 'Server yêu cầu đăng nhập' });
      else if (!msg.password) return send(ws, { t: 'error', code: 'need-password', msg: 'Nhập mật khẩu của máy' });
      else mode = 'password';

      const sid = rid(9);
      const s = {
        sid, deviceId, agentWs: a.ws, viewerWs: ws, state: 'pending', user: user ? user.username : '', ip, startedAt: now(),
        timer: setTimeout(() => {
          send(ws, { t: 'error', code: 'timeout', msg: 'Máy không phản hồi' });
          endSession(sid, 'timeout');
        }, 15000),
      };
      sessions.set(sid, s);
      mySessions.add(sid);
      send(ws, { t: 'connecting', sid, iceServers: iceServers(`v-${sid}`) });
      send(a.ws, {
        t: 'session', sid, mode,
        password: mode === 'password' ? String(msg.password) : undefined,
        viewer: { user: user ? user.displayName : 'Khách', ip },
        iceServers: iceServers(`a-${sid}`),
      });
      return;
    }

    const s = sessions.get(msg.sid);
    if (!s || s.viewerWs !== ws) return;
    if (msg.t === 'signal' && s.state === 'active') send(s.agentWs, { t: 'signal', sid: s.sid, data: msg.data });
    else if (msg.t === 'disconnect') endSession(s.sid, 'viewer-closed', 'viewer');
  });

  ws.on('close', () => {
    for (const sid of mySessions) if (sessions.has(sid)) endSession(sid, 'viewer-closed', 'viewer');
  });
});

server.listen(cfg.PORT, cfg.HOST, () => {
  log(`C4 Remote server v${VERSION} chạy tại http://${cfg.HOST}:${cfg.PORT}`);
  log(`  TURN: ${cfg.TURN_HOST && cfg.TURN_SECRET ? cfg.TURN_HOST + ':' + cfg.TURN_PORT : 'CHƯA cấu hình (chỉ P2P/STUN)'}`);
  log(`  Khách (ID+mật khẩu không đăng nhập): ${cfg.ALLOW_GUEST ? 'cho phép' : 'tắt'}`);
  if (!Object.keys(users.data.users).length) log('  ⚠ Chưa có tài khoản. Tạo admin: node cli.js adduser admin --admin');
});

function shutdown() {
  users.flush();
  devices.flush();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = server;
