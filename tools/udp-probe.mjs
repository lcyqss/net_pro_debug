/**
 * UDP 回包探针：分配端口 → 设备发一包 → 页面回一包 → 打印控制通道全部消息
 * 用法：node tools/udp-probe.mjs <baseUrl> <password> [host]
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
const t0 = Date.now();
const inbox = [];

control.on('message', (raw) => {
  const text = String(raw);
  inbox.push(text);
  console.log(`<< +${Date.now() - t0}ms ${text.slice(0, 320)}`);
});

await new Promise((resolve, reject) => {
  control.once('open', resolve);
  control.once('error', reject);
});
console.log(`open +${Date.now() - t0}ms`);

const send = (msg) => {
  console.log(`>> ${JSON.stringify(msg)}`);
  control.send(JSON.stringify(msg));
};

send({ t: 'alloc', protocol: 'udp' });

const endpointMsg = await (async () => {
  for (let i = 0; i < 60; i++) {
    const hit = inbox.find((t) => t.includes('"t":"endpoint"') && t.includes('"protocol":"udp"'));
    if (hit) return JSON.parse(hit);
    if (inbox.some((t) => t.includes('"t":"error"'))) return null;
    await sleep(250);
  }
  return null;
})();

if (!endpointMsg?.info) {
  console.log('没拿到端口，控制通道消息：');
  console.log(inbox.join('\n'));
  process.exit(1);
}

const port = endpointMsg.info.port;
console.log(`端口 ${port}`);

const device = dgram.createSocket('udp4');
device.on('message', (msg, rinfo) => {
  console.log(`DEVICE 收到 ${msg.length} 字节 from ${rinfo.address}:${rinfo.port}: ${msg.toString('hex')}`);
});
await new Promise((resolve, reject) => {
  device.once('error', reject);
  device.bind(0, resolve);
});

console.log(`DEVICE 发送到 ${host}:${port}`);
device.send(Buffer.from('6806000A', 'hex'), port, host);

await sleep(1500);
send({ t: 'send', protocol: 'udp', dataB64: Buffer.from('4F4B', 'hex').toString('base64') });

await sleep(4000);
device.close();
control.close();
console.log('结束');
process.exit(0);
