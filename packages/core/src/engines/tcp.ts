import net from 'node:net';
import tls from 'node:tls';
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
import { applyTlsUpdate, tlsServerOptions } from './tls.js';

/** 单个端点允许的最大并发连接数，防止被刷爆 fd。 */
const MAX_CONNS = 50;

interface TcpConn {
  id: string;
  socket: net.Socket;
  peer: string;
  openedAt: number;
  lastSeen: number;
  rxBytes: number;
  txBytes: number;
}

interface TcpEndpoint {
  port: number;
  server: net.Server;
  conns: Map<string, TcpConn>;
  counter: number;
  /** 当前监听的是不是 TCP over TLS。 */
  secure: boolean;
  guard: FloodGuard;
}

function formatPeer(address: string | undefined, port: number | undefined): string {
  if (!address) return 'unknown';
  return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
}

/**
 * TCP 引擎。
 *
 * 保真要点：
 * - 不做任何分帧，每次 data 事件就是一条日志，原样透传字节；
 * - 设置 noDelay：调试工具必须即时，不能被 Nagle 算法攒包；
 * - 区分 end()（FIN）与 destroy()（RST），由页面选择；
 * - 不主动发心跳，空闲不断开；
 * - 支持 TCP over TLS：可在端口不变的前提下原地切换 TLS / 明文。
 */
export class TcpEngine implements Engine {
  readonly protocol: Protocol = 'tcp';
  private readonly endpoints = new Map<string, TcpEndpoint>();
  /** 用户选的 TLS 模式，端点还没分配时先记着。 */
  private readonly tlsDesired = new Map<string, boolean>();
  private readonly rebindChain = new Map<string, Promise<boolean>>();
  /** TLS 握手失败次数：用来判断客户端的 ClientHello 到底有没有到达服务端。 */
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

  /** 热更新现有 TCP+TLS 端点的证书上下文。 */
  updateTls(material: EngineTls | null): void {
    applyTlsUpdate(this.endpoints.values(), material);
  }

  private createServer(sessionId: string, endpoint: TcpEndpoint, secure: boolean): net.Server {
    if (!secure) {
      return net.createServer((socket) => this.handleConnection(sessionId, endpoint, socket));
    }
    const server = tls.createServer(
      tlsServerOptions(this.ctx.tls!),
      (socket: tls.TLSSocket) => this.handleConnection(sessionId, endpoint, socket),
    );
    server.on('tlsClientError', (err: Error, socket: tls.TLSSocket) => {
      this.handshakeErrors++;
      this.ctx.emit(sessionId, {
        protocol: 'tcp',
        ts: Date.now(),
        dir: 'sys',
        peer: formatPeer(socket.remoteAddress ?? undefined, socket.remotePort ?? undefined),
        dataB64: '',
        bytes: 0,
        note: `TLS 握手失败：${err.message}（设备可能发的是明文，或未信任该证书）`,
      });
    });
    return server;
  }

  private handleConnection(
    sessionId: string,
    endpoint: TcpEndpoint,
    socket: net.Socket,
  ): void {
    if (endpoint.conns.size >= MAX_CONNS) {
      socket.destroy();
      return;
    }

    socket.setNoDelay(true);

    const guard = endpoint.guard;
    const ts = Date.now();
    const conn: TcpConn = {
      id: `c${++endpoint.counter}`,
      socket,
      peer: formatPeer(socket.remoteAddress ?? undefined, socket.remotePort ?? undefined),
      openedAt: ts,
      lastSeen: ts,
      rxBytes: 0,
      txBytes: 0,
    };
    endpoint.conns.set(conn.id, conn);

    this.ctx.emitConn(sessionId, {
      protocol: 'tcp',
      action: 'open',
      connId: conn.id,
      peer: conn.peer,
    });

    socket.on('data', (chunk: Buffer) => {
      if (!guard.allow(conn.id)) return;
      const at = Date.now();
      conn.lastSeen = at;
      conn.rxBytes += chunk.length;
      this.ctx.emit(sessionId, {
        protocol: 'tcp',
        ts: at,
        dir: 'in',
        peer: conn.peer,
        connId: conn.id,
        dataB64: bytesToBase64(chunk),
        bytes: chunk.length,
      });
    });

    socket.on('error', (err) => {
      this.ctx.emit(sessionId, {
        protocol: 'tcp',
        ts: Date.now(),
        dir: 'sys',
        peer: conn.peer,
        connId: conn.id,
        dataB64: '',
        bytes: 0,
        note: `连接异常：${err.message}`,
      });
    });

    socket.on('close', () => {
      endpoint.conns.delete(conn.id);
      guard.forget(conn.id);
      this.ctx.emitConn(sessionId, {
        protocol: 'tcp',
        action: 'close',
        connId: conn.id,
        peer: conn.peer,
      });
    });
  }

  private attachErrorHandler(sessionId: string, server: net.Server): void {
    server.on('error', (err) => {
      this.ctx.emit(sessionId, {
        protocol: 'tcp',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `TCP 监听错误：${err.message}`,
      });
    });
  }

  private listen(server: net.Server, port: number): Promise<void> {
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

  private async listenWithRetry(server: net.Server, port: number): Promise<void> {
    try {
      await this.listen(server, port);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await this.listen(server, port);
    }
  }

  async alloc(sessionId: string): Promise<EndpointInfo> {
    const existing = this.endpoints.get(sessionId);
    if (existing) return this.describe(existing.port, existing.secure);

    const secure = this.tlsDesired.get(sessionId) ?? false;
    if (secure && !this.tlsAvailable) {
      throw new Error('TLS 证书尚未就绪，当前只能分配明文 TCP 端点');
    }

    const endpoint: TcpEndpoint = {
      port: 0,
      server: null as unknown as net.Server,
      conns: new Map(),
      counter: 0,
      secure,
      guard: null as unknown as FloodGuard,
    };
    endpoint.guard = new FloodGuard(
      this.ctx.maxMessagesPerSecond,
      (key, total) => {
        const conn = endpoint.conns.get(key);
        this.ctx.emit(sessionId, {
          protocol: 'tcp',
          ts: Date.now(),
          dir: 'sys',
          peer: conn?.peer ?? key,
          connId: key,
          dataB64: '',
          bytes: 0,
          note: `已丢弃 ${total} 条报文（超过 ${this.ctx.maxMessagesPerSecond} 条/秒）`,
        });
      },
    );

    let created: net.Server | null = null;
    const port = await this.pool.acquire(async (candidate) => {
      const server = this.createServer(sessionId, endpoint, secure);
      await this.listen(server, candidate);
      created = server;
    });

    endpoint.port = port;
    endpoint.server = created!;
    this.attachErrorHandler(sessionId, endpoint.server);
    this.endpoints.set(sessionId, endpoint);

    return this.describe(port, secure);
  }

  private async rebind(sessionId: string, endpoint: TcpEndpoint, secure: boolean): Promise<boolean> {
    const previousServer = endpoint.server;
    try {
      previousServer.close();
    } catch {
      /* 已关闭 */
    }

    let nextServer: net.Server | null = null;
    try {
      nextServer = this.createServer(sessionId, endpoint, secure);
      await this.listenWithRetry(nextServer, endpoint.port);
    } catch (err) {
      if (nextServer) {
        try {
          nextServer.close();
        } catch {
          /* 已关闭 */
        }
      }
      this.tlsDesired.set(sessionId, !secure);
      const rollbackServer = this.createServer(sessionId, endpoint, !secure);
      try {
        await this.listenWithRetry(rollbackServer, endpoint.port);
        this.attachErrorHandler(sessionId, rollbackServer);
        endpoint.server = rollbackServer;
        endpoint.secure = !secure;
      } catch {
        /* 回滚也失败，只能让用户重新分配 */
      }
      this.ctx.emit(sessionId, {
        protocol: 'tcp',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `切换 ${secure ? 'TCP+TLS' : 'TCP'} 失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return false;
    }

    this.attachErrorHandler(sessionId, nextServer);
    endpoint.server = nextServer;
    endpoint.secure = secure;
    this.ctx.emit(sessionId, {
      protocol: 'tcp',
      ts: Date.now(),
      dir: 'sys',
      peer: '-',
      dataB64: '',
      bytes: 0,
      note: `已切换为 ${secure ? 'TCP+TLS' : 'TCP'}（端口 ${endpoint.port} 不变）`,
    });
    return true;
  }

  configure(sessionId: string, config: EngineConfig): boolean | Promise<boolean> {
    if (config.tcpTls !== undefined) {
      const desired = config.tcpTls;
      if (desired && !this.tlsAvailable) return false;
      const endpoint = this.endpoints.get(sessionId);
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
      tcpTls: endpoint.secure,
      tcpTlsAvailable: this.tlsAvailable,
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
      conn.socket.destroy();
      this.ctx.emitConn(sessionId, {
        protocol: 'tcp',
        action: 'close',
        connId: conn.id,
        peer: conn.peer,
        note: '端口释放',
      });
    }
    endpoint.conns.clear();

    await new Promise<void>((resolve) => {
      try {
        endpoint.server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    this.pool.release(endpoint.port);
  }

  send(sessionId: string, data: Uint8Array, target?: SendTarget): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) throw new Error('TCP 端点未分配');

    const targets: TcpConn[] = [];
    if (target?.connId) {
      const conn = endpoint.conns.get(target.connId);
      if (!conn) throw new Error(`连接 ${target.connId} 不存在或已断开`);
      targets.push(conn);
    } else {
      // 连接型协议默认广播：向该端点所有已连接客户端发送
      targets.push(...endpoint.conns.values());
    }

    const alive = targets.filter((c) => !c.socket.destroyed && c.socket.writable);
    if (alive.length === 0) throw new Error('没有可写出的 TCP 连接');

    const ts = Date.now();
    const buf = Buffer.from(data);
    for (const conn of alive) {
      conn.socket.write(buf, (err) => {
        if (err) {
          this.ctx.emit(sessionId, {
            protocol: 'tcp',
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
          protocol: 'tcp',
          ts,
          dir: 'out',
          peer: conn.peer,
          connId: conn.id,
          dataB64: bytesToBase64(data),
          bytes: data.length,
          ...(target?.note ? { note: target.note } : {}),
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
      if (conn.socket.destroyed) continue;
      if (mode === 'force') {
        conn.socket.destroy();
      } else {
        conn.socket.end();
      }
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
    return {
      protocol: 'tcp',
      port,
      host: this.ctx.publicHost,
      address: `${secure ? 'tls' : 'tcp'}://${this.ctx.publicHost}:${port}`,
    };
  }
}
