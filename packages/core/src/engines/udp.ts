import { X509Certificate } from 'node:crypto';
import dgram from 'node:dgram';
import { DtlsServer, signatures, type DtlsSocketOptions } from 'werift-dtls';
import {
  bytesToBase64,
  type ConnInfo,
  type EndpointConfig,
  type EndpointInfo,
  type Protocol,
} from '@protobench/shared';
import { PortPool } from '../portPool.js';
import { FloodGuard } from '../rateLimit.js';
import type { Engine, EngineConfig, EngineContext, SendTarget } from './types.js';

interface Peer {
  key: string;
  host: string;
  port: number;
  lastSeen: number;
  rxBytes: number;
  txBytes: number;
}

type DtlsTransport = DtlsSocketOptions['transport'];

interface UdpPeerTransport extends DtlsTransport {
  rinfo: { address: string; port: number };
}

interface DtlsSession {
  key: string;
  host: string;
  port: number;
  transport: UdpPeerTransport;
  server: DtlsServer;
  connected: boolean;
  closed: boolean;
  createdAt: number;
  lastSeen: number;
}

interface UdpEndpoint {
  port: number;
  socket: dgram.Socket;
  peers: Map<string, Peer>;
  lastPeer: string | null;
  pruneTimer: NodeJS.Timeout;
  secure: boolean;
  guard: FloodGuard;
  dtlsSessions: Map<string, DtlsSession>;
}

/** 对端空闲多久后从列表里移除（UDP 无连接，只能按活跃度推断）。 */
const PEER_IDLE_MS = 60_000;
const PRUNE_INTERVAL_MS = 15_000;
/**
 * 单个端点记录的对端上限。
 * 端口对公网开放，扫描器可以从大量源端口打过来，不设限会堆出几万个 Map 条目，
 * 而且每个新对端都会产生一条「新来源」事件，把环形缓冲冲掉。
 */
const MAX_PEERS = 256;
/** 单个 UDP 端点同时保留的 DTLS 会话上限（含握手中的会话）。 */
const MAX_DTLS_SESSIONS = 64;
/** 未完成握手的 DTLS 会话空闲回收时间。 */
const DTLS_PENDING_TIMEOUT_MS = 15_000;

function peerKey(address: string, port: number): string {
  return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * UDP 引擎。
 *
 * 保真要点：
 * - 回包始终用同一个 socket，源端口不变，设备看到的是同一对端；
 * - 报文原样透传，不裁剪、不加换行；
 * - 不主动发任何探测包，空闲不关闭端口；
 * - 支持 UDP over DTLS（DTLS 1.2）：可在端口不变的前提下原地切换明文 UDP / DTLS。
 */
export class UdpEngine implements Engine {
  readonly protocol: Protocol = 'udp';
  private readonly endpoints = new Map<string, UdpEndpoint>();
  /** 用户选的 DTLS 模式，端点还没分配时先记着。 */
  private readonly tlsDesired = new Map<string, boolean>();
  /** DTLS 握手失败次数（健康检查用）。 */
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
    const material = this.ctx.tls;
    if (!material?.key || !material.cert) return false;
    return this.signatureHashFor(material.cert) !== null;
  }

  private signatureHashFor(certPem: string): (typeof signatures)[number] | null {
    try {
      const cert = new X509Certificate(certPem);
      const type = cert.publicKey.asymmetricKeyType;
      if (type === 'rsa' || type === 'rsa-pss') return signatures[0];
      if (type === 'ec') return signatures[1];
    } catch {
      /* 证书无法解析 */
    }
    return null;
  }

  /** 校验客户端证书是否由配置的 CA 直接签发且在有效期内（DTLS mTLS）。 */
  private verifyClientCertificate(der: Buffer, caPem: string | undefined): boolean {
    if (!caPem) return false;
    try {
      const leaf = new X509Certificate(der);
      const now = Date.now();
      const from = Date.parse(leaf.validFrom);
      const to = Date.parse(leaf.validTo);
      if (Number.isFinite(from) && now < from) return false;
      if (Number.isFinite(to) && now > to) return false;
      const blocks = caPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
      for (const block of blocks) {
        try {
          const ca = new X509Certificate(block);
          if (leaf.checkIssued(ca) && leaf.verify(ca.publicKey)) return true;
        } catch {
          /* 尝试下一个 CA 证书 */
        }
      }
    } catch {
      /* 客户端证书解析失败 */
    }
    return false;
  }

  private createPeerTransport(
    endpoint: UdpEndpoint,
    host: string,
    port: number,
  ): UdpPeerTransport {
    const transport: UdpPeerTransport = {
      type: 'udp',
      get address() {
        return endpoint.socket.address();
      },
      get addressFamily() {
        return endpoint.socket.address().family === 'IPv6' ? 6 : 4;
      },
      closed: false,
      rinfo: { address: host, port },
      onData: () => {},
      send: (data, addr) => {
        const targetHost = addr?.[0] ?? host;
        const targetPort = addr?.[1] ?? port;
        return new Promise<void>((resolve, reject) => {
          if (transport.closed) {
            resolve();
            return;
          }
          try {
            endpoint.socket.send(data, targetPort, targetHost, (err) => {
              if (err) reject(err);
              else resolve();
            });
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
      close: async () => {
        // 只关闭这条 DTLS 关联，不能关闭底层共享 socket（其他对端还在用）
        transport.closed = true;
      },
    };
    return transport;
  }

  async alloc(sessionId: string): Promise<EndpointInfo> {
    const existing = this.endpoints.get(sessionId);
    if (existing) {
      return this.describe(existing.port, existing.secure);
    }

    const secure = this.tlsDesired.get(sessionId) ?? false;
    if (secure && !this.tlsAvailable) {
      throw new Error('TLS 证书尚未就绪或密钥类型不受支持，当前只能分配明文 UDP 端点');
    }

    let bound: dgram.Socket | null = null;

    const port = await this.pool.acquire(async (candidate) => {
      // 监听 :: 时使用 udp6 双栈，Windows/Linux 默认同时接受 IPv4-mapped 地址
      const type = this.ctx.bindHost.includes(':') ? 'udp6' : 'udp4';
      const socket = dgram.createSocket({ type, reuseAddr: false });
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          socket.removeListener('error', onError);
          try {
            socket.close();
          } catch {
            /* 已经关闭 */
          }
          reject(err);
        };
        socket.once('error', onError);
        socket.bind(candidate, this.ctx.bindHost, () => {
          socket.removeListener('error', onError);
          resolve();
        });
      });
      bound = socket;
    });

    const socket = bound!;
    const endpoint: UdpEndpoint = {
      port,
      socket,
      peers: new Map(),
      lastPeer: null,
      pruneTimer: setInterval(() => this.prune(sessionId, endpoint), PRUNE_INTERVAL_MS),
      secure,
      guard: null as unknown as FloodGuard,
      dtlsSessions: new Map(),
    };
    endpoint.pruneTimer.unref();
    endpoint.guard = new FloodGuard(this.ctx.maxMessagesPerSecond, (key, total) => {
      const conn = endpoint.peers.get(key);
      this.ctx.emit(sessionId, {
        protocol: 'udp',
        ts: Date.now(),
        dir: 'sys',
        peer: conn?.key ?? key,
        connId: key,
        dataB64: '',
        bytes: 0,
        note: `已丢弃 ${total} 条报文（超过 ${this.ctx.maxMessagesPerSecond} 条/秒）`,
      });
    });
    this.endpoints.set(sessionId, endpoint);

    socket.on('message', (msg, rinfo) => {
      if (endpoint.secure) {
        this.handleDtlsDatagram(sessionId, endpoint, msg, rinfo);
      } else {
        this.handlePlainDatagram(sessionId, endpoint, msg, rinfo);
      }
    });

    socket.on('error', (err) => {
      this.ctx.emit(sessionId, {
        protocol: 'udp',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `UDP socket 错误：${err.message}`,
      });
    });

    return this.describe(port, secure);
  }

  private handlePlainDatagram(
    sessionId: string,
    endpoint: UdpEndpoint,
    msg: Buffer,
    rinfo: dgram.RemoteInfo,
  ): void {
    const key = peerKey(rinfo.address, rinfo.port);
    if (!endpoint.guard.allow(key)) return;

    const ts = Date.now();
    let peer = endpoint.peers.get(key);
    if (!peer) {
      // 超过上限就只记录报文、不再登记新对端（丢弃反而会让调试时看不到数据）
      if (endpoint.peers.size >= MAX_PEERS) {
        this.ctx.emit(sessionId, {
          protocol: 'udp',
          ts,
          dir: 'in',
          peer: key,
          dataB64: bytesToBase64(msg),
          bytes: msg.length,
          note: `对端数量已达 ${MAX_PEERS} 上限，未登记该来源`,
        });
        return;
      }
      peer = { key, host: rinfo.address, port: rinfo.port, lastSeen: ts, rxBytes: 0, txBytes: 0 };
      endpoint.peers.set(key, peer);
      this.ctx.emitConn(sessionId, {
        protocol: 'udp',
        action: 'open',
        connId: key,
        peer: key,
        note: '新来源',
      });
    }
    peer.lastSeen = ts;
    peer.rxBytes += msg.length;
    endpoint.lastPeer = key;

    this.ctx.emit(sessionId, {
      protocol: 'udp',
      ts,
      dir: 'in',
      peer: key,
      connId: key,
      dataB64: bytesToBase64(msg),
      bytes: msg.length,
    });
  }

  private handleDtlsDatagram(
    sessionId: string,
    endpoint: UdpEndpoint,
    msg: Buffer,
    rinfo: dgram.RemoteInfo,
  ): void {
    const key = peerKey(rinfo.address, rinfo.port);
    let session = endpoint.dtlsSessions.get(key);
    if (!session) {
      if (endpoint.dtlsSessions.size >= MAX_DTLS_SESSIONS) return;
      const material = this.ctx.tls;
      const signatureHash = material?.cert ? this.signatureHashFor(material.cert) : null;
      if (!material?.key || !material.cert || !signatureHash) return;
      const transport = this.createPeerTransport(endpoint, rinfo.address, rinfo.port);
      let server: DtlsServer;
      try {
        server = new DtlsServer({
          transport,
          cert: material.cert,
          key: material.key,
          signatureHash,
          ...(material.requireClientCert
            ? {
                certificateRequest: true,
                verifyRemoteCertificate: (der: Buffer) =>
                  this.verifyClientCertificate(der, material.ca),
              }
            : {}),
        });
      } catch (err) {
        this.ctx.emit(sessionId, {
          protocol: 'udp',
          ts: Date.now(),
          dir: 'sys',
          peer: key,
          dataB64: '',
          bytes: 0,
          note: `DTLS 初始化失败：${errorMessage(err)}`,
        });
        return;
      }
      const created: DtlsSession = {
        key,
        host: rinfo.address,
        port: rinfo.port,
        transport,
        server,
        connected: false,
        closed: false,
        createdAt: Date.now(),
        lastSeen: Date.now(),
      };
      endpoint.dtlsSessions.set(key, created);
      this.bindDtlsEvents(sessionId, endpoint, created);
      session = created;
    }

    session.lastSeen = Date.now();
    session.transport.rinfo = { address: rinfo.address, port: rinfo.port };
    try {
      session.transport.onData(msg, [rinfo.address, rinfo.port]);
    } catch {
      /* 损坏/非 DTLS 报文忽略，握手重传会继续 */
    }
  }

  private bindDtlsEvents(sessionId: string, endpoint: UdpEndpoint, session: DtlsSession): void {
    session.server.onConnect.subscribe(() => {
      if (session.closed) return;
      session.connected = true;
      const ts = Date.now();
      session.lastSeen = ts;
      this.ensureDtlsPeer(sessionId, endpoint, session, ts, 'DTLS 握手完成');
    });

    session.server.onData.subscribe((data: Buffer) => {
      if (session.closed || !session.connected) return;
      if (!endpoint.guard.allow(session.key)) return;
      const ts = Date.now();
      const peer = this.ensureDtlsPeer(sessionId, endpoint, session, ts, 'DTLS 会话');
      peer.lastSeen = ts;
      peer.rxBytes += data.length;
      session.lastSeen = ts;
      endpoint.lastPeer = session.key;
      this.ctx.emit(sessionId, {
        protocol: 'udp',
        ts,
        dir: 'in',
        peer: session.key,
        connId: session.key,
        dataB64: bytesToBase64(data),
        bytes: data.length,
      });
    });

    session.server.onError.subscribe((err: Error) => {
      if (session.closed) return;
      if (!session.connected) {
        this.handshakeErrors++;
        this.ctx.emit(sessionId, {
          protocol: 'udp',
          ts: Date.now(),
          dir: 'sys',
          peer: session.key,
          dataB64: '',
          bytes: 0,
          note: `DTLS 握手失败：${errorMessage(err)}`,
        });
      }
      this.finishDtlsSession(
        sessionId,
        endpoint,
        session,
        session.connected ? 'DTLS 连接异常' : 'DTLS 握手失败',
      );
    });

    session.server.onClose.subscribe(() => {
      if (session.closed) return;
      this.finishDtlsSession(
        sessionId,
        endpoint,
        session,
        session.connected ? 'DTLS 连接关闭' : 'DTLS 会话关闭',
      );
    });
  }

  private ensureDtlsPeer(
    sessionId: string,
    endpoint: UdpEndpoint,
    session: DtlsSession,
    ts: number,
    openNote: string,
  ): Peer {
    const existing = endpoint.peers.get(session.key);
    if (existing) return existing;
    const peer: Peer = {
      key: session.key,
      host: session.host,
      port: session.port,
      lastSeen: ts,
      rxBytes: 0,
      txBytes: 0,
    };
    endpoint.peers.set(session.key, peer);
    this.ctx.emitConn(sessionId, {
      protocol: 'udp',
      action: 'open',
      connId: session.key,
      peer: session.key,
      note: openNote,
    });
    return peer;
  }

  private finishDtlsSession(
    sessionId: string,
    endpoint: UdpEndpoint,
    session: DtlsSession,
    reason: string,
  ): void {
    if (session.closed) return;
    session.closed = true;
    if (endpoint.dtlsSessions.get(session.key) === session) {
      endpoint.dtlsSessions.delete(session.key);
    }
    const hadPeer = endpoint.peers.delete(session.key);
    if (endpoint.lastPeer === session.key) endpoint.lastPeer = null;
    if (hadPeer) {
      this.ctx.emitConn(sessionId, {
        protocol: 'udp',
        action: 'close',
        connId: session.key,
        peer: session.key,
        note: reason,
      });
    }
    try {
      void session.server.close().catch(() => undefined);
    } catch {
      /* 已经关闭 */
    }
  }

  private switchMode(sessionId: string, endpoint: UdpEndpoint, desired: boolean): void {
    const note = desired ? '切换为 DTLS' : '切换为 UDP';
    for (const session of [...endpoint.dtlsSessions.values()]) {
      this.finishDtlsSession(sessionId, endpoint, session, note);
    }
    // finishDtlsSession 已经移除了已连接的 DTLS 对端，这里剩下的是明文 UDP 来源
    for (const peer of [...endpoint.peers.values()]) {
      endpoint.peers.delete(peer.key);
      this.ctx.emitConn(sessionId, {
        protocol: 'udp',
        action: 'close',
        connId: peer.key,
        peer: peer.key,
        note,
      });
    }
    endpoint.lastPeer = null;
    endpoint.secure = desired;
    this.ctx.emit(sessionId, {
      protocol: 'udp',
      ts: Date.now(),
      dir: 'sys',
      peer: '-',
      dataB64: '',
      bytes: 0,
      note: `已切换为 ${desired ? 'DTLS' : 'UDP'}（端口 ${endpoint.port} 不变）`,
    });
  }

  configure(sessionId: string, config: EngineConfig): boolean {
    if (config.udpDtls !== undefined) {
      const desired = config.udpDtls;
      if (desired && !this.tlsAvailable) return false;
      const endpoint = this.endpoints.get(sessionId);
      const current = endpoint ? endpoint.secure : (this.tlsDesired.get(sessionId) ?? false);
      if (current !== desired) {
        this.tlsDesired.set(sessionId, desired);
        if (endpoint) this.switchMode(sessionId, endpoint, desired);
      }
    }
    return true;
  }

  config(sessionId: string): EndpointConfig | undefined {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return undefined;
    return {
      udpDtls: endpoint.secure,
      udpDtlsAvailable: this.tlsAvailable,
    };
  }

  async release(sessionId: string): Promise<void> {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return;
    this.endpoints.delete(sessionId);
    this.tlsDesired.delete(sessionId);
    clearInterval(endpoint.pruneTimer);

    for (const session of [...endpoint.dtlsSessions.values()]) {
      session.closed = true;
      try {
        void session.server.close().catch(() => undefined);
      } catch {
        /* 已经关闭 */
      }
    }
    endpoint.dtlsSessions.clear();

    for (const peer of endpoint.peers.values()) {
      this.ctx.emitConn(sessionId, {
        protocol: 'udp',
        action: 'close',
        connId: peer.key,
        peer: peer.key,
        note: '端口释放',
      });
    }
    endpoint.peers.clear();
    endpoint.lastPeer = null;

    await new Promise<void>((resolve) => {
      try {
        endpoint.socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
    this.pool.release(endpoint.port);
  }

  send(sessionId: string, data: Uint8Array, target?: SendTarget): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) throw new Error('UDP 端点未分配');

    const targets: Peer[] = [];
    if (target?.connId) {
      const peer = endpoint.peers.get(target.connId);
      if (!peer) throw new Error(`对端 ${target.connId} 不存在或已移除`);
      targets.push(peer);
    } else if (target?.broadcast) {
      targets.push(...endpoint.peers.values());
    } else if (endpoint.lastPeer) {
      const peer = endpoint.peers.get(endpoint.lastPeer);
      if (peer) targets.push(peer);
    }

    if (targets.length === 0) {
      throw new Error('没有可回复的对端：请先让设备发一条报文，或指定目标');
    }

    const ts = Date.now();
    const view = Buffer.from(data);
    for (const peer of targets) {
      if (endpoint.secure) {
        const session = endpoint.dtlsSessions.get(peer.key);
        if (!session || session.closed || !session.connected) {
          this.ctx.emit(sessionId, {
            protocol: 'udp',
            ts: Date.now(),
            dir: 'sys',
            peer: peer.key,
            connId: peer.key,
            dataB64: '',
            bytes: 0,
            note: '发送失败：DTLS 会话未建立或已关闭',
          });
          continue;
        }
        void session.server.send(view).then(
          () => {
            peer.txBytes += data.length;
            peer.lastSeen = Date.now();
            session.lastSeen = Date.now();
            endpoint.lastPeer = peer.key;
            this.ctx.emit(sessionId, {
              protocol: 'udp',
              ts,
              dir: 'out',
              peer: peer.key,
              connId: peer.key,
              dataB64: bytesToBase64(data),
              bytes: data.length,
              ...(target?.note ? { note: target.note } : {}),
            });
          },
          (err: unknown) => {
            this.ctx.emit(sessionId, {
              protocol: 'udp',
              ts: Date.now(),
              dir: 'sys',
              peer: peer.key,
              connId: peer.key,
              dataB64: '',
              bytes: 0,
              note: `发送失败：${errorMessage(err)}`,
            });
          },
        );
        continue;
      }

      endpoint.socket.send(view, peer.port, peer.host, (err) => {
        if (err) {
          this.ctx.emit(sessionId, {
            protocol: 'udp',
            ts: Date.now(),
            dir: 'sys',
            peer: peer.key,
            connId: peer.key,
            dataB64: '',
            bytes: 0,
            note: `发送失败：${err.message}`,
          });
          return;
        }
        peer.txBytes += data.length;
        peer.lastSeen = Date.now();
        endpoint.lastPeer = peer.key;
        this.ctx.emit(sessionId, {
          protocol: 'udp',
          ts,
          dir: 'out',
          peer: peer.key,
          connId: peer.key,
          dataB64: bytesToBase64(data),
          bytes: data.length,
          ...(target?.note ? { note: target.note } : {}),
        });
      });
    }
  }

  closeConn(sessionId: string, connId?: string): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return;
    if (connId && !endpoint.peers.has(connId)) {
      throw new Error(`对端 ${connId} 不存在或已移除`);
    }
    const keys = connId ? [connId] : [...endpoint.peers.keys()];
    for (const key of keys) {
      if (endpoint.secure) {
        const session = endpoint.dtlsSessions.get(key);
        if (session) {
          this.finishDtlsSession(sessionId, endpoint, session, '手动移除来源');
          continue;
        }
      }
      if (!endpoint.peers.delete(key)) continue;
      if (endpoint.lastPeer === key) endpoint.lastPeer = null;
      this.ctx.emitConn(sessionId, {
        protocol: 'udp',
        action: 'close',
        connId: key,
        peer: key,
        note: '手动移除来源',
      });
    }
  }

  conns(sessionId: string): ConnInfo[] {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return [];
    return [...endpoint.peers.values()]
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((p) => ({
        connId: p.key,
        peer: p.key,
        openedAt: p.lastSeen,
        lastSeen: p.lastSeen,
        rxBytes: p.rxBytes,
        txBytes: p.txBytes,
      }));
  }

  private prune(sessionId: string, endpoint: UdpEndpoint): void {
    const now = Date.now();
    const cutoff = now - PEER_IDLE_MS;
    for (const [key, peer] of endpoint.peers) {
      if (peer.lastSeen < cutoff) {
        endpoint.peers.delete(key);
        if (endpoint.lastPeer === key) endpoint.lastPeer = null;
        // 同步通知前端，否则「在线连接」列表里会一直挂着早就没消息的来源
        this.ctx.emitConn(sessionId, {
          protocol: 'udp',
          action: 'close',
          connId: key,
          peer: key,
          note: '对端空闲超时',
        });
      }
    }
    const pendingCutoff = now - DTLS_PENDING_TIMEOUT_MS;
    for (const [key, session] of [...endpoint.dtlsSessions]) {
      if (!session.connected && session.lastSeen < pendingCutoff) {
        session.closed = true;
        endpoint.dtlsSessions.delete(key);
        try {
          void session.server.close().catch(() => undefined);
        } catch {
          /* 已经关闭 */
        }
      }
    }
  }

  private describe(port: number, secure: boolean): EndpointInfo {
    return {
      protocol: 'udp',
      port,
      host: this.ctx.publicHost,
      address: `${secure ? 'dtls' : 'udp'}://${this.ctx.publicHost}:${port}`,
    };
  }
}
