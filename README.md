# C4 Remote

Remote desktop kiểu RustDesk cho C4 Studio: cài agent lên máy Windows/macOS, điều khiển **ngay trên trình duyệt** (PC, Mac, iPad, điện thoại) bằng ID + mật khẩu, hoặc đăng nhập để thấy danh sách máy của team.

```
 Trình duyệt (viewer)  ──wss──┐                ┌──wss──  Agent (Windows/macOS)
                              ▼                ▼
                      C4 Remote server  (omrserver)
                      signaling + đăng nhập + danh sách máy
                              │
         Video + chuột/phím + clipboard đi thẳng P2P bằng WebRTC
         (không xuyên được NAT thì đi qua TURN = coturn trên cùng VPS)
```

## Tính năng bản 1.0

- Xem màn hình + điều khiển chuột/bàn phím, chọn màn hình (nhiều màn), 4 mức chất lượng (720p → gốc 60fps), ưu tiên H.264 phần cứng
- Clipboard 2 chiều (chữ)
- Điều khiển không cần người ngồi máy: mật khẩu cố định, tự chạy khi đăng nhập Windows/macOS, chống màn hình tắt khi đang điều khiển
- Đăng nhập + danh sách máy của team, trạng thái online, đổi tên/ghi chú, quản lý người dùng (admin)
- Kết nối nhanh bằng ID + mật khẩu cho khách (tắt được ở server hoặc từng máy)
- Điện thoại/iPad: chạm = click, kéo = kéo chuột, giữ lâu = chuột phải, 2 ngón = cuộn, bàn phím ảo
- Toàn màn hình giữ được phím Win/Alt+Tab/Esc (Chrome/Edge)
- Chống dò mật khẩu (khoá theo IP), thông báo + biểu tượng khay đổi màu khi có người đang điều khiển, chủ máy ngắt được bất cứ lúc nào

## Cấu trúc

```
server/   Node.js: signaling, REST API, web client (public/), cấu hình deploy
agent/    Electron: app cài trên máy bị điều khiển (Windows + macOS)
.github/  GitHub Actions build bộ cài .exe và .dmg
```

## 1. Cài server lên omrserver

Yêu cầu: Node.js ≥ 18, một tên miền (VD `remote.c4studio.vn`) trỏ về IP VPS.

```bash
# trên máy bạn
scp -r server root@omrserver:/root/c4remote-server
# trên VPS
cd /root/c4remote-server
sudo bash deploy/install.sh remote.c4studio.vn
```

Script sẽ: copy vào `/opt/c4remote/server`, tạo `.env` (TURN_SECRET và AGENT_KEY ngẫu nhiên), cài **coturn**, tạo service `c4remote`, mở firewall (ufw) cho TURN.

Sau đó:

1. **HTTPS** (bắt buộc cho clipboard và bảo mật): dùng `deploy/Caddyfile` (Caddy tự lấy chứng chỉ) hoặc `deploy/nginx.conf` + certbot. Server chỉ nghe `127.0.0.1:8095`.
2. **Tạo admin**:
   ```bash
   cd /opt/c4remote/server
   sudo -u c4remote node cli.js adduser admin --admin
   sudo systemctl restart c4remote
   ```
3. **Firewall nhà cung cấp VPS** (nếu có, ngoài ufw): mở `3478/udp+tcp`, `49160-49250/udp`, `80`, `443`.

Không đụng tới MediaMTX: C4 Remote dùng port 8095 (nội bộ), 3478 và 49160–49250.

Kiểm tra: `curl http://127.0.0.1:8095/healthz`, log: `journalctl -u c4remote -f`.

## 2. Build bộ cài agent

Trước khi build, sửa `agent/defaults.json`:

```json
{ "server": "wss://remote.c4studio.vn", "agentKey": "<AGENT_KEY trong /opt/c4remote/server/.env>" }
```

**Cách A — build trên máy Windows/Mac** (cần Node.js 22):

```bash
cd agent
npm install
npm start            # chạy thử không cần cài
npm run dist:win     # -> agent/dist/C4Remote-Setup-1.0.0.exe   (chạy trên Windows)
npm run dist:mac     # -> agent/dist/C4Remote-1.0.0-mac.dmg     (chạy trên Mac)
```

**Cách B — GitHub Actions**: đẩy repo lên GitHub, thêm secret `C4R_AGENT_KEY`, vào tab Actions → *Build C4 Remote Agent* → Run workflow. Tải `.exe` và `.dmg` ở mục Artifacts.

Hoặc tải ở mục **Releases** của repo (workflow tự tạo sau mỗi lần build). Có thể đặt file cài lên `tools.c4studio.vn` cho team tải.

## 3. Dùng

**Trên máy cần điều khiển:** cài và mở C4 Remote → thấy **ID** và **mật khẩu** (mặc định sinh ngẫu nhiên; bấm *Đặt mật khẩu cố định* để dùng lâu dài). App chạy ở khay hệ thống, tự bật khi khởi động máy.

**macOS:** lần đầu phải cấp 2 quyền trong *System Settings → Privacy & Security*: **Screen Recording** và **Accessibility**, rồi thoát/mở lại app. App hiển thị nút mở đúng trang cài đặt.

**Trên trình duyệt:** mở `https://remote.c4studio.vn`

- Đăng nhập → **+ Thêm máy** (nhập ID + mật khẩu 1 lần) → từ đó người trong team bấm **Điều khiển** là vào, không cần nhập lại mật khẩu
- Hoặc **Kết nối nhanh** bằng ID + mật khẩu

Thanh công cụ trên đầu màn hình điều khiển: chọn màn hình, chất lượng, vừa khung/kích thước thật, menu phím (Ctrl+Shift+Esc, Win+D, Alt+Tab…), *Dán sang* (gửi clipboard máy bạn và nhấn Ctrl+V bên kia), toàn màn hình, thông số (fps, Mbps, độ trễ, P2P hay TURN).

Mẹo gõ tiếng Việt: **tắt Unikey trên máy bạn**, bật bộ gõ trên máy bị điều khiển — phím thô được gửi sang và bộ gõ bên kia xử lý.

## Giới hạn hiện tại (bản 1.0)

| Giới hạn | Lý do / hướng xử lý |
|---|---|
| Không điều khiển được màn hình **khoá Windows**, hộp thoại **UAC**, **Ctrl+Alt+Del** | Agent chạy trong phiên người dùng. RustDesk vượt qua bằng Windows Service chạy quyền SYSTEM — có thể làm ở bản sau. Trước mắt: để Windows tự đăng nhập, tắt khoá màn hình trên các máy studio, hạ UAC xuống mức không làm mờ màn hình |
| Chưa có truyền file, âm thanh | Theo phạm vi bản đầu (âm thanh WebRTC thêm được dễ) |
| Bản macOS chưa ký (unsigned) | Mở lần đầu: chuột phải → Open. Mỗi lần build lại có thể phải cấp lại quyền |
| Tối đa 4 người cùng xem 1 máy | Mỗi người 1 luồng mã hoá riêng |

## Bảo mật

- Mật khẩu máy được mã hoá bằng khoá của hệ điều hành (DPAPI/Keychain) và chỉ agent kiểm tra; server không lưu
- Mật khẩu tài khoản web: scrypt; cookie HttpOnly ký HMAC
- `AGENT_KEY` ngăn người lạ dùng server của bạn làm relay
- Sai mật khẩu 5 lần → khoá IP đó 10 phút (đổi trong `.env`)
- Luồng WebRTC luôn mã hoá DTLS-SRTP, kể cả khi qua TURN
- Khi có người điều khiển: thông báo hệ thống + biểu tượng khay chuyển cam, chủ máy ngắt được từ khay hoặc cửa sổ app

## Phát triển / chạy thử nội bộ

```bash
cd server && npm install
cp .env.example .env    # sửa HOST=0.0.0.0, bỏ TURN nếu chỉ thử trong LAN
node cli.js adduser admin --admin
npm start               # http://localhost:8095
npm test                # test signaling end-to-end (giả lập agent + viewer)

cd ../agent && npm install
# sửa defaults.json: "server": "ws://IP-máy-chạy-server:8095"
npm start
```
