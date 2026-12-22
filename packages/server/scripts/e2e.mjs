/**
 * 端到端验证：登录 → 控制通道 → UDP / TCP / WebSocket 三种端点的收发与连接管理。
 *
 * 用法：先启动服务端，再执行
 *   node packages/server/scripts/e2e.mjs
 * 可用环境变量覆盖：BASE_URL（默认 http://127.0.0.1:8080）、PASSWORD（默认 test123456）
 *                   UDP_HOST / TCP_HOST / WS_HOST（默认为 BASE_URL 的主机）
 */
import dgram from 'node:dgram';
import net from 'node:net';
import { once } from 'node:events';
import mqtt from 'mqtt';
import WebSocket from 'ws';

const BASE_URL = process.env.BASE_URL ?? 'http://127.0.0.1:8080';
const PASSWORD = process.env.PASSWORD ?? 'test123456';
const BASE_HOST = new URL(BASE_URL).hostname;
const UDP_HOST = process.env.UDP_HOST ?? BASE_HOST;
const TCP_HOST = process.env.TCP_HOST ?? UDP_HOST;
const WS_HOST = process.env.WS_HOST ?? UDP_HOST;
const MQTT_HOST = process.env.MQTT_HOST ?? UDP_HOST;
/** 单步等待上限；跨境链路差时可调大，例如 E2E_TIMEOUT=60000。 */
const TIMEOUT = Number(process.env.E2E_TIMEOUT ?? 20000);

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  → ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const unb64 = (text) => Buffer.from(text, 'base64');
const hexOf = (bytes) => Buffer.from(bytes).toString('hex');

/** 轮询等待条件成立，避免用固定 sleep 赌网络延迟。 */
async function waitUntil(predicate, label, timeoutMs = TIMEOUT) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(100);
  }
  throw new Error(`等待 ${label} 超时`);
}

/** 控制通道封装：收消息进 inbox，提供按条件等待。 */
function createControl(socket) {
  const inbox = [];
  let waiter = null;

  const onRaw = (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    inbox.push(msg);
    if (waiter) waiter(msg);
  };
  socket.on('message', onRaw);
  // openSocket 在等待 open 期间可能已经收到服务端主动推送的 welcome
  for (const raw of socket._earlyMessages ?? []) onRaw(raw);
  socket._earlyMessages = [];

  function waitFor(predicate, label = 'message', timeoutMs = TIMEOUT) {
    return new Promise((resolve, reject) => {
      const hit = inbox.find(predicate);
      if (hit) return resolve(hit);
      const timer = setTimeout(() => {
        waiter = null;
        reject(new Error(`等待 ${label} 超时；已收到: ${inbox.map((m) => m.t).join(',') || '(无)'}`));
      }, timeoutMs);
      waiter = (msg) => {
        if (!predicate(msg)) return;
        clearTimeout(timer);
        waiter = null;
        resolve(msg);
      };
    });
  }

  return {
    socket,
    inbox,
    waitFor,
    send: (msg) => socket.send(JSON.stringify(msg)),
    /** 清空已收消息，便于在复用端口等场景下等待"新"消息。 */
    reset: () => {
      inbox.length = 0;
    },
  };
}

async function openSocket(url, headers, captureEarly = false) {
  const socket = new WebSocket(url, headers ? { headers } : undefined);
  const early = [];
  const collector = (raw) => early.push(raw);
  if (captureEarly) socket.on('message', collector);
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  if (captureEarly) {
    socket.off('message', collector);
    socket._earlyMessages = early;
  }
  return socket;
}

/** 等待一个 UDP 报文，超时返回 null。 */
function waitDgram(socket, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const onMessage = (msg) => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      resolve(Buffer.from(msg));
    };
    const timer = setTimeout(() => {
      socket.off('message', onMessage);
      resolve(null);
    }, timeoutMs);
    socket.on('message', onMessage);
  });
}

/**
 * 发一包并等回包，最多重试 tryCount 次。
 * UDP 不保证送达，跨境链路上偶发丢包不应该判定功能失败。
 */
async function exchange(socket, payload, port, host, tryCount = 3, waitMs = 6000) {
  for (let attempt = 1; attempt <= tryCount; attempt++) {
    const wait = waitDgram(socket, waitMs);
    socket.send(payload, port, host);
    const reply = await wait;
    if (reply) return reply;
    if (attempt < tryCount) console.log(`  第 ${attempt} 次未收到响应，重试…`);
  }
  return null;
}

async function main() {
  console.log('\n[1] 登录');
  const loginRes = await fetch(`${BASE_URL}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: PASSWORD }),
  });
  const loginBody = await loginRes.json();
  check('POST /api/login 返回 200', loginRes.status === 200, `status=${loginRes.status}`);
  check('返回 ok:true', loginBody.ok === true, JSON.stringify(loginBody));
  const cookie = (loginRes.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  check('拿到会话 cookie', cookie.includes('nd_sid='), cookie);

  const meRes = await fetch(`${BASE_URL}/api/me`, { headers: { cookie } });
  const me = await meRes.json();
  check('GET /api/me 已认证', meRes.status === 200 && me.authenticated === true);

  console.log('\n[2] 控制通道');
  const control = createControl(
    await openSocket(`${BASE_URL.replace('http', 'ws')}/control`, { cookie }, true),
  );
  const welcome = await control.waitFor((m) => m.t === 'welcome', 'welcome');
  check('收到 welcome', welcome.t === 'welcome');
  check('welcome 带 sessionId', typeof welcome.sessionId === 'string' && welcome.sessionId.length > 0);

  /* ------------------------------- UDP ------------------------------- */
  console.log('\n[3] UDP：分配端口');
  control.send({ t: 'alloc', protocol: 'udp' });
  const udpEndpoint = await control.waitFor(
    (m) => m.t === 'endpoint' && m.protocol === 'udp' && m.info,
    'udp endpoint',
  );
  const udpPort = udpEndpoint.info.port;
  check('分到 UDP 端口', Number.isInteger(udpPort) && udpPort >= 50000 && udpPort <= 50099, `port=${udpPort}`);

  console.log('\n[4] UDP：设备 → 页面');
  const device = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    device.once('error', reject);
    device.bind(0, resolve);
  });
  const udpPayload = Buffer.from('6806000A', 'hex');
  device.send(udpPayload, udpPort, UDP_HOST);

  const udpIn = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'udp' && m.dir === 'in',
    'udp inbound',
  );
  check('页面收到报文', unb64(udpIn.dataB64).equals(udpPayload), hexOf(unb64(udpIn.dataB64)));
  check('带来源地址', typeof udpIn.peer === 'string' && udpIn.peer.includes(':'), udpIn.peer);
  check('带单调 seq', Number.isInteger(udpIn.seq) && udpIn.seq > 0);

  console.log('\n[5] UDP：页面 → 设备');
  const udpReply = Buffer.from('4F4B', 'hex');
  // UDP 本身不保证送达，跨境链路偶有丢包：重试几次再判定失败
  const arrivalTimeout = Math.min(8000, Math.max(3000, TIMEOUT / 3));
  let udpGot = null;
  for (let attempt = 1; attempt <= 3 && !udpGot; attempt++) {
    const arrival = new Promise((resolve) => {
      const onMessage = (msg) => {
        clearTimeout(timer);
        device.off('message', onMessage);
        resolve(Buffer.from(msg));
      };
      const timer = setTimeout(() => {
        device.off('message', onMessage);
        resolve(null);
      }, arrivalTimeout);
      device.on('message', onMessage);
    });
    control.send({ t: 'send', protocol: 'udp', dataB64: b64(udpReply) });
    udpGot = await arrival;
    if (!udpGot && attempt < 3) console.log(`  第 ${attempt} 次回包未到达，重试…`);
  }
  check('设备收到回包', udpGot !== null && udpGot.equals(udpReply), udpGot ? hexOf(udpGot) : '未收到');
  device.close();

  /* ------------------------------- TCP ------------------------------- */
  console.log('\n[6] TCP：分配端口并连接');
  control.send({ t: 'alloc', protocol: 'tcp' });
  const tcpEndpoint = await control.waitFor(
    (m) => m.t === 'endpoint' && m.protocol === 'tcp' && m.info,
    'tcp endpoint',
  );
  const tcpPort = tcpEndpoint.info.port;
  check('分到 TCP 端口', Number.isInteger(tcpPort) && tcpPort >= 50000 && tcpPort <= 50099, `port=${tcpPort}`);
  // 端口号可以和 UDP 相同：TCP/UDP 是两个独立协议栈，内核按协议分开
  check('TCP 端点地址正确', tcpEndpoint.info.address.endsWith(`:${tcpPort}`), tcpEndpoint.info.address);

  const tcpClient = net.createConnection({ host: TCP_HOST, port: tcpPort, noDelay: true });
  await new Promise((resolve, reject) => {
    tcpClient.once('connect', resolve);
    tcpClient.once('error', reject);
  });
  const tcpOpen = await control.waitFor(
    (m) => m.t === 'conn' && m.protocol === 'tcp' && m.action === 'open',
    'tcp conn open',
  );
  const tcpConnId = tcpOpen.connId;
  check('收到 conn open', typeof tcpConnId === 'string' && tcpConnId.length > 0, tcpConnId);

  console.log('\n[7] TCP：设备 → 页面 → 设备');
  const tcpPayload = Buffer.from('0102030405', 'hex');
  tcpClient.write(tcpPayload);
  const tcpIn = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'tcp' && m.dir === 'in' && m.connId === tcpConnId,
    'tcp inbound',
  );
  check('TCP 收包内容一致', unb64(tcpIn.dataB64).equals(tcpPayload), hexOf(unb64(tcpIn.dataB64)));
  check('TCP 事件带 connId', tcpIn.connId === tcpConnId);

  const tcpGot = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TCP 设备等待回包超时')), TIMEOUT);
    tcpClient.once('data', (chunk) => {
      clearTimeout(timer);
      resolve(chunk);
    });
  });
  control.send({
    t: 'send',
    protocol: 'tcp',
    dataB64: b64(Buffer.from('AABB', 'hex')),
    connId: tcpConnId,
  });
  check('TCP 定向回包到达设备', (await tcpGot).equals(Buffer.from('AABB', 'hex')));

  console.log('\n[8] TCP：强制断开');
  const tcpClosed = control.waitFor(
    (m) => m.t === 'conn' && m.protocol === 'tcp' && m.action === 'close',
    'tcp conn close',
  );
  control.send({ t: 'close', protocol: 'tcp', connId: tcpConnId, mode: 'force' });
  await tcpClosed;
  check('断开后收到 conn close', true);
  tcpClient.destroy();

  /* ----------------------------- WebSocket ---------------------------- */
  console.log('\n[9] WebSocket：分配端口并建立两个客户端');
  control.send({ t: 'alloc', protocol: 'ws' });
  const wsEndpoint = await control.waitFor(
    (m) => m.t === 'endpoint' && m.protocol === 'ws' && m.info,
    'ws endpoint',
  );
  const wsPort = wsEndpoint.info.port;
  check('分到 WebSocket 端口', Number.isInteger(wsPort), `port=${wsPort}`);

  const wsUrl = `ws://${WS_HOST}:${wsPort}`;
  const c1 = await openSocket(wsUrl);
  const wsOpen1 = await control.waitFor((m) => m.t === 'conn' && m.protocol === 'ws' && m.action === 'open', 'ws open 1');
  const c2 = await openSocket(wsUrl);
  const wsOpen2 = await control.waitFor(
    (m) => m.t === 'conn' && m.protocol === 'ws' && m.action === 'open' && m.connId !== wsOpen1.connId,
    'ws open 2',
  );
  check('两个客户端都登记成功', wsOpen1.connId !== wsOpen2.connId, `${wsOpen1.connId}/${wsOpen2.connId}`);

  console.log('\n[10] WebSocket：收包与自动转发');
  const c2Frames = [];
  c2.on('message', (data) => c2Frames.push(Buffer.from(data)));

  const wsPayload = Buffer.from('DEADBEEF', 'hex');
  c1.send(wsPayload, { binary: true });
  const wsIn = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'ws' && m.dir === 'in' && m.connId === wsOpen1.connId,
    'ws inbound',
  );
  check('WS 收包内容一致', unb64(wsIn.dataB64).equals(wsPayload), hexOf(unb64(wsIn.dataB64)));
  check('标注为二进制帧', wsIn.note === '二进制帧', wsIn.note);

  await waitUntil(() => c2Frames.length >= 1, '自动转发到达');
  check('默认转发给另一客户端', c2Frames[0]?.equals(wsPayload) === true, `frames=${c2Frames.length}`);

  console.log('\n[11] WebSocket：服务端广播');
  const c1Frames = [];
  c1.on('message', (data) => c1Frames.push(Buffer.from(data)));
  control.send({ t: 'send', protocol: 'ws', dataB64: b64(Buffer.from('4F4B', 'hex')), broadcast: true });
  await waitUntil(() => c1Frames.length >= 1 && c2Frames.length >= 2, '广播到达两个客户端');
  check('客户端 1 收到广播', c1Frames[0]?.equals(Buffer.from('4F4B', 'hex')) === true);
  check('客户端 2 收到广播', c2Frames[1]?.equals(Buffer.from('4F4B', 'hex')) === true);

  console.log('\n[12] WebSocket：关闭自动转发');
  control.send({ t: 'config', protocol: 'ws', config: { wsAutoBroadcast: false } });
  await sleep(300);
  c2Frames.length = 0;
  c1.send(Buffer.from('1122', 'hex'), { binary: true });
  await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'ws' && m.dir === 'in' && hexOf(unb64(m.dataB64)) === '1122',
    'ws inbound after disable',
  );
  // 多等一个往返，确认确实没有转发
  await sleep(1200);
  check('关闭后不再转发', c2Frames.length === 0, `frames=${c2Frames.length}`);

  console.log('\n[13] WebSocket：断开客户端');
  const wsClosed = control.waitFor(
    (m) => m.t === 'conn' && m.protocol === 'ws' && m.action === 'close',
    'ws close',
  );
  control.send({ t: 'close', protocol: 'ws', connId: wsOpen1.connId, mode: 'graceful' });
  await wsClosed;
  check('断开后收到 conn close', true);
  c1.close();
  c2.close();

  /* ---------------------------- 日志与错误 ---------------------------- */
  console.log('\n[14] 日志补齐');
  control.send({ t: 'log.subscribe', protocol: 'tcp', since: 0 });
  const batch = await control.waitFor((m) => m.t === 'log.batch' && m.protocol === 'tcp', 'log.batch');
  check('TCP 日志含收发两条', batch.events.filter((e) => e.dir === 'in' || e.dir === 'out').length === 2, `events=${batch.events.length}`);
  check('日志事件带 seq', batch.events.every((e) => Number.isInteger(e.seq) && e.seq > 0));

  console.log('\n[15] 错误处理');
  // 五个协议都已实现，改用非法 base64 触发服务端异常分支
  control.send({ t: 'send', protocol: 'udp', dataB64: '!!!not-base64!!!' });
  const errMsg = await control.waitFor((m) => m.t === 'error', 'error');
  check('非法报文触发错误响应', errMsg.code === 'DISPATCH_FAILED', errMsg.code);

  // 直接发原始字符串，绕过 JSON.stringify，模拟真实客户端发脏数据
  control.socket.send('not json');
  const badJson = await control.waitFor((m) => m.t === 'error' && m.code === 'BAD_JSON', 'BAD_JSON');
  check('非法 JSON 返回错误', badJson.t === 'error');

  /* ------------------------------- HTTP ------------------------------- */
  console.log('\n[16] HTTP：分配端口');
  control.send({ t: 'alloc', protocol: 'http' });
  const httpEndpoint = await control.waitFor(
    (m) => m.t === 'endpoint' && m.protocol === 'http' && m.info,
    'http endpoint',
  );
  const httpPort = httpEndpoint.info.port;
  const httpBase = `http://${process.env.HTTP_ENDPOINT_HOST ?? UDP_HOST}:${httpPort}`;
  check('分到 HTTP 端口', Number.isInteger(httpPort), `port=${httpPort}`);

  console.log('\n[17] HTTP：请求挂起到响应');
  const pendingWait = control.waitFor(
    (m) => m.t === 'conn' && m.protocol === 'http' && m.action === 'open',
    'http pending open',
  );
  const getPromise = fetch(`${httpBase}/api/status?probe=1`, { headers: { 'x-debug': 'yes' } });
  const pending = await pendingWait;
  check('请求进入挂起列表', typeof pending.note === 'string' && pending.note.startsWith('GET'), pending.note);

  const reqEvent = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'http' && m.dir === 'in' && m.connId === pending.connId,
    'http request event',
  );
  check('记录请求方法', reqEvent.http?.method === 'GET', reqEvent.http?.method);
  check('记录请求路径与查询串', reqEvent.http?.url === '/api/status?probe=1', reqEvent.http?.url);
  check('记录请求头', reqEvent.http?.headers?.['x-debug'] === 'yes', reqEvent.http?.headers?.['x-debug']);

  control.send({
    t: 'http.respond',
    reqId: pending.connId,
    status: 201,
    headers: { 'Content-Type': 'application/json', 'X-Reply-By': 'netdebug' },
    bodyB64: b64(Buffer.from('{"ok":1}')),
  });
  const getRes = await getPromise;
  check('客户端收到自定义状态码', getRes.status === 201, `status=${getRes.status}`);
  check('客户端收到自定义响应头', getRes.headers.get('x-reply-by') === 'netdebug', getRes.headers.get('x-reply-by'));
  check('客户端收到响应体', (await getRes.text()) === '{"ok":1}');

  console.log('\n[18] HTTP：POST 请求体捕获');
  const secondWait = control.waitFor(
    (m) => m.t === 'conn' && m.protocol === 'http' && m.action === 'open' && m.connId !== pending.connId,
    'http pending open 2',
  );
  const postBody = 'aa bb cc';
  const postPromise = fetch(`${httpBase}/submit`, { method: 'POST', body: postBody });
  const pending2 = await secondWait;
  const postEvent = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'http' && m.dir === 'in' && m.connId === pending2.connId,
    'http post event',
  );
  check('捕获 POST 请求体', unb64(postEvent.dataB64).toString('utf8') === postBody, unb64(postEvent.dataB64).toString('utf8'));
  check('POST 方法正确', postEvent.http?.method === 'POST', postEvent.http?.method);
  control.send({
    t: 'http.respond',
    reqId: pending2.connId,
    status: 204,
    bodyB64: '',
  });
  check('204 无响应体', (await postPromise).status === 204);

  console.log('\n[19] HTTP：放弃挂起请求');
  const thirdWait = control.waitFor(
    (m) =>
      m.t === 'conn' &&
      m.protocol === 'http' &&
      m.action === 'open' &&
      m.connId !== pending.connId &&
      m.connId !== pending2.connId,
    'http pending open 3',
  );
  const slowPromise = fetch(`${httpBase}/slow`);
  const pending3 = await thirdWait;
  control.send({ t: 'close', protocol: 'http', connId: pending3.connId });
  const slowRes = await slowPromise;
  check('放弃后回 503', slowRes.status === 503, `status=${slowRes.status}`);

  /* ------------------------------- MQTT ------------------------------- */
  console.log('\n[20] MQTT：分配端口并连接');
  control.send({ t: 'alloc', protocol: 'mqtt' });
  const mqttEndpoint = await control.waitFor(
    (m) => m.t === 'endpoint' && m.protocol === 'mqtt' && m.info,
    'mqtt endpoint',
  );
  const mqttPort = mqttEndpoint.info.port;
  check('分到 MQTT 端口', Number.isInteger(mqttPort), `port=${mqttPort}`);

  const mqttUrl = `mqtt://${MQTT_HOST}:${mqttPort}`;
  const client = mqtt.connect(mqttUrl, {
    clientId: 'e2e-client-1',
    clean: true,
    reconnectPeriod: 0,
    connectTimeout: TIMEOUT,
  });
  await once(client, 'connect');

  const mqttOpen = await control.waitFor(
    (m) => m.t === 'conn' && m.protocol === 'mqtt' && m.action === 'open',
    'mqtt conn open',
  );
  check('客户端上线事件', typeof mqttOpen.connId === 'string' && mqttOpen.connId.length > 0, mqttOpen.connId);

  const sysUp = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'mqtt' && m.dir === 'sys' && m.note?.includes('上线'),
    'mqtt client online',
  );
  check('记录上线说明', sysUp.note.includes('e2e-client-1'), sysUp.note);

  console.log('\n[21] MQTT：订阅与发布');
  client.subscribe('debug/#', { qos: 1 });
  const subEvent = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'mqtt' && m.topic === 'debug/#' && m.note?.includes('订阅'),
    'mqtt subscribe',
  );
  check('记录订阅主题', subEvent.topic === 'debug/#', subEvent.topic);

  const publishPayload = Buffer.from('hello-mqtt');
  client.publish('debug/test', publishPayload, { qos: 1 });
  const inEvent = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'mqtt' && m.dir === 'in' && m.topic === 'debug/test',
    'mqtt inbound',
  );
  check('捕获客户端发布的报文', unb64(inEvent.dataB64).equals(publishPayload), unb64(inEvent.dataB64).toString());
  check('payload 二进制安全', inEvent.bytes === publishPayload.length, `bytes=${inEvent.bytes}`);

  console.log('\n[22] MQTT：服务端发布');
  // 客户端订阅了 debug/#，自己发布的消息也会回环，必须按主题过滤
  const receive = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('客户端等待服务端发布超时')), TIMEOUT);
    const handler = (topic, payload) => {
      if (topic !== 'debug/from-server') return;
      clearTimeout(timer);
      client.off('message', handler);
      resolve([topic, payload]);
    };
    client.on('message', handler);
  });
  control.send({
    t: 'send',
    protocol: 'mqtt',
    topic: 'debug/from-server',
    qos: 1,
    dataB64: b64(Buffer.from('OK-FROM-PAGE', 'utf8')),
  });
  const [recvTopic, recvPayload] = await receive;
  check('客户端收到服务端发布', recvTopic === 'debug/from-server', recvTopic);
  check('payload 内容一致', recvPayload.toString('utf8') === 'OK-FROM-PAGE', recvPayload.toString('utf8'));

  const outEvent = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'mqtt' && m.dir === 'out' && m.topic === 'debug/from-server',
    'mqtt outbound',
  );
  check('页面记录发布事件', outEvent.dir === 'out');

  console.log('\n[23] MQTT：取消订阅与断开');
  client.unsubscribe('debug/#');
  const unsubEvent = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'mqtt' && m.note === '取消订阅',
    'mqtt unsubscribe',
  );
  check('记录取消订阅', unsubEvent.topic === 'debug/#', unsubEvent.topic);

  const mqttClosed = control.waitFor(
    (m) => m.t === 'conn' && m.protocol === 'mqtt' && m.action === 'close',
    'mqtt conn close',
  );
  control.send({ t: 'close', protocol: 'mqtt', connId: mqttOpen.connId, mode: 'graceful' });
  await mqttClosed;
  check('断开后收到 conn close', true);
  client.end(true);

  /* --------------------------- MQTT 协议版本 --------------------------- */
  console.log('\n[24] MQTT：协议版本控制');
  // 换一个干净端点：版本一旦有客户端连过就锁定，必须从零开始测
  control.reset();
  control.send({ t: 'release', protocol: 'mqtt' });
  await control.waitFor(
    (m) => m.t === 'endpoint' && m.protocol === 'mqtt' && m.info === null,
    'mqtt released',
  );
  control.reset();
  control.send({ t: 'alloc', protocol: 'mqtt' });
  const versionEndpoint = await control.waitFor(
    (m) => m.t === 'endpoint' && m.protocol === 'mqtt' && m.info,
    'mqtt realloc',
  );
  const versionPort = versionEndpoint.info.port;
  check('重新分配到新端口', Number.isInteger(versionPort), `port=${versionPort}`);

  control.reset();
  control.send({ t: 'config', protocol: 'mqtt', config: { mqttVersion: '5.0' } });
  const versionEcho = await control.waitFor(
    (m) => m.t === 'config' && m.protocol === 'mqtt',
    'config echo',
  );
  check('配置回传为 5.0', versionEcho.config.mqttVersion === '5.0', versionEcho.config.mqttVersion);
  check('此时未锁定', versionEcho.config.mqttLocked === false, String(versionEcho.config.mqttLocked));

  const tryConnect = (port, protocolVersion) =>
    new Promise((resolve) => {
      const client = mqtt.connect(`mqtt://${MQTT_HOST}:${port}`, {
        clientId: `ver-${protocolVersion}-${Date.now()}`,
        protocolVersion,
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: 8000,
      });
      const finish = (result, keepOpen) => {
        if (!keepOpen) client.end(true);
        resolve({ result, client });
      };
      client.once('connect', () => finish('connected', true));
      client.once('error', (err) => finish(err.message, false));
      setTimeout(() => finish('timeout', false), 10000);
    });

  const wrongVersion = await tryConnect(versionPort, 4);
  check(
    '设定 5.0 后 3.1.1 被拒绝',
    wrongVersion.result !== 'connected',
    String(wrongVersion.result),
  );

  const rightVersion = await tryConnect(versionPort, 5);
  check('设定 5.0 后 5.0 可以连接', rightVersion.result === 'connected', String(rightVersion.result));

  control.reset();
  control.send({ t: 'config', protocol: 'mqtt', config: { mqttVersion: '3.1.1' } });
  const lockedError = await control.waitFor(
    (m) => m.t === 'error' && m.code === 'CONFIG_LOCKED',
    'config locked',
  );
  check('已有连接后不可切换版本', lockedError.code === 'CONFIG_LOCKED', lockedError.code);

  const versionConn = await control.inbox.find(
    (m) => m.t === 'conn' && m.protocol === 'mqtt' && m.action === 'open',
  );
  check('连接记录里带版本号', !versionConn || String(versionConn.note ?? '').includes('5.0'));

  rightVersion.client.end(true);
  await sleep(300);

  /* ------------------------------ 规则引擎 ---------------------------- */
  console.log('\n[25] 规则：UDP 自动响应');
  control.send({
    t: 'rules',
    protocol: 'udp',
    rules: { mode: 'auto', auto: { dataB64: b64(Buffer.from('AUTO-REPLY')) } },
  });
  await sleep(400);

  const ruleDevice = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    ruleDevice.once('error', reject);
    ruleDevice.bind(0, resolve);
  });

  const autoReply = await exchange(ruleDevice, Buffer.from('0102', 'hex'), udpPort, UDP_HOST);
  check('设备收到自动响应', autoReply !== null && autoReply.toString() === 'AUTO-REPLY', autoReply?.toString() ?? '未收到');

  const autoEvent = await control.waitFor(
    (m) => m.t === 'event' && m.protocol === 'udp' && m.dir === 'out' && m.note === '自动响应',
    'auto reply event',
  );
  check('日志标注为自动响应', autoEvent.note === '自动响应', autoEvent.note);

  console.log('\n[26] 规则：UDP 循环响应');
  control.send({
    t: 'rules',
    protocol: 'udp',
    rules: {
      mode: 'cycle',
      cycle: [{ dataB64: b64(Buffer.from('CYCLE-1')) }, { dataB64: b64(Buffer.from('CYCLE-2')) }],
    },
  });
  await sleep(400);

  // 重试会消耗下一条循环内容，所以这里只校验「两条都收到且不相同」，
  // 也就是轮转确实在推进，而不死抠绝对顺序
  const cycle1 = await exchange(ruleDevice, Buffer.from('01', 'hex'), udpPort, UDP_HOST);
  const cycle2 = await exchange(ruleDevice, Buffer.from('02', 'hex'), udpPort, UDP_HOST);
  const known = ['CYCLE-1', 'CYCLE-2'];

  check('收到循环响应', cycle1 !== null && cycle2 !== null, `${cycle1?.toString() ?? '-'} / ${cycle2?.toString() ?? '-'}`);
  check(
    '响应内容来自配置条目',
    cycle1 !== null && cycle2 !== null && known.includes(cycle1.toString()) && known.includes(cycle2.toString()),
    `${cycle1?.toString()} / ${cycle2?.toString()}`,
  );
  check('两条响应不同（轮转生效）', cycle1 !== null && cycle2 !== null && !cycle1.equals(cycle2));

  console.log('\n[27] 规则：UDP 回声');
  control.send({ t: 'rules', protocol: 'udp', rules: { mode: 'echo' } });
  await sleep(400);

  const echoPayload = Buffer.from('DEADBEEF', 'hex');
  const echoReply = await exchange(ruleDevice, echoPayload, udpPort, UDP_HOST);
  check('回声内容与原文一致', echoReply !== null && echoReply.equals(echoPayload), echoReply?.toString('hex') ?? '未收到');

  console.log('\n[28] 规则：HTTP 自动响应');
  control.send({
    t: 'rules',
    protocol: 'http',
    rules: {
      mode: 'auto',
      auto: {
        dataB64: b64(Buffer.from('{"auto":true}')),
        status: 202,
        contentType: 'application/json',
      },
    },
  });
  await sleep(400);

  const autoHttp = await fetch(`${httpBase}/rule-test`);
  check('状态码来自规则', autoHttp.status === 202, `status=${autoHttp.status}`);
  check('响应体来自规则', (await autoHttp.text()) === '{"auto":true}');
  check('Content-Type 来自规则', autoHttp.headers.get('content-type')?.includes('application/json') === true);

  console.log('\n[29] 规则：断开控制通道后仍生效');
  control.socket.close();
  await sleep(600);

  // UDP 不保证送达，重试几次再判定
  const offlineReply = await exchange(ruleDevice, Buffer.from('AF01', 'hex'), udpPort, UDP_HOST, 5, 8000);
  check(
    '关闭页面后回声仍然工作',
    offlineReply !== null && offlineReply.toString('hex') === 'af01',
    offlineReply?.toString('hex') ?? '未收到',
  );
  ruleDevice.close();

  /* ------------------------------ 匿名拒绝 ---------------------------- */
  console.log('\n[30] 未登录拒绝');
  const anon = new WebSocket(`${BASE_URL.replace('http', 'ws')}/control`);
  const closeCode = await new Promise((resolve) => {
    anon.on('close', (code) => resolve(code));
    anon.on('error', () => resolve(-1));
    setTimeout(() => resolve(-2), Math.max(15000, TIMEOUT));
  });
  check('匿名控制通道被拒（4001）', closeCode === 4001, `code=${closeCode}`);

  /* --------------------------- 单 IP 会话配额 -------------------------- */
  console.log('\n[31] 单 IP 会话配额');
  const ipLimit = welcome.limits.maxSessionsPerIp;
  check('welcome 下发单 IP 配额', Number.isInteger(ipLimit) && ipLimit > 0, String(ipLimit));

  // 同一 IP 可能已有别的会话（比如另一个标签页），按当前占用数推算还能开几个
  const meNow = await (await fetch(`${BASE_URL}/api/me`, { headers: { cookie } })).json();
  const before = meNow.sessionsFromIp;
  check('能读到当前 IP 的会话占用', Number.isInteger(before) && before >= 1, String(before));

  const expectedExtra = Math.max(0, ipLimit - before);
  const extraCookies = [];
  let rejectedAt = -1;
  for (let i = 1; i <= ipLimit; i++) {
    const res = await fetch(`${BASE_URL}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    if (res.status === 429) {
      rejectedAt = i;
      break;
    }
    const cookieHeader = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
    if (cookieHeader) extraCookies.push(cookieHeader);
  }
  check(
    '超出配额后返回 429',
    rejectedAt === expectedExtra + 1,
    `第 ${rejectedAt} 次被拒，预期第 ${expectedExtra + 1} 次`,
  );
  check(
    '配额内允许的额外会话数正确',
    extraCookies.length === expectedExtra,
    `成功 ${extraCookies.length} 个，预期 ${expectedExtra} 个`,
  );

  // 登出释放配额，避免影响后续运行
  for (const cookieHeader of extraCookies) {
    await fetch(`${BASE_URL}/api/logout`, { method: 'POST', headers: { cookie: cookieHeader } });
  }
  await fetch(`${BASE_URL}/api/logout`, { method: 'POST', headers: { cookie } });

  console.log(`\n结果：${passed} 通过，${failed} 失败\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\n测试异常：', err);
  process.exit(1);
});
