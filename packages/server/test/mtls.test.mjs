import assert from 'node:assert/strict';
import https from 'node:https';
import test from 'node:test';
import { generate } from 'selfsigned';
import { CH_EVENT, WorkspaceManager } from '@protobench/core';

async function makeCertificates() {
  const ca = await generate(
    [{ name: 'commonName', value: 'NetDebug Test CA' }],
    {
      algorithm: 'sha256',
      keySize: 2048,
      extensions: [
        { name: 'basicConstraints', cA: true, pathLenConstraint: 1 },
        { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true },
      ],
    },
  );
  const server = await generate(
    [{ name: 'commonName', value: '127.0.0.1' }],
    {
      algorithm: 'sha256',
      keySize: 2048,
      ca: { key: ca.private, cert: ca.cert },
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] },
      ],
    },
  );
  const client = await generate(
    [{ name: 'commonName', value: 'device-1' }],
    {
      algorithm: 'sha256',
      keySize: 2048,
      ca: { key: ca.private, cert: ca.cert },
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true },
        { name: 'extKeyUsage', clientAuth: true },
      ],
    },
  );
  const rogue = await generate(
    [{ name: 'commonName', value: 'rogue-device' }],
    {
      algorithm: 'sha256',
      keySize: 2048,
      extensions: [
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true },
        { name: 'extKeyUsage', clientAuth: true },
      ],
    },
  );
  return { ca, server, client, rogue };
}

function requestHttps(port, certOptions) {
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
    }, 2000);
    const req = https.get(
      {
        host: '127.0.0.1',
        port,
        path: '/mtls',
        ...certOptions,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => finish({ ok: true, status: res.statusCode, body }));
      },
    );
    req.on('error', (err) => finish({ ok: false, error: err.message }));
  });
}

test('mTLS：要求客户端证书时无证书/非法证书被拒，受信任证书可访问 HTTPS 端点', async () => {
  const { ca, server, client, rogue } = await makeCertificates();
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
    tls: {
      key: server.private,
      cert: server.cert,
      ca: ca.cert,
      requireClientCert: true,
    },
    udpPoolBase: 47900,
    udpPoolSize: 5,
    tcpPoolBase: 48000,
    tcpPoolSize: 5,
  });
  const session = manager.create('127.0.0.1');
  const inEvents = [];
  manager.bus.on(CH_EVENT, ({ event }) => {
    if (event.protocol === 'http' && event.dir === 'in' && event.http?.reqId) {
      inEvents.push(event);
      const reqId = event.http.reqId;
      // 事件是在挂起请求登记之前同步发出的，延后一拍再回写
      setTimeout(() => {
        manager.respondHttp(session, reqId, {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          body: Buffer.from('mtls-ok'),
        });
      }, 0);
    }
  });
  await manager.alloc(session, 'http');
  const switched = await manager.setConfig(session, 'http', { httpTls: true });
  assert.equal(switched, true);
  const port = session.endpoints.get('http').port;

  try {
    // 不带客户端证书：握手/请求失败
    const noCert = await requestHttps(port, {
      ca: ca.cert,
      rejectUnauthorized: true,
    });
    assert.equal(noCert.ok, false, JSON.stringify(noCert));

    // 非受信任证书：失败
    const badCert = await requestHttps(port, {
      ca: ca.cert,
      cert: rogue.cert,
      key: rogue.private,
      rejectUnauthorized: true,
    });
    assert.equal(badCert.ok, false, JSON.stringify(badCert));

    // 受信任客户端证书：成功并收到响应
    const valid = await requestHttps(port, {
      ca: ca.cert,
      cert: client.cert,
      key: client.private,
      rejectUnauthorized: true,
    });
    assert.equal(valid.ok, true, JSON.stringify(valid));
    assert.equal(valid.status, 200);
    assert.equal(valid.body, 'mtls-ok');
    assert.ok(inEvents.length >= 1);
  } finally {
    await manager.destroyAll();
  }
});
