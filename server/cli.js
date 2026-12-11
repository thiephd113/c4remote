#!/usr/bin/env node
'use strict';
// Quản lý tài khoản từ dòng lệnh:
//   node cli.js adduser <tên> [--admin]      (hỏi mật khẩu)
//   node cli.js passwd <tên>
//   node cli.js deluser <tên>
//   node cli.js users
//   node cli.js devices
// Lưu ý: dừng service trước khi sửa (hoặc restart sau khi sửa) để server đọc lại dữ liệu.
const readline = require('readline');
const { users, devices } = require('./src/store');
const { hashPassword } = require('./src/auth');

function ask(q, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => rl.output.write(s.includes(q) ? s : '*');
    }
    rl.question(q, (a) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(a);
    });
  });
}

async function readPassword() {
  if (process.env.C4R_PASSWORD) return process.env.C4R_PASSWORD;
  const p1 = await ask('Mật khẩu (≥ 8 ký tự): ', true);
  const p2 = await ask('Nhập lại: ', true);
  if (p1 !== p2) throw new Error('Hai lần nhập không khớp');
  if (p1.length < 8) throw new Error('Mật khẩu quá ngắn');
  return p1;
}

(async () => {
  const [cmd, name, ...rest] = process.argv.slice(2);
  const u = (name || '').toLowerCase();
  switch (cmd) {
    case 'adduser': {
      if (!/^[a-z0-9._-]{3,32}$/.test(u)) throw new Error('Tên 3–32 ký tự a-z 0-9 . _ -');
      const pw = await readPassword();
      const ex = users.data.users[u];
      users.data.users[u] = {
        ...(ex || { createdAt: Date.now() }),
        password: hashPassword(pw),
        role: rest.includes('--admin') ? 'admin' : (ex && ex.role) || 'user',
        displayName: (ex && ex.displayName) || u,
        tokenVersion: ex ? (ex.tokenVersion || 0) + 1 : 0,
      };
      users.flush(true);
      console.log(`Đã ${ex ? 'cập nhật' : 'tạo'} tài khoản ${u} (${users.data.users[u].role})`);
      break;
    }
    case 'passwd': {
      const ex = users.data.users[u];
      if (!ex) throw new Error('Không có tài khoản này');
      ex.password = hashPassword(await readPassword());
      ex.tokenVersion = (ex.tokenVersion || 0) + 1;
      users.flush(true);
      console.log('Đã đổi mật khẩu, các phiên đăng nhập cũ bị đăng xuất.');
      break;
    }
    case 'deluser':
      delete users.data.users[u];
      users.flush(true);
      console.log('Đã xóa', u);
      break;
    case 'users':
      for (const [k, v] of Object.entries(users.data.users)) console.log(`${k.padEnd(20)} ${v.role}`);
      break;
    case 'devices':
      for (const d of Object.values(devices.data.devices)) {
        console.log(`${d.id}  ${(d.alias || d.hostname || '').padEnd(24)} ${(d.os || '').padEnd(10)} ${d.claimed ? 'trong danh sách' : 'chưa thêm'}  ${d.lastIp || ''}`);
      }
      break;
    default:
      console.log('Lệnh: adduser <tên> [--admin] | passwd <tên> | deluser <tên> | users | devices');
  }
})().catch((e) => {
  console.error('Lỗi:', e.message);
  process.exit(1);
});
