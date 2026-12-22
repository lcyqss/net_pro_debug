import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import mqtt from 'mqtt';
import WebSocket from 'ws';
import {
  base64ToBytes,
  bytesToBase64,
  hexToBytes,
  textToBytes,
  type ClientProbeReply,
  type ClientProbeRequest,
  type ClientProbeResult,
  type Protocol,
} from '@protobench/shared';
import type { Workspace, WorkspaceManager } from '@protobench/core';

export interface ClientTlsMaterial {
  cert?: string;
  key?: string;
  ca?: string;
}

export interface ClientProbeOptions {
  maxMessageBytes: number;
  /** 服务端配置的客户端证书 / 自定义 CA，用于对外 TLS 连接。 */
  clientTls?: ClientTlsMaterial;
}

function clientTlsOptions(material?: ClientTlsMaterial): ClientTlsMaterial {
  const out: ClientTlsMaterial = {};
  if (material?.ca) out.ca = material.ca;
  if (material?.cert && material?.key) {
    out.cert = material.cert;
    out.key = material.key;
  }
  return out;
}

function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function formatPeer(address: string, port: number | string): string {
  return address.includes(':') && !address.startsWith('[')
    ? `[${address}]:${port}`
    : `${address}:${port}`;
}

function payloadBytes(request: ClientProbeRequest): Uint8Array {
  const count = [request.dataB64, request.dataText, request.dataHex].filter(
    (value) => value !== undefined,
  ).length;
  if (count > 1) throw new Error('只能指定 dataB64 / dataText / dataHex 之一');
  if (request.dataB64 !== undefined) return base64ToBytes(request.dataB64);
  if (request.dataText !== undefined) return textToBytes(request.dataText);
  if (request.dataHex !== undefined) return hexToBytes(request.dataHex);
  return new Uint8Array(0);
}

function requireEndpoint(request: ClientProbeRequest): { host: string; port: number } {
  const host = request.host?.trim();
  if (!host) throw new Error('缺少目标主机（host）');
  if (/\s/.test(host)) throw new Error('目标主机包含非法空白字符');
  if (!request.port) throw new Error('缺少目标端口（port）');
  return { host, port: request.port };
}

function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(raw)) out[key] = value;
  return out;
}

function probeUdp(
  request: ClientProbeRequest,
  host: string,
  port: number,
  payload: Uint8Array,
  timeoutMs: number,
): Promise<{ replies: ClientProbeReply[]; peer: string }> {
  return new Promise((resolve, reject) => {
    const target = formatPeer(host, port);
    const socket = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    const replies: ClientProbeReply[] = [];
    let idleTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(failTimer);
      if (idleTimer) clearTimeout(idleTimer);
      try {
        socket.close();
      } catch {
        /* 已关闭 */
      }
      if (err) reject(err);
      else resolve({ replies, peer: target });
    };
    const failTimer = setTimeout(() => {
      finish(new Error(`等待 UDP 回复超时（${timeoutMs} ms）`));
    }, timeoutMs);
    socket.on('error', (err) => finish(err));
    socket.on('message', (msg, rinfo) => {
      replies.push({
        ts: Date.now(),
        peer: formatPeer(rinfo.address, rinfo.port),
        dataB64: bytesToBase64(msg),
        bytes: msg.length,
      });
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(), 150);
    });
    socket.bind(0, () => {
      socket.send(Buffer.from(payload), port, host, (err) => {
        if (err) finish(err);
      });
    });
  });
}

function probeStream(
  request: ClientProbeRequest,
  host: string,
  port: number,
  payload: Uint8Array,
  timeoutMs: number,
  clientTls?: ClientTlsMaterial,
): Promise<{ replies: ClientProbeReply[]; peer: string }> {
  return new Promise((resolve, reject) => {
    const target = formatPeer(host, port);
    const useTls = request.tls === true;
    const socket = useTls
      ? tls.connect({
          host,
          port,
          rejectUnauthorized: request.insecure === false,
          ...clientTlsOptions(clientTls),
        })
      : net.createConnection({ host, port });
    const replies: ClientProbeReply[] = [];
    let idleTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(failTimer);
      if (idleTimer) clearTimeout(idleTimer);
      socket.destroy();
      if (err) reject(err);
      else resolve({ replies, peer: target });
    };
    const failTimer = setTimeout(() => {
      finish(new Error(`等待 ${useTls ? 'TLS' : 'TCP'} 回复超时（${timeoutMs} ms）`));
    }, timeoutMs);
    socket.setNoDelay?.(true);
    const onConnect = (): void => {
      if (payload.length > 0) socket.write(Buffer.from(payload));
    };
    socket.once(useTls ? 'secureConnect' : 'connect', onConnect);
    socket.on('data', (chunk: Buffer) => {
      replies.push({
        ts: Date.now(),
        peer: target,
        dataB64: bytesToBase64(chunk),
        bytes: chunk.length,
      });
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(), 150);
    });
    socket.on('error', (err) => finish(err));
    socket.on('close', () => {
      if (settled) return;
      if (replies.length > 0) finish();
      else finish(new Error('连接已关闭，未收到数据'));
    });
  });
}

function probeWebSocket(
  request: ClientProbeRequest,
  host: string,
  port: number,
  payload: Uint8Array,
  timeoutMs: number,
  clientTls?: ClientTlsMaterial,
): Promise<{ replies: ClientProbeReply[]; peer: string }> {
  return new Promise((resolve, reject) => {
    const base =
      request.url?.trim() ||
      `${request.tls ? 'wss' : 'ws'}://${formatHost(host)}:${port}${request.path?.trim() || '/'}`;
    if (!/^wss?:\/\//i.test(base)) {
      reject(new Error('WebSocket 地址必须以 ws:// 或 wss:// 开头'));
      return;
    }
    const ws = new WebSocket(base, {
      ...(request.headers ? { headers: request.headers } : {}),
      rejectUnauthorized: request.insecure === false,
      ...clientTlsOptions(clientTls),
    });
    const replies: ClientProbeReply[] = [];
    let idleTimer: NodeJS.Timeout | undefined;
    let settled = false;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(failTimer);
      if (idleTimer) clearTimeout(idleTimer);
      try {
        ws.terminate();
      } catch {
        /* 已断开 */
      }
      if (err) reject(err);
      else resolve({ replies, peer: base });
    };
    const failTimer = setTimeout(() => {
      finish(new Error(`等待 WebSocket 消息超时（${timeoutMs} ms）`));
    }, timeoutMs);
    ws.on('open', () => {
      ws.send(Buffer.from(payload), { binary: request.binary ?? true }, (err) => {
        if (err) finish(err);
      });
    });
    ws.on('message', (data, isBinary) => {
      const buf = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data as ArrayBuffer);
      replies.push({
        ts: Date.now(),
        peer: base,
        dataB64: bytesToBase64(buf),
        bytes: buf.length,
        note: isBinary ? '二进制帧' : '文本帧',
      });
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finish(), 150);
    });
    ws.on('error', (err) => finish(err));
    ws.on('close', (code) => {
      if (settled) return;
      if (replies.length > 0) finish();
      else finish(new Error(`WebSocket 已关闭（${code}），未收到消息`));
    });
  });
}

async function probeMqtt(
  request: ClientProbeRequest,
  host: string,
  port: number,
  payload: Uint8Array,
  timeoutMs: number,
  clientTls?: ClientTlsMaterial,
): Promise<{ replies: ClientProbeReply[]; peer: string }> {
  const topic = request.topic?.trim() || '';
  const subscribeTopic = request.subscribeTopic?.trim() || '';
  if (!topic && !subscribeTopic) throw new Error('MQTT 客户端模式至少需要 topic 或 subscribeTopic');
  const peer = formatPeer(host, port);
  const url = `${request.tls ? 'mqtts' : 'mqtt'}://${formatHost(host)}:${port}`;
  const client = mqtt.connect(url, {
    reconnectPeriod: 0,
    connectTimeout: timeoutMs,
    clientId: `netdebug-client-${randomBytes(4).toString('hex')}`,
    rejectUnauthorized: request.insecure === false,
    ...clientTlsOptions(clientTls),
    ...(request.username ? { username: request.username } : {}),
    ...(request.password !== undefined ? { password: request.password } : {}),
  });
  const replies: ClientProbeReply[] = [];
  let onMessage: ((receivedTopic: string, message: Buffer) => void) | null = null;
  let idleTimer: NodeJS.Timeout | undefined;
  let overallTimer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MQTT 连接超时（${timeoutMs} ms）`)), timeoutMs);
      client.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      client.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    let waitMessages: Promise<void> | null = null;
    let resolveMessages: (() => void) | null = null;
    const finishWait = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      if (overallTimer) clearTimeout(overallTimer);
      if (onMessage) client.off('message', onMessage);
      onMessage = null;
      resolveMessages?.();
      resolveMessages = null;
    };
    if (subscribeTopic) {
      onMessage = (receivedTopic: string, message: Buffer) => {
        const buf = Buffer.from(message);
        replies.push({
          ts: Date.now(),
          peer: receivedTopic,
          topic: receivedTopic,
          dataB64: bytesToBase64(buf),
          bytes: buf.length,
        });
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(finishWait, 200);
      };
      client.on('message', onMessage);
      waitMessages = new Promise<void>((resolve) => {
        resolveMessages = resolve;
      });
      overallTimer = setTimeout(finishWait, timeoutMs);
      await client.subscribeAsync(subscribeTopic, {
        qos: Math.min(2, Math.max(0, request.qos ?? 0)) as 0 | 1 | 2,
      });
    }

    if (topic) {
      const qos = Math.min(2, Math.max(0, request.qos ?? 2)) as 0 | 1 | 2;
      await new Promise<void>((resolve, reject) => {
        client.publish(
          topic,
          Buffer.from(payload),
          { qos, retain: request.retain ?? false },
          (err?: Error) => (err ? reject(err) : resolve()),
        );
      });
    }

    if (waitMessages) await waitMessages;
    return { replies, peer };
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (overallTimer) clearTimeout(overallTimer);
    if (onMessage) client.off('message', onMessage);
    try {
      client.end(true);
    } catch {
      /* 已断开 */
    }
  }
}

async function probeHttp(
  manager: WorkspaceManager,
  session: Workspace,
  request: ClientProbeRequest,
  payload: Uint8Array,
  timeoutMs: number,
  options: ClientProbeOptions,
): Promise<{ replies: ClientProbeReply[]; peer: string; http: NonNullable<ClientProbeResult['http']> }> {
  const urlText = request.url?.trim();
  if (!urlText) throw new Error('HTTP 客户端模式需要填写完整 URL');
  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch {
    throw new Error(`URL 不合法：${urlText}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('HTTP URL 必须以 http:// 或 https:// 开头');
  }
  const method = (request.method?.trim() || 'GET').toUpperCase();
  const headers: Record<string, string> = { ...(request.headers ?? {}) };
  if (
    payload.length > 0 &&
    !Object.keys(headers).some((key) => key.toLowerCase() === 'content-length')
  ) {
    headers['Content-Length'] = String(payload.length);
  }
  const reqId = `cli${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  manager.recordExternal(session, {
    protocol: 'http',
    ts: Date.now(),
    dir: 'out',
    peer: parsed.host,
    connId: reqId,
    dataB64: bytesToBase64(payload),
    bytes: payload.length,
    note: `${method} ${urlText}`,
    http: {
      kind: 'request',
      reqId,
      method,
      url: urlText,
      headers: Object.fromEntries(Object.entries(headers)),
    },
  });

  return new Promise((resolve, reject) => {
    const lib = parsed.protocol === 'https:' ? https : http;
    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
        ...(parsed.protocol === 'https:'
          ? {
              rejectUnauthorized: request.insecure === false,
              ...clientTlsOptions(options.clientTls),
            }
          : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let overflowed = false;
        res.on('data', (chunk: Buffer) => {
          if (overflowed) return;
          size += chunk.length;
          if (size > options.maxMessageBytes) {
            overflowed = true;
            res.destroy(new Error(`响应体超过 ${options.maxMessageBytes} 字节上限`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => reject(err));
        res.on('end', () => {
          if (overflowed) return;
          const body = Buffer.concat(chunks);
          const status = res.statusCode ?? 0;
          const resHeaders = normalizeHeaders(res.headers);
          const reply: ClientProbeReply = {
            ts: Date.now(),
            peer: parsed.host,
            dataB64: bytesToBase64(body),
            bytes: body.length,
            note: `HTTP ${status}`,
          };
          manager.recordExternal(session, {
            protocol: 'http',
            ts: reply.ts,
            dir: 'in',
            peer: parsed.host,
            connId: reqId,
            dataB64: reply.dataB64,
            bytes: reply.bytes,
            note: `${method} ${urlText} → HTTP ${status}`,
            http: {
              kind: 'response',
              reqId,
              status,
              headers: resHeaders,
            },
          });
          resolve({
            replies: [reply],
            peer: parsed.host,
            http: { status, headers: resHeaders, method, url: urlText },
          });
        });
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP 请求超时（${timeoutMs} ms）`));
    });
    req.on('error', (err) => reject(err));
    if (payload.length > 0) req.write(Buffer.from(payload));
    req.end();
  });
}

export async function runClientProbe(
  manager: WorkspaceManager,
  session: Workspace,
  request: ClientProbeRequest,
  options: ClientProbeOptions,
): Promise<ClientProbeResult> {
  const startedAt = Date.now();
  const protocol: Protocol = request.protocol;
  const timeoutMs = request.timeoutMs ?? 2000;
  let target = request.url?.trim() || (request.host ? `${formatHost(request.host)}:${request.port ?? '?'}` : '-');
  try {
    const payload = payloadBytes(request);
    if (payload.length > options.maxMessageBytes) {
      throw new Error(`报文超过 ${options.maxMessageBytes} 字节上限`);
    }

    if (protocol === 'http') {
      const result = await probeHttp(manager, session, request, payload, timeoutMs, options);
      target = request.url!.trim();
      return {
        ok: true,
        protocol,
        target,
        elapsedMs: Date.now() - startedAt,
        replies: result.replies,
        http: result.http,
      };
    }

    let host = '';
    let port = 0;
    const wsUrl = protocol === 'ws' ? request.url?.trim() : undefined;
    if (wsUrl) {
      if (!/^wss?:\/\//i.test(wsUrl)) {
        throw new Error('WebSocket 地址必须以 ws:// 或 wss:// 开头');
      }
      target = wsUrl;
    } else {
      const endpoint = requireEndpoint(request);
      host = endpoint.host;
      port = endpoint.port;
      target = formatPeer(host, port);
    }
    const outNote =
      protocol === 'mqtt'
        ? `客户端${request.topic ? `发布 ${request.topic}` : ''}${request.subscribeTopic ? ` / 订阅 ${request.subscribeTopic}` : ''}`
        : `客户端发送（${protocol.toUpperCase()}）`;
    manager.recordExternal(session, {
      protocol,
      ts: startedAt,
      dir: 'out',
      peer: target,
      connId: 'client',
      dataB64: bytesToBase64(payload),
      bytes: payload.length,
      note: outNote,
      ...(protocol === 'mqtt' && request.topic ? { topic: request.topic } : {}),
    });

    let inner: { replies: ClientProbeReply[]; peer: string };
    const clientTls = options.clientTls;
    if (protocol === 'udp') inner = await probeUdp(request, host, port, payload, timeoutMs);
    else if (protocol === 'tcp') inner = await probeStream(request, host, port, payload, timeoutMs, clientTls);
    else if (protocol === 'ws') inner = await probeWebSocket(request, host, port, payload, timeoutMs, clientTls);
    else if (protocol === 'mqtt') inner = await probeMqtt(request, host, port, payload, timeoutMs, clientTls);
    else throw new Error(`不支持的协议 ${protocol}`);

    for (const reply of inner.replies) {
      manager.recordExternal(session, {
        protocol,
        ts: reply.ts,
        dir: 'in',
        peer: reply.peer,
        connId: 'client',
        dataB64: reply.dataB64,
        bytes: reply.bytes,
        note: reply.note ?? '客户端收到',
        ...(reply.topic ? { topic: reply.topic } : {}),
      });
    }
    return {
      ok: true,
      protocol,
      target,
      elapsedMs: Date.now() - startedAt,
      replies: inner.replies,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    manager.recordExternal(session, {
      protocol,
      ts: Date.now(),
      dir: 'sys',
      peer: target || '-',
      connId: 'client',
      dataB64: '',
      bytes: 0,
      note: `客户端探测失败：${message}`,
    });
    return {
      ok: false,
      protocol,
      target,
      elapsedMs: Date.now() - startedAt,
      replies: [],
      error: message,
    };
  }
}
