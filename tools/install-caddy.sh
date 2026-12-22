#!/bin/bash
# 在 VPS 上安装 Caddy（静态二进制 + systemd），并放行 80/443
set -euo pipefail

TAG=$(curl -fsSL https://api.github.com/repos/caddyserver/caddy/releases/latest \
  | sed -n 's/.*"tag_name": "\([^"]*\)".*/\1/p' | head -1)
if [ -z "$TAG" ]; then
  echo "无法获取 Caddy 版本号，改用固定版本"
  TAG="v2.9.1"
fi
VER="${TAG#v}"
echo "Caddy 版本: $TAG"

if ! command -v caddy >/dev/null 2>&1; then
  curl -fsSL "https://github.com/caddyserver/caddy/releases/download/${TAG}/caddy_${VER}_linux_amd64.tar.gz" \
    -o /tmp/caddy.tar.gz
  tar xzf /tmp/caddy.tar.gz -C /tmp caddy
  install -m 0755 /tmp/caddy /usr/bin/caddy
fi
/usr/bin/caddy version

id -u caddy >/dev/null 2>&1 || useradd -r -s /sbin/nologin caddy
# useradd -r 不建 home，而 Caddy 默认把证书存到 $HOME/.local/share/caddy，
# 缺了会导致 "storage is probably misconfigured" 而签不出证书
mkdir -p /home/caddy /etc/caddy /var/lib/caddy /var/log/caddy
chown -R caddy:caddy /home/caddy /var/lib/caddy /var/log/caddy

cat > /etc/systemd/system/caddy.service <<'UNIT'
[Unit]
Description=Caddy web server
Documentation=https://caddyserver.com/docs/
After=network.target network-online.target
Requires=network-online.target

[Service]
Type=notify
User=caddy
Group=caddy
ExecStart=/usr/bin/caddy run --environ --config /etc/caddy/Caddyfile
ExecReload=/usr/bin/caddy reload --config /etc/caddy/Caddyfile --force
TimeoutStopSec=5s
LimitNOFILE=1048576
PrivateTmp=true
ProtectSystem=full
AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload

# 放行 80/443
if systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-service=http >/dev/null
  firewall-cmd --permanent --add-service=https >/dev/null
  firewall-cmd --reload >/dev/null
  echo "firewalld: 已放行 http/https"
fi

echo "安装完成"
