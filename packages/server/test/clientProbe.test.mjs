import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import { CH_EVENT, WorkspaceManager } from '@protobench/core';
import { runClientProbe } from '../dist/clientProbe.js';

function createManager(overrides = {}) {
  return new WorkspaceManager({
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
    udpPoolBase: 46900,
    udpPoolSize: 5,
    tcpPoolBase: 47100,
    tcpPoolSize: 10,
    ...overrides,
  });
}

const text = (reply) => Buffer.from(reply.dataB64, 'base64').toString('utf8');

test('客户端模式 HTTP：发送请求并记录请求/响应事件', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  const events = [];
  manager.bus.on(CH_EVENT, ({ event }) => events.push(event));
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ method: req.method, url: req.url, body }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = server.address().port;
    const result = await runClientProbe(
      manager,
      session,
      {
        protocol: 'http',
        url: `http://127.0.0.1:${port}/echo`,
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        dataText: 'hello',
        timeoutMs: 2000,
      },
      { maxMessageBytes: 1024 * 1024 },
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(result.http.status, 201);
    assert.equal(result.http.method, 'POST');
    assert.equal(result.replies.length, 1);
    assert.deepEqual(JSON.parse(text(result.replies[0])), {
      method: 'POST',
      url: '/echo',
      body: 'hello',
    });
    const httpEvents = events.filter((e) => e.protocol === 'http');
    assert.deepEqual(httpEvents.map((e) => e.dir), ['out', 'in']);
    assert.equal(httpEvents[0].http.kind, 'request');
    assert.equal(httpEvents[1].http.kind, 'response');
    assert.equal(httpEvents[1].http.status, 201);
  } finally {
    server.close();
    await manager.destroyAll();
  }
});

test('客户端模式 UDP：收到回包并写入工作区日志', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  const device = dgram.createSocket('udp4');
  device.on('message', (msg, rinfo) => device.send(`pong:${msg}`, rinfo.port, rinfo.address));
  await new Promise((resolve) => device.bind(0, '127.0.0.1', resolve));
  try {
    const port = device.address().port;
    const result = await runClientProbe(
      manager,
      session,
      { protocol: 'udp', host: '127.0.0.1', port, dataText: 'ping', timeoutMs: 1000 },
      { maxMessageBytes: 1024 * 1024 },
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(text(result.replies[0]), 'pong:ping');
    const logged = session.log('udp').all();
    assert.deepEqual(logged.map((e) => e.dir), ['out', 'in']);
  } finally {
    device.close();
    await manager.destroyAll();
  }
});

test('客户端模式 TCP：读写后按空闲结束并收到回复', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  const server = net.createServer((socket) => {
    socket.on('data', (chunk) => socket.write(`echo:${chunk}`));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const result = await runClientProbe(
      manager,
      session,
      { protocol: 'tcp', host: '127.0.0.1', port, dataText: 'abc', timeoutMs: 1000 },
      { maxMessageBytes: 1024 * 1024 },
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(result.replies.map(text).join(''), 'echo:abc');
  } finally {
    server.close();
    await manager.destroyAll();
  }
});

test('客户端模式 WebSocket：发送文本并收集消息', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(wss, 'listening');
  wss.on('connection', (ws) => {
    ws.on('message', (data) => ws.send(`ws:${data.toString()}`));
  });
  try {
    const port = wss.address().port;
    const result = await runClientProbe(
      manager,
      session,
      { protocol: 'ws', host: '127.0.0.1', port, dataText: 'hi', timeoutMs: 1000 },
      { maxMessageBytes: 1024 * 1024 },
    );
    assert.equal(result.ok, true, result.error);
    assert.equal(text(result.replies[0]), 'ws:hi');
  } finally {
    for (const client of wss.clients) client.terminate();
    wss.close();
    await manager.destroyAll();
  }
});

test('客户端模式 MQTT：连接工作区 broker 订阅并发布消息', async () => {
  const manager = createManager({ tcpPoolBase: 47200, tcpPoolSize: 10 });
  const session = manager.create('127.0.0.1');
  try {
    const endpoint = await manager.alloc(session, 'mqtt');
    const result = await runClientProbe(
      manager,
      session,
      {
        protocol: 'mqtt',
        host: '127.0.0.1',
        port: endpoint.port,
        topic: 'debug/topic',
        subscribeTopic: 'debug/topic',
        qos: 0,
        dataText: 'hello-mqtt',
        timeoutMs: 1500,
      },
      { maxMessageBytes: 1024 * 1024 },
    );
    assert.equal(result.ok, true, result.error);
    assert.ok(
      result.replies.some((reply) => text(reply) === 'hello-mqtt'),
      JSON.stringify(result.replies),
    );
  } finally {
    await manager.destroyAll();
  }
});

test('客户端模式：参数错误与超时返回失败结果并记录系统事件', async () => {
  const manager = createManager();
  const session = manager.create('127.0.0.1');
  try {
    const missingHost = await runClientProbe(
      manager,
      session,
      { protocol: 'tcp', port: 1234, dataText: 'x', timeoutMs: 200 },
      { maxMessageBytes: 1024 * 1024 },
    );
    assert.equal(missingHost.ok, false);
    assert.match(missingHost.error, /缺少目标主机/);

    const missingTopic = await runClientProbe(
      manager,
      session,
      { protocol: 'mqtt', host: '127.0.0.1', port: 1883, timeoutMs: 200 },
      { maxMessageBytes: 1024 * 1024 },
    );
    assert.equal(missingTopic.ok, false);
    assert.match(missingTopic.error, /至少需要 topic/);

    const timeout = await runClientProbe(
      manager,
      session,
      { protocol: 'udp', host: '127.0.0.1', port: 9, dataText: 'x', timeoutMs: 150 },
      { maxMessageBytes: 1024 * 1024 },
    );
    assert.equal(timeout.ok, false);
    assert.match(timeout.error, /超时/);
    const sysEvents = session.log('udp').all().filter((e) => e.dir === 'sys');
    assert.ok(sysEvents.length >= 1);
  } finally {
    await manager.destroyAll();
  }
});
