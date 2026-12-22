# 部署手册

目标环境：Debian 12 / Ubuntu 22.04（2C2G），AlmaLinux 8 亦可（步骤见文末差异）。
本文以 `debug.example.com` → `203.0.113.10` 为例。

## 一键部署（推荐）

全新系统上只需要三步：

```bash
# 本机：打包并上传
git archive --format=tar.gz -o /tmp/netdebug.tar.gz HEAD
scp /tmp/netdebug.tar.gz root@<VPS>:/tmp/

# 服务器：一条命令装完（Node / Caddy / systemd / 防火墙 / 证书）
DOMAIN=debug.example.com PASSWORD='你的强密码' bash /tmp/install.sh
```

脚本会自动识别 dpkg / rpm 系发行版，安装 Node 24 与 Caddy，建用户、装依赖、构建、
写配置、开防火墙、启用 systemd，并等待 Let's Encrypt 签证书。

想先看它要做什么，加 `DRY_RUN=1` 只打印不执行。可调参数：`UDP_POOL_BASE`、`UDP_POOL_SIZE`。

下面是等价的手工步骤，用于排障或定制。

## 0. 前置条件

| 项 | 要求 |
|---|---|
| DNS | `A  debug.example.com  →  <VPS IPv4>` |
| 端口 | 80/tcp、443/tcp（Caddy）、50000-50031/tcp+udp（协议端口池） |
| 系统 | systemd、Node.js 24、Caddy 2 |

> **Cloudflare 用户注意**：橙色云朵（代理模式）只转发 HTTP(S) 常用端口，
> 会导致 TCP/UDP 端口池完全不可用。这个域名必须设为 **DNS only（灰色云朵）**。

## 1. 安装运行时

### Debian 12 / Ubuntu 22.04

```bash
apt update && apt install -y curl ca-certificates gnupg
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt install -y nodejs build-essential git

# Caddy（官方源）
apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
  | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
  > /etc/apt/sources.list.d/caddy-stable.list
apt update && apt install -y caddy
```

### AlmaLinux 8 / Rocky 8

```bash
dnf install -y git tar
curl -fsSL https://rpm.nodesource.com/setup_24.x -o /tmp/nodesetup.sh && bash /tmp/nodesetup.sh
dnf install -y nodejs
# Caddy：dnf install -y 'dnf-command(copr)' && dnf copr enable -y @caddy/caddy && dnf install -y caddy
```

## 2. 部署应用

```bash
# 本机打包（只含已跟踪文件）
git archive --format=tar.gz -o /tmp/netdebug.tar.gz HEAD
scp /tmp/netdebug.tar.gz root@203.0.113.10:/tmp/

# 服务器上
useradd -r -s /sbin/nologin netdebug
mkdir -p /opt/netdebug-a /opt/netdebug-data && tar xzf /tmp/netdebug.tar.gz -C /opt/netdebug-a
cd /opt/netdebug-a
corepack enable && corepack prepare pnpm@10.33.2 --activate
pnpm install --frozen-lockfile
pnpm -r build
chown -R netdebug:netdebug /opt/netdebug-a /opt/netdebug-data
```

> 2G 内存的机器上 `pnpm -r build` 实测可用（vite 构建约 5s）。
> 若紧张，可改为本地构建后只上传 `apps/web/dist` 与 `packages/*/dist`，服务器上
> `pnpm install --prod` 装运行时依赖。

## 3. 配置

```bash
mkdir -p /etc/netdebug
cat > /etc/netdebug/env <<'EOF'
PASSWORD=<强密码>
HTTP_PORT=8080
HTTP_HOST=127.0.0.1
PUBLIC_HOST=debug.example.com
DB_PATH=/opt/netdebug-data/netdebug.db
TLS_DIR=/opt/netdebug-data/tls
UDP_POOL_BASE=50000
UDP_POOL_SIZE=32
MAX_SESSIONS=100
COOKIE_SECURE=true
NODE_ENV=production
LOG_LEVEL=info
EOF
chmod 600 /etc/netdebug/env

cp /opt/netdebug-a/deploy/netdebug-a.service /opt/netdebug-a/deploy/netdebug-b.service /opt/netdebug-a/deploy/netdebug-proxy.service /etc/systemd/system/
install -d -m 0755 /usr/local/lib
install -m 0755 /opt/netdebug-a/deploy/netdebug-proxy.mjs /usr/local/lib/netdebug-proxy.mjs
install -m 0755 /opt/netdebug-a/deploy/retire-slot.sh /usr/local/lib/netdebug-retire-slot.sh
echo a > /etc/netdebug/active-slot
systemctl daemon-reload
systemctl enable --now netdebug-proxy netdebug-a
systemctl status netdebug-proxy netdebug-a --no-pager
```

## 4. 反向代理

```bash
# 仓库模板已改为反代稳定入口代理 127.0.0.1:19080/19082
cp /opt/netdebug-a/deploy/Caddyfile /etc/caddy/Caddyfile
mkdir -p /var/log/caddy && chown caddy:caddy /var/log/caddy
systemctl reload caddy
journalctl -u caddy -n 20 --no-pager   # 确认证书申请成功
```

## 5. 防火墙

### firewalld（AlmaLinux / Rocky）

```bash
firewall-cmd --permanent --add-service=http --add-service=https
firewall-cmd --permanent --add-port=50000-50031/tcp
firewall-cmd --permanent --add-port=50000-50031/udp
firewall-cmd --reload
firewall-cmd --list-all
```

### ufw（Debian / Ubuntu）

```bash
ufw allow 22/tcp
ufw allow 80,443/tcp
ufw allow 50000:50031/tcp
ufw allow 50000:50031/udp
ufw enable
```

> 云厂商的**安全组**是独立的一道，必须同步放行，否则 firewalld/ufw 开了也没用。

## 6. 验收

```bash
# 控制台
curl -I https://debug.example.com/

# 健康检查
curl -s https://debug.example.com/api/health

# 完整链路（在本地仓库根目录执行）
BASE_URL=https://debug.example.com PASSWORD=<密码> \
  UDP_HOST=debug.example.com node packages/server/scripts/e2e.mjs

# 真实 UI 截图
BASE_URL=https://debug.example.com PASSWORD=<密码> \
  node packages/server/scripts/capture-ui.mjs
```

## 7. 多用户模式（可选）

默认是单口令模式。要启用账号体系，改 `/etc/netdebug/env`：

```bash
AUTH_MODE=accounts            # 或 both：旧口令继续可用，适合平滑迁移
ADMIN_USER=admin
ADMIN_PASSWORD=<初始密码>
DB_PATH=/opt/netdebug-data/netdebug.db
```

首次启动且用户表为空时，会用 `ADMIN_*` 创建管理员（`both` 模式下同样会创建）。
启动日志里会提示管理员是否创建成功。

然后重启并验证：

```bash
systemctl restart netdebug-a
curl -s http://127.0.0.1:8080/api/health | jq .limits

# 管理员登录
curl -s -X POST https://<域名>/api/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<密码>"}' -c /tmp/nd.cookie

# 用户列表
curl -s https://<域名>/api/admin/users -b /tmp/nd.cookie
```

浏览器登录后右上角出现「用户管理」入口。

### 数据库

- 位置：`/opt/netdebug-data/netdebug.db`（两槽位共享，可用 `DB_PATH` 改）
- 引擎：Node 内置 `node:sqlite`，WAL 模式，会同时存在 `.db-wal` / `.db-shm`
- **备份必须连同 WAL 一起**，或者先停服务再拷：

```bash
tar czf /root/netdebug-db-$(date +%F).tar.gz -C /opt netdebug-data
```

- 会话过期清理与审计裁剪（保留 90 天）由服务内每分钟的巡检完成，不需要额外 cron。

### 从单口令切到账号

1. 设 `AUTH_MODE=both` + `ADMIN_USER/ADMIN_PASSWORD`，重启
2. 用管理员登录，在「用户管理」里给每个人建号
3. 所有人切到账号登录后，把 `AUTH_MODE` 改成 `accounts`，`PASSWORD` 可以删掉
4. 回滚只需改回 `AUTH_MODE=password`，数据库留着不影响

## 7.1 HTTPS 调试端点

HTTP 调试端点可以切换成 HTTPS（控制台不再受 HSTS 影响，浏览器也能直接打开调试地址）。

**默认行为**：首次启动自动生成自签证书，放在 `/opt/netdebug-data/tls/`，
权限 600，之后每次启动复用；剩余有效期不足 30 天会自动重建。

**换成真证书**（推荐，这样设备校验证书也能通过）：

```bash
# 1. 申请通配证书（DNS-01），例如 *.example.com
#    在域名商加一条 _acme-challenge TXT 记录，用 certbot 的 dns 插件签
certbot certonly --manual --preferred-challenges dns -d '*.example.com'

# 2. 拷到应用能读的位置
mkdir -p /etc/netdebug
cp /etc/letsencrypt/live/example.com/fullchain.pem /etc/netdebug/
cp /etc/letsencrypt/live/example.com/privkey.pem /etc/netdebug/
chown root:netdebug /etc/netdebug/*.pem
chmod 640 /etc/netdebug/*.pem

# 3. 写进 /etc/netdebug/env
TLS_CERT_FILE=/etc/netdebug/fullchain.pem
TLS_KEY_FILE=/etc/netdebug/privkey.pem

# 4. 重启
systemctl restart netdebug-a
```

启动日志里会打印用的是哪种证书：

```
HTTPS 调试端点使用外部证书   {"source":"file","subject":"CN=*.example.com", ...}
HTTPS 调试端点使用自签证书   {"source":"self-signed", ...}
```

**注意**：证书不会自动申请（没有内置 ACME）。用 Let's Encrypt 的话记得配一条 cron
把新证书拷到配置路径，应用会按 `TLS_RELOAD_MINUTES` 自动热加载（也可发 `SIGHUP` 或重启活动槽位）。

## 8. 升级（蓝绿零中断）

推荐用脚本；服务器端副本为 `/root/upgrade.sh`（改过 `deploy/upgrade.sh` 记得同步）：

```bash
# 本机
git archive --format=tar.gz -o /tmp/netdebug.tar.gz HEAD
scp /tmp/netdebug.tar.gz root@<vps>:/tmp/

# 服务器
bash /root/upgrade.sh /tmp/netdebug.tar.gz
```

脚本会：校验安装包 → 在空闲槽位（`/opt/netdebug-a` 或 `/opt/netdebug-b`）预解包并完成 `pnpm install` / `pnpm -r build`（不影响线上）→
备份共享数据 `/opt/netdebug-data` → 启动新槽位并直连健康检查 → 让稳定入口代理 `netdebug-proxy` 把新 HTTP 请求 / 新 WebSocket
切到新槽位（确认公网 `/api/health` 的 `instanceId` 命中新实例）→ 更新 `/etc/netdebug/active-slot` 并启用新槽位/禁用旧槽位 →
旧槽位继续服务已有设备连接与浏览器控制 WebSocket，后台回收器等待协议连接归零后停止。Caddy 固定反代 `127.0.0.1:19080/19082`，
升级时不重启代理也不重载 Caddy。

零中断范围：已有设备连接、经 Caddy 的浏览器控制 WebSocket 与 `/s/*` 长请求不断开；新请求立即由新版本处理。
旧环境首次迁移到稳定代理时 Caddy 会平稳 `reload` 一次，之后升级不再触碰 Caddy。

回滚（切回另一槽位，同样通过代理零中断）：

```bash
bash /root/rollback.sh --yes
```

排查命令：

```bash
cat /etc/netdebug/active-slot
systemctl status netdebug-proxy netdebug-a netdebug-b --no-pager
curl -s http://127.0.0.1:19099/status
journalctl -u netdebug-a -n 80 --no-pager   # 或 netdebug-b / netdebug-proxy
```

## 9. 排障

| 现象 | 排查 |
|---|---|
| 控制台 502 | `systemctl status netdebug-proxy netdebug-a netdebug-b`；确认 `/etc/netdebug/active-slot` 对应槽位在跑且 Caddy 反代到 `127.0.0.1:19080/19082`，`curl -s http://127.0.0.1:19099/status` 查看代理后端 |
| 端口分配超时 | 端口池段是否放行；`ss -lnup \| grep 5000` 看是否真绑上了 |
| 设备能发不能收 | 回包走同一 socket，检查本机防火墙出站策略（一般无限制） |
| 证书申请失败 | 80 端口是否可达；DNS 是否已生效（`dig +short`） |
| WebSocket 连不上 | Caddy 需能透传 Upgrade 头（默认支持）；检查 `COOKIE_SECURE=true` 时是否用 https 访问 |
