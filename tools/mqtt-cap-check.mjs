/**
 * 验证 MQTT 端点的并发连接上限：
 * 只建 TCP 连接、不发 CONNECT（slowloris 形态），超出上限的应该被直接掐断。
 */
import net from 'node:net';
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
ws.send(JSON.stringify({ t: 'alloc', protocol: 'mqtt' }));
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
console.log('MQTT 端口 =', port);

const TOTAL = 60;
let openAlive = 0;
const sockets = [];

for (let i = 0; i < TOTAL; i++) {
  await new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port }, () => {
      openAlive++;
      resolve();
    });
    socket.on('error', () => resolve());
    socket.on('close', () => {});
    sockets.push(socket);
    // 不发 CONNECT，保持静默
  });
  await sleep(10);
}

await sleep(1200);
// 数一下还活着的
const stillAlive = sockets.filter((s) => !s.destroyed && s.writable).length;
console.log(`发起 ${TOTAL} 条连接，本地认为存活 ${stillAlive} 条`);

for (const socket of sockets) socket.destroy();
ws.close();

// 上限是 50，允许一点抖动
const ok = stillAlive <= 55;
console.log(ok ? '✓ 超出上限的连接被掐断' : '✗ 上限没生效');
process.exit(ok ? 0 : 1);
