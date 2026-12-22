# MCP 与本地对照调试

## 1. 能力概览

- **MCP Server**：远程 Streamable HTTP JSON-RPC 端点 `POST /mcp`，Bearer API 令牌鉴权（账号模式）。
- **本地 Agent**：`packages/agent`，本地 CLI 通过出站 WSS 连接 `GET /agent`，无需开放入站端口。
- **对照调试**：`compare_run` 同时让本地 Agent 与 VPS 执行同一协议请求，返回状态码、响应头、JSON/文本/HEX、耗时和差异列表。
- **项目模型**：项目隔离端点、事件、目标、Agent 与对比记录。

## 2. 鉴权

1. 账号模式登录后，在「MCP 与 Agent」或「设置 → 账号安全」创建 **API 令牌**（`ndp_<id>_<secret>`）。
2. MCP 请求头携带：

```http
Authorization: Bearer ndp_...
```

3. Agent 使用项目级 **Agent Token**（`nda_<id>_<secret>`），创建时只返回一次。
4. MCP 调用与对比运行写入审计日志（`mcp.call` / `compare.run`）；只允许访问令牌所属用户自己的项目和端点。

## 3. MCP 客户端配置

```json
{
  "mcpServers": {
    "protobench": {
      "type": "http",
      "url": "https://debug.example.com/mcp",
      "headers": {
        "Authorization": "Bearer ndp_xxx"
      }
    }
  }
}
```

能力探测：

```bash
curl -sS https://debug.example.com/mcp \
  -H "Authorization: Bearer ndp_xxx" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

支持方法：`initialize`、`ping`、`tools/list`、`tools/call`，通知（无 `id`）返回 202。

## 4. 工具列表

| 分组 | 工具 |
|---|---|
| 健康/项目 | `protobench_health`、`project_list`、`project_create` |
| 目标 | `target_list`、`target_add`、`target_remove` |
| Agent | `agent_list` |
| 端点 | `endpoint_list`、`endpoint_allocate`、`endpoint_release` |
| 实时事件 | `events_list`、`events_tail` |
| 发送/响应 | `message_send`、`http_respond` |
| 规则 | `rules_get`、`rules_set` |
| 探测 | `client_probe`（VPS 执行）、`agent_probe`（本地 Agent 执行） |
| 对照 | `compare_run`、`compare_list`、`compare_get` |
| 自动化/历史 | `scenario_run`、`history_search` |

所有工具返回 `content[0].text`（JSON 字符串）和 `structuredContent`（结构化对象）。

## 5. 本地 Agent

### 启动

先在项目页创建 Agent 获取 Token，然后在仓库根目录：

```bash
pnpm -r build
node packages/agent/dist/index.js --server https://debug.example.com --token nda_xxx --name 我的电脑
```

也可使用环境变量：`PROTOBENCH_SERVER`、`PROTOBENCH_AGENT_TOKEN`、`PROTOBENCH_AGENT_NAME`。

### 协议与行为

- Agent 通过 `Authorization: Bearer nda_...` 连接 `wss://<host>/agent`。
- 上线后发送 `ready`（名称、主机名、版本、支持的探测协议）。
- 平台下发 `job`（`kind: "probe"` + `ClientProbeRequest`），Agent 在本机执行后回传 `result`。
- 断线自动指数退避重连；15 秒心跳。
- 支持本地探测协议：HTTP、TCP、UDP、WebSocket、MQTT（与客户端模式请求结构一致）。

## 6. 对照调试

`POST /api/projects/:id/compare`（或 MCP `compare_run`）请求示例：

```json
{
  "name": "本地 vs 远端健康检查",
  "local": {
    "request": { "protocol": "http", "url": "http://127.0.0.1:8080/health", "method": "GET" }
  },
  "remote": {
    "request": { "protocol": "http", "url": "https://staging.example.com/health", "method": "GET" }
  }
}
```

- `local` / `remote` 可传 `request`，也可传项目目标 `targetId`；本地侧可选 `agentId`，默认选项目第一个在线 Agent。
- 差异比较：
  - `ok`、`protocol`、`error`
  - HTTP：`http.status`、`http.header.*`、响应体（双方均为 JSON 时按 JSON 路径逐项 diff；否则文本/HEX 对比）
  - 非 HTTP：回复条数、逐条内容与 topic
  - 耗时仅记录，不参与相等判定
- 结果持久化到 `compare_runs`，可通过 REST `/api/projects/:id/compare` 或 MCP 查询。

## 7. 项目 API 摘要

| 方法 | 路径 | 说明 |
|---|---|---|
| GET/POST | `/api/projects` | 项目列表 / 创建 |
| PUT/DELETE | `/api/projects/:id` | 更新 / 删除（默认项目不可删） |
| GET/POST | `/api/projects/:id/targets` | 目标列表 / 新增 |
| PUT/DELETE | `/api/projects/:id/targets/:targetId` | 更新 / 删除目标 |
| GET/POST | `/api/projects/:id/agents` | 本地 Agent 列表 / 创建（返回一次性 Token） |
| DELETE | `/api/projects/:id/agents/:agentId` | 删除并断开 Agent |
| POST | `/api/projects/:id/agents/:agentId/probe` | 通过指定 Agent 执行本地探测 |
| POST/GET | `/api/projects/:id/compare` | 运行对比 / 对比历史 |
| GET/DELETE | `/api/projects/:id/compare/:runId` | 对比详情 / 删除 |

项目级工作区接口（`/api/scenarios*`、`/api/client/*`、`/api/history` 等）可通过 `X-NetDebug-Project: <projectId>` 或 query `?project=<projectId>` 指定项目；省略时使用默认项目。

## 8. 典型 HTTP 排障演示

1. `project_list` → 记录 `projectId`。
2. 确认本地 Agent 在线：`agent_list`。
3. 添加目标 `target_add`（本地 `http://127.0.0.1:8080/...`，远端 `https://...`）。
4. `compare_run`：发现 `http.status`、`$.field` 等差异。
5. 用 `events_list` / `history_search` 查看 VPS 端点捕获的原始报文；必要时 `rules_set` 或 `http_respond` 调整响应。
6. 修复本地服务后再次 `compare_run`，直到 `diff.equal === true`。
