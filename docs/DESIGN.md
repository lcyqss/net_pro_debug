# 协议调试工作台（ProtoBench）架构设计

> 独立的多协议实时调试平台：面向个人与小团队，提供设备联调、自动化验证与 AI 辅助的本地/远端对照排障。
> 技术栈：Node.js 22 + TypeScript monorepo、Fastify、Vue 3 + Vite + Tailwind CSS、SQLite（Node 内置 `node:sqlite`）。

## 1. 产品目标

在自有服务器上提供 UDP / TCP / HTTP(S) / WebSocket(S) / MQTT(S) 五种协议调试端点，把设备发到端口的报文实时推到浏览器，并支持反向回包、服务端规则自动响应、自动化场景、录制回放与客户端主动探测。

v0.2 起平台进一步支持：

- **调试项目**：按排障任务隔离端点、报文流、规则、目标、对比记录与 Agent。
- **本地 Agent**：用户电脑上的 CLI 通过出站 WSS 连到平台，在本机执行协议探测，无需开放入站端口。
- **原生 MCP Server**：`POST /mcp` 提供 23 个工具，AI 可直接控制项目、端点、事件流、规则、场景与对照调试。
- **本地 ↔ 远端对照调试**：同一协议请求分别由本地 Agent 与 VPS 执行，自动对比状态码、响应头、响应体与回复序列。
- **全新界面**：侧栏导航、深浅双主题、桌面与移动端完整适配。

非目标：不实现 UART/Modbus RTU 等非网络协议；不做企业级计费、工单或复杂组织权限。

## 2. 协议与端口模型

| 协议 | 默认监听 | 可选增强（按需开启） |
|---|---|---|
| UDP | 端口池分配，`udp://<主机>:<port>` | DTLS 1.2 / mTLS |
| TCP | 端口池分配，`tcp://<主机>:<port>` | TCP+TLS / mTLS |
| HTTP | 端口池分配，`http://<主机>:<port>/<任意路径>` | HTTPS / mTLS；443 统一入口 `/s/<token>/...` |
| WebSocket | 端口池分配，`ws://<主机>:<port>` | WSS / mTLS；443 统一入口 `wss://<主机>/s/<token>` |
| MQTT | 端口池分配，`mqtt://<主机>:<port>` | MQTTS；MQTT over WSS 统一入口 |

- TCP 与 UDP 端口池各自独立，即使数值相同，内核也能按协议区分。
- 单工作区（项目）默认最多同时分配 5 个端点（管理员可覆盖配额），支持原地切换 TLS，端口不变。
- 每次连接/请求/来源都以稳定标识区分（`connId` / `reqId` / `peer`），支持定向发送或广播。

## 3. 核心设计原则

1. **字节优先**：payload 原文透传，不改写、不截断、不做隐式编解码。
2. **不做协议分帧**：TCP 每次 `data` 即一条日志；可由使用者在 UI 中按 HEX/文本查看。
3. **不猜测协议**：仅做展示层解析与筛选，不自动改写报文。
4. **连接语义明确**：提供 FIN/RST、HTTP 挂起/响应、MQTT QoS/retain 等显式操作。
5. **服务端规则与日志补齐**：自动响应在服务端执行，不依赖浏览器在线；断线重连按 `seq` 补齐。
6. **事件按工作区隔离**：事件严格按 workspace/project id 路由，不向其他项目广播。
7. **所有状态可持久化**：账号、令牌、项目、目标、Agent、对比记录、规则、场景、历史记录落 SQLite。

## 4. 系统架构

```
设备 / 本地服务 / 外部目标
        │ UDP/TCP/HTTP/WS/MQTT
        ▼
packages/core  协议引擎 + Workspace/WorkspaceManager + PortPool + RingLog + 规则 + 场景执行
        │ 事件总线（CH_EVENT / CH_CONN）
        ▼
packages/server  Fastify API + /control WebSocket + /agent WebSocket + /mcp JSON-RPC
        │  ├─ 认证：cookie 会话 / API Token（ndp_）/ Agent Token（nda_）
        │  ├─ 项目与目标、对比引擎、历史、通知、Prometheus、管理后台
        │  └─ SQLite 持久化（迁移版本化）
        ▼
apps/web  Vue 3 工作台：实时工作台 / 对比调试 / 自动化与探测 / 记录库 / MCP 与 Agent / 设置
        ▲
本地 Agent（packages/agent）通过 WSS /agent 外连平台，执行本地协议探测
AI 客户端通过 MCP（/mcp，Bearer API Token）控制项目与对照调试
```

### 4.1 Monorepo 目录

- `packages/shared`：协议常量、HEX/ASCII/Base64 编解码、控制协议、场景、客户端探测、项目与 Agent 类型/schema。
- `packages/core`：协议引擎与会话管理，无框架依赖。
- `packages/agent`：本地 Agent CLI（`protobench-agent`），出站 WSS 与本地协议探测。
- `packages/server`：Fastify 服务、控制通道、AgentHub、项目/目标/对比/MCP、SQLite 存储与运维接口。
- `apps/web`：Vue 3 + Vite + Tailwind 前端工作台。
- `deploy`：Caddy、systemd 蓝绿槽位、稳定入口代理与升级/回滚脚本。
- `docs`：架构、MCP、UI、部署、多用户与审查文档。

## 5. 调试项目与工作区

- 默认项目 id 与旧工作区保持一致：账号模式为 userId，单口令模式为浏览器工作区 id，旧数据与旧接口行为不变。
- 新项目使用独立 id；工作区管理器按项目 id 维护内存态（端点、规则、环形日志）。
- 选择项目：
  - WebSocket 控制通道：`/control?project=<projectId>`
  - REST：`X-NetDebug-Project` 请求头或 `?project=` 查询参数
  - MCP：工具参数 `projectId`，省略时使用当前用户默认项目
- 项目删除会销毁对应工作区并级联删除目标、Agent、对比记录；默认项目不可删除。

## 6. 本地 Agent 协议

- Agent 以 `Authorization: Bearer nda_...` 连接 `/agent`（WSS）。
- 平台下发 `hello`，Agent 返回 `ready`（名称、主机名、版本、能力列表）。
- 平台下发 `job`：`{ id, kind: 'probe', request: ClientProbeRequest }`；Agent 在本机执行 HTTP/TCP/UDP/WS/MQTT 探测并回传 `result`。
- 心跳 `ping/pong`；断线指数退避重连；任务带超时与断线拒绝清理。
- 安全边界：Agent Token 只绑定单个项目，只执行探测任务，不允许任意命令执行。

## 7. MCP Server

- 入口：`POST /mcp`，JSON-RPC 2.0（Streamable HTTP），`Authorization: Bearer ndp_...`（账号模式个人 API 令牌）。
- 方法：`initialize`、`ping`、`tools/list`、`tools/call`，通知返回 202。
- 工具覆盖：健康检查、项目与目标、Agent 列表、端点分配/释放、事件读取/实时等待、发送报文、HTTP 响应、规则、VPS/本地探测、对照调试、场景运行、历史检索。
- 所有调用写入审计日志（`mcp.call` / `compare.run` 等），不能访问账号安全与管理员接口。

## 8. 对照调试引擎

- 输入：`local`（Agent 或 targetId + request）与 `remote`（VPS 执行 request）；双方协议必须一致。
- 执行：本地走 AgentHub → `/agent` 任务；远端走服务端客户端探测（结果写入项目事件流）。
- 差异：
  - `ok` / `protocol` / `error`
  - HTTP 状态码、响应头逐项比较、响应体（JSON 深度差异、文本或 HEX 摘要）
  - 非 HTTP 回复条数、逐条内容与 topic
  - 耗时仅记录，不参与相等判定
- 持久化：`compare_runs`，支持 REST/MCP 查询与 UI 历史查看。

## 9. 安全与运维

- 账号模式（推荐）与单口令兼容模式；API Token 仅存 SHA-256；Agent Token 独立存储。
- 登录限流、scrypt 异步校验、TOTP、登录设备管理、会话与连接配额。
- 报文大小/速率限制、环形日志容量与字节双上限、端口池水位告警。
- TLS 自签/正式证书热重载、mTLS 客户端证书校验、TLS 状态健康检查。
- 线上采用 systemd 双槽位 + 稳定入口代理 `netdebug-proxy` + Caddy，蓝绿零中断升级/回滚。
- Prometheus `/metrics`、Webhook 事件通知、结构化审计日志。
