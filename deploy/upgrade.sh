#!/usr/bin/env bash
#
# 蓝绿零中断升级（稳定入口代理版）：
#   - 校验安装包 → 在空闲槽位（/opt/netdebug-a 或 /opt/netdebug-b）预安装并构建，不影响线上；
#   - 新槽位用独立 HTTP/网关端口启动并做健康检查（旧实例继续服务现有连接）；
#   - 本机稳定入口代理 netdebug-proxy.service（127.0.0.1:19080 / 19082）按新连接切换后端：
#     新连接走新槽位，已经建立的设备/浏览器 WebSocket/长连接继续留在旧槽位，不断开；
#   - Caddy 固定反代到稳定入口代理；只有旧环境首次迁移到代理时才会平稳 reload 一次 Caddy，
#     之后的升级完全不重启/不重载 Caddy 与代理；
#   - 旧实例不立即停止：由后台回收器等待协议连接归零并超过宽限期后优雅停止；
#   - 任一步失败自动把代理新连接切回旧槽位并停止新实例；共享数据目录 /opt/netdebug-data 保留；
#   - 两个槽位交替使用，目标槽位若仍在服务上一版本活跃连接会先等待其排空停止。
#
# 用法： bash upgrade.sh /tmp/netdebug.tar.gz [保留备份份数，默认 5]
#
# 可选环境变量：
#   UPGRADE_CADDY_FILE               Caddy 站点配置（默认自动查找 /etc/caddy/sites/*.caddy 或 /etc/caddy/Caddyfile）
#   UPGRADE_RETIRE_GRACE_SECONDS     旧实例无活跃连接后的宽限秒数（默认 8）
#   UPGRADE_RETIRE_MAX_SECONDS       旧实例最长等待连接排空秒数（默认 86400；超时保留旧实例不强制停）
#   UPGRADE_WAIT_INACTIVE_SECONDS    目标槽位仍在排空时等待停止的秒数（默认 30）
#
# 兼容旧版单实例布局：首次从 /opt/netdebug + netdebug.service 升级时，数据迁到 /opt/netdebug-data，
# 新版本启动在槽位 b（端口 18080/18082），旧单实例继续服务已有连接到排空后回收；
# 若 Caddy 还直接反代槽位端口，会在首次切换为稳定入口代理时平稳 reload 一次。
set -euo pipefail

ARCHIVE="${1:?用法: upgrade.sh <tarball> [keep]}"
KEEP="${2:-5}"
LEGACY_DIR=/opt/netdebug
SLOT_A=/opt/netdebug-a
SLOT_B=/opt/netdebug-b
DATA_DIR="${UPGRADE_DATA_DIR:-/opt/netdebug-data}"
ENV_FILE=/etc/netdebug/env
ACTIVE_FILE=/etc/netdebug/active-slot
BACKUP_DIR=/opt/netdebug-backups
RETIRE_HELPER=/usr/local/lib/netdebug-retire-slot.sh
PROXY_HELPER=/usr/local/lib/netdebug-proxy.mjs
PROXY_HTTP_PORT=19080
PROXY_GW_PORT=19082
PROXY_ADMIN_PORT=19099
STAMP=$(date +%Y%m%d-%H%M%S)
HEALTH_FILE=/tmp/netdebug-health.$$.json
CADDY_FILE="${UPGRADE_CADDY_FILE:-}"
TARGET_INSTANCE=""
PUBLIC_INSTANCE_BEFORE=""

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }

slot_dir() {
  case "$1" in
    a) echo "$SLOT_A" ;;
    b) echo "$SLOT_B" ;;
    legacy) echo "$LEGACY_DIR" ;;
  esac
}
slot_unit() {
  case "$1" in
    a) echo netdebug-a.service ;;
    b) echo netdebug-b.service ;;
    legacy) echo netdebug.service ;;
  esac
}
slot_http() {
  case "$1" in
    b) echo 18080 ;;
    *) echo 8080 ;;
  esac
}
slot_gw() {
  case "$1" in
    b) echo 18082 ;;
    *) echo 8082 ;;
  esac
}

wait_health_port() {
  local port="$1" tries=0
  while [ "$tries" -lt 20 ]; do
    if curl -fsS --max-time 2 "http://127.0.0.1:${port}/api/health" >"$HEALTH_FILE" 2>/dev/null; then
      if grep -q '"ok":true' "$HEALTH_FILE"; then
        return 0
      fi
    fi
    sleep 0.5
    tries=$((tries + 1))
  done
  return 1
}

fetch_instance() {
  curl -fsS --max-time 2 "http://127.0.0.1:$1/api/health" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d));process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(s).instanceId||""));}catch{}});' 2>/dev/null \
    || true
}

public_host() {
  grep '^PUBLIC_HOST=' "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r' || true
}

public_instance_now() {
  local host
  host=$(public_host)
  [ -n "$host" ] || return 1
  curl -ksS --max-time 3 --resolve "${host}:443:127.0.0.1" "https://${host}/api/health" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d));process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(s).instanceId||""));}catch{}});' 2>/dev/null \
    || true
}

wait_public_instance_value() {
  local expected="$1" tries=0 host body
  [ -n "$expected" ] || return 1
  host=$(public_host)
  [ -n "$host" ] || return 1
  while [ "$tries" -lt 15 ]; do
    body=$(curl -ksS --max-time 3 --resolve "${host}:443:127.0.0.1" "https://${host}/api/health" 2>/dev/null || true)
    if printf '%s' "$body" | grep -q "\"instanceId\":\"${expected}\""; then
      return 0
    fi
    sleep 0.5
    tries=$((tries + 1))
  done
  return 1
}

wait_proxy_ready() {
  local tries=0
  while [ "$tries" -lt 24 ]; do
    if curl -fsS --max-time 1 "http://127.0.0.1:${PROXY_ADMIN_PORT}/status" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.25
    tries=$((tries + 1))
  done
  return 1
}

proxy_switch() {
  local http_port="$1" gw_port="$2"
  curl -fsS --max-time 2 -H 'Content-Type: application/json' \
    -d "{\"http\":${http_port},\"gw\":${gw_port}}" \
    "http://127.0.0.1:${PROXY_ADMIN_PORT}/switch" >/dev/null 2>&1
}

proxy_active_http() {
  curl -fsS --max-time 2 "http://127.0.0.1:${PROXY_ADMIN_PORT}/status" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d));process.stdin.on("end",()=>{try{process.stdout.write(String(JSON.parse(s).http));}catch{}});' 2>/dev/null \
    || true
}

reload_caddy() {
  # 不使用 --force，也不走会带 --force 的 systemctl reload：
  # Caddy 平稳 reload 保留不了被替换上游的旧 WebSocket，所以只在首次迁移到稳定代理时执行一次。
  caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1
}

[ -f "$ARCHIVE" ] || { echo "找不到安装包：$ARCHIVE"; exit 1; }
# 升级过程会删除/重建目标槽位目录，先离开调用者的当前目录，避免 cwd 落在被删除的槽位里
cd /

say "校验安装包"
LISTING=$(tar tzf "$ARCHIVE") || { echo "  安装包无法读取"; exit 1; }
printf '%s\n' "$LISTING" | grep -qx "package.json" || { echo "  安装包不完整（缺少 package.json）"; exit 1; }
echo "  → 安装包校验通过"

say "准备共享数据目录与配置"
if [ ! -f "$ENV_FILE" ]; then
  echo "  缺少环境配置文件：$ENV_FILE"
  exit 1
fi
if [ -d "$LEGACY_DIR/data" ] && [ ! -e "$DATA_DIR" ]; then
  mv "$LEGACY_DIR/data" "$DATA_DIR"
  echo "  → 已将旧数据目录迁移到 $DATA_DIR（旧实例通过已打开的文件句柄继续工作）"
fi
mkdir -p "$DATA_DIR" "$BACKUP_DIR"
chown -R netdebug:netdebug "$DATA_DIR"
if ! grep -q '^DB_PATH=' "$ENV_FILE"; then
  printf '\nDB_PATH=%s/netdebug.db\n' "$DATA_DIR" >> "$ENV_FILE"
fi
if ! grep -q '^TLS_DIR=' "$ENV_FILE"; then
  printf 'TLS_DIR=%s/tls\n' "$DATA_DIR" >> "$ENV_FILE"
fi

ACTIVE=""
if [ -f "$ACTIVE_FILE" ]; then
  ACTIVE=$(tr -d '[:space:]' < "$ACTIVE_FILE")
fi
case "$ACTIVE" in
  a|b) ;;
  *) ACTIVE="" ;;
esac
if [ -z "$ACTIVE" ]; then
  if [ -d "$LEGACY_DIR/packages/server" ]; then
    ACTIVE=legacy
  elif [ -d "$SLOT_A/packages/server" ]; then
    ACTIVE=a
    echo a > "$ACTIVE_FILE"
  elif [ -d "$SLOT_B/packages/server" ]; then
    ACTIVE=b
    echo b > "$ACTIVE_FILE"
  else
    echo "  无法确定当前运行槽位（找不到 /opt/netdebug-* 或旧版 /opt/netdebug）"
    exit 1
  fi
fi
if [ "$ACTIVE" = a ]; then
  TARGET=b
else
  TARGET=a
fi
if [ "$ACTIVE" = legacy ]; then
  TARGET=b
fi

TARGET_DIR=$(slot_dir "$TARGET")
TARGET_UNIT=$(slot_unit "$TARGET")
TARGET_HTTP=$(slot_http "$TARGET")
TARGET_GW=$(slot_gw "$TARGET")
OLD_UNIT=$(slot_unit "$ACTIVE")
OLD_HTTP=$(slot_http "$ACTIVE")
OLD_GW=$(slot_gw "$ACTIVE")
PUBLIC_INSTANCE_BEFORE=$(public_instance_now || true)
echo "  → 当前槽位：$ACTIVE；目标槽位：$TARGET（HTTP ${TARGET_HTTP} / 网关 ${TARGET_GW}）"

WAIT_INACTIVE="${UPGRADE_WAIT_INACTIVE_SECONDS:-30}"
if systemctl is-active --quiet "$TARGET_UNIT" 2>/dev/null; then
  echo "  … 目标槽位 $TARGET 仍在服务上一版本的活跃连接，等待其排空停止（最多 ${WAIT_INACTIVE}s）"
  waited=0
  while systemctl is-active --quiet "$TARGET_UNIT" 2>/dev/null && [ "$waited" -lt "$WAIT_INACTIVE" ]; do
    sleep 2
    waited=$((waited + 2))
  done
  if systemctl is-active --quiet "$TARGET_UNIT" 2>/dev/null; then
    echo "  ✗ 槽位 $TARGET 仍在运行活跃连接，暂不能覆盖；请稍后重试升级"
    exit 1
  fi
fi

say "在空闲槽位 $TARGET 预安装并构建（不影响线上 $ACTIVE）"
rm -rf "$TARGET_DIR"
mkdir -p "$TARGET_DIR"
tar xzf "$ARCHIVE" -C "$TARGET_DIR" --overwrite
cd "$TARGET_DIR"
corepack enable >/dev/null 2>&1 || true
if ! pnpm install --frozen-lockfile; then
  echo "  ✗ 依赖安装失败，线上服务保持不变"
  cd /
  rm -rf "$TARGET_DIR"
  exit 1
fi
if ! pnpm -r build; then
  echo "  ✗ 构建失败，线上服务保持不变"
  cd /
  rm -rf "$TARGET_DIR"
  exit 1
fi
chown -R netdebug:netdebug "$TARGET_DIR"
cd /
echo "  → 预构建完成"

say "备份共享数据目录"
if tar czf "$BACKUP_DIR/netdebug-data-$STAMP.tar.gz" -C "$(dirname "$DATA_DIR")" "$(basename "$DATA_DIR")" 2>/dev/null; then
  echo "  → $BACKUP_DIR/netdebug-data-$STAMP.tar.gz"
else
  echo "  ! 备份期间数据库正在写入（已有槽位保留 + 原数据不变），继续升级"
fi

say "安装 systemd 槽位单元与稳定入口代理"
for required in \
  "$TARGET_DIR/deploy/netdebug-a.service" \
  "$TARGET_DIR/deploy/netdebug-b.service" \
  "$TARGET_DIR/deploy/retire-slot.sh" \
  "$TARGET_DIR/deploy/netdebug-proxy.mjs" \
  "$TARGET_DIR/deploy/netdebug-proxy.service"; do
  if [ ! -f "$required" ]; then
    echo "  ✗ 安装包缺少必要文件：$(basename "$required")"
    rm -rf "$TARGET_DIR"
    exit 1
  fi
done
cp "$TARGET_DIR/deploy/netdebug-a.service" /etc/systemd/system/netdebug-a.service
cp "$TARGET_DIR/deploy/netdebug-b.service" /etc/systemd/system/netdebug-b.service
cp "$TARGET_DIR/deploy/netdebug-proxy.service" /etc/systemd/system/netdebug-proxy.service
mkdir -p "$(dirname "$RETIRE_HELPER")" "$(dirname "$PROXY_HELPER")"
cp "$TARGET_DIR/deploy/retire-slot.sh" "$RETIRE_HELPER"
cp "$TARGET_DIR/deploy/netdebug-proxy.mjs" "$PROXY_HELPER"
chmod 0755 "$RETIRE_HELPER" "$PROXY_HELPER"
systemctl daemon-reload

say "启动新实例 $TARGET（端口 ${TARGET_HTTP}）"
systemctl reset-failed "$TARGET_UNIT" >/dev/null 2>&1 || true
if ! systemctl start "$TARGET_UNIT"; then
  echo "  ✗ 新实例启动失败，旧实例 $OLD_UNIT 保持不变"
  journalctl -u "$TARGET_UNIT" -n 30 --no-pager || true
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
if ! wait_health_port "$TARGET_HTTP"; then
  echo "  ✗ 新实例健康检查失败，回滚并保持旧实例 $OLD_UNIT"
  journalctl -u "$TARGET_UNIT" -n 30 --no-pager || true
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
TARGET_INSTANCE=$(fetch_instance "$TARGET_HTTP")
if [ -z "$TARGET_INSTANCE" ]; then
  echo "  ✗ 新实例健康检查缺少 instanceId"
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
echo "  → 新实例健康检查通过（instanceId=${TARGET_INSTANCE}）"

say "确保稳定入口代理运行（19080/19082 仅本机）"
systemctl enable netdebug-proxy.service >/dev/null 2>&1 || true
systemctl reset-failed netdebug-proxy.service >/dev/null 2>&1 || true
if ! systemctl is-active --quiet netdebug-proxy.service 2>/dev/null; then
  if ! systemctl start netdebug-proxy.service; then
    echo "  ✗ 稳定入口代理启动失败，停止新实例并保持旧实例 $OLD_UNIT"
    journalctl -u netdebug-proxy.service -n 30 --no-pager || true
    systemctl stop "$TARGET_UNIT" 2>/dev/null || true
    exit 1
  fi
fi
if ! wait_proxy_ready; then
  echo "  ✗ 稳定入口代理未就绪，停止新实例并保持旧实例 $OLD_UNIT"
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
if ! proxy_switch "$OLD_HTTP" "$OLD_GW"; then
  echo "  ✗ 无法把稳定入口代理指向旧槽位，停止新实例"
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi

say "确认 Caddy 指向稳定入口代理"
if [ -z "$CADDY_FILE" ]; then
  CADDY_FILE=$(grep -lE 'reverse_proxy[[:space:]]+127\.0\.0\.1:(8080|18080|19080)' /etc/caddy/sites/*.caddy /etc/caddy/Caddyfile 2>/dev/null | head -n 1 || true)
fi
if [ -z "$CADDY_FILE" ] || [ ! -f "$CADDY_FILE" ]; then
  echo "  ✗ 找不到 Caddy 站点配置，停止新实例并保持旧实例"
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
CADDY_BAK="/tmp/netdebug-caddy-$$.bak"
cp "$CADDY_FILE" "$CADDY_BAK"
sed -i -E \
  -e "s#(reverse_proxy[[:space:]]+127\.0\.0\.1:)(8082|18082|19082)#\1${PROXY_GW_PORT}#g" \
  -e "s#(reverse_proxy[[:space:]]+127\.0\.0\.1:)(8080|18080|19080)#\1${PROXY_HTTP_PORT}#g" \
  "$CADDY_FILE"

if cmp -s "$CADDY_BAK" "$CADDY_FILE"; then
  echo "  → Caddy 已指向稳定入口代理（${PROXY_HTTP_PORT}/${PROXY_GW_PORT}），无需重载"
  rm -f "$CADDY_BAK"
else
  echo "  → 首次切换 Caddy 到稳定入口代理，执行一次平稳 reload（之后升级不再重载 Caddy）"
  if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
    echo "  ✗ 新 Caddy 配置校验失败，已还原并停止新实例"
    cp "$CADDY_BAK" "$CADDY_FILE"
    systemctl stop "$TARGET_UNIT" 2>/dev/null || true
    exit 1
  fi
  if ! reload_caddy; then
    echo "  ✗ Caddy reload 失败，已还原并停止新实例"
    cp "$CADDY_BAK" "$CADDY_FILE"
    reload_caddy || true
    systemctl stop "$TARGET_UNIT" 2>/dev/null || true
    exit 1
  fi
  if [ -n "$PUBLIC_INSTANCE_BEFORE" ] && ! wait_public_instance_value "$PUBLIC_INSTANCE_BEFORE"; then
    echo "  ✗ Caddy 切换到代理后公网健康未命中旧实例，自动还原并停止新实例"
    cp "$CADDY_BAK" "$CADDY_FILE"
    reload_caddy || true
    systemctl stop "$TARGET_UNIT" 2>/dev/null || true
    exit 1
  fi
  rm -f "$CADDY_BAK"
fi

say "切换新连接到新实例 $TARGET（已有连接保持不断）"
if ! proxy_switch "$TARGET_HTTP" "$TARGET_GW"; then
  echo "  ✗ 稳定入口代理切换失败，保持旧实例 $OLD_UNIT"
  proxy_switch "$OLD_HTTP" "$OLD_GW" || true
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
if [ "$(proxy_active_http)" != "$TARGET_HTTP" ] || ! wait_public_instance_value "$TARGET_INSTANCE"; then
  echo "  ✗ 公网健康检查未命中新实例，自动把新连接切回旧实例并停止新实例"
  proxy_switch "$OLD_HTTP" "$OLD_GW" || true
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
echo "  → 新连接已切到槽位 $TARGET（instanceId=${TARGET_INSTANCE}），已有连接保留原槽位"

echo "$TARGET" > "$ACTIVE_FILE"
systemctl enable "$TARGET_UNIT" >/dev/null 2>&1 || true
if [ "$OLD_UNIT" != "$TARGET_UNIT" ]; then
  systemctl disable "$OLD_UNIT" >/dev/null 2>&1 || true
fi

say "旧实例 $OLD_UNIT 后台排空回收"
if systemctl is-active --quiet "$OLD_UNIT" 2>/dev/null; then
  RETIRE_LOG="/var/log/netdebug-retire-${OLD_UNIT%.service}-${STAMP}.log"
  RETIRE_GRACE="${UPGRADE_RETIRE_GRACE_SECONDS:-8}"
  RETIRE_MAX="${UPGRADE_RETIRE_MAX_SECONDS:-86400}"
  nohup "$RETIRE_HELPER" "$OLD_UNIT" "$OLD_HTTP" "$ACTIVE" "$RETIRE_GRACE" "$RETIRE_MAX" >"$RETIRE_LOG" 2>&1 </dev/null &
  echo "  → 旧实例继续服务已有连接，协议连接归零 ${RETIRE_GRACE}s 后自动停止（日志：$RETIRE_LOG）"
else
  echo "  → 旧实例 $OLD_UNIT 当前未运行，无需回收"
fi

rm -f "$HEALTH_FILE"
echo "  ✓ 蓝绿切换完成：active=$TARGET，旧槽位=$ACTIVE"

say "清理旧数据备份（保留 $KEEP 份）"
ls -1t "$BACKUP_DIR"/netdebug-data-*.tar.gz 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm -f
ls -1t "$BACKUP_DIR"/netdebug-data-*.tar.gz 2>/dev/null | head -n "$KEEP" || true

say "完成"
