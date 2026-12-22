import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { CH_EVENT, WorkspaceManager } from '../dist/index.js';

function createManager() {
  return new WorkspaceManager({
    publicHost: '127.0.0.1',
    maxSessions: 5,
    maxSessionsPerIp: 5,
    maxMessageBytes: 1024 * 1024,
    maxMessagesPerSecond: 200,
    maxPortsPerUser: 5,
    maxSocketsPerUser: 10,
    logCapacity: 100,
    logByteBudget: 1024 * 1024,
    udpPoolBase: 46400,
    udpPoolSize: 5,
    tcpPoolBase: 46500,
    tcpPoolSize: 10,
  });
}

test('HTTP 回写非法响应头时以 500 结束连接，不让客户端挂起', async () => {
  const manager = createManager();
  try {
    const session = manager.create('127.0.0.1');
    const info = await manager.alloc(session, 'http');

    const reqIdPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('没有收到请求事件')), 2000);
      manager.bus.on(CH_EVENT, ({ event }) => {
        if (event.protocol === 'http' && event.dir === 'in' && event.http?.reqId) {
          clearTimeout(timer);
          resolve(event.http.reqId);
        }
      });
    });

    const responsePromise = new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${info.port}/demo`, { agent: false }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
    });

    const reqId = await reqIdPromise;
    const accepted = manager.respondHttp(session, reqId, {
      status: 200,
      headers: { 'bad header': 'x' },
      body: Buffer.from('ok'),
    });
    assert.equal(accepted, false);

    const response = await responsePromise;
    assert.equal(response.status, 500);
    assert.match(response.body, /回写响应失败/);
    assert.equal(session.endpoints.size, 1);
  } finally {
    await manager.destroyAll();
  }
});

test('HTTP 路径入口：外部请求进入挂起队列并可通过 respondHttp 回写', async () => {
  const manager = createManager();
  try {
    const session = manager.create('127.0.0.1');
    await manager.alloc(session, 'http');
    const events = [];
    manager.bus.on(CH_EVENT, ({ event }) => events.push(event));

    let responded = null;
    const handled = manager.handleExternalHttp(
      session,
      {
        method: 'POST',
        url: '/s/token/hello?x=1',
        headers: { 'x-device': 'modem' },
        peer: '203.0.113.9:443',
        body: Buffer.from('ping-body'),
      },
      (payload) => {
        responded = payload;
      },
    );
    assert.equal(handled.accepted, true);
    assert.ok(handled.reqId);
    const reqEvent = events.find((e) => e.dir === 'in' && e.http?.reqId === handled.reqId);
    assert.ok(reqEvent);
    assert.equal(reqEvent.peer, '203.0.113.9:443');
    assert.equal(reqEvent.http.method, 'POST');
    assert.equal(reqEvent.http.url, '/s/token/hello?x=1');

    assert.equal(
      manager.respondHttp(session, handled.reqId, {
        status: 201,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Reply': 'yes' },
        body: Buffer.from('pong-body'),
      }),
      true,
    );
    assert.ok(responded);
    assert.equal(responded.status, 201);
    assert.equal(responded.headers['X-Reply'], 'yes');
    assert.equal(Buffer.from(responded.body).toString(), 'pong-body');
  } finally {
    await manager.destroyAll();
  }
});

test('HTTP 路径入口：客户端断开后取消挂起请求', async () => {
  const manager = createManager();
  try {
    const session = manager.create('127.0.0.1');
    await manager.alloc(session, 'http');
    const handled = manager.handleExternalHttp(
      session,
      { method: 'GET', url: '/s/token/cancel', headers: {}, peer: '1.1.1.1:443', body: Buffer.alloc(0) },
      () => undefined,
    );
    assert.equal(handled.accepted, true);
    assert.equal(manager.conns(session, 'http').length, 1);
    manager.cancelExternalHttp(session, handled.reqId);
    assert.equal(manager.conns(session, 'http').length, 0);
    assert.equal(
      manager.respondHttp(session, handled.reqId, { status: 200, body: Buffer.from('x') }),
      false,
    );
  } finally {
    await manager.destroyAll();
  }
});

test('HTTP 正常回写后请求完成并记录 out 事件', async () => {
  const manager = createManager();
  try {
    const session = manager.create('127.0.0.1');
    const info = await manager.alloc(session, 'http');
    const events = [];
    manager.bus.on(CH_EVENT, ({ event }) => events.push(event));

    const responsePromise = new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${info.port}/hello`, { agent: false }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
      });
      req.on('error', reject);
    });

    let reqId = '';
    for (let i = 0; i < 50 && !reqId; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      reqId = events.find((e) => e.dir === 'in' && e.http?.reqId)?.http?.reqId ?? '';
    }
    assert.ok(reqId, '应当收到挂起请求');

    const accepted = manager.respondHttp(session, reqId, {
      status: 201,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: Buffer.from('created'),
    });
    assert.equal(accepted, true);

    const response = await responsePromise;
    assert.equal(response.status, 201);
    assert.equal(response.body, 'created');
    const out = events.find((e) => e.dir === 'out' && e.http?.reqId === reqId);
    assert.ok(out);
    assert.equal(out.http.status, 201);
  } finally {
    await manager.destroyAll();
  }
});
