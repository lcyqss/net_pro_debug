import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceManager } from '@protobench/core';
import { renderMetrics } from '../dist/metrics.js';

test('Prometheus 指标：包含池、端点、连接、事件、HTTP 统计且不泄露对端信息', async () => {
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
    udpPoolBase: 48100,
    udpPoolSize: 5,
    tcpPoolBase: 48200,
    tcpPoolSize: 5,
  });
  try {
    const session = manager.create('127.0.0.1');
    await manager.alloc(session, 'udp');
    manager.recordExternal(session, {
      protocol: 'udp',
      ts: Date.now(),
      dir: 'in',
      peer: '198.51.100.7:9999',
      dataB64: '',
      bytes: 0,
      note: 'metric-test',
    });
    const text = renderMetrics(manager, { requests: 3, errors: 1, durationMs: 12.5 });
    assert.match(text, /# TYPE protobench_sessions gauge/);
    assert.match(text, /protobench_sessions 1\n/);
    assert.match(text, /protobench_pool_size\{pool="udp"\} 5\n/);
    assert.match(text, /protobench_pool_in_use\{pool="udp"\} 1\n/);
    assert.match(text, /protobench_pool_available\{pool="tcp"\} 5\n/);
    assert.match(text, /protobench_endpoints\{protocol="udp"\} 1\n/);
    assert.match(text, /protobench_endpoints\{protocol="tcp"\} 0\n/);
    assert.match(text, /protobench_connections\{protocol="udp"\} 0\n/);
    assert.match(text, /protobench_events_total\{protocol="udp"\} 1\n/);
    assert.match(text, /protobench_log_events 1\n/);
    assert.match(text, /protobench_tls_handshake_errors 0\n/);
    assert.match(text, /protobench_process_rss_bytes \d+/);
    assert.match(text, /protobench_process_heap_used_bytes \d+/);
    assert.match(text, /protobench_http_requests_total 3\n/);
    assert.match(text, /protobench_http_errors_total 1\n/);
    assert.match(text, /protobench_http_request_duration_ms_total 12\.500\n/);
    assert.match(text, /netdebug_build_info\{node="v/);
    assert.ok(!text.includes('198.51.100.7'), '指标不应包含对端地址');
  } finally {
    await manager.destroyAll();
  }
});
