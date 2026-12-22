import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { CH_CONN, WorkspaceManager } from '@protobench/core';
import { openDatabase } from '../dist/db.js';
import { NotificationStore, UserStore } from '../dist/store.js';
import { Notifier } from '../dist/notifications.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('NotificationStore：保存、保留/清除密钥、用户删除级联清理', () => {
  const db = openDatabase(':memory:');
  const users = new UserStore(db);
  const notifications = new NotificationStore(db);
  const user = users.create({ username: 'hookuser', passwordHash: 'scrypt$00$00' });
  assert.equal(notifications.get(user.id), null);

  const saved = notifications.save(user.id, {
    webhookUrl: 'https://example.com/hook',
    secret: 's3cret',
    enabled: true,
    deviceOnline: true,
    deviceOffline: false,
    keyword: 'ALERT',
  });
  assert.equal(saved.enabled, true);
  assert.equal(saved.secret, 's3cret');
  assert.equal(saved.deviceOffline, false);
  assert.equal(saved.keyword, 'ALERT');

  // 不传 secret 保留原值
  const kept = notifications.save(user.id, {
    webhookUrl: 'https://example.com/hook2',
    enabled: false,
    deviceOnline: false,
    deviceOffline: true,
    keyword: '',
  });
  assert.equal(kept.secret, 's3cret');
  assert.equal(kept.webhookUrl, 'https://example.com/hook2');
  assert.equal(kept.enabled, false);

  // 传空串清除密钥
  const cleared = notifications.save(user.id, {
    webhookUrl: 'https://example.com/hook2',
    secret: '',
    enabled: true,
    deviceOnline: true,
    deviceOffline: true,
    keyword: 'X',
  });
  assert.equal(cleared.secret, null);

  // 最近投递状态记录，且再次保存配置不会清掉投递状态
  notifications.recordDelivery(user.id, { ok: false, status: 500, error: 'boom' });
  const failed = notifications.get(user.id);
  assert.equal(failed.lastDeliveryOk, false);
  assert.equal(failed.lastDeliveryStatus, 500);
  assert.equal(failed.lastDeliveryError, 'boom');
  notifications.recordDelivery(user.id, { ok: true, status: 200 });
  const succeeded = notifications.get(user.id);
  assert.equal(succeeded.lastDeliveryOk, true);
  assert.equal(succeeded.lastDeliveryStatus, 200);
  assert.equal(succeeded.lastDeliveryError, null);
  notifications.save(user.id, {
    webhookUrl: 'https://example.com/hook2',
    enabled: true,
    deviceOnline: true,
    deviceOffline: true,
    keyword: 'X',
  });
  assert.equal(notifications.get(user.id).lastDeliveryOk, true);

  users.delete(user.id);
  assert.equal(notifications.get(user.id), null);
  db.close();
});

test('Notifier：关键字报文/上下线/测试通知推送并带 HMAC 签名', async () => {
  const received = [];
  const waiters = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body, json: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      for (const wake of [...waiters]) wake();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  const db = openDatabase(':memory:');
  const users = new UserStore(db);
  const notifications = new NotificationStore(db);
  const user = users.create({ username: 'hookuser2', passwordHash: 'scrypt$00$00' });
  notifications.save(user.id, {
    webhookUrl: `http://127.0.0.1:${port}/hook`,
    secret: 's3cret',
    enabled: true,
    deviceOnline: true,
    deviceOffline: true,
    keyword: 'ALERT',
  });

  const manager = new WorkspaceManager({
    publicHost: '127.0.0.1',
    bindHost: '127.0.0.1',
    maxSessions: 5,
    maxSessionsPerIp: 5,
    maxMessageBytes: 1024 * 1024,
    maxMessagesPerSecond: 200,
    maxPortsPerUser: 5,
    maxSocketsPerUser: 10,
    logCapacity: 100,
    logByteBudget: 1024 * 1024,
    udpPoolBase: 47700,
    udpPoolSize: 5,
    tcpPoolBase: 47800,
    tcpPoolSize: 5,
  });
  const session = manager.create('1.1.1.1', user.id);
  const notifier = new Notifier(manager, notifications, {
    minIntervalMs: 0,
    maxPerMinute: 100,
    timeoutMs: 2000,
  });

  const waitCount = async (count) => {
    const deadline = Date.now() + 3000;
    while (received.length < count && Date.now() < deadline) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 20);
        const wake = () => {
          clearTimeout(timer);
          waiters.delete(wake);
          resolve();
        };
        waiters.add(wake);
      });
    }
    assert.ok(received.length >= count, `已收到 ${received.length} 条，期望至少 ${count} 条`);
  };

  try {
    // 关键字命中
    manager.recordExternal(session, {
      protocol: 'udp',
      ts: Date.now(),
      dir: 'in',
      peer: '2.2.2.2:1234',
      dataB64: Buffer.from('hello ALERT world').toString('base64'),
      bytes: 17,
      note: '',
    });
    await waitCount(1);
    const msg = received[0];
    assert.equal(msg.json.event, 'message');
    assert.equal(msg.json.keyword, 'ALERT');
    assert.equal(msg.json.text, 'hello ALERT world');
    assert.equal(msg.headers['x-netdebug-event'], 'message');
    const expected = `sha256=${createHmac('sha256', 's3cret').update(msg.body).digest('hex')}`;
    assert.equal(msg.headers['x-netdebug-signature'], expected);

    // 不命中关键字不发送
    manager.recordExternal(session, {
      protocol: 'udp',
      ts: Date.now(),
      dir: 'in',
      peer: '2.2.2.2:1234',
      dataB64: Buffer.from('nothing here').toString('base64'),
      bytes: 12,
      note: '',
    });
    await sleep(100);
    assert.equal(received.length, 1);

    // 设备上线 / 下线
    manager.bus.emit(CH_CONN, {
      sessionId: session.id,
      conn: { protocol: 'tcp', action: 'open', connId: 'c1', peer: '3.3.3.3:5555', ts: Date.now() },
    });
    await waitCount(2);
    assert.equal(received[1].json.event, 'device.online');
    assert.equal(received[1].json.connId, 'c1');

    manager.bus.emit(CH_CONN, {
      sessionId: session.id,
      conn: {
        protocol: 'tcp',
        action: 'close',
        connId: 'c1',
        peer: '3.3.3.3:5555',
        ts: Date.now(),
        note: '端口释放',
      },
    });
    await waitCount(3);
    assert.equal(received[2].json.event, 'device.offline');

    // 测试通知
    const testResult = await notifier.test(user.id, session.id);
    assert.equal(testResult.ok, true);
    await waitCount(4);
    assert.equal(received[3].json.event, 'test');
    const testRecord = notifications.get(user.id);
    assert.equal(testRecord.lastDeliveryOk, true);
    assert.equal(testRecord.lastDeliveryStatus, 200);
  } finally {
    server.close();
    await manager.destroyAll();
    db.close();
  }
});

test('Notifier：Webhook 返回 5xx 时自动重试并在成功后记录最近投递状态', async () => {
  const statuses = [500, 503, 200];
  let requests = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      requests++;
      const status = statuses[Math.min(requests - 1, statuses.length - 1)];
      res.writeHead(status);
      res.end('retry-test');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  const db = openDatabase(':memory:');
  const users = new UserStore(db);
  const notifications = new NotificationStore(db);
  const user = users.create({ username: 'hookretry', passwordHash: 'scrypt$00$00' });
  notifications.save(user.id, {
    webhookUrl: `http://127.0.0.1:${port}/hook`,
    enabled: true,
    deviceOnline: false,
    deviceOffline: false,
    keyword: 'ALERT',
  });
  const manager = new WorkspaceManager({
    publicHost: '127.0.0.1',
    bindHost: '127.0.0.1',
    maxSessions: 5,
    maxSessionsPerIp: 5,
    maxMessageBytes: 1024 * 1024,
    maxMessagesPerSecond: 200,
    maxPortsPerUser: 5,
    maxSocketsPerUser: 10,
    logCapacity: 100,
    logByteBudget: 1024 * 1024,
    udpPoolBase: 48700,
    udpPoolSize: 5,
    tcpPoolBase: 48800,
    tcpPoolSize: 5,
  });
  const session = manager.create('127.0.0.1', user.id);
  const notifier = new Notifier(manager, notifications, {
    minIntervalMs: 0,
    maxPerMinute: 100,
    timeoutMs: 2000,
    maxRetries: 2,
    retryDelayMs: 10,
  });
  try {
    manager.recordExternal(session, {
      protocol: 'udp',
      ts: Date.now(),
      dir: 'in',
      peer: '2.2.2.2:1234',
      dataB64: Buffer.from('hello ALERT').toString('base64'),
      bytes: 11,
      note: '',
    });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const record = notifications.get(user.id);
      if (requests >= 3 && record.lastDeliveryAt !== null) break;
      await sleep(20);
    }
    assert.equal(requests, 3);
    const record = notifications.get(user.id);
    assert.equal(record.lastDeliveryOk, true);
    assert.equal(record.lastDeliveryStatus, 200);
    assert.equal(record.lastDeliveryError, null);
  } finally {
    server.close();
    await manager.destroyAll();
    db.close();
  }
});
