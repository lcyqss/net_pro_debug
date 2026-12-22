import http, { validateHeaderName, validateHeaderValue } from 'node:http';
import https from 'node:https';
import {
  bytesToBase64,
  type ConnInfo,
  type EndpointInfo,
  type HttpMeta,
  type Protocol,
} from '@protobench/shared';
import { PortPool } from '../portPool.js';
import type {
  Engine,
  EngineConfig,
  EngineContext,
  EngineTls,
  HttpResponsePayload,
  SendTarget,
} from './types.js';
import { applyTlsUpdate } from './tls.js';

/** 默认的挂起请求超时（毫秒）；实际值由 ctx.httpTimeoutMs 决定。 */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** 单会话最大挂起请求数。 */
const MAX_PENDING = 20;

interface PendingRequest {
  reqId: string;
  /** 独立端口模式下的原生响应对象；路径 Token 入口下为空。 */
  res?: http.ServerResponse;
  /** 路径 Token 入口模式下回写响应的回调。 */
  externalRespond?: (payload: HttpResponsePayload) => void;
  peer: string;
  /** 「方法 路径」，页面刷新后靠它还原挂起列表。 */
  note: string;
  openedAt: number;
  rxBytes: number;
  timer: NodeJS.Timeout;
  settled: boolean;
}

export interface ExternalHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  peer: string;
  body: Uint8Array;
}

export interface ExternalHttpResult {
  accepted: boolean;
  status?: number;
  message?: string;
  reqId?: string;
}

interface HttpEndpoint {
  port: number;
  server: http.Server;
  pending: Map<string, PendingRequest>;
  counter: number;
  /** 当前监听的是不是 HTTPS。 */
  secure: boolean;
}

function formatPeer(address: string | undefined, port: number | undefined): string {
  if (!address) return 'unknown';
  return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
}

/** 请求头里允许原样回显的类型；其余统一转成字符串。 */
function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

/**
 * HTTP 引擎。
 *
 * 核心是「挂起请求」：收到请求后不立刻响应，而是把完整请求推给页面，
 * 等页面回写状态码/头/体；超时则自动回 504。
 *
 * 保真要点：
 * - 请求行、头、体原样展示，不改写；
 * - 响应头只写用户配置的内容，不偷偷注入 Server 之类；
 * - 不自动响应任何请求（自动响应规则在 M4 由规则引擎接管）。
 */
export class HttpEngine implements Engine {
  readonly protocol: Protocol = 'http';
  private readonly endpoints = new Map<string, HttpEndpoint>();
  /** 用户给该工作区选的 TLS 模式，端点还没分配时先记在这里。 */
  private readonly tlsDesired = new Map<string, boolean>();
  /** 每个会话的重绑队列，避免连续切换时并发建监听器。 */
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

  /** 累计的 TLS 握手失败次数。 */
  get tlsErrorCount(): number {
    return this.handshakeErrors;
  }

  /** 服务端是否具备启用 TLS 的条件（证书是否就绪）。 */
  get tlsAvailable(): boolean {
    return Boolean(this.ctx.tls?.key && this.ctx.tls.cert);
  }

  /** 热更新现有 HTTPS 端点的证书上下文。 */
  updateTls(material: EngineTls | null): void {
    applyTlsUpdate(this.endpoints.values(), material);
  }

  /**
   * 建监听器。明文用 http，HTTPS 用 https；两者的 request 处理完全一样。
   * `endpoint` 会被闭包捕获，所以必须是最终放进 map 的那个对象。
   */
  private createServer(sessionId: string, endpoint: HttpEndpoint, secure: boolean): http.Server {
    let server: http.Server;

    if (secure) {
      const material = this.ctx.tls!;
      const httpsServer = https.createServer({
        key: material.key,
        cert: material.cert,
        ...(material.ca ? { ca: material.ca } : {}),
        ...(material.requireClientCert ? { requestCert: true, rejectUnauthorized: true } : {}),
      });
      // 明文连到 HTTPS 端口、或客户端不信任自签证书时，这里能拿到原因
      httpsServer.on('tlsClientError', (err: Error, socket) => {
        this.handshakeErrors++;
        this.ctx.emit(sessionId, {
          protocol: 'http',
          ts: Date.now(),
          dir: 'sys',
          peer: formatPeer(socket.remoteAddress ?? undefined, socket.remotePort ?? undefined),
          dataB64: '',
          bytes: 0,
          note: `TLS 握手失败：${err.message}（设备可能发的是明文，或未信任该证书）`,
        });
      });
      server = httpsServer;
    } else {
      server = http.createServer();
    }

    // 挂起请求有上限，但空闲的 keep-alive 连接没有：不设硬上限的话
    // 一个客户端就能开几千条不说话的连接把内存堆起来
    server.maxConnections = 256;

    server.on('request', (req, res) => this.handle(sessionId, endpoint, req, res));

    server.on('clientError', (_err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });

    return server;
  }

  /**
   * 监听成功后再挂运行时错误监听。
   * 如果建 server 时就挂，端口池尝试已被占用的候选端口时会反复往会话日志里刷「监听错误」。
   */
  private attachErrorHandler(sessionId: string, server: http.Server): void {
    server.on('error', (err) => {
      this.ctx.emit(sessionId, {
        protocol: 'http',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `HTTP 监听错误：${err.message}`,
      });
    });
  }

  /** 关闭一个监听器，但最多等 timeoutMs，避免残留 keep-alive 连接把释放流程永远卡住。 */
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
        server.closeAllConnections?.();
      } catch {
        finish();
      }
    });
  }

  /** 在指定端口上监听，失败则 reject（端口池据此换下一个候选）。 */
  private listen(server: http.Server, port: number): Promise<void> {    return new Promise<void>((resolve, reject) => {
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

  /** 切协议时端口可能还没被系统释放，失败重试一次。 */
  private async listenWithRetry(server: http.Server, port: number): Promise<void> {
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
    let created: http.Server | null = null;

    // endpoint 先建出来（server 字段稍后回填），这样 createServer 里的闭包能拿到同一个对象
    const endpoint: HttpEndpoint = {
      port: 0,
      server: null as unknown as http.Server,
      pending: new Map(),
      counter: 0,
      secure,
    };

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

  /**
   * 切换 HTTP / HTTPS。
   *
   * 端口保持不变：先停掉旧监听（不再接受新连接，已建立的连接不受影响），
   * 立刻在同一端口上按新协议重新监听。
   *
   * 这里必须 await 重绑结果再返回：否则控制层会立刻把「目标状态」当成
   * 「实际状态」下发，页面显示已切换、端口其实还是明文。
   */
  async configure(sessionId: string, config: EngineConfig): Promise<boolean> {
    if (config.httpTls === undefined) return false;
    const desired = config.httpTls;
    if (desired && !this.tlsAvailable) return false;
    if ((this.tlsDesired.get(sessionId) ?? false) === desired) return true;
    this.tlsDesired.set(sessionId, desired);

    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return true; // 还没分配，下次 alloc 直接用新模式

    // 串行化：连着来两条 config 时不能并发重绑，否则会同时建出两个监听器。
    // 排队后「最后一次请求」决定最终状态，符合用户预期。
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

  private async rebind(sessionId: string, endpoint: HttpEndpoint, secure: boolean): Promise<boolean> {
    const previous = endpoint.server;
    // 注意：这里不能 await close() 的回调 —— 只要还有连接（含挂起的请求）没结束，
    // 回调就不会触发，新监听永远建不起来。close() 本身会立刻释放监听句柄。
    try {
      previous.close();
    } catch {
      /* 已经关了 */
    }
    previous.closeIdleConnections?.();

    const next = this.createServer(sessionId, endpoint, secure);
    try {
      await this.listenWithRetry(next, endpoint.port);
    } catch (err) {
      // 绑不上要回滚：旧监听已经 close 了，如果不把之前的协议重新监听起来，
      // 这个端口就成了「没有监听」的死端口，只能靠重新分配恢复。
      this.tlsDesired.set(sessionId, !secure);
      const rollback = this.createServer(sessionId, endpoint, !secure);
      try {
        await this.listenWithRetry(rollback, endpoint.port);
        this.attachErrorHandler(sessionId, rollback);
        endpoint.server = rollback;
        endpoint.secure = !secure;
      } catch {
        /* 回滚也失败，只能让用户重新分配 */
      }
      this.ctx.emit(sessionId, {
        protocol: 'http',
        ts: Date.now(),
        dir: 'sys',
        peer: '-',
        dataB64: '',
        bytes: 0,
        note: `切换 ${secure ? 'HTTPS' : 'HTTP'} 失败：${err instanceof Error ? err.message : String(err)}`,
      });
      return false;
    }

    this.attachErrorHandler(sessionId, next);
    endpoint.server = next;
    endpoint.secure = secure;
    this.ctx.emit(sessionId, {
      protocol: 'http',
      ts: Date.now(),
      dir: 'sys',
      peer: '-',
      dataB64: '',
      bytes: 0,
      note: `已切换为 ${secure ? 'HTTPS' : 'HTTP'}（端口 ${endpoint.port} 不变）`,
    });
    return true;
  }

  private handle(
    sessionId: string,
    endpoint: HttpEndpoint,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const peer = formatPeer(req.socket.remoteAddress, req.socket.remotePort);
    const ts = Date.now();

    // 超出挂起上限直接拒绝，避免请求堆积耗尽内存
    if (endpoint.pending.size >= MAX_PENDING) {
      res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`同时挂起的请求超过上限（${MAX_PENDING}）\n`);
      this.ctx.emit(sessionId, {
        protocol: 'http',
        ts,
        dir: 'sys',
        peer,
        dataB64: '',
        bytes: 0,
        note: `拒绝 ${req.method} ${req.url}：挂起请求已达 ${MAX_PENDING} 个`,
      });
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let overflowed = false;

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > this.ctx.maxMessageBytes) {
        if (!overflowed) {
          overflowed = true;
          res.writeHead(413, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('请求体超过大小上限\n');
        }
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', () => {
      /* 客户端中断，交给 close 处理 */
    });

    req.on('end', () => {
      if (overflowed) return;

      const body = Buffer.concat(chunks);
      const reqId = `r${++endpoint.counter}`;
      const meta: HttpMeta = {
        kind: 'request',
        reqId,
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: normalizeHeaders(req.headers),
      };

      this.ctx.emit(sessionId, {
        protocol: 'http',
        ts,
        dir: 'in',
        peer,
        connId: reqId,
        dataB64: bytesToBase64(body),
        bytes: body.length,
        note: `${meta.method} ${meta.url}`,
        http: meta,
      });

      // 用一个「连接」表示挂起的请求，页面可直接复用连接列表做选择
      this.ctx.emitConn(sessionId, {
        protocol: 'http',
        action: 'open',
        connId: reqId,
        peer,
        note: `${meta.method} ${meta.url}`,
      });

      const entry: PendingRequest = {
        reqId,
        res,
        peer,
        note: `${meta.method} ${meta.url}`,
        openedAt: ts,
        rxBytes: body.length,
        settled: false,
        timer: setTimeout(() => {
          if (entry.settled) return;
          entry.settled = true;
          endpoint.pending.delete(reqId);
          this.sendRawResponse(
            entry,
            504,
            { 'Content-Type': 'text/plain; charset=utf-8' },
            `等待页面响应超时（${Math.round(this.ctx.httpTimeoutMs / 1000)} 秒）\n`,
          );
          this.ctx.emit(sessionId, {
            protocol: 'http',
            ts: Date.now(),
            dir: 'sys',
            peer,
            connId: reqId,
            dataB64: '',
            bytes: 0,
            note: `${Math.round(this.ctx.httpTimeoutMs / 1000)} 秒内没有响应，已回 504：${meta.method} ${meta.url}（可在「规则」里配置自动响应，或用 HTTP_REQUEST_TIMEOUT 调长超时）`,
          });
          this.ctx.emitConn(sessionId, {
            protocol: 'http',
            action: 'close',
            connId: reqId,
            peer,
            note: '超时',
          });
        }, this.ctx.httpTimeoutMs),
      };
      entry.timer.unref();
      endpoint.pending.set(reqId, entry);

      res.on('close', () => {
        if (entry.settled) return;
        entry.settled = true;
        clearTimeout(entry.timer);
        endpoint.pending.delete(reqId);
        this.ctx.emitConn(sessionId, {
          protocol: 'http',
          action: 'close',
          connId: reqId,
          peer,
          note: '客户端断开',
        });
      });
    });
  }

  respond(sessionId: string, reqId: string, payload: HttpResponsePayload): boolean {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return false;
    const entry = endpoint.pending.get(reqId);
    if (!entry || entry.settled) return false;

    // 先校验响应头，避免写到一半抛出异常后连接既没正常结束也没报错，客户端一直挂着
    const headerError = this.validateHeaders(payload.headers);
    if (headerError) {
      this.failPending(sessionId, endpoint, entry, `响应头非法：${headerError}`);
      return false;
    }

    entry.settled = true;
    clearTimeout(entry.timer);
    endpoint.pending.delete(reqId);

    const body = Buffer.from(payload.body);
    try {
      if (entry.res) {
        if (payload.headers) {
          for (const [key, value] of Object.entries(payload.headers)) {
            if (!key.trim()) continue;
            entry.res.setHeader(key, value);
          }
        }
        entry.res.writeHead(payload.status);
        entry.res.end(body);
      } else {
        entry.externalRespond?.({
          status: payload.status,
          ...(payload.headers ? { headers: payload.headers } : {}),
          body,
        });
      }
    } catch (err) {
      this.ctx.emit(sessionId, {
        protocol: 'http',
        ts: Date.now(),
        dir: 'sys',
        peer: entry.peer,
        connId: reqId,
        dataB64: '',
        bytes: 0,
        note: `回写响应失败：${err instanceof Error ? err.message : String(err)}`,
      });
      this.abortResponse(entry);
      this.emitPendingClosed(sessionId, entry, '回写失败');
      return false;
    }

    this.ctx.emit(sessionId, {
      protocol: 'http',
      ts: Date.now(),
      dir: 'out',
      peer: entry.peer,
      connId: reqId,
      dataB64: bytesToBase64(body),
      bytes: body.length,
      note: `HTTP ${payload.status}`,
      http: {
        kind: 'response',
        reqId,
        status: payload.status,
        headers: payload.headers,
      },
    });

    this.emitPendingClosed(sessionId, entry, '已响应');

    return true;
  }

  private validateHeaders(headers: Record<string, string> | undefined): string | null {
    if (!headers) return null;
    for (const [rawName, value] of Object.entries(headers)) {
      const name = rawName.trim();
      if (!name) continue;
      try {
        validateHeaderName(name);
        validateHeaderValue(name, value);
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    return null;
  }

  private emitPendingClosed(sessionId: string, entry: PendingRequest, note: string): void {
    this.ctx.emitConn(sessionId, {
      protocol: 'http',
      action: 'close',
      connId: entry.reqId,
      peer: entry.peer,
      note,
    });
  }

  /** 统一把响应写到独立端口或路径入口；出错时吞掉，由调用方决定是否记录事件。 */
  private sendRawResponse(
    entry: PendingRequest,
    status: number,
    headers: Record<string, string> | undefined,
    body: Uint8Array | string,
  ): void {
    if (entry.res) {
      const res = entry.res;
      try {
        if (!res.headersSent) {
          if (headers) {
            for (const [key, value] of Object.entries(headers)) {
              if (!key.trim()) continue;
              res.setHeader(key, value);
            }
          }
          res.writeHead(status);
        }
        if (!res.writableEnded) res.end(body);
      } catch {
        /* 连接已断 */
      }
      return;
    }
    try {
      entry.externalRespond?.({
        status,
        ...(headers ? { headers } : {}),
        body: typeof body === 'string' ? Buffer.from(body) : Buffer.from(body),
      });
    } catch {
      /* 对端已断开 */
    }
  }

  /** 结束一个无法正常回写的响应：能写 500 就写 500，否则直接断开，绝不留下半开连接。 */
  private abortResponse(entry: PendingRequest): void {
    if (!entry.res) {
      this.sendRawResponse(
        entry,
        500,
        { 'Content-Type': 'text/plain; charset=utf-8' },
        '服务端回写响应失败\n',
      );
      return;
    }
    try {
      if (!entry.res.headersSent) {
        entry.res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        entry.res.end('服务端回写响应失败\n');
      } else if (!entry.res.writableEnded) {
        entry.res.end();
      }
    } catch {
      /* 头已发送或连接已断 */
    }
    try {
      entry.res.destroy();
    } catch {
      /* 已断开 */
    }
  }

  /** 响应头非法：以 500 结束该请求并记录错误，不发半截响应。 */
  private failPending(
    sessionId: string,
    endpoint: HttpEndpoint,
    entry: PendingRequest,
    reason: string,
  ): void {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    endpoint.pending.delete(entry.reqId);
    // 原 close 监听看到 entry.settled 已为 true 会直接返回，不会重复发事件
    this.sendRawResponse(
      entry,
      500,
      { 'Content-Type': 'text/plain; charset=utf-8' },
      `服务端回写响应失败：${reason}\n`,
    );
    this.ctx.emit(sessionId, {
      protocol: 'http',
      ts: Date.now(),
      dir: 'sys',
      peer: entry.peer,
      connId: entry.reqId,
      dataB64: '',
      bytes: 0,
      note: `回写响应失败：${reason}`,
    });
    this.emitPendingClosed(sessionId, entry, '回写失败');
  }

  async release(sessionId: string): Promise<void> {
    this.tlsDesired.delete(sessionId);
    // 等可能正在进行的切换完成，否则它可能在释放后又把监听器建起来
    const rebinding = this.rebindChain.get(sessionId);
    this.rebindChain.delete(sessionId);
    if (rebinding) await rebinding.catch(() => false);
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return;
    this.endpoints.delete(sessionId);

    for (const entry of endpoint.pending.values()) {
      entry.settled = true;
      clearTimeout(entry.timer);
      this.sendRawResponse(
        entry,
        503,
        { 'Content-Type': 'text/plain; charset=utf-8' },
        '调试端点已释放或正在重新分配，请刷新页面查看最新端口\n',
      );
      this.ctx.emitConn(sessionId, {
        protocol: 'http',
        action: 'close',
        connId: entry.reqId,
        peer: entry.peer,
        note: '端口释放',
      });
    }
    endpoint.pending.clear();

    await this.closeServer(endpoint.server);
    this.pool.release(endpoint.port);
  }

  /** 路径 Token 入口（443 网关）转发进来的 HTTP 请求，与独立端口模式共用挂起队列。 */
  handleExternalRequest(
    sessionId: string,
    request: ExternalHttpRequest,
    responder: (payload: HttpResponsePayload) => void,
  ): ExternalHttpResult {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) {
      return {
        accepted: false,
        status: 503,
        message: 'HTTP 端点尚未分配，请先在控制台打开 HTTP 标签并等待分配完成',
      };
    }
    const ts = Date.now();
    if (endpoint.pending.size >= MAX_PENDING) {
      this.ctx.emit(sessionId, {
        protocol: 'http',
        ts,
        dir: 'sys',
        peer: request.peer,
        dataB64: '',
        bytes: 0,
        note: `拒绝 ${request.method} ${request.url}：挂起请求已达 ${MAX_PENDING} 个`,
      });
      return {
        accepted: false,
        status: 429,
        message: `同时挂起的请求超过上限（${MAX_PENDING}）`,
      };
    }
    const body = Buffer.from(request.body);
    const reqId = `r${++endpoint.counter}`;
    const meta: HttpMeta = {
      kind: 'request',
      reqId,
      method: request.method,
      url: request.url,
      headers: request.headers,
    };
    this.ctx.emit(sessionId, {
      protocol: 'http',
      ts,
      dir: 'in',
      peer: request.peer,
      connId: reqId,
      dataB64: bytesToBase64(body),
      bytes: body.length,
      note: `${meta.method} ${meta.url}`,
      http: meta,
    });
    this.ctx.emitConn(sessionId, {
      protocol: 'http',
      action: 'open',
      connId: reqId,
      peer: request.peer,
      note: `${meta.method} ${meta.url}`,
    });

    const entry: PendingRequest = {
      reqId,
      externalRespond: responder,
      peer: request.peer,
      note: `${meta.method} ${meta.url}`,
      openedAt: ts,
      rxBytes: body.length,
      settled: false,
      timer: setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        endpoint.pending.delete(reqId);
        this.sendRawResponse(
          entry,
          504,
          { 'Content-Type': 'text/plain; charset=utf-8' },
          `等待页面响应超时（${Math.round(this.ctx.httpTimeoutMs / 1000)} 秒）\n`,
        );
        this.ctx.emit(sessionId, {
          protocol: 'http',
          ts: Date.now(),
          dir: 'sys',
          peer: entry.peer,
          connId: reqId,
          dataB64: '',
          bytes: 0,
          note: `${Math.round(this.ctx.httpTimeoutMs / 1000)} 秒内没有响应，已回 504：${meta.method} ${meta.url}`,
        });
        this.ctx.emitConn(sessionId, {
          protocol: 'http',
          action: 'close',
          connId: reqId,
          peer: entry.peer,
          note: '超时',
        });
      }, this.ctx.httpTimeoutMs),
    };
    entry.timer.unref();
    endpoint.pending.set(reqId, entry);
    return { accepted: true, reqId };
  }

  /** 路径入口的客户端提前断开时，取消对应的挂起请求。 */
  cancelExternalRequest(sessionId: string, reqId: string): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return;
    const entry = endpoint.pending.get(reqId);
    if (!entry || entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    endpoint.pending.delete(reqId);
    this.ctx.emitConn(sessionId, {
      protocol: 'http',
      action: 'close',
      connId: reqId,
      peer: entry.peer,
      note: '客户端断开',
    });
  }

  send(): void {
    throw new Error('HTTP 端点请使用 http.respond 回写响应');
  }

  closeConn(sessionId: string, connId?: string): void {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return;
    if (connId && !endpoint.pending.has(connId)) {
      throw new Error(`挂起请求 ${connId} 不存在或已结束`);
    }
    const targets = connId
      ? [endpoint.pending.get(connId)!]
      : [...endpoint.pending.values()];

    for (const entry of targets) {
      if (entry.settled) continue;
      entry.settled = true;
      clearTimeout(entry.timer);
      endpoint.pending.delete(entry.reqId);
      this.sendRawResponse(
        entry,
        503,
        { 'Content-Type': 'text/plain; charset=utf-8' },
        '请求被手动放弃\n',
      );
      this.ctx.emitConn(sessionId, {
        protocol: 'http',
        action: 'close',
        connId: entry.reqId,
        peer: entry.peer,
        note: '手动放弃',
      });
    }
  }

  conns(sessionId: string): ConnInfo[] {
    const endpoint = this.endpoints.get(sessionId);
    if (!endpoint) return [];
    return [...endpoint.pending.values()]
      .sort((a, b) => b.openedAt - a.openedAt)
      .map((entry) => ({
        connId: entry.reqId,
        peer: entry.peer,
        openedAt: entry.openedAt,
        lastSeen: Date.now(),
        rxBytes: entry.rxBytes,
        txBytes: 0,
        note: entry.note,
      }));
  }

  private describe(port: number, secure: boolean): EndpointInfo {
    const scheme = secure ? 'https' : 'http';
    return {
      protocol: 'http',
      port,
      host: this.ctx.publicHost,
      address: `${scheme}://${this.ctx.publicHost}:${port}`,
    };
  }

  /** 下发给页面的当前配置。 */
  config(sessionId: string): import('@protobench/shared').EndpointConfig {
    const endpoint = this.endpoints.get(sessionId);
    // 以实际监听器的状态为准（configure 会等重绑完成再返回），
    // 还没分配时退回用户选的目标状态
    return {
      httpTls: endpoint ? endpoint.secure : (this.tlsDesired.get(sessionId) ?? false),
      httpTlsAvailable: this.tlsAvailable,
    };
  }
}

/** 供控制层提示用。 */
export const HTTP_REQUEST_TIMEOUT_MS = DEFAULT_REQUEST_TIMEOUT_MS;
export const HTTP_MAX_PENDING = MAX_PENDING;
