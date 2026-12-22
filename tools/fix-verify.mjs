/**
 * 验证两处修复：
 *  1. 账号登录失败必须计入 IP 限流（换用户名也不能绕过）
 *  2. /api/me 应该重新下发 cookie，实现滑动续期
 */
const BASE = process.argv[2] ?? 'http://127.0.0.1:8100';

async function login(username, password) {
  const res = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})), res };
}

console.log('[M8] /api/me 是否刷新 cookie');
const ok = await login('admin', 'admin12345');
const cookie = (ok.res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
const me = await fetch(`${BASE}/api/me`, { headers: { cookie } });
const setCookie = me.headers.getSetCookie?.() ?? [];
console.log('  登录后 /api/me 的 Set-Cookie 条数:', setCookie.length);
console.log(setCookie.length > 0 ? '  ✓ 会刷新 cookie' : '  ✗ 没有刷新 cookie');

console.log('\n[H1] 换用户名连续失败是否触发 IP 限流');
let firstLock = 0;
let lockedBody = null;
for (let i = 1; i <= 22; i++) {
  const res = await login(`nobody_${i}`, 'wrong-password');
  if (res.status === 429 && !firstLock) {
    firstLock = i;
    lockedBody = res.body;
  }
}
console.log('  第', firstLock || '—', '次开始返回 429');
console.log('  提示文案:', lockedBody?.error ?? '(无)');
console.log(firstLock > 0 ? '  ✓ IP 维度限流生效' : '  ✗ 换用户名可无限尝试');
