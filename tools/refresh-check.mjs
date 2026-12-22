/**
 * 验证「刷新页面后挂起请求还在」：
 * 连接 A 制造一个挂起请求，连接 B（模拟刷新后的新连接）应该在 welcome 之后
 * 收到该请求的 conn 快照，从而能回写响应。
 */
import http from 'node:http';
import WebSocket from 'ws';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8099';
const PASSWORD = process.argv[3] ?? 'test123456';
const HOST = new URL(BASE).hostname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? `  → ${detail}` : ''}`);
  }
};

const login = async () => {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
};

async function connect(cookie) {
  const ws = new WebSocket(`${BASE.replace('http', 'ws')}/control`, { headers: { cookie } });
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, inbox, send: (m) => ws.send(JSON.stringify(m)) };
}

async function waitFor(inbox, predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = inbox.find(predicate);
    if (hit) return hit;
    await sleep(50);
  }
  throw new Error(`等待「${label}」超时`);
}

const cookie = await login();
const a = await connect(cookie);
a.send({ t: 'alloc', protocol: 'http' });
const ep = await waitFor(a.inbox, (m) => m.t === 'endpoint' && m.info, 'alloc');
const port = ep.info.port;

// 制造一个挂起请求
const pending = http.request({ host: HOST, port, path: '/after-refresh', method: 'GET' }, () => {});
pending.on('error', () => {});
pending.end();
await waitFor(a.inbox, (m) => m.t === 'event' && m.http?.url === '/after-refresh', '请求上屏');
console.log('[1] 已制造挂起请求');

// 模拟刷新：新连接
const b = await connect(cookie);
await waitFor(b.inbox, (m) => m.t === 'welcome', 'welcome B');
const snapshot = await waitFor(
  b.inbox,
  (m) => m.t === 'conn' && m.action === 'open' && m.note?.includes('/after-refresh'),
  'conn 快照',
).catch(() => null);

check('刷新后能拿到挂起请求', snapshot !== null, snapshot ? snapshot.note : '(没有收到 conn 快照)');

if (snapshot) {
  b.send({ t: 'http.respond', reqId: snapshot.connId, status: 200, bodyB64: '' });
  const closed = await waitFor(b.inbox, (m) => m.t === 'conn' && m.action === 'close', '关闭事件').catch(
    () => null,
  );
  check('可以用快照里的 reqId 回写响应', closed !== null);
}

a.ws.close();
b.ws.close();
console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
