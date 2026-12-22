import assert from 'node:assert/strict';
import test from 'node:test';
import { RingLog } from '../dist/index.js';

function event(dataB64 = 'AAAA', note = '') {
  return {
    protocol: 'udp',
    ts: Date.now(),
    dir: 'in',
    peer: '127.0.0.1:1',
    connId: 'c1',
    dataB64,
    bytes: 4,
    note,
  };
}

test('按条数裁剪', () => {
  const log = new RingLog(3);
  for (let i = 0; i < 10; i++) log.append(event());
  assert.equal(log.usage.events, 3);
  assert.equal(log.lastSeq, 10);
  assert.deepEqual(
    log.all().map((e) => e.seq),
    [8, 9, 10],
  );
});

test('按字节预算裁剪（大报文不会撑爆内存）', () => {
  // 每条约 100KB，预算 250KB → 最多留 2 条
  const big = 'A'.repeat(100 * 1024);
  const log = new RingLog(2000, 250 * 1024);
  for (let i = 0; i < 20; i++) log.append(event(big));
  assert.ok(log.usage.bytes <= 250 * 1024, `实际 ${log.usage.bytes}`);
  assert.ok(log.usage.events <= 2, `实际 ${log.usage.events} 条`);
  assert.equal(log.lastSeq, 20, 'seq 不回退');
});

test('单条超过预算时仍保留最近一条', () => {
  const huge = 'B'.repeat(1024 * 1024);
  const log = new RingLog(2000, 64 * 1024);
  log.append(event(huge));
  assert.equal(log.usage.events, 1, '至少保留一条，否则界面上看不到任何报文');
});

test('since 受条数上限约束，且取最近的', () => {
  const log = new RingLog(2000);
  for (let i = 0; i < 1000; i++) log.append(event());
  const got = log.since(0, 10);
  assert.equal(got.length, 10);
  assert.deepEqual(
    got.map((e) => e.seq),
    [991, 992, 993, 994, 995, 996, 997, 998, 999, 1000],
  );
});

test('since 受字节上限约束', () => {
  const big = 'C'.repeat(100 * 1024);
  const log = new RingLog(2000, 1024 * 1024);
  for (let i = 0; i < 8; i++) log.append(event(big));
  const got = log.since(0, 500, 250 * 1024);
  assert.ok(got.length <= 2, `实际 ${got.length} 条`);
  // 拿到的必须是最新的那批
  assert.equal(got[got.length - 1].seq, 8);
});

test('since 只返回边界之后的', () => {
  const log = new RingLog(100);
  for (let i = 0; i < 5; i++) log.append(event());
  assert.deepEqual(
    log.since(3).map((e) => e.seq),
    [4, 5],
  );
});
