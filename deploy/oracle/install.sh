#!/usr/bin/env bash
# Installs Kith on an Oracle Cloud Always Free VM (Canonical Ubuntu 24.04, Ampere A1 or AMD micro).
#   sudo bash deploy/oracle/install.sh <domain>      (run from the unpacked code; deploy/oracle/ship.mjs does this)
# Caddy serves https://<domain> with a free certificate and proxies it to the unchanged server on 127.0.0.1:3000.
# The code goes to /opt/kith/app; the database and uploads live apart in /var/lib/kith, so a redeploy never touches them.
set -euo pipefail

DOMAIN="${1:?usage: install.sh <domain>}"
[[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+$ ]] || { echo "bad domain: $DOMAIN" >&2; exit 2; }
SRC="$(cd "$(dirname "$0")/../.." && pwd)"
[ -f "$SRC/server/index.js" ] || { echo "run from the unpacked Kith code" >&2; exit 2; }
ORIGINS='["https://kith.web.app","https://kith.firebaseapp.com"]'

export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q caddy curl ca-certificates xz-utils

# Node 24 from nodejs.org, checked against its published SHA-256 (Ubuntu ships an older Node)
if ! /opt/node/bin/node -v 2>/dev/null | grep -q '^v24\.'; then
  case "$(uname -m)" in aarch64) ARCH=arm64 ;; x86_64) ARCH=x64 ;; *) echo "unsupported CPU $(uname -m)" >&2; exit 2 ;; esac
  BASE=https://nodejs.org/dist/latest-v24.x
  TAR="$(curl -fsSL "$BASE/SHASUMS256.txt" | awk -v a="linux-$ARCH.tar.xz" '$2 ~ a"$" {print $2; exit}')"
  [ -n "$TAR" ] || { echo "no Node 24 build for $ARCH" >&2; exit 1; }
  TMP="$(mktemp -d)"
  curl -fsSL -o "$TMP/$TAR" "$BASE/$TAR"
  (cd "$TMP" && curl -fsSL "$BASE/SHASUMS256.txt" | grep " $TAR\$" | sha256sum -c -)
  rm -rf /opt/node && mkdir -p /opt/node
  tar -xJf "$TMP/$TAR" -C /opt/node --strip-components=1
  rm -rf "$TMP"
fi

id kith >/dev/null 2>&1 || useradd --system --home-dir /var/lib/kith --shell /usr/sbin/nologin kith
mkdir -p /var/lib/kith/data /opt/kith
chown -R kith:kith /var/lib/kith
chmod 700 /var/lib/kith

# the code: replaced whole on every deploy
rm -rf /opt/kith/app.new
mkdir -p /opt/kith/app.new
cp -r "$SRC/package.json" "$SRC/server" "$SRC/client" "$SRC/deploy" /opt/kith/app.new/
rm -rf /opt/kith/app && mv /opt/kith/app.new /opt/kith/app

cat > /etc/systemd/system/kith.service <<UNIT
[Unit]
Description=Kith chat server
After=network-online.target
Wants=network-online.target

[Service]
User=kith
WorkingDirectory=/opt/kith/app
Environment=NODE_ENV=production PORT=3000 DB_FILE=/var/lib/kith/parley.db DATA_DIR=/var/lib/kith/data
Environment='PARLEY_CONFIG={"trustProxy":true,"corsOrigins":$ORIGINS}'
ExecStart=/opt/node/bin/node server/index.js
Restart=always
RestartSec=2
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/kith
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

cat > /etc/caddy/Caddyfile <<CADDY
$DOMAIN {
	encode zstd gzip
	reverse_proxy 127.0.0.1:3000
}
CADDY

# Oracle's Ubuntu images reject every port but 22 in iptables (on top of the VCN security list): open 80 and 443
for PORT in 80 443; do
  iptables -C INPUT -p tcp --dport "$PORT" -m state --state NEW -j ACCEPT 2>/dev/null \
    || iptables -I INPUT 1 -p tcp --dport "$PORT" -m state --state NEW -j ACCEPT
done
if command -v netfilter-persistent >/dev/null; then netfilter-persistent save; fi

systemctl daemon-reload
systemctl enable kith caddy
systemctl restart kith
systemctl restart caddy

for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:3000/features.json && break; sleep 1; done
curl -fsS -o /dev/null http://127.0.0.1:3000/features.json || { journalctl -u kith -n 30 --no-pager; exit 1; }
echo "kith installed: https://$DOMAIN"
