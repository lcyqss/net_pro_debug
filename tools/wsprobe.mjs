/**
 * 打印控制通道的所有消息，用于排查。
 * 用法：node tools/wsprobe.mjs <baseUrl> <password>
 */
import WebSocket from 'ws';

const baseUrl = process.argv[2] ?? 'http://127.0.0.1:8080';
const password = process.argv[3] ?? process.env.PASSWORD ?? '';

const login = await fetch(`${baseUrl}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password }),
});
console.log('login', login.status);
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');

const ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/control`, { headers: { cookie } });
const t0 = Date.now();

ws.on('open', () => console.log('open'));
ws.on('error', (e) => console.log('error', e.message));
ws.on('close', (code, reason) => console.log('close', code, String(reason)));
ws.on('message', (raw) => {
  console.log(`+${Date.now() - t0}ms`, String(raw).slice(0, 400));
});

setTimeout(() => {
  console.log('→ send alloc udp');
  ws.send(JSON.stringify({ t: 'alloc', protocol: 'udp' }));
}, 1000);

setTimeout(() => {
  console.log('→ send ping');
  ws.send(JSON.stringify({ t: 'ping' }));
}, 8000);

setTimeout(() => {
  ws.close();
  process.exit(0);
}, 11000);
