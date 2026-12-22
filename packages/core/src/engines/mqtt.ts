import net from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { Aedes, type Client, type PublishPacket, type Subscription } from 'aedes';
import type { WebSocket } from 'ws';
import {
  bytesToBase64,
  type ConnInfo,
  type EndpointConfig,
  type EndpointInfo,
  type MqttVersionMode,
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

/** 单个 MQTT 端点允许的并发客户端数，和 TCP / WebSocket 的量级保持一致。 */
const MAX_CLIENTS = 50;

/** aedes 的事件重载写得很细，这里收敛成我们实际用到的形状。 */
interface BrokerEvents {
  on(event: 'client', listener: (client: Client) => void): unknown;
  on(event: 'clientDisconnect', listener: (client: Client) => void): unknown;
  on(event: 'subscribe', listener: (subscriptions: Subscription[], client: Client) => void): unknown;
  on(event: 'unsubscribe', listener: (topics: string[], client: Client) => void): unknown;
  on(event: 'publish', listener: (packet: PublishPacket, client: Client | null) => void): unknown;
}

interface MqttConn {
  connId: string;
  client: Client;
  clientId: string;
  peer: string;
  /** 4 = MQTT 3.1.1，5 = MQTT 5.0。 */
  version: number;
  openedAt: number;
  rxBytes: number;
  txBytes: number;
}

interface MqttSettings {
  versionMode: MqttVersionMode;
  /** 一旦有客户端连过就锁定版本，避免中途换协议导致行为不一致。 */
  locked: boolean;
}

interface MqttEndpoint {
  port: number;
  server: net.Server;
  broker: Aedes;
  /** 底层 TCP/TLS/WebSocket 桥接连接（含还没发 CONNECT 的），用于并发上限与释放。 */
  sockets: Set<Duplex>;
  conns: Map<string, MqttConn>;
  counter: number;
  settings: MqttSettings;
  /** 当前监听的是不是 MQTTS（TLS）。 */
  secure: boolean;
}

function formatPeer(client: Client): string {
  const conn = client.conn as (net.Socket & { externalPeer?: string }) | undefined;
  if (conn?.externalPeer) return conn.externalPeer;
  const address = conn?.remoteAddress;
  const port = conn?.remotePort;
  if (!address) return client.id;
  return `${address.includes(':') ? `[${address}]` : address}:${port ?? '?'}`;
}

/**
 * 把 MQTT over WebSocket 的 ws 连接桥接成 aedes 需要的 Duplex 流。
 * 二进制帧原样透传，后端 broker 不需要知道传输层是 WebSocket。
 */
class WsMqttBridge extends Duplex {
  readonly externalPeer: string;

  constructor(
    private readonly ws: WebSocket,
    peer: string,
  ) {
    super();
    this.externalPeer = peer;
    ws.on('message', (data, _isBinary) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      if (!this.destroyed) this.push(buf);
    });
    ws.on('close', () => {
      if (this.destroyed) return;
      this.push(null);
      this.destroy();
    });
    ws.on('error', (err) => {
      if (!this.destroyed) this.destroy(err);
    });
  }

  override _read(): void {
    /* 数据由 ws 的 message 事件主动推入 */
  }

  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.ws.readyState !== 1) {
      callback(new Error('WebSocket 已关闭'));
      return;
    }
    this.ws.send(chunk, { binary: true }, (err?: Error) => callback(err ?? null));
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      if (this.ws.readyState === 1) this.ws.close();
    } catch {
      /* 已关闭 */
    }
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    try {
      this.ws.terminate();
    } catch {
      /* 已关闭 */
    }
    callback(error);
  }
}

function versionLabel(version: number): string {
  if (version === 5) return 'MQTT 5.0';
  if (version === 4) return 'MQTT 3.1.1';
  if (version === 3) return 'MQTT 3.1';
  return `MQTT v${version}`;
}

/** 判断某个 CONNECT 声明的协议版本是否被当前设置允许。 */
function versionAllowed(mode: MqttVersionMode, version: number): boolean {
  switch (mode) {
    case '3.1.1':
      return version === 4;
    case '5.0':
      return version === 5;
    default:
      return version === 3 || version === 4 || version === 5;
  }
}

/**
 * MQTT 引擎：每个会话起一个独立的 aedes broker 绑在自己的端口上。
 *
 * 基于 aedes 2.x，同时支持 MQTT 3.1 / 3.1.1 / 5.0。
 * 页面可以在**建立连接之前**选择允许的协议版本，一旦有客户端连上即锁定：
 * 版本不匹配的 CONNECT 会收到 CONNACK "unacceptable protocol version"。
 *
 * 用真实 broker 而不是"模拟"：CONNECT / SUBSCRIBE / PUBLISH / QoS 握手、
 * 以及 v5 的 Session Expiry、Will Delay、Topic Alias 全部走规范实现。
 */
export class MqttEngine implements Engine {
  readonly protocol: Protocol = 'mqtt';
  private readonly endpoints = new Map<string, MqttEndpoint>();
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

  /** 接受路径 Token 入口（443 网关）升级上来的 MQTT over WebSocket 连接。 */
  attachExternalWebSocket(sessionId: string, ws: WebSocket, peer: string): boolean {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return false;
    const bridge = new WsMqttBridge(ws, peer);
    this.handleSocket(endpoint, endpoint.broker, bridge);
    return true;
  }

  get tlsAvailable(): boolean {
    return Boolean(this.ctx.tls?.key && this.ctx.tls.cert);
  }

  /** 热更新现有 MQTTS 端点的证书上下文。 */
  updateTls(material: EngineTls | null): void {
    applyTlsUpdate(this.endpoints.values(), material);
  }

  private handleSocket(endpoint: MqttEndpoint, broker: Aedes, socket: Duplex): void {
    // 并发连接上限：端口对公网开放，不设限的话一个端点就能堆起成百上千个连接。
    // 这里统计的是**底层 socket**，不是已完成的 MQTT 客户端 ——
    // 只连上不发 CONNECT 的连接（slowloris）不会出现在 conns 里，按 conns 计数等于没设限。
    if (endpoint.sockets.size >= MAX_CLIENTS) {
      socket.destroy();
      return;
    }
    endpoint.sockets.add(socket);
    socket.once('close', () => endpoint.sockets.delete(socket));
    broker.handle(socket as net.Socket);
  }

  private createServer(
    sessionId: string,
    endpoint: MqttEndpoint,
    broker: Aedes,
    secure: boolean,
  ): net.Server {
    if (!secure) {
      return net.createServer((socket) => this.handleSocket(endpoint, broker, socket));
    }
    const material = this.ctx.tls!;
    const server = tls.createServer(
      {
        key: material.key,
        cert: material.cert,
        ...(material.ca ? { ca: material.ca } : {}),
        ...(material.requireClientCert ? { requestCert: true, rejectUnauthorized: true } : {}),
      },
      (socket: tls.TLSSocket) => this.handleSocket(endpoint, broker, socket),
    );
    server.on('tlsClientError', (err: Error, socket: tls.TLSSocket) => {
      this.handshakeErrors++;
      const address = socket.remoteAddress;
      const port = socket.remotePort;
      const peer = address ? `${address.includes(':') ? `[${address}]` : address}:${port ?? '?'}` : 'unknown';
      this.ctx.emit(sessionId, {
        protocol: 'mqtt',
        ts: Date.now(),
        dir: 'sys',
        peer,
        dataB64: '',
        bytes: 0,
        note: `MQTTS 握手失败：${err.message}（设备可能发的是明文 mqtt，或未信任该证书）`,
      });
    });
    return server;
  }

  private attachErrorHandler(sessionId: string, server: net.Server): void {
    server.on('error', (err) => {
      this.ctx.emit(sessionId, {
        protocol: 'mqtt',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `MQTT 监听错误：${err.message}`,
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

    const settings: MqttSettings = { versionMode: 'both', locked: false };
    const secure = this.tlsDesired.get(sessionId) ?? false;

    const broker = await Aedes.createBroker({
      connectTimeout: 30_000,
      heartbeatInterval: 60_000,
      concurrency: 100,
      // 版本不符直接在 CONNECT 阶段拒绝，返回 CONNACK 1（unacceptable protocol version）
      preConnect: (_client, packet, done) => {
        const version = packet.protocolVersion ?? 0;
        if (versionAllowed(settings.versionMode, version)) {
          done(null, true);
          return;
        }
        const error = Object.assign(
          new Error(`本端点只接受 MQTT ${settings.versionMode}，收到 ${versionLabel(version)}`),
          { returnCode: 1 },
        );
        done(error, false);
      },
    });

    const endpoint: MqttEndpoint = {
      port: 0,
      server: null as unknown as net.Server,
      broker,
      sockets: new Set(),
      conns: new Map(),
      counter: 0,
      settings,
      secure,
    };

    let created: net.Server | null = null;
    let port: number;
    try {
      port = await this.pool.acquire(async (candidate) => {
        const server = this.createServer(sessionId, endpoint, broker, secure);
        await this.listen(server, candidate);
        created = server;
      });
    } catch (err) {
      // 端口没抢到就别让 broker 的定时器继续跑
      await new Promise<void>((resolve) => broker.close(() => resolve()));
      throw err;
    }

    const server = created!;
    endpoint.port = port;
    endpoint.server = server;
    this.attachErrorHandler(sessionId, server);
    this.endpoints.set(sessionId, endpoint);

    const events = broker as unknown as BrokerEvents;

    const guard = new FloodGuard(this.ctx.maxMessagesPerSecond, (key, total) => {
      this.ctx.emit(sessionId, {
        protocol: 'mqtt',
        ts: Date.now(),
        dir: 'sys',
        peer: key,
        dataB64: '',
        bytes: 0,
        note: `已丢弃 ${total} 条发布（超过 ${this.ctx.maxMessagesPerSecond} 条/秒）`,
      });
    });

    events.on('client', (client) => {
      endpoint.settings.locked = true;

      const version = client.version;
      const conn: MqttConn = {
        connId: `m${++endpoint.counter}`,
        client,
        clientId: client.id,
        peer: formatPeer(client),
        version,
        openedAt: Date.now(),
        rxBytes: 0,
        txBytes: 0,
      };
      endpoint.conns.set(conn.connId, conn);

      this.ctx.emitConn(sessionId, {
        protocol: 'mqtt',
        action: 'open',
        connId: conn.connId,
        peer: conn.peer,
        note: `clientId=${client.id} · ${versionLabel(version)}`,
      });
      this.ctx.emit(sessionId, {
        protocol: 'mqtt',
        ts: Date.now(),
        dir: 'sys',
        peer: conn.clientId,
        connId: conn.connId,
        dataB64: '',
        bytes: 0,
        note: `客户端上线（clientId=${client.id}，${versionLabel(version)}）`,
      });
    });

    events.on('clientDisconnect', (client) => {
      guard.forget(client.id);
      for (const conn of endpoint.conns.values()) {
        if (conn.client !== client) continue;
        endpoint.conns.delete(conn.connId);
        this.ctx.emitConn(sessionId, {
          protocol: 'mqtt',
          action: 'close',
          connId: conn.connId,
          peer: conn.peer,
        });
        this.ctx.emit(sessionId, {
          protocol: 'mqtt',
          ts: Date.now(),
          dir: 'sys',
          peer: conn.clientId,
          connId: conn.connId,
          dataB64: '',
          bytes: 0,
          note: `客户端离线（clientId=${client.id}）`,
        });
        break;
      }
    });

    events.on('subscribe', (subscriptions, client) => {
      const conn = this.findConn(endpoint, client);
      for (const sub of subscriptions) {
        this.ctx.emit(sessionId, {
          protocol: 'mqtt',
          ts: Date.now(),
          dir: 'sys',
          peer: client.id,
          ...(conn ? { connId: conn.connId } : {}),
          topic: sub.topic,
          dataB64: '',
          bytes: 0,
          note: `订阅主题（QoS ${sub.qos ?? 0}）`,
        });
      }
    });

    events.on('unsubscribe', (topics, client) => {
      const conn = this.findConn(endpoint, client);
      for (const topic of topics) {
        this.ctx.emit(sessionId, {
          protocol: 'mqtt',
          ts: Date.now(),
          dir: 'sys',
          peer: client.id,
          ...(conn ? { connId: conn.connId } : {}),
          topic,
          dataB64: '',
          bytes: 0,
          note: '取消订阅',
        });
      }
    });

    events.on('publish', (packet, client) => {
      // client 为 null 表示我们自己（页面）发布的，send() 里已经记过 out 事件
      if (!client) return;
      if (!guard.allow(client.id)) return;
      const payload = Buffer.isBuffer(packet.payload)
        ? packet.payload
        : Buffer.from(packet.payload as string);
      const conn = this.findConn(endpoint, client);
      if (conn) {
        conn.rxBytes += payload.length;
      }
      this.ctx.emit(sessionId, {
        protocol: 'mqtt',
        ts: Date.now(),
        dir: 'in',
        peer: client.id,
        ...(conn ? { connId: conn.connId } : {}),
        topic: packet.topic,
        dataB64: bytesToBase64(payload),
        bytes: payload.length,
        note: `发布（QoS ${packet.qos ?? 0}${packet.retain ? '，retain' : ''}）`,
      });
    });

    return this.describe(port, secure);
  }

  /**
   * 原地切换 MQTT / MQTTS：端口不变，停止旧监听并按新协议重新监听。
   * broker 实例不变，已建立的连接继续正常工作。
   */
  private async rebind(sessionId: string, endpoint: MqttEndpoint, secure: boolean): Promise<boolean> {
    const previousServer = endpoint.server;
    try {
      previousServer.close();
    } catch {
      /* 已经关了 */
    }

    let nextServer: net.Server | null = null;
    try {
      nextServer = this.createServer(sessionId, endpoint, endpoint.broker, secure);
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
      const rollbackServer = this.createServer(sessionId, endpoint, endpoint.broker, !secure);
      try {
        await this.listenWithRetry(rollbackServer, endpoint.port);
        this.attachErrorHandler(sessionId, rollbackServer);
        endpoint.server = rollbackServer;
        endpoint.secure = !secure;
      } catch {
        /* 回滚也失败，只能让用户重新分配 */
      }
      this.ctx.emit(sessionId, {
        protocol: 'mqtt',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `切换 ${secure ? 'MQTTS' : 'MQTT'} 失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return false;
    }

    this.attachErrorHandler(sessionId, nextServer);
    endpoint.server = nextServer;
    endpoint.secure = secure;
    this.ctx.emit(sessionId, {
      protocol: 'mqtt',
      ts: Date.now(),
      dir: 'sys',
      peer: '-',
      dataB64: '',
      bytes: 0,
      note: `已切换为 ${secure ? 'MQTTS（TLS）' : 'MQTT'}（端口 ${endpoint.port} 不变）`,
    });
    return true;
  }

  send(sessionId: string, data: Uint8Array, target?: SendTarget): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) throw new Error('MQTT 端点未分配');

    const topic = target?.topic?.trim();
    if (!topic) throw new Error('MQTT 发布必须指定主题');

    const qos = Math.min(2, Math.max(0, target?.qos ?? 0)) as 0 | 1 | 2;
    const retain = target?.retain ?? false;
    const payload = Buffer.from(data);

    const packet: PublishPacket = {
      cmd: 'publish',
      topic,
      payload,
      qos,
      retain,
      dup: false,
    };

    endpoint.broker.publish(packet, (err?: Error | null) => {
      if (err) {
        this.ctx.emit(sessionId, {
          protocol: 'mqtt',
          ts: Date.now(),
          dir: 'sys',
          peer: '-',
          topic,
          dataB64: '',
          bytes: 0,
          note: `发布失败：${err.message}`,
        });
        return;
      }
      this.ctx.emit(sessionId, {
        protocol: 'mqtt',
        ts: Date.now(),
        dir: 'out',
        peer: '服务端',
        topic,
        dataB64: bytesToBase64(payload),
        bytes: payload.length,
        note: target?.note ?? `发布（QoS ${qos}${retain ? '，retain' : ''}）`,
      });
    });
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
      try {
        conn.client.close();
      } catch {
        /* 已断开 */
      }
      this.ctx.emitConn(sessionId, {
        protocol: 'mqtt',
        action: 'close',
        connId: conn.connId,
        peer: conn.peer,
        note: '端口释放',
      });
    }
    endpoint.conns.clear();

    // 只连上、没完成 CONNECT 的 socket 不在 conns 里，单独掐掉，避免释放后仍占着连接
    for (const socket of endpoint.sockets) {
      try {
        socket.destroy();
      } catch {
        /* 已断开 */
      }
    }
    endpoint.sockets.clear();

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 1000);
      timer.unref();
      try {
        endpoint.server.close(() => finish());
      } catch {
        finish();
      }
    });
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 1000);
      timer.unref();
      try {
        endpoint.broker.close(() => finish());
      } catch {
        finish();
      }
    });
    this.pool.release(endpoint.port);
  }

  closeConn(sessionId: string, connId?: string, mode: CloseMode = 'graceful'): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return;
    if (connId && !endpoint.conns.has(connId)) {
      throw new Error(`客户端连接 ${connId} 不存在或已断开`);
    }
    const targets = connId
      ? [endpoint.conns.get(connId)!]
      : [...endpoint.conns.values()];

    for (const conn of targets) {
      try {
        if (mode === 'force') {
          // aedes 的 Client 只暴露 close()，强制断开要直接掐底层 socket
          const socket = conn.client.conn as net.Socket | undefined;
          socket?.destroy();
        } else {
          conn.client.close();
        }
      } catch {
        /* 已断开 */
      }
    }
  }

  conns(sessionId: string): ConnInfo[] {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return [];
    return [...endpoint.conns.values()]
      .sort((a, b) => b.openedAt - a.openedAt)
      .map((c) => ({
        connId: c.connId,
        peer: c.peer,
        openedAt: c.openedAt,
        lastSeen: Date.now(),
        rxBytes: c.rxBytes,
        txBytes: c.txBytes,
        note: `clientId=${c.clientId} · ${versionLabel(c.version)}`,
      }));
  }

  configure(sessionId: string, config: EngineConfig): boolean | Promise<boolean> {
    const endpoint = this.endpoints.get(sessionId);
    if (config.mqttVersion !== undefined) {
      if (!endpoint) return false;
      // 已经连过客户端就锁定，避免中途换版本
      if (endpoint.settings.locked || endpoint.conns.size > 0) return false;
      endpoint.settings.versionMode = config.mqttVersion;
    }
    if (config.mqttTls !== undefined) {
      const desired = config.mqttTls;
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
    if (!endpoint) return config.mqttTls !== undefined;
    return true;
  }

  config(sessionId: string): EndpointConfig | undefined {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return undefined;
    return {
      mqttVersion: endpoint.settings.versionMode,
      mqttLocked: endpoint.settings.locked || endpoint.conns.size > 0,
      mqttTls: endpoint.secure,
      mqttTlsAvailable: this.tlsAvailable,
    };
  }

  private findConn(endpoint: MqttEndpoint, client: Client): MqttConn | undefined {
    for (const conn of endpoint.conns.values()) {
      if (conn.client === client) return conn;
    }
    return undefined;
  }

  private describe(port: number, secure: boolean): EndpointInfo {
    const scheme = secure ? 'mqtts' : 'mqtt';
    return {
      protocol: 'mqtt',
      port,
      host: this.ctx.publicHost,
      address: `${scheme}://${this.ctx.publicHost}:${port}`,
    };
  }
}
