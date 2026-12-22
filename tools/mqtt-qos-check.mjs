/**
 * MQTT QoS 验证：发布 QoS 与订阅 QoS 的组合，投递应等于 min(两者)。
 *
 * 用法：node tools/mqtt-qos-check.mjs <base> <password>
 */
import mqtt from 'mqtt';
import WebSocket from 'ws';

const BASE = process.argv[2] ?? 'http://127.0.0.1:8099';
const PASSWORD = process.argv[3] ?? 'test123456';
const HOST = new URL(BASE).hostname;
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

/** 订阅端：subQos 由参数决定 */
function subscribe(subQos) {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect({ host: HOST, port, protocol: 'mqtt', clientId: `sub-${subQos}-${Date.now()}` });
    const received = [];
    client.on('message', (topic, payload, packet) => {
      received.push({ payload: payload.toString(), qos: packet.qos, retain: packet.retain });
    });
    client.on('error', reject);
    client.on('connect', () => {
      client.subscribe('qos/test', { qos: subQos }, (err) => {
        if (err) reject(err);
        else resolve({ client, received });
      });
    });
  });
}

function publishFromPanel(payload, pubQos) {
  ws.send(
    JSON.stringify({
      t: 'send',
      protocol: 'mqtt',
      topic: 'qos/test',
      qos: pubQos,
      retain: false,
      binary: false,
      dataB64: Buffer.from(payload).toString('base64'),
    }),
  );
}

for (const [subQos, pubQos, expected] of [
  [2, 2, 2],
  [2, 1, 1],
  [2, 0, 0],
  [0, 2, 0],
  [1, 2, 1],
]) {
  const { client, received } = await subscribe(subQos);
  const payload = `sub${subQos}-pub${pubQos}`;
  publishFromPanel(payload, pubQos);
  await sleep(1200);
  const got = received.find((r) => r.payload === payload);
  check(
    `订阅 QoS ${subQos} + 发布 QoS ${pubQos} → 投递 QoS ${expected}`,
    got?.qos === expected,
    got ? `实际 ${got.qos}` : '没收到',
  );
  client.end(true);
  await sleep(200);
}

ws.close();
console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
