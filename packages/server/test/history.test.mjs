import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceManager } from '@protobench/core';
import { openDatabase } from '../dist/db.js';
import { UserStore } from '../dist/store.js';
import { HistoryRecorder, HistoryStore } from '../dist/history.js';

function row(overrides = {}) {
  return {
    seq: 1,
    ts: 1_700_000_000_000,
    protocol: 'udp',
    dir: 'in',
    peer: '10.0.0.1:5000',
    connId: null,
    topic: null,
    note: null,
    bytes: 5,
    text: 'hello',
    hex: '68 65 6C 6C 6F',
    truncated: false,
    ...overrides,
  };
}

test('HistoryStore：按用户隔离、筛选、分页、清空与条数裁剪', () => {
  const db = openDatabase(':memory:');
  const users = new UserStore(db);
  const store = new HistoryStore(db);
  const u1 = users.create({ username: 'hist1', passwordHash: 'scrypt$00$00' });
  const u2 = users.create({ username: 'hist2', passwordHash: 'scrypt$00$00' });

  store.insertBatch(u1.id, [
    row({ seq: 1, ts: 1000, text: 'ALERT one', hex: '41 4C', note: 'first' }),
    row({ seq: 2, ts: 3000, protocol: 'tcp', dir: 'out', peer: '10.0.0.2:6000', text: 'second', hex: '53 45' }),
    row({ seq: 3, ts: 5000, protocol: 'mqtt', topic: 'debug/ack', text: 'third', hex: '54 48' }),
  ]);
  store.insertBatch(u2.id, [row({ seq: 1, ts: 4000, text: 'other user data' })]);

  const all = store.search(u1.id);
  assert.equal(all.total, 3);
  assert.deepEqual(all.entries.map((entry) => entry.seq), [3, 2, 1]);

  assert.equal(store.search(u1.id, { q: 'alert' }).total, 1);
  assert.equal(store.search(u1.id, { q: 'debug/ack' }).total, 1);
  assert.equal(store.search(u1.id, { q: '10.0.0.2' }).total, 1);
  assert.equal(store.search(u1.id, { protocol: 'tcp', dir: 'out' }).total, 1);
  assert.equal(store.search(u1.id, { from: 2000, to: 4000 }).total, 1);
  assert.equal(store.search(u1.id, { q: '%' }).total, 0);

  const page = store.search(u1.id, { limit: 1, offset: 1 });
  assert.equal(page.total, 3);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].seq, 2);

  const exported = store.exportEntries(u1.id, { protocol: 'tcp' });
  assert.equal(exported.length, 1);
  assert.equal(exported[0].seq, 2);
  assert.equal(store.exportEntries(u1.id).length, 3);

  store.pruneAll(2);
  const pruned = store.search(u1.id);
  assert.equal(pruned.total, 2);
  assert.deepEqual(pruned.entries.map((entry) => entry.seq), [3, 2]);

  store.clear(u1.id);
  assert.equal(store.search(u1.id).total, 0);
  assert.equal(store.search(u2.id).total, 1);

  users.delete(u2.id);
  assert.equal(store.search(u2.id).total, 0);
  db.close();
});

test('HistoryRecorder：记录账号工作区事件、截断大报文并批量写入', async () => {
  const db = openDatabase(':memory:');
  const users = new UserStore(db);
  const store = new HistoryStore(db);
  const user = users.create({ username: 'histrec', passwordHash: 'scrypt$00$00' });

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
    udpPoolBase: 48500,
    udpPoolSize: 5,
    tcpPoolBase: 48600,
    tcpPoolSize: 5,
  });
  const session = manager.create('127.0.0.1', user.id);
  const recorder = new HistoryRecorder(manager, store, {
    maxPayloadBytes: 16,
    flushMs: 5000,
    maxPerUser: 100,
  });
  try {
    manager.recordExternal(session, {
      protocol: 'udp',
      ts: 2000,
      dir: 'in',
      peer: '10.0.0.1:5000',
      dataB64: Buffer.from('hello ALERT').toString('base64'),
      bytes: 11,
      note: '',
    });
    const big = Buffer.alloc(32, 0x41);
    manager.recordExternal(session, {
      protocol: 'tcp',
      ts: 3000,
      dir: 'out',
      peer: '10.0.0.2:6000',
      dataB64: big.toString('base64'),
      bytes: big.length,
      note: 'big-packet',
    });
    recorder.flush();
    const result = store.search(user.id);
    assert.equal(result.total, 2);
    assert.equal(result.entries[0].protocol, 'tcp');
    assert.equal(result.entries[0].truncated, true);
    assert.equal(result.entries[0].bytes, 32);
    assert.equal(result.entries[0].text, 'A'.repeat(16));
    assert.match(result.entries[1].text, /ALERT/);
    assert.equal(store.search(user.id, { q: 'ALERT' }).total, 1);
    assert.equal(store.search(user.id, { q: 'big-packet' }).total, 1);
  } finally {
    recorder.close();
    await manager.destroyAll();
    db.close();
  }
});
