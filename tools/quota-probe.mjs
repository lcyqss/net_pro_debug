/**
 * 配额探针：端点数量上限与浏览器连接数上限。
 * 需要服务端以较低配额启动，例如：
 *   MAX_PORTS_PER_USER=2 MAX_SOCKETS_PER_USER=2
 *
 * 用法：node tools/quota-probe.mjs <baseUrl> <password>
 */
import WebSocket from 'ws';

const baseUrl = process.argv[2] ?? 'http://127.0.0.1:8099';
const password = process.argv[3] ?? 'test123456';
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

const login = await fetch(`${baseUrl}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password }),
});
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
const me = await (await fetch(`${baseUrl}/api/me`, { headers: { cookie } })).json();
const maxPorts = me.limits?.maxPortsPerUser;
const maxSockets = me.limits?.maxSocketsPerUser;
console.log(`配额：端点 ${maxPorts} 个 / 连接 ${maxSockets} 个\n`);

async function openControl() {
  const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/control`, { headers: { cookie } });
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, inbox, closed, send: (m) => ws.send(JSON.stringify(m)) };
}

async function waitFor(inbox, predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = inbox.find(predicate);
    if (hit) return hit;
    await sleep(100);
  }
  throw new Error(`等待「${label}」超时`);
}

console.log('[1] 端点数量上限');
const a = await openControl();
await waitFor(a.inbox, (m) => m.t === 'welcome', 'welcome');

const protocols = ['udp', 'tcp', 'http', 'ws', 'mqtt'];
for (let i = 0; i < maxPorts; i++) {
  a.send({ t: 'alloc', protocol: protocols[i] });
  const done = await Promise.race([
    waitFor(
      a.inbox,
      (m) =>
        (m.t === 'endpoint' && m.protocol === protocols[i] && m.info) ||
        (m.t === 'error' && m.code === 'QUOTA_PORTS'),
      `alloc ${protocols[i]}`,
    ),
    sleep(8000).then(() => null),
  ]);
  if (done?.t === 'endpoint') check(`第 ${i + 1} 个端点分配成功（${protocols[i]}）`, true);
  else check(`第 ${i + 1} 个端点分配成功（${protocols[i]}）`, false, JSON.stringify(done));
}

a.send({ t: 'alloc', protocol: protocols[maxPorts] });
const quotaError = await waitFor(a.inbox, (m) => m.t === 'error', 'quota error');
check(
  `超出 ${maxPorts} 个后被拒绝`,
  quotaError.code === 'QUOTA_PORTS',
  `${quotaError.code}: ${quotaError.message}`,
);

console.log('\n[2] 浏览器连接数上限');
const extra = [];
for (let i = 1; i < maxSockets; i++) {
  extra.push(await openControl());
}
check(`可以开到 ${maxSockets} 个连接`, extra.length + 1 === maxSockets);

const overflow = await openControl();
const code = await Promise.race([overflow.closed, sleep(5000).then(() => 'timeout')]);
check('超出连接数被拒绝', code === 4029, `close code = ${code}`);

console.log('\n[3] 释放后配额回收');
// 清掉前面的消息，否则会匹配到旧的 QUOTA_PORTS 错误
a.inbox.length = 0;
a.send({ t: 'release', protocol: protocols[0] });
await waitFor(
  a.inbox,
  (m) => m.t === 'endpoint' && m.protocol === protocols[0] && m.info === null,
  'release',
  8000,
);
a.send({ t: 'alloc', protocol: protocols[maxPorts] });
const retry = await waitFor(
  a.inbox,
  (m) => (m.t === 'endpoint' && m.protocol === protocols[maxPorts] && m.info) || m.t === 'error',
  'alloc after release',
  8000,
).catch(() => null);
check('释放一个后可以再分配', retry?.t === 'endpoint', JSON.stringify(retry));

for (const socket of extra) socket.ws.close();
a.ws.close();
console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
