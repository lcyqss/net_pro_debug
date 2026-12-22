import { randomBytes } from 'node:crypto';
import type { WebSocket } from 'ws';
import type {
  ConnEvent,
  ConnInfo,
  EndpointConfig,
  EndpointInfo,
  Limits,
  Protocol,
  RuleEntry,
  RuleSet,
  WireEvent,
} from '@protobench/shared';
import { PROTOCOLS } from '@protobench/shared';
import { Bus, CH_CONN, CH_EVENT } from './bus.js';
import {
  HttpEngine,
  type ExternalHttpRequest,
  type ExternalHttpResult,
} from './engines/http.js';
import { MqttEngine } from './engines/mqtt.js';
import { TcpEngine } from './engines/tcp.js';
import { UdpEngine } from './engines/udp.js';
import { WsEngine } from './engines/ws.js';
import type {
  CloseMode,
  Engine,
  EngineConfig,
  EngineContext,
  EngineTls,
  HttpResponsePayload,
  SendTarget,
} from './engines/types.js';
import { PortPool } from './portPool.js';
import { Workspace } from './workspace.js';

/** 规则的持久化接口：由服务端基于 SQLite 实现，core 不直接依赖存储。 */
export interface RulesPersistence {
  load(workspaceId: string): Array<{ protocol: Protocol; rules: RuleSet }>;
  save(workspaceId: string, protocol: Protocol, rules: RuleSet): void;
}

/** 路径 Token 持久化接口：账号模式下跨重启保持同一入口地址。 */
export interface PathTokenStore {
  getOrCreate(workspaceId: string): string;
}

export interface WorkspaceManagerOptions {
  /** 展示给用户的主机名/IP。 */
  publicHost: string;
  /** 协议端点监听地址（默认 `::`，IPv4/IPv6 双栈；`0.0.0.0` 仅 IPv4）。 */
  bindHost?: string;
  maxSessions: number;
  /** 单个 IP 最多同时持有的会话数。 */
  maxSessionsPerIp: number;
  maxMessageBytes: number;
  /** 每个来源每秒允许的报文数。 */
  maxMessagesPerSecond: number;
  /** 每个工作区最多同时分配的端点数。 */
  maxPortsPerUser: number;
  /** 每个用户最多同时维持的浏览器连接数。 */
  maxSocketsPerUser: number;
  logCapacity: number;
  /** 单个协议日志缓冲的字节上限。 */
  logByteBudget?: number;
  /** HTTP 挂起请求的超时时间（毫秒）。 */
  httpTimeoutMs?: number;
  /** HTTPS / WSS / MQTTS 调试端点用的证书；不提供则只能跑明文。 */
  tls?: EngineTls | null;
  /** 规则持久化（可选）：提供后工作区重建时会恢复已保存的规则。 */
  rulesPersistence?: RulesPersistence;
  /** 路径 Token 持久化（可选）：提供后账号模式工作区重启保留相同 Token。 */
  pathTokenStore?: PathTokenStore;
  udpPoolBase: number;
  udpPoolSize: number;
  tcpPoolBase: number;
  tcpPoolSize: number;
}

export class TooManyWorkspaces extends Error {
  constructor(limit: number, scope: 'global' | 'ip') {
    super(scope === 'ip' ? `同一 IP 的会话数已达上限 ${limit}` : `会话数已达上限 ${limit}`);
    this.name = 'TooManyWorkspaces';
  }
}

/** 工作区端点数量超过配额。 */
export class EndpointQuotaExceeded extends Error {
  constructor(
    readonly limit: number,
    readonly current: number,
  ) {
    super(`每个工作区最多 ${limit} 个端点（当前 ${current} 个），请先释放不用的协议`);
    this.name = 'EndpointQuotaExceeded';
  }
}

/** 工作区已销毁（登出/回收）时仍尝试分配端点。 */
export class WorkspaceClosedError extends Error {
  constructor() {
    super('工作区已失效');
    this.name = 'WorkspaceClosedError';
  }
}

export interface WorkspaceStats {
  /** 各协议当前已分配的端点总数。 */
  endpoints: Record<Protocol, number>;
  /** 各协议当前活跃连接（TCP/WS/MQTT 连接、UDP 来源、HTTP 挂起请求）总数。 */
  connections: Record<Protocol, number>;
}

function emptyProtocolCounts(): Record<Protocol, number> {
  const out = {} as Record<Protocol, number>;
  for (const protocol of PROTOCOLS) out[protocol] = 0;
  return out;
}

/**
 * 会话与端点的总调度。
 *
 * 对外只暴露「这个会话要一个某协议的端口 / 发一条报文 / 断开连接」，
 * 内部分发到具体引擎，并把引擎产出的事件写进环形日志、抛到总线上。
 */
export class WorkspaceManager {
  readonly bus = new Bus();
  readonly udpPool: PortPool;
  /** TCP 系协议（tcp / http / ws / mqtt）共用的端口池。 */
  readonly tcpPool: PortPool;

  private readonly engines = new Map<Protocol, Engine>();
  private readonly sessions = new Map<string, Workspace>();
  /** 循环响应的游标，key = `${sessionId}:${protocol}`。 */
  private readonly cycleIndex = new Map<string, number>();
  /** 进程启动以来各协议记录的事件总数（含 recordExternal），用于监控指标。 */
  private readonly eventTotals = new Map<Protocol, number>();
  /** 进行中的分配，key = `${sessionId}:${protocol}`，防止并发重复绑定。 */
  private readonly allocInflight = new Map<string, Promise<EndpointInfo>>();
  /** 正在进行中的新端点分配（尚未写入 endpoints），用于把配额检查算上在途请求。 */
  private readonly pendingAllocs = new Map<string, Set<Protocol>>();
  /**
   * 同一「工作区 + 协议」的分配/释放操作串行执行。
   * 没有它的话，alloc 还没完成就 release 会看不到端点而直接返回，
   * 随后 alloc 完成把监听器和端口注册上去，造成永久泄漏。
   */
  private readonly opChains = new Map<string, Promise<void>>();
  /** 已开始销毁的工作区对象（按对象身份区分，避免与重建的新工作区混淆）。 */
  private readonly closedSessions = new WeakSet<Workspace>();
  private readonly ctx: EngineContext;

  constructor(private readonly opts: WorkspaceManagerOptions) {
    this.udpPool = new PortPool(opts.udpPoolBase, opts.udpPoolSize);
    // TCP / HTTP / WebSocket / MQTT 共用同一个 TCP 端口池，池内去重保证不冲突
    this.tcpPool = new PortPool(opts.tcpPoolBase, opts.tcpPoolSize);

    this.ctx = {
      publicHost: opts.publicHost,
      bindHost: opts.bindHost ?? '::',
      maxMessageBytes: opts.maxMessageBytes,
      maxMessagesPerSecond: opts.maxMessagesPerSecond,
      httpTimeoutMs: opts.httpTimeoutMs ?? 30_000,
      tls: opts.tls ?? null,
      emit: (sessionId, event) => this.publish(sessionId, event),
      emitConn: (sessionId, conn) => {
        const session = this.sessions.get(sessionId);
        if (!session) return;
        const full: ConnEvent = { ...conn, ts: Date.now() };
        this.bus.emit(CH_CONN, { sessionId, conn: full });
      },
    };

    this.engines.set('udp', new UdpEngine(this.ctx, this.udpPool));
    this.engines.set('tcp', new TcpEngine(this.ctx, this.tcpPool));
    this.engines.set('ws', new WsEngine(this.ctx, this.tcpPool));
    this.engines.set('http', new HttpEngine(this.ctx, this.tcpPool));
    this.engines.set('mqtt', new MqttEngine(this.ctx, this.tcpPool));
  }

  /**
   * 热更新调试端点 TLS 证书：更新上下文并让已分配的 HTTPS / WSS / MQTTS 监听器
   * 调用 setSecureContext，新握手立即使用新证书，已有连接不中断。
   */
  updateTls(material: EngineTls | null): void {
    this.ctx.tls = material;
    for (const engine of this.engines.values()) engine.updateTls?.(material);
  }

  /** 调试端点累计的 TLS 握手失败次数（健康检查用）。 */
  get tlsHandshakeErrors(): number {
    let total = 0;
    for (const engine of this.engines.values()) {
      total += (engine as { tlsErrorCount?: number }).tlsErrorCount ?? 0;
    }
    return total;
  }

  /** 所有工作区日志缓冲的总占用，健康检查用。 */
  logUsage(): { events: number; bytes: number } {
    let events = 0;
    let bytes = 0;
    for (const session of this.sessions.values()) {
      const usage = session.logUsage();
      events += usage.events;
      bytes += usage.bytes;
    }
    return { events, bytes };
  }

  /** 各协议累计记录事件数（进程启动以来），监控指标用。 */
  eventsTotal(): Record<Protocol, number> {
    const out = emptyProtocolCounts();
    for (const protocol of PROTOCOLS) out[protocol] = this.eventTotals.get(protocol) ?? 0;
    return out;
  }

  private countEvent(protocol: Protocol): void {
    this.eventTotals.set(protocol, (this.eventTotals.get(protocol) ?? 0) + 1);
  }

  /** 端点与活跃连接统计，健康检查用。 */
  stats(): WorkspaceStats {
    const endpoints = emptyProtocolCounts();
    const connections = emptyProtocolCounts();
    for (const session of this.sessions.values()) {
      for (const protocol of PROTOCOLS) {
        if (session.endpoints.has(protocol)) endpoints[protocol]++;
        connections[protocol] += this.engines.get(protocol)?.conns(session.id).length ?? 0;
      }
    }
    return { endpoints, connections };
  }

  get limits(): Limits {
    return {
      maxSessions: this.opts.maxSessions,
      maxSessionsPerIp: this.opts.maxSessionsPerIp,
      poolSize: this.opts.udpPoolSize,
      maxMessageBytes: this.opts.maxMessageBytes,
      maxPendingHttp: 20,
      httpTimeoutMs: this.opts.httpTimeoutMs ?? 30_000,
      maxPortsPerUser: this.opts.maxPortsPerUser,
      maxSocketsPerUser: this.opts.maxSocketsPerUser,
    };
  }

  get tcpPoolSize(): number {
    return this.opts.tcpPoolSize;
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  /** 单个 IP 当前持有的会话数。 */
  countByIp(ip: string): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.ip === ip) count++;
    }
    return count;
  }

  create(ip = 'unknown', userId: string | null = null, rulesKey: string | null = null): Workspace {
    if (this.sessions.size >= this.opts.maxSessions) {
      throw new TooManyWorkspaces(this.opts.maxSessions, 'global');
    }
    if (this.countByIp(ip) >= this.opts.maxSessionsPerIp) {
      throw new TooManyWorkspaces(this.opts.maxSessionsPerIp, 'ip');
    }
    return this.insert(randomBytes(20).toString('hex'), ip, userId, rulesKey);
  }

  /**
   * 按指定 id 取会话，不存在则创建。
   *
   * 多账号模式下 cookie 里存的是数据库会话 id，进程重启后内存态没了，
   * 这里按需重建（端口会重新分配，登录态由数据库保证）。
   */
  ensureWorkspace(id: string, ip: string, userId: string | null = null): Workspace {
    const existing = this.sessions.get(id);
    if (existing) {
      existing.touch();
      return existing;
    }
    if (this.sessions.size >= this.opts.maxSessions) {
      throw new TooManyWorkspaces(this.opts.maxSessions, 'global');
    }
    return this.insert(id, ip, userId);
  }

  private insert(
    id: string,
    ip: string,
    userId: string | null,
    rulesKey: string | null = null,
  ): Workspace {
    const session = new Workspace(
      id,
      ip,
      userId,
      this.opts.logCapacity,
      this.opts.logByteBudget ?? 16 * 1024 * 1024,
      rulesKey,
    );
    // 账号模式按 userId 恢复规则；单口令模式按浏览器偏好 cookie 派生的 rulesKey 恢复
    if (this.opts.rulesPersistence) {
      try {
        for (const { protocol, rules } of this.opts.rulesPersistence.load(rulesKey ?? id)) {
          if (this.engines.has(protocol)) session.setRules(protocol, rules);
        }
      } catch {
        // 持久化数据损坏不应该阻止工作区建立
      }
    }
    session.pathToken =
      this.opts.pathTokenStore?.getOrCreate(id) ?? randomBytes(18).toString('base64url');
    this.sessions.set(id, session);
    return session;
  }

  /** 按路径 Token 查找当前活跃工作区（443 统一入口网关使用）。 */
  findByToken(token: string): Workspace | undefined {
    if (!token) return undefined;
    for (const session of this.sessions.values()) {
      if (session.pathToken === token) return session;
    }
    return undefined;
  }

  private key(sessionId: string, protocol: Protocol): string {
    return `${sessionId}:${protocol}`;
  }

  private isClosed(session: Workspace): boolean {
    return this.closedSessions.has(session) || this.sessions.get(session.id) !== session;
  }

  /** 把同一「工作区 + 协议」上的操作排成队列。 */
  private enqueue<T>(sessionId: string, protocol: Protocol, task: () => Promise<T>): Promise<T> {
    const key = this.key(sessionId, protocol);
    const previous = this.opChains.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.opChains.set(key, tail);
    void tail.then(() => {
      if (this.opChains.get(key) === tail) this.opChains.delete(key);
    });
    return result;
  }

  /** 彻底销毁会话（登出时调用），释放端口与配额。 */
  async destroy(session: Workspace): Promise<void> {
    this.closedSessions.add(session);

    // 等这一轮在途分配结束：它们在收尾时发现工作区已关闭会自行释放端点
    const inflight: Array<Promise<unknown>> = [];
    const prefix = `${session.id}:`;
    for (const [key, task] of this.allocInflight) {
      if (key.startsWith(prefix)) inflight.push(task.catch(() => undefined));
    }
    await Promise.allSettled(inflight);

    for (const engine of this.engines.values()) {
      await engine.release(session.id);
    }
    session.endpoints.clear();
    for (const key of this.cycleIndex.keys()) {
      if (key.startsWith(prefix)) this.cycleIndex.delete(key);
    }
    this.pendingAllocs.delete(session.id);
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
  }

  /** 关闭进程前释放所有工作区（优雅退出用）。 */
  async destroyAll(): Promise<void> {
    for (const session of [...this.sessions.values()]) {
      await this.destroy(session);
    }
  }

  get(id: string): Workspace | undefined {
    return this.sessions.get(id);
  }

  touch(id: string): void {
    this.sessions.get(id)?.touch();
  }

  hasEngine(protocol: Protocol): boolean {
    return this.engines.has(protocol);
  }

  /**
   * 分配端点。
   *
   * - 同一「工作区 + 协议」的并发调用复用同一个 Promise；
   * - 与释放/销毁按工作区 + 协议串行化，避免在途分配结束后把已释放的端点又注册回来；
   * - 配额检查把「正在分配中」的其它协议也算进去。
   */
  alloc(
    session: Workspace,
    protocol: Protocol,
    options?: { maxPorts?: number },
  ): Promise<EndpointInfo> {
    if (this.isClosed(session)) return Promise.reject(new WorkspaceClosedError());
    const engine = this.engine(protocol);
    const key = this.key(session.id, protocol);
    const inflight = this.allocInflight.get(key);
    if (inflight) return inflight;

    const maxPorts = options?.maxPorts ?? this.opts.maxPortsPerUser;
    const needsNew = !session.endpoints.has(protocol);
    let pending: Set<Protocol> | undefined;
    if (needsNew) {
      pending = this.pendingAllocs.get(session.id);
      if (!pending) {
        pending = new Set<Protocol>();
        this.pendingAllocs.set(session.id, pending);
      }
      if (session.endpoints.size + pending.size >= maxPorts) {
        return Promise.reject(new EndpointQuotaExceeded(maxPorts, session.endpoints.size + pending.size));
      }
      pending.add(protocol);
    }

    const task = this.enqueue(session.id, protocol, async () => {
      if (this.isClosed(session)) throw new WorkspaceClosedError();

      const existing = session.endpoints.get(protocol);
      if (existing) {
        session.touch();
        return existing;
      }

      // 排队期间状态可能变化（例如先排了一个 release）：再查一次配额
      const others = this.pendingAllocs.get(session.id)?.size ?? 0;
      const selfPending = pending?.has(protocol) ? 1 : 0;
      if (session.endpoints.size + others - selfPending >= maxPorts) {
        throw new EndpointQuotaExceeded(maxPorts, session.endpoints.size + others - selfPending);
      }

      const info = await engine.alloc(session.id);
      if (this.isClosed(session)) {
        // 分配途中工作区被销毁：把刚建好的监听器收回，不能让它泄漏
        await engine.release(session.id).catch(() => undefined);
        throw new WorkspaceClosedError();
      }
      session.endpoints.set(protocol, info);
      session.touch();
      return info;
    });

    this.allocInflight.set(key, task);
    void task
      .finally(() => {
        if (this.allocInflight.get(key) === task) this.allocInflight.delete(key);
        if (pending) {
          pending.delete(protocol);
          if (pending.size === 0 && this.pendingAllocs.get(session.id) === pending) {
            this.pendingAllocs.delete(session.id);
          }
        }
      })
      .catch(() => undefined);
    return task;
  }

  async release(session: Workspace, protocol: Protocol): Promise<void> {
    const engine = this.engines.get(protocol);
    if (!engine) return;
    await this.enqueue(session.id, protocol, async () => {
      await engine.release(session.id);
      session.endpoints.delete(protocol);
    });
  }

  /** 443 路径入口转发进来的 HTTP 请求，交给该工作区的 HTTP 引擎挂起。 */
  handleExternalHttp(
    session: Workspace,
    request: ExternalHttpRequest,
    responder: (payload: HttpResponsePayload) => void,
  ): ExternalHttpResult {
    if (this.isClosed(session)) {
      return { accepted: false, status: 503, message: '工作区已失效' };
    }
    const engine = this.engines.get('http');
    if (!engine) return { accepted: false, status: 503, message: 'HTTP 引擎不可用' };
    return (engine as HttpEngine).handleExternalRequest(session.id, request, responder);
  }

  cancelExternalHttp(session: Workspace, reqId: string): void {
    (this.engines.get('http') as HttpEngine | undefined)?.cancelExternalRequest(session.id, reqId);
  }

  /** 443 路径入口升级上来的 WebSocket 连接，挂到该工作区的 WS 引擎。 */
  attachExternalWs(
    session: Workspace,
    ws: WebSocket,
    peer: string,
  ): { accepted: boolean; status?: number; message?: string } {
    if (this.isClosed(session)) {
      return { accepted: false, status: 503, message: '工作区已失效' };
    }
    if (!session.endpoints.has('ws')) {
      return {
        accepted: false,
        status: 503,
        message: 'WebSocket 端点尚未分配，请先在控制台打开 WebSocket 标签并等待分配完成',
      };
    }
    const engine = this.engines.get('ws');
    if (!engine || !(engine as WsEngine).attachExternal(session.id, ws, peer)) {
      return { accepted: false, status: 503, message: 'WebSocket 端点不可用' };
    }
    return { accepted: true };
  }

  /** 443 路径入口升级上来的 MQTT over WebSocket 连接，桥接到该工作区的 MQTT broker。 */
  attachExternalMqtt(
    session: Workspace,
    ws: WebSocket,
    peer: string,
  ): { accepted: boolean; status?: number; message?: string } {
    if (this.isClosed(session)) {
      return { accepted: false, status: 503, message: '工作区已失效' };
    }
    if (!session.endpoints.has('mqtt')) {
      return {
        accepted: false,
        status: 503,
        message: 'MQTT 端点尚未分配，请先在控制台打开 MQTT 标签并等待分配完成',
      };
    }
    const engine = this.engines.get('mqtt');
    if (!engine || !(engine as MqttEngine).attachExternalWebSocket(session.id, ws, peer)) {
      return { accepted: false, status: 503, message: 'MQTT 端点不可用' };
    }
    return { accepted: true };
  }

  /**
   * 记录外部工具（如客户端模式主动外连）产生的报文事件。
   * 写入工作区环形日志并广播到页面，不触发自动响应规则。
   */
  recordExternal(session: Workspace, partial: Omit<WireEvent, 'seq'>): void {
    if (this.sessions.get(session.id) !== session) return;
    const event = session.log(partial.protocol).append(partial);
    this.countEvent(partial.protocol);
    session.touch();
    this.bus.emit(CH_EVENT, { sessionId: session.id, event });
  }

  send(session: Workspace, protocol: Protocol, data: Uint8Array, target?: SendTarget): void {
    this.engine(protocol).send(session.id, data, target);
    session.touch();
  }

  closeConn(session: Workspace, protocol: Protocol, connId?: string, mode?: CloseMode): void {
    this.engines.get(protocol)?.closeConn(session.id, connId, mode);
  }

  /** 下发协议相关的运行配置，返回 false 表示服务端拒绝修改。 */
  async setConfig(
    session: Workspace,
    protocol: Protocol,
    config: EngineConfig,
  ): Promise<boolean> {
    const applied = await (this.engines.get(protocol)?.configure?.(session.id, config) ?? false);
    session.touch();
    return applied;
  }

  /** 读取端点当前配置，用于重连后同步到页面。 */
  getConfig(session: Workspace, protocol: Protocol): EndpointConfig | undefined {
    return this.engines.get(protocol)?.config?.(session.id);
  }

  /** 回写某个挂起 HTTP 请求的响应，返回是否命中。 */
  respondHttp(session: Workspace, reqId: string, payload: HttpResponsePayload): boolean {
    const engine = this.engines.get('http');
    if (!engine?.respond) return false;
    const hit = engine.respond(session.id, reqId, payload);
    session.touch();
    return hit;
  }

  conns(session: Workspace, protocol: Protocol): ConnInfo[] {
    return this.engines.get(protocol)?.conns(session.id) ?? [];
  }

  rules(session: Workspace, protocol: Protocol): RuleSet {
    return session.rules(protocol);
  }

  setRules(session: Workspace, protocol: Protocol, rules: RuleSet): void {
    session.setRules(protocol, rules);
    // 规则变更后循环响应的游标归零
    this.cycleIndex.delete(`${session.id}:${protocol}`);
    session.touch();
    try {
      this.opts.rulesPersistence?.save(session.rulesKey ?? session.id, protocol, rules);
    } catch {
      // 持久化失败不影响当前规则在服务端生效
    }
  }

  /**
   * 回收长时间无活动的工作区（调用方定期驱动）。
   *
   * `isBusy` 由控制层提供：还挂着浏览器的工作区不算空闲，
   * 否则一个开着的标签页会因为「没有报文」被误回收。
   */
  async sweep(
    idleTtlMs: number,
    hardTtlMs: number,
    isBusy?: (id: string) => boolean,
  ): Promise<string[]> {
    const now = Date.now();
    const removed: string[] = [];
    for (const [id, session] of [...this.sessions]) {
      if (isBusy?.(id)) continue;
      const idle = now - session.lastSeen > idleTtlMs;
      const tooOld = now - session.createdAt > hardTtlMs;
      if (!idle && !tooOld) continue;
      await this.destroy(session);
      removed.push(id);
    }
    return removed;
  }

  private publish(sessionId: string, partial: Omit<WireEvent, 'seq'>): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const event = session.log(partial.protocol).append(partial);
    this.countEvent(partial.protocol);
    session.touch();
    this.bus.emit(CH_EVENT, { sessionId, event });
    this.scheduleRules(session, event);
  }

  /**
   * 规则引擎：收到报文后按配置自动回复。
   *
   * 放在服务端而不是前端，是为了让「自动响应」在关掉浏览器后依然生效。
   * 用 setImmediate 延后一拍，避免在引擎的事件回调里立刻重入引擎
   * （HTTP 的挂起请求也是在这之后才登记完成的）。
   */
  private scheduleRules(session: Workspace, event: WireEvent): void {
    if (event.dir !== 'in') return;
    if (session.rules(event.protocol).mode === 'off') return;
    setImmediate(() => {
      try {
        this.applyRules(session, event);
      } catch {
        // 规则失败不应该影响正常的收发
      }
    });
  }

  private applyRules(session: Workspace, event: WireEvent): void {
    if (this.sessions.get(session.id) !== session) return;

    const rules = session.rules(event.protocol);
    if (rules.mode === 'off') return;

    const key = `${session.id}:${event.protocol}`;
    let entry: RuleEntry | undefined;
    let dataB64: string;

    if (rules.mode === 'echo') {
      dataB64 = event.dataB64;
    } else if (rules.mode === 'auto') {
      if (!rules.auto) return;
      entry = rules.auto;
      dataB64 = entry.dataB64;
    } else {
      const list = rules.cycle ?? [];
      if (list.length === 0) return;
      const index = (this.cycleIndex.get(key) ?? 0) % list.length;
      entry = list[index]!;
      this.cycleIndex.set(key, (index + 1) % list.length);
      dataB64 = entry.dataB64;
    }

    const body = Buffer.from(dataB64, 'base64');
    if (body.length > this.opts.maxMessageBytes) return;

    const label = rules.mode === 'echo' ? '回声' : rules.mode === 'auto' ? '自动响应' : '循环响应';

    if (event.protocol === 'http') {
      const reqId = event.http?.reqId;
      if (!reqId) return;
      this.respondHttp(session, reqId, {
        status: entry?.status ?? 200,
        headers: { 'Content-Type': entry?.contentType ?? 'text/plain; charset=utf-8' },
        body,
      });
      return;
    }

    const target: SendTarget & { note?: string } = {
      ...(event.connId ? { connId: event.connId } : {}),
      ...(event.protocol === 'mqtt'
        ? { topic: entry?.topic ?? event.topic ?? '', qos: 1 }
        : {}),
      note: label,
    };
    this.send(session, event.protocol, body, target);
  }

  private engine(protocol: Protocol): Engine {
    const engine = this.engines.get(protocol);
    if (!engine) throw new Error(`协议 ${protocol} 尚未实现`);
    return engine;
  }
}
