'use strict';
const $ = (s) => document.querySelector(s);
let S = null;
let showPw = false;

const fmtId = (id) => String(id || '').replace(/(\d{3})(?=\d)/g, '$1 ');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function render(s) {
  S = s;
  $('#devId').textContent = s.deviceId ? fmtId(s.deviceId) : '— — —';
  $('#pw').textContent = showPw ? s.password : '••••••••';
  $('#togglePw').textContent = showPw ? 'Ẩn' : 'Hiện';
  $('#dot').className = `dot ${s.wsState}`;
  $('#statusText').textContent = { online: 'Sẵn sàng', connecting: 'Đang kết nối…', offline: 'Mất kết nối server', error: 'Lỗi' }[s.wsState] + (s.wsError && s.wsState !== 'online' ? ` · ${s.wsError}` : '');
  $('#autostart').checked = s.autostart;
  $('#allowGuest').checked = s.allowGuest;
  if (document.activeElement !== $('#server')) $('#server').value = s.server;
  if (document.activeElement !== $('#agentKey')) $('#agentKey').value = s.agentKey;
  $('#sessList').innerHTML = s.sessions.length
    ? s.sessions
        .map((x) => `<div class="sess"><span>👤 ${esc(x.viewer.user || 'Khách')} <span class="muted">${esc(x.viewer.ip || '')} · từ ${new Date(x.startedAt).toLocaleTimeString('vi-VN')}</span></span><button class="danger" data-end="${esc(x.sid)}">Ngắt</button></div>`)
        .join('')
    : 'Không có ai';
  $('#sessList').classList.toggle('muted', !s.sessions.length);
  if (s.perms) {
    const okS = s.perms.screen === 'granted';
    const okA = s.perms.accessibility;
    $('#permCard').classList.toggle('hidden', okS && okA);
    $('#permScreen').textContent = okS ? '✅' : '❌';
    $('#permAcc').textContent = okA ? '✅' : '❌';
  }
  $('#foot').textContent = `${s.hostname} · v${s.version}`;
}

$('#copyId').onclick = () => S && c4.copy(S.deviceId);
$('#copyPw').onclick = () => S && c4.copy(S.password);
$('#togglePw').onclick = () => {
  showPw = !showPw;
  render(S);
};
$('#regenPw').onclick = async () => {
  if (!confirm('Tạo mật khẩu mới? Mật khẩu cũ sẽ không dùng được nữa.')) return;
  await c4.regenPassword();
  showPw = true;
};
$('#editPw').onclick = () => {
  $('#pwForm').classList.toggle('hidden');
  $('#pwInput').focus();
};
$('#pwSave').onclick = async () => {
  try {
    await c4.setPassword($('#pwInput').value);
    $('#pwInput').value = '';
    $('#pwErr').textContent = '';
    $('#pwForm').classList.add('hidden');
  } catch (e) {
    $('#pwErr').textContent = e.message.replace(/^.*Error: /, '');
  }
};
$('#autostart').onchange = (e) => c4.setAutostart(e.target.checked);
$('#allowGuest').onchange = (e) => c4.setAllowGuest(e.target.checked);
$('#srvSave').onclick = () => c4.setServer($('#server').value, $('#agentKey').value);
$('#sessList').onclick = (e) => {
  const sid = e.target.dataset.end;
  if (sid) c4.endSession(sid);
};
document.querySelectorAll('[data-perm]').forEach((b) => (b.onclick = () => c4.openPerm(b.dataset.perm)));

c4.onState(render);
c4.state().then(render);
// cập nhật trạng thái quyền macOS định kỳ khi cửa sổ mở
setInterval(() => c4.state().then(render), 3000);
