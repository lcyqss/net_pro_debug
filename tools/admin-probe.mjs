/**
 * 管理接口探针：建号、越权、禁用、重置密码、删除、自我保护。
 * 用法：node tools/admin-probe.mjs <baseUrl> <adminUser> <adminPass>
 */
const baseUrl = process.argv[2] ?? 'http://127.0.0.1:8099';
const adminUser = process.argv[3] ?? 'admin';
const adminPass = process.argv[4] ?? 'admin12345';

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

async function login(username, password) {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const body = await res.json().catch(() => ({}));
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  return { status: res.status, body, cookie };
}

async function api(cookie, path, init = {}) {
  const headers = { cookie, ...(init.headers ?? {}) };
  // 只有带 body 时才声明 JSON，否则 Fastify 会把空体当成非法 JSON
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const me = async (cookie) => api(cookie, '/api/me');

console.log('[1] 管理员登录');
const admin = await login(adminUser, adminPass);
check('登录成功', admin.status === 200 && admin.body.ok === true, JSON.stringify(admin.body));
check('角色是 admin', admin.body.user?.role === 'admin');

console.log('\n[2] 查询用户列表');
let list = await api(admin.cookie, '/api/admin/users');
check('返回用户列表', list.status === 200 && Array.isArray(list.body.users));
check('包含自己', list.body.users?.some((u) => u.username === adminUser));

console.log('\n[3] 新建普通用户');
const username = `probe_${Date.now().toString(36)}`;
const created = await api(admin.cookie, '/api/admin/users', {
  method: 'POST',
  body: JSON.stringify({ username, password: 'user-pass-123', role: 'user' }),
});
check('创建成功 201', created.status === 201, `status=${created.status}`);
check('角色为 user', created.body.user?.role === 'user', created.body.user?.role);
const userId = created.body.user?.id;

const dup = await api(admin.cookie, '/api/admin/users', {
  method: 'POST',
  body: JSON.stringify({ username, password: 'user-pass-123' }),
});
check('重名返回 409', dup.status === 409, `status=${dup.status}`);

const badName = await api(admin.cookie, '/api/admin/users', {
  method: 'POST',
  body: JSON.stringify({ username: 'a', password: 'user-pass-123' }),
});
check('非法用户名返回 400', badName.status === 400, `status=${badName.status}`);

console.log('\n[4] 普通用户权限');
const alice = await login(username, 'user-pass-123');
check('普通用户能登录', alice.status === 200 && alice.body.ok === true);
const forbidden = await api(alice.cookie, '/api/admin/users');
check('访问管理接口返回 403', forbidden.status === 403, `status=${forbidden.status}`);

console.log('\n[5] 禁用用户会立即失效');
const disabled = await api(admin.cookie, `/api/admin/users/${userId}`, {
  method: 'PATCH',
  body: JSON.stringify({ disabled: true }),
});
check('禁用成功', disabled.status === 200 && disabled.body.user?.disabled === true);
const afterDisable = await me(alice.cookie);
check('原会话立即失效', afterDisable.status === 401, `status=${afterDisable.status}`);
const relogin = await login(username, 'user-pass-123');
check('禁用后无法登录 403', relogin.status === 403, `status=${relogin.status}`);

await api(admin.cookie, `/api/admin/users/${userId}`, {
  method: 'PATCH',
  body: JSON.stringify({ disabled: false }),
});

console.log('\n[6] 重置密码');
const reset = await api(admin.cookie, `/api/admin/users/${userId}/reset-password`, { method: 'POST' });
check('返回新密码', reset.status === 200 && typeof reset.body.password === 'string');
const newPass = reset.body.password;
const oldLogin = await login(username, 'user-pass-123');
check('旧密码失效', oldLogin.status === 401, `status=${oldLogin.status}`);
const newLogin = await login(username, newPass);
check('新密码可登录', newLogin.status === 200 && newLogin.body.ok === true);

console.log('\n[7] 自我保护');
const selfDisable = await api(admin.cookie, `/api/admin/users/${admin.body.user.id}`, {
  method: 'PATCH',
  body: JSON.stringify({ disabled: true }),
});
check('不能禁用自己', selfDisable.status === 400, `status=${selfDisable.status}`);
const selfDelete = await api(admin.cookie, `/api/admin/users/${admin.body.user.id}`, {
  method: 'DELETE',
});
check('不能删除自己', selfDelete.status === 400, `status=${selfDelete.status}`);

console.log('\n[8] 删除用户');
const removed = await api(admin.cookie, `/api/admin/users/${userId}`, { method: 'DELETE' });
check('删除成功', removed.status === 200);
const gone = await login(username, newPass);
check('删除后无法登录', gone.status === 401, `status=${gone.status}`);

console.log('\n[9] 审计日志');
const audit = await api(admin.cookie, '/api/admin/audit?limit=50');
check('返回审计记录', audit.status === 200 && audit.body.entries?.length > 0);
const actions = new Set((audit.body.entries ?? []).map((e) => e.action));
for (const action of ['login', 'admin.user.create', 'admin.user.update', 'admin.user.delete']) {
  check(`记录 ${action}`, actions.has(action), [...actions].join(','));
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
