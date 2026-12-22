#!/usr/bin/env node
//
// Netdebug 蓝绿升级的稳定本机入口代理（HTTP 请求级蓝绿 + WebSocket 连接级粘滞）。
//
// Caddy 固定反代到本进程（HTTP 19080 / 网关 19082，仅监听 127.0.0.1）；
// 本进程把每个新的 HTTP 请求转发到当前活动槽位（a: 8080/8082，b: 18080/18082），
// 每个 WebSocket / 升级连接在握手时固定到当时的槽位并保持不断；
// 升级时只通过本机管理接口 POST /switch 切换后端，不重启本进程、不 reload Caddy：
//   - 新 HTTP 请求（包括 Caddy 复用的 keep-alive 连接上的后续请求）立即走新槽位；
//   - 已建立的 WebSocket 连接（浏览器 /control、/s/* 网关）继续留在旧槽位；
//   - 进行中的长请求（例如 /s/* 上挂起的 HTTP 请求）在发起时已绑定旧槽位，不会被切断。
// 旧槽位由升级脚本的后台回收器等协议连接归零后再优雅停止。
//
// 管理接口（仅 127.0.0.1:19099）：
//   GET  /status  → { ok, http, gw, socketConnections, ... }
//   POST /switch  → 请求体 { "http": 8080, "gw": 8082 }，影响之后的新请求/新 WebSocket 握手
//
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';

function envPort(name, fallback) {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback;
}

const HTTP_PORT = envPort('PROXY_HTTP_PORT', 19080);
const GW_PORT = envPort('PROXY_GW_PORT', 19082);
const ADMIN_PORT = envPort('PROXY_ADMIN_PORT', 19099);
const ACTIVE_SLOT_FILE = process.env.ACTIVE_SLOT_FILE || '/etc/netdebug/active-slot';

function log(entry) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), ...entry }));
}

function initialBackend() {
  try {
    const slot = readFileSync(ACTIVE_SLOT_FILE, 'utf8').trim();
    if (slot === 'b') return { http: 18080, gw: 18082 };
    if (slot === 'a') return { http: 8080, gw: 8082 };
  } catch {
    /* 文件不存在时使用环境变量/默认槽位 a */
  }
  return {
    http: envPort('PROXY_INITIAL_HTTP_PORT', 8080),
    gw: envPort('PROXY_INITIAL_GW_PORT', 8082),
  };
}

let backend = initialBackend();
let switchedAt = Date.now();
let socketConnections = 0;
const liveSockets = new Set();

function createProxy(kind, listenPort) {
  const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000 }, (clientReq, clientRes) => {
    const targetPort = backend[kind];
    const headers = { ...clientReq.headers };
    for (const name of [
      'connection',
      'keep-alive',
      'proxy-connection',
      'transfer-encoding',
      'upgrade',
      'te',
      'trailer',
    ]) {
      delete headers[name];
    }
    headers.connection = 'close';

    const upstreamReq = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: clientReq.method,
        path: clientReq.url,
        headers,
        agent: false,
      },
      (upRes) => {
        const resHeaders = { ...upRes.headers };
        for (const name of ['connection', 'keep-alive', 'transfer-encoding', 'trailer', 'upgrade']) {
          delete resHeaders[name];
        }
        try {
          clientRes.writeHead(upRes.statusCode ?? 502, upRes.statusMessage, resHeaders);
        } catch {
          clientRes.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          clientRes.end('{"ok":false,"error":"proxy error"}');
          upRes.resume();
          return;
        }
        upRes.pipe(clientRes);
      },
    );

    const fail = () => {
      if (!clientRes.headersSent) {
        try {
          clientRes.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          clientRes.end('{"ok":false,"error":"proxy upstream unavailable"}');
        } catch {
          /* 连接已断开 */
        }
      } else {
        clientRes.destroy();
      }
    };
    upstreamReq.on('error', fail);
    clientReq.on('aborted', () => upstreamReq.destroy());
    clientReq.on('error', () => upstreamReq.destroy());
    clientRes.on('close', () => {
      if (!clientRes.writableEnded) upstreamReq.destroy();
    });
    clientReq.pipe(upstreamReq);
  });

  // WebSocket / HTTP Upgrade：握手时固定到当前槽位，后续字节原样双向透传。
  // 切换后端只影响之后新建立的升级连接，已有 WebSocket 不断开。
  server.on('upgrade', (req, clientSocket, head) => {
    const targetPort = backend[kind];
    const upstream = net.connect({ host: '127.0.0.1', port: targetPort });
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    clientSocket.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSocket.on('close', cleanup);
    upstream.on('close', cleanup);
    upstream.on('connect', () => {
      const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
  });

  server.on('connection', (socket) => {
    socketConnections++;
    liveSockets.add(socket);
    socket.once('close', () => {
      socketConnections--;
      liveSockets.delete(socket);
    });
  });
  server.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });
  server.on('error', (err) => {
    log({ msg: 'proxy listen error', kind, port: listenPort, error: err.message });
    process.exitCode = 1;
  });
  server.listen(listenPort, '127.0.0.1', () => {
    log({ msg: 'proxy listening', kind, port: listenPort });
  });
  return server;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

const admin = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/status') {
    sendJson(res, 200, {
      ok: true,
      http: backend.http,
      gw: backend.gw,
      httpPort: HTTP_PORT,
      gwPort: GW_PORT,
      socketConnections,
      switchedAt,
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/switch') {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const nextHttp = parsed.http === undefined ? backend.http : Number(parsed.http);
        const nextGw = parsed.gw === undefined ? backend.gw : Number(parsed.gw);
        if (
          !Number.isInteger(nextHttp) ||
          nextHttp < 1 ||
          nextHttp > 65535 ||
          !Number.isInteger(nextGw) ||
          nextGw < 1 ||
          nextGw > 65535
        ) {
          sendJson(res, 400, { ok: false, error: '端口必须在 1-65535 之间' });
          return;
        }
        backend = { http: nextHttp, gw: nextGw };
        switchedAt = Date.now();
        log({ msg: 'backend switched', http: nextHttp, gw: nextGw });
        sendJson(res, 200, { ok: true, http: nextHttp, gw: nextGw });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
    return;
  }
  sendJson(res, 404, { ok: false, error: 'not found' });
});

admin.on('error', (err) => {
  log({ msg: 'proxy admin listen error', port: ADMIN_PORT, error: err.message });
  process.exitCode = 1;
});
admin.listen(ADMIN_PORT, '127.0.0.1', () => {
  log({ msg: 'proxy admin listening', port: ADMIN_PORT, backend });
});

createProxy('http', HTTP_PORT);
createProxy('gw', GW_PORT);

function shutdown(signal) {
  log({ msg: 'proxy shutting down', signal });
  for (const socket of liveSockets) {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  }
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
