import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CH_EVENT, WorkspaceManager } from '@protobench/core';

const fixtureDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const read = (name) => readFileSync(`${fixtureDir}${name}`, 'utf8');

function requestHttps(port) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    }, 2500);
    const req = https.get(
      {
        host: '127.0.0.1',
        port,
        path: '/',
        rejectUnauthorized: false,
        agent: false,
        headers: { Connection: 'close' },
      },
      (res) => {
        let body = '';
        const cert = res.socket.getPeerCertificate?.();
        const cn = cert?.subject?.CN ?? '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => finish({ ok: true, status: res.statusCode, body, cn }));
      },
    );
    req.on('error', (err) => finish({ ok: false, error: err.message }));
  });
}

test('TLS 证书热更新：已有 HTTPS 端点的新握手立即使用新证书且连接不中断', async () => {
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
    udpPoolBase: 48200,
    udpPoolSize: 2,
    tcpPoolBase: 48300,
    tcpPoolSize: 2,
  });
  const session = manager.create('127.0.0.1');
  manager.bus.on(CH_EVENT, ({ event }) => {
    if (event.protocol === 'http' && event.dir === 'in' && event.http?.reqId) {
      const reqId = event.http.reqId;
      setTimeout(() => {
        manager.respondHttp(session, reqId, {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: Buffer.from('tls-reload-ok'),
        });
      }, 0);
    }
  });
  await manager.alloc(session, 'http');
  assert.equal(await manager.setConfig(session, 'http', { httpTls: true }), true);
  const port = session.endpoints.get('http').port;

  try {
    const before = await requestHttps(port);
    assert.equal(before.ok, true, JSON.stringify(before));
    assert.equal(before.body, 'tls-reload-ok');
    assert.equal(before.cn, 'NetDebug Test A');

    manager.updateTls({ key: read('tls-b.key'), cert: read('tls-b.crt') });

    const after = await requestHttps(port);
    assert.equal(after.ok, true, JSON.stringify(after));
    assert.equal(after.body, 'tls-reload-ok');
    assert.equal(after.cn, 'NetDebug Test B');
  } finally {
    await manager.destroyAll();
  }
});
