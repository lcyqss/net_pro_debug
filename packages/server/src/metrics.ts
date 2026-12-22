import { PROTOCOLS } from '@protobench/shared';
import type { WorkspaceManager } from '@protobench/core';

export interface HttpMetrics {
  requests: number;
  errors: number;
  durationMs: number;
}

function metric(name: string, help: string, type: 'gauge' | 'counter', lines: string[]): string[] {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`, ...lines];
}

/** 生成 Prometheus 文本格式指标（v0.0.4）。只包含聚合数值，不包含任何敏感信息。 */
export function renderMetrics(manager: WorkspaceManager, http: HttpMetrics): string {
  const memory = process.memoryUsage();
  const stats = manager.stats();
  const logs = manager.logUsage();
  const events = manager.eventsTotal();
  const lines: string[] = [];

  lines.push(
    ...metric('protobench_up_seconds', 'Process uptime in seconds.', 'gauge', [
      `protobench_up_seconds ${process.uptime().toFixed(3)}`,
    ]),
  );
  lines.push(
    ...metric('netdebug_build_info', 'Node runtime info.', 'gauge', [
      `netdebug_build_info{node="${process.version}"} 1`,
    ]),
  );
  lines.push(
    ...metric('protobench_sessions', 'Current number of workspaces.', 'gauge', [
      `protobench_sessions ${manager.sessionCount}`,
    ]),
  );
  lines.push(
    ...metric(
      'protobench_pool_size',
      'Configured size of a port pool.',
      'gauge',
      [
        `protobench_pool_size{pool="udp"} ${manager.udpPool.size}`,
        `protobench_pool_size{pool="tcp"} ${manager.tcpPool.size}`,
      ],
    ),
  );
  lines.push(
    ...metric(
      'protobench_pool_in_use',
      'Ports currently allocated from a pool.',
      'gauge',
      [
        `protobench_pool_in_use{pool="udp"} ${manager.udpPool.inUse}`,
        `protobench_pool_in_use{pool="tcp"} ${manager.tcpPool.inUse}`,
      ],
    ),
  );
  lines.push(
    ...metric(
      'protobench_pool_available',
      'Free ports in a pool.',
      'gauge',
      [
        `protobench_pool_available{pool="udp"} ${manager.udpPool.available}`,
        `protobench_pool_available{pool="tcp"} ${manager.tcpPool.available}`,
      ],
    ),
  );
  lines.push(
    ...metric(
      'protobench_endpoints',
      'Allocated protocol endpoints across all workspaces.',
      'gauge',
      PROTOCOLS.map((protocol) => `protobench_endpoints{protocol="${protocol}"} ${stats.endpoints[protocol]}`),
    ),
  );
  lines.push(
    ...metric(
      'protobench_connections',
      'Active connections across all workspaces.',
      'gauge',
      PROTOCOLS.map(
        (protocol) => `protobench_connections{protocol="${protocol}"} ${stats.connections[protocol]}`,
      ),
    ),
  );
  lines.push(
    ...metric(
      'protobench_events_total',
      'Total wire/system events recorded since process start.',
      'counter',
      PROTOCOLS.map((protocol) => `protobench_events_total{protocol="${protocol}"} ${events[protocol]}`),
    ),
  );
  lines.push(
    ...metric('protobench_log_events', 'Events currently held in workspace ring logs.', 'gauge', [
      `protobench_log_events ${logs.events}`,
    ]),
  );
  lines.push(
    ...metric('protobench_log_bytes', 'Bytes currently held in workspace ring logs.', 'gauge', [
      `protobench_log_bytes ${logs.bytes}`,
    ]),
  );
  lines.push(
    ...metric('protobench_tls_handshake_errors', 'Cumulative TLS handshake errors.', 'counter', [
      `protobench_tls_handshake_errors ${manager.tlsHandshakeErrors}`,
    ]),
  );
  lines.push(
    ...metric('protobench_process_rss_bytes', 'Resident set size in bytes.', 'gauge', [
      `protobench_process_rss_bytes ${memory.rss}`,
    ]),
  );
  lines.push(
    ...metric('protobench_process_heap_used_bytes', 'V8 heap used in bytes.', 'gauge', [
      `protobench_process_heap_used_bytes ${memory.heapUsed}`,
    ]),
  );
  lines.push(
    ...metric('protobench_http_requests_total', 'HTTP requests served since start.', 'counter', [
      `protobench_http_requests_total ${http.requests}`,
    ]),
  );
  lines.push(
    ...metric('protobench_http_errors_total', 'HTTP responses with status >= 500.', 'counter', [
      `protobench_http_errors_total ${http.errors}`,
    ]),
  );
  lines.push(
    ...metric(
      'protobench_http_request_duration_ms_total',
      'Total HTTP response time in milliseconds.',
      'counter',
      [`protobench_http_request_duration_ms_total ${http.durationMs.toFixed(3)}`],
    ),
  );

  return `${lines.join('\n')}\n`;
}
