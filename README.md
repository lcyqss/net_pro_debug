# ProtoBench · 协议调试工作台

[![License: GPL-3.0](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

面向个人与小团队的独立多协议实时调试工作台：在自有服务器上提供 UDP / TCP / HTTP(S) / WebSocket(S) / MQTT(S) 五种协议端点，把设备发到公网端口的报文实时推到网页，并支持反向回包、服务端规则自动响应、自动化场景、客户端主动探测与录制回放，用于网关、模组、嵌入式设备及后端服务的协议联调。

v0.2 新增：调试项目、本地 Agent、原生 MCP Server、本地 ↔ 远端对照调试、全新侧栏导航与深浅双主题。详见 [docs/MCP.md](docs/MCP.md) 与 [docs/UI.md](docs/UI.md)。

- 架构与设计：[docs/DESIGN.md](docs/DESIGN.md)
- MCP 与本地 Agent 对照调试：[docs/MCP.md](docs/MCP.md)
- 界面与交互设计：[docs/UI.md](docs/UI.md)
- **交接手册（凭据、发布流程、运维、待办）：[HANDOVER.md](HANDOVER.md)**

## 部署参考

以下为自托管部署的示例配置（地址与服务器信息均为占位符）：

| 项 | 示例值 |
|---|---|
| 控制台 | `https://debug.example.com` |
| 服务器 | 独立 VPS（如 AlmaLinux 8.9 / 2C2G 或同类配置） |
| 反向代理 | Caddy 2，Let's Encrypt 自动证书 |
| 协议端口池 | TCP `50000-50399`、UDP `50000-50031` |
| 进程管理 | systemd 蓝绿双槽位（`netdebug-a.service` 端口 `8080/8082`、`netdebug-b.service` 端口 `18080/18082`）+ 稳定入口代理 `netdebug-proxy.service`（固定本机 `19080/19082`，Caddy 只反代到代理） |

部署与升级步骤见 [docs/DEPLOY.md](docs/DEPLOY.md)。

![ProtoBench 实时工作台](docs/screenshots/protobench-workbench.png)

## 当前进度

**协议引擎（M0–M5）已完成**：五种协议 + 服务端规则引擎 + 加固，端到端验证 76 项全部通过。
**多用户（U1–U5）已完成**：账号体系、用户级工作区、管理面、配额，验收 25 项通过。
**v0.2 独立重构已完成**：调试项目 / 目标模型、本地 Agent、原生 MCP Server（23 工具）、本地与远端对照调试、侧栏导航与深浅双主题完整响应式界面（[docs/UI.md](docs/UI.md)、[docs/MCP.md](docs/MCP.md)）。
**后续已完成**：HTTPS 调试端点、可配置 HTTP 挂起超时、两轮代码审查修复（见 [docs/AUDIT.md](docs/AUDIT.md)）、移动端抽屉与布局适配、
第三轮稳定性与体验优化（并发分配键修复、端点生命周期串行化、HTTP 异常响应兜底、优雅关闭、健康检查统计）、
WSS / MQTTS（TLS 原地切换）、账号自助改密、规则持久化（账号模式 + 单口令浏览器偏好）、审计日志筛选分页与 CSV/JSON 导出、使用教程页、CI 工作流、
第四轮能力增强（IPv6/IPv4 双栈监听、Modbus RTU/TCP 旁路解析、MQTT 主题汇总筛选、录制回放与 JSONL/PCAP/HAR 导出、服务端自动化场景编排与 CI API 及命名脚本持久化、客户端模式主动外连、mTLS 客户端证书及命名请求预设、443 路径 Token 统一入口（HTTP / WSS / MQTT over WSS）、账号级 Webhook 事件通知、TOTP 两步验证、调试端点 mTLS 客户端证书校验与 TLS 证书状态健康检查、Prometheus `/metrics`、账号模式事件历史持久化与搜索、个人 API 令牌、TCP+TLS 与 UDP DTLS 调试端点、蓝绿零中断升级）。

接手请先读 [HANDOVER.md](HANDOVER.md)。

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M0 | monorepo、登录、控制通道、UDP、最小前端 | ✅ |
| M1 | TCP + WebSocket 引擎（连接管理、定向回复、FIN/RST） | ✅ |
| M2 | HTTP 引擎（挂起请求 / 自定义响应 / 超时） | ✅ |
| M3 | MQTT broker（aedes，QoS / retain / 订阅关系） | ✅ |
| M4 | 规则引擎（自动响应 / 循环响应 / 回声，服务端执行） | ✅ |
| M5 | 加固（限流 / 配额 / 健康检查 / 沙箱 / 升级回滚） | ✅ |
| U1–U5 | 多用户：SQLite、用户级工作区、管理面、配额、验收 | ✅ |
| UI1–UI5 | 设计令牌、三栏布局、虚拟滚动、检查器、发送区 | ✅ |

### 加固措施

| 层 | 措施 |
|---|---|
| 报文洪泛 | `FloodGuard` 令牌桶，按来源限速（默认 200 条/秒），超限丢弃并记账 |
| 工作区配额 | 单 IP 最多 10 个工作区（默认），超出登录返回 429；登出时若该工作区没有其他浏览器连接则销毁并释放端口 |
| 端口池 | 余量低于 10% 时每分钟告警一次，`/api/health` 返回 `warnings` |
| 登录爆破 | 账号 5 次/分钟、IP 20 次/分钟，超限锁 10 分钟（scrypt 恒定时间校验，登录路径用异步版不阻塞事件循环） |
| 报文大小 | 单条 1MB 上限，HTTP 请求体超限回 413 |
| HTTP 挂起 | 单会话 20 个上限，超出回 429；默认 30 秒无响应回 504（`HTTP_REQUEST_TIMEOUT` 可调） |
| 日志缓冲 | 每协议 2000 条 + 16MB 字节双限，防止大报文吃光内存 |
| 进程沙箱 | systemd `ProtectSystem=strict`、`RestrictAddressFamilies`、`PrivateDevices`、`TasksMax`、`MemoryMax` |
| 日志 | journald 上限 200M、系统保留 1G；Caddy 日志按 10MB 轮转保留 5 份 |
| 部署 | 蓝绿零中断升级：`upgrade.sh` 在空闲槽位预构建，稳定入口代理按新 HTTP 请求/新 WebSocket 切流，已有连接继续留在旧槽位并由后台回收器等协议连接归零后停止；不重启代理、不重载 Caddy（仅旧环境首次迁移到代理时重载一次），失败自动切回；`rollback.sh` 切回上一槽位（均已线上实测） |

`/api/health` 输出：

```json
{
  "ok": true,
  "instanceId": "b0c4f8d2a6e13a57",
  "uptimeSeconds": 7,
  "sessions": 0,
  "limits": {
    "maxSessions": 100,
    "maxSessionsPerIp": 10,
    "maxMessageBytes": 1048576,
    "maxMessagesPerSecond": 200,
    "httpTimeoutMs": 30000,
    "maxPortsPerUser": 5,
    "maxSocketsPerUser": 10
  },
  "pools": {
    "udp": { "base": 50000, "size": 32, "inUse": 0, "available": 32 },
    "tcp": { "base": 50000, "size": 400, "inUse": 0, "available": 400 }
  },
  "memory": { "rssMb": 93, "heapUsedMb": 17 },
  "logs": { "events": 0, "mb": 0 },
  "endpoints": { "udp": 0, "tcp": 0, "http": 0, "ws": 0, "mqtt": 0 },
  "connections": { "udp": 0, "tcp": 0, "http": 0, "ws": 0, "mqtt": 0 },
  "tls": {
    "handshakeErrors": 0,
    "source": "self-signed",
    "subject": "CN=debug.example.com",
    "expiresAt": "2036-10-26T20:17:02.000Z",
    "daysLeft": 3597,
    "clientCertRequired": false
  },
  "warnings": []
}
```

### 规则引擎

自动响应、循环响应、回声全部**跑在服务端**——关掉浏览器、断开控制通道，规则照样生效，
多端共享、重启后仍可恢复。

| 模式 | 行为 |
|---|---|
| 自动响应 | 每收到一条报文回固定内容 |
| 循环响应 | 多条按顺序轮转，可增删（最多 20 条） |
| 回声 | 把收到的报文原样回给发送方 |

规则按协议独立配置，HTTP 的模式还能指定状态码与 Content-Type，MQTT 可以指定发布主题。
自动回的报文在日志里带「自动响应 / 循环响应 / 回声」标注，和手动发送区分得开。
账号模式下规则会持久化到 SQLite，重启服务或重新登录后自动恢复。单口令模式下规则同样落 SQLite，但按浏览器偏好 cookie（`nd_prefs`，HttpOnly、1 年有效）区分档案：同一浏览器退出登录、重新登录或服务重启后自动恢复，不同浏览器之间互相隔离；单口令登录接口会下发该 cookie，自动化脚本不保存它时每次登录仍是干净的新规则。首次登录时浏览器会随机生成偏好 id，服务定期仅保留最近 500 个 `pw:` 档案。

### 自动化场景

顶栏「场景」里可以编写 JSON 场景脚本并在当前工作区顺序执行，步骤类型：

| 步骤 | 作用 |
|---|---|
| `send` | 通过指定协议发送报文（`dataText` / `dataHex` / `dataB64` 三选一，可指定目标连接、MQTT 主题 / QoS 等） |
| `wait` | 等待指定毫秒 |
| `expect` | 等待入站报文匹配条件（协议、主题、文本包含、HEX 片段、正则），超时失败；`optional: true` 则跳过 |
| `respond` | 回写最近挂起的 HTTP 请求（或指定 `reqId`），支持状态码、响应头、响应体 |

- 场景里收发的报文照常进入报文流和日志，页面「回放」可保存。
- 同一工作区同一时间只允许一个场景运行，单个场景最多 50 步。
- 账号模式下可将脚本命名保存到 SQLite `scenarios` 表，在场景面板中加载 / 更新 / 删除；接口：`GET /api/scenarios`、`POST /api/scenarios`、`PUT /api/scenarios/:id`、`DELETE /api/scenarios/:id`（仅返回当前账号自己的脚本）。单口令模式仍使用浏览器本地编辑与运行。
- CI 可直接调用：账号模式下在「安全」面板创建 API 令牌后带 `Authorization: Bearer <令牌>` 请求（无需先登录拿 cookie）；也可以先 `POST /api/login` 拿到 cookie。调用 `POST /api/scenarios/run`，请求体为 `{ "steps": [...] }`，返回 `{ ok: true, result: { ok, elapsedMs, steps } }`；步骤失败时 `result.ok` 为 `false`。账号模式下运行记录会写入审计日志（`scenario.run`）。

### 客户端模式

顶栏「客户端」让平台反过来作为客户端，主动连接目标设备或第三方服务：

| 协议 | 能力 |
|---|---|
| UDP | 发送到目标 `host:port` 并收集回包 |
| TCP | 连接目标并发送数据，支持 TLS；收到回复后空闲 150 ms 自动结束 |
| HTTP | 支持方法、URL、自定义请求头与请求体，返回状态码、响应头与响应体；自签证书可忽略校验 |
| WebSocket | 连接 `ws://` / `wss://`（可指定路径、二进制/文本帧、请求头），收集消息 |
| MQTT | 连接 `mqtt://` / `mqtts://` broker，支持发布主题 / 订阅主题 / 用户名 / 密码 / QoS / retain |

- 收发的报文会同时写入当前工作区对应协议的日志，可在报文流中查看、录制与回放；失败原因也会记一条系统事件。
- 可选客户端证书 / 自定义 CA：服务端配置 `CLIENT_TLS_CERT_FILE`、`CLIENT_TLS_KEY_FILE`（客户端证书与私钥）和 `CLIENT_TLS_CA_FILE`（自定义 CA）后，客户端模式对外发起的 TLS 连接（TCP+TLS / HTTPS / WSS / MQTTS）会自动携带客户端证书，并在取消「忽略证书校验」时使用自定义 CA 校验服务端证书，可直接联调需要 mTLS 的设备或服务。
- API：`POST /api/client/request`（登录 cookie 鉴权），返回 `{ ok: true, result: { ok, protocol, target, elapsedMs, replies, error?, http? } }`；同一工作区最多同时运行 5 个探测，`timeoutMs` 范围 100–15000。
- 账号模式下可保存命名请求预设（SQLite `client_presets` 表），在客户端面板中加载 / 更新 / 删除；接口：`GET /api/client/presets`、`POST /api/client/presets`、`PUT /api/client/presets/:id`、`DELETE /api/client/presets/:id`（仅当前账号可见）。单口令模式不显示预设区域。

### 443 统一入口（路径 Token 模式）

在控制台分配 HTTP、WebSocket 或 MQTT 端点后，左侧连接信息会额外显示一个 443 路径入口，设备只需访问 HTTPS 443，无需开放高位端口：

- HTTP：`https://<PUBLIC_HOST>/s/<token>/任意路径`
- WebSocket：`wss://<PUBLIC_HOST>/s/<token>`
- MQTT：`wss://<PUBLIC_HOST>/s/<token>/mqtt`（MQTT over WebSocket）

实现方式：`deploy/Caddyfile` 将 `/s/*` 原样反代到应用的本机网关（默认 `127.0.0.1:8082`，仅本机监听）。网关把普通 HTTP 请求交给工作区的 HTTP 挂起队列（规则、客户端响应、录制与独立端口模式完全一致），把路径以 `/mqtt` 结尾的 WebSocket 升级请求桥接到工作区 MQTT broker（aedes），其余升级请求交给工作区的 WS 引擎。

- Token 每个工作区独立随机生成（24 字符左右）；账号模式下落 SQLite `workspace_tokens` 表，重启后保持同一入口地址；单口令模式随临时工作区重建。
- 使用前请确保控制台已分配对应协议端点；未分配时返回 503 提示。
- 环境变量：`SHARED_GATEWAY_HOST`（默认 `127.0.0.1`）、`SHARED_GATEWAY_PORT`（默认 `8082`，设为 `0` 关闭路径入口）。

### 事件通知 Webhook（账号模式）

账号模式下，顶栏「通知」可以为自己的账号配置一个 Webhook 地址，服务端在以下事件发生时 POST JSON：

| 事件（`event`） | 触发条件 |
|---|---|
| `device.online` | 工作区出现新的连接/来源（TCP/WS/MQTT 连接建立、UDP 新来源、HTTP 挂起请求） |
| `device.offline` | 连接断开 / 来源移除 / 超时等 |
| `message` | 入站报文命中配置的关键字（文本、HEX、主题、备注或对端地址，包含匹配，忽略大小写） |
| `test` | 在通知设置里点击「发送测试通知」 |

- 请求头：`Content-Type: application/json`、`X-Netdebug-Event: <事件名>`；设置签名密钥后附带 `X-Netdebug-Signature: sha256=<HMAC-SHA256(body, secret)>`。
- 负载字段：`event`、`ts`、`sentAt`、`workspaceId`；`message` 事件还包含 `protocol`、`seq`、`peer`、`topic`、`bytes`、`note`、`keyword`、`text`（最多 2000 字符）、`hex`（前 2048 字节）；连接事件包含 `protocol`、`connId`、`peer`、`note`。
- 同一工作区有限速：约每分钟最多 30 条、最短间隔 250 ms，超出直接丢弃，避免设备刷包打爆外部服务。
- 投递失败（网络错误 / HTTP 429 / 5xx）会自动重试最多 2 次（初始 500 ms，指数退避），4xx 不重试；最近一次投递结果（时间 / 成功与否 / HTTP 状态 / 错误）持久化并在通知面板展示。
- 接口（登录 cookie 鉴权）：`GET /api/notifications`、`PUT /api/notifications`、`POST /api/notifications/test`；密钥只写不读，响应仅返回 `secretSet` 与 `lastDelivery`。
- 配置保存在 SQLite `notification_settings` 表，用户删除时自动级联清理。单口令模式没有独立账号，不提供通知设置。

### Prometheus 指标

- `GET /metrics` 输出 Prometheus 文本格式（`text/plain; version=0.0.4`），只包含聚合数值，不包含对端地址、报文体等敏感信息。
- 指标包括：`protobench_up_seconds`、`protobench_sessions`、`protobench_pool_size|in_use|available{pool}`、`protobench_endpoints{protocol}`、`protobench_connections{protocol}`、`protobench_events_total{protocol}`、`protobench_log_events|bytes`、`protobench_tls_handshake_errors`、`protobench_process_rss_bytes|heap_used_bytes`、`protobench_http_requests_total`、`protobench_http_errors_total`、`protobench_http_request_duration_ms_total`。
- 配置 `METRICS_TOKEN` 后，访问 `/metrics` 需要请求头 `Authorization: Bearer <token>`（否则返回 401）；未配置时公开。

### 端口容量

一个会话最多同时持有 **4 个 TCP 端点**（TCP / HTTP / WebSocket / MQTT 各一个）和 1 个 UDP 端点，
所以端口池要按 `MAX_SESSIONS × 4` 规划：

| 池 | 默认范围 | 大小 | 可支撑会话 |
|---|---|---|---|
| TCP | `50000-50399` | 400 | 100（与 `MAX_SESSIONS` 对齐） |
| UDP | `50000-50031` | 32 | 32 |

调大 `MAX_SESSIONS` 时必须同步扩大 `TCP_POOL_SIZE` 和防火墙放行段，否则并发会话会被端口数卡住。

### 多用户

`AUTH_MODE` 决定认证方式：

| 模式 | 行为 |
|---|---|
| `password`（默认） | 单一口令，一个浏览器一个工作区，行为与本项目早期版本一致 |
| `accounts` | 账号密码登录，**一个用户一个工作区** |
| `both` | 两者都接受（迁移期用）：带用户名走账号，不带走单口令 |

多账号模式下的核心差异：

- **工作区按用户共享**：同一账号开多个浏览器，看到的是同一套端口、同一条报文流、同一份规则。设备只需配一次地址。
- **用户之间完全独立**：工作区、端口、报文、规则、审计都隔离，不存在跨用户的事件推送。
- **账号由管理员创建**，登录页没有注册入口。管理员在「用户管理」页建号、禁用、强制下线、重置密码/2FA、配额覆盖、删号、查审计。
- **禁用/改密/删号立即生效**：在线连接会被服务端以 4029/4003 关闭，数据库会话同时失效。
- **登录态落库**：进程重启后浏览器仍是登录状态（端口会在下次打开页面时重新分配）。

配额（可从环境变量或 `users` 表按用户覆盖；管理员在用户管理页新建账号时可填写，或点击已有用户的「配额」编辑 1-5 个端点 / 1-100 个浏览器连接，留空恢复全局默认）：

| 项 | 默认 |
|---|---|
| 每工作区端点数 | 5（udp + tcp + http + ws + mqtt） |
| 每用户浏览器连接 | 10 |
| 单 IP 工作区数 | 10 |

### 两步验证（TOTP）

账号模式下的账号可在顶栏「安全」里启用基于时间的一次性密码（TOTP，SHA1 / 6 位 / 30 秒）：

- 生成 Base32 密钥与 `otpauth://` 链接，手动添加到认证器 App 后输入 6 位验证码完成启用；
- 启用后登录时先校验密码，再要求输入 6 位动态验证码（密码正确但未带验证码只返回「需要验证码」提示，不计失败次数；验证码错误才计入登录限速）；
- 关闭两步验证需要当前密码 + 当前动态验证码；
- 管理员在「用户管理」列表可以看到两步验证状态，并在用户丢失认证器时点击「重置2FA」；
- 密钥保存在 `users.totp_secret`，不回传给前端；接口：`GET /api/account/totp`、`POST /api/account/totp/setup|enable|disable`；审计记录 `account.totp.enable|disable` 与 `admin.user.reset-totp`。

### 事件历史搜索（账号模式）

账号模式下，工作区的事件会由服务端缓冲批量写入 SQLite `event_history` 表，顶栏「历史」打开搜索面板：

- 支持按关键字（文本 / HEX / 备注 / 对端 / 主题 / 连接 ID）、协议、方向、时间范围筛选，分页查看，右侧显示文本与 HEX 详情并可复制；支持按当前筛选条件导出 CSV / JSONL（最多 10000 条）；
- 单条事件最多保存约 2730 字节原始数据对应的文本/HEX（超出会标记「已截断」，原始字节数仍记录）；每个账号最多保留 `HISTORY_MAX_PER_USER` 条（默认 2000），超出自动裁剪最旧记录；
- 支持「清空历史」删除当前账号自己的全部历史记录；用户被删除时历史随外键级联清理；
- 接口：`GET /api/history`（`q/protocol/dir/from/to/limit/offset`）、`GET /api/history/export?format=csv|jsonl`（同筛选参数，最多 10000 条）、`DELETE /api/history`，仅返回当前登录账号自己的数据；单口令模式没有账号，不记录历史。

### 登录设备管理

账号模式「安全」面板底部列出该账号在所有浏览器/设备上的登录会话（IP、User-Agent、登录时间、最近活跃时间，当前设备带标记）：

- 可单独撤销某个其它设备会话，或一键「撤销其它全部会话」；撤销后数据库会话删除，对应浏览器的控制通道立即被服务端关闭（4003），该设备需要重新登录。
- 当前会话不允许在设备列表中撤销（避免误操作），请使用顶栏「退出」。
- 接口：`GET /api/account/sessions`、`DELETE /api/account/sessions/:id`、`POST /api/account/sessions/revoke-others`，撤销操作写入审计 `account.session.revoke`。

### API 令牌（账号模式）

账号模式「安全」面板可创建个人 API 令牌，供 CI / 脚本调用，无需先 `POST /api/login` 换 cookie：

- 令牌格式 `ndp_<id>_<secret>`，服务端只保存 secret 的 SHA-256 与展示前缀，明文仅在创建时返回一次；可设置 30 天 / 90 天 / 1 年有效期或永不过期；
- 请求头携带 `Authorization: Bearer <令牌>`；令牌可访问用户级接口（`/api/me`、规则、场景运行与脚本、客户端探测与预设、历史搜索/导出、通知设置等）并映射到该账号共享工作区；
- 令牌不能调用账号安全修改（改密、TOTP、登录设备、令牌管理）与管理员接口，这些仍要求浏览器 cookie 会话；账号被禁用或删除后令牌立即失效，每个账号最多保存 20 个令牌；
- 接口（仅 cookie 会话）：`GET /api/account/tokens`、`POST /api/account/tokens`（`{ name, expiresInDays }`，明文只返回一次）、`DELETE /api/account/tokens/:id`；审计记录 `account.token.create|revoke`。

切到账号模式：

```bash
AUTH_MODE=accounts
ADMIN_USER=admin
ADMIN_PASSWORD=<初始密码>      # 首次启动且用户表为空时用于创建管理员
DB_PATH=/opt/netdebug-data/netdebug.db
```

### 验收

两套脚本覆盖不同层面：

```bash
# 协议功能（单口令模式，76 项）
BASE_URL=https://<域名> PASSWORD=<口令> node packages/server/scripts/e2e.mjs

# 多用户功能（账号模式，25 项）
node packages/server/scripts/acceptance.mjs https://<域名> admin <管理员密码>

# 重启后登录态（两步，中间需要重启服务）
node packages/server/scripts/acceptance.mjs https://<域名> admin <密码> --save-cookie /tmp/nd.cookie
# 蓝绿部署下活动槽位由 /etc/netdebug/active-slot 决定（a 或 b）
systemctl restart "$(cat /etc/netdebug/active-slot | sed 's/^a$/netdebug-a/; s/^b$/netdebug-b/')"
node packages/server/scripts/acceptance.mjs https://<域名> admin <密码> --check-cookie /tmp/nd.cookie
```

### 已支持的协议能力

| 能力 | UDP | TCP | WebSocket | HTTP | MQTT |
|---|---|---|---|---|---|
| 端口池独立分配 | ✅ | ✅ | ✅ | ✅ | ✅ |
| 多设备并发 | ✅ 按来源 | ✅ 按 connId | ✅ 按 connId | ✅ 按 reqId | ✅ 按 clientId |
| 定向回复 | ✅ | ✅ | ✅ | ✅ 按请求 | ✅ 按主题 |
| 广播全部 | ✅ | ✅ | ✅ | — | ✅（broker 天然广播） |
| 断开连接 | 移除来源 | FIN / RST | close / terminate | 放弃（503） | close / 掐 TCP |
| 帧类型标注 | — | — | ✅ 文本/二进制 | — | — |
| 订阅关系记录 | — | — | — | — | ✅ |
| 协议版本选择 | — | — | — | — | ✅ 3.1 / 3.1.1 / 5.0 |
| 请求头/体展示 | — | — | — | ✅ | — |
| 报文透传（零改写） | ✅ | ✅（noDelay） | ✅ | ✅ | ✅（二进制安全） |
| TLS（原地切换端口不变） | ✅ DTLS（UDP over DTLS 1.2） | ✅ TCP+TLS（`tls://`） | ✅ WSS | ✅ HTTPS | ✅ MQTTS |

### HTTP / HTTPS

HTTP 端点默认明文，在检查器的「HTTPS」标签里可以一键切换成 HTTPS——**端口不变**，
切换只影响新连接，已建立的连接和挂起的请求不受影响。

- 证书开箱即用：首次启动自动生成自签证书，落在 `<数据目录>/tls/`，之后复用（剩余有效期
  不足 30 天会自动重建）
- 运行期证书热重载：按 `TLS_RELOAD_MINUTES`（默认 60 分钟，设 0 关闭）周期检查证书；自签证书临近到期（不足 30 天）
  会自动重新生成，外部证书文件（例如 Let's Encrypt 续期）内容变化后自动加载，并通过 `setSecureContext`
  热应用到已开启 HTTPS / WSS / MQTTS / TCP+TLS 的端点——新握手立即使用新证书，已有连接不中断；读取或解析失败时保留
  当前证书并记录警告。Linux 下也可以发送 `SIGHUP` 立即触发一次检查。UDP DTLS 的新握手同样自动使用新证书（已建立的 DTLS 会话保持原会话密钥）
- 想换成真证书（例如 Let's Encrypt 通配证书，让设备校验证书也能通过）：
  设 `TLS_CERT_FILE` / `TLS_KEY_FILE` 指向证书与私钥，重启即可；之后证书文件被续期覆盖会自动热加载
- 自签证书下 `curl` 需要加 `-k`，页面上的命令行提示会自动带上
- 设备发明文打到 HTTPS 端口时，报文流里会出现「TLS 握手失败」并写明原因，
  不会只留一片空白
- WebSocket 与 MQTT 端点在检查器的「设置」里同样可以原地切换 **WSS** / **MQTTS**（共用同一套证书，
  端口不变，已建立的连接不受影响；切换失败会自动回滚到原协议）
- TCP 端点在检查器的「设置」里可以原地切换 **TCP+TLS**（共用同一套证书，地址变为 `tls://主机:端口`，
  端口不变，已建立的连接不受影响；设备发明文打到 TLS 端口时同样会记录「TLS 握手失败」）
- UDP 端点在检查器的「设置」里可以原地切换 **DTLS**（基于纯 JS 零依赖的 `werift-dtls` 0.6.0，DTLS 1.2，地址变为 `dtls://主机:端口`）：
  端口不变，同一 socket 按对端地址分用多个 DTLS 关联；切换开关会清空旧的明文来源与 DTLS 会话（设备需重新握手后继续通信）；
  单个 UDP 端点最多保留 64 个 DTLS 会话，未完成握手 15 秒后自动回收，握手失败计入 `tls.handshakeErrors`；
  服务端证书使用共用证书（需要 RSA 或 EC 密钥，证书不支持时该端点保留明文并禁用开关）
- 可选 **mTLS 客户端证书校验**：配置 `TLS_CLIENT_CA_FILE` 指向客户端证书 CA（PEM）并设置
  `TLS_REQUIRE_CLIENT_CERT=true` 后，HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 端点都会要求设备提供由该 CA 签发的客户端证书；
  未配置 CA 文件时会忽略要求并记录警告
- `/api/health` 的 `tls` 字段会返回证书来源、主题、到期时间、剩余天数与 clientCertRequired，剩余不足 30 天（或已过期）时在 `warnings` 中提示；控制台页面会定期读取健康检查，存在告警（TLS 证书临近到期/已过期、端口池余量不足、会话数达上限、内存/缓冲超限等）时在顶部显示可关闭的告警横幅

### MQTT 协议版本

MQTT 端点基于 aedes 2.x，原生支持 **MQTT 3.1 / 3.1.1 / 5.0**（含 v5 的 Session Expiry、
Will Delay、Topic Alias 与原因码）。

页面上的「MQTT 协议版本」可以在**设备连接之前**选择：

| 选项 | 行为 |
|---|---|
| MQTT 3.1.1 | 只接受 3.1.1，5.0 客户端收到 CONNACK 1（unacceptable protocol version） |
| MQTT 5.0 | 只接受 5.0，3.x 客户端收到 CONNACK 1 |
| 自动识别（默认） | 3.1 / 3.1.1 / 5.0 都接受 |

**一旦有客户端连过就锁定**，服务端拒绝后续修改（`CONFIG_LOCKED`），
要改版本必须点「重新分配」拿一个新端口——避免测试中途换协议导致行为不一致。

## 界面

三栏自适应布局：**端点（220px）· 报文流（自适应）· 检查器（360px）**。

- **报文流**固定 48px 行高，手写虚拟滚动，2000 条也只渲染可视区的约 20 行
- **工具栏**支持搜索（对端 / 主题 / HEX / 文本）、方向筛选、导出 JSONL 与 TXT
- **录制与回放**：工具栏「录制」会把所有协议的新报文保存在浏览器 IndexedDB，「回放」支持按协议时间轴播放（0.5×–10× 速度）并导出 JSONL / PCAP（Wireshark 可打开）/ HAR（HTTP 请求响应）
- **检查器**是标签页：报文详情（十六进制带偏移量与 ASCII 列、Modbus RTU/TCP 旁路解析）、自动响应规则、协议设置
- **MQTT 主题列表**：左侧汇总当前主题与最近 Payload / QoS / retain，点击即可按主题筛选
- **发送区**带历史（↑/↓）、`Ctrl/⌘+Enter` 发送、最近报文回填
- **深色 / 浅色**跟随系统偏好，颜色只由 `style.css` 里的 CSS 变量定义

设计说明见 [docs/UI.md](docs/UI.md)。

## 目录结构

```
packages/
  shared/   前后端共享：协议常量、HEX/ASCII 编解码、控制协议类型与 zod schema
  core/     协议引擎与会话管理（无框架依赖，可单独测试）
  agent/    本地 Agent CLI：出站 WSS 连接平台并执行本地协议探测
  server/   Fastify 应用：登录、控制通道、Agent 通道、MCP Server、项目/对比接口、SQLite
apps/
  web/      Vue 3 + Vite + Tailwind 工作台
docs/       架构、MCP、界面、部署与审查记录
deploy/     systemd / Caddy / 环境变量示例
tools/      本地运维与探测脚本
.github/    CI 工作流（构建 / 类型检查 / 单测）
```

## 快速开始

```bash
pnpm install
pnpm -r build

# 启动（默认 8080，本机 8080 被占用时可改 HTTP_PORT）
PASSWORD=test123456 PUBLIC_HOST=127.0.0.1 HTTP_PORT=8099 node packages/server/dist/index.js
```

打开 http://127.0.0.1:8099 ，用设置的密码登录，页面会自动分配一个 UDP 端口。

用命令行验证一条报文往返：

```bash
# 终端 1：监听回包（先发一条，让服务端记住来源）
printf '\x68\x06\x00\x0a' | nc -u 127.0.0.1 50000
```

页面右侧应立刻出现 `← 收` 的报文；在发送框输入 `4F 4B` 点发送，设备侧会收到回包。

### 开发模式

```bash
# 终端 1：后端（需先 build 一次 shared）
pnpm -r build && node packages/server/dist/index.js

# 终端 2：前端热更新（Vite 代理 /api 与 /control 到 8080）
pnpm --filter @protobench/web dev
```

> Vite 代理默认指向 `127.0.0.1:8080`，若后端换了端口，同步改
> `apps/web/vite.config.ts` 里的 proxy 目标。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PASSWORD` | 随机生成并打印 | 访问密码，启动时用 scrypt 哈希 |
| `PASSWORD_HASH` | — | 已哈希的密码，优先于 `PASSWORD` |
| `HTTP_PORT` | `8080` | 控制台监听端口 |
| `HTTP_HOST` | `0.0.0.0` | 监听地址 |
| `PUBLIC_HOST` | `localhost` | 展示给用户的公网主机名 |
| `SHARED_GATEWAY_HOST` / `SHARED_GATEWAY_PORT` | `127.0.0.1` / `8082` | 443 路径 Token 网关（仅本机，由 Caddy 反代 `/s/*`；端口设为 0 关闭） |
| `BIND_HOST` | 自动 | 协议端点监听地址：有 IPv6 网卡时默认 `::`（IPv4/IPv6 双栈），否则 `0.0.0.0`；也可显式设置 |
| `UDP_POOL_BASE` | `50000` | UDP 端口池起始 |
| `UDP_POOL_SIZE` | `32` | UDP 端口池大小 |
| `MAX_SESSIONS` | `100` | 最大并发会话数 |
| `MAX_MESSAGE_BYTES` | `1048576` | 单条报文上限 |
| `LOG_CAPACITY` | `2000` | 每会话每协议环形日志条数 |
| `IDLE_TTL_MINUTES` | `30` | 空闲回收时间 |
| `HARD_TTL_HOURS` | `24` | 强制回收时间 |
| `DISCONNECT_GRACE_MINUTES` | `5` | 控制通道断开后端口保留时间 |
| `COOKIE_SECURE` | `false` | HTTPS 部署时设为 `true` |
| `TRUST_PROXY` | `true` | 在反向代理后面时保持 true；直接暴露端口要设 false |
| `LOG_MAX_MB` | `16` | 每协议日志缓冲的字节上限 |
| `HTTP_REQUEST_TIMEOUT` | `30` | HTTP 挂起请求的超时秒数，超时自动回 504 |
| `TLS_CERT_FILE` | — | HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 调试端点的证书；不配则用自签证书 |
| `TLS_KEY_FILE` | — | 对应私钥 |
| `TLS_CLIENT_CA_FILE` | — | mTLS 客户端证书 CA（PEM）；配置后可作为受信任客户端证书校验依据 |
| `TLS_REQUIRE_CLIENT_CERT` | `false` | 设为 `true` 且已配置 `TLS_CLIENT_CA_FILE` 时，HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 要求客户端证书 |
| `CLIENT_TLS_CERT_FILE` / `CLIENT_TLS_KEY_FILE` | — | 客户端模式对外 TLS 连接使用的客户端证书与私钥（PEM，需成对配置） |
| `CLIENT_TLS_CA_FILE` | — | 客户端模式对外 TLS 连接使用的自定义 CA（PEM） |
| `TLS_DIR` | `<数据目录>/tls` | 自签证书的存放目录 |
| `TLS_RELOAD_MINUTES` | `60` | 运行期证书热重载检查间隔（分钟，支持小数；0 表示关闭）；自签临近到期自动重建、外部证书文件变化自动加载 |
| `WEB_DIST` | `apps/web/dist` | 前端产物目录 |
| `LOG_LEVEL` | `info` | pino 日志级别 |
| `METRICS_TOKEN` | — | 可选；设置后访问 Prometheus `/metrics` 需要 `Authorization: Bearer <token>` |
| `HISTORY_MAX_PER_USER` | `2000` | 账号模式事件历史每用户最多保留条数 |

## 验证

```bash
# 先启动服务端，再执行
BASE_URL=http://127.0.0.1:8099 node packages/server/scripts/e2e.mjs
```

覆盖：登录、会话 cookie、控制通道握手、五种协议的端口分配与收发、
TCP 连接管理与 FIN/RST 断开、WebSocket 多客户端与自动转发开关、
HTTP 挂起请求与自定义响应/放弃、MQTT 订阅与双向发布、
规则引擎（自动/循环/回声/HTTP 规则/**断开控制通道后仍生效**）、
日志补齐、错误处理、非法 JSON、匿名连接拒绝。

跨境链路延迟高时会偶发超时，可放宽等待：

```bash
E2E_TIMEOUT=60000 BASE_URL=https://debug.example.com PASSWORD=*** \
  UDP_HOST=debug.example.com node packages/server/scripts/e2e.mjs
```

真实 UI 验证（无头 Edge 走完整流程并截图）：

```bash
PROTOCOL=tcp OUT=docs/screenshots/tcp-console.png \
  BASE_URL=http://127.0.0.1:8099 PASSWORD=*** \
  node packages/server/scripts/capture-ui.mjs
```

PROTOCOL 可取 `udp` / `tcp` / `ws` / `http` / `mqtt`。

浏览器级 UI 端到端（无头 Edge/Chrome + CDP，CI 已接入）：

```bash
BASE_URL=http://127.0.0.1:8099 PASSWORD=*** \
  node packages/server/scripts/ui-e2e.mjs
```

覆盖登录与控制台连接、教程页、客户端模式真实 HTTP 请求、自动化场景运行、录制保存与回放视图、移动端抽屉与焦点归还、手机宽度顶栏「更多」菜单（Escape 关闭与教程跳转）。

## 关键设计约束

1. **字节零改写**：报文原样透传，不做编码转换、不加换行、不裁剪。
2. **不做隐式分帧**：TCP 上不按行切包，日志严格对应每次 `data` 事件。
3. **不注入心跳**：空闲不发探测包，不因空闲断开连接。
4. **端口按需绑定**：只有活跃会话才占用端口，池子大小不等于常驻 fd 数。
5. **会话隔离**：事件按 sessionId 路由，绝不跨会话广播。

## 待办

已完成：协议引擎、多用户、界面重构、HTTPS / WSS / MQTTS / TCP+TLS / UDP DTLS 调试端点、蓝绿零中断升级、两轮代码审查修复、第三轮并发与稳定性优化。

后续可做（详见 [HANDOVER.md](HANDOVER.md) §8）：

- [x] 账号自助改密（右上角「改密」，保留当前窗口、踢掉其它会话）
- [x] WebSocket / MQTT 的 TLS（WSS / MQTTS，检查器设置里原地切换）
- [x] UDP 的 DTLS（DTLS 1.2，基于纯 JS 零依赖 `werift-dtls`；端口不变原地切换，支持 mTLS、热重载新握手、会话上限与握手超时回收）
- [x] 严格的单连接零中断升级（蓝绿双槽位 + 稳定入口代理 `netdebug-proxy`：新 HTTP 请求/新 WebSocket 立刻切到新槽位，已有设备连接与浏览器 WebSocket 保持旧槽位到排空，Caddy 与代理不重启；已线上带活跃 TCP 连接与控制通道实测）
- [x] 规则持久化（账号模式按账号落 SQLite；单口令模式按浏览器偏好 cookie 落 SQLite，不同浏览器隔离）
- [x] 审计日志筛选、分页与 CSV/JSON 导出
- [x] 使用教程页（顶栏「教程」）


## v0.2 重构：调试项目、MCP 与本地/远端对照

项目已升级为面向个人 / 小团队的协议排障工作台：

- **新的导航与设计系统**：左侧主导航（实时工作台 / 对比调试 / 自动化与探测 / 记录库 / MCP 与 Agent / 设置与帮助 / 管理后台）、项目切换、深浅双主题、完整移动端适配。详见 [docs/UI.md](docs/UI.md)。
- **调试项目与目标库**：每个项目拥有独立的协议端点、报文流、规则、目标、对比记录与 Agent；默认项目兼容旧工作区。
- **本地 Agent（新包 `@protobench/agent`）**：通过出站 WSS 连接平台，在用户本机执行 HTTP / TCP / UDP / WebSocket / MQTT 探测，无需开放入站端口。
- **对比调试**：本地 Agent 与 VPS 执行同一协议请求，自动对比状态码、响应头、JSON/文本/HEX 响应与回复序列，结果持久化并可被 MCP 读取。
- **原生 MCP Server**：`POST /mcp`（Streamable HTTP JSON-RPC），使用账号模式 API 令牌 Bearer 鉴权，提供项目/目标、端点分配、实时事件、发送/响应、规则、场景、VPS/本地探测、对照调试、历史检索等 23 个工具。详见 [docs/MCP.md](docs/MCP.md)。
- **测试**：server 单元测试增加项目/目标/Agent/对照差异/对比记录用例；UI E2E 覆盖新导航、MCP 页面、移动端抽屉与弹窗布局；`v2` MCP/Agent 冒烟测试可通过临时脚本或手动按 docs/MCP.md 验证。

快速体验 AI 对照调试：

1. 账号模式登录，在「MCP 与 Agent」创建 API 令牌与本地 Agent，按页面命令启动 `node packages/agent/dist/index.js --server <域名> --token nda_...`。
2. 将 `https://<域名>/mcp` 配置到支持 HTTP MCP 的 AI 客户端。
3. 让 AI 调用 `compare_run`：本地请求走 Agent，远端请求走 VPS，返回结构化差异与原始报文。

## 许可证

本项目采用 **GNU General Public License v3.0 only（GPL-3.0-only）** 开源，完整条款见 [LICENSE](LICENSE)。
