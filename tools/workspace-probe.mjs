/**
 * 工作区共享探针：同一账号登录两次（模拟两个浏览器），验证
 *   1. 第二个浏览器拿到的 welcome 里已经有第一个分配的端口
 *   2. 同一个报文会同时出现在两个浏览器的事件流里
 *   3. 登出其中一个不影响另一个
 *
 * 用法：node tools/workspace-probe.mjs <baseUrl> <user> <pass>
 */
import dgram from 'node:dgram';
import WebSocket from 'ws';

const baseUrl = process.argv[2] ?? 'http://127.0.0.1:8099';
const username = process.argv[3] ?? 'admin';
const password = process.argv[4] ?? 'admin12345';
const host = new URL(baseUrl).hostname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}${detail ? `  → ${detail}` : ''}`);
  }
}

async function login() {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(`登录失败: ${JSON.stringify(body)}`);
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  return { cookie, body };
}

async function openControl(cookie) {
  const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/control`, { headers: { cookie } });
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return { ws, inbox, send: (m) => ws.send(JSON.stringify(m)) };
}

async function waitFor(inbox, predicate, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = inbox.find(predicate);
    if (hit) return hit;
    await sleep(100);
  }
  throw new Error(`等待「${label}」超时`);
}

console.log('[1] 同一账号登录两次');
const a = await login();
const b = await login();
check('两次登录成功', a.body.ok === true && b.body.ok === true);
check(
  '同属一个用户',
  a.body.user?.id === b.body.user?.id,
  `${a.body.user?.id} / ${b.body.user?.id}`,
);

console.log('\n[2] 两个浏览器接入控制通道');
const ca = await openControl(a.cookie);
const welcomeA = await waitFor(ca.inbox, (m) => m.t === 'welcome', 'welcome A');
console.log(`   浏览器 A 的 workspaceId = ${welcomeA.workspaceId}`);

console.log('\n[3] A 分配 UDP 端口');
ca.send({ t: 'alloc', protocol: 'udp' });
const endpointA = await waitFor(
  ca.inbox,
  (m) => m.t === 'endpoint' && m.protocol === 'udp' && m.info,
  'endpoint A',
);
const port = endpointA.info.port;
console.log(`   端口 = ${port}`);

console.log('\n[4] B 接入并检查是否复用同一工作区');
const cb = await openControl(b.cookie);
const welcomeB = await waitFor(cb.inbox, (m) => m.t === 'welcome', 'welcome B');
console.log(`   浏览器 B 的 workspaceId = ${welcomeB.workspaceId}`);
console.log(`   A.sessionId=${welcomeA.sessionId?.slice(0, 12)}… B.sessionId=${welcomeB.sessionId?.slice(0, 12)}…`);
check('两个浏览器在同一工作区', welcomeA.workspaceId === welcomeB.workspaceId, `${welcomeB.workspaceId}`);
check('浏览器会话标识互不相同', welcomeA.sessionId !== welcomeB.sessionId);
check('B 直接看到 A 分配的端口', welcomeB.endpoints?.udp?.port === port, String(welcomeB.endpoints?.udp?.port));
check('两者 userId 一致', welcomeA.userId === welcomeB.userId);

console.log('\n[5] 设备发一包，两个浏览器都应收到');
const device = dgram.createSocket('udp4');
await new Promise((resolve, reject) => {
  device.once('error', reject);
  device.bind(0, resolve);
});
device.send(Buffer.from('CAFE', 'hex'), port, host);

const eventA = await waitFor(
  ca.inbox,
  (m) => m.t === 'event' && m.protocol === 'udp' && m.dir === 'in',
  'A 收到报文',
);
const eventB = await waitFor(
  cb.inbox,
  (m) => m.t === 'event' && m.protocol === 'udp' && m.dir === 'in',
  'B 收到报文',
);
check('A 的报文 seq 一致', eventA.seq === eventB.seq, `${eventA.seq} / ${eventB.seq}`);
device.close();

console.log('\n[6] 登出 A，B 仍然可用');
await fetch(`${baseUrl}/api/logout`, { method: 'POST', headers: { cookie: a.cookie } });
await sleep(600);
const bAlive = cb.ws.readyState === WebSocket.OPEN;
check('B 的连接未被关闭', bAlive, `readyState=${cb.ws.readyState}`);

cb.send({ t: 'alloc', protocol: 'tcp' });
const tcpB = await waitFor(
  cb.inbox,
  (m) => m.t === 'endpoint' && m.protocol === 'tcp' && m.info,
  'B 分配 TCP',
  8000,
).catch(() => null);
check('B 仍能正常操作工作区', tcpB !== null);

cb.ws.close();
process.exit(failed === 0 ? 0 : 1);
