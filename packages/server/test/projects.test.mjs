import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../dist/db.js';
import { diffProbeResults } from '../dist/compare.js';
import {
  AgentStore,
  CompareRunStore,
  ProjectStore,
  ProjectTargetStore,
} from '../dist/projectStore.js';

test('项目存储：默认项目幂等、增删改与默认项目保护', () => {
  const db = openDatabase(':memory:');
  const projects = new ProjectStore(db);
  const def = projects.ensureDefault('u1', 'u1');
  assert.equal(def.id, 'u1');
  assert.equal(def.isDefault, true);
  assert.equal(projects.ensureDefault('u1', 'u1').id, 'u1');
  assert.equal(projects.list('u1').length, 1);

  const created = projects.create('u1', { name: '设备 A 联调', description: 'HTTP 问题' });
  assert.equal(created.isDefault, false);
  assert.equal(projects.list('u1').length, 2);
  assert.equal(projects.get('u2', created.id), null);

  const renamed = projects.update('u1', created.id, { name: '设备 A 复现' });
  assert.equal(renamed.name, '设备 A 复现');
  assert.equal(projects.delete('u1', 'u1'), false);
  assert.equal(projects.delete('u1', created.id), true);
  assert.equal(projects.list('u1').length, 1);
  db.close();
});

test('目标与 Agent：项目隔离、CRUD 与一次性 Token 校验', () => {
  const db = openDatabase(':memory:');
  const projects = new ProjectStore(db);
  projects.ensureDefault('u1', 'u1');
  const project = projects.create('u1', { name: 'p1' });
  const targets = new ProjectTargetStore(db);
  const target = targets.create(project.id, {
    name: '本地服务',
    side: 'local',
    request: { protocol: 'http', url: 'http://127.0.0.1:8080/health', method: 'GET' },
  });
  assert.equal(targets.list(project.id).length, 1);
  assert.equal(targets.list('other').length, 0);
  const updated = targets.update(project.id, target.id, {
    name: '远端服务',
    side: 'remote',
    request: { protocol: 'http', url: 'https://example.com/health' },
  });
  assert.equal(updated.side, 'remote');
  assert.equal(updated.request.url, 'https://example.com/health');

  const agents = new AgentStore(db);
  const created = agents.create(project.id, '本机 Agent');
  assert.match(created.token, /^nda_[a-f0-9]{16}_[A-Za-z0-9_-]+$/);
  assert.deepEqual(agents.verifyToken(created.token), { agentId: created.agent.id, projectId: project.id });
  assert.equal(agents.verifyToken(`${created.token}x`), null);
  agents.markSeen(created.agent.id, { hostname: 'devbox', version: '0.2.0', capabilities: ['probe:http'] });
  const listed = agents.list(project.id, (id) => id === created.agent.id);
  assert.equal(listed[0].status, 'online');
  assert.equal(listed[0].hostname, 'devbox');
  assert.deepEqual(listed[0].capabilities, ['probe:http']);
  assert.equal(agents.delete(project.id, created.agent.id), true);
  assert.equal(agents.verifyToken(created.token), null);

  assert.equal(targets.delete(project.id, target.id), true);
  db.close();
});

test('对照差异：相同 HTTP 响应 equal，状态码/头/JSON 字段差异可定位', () => {
  const base = {
    ok: true,
    protocol: 'http',
    target: 'http://example/health',
    elapsedMs: 5,
    replies: [{ ts: 1, peer: 'example', dataB64: Buffer.from('{"ok":true,"n":1}').toString('base64'), bytes: 17 }],
    http: { status: 200, headers: { 'content-type': 'application/json', 'x-id': 'a' }, method: 'GET', url: 'http://example/health' },
  };
  const same = diffProbeResults(base, { ...base, elapsedMs: 50 });
  assert.equal(same.equal, true);
  assert.deepEqual(same.differences, []);
  assert.ok(same.checked.includes('elapsedMs'));

  const remote = {
    ...base,
    elapsedMs: 9,
    replies: [{ ts: 2, peer: 'example', dataB64: Buffer.from('{"ok":true,"n":2,"extra":true}').toString('base64'), bytes: 33 }],
    http: { ...base.http, status: 500, headers: { 'content-type': 'application/json', 'x-id': 'b' } },
  };
  const diff = diffProbeResults(base, remote);
  assert.equal(diff.equal, false);
  const fields = diff.differences.map((item) => item.field);
  assert.ok(fields.includes('http.status'));
  assert.ok(fields.includes('http.header.x-id'));
  assert.ok(fields.includes('$.n'));
  assert.ok(fields.includes('$.extra'));
  const status = diff.differences.find((item) => item.field === 'http.status');
  assert.deepEqual(status, { field: 'http.status', local: '200', remote: '500' });
});

test('对照差异：非 HTTP 协议按回复条数与内容比较', () => {
  const a = {
    ok: true,
    protocol: 'tcp',
    target: '127.0.0.1:9000',
    elapsedMs: 3,
    replies: [{ ts: 1, peer: 'p', dataB64: Buffer.from('OK').toString('base64'), bytes: 2 }],
  };
  const b = {
    ...a,
    replies: [
      { ts: 1, peer: 'p', dataB64: Buffer.from('OK').toString('base64'), bytes: 2 },
      { ts: 2, peer: 'p', dataB64: Buffer.from('DONE').toString('base64'), bytes: 4 },
    ],
  };
  const diff = diffProbeResults(a, b);
  const fields = diff.differences.map((item) => item.field);
  assert.ok(fields.includes('replies.count'));
  assert.ok(fields.includes('replies[1].data'));
});

test('对照记录持久化：保存、按项目隔离、列表与删除', () => {
  const db = openDatabase(':memory:');
  const projects = new ProjectStore(db);
  const p1 = projects.create('u1', { name: 'p1' });
  const p2 = projects.create('u2', { name: 'p2' });
  const store = new CompareRunStore(db);
  const baseResult = {
    ok: true,
    protocol: 'http',
    target: 'http://example/',
    elapsedMs: 1,
    replies: [],
    http: { status: 200, headers: {}, method: 'GET', url: 'http://example/' },
  };
  const run = store.create({
    projectId: p1.id,
    name: 'GET /',
    localRequest: { protocol: 'http', url: 'http://127.0.0.1/' },
    remoteRequest: { protocol: 'http', url: 'http://example/' },
    local: baseResult,
    remote: baseResult,
    diff: { equal: true, differences: [], checked: ['ok'], summary: '一致' },
    createdBy: 'u1',
  });
  assert.equal(store.list(p1.id).length, 1);
  assert.equal(store.list(p2.id).length, 0);
  assert.equal(store.get(p1.id, run.id).name, 'GET /');
  assert.equal(store.delete(p2.id, run.id), false);
  assert.equal(store.delete(p1.id, run.id), true);
  db.close();
});
