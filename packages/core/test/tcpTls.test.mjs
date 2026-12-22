import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CH_EVENT, WorkspaceManager } from '@protobench/core';

const fixtureDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const read = (name) => readFileSync(`${fixtureDir}${name}`, 'utf8');

function waitFor(predicate, timeoutMs = 2500, label = 'condition') {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const timer = setInterval(() => {
      const value = predicate();
      if (value) {
        clearInterval(timer);
        resolve(value);
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        reject(new Error(`timeout waiting for ${label}`));
      }
    }, 10);
  });
}

function connectPlain(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function connectTls(port) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: '127.0.0.1',
      port,
      rejectUnauthorized: false,
      servername: '127.0.0.1',
    });
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      resolve({ socket, cn: cert?.subject?.CN ?? '' });
    });
    socket.once('error', reject);
  });
}

function onceData(socket) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('data timeout')), 2500);
    socket.once('data', (chunk) => {
      clearTimeout(timer);
      resolve(Buffer.from(chunk));
    });
  });
}

test('TCP+TLS：原地切换端口不变、TLS 收发、证书热更新与切回明文', async () => {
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
    tls: { key: read('tls-a.key'), cert: read('tls-a.crt') },
    udpPoolBase: 48400,
    udpPoolSize: 2,
    tcpPoolBase: 48500,
    tcpPoolSize: 2,
  });
  const events = [];
  manager.bus.on(CH_EVENT, ({ event }) => events.push(event));
  const session = manager.create('127.0.0.1');
  const sockets = [];

  try {
    const info = await manager.alloc(session, 'tcp');
    const port = info.port;
    assert.equal(info.address, `tcp://127.0.0.1:${port}`);
    assert.deepEqual(manager.getConfig(session, 'tcp'), {
      tcpTls: false,
      tcpTlsAvailable: true,
    });

    // 明文基线：设备 -> 页面 -> 设备
    const plain = await connectPlain(port);
    sockets.push(plain);
    let connId = await waitFor(
      () => manager.conns(session, 'tcp')[0]?.connId,
      2500,
      'plain conn',
    );
    plain.write('hello-plain');
    await waitFor(
      () => events.find((e) => e.protocol === 'tcp' && e.dir === 'in' && e.connId === connId),
      2500,
      'plain inbound',
    );
    const reply = onceData(plain);
    manager.send(session, 'tcp', Buffer.from('plain-ok'), { connId });
    assert.equal((await reply).toString(), 'plain-ok');
    plain.destroy();
    await waitFor(() => manager.conns(session, 'tcp').length === 0, 2500, 'plain close');

    // 原地切换为 TCP+TLS：端口不变
    assert.equal(await manager.setConfig(session, 'tcp', { tcpTls: true }), true);
    assert.deepEqual(manager.getConfig(session, 'tcp'), {
      tcpTls: true,
      tcpTlsAvailable: true,
    });
    events.length = 0;

    const first = await connectTls(port);
    sockets.push(first.socket);
    assert.equal(first.cn, 'NetDebug Test A');
    connId = await waitFor(
      () => manager.conns(session, 'tcp')[0]?.connId,
      2500,
      'tls conn',
    );
    first.socket.write('hello-tls');
    await waitFor(
      () => events.find((e) => e.protocol === 'tcp' && e.dir === 'in' && e.connId === connId),
      2500,
      'tls inbound',
    );
    const tlsReply = onceData(first.socket);
    manager.send(session, 'tcp', Buffer.from('tls-ok'), { connId });
    assert.equal((await tlsReply).toString(), 'tls-ok');

    // 热更新证书：已有 TLS 连接继续可用，新握手立即使用新证书
    manager.updateTls({ key: read('tls-b.key'), cert: read('tls-b.crt') });
    const replyAgain = onceData(first.socket);
    manager.send(session, 'tcp', Buffer.from('still-ok'), { connId });
    assert.equal((await replyAgain).toString(), 'still-ok');
    const second = await connectTls(port);
    sockets.push(second.socket);
    assert.equal(second.cn, 'NetDebug Test B');
    second.socket.destroy();
    first.socket.destroy();
    await waitFor(() => manager.conns(session, 'tcp').length === 0, 2500, 'tls close');

    // 切回明文，端口仍不变
    assert.equal(await manager.setConfig(session, 'tcp', { tcpTls: false }), true);
    assert.deepEqual(manager.getConfig(session, 'tcp'), {
      tcpTls: false,
      tcpTlsAvailable: true,
    });
    const backToPlain = await connectPlain(port);
    sockets.push(backToPlain);
    const plainConnId = await waitFor(
      () => manager.conns(session, 'tcp')[0]?.connId,
      2500,
      'plain after switch conn',
    );
    events.length = 0;
    backToPlain.write('back');
    await waitFor(
      () =>
        events.find(
          (e) => e.protocol === 'tcp' && e.dir === 'in' && e.connId === plainConnId,
        ),
      2500,
      'plain after switch inbound',
    );
    backToPlain.destroy();
  } finally {
    for (const socket of sockets) socket.destroy();
    await manager.destroyAll();
  }
});
