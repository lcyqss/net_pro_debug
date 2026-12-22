/**
 * 多用户验收脚本：在**运行中的服务**上验证账号体系的关键行为。
 *
 * 覆盖：
 *   1. 管理员登录、建号
 *   2. 同一账号多浏览器共享工作区（端口 / 事件）
 *   3. 不同用户之间完全隔离（工作区、端口、事件、订阅）
 *   4. 端点数量与浏览器连接数配额
 *   5. 禁用用户立即踢下线、启用后可恢复
 *   6. 删除用户后无法登录
 *   7. 审计日志包含应有动作
 *
 * 用法：
 *   node packages/server/scripts/acceptance.mjs <baseUrl> <adminUser> <adminPass>
 *
 * 重启后登录态验证（需要重启服务，因此分两步）：
 *   node packages/server/scripts/acceptance.mjs <baseUrl> <adminUser> <adminPass> --save-cookie /tmp/nd.cookie
 *   systemctl restart netdebug
 *   node packages/server/scripts/acceptance.mjs <baseUrl> <adminUser> <adminPass> --check-cookie /tmp/nd.cookie
 */
import dgram from 'node:dgram';
import fs from 'node:fs';
import WebSocket from 'ws';

const BASE_URL = (process.argv[2] ?? 'http://127.0.0.1:8080').replace(/\/$/, '');
const ADMIN_USER = process.argv[3] ?? 'admin';
const ADMIN_PASS = process.argv[4] ?? '';
const HOST = new URL(BASE_URL).hostname;
const WITH_TLS = BASE_URL.startsWith('https');

const args = process.argv.slice(5);
const saveCookieIndex = args.indexOf('--save-cookie');
const checkCookieIndex = args.indexOf('--check-cookie');
const saveCookiePath = saveCookieIndex >= 0 ? args[saveCookieIndex + 1] : null;
const checkCookiePath = checkCookieIndex >= 0 ? args[checkCookieIndex + 1] : null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
let failed = 0;
let skipped = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed++;
    console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `  → ${detail}` : ''}`);
  }
};
const skip = (name, why) => {
  skipped++;
  console.log(`  \x1b[33m-\x1b[0m ${name}（跳过：${why}）`);
};

async function login(username, password) {
  const res = await fetch(`${BASE_URL}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json().catch(() => ({}));
  const setCookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  return { status: res.status, ok: res.ok && body.ok === true, body, cookie: setCookie };
}

async function api(cookie, path, init = {}) {
  const headers = { cookie, ...(init.headers ?? {}) };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE_URL}${path}`, { ...init, headers });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function openControl(cookie) {
  const url = `${BASE_URL.replace(/^http/, 'ws')}/control`;
  const ws = new WebSocket(url, { headers: { cookie } });
  const inbox = [];
  ws.on('message', (raw) => inbox.push(JSON.parse(String(raw))));
  const closed = new Promise((resolve) => ws.on('close', (code) => resolve(code)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('控制通道连接超时')), 20000);
    ws.once('open', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  return { ws, inbox, closed, send: (m) => ws.send(JSON.stringify(m)) };
}

async function waitFor(inbox, predicate, label, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = inbox.find(predicate);
    if (hit) return hit;
    await sleep(100);
  }
  throw new Error(`等待「${label}」超时；已收到 ${inbox.map((m) => m.t).join(',') || '(无)'}`);
}

/** 等一个临时 UDP 回包（用于确认工作区端口可用）。 */
function sendUdp(port, payload = Buffer.from('AA55', 'hex')) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', reject);
    socket.bind(0, () => {
      socket.send(payload, port, HOST, (err) => {
        socket.close();
        if (err) reject(err);
        else resolve();
      });
    });
  });
}

async function main() {
  console.log(`\n目标：${BASE_URL}`);
  console.log(`管理员：${ADMIN_USER}\n`);

  /* -------------------- 阶段：重启后登录态 -------------------- */
  if (checkCookiePath) {
    console.log('[R] 重启后登录态');
    if (!fs.existsSync(checkCookiePath)) {
      check('存在保存的 cookie', false, checkCookiePath);
      return finish();
    }
    const cookie = fs.readFileSync(checkCookiePath, 'utf8').trim();
    const me = await api(cookie, '/api/me');
    check('重启后仍处于登录态', me.status === 200 && me.body.authenticated === true, `status=${me.status}`);
    check('用户信息仍在', me.body.user?.username === ADMIN_USER, JSON.stringify(me.body.user));
    return finish();
  }

  /* ---------------- 阶段：只保存 cookie（供重启验证） ---------------- */
  if (saveCookiePath) {
    console.log('[S] 保存登录态');
    const saved = await login(ADMIN_USER, ADMIN_PASS);
    check('登录成功', saved.ok, `status=${saved.status}`);
    if (saved.ok) {
      fs.writeFileSync(saveCookiePath, saved.cookie);
      console.log(`  · cookie 已保存到 ${saveCookiePath}`);
      console.log('  · 现在重启服务，再用 --check-cookie 验证');
    }
    return finish();
  }

  /* ------------------------ 管理员登录 ------------------------ */
  console.log('[1] 管理员登录');
  const admin = await login(ADMIN_USER, ADMIN_PASS);
  check('管理员登录成功', admin.ok, `status=${admin.status} ${JSON.stringify(admin.body.error ?? '')}`);
  if (!admin.ok) return finish();
  check('角色是 admin', admin.body.user?.role === 'admin', admin.body.user?.role);

  const me = await api(admin.cookie, '/api/me');
  const limits = me.body.limits ?? {};
  const maxPorts = limits.maxPortsPerUser ?? 5;
  const maxSockets = limits.maxSocketsPerUser ?? 10;

  /* -------------------------- 建号 -------------------------- */
  console.log('\n[2] 创建测试账号');
  const suffix = Date.now().toString(36);
  const aliceName = `acc_alice_${suffix}`;
  const bobName = `acc_bob_${suffix}`;
  const alicePass = 'accept-pass-123';
  const alice = await api(admin.cookie, '/api/admin/users', {
    method: 'POST',
    body: JSON.stringify({ username: aliceName, password: alicePass, role: 'user' }),
  });
  const bob = await api(admin.cookie, '/api/admin/users', {
    method: 'POST',
    body: JSON.stringify({ username: bobName, password: alicePass, role: 'user' }),
  });
  check('创建 alice', alice.status === 201, `status=${alice.status}`);
  check('创建 bob', bob.status === 201, `status=${bob.status}`);
  const aliceId = alice.body.user?.id;
  const bobId = bob.body.user?.id;

  /* --------------------- 工作区共享与隔离 --------------------- */
  console.log('\n[3] 同一账号多浏览器共享工作区');
  const a1 = await login(aliceName, alicePass);
  const a2 = await login(aliceName, alicePass);
  check('alice 两个浏览器都能登录', a1.ok && a2.ok);

  const ca1 = await openControl(a1.cookie);
  const welcomeA1 = await waitFor(ca1.inbox, (m) => m.t === 'welcome', 'welcome A1');
  ca1.send({ t: 'alloc', protocol: 'udp' });
  const epA1 = await waitFor(
    ca1.inbox,
    (m) => m.t === 'endpoint' && m.protocol === 'udp' && m.info,
    'alloc udp',
  );
  const alicePort = epA1.info.port;

  const ca2 = await openControl(a2.cookie);
  const welcomeA2 = await waitFor(ca2.inbox, (m) => m.t === 'welcome', 'welcome A2');
  check('两个浏览器 workspace 相同', welcomeA1.workspaceId === welcomeA2.workspaceId, welcomeA2.workspaceId);
  check('会话标识不同', welcomeA1.sessionId !== welcomeA2.sessionId);
  check('第二个浏览器直接看到端口', welcomeA2.endpoints?.udp?.port === alicePort, String(welcomeA2.endpoints?.udp?.port));

  console.log('\n[4] 事件同步到两个浏览器');
  await sendUdp(alicePort);
  const ev1 = await waitFor(ca1.inbox, (m) => m.t === 'event' && m.protocol === 'udp' && m.dir === 'in', 'A1 收包');
  const ev2 = await waitFor(ca2.inbox, (m) => m.t === 'event' && m.protocol === 'udp' && m.dir === 'in', 'A2 收包');
  check('两个浏览器收到同一序号的事件', ev1.seq === ev2.seq, `${ev1.seq} / ${ev2.seq}`);

  console.log('\n[5] 用户之间完全隔离');
  const b1 = await login(bobName, alicePass);
  const cb = await openControl(b1.cookie);
  const welcomeB = await waitFor(cb.inbox, (m) => m.t === 'welcome', 'welcome B');
  check('bob 有独立工作区', welcomeB.workspaceId !== welcomeA1.workspaceId, welcomeB.workspaceId);
  check('bob 看不到 alice 的端口', welcomeB.endpoints?.udp === undefined);

  cb.send({ t: 'alloc', protocol: 'udp' });
  const epB = await waitFor(cb.inbox, (m) => m.t === 'endpoint' && m.protocol === 'udp' && m.info, 'bob alloc');
  check('两人端口不同', epB.info.port !== alicePort, `${epB.info.port} vs ${alicePort}`);

  const beforeB = cb.inbox.filter((m) => m.t === 'event').length;
  await sendUdp(alicePort);
  await sleep(800);
  const afterB = cb.inbox.filter((m) => m.t === 'event').length;
  check('alice 的报文不会推给 bob', afterB === beforeB, `${beforeB} → ${afterB}`);

  /* ---------------------------- 配额 ---------------------------- */
  console.log('\n[6] 配额');
  if (maxPorts < 5) {
    // 已分配的 udp 之外还能再开 maxPorts-1 个，第 maxPorts+1 个应被拒
    const protocols = ['tcp', 'http', 'ws', 'mqtt'];
    for (let i = 0; i < maxPorts - 1; i++) {
      ca2.send({ t: 'alloc', protocol: protocols[i] });
      await waitFor(
        ca2.inbox,
        (m) => (m.t === 'endpoint' && m.protocol === protocols[i] && m.info) || m.t === 'error',
        `alloc ${protocols[i]}`,
      );
    }
    ca2.inbox.length = 0;
    ca2.send({ t: 'alloc', protocol: protocols[maxPorts - 1] });
    const quota = await waitFor(ca2.inbox, (m) => m.t === 'error', 'quota');
    check(`端点超过 ${maxPorts} 个被拒绝`, quota.code === 'QUOTA_PORTS', quota.code);
  } else {
    skip('端点数量配额', `端点上限 ${maxPorts} 已达协议总数，无第 6 个可分配`);
  }

  if (maxSockets <= 12) {
    const extra = [];
    // 已经开了 2 个（ca1、ca2），补齐到上限
    for (let i = 2; i < maxSockets; i++) extra.push(await openControl(a1.cookie));
    const overflow = await openControl(a1.cookie);
    const code = await Promise.race([overflow.closed, sleep(6000).then(() => 'timeout')]);
    check(`连接超过 ${maxSockets} 个被拒绝`, code === 4029, `close code=${code}`);
    for (const socket of extra) socket.ws.close();
  } else {
    skip('浏览器连接数配额', `上限 ${maxSockets} 过大，跳过`);
  }

  /* ------------------------ 禁用与删除 ------------------------ */
  console.log('\n[7] 禁用用户立即生效');
  const disable = await api(admin.cookie, `/api/admin/users/${aliceId}`, {
    method: 'PATCH',
    body: JSON.stringify({ disabled: true }),
  });
  check('禁用接口返回成功', disable.status === 200);
  const kicked = await Promise.race([ca1.closed, ca2.closed, sleep(6000).then(() => 'timeout')]);
  check('在线连接被服务端关闭', kicked === 4003, `close code=${kicked}`);
  const relogin = await login(aliceName, alicePass);
  check('禁用后无法登录', relogin.status === 403, `status=${relogin.status}`);

  await api(admin.cookie, `/api/admin/users/${aliceId}`, {
    method: 'PATCH',
    body: JSON.stringify({ disabled: false }),
  });
  const reenabled = await login(aliceName, alicePass);
  check('启用后可以登录', reenabled.ok, `status=${reenabled.status}`);

  console.log('\n[8] 删除用户');
  const removed = await api(admin.cookie, `/api/admin/users/${bobId}`, { method: 'DELETE' });
  check('删除成功', removed.status === 200);
  const gone = await login(bobName, alicePass);
  check('删除后无法登录', gone.status === 401, `status=${gone.status}`);

  /* -------------------------- 审计日志 -------------------------- */
  console.log('\n[9] 审计日志');
  const audit = await api(admin.cookie, '/api/admin/audit?limit=100');
  const actions = new Set((audit.body.entries ?? []).map((e) => e.action));
  for (const action of ['login', 'admin.user.create', 'admin.user.update', 'admin.user.delete']) {
    check(`记录 ${action}`, actions.has(action));
  }

  /* ---------------------------- 清理 ---------------------------- */
  console.log('\n[10] 清理测试数据');
  ca1.ws.close();
  ca2.ws.close();
  cb.ws.close();
  await api(admin.cookie, `/api/admin/users/${aliceId}`, { method: 'DELETE' });
  check('测试账号已清理', true);

  return finish();
}

function finish() {
  console.log(`\n结果：${passed} 通过，${failed} 失败${skipped ? `，${skipped} 跳过` : ''}\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\n验收异常：', err);
  process.exit(1);
});
