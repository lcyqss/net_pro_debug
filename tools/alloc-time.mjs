/** 测某个协议在指定服务端上的分配耗时。用法：node tools/alloc-time.mjs <base> <password> <protocol> */
import WebSocket from 'ws';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8080';
const PASSWORD = process.argv[3] ?? '';
const PROTOCOL = process.argv[4] ?? 'mqtt';

const res = await fetch(`${BASE}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password: PASSWORD }),
});
const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
const ws = new WebSocket(`${BASE.replace('https', 'wss').replace('http', 'ws')}/control`, {
  headers: { cookie },
});
const inbox = [];
ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
await new Promise((resolve, reject) => {
  ws.once('open', resolve);
  ws.once('error', reject);
});

const started = Date.now();
ws.send(JSON.stringify({ t: 'alloc', protocol: PROTOCOL }));
const deadline = Date.now() + 60_000;
let hit = null;
while (Date.now() < deadline) {
  hit = inbox.find((m) => (m.t === 'endpoint' && m.protocol === PROTOCOL) || m.t === 'error');
  if (hit) break;
  await new Promise((r) => setTimeout(r, 100));
}
console.log(`分配 ${PROTOCOL} 耗时 ${Date.now() - started} ms →`, JSON.stringify(hit));
ws.close();
process.exit(hit && hit.t === 'endpoint' ? 0 : 1);
