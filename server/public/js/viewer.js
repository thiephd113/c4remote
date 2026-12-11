'use strict';
/*
 * Viewer: nhận video màn hình qua WebRTC, gửi chuột/phím/clipboard qua DataChannel "c".
 * Giao thức DataChannel (JSON):
 *  viewer -> agent: mm{x,y} md{b} mu{b} wh{dx,dy} kd{code} ku{code} text{s} clip{text} display{id} quality{q} releaseAll
 *  agent -> viewer: displays{list,current} clip{text} info{...}
 */
const deviceId = cleanId((location.pathname.match(/^\/c\/(\d+)/) || [])[1] || new URLSearchParams(location.search).get('id') || '');
const video = $('#video');
const stage = $('#stage');

let ws = null;
let pc = null;
let dc = null;
let sid = null;
let iceServers = [];
let hostOs = '';
let connected = false;
let pendingCandidates = [];
let password = takePassword();
let lastClipSent = '';
let pendingClipFromRemote = null;
let statsTimer = null;
let lastBytes = 0;
let lastStatsTs = 0;
const pressed = new Set();
const isMacViewer = /Mac|iPhone|iPad/.test(navigator.platform) || /Mac OS/.test(navigator.userAgent);
const isTouchDevice = matchMedia('(pointer: coarse)').matches;

function takePassword() {
  try {
    const raw = localStorage.getItem(`c4r_pw_${deviceId}`);
    localStorage.removeItem(`c4r_pw_${deviceId}`);
    if (!raw) return '';
    const o = JSON.parse(raw);
    return o.exp > Date.now() ? o.p : '';
  } catch {
    return '';
  }
}

// ------------------------------------------------------------ overlay
function overlay(state, title = '', msg = '') {
  const ov = $('#ov');
  if (state === 'hide') {
    ov.classList.add('hidden');
    return;
  }
  ov.classList.remove('hidden');
  $('#ovSpin').classList.toggle('hidden', state !== 'loading');
  $('#ovPwForm').classList.toggle('hidden', state !== 'password');
  $('#ovActions').classList.toggle('hidden', state !== 'error');
  $('#ovTitle').textContent = title;
  $('#ovMsg').textContent = msg;
  if (state === 'password') setTimeout(() => $('#ovPw').focus(), 50);
}

// ------------------------------------------------------------ kết nối
function connect() {
  cleanup();
  if (!deviceId) return overlay('error', 'Thiếu ID máy', '');
  document.title = `C4 Remote · ${fmtId(deviceId)}`;
  overlay('loading', 'Đang kết nối…', `Máy ${fmtId(deviceId)}`);
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws/viewer`);
  ws.onopen = () => wsSend({ t: 'connect', deviceId, password: password || undefined });
  ws.onmessage = (ev) => onWsMessage(JSON.parse(ev.data));
  ws.onclose = () => {
    if (!connected) return;
    // Mất signaling nhưng P2P vẫn có thể sống; chỉ báo khi PC cũng chết
    if (!pc || pc.connectionState === 'failed' || pc.connectionState === 'closed') showEnded('Mất kết nối tới server');
  };
}

function wsSend(o) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(o));
}

async function onWsMessage(m) {
  switch (m.t) {
    case 'connecting':
      sid = m.sid;
      iceServers = m.iceServers || [];
      overlay('loading', 'Đang chờ máy chấp nhận…', `Máy ${fmtId(deviceId)}`);
      break;
    case 'accepted':
      hostOs = m.os || '';
      $('#tTitle').textContent = m.hostname || fmtId(deviceId);
      document.title = `${m.hostname || fmtId(deviceId)} · C4 Remote`;
      $('#cSwapMeta').checked = isMacViewer && /win/i.test(hostOs);
      setupPeer();
      overlay('loading', 'Đang thiết lập luồng hình…', '');
      break;
    case 'signal':
      await onSignal(m.data);
      break;
    case 'error':
      if (m.code === 'need-password' || m.code === 'bad-password') {
        cleanup(false);
        overlay('password', m.code === 'bad-password' ? 'Sai mật khẩu' : 'Nhập mật khẩu máy', `Máy ${fmtId(deviceId)}`);
      } else if (m.code === 'login-required') {
        overlay('error', 'Cần đăng nhập', m.msg);
      } else {
        overlay('error', 'Không kết nối được', m.msg || m.code);
      }
      break;
    case 'session-end':
      if (!pc && !connected) break; // lỗi đã được hiển thị trước đó
      if (m.reason !== 'rejected') showEnded(m.reason === 'agent-offline' ? 'Máy đã offline' : 'Phiên đã kết thúc');
      break;
  }
}

function setupPeer() {
  pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  pc.onicecandidate = (e) => e.candidate && wsSend({ t: 'signal', sid, data: { candidate: e.candidate.toJSON() } });
  pc.ontrack = (e) => {
    video.srcObject = e.streams[0] || new MediaStream([e.track]);
    video.play().catch(() => {});
  };
  pc.ondatachannel = (e) => {
    dc = e.channel;
    dc.onopen = () => {
      const q = localStorage.getItem('c4r_quality');
      if (q) {
        $('#sQuality').value = q;
        dcSend({ t: 'quality', q });
      }
    };
    dc.onmessage = (ev) => onDcMessage(JSON.parse(ev.data));
    dc.onclose = () => connected && showEnded('Kênh điều khiển đã đóng');
  };
  pc.onconnectionstatechange = () => {
    const s = pc.connectionState;
    if (s === 'failed') showEnded('Không thiết lập được kết nối P2P/TURN (kiểm tra cấu hình TURN trên server)');
    if (s === 'disconnected') $('#tStats').textContent = 'Mất tín hiệu, đang thử lại…';
  };
}

async function onSignal(data) {
  if (!pc) return;
  if (data.type === 'offer') {
    await pc.setRemoteDescription(data);
    for (const c of pendingCandidates) await pc.addIceCandidate(c).catch(() => {});
    pendingCandidates = [];
    const ans = await pc.createAnswer();
    await pc.setLocalDescription(ans);
    wsSend({ t: 'signal', sid, data: { type: ans.type, sdp: ans.sdp } });
  } else if (data.candidate) {
    if (pc.remoteDescription) await pc.addIceCandidate(data.candidate).catch(() => {});
    else pendingCandidates.push(data.candidate);
  }
}

video.addEventListener('loadeddata', () => {
  if (connected) return;
  connected = true;
  overlay('hide');
  $('#bar').classList.remove('hidden');
  stage.focus();
  startStats();
});

function onDcMessage(m) {
  if (m.t === 'displays') {
    const sel = $('#sDisplay');
    sel.innerHTML = m.list.map((d, i) => `<option value="${esc(d.id)}">Màn ${i + 1}${d.primary ? ' (chính)' : ''} · ${d.width}×${d.height}</option>`).join('');
    sel.value = String(m.current);
    sel.classList.toggle('hidden', m.list.length < 2);
  } else if (m.t === 'clip') {
    writeLocalClipboard(m.text);
  }
}

function dcSend(o) {
  if (dc && dc.readyState === 'open') dc.send(JSON.stringify(o));
}

function showEnded(msg) {
  const was = connected;
  cleanup();
  overlay('error', was ? 'Đã ngắt kết nối' : 'Không kết nối được', msg);
}

function cleanup(closeWs = true) {
  releaseAll();
  connected = false;
  clearInterval(statsTimer);
  if (dc) try { dc.close(); } catch { /* */ }
  if (pc) try { pc.close(); } catch { /* */ }
  dc = pc = null;
  pendingCandidates = [];
  video.srcObject = null;
  $('#bar').classList.add('hidden');
  $('#keysMenu').classList.add('hidden');
  if (closeWs && ws) {
    wsSend({ t: 'disconnect', sid });
    ws.onclose = null;
    try { ws.close(); } catch { /* */ }
    ws = null;
  }
}

$('#ovPwForm').addEventListener('submit', (e) => {
  e.preventDefault();
  password = $('#ovPw').value;
  $('#ovPw').value = '';
  if (ws && ws.readyState === 1) {
    overlay('loading', 'Đang kết nối…', '');
    wsSend({ t: 'connect', deviceId, password });
  } else connect();
});
$('#ovRetry').onclick = () => connect();

// ------------------------------------------------------------ toạ độ
function norm(clientX, clientY) {
  const r = video.getBoundingClientRect();
  const vw = video.videoWidth || r.width;
  const vh = video.videoHeight || r.height;
  const s = Math.min(r.width / vw, r.height / vh);
  const cw = vw * s;
  const ch = vh * s;
  const ox = r.left + (r.width - cw) / 2;
  const oy = r.top + (r.height - ch) / 2;
  const x = Math.min(1, Math.max(0, (clientX - ox) / cw));
  const y = Math.min(1, Math.max(0, (clientY - oy) / ch));
  return { x: Math.round(x * 100000) / 100000, y: Math.round(y * 100000) / 100000 };
}

// ------------------------------------------------------------ chuột
let pendingMove = null;
function queueMove(cx, cy) {
  pendingMove = norm(cx, cy);
  if (queueMove.raf) return;
  queueMove.raf = requestAnimationFrame(() => {
    queueMove.raf = 0;
    if (pendingMove) dcSend({ t: 'mm', ...pendingMove });
    pendingMove = null;
  });
}
function flushMove(cx, cy) {
  pendingMove = null;
  dcSend({ t: 'mm', ...norm(cx, cy) });
}

const mouseButtons = new Set();
video.addEventListener('pointerdown', (e) => {
  if (!connected) return;
  stage.focus();
  if (e.pointerType === 'touch') return touchDown(e);
  e.preventDefault();
  video.setPointerCapture(e.pointerId);
  flushMove(e.clientX, e.clientY);
  mouseButtons.add(e.button);
  dcSend({ t: 'md', b: e.button });
  syncClipboardToRemote();
});
video.addEventListener('pointermove', (e) => {
  if (!connected) return;
  if (e.pointerType === 'touch') return touchMove(e);
  queueMove(e.clientX, e.clientY);
});
video.addEventListener('pointerup', (e) => {
  if (!connected) return;
  if (e.pointerType === 'touch') return touchUp(e);
  flushMove(e.clientX, e.clientY);
  mouseButtons.delete(e.button);
  dcSend({ t: 'mu', b: e.button });
});
video.addEventListener('pointercancel', (e) => e.pointerType === 'touch' && touchUp(e, true));
video.addEventListener('contextmenu', (e) => e.preventDefault());
stage.addEventListener(
  'wheel',
  (e) => {
    if (!connected) return;
    e.preventDefault();
    const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
    dcSend({ t: 'wh', dx: Math.round(e.deltaX * k), dy: Math.round(e.deltaY * k) });
  },
  { passive: false }
);

// ------------------------------------------------------------ cảm ứng (điện thoại / iPad)
// 1 ngón: chạm = click, kéo = kéo giữ chuột trái, giữ lâu = click phải. 2 ngón: cuộn.
const touches = new Map();
let tState = null;
function touchDown(e) {
  e.preventDefault();
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size === 1) {
    tState = { mode: 'tap', x0: e.clientX, y0: e.clientY, t0: Date.now(), lastY: e.clientY, lastX: e.clientX };
    tState.longTimer = setTimeout(() => {
      if (tState && tState.mode === 'tap') {
        tState.mode = 'done';
        flushMove(tState.x0, tState.y0);
        dcSend({ t: 'md', b: 2 });
        dcSend({ t: 'mu', b: 2 });
        navigator.vibrate && navigator.vibrate(20);
      }
    }, 600);
  } else if (touches.size === 2 && tState) {
    clearTimeout(tState.longTimer);
    if (tState.mode === 'drag') dcSend({ t: 'mu', b: 0 });
    const pts = [...touches.values()];
    tState = { mode: 'scroll', lastY: (pts[0].y + pts[1].y) / 2, lastX: (pts[0].x + pts[1].x) / 2 };
  }
}
function touchMove(e) {
  if (!touches.has(e.pointerId) || !tState) return;
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (tState.mode === 'scroll' && touches.size >= 2) {
    const pts = [...touches.values()];
    const y = (pts[0].y + pts[1].y) / 2;
    const x = (pts[0].x + pts[1].x) / 2;
    const dy = (tState.lastY - y) * 2;
    const dx = (tState.lastX - x) * 2;
    if (Math.abs(dy) > 6 || Math.abs(dx) > 6) {
      dcSend({ t: 'wh', dx: Math.round(dx), dy: Math.round(dy) });
      tState.lastY = y;
      tState.lastX = x;
    }
    return;
  }
  if (tState.mode === 'tap' && Math.hypot(e.clientX - tState.x0, e.clientY - tState.y0) > 10) {
    clearTimeout(tState.longTimer);
    tState.mode = 'drag';
    flushMove(tState.x0, tState.y0);
    dcSend({ t: 'md', b: 0 });
  }
  if (tState.mode === 'drag') queueMove(e.clientX, e.clientY);
}
function touchUp(e, cancel) {
  touches.delete(e.pointerId);
  if (!tState) return;
  clearTimeout(tState.longTimer);
  if (tState.mode === 'tap' && !cancel) {
    flushMove(tState.x0, tState.y0);
    dcSend({ t: 'md', b: 0 });
    dcSend({ t: 'mu', b: 0 });
  } else if (tState.mode === 'drag') {
    flushMove(e.clientX, e.clientY);
    dcSend({ t: 'mu', b: 0 });
  }
  if (touches.size === 0) tState = null;
}

// ------------------------------------------------------------ bàn phím
function mapCode(code) {
  if ($('#cSwapMeta').checked) {
    if (code === 'MetaLeft') return 'ControlLeft';
    if (code === 'MetaRight') return 'ControlRight';
  }
  return code;
}
function controlActive(e) {
  if (!connected) return false;
  const t = e.target;
  if (t === $('#kbdInput')) return false;
  if (t && t.closest && (t.closest('#bar') || t.closest('#keysMenu')) && /INPUT|SELECT/.test(t.tagName)) return false;
  return true;
}

let sendChain = Promise.resolve();
window.addEventListener('keydown', (e) => {
  if (!controlActive(e)) return;
  e.preventDefault();
  e.stopPropagation();
  const code = mapCode(e.code);
  if (!code || code === 'Unidentified') {
    if (e.key && e.key.length === 1) dcSend({ t: 'text', s: e.key });
    return;
  }
  const isPaste = code === 'KeyV' && (e.ctrlKey || e.metaKey);
  sendChain = sendChain.then(async () => {
    if (isPaste) await syncClipboardToRemote();
    pressed.add(code);
    dcSend({ t: 'kd', code });
  });
}, true);
window.addEventListener('keyup', (e) => {
  if (!controlActive(e)) return;
  e.preventDefault();
  const code = mapCode(e.code);
  if (!code || code === 'Unidentified') return;
  sendChain = sendChain.then(() => {
    pressed.delete(code);
    dcSend({ t: 'ku', code });
  });
  // macOS không phát keyup cho phím khác khi đang giữ ⌘ -> nhả hết khi nhả ⌘
  if (e.code === 'MetaLeft' || e.code === 'MetaRight') sendChain = sendChain.then(releaseAll);
}, true);

function releaseAll() {
  for (const code of pressed) dcSend({ t: 'ku', code });
  pressed.clear();
  for (const b of mouseButtons) dcSend({ t: 'mu', b });
  mouseButtons.clear();
}
window.addEventListener('blur', releaseAll);
document.addEventListener('visibilitychange', () => document.hidden && releaseAll());

function sendCombo(combo) {
  const keys = combo.split('+');
  for (const k of keys) dcSend({ t: 'kd', code: k });
  for (const k of [...keys].reverse()) dcSend({ t: 'ku', code: k });
}

// Bàn phím ảo trên điện thoại
const kbd = $('#kbdInput');
kbd.addEventListener('beforeinput', (e) => {
  if (!connected) return;
  e.preventDefault();
  if (e.inputType === 'insertText' || e.inputType === 'insertReplacementText') {
    if (e.data) dcSend({ t: 'text', s: e.data });
  } else if (e.inputType === 'deleteContentBackward') sendCombo('Backspace');
  else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') sendCombo('Enter');
});
kbd.addEventListener('keydown', (e) => {
  const special = { Enter: 'Enter', Backspace: 'Backspace', Tab: 'Tab', Escape: 'Escape', ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight' };
  if (special[e.key] && e.key !== 'Backspace') {
    e.preventDefault();
    sendCombo(special[e.key]);
  }
});

// ------------------------------------------------------------ clipboard
async function syncClipboardToRemote() {
  if (!navigator.clipboard || !navigator.clipboard.readText) return;
  try {
    const text = await navigator.clipboard.readText();
    if (text && text !== lastClipSent) {
      lastClipSent = text;
      dcSend({ t: 'clip', text: text.slice(0, 1_000_000) });
    }
  } catch {
    /* chưa cho phép đọc clipboard */
  }
}
async function writeLocalClipboard(text) {
  lastClipSent = text; // tránh gửi ngược lại
  try {
    await navigator.clipboard.writeText(text);
    toast('📋 Đã nhận clipboard từ máy remote', 1500);
  } catch {
    pendingClipFromRemote = text;
  }
}
window.addEventListener('focus', () => {
  if (pendingClipFromRemote != null) {
    const t = pendingClipFromRemote;
    pendingClipFromRemote = null;
    writeLocalClipboard(t);
  }
  if (connected) syncClipboardToRemote();
});

// ------------------------------------------------------------ thanh công cụ
$('#bPin').onclick = () => $('#bar').classList.toggle('collapsed');
$('#bClose').onclick = () => {
  cleanup();
  if (window.opener) window.close();
  location.href = '/';
};
$('#sDisplay').onchange = (e) => {
  dcSend({ t: 'display', id: e.target.value });
  stage.focus();
};
$('#sQuality').onchange = (e) => {
  localStorage.setItem('c4r_quality', e.target.value);
  dcSend({ t: 'quality', q: e.target.value });
  stage.focus();
};
$('#bScale').onclick = () => {
  const actual = stage.classList.toggle('actual');
  $('#bScale').textContent = actual ? '⤡ Kích thước thật' : '⤢ Vừa khung';
  stage.focus();
};
$('#bFull').onclick = async () => {
  if (document.fullscreenElement) return document.exitFullscreen();
  try {
    await document.documentElement.requestFullscreen();
    // Chrome/Edge: giữ được Esc, Alt+Tab, phím Win... khi toàn màn hình
    if (navigator.keyboard && navigator.keyboard.lock) await navigator.keyboard.lock();
  } catch { /* */ }
  stage.focus();
};
$('#bKeys').onclick = () => $('#keysMenu').classList.toggle('hidden');
$('#keysMenu').addEventListener('click', (e) => {
  const c = e.target.closest('button[data-combo]');
  if (!c) return;
  sendCombo(c.dataset.combo);
  $('#keysMenu').classList.add('hidden');
  stage.focus();
});
$('#bClip').onclick = async () => {
  lastClipSent = '';
  await syncClipboardToRemote();
  sendCombo(/mac|darwin/i.test(hostOs) ? 'MetaLeft+KeyV' : 'ControlLeft+KeyV');
  stage.focus();
};
if (isTouchDevice) {
  $('#bKbd').classList.remove('hidden');
  $('#bScale').classList.add('hidden');
}
$('#bKbd').onclick = () => kbd.focus();

// ------------------------------------------------------------ thống kê
function startStats() {
  clearInterval(statsTimer);
  lastBytes = 0;
  lastStatsTs = 0;
  statsTimer = setInterval(async () => {
    if (!pc) return;
    const stats = await pc.getStats();
    let fps = 0;
    let bytes = 0;
    let rtt = null;
    let relay = false;
    let w = 0;
    let h = 0;
    let codec = '';
    const byId = new Map();
    stats.forEach((r) => byId.set(r.id, r));
    stats.forEach((r) => {
      if (r.type === 'inbound-rtp' && r.kind === 'video') {
        fps = r.framesPerSecond || 0;
        bytes = r.bytesReceived || 0;
        w = r.frameWidth || 0;
        h = r.frameHeight || 0;
        const c = byId.get(r.codecId);
        if (c) codec = (c.mimeType || '').split('/')[1] || '';
      }
      if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') {
        rtt = r.currentRoundTripTime;
        const lc = byId.get(r.localCandidateId);
        const rc = byId.get(r.remoteCandidateId);
        relay = (lc && lc.candidateType === 'relay') || (rc && rc.candidateType === 'relay');
      }
    });
    const ts = performance.now();
    const kbps = lastStatsTs ? ((bytes - lastBytes) * 8) / (ts - lastStatsTs) : 0;
    lastBytes = bytes;
    lastStatsTs = ts;
    $('#tStats').textContent = `${w}×${h} · ${Math.round(fps)}fps · ${(kbps / 1000).toFixed(1)}Mbps · ${rtt != null ? Math.round(rtt * 1000) + 'ms' : '—'} · ${relay ? 'TURN' : 'P2P'}${codec ? ' · ' + codec : ''}`;
  }, 1000);
}

window.addEventListener('beforeunload', () => {
  releaseAll();
  wsSend({ t: 'disconnect', sid });
});

connect();
