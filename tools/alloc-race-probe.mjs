/**
 * 并发分配探针：同一账号两个浏览器同时 alloc 同一协议，
 * 检查端口池是否被重复占用（期望只占 1 个）。
 */
import WebSocket from 'ws';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8100';
const USER = process.argv[3] ?? 'admin';
const PASS = process.argv[4] ?? 'admin12345';

async function login() {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
}

async function openControl(cookie) {
  const ws = new WebSocket(`${BASE.replace('http', 'ws')}/control`, { headers: { cookie } });
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, inbox, send: (m) => ws.send(JSON.stringify(m)) };
}

const health = async () => (await fetch(`${BASE}/api/health`)).json();

const before = await health();
console.log('分配前 UDP 占用:', before.pools.udp.inUse);

const c1 = await login();
const c2 = await login();
const a = await openControl(c1);
const b = await openControl(c2);
await new Promise((r) => setTimeout(r, 400));

// 同时发出，不等待
a.send({ t: 'alloc', protocol: 'udp' });
b.send({ t: 'alloc', protocol: 'udp' });
await new Promise((r) => setTimeout(r, 1500));

const after = await health();
console.log('分配后 UDP 占用:', after.pools.udp.inUse);

const epA = a.inbox.filter((m) => m.t === 'endpoint' && m.protocol === 'udp').map((m) => m.info?.port);
const epB = b.inbox.filter((m) => m.t === 'endpoint' && m.protocol === 'udp').map((m) => m.info?.port);
console.log('A 收到的端口:', epA, 'B 收到的端口:', epB);
console.log('池占用增量:', after.pools.udp.inUse - before.pools.udp.inUse, '（期望 1）');

a.ws.close();
b.ws.close();
process.exit(after.pools.udp.inUse - before.pools.udp.inUse === 1 ? 0 : 1);
