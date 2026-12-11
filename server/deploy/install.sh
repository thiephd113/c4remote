#!/usr/bin/env bash
# Cài C4 Remote server + coturn lên VPS Ubuntu/Debian (chạy bằng root)
#   sudo bash deploy/install.sh remote.c4studio.vn
set -euo pipefail

DOMAIN="${1:-}"
if [[ -z "$DOMAIN" ]]; then
  echo "Cách dùng: sudo bash deploy/install.sh <tên-miền>   (VD: remote.c4studio.vn)"
  exit 1
fi
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"
DEST=/opt/c4remote/server

echo "==> Kiểm tra Node.js"
if ! command -v node >/dev/null || [[ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]]; then
  echo "Cần Node.js >= 18. Cài: curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs"
  exit 1
fi

echo "==> Copy server vào $DEST"
id c4remote >/dev/null 2>&1 || useradd --system --home /opt/c4remote --shell /usr/sbin/nologin c4remote
mkdir -p "$DEST"
if [[ "$SRC_DIR" != "$DEST" ]]; then
  cp -r "$SRC_DIR"/{src,public,deploy,cli.js,package.json} "$DEST"/
fi
mkdir -p "$DEST/data"
cd "$DEST"
npm install --omit=dev --no-audit --no-fund

if [[ ! -f "$DEST/.env" ]]; then
  echo "==> Tạo .env"
  TURN_SECRET=$(openssl rand -hex 24)
  AGENT_KEY=$(openssl rand -hex 12)
  sed -e "s/^TURN_HOST=.*/TURN_HOST=$DOMAIN/" \
      -e "s/^TURN_SECRET=.*/TURN_SECRET=$TURN_SECRET/" \
      -e "s/^AGENT_KEY=.*/AGENT_KEY=$AGENT_KEY/" \
      "$SRC_DIR/.env.example" > "$DEST/.env"
  chmod 600 "$DEST/.env"
fi
TURN_SECRET=$(grep '^TURN_SECRET=' "$DEST/.env" | cut -d= -f2-)
chown -R c4remote:c4remote /opt/c4remote

echo "==> Cài coturn"
apt-get update -qq && apt-get install -y -qq coturn
sed -e "s/__TURN_SECRET__/$TURN_SECRET/" -e "s/__DOMAIN__/$DOMAIN/g" "$DEST/deploy/turnserver.conf" > /etc/turnserver.conf
if [[ -f /etc/default/coturn ]]; then sed -i 's/^#\?TURNSERVER_ENABLED=.*/TURNSERVER_ENABLED=1/' /etc/default/coturn; fi
systemctl enable --now coturn
systemctl restart coturn

echo "==> Cài service c4remote"
cp "$DEST/deploy/c4remote.service" /etc/systemd/system/c4remote.service
systemctl daemon-reload
systemctl enable --now c4remote
systemctl restart c4remote

if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  echo "==> Mở firewall (ufw)"
  ufw allow 3478/udp; ufw allow 3478/tcp; ufw allow 49160:49250/udp; ufw allow 80/tcp; ufw allow 443/tcp
fi

echo
echo "Xong. Việc còn lại:"
echo "  1. Trỏ DNS $DOMAIN về IP VPS này"
echo "  2. Thêm reverse proxy HTTPS (deploy/Caddyfile hoặc deploy/nginx.conf)"
echo "  3. Tạo admin:  cd $DEST && sudo -u c4remote node cli.js adduser admin --admin && systemctl restart c4remote"
echo "  4. AGENT_KEY để điền vào agent/defaults.json khi build bộ cài:"
grep '^AGENT_KEY=' "$DEST/.env"
