/**
 * 对照实验：
 *  A) 请求挂起期间端点被释放（相当于点了「重新分配」）→ 客户端看到什么
 *  B) TLS 请求打到明文端口 → 客户端看到什么错误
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

send({ t: 'alloc', protocol: 'http' });
const ep = await waitFor((m) => m.t === 'endpoint' && m.protocol === 'http' && m.info, 'alloc');
const port = ep.info.port;
console.log('端口 =', port);

console.log('\n[A] 明文端口上发起 TLS 请求（图四的情形）');
const tlsToPlain = await new Promise((resolve) => {
  const req = https.request(
    { host: HOST, port, path: '/', method: 'POST', rejectUnauthorized: false, timeout: 5000 },
    (res) => resolve({ status: res.statusCode }),
  );
  req.on('error', (err) => resolve({ error: err.code ?? err.message }));
  req.on('timeout', () => {
    req.destroy();
    resolve({ error: 'timeout' });
  });
  req.end('x');
});
console.log('  结果:', JSON.stringify(tlsToPlain));

console.log('\n[B] 请求挂起期间释放端点（相当于点「重新分配」）');
const started = Date.now();
const pending = new Promise((resolve) => {
  const req = http.request(
    { host: HOST, port, path: '/pending', method: 'POST', timeout: 8000 },
    (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () =>
        resolve({ status: res.statusCode, bytes: Buffer.byteLength(body), body, ms: Date.now() - started }),
      );
    },
  );
  req.on('error', (err) => resolve({ error: err.code ?? err.message }));
  req.end('test2=2');
});
await waitFor((m) => m.t === 'event' && m.http?.url === '/pending', '请求上屏').catch(() => null);
send({ t: 'release', protocol: 'http' });
const released = await pending;
console.log('  结果:', JSON.stringify(released));

ws.close();
