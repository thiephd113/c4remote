'use strict';
/*
 * C4 Remote Agent (Electron)
 *  - Kết nối WebSocket tới server, giữ ID máy
 *  - Khi có phiên: cửa sổ ẩn (capture.html) quay màn hình + WebRTC
 *  - Process chính: giả lập chuột/phím (nut-js), đồng bộ clipboard, tray, tự chạy cùng hệ thống
 */
const os = require('os');
const path = require('path');
const {
  app, BrowserWindow, Tray, Menu, ipcMain, desktopCapturer, screen, clipboard,
  Notification, nativeImage, shell, systemPreferences, powerSaveBlocker,
} = require('electron');
const WebSocket = require('ws');
const config = require('./config');

const VERSION = app.getVersion();
const isMac = process.platform === 'darwin';
const startHidden = process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAsHidden;

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// Quay màn hình ổn định khi cửa sổ ẩn
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('force-fieldtrials', 'WebRTC-H264HighProfile/Enabled/');

let input = null; // nạp sau khi app ready (cần module screen)
let tray = null;
let uiWin = null;
let capWin = null;
let capReady = null;
let ws = null;
let wsState = 'offline'; // offline | connecting | online | error
let wsError = '';
let reconnectDelay = 1000;
let reconnectTimer = null;
let psbId = null;
const sessions = new Map(); // sid -> { viewer, displayId, startedAt }

// ------------------------------------------------------------------ cửa sổ
function createCaptureWindow() {
  capWin = new BrowserWindow({
    show: false,
    width: 400,
    height: 300,
    webPreferences: {
      preload: path.join(__dirname, 'preload-capture.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  capReady = new Promise((resolve) => capWin.webContents.once('did-finish-load', resolve));
  capWin.loadFile(path.join(__dirname, 'capture.html'));
  capWin.on('closed', () => (capWin = null));
}

function showUi() {
  if (uiWin) {
    uiWin.show();
    uiWin.focus();
    return;
  }
  if (isMac && app.dock) app.dock.show();
  uiWin = new BrowserWindow({
    width: 420,
    height: 620,
    resizable: false,
    maximizable: false,
    title: 'C4 Remote',
    backgroundColor: '#0e1013',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: { preload: path.join(__dirname, 'preload-ui.js'), contextIsolation: true, nodeIntegration: false },
  });
  uiWin.loadFile(path.join(__dirname, 'ui.html'));
  uiWin.on('closed', () => {
    uiWin = null;
    if (isMac && app.dock) app.dock.hide();
  });
}

function pushState() {
  if (uiWin && !uiWin.isDestroyed()) uiWin.webContents.send('state', getState());
  updateTray();
}

function getState() {
  const c = config.get();
  return {
    version: VERSION,
    deviceId: c.deviceId,
    password: config.getPassword(),
    server: c.server,
    agentKey: c.agentKey,
    autostart: c.autostart,
    allowGuest: c.allowGuest,
    hostname: os.hostname(),
    wsState,
    wsError,
    platform: process.platform,
    perms: permissions(),
    sessions: [...sessions.entries()].map(([sid, s]) => ({ sid, viewer: s.viewer, startedAt: s.startedAt })),
  };
}

function permissions() {
  if (!isMac) return null;
  return {
    screen: systemPreferences.getMediaAccessStatus('screen'), // granted | denied | not-determined
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
  };
}

// ------------------------------------------------------------------ tray
function trayImage(active) {
  const file = active ? 'tray-active.png' : 'tray.png';
  const img = nativeImage.createFromPath(path.join(__dirname, '..', 'assets', file));
  return isMac ? img.resize({ width: 18, height: 18 }) : img;
}

function updateTray() {
  if (!tray) return;
  const c = config.get();
  const n = sessions.size;
  tray.setImage(trayImage(n > 0));
  const status = { online: 'Online', connecting: 'Đang kết nối…', offline: 'Offline', error: 'Lỗi' }[wsState];
  tray.setToolTip(`C4 Remote · ID ${fmtId(c.deviceId) || '—'} · ${status}${n ? ` · ${n} người đang điều khiển` : ''}`);
  const menu = Menu.buildFromTemplate([
    { label: `ID: ${fmtId(c.deviceId) || '—'}`, enabled: false },
    { label: status, enabled: false },
    { type: 'separator' },
    { label: 'Mở C4 Remote', click: showUi },
    ...(n ? [{ label: `Ngắt ${n} phiên đang điều khiển`, click: () => endAllSessions('host-disconnect') }] : []),
    { type: 'separator' },
    { label: 'Thoát', click: () => { app.isQuitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu);
}

const fmtId = (id) => String(id || '').replace(/(\d{3})(?=\d)/g, '$1 ');

// ------------------------------------------------------------------ signaling
function connectServer() {
  clearTimeout(reconnectTimer);
  if (ws) {
    ws.removeAllListeners();
    try { ws.terminate(); } catch { /* */ }
  }
  const c = config.get();
  let url = (c.server || '').trim().replace(/\/+$/, '');
  if (!/^wss?:\/\//.test(url)) url = url.replace(/^https?:\/\//, (m) => (m === 'https://' ? 'wss://' : 'ws://'));
  if (!/^wss?:\/\//.test(url)) url = 'wss://' + url;
  wsState = 'connecting';
  wsError = '';
  pushState();
  ws = new WebSocket(`${url}/ws/agent`, { handshakeTimeout: 10000 });

  ws.on('open', () => {
    reconnectDelay = 1000;
    sendWs({
      t: 'hello', deviceId: c.deviceId, secret: c.secret, agentKey: c.agentKey,
      hostname: os.hostname(), os: osLabel(), version: VERSION,
    });
  });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    onServerMessage(m).catch((e) => console.error('[ws]', e));
  });

  ws.on('error', (e) => {
    wsError = e.message;
  });

  ws.on('close', (code, reason) => {
    wsState = code === 4003 ? 'error' : 'offline';
    if (code === 4003) wsError = 'Server từ chối: sai Agent key';
    endAllSessions('agent-offline', false);
    pushState();
    reconnectTimer = setTimeout(connectServer, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
  });

  // giữ kết nối qua NAT/proxy
  const ping = setInterval(() => sendWs({ t: 'ping' }), 20000);
  ws.once('close', () => clearInterval(ping));
}

function osLabel() {
  if (process.platform === 'win32') {
    const build = parseInt(os.release().split('.')[2] || '0', 10);
    return build >= 22000 ? 'Windows 11' : 'Windows 10';
  }
  if (isMac) return `macOS ${process.getSystemVersion ? process.getSystemVersion() : os.release()}`;
  return `${os.type()} ${os.release()}`;
}

function sendWs(o) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o));
}

async function onServerMessage(m) {
  switch (m.t) {
    case 'welcome':
      if (m.secret || m.deviceId !== config.get().deviceId) {
        config.set({ deviceId: m.deviceId, ...(m.secret ? { secret: m.secret } : {}) });
      }
      wsState = 'online';
      wsError = '';
      pushState();
      break;
    case 'error':
      wsError = m.msg || m.code;
      pushState();
      break;
    case 'verify':
      sendWs({ t: 'verify-result', reqId: m.reqId, ok: config.checkPassword(m.password) });
      break;
    case 'session':
      await onSessionRequest(m);
      break;
    case 'signal':
      if (sessions.has(m.sid)) capSend('signal', { sid: m.sid, data: m.data });
      break;
    case 'session-end':
      stopSession(m.sid, false);
      break;
  }
}

async function onSessionRequest(m) {
  const c = config.get();
  if (m.mode === 'password') {
    if (!c.allowGuest) return sendWs({ t: 'session-reject', sid: m.sid, reason: 'denied' });
    if (!config.checkPassword(m.password)) return sendWs({ t: 'session-reject', sid: m.sid, reason: 'bad-password' });
  } else if (m.mode !== 'trusted') {
    return sendWs({ t: 'session-reject', sid: m.sid, reason: 'denied' });
  }
  if (sessions.size >= 4) return sendWs({ t: 'session-reject', sid: m.sid, reason: 'busy' });

  if (!capWin) createCaptureWindow();
  await capReady;
  const displays = await listDisplays();
  const primary = displays.find((d) => d.primary) || displays[0];
  sessions.set(m.sid, { viewer: m.viewer || {}, displayId: primary ? primary.id : null, startedAt: Date.now() });
  if (psbId === null) psbId = powerSaveBlocker.start('prevent-display-sleep');
  capSend('start', { sid: m.sid, iceServers: m.iceServers || [], displays, displayId: primary && primary.id });
  sendWs({ t: 'session-accept', sid: m.sid, displays: displays.map(({ sourceId, ...d }) => d) });
  startClipboardWatch();
  notify(`${(m.viewer && m.viewer.user) || 'Ai đó'} đang điều khiển máy này`, `IP ${(m.viewer && m.viewer.ip) || '?'} · Ngắt từ biểu tượng C4 Remote ở khay hệ thống`);
  pushState();
}

function stopSession(sid, notifyServer = true, reason = 'host-disconnect') {
  if (!sessions.has(sid)) return;
  sessions.delete(sid);
  capSend('stop', { sid });
  if (input) input.releaseSession(sid);
  if (notifyServer) sendWs({ t: 'session-end', sid, reason });
  if (!sessions.size) {
    stopClipboardWatch();
    if (psbId !== null) {
      powerSaveBlocker.stop(psbId);
      psbId = null;
    }
  }
  pushState();
}

function endAllSessions(reason, notifyServer = true) {
  for (const sid of [...sessions.keys()]) stopSession(sid, notifyServer, reason);
}

function notify(title, body) {
  if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
}

// ------------------------------------------------------------------ màn hình
async function listDisplays() {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  const displays = screen.getAllDisplays();
  const primaryId = screen.getPrimaryDisplay().id;
  return displays
    .map((d, i) => {
      const src = sources.find((s) => s.display_id && String(s.display_id) === String(d.id)) || sources[i];
      return src && {
        id: String(d.id),
        sourceId: src.id,
        primary: d.id === primaryId,
        width: Math.round(d.size.width * d.scaleFactor),
        height: Math.round(d.size.height * d.scaleFactor),
        scaleFactor: d.scaleFactor,
      };
    })
    .filter(Boolean);
}

// ------------------------------------------------------------------ clipboard
let clipTimer = null;
let lastClip = '';
function startClipboardWatch() {
  if (clipTimer) return;
  lastClip = clipboard.readText();
  clipTimer = setInterval(() => {
    const t = clipboard.readText();
    if (t && t !== lastClip) {
      lastClip = t;
      capSend('clip', { text: t.slice(0, 1_000_000) });
    }
  }, 700);
}
function stopClipboardWatch() {
  clearInterval(clipTimer);
  clipTimer = null;
}

// ------------------------------------------------------------------ IPC
function capSend(ch, data) {
  if (capWin && !capWin.isDestroyed()) capWin.webContents.send(ch, data);
}

ipcMain.handle('cap:displays', () => listDisplays());
ipcMain.on('cap:signal', (_e, { sid, data }) => sessions.has(sid) && sendWs({ t: 'signal', sid, data }));
ipcMain.on('cap:input', (_e, { sid, msg }) => {
  const s = sessions.get(sid);
  if (!s || !input) return;
  if (msg.t === 'clip') {
    const text = String(msg.text || '');
    lastClip = text;
    clipboard.writeText(text);
    return;
  }
  input.handle(sid, s.displayId, msg);
});
ipcMain.on('cap:display-changed', (_e, { sid, displayId }) => {
  const s = sessions.get(sid);
  if (s) s.displayId = displayId;
});
ipcMain.on('cap:ended', (_e, { sid, reason }) => stopSession(sid, true, reason || 'peer-closed'));
ipcMain.on('cap:log', (_e, ...a) => console.log('[capture]', ...a));

ipcMain.handle('ui:state', () => getState());
ipcMain.handle('ui:set-password', (_e, pw) => {
  pw = String(pw || '').trim();
  if (pw.length < 6) throw new Error('Mật khẩu tối thiểu 6 ký tự');
  config.setPassword(pw);
  pushState();
  return true;
});
ipcMain.handle('ui:regen-password', () => {
  config.setPassword(config.randomPassword());
  pushState();
  return true;
});
ipcMain.handle('ui:set-server', (_e, { server, agentKey }) => {
  config.set({ server: String(server || '').trim(), agentKey: String(agentKey || '').trim() });
  connectServer();
  return true;
});
ipcMain.handle('ui:set-autostart', (_e, on) => {
  config.set({ autostart: !!on });
  applyAutostart();
  pushState();
  return true;
});
ipcMain.handle('ui:set-allow-guest', (_e, on) => {
  config.set({ allowGuest: !!on });
  pushState();
  return true;
});
ipcMain.handle('ui:end-session', (_e, sid) => stopSession(sid, true));
ipcMain.handle('ui:copy', (_e, text) => clipboard.writeText(String(text)));
ipcMain.handle('ui:open-perm', (_e, kind) => {
  if (!isMac) return;
  if (kind === 'accessibility') {
    systemPreferences.isTrustedAccessibilityClient(true);
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility');
  } else {
    // Gọi thử để macOS thêm app vào danh sách Screen Recording
    desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');
  }
});

function applyAutostart() {
  const on = !!config.get().autostart;
  if (!app.isPackaged) return; // khi chạy dev không đăng ký
  app.setLoginItemSettings({ openAtLogin: on, openAsHidden: true, args: ['--hidden'] });
}

// ------------------------------------------------------------------ khởi động
app.on('second-instance', showUi);
app.on('window-all-closed', (e) => e.preventDefault()); // chạy nền ở khay hệ thống
app.on('before-quit', () => {
  app.isQuitting = true;
  endAllSessions('agent-quit');
});

app.whenReady().then(() => {
  if (isMac && app.dock) app.dock.hide();
  config.load();
  input = require('./input');
  tray = new Tray(trayImage(false));
  tray.on('click', showUi);
  tray.on('double-click', showUi);
  updateTray();
  applyAutostart();
  createCaptureWindow();
  connectServer();
  if (!startHidden) showUi();
  screen.on('display-added', () => pushState());
  screen.on('display-removed', () => pushState());
  // macOS: hỏi quyền Accessibility ngay lần đầu
  if (isMac && !systemPreferences.isTrustedAccessibilityClient(false)) showUi();
});
