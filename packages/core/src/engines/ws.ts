import http from 'node:http';
import https from 'node:https';
import { type RawData, WebSocket, WebSocketServer } from 'ws';
import {
  bytesToBase64,
  type ConnInfo,
  type EndpointConfig,
  type EndpointInfo,
  type Protocol,
} from '@protobench/shared';
import { PortPool } from '../portPool.js';
import { FloodGuard } from '../rateLimit.js';
import type {
  CloseMode,
  Engine,
  EngineConfig,
  EngineContext,
  EngineTls,
  SendTarget,
} from './types.js';
import { applyTlsUpdate } from './tls.js';

const MAX_CONNS = 50;

interface WsConn {
  id: string;
  ws: WebSocket;
  peer: string;
  openedAt: number;
  lastSeen: number;
  rxBytes: number;
  txBytes: number;
}

interface WsEndpoint {
  port: number;
  server: http.Server;
  wss: WebSocketServer;
  conns: Map<string, WsConn>;
  counter: number;
  /** 客户端消息是否自动转发给同端点的其他客户端（默认开启）。 */
  autoBroadcast: boolean;
  /** 当前监听的是不是 WSS（TLS）。 */
  secure: boolean;
  guard: FloodGuard;
}

function formatPeer(address: string | undefined, port: number | undefined): string {
  if (!address) return 'unknown';
  return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
}

/**
 * WebSocket 引擎。
 *
 * - 同一端口承载多个客户端；
 * - 服务端发送默认广播给全部客户端，也可定向；
 * - 客户端发来的消息默认转发给其他客户端（可在页面关闭）；
 * - 文本帧与二进制帧区分记录，发送时按用户选择的格式决定帧类型；
 * - 支持 ws 与 wss（TLS），可在端口不变的前提下原地切换。
 */
export class WsEngine implements Engine {
  readonly protocol: Protocol = 'ws';
  private readonly endpoints = new Map<string, WsEndpoint>();
  /** 用户选的 TLS 模式，端点还没分配时先记着。 */
  private readonly tlsDesired = new Map<string, boolean>();
  private readonly rebindChain = new Map<string, Promise<boolean>>();
  private handshakeErrors = 0;

  constructor(
    private readonly ctx: EngineContext,
    private readonly pool: PortPool,
  ) {}

  has(sessionId: string): boolean {
    return this.endpoints.has(sessionId);
  }

  get tlsErrorCount(): number {
    return this.handshakeErrors;
  }

  get tlsAvailable(): boolean {
    return Boolean(this.ctx.tls?.key && this.ctx.tls.cert);
  }

  /** 热更新现有 WSS 端点的证书上下文。 */
  updateTls(material: EngineTls | null): void {
    applyTlsUpdate(this.endpoints.values(), material);
  }

  private createServer(sessionId: string, secure: boolean): http.Server {
    const handler: http.RequestListener = (_req, res) => {
      res.writeHead(426, {
        'Content-Type': 'text/plain; charset=utf-8',
        Upgrade: 'websocket',
      });
      res.end('本端口只接受 WebSocket 连接。\n');
    };
    if (!secure) return http.createServer(handler);

    const material = this.ctx.tls!;
    const server = https.createServer(
      {
        key: material.key,
        cert: material.cert,
        ...(material.ca ? { ca: material.ca } : {}),
        ...(material.requireClientCert ? { requestCert: true, rejectUnauthorized: true } : {}),
      },
      handler,
    );
    server.on('tlsClientError', (err: Error, socket) => {
      this.handshakeErrors++;
      this.ctx.emit(sessionId, {
        protocol: 'ws',
        ts: Date.now(),
        dir: 'sys',
        peer: formatPeer(socket.remoteAddress ?? undefined, socket.remotePort ?? undefined),
        dataB64: '',
        bytes: 0,
        note: `WSS 握手失败：${err.message}（设备可能发的是明文 ws，或未信任该证书）`,
      });
    });
    return server;
  }

  private attachErrorHandler(sessionId: string, server: http.Server): void {
    server.on('error', (err) => {
      this.ctx.emit(sessionId, {
        protocol: 'ws',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `WebSocket 监听错误：${err.message}`,
      });
    });
  }

  private listen(server: http.Server, port: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        try {
          server.close();
        } catch {
          /* 已关闭 */
        }
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, this.ctx.bindHost);
    });
  }

  private async listenWithRetry(server: http.Server, port: number): Promise<void> {
    try {
      await this.listen(server, port);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await this.listen(server, port);
    }
  }

  private acceptConnection(
    sessionId: string,
    endpoint: WsEndpoint,
    ws: WebSocket,
    peer: string,
  ): void {
    const guard = endpoint.guard;
    if (endpoint.conns.size >= MAX_CONNS) {
      ws.close(1013, '连接数已达上限');
      return;
    }

    const ts = Date.now();
    const conn: WsConn = {
      id: `w${++endpoint.counter}`,
      ws,
      peer,
      openedAt: ts,
      lastSeen: ts,
      rxBytes: 0,
      txBytes: 0,
    };
    endpoint.conns.set(conn.id, conn);

    this.ctx.emitConn(sessionId, {
      protocol: 'ws',
      action: 'open',
      connId: conn.id,
      peer: conn.peer,
    });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!guard.allow(conn.id)) return;
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);

      const at = Date.now();
      conn.lastSeen = at;
      conn.rxBytes += buf.length;

      this.ctx.emit(sessionId, {
        protocol: 'ws',
        ts: at,
        dir: 'in',
        peer: conn.peer,
        connId: conn.id,
        dataB64: bytesToBase64(buf),
        bytes: buf.length,
        note: isBinary ? '二进制帧' : '文本帧',
      });

      if (!endpoint.autoBroadcast) return;
      for (const other of endpoint.conns.values()) {
        if (other.id === conn.id) continue;
        if (other.ws.readyState !== WebSocket.OPEN) continue;
        other.ws.send(buf, { binary: isBinary }, () => {
          /* 广播失败不影响其他客户端 */
        });
      }
    });

    ws.on('close', () => {
      endpoint.conns.delete(conn.id);
      guard.forget(conn.id);
      this.ctx.emitConn(sessionId, {
        protocol: 'ws',
        action: 'close',
        connId: conn.id,
        peer: conn.peer,
      });
    });

    ws.on('error', () => {
      /* close 事件会跟着触发 */
    });
  }

  /** 接受路径 Token 入口（443 网关）升级上来的 WebSocket 连接。 */
  attachExternal(sessionId: string, ws: WebSocket, peer: string): boolean {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return false;
    this.acceptConnection(sessionId, endpoint, ws, peer);
    return true;
  }

  private setupWss(sessionId: string, endpoint: WsEndpoint, wss: WebSocketServer): void {
    wss.on('connection', (ws, req) => {
      this.acceptConnection(
        sessionId,
        endpoint,
        ws,
        formatPeer(req.socket.remoteAddress, req.socket.remotePort),
      );
    });
  }

  private closeServer(server: http.Server, timeoutMs = 1000): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          server.closeAllConnections?.();
        } catch {
          /* 已关闭 */
        }
        finish();
      }, timeoutMs);
      timer.unref();
      try {
        server.close(() => finish());
      } catch {
        finish();
      }
    });
  }

  private closeWss(wss: WebSocketServer, timeoutMs = 1000): Promise<void> {
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref();
      try {
        for (const client of wss.clients) client.terminate();
        wss.close(() => finish());
      } catch {
        finish();
      }
    });
  }

  async alloc(sessionId: string): Promise<EndpointInfo> {
    const existing = this.endpoints.get(sessionId);
    if (existing) return this.describe(existing.port, existing.secure);

    const secure = this.tlsDesired.get(sessionId) ?? false;
    const guard = new FloodGuard(this.ctx.maxMessagesPerSecond, (key, total) => {
      const conn = this.endpoints.get(sessionId)?.conns.get(key);
      this.ctx.emit(sessionId, {
        protocol: 'ws',
        ts: Date.now(),
        dir: 'sys',
        peer: conn?.peer ?? key,
        connId: key,
        dataB64: '',
        bytes: 0,
        note: `已丢弃 ${total} 条报文（超过 ${this.ctx.maxMessagesPerSecond} 条/秒）`,
      });
    });
    const endpoint: WsEndpoint = {
      port: 0,
      server: null as unknown as http.Server,
      wss: null as unknown as WebSocketServer,
      conns: new Map(),
      counter: 0,
      autoBroadcast: true,
      secure,
      guard,
    };

    let created: http.Server | null = null;
    const port = await this.pool.acquire(async (candidate) => {
      const server = this.createServer(sessionId, secure);
      await this.listen(server, candidate);
      created = server;
    });

    const server = created!;
    const wss = new WebSocketServer({ server, maxPayload: this.ctx.maxMessageBytes });
    endpoint.port = port;
    endpoint.server = server;
    endpoint.wss = wss;
    this.attachErrorHandler(sessionId, server);
    this.setupWss(sessionId, endpoint, wss);
    this.endpoints.set(sessionId, endpoint);

    return this.describe(port, secure);
  }

  /**
   * 原地切换 WS / WSS：端口不变，停止旧监听并按新协议重新监听。
   * 已建立的连接继续由旧监听对象提供服务，不会被强行断开。
   */
  private async rebind(sessionId: string, endpoint: WsEndpoint, secure: boolean): Promise<boolean> {
    const previousServer = endpoint.server;
    const previousWss = endpoint.wss;
    try {
      previousServer.close();
    } catch {
      /* 已经关了 */
    }
    previousServer.closeIdleConnections?.();
    try {
      previousWss.close(() => undefined);
    } catch {
      /* 已经关了 */
    }

    let nextServer: http.Server | null = null;
    let nextWss: WebSocketServer | null = null;
    try {
      nextServer = this.createServer(sessionId, secure);
      await this.listenWithRetry(nextServer, endpoint.port);
      nextWss = new WebSocketServer({ server: nextServer, maxPayload: this.ctx.maxMessageBytes });
    } catch (err) {
      if (nextServer) {
        try {
          nextServer.close();
        } catch {
          /* 已关闭 */
        }
      }
      this.tlsDesired.set(sessionId, !secure);
      const rollbackServer = this.createServer(sessionId, !secure);
      try {
        await this.listenWithRetry(rollbackServer, endpoint.port);
        const rollbackWss = new WebSocketServer({
          server: rollbackServer,
          maxPayload: this.ctx.maxMessageBytes,
        });
        this.attachErrorHandler(sessionId, rollbackServer);
        this.setupWss(sessionId, endpoint, rollbackWss);
        endpoint.server = rollbackServer;
        endpoint.wss = rollbackWss;
        endpoint.secure = !secure;
      } catch {
        /* 回滚也失败，只能让用户重新分配 */
      }
      this.ctx.emit(sessionId, {
        protocol: 'ws',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `切换 ${secure ? 'WSS' : 'WS'} 失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return false;
    }

    this.attachErrorHandler(sessionId, nextServer);
    this.setupWss(sessionId, endpoint, nextWss);
    endpoint.server = nextServer;
    endpoint.wss = nextWss;
    endpoint.secure = secure;
    this.ctx.emit(sessionId, {
      protocol: 'ws',
      ts: Date.now(),
      dir: 'sys',
      peer: '-',
      dataB64: '',
      bytes: 0,
      note: `已切换为 ${secure ? 'WSS（TLS）' : 'WS'}（端口 ${endpoint.port} 不变）`,
    });
    return true;
  }

  configure(sessionId: string, config: EngineConfig): boolean | Promise<boolean> {
    const endpoint = this.endpoints.get(sessionId);
    if (typeof config.wsAutoBroadcast === 'boolean') {
      if (!endpoint) return false;
      endpoint.autoBroadcast = config.wsAutoBroadcast;
    }
    if (config.wsTls !== undefined) {
      const desired = config.wsTls;
      if (desired && !this.tlsAvailable) return false;
      const current = endpoint ? endpoint.secure : (this.tlsDesired.get(sessionId) ?? false);
      if (current !== desired) {
        this.tlsDesired.set(sessionId, desired);
        if (endpoint) {
          const previous = this.rebindChain.get(sessionId) ?? Promise.resolve(true);
          const next = previous.then(
            () => this.rebind(sessionId, endpoint, desired),
            () => this.rebind(sessionId, endpoint, desired),
          );
          this.rebindChain.set(
            sessionId,
            next.catch(() => false),
          );
          return next;
        }
      }
    }
    return true;
  }

  config(sessionId: string): EndpointConfig | undefined {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return undefined;
    return {
      wsAutoBroadcast: endpoint.autoBroadcast,
      wsTls: endpoint.secure,
      wsTlsAvailable: this.tlsAvailable,
    };
  }

  async release(sessionId: string): Promise<void> {
    this.tlsDesired.delete(sessionId);
    const rebinding = this.rebindChain.get(sessionId);
    this.rebindChain.delete(sessionId);
    if (rebinding) await rebinding.catch(() => false);

    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return;
    this.endpoints.delete(sessionId);

    for (const conn of endpoint.conns.values()) {
      conn.ws.terminate();
      this.ctx.emitConn(sessionId, {
        protocol: 'ws',
        action: 'close',
        connId: conn.id,
        peer: conn.peer,
        note: '端口释放',
      });
    }
    endpoint.conns.clear();

    await this.closeWss(endpoint.wss);
    await this.closeServer(endpoint.server);
    this.pool.release(endpoint.port);
  }

  send(sessionId: string, data: Uint8Array, target?: SendTarget): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) throw new Error('WebSocket 端点未分配');

    const targets: WsConn[] = [];
    if (target?.connId) {
      const conn = endpoint.conns.get(target.connId);
      if (!conn) throw new Error(`连接 ${target.connId} 不存在或已断开`);
      targets.push(conn);
    } else {
      targets.push(...endpoint.conns.values());
    }

    const alive = targets.filter((c) => c.ws.readyState === WebSocket.OPEN);
    if (alive.length === 0) throw new Error('没有处于打开状态的 WebSocket 连接');

    const binary = target?.binary ?? true;
    const buf = Buffer.from(data);
    const ts = Date.now();

    for (const conn of alive) {
      conn.ws.send(buf, { binary }, (err) => {
        if (err) {
          this.ctx.emit(sessionId, {
            protocol: 'ws',
            ts: Date.now(),
            dir: 'sys',
            peer: conn.peer,
            connId: conn.id,
            dataB64: '',
            bytes: 0,
            note: `发送失败：${err.message}`,
          });
          return;
        }
        conn.txBytes += buf.length;
        conn.lastSeen = Date.now();
        this.ctx.emit(sessionId, {
          protocol: 'ws',
          ts,
          dir: 'out',
          peer: conn.peer,
          connId: conn.id,
          dataB64: bytesToBase64(data),
          bytes: data.length,
          note: target?.note ?? (binary ? '二进制帧' : '文本帧'),
        });
      });
    }
  }

  closeConn(sessionId: string, connId?: string, mode: CloseMode = 'graceful'): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return;

    if (connId && !endpoint.conns.has(connId)) {
      throw new Error(`连接 ${connId} 不存在或已断开`);
    }
    const targets = connId
      ? [endpoint.conns.get(connId)!]
      : [...endpoint.conns.values()];

    for (const conn of targets) {
      if (mode === 'force') conn.ws.terminate();
      else conn.ws.close(1000, '服务端主动断开');
    }
  }

  conns(sessionId: string): ConnInfo[] {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return [];
    return [...endpoint.conns.values()]
      .sort((a, b) => b.openedAt - a.openedAt)
      .map((c) => ({
        connId: c.id,
        peer: c.peer,
        openedAt: c.openedAt,
        lastSeen: c.lastSeen,
        rxBytes: c.rxBytes,
        txBytes: c.txBytes,
      }));
  }

  private describe(port: number, secure: boolean): EndpointInfo {
    const scheme = secure ? 'wss' : 'ws';
    return {
      protocol: 'ws',
      port,
      host: this.ctx.publicHost,
      address: `${scheme}://${this.ctx.publicHost}:${port}`,
    };
  }
}
