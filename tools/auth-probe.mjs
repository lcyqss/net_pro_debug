/**
 * 认证探针：验证账号登录、/api/me 归属、以及重启后登录态是否保留。
 *
 * 用法：
 *   node tools/auth-probe.mjs login  <baseUrl> <user> <pass>
 *   node tools/auth-probe.mjs resume <baseUrl> <cookieFile>
 */
import fs from 'node:fs';

const mode = process.argv[2] ?? 'login';
const baseUrl = process.argv[3] ?? 'http://127.0.0.1:8099';

async function login(user, pass, cookieFile) {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: user, password: pass }),
  });
  const body = await res.json();
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  console.log(`login: HTTP ${res.status}`, JSON.stringify(body));
  if (cookie) {
    fs.writeFileSync(cookieFile, cookie);
    console.log(`cookie 已保存到 ${cookieFile}`);
  }
  return res.status === 200 && body.ok;
}

async function me(cookie) {
  const res = await fetch(`${baseUrl}/api/me`, { headers: { cookie } });
  const body = await res.json();
  console.log(`me: HTTP ${res.status}`, JSON.stringify({
    authenticated: body.authenticated,
    authMode: body.authMode,
    user: body.user,
    sessionId: body.sessionId ? `${String(body.sessionId).slice(0, 8)}…` : null,
  }));
  return res.status === 200;
}

if (mode === 'login') {
  const user = process.argv[4] ?? 'admin';
  const pass = process.argv[5] ?? 'admin12345';
  const cookieFile = process.argv[6] ?? 'tools/.auth-cookie.txt';
  const ok = await login(user, pass, cookieFile);
  if (ok) {
    const cookie = fs.readFileSync(cookieFile, 'utf8');
    await me(cookie);
  }
  process.exit(ok ? 0 : 1);
}

const cookieFile = process.argv[4] ?? 'tools/.auth-cookie.txt';
if (!fs.existsSync(cookieFile)) {
  console.error('没有保存的 cookie，请先执行 login');
  process.exit(1);
}
const cookie = fs.readFileSync(cookieFile, 'utf8').trim();
const ok = await me(cookie);
console.log(ok ? '→ 重启后仍处于登录态' : '→ 重启后登录态丢失');
process.exit(ok ? 0 : 1);
