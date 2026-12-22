import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EndpointQuotaExceeded,
  WorkspaceClosedError,
  WorkspaceManager,
} from '../dist/index.js';

function createManager(overrides = {}) {
  return new WorkspaceManager({
    publicHost: '127.0.0.1',
    maxSessions: 10,
    maxSessionsPerIp: 10,
    maxMessageBytes: 1024 * 1024,
    maxMessagesPerSecond: 200,
    maxPortsPerUser: 5,
    maxSocketsPerUser: 10,
    logCapacity: 100,
    logByteBudget: 1024 * 1024,
    udpPoolBase: 46100,
    udpPoolSize: 10,
    tcpPoolBase: 46200,
    tcpPoolSize: 40,
    ...overrides,
  });
}

test('不同协议并发分配互不串台，释放后端口全部归还', async () => {
  const manager = createManager();
  try {
    const session = manager.create('10.0.0.1');
    const [udp, tcp, http, ws, mqtt] = await Promise.all([
      manager.alloc(session, 'udp'),
      manager.alloc(session, 'tcp'),
      manager.alloc(session, 'http'),
      manager.alloc(session, 'ws'),
      manager.alloc(session, 'mqtt'),
    ]);
    assert.equal(udp.protocol, 'udp');
    assert.equal(tcp.protocol, 'tcp');
    assert.equal(http.protocol, 'http');
    assert.equal(ws.protocol, 'ws');
    assert.equal(mqtt.protocol, 'mqtt');
    assert.match(udp.address, /^udp:\/\//);
    assert.match(tcp.address, /^tcp:\/\//);
    assert.match(http.address, /^http:\/\//);
    assert.match(ws.address, /^ws:\/\//);
    assert.match(mqtt.address, /^mqtt:\/\//);
    // 四个 TCP 系协议各占一个不同端口
    assert.equal(new Set([tcp.port, http.port, ws.port, mqtt.port]).size, 4);
    assert.equal(session.endpoints.size, 5);
    assert.equal(manager.udpPool.inUse, 1);
    assert.equal(manager.tcpPool.inUse, 4);
  } finally {
    await manager.destroyAll();
  }
  assert.equal(manager.udpPool.inUse, 0);
  assert.equal(manager.tcpPool.inUse, 0);
});

test('同一协议跨工作区并发分配拿到各自独立的端口', async () => {
  const manager = createManager();
  try {
    const a = manager.create('10.0.0.2');
    const b = manager.create('10.0.0.3');
    const [infoA, infoB] = await Promise.all([
      manager.alloc(a, 'tcp'),
      manager.alloc(b, 'tcp'),
    ]);
    assert.equal(infoA.protocol, 'tcp');
    assert.equal(infoB.protocol, 'tcp');
    assert.notEqual(infoA.port, infoB.port);
    assert.equal(a.endpoints.get('tcp').port, infoA.port);
    assert.equal(b.endpoints.get('tcp').port, infoB.port);
    assert.equal(manager.tcpPool.inUse, 2);
  } finally {
    await manager.destroyAll();
  }
  assert.equal(manager.tcpPool.inUse, 0);
});

test('同一工作区同一协议并发分配复用同一个 Promise', async () => {
  const manager = createManager();
  try {
    const session = manager.create('10.0.0.4');
    const p1 = manager.alloc(session, 'udp');
    const p2 = manager.alloc(session, 'udp');
    assert.equal(p1, p2);
    const [a, b] = await Promise.all([p1, p2]);
    assert.deepEqual(a, b);
    assert.equal(manager.udpPool.inUse, 1);
  } finally {
    await manager.destroyAll();
  }
});

test('并发分配多个新协议时仍遵守端点配额', async () => {
  const manager = createManager({ maxPortsPerUser: 2 });
  try {
    const session = manager.create('10.0.0.5');
    const results = await Promise.allSettled([
      manager.alloc(session, 'udp'),
      manager.alloc(session, 'tcp'),
      manager.alloc(session, 'http'),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 2);
    assert.equal(rejected.length, 1);
    assert.ok(rejected[0].reason instanceof EndpointQuotaExceeded);
    assert.equal(rejected[0].reason.name, 'EndpointQuotaExceeded');
    assert.equal(session.endpoints.size, 2);
  } finally {
    await manager.destroyAll();
  }
  assert.equal(manager.udpPool.inUse, 0);
  assert.equal(manager.tcpPool.inUse, 0);
});

test('分配尚未完成就释放：不会泄漏端口，之后还能重新分配', async () => {
  const manager = createManager();
  try {
    const session = manager.create('10.0.0.6');
    const allocTask = manager.alloc(session, 'http');
    const releaseTask = manager.release(session, 'http');
    const [allocated, released] = await Promise.allSettled([allocTask, releaseTask]);
    assert.equal(allocated.status, 'fulfilled');
    assert.equal(released.status, 'fulfilled');
    assert.equal(session.endpoints.size, 0);
    assert.equal(manager.tcpPool.inUse, 0);

    // 释放之后重新分配应当再次成功
    const again = await manager.alloc(session, 'http');
    assert.equal(again.protocol, 'http');
    assert.equal(session.endpoints.size, 1);
  } finally {
    await manager.destroyAll();
  }
  assert.equal(manager.tcpPool.inUse, 0);
});

test('分配途中销毁工作区：在途分配被取消且端口归还', async () => {
  const manager = createManager();
  try {
    const session = manager.create('10.0.0.7');
    const allocTask = manager.alloc(session, 'mqtt');
    const destroyed = manager.destroy(session);
    await destroyed;
    await assert.rejects(allocTask, (err) => err instanceof WorkspaceClosedError);
    assert.equal(manager.get(session.id), undefined);
    assert.equal(manager.tcpPool.inUse, 0);
    // 已销毁的工作区不再允许分配
    await assert.rejects(manager.alloc(session, 'udp'), (err) => err instanceof WorkspaceClosedError);
  } finally {
    await manager.destroyAll();
  }
});

test('send 指定不存在的连接时抛出明确错误', async () => {
  const manager = createManager();
  try {
    const session = manager.create('10.0.0.8');
    await manager.alloc(session, 'tcp');
    await manager.alloc(session, 'udp');
    await manager.alloc(session, 'ws');
    assert.throws(
      () => manager.send(session, 'tcp', new Uint8Array([1]), { connId: 'missing' }),
      /不存在或已断开/,
    );
    assert.throws(
      () => manager.send(session, 'udp', new Uint8Array([1]), { connId: 'missing' }),
      /不存在或已移除/,
    );
    assert.throws(
      () => manager.send(session, 'ws', new Uint8Array([1]), { connId: 'missing' }),
      /不存在或已断开/,
    );
  } finally {
    await manager.destroyAll();
  }
});

test('规则持久化：保存规则，工作区重建后自动恢复', async () => {
  const saved = new Map();
  const rulesPersistence = {
    load(workspaceId) {
      const bucket = saved.get(workspaceId);
      if (!bucket) return [];
      return [...bucket.entries()].map(([protocol, rules]) => ({ protocol, rules }));
    },
    save(workspaceId, protocol, rules) {
      let bucket = saved.get(workspaceId);
      if (!bucket) {
        bucket = new Map();
        saved.set(workspaceId, bucket);
      }
      bucket.set(protocol, JSON.parse(JSON.stringify(rules)));
    },
  };
  const manager = createManager({ rulesPersistence });
  try {
    const session = manager.ensureWorkspace('user-1', '10.0.0.10', 'user-1');
    manager.setRules(session, 'udp', {
      mode: 'cycle',
      cycle: [{ dataB64: 'T0s=' }, { dataB64: 'RVJS' }],
    });
    assert.equal(saved.get('user-1').size, 1);
    await manager.destroy(session);

    const restored = manager.ensureWorkspace('user-1', '10.0.0.10', 'user-1');
    const rules = manager.rules(restored, 'udp');
    assert.equal(rules.mode, 'cycle');
    assert.equal(rules.cycle.length, 2);
    assert.equal(rules.cycle[0].dataB64, 'T0s=');
  } finally {
    await manager.destroyAll();
  }
});

test('单口令规则键：按 rulesKey 持久化，不同浏览器偏好与账号工作区互不影响', async () => {
  const saved = new Map();
  const rulesPersistence = {
    load(workspaceId) {
      const bucket = saved.get(workspaceId);
      if (!bucket) return [];
      return [...bucket.entries()].map(([protocol, rules]) => ({ protocol, rules }));
    },
    save(workspaceId, protocol, rules) {
      let bucket = saved.get(workspaceId);
      if (!bucket) {
        bucket = new Map();
        saved.set(workspaceId, bucket);
      }
      bucket.set(protocol, JSON.parse(JSON.stringify(rules)));
    },
  };
  const manager = createManager({ rulesPersistence });
  try {
    const browserA = manager.create('10.0.0.20', null, 'pw:aaaa');
    manager.setRules(browserA, 'udp', { mode: 'echo' });
    assert.equal(saved.has('pw:aaaa'), true);
    assert.equal(saved.has(browserA.id), false);
    await manager.destroy(browserA);

    const restoredA = manager.create('10.0.0.20', null, 'pw:aaaa');
    assert.notEqual(restoredA.id, browserA.id);
    assert.equal(manager.rules(restoredA, 'udp').mode, 'echo');
    const browserB = manager.create('10.0.0.21', null, 'pw:bbbb');
    assert.equal(manager.rules(browserB, 'udp').mode, 'off');
    assert.equal(saved.has('pw:bbbb'), false);
  } finally {
    await manager.destroyAll();
  }
});

test('路径入口令牌：生成不可猜测 Token 并可按 Token 查找工作区', async () => {
  const manager = createManager();
  try {
    const a = manager.create('10.0.0.11');
    const b = manager.create('10.0.0.12');
    assert.ok(a.pathToken.length >= 20);
    assert.notEqual(a.pathToken, b.pathToken);
    assert.equal(manager.findByToken(a.pathToken), a);
    assert.equal(manager.findByToken('nope'), undefined);
  } finally {
    await manager.destroyAll();
  }
});

test('stats 统计端点与连接数', async () => {
  const manager = createManager();
  try {
    const session = manager.create('10.0.0.9');
    await manager.alloc(session, 'udp');
    await manager.alloc(session, 'tcp');
    const stats = manager.stats();
    assert.equal(stats.endpoints.udp, 1);
    assert.equal(stats.endpoints.tcp, 1);
    assert.equal(stats.endpoints.http, 0);
    assert.equal(stats.connections.udp, 0);
  } finally {
    await manager.destroyAll();
  }
});
