import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import {
  base64ToBytes,
  type C2SMessage,
  type ConnInfo,
  type EndpointInfo,
  type Protocol,
  PROTOCOLS,
  type S2CMessage,
} from '@protobench/shared';
import { c2sSchema } from '@protobench/shared/schema';
import {
  CH_CONN,
  CH_EVENT,
  type ConnEnvelope,
  type EventEnvelope,
  type Workspace,
  type WorkspaceManager,
} from '@protobench/core';
import type { AppConfig } from './config.js';

/** 控制通道单连接积压上限，超过就丢帧并提示，避免拖垮进程。 */
const BACKPRESSURE_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGES_PER_SECOND = 100;

function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    if (part.slice(0, index).trim() !== name) continue;
    return decodeURIComponent(part.slice(index + 1).trim());
  }
  return null;
}

/**
 * 控制通道：浏览器的一条 WebSocket，承载端点分配、报文收发、连接管理与日志补齐。
 */
/** 一次控制通道连接解析出来的上下文。 */
export interface ResolvedConnection {
  /** 运行态工作区：单口令模式下 1 浏览器 1 个，多账号模式下 1 用户 1 个。 */
  workspace: Workspace;
  /** cookie 里的会话标识，登出时用它精确关闭该浏览器的连接。 */
  sessionId: string;
  /** 当前连接对应的调试项目 id（默认项目沿用旧工作区 id）。 */
  projectId?: string;
}

export class ControlHub {
  /** 工作区 id → 该工作区所有浏览器的连接。 */
  private readonly sockets = new Map<string, Set<WebSocket>>();
  /** 连接 → 会话标识，用于登出时只关掉当前浏览器。 */
  private readonly socketSessions = new Map<WebSocket, string>();
  private readonly graceTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly manager: WorkspaceManager,
    private readonly config: AppConfig,
    /**
     * 把 cookie 里的会话标识解析成工作区。
     * 单口令模式下直接查内存；多账号模式下先校验数据库会话，再按 userId 找到（或建出）工作区。
     */
    private readonly resolveConnection: (sessionId: string, ip: string, projectId?: string) => ResolvedConnection | null,
    /** 取该工作区生效的配额（用户级覆盖或全局默认）。 */
    private readonly limitsFor: (workspace: Workspace) => { maxPorts: number; maxSockets: number },
  ) {
    this.manager.bus.on<EventEnvelope>(CH_EVENT, ({ sessionId, event }) => {
      this.sendTo(sessionId, { t: 'event', ...event });
    });
    this.manager.bus.on<ConnEnvelope>(CH_CONN, ({ sessionId, conn }) => {
      this.sendTo(sessionId, { t: 'conn', ...conn });
    });
  }

  /** 某个工作区当前是否还有浏览器连着。 */
  hasSockets(workspaceId: string): boolean {
    const set = this.sockets.get(workspaceId);
    return set !== undefined && set.size > 0;
  }

  /** 关掉属于某个会话的所有连接（登出时用），不影响同工作区的其他浏览器。 */
  closeSessionSockets(sessionId: string): number {
    let closed = 0;
    for (const [socket, owner] of this.socketSessions) {
      if (owner !== sessionId) continue;
      try {
        socket.close(4002, '已退出登录');
      } catch {
        /* 已断开 */
      }
      this.socketSessions.delete(socket);
      closed++;
    }
    return closed;
  }

  /** 关掉某个工作区中除 keepSessionId 之外的浏览器连接（本人改密时保留当前窗口）。 */
  closeOtherSessionSockets(workspaceId: string, keepSessionId: string): number {
    const set = this.sockets.get(workspaceId);
    if (!set) return 0;
    let closed = 0;
    for (const socket of [...set]) {
      if (this.socketSessions.get(socket) === keepSessionId) continue;
      try {
        socket.close(4003, '账号状态已变更，请重新登录');
      } catch {
        /* 已断开 */
      }
      this.socketSessions.delete(socket);
      set.delete(socket);
      closed++;
    }
    return closed;
  }

  /** 关闭所有浏览器控制通道连接（进程优雅退出时用）。 */
  closeAll(code = 1001, reason = '服务正在关闭'): void {
    for (const set of this.sockets.values()) {
      for (const socket of [...set]) {
        try {
          socket.close(code, reason);
        } catch {
          /* 已断开 */
        }
      }
    }
    this.sockets.clear();
    this.socketSessions.clear();
  }

  /** 关掉某个工作区的所有浏览器连接（禁用账号、删号、改密码时用）。 */
  closeWorkspace(workspaceId: string): number {
    const set = this.sockets.get(workspaceId);
    if (!set) return 0;
    let closed = 0;
    for (const socket of [...set]) {
      try {
        socket.close(4003, '账号状态已变更，请重新登录');
      } catch {
        /* 已断开 */
      }
      this.socketSessions.delete(socket);
      closed++;
    }
    return closed;
  }

  register(app: FastifyInstance): void {
    app.get('/control', { websocket: true }, (socket, request) => {
      const sessionId = parseCookie(request.headers.cookie, 'nd_sid');
      if (!sessionId) {
        socket.close(4001, '未登录或会话已失效');
        return;
      }
      let resolved: ResolvedConnection | null = null;
      try {
        let projectId: string | undefined;
        const queryIndex = request.url.indexOf('?');
        if (queryIndex >= 0) {
          const params = new URLSearchParams(request.url.slice(queryIndex + 1));
          projectId = params.get('project') ?? undefined;
        }
        resolved = this.resolveConnection(sessionId, request.ip, projectId);
      } catch {
        resolved = null;
      }
      if (!resolved) {
        socket.close(4001, '未登录或会话已失效');
        return;
      }
      this.attach(resolved.workspace, sessionId, socket);
    });
  }

  private attach(session: Workspace, sessionId: string, socket: WebSocket): void {
    const workspaceId = session.id;

    // 浏览器连接数配额
    const limits = this.limitsFor(session);
    const current = this.sockets.get(workspaceId);
    if (current && current.size >= limits.maxSockets) {
      socket.close(4029, `同一账号最多同时 ${limits.maxSockets} 个浏览器连接`);
      return;
    }

    // 重连时取消待执行的回收定时器。
    const pending = this.graceTimers.get(workspaceId);
    if (pending) {
      clearTimeout(pending);
      this.graceTimers.delete(workspaceId);
    }

    let set = this.sockets.get(workspaceId);
    if (!set) {
      set = new Set();
      this.sockets.set(workspaceId, set);
    }
    set.add(socket);
    this.socketSessions.set(socket, sessionId);

    session.touch();

    const endpoints: Partial<Record<Protocol, EndpointInfo>> = {};
    for (const protocol of PROTOCOLS) {
      const info = session.endpoints.get(protocol);
      if (info) endpoints[protocol] = info;
    }

    this.send(socket, {
      t: 'welcome',
      sessionId,
      workspaceId,
      ...(session.userId ? { userId: session.userId } : {}),
      endpoints,
      limits: {
        ...this.manager.limits,
        maxPortsPerUser: limits.maxPorts,
        maxSocketsPerUser: limits.maxSockets,
      },
      ...(session.pathToken ? { pathToken: session.pathToken } : {}),
      projectId: workspaceId,
      serverTime: Date.now(),
    });

    // 同步已在服务端生效的规则与端点配置，刷新页面后编辑框能对上
    for (const protocol of PROTOCOLS) {
      const rules = this.manager.rules(session, protocol);
      if (rules.mode !== 'off') {
        this.send(socket, { t: 'rules', protocol, rules });
      }
      const config = this.manager.getConfig(session, protocol);
      if (config) {
        this.send(socket, { t: 'config', protocol, config });
      }
    }

    // 同步现存连接与挂起请求：否则刷新页面后，服务端还在等的请求在界面上「消失」了，
    // 只能干等到超时，也没法回写响应。
    for (const protocol of PROTOCOLS) {
      for (const conn of this.manager.conns(session, protocol)) {
        this.send(socket, {
          t: 'conn',
          protocol,
          action: 'open',
          connId: conn.connId,
          peer: conn.peer,
          ts: conn.openedAt,
          ...(conn.note ? { note: conn.note } : {}),
        });
      }
    }

    let windowStart = Date.now();
    let windowCount = 0;

    socket.on('message', (raw) => {
      const now = Date.now();
      if (now - windowStart > 1000) {
        windowStart = now;
        windowCount = 0;
      }
      if (++windowCount > MAX_MESSAGES_PER_SECOND) {
        socket.close(4008, '消息过于频繁');
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        this.send(socket, { t: 'error', code: 'BAD_JSON', message: '消息不是合法 JSON' });
        return;
      }

      const result = c2sSchema.safeParse(parsed);
      if (!result.success) {
        this.send(socket, {
          t: 'error',
          code: 'BAD_MESSAGE',
          message: result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
        });
        return;
      }
      this.dispatch(socket, workspaceId, result.data);
    });

    socket.on('close', () => {
      set!.delete(socket);
      this.socketSessions.delete(socket);
      if (set!.size === 0) {
        this.sockets.delete(workspaceId);
        this.scheduleGrace(workspaceId);
      }
    });

    socket.on('error', () => {
      // close 事件会跟着触发，这里不重复处理。
    });
  }

  /**
   * 该工作区最后一个浏览器断开后，保留端口一段时间再回收，
   * 避免刷新页面或换个标签就丢掉设备正在用的地址。
   */
  private scheduleGrace(workspaceId: string): void {
    const timer = setTimeout(() => {
      this.graceTimers.delete(workspaceId);
      if (this.sockets.has(workspaceId)) return;
      const workspace = this.manager.get(workspaceId);
      if (!workspace) return;
      void (async () => {
        for (const protocol of PROTOCOLS) {
          await this.manager.release(workspace, protocol);
        }
      })();
    }, this.config.disconnectGraceMs);
    timer.unref();
    this.graceTimers.set(workspaceId, timer);
  }

  private dispatch(socket: WebSocket, workspaceId: string, message: C2SMessage): void {
    const session = this.manager.get(workspaceId);
    if (!session) {
      socket.close(4001, '会话已失效');
      return;
    }
    session.touch();

    try {
      switch (message.t) {
        case 'alloc': {
          if (!this.manager.hasEngine(message.protocol)) {
            this.send(socket, {
              t: 'error',
              code: 'NOT_AVAILABLE',
              protocol: message.protocol,
              message: `协议 ${message.protocol} 尚未实现`,
            });
            return;
          }
          const limits = this.limitsFor(session);
          // 已经分配过的协议直接复用，不占用新配额
          if (!session.endpoints.has(message.protocol)) {
            if (session.endpoints.size >= limits.maxPorts) {
              this.send(socket, {
                t: 'error',
                code: 'QUOTA_PORTS',
                protocol: message.protocol,
                message: `每个工作区最多 ${limits.maxPorts} 个端点（当前 ${session.endpoints.size} 个），请先释放不用的协议`,
              });
              return;
            }
          }
          void this.manager
            .alloc(session, message.protocol, { maxPorts: limits.maxPorts })
            .then((info) => {
              // 先同步端点的运行配置（含 TLS 可用性 / 当前模式），再发 endpoint：
              // 这样收到 endpoint 后配置必然已经就绪，也不会在后续 config 交互中插队造成旧值覆盖。
              const config = this.manager.getConfig(session, message.protocol);
              if (config) {
                this.send(socket, { t: 'config', protocol: message.protocol, config });
              }
              this.send(socket, { t: 'endpoint', protocol: message.protocol, info });
            })
            .catch((err: Error) => {
              const exhausted = err.name === 'PortPoolExhausted';
              const quota = err.name === 'EndpointQuotaExceeded';
              this.send(socket, {
                t: 'error',
                code: exhausted ? 'POOL_EXHAUSTED' : quota ? 'QUOTA_PORTS' : 'ALLOC_FAILED',
                protocol: message.protocol,
                message: exhausted ? '端口池已满，请稍后重试或联系管理员扩容' : err.message,
              });
            });
          return;
        }
        case 'release': {
          void this.manager
            .release(session, message.protocol)
            .then(() =>
              this.send(socket, { t: 'endpoint', protocol: message.protocol, info: null }),
            )
            .catch((err: Error) => {
              this.send(socket, {
                t: 'error',
                code: 'RELEASE_FAILED',
                protocol: message.protocol,
                message: err.message,
              });
            });
          return;
        }
        case 'send': {
          // 先按 base64 长度粗判，避免超大字符串先被解码成 Buffer 再拒绝
          if (message.dataB64.length > this.maxB64Length()) {
            this.send(socket, {
              t: 'error',
              code: 'TOO_LARGE',
              protocol: message.protocol,
              message: `报文超过 ${this.config.maxMessageBytes} 字节上限`,
            });
            return;
          }
          const data = base64ToBytes(message.dataB64);
          if (data.length > this.config.maxMessageBytes) {
            this.send(socket, {
              t: 'error',
              code: 'TOO_LARGE',
              protocol: message.protocol,
              message: `报文超过 ${this.config.maxMessageBytes} 字节上限`,
            });
            return;
          }
          this.manager.send(session, message.protocol, data, {
            ...(message.connId ? { connId: message.connId } : {}),
            ...(message.broadcast ? { broadcast: message.broadcast } : {}),
            ...(message.binary !== undefined ? { binary: message.binary } : {}),
            ...(message.topic !== undefined ? { topic: message.topic } : {}),
            ...(message.qos !== undefined ? { qos: message.qos } : {}),
            ...(message.retain !== undefined ? { retain: message.retain } : {}),
          });
          return;
        }
        case 'close': {
          this.manager.closeConn(session, message.protocol, message.connId, message.mode);
          return;
        }
        case 'config': {
          // setConfig 可能是异步的（HTTP 切换 TLS 要重绑监听），
          // 必须等它完成再读状态，否则会把「目标值」当成「实际值」回给页面
          void (async () => {
            const applied = await this.manager.setConfig(session, message.protocol, message.config);
            if (!applied) {
            this.send(socket, {
              t: 'error',
              code: 'CONFIG_LOCKED',
              protocol: message.protocol,
              message:
                message.protocol === 'mqtt' && message.config.mqttVersion !== undefined
                  ? '已有客户端连接过，协议版本不可再切换；请重新分配端口'
                  : '配置未生效（服务端可能没有可用证书，或切换监听失败，请查看系统日志）',
            });
            return;
          }
            // 回传最终生效的配置，页面据此刷新（例如锁定状态）
            const current = this.manager.getConfig(session, message.protocol);
            if (current) {
              this.send(socket, { t: 'config', protocol: message.protocol, config: current });
            }
          })().catch((err: Error) => {
            this.send(socket, { t: 'error', code: 'CONFIG_FAILED', message: err.message });
          });
          return;
        }
        case 'http.respond': {
          if ((message.bodyB64 ?? '').length > this.maxB64Length()) {
            this.send(socket, {
              t: 'error',
              code: 'TOO_LARGE',
              message: `响应体超过 ${this.config.maxMessageBytes} 字节上限`,
            });
            return;
          }
          const body = base64ToBytes(message.bodyB64 ?? '');
          if (body.length > this.config.maxMessageBytes) {
            this.send(socket, {
              t: 'error',
              code: 'TOO_LARGE',
              message: `响应体超过 ${this.config.maxMessageBytes} 字节上限`,
            });
            return;
          }
          const hit = this.manager.respondHttp(session, message.reqId, {
            status: message.status,
            ...(message.headers ? { headers: message.headers } : {}),
            body,
          });
          if (!hit) {
            this.send(socket, {
              t: 'error',
              code: 'NO_PENDING',
              message: `请求 ${message.reqId} 不存在或已结束`,
            });
          }
          return;
        }
        case 'rules': {
          this.manager.setRules(session, message.protocol, message.rules);
          return;
        }
        case 'log.subscribe': {
          const protocols = message.protocol ? [message.protocol] : [...PROTOCOLS];
          for (const protocol of protocols) {
            const events = session.log(protocol).since(message.since ?? 0);
            if (events.length === 0) continue;
            this.send(socket, { t: 'log.batch', protocol, events });
          }
          return;
        }
        case 'ping': {
          this.send(socket, { t: 'pong', ts: Date.now() });
          return;
        }
      }
    } catch (err) {
      this.send(socket, {
        t: 'error',
        code: 'DISPATCH_FAILED',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  conns(sessionId: string, protocol: Protocol): ConnInfo[] {
    const session = this.manager.get(sessionId);
    if (!session) return [];
    return this.manager.conns(session, protocol);
  }

  /** 允许的 base64 字符串长度上限（按 4/3 膨胀估算，留一点余量）。 */
  private maxB64Length(): number {
    return Math.ceil((this.config.maxMessageBytes * 4) / 3) + 8;
  }

  /** 向某个工作区（项目）的所有浏览器连接广播一条服务端消息（REST/MCP 修改端点、配置时用）。 */
  notifyWorkspace(workspaceId: string, message: S2CMessage): void {
    this.sendTo(workspaceId, message);
  }

  private sendTo(sessionId: string, message: S2CMessage): void {
    const set = this.sockets.get(sessionId);
    if (!set) return;
    for (const socket of set) this.send(socket, message);
  }

  private send(socket: WebSocket, message: S2CMessage): void {
    if (socket.readyState !== 1) return;
    if (socket.bufferedAmount > BACKPRESSURE_BYTES) {
      // 前端消费不过来，丢弃这一帧。日志仍保留在服务端环形缓冲里，重连可补齐。
      return;
    }
    try {
      socket.send(JSON.stringify(message));
    } catch {
      /* 连接已断，忽略 */
    }
  }
}
