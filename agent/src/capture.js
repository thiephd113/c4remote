'use strict';
/* Cửa sổ ẩn: quay màn hình + WebRTC cho từng phiên điều khiển */
const sessions = new Map(); // sid -> { pc, dc, stream, sender, displays, displayId, quality, ended }

const QUALITY = {
  low: { maxW: 1280, maxH: 720, fps: 15, bitrate: 1_500_000, hint: 'detail' },
  medium: { maxW: 1920, maxH: 1080, fps: 30, bitrate: 4_000_000, hint: 'detail' },
  high: { maxW: 0, maxH: 0, fps: 30, bitrate: 8_000_000, hint: 'detail' },
  ultra: { maxW: 0, maxH: 0, fps: 60, bitrate: 15_000_000, hint: 'motion' },
};

async function getStream(display, qName) {
  const q = QUALITY[qName] || QUALITY.medium;
  const maxW = q.maxW ? Math.min(q.maxW, display.width) : display.width;
  const maxH = q.maxH ? Math.min(q.maxH, display.height) : display.height;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: display.sourceId,
        maxWidth: maxW,
        maxHeight: maxH,
        maxFrameRate: q.fps,
        minFrameRate: 1,
      },
    },
  });
  const track = stream.getVideoTracks()[0];
  track.contentHint = q.hint;
  return stream;
}

async function applyEncoding(s) {
  const q = QUALITY[s.quality] || QUALITY.medium;
  const params = s.sender.getParameters();
  if (!params.encodings || !params.encodings.length) params.encodings = [{}];
  params.encodings[0].maxBitrate = q.bitrate;
  params.encodings[0].maxFramerate = q.fps;
  params.degradationPreference = q.hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
  try {
    await s.sender.setParameters(params);
  } catch (e) {
    agent.log('setParameters', e.message);
  }
}

function preferCodecs(transceiver) {
  if (!RTCRtpSender.getCapabilities) return;
  const caps = RTCRtpSender.getCapabilities('video');
  if (!caps || !transceiver.setCodecPreferences) return;
  // Ưu tiên H264 (có encoder phần cứng trên đa số máy), sau đó VP8/VP9
  const rank = (c) => {
    const m = c.mimeType.toLowerCase();
    if (m === 'video/h264') return /profile-level-id=42e01f/.test(c.sdpFmtpLine || '') ? 0 : 1;
    if (m === 'video/vp8') return 2;
    if (m === 'video/vp9') return 3;
    return 4;
  };
  const sorted = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
  try {
    transceiver.setCodecPreferences(sorted);
  } catch (e) {
    agent.log('codecPrefs', e.message);
  }
}

function sendDc(s, obj) {
  if (s.dc && s.dc.readyState === 'open') s.dc.send(JSON.stringify(obj));
}

function displaysMsg(s) {
  return {
    t: 'displays',
    current: s.displayId,
    list: s.displays.map(({ id, primary, width, height }) => ({ id, primary, width, height })),
  };
}

async function start({ sid, iceServers, displays, displayId }) {
  const display = displays.find((d) => d.id === displayId) || displays[0];
  if (!display) return agent.ended(sid, 'no-display');
  const s = { sid, displays, displayId: display.id, quality: 'medium', ended: false };
  sessions.set(sid, s);
  try {
    s.stream = await getStream(display, s.quality);
  } catch (e) {
    agent.log('getUserMedia lỗi', e.name, e.message);
    return end(sid, 'capture-failed');
  }
  const pc = (s.pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' }));
  const track = s.stream.getVideoTracks()[0];
  const tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [s.stream] });
  s.sender = tr.sender;
  preferCodecs(tr);

  s.dc = pc.createDataChannel('c', { ordered: true });
  s.dc.onopen = () => sendDc(s, displaysMsg(s));
  s.dc.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    onViewerMessage(s, m);
  };
  s.dc.onclose = () => end(sid, 'peer-closed');

  pc.onicecandidate = (e) => e.candidate && agent.signal(sid, { candidate: e.candidate.toJSON() });
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') end(sid, 'ice-failed');
  };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  agent.signal(sid, { type: offer.type, sdp: offer.sdp });
  await applyEncoding(s);
}

async function onSignal({ sid, data }) {
  const s = sessions.get(sid);
  if (!s || !s.pc) return;
  try {
    if (data.type === 'answer') await s.pc.setRemoteDescription(data);
    else if (data.candidate) await s.pc.addIceCandidate(data.candidate);
  } catch (e) {
    agent.log('signal', e.message);
  }
}

async function switchStream(s) {
  const display = s.displays.find((d) => d.id === s.displayId) || s.displays[0];
  const old = s.stream;
  s.stream = await getStream(display, s.quality);
  await s.sender.replaceTrack(s.stream.getVideoTracks()[0]);
  if (old) old.getTracks().forEach((t) => t.stop());
  await applyEncoding(s);
}

async function onViewerMessage(s, m) {
  switch (m.t) {
    case 'display': {
      s.displays = await agent.displays();
      const d = s.displays.find((x) => x.id === String(m.id));
      if (!d) return sendDc(s, displaysMsg(s));
      s.displayId = d.id;
      agent.displayChanged(s.sid, d.id);
      try { await switchStream(s); } catch (e) { agent.log('switch display', e.message); }
      sendDc(s, displaysMsg(s));
      break;
    }
    case 'quality':
      if (!QUALITY[m.q] || m.q === s.quality) return;
      s.quality = m.q;
      try { await switchStream(s); } catch (e) { agent.log('quality', e.message); }
      break;
    default:
      // mm md mu wh kd ku text clip -> process chính xử lý
      agent.input(s.sid, m);
  }
}

function end(sid, reason) {
  const s = sessions.get(sid);
  if (!s || s.ended) return;
  s.ended = true;
  sessions.delete(sid);
  try { s.dc && s.dc.close(); } catch { /* */ }
  try { s.pc && s.pc.close(); } catch { /* */ }
  if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
  if (reason) agent.ended(sid, reason);
}

agent.on('start', (d) => start(d).catch((e) => { agent.log('start', e.message); end(d.sid, 'error'); }));
agent.on('signal', onSignal);
agent.on('stop', ({ sid }) => end(sid, null));
agent.on('clip', ({ text }) => {
  for (const s of sessions.values()) sendDc(s, { t: 'clip', text });
});
