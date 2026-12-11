# Test WebRTC thật: capture.js (agent) + viewer.js chạy trong Chromium headless qua server thật
import subprocess, os, sys, time, json, tempfile, urllib.request, random
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CAPTURE_JS = os.path.join(ROOT, '..', 'agent', 'src', 'capture.js')
PORT = 19000 + random.randint(0, 900)
BASE = f'http://127.0.0.1:{PORT}'
data = tempfile.mkdtemp()
env = dict(os.environ, PORT=str(PORT), HOST='127.0.0.1', DATA_DIR=data, STUN_URLS='', ALLOW_GUEST='true')
srv = subprocess.Popen(['node', 'src/index.js'], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
OUT = sys.argv[1] if len(sys.argv) > 1 else '/tmp'

def req(method, path, body=None, cookie=None):
    r = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body else None,
                               headers={'Content-Type': 'application/json', **({'Cookie': cookie} if cookie else {})})
    with urllib.request.urlopen(r) as res:
        return json.loads(res.read()), res.headers.get('Set-Cookie')

for _ in range(50):
    try: urllib.request.urlopen(BASE + '/healthz'); break
    except Exception: time.sleep(0.1)

req('POST', '/api/setup', {'username': 'admin', 'password': 'adminpass1'})
_, sc = req('POST', '/api/login', {'username': 'admin', 'password': 'adminpass1'})
cookie = sc.split(';')[0]

SHIM = """
(() => {
  window.__inputs = []; window.__ended = [];
  const handlers = {};
  const DISPLAYS = [
    { id: '1', sourceId: 's1', primary: true, width: 1280, height: 720 },
    { id: '2', sourceId: 's2', primary: false, width: 800, height: 600 },
  ];
  navigator.mediaDevices.getUserMedia = async (c) => {
    const src = c.video.mandatory.chromeMediaSourceId;
    const d = DISPLAYS.find((x) => x.sourceId === src);
    const cv = document.createElement('canvas');
    cv.width = d.width; cv.height = d.height;
    const g = cv.getContext('2d'); let f = 0;
    setInterval(() => {
      f++;
      const gr = g.createLinearGradient(0, 0, cv.width, cv.height);
      gr.addColorStop(0, '#1b2735'); gr.addColorStop(1, d.id === '1' ? '#ff6a2b' : '#2e86de');
      g.fillStyle = gr; g.fillRect(0, 0, cv.width, cv.height);
      g.fillStyle = '#fff'; g.font = 'bold 48px sans-serif';
      g.fillText('Màn hình ' + d.id + ' · ' + d.width + 'x' + d.height, 40, 90);
      g.fillStyle = '#2ecc71'; g.fillRect(40 + (f * 6) % (cv.width - 120), cv.height / 2, 80, 80);
    }, 33);
    return cv.captureStream(30);
  };
  const ws = new WebSocket('%WS%/ws/agent');
  window.agent = {
    on: (ch, cb) => (handlers[ch] = cb),
    displays: async () => DISPLAYS,
    signal: (sid, data) => ws.send(JSON.stringify({ t: 'signal', sid, data })),
    input: (sid, msg) => window.__inputs.push(msg),
    displayChanged: (sid, id) => (window.__display = id),
    ended: (sid, r) => { window.__ended.push(r); ws.send(JSON.stringify({ t: 'session-end', sid, reason: r })); },
    log: (...a) => console.log('[cap]', ...a),
  };
  window.__sendClip = (t) => handlers.clip({ text: t });
  ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', hostname: 'PC-VMIX-01', os: 'Windows 11', version: '1.0.0' }));
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 'welcome') window.__deviceId = m.deviceId;
    if (m.t === 'verify') ws.send(JSON.stringify({ t: 'verify-result', reqId: m.reqId, ok: m.password === 'pw123456' }));
    if (m.t === 'session') {
      if (m.mode !== 'trusted' && m.password !== 'pw123456') return ws.send(JSON.stringify({ t: 'session-reject', sid: m.sid, reason: 'bad-password' }));
      ws.send(JSON.stringify({ t: 'session-accept', sid: m.sid, displays: DISPLAYS }));
      handlers.start({ sid: m.sid, iceServers: m.iceServers, displays: DISPLAYS, displayId: '1' });
    }
    if (m.t === 'signal') handlers.signal({ sid: m.sid, data: m.data });
    if (m.t === 'session-end') { window.__ended.push('server:' + m.reason); handlers.stop({ sid: m.sid }); }
  };
})();
""".replace('%WS%', BASE.replace('http', 'ws'))

ok = True
def check(name, cond, extra=''):
    global ok
    print(('  ✓ ' if cond else '  ✗ ') + name + (f'  [{extra}]' if extra else ''))
    ok = ok and bool(cond)

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--use-fake-ui-for-media-stream', '--no-sandbox', '--no-proxy-server', '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests'])
    actx = b.new_context()
    ag = actx.new_page()
    ag.on('console', lambda m: print('   agent:', m.text) if m.type == 'error' or '[cap]' in m.text else None)
    ag.on('pageerror', lambda e: print('   agent pageerror:', e))
    html = '<!doctype html><meta charset=utf-8><body><script>' + SHIM + '</script><script>' + open(CAPTURE_JS, encoding='utf8').read() + '</script>'
    ag.route(BASE + '/__harness', lambda r: r.fulfill(status=200, content_type='text/html; charset=utf-8', body=html))
    ag.goto(BASE + '/__harness')
    ag.wait_for_function('window.__deviceId', timeout=5000)
    dev = ag.evaluate('window.__deviceId')
    print('Agent harness ID', dev)

    # Dashboard: thêm máy vào danh sách
    vctx = b.new_context(viewport={'width': 1280, 'height': 760}, permissions=['clipboard-read', 'clipboard-write'], bypass_csp=True)
    vctx.add_cookies([{'name': 'c4r_session', 'value': cookie.split('=', 1)[1], 'url': BASE}])
    dash = vctx.new_page()
    dash.on('pageerror', lambda e: print('   dash error:', e))
    dash.goto(BASE + '/')
    dash.click('#btnAdd')
    dash.fill('#formAdd [name=id]', dev)
    dash.fill('#formAdd [name=password]', 'pw123456')
    dash.fill('#formAdd [name=name]', 'PC vMix 1')
    dash.click('#formAdd button.primary')
    dash.wait_for_selector('.dev.online', timeout=5000)
    check('Dashboard: thêm máy bằng ID + mật khẩu, hiện online', dash.locator('.dev.online .name').inner_text().strip().endswith('PC vMix 1'))
    dash.screenshot(path=f'{OUT}/dashboard.png')

    # Viewer (người trong team, không cần mật khẩu)
    v = vctx.new_page()
    errs = []
    v.on('pageerror', lambda e: errs.append(str(e)))
    v.on('console', lambda m: errs.append(m.text) if m.type == 'error' else None)
    v.goto(f'{BASE}/c/{dev}')
    v.wait_for_function('document.querySelector("#ov").classList.contains("hidden") && document.querySelector("video").videoWidth > 0', timeout=15000)
    vw = v.evaluate('[document.querySelector("video").videoWidth, document.querySelector("video").videoHeight]')
    check('Video WebRTC về tới viewer', vw == [1280, 720], str(vw))
    time.sleep(2.2)
    stats = v.inner_text('#tStats')
    check('Thanh thông số: fps / P2P', 'fps' in stats and 'P2P' in stats, stats)
    v.screenshot(path=f'{OUT}/viewer.png')

    # Chuột: click giữa video
    box = v.locator('video').bounding_box()
    v.mouse.move(box['x'] + box['width'] * 0.25, box['y'] + box['height'] * 0.75)
    v.mouse.down(); v.mouse.up()
    v.mouse.click(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2, button='right')
    v.mouse.wheel(0, 300)
    v.keyboard.press('a')
    v.keyboard.press('Shift+B')
    v.keyboard.press('Control+c')
    time.sleep(0.6)
    ins = ag.evaluate('window.__inputs')
    types = [i['t'] for i in ins]
    mm = [i for i in ins if i['t'] == 'mm']
    # video 1280x720 trong khung 1280x760 -> letterbox, toạ độ phải đúng tỉ lệ nội dung
    sc = min(box['width'] / 1280, box['height'] / 720)
    ex = (box['width'] * 0.25 - (box['width'] - 1280 * sc) / 2) / (1280 * sc)
    ey = (box['height'] * 0.75 - (box['height'] - 720 * sc) / 2) / (720 * sc)
    near = any(abs(i['x'] - ex) < 0.002 and abs(i['y'] - ey) < 0.002 for i in mm)
    check('Chuột: toạ độ chuẩn hoá đúng (có letterbox)', near, str(mm[:3]))
    check('Chuột: nhấn/nhả trái + phải', {'b': 0, 't': 'md'} in ins and {'b': 2, 't': 'mu'} in ins)
    check('Cuộn chuột', any(i['t'] == 'wh' and i['dy'] > 0 for i in ins))
    kd = [i['code'] for i in ins if i['t'] == 'kd']
    check('Bàn phím: gửi mã phím vật lý', kd[:5] == ['KeyA', 'ShiftLeft', 'KeyB', 'ControlLeft', 'KeyC'], str(kd))
    ku = [i['code'] for i in ins if i['t'] == 'ku']
    check('Bàn phím: nhả đủ phím', set(kd) == set(ku), str(ku))

    # Clipboard 2 chiều
    v.evaluate("navigator.clipboard.writeText('từ máy viewer 123')")
    v.keyboard.press('Control+v')
    time.sleep(0.6)
    clips = [i['text'] for i in ag.evaluate('window.__inputs') if i['t'] == 'clip']
    check('Clipboard viewer → máy remote (Ctrl+V)', 'từ máy viewer 123' in clips, str(clips))
    ag.evaluate("window.__sendClip('Xin chào từ PC vMix')")
    time.sleep(0.6)
    got = v.evaluate('navigator.clipboard.readText()')
    check('Clipboard máy remote → viewer', got == 'Xin chào từ PC vMix', got)

    # Đổi màn hình
    check('Có menu chọn 2 màn hình', v.locator('#sDisplay option').count() == 2)
    v.select_option('#sDisplay', '2')
    v.wait_for_function('document.querySelector("video").videoWidth === 800', timeout=8000)
    check('Đổi sang màn 2 (800×600) không cần kết nối lại', v.evaluate('[document.querySelector("video").videoWidth, document.querySelector("video").videoHeight]') == [800, 600])
    check('Agent cập nhật màn đang điều khiển', ag.evaluate('window.__display') == '2')
    v.select_option('#sQuality', 'low')
    time.sleep(1)
    check('Đổi chất lượng không làm rớt phiên', v.evaluate('document.querySelector("#ov").classList.contains("hidden")'))
    time.sleep(1.5)
    v.screenshot(path=f'{OUT}/viewer-display2.png')

    # Khách với mật khẩu sai/đúng
    gctx = b.new_context(viewport={'width': 1000, 'height': 640}, bypass_csp=True)
    g = gctx.new_page()
    g.goto(f'{BASE}/c/{dev}')
    g.wait_for_selector('#ovPwForm:not(.hidden)', timeout=5000)
    g.fill('#ovPw', 'sai-mat-khau'); g.click('#ovPwForm button')
    g.wait_for_function('document.querySelector("#ovTitle").textContent.includes("Sai")', timeout=5000)
    check('Khách: sai mật khẩu báo lỗi', True)
    g.screenshot(path=f'{OUT}/guest-password.png')
    g.fill('#ovPw', 'pw123456'); g.click('#ovPwForm button')
    g.wait_for_function('document.querySelector("video").videoWidth > 0', timeout=15000)
    check('Khách: đúng mật khẩu xem được (2 người cùng lúc)', True)

    # Ngắt
    v.click('#bClose')
    time.sleep(1)
    ended = ag.evaluate('window.__ended')
    check('Bấm Ngắt → agent kết thúc phiên', any('viewer-closed' in e or e == 'peer-closed' for e in ended), str(ended))
    check('Không có lỗi JS trên viewer', not [e for e in errs if 'clipboard' not in e.lower()], str(errs[:3]))
    b.close()

srv.terminate()
print('\nKẾT QUẢ:', 'TẤT CẢ ĐẠT' if ok else 'CÓ LỖI')
sys.exit(0 if ok else 1)
