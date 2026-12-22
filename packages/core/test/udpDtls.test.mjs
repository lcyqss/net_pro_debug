import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DtlsClient, signatures } from 'werift-dtls';
import { CH_CONN, CH_EVENT, WorkspaceManager } from '@protobench/core';

const fixtureDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const read = (name) => readFileSync(`${fixtureDir}${name}`, 'utf8');

function createManager(tls) {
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
    tls,
    udpPoolBase: 48600,
    udpPoolSize: 2,
    tcpPoolBase: 48700,
    tcpPoolSize: 2,
  });
}

function waitUntil(predicate, timeoutMs = 3000, label = 'condition') {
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

function decodeUtf8(b64) {
  return Buffer.from(b64 ?? '', 'base64').toString('utf8');
}

async function bindUdp() {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  return socket;
}

async function createDtlsClient(port, options = {}) {
  const socket = await bindUdp();
  const remote = ['127.0.0.1', port];
  const transport = {
    type: 'udp',
    get address() {
      return socket.address();
    },
    get addressFamily() {
      return 4;
    },
    closed: false,
    rinfo: { address: remote[0], port: remote[1] },
    onData: () => {},
    send: (data, addr) =>
      new Promise((resolve, reject) => {
        const target = addr ?? remote;
        socket.send(data, target[1], target[0], (err) => (err ? reject(err) : resolve()));
      }),
    close: async () => {
      transport.closed = true;
    },
  };
  socket.on('message', (msg, rinfo) => transport.onData(msg, [rinfo.address, rinfo.port]));
  const client = new DtlsClient({
    transport,
    ...(options.cert
      ? { cert: options.cert, key: options.key, signatureHash: signatures[0] }
      : {}),
  });
  const state = {
    socket,
    transport,
    client,
    connected: false,
    errors: [],
    data: [],
  };
  client.onConnect.subscribe(() => {
    state.connected = true;
  });
  client.onData.subscribe((data) => {
    state.data.push(Buffer.from(data));
  });
  client.onError.subscribe((err) => {
    state.errors.push(err);
  });
  void client.connect().catch((err) => {
    state.errors.push(err);
  });
  return state;
}

async function closeDtlsClient(state) {
  try {
    await state.client.close();
  } catch {
    /* 已关闭 */
  }
  try {
    state.socket.close();
  } catch {
    /* 已关闭 */
  }
}

test('UDP DTLS：原地切换端口不变，握手后密文收发，可切回明文', async () => {
  const manager = createManager({ key: read('tls-a.key'), cert: read('tls-a.crt') });
  const events = [];
  const connEvents = [];
  manager.bus.on(CH_EVENT, ({ event }) => events.push(event));
  manager.bus.on(CH_CONN, ({ conn }) => connEvents.push(conn));
  const session = manager.create('127.0.0.1');
  let plainSocket;
  let client;

  try {
    const info = await manager.alloc(session, 'udp');
    const port = info.port;
    assert.equal(info.address, `udp://127.0.0.1:${port}`);
    assert.deepEqual(manager.getConfig(session, 'udp'), {
      udpDtls: false,
      udpDtlsAvailable: true,
    });

    // 明文基线
    plainSocket = await bindUdp();
    plainSocket.send(Buffer.from('plain-hello'), port, '127.0.0.1');
    await waitUntil(
      () => events.find((e) => e.protocol === 'udp' && e.dir === 'in' && decodeUtf8(e.dataB64) === 'plain-hello'),
      3000,
      'plain inbound',
    );
    const plainConnId = events.find(
      (e) => e.protocol === 'udp' && e.dir === 'in' && decodeUtf8(e.dataB64) === 'plain-hello',
    ).connId;
    const plainReply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('plain reply timeout')), 2500);
      plainSocket.once('message', (msg) => {
        clearTimeout(timer);
        resolve(msg.toString());
      });
    });
    manager.send(session, 'udp', Buffer.from('plain-reply'), { connId: plainConnId });
    assert.equal(await plainReply, 'plain-reply');

    // 原地切换为 DTLS：端口不变
    assert.equal(await manager.setConfig(session, 'udp', { udpDtls: true }), true);
    assert.deepEqual(manager.getConfig(session, 'udp'), {
      udpDtls: true,
      udpDtlsAvailable: true,
    });
    assert.ok(connEvents.some((c) => c.action === 'close' && c.note === '切换为 DTLS'));
    events.length = 0;

    // DTLS 客户端握手 + 设备 -> 页面 -> 设备
    client = await createDtlsClient(port);
    await waitUntil(() => client.connected, 3000, 'dtls connect');
    await waitUntil(() => manager.conns(session, 'udp').length === 1, 3000, 'dtls peer');
    assert.ok(connEvents.some((c) => c.action === 'open' && c.note === 'DTLS 握手完成'));

    client.client.send(Buffer.from('dtls-hello'));
    const inbound = await waitUntil(
      () => events.find((e) => e.protocol === 'udp' && e.dir === 'in' && decodeUtf8(e.dataB64) === 'dtls-hello'),
      3000,
      'dtls inbound',
    );
    assert.equal(Buffer.from(inbound.dataB64, 'base64').toString('utf8'), 'dtls-hello');

    manager.send(session, 'udp', Buffer.from('dtls-reply'));
    await waitUntil(
      () => client.data.some((d) => d.toString() === 'dtls-reply'),
      3000,
      'dtls reply',
    );

    // 切回明文：会话关闭，端口仍可收发明文 UDP
    assert.equal(await manager.setConfig(session, 'udp', { udpDtls: false }), true);
    assert.deepEqual(manager.getConfig(session, 'udp'), {
      udpDtls: false,
      udpDtlsAvailable: true,
    });
    await waitUntil(() => manager.conns(session, 'udp').length === 0, 3000, 'dtls closed');
    events.length = 0;
    plainSocket.send(Buffer.from('back-to-plain'), port, '127.0.0.1');
    await waitUntil(
      () => events.find((e) => e.protocol === 'udp' && e.dir === 'in' && decodeUtf8(e.dataB64) === 'back-to-plain'),
      3000,
      'plain after switch',
    );
  } finally {
    if (client) await closeDtlsClient(client);
    try {
      plainSocket?.close();
    } catch {
      /* 已关闭 */
    }
    await manager.destroyAll();
  }
});

test('UDP DTLS mTLS：无证书与不受信任证书被拒，CA 签发的客户端证书可连接', async () => {
  const manager = createManager({
    key: read('mtls-server.key'),
    cert: read('mtls-server.crt'),
    ca: read('mtls-ca.crt'),
    requireClientCert: true,
  });
  const events = [];
  manager.bus.on(CH_EVENT, ({ event }) => events.push(event));
  const session = manager.create('127.0.0.1');
  const clients = [];

  try {
    await manager.alloc(session, 'udp');
    assert.equal(await manager.setConfig(session, 'udp', { udpDtls: true }), true);
    const port = session.endpoints.get('udp').port;

    // 不带客户端证书：握手失败
    const noCert = await createDtlsClient(port);
    clients.push(noCert);
    await waitUntil(() => noCert.errors.length > 0, 3000, 'no-cert failure');
    assert.equal(noCert.connected, false);

    // 自签/不受信任证书：握手失败
    const rogue = await createDtlsClient(port, {
      cert: read('mtls-rogue.crt'),
      key: read('mtls-rogue.key'),
    });
    clients.push(rogue);
    await waitUntil(() => rogue.errors.length > 0, 3000, 'rogue failure');
    assert.equal(rogue.connected, false);

    // CA 签发的客户端证书：握手成功并可收发数据
    const valid = await createDtlsClient(port, {
      cert: read('mtls-client.crt'),
      key: read('mtls-client.key'),
    });
    clients.push(valid);
    await waitUntil(() => valid.connected, 3000, 'valid connect');
    valid.client.send(Buffer.from('mtls-dtls'));
    await waitUntil(
      () => events.find((e) => e.protocol === 'udp' && e.dir === 'in' && decodeUtf8(e.dataB64) === 'mtls-dtls'),
      3000,
      'mtls inbound',
    );
    await waitUntil(() => manager.tlsHandshakeErrors >= 1, 2000, 'handshake error metric');
  } finally {
    for (const client of clients) await closeDtlsClient(client);
    await manager.destroyAll();
  }
});
