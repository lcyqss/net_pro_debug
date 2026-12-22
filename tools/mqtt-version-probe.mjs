/**
 * 探测 broker 支持的 MQTT 协议版本与匿名连接。
 * 用法：node tools/mqtt-version-probe.mjs <baseUrl> <password> [host]
 */
import { once } from 'node:events';
import mqtt from 'mqtt';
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

const control = new WebSocket(`${baseUrl.replace('http', 'ws')}/control`, { headers: { cookie } });
const inbox = [];
control.on('message', (raw) => inbox.push(String(raw)));
await new Promise((resolve, reject) => {
  control.once('open', resolve);
  control.once('error', reject);
});
control.send(JSON.stringify({ t: 'alloc', protocol: 'mqtt' }));

let port = null;
for (let i = 0; i < 60 && !port; i++) {
  const hit = inbox.find((t) => t.includes('"t":"endpoint"') && t.includes('"protocol":"mqtt"'));
  if (hit) port = JSON.parse(hit).info.port;
  else await sleep(250);
}
console.log('mqtt 端口', port, '\n');

for (const version of [3, 4, 5]) {
  const label = { 3: 'MQTT 3.1', 4: 'MQTT 3.1.1', 5: 'MQTT 5.0' }[version];
  const client = mqtt.connect(`mqtt://${host}:${port}`, {
    clientId: `ver-probe-${version}`,
    protocolVersion: version,
    clean: true,
    reconnectPeriod: 0,
    connectTimeout: 8000,
  });
  try {
    await once(client, 'connect');
    console.log(`${label}: ✓ 可以连接`);
    client.end(true);
  } catch (err) {
    console.log(`${label}: ✗ 被拒绝 —— ${err?.message ?? err}`);
    client.end(true);
  }
  await sleep(500);
}

// 匿名（不带用户名密码）是否允许
const anon = mqtt.connect(`mqtt://${host}:${port}`, {
  clientId: 'anon-probe',
  protocolVersion: 4,
  clean: true,
  reconnectPeriod: 0,
  connectTimeout: 8000,
});
try {
  await once(anon, 'connect');
  console.log('\n匿名连接（无用户名密码）: ✓ 允许');
  anon.end(true);
} catch (err) {
  console.log('\n匿名连接: ✗ 被拒绝 ——', err?.message ?? err);
}

await sleep(300);
control.close();
process.exit(0);
