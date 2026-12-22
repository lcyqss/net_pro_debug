import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import test from 'node:test';
import { CH_EVENT, ScenarioBusyError, ScenarioRunner, WorkspaceManager } from '../dist/index.js';

function createManager() {
  return new WorkspaceManager({
    publicHost: '127.0.0.1',
    bindHost: '127.0.0.1',
    maxSessions: 10,
    maxSessionsPerIp: 10,
    maxMessageBytes: 1024 * 1024,
    maxMessagesPerSecond: 200,
    maxPortsPerUser: 5,
    maxSocketsPerUser: 10,
    logCapacity: 100,
    logByteBudget: 1024 * 1024,
    udpPoolBase: 46700,
    udpPoolSize: 5,
    tcpPoolBase: 46800,
    tcpPoolSize: 10,
  });
}

async function setupUdp(manager, session, onDeviceMessage) {
  await manager.alloc(session, 'udp');
  const port = session.endpoints.get('udp').port;
  const device = dgram.createSocket('udp4');
  device.on('message', (msg, rinfo) => onDeviceMessage(msg, rinfo, device));
  await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve));
  const received = new Promise((resolve) => {
    const off = manager.bus.on(CH_EVENT, ({ event }) => {
      if (event.protocol === 'udp' && event.dir === 'in') {
        off();
        resolve(event);
      }
    });
  });
  device.send('HELLO', port, '127.0.0.1');
  await received;
  return { port, device };
}

test('场景执行：send + expect 匹配设备回声', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  let device;
  try {
    const setup = await setupUdp(manager, session, (msg, rinfo, socket) => {
      if (msg.toString() === 'PING') socket.send('PONG', rinfo.port, rinfo.address);
    });
    device = setup.device;
    const runner = new ScenarioRunner(manager, { maxMessageBytes: 1024 * 1024 });
    const result = await runner.run(session, [
      { type: 'wait', ms: 10 },
      { type: 'send', protocol: 'udp', dataText: 'PING' },
      { type: 'expect', protocol: 'udp', text: 'PONG', timeoutMs: 1000 },
    ]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.steps.map((s) => s.status), ['passed', 'passed', 'passed']);
    assert.match(result.steps[2].detail, /匹配到 udp/);
  } finally {
    device?.close();
    await manager.destroyAll();
  }
});

test('场景执行：十六进制与正则匹配，可选步骤超时跳过', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  let device;
  try {
    const setup = await setupUdp(manager, session, (msg, rinfo, socket) => {
      socket.send(Buffer.from('ID=42 OK', 'utf8'), rinfo.port, rinfo.address);
    });
    device = setup.device;
    const runner = new ScenarioRunner(manager);
    const result = await runner.run(session, [
      { type: 'expect', protocol: 'udp', text: 'NOT_THERE', timeoutMs: 30, optional: true },
      { type: 'send', protocol: 'udp', dataHex: 'AA BB' },
      { type: 'expect', protocol: 'udp', hex: '49 44 3D 34 32', regex: 'ID=\\d+', timeoutMs: 1000 },
    ]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.steps.map((s) => s.status), ['skipped', 'passed', 'passed']);
  } finally {
    device?.close();
    await manager.destroyAll();
  }
});

test('场景执行：必要步骤超时失败并停止后续步骤', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  let device;
  try {
    const setup = await setupUdp(manager, session, () => undefined);
    device = setup.device;
    const runner = new ScenarioRunner(manager);
    const result = await runner.run(session, [
      { type: 'expect', protocol: 'udp', text: 'NEVER', timeoutMs: 30 },
      { type: 'wait', ms: 10 },
    ]);
    assert.equal(result.ok, false);
    assert.equal(result.steps.length, 1);
    assert.equal(result.steps[0].status, 'failed');
    assert.match(result.steps[0].detail, /未匹配到报文/);
  } finally {
    device?.close();
    await manager.destroyAll();
  }
});

test('场景执行：非法正则、缺少内容字段与并发运行错误', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  try {
    const runner = new ScenarioRunner(manager);
    const badRegex = await runner.run(session, [
      { type: 'expect', regex: '[', timeoutMs: 10 },
    ]);
    assert.equal(badRegex.ok, false);
    assert.match(badRegex.steps[0].detail, /正则表达式非法/);

    const badSend = await runner.run(session, [
      { type: 'send', protocol: 'udp', dataText: 'A', dataHex: '41' },
    ]);
    assert.equal(badSend.ok, false);
    assert.match(badSend.steps[0].detail, /只能指定/);

    const slow = runner.run(session, [{ type: 'wait', ms: 80 }]);
    await assert.rejects(runner.run(session, [{ type: 'wait', ms: 10 }]), ScenarioBusyError);
    const finished = await slow;
    assert.equal(finished.ok, true);
  } finally {
    await manager.destroyAll();
  }
});
