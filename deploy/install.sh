#!/usr/bin/env bash
#
# 一键部署：从全新系统装到可用状态。
#
# 用法：
#   DOMAIN=debug.example.com PASSWORD='你的密码' bash install.sh [tarball路径]
#
#   可选环境变量：
#     UDP_POOL_BASE   端口池起始，默认 50000
#     UDP_POOL_SIZE   端口池大小，默认 32
#     DRY_RUN=1       只打印将执行的命令
#
# 支持 Debian 12 / Ubuntu 22.04+ / AlmaLinux 8+ / Rocky 8+
# 前置条件：DNS 的 A 记录已指向本机，80/443 可达。
#
set -euo pipefail

DOMAIN="${DOMAIN:?请设置 DOMAIN，例如 DOMAIN=debug.example.com}"
PASSWORD="${PASSWORD:?请设置 PASSWORD}"
ARCHIVE="${1:-/tmp/netdebug.tar.gz}"
UDP_POOL_BASE="${UDP_POOL_BASE:-50000}"
UDP_POOL_SIZE="${UDP_POOL_SIZE:-32}"
TCP_POOL_BASE="${TCP_POOL_BASE:-50000}"
TCP_POOL_SIZE="${TCP_POOL_SIZE:-400}"
APP_DIR=/opt/netdebug-a
DATA_DIR=/opt/netdebug-data
ENV_FILE=/etc/netdebug/env

run() {
  if [ "${DRY_RUN:-0}" = "1" ]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

[ -f "$ARCHIVE" ] || { echo "找不到安装包：$ARCHIVE"; exit 1; }

say "识别系统"
. /etc/os-release
echo "   $PRETTY_NAME"
case "$ID" in
  debian|ubuntu) FAMILY=deb ;;
  almalinux|rocky|centos|rhel) FAMILY=rpm ;;
  *) echo "不支持的系统：$ID"; exit 1 ;;
esac

say "安装基础依赖与 Node.js 24"
if [ "$FAMILY" = deb ]; then
  run apt-get update -y
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates gnupg git tar
  if ! command -v node >/dev/null 2>&1; then
    run bash -c 'curl -fsSL https://deb.nodesource.com/setup_24.x | bash -'
    run env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
  fi
else
  run dnf install -y curl ca-certificates git tar
  if ! command -v node >/dev/null 2>&1; then
    run bash -c 'curl -fsSL https://rpm.nodesource.com/setup_24.x -o /tmp/nodesetup.sh && bash /tmp/nodesetup.sh'
    run dnf install -y nodejs
  fi
fi
run node -v

say "安装 Caddy"
if ! command -v caddy >/dev/null 2>&1; then
  TAG=$(curl -fsSL https://api.github.com/repos/caddyserver/caddy/releases/latest \
    | sed -n 's/.*"tag_name": "\([^"]*\)".*/\1/p' | head -1)
  [ -n "$TAG" ] || TAG="v2.9.1"
  VER="${TAG#v}"
  run curl -fsSL "https://github.com/caddyserver/caddy/releases/download/${TAG}/caddy_${VER}_linux_amd64.tar.gz" \
    -o /tmp/caddy.tar.gz
  run tar xzf /tmp/caddy.tar.gz -C /tmp caddy
  run install -m 0755 /tmp/caddy /usr/bin/caddy
fi
run caddy version

say "创建用户与目录"
id -u netdebug >/dev/null 2>&1 || run useradd -r -s /sbin/nologin netdebug
id -u caddy >/dev/null 2>&1 || run useradd -r -s /sbin/nologin caddy
# Caddy 默认把证书放在 $HOME/.local/share/caddy，home 不存在会签不出证书
run mkdir -p "$APP_DIR" "$DATA_DIR" /etc/netdebug /etc/caddy /home/caddy /var/lib/caddy /var/log/caddy
run chown -R caddy:caddy /home/caddy /var/lib/caddy /var/log/caddy

say "解包应用"
run tar xzf "$ARCHIVE" -C "$APP_DIR"
run bash -c "cd $APP_DIR && corepack enable && corepack prepare pnpm@10.33.2 --activate"
run bash -c "cd $APP_DIR && pnpm install --frozen-lockfile"
run bash -c "cd $APP_DIR && pnpm -r build"
run chown -R netdebug:netdebug "$APP_DIR" "$DATA_DIR"

say "写入配置"
if [ "${DRY_RUN:-0}" = "1" ]; then
  echo "[dry-run] 写入 $ENV_FILE"
else
  cat > "$ENV_FILE" <<EOF
PASSWORD=${PASSWORD}
HTTP_PORT=8080
HTTP_HOST=127.0.0.1
PUBLIC_HOST=${DOMAIN}
DB_PATH=${DATA_DIR}/netdebug.db
TLS_DIR=${DATA_DIR}/tls
UDP_POOL_BASE=${UDP_POOL_BASE}
UDP_POOL_SIZE=${UDP_POOL_SIZE}
TCP_POOL_BASE=${TCP_POOL_BASE}
TCP_POOL_SIZE=${TCP_POOL_SIZE}
MAX_SESSIONS=100
NODE_ENV=production
LOG_LEVEL=info
COOKIE_SECURE=true
EOF
  chmod 600 "$ENV_FILE"
fi

run cp "$APP_DIR/deploy/netdebug-a.service" /etc/systemd/system/netdebug-a.service
run cp "$APP_DIR/deploy/netdebug-b.service" /etc/systemd/system/netdebug-b.service
run cp "$APP_DIR/deploy/netdebug-proxy.service" /etc/systemd/system/netdebug-proxy.service
run install -d -m 0755 /usr/local/lib
run install -m 0755 "$APP_DIR/deploy/retire-slot.sh" /usr/local/lib/netdebug-retire-slot.sh
run install -m 0755 "$APP_DIR/deploy/netdebug-proxy.mjs" /usr/local/lib/netdebug-proxy.mjs
if [ "${DRY_RUN:-0}" != "1" ]; then
  echo a > /etc/netdebug/active-slot
fi
run cp "$APP_DIR/deploy/Caddyfile" /etc/caddy/Caddyfile
if [ "${DRY_RUN:-0}" != "1" ]; then
  sed -i "s/debug\.example\.com/${DOMAIN}/g" /etc/caddy/Caddyfile
fi

cat > /tmp/caddy.service <<'UNIT'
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
run cp /tmp/caddy.service /etc/systemd/system/caddy.service

say "配置防火墙"
TCP_END=$((TCP_POOL_BASE + TCP_POOL_SIZE - 1))
UDP_END=$((UDP_POOL_BASE + UDP_POOL_SIZE - 1))
if command -v firewall-cmd >/dev/null 2>&1; then
  run firewall-cmd --permanent --add-service=http
  run firewall-cmd --permanent --add-service=https
  run firewall-cmd --permanent --add-port="${TCP_POOL_BASE}-${TCP_END}/tcp"
  run firewall-cmd --permanent --add-port="${UDP_POOL_BASE}-${UDP_END}/udp"
  run firewall-cmd --reload
elif command -v ufw >/dev/null 2>&1; then
  run ufw allow 22/tcp
  run ufw allow 80,443/tcp
  run ufw allow "${TCP_POOL_BASE}:${TCP_END}/tcp"
  run ufw allow "${UDP_POOL_BASE}:${UDP_END}/udp"
  run ufw --force enable
fi

say "启动服务"
run systemctl daemon-reload
run systemctl enable --now netdebug-proxy
run systemctl enable --now netdebug-a
run systemctl enable --now caddy
sleep 8

say "限制 journald 占用"
if [ "${DRY_RUN:-0}" != "1" ]; then
  mkdir -p /etc/systemd/journald.conf.d
  cat > /etc/systemd/journald.conf.d/netdebug.conf <<'JOURNAL'
[Journal]
# 调试工具日志量不大，给系统留出余量即可
SystemMaxUse=200M
SystemKeepFree=1G
JOURNAL
  systemctl restart systemd-journald || true
fi

systemctl is-active netdebug-proxy && echo "   netdebug-proxy: running"
systemctl is-active netdebug-a && echo "   netdebug-a: running"
systemctl is-active caddy && echo "   caddy: running"

say "完成"
cat <<EOF

  控制台： https://${DOMAIN}
  密码：   ${PASSWORD}
  TCP 池： ${TCP_POOL_BASE}-${TCP_END}
  UDP 池： ${UDP_POOL_BASE}-${UDP_END}

  首次访问若证书未就绪，等 10-30 秒再试；
  查看日志： journalctl -u caddy -f / journalctl -u netdebug-a -f（蓝绿升级后可能切换到 netdebug-b）
  升级：     bash deploy/upgrade.sh <tarball>（蓝绿零中断，自动切换槽位 a/b）
  回滚：     bash deploy/rollback.sh [--yes]（切回另一个槽位）

  提醒：云厂商安全组需同步放行 80/443 与端口池段。
EOF
