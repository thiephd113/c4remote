'use strict';
// Test signaling end-to-end: chạy server thật, giả lập agent + viewer bằng WebSocket
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');
const WebSocket = require('ws');

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${PORT}`;
const WSB = `ws://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'c4r-'));
const AGENT_PW = 'pass1234';

const srv = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'index.js')], {
  env: { ...process.env, PORT, HOST: '127.0.0.1', DATA_DIR: DATA, AGENT_KEY: 'k3y', TURN_HOST: 'turn.test', TURN_SECRET: 'sec', MAX_FAILS: '3', TRUST_PROXY: 'true' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvLog = '';
srv.stdout.on('data', (d) => (srvLog += d));
srv.stderr.on('data', (d) => (srvLog += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
async function step(name, fn) {
  await fn();
  passed++;
  console.log('  ✓', name);
}

async function http(method, p, body, cookie, headers = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, setCookie: res.headers.get('set-cookie') };
}

// Client WS có hàng đợi message để await theo loại
function client(url, headers) {
  const ws = new WebSocket(url, { headers });
  const queue = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    const i = waiters.findIndex((w) => w.pred(m));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m);
    else queue.push(m);
  });
  const opened = new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  return {
    ws,
    opened,
    send: (o) => ws.send(JSON.stringify(o)),
    next(pred, ms = 3000) {
      if (typeof pred === 'string') { const t = pred; pred = (m) => m.t === t; }
      const i = queue.findIndex(pred);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const w = { pred, resolve };
        waiters.push(w);
        setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); reject(new Error('timeout chờ message')); } }, ms);
      });
    },
    close: () => ws.close(),
  };
}

// Agent giả: tự trả lời verify / session theo mật khẩu
function fakeAgent(ident = {}) {
  const a = client(`${WSB}/ws/agent`);
  a.opened.then(() => a.send({ t: 'hello', agentKey: 'k3y', hostname: 'PC-TEST', os: 'Windows 11', version: '1.0.0', ...ident }));
  a.ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.t === 'verify') a.send({ t: 'verify-result', reqId: m.reqId, ok: m.password === AGENT_PW });
    if (m.t === 'session') {
      a.lastSession = m;
      if (m.mode === 'trusted' || m.password === AGENT_PW) a.send({ t: 'session-accept', sid: m.sid, displays: [{ id: '1', primary: true, width: 1920, height: 1080 }] });
      else a.send({ t: 'session-reject', sid: m.sid, reason: 'bad-password' });
    }
  });
  return a;
}

(async () => {
  for (let i = 0; i < 50; i++) {
    try { await fetch(BASE + '/healthz'); break; } catch { await sleep(100); }
  }
  console.log('E2E C4 Remote server');

  let cookie;
  await step('trang chủ + viewer + static trả về 200', async () => {
    for (const p of ['/', '/c/123456789', '/js/viewer.js', '/js/app.js', '/css/style.css', '/favicon.svg']) {
      const r = await fetch(BASE + p);
      assert.strictEqual(r.status, 200, p);
    }
    assert.strictEqual((await fetch(BASE + '/../package.json')).status, 404);
  });

  await step('setup admin lần đầu + đăng nhập', async () => {
    assert.strictEqual((await http('GET', '/api/config')).data.needSetup, true);
    assert.strictEqual((await http('POST', '/api/setup', { username: 'admin', password: 'adminpass1' })).status, 200);
    assert.strictEqual((await http('POST', '/api/setup', { username: 'x', password: 'adminpass1' })).status, 403);
    assert.strictEqual((await http('POST', '/api/login', { username: 'admin', password: 'sai' })).status, 401);
    const r = await http('POST', '/api/login', { username: 'admin', password: 'adminpass1' });
    assert.strictEqual(r.status, 200);
    cookie = r.setCookie.split(';')[0];
    assert.strictEqual((await http('GET', '/api/me', null, cookie)).data.user.username, 'admin');
    assert.strictEqual((await http('GET', '/api/devices')).status, 401);
  });

  await step('agent sai AGENT_KEY bị từ chối', async () => {
    const bad = client(`${WSB}/ws/agent`);
    await bad.opened;
    bad.send({ t: 'hello', agentKey: 'nope', hostname: 'x' });
    const m = await bad.next('error');
    assert.strictEqual(m.code, 'bad-agent-key');
    bad.close();
  });

  let agent = fakeAgent();
  const welcome = await agent.next('welcome');
  const deviceId = welcome.deviceId;
  const secret = welcome.secret;
  await step(`agent đăng ký, được cấp ID 9 số (${deviceId})`, async () => {
    assert.match(deviceId, /^\d{9}$/);
    assert.ok(secret && secret.length > 20);
  });

  await step('agent kết nối lại giữ nguyên ID; secret sai -> cấp ID mới', async () => {
    agent.close();
    await sleep(150);
    agent = fakeAgent({ deviceId, secret });
    const w = await agent.next('welcome');
    assert.strictEqual(w.deviceId, deviceId);
    assert.strictEqual(w.secret, null);
    const imp = fakeAgent({ deviceId, secret: 'gia-mao' });
    const w2 = await imp.next('welcome');
    assert.notStrictEqual(w2.deviceId, deviceId);
    imp.close();
  });

  await step('khách: thiếu mật khẩu / sai mật khẩu bị chặn', async () => {
    const v = client(`${WSB}/ws/viewer`);
    await v.opened;
    v.send({ t: 'connect', deviceId });
    assert.strictEqual((await v.next('error')).code, 'need-password');
    v.send({ t: 'connect', deviceId, password: 'sai' });
    assert.strictEqual((await v.next('error')).code, 'bad-password');
    v.send({ t: 'connect', deviceId: '999999999', password: 'x' });
    assert.strictEqual((await v.next('error')).code, 'not-found');
    v.close();
  });

  let sid;
  await step('khách: đúng mật khẩu -> accepted + TURN credential + relay signal 2 chiều', async () => {
    const v = client(`${WSB}/ws/viewer`);
    await v.opened;
    v.send({ t: 'connect', deviceId: fmt(deviceId), password: AGENT_PW });
    const c = await v.next('connecting');
    sid = c.sid;
    const turn = c.iceServers.find((s) => s.username);
    assert.ok(turn && turn.credential && String(turn.urls).includes('turn.test'));
    const acc = await v.next('accepted');
    assert.strictEqual(acc.hostname, 'PC-TEST');
    assert.strictEqual(acc.displays.length, 1);
    assert.strictEqual(agent.lastSession.mode, 'password');
    agent.send({ t: 'signal', sid, data: { type: 'offer', sdp: 'v=0 fake' } });
    assert.strictEqual((await v.next('signal')).data.type, 'offer');
    v.send({ t: 'signal', sid, data: { type: 'answer', sdp: 'v=0 ans' } });
    assert.strictEqual((await agent.next((m) => m.t === 'signal' && m.data.type === 'answer')).sid, sid);
    // viewer khác không chen được vào sid
    const intruder = client(`${WSB}/ws/viewer`);
    await intruder.opened;
    intruder.send({ t: 'signal', sid, data: { candidate: 'x' } });
    await assert.rejects(agent.next((m) => m.t === 'signal' && m.data.candidate === 'x', 400));
    intruder.close();
    // viewer đóng -> agent nhận session-end
    v.close();
    assert.strictEqual((await agent.next('session-end')).sid, sid);
  });

  await step('máy có AGENT_KEY tự vào danh sách team; xoá thì không tự thêm lại', async () => {
    let list = (await http('GET', '/api/devices', null, cookie)).data.devices;
    assert.ok(list.some((d) => d.id === deviceId && d.claimedBy === 'tự động'));
    await http('DELETE', `/api/devices/${deviceId}`, null, cookie);
    agent.close(); await sleep(150);
    agent = fakeAgent({ deviceId, secret }); await agent.next('welcome');
    list = (await http('GET', '/api/devices', null, cookie)).data.devices;
    assert.ok(!list.some((d) => d.id === deviceId));
  });

  await step('thêm máy vào danh sách team (claim) + danh sách online', async () => {
    assert.strictEqual((await http('POST', '/api/devices/claim', { id: deviceId, password: 'sai' }, cookie)).status, 400);
    const r = await http('POST', '/api/devices/claim', { id: deviceId, password: AGENT_PW, name: 'PC vMix 1' }, cookie);
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    const list = (await http('GET', '/api/devices', null, cookie)).data.devices;
    assert.strictEqual(list.filter((d) => d.id === deviceId).length, 1);
    const me1 = list.find((d) => d.id === deviceId);
    assert.strictEqual(me1.name, 'PC vMix 1');
    assert.strictEqual(me1.online, true);
    const p = await http('PATCH', `/api/devices/${deviceId}`, { note: 'phòng live 2' }, cookie);
    assert.strictEqual(p.data.device.note, 'phòng live 2');
  });

  await step('người trong team: kết nối không cần mật khẩu (trusted)', async () => {
    const v = client(`${WSB}/ws/viewer`, { Cookie: cookie });
    await v.opened;
    v.send({ t: 'connect', deviceId });
    await v.next('accepted');
    assert.strictEqual(agent.lastSession.mode, 'trusted');
    assert.strictEqual(agent.lastSession.viewer.user, 'admin');
    // agent ngắt -> viewer nhận session-end
    agent.send({ t: 'session-end', sid: agent.lastSession.sid, reason: 'host-disconnect' });
    assert.strictEqual((await v.next('session-end')).reason, 'host-disconnect');
    v.close();
  });

  await step('agent offline -> viewer đang xem nhận session-end, danh sách báo offline', async () => {
    const v = client(`${WSB}/ws/viewer`, { Cookie: cookie });
    await v.opened;
    v.send({ t: 'connect', deviceId });
    await v.next('accepted');
    agent.close();
    assert.strictEqual((await v.next('session-end')).reason, 'agent-offline');
    v.close();
    await sleep(100);
    const list = (await http('GET', '/api/devices', null, cookie)).data.devices;
    assert.strictEqual(list.find((d) => d.id === deviceId).online, false);
  });

  await step('chống dò mật khẩu: sai 3 lần -> khoá', async () => {
    agent = fakeAgent({ deviceId, secret });
    await agent.next('welcome');
    const v = client(`${WSB}/ws/viewer`, { 'X-Forwarded-For': '203.0.113.9' });
    await v.opened;
    for (let i = 0; i < 3; i++) {
      v.send({ t: 'connect', deviceId, password: 'sai' + i });
      assert.strictEqual((await v.next('error')).code, 'bad-password');
    }
    v.send({ t: 'connect', deviceId, password: AGENT_PW });
    assert.strictEqual((await v.next('error')).code, 'locked');
    v.close();
    // IP khác vẫn vào được
    const v2 = client(`${WSB}/ws/viewer`, { 'X-Forwarded-For': '203.0.113.10' });
    await v2.opened;
    v2.send({ t: 'connect', deviceId, password: AGENT_PW });
    await v2.next('accepted');
    v2.close();
  });

  await step('quản lý người dùng (admin) + đổi mật khẩu đăng xuất phiên cũ', async () => {
    assert.strictEqual((await http('POST', '/api/users', { username: 'thiep', password: 'thiep12345', role: 'user' }, cookie)).status, 200);
    const users = (await http('GET', '/api/users', null, cookie)).data.users;
    assert.strictEqual(users.length, 2);
    const r = await http('POST', '/api/login', { username: 'thiep', password: 'thiep12345' });
    const c2 = r.setCookie.split(';')[0];
    assert.strictEqual((await http('GET', '/api/users', null, c2)).status, 403);
    assert.ok((await http('GET', '/api/devices', null, c2)).data.devices.length >= 1);
    await http('POST', '/api/me/password', { oldPassword: 'thiep12345', newPassword: 'moi1234567' }, c2);
    assert.strictEqual((await http('GET', '/api/devices', null, c2)).status, 401);
  });

  agent.close();
  console.log(`\n${passed} bước đều đạt.`);
  srv.kill();
  await sleep(300);
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exit(0);
})().catch((e) => {
  console.error('\n✗ FAIL:', e.stack || e);
  console.error('--- server log ---\n' + srvLog);
  srv.kill();
  process.exit(1);
});

function fmt(id) {
  return id.replace(/(\d{3})(?=\d)/g, '$1 ');
}
