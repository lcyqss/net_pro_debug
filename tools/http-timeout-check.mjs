/** 验证可配置的挂起超时：发起请求后不响应，观察 504 与提示文案。 */
import http from 'node:http';
import WebSocket from 'ws';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8099';
const PASSWORD = process.argv[3] ?? 'test123456';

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

const me = await (await fetch(`${BASE}/api/me`, { headers: { cookie } })).json();
const total = me.limits.httpTimeoutMs;
console.log('服务端超时配置:', total, 'ms');

ws.send(JSON.stringify({ t: 'alloc', protocol: 'http' }));
const ep = await new Promise((resolve) => {
  const timer = setInterval(() => {
    const hit = inbox.find((m) => m.t === 'endpoint' && m.info);
    if (hit) {
      clearInterval(timer);
      resolve(hit);
    }
  }, 50);
});
const port = ep.info.port;

const started = Date.now();
const client = new Promise((resolve) => {
  const req = http.request(
    { host: new URL(BASE).hostname, port, path: '/timeout-test', method: 'GET' },
    (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body: body.trim(), ms: Date.now() - started }));
    },
  );
  req.on('error', (err) => resolve({ error: err.message }));
  req.end();
});

const result = await client;
console.log('客户端结果:', JSON.stringify(result));

const note = inbox.find((m) => m.t === 'event' && /504/.test(m.note ?? ''))?.note;
console.log('系统事件:', note);
ws.close();

const ok = result.status === 504 && result.ms >= total - 500;
console.log(ok ? '✓ 按配置的超时返回 504' : '✗ 超时行为不符合预期');
process.exit(ok ? 0 : 1);
