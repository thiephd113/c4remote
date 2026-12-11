'use strict';
/* Hàm dùng chung cho dashboard và viewer */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const e = new Error(data.error || `Lỗi ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

let toastTimer;
function toast(msg, ms = 2600) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

const fmtId = (id) => String(id).replace(/\D/g, '').replace(/(\d{3})(?=\d)/g, '$1 ');
const cleanId = (id) => String(id).replace(/\D/g, '');

function timeAgo(ts) {
  if (!ts) return 'chưa từng';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'vừa xong';
  if (s < 3600) return `${Math.floor(s / 60)} phút trước`;
  if (s < 86400) return `${Math.floor(s / 3600)} giờ trước`;
  return `${Math.floor(s / 86400)} ngày trước`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Mở viewer: mật khẩu không nằm trên URL, chỉ gửi qua localStorage ngắn hạn (viewer đọc xong xoá ngay)
function openViewer(id, password, newTab = true) {
  id = cleanId(id);
  if (password) localStorage.setItem(`c4r_pw_${id}`, JSON.stringify({ p: password, exp: Date.now() + 30000 }));
  const url = `/c/${id}`;
  if (newTab) {
    const w = window.open(url, `c4r_${id}`);
    if (!w) location.href = url;
  } else location.href = url;
}
