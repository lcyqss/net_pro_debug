import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import mqtt from 'mqtt';
import { WebSocketServer } from 'ws';
import { CH_CONN, WorkspaceManager } from '@protobench/core';

test('MQTT over WebSocket 桥接：外部 WS 连接接入工作区 broker 并可发布订阅', async () => {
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
    udpPoolBase: 47500,
    udpPoolSize: 5,
    tcpPoolBase: 47600,
    tcpPoolSize: 10,
  });
  const session = manager.create('127.0.0.1');
  await manager.alloc(session, 'mqtt');
  const connEvents = [];
  manager.bus.on(CH_CONN, ({ conn }) => connEvents.push(conn));

  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const result = manager.attachExternalMqtt(session, ws, '203.0.113.5:443');
      if (!result.accepted) ws.close(1013, result.message ?? 'endpoint unavailable');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  let client;
  try {
    client = await mqtt.connectAsync(`ws://127.0.0.1:${port}/s/${session.pathToken}/mqtt`, {
      reconnectPeriod: 0,
      connectTimeout: 3000,
      clientId: 'ws-bridge-test',
    });
    await client.subscribeAsync('debug/#');
    const received = new Promise((resolve) => {
      client.once('message', (topic, payload) => resolve({ topic, payload: payload.toString() }));
    });
    await client.publishAsync('debug/hello', 'hi-ws', { qos: 0 });
    const message = await received;
    assert.deepEqual(message, { topic: 'debug/hello', payload: 'hi-ws' });
    let events = [];
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      events = session.log('mqtt').all();
      if (events.some((event) => event.dir === 'in' && event.topic === 'debug/hello')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(
      events.some((event) => event.dir === 'in' && event.topic === 'debug/hello'),
      JSON.stringify(events.map((e) => [e.dir, e.topic, e.note])),
    );
    assert.ok(
      connEvents.some(
        (conn) =>
          conn.protocol === 'mqtt' && conn.action === 'open' && conn.peer === '203.0.113.5:443',
      ),
      JSON.stringify(connEvents),
    );
  } finally {
    if (client) await client.endAsync(true);
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    server.close();
    await manager.destroyAll();
  }
});
