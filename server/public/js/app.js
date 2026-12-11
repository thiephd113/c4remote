'use strict';
/* Dashboard: đăng nhập, danh sách máy, kết nối nhanh, quản lý người dùng */
let ME = null;
let CONFIG = {};
let DEVICES = [];
let editingId = null;
let refreshTimer = null;

function show(view) {
  for (const v of ['viewSetup', 'viewLogin', 'viewMain']) $(`#${v}`).classList.toggle('hidden', v !== view);
  $('#btnLogout').classList.toggle('hidden', !ME);
  $('#btnChangePw').classList.toggle('hidden', !ME);
  $('#btnUsers').classList.toggle('hidden', !ME || ME.role !== 'admin');
  $('#whoami').textContent = ME ? ME.displayName : '';
}

async function boot() {
  CONFIG = await api('/api/config');
  if (CONFIG.needSetup) return show('viewSetup');
  const { user } = await api('/api/me');
  ME = user;
  if (!ME) {
    $('#guestHint').classList.toggle('hidden', !CONFIG.allowGuest);
    return show('viewLogin');
  }
  show('viewMain');
  await loadDevices();
  clearInterval(refreshTimer);
  refreshTimer = setInterval(() => !document.hidden && loadDevices().catch(() => {}), 5000);
}

async function loadDevices() {
  try {
    const { devices } = await api('/api/devices');
    DEVICES = devices;
    renderDevices();
  } catch (e) {
    if (e.status === 401) location.reload();
  }
}

function osIcon(os) {
  if (/win/i.test(os)) return '🪟';
  if (/mac|darwin/i.test(os)) return '🍎';
  if (/linux/i.test(os)) return '🐧';
  return '🖥️';
}

function renderDevices() {
  const q = $('#search').value.trim().toLowerCase();
  const list = DEVICES.filter((d) => !q || d.name.toLowerCase().includes(q) || d.id.includes(cleanId(q) || '§') || d.hostname.toLowerCase().includes(q));
  const online = DEVICES.filter((d) => d.online).length;
  $('#devCount').textContent = `(${online}/${DEVICES.length} online)`;
  const grid = $('#devGrid');
  if (!DEVICES.length) {
    grid.innerHTML = '<div class="empty" style="grid-column:1/-1">Chưa có máy nào. Cài agent C4 Remote lên máy cần điều khiển rồi bấm <b>+ Thêm máy</b>.</div>';
    return;
  }
  grid.innerHTML = list
    .map(
      (d) => `
    <div class="dev ${d.online ? 'online' : ''}" data-id="${d.id}">
      <button class="ghost menu-btn" data-act="edit" title="Sửa">⋯</button>
      <div class="name"><span class="dot ${d.online ? 'on' : ''}"></span>${esc(d.name)}</div>
      <div class="meta mono">${fmtId(d.id)}</div>
      <div class="meta">${osIcon(d.os)} ${esc(d.os)} ${d.hostname && d.hostname !== d.name ? '· ' + esc(d.hostname) : ''}</div>
      <div class="meta">${d.online ? (d.activeSessions ? `<span class="badge">${d.activeSessions} phiên đang điều khiển</span>` : 'Online') : 'Offline · ' + timeAgo(d.lastSeen)}</div>
      ${d.note ? `<div class="meta">📝 ${esc(d.note)}</div>` : ''}
      <div class="actions"><button class="primary" data-act="connect" ${d.online ? '' : 'disabled'}>Điều khiển</button></div>
    </div>`
    )
    .join('');
}

$('#devGrid').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = btn.closest('.dev').dataset.id;
  if (btn.dataset.act === 'connect') openViewer(id);
  if (btn.dataset.act === 'edit') {
    const d = DEVICES.find((x) => x.id === id);
    editingId = id;
    $('#formEdit').name.value = d.name;
    $('#formEdit').note.value = d.note || '';
    $('#editErr').textContent = '';
    $('#dlgEdit').showModal();
  }
});
$('#search').addEventListener('input', renderDevices);

// ---- form handlers
$('#formSetup').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/setup', { body: { username: f.username.value, password: f.password.value, setupToken: f.setupToken.value } });
    await api('/api/login', { body: { username: f.username.value, password: f.password.value } });
    location.reload();
  } catch (err) {
    $('#setupErr').textContent = err.message;
  }
});

$('#formLogin').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/login', { body: { username: f.username.value, password: f.password.value } });
    location.reload();
  } catch (err) {
    $('#loginErr').textContent = err.message;
  }
});

$('#formGuest').addEventListener('submit', (e) => {
  e.preventDefault();
  openViewer(e.target.id.value, e.target.password.value);
});

$('#formQuick').addEventListener('submit', (e) => {
  e.preventDefault();
  const id = cleanId(e.target.id.value);
  if (id.length < 6) return toast('ID không hợp lệ');
  openViewer(id, e.target.password.value);
  e.target.password.value = '';
});

$('#btnLogout').onclick = async () => {
  await api('/api/logout', { method: 'POST' });
  location.reload();
};

$('#btnAdd').onclick = () => {
  $('#formAdd').reset();
  $('#addErr').textContent = '';
  $('#dlgAdd').showModal();
};

$('#formAdd').addEventListener('submit', async (e) => {
  if (e.submitter && e.submitter.value === 'cancel') return;
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/devices/claim', { body: { id: cleanId(f.id.value), password: f.password.value, name: f.name.value } });
    $('#dlgAdd').close();
    toast('Đã thêm máy');
    loadDevices();
  } catch (err) {
    $('#addErr').textContent = err.message;
  }
});

$('#formEdit').addEventListener('submit', async (e) => {
  const v = e.submitter && e.submitter.value;
  if (v === 'cancel') return;
  e.preventDefault();
  try {
    if (v === 'remove') {
      if (!confirm('Xoá máy này khỏi danh sách team? (Agent vẫn chạy, có thể thêm lại bằng ID + mật khẩu)')) return;
      await api(`/api/devices/${editingId}`, { method: 'DELETE' });
    } else {
      await api(`/api/devices/${editingId}`, { method: 'PATCH', body: { name: e.target.name.value, note: e.target.note.value } });
    }
    $('#dlgEdit').close();
    loadDevices();
  } catch (err) {
    $('#editErr').textContent = err.message;
  }
});

$('#btnChangePw').onclick = () => {
  $('#formPw').reset();
  $('#pwErr').textContent = '';
  $('#dlgPw').showModal();
};
$('#formPw').addEventListener('submit', async (e) => {
  if (e.submitter && e.submitter.value === 'cancel') return;
  e.preventDefault();
  try {
    await api('/api/me/password', { body: { oldPassword: e.target.oldPassword.value, newPassword: e.target.newPassword.value } });
    $('#dlgPw').close();
    toast('Đã đổi mật khẩu');
  } catch (err) {
    $('#pwErr').textContent = err.message;
  }
});

// ---- users (admin)
async function loadUsers() {
  const { users } = await api('/api/users');
  $('#usersTbl').innerHTML =
    '<tr><th>Tài khoản</th><th>Tên</th><th>Quyền</th><th>Đăng nhập gần nhất</th><th></th></tr>' +
    users
      .map(
        (u) => `<tr><td class="mono">${esc(u.username)}</td><td>${esc(u.displayName)}</td><td>${u.role === 'admin' ? 'Admin' : 'Thành viên'}</td>
        <td class="muted">${timeAgo(u.lastLogin)}</td>
        <td style="text-align:right">${u.username === ME.username ? '' : `<button class="danger" data-del="${esc(u.username)}">Xoá</button>`}</td></tr>`
      )
      .join('');
}
$('#btnUsers').onclick = async () => {
  const p = $('#usersPanel');
  p.classList.toggle('hidden');
  if (!p.classList.contains('hidden')) {
    await loadUsers();
    p.scrollIntoView({ behavior: 'smooth' });
  }
};
$('#usersTbl').addEventListener('click', async (e) => {
  const u = e.target.dataset.del;
  if (!u || !confirm(`Xoá tài khoản ${u}?`)) return;
  await api(`/api/users/${u}`, { method: 'DELETE' });
  loadUsers();
});
$('#btnAddUser').onclick = () => {
  $('#formUser').reset();
  $('#userErr').textContent = '';
  $('#dlgUser').showModal();
};
$('#formUser').addEventListener('submit', async (e) => {
  if (e.submitter && e.submitter.value === 'cancel') return;
  e.preventDefault();
  const f = e.target;
  try {
    await api('/api/users', { body: { username: f.username.value, displayName: f.displayName.value, password: f.password.value, role: f.role.value } });
    $('#dlgUser').close();
    loadUsers();
  } catch (err) {
    $('#userErr').textContent = err.message;
  }
});

boot().catch((e) => toast(e.message, 5000));
