/**
 * 复现 Postman 的两种请求形态：
 *   1) 明文 http:// POST multipart
 *   2) https:// POST multipart（自签证书）
 * 以及「切换 TLS 时正好有请求挂起」的情况，看挂起请求会得到什么。
 */
import http from 'node:http';
import https from 'node:https';
import WebSocket from 'ws';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8099';
const PASSWORD = process.argv[3] ?? 'test123456';
const HOST = new URL(BASE).hostname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const login = await fetch(`${BASE}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: PASSWORD }),
});
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

const ws = new WebSocket(`${BASE.replace('http', 'ws')}/control`, { headers: { cookie } });
const inbox = [];
ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
});
const send = (m) => ws.send(JSON.stringify(m));

async function waitFor(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = inbox.find(predicate);
    if (hit) return hit;
    await sleep(50);
  }
  throw new Error(`等待「${label}」超时`);
}

/** 发一个请求，返回 {status, body, error}，超时就标记 timeout */
function request({ secure, method = 'POST', path = '/', port, timeoutMs = 8000 }) {
  const started = Date.now();
  return new Promise((resolve) => {
    const lib = secure ? https : http;
    const options = {
      host: HOST,
      port,
      path,
      method,
      headers: {
        'Content-Type': 'multipart/form-data; boundary=----repro',
        'Content-Length': Buffer.byteLength(BODY),
      },
      ...(secure ? { rejectUnauthorized: false } : {}),
    };
    const req = lib.request(options, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () =>
        resolve({ status: res.statusCode, body, ms: Date.now() - started }),
      );
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      resolve({ status: 'timeout', body: '', ms: Date.now() - started });
    });
    req.on('error', (err) => resolve({ status: 'error', body: err.message, ms: Date.now() - started }));
    req.end(BODY);
  });
}

const BODY = '------repro\r\nContent-Disposition: form-data; name="test2"\r\n\r\n2\r\n------repro--\r\n';

console.log('[1] 分配 HTTP 端点');
send({ t: 'alloc', protocol: 'http' });
const ep = await waitFor((m) => m.t === 'endpoint' && m.protocol === 'http' && m.info, 'alloc');
const port = ep.info.port;
console.log('  端口 =', port);

console.log('\n[2] 明文 POST（Postman 图二的情形）');
inbox.length = 0;
const plain = request({ secure: false, port, path: '/post-plain' });
const ev1 = await waitFor(
  (m) => m.t === 'event' && m.protocol === 'http' && m.dir === 'in' && m.http?.url === '/post-plain',
  '明文请求上屏',
).catch(() => null);
console.log('  请求是否上屏:', ev1 ? '是' : '否');
if (ev1) {
  send({ t: 'http.respond', reqId: ev1.http.reqId, status: 200, bodyB64: '' });
}
const plainResult = await plain;
console.log('  明文结果:', JSON.stringify(plainResult));

console.log('\n[3] 开启 HTTPS');
inbox.length = 0;
send({ t: 'config', protocol: 'http', config: { httpTls: true } });
await waitFor((m) => m.t === 'config' && m.config?.httpTls === true, 'tls on');
await sleep(500);

console.log('\n[4] HTTPS POST（Postman 图四的情形）');
inbox.length = 0;
const sec = request({ secure: true, port, path: '/post-tls' });
const ev2 = await waitFor(
  (m) => m.t === 'event' && m.protocol === 'http' && m.dir === 'in' && m.http?.url === '/post-tls',
  'TLS 请求上屏',
).catch(() => null);
console.log('  请求是否上屏:', ev2 ? '是' : '否');
if (ev2) {
  send({ t: 'http.respond', reqId: ev2.http.reqId, status: 200, bodyB64: '' });
}
const secResult = await sec;
console.log('  HTTPS 结果:', JSON.stringify(secResult));

console.log('\n[5] 挂起请求期间切换 TLS');
inbox.length = 0;
const during = request({ secure: true, port, path: '/during-switch', timeoutMs: 9000 });
const ev3 = await waitFor(
  (m) => m.t === 'event' && m.protocol === 'http' && m.dir === 'in' && m.http?.url === '/during-switch',
  '挂起请求上屏',
).catch(() => null);
console.log('  挂起请求是否上屏:', ev3 ? '是' : '否');
send({ t: 'config', protocol: 'http', config: { httpTls: false } });
await sleep(600);
if (ev3) {
  send({ t: 'http.respond', reqId: ev3.http.reqId, status: 200, bodyB64: '' });
}
const duringResult = await during;
console.log('  切换期间挂起请求的结果:', JSON.stringify(duringResult));

console.log('\n[6] 切换后再明文请求');
const after = await request({ secure: false, port, path: '/after-switch', timeoutMs: 3000 });
console.log('  结果:', JSON.stringify(after));

// 把没收到的系统事件打出来，方便定位
const sysEvents = inbox.filter((m) => m.t === 'event' && m.dir === 'sys').map((m) => m.note);
console.log('\n系统事件:', JSON.stringify(sysEvents, null, 0));

ws.close();
