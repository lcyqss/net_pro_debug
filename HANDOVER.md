# 项目交接手册（HANDOVER）

> 最后核对：2026-12-23 · 线上状态：运行中、健康检查正常（`authMode=both`）
> 目标读者：第一次接手本项目的人。按本文 §1 的清单走一遍，即可独立开发、发布和排障。

---

## 0. 一分钟了解

**协议调试工作台（ProtoBench）**：面向个人与小团队的独立多协议实时调试工作台。
在公网服务器上提供 UDP / TCP / HTTP(S) / WebSocket(S) / MQTT(S) 五种服务端，
把设备发到端口的报文实时推到网页，支持反向回包、服务端规则（自动响应 / 循环 / 回声）、
调试项目、自动化场景、客户端探测、录制回放，以及 MCP 与本地 Agent 的本地/远端对照调试。

| 项 | 值 |
|---|---|
| 线上控制台 | <https://debug.example.com> |
| GitHub | `git@github.com:your-org/protobench.git`（分支 `main`，网页：<https://github.com/your-org/protobench>） |
| 服务器 | `203.0.113.10`（AlmaLinux 8.9，2C2G，root） |
| 应用部署目录 | `/opt/netdebug` |
| 运行时配置 | `/etc/netdebug/env` |
| 进程管理 | systemd 蓝绿双槽位 `netdebug-a.service`（`127.0.0.1:8080/8082`）/ `netdebug-b.service`（`127.0.0.1:18080/18082`）+ 稳定入口代理 `netdebug-proxy.service`（`127.0.0.1:19080/19082`），Caddy 固定反代到代理 |
| 反向代理 | Caddy 2（Let's Encrypt 自动证书），80/443 |
| 调试端口池 | TCP `50000-50399`、UDP `50000-50031` |

文档地图：

| 文档 | 内容 |
|---|---|
| [README.md](README.md) | 项目总览、功能、环境变量、快速开始 |
| [docs/DESIGN.md](docs/DESIGN.md) | 架构与设计 |
| [docs/MCP.md](docs/MCP.md) | MCP Server、本地 Agent 与本地/远端对照调试 |
| [docs/DEPLOY.md](docs/DEPLOY.md) | 部署手册（全新安装 / 升级 / 回滚 / 排障） |
| [docs/MULTIUSER.md](docs/MULTIUSER.md) | 多用户方案与实施记录 |
| [docs/UI.md](docs/UI.md) | 界面重构方案与实施记录 |
| [docs/AUDIT.md](docs/AUDIT.md) | 两轮代码审查记录（约 20 项修复） |
| **本文件** | 交接总入口：凭据、发布流程、运维、待办 |

---

## 1. 接手清单（按顺序做一遍）

1. **拿到工作副本**（本目录）。确认以下两个本地文件存在（都在 `.gitignore` 里，不会随仓库走）：
   - `tools/.vps.env`：服务器 SSH 凭据（`VPS_HOST/VPS_PORT/VPS_USER/VPS_PASS`）
   - `tools/node_modules/`：`tools/` 下脚本的依赖；缺失就执行 `cd tools && pnpm install`
2. **验证 SSH 通道**：
   ```bash
   node tools/vps.mjs run 'hostname; systemctl is-active netdebug caddy'
   ```
   期望输出 `netdebug`、`caddy` 都是 `active`。失败时先用 `ssh root@203.0.113.10` 手工确认密码和网络。
3. **查看线上配置**（真实值只在服务器上）：
   ```bash
   node tools/vps.mjs run 'sed "s/=.*/=<redacted>/" /etc/netdebug/env'
   ```
   需要看真实值时执行 `cat /etc/netdebug/env`（见 §3.6）。
4. **打开控制台** <https://debug.example.com> 登录：
   - 管理员账号：用户名 `admin`，密码见 `/etc/netdebug/env` 的 `ADMIN_PASSWORD`
   - 旧单口令（`both` 模式仍有效）：`PASSWORD` 字段
5. **确认线上模式与配额**：
   ```bash
   curl -s https://debug.example.com/api/me        # 未登录会返回 {"authenticated":false,"authMode":"both"}
   curl -s https://debug.example.com/api/health
   ```
6. **本地构建与单测**：
   ```bash
   pnpm install
   pnpm -r build
   pnpm -r test        # shared 21 项 + core 29 项 + server 28 项
   ```
7. **跑一遍线上端到端**（需要旧单口令；线上是 `both` 模式所以可用）：
   ```bash
   BASE_URL=https://debug.example.com PASSWORD=<旧口令> UDP_HOST=debug.example.com \
     E2E_TIMEOUT=60000 node packages/server/scripts/e2e.mjs
   ```
   期望 76/76。跨境链路偶发 UDP 丢包，重跑即可。
8. **确认备份与回滚**：`/opt/netdebug-backups/` 应有多份 `netdebug-<时间戳>.tar.gz`（保留 5 份）。回滚命令见 §3.8。
9. **确认域名/DNS 归属**：`example.com` 的 `A` 记录指向 `203.0.113.10`。
   **如果用 Cloudflare 托管 DNS，必须设为 DNS-only（灰云）**——橙色云只转发 80/443，端口池会完全不可用。
10. **确认 GitHub 权限**：仓库在 `your-org` 名下（通常为私有），确认你的 GitHub 账号有读写权限，并配好 SSH key 或 PAT。

---

## 2. 仓库与 Git

```text
origin  git@github.com:your-org/protobench.git   （分支 main）
```

- 工作区分支：`main`。提交历史是线性开发记录（浅显的任务式提交，如 `feat(U4): …`、`fix(ui): …`）。
- 本机 git 配置了 `core.sshCommand`，用专用密钥 `~/.ssh/id_ed25519_netdebug` 认证。
  **换机器后**需要重新配置：
  ```bash
  git config core.sshCommand "ssh -i <你的密钥> -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
  ```
  或改用 HTTPS + Personal Access Token。
- 若所在网络屏蔽了 22 端口（例如走公司代理/校园网），可临时用 GitHub 的 443 入口推送：
  ```bash
  GIT_SSH_COMMAND="ssh -i <密钥> -o IdentitiesOnly=yes -p 443" \
    git push ssh://git@ssh.github.com:443/your-org/protobench.git main
  ```
- 常用命令：
  ```bash
  pnpm -r build      # 构建全部包
  pnpm -r test       # 单元测试
  pnpm -r typecheck  # 类型检查
  ```
- 打包发布用的归档只包含已跟踪文件（`data/`、`node_modules/`、`dist/` 等已被忽略）：
  ```bash
  git archive --format=tar.gz -o /tmp/netdebug.tar.gz HEAD
  ```

### 目录结构

```text
packages/
  shared/   协议常量、HEX/ASCII/base64 编解码、类型、zod schema（前后端共用）
  core/     协议引擎与工作区管理（无框架依赖）：Workspace/WorkspaceManager、PortPool、
            RingLog、FloodGuard、engines/{udp,tcp,http,ws,mqtt}.ts
  agent/    本地 Agent CLI（WSS /agent、本地协议探测）
  server/   Fastify 应用：index.ts（装配/登录/健康/静态）、control.ts（控制通道）、
            agents.ts（AgentHub）、projects.ts（项目/目标/对比/Agent API）、
            compare.ts（对照差异引擎）、mcp.ts（MCP Server）、admin.ts（管理接口）、
            store.ts/db.ts（SQLite）、auth.ts、tls.ts、config.ts
apps/
  web/      Vue 3 + Vite + Tailwind 工作台
docs/       架构、MCP、界面、部署、审查记录、截图
deploy/     install.sh / upgrade.sh / rollback.sh / netdebug-{a,b}.service / netdebug-proxy.{service,mjs} / retire-slot.sh / netdebug.service（旧单实例兼容） / Caddyfile / env.example
tools/      本地运维与探测脚本（见 §5.3）
packages/server/scripts/   e2e.mjs、acceptance.mjs、capture-ui.mjs
.github/workflows/ci.yml   GitHub Actions：构建 / 类型检查 / 单测
```

---

## 3. 线上部署

### 3.1 拓扑

```text
浏览器 ── HTTPS/WSS (443) ──► Caddy ──► 稳定入口代理 127.0.0.1:19080
                                          ├─ 新 HTTP 请求 → 活动槽位 a:8080 或 b:18080
                                          └─ 已建立 WebSocket 粘滞在原槽位直到断开
设备 ──► 公网 50000-50399/tcp、50000-50031/udp ──► 协议引擎（按工作区分配端口，槽位端口）
/s/* 长连接 ──► Caddy ──► 代理 127.0.0.1:19082 ──► 活动槽位网关 8082 或 18082
```

- 控制台、`/api/*`、`/control`（WebSocket）都经 Caddy 固定反代到本机稳定入口代理 `127.0.0.1:19080`（`netdebug-proxy.service`），代理把每个新 HTTP 请求转发到当前活动槽位（`/etc/netdebug/active-slot` 或管理接口 `/switch` 指定），每个新的 WebSocket/Upgrade 连接在握手时绑定当时的槽位并保持不断。
- `/s/*` 路径 Token 入口由 Caddy 原样反代到代理 `127.0.0.1:19082`，再由代理转到活动槽位的本机网关（8082/18082，应用内 `startSharedGateway`，仅本机监听），支持 HTTP、WSS 与 MQTT over WSS（`/s/<token>/mqtt` 桥接到 aedes broker）；对应 Caddyfile 的 `handle /s/*` 规则。
- 升级时只通过代理管理接口（`127.0.0.1:19099`）切换后端：新 HTTP 请求与新 WebSocket 立刻走新槽位，已建立的设备连接、浏览器 `/control` WebSocket 与进行中的 `/s/*` 长请求都留在旧槽位不断开；旧槽位由后台回收器等待协议连接归零后停止。Caddy 与代理本身不重启、不重载（仅旧环境首次迁移到代理时 Caddy 平稳 reload 一次）。
- 协议调试端口直连应用，不经 Caddy；监听 `BIND_HOST`（有 IPv6 网卡默认 `::` 双栈，本次线上 IPv6 禁用并显式设置 `BIND_HOST=0.0.0.0`）。槽位端口池范围相同但 bind 失败会自动换下一个端口，旧槽位仍占用的端口不会被新槽位重复分配。
- Caddy 负责控制台的 Let's Encrypt 证书；调试端点的 HTTPS 证书是应用自己管的（见 §3.10）。

### 3.2 文件与目录

| 路径 | 用途 |
|---|---|
| `/opt/netdebug-a`、`/opt/netdebug-b` | 蓝绿双槽位代码、构建产物、`node_modules`（属主 `netdebug:netdebug`；非活动槽位保留上一版本代码） |
| `/opt/netdebug` | 旧单实例布局目录（首次蓝绿迁移后不再运行，可人工清理或留作应急） |
| `/opt/netdebug-data` | **共享运行时数据目录**（两个槽位都用它；`DB_PATH=/opt/netdebug-data/netdebug.db`、`TLS_DIR=/opt/netdebug-data/tls`） |
| `/opt/netdebug-data/netdebug.db`（+`-wal`/`-shm`） | SQLite 数据库（WAL，所有认证模式均打开；单口令模式仅用 `rules` 表保存 `pw:` 浏览器偏好规则）：含 `users/sessions/audit_log/rules/workspace_tokens/notification_settings/event_history/scenarios/client_presets/api_tokens` |
| `/opt/netdebug-data/tls/self-signed.{crt,key}` | HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 调试端点共用的自签证书 |
| `/opt/netdebug-backups/` | 升级前共享数据目录快照 `netdebug-data-*.tar.gz`（保留 5 份）与旧版整目录备份 |
| `/etc/netdebug/active-slot` | 当前活动槽位 `a` 或 `b`（代理启动时也据此初始化后端） |
| `/etc/systemd/system/netdebug-a.service`、`netdebug-b.service` | 两个槽位的应用 unit（来自 `deploy/netdebug-a.service` / `deploy/netdebug-b.service`，端口通过 `/usr/bin/env` 覆盖） |
| `/etc/systemd/system/netdebug-proxy.service` | 稳定入口代理 unit（来自 `deploy/netdebug-proxy.service`，固定 19080/19082/19099，升级时不重启） |
| `/usr/local/lib/netdebug-proxy.mjs`、`/usr/local/lib/netdebug-retire-slot.sh` | 代理脚本与旧槽位后台排空回收脚本（升级时从目标槽位 `deploy/` 复制） |
| `/etc/netdebug/env` | 运行时环境变量（`chmod 600`，**含口令**；含 `DB_PATH`/`TLS_DIR`，槽位端口由 unit 的 `ExecStart=/usr/bin/env` 覆盖） |
| `/etc/caddy/sites/debug.caddy` | Caddy 站点配置（固定反代 `127.0.0.1:19080` 与 `127.0.0.1:19082`） |
| `/var/log/caddy/netdebug.log` | Caddy 访问日志（10MB 轮转保留 5 份） |
| `/var/log/netdebug-retire-*.log` | 旧槽位后台排空回收日志 |
| `/root/upgrade.sh`、`/root/rollback.sh` | 服务器端升级/回滚脚本（`deploy/` 里的副本） |

### 3.3 服务与进程

```bash
cat /etc/netdebug/active-slot    # 当前活动槽位 a 或 b
systemctl status netdebug-a      # 槽位 A（8080/8082）
systemctl status netdebug-b      # 槽位 B（18080/18082）
systemctl status netdebug-proxy  # 稳定入口代理（19080/19082/19099）
systemctl status caddy           # 反向代理
journalctl -u netdebug-a -f      # 当前槽位应用日志（b 同理）
journalctl -u netdebug-proxy -f  # 代理日志（backend switched 等）
journalctl -u caddy -f           # Caddy 日志
```

槽位单元 `netdebug-a.service` / `netdebug-b.service` 要点：

- `User=netdebug`，`WorkingDirectory=/opt/netdebug-a` 或 `/opt/netdebug-b`，`EnvironmentFile=/etc/netdebug/env`
- 启动命令：`/usr/bin/env HTTP_PORT=8080 SHARED_GATEWAY_PORT=8082 DB_PATH=/opt/netdebug-data/netdebug.db TLS_DIR=/opt/netdebug-data/tls /usr/bin/node --disable-warning=ExperimentalWarning /opt/netdebug-a/packages/server/dist/index.js`（b 槽位为 18080/18082 与 `/opt/netdebug-b`）；`/usr/bin/env` 覆盖 env 文件中的旧 `HTTP_PORT`，确保两个槽位端口独立
- 沙箱：`ProtectSystem=strict`、`PrivateDevices`、`RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6`、
  `ReadWritePaths=/opt/netdebug-a /opt/netdebug-data`（b 同理）、`MemoryMax=1536M`、`TasksMax=512`、`LimitNOFILE=65535`
- `Restart=always`；升级脚本会拷贝最新 unit 并 `daemon-reload`，不再依赖手工同步

代理 `netdebug-proxy.service`：

- 监听 `127.0.0.1:19080`（控制台/API/control）、`127.0.0.1:19082`（/s/* 网关转发）、`127.0.0.1:19099`（本机管理接口 `/status`、`/switch`）
- 普通 HTTP 请求按请求级转发到当前活动槽位（Caddy 复用 keep-alive 连接也能立刻走新槽位）；WebSocket/Upgrade 连接在握手时绑定槽位并保持到断开；升级时不重启、不重载代理
- 主动 `systemctl restart netdebug-proxy` 会断开经代理的所有浏览器/长连接（仅日常维护需要时执行；升级脚本不会重启它）

### 3.4 端口与防火墙

| 端口 | 用途 |
|---|---|
| 80/443 | Caddy（HTTP 跳转 / 控制台 HTTPS） |
| 50000-50399 / tcp | TCP、HTTP(S)、WebSocket、MQTT 共用端口池（400 个） |
| 50000-50031 / udp | UDP 端口池（32 个） |
| 127.0.0.1:8080 | 应用内部监听（不对外） |

AlmaLinux 用 firewalld：

```bash
firewall-cmd --list-all
firewall-cmd --permanent --add-port=50000-50399/tcp
firewall-cmd --permanent --add-port=50000-50031/udp
firewall-cmd --reload
```

> 云厂商**安全组**是独立的一道，必须同步放行，否则 firewalld 开了也没用。

### 3.5 线上当前配置（2026-12-20 核对）

`/api/health` 返回的生效值：

```json
{
  "limits": {
    "maxSessions": 100, "maxSessionsPerIp": 10,
    "maxMessageBytes": 1048576, "maxMessagesPerSecond": 200,
    "httpTimeoutMs": 30000, "maxPortsPerUser": 5, "maxSocketsPerUser": 10
  },
  "pools": {
    "udp": { "base": 50000, "size": 32, "inUse": 0, "available": 32 },
    "tcp": { "base": 50000, "size": 400, "inUse": 0, "available": 400 }
  }
}
```

认证模式为 **`both`**：旧单口令和账号登录都接受。管理员用户名为 `admin`。
（真实值以 `/etc/netdebug/env` 为准。）

### 3.6 凭据（重要，均不在仓库里）

| 凭据 | 位置 | 说明 |
|---|---|---|
| VPS SSH | `tools/.vps.env`（本地，gitignore） | `VPS_HOST` / `VPS_PORT` / `VPS_USER` / `VPS_PASS`，root 密码认证 |
| 旧单口令 | `/etc/netdebug/env` 的 `PASSWORD` | `password` / `both` 模式有效 |
| 管理员 `admin` 密码 | `/etc/netdebug/env` 的 `ADMIN_PASSWORD` | **仅首次建库（users 表为空）时用于创建账号**；之后改它不会改已有账号 |
| 管理员在线重置 | 登录后右上角「管理」→ 用户管理 → 重置密码 | 推荐；新密码只显示一次 |
| 服务器上的会话/证书 | `/etc/netdebug/env`、`/opt/netdebug-data/tls/` | — |

**管理员密码忘记时**（可在线重置则优先用管理页；完全进不去时用服务器脚本改库）：

```bash
node tools/vps.mjs run 'cd /opt/netdebug-a && node --disable-warning=ExperimentalWarning --input-type=module -e "
import { openDatabase } from \"./packages/server/dist/db.js\";
import { UserStore } from \"./packages/server/dist/store.js\";
import { hashPassword } from \"./packages/server/dist/auth.js\";
const db = openDatabase(\"/opt/netdebug-data/netdebug.db\");
const users = new UserStore(db);
const u = users.findByUsername(\"admin\");
users.update(u.id, { passwordHash: hashPassword(\"新的强密码\") });
console.log(\"已重置\", u.username);
"'
```

> 把密码写进 `ADMIN_PASSWORD` 后重启**不会**更新已有管理员密码——这是有意设计（避免环境变量泄露能改线上密码）。

**交接/外传前建议轮换**：SSH root 密码、`PASSWORD`、管理员密码、`tools/.vps.env`。
看完密码后注意不要把 `/etc/netdebug/env` 或 `tools/.vps.env` 提交进仓库。

### 3.7 发布（升级）流程

标准流程（在仓库根目录执行）：

```bash
# 1) 本地验证
pnpm -r build && pnpm -r test
# 2) 提交并推送（推送前确认只包含想发布的改动）
git add -A && git commit -m "..." && git push

# 3) 打包并上传
git archive --format=tar.gz -o "$env:TEMP\netdebug.tar.gz" HEAD   # PowerShell；bash 用 /tmp/netdebug.tar.gz
node tools/vps.mjs put "$env:TEMP\netdebug.tar.gz" /tmp/netdebug.tar.gz

# 4) 服务器上升级
node tools/vps.mjs run 'bash /root/upgrade.sh /tmp/netdebug.tar.gz'
```

`upgrade.sh` 的行为（`deploy/upgrade.sh`，蓝绿稳定入口代理版）：

1. **校验安装包**（必须含 `package.json`），离开调用者 cwd（避免目标槽位目录被删时 cwd 失效），失败时不改动任何东西
2. 准备共享数据目录 `/opt/netdebug-data` 与环境变量（旧单实例首次升级会把 `/opt/netdebug/data` 原子重命名过去，运行中的旧实例通过已打开文件句柄继续工作），并补全 `/etc/netdebug/env` 的 `DB_PATH`/`TLS_DIR`
3. 读取 `/etc/netdebug/active-slot` 确定活动槽位；目标槽位若仍在服务上一版本连接（后台回收器未停）会先等其排空停止（`UPGRADE_WAIT_INACTIVE_SECONDS`，默认 30 秒）
4. 在空闲槽位（`/opt/netdebug-a` 或 `/opt/netdebug-b`）解包并完成 `pnpm install --frozen-lockfile` → `pnpm -r build`（**此时线上服务仍在正常运行**；失败只清理目标槽位，不碰线上）
5. 备份共享数据目录到 `/opt/netdebug-backups/netdebug-data-<时间戳>.tar.gz`（默认保留 5 份）
6. 安装槽位 unit 与稳定入口代理脚本/unit；启动目标槽位并直连 `http://127.0.0.1:<槽位端口>/api/health` 检查 `ok:true` 与 `instanceId`
7. 确保 `netdebug-proxy.service` 运行（不重启已运行的代理），先把代理后端指向旧槽位；确认 Caddy 站点配置已反代到 `127.0.0.1:19080/19082`——旧环境首次切换时用 `caddy validate` + 平稳 `caddy reload`（不带 `--force`）一次并确认公网仍命中旧实例；以后升级 `cmp` 发现配置未变，**完全不 reload Caddy**
8. 通过代理 `POST /switch` 把新 HTTP 请求与新 WebSocket 握手切到新槽位，校验 `/status` 与公网 `/api/health` 的 `instanceId` 命中新实例；**已有设备连接、浏览器 `/control` WebSocket、进行中的 `/s/*` 长请求继续留在旧槽位不断开**。失败则把代理切回旧槽位并停止新实例
9. 写 `/etc/netdebug/active-slot`，启用新槽位 unit、禁用旧槽位 unit；为旧槽位启动后台回收器 `/usr/local/lib/netdebug-retire-slot.sh <unit> <旧端口> <槽位> <宽限秒数> <最大秒数>`（`UPGRADE_RETIRE_GRACE_SECONDS` 默认 8、`UPGRADE_RETIRE_MAX_SECONDS` 默认 86400）：持续轮询旧实例 `/api/health` 的协议 `connections` 总数，归零且超过宽限期后优雅停止旧 unit；超时仍有活跃连接则保留旧实例不强制断开（日志在 `/var/log/netdebug-retire-*.log`）

注意点：

- **零中断范围**：已有设备连接（TCP/TLS/UDP/DTLS/HTTP 挂起/WS/MQTT）、浏览器经 Caddy 的控制 WebSocket 与 `/s/*` 长连接均不会因升级断开；新连接、新请求立刻由新版本处理。旧实例退场后，仍开着旧页面的浏览器控制通道会自动重连到新实例（账号模式可继续用；新实例不继承旧实例内存端点，旧实例协议连接归零后才会被回收）。
- 两个槽位交替使用；旧槽位在下次升级前保留上一版本代码与 `deploy/` 文件，`rollback.sh` 直接切回另一槽位，无需重新构建。
- 首次从旧单实例迁移到稳定入口代理时，Caddy 需要 `reload` 一次切到 `19080/19082`（此时若正好有浏览器 WebSocket 经旧 Caddy 直连会被重连；设备连接不受影响）；迁移完成后所有升级都不再触碰 Caddy 与代理进程。
- 服务器上的升级脚本是 `/root/upgrade.sh` 的副本。**改过 `deploy/upgrade.sh` 后要同步上传**：
  ```bash
  node tools/vps.mjs put deploy/upgrade.sh /root/upgrade.sh
  ```
- 升级脚本会从目标安装包复制 `deploy/netdebug-a.service`、`netdebug-b.service`、`netdebug-proxy.service`、`netdebug-proxy.mjs`、`retire-slot.sh`，并 `systemctl daemon-reload`；正在运行的 `netdebug-proxy` 不会被重启（若代理脚本本身有安全修复，需要在低峰手动 `systemctl restart netdebug-proxy`）。
- 若 `vps.mjs` 报握手超时（跨境链路偶发），重连重试即可；服务端流程是幂等的（失败后重新执行 upgrade 即可，失败路径不会改变活动槽位与 `active-slot` 文件）。
- 若自动回滚后仍异常，按 §3.8 执行槽位回滚或从数据备份人工恢复。

### 3.8 回滚

```bash
node tools/vps.mjs run 'bash /root/rollback.sh --yes'
# 或不带 --yes，交互确认：
node tools/vps.mjs run 'echo y | bash /root/rollback.sh'
```

`rollback.sh` 面向蓝绿槽位：读取 `/etc/netdebug/active-slot`，启动另一个槽位并做健康检查，再通过稳定入口代理 `POST /switch` 把新请求/新 WebSocket 切过去，最后启用目标槽位、禁用旧槽位并让回收器后台排空旧槽位；同样不重启 Caddy/代理，已有连接保持不断。若另一槽位目录或 unit 不存在会直接报错而不动线上。

### 3.9 数据库与备份

- SQLite 文件：`/opt/netdebug-data/netdebug.db`（两个槽位共享的稳定数据目录），WAL 模式（会有 `.db-wal`、`.db-shm`）。
- 表：`users`（账号/角色/scrypt 哈希/配额覆盖）、`sessions`（登录会话，带过期时间）、`audit_log`（审计，保留 90 天，由每分钟巡检裁剪）、`rules`（账号模式按工作区 + 协议持久化，单口令模式按 `pw:` 浏览器偏好持久化的自动响应规则，迁移 `user_version=2` 自动建表）等。
- 备份**必须带上 WAL**，或者停服务再拷（蓝绿部署下数据目录独立，直接打包 `/opt/netdebug-data` 即可）：
  ```bash
  node tools/vps.mjs run 'tar czf /root/netdebug-db-$(date +%F).tar.gz -C /opt netdebug-data'
  ```
- 只拷 `netdebug.db` 会丢最近的提交（WAL 还没 checkpoint）。
- 会话过期清理与审计裁剪由服务内巡检自动完成，无需 cron。

### 3.10 HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 调试端点（TLS 证书）

- HTTP 调试端点可在页面「HTTPS」标签里切换为 HTTPS，**端口不变**；WebSocket / MQTT / TCP / UDP 在各自「设置」里同样可原地切换 **WSS / MQTTS / TCP+TLS / DTLS**（TCP+TLS 地址为 `tls://主机:端口`，UDP DTLS 地址为 `dtls://主机:端口`），共用同一套证书，切换失败自动回滚。
- UDP DTLS 基于纯 JS 零依赖的 `werift-dtls` 0.6.0（DTLS 1.2，`packages/core` 依赖）；单个 UDP socket 按对端地址分用多个 `DtlsServer` 关联，每对端一个独立 `Transport`，不额外占用端口。开关原地切换并清空旧的明文来源与 DTLS 会话；每端点最多 64 个 DTLS 会话，未完成握手 15 秒后回收，握手失败计入 `tls.handshakeErrors`；证书热重载对新握手生效（已有 DTLS 会话保持旧会话密钥）；服务端证书需 RSA 或 EC 密钥（不支持时保留明文并禁用开关）；mTLS 使用 `certificateRequest: true` + `verifyRemoteCertificate` 校验 CA 签发与有效期。
- 默认使用自签证书：`/opt/netdebug-data/tls/self-signed.crt|key`（首次启动生成，私钥 600，剩余不足 30 天自动重建）。
- 可选 mTLS：在 `/etc/netdebug/env` 配置 `TLS_CLIENT_CA_FILE=/path/client-ca.pem` 与 `TLS_REQUIRE_CLIENT_CERT=true`，重启后 HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 都会要求客户端证书；未配置 CA 时该项会自动忽略并记录警告。
- 换成真证书（推荐，设备校验证书才能过）：在 `/etc/netdebug/env` 设置
  ```bash
  TLS_CERT_FILE=/etc/netdebug/fullchain.pem
  TLS_KEY_FILE=/etc/netdebug/privkey.pem
  ```
  重启后启动日志会打印 `HTTPS 调试端点使用外部证书` 或 `使用自签证书`。
- 没有内置 ACME 自动申请；用 Let's Encrypt 通配证书需要自己配续期脚本把新证书覆盖到配置路径。覆盖后运行期热重载会按 `TLS_RELOAD_MINUTES` 自动加载，也可发 `SIGHUP` 立即触发（无需重启）。
- 控制台自身的 HTTPS（443）由 Caddy 自动管理，无需干预。

### 3.11 全新部署

- 推荐用 `deploy/install.sh`（见 `docs/DEPLOY.md` 顶部），它会装 Node 24、Caddy、建用户、构建、写配置、开防火墙、装 systemd。
- 前置：DNS A 记录已指向服务器、80/443 可达（ACME 校验）、云安全组放行端口池。
- **注意 Cloudflare**：域名必须 DNS-only（灰云），否则端口池不可用。
- 本机是 AlmaLinux 8.9；若 Caddy 不是通过官方源装的，`tools/install-caddy.sh` 是当时使用的安装脚本（已处理 `/home/caddy` 缺失导致证书签发失败的问题）。

---

## 4. 运维手册

### 4.1 常用命令

```bash
node tools/vps.mjs run 'cat /etc/netdebug/active-slot; systemctl status netdebug-a netdebug-b netdebug-proxy --no-pager'
node tools/vps.mjs run 'journalctl -u netdebug-a -n 100 --no-pager; journalctl -u netdebug-proxy -n 50 --no-pager'
node tools/vps.mjs run 'curl -s http://127.0.0.1:19080/api/health'
node tools/vps.mjs run 'curl -s http://127.0.0.1:19099/status'
node tools/vps.mjs run 'ss -ltnp | grep -E ":(8080|18080|19080|500[0-9][0-9]) "'
```

### 4.2 健康检查字段（`/api/health`，公开接口）

| 字段 | 含义 |
|---|---|
| `ok` | 无告警时为 true |
| `instanceId` | 当前进程实例的随机标识（蓝绿升级时用于确认公网/代理已把流量切到新实例） |
| `uptimeSeconds` | 进程运行秒数 |
| `sessions` | 当前工作区数 |
| `limits` | 生效配额（含 `httpTimeoutMs` 等） |
| `pools.udp/tcp` | 端口池 `base/size/inUse/available` |
| `memory` | 进程内存 |
| `logs` | 日志缓冲占用（条数 / MB） |
| `endpoints` | 各协议当前已分配端点总数（udp/tcp/http/ws/mqtt） |
| `connections` | 各协议当前活跃连接总数（UDP 来源、HTTP 挂起请求等） |
| `tls.handshakeErrors` | 调试端点累计 TLS/DTLS 握手失败次数（HTTP / WSS / MQTTS / TCP+TLS / UDP DTLS 合计，排查设备是发明文还是证书不信任；mTLS 客户端证书被拒也会计入） |
| `tls.source` / `tls.subject` / `tls.expiresAt` / `tls.daysLeft` | 调试端点证书来源（file/self-signed）、主题、到期 ISO 时间、剩余天数；剩余不足 30 天或过期会在 warnings 提示 |
| `tls.clientCertRequired` | 是否已启用 mTLS（需要客户端提供受信任证书） |
| `warnings` | 端口池余量、会话数、内存、日志缓冲、TLS 证书到期等告警 |

Prometheus 抓取入口：`GET /metrics`（文本格式 v0.0.4，聚合指标不含对端/报文数据）；配置 `METRICS_TOKEN` 后需携带 `Authorization: Bearer <token>`。包含池水位、端点/连接数、累计事件、日志占用、TLS 握手错误、进程内存和 HTTP 请求/错误/耗时总量。

### 4.3 常见故障

| 现象 | 原因 / 处理 |
|---|---|
| 登录返回 429 | 失败过多：账号 5 次/分钟、IP 20 次/分钟，锁定 10 分钟。等待或重启进程（内存限流器清零） |
| 页面一直「分配中…」 | 控制通道未连上或端口分配未返回；看浏览器控制台与 `journalctl`，确认端口池余量 |
| 设备连不上调试端口 | 检查 firewalld、云安全组、`ss -ltnp` 是否真的监听；端口池上限见 `MAX_SESSIONS`/`*_POOL_SIZE` |
| HTTP 请求 30 秒后 504 | 正常设计：请求被「挂起」等你在页面回写响应（左侧「挂起请求」面板，带倒计时）；可配置 `HTTP_REQUEST_TIMEOUT` 或设置规则自动响应 |
| 浏览器打开调试地址被强制成 https 且失败 | 控制台下发了 HSTS；浏览器会升级同主机所有端口的 http→https。用 curl/设备测试，或在页面打开 HTTP 端点的 HTTPS 开关 |
| 报文流出现「TLS 握手失败」 | 设备向 HTTPS 端口发明文，或设备不信任自签证书。改正端口/改用真证书 |
| 控制台 502 | 确认 `netdebug-proxy` 在跑、`/etc/netdebug/active-slot` 对应槽位 unit 在跑、Caddy 反代 `127.0.0.1:19080/19082`；`curl -s http://127.0.0.1:19099/status` 看代理后端端口 |
| 证书申请失败 | 80 端口不可达或 DNS 未生效；`journalctl -u caddy` |
| 升级后起不来 | `bash /root/rollback.sh --yes` 切回另一槽位；看 `journalctl -u netdebug-a -n 50` 或 `netdebug-b` |
| `vps.mjs` 连接失败 | 先用 `ssh root@203.0.113.10` 验证凭据/网络；确认 `tools/.vps.env` 的 `VPS_HOST` 行未被破坏 |
| 端口池耗尽 | 看 `/api/health` 告警；调大 `TCP_POOL_SIZE`/`UDP_POOL_SIZE` 并同步放行防火墙/安全组，重启生效 |

---

## 5. 本地开发与测试

### 5.1 本地启动

环境：Node 24（`engines` 要求 >=22；`node:sqlite` 需要 22.5+）、pnpm 10.33.2。

```bash
pnpm install
pnpm -r build
PASSWORD=test123456 PUBLIC_HOST=127.0.0.1 HTTP_PORT=8099 node packages/server/dist/index.js
# 浏览器打开 http://127.0.0.1:8099
```

（本机 8080 经常被其它程序占用，所以常用 8099。多账号模式本地测试：`AUTH_MODE=accounts ADMIN_USER=admin ADMIN_PASSWORD=admin12345 DB_PATH=<临时库> HTTP_PORT=8100 ...`）

前端热更新：

```bash
# 后端需先 build 一次，并在 8080 启动（Vite 代理默认指向 8080，见 apps/web/vite.config.ts）
pnpm --filter @protobench/web dev
```

### 5.2 测试与验收

| 命令 | 说明 |
|---|---|
| `pnpm -r test` | 单元测试：`packages/shared`（编解码、Modbus 旁路解析等，21 项）+ `packages/core`（RingLog、并发分配与生命周期、TLS 证书热更新、TCP+TLS 原地切换与收发、UDP DTLS 原地切换与收发/DTLS mTLS、规则持久化与单口令 rulesKey、HTTP 回写与路径入口、路径 Token、自动化场景执行器，29 项）+ `packages/server`（密码哈希、RuleStore（含单口令偏好清理）、ScenarioStore、SessionStore、ApiTokenStore、审计筛选/导出、客户端模式探测与客户端 mTLS、MQTT over WebSocket 桥接、Webhook 通知与签名/重试、TOTP 两步验证、mTLS 服务端证书、Prometheus 指标、事件历史存储与记录器，28 项） |
| `pnpm -r typecheck` | 全部包类型检查（含 `vue-tsc`） |
| `BASE_URL=... PASSWORD=... node packages/server/scripts/e2e.mjs` | 协议端到端，**76 项**（单口令模式） |
| `BASE_URL=... PASSWORD=... node packages/server/scripts/ui-e2e.mjs` | 浏览器级 UI E2E（无头 Edge/Chrome + CDP）：登录、教程页、客户端模式真实请求、场景运行、录制回放、移动端抽屉焦点、手机宽度顶栏「更多」菜单；CI 已接入 |
| `node packages/server/scripts/acceptance.mjs <baseUrl> <adminUser> <adminPass>` | 多用户验收，**25 项**（账号模式） |
| 同上加 `--save-cookie <文件>` / `--check-cookie <文件>` | 分两步验证重启后登录态存活 |

e2e 环境变量：`BASE_URL`、`PASSWORD`、`UDP_HOST`、`E2E_TIMEOUT`（跨境链路建议 60000）。

真实 UI 截图（无头 Edge + CDP）：

```bash
PROTOCOL=mqtt OUT=docs/screenshots/mqtt-console.png BASE_URL=... PASSWORD=... \
  node packages/server/scripts/capture-ui.mjs
```

`PROTOCOL` 可选 `udp/tcp/http/ws/mqtt`；其它开关：`THEME=dark|light`、`WIDTH/HEIGHT`、
`SELECT=1`（点选报文）、`TAB=规则|HTTPS|MQTT`、`BURST=N`、`COMPOSER=1`、`JSONTEXT=1`、
`PANELS=1`、`DRAWER=left|right`、`TLS=1`、`NO_LOGIN=1`、`LOGIN_USER=...`。

### 5.3 工具脚本（`tools/`）

| 脚本 | 用途 |
|---|---|
| `vps.mjs` | SSH 执行 / 上传 / 下载：`run "<cmd>"`、`put <本地> <远程>`、`get <远程> <本地>`；凭据取 `VPS_*` 环境变量或 `tools/.vps.env`。本机直连 22 端口不通时会自动读取 Windows 系统代理（v2rayN 等）走 HTTP CONNECT 隧道，也可用 `VPS_PROXY=http://127.0.0.1:10808` 显式指定 |
| `install-caddy.sh` | 在服务器上安装 Caddy（处理 caddy 用户 home 目录） |
| `workspace-probe.mjs` | 验证同一账号多浏览器共享工作区、事件同步、登出隔离 |
| `admin-probe.mjs` | 管理接口：建号/越权/禁用/改密/删除/自我保护/审计 |
| `quota-probe.mjs` | 端点数量与浏览器连接数配额（需低配额启动） |
| `https-probe.mjs` | HTTPS 端点：切换 / TLS 请求 / 明文误连提示 / 切回 / 连点 |
| `http-timeout-check.mjs` | 验证 `HTTP_REQUEST_TIMEOUT` 生效（504 时长与文案） |
| `refresh-check.mjs` | 刷新后挂起请求仍在、可用快照 reqId 回写 |
| `mqtt-qos-check.mjs` | MQTT 投递 QoS = min(发布, 订阅) 矩阵 |
| `mqtt-cap-check.mjs` | MQTT 并发连接上限（只连不发 CONNECT 的连接也会被限制） |
| `mqtt-version-probe.mjs` / `rule-probe.mjs` | MQTT 版本锁定 / 规则引擎 |
| `udp-probe.mjs` / `tcp-probe.mjs` / `wsprobe.mjs` | 单协议连通性探针 |
| `auth-probe.mjs` | 登录/会话/登出基础检查 |
| `alloc-race-probe.mjs` / `alloc-time.mjs` | 并发分配竞态 / 分配耗时 |
| `postman-repro.mjs` / `postman-compare.mjs` | 复现 Postman 类请求与故障对照实验 |
| `fix-verify.mjs` | 验证 IP 限流 / cookie 刷新两处修复 |
| `udplisten.py` | 简单的 UDP 监听脚本 |

（多数探针用法在文件头注释里；都需要 `tools/node_modules`，`cd tools && pnpm install`。）

---

## 6. 架构速览

### 6.1 进程内数据流

```text
浏览器 ──/api/*──► Fastify：登录/会话 cookie、/api/me、/api/health、/api/admin/*
浏览器 ──/control (WebSocket)──► ControlHub
   C2S: alloc / release / send / close / config / http.respond / rules / log.subscribe / ping
   S2C: welcome / endpoint / event / conn / rules / config / log.batch / error / pong

设备 ──► 引擎（UDP/TCP/HTTP/WS/MQTT）
       ── emit(WireEvent) ──► 工作区 RingLog（seq 单调递增）
       ── 事件经总线 ──► ControlHub ──► 该工作区的所有浏览器连接

浏览器 ── send/http.respond ──► WorkspaceManager ──► 引擎回包/响应
```

- **工作区 Workspace**：端口/规则/日志的归属单位。单口令模式 key 是浏览器会话 id；多账号模式 key 是 `userId`（同账号多浏览器共享）。
- **seq**：每个协议独立从 1 递增；前端用它去重与断线补齐（`log.subscribe since`）。
- **连接 Conn**：TCP/WS/MQTT 的真实连接、UDP 的来源、HTTP 的挂起请求。
- **规则**：服务端执行（自动响应 / 循环响应 / 回声），关浏览器也生效；HTTP 规则可指定状态码与 Content-Type，MQTT 可指定主题。

### 6.2 认证与配额

| 项 | 默认 | 说明 |
|---|---|---|
| `AUTH_MODE` | `password` | `password` / `accounts` / `both`（线上是 `both`） |
| 每工作区端点数 `MAX_PORTS_PER_USER` | 5 | udp+tcp+http+ws+mqtt 各一个正好 5；管理员在用户管理页可对单个用户覆盖（1-5）或恢复默认，`users.max_ports` |
| 每用户浏览器连接 `MAX_SOCKETS_PER_USER` | 10 | 超限以 4029 关闭；管理页可单用户覆盖（1-100）或恢复默认，`users.max_sessions` |
| 单 IP 工作区数 `MAX_SESSIONS_PER_IP` | 10 | 超限登录 429 |
| 全局工作区 `MAX_SESSIONS` | 100 | 与 TCP 端口池 400/4 对齐 |
| 单条报文 `MAX_MESSAGE_BYTES` | 1 MB | |
| 报文速率 `MAX_MSG_PER_SECOND` | 200 条/秒/来源 | 超出丢弃并记系统事件 |
| 日志条数 / 字节 | 2000 条 / 16 MB（每协议） | `LOG_CAPACITY` / `LOG_MAX_MB` |
| HTTP 挂起 | 20 并发 / 30 秒超时 | `HTTP_REQUEST_TIMEOUT` 可调 |
| 连接空闲回收 | 30 分钟空闲 / 24 小时硬上限 | 控制通道断开后端口保留 5 分钟 |

### 6.3 关键源码文件

| 文件 | 作用 |
|---|---|
| `packages/server/src/index.ts` | 装配、登录/登出、`/api/me`、`/api/account/password`（自助改密）、`/api/health`、工作区解析、定时巡检、优雅关闭 |
| `packages/server/src/control.ts` | `/control` WebSocket：鉴权、C2S 分发、配额、背压、分配后同步配置 |
| `packages/server/src/admin.ts` | `/api/admin/*`：用户 CRUD、重置密码、审计筛选/分页/导出（CSV、JSON） |
| `packages/server/src/auth.ts` | scrypt 哈希/校验（异步版用于登录）、登录限速器 |
| `packages/server/src/totp.ts` | TOTP 两步验证（Base32、HMAC-SHA1 动态码、±1 窗口校验、otpauth URI）；相关路由 `GET/POST /api/account/totp/*` |
| `packages/server/src/store.ts` / `db.ts` | SQLite 表操作 / 迁移（`node:sqlite`）：用户、会话、审计、规则持久化 |
| `packages/server/src/config.ts` | 全部环境变量与默认值 |
| `packages/server/src/tls.ts` | HTTPS 调试端点证书：自签生成/复用/外部证书；运行期热重载（按 `TLS_RELOAD_MINUTES` 与 `SIGHUP`），更新 `WorkspaceManager.updateTls` 热应用到已分配 TLS 端点 |
| `packages/core/src/workspaceManager.ts` | 工作区生命周期、端口分配、规则执行、事件发布、回收、TLS 材料热更新（`updateTls`） |
| `packages/core/src/scenarioRunner.ts` | 自动化场景执行器（send / wait / expect / respond，订阅工作区事件总线，同工作区互斥） |
| `packages/server/src/clientProbe.ts` | 客户端模式：主动外连 UDP / TCP(+TLS) / HTTP / WebSocket / MQTT 并把收发写入工作区日志；路由 `POST /api/client/request` |
| `packages/server/src/sharedGateway.ts` | 443 路径 Token 网关（HTTP 挂起队列 + WSS / MQTT over WSS 升级，仅本机监听，由 Caddy `/s/*` 反代） |
| `packages/server/src/notifications.ts` | 账号级 Webhook 通知：订阅事件总线、关键字匹配、上/下线、HMAC 签名、限速与测试发送 |
| `packages/server/src/metrics.ts` | Prometheus 文本指标生成（`GET /metrics`，可选 Bearer Token） |
| `packages/server/src/history.ts` | 账号模式事件历史：批量写入 SQLite、关键字/协议/方向/时间搜索、截断与条数裁剪；路由 `GET/DELETE /api/history` |
| `packages/core/src/workspace.ts` | 单个工作区状态（端点/规则/日志） |
| `packages/core/src/portPool.ts` | 端口池（按需绑定） |
| `packages/core/src/ringLog.ts` | 环形日志（条数+字节双限） |
| `packages/core/src/rateLimit.ts` | FloodGuard 令牌桶 |
| `packages/core/src/engines/*.ts` | 五种协议引擎（udp/tcp/http/ws/mqtt）；`udp.ts` 集成 `werift-dtls` 实现 UDP over DTLS 1.2（按对端分用关联、mTLS、会话上限/握手超时） |
| `packages/shared/src/*.ts` | 协议常量、编解码、Modbus RTU/TCP 旁路解析（`parsers.ts`）、事件类型、控制消息类型、zod schema |
| `apps/web/src/lib/recordings.ts` | 浏览器本地录制（IndexedDB）与 JSONL / PCAP / HAR 导出 |
| `apps/web/src/views/ConsoleView.vue` | 控制台主界面（三栏布局、协议状态、发送、检查器联动、TLS 切换、抽屉焦点管理） |
| `apps/web/src/views/AdminView.vue` | 用户管理页（含审计筛选/分页/导出），按需异步加载 |
| `apps/web/src/views/HelpView.vue` | 使用教程页（五种协议命令示例与常见问题） |
| `apps/web/src/components/ChangePasswordDialog.vue` | 账号安全弹窗：自助改密 + TOTP 两步验证 + 登录设备会话管理 + API 令牌创建/吊销 |
| `apps/web/src/components/RecordingsDialog.vue` / `apps/web/src/views/ReplayView.vue` | 录制列表与时间轴回放导出 |
| `apps/web/src/components/MqttTopics.vue` | MQTT 主题汇总与点击筛选 |
| `apps/web/src/components/ScenarioDialog.vue` | 自动化场景脚本编辑、运行、CI 调用示例与账号模式命名脚本保存/加载 |
| `apps/web/src/components/ClientDialog.vue` | 客户端模式：主动外连目标设备/服务的参数表单、响应展示与账号模式命名请求预设 |
| `apps/web/src/components/NotificationDialog.vue` | 账号级 Webhook 通知设置与测试发送弹窗 |
| `apps/web/src/components/UserQuotaDialog.vue` | 管理员按用户覆盖端点/浏览器连接配额（留空恢复默认） |
| `apps/web/src/components/HistoryDialog.vue` | 账号模式历史报文搜索、筛选、分页、详情查看与清空 |
| `apps/web/src/components/Stream*.vue` | 报文流：工具栏 / 虚拟列表 / 行 |
| `apps/web/src/components/Inspector.vue` + `inspector/EventDetail.vue` | 检查器与报文详情 |
| `apps/web/src/lib/control.ts` | 控制通道客户端（重连、终止码） |

---

## 7. 设计约束（改代码前必读）

来自 `docs/DESIGN.md` 的保真原则，改动时不要破坏：

1. **字节零改写**：报文原样透传，不做编码转换、不加换行、不裁剪。
2. **不做隐式分帧**：TCP 上不按行切包，日志严格对应每次 `data` 事件。
3. **不注入心跳**：空闲不发探测包，不因空闲断开连接。
4. **端口按需绑定**：只有活跃工作区才占用端口。
5. **会话隔离**：事件按工作区路由，绝不跨用户广播。
6. **规则在服务端执行**：不要退回前端实现。

其他约定：

- 颜色/主题只用 `apps/web/src/style.css` 里的 CSS 变量，组件里不写颜色字面量。
- 改环境变量时同步三处：`packages/server/src/config.ts`、`README.md` 环境变量表、`deploy/env.example`。
- 提交前至少跑 `pnpm -r build && pnpm -r typecheck`；改协议/服务端逻辑再跑本地 e2e；发布后跑线上 e2e。
- 升级脚本改完要同步到服务器 `/root/upgrade.sh`（服务器用的是副本）。

---

## 8. 已知问题与后续待办

**已实现**：五种协议收发与回包、服务端规则、多账号（工作区/配额/管理面/审计）、
HTTPS / WSS / MQTTS / TCP+TLS 调试端点（原地切换、失败回滚）、可配置 HTTP 挂起超时、
UI 三栏/虚拟滚动/检查器/双主题/移动端抽屉与焦点管理、两轮审查修复、第三轮并发与稳定性优化
（并发分配键修复、端点生命周期串行化与配额在途统计、HTTP 非法响应头兜底、优雅关闭、健康检查端点/连接统计）、
账号自助改密、审计筛选分页与 CSV/JSON 导出、使用教程页、规则持久化（账号模式按账号；单口令模式按浏览器偏好 cookie `nd_prefs` 落 SQLite，重启/重登自动恢复且不同浏览器隔离）、CI 工作流、
自动化场景编排（页面「场景」与 `POST /api/scenarios/run`，支持 send / wait / expect / respond）、
客户端模式（页面「客户端」与 `POST /api/client/request`，平台主动外连 UDP / TCP+TLS / HTTP / WebSocket / MQTT，收发写入工作区日志）、
443 路径 Token 统一入口（HTTP `https://主机/s/<token>/...`、WSS `wss://主机/s/<token>`、MQTT over WSS `wss://主机/s/<token>/mqtt`，账号模式 Token 落 `workspace_tokens` 持久化）、
浏览器级 UI E2E（`ui-e2e.mjs`，无头 Edge/Chrome + CDP，CI 已接入）、
蓝绿零中断升级（`upgrade.sh`：空闲槽位预构建 → 启动新槽位健康检查 → 本机稳定入口代理 `netdebug-proxy` 按 HTTP 请求级/新 WebSocket 切换后端，已有设备连接、浏览器控制 WebSocket 与 `/s/*` 长连接保留旧槽位不断开 → `active-slot` 切换并启用/禁用 unit → 旧槽位后台回收器等协议连接归零后停止；Caddy 与代理升级时不重启不重载，失败自动把代理切回旧槽位并停止新实例；`rollback.sh` 同样通过代理零中断切回另一槽位；`/api/health` 增加 `instanceId` 用于确认流量切换）、
账号级 Webhook 事件通知（设备上/下线、报文关键字匹配、HMAC 签名与限速，`/api/notifications` + SQLite `notification_settings`）、
TOTP 两步验证（启用/关闭/登录验证码、管理员重置 2FA，账号安全面板）、
调试端点 mTLS 客户端证书校验（HTTPS / WSS / MQTTS / TCP+TLS）与 TLS 证书状态健康检查（来源/到期/剩余天数告警）、
Prometheus `/metrics` 指标（可选 `METRICS_TOKEN`）、升级前设备连接排空等待（`UPGRADE_DRAIN_SECONDS`）、客户端模式 MQTT 用户名/密码认证、
用户管理页新建/编辑单用户配额覆盖（端点 1-5、浏览器连接 1-100，可恢复默认）、
账号安全面板登录设备管理（查看各登录会话 IP/客户端/活跃时间，单个撤销或一键撤销其它会话）、
客户端模式对外 TLS 连接支持客户端证书与自定义 CA（`CLIENT_TLS_CERT_FILE/KEY_FILE/CA_FILE`）、
账号模式事件历史持久化与搜索（SQLite `event_history`，`GET/DELETE /api/history`，顶栏「历史」，按 `HISTORY_MAX_PER_USER` 裁剪）、
账号模式命名场景脚本持久化（SQLite `scenarios`，`GET/POST /api/scenarios`、`PUT/DELETE /api/scenarios/:id`，场景面板加载/更新/删除）、
历史记录按筛选条件导出 CSV / JSONL（`GET /api/history/export`）、管理员强制下线用户（`POST /api/admin/users/:id/kick`，不改禁用状态）、
Webhook 通知失败自动重试（网络错误 / 429 / 5xx，2 次指数退避）与最近投递状态持久化展示、
账号模式客户端探测请求预设持久化（SQLite `client_presets`，`GET/POST /api/client/presets`、`PUT/DELETE /api/client/presets/:id`）、
账号模式个人 API 令牌（SQLite `api_tokens`，仅存 SHA-256，`Authorization: Bearer`，`GET/POST /api/account/tokens`、`DELETE /api/account/tokens/:id`，账号安全面板管理）、
调试端点 TLS 运行期热重载（自签临近到期自动重建、外部证书文件变化自动加载、`SIGHUP` 触发，`WorkspaceManager.updateTls` 热应用到已分配 HTTPS / WSS / MQTTS / TCP+TLS 端点且不中断已有连接）以及控制台页面服务端健康告警横幅（TLS 到期、端口池、会话与内存/缓冲告警）、
TCP 端点原地切换 TCP+TLS（`tls://`，端口不变，设备 -> 页面 -> 设备收发、已有连接保持、证书热更新与失败回滚）、
单口令模式规则持久化（SQLite `rules` 表按浏览器偏好 cookie `nd_prefs` 的 `pw:<id>` 键保存，重启/重登自动恢复、不同浏览器隔离，定期只保留最近 500 个 profile）、
移动端顶栏「更多」功能菜单（窄屏收纳历史/通知/客户端/场景/教程/安全/管理，点击外部或 Escape 关闭并归还焦点，抽屉宽度自适应视口，Toast 防溢出）、
UDP DTLS 调试端点（`werift-dtls` 0.6.0 纯 JS DTLS 1.2，`dtls://`，端口不变原地切换 UDP / DTLS，单 socket 按对端分用多个关联、支持 RSA/EC 服务端证书与 mTLS、切换清空旧来源与会话、每端点最多 64 会话、未完成握手 15 秒回收、新握手自动使用热重载后的证书）。

**尚未做 / 可继续**：

- [x] UDP 的 DTLS（基于纯 JS 零依赖 `werift-dtls` 0.6.0 的 DTLS 1.2；端口不变原地切换、mTLS、会话上限与握手超时、证书热重载新握手，已由 core 测试覆盖）
- [x] 严格的单连接零中断升级（蓝绿双槽位 `netdebug-a`/`netdebug-b` + 稳定入口代理 `netdebug-proxy`：普通 HTTP 请求按请求级实时切换后端，已建立的 WebSocket 粘滞原槽位并保持不断，设备连接由旧槽位继续服务到后台回收器排空归零后停止；Caddy 固定反代代理端口，仅旧环境首次迁移时平稳 reload 一次；已线上带活跃 TCP 连接与浏览器控制 WebSocket 实测升级/回滚均 0 断连）
- [x] 单口令模式的规则持久化（数据库在所有认证模式都会打开；单口令登录按浏览器偏好 cookie `nd_prefs` 派生 `pw:<id>` 规则键，`WorkspaceManager.create(ip, null, rulesKey)` 加载/保存，重启与重新登录自动恢复，不同浏览器隔离；巡检仅保留最近 500 个 `pw:` 档案）
- [x] TLS 自签证书自动续期（运行期按 `TLS_RELOAD_MINUTES` 周期检查，剩余不足 30 天自动重建并热应用到已分配 TLS 端点；外部证书文件续期覆盖后自动热加载，`SIGHUP` 可立即触发）
- [x] 外部证书到期状态在健康检查 / 页面上提示（`/api/health` 的 warnings 与控制台顶部可关闭告警横幅）
- [x] 更多移动端适配（窄屏顶栏放不下的历史 / 通知 / 客户端 / 场景 / 教程 / 安全 / 管理收进「更多」下拉菜单，支持点击外部与 Escape 关闭并归还焦点；左右抽屉按视口宽度自适应 `85vw / 88vw` 且不超过原宽度；Toast 不超出视口；宽度 < 1024 时两侧仍为抽屉）

**运维注意**：

- `tools/.vps.env` 是唯一 SSH 入口文件，不在仓库里；换机器要重新准备。
- 云安全组与 firewalld 要同步放行端口池；Cloudflare 必须灰云。
- 蓝绿升级正常情况下不再停服/不断已有连接；失败用 `rollback.sh --yes` 通过代理切回上一槽位。
- 数据库位于 `/opt/netdebug-data`，备份要带 WAL（或停活动槽位再拷）；升级前脚本会自动尽力打一份 `netdebug-data-*.tar.gz` 快照（保留 5 份）。

---

## 9. 历史与里程碑

| 阶段 | 内容 |
|---|---|
| M0–M5 | monorepo/登录/控制通道/UDP → TCP/WS → HTTP → MQTT → 规则引擎 → 加固与部署脚本 |
| U1–U5 | 多账号：SQLite、工作区按用户、管理面、配额、验收脚本 |
| UI1–UI5 | 三列布局、设计令牌与双主题、虚拟滚动报文流、检查器、发送区 |
| 之后 | HTTPS 调试端点、可配置 HTTP 超时、两轮代码审查修复、移动端抽屉、检查器断点调整、MQTT QoS 验证 |
| 第三轮优化 | 并发分配键修复与生命周期串行化、HTTP 异常响应兜底、常见错误明确反馈、优雅关闭、健康检查统计、WSS / MQTTS、自助改密、规则持久化（账号模式）、审计筛选/分页/导出、教程页、对比度与可访问性、CI |

最近提交：`cf3f1b7 fix(ui): 检查器提前到 1024px 变成常驻栏，不再盖住发送区`（2026-10-31）。

---

## 10. 环境变量全表

（来自 `packages/server/src/config.ts`；`deploy/env.example` 有示例）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PASSWORD` | 随机生成并打印 | 单口令（`password`/`both` 模式），至少 6 位 |
| `PASSWORD_HASH` | — | 已哈希的口令，优先于 `PASSWORD` |
| `AUTH_MODE` | `password` | `password` / `accounts` / `both` |
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / 随机 | 首次启动且 users 表为空时创建管理员（仅 `accounts`/`both`） |
| `DB_PATH` | `data/netdebug.db`（相对仓库/部署目录） | SQLite 路径 |
| `HTTP_PORT` / `HTTP_HOST` | `8080` / `0.0.0.0` | 控制台监听（生产由 Caddy 反代到 127.0.0.1:8080） |
| `PUBLIC_HOST` | `localhost` | 展示给用户的公网主机名 |
| `SHARED_GATEWAY_HOST` / `SHARED_GATEWAY_PORT` | `127.0.0.1` / `8082` | 443 路径 Token 网关监听（仅本机，Caddy `/s/*` 反代；端口 <=0 关闭） |
| `BIND_HOST` | 自动 | 协议端点监听地址：有 IPv6 网卡时默认 `::`（IPv4/IPv6 双栈），否则 `0.0.0.0`；可显式设置（UDP 自动切 udp4/udp6） |
| `UDP_POOL_BASE` / `UDP_POOL_SIZE` | `50000` / `32` | UDP 端口池 |
| `TCP_POOL_BASE` / `TCP_POOL_SIZE` | `50000` / `400` | TCP/HTTP/WS/MQTT 共用端口池 |
| `MAX_SESSIONS` | `100` | 全局工作区上限 |
| `MAX_SESSIONS_PER_IP` | `10` | 单 IP 工作区上限 |
| `MAX_MESSAGE_BYTES` | `1048576` | 单条报文上限 |
| `MAX_MSG_PER_SECOND` | `200` | 每来源每秒报文数 |
| `MAX_PORTS_PER_USER` | `5` | 每工作区端点上限 |
| `MAX_SOCKETS_PER_USER` | `10` | 每用户浏览器连接上限 |
| `LOG_CAPACITY` | `2000` | 每协议日志条数 |
| `LOG_MAX_MB` | `16` | 每协议日志字节上限 |
| `HTTP_REQUEST_TIMEOUT` | `30` | 秒；HTTP 挂起请求超时后回 504 |
| `LOG_LEVEL` | `info` | pino 级别 |
| `METRICS_TOKEN` | — | 可选；设置后 `/metrics` 需要 Bearer 令牌 |
| `HISTORY_MAX_PER_USER` | `2000` | 账号模式事件历史每用户最多保留条数 |
| `WEB_DIST` | `apps/web/dist` | 前端产物目录 |
| `COOKIE_SECURE` | `false` | HTTPS 部署设 `true` |
| `TRUST_PROXY` | `true` | 在反代后保持 true；直接暴露端口时设为 `false` |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | — | HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 调试端点外部证书/私钥；不配用自签 |
| `TLS_CLIENT_CA_FILE` | — | mTLS 客户端证书 CA（PEM）；配合 `TLS_REQUIRE_CLIENT_CERT` 使用 |
| `TLS_REQUIRE_CLIENT_CERT` | `false` | 启用 mTLS 客户端证书校验（需要 `TLS_CLIENT_CA_FILE`）；HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 均生效 |
| `CLIENT_TLS_CERT_FILE` / `CLIENT_TLS_KEY_FILE` | — | 客户端模式对外 TLS 连接使用的客户端证书与私钥（PEM） |
| `CLIENT_TLS_CA_FILE` | — | 客户端模式对外 TLS 连接使用的自定义 CA（PEM） |
| `TLS_DIR` | `<DB 目录>/tls` | 自签证书目录 |
| `TLS_RELOAD_MINUTES` | `60` | 运行期证书热重载检查间隔（分钟，支持小数，0 关闭）；自签临近到期自动重建、外部证书文件变化自动加载 |
| `SESSION_TTL_HOURS` | `168` | 登录有效期（小时） |
| `IDLE_TTL_MINUTES` / `HARD_TTL_HOURS` | `30` / `24` | 工作区空闲/硬回收 |
| `DISCONNECT_GRACE_MINUTES` | `5` | 控制通道断线后保留端口时间 |
| `NODE_ENV` | — | 生产设为 `production` |

---

*本文最后核对：2026-12-20（线上 `/api/health` 正常，`authMode=both`）。如发现文档与线上不符，以 `/etc/netdebug/env` 与服务器上的实际文件为准，并回来更新本文件。*


## v0.2 重构补充（MCP / Agent / 项目 / UI）

- 新代码模块：
  - `packages/agent/`：本地 Agent CLI（`dist/index.js`），WSS 连接 `/agent`，执行本地探测；
  - `packages/server/src/agents.ts`：AgentHub（Agent Token 校验、在线状态、任务下发与超时）；
  - `packages/server/src/projectStore.ts`：项目、目标、Agent、对比记录存储；
  - `packages/server/src/projects.ts`：项目/目标/Agent/对比 REST 接口；
  - `packages/server/src/compare.ts`：本地 ↔ 远端对比引擎与结构化 diff；
  - `packages/server/src/mcp.ts`：`POST /mcp` JSON-RPC MCP Server 与 23 个工具；
  - `apps/web/src/views/CompareView.vue`、`McpAgentsView.vue`、`AutomationView.vue`、`LibraryView.vue`、`SettingsView.vue` 及新的 `App.vue` 侧栏外壳。
- 数据库迁移新增 `projects`、`project_targets`、`agents`、`compare_runs` 表；默认项目 id 兼容旧工作区（账号模式 userId / 单口令模式浏览器工作区 id）。
- 控制通道 `/control?project=<id>` 与 REST `X-NetDebug-Project` 支持项目级工作区；未指定时走默认项目。
- `POST /mcp` 需要账号模式 API 令牌（`Authorization: Bearer ndp_...`）；Agent 连接需要项目 Agent Token（`nda_...`）。
- 运维：部署脚本需构建新增的 `@protobench/agent` 包（`pnpm -r build` 自动包含）。
- 文档：[docs/MCP.md](docs/MCP.md)、[docs/UI.md](docs/UI.md)。
