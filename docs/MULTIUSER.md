# 多用户改造方案（梳理稿）

> 目标：从「单一口令 + 每个浏览器一个会话」改成「多账号 + 用户之间完全独立」。
> 现状参照 [DESIGN.md](./DESIGN.md)，认证代码在 `packages/server/src/auth.ts`、`packages/server/src/index.ts`。

---

## 1. 现状盘点

| 维度 | 现在 | 多用户下需要变成 |
|---|---|---|
| 登录 | 全局一个口令（scrypt 哈希在环境变量里） | 账号 + 密码，每个用户独立 |
| 会话 | 登录即建会话，内存 `Map<sessionId, Session>` | 会话挂到用户下，需持久化（重启不掉登录） |
| 隔离 | 按 `sessionId` 路由事件，端口独占 | 已满足；再加「会话 → 用户」归属 |
| 配额 | 全局 `MAX_SESSIONS`、单 IP `MAX_SESSIONS_PER_IP` | 增加「每用户会话数」「每用户端口数」 |
| 管理 | 无 | 用户管理页、禁用、重置密码 |
| 数据 | 全内存，重启即清空 | 用户与会话入库（SQLite） |

**已经做对的**：事件按会话路由、端口按会话独占、规则按会话隔离、控制通道鉴权走 cookie。
这些不用动，多用户只是在其上叠加「账号」这一层。

---

## 2. 关键设计选择：隔离粒度（需要你拍板）

「用户独立」有两种理解，架构差别很大：

### 方案 A：会话级隔离（改动小）

沿用现在的模型，只是登录从「口令」换成「账号密码」。

```
用户登录 → 新建一个会话 → 分配一套端口 → 关浏览器/超时后回收
同一用户开两个浏览器 = 两个会话 = 两套端口
```

- 优点：几乎不用改数据面，工作量最小
- 缺点：**换个浏览器或换台电脑，端口就变了**，设备得重新配；两台设备想同时看，得配两套地址

### 方案 B：用户级工作区（推荐）

端口归属到**用户**而不是会话。同一用户的所有浏览器看到同一套端口、同一条报文流。

```
用户登录 → 拿到（或复用）他的工作区 → 工作区内一套端口
用户开多个浏览器 = 多路订阅同一个工作区
所有浏览器都关掉 → 工作区保留 N 分钟（可配置），设备不断线
```

- 优点：设备只配一次；办公室 + 家里都能看同一套报文；更贴近真实联调场景
- 缺点：数据面要改——事件从「推给会话的所有 socket」变成「推给工作区的所有 socket」，
  规则、日志环形缓冲也挂到工作区上；需要处理多浏览器并发操作（比如两个页面同时改规则，后写覆盖先写）
- 工作量比 A 大约 1.5 倍

> 我建议 **B**。这个工具的痛点是「设备在别处，我得随时看」，A 的「换浏览器就换端口」会让多用户失去意义。
> 如果你更看重快速上线，也可以先做 A，把工作区作为第二步。

---

## 3. 账号体系

### 3.1 注册方式（需要拍板）

| 方式 | 说明 | 适用 |
|---|---|---|
| 管理员创建 | 只有管理员能开账号，用户在页面用账密登录 | 团队内部、可控 |
| 邀请码 | 管理员生成一次性邀请码，用户自助注册 | 半开放 |
| 开放注册 | 任何人可注册（可加邮箱验证/人机校验） | 公网服务 |

考虑到这是挂在公网域名上的调试工具，**建议默认「管理员创建」**，把邀请码做成可选项。
开放注册意味着任何人都能在你的 VPS 上开端口收发数据，风险不小。

### 3.2 角色

| 角色 | 权限 |
|---|---|
| `admin` | 用户管理（增删改、禁用、重置密码）、查看所有用户的配额占用、自己的调试功能 |
| `user` | 只能用自己的工作区，看不到别人 |

暂不做「只读观察者」这类角色，等有需要再加。

### 3.3 密码

- 沿用现在的 `scrypt`（`hashPassword` / `verifyPassword` 已经写好，可直接复用）
- 最小长度 8 位；管理员重置时生成随机密码
- 登录限速按 **账号 + IP** 双维度：单账号 5 次/分钟，单 IP 20 次/分钟，失败锁 10 分钟

---

## 4. 数据模型（SQLite）

单机 2C2G，用 `better-sqlite3`（同步 API、零配置、单文件）足够，不引入 Postgres。

```sql
CREATE TABLE users (
  id            TEXT PRIMARY KEY,          -- 随机 16 字节 hex
  username      TEXT NOT NULL UNIQUE,      -- 登录名，3-32 位
  password_hash TEXT NOT NULL,             -- scrypt$salt$hash
  role          TEXT NOT NULL DEFAULT 'user',
  disabled      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER,
  -- 配额（NULL 表示用全局默认）
  max_sessions  INTEGER,
  max_ports     INTEGER
);

CREATE TABLE sessions (
  id         TEXT PRIMARY KEY,             -- 随机 32 字节 hex，写进 cookie
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ip         TEXT,
  user_agent TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

-- 可选：审计
CREATE TABLE audit_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      INTEGER NOT NULL,
  user_id TEXT,
  action  TEXT NOT NULL,                   -- login / logout / alloc / admin.user.create ...
  detail  TEXT
);
```

**不落库的东西**：报文内容、规则、端口分配。这些是运行态，重启后重新分配即可
（用户登录状态保留，端口在下次打开页面时重新拿）。

---

## 5. 运行态改造

### 5.1 从 Session 到 Workspace

```ts
// 现在
class Session { id, ip, endpoints, rules, logs }
// 改造后
class Workspace {
  userId: string
  endpoints: Map<Protocol, Endpoint>
  rules: Map<Protocol, RuleSet>
  logs: Map<Protocol, RingLog>
  sockets: Set<WebSocket>          // 该工作区的所有浏览器连接
}
```

- 控制通道握手：cookie → 会话 → 用户 → 工作区（不存在则创建）
- 事件总线从 `sessionId` 改为 `userId` 路由
- 工作区空闲回收：**所有浏览器断开后**才开始计时（默认 5 分钟），避免关一个标签就断设备

### 5.2 端口分配

- 端口池不变（TCP `50000-50399`、UDP `50000-50031`）
- 分配前检查该用户的端口占用是否超过 `max_ports`（默认 5：4 个 TCP + 1 个 UDP）
- 端口归还：工作区回收时
- 增加「端口 → userId」映射，日志里能查出是给谁分配的

### 5.3 多浏览器并发

同一工作区多个页面同时操作时的冲突：

| 场景 | 处理 |
|---|---|
| 两个页面同时改规则 | 后写覆盖先写，服务端广播最新规则给所有页面（已有 `rules` 同步机制，扩展成广播即可） |
| 一个页面关了另一个还在 | 工作区不回收（sockets 非空） |
| 两个页面同时点「重新分配」 | 服务端串行化分配，第二个拿到的是重新分配后的端口，页面以服务端回传为准 |

---

## 6. 配额

| 层级 | 默认值 | 说明 |
|---|---|---|
| 全局会话数 | 100 | 现有 `MAX_SESSIONS` |
| 单用户工作区 | 1 | 一个用户一个工作区 |
| 单工作区端口 | 5 | 4 个 TCP 协议 + 1 个 UDP |
| 单用户并发浏览器 | 10 | 防止开一堆标签占连接 |
| 单 IP 会话 | 3 | 现有，防止一个人占满池 |

端口池容量检查：`用户数 × 5 ≤ TCP 池 400` → 约 80 个活跃用户。
超出时该用户拿到 429 并提示「端口池已满」。

---

## 7. 安全

| 项 | 措施 |
|---|---|
| 会话令牌 | cookie 里放随机 32 字节，DB 查找；不用可伪造的签名载荷 |
| 会话有效期 | 7 天滚动（每次访问续期），管理员可强制失效 |
| 越权 | 所有 `/api/*` 校验 `session.userId`；工作区操作只允许操作自己的 workspace |
| 管理接口 | `/api/admin/*` 校验 `role === 'admin'`，并记审计日志 |
| CSRF | cookie `SameSite=Lax` + 只接受 JSON `Content-Type`，跨站表单无法提交 |
| 暴力破解 | 账号维度 + IP 维度双限速；失败计数入内存，重启清零（可接受） |
| 禁用账号 | `disabled=1` 后拒绝登录，并在下次心跳时踢掉在线会话 |

---

## 8. 兼容与迁移

保留 `AUTH_MODE` 开关，避免一次性切死：

| 模式 | 行为 |
|---|---|
| `password`（默认，当前） | 单一口令，行为和现在完全一致 |
| `accounts` | 账号密码，多用户 |
| `both` | 两种都接受（迁移期用） |

迁移步骤：

1. 首次启动检测到 `AUTH_MODE=accounts` 且用户表为空 → 用 `ADMIN_USER` / `ADMIN_PASSWORD` 环境变量创建管理员，并打印一次提示
2. 原来的 `PASSWORD` 环境变量在 `accounts` 模式下忽略
3. 数据库文件放 `/opt/netdebug/data/netdebug.db`，systemd 的 `ReadWritePaths` 已覆盖 `/opt/netdebug`

回滚：改回 `AUTH_MODE=password` 即可，数据库留着不影响。

---

## 9. 接口与页面改动

### 新增/变更接口

```
POST   /api/login              { username, password }        ← 改
POST   /api/logout                                            ← 不变
GET    /api/me                 → { user, role, workspace, quota }  ← 扩展
GET    /api/admin/users        → 用户列表（含在线会话数、端口占用）
POST   /api/admin/users        { username, password, role }  → 新建
PATCH  /api/admin/users/:id    { disabled?, role?, maxSessions?, maxPorts? }
POST   /api/admin/users/:id/reset-password  → 返回新密码
DELETE /api/admin/users/:id
```

### 前端

| 页面 | 改动 |
|---|---|
| 登录页 | 加用户名输入框；保留「单口令模式」的兼容分支 |
| 顶栏 | 显示当前用户名与角色；admin 多一个「用户管理」入口 |
| 用户管理页 | 表格：用户名 / 角色 / 状态 / 在线会话 / 端口占用 / 操作 |
| 控制台 | 基本不动（工作区对页面是透明的） |

---

## 10. 工作量拆分

| 阶段 | 内容 | 预估 |
|---|---|---|
| **U1 账号基础** | SQLite 接入、users/sessions 表、登录改造、会话持久化、`AUTH_MODE` 开关 | 中 |
| **U2 工作区** | Session → Workspace、事件路由改 userId、多浏览器订阅、空闲回收 | 中 |
| **U3 管理面** | 管理员接口、用户管理页、禁用/重置密码、审计日志 | 小 |
| **U4 配额** | 每用户会话/端口配额、池容量检查、429 文案 | 小 |
| **U5 验收** | e2e 扩展（跨用户越权、配额、禁用、重启后登录态） | 中 |

如果先做方案 A（会话级隔离），U2 可以整段跳过，U1 + U3 + U4 就能上线。

---

## 11. 已定方案（2026-10-30）

| 决策 | 选择 |
|---|---|
| 隔离粒度 | **方案 B：用户级工作区** |
| 账号来源 | **管理员创建**（不做自助注册） |
| 审计日志 | **需要**，只记元信息不记报文内容 |
| 兼容模式 | **保留 `AUTH_MODE` 三档**（password / accounts / both） |

### 由此确定的行为

- 一个用户 = 一个工作区 = 一套端口（TCP `tcp`/`http`/`ws`/`mqtt` 各一个 + 一个 UDP）
- 用户的多个浏览器共享同一工作区：同一份报文流、同一份规则
- 所有浏览器都断开后，工作区保留 `WORKSPACE_GRACE_MINUTES`（默认 5 分钟）再回收
- 账号只能由管理员创建；登录页只有用户名 + 密码
- 每次登录、登出、端口分配、管理员操作都写审计表

### 实施顺序

| 阶段 | 内容 | 验收 | 状态 |
|---|---|---|---|
| **U1 账号基础** | SQLite 接入、users/sessions 表、登录改造、会话持久化、`AUTH_MODE` 开关 | 用账号登录，重启服务后仍在线 | ✅ |
| **U2 工作区** | 运行态从「按浏览器会话」改为「按用户工作区」 | 两个浏览器看到同一套端口和同一条报文流 | ✅ |
| **U3 管理面** | 管理员接口 + 用户管理页 + 禁用/重置密码 | 管理员能建号、禁用后立即失效 | ✅ |
| **U4 配额** | 每用户端口/连接配额、池容量检查 | 超配额返回 429 且文案清晰 | ✅ |
| **U5 验收** | e2e 扩展：越权、配额、禁用、重启存活 | 全部通过 | ✅ |

### 实施结果

多用户改造已全部落地，线上以 `AUTH_MODE=both` 运行（旧口令 + 账号并存）。

| 验收项 | 结果 |
|---|---|
| 协议功能 e2e（单口令模式） | 76 / 76 |
| 多用户验收（账号模式） | 25 / 25（1 项按配置跳过） |
| 重启后登录态（本地 + 线上） | 通过 |

验收脚本：`packages/server/scripts/acceptance.mjs`。

实现过程中发现并修正的两个问题，都记在对应里程碑的提交里：

1. 登录曾把**工作区 id（= userId）**写进 cookie，导致同一账号的多个浏览器共用一个会话，
   登出其中一个会把另一个也踢掉。cookie 必须存数据库会话 id。
2. 空 body 的请求也带了 `Content-Type: application/json`，Fastify 判定为「非法空 JSON 体」
   直接 400，会让「重置密码」「删除」按钮点不动。

### 剩下的小决定（实施时按默认走，可随时改）

- 每用户端口上限：5（4 TCP + 1 UDP）
- 每用户并发浏览器连接：10
- 单账号登录失败锁：5 次/分钟，锁 10 分钟
- 数据库路径：`/opt/netdebug/data/netdebug.db`

