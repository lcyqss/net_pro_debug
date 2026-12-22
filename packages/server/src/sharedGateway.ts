import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebSocketServer } from 'ws';
import type { WorkspaceManager } from '@protobench/core';
import type { AppConfig } from './config.js';

export interface SharedGateway {
  host: string;
  port: number;
  close(): Promise<void>;
}

function pathParts(rawUrl: string | undefined): string[] {
  if (!rawUrl) return [];
  try {
    const pathname = new URL(rawUrl, 'http://localhost').pathname;
    return pathname.split('/').map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  } catch {
    return [];
  }
}

function tokenFromUrl(rawUrl: string | undefined): string | null {
  const parts = pathParts(rawUrl);
  if (parts[1] !== 's' || !parts[2]) return null;
  return parts[2];
}

/** `wss://host/s/<token>/mqtt` 走 MQTT over WebSocket，其余 `wss://host/s/<token>` 走 WebSocket 端点。 */
function isMqttUpgradePath(rawUrl: string | undefined): boolean {
  const parts = pathParts(rawUrl);
  return parts[1] === 's' && Boolean(parts[2]) && parts[3] === 'mqtt';
}

function formatSocketPeer(address: string | undefined, port: number | undefined): string {
  if (!address) return 'unknown';
  return address.includes(':') ? `[${address}]:${port ?? '?'}` : `${address}:${port ?? '?'}`;
}

/** 通过 Caddy 反代时拿真实设备 IP；X-Forwarded-For 是 Caddy 追加的。 */
function resolvePeer(req: IncomingMessage): string {
  const forwarded = req.headers['x-forwarded-for'];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  if (raw) {
    const first = raw.split(',')[0]?.trim();
    if (first) return first.includes(':') ? `[${first}]:443` : `${first}:443`;
  }
  return formatSocketPeer(req.socket.remoteAddress, req.socket.remotePort);
}

function writeText(
  res: ServerResponse,
  status: number,
  text: string,
  headers?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...(headers ?? {}) });
    res.end(text);
  } catch {
    /* 连接已断 */
  }
}

function rejectUpgrade(socket: import('node:stream').Duplex, status: number, text: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? 'Error'}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}`,
    );
  } catch {
    /* 已断 */
  }
  try {
    socket.destroy();
  } catch {
    /* ignore */
  }
}

function handleHttpRequest(
  manager: WorkspaceManager,
  config: AppConfig,
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const token = tokenFromUrl(req.url);
  if (!token) {
    writeText(res, 404, '未找到调试入口，请使用 /s/<token>/... 路径\n');
    return;
  }
  const workspace = manager.findByToken(token);
  if (!workspace) {
    writeText(res, 404, '调试入口不存在或工作区已失效，请刷新控制台页面获取最新地址\n');
    return;
  }
  if (!workspace.endpoints.has('http')) {
    writeText(res, 503, 'HTTP 端点尚未分配，请先在控制台打开 HTTP 标签并等待分配完成\n');
    return;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let overflowed = false;
  req.on('data', (chunk: Buffer) => {
    if (overflowed) return;
    total += chunk.length;
    if (total > config.maxMessageBytes) {
      overflowed = true;
      writeText(res, 413, '请求体超过大小上限\n');
      return;
    }
    chunks.push(chunk);
  });
  req.on('error', () => {
    /* 客户端中断，交给 close 处理 */
  });
  req.on('end', () => {
    if (overflowed) return;
    if (res.writableEnded || res.destroyed) return;
    const body = Buffer.concat(chunks);
    const handled = manager.handleExternalHttp(
      workspace,
      {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        peer: resolvePeer(req),
        body,
      },
      (payload) => {
        if (res.writableEnded || res.destroyed) return;
        try {
          if (payload.headers) {
            for (const [key, value] of Object.entries(payload.headers)) {
              if (!key.trim()) continue;
              res.setHeader(key, value);
            }
          }
          res.writeHead(payload.status);
          res.end(Buffer.from(payload.body));
        } catch {
          try {
            res.destroy();
          } catch {
            /* 已断 */
          }
        }
      },
    );
    if (!handled.accepted) {
      writeText(res, handled.status ?? 500, `${handled.message ?? '请求被拒绝'}\n`);
      return;
    }
    const reqId = handled.reqId!;
    res.on('close', () => {
      manager.cancelExternalHttp(workspace, reqId);
    });
  });
}

/**
 * 443 路径 Token 网关。
 *
 * 只绑定本机，由 Caddy 将 `/s/*` 原样反代进来：
 * - 普通 HTTP 请求转发给工作区的 HTTP 引擎挂起队列；
 * - WebSocket 升级请求转发给工作区的 WS 引擎。
 */
export async function startSharedGateway(
  manager: WorkspaceManager,
  config: AppConfig,
): Promise<SharedGateway | null> {
  if (config.sharedGatewayPort <= 0) return null;
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessageBytes });
  const server = http.createServer((req, res) => {
    handleHttpRequest(manager, config, req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    const token = tokenFromUrl(req.url);
    if (!token) {
      rejectUpgrade(socket, 404, '未找到调试入口，请使用 /s/<token>/ 路径');
      return;
    }
    const workspace = manager.findByToken(token);
    if (!workspace) {
      rejectUpgrade(socket, 404, '调试入口不存在或工作区已失效');
      return;
    }
    const mqttPath = isMqttUpgradePath(req.url);
    const protocol = mqttPath ? 'mqtt' : 'ws';
    if (!workspace.endpoints.has(protocol)) {
      rejectUpgrade(
        socket,
        503,
        `${protocol === 'mqtt' ? 'MQTT' : 'WebSocket'} 端点尚未分配，请先在控制台打开对应标签并等待分配完成`,
      );
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const result = mqttPath
        ? manager.attachExternalMqtt(workspace, ws, resolvePeer(req))
        : manager.attachExternalWs(workspace, ws, resolvePeer(req));
      if (!result.accepted) {
        ws.close(1013, result.message ?? '端点未就绪');
      }
    });
  });

  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(config.sharedGatewayPort, config.sharedGatewayHost);
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.sharedGatewayPort;
  return {
    host: config.sharedGatewayHost,
    port,
    close: () =>
      new Promise<void>((resolve) => {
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
          for (const client of wss.clients) client.terminate();
          wss.close();
          server.close(() => finish());
          server.closeAllConnections?.();
        } catch {
          finish();
        }
      }),
  };
}
