import assert from 'node:assert/strict';
import https from 'node:https';
import { once } from 'node:events';
import test from 'node:test';
import { generate } from 'selfsigned';
import { WorkspaceManager } from '@protobench/core';
import { runClientProbe } from '../dist/clientProbe.js';

async function makeCertificates() {
  const ca = await generate(
    [{ name: 'commonName', value: 'Client Probe Test CA' }],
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
    [{ name: 'commonName', value: 'netdebug-client' }],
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
  return { ca, server, client };
}

test('客户端模式 mTLS：携带客户端证书与自定义 CA 访问需要客户端证书的 HTTPS 服务', async () => {
  const { ca, server: serverCert, client } = await makeCertificates();
  const target = https.createServer(
    {
      key: serverCert.private,
      cert: serverCert.cert,
      ca: ca.cert,
      requestCert: true,
      rejectUnauthorized: true,
    },
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('client-mtls-ok');
    },
  );
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  const port = target.address().port;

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
    udpPoolBase: 48300,
    udpPoolSize: 5,
    tcpPoolBase: 48400,
    tcpPoolSize: 5,
  });
  const session = manager.create('127.0.0.1');
  try {
    const request = {
      protocol: 'http',
      url: `https://127.0.0.1:${port}/secure`,
      method: 'GET',
      insecure: false,
      timeoutMs: 3000,
    };
    const ok = await runClientProbe(manager, session, request, {
      maxMessageBytes: 1024 * 1024,
      clientTls: {
        cert: client.cert,
        key: client.private,
        ca: ca.cert,
      },
    });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.http.status, 200);
    assert.equal(Buffer.from(ok.replies[0].dataB64, 'base64').toString(), 'client-mtls-ok');

    // 不携带客户端证书时会被服务端拒绝
    const rejected = await runClientProbe(manager, session, request, {
      maxMessageBytes: 1024 * 1024,
    });
    assert.equal(rejected.ok, false);
    assert.ok(rejected.error);
  } finally {
    target.close();
    await manager.destroyAll();
  }
});
