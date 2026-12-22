/**
 * HTTPS 调试端点探针。
 *
 * 覆盖：分配 HTTP → 开启 TLS → HTTPS 请求能进报文流 → 页面回写响应 →
 *      明文打到 HTTPS 端口有明确提示 → 切回 HTTP 后明文恢复。
 */
import http from 'node:http';
import https from 'node:https';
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
const send = (m) => ws.send(JSON.stringify(m));

async function waitFor(predicate, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = inbox.find(predicate);
    if (hit) return hit;
    await sleep(100);
  }
  throw new Error(`等待「${label}」超时`);
}

console.log('[1] 分配 HTTP 端点');
send({ t: 'alloc', protocol: 'http' });
const endpoint = await waitFor((m) => m.t === 'endpoint' && m.protocol === 'http' && m.info, 'alloc');
const port = endpoint.info.port;
console.log(`  端口 = ${port}`);

console.log('\n[2] 查询 TLS 可用性与当前状态');
send({ t: 'config', protocol: 'http', config: {} });
const cfg0 = await waitFor((m) => m.t === 'config' && m.protocol === 'http', 'config 初始');
check('服务端报告证书可用', cfg0.config.httpTlsAvailable === true, JSON.stringify(cfg0.config));
check('默认是明文', cfg0.config.httpTls === false);

console.log('\n[3] 开启 HTTPS');
inbox.length = 0;
send({ t: 'config', protocol: 'http', config: { httpTls: true } });
const cfg1 = await waitFor(
  (m) =>
    (m.t === 'config' && m.protocol === 'http' && m.config.httpTls === true) ||
    (m.t === 'event' && /切换为 HTTPS/.test(m.note ?? '')),
  'config tls',
);
check('服务端确认已切换', cfg1.config?.httpTls === true || /切换为 HTTPS/.test(cfg1.note ?? ''));
await sleep(300);

console.log('\n[4] HTTPS 请求能进报文流');
inbox.length = 0;
const httpsReply = new Promise((resolve, reject) => {
  const req = https.request(
    { host: HOST, port, path: '/api/status', method: 'GET', rejectUnauthorized: false },
    (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    },
  );
  req.on('error', reject);
  req.end();
});

const requestEvent = await waitFor(
  (m) => m.t === 'event' && m.protocol === 'http' && m.dir === 'in' && m.http?.kind === 'request',
  'HTTPS 请求上屏',
);
check('请求被记录', requestEvent.http.url === '/api/status', requestEvent.http.url);

send({
  t: 'http.respond',
  reqId: requestEvent.http.reqId,
  status: 200,
  headers: { 'Content-Type': 'text/plain' },
  bodyB64: Buffer.from('hello-tls').toString('base64'),
});
const reply = await httpsReply;
check('页面回写的响应送达客户端', reply.status === 200 && reply.body === 'hello-tls', JSON.stringify(reply));

console.log('\n[5] 明文打到 HTTPS 端口要有明确提示');
inbox.length = 0;
await new Promise((resolve) => {
  const req = http.request({ host: HOST, port, path: '/plain', method: 'GET' }, () => resolve());
  req.on('error', () => resolve());
  req.end();
});
const tlsFail = await waitFor(
  (m) => m.t === 'event' && m.protocol === 'http' && /TLS 握手失败/.test(m.note ?? ''),
  '握手失败提示',
  8000,
).catch(() => null);
check('报文流里出现「TLS 握手失败」', tlsFail !== null, tlsFail?.note ?? '(无)');

console.log('\n[6] 切回明文');
inbox.length = 0;
send({ t: 'config', protocol: 'http', config: { httpTls: false } });
await waitFor(
  (m) => (m.t === 'config' && m.protocol === 'http' && m.config.httpTls === false) || /切换为 HTTP/.test(m.note ?? ''),
  '切回明文',
);
await sleep(300);
const plainReply = new Promise((resolve, reject) => {
  const req = http.request({ host: HOST, port, path: '/back', method: 'GET' }, (res) => {
    res.resume();
    res.on('end', () => resolve(res.statusCode));
  });
  req.on('error', reject);
  req.end();
});
const backEvent = await waitFor(
  (m) => m.t === 'event' && m.protocol === 'http' && m.dir === 'in' && m.http?.url === '/back',
  '明文请求上屏',
);
send({
  t: 'http.respond',
  reqId: backEvent.http.reqId,
  status: 204,
  bodyB64: '',
});
const plainStatus = await plainReply;
check('切回后明文请求正常', plainStatus === 204, String(plainStatus));

console.log('\n[7] 快速连续切换（模拟连点）');
inbox.length = 0;
// 连发三条，不做任何等待：最终状态应该以最后一条为准
send({ t: 'config', protocol: 'http', config: { httpTls: true } });
send({ t: 'config', protocol: 'http', config: { httpTls: false } });
send({ t: 'config', protocol: 'http', config: { httpTls: true } });
await sleep(2000);

const finalCfg = await waitFor(
  (m) => m.t === 'config' && m.protocol === 'http' && m.config?.httpTls === true,
  '最终为 HTTPS',
  8000,
);
check('最终配置为 HTTPS', finalCfg.config.httpTls === true);

const tlsWorks = await new Promise((resolve) => {
  const req = https.request(
    { host: HOST, port, path: '/rapid-final', method: 'GET', rejectUnauthorized: false, timeout: 4000 },
    (res) => {
      res.resume();
      resolve(true);
    },
  );
  req.on('error', () => resolve(false));
  req.on('timeout', () => {
    req.destroy();
    resolve(true); // 连上了但被挂起，也算 TLS 正常
  });
  req.end();
});
check('端口确实是 TLS 在监听', tlsWorks);

const switches = inbox.filter((m) => m.t === 'event' && /已切换为/.test(m.note ?? ''));
console.log('  切换事件条数:', switches.length);

ws.close();
console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
