/**
 * TCP 探针：分配端口 → 连接 → 发数据 → 打印控制通道全部消息
 * 用法：node tools/tcp-probe.mjs <baseUrl> <password> [host]
 */
import net from 'node:net';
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
  console.log(`<< +${Date.now() - t0}ms ${text.slice(0, 300)}`);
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

send({ t: 'alloc', protocol: 'tcp' });

const endpointMsg = await (async () => {
  for (let i = 0; i < 60; i++) {
    const hit = inbox.find((t) => t.includes('"t":"endpoint"') && t.includes('"protocol":"tcp"'));
    if (hit) return JSON.parse(hit);
    if (inbox.some((t) => t.includes('"t":"error"'))) return null;
    await sleep(250);
  }
  return null;
})();

if (!endpointMsg?.info) {
  console.log('没拿到端口');
  process.exit(1);
}

const port = endpointMsg.info.port;
console.log(`TCP 端口 ${port}`);

const client = net.createConnection({ host, port, noDelay: true });
client.on('connect', () => {
  console.log(`DEVICE 已连接 ${host}:${port}`);
  setTimeout(() => {
    console.log('DEVICE 写入 0102030405');
    client.write(Buffer.from('0102030405', 'hex'));
  }, 500);
});
client.on('data', (chunk) => console.log(`DEVICE 收到 ${chunk.length} 字节: ${chunk.toString('hex')}`));
client.on('error', (e) => console.log('DEVICE 错误', e.message));
client.on('close', () => console.log('DEVICE 连接关闭'));

await sleep(6000);
client.destroy();
control.close();
console.log('结束');
process.exit(0);
