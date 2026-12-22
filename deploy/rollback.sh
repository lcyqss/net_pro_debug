#!/usr/bin/env bash
#
# 蓝绿零中断回滚：切回另一个槽位（两个槽位交替升级，非活动槽位通常保留上一版本代码）。
# 通过本机稳定入口代理只切换新连接的后端，已有连接保持在当前槽位；旧槽位后台等待排空后停止。
#
# 用法： bash rollback.sh [--yes]
#    --yes  跳过交互确认
set -euo pipefail

SLOT_A=/opt/netdebug-a
SLOT_B=/opt/netdebug-b
ENV_FILE=/etc/netdebug/env
ACTIVE_FILE=/etc/netdebug/active-slot
RETIRE_HELPER=/usr/local/lib/netdebug-retire-slot.sh
PROXY_ADMIN_PORT=19099
STAMP=$(date +%Y%m%d-%H%M%S)
TARGET_INSTANCE=""

ASSUME=no
if [ "${1:-}" = "--yes" ] || [ "${1:-}" = "-y" ]; then
  ASSUME=yes
fi

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
slot_dir() { case "$1" in a) echo "$SLOT_A" ;; b) echo "$SLOT_B" ;; esac; }
slot_unit() { case "$1" in a) echo netdebug-a.service ;; b) echo netdebug-b.service ;; esac; }
slot_http() { case "$1" in b) echo 18080 ;; *) echo 8080 ;; esac; }
slot_gw() { case "$1" in b) echo 18082 ;; *) echo 8082 ;; esac; }

wait_health_port() {
  local port="$1" tries=0
  while [ "$tries" -lt 20 ]; do
    if curl -fsS --max-time 2 "http://127.0.0.1:${port}/api/health" 2>/dev/null | grep -q '"ok":true'; then
      return 0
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
wait_public_instance_value() {
  local expected="$1" tries=0 host body
  [ -n "$expected" ] || return 1
  host=$(grep '^PUBLIC_HOST=' "$ENV_FILE" 2>/dev/null | tail -n 1 | cut -d= -f2- | tr -d '\r' || true)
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

if [ ! -f "$ACTIVE_FILE" ]; then
  echo "找不到 $ACTIVE_FILE，当前不是槽位部署，无法自动蓝绿回滚"
  exit 1
fi
ACTIVE=$(tr -d '[:space:]' < "$ACTIVE_FILE")
case "$ACTIVE" in
  a) TARGET=b ;;
  b) TARGET=a ;;
  *) echo "未知的当前槽位：$ACTIVE"; exit 1 ;;
esac
TARGET_DIR=$(slot_dir "$TARGET")
TARGET_UNIT=$(slot_unit "$TARGET")
TARGET_HTTP=$(slot_http "$TARGET")
TARGET_GW=$(slot_gw "$TARGET")
OLD_UNIT=$(slot_unit "$ACTIVE")
OLD_HTTP=$(slot_http "$ACTIVE")
OLD_GW=$(slot_gw "$ACTIVE")

if [ ! -d "$TARGET_DIR/packages/server" ] || [ ! -f "/etc/systemd/system/$TARGET_UNIT" ]; then
  echo "槽位 $TARGET（$TARGET_DIR）没有可回滚的版本"
  exit 1
fi
if ! systemctl is-active --quiet netdebug-proxy.service 2>/dev/null; then
  echo "稳定入口代理 netdebug-proxy.service 未运行，无法执行蓝绿回滚；请检查 systemctl status netdebug-proxy"
  exit 1
fi
if ! wait_proxy_ready; then
  echo "稳定入口代理管理接口不可达（127.0.0.1:${PROXY_ADMIN_PORT}）"
  exit 1
fi
if [ "$ASSUME" != yes ]; then
  read -r -p "确认把线上流量从槽位 $ACTIVE 切回槽位 $TARGET 吗？[y/N] " REPLY
  case "$REPLY" in
    [yY]) ;;
    *) echo "已取消"; exit 0 ;;
  esac
fi

say "启动回滚目标槽位 $TARGET（端口 ${TARGET_HTTP}）"
systemctl reset-failed "$TARGET_UNIT" >/dev/null 2>&1 || true
if ! systemctl start "$TARGET_UNIT"; then
  echo "  ✗ 目标槽位启动失败，当前槽位 $ACTIVE 不受影响"
  journalctl -u "$TARGET_UNIT" -n 30 --no-pager || true
  exit 1
fi
if ! wait_health_port "$TARGET_HTTP"; then
  echo "  ✗ 目标槽位健康检查失败，停止并保持当前槽位 $ACTIVE"
  journalctl -u "$TARGET_UNIT" -n 30 --no-pager || true
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
TARGET_INSTANCE=$(fetch_instance "$TARGET_HTTP")
[ -n "$TARGET_INSTANCE" ] || { echo "  ✗ 缺少 instanceId"; systemctl stop "$TARGET_UNIT" 2>/dev/null || true; exit 1; }

say "把新连接切到槽位 $TARGET（已有连接保持不断）"
if ! proxy_switch "$TARGET_HTTP" "$TARGET_GW"; then
  echo "  ✗ 稳定入口代理切换失败，保持当前槽位 $ACTIVE"
  proxy_switch "$OLD_HTTP" "$OLD_GW" || true
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi
if [ "$(proxy_active_http)" != "$TARGET_HTTP" ] || ! wait_public_instance_value "$TARGET_INSTANCE"; then
  echo "  ✗ 公网健康检查未命中回滚目标，切回当前槽位"
  proxy_switch "$OLD_HTTP" "$OLD_GW" || true
  systemctl stop "$TARGET_UNIT" 2>/dev/null || true
  exit 1
fi

echo "$TARGET" > "$ACTIVE_FILE"
systemctl enable "$TARGET_UNIT" >/dev/null 2>&1 || true
systemctl disable "$OLD_UNIT" >/dev/null 2>&1 || true

say "旧槽位 $OLD_UNIT 后台排空回收"
if systemctl is-active --quiet "$OLD_UNIT" 2>/dev/null; then
  RETIRE_LOG="/var/log/netdebug-retire-${OLD_UNIT%.service}-${STAMP}.log"
  nohup "$RETIRE_HELPER" "$OLD_UNIT" "$OLD_HTTP" "$ACTIVE" "${UPGRADE_RETIRE_GRACE_SECONDS:-8}" "${UPGRADE_RETIRE_MAX_SECONDS:-86400}" >"$RETIRE_LOG" 2>&1 </dev/null &
  echo "  → 旧槽位继续服务已有连接，日志：$RETIRE_LOG"
fi

echo "  ✓ 已回滚：active=$TARGET（instanceId=${TARGET_INSTANCE}）"
