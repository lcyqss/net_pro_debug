/**
 * 规则探针：设置回声规则 → 验证 → 关闭控制通道 → 再验证
 * 用法：node tools/rule-probe.mjs <baseUrl> <password> [host]
 */
import dgram from 'node:dgram';
import WebSocket from 'ws';

const baseUrl = process.argv[2] ?? 'http://127.0.0.1:8099';
const password = process.argv[3] ?? 'test123456';
const host = process.argv[4] ?? new URL(baseUrl).hostname;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const login = await fetch(`${baseUrl}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ password }),
});
const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
console.log('login', login.status);

const control = new WebSocket(`${baseUrl.replace('http', 'ws')}/control`, { headers: { cookie } });
const inbox = [];
control.on('message', (raw) => {
  const text = String(raw);
  inbox.push(text);
  if (text.includes('"t":"error"')) console.log('<< ERROR', text);
});

await new Promise((resolve, reject) => {
  control.once('open', resolve);
  control.once('error', reject);
});
console.log('control open');
control.send(JSON.stringify({ t: 'alloc', protocol: 'udp' }));

let port = null;
for (let i = 0; i < 60 && !port; i++) {
  const hit = inbox.find((t) => t.includes('"t":"endpoint"') && t.includes('"protocol":"udp"'));
  if (hit) port = JSON.parse(hit).info.port;
  else await sleep(250);
}
if (!port) {
  console.log('没拿到端口');
  process.exit(1);
}
console.log('udp 端口', port);

control.send(JSON.stringify({ t: 'rules', protocol: 'udp', rules: { mode: 'echo' } }));
await sleep(800);

const device = dgram.createSocket('udp4');
device.on('message', (msg) => console.log(`DEVICE 收到 ${msg.toString('hex')}`));
await new Promise((resolve, reject) => {
  device.once('error', reject);
  device.bind(0, resolve);
});

async function attempt(tag, payload, waitMs = 6000) {
  const got = await new Promise((resolve) => {
    const onMessage = (msg) => {
      clearTimeout(timer);
      device.off('message', onMessage);
      resolve(Buffer.from(msg));
    };
    const timer = setTimeout(() => {
      device.off('message', onMessage);
      resolve(null);
    }, waitMs);
    device.on('message', onMessage);
    device.send(payload, port, host);
  });
  console.log(`${tag}: ${got ? got.toString('hex') : '未收到'}`);
  return got;
}

await attempt('关闭前 回声', Buffer.from('1111', 'hex'));

console.log('→ 关闭控制通道');
control.close();
await sleep(1500);

await attempt('关闭后 回声', Buffer.from('2222', 'hex'));
await attempt('关闭后 回声（再试）', Buffer.from('3333', 'hex'));

const health = await (await fetch(`${baseUrl}/api/health`)).json();
console.log('health', JSON.stringify(health));

device.close();
process.exit(0);
