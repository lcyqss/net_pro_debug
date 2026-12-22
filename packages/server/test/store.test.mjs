import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../dist/db.js';
import {
  ApiTokenStore,
  AuditLog,
  ClientPresetStore,
  RuleStore,
  ScenarioStore,
  SessionStore,
  UserStore,
} from '../dist/store.js';
import { hashPassword, verifyPassword, verifyPasswordAsync } from '../dist/auth.js';

function createDb() {
  return openDatabase(':memory:');
}

test('密码哈希：异步校验与同步校验都正确，格式非法返回 false', async () => {
  const hash = hashPassword('correct horse battery');
  assert.equal(verifyPassword('correct horse battery', hash), true);
  assert.equal(verifyPassword('wrong', hash), false);
  assert.equal(await verifyPasswordAsync('correct horse battery', hash), true);
  assert.equal(await verifyPasswordAsync('wrong', hash), false);
  assert.equal(verifyPassword('x', 'scrypt$00$00'), false);
  assert.equal(await verifyPasswordAsync('x', 'not-a-hash'), false);
});

test('规则持久化：保存、覆盖、按工作区加载与删除', () => {
  const db = createDb();
  const rules = new RuleStore(db);
  const first = {
    mode: 'cycle',
    cycle: [{ dataB64: 'T0s=', status: 200, contentType: 'text/plain' }, { dataB64: 'RVJS' }],
  };
  rules.save('u1', 'http', first);
  rules.save('u1', 'udp', { mode: 'echo' });
  rules.save('u2', 'mqtt', { mode: 'auto', auto: { dataB64: 'aGk=', topic: 'debug/ack' } });

  const loaded = rules.load('u1');
  assert.equal(loaded.length, 2);
  const httpRule = loaded.find((item) => item.protocol === 'http');
  assert.deepEqual(httpRule.rules, first);

  // 覆盖保存后只保留最新值
  rules.save('u1', 'udp', { mode: 'off' });
  assert.equal(rules.load('u1').find((item) => item.protocol === 'udp').rules.mode, 'off');

  rules.deleteWorkspace('u1');
  assert.deepEqual(rules.load('u1'), []);
  assert.equal(rules.load('u2').length, 1);
  db.close();
});

test('规则持久化：损坏的 JSON 被忽略，不影响其它行', () => {
  const db = createDb();
  const rules = new RuleStore(db);
  rules.save('u1', 'udp', { mode: 'echo' });
  db.prepare('INSERT INTO rules (workspace_id, protocol, mode, rules_json, updated_at) VALUES (?, ?, ?, ?, ?)').run(
    'u1',
    'tcp',
    'derp',
    '{broken',
    Date.now(),
  );
  const loaded = rules.load('u1');
  assert.deepEqual(loaded, [{ protocol: 'udp', rules: { mode: 'echo' } }]);
  db.close();
});

test('单口令规则偏好清理：只保留最近 keep 个 pw: 档案，不动账号规则', () => {
  const db = createDb();
  const rules = new RuleStore(db);
  rules.save('u1', 'udp', { mode: 'echo' });
  for (let i = 0; i < 6; i++) {
    rules.save(`pw:${i}`, 'udp', { mode: 'echo' });
    db.prepare('UPDATE rules SET updated_at = ? WHERE workspace_id = ?').run(1000 + i, `pw:${i}`);
  }
  const removed = rules.prunePasswordProfiles(2);
  assert.equal(removed, 4);
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(rules.load(`pw:${i}`), []);
  }
  assert.equal(rules.load('pw:4').length, 1);
  assert.equal(rules.load('pw:5').length, 1);
  assert.equal(rules.load('u1').length, 1);
  db.close();
});

test('场景脚本存储：创建/列表/更新/删除、用户隔离与级联清理', () => {
  const db = createDb();
  const users = new UserStore(db);
  const scenarios = new ScenarioStore(db);
  const u1 = users.create({ username: 'scen1', passwordHash: 'scrypt$00$00' });
  const u2 = users.create({ username: 'scen2', passwordHash: 'scrypt$00$00' });
  const steps = [
    { type: 'wait', ms: 100 },
    { type: 'send', protocol: 'udp', dataText: 'PING' },
  ];
  const created = scenarios.create(u1.id, { name: 'UDP 健康检查', steps });
  assert.equal(created.name, 'UDP 健康检查');
  assert.equal(created.steps.length, 2);
  assert.equal(scenarios.list(u1.id).length, 1);
  assert.equal(scenarios.list(u2.id).length, 0);
  assert.equal(scenarios.get(u2.id, created.id), null);

  const updated = scenarios.update(u1.id, created.id, {
    name: '更新后的脚本',
    steps: [{ type: 'expect', protocol: 'udp', text: 'OK', timeoutMs: 500 }],
  });
  assert.equal(updated.name, '更新后的脚本');
  assert.equal(updated.steps[0].type, 'expect');
  assert.equal(scenarios.update(u2.id, created.id, { name: 'x', steps }), null);
  assert.equal(scenarios.delete(u2.id, created.id), false);
  assert.equal(scenarios.delete(u1.id, created.id), true);
  assert.equal(scenarios.list(u1.id).length, 0);

  // 损坏记录不会让列表接口抛错
  const second = scenarios.create(u1.id, { name: '正常脚本', steps });
  db.prepare('UPDATE scenarios SET steps_json = ? WHERE id = ?').run('{bad', second.id);
  assert.equal(scenarios.list(u1.id).length, 0);

  // 删除用户级联清理
  const third = scenarios.create(u2.id, { name: '级联脚本', steps });
  assert.ok(scenarios.get(u2.id, third.id));
  users.delete(u2.id);
  assert.equal(scenarios.get(u2.id, third.id), null);
  db.close();
});

test('客户端请求预设存储：创建/列表/更新/删除、用户隔离、损坏容错与级联清理', () => {
  const db = createDb();
  const users = new UserStore(db);
  const presets = new ClientPresetStore(db);
  const u1 = users.create({ username: 'preset1', passwordHash: 'scrypt$00$00' });
  const u2 = users.create({ username: 'preset2', passwordHash: 'scrypt$00$00' });
  const request = {
    protocol: 'mqtt',
    host: 'broker.example.com',
    port: 8883,
    tls: true,
    topic: 'dev/1/up',
    subscribeTopic: 'dev/1/down',
    username: 'device',
    password: 'secret',
    qos: 1,
  };
  const created = presets.create(u1.id, { name: '设备 MQTT', request });
  assert.equal(created.name, '设备 MQTT');
  assert.equal(created.request.protocol, 'mqtt');
  assert.equal(created.request.port, 8883);
  assert.equal(presets.list(u1.id).length, 1);
  assert.equal(presets.list(u2.id).length, 0);
  assert.equal(presets.get(u2.id, created.id), null);

  const updated = presets.update(u1.id, created.id, {
    name: 'HTTPS 健康检查',
    request: { protocol: 'http', url: 'https://example.com/api/health', method: 'GET', timeoutMs: 3000 },
  });
  assert.equal(updated.name, 'HTTPS 健康检查');
  assert.equal(updated.request.protocol, 'http');
  assert.equal(updated.request.method, 'GET');
  assert.equal(presets.update(u2.id, created.id, { name: 'x', request }), null);
  assert.equal(presets.delete(u2.id, created.id), false);
  assert.equal(presets.delete(u1.id, created.id), true);
  assert.equal(presets.list(u1.id).length, 0);

  // 损坏记录不会让列表接口抛错
  const second = presets.create(u1.id, { name: '正常预设', request });
  db.prepare('UPDATE client_presets SET request_json = ? WHERE id = ?').run('{bad', second.id);
  assert.equal(presets.list(u1.id).length, 0);

  // 删除用户级联清理
  const third = presets.create(u2.id, { name: '级联预设', request });
  assert.ok(presets.get(u2.id, third.id));
  users.delete(u2.id);
  assert.equal(presets.get(u2.id, third.id), null);
  db.close();
});

test('API 令牌存储：创建/校验/最近使用/篡改拒绝/过期/吊销/用户隔离与级联清理', () => {
  const db = createDb();
  const users = new UserStore(db);
  const tokens = new ApiTokenStore(db);
  const u1 = users.create({ username: 'token1', passwordHash: 'scrypt$00$00' });
  const u2 = users.create({ username: 'token2', passwordHash: 'scrypt$00$00' });

  const created = tokens.create(u1.id, { name: 'CI 流水线', expiresInDays: 30 });
  assert.match(created.token, /^ndp_[a-f0-9]{16}_[A-Za-z0-9_-]{16,}$/);
  assert.equal(created.record.name, 'CI 流水线');
  assert.equal(created.record.lastUsedAt, null);
  assert.ok(created.record.expiresAt !== null && created.record.expiresAt > Date.now());
  assert.ok(created.token.startsWith('ndp_'));
  assert.equal(created.token.includes(created.record.prefix.slice(0, -1)), true);
  // 数据库不保存明文 secret
  const stored = db.prepare('SELECT token_hash FROM api_tokens WHERE id = ?').get(created.record.id);
  assert.equal(stored.token_hash.includes(created.token.split('_')[2]), false);

  const verified = tokens.verify(created.token);
  assert.deepEqual(verified, { tokenId: created.record.id, userId: u1.id });
  assert.notEqual(tokens.list(u1.id)[0].lastUsedAt, null);
  assert.equal(tokens.countByUser(u1.id), 1);
  assert.equal(tokens.list(u2.id).length, 0);

  // 篡改 secret、格式非法均拒绝
  const tampered = `${created.token.slice(0, -1)}${created.token.endsWith('A') ? 'B' : 'A'}`;
  assert.equal(tokens.verify(tampered), null);
  assert.equal(tokens.verify('not-a-token'), null);
  assert.equal(tokens.verify(`ndp_${'0'.repeat(16)}_${'a'.repeat(24)}`), null);

  // 过期令牌校验失败并自动清理
  const expired = tokens.create(u1.id, { name: '过期令牌', expiresInDays: -1 });
  assert.equal(tokens.verify(expired.token), null);
  assert.equal(tokens.countByUser(u1.id), 1);

  // 其他用户不能吊销
  assert.equal(tokens.revoke(u2.id, created.record.id), false);
  assert.ok(tokens.verify(created.token));
  assert.equal(tokens.revoke(u1.id, created.record.id), true);
  assert.equal(tokens.verify(created.token), null);
  assert.equal(tokens.list(u1.id).length, 0);

  // 删除用户级联清理令牌
  const other = tokens.create(u2.id, { name: '永不过期', expiresInDays: null });
  assert.equal(other.record.expiresAt, null);
  assert.ok(tokens.verify(other.token));
  users.delete(u2.id);
  assert.equal(tokens.verify(other.token), null);
  assert.equal(tokens.list(u2.id).length, 0);
  db.close();
});

test('会话存储：deleteByUserExcept 保留当前会话', () => {
  const db = createDb();
  const users = new UserStore(db);
  const sessions = new SessionStore(db);
  const user = users.create({ username: 'alice', passwordHash: hashPassword('password-123') });
  const s1 = sessions.create({ userId: user.id, ttlMs: 60_000 });
  const s2 = sessions.create({ userId: user.id, ttlMs: 60_000 });
  const s3 = sessions.create({ userId: user.id, ttlMs: 60_000 });
  sessions.deleteByUserExcept(user.id, s2.id);
  assert.equal(sessions.get(s1.id), null);
  assert.ok(sessions.get(s2.id));
  assert.equal(sessions.get(s3.id), null);
  db.close();
});

test('审计日志：按用户/动作/时间/关键字筛选、分页与导出', () => {
  const db = createDb();
  const audit = new AuditLog(db);
  const now = Date.now();
  db.prepare('INSERT INTO audit_log (ts, user_id, action, detail) VALUES (?, ?, ?, ?)').run(
    now - 5000,
    'u1',
    'login',
    JSON.stringify({ ip: '1.1.1.1' }),
  );
  db.prepare('INSERT INTO audit_log (ts, user_id, action, detail) VALUES (?, ?, ?, ?)').run(
    now - 3000,
    'u2',
    'login.failed',
    JSON.stringify({ username: 'bob_%', ip: '2.2.2.2' }),
  );
  db.prepare('INSERT INTO audit_log (ts, user_id, action, detail) VALUES (?, ?, ?, ?)').run(
    now - 1000,
    'u1',
    'admin.user.create',
    JSON.stringify({ username: 'carol' }),
  );

  const all = audit.list();
  assert.equal(all.total, 3);
  assert.deepEqual(all.entries.map((e) => e.action), ['admin.user.create', 'login.failed', 'login']);

  const byUser = audit.list({ userId: 'u1' });
  assert.equal(byUser.total, 2);
  assert.ok(byUser.entries.every((e) => e.userId === 'u1'));

  const byAction = audit.list({ action: 'login.failed' });
  assert.equal(byAction.total, 1);
  assert.equal(byAction.entries[0].userId, 'u2');

  const byTime = audit.list({ from: now - 4000, to: now - 2000 });
  assert.equal(byTime.total, 1);
  assert.equal(byTime.entries[0].action, 'login.failed');

  // 关键字里的 % 与 _ 按字面匹配，不能当通配符把别的不相关记录也匹配出来
  const keyword = audit.list({ q: 'bob_%' });
  assert.equal(keyword.total, 1);
  assert.equal(keyword.entries[0].action, 'login.failed');
  assert.equal(audit.list({ q: 'carol' }).total, 1);

  const page = audit.list({ limit: 1, offset: 1 });
  assert.equal(page.total, 3);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].action, 'login.failed');

  const exported = audit.listForExport({ userId: 'u1' });
  assert.equal(exported.length, 2);
  db.close();
});
