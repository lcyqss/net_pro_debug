#!/usr/bin/env bash
#
# 蓝绿升级后的旧实例排空回收器（后台运行）。
#
# 旧实例在 Caddy 切到新实例后不立即停止：继续服务已有设备连接与浏览器控制通道，
# 等健康检查中的协议连接数归零并超过宽限期后再优雅停止；若长时间仍有活跃连接，
# 达到最大等待时间后保留旧实例（绝不强制断开设备连接）。
#
# 用法：retire-slot.sh <旧 unit> <旧 HTTP 端口> <旧槽位标签> [宽限秒数=8] [最大等待秒数=86400]
set -u

UNIT="${1:?缺少 unit}"
PORT="${2:?缺少端口}"
LABEL="${3:-old}"
GRACE="${4:-8}"
MAX_WAIT="${5:-86400}"
TAG="netdebug-retire[${LABEL}]"

log() { echo "[$(date '+%F %T')] ${TAG} $*"; }

extract_connections() {
  node -e '
let s = "";
process.stdin.on("data", (d) => (s += d));
process.stdin.on("end", () => {
  try {
    const j = JSON.parse(s);
    const n = Object.values(j.connections || {}).reduce((a, b) => a + (Number(b) || 0), 0);
    process.stdout.write(String(n));
  } catch {
    process.stdout.write("0");
  }
});
' 2>/dev/null || echo 0
}

START=$(date +%s)
log "开始监控 ${UNIT}（HTTP ${PORT}），宽限 ${GRACE}s，最长等待 ${MAX_WAIT}s"

while true; do
  if ! systemctl is-active --quiet "$UNIT" 2>/dev/null; then
    log "${UNIT} 已停止，回收器退出"
    exit 0
  fi

  BODY=$(curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" 2>/dev/null || true)
  if [ -z "$BODY" ]; then
    log "${UNIT} 健康检查不可达，尝试停止旧实例"
    systemctl stop "$UNIT" 2>/dev/null || true
    exit 0
  fi

  REMAINING=$(printf '%s' "$BODY" | extract_connections)
  [ -n "$REMAINING" ] || REMAINING=0
  ELAPSED=$(( $(date +%s) - START ))

  if [ "$REMAINING" = "0" ] && [ "$ELAPSED" -ge "$GRACE" ]; then
    log "${UNIT} 已无活跃协议连接（已等待 ${ELAPSED}s），优雅停止旧实例"
    systemctl stop "$UNIT" 2>/dev/null || true
    exit 0
  fi

  if [ "$ELAPSED" -ge "$MAX_WAIT" ]; then
    log "${UNIT} 仍有 ${REMAINING} 个活跃协议连接，超过最大等待 ${MAX_WAIT}s；保留旧实例不强制停止"
    exit 0
  fi

  # 连接数变化时打一条日志，便于排查长时间残留的连接
  if [ "$REMAINING" != "0" ] && [ $((ELAPSED % 60)) -lt 2 ]; then
    log "${UNIT} 仍有 ${REMAINING} 个活跃协议连接，已等待 ${ELAPSED}s"
  fi
  sleep 2
done
