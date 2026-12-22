#!/usr/bin/env node
import os from 'node:os';
import WebSocket from 'ws';
import type {
  AgentHelloMessage,
  AgentJobMessage,
  AgentResultMessage,
  AgentToServerMessage,
  ClientProbeRequest,
  ServerToAgentMessage,
} from '@protobench/shared';
import { runLocalProbe } from './probe.js';

const VERSION = '0.2.0';

interface CliOptions {
  server: string;
  token: string;
  name: string;
  maxMessageBytes: number;
}

function parseArgs(argv: string[]): CliOptions {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      values.set(key, next);
      i++;
    } else {
      values.set(key, 'true');
    }
  }
  const server = values.get('server') ?? process.env.PROTOBENCH_SERVER ?? '';
  const token = values.get('token') ?? process.env.PROTOBENCH_AGENT_TOKEN ?? '';
  const name = values.get('name') ?? process.env.PROTOBENCH_AGENT_NAME ?? os.hostname();
  const maxMessageBytes = Number(
    values.get('max-bytes') ?? process.env.PROTOBENCH_AGENT_MAX_BYTES ?? 2 * 1024 * 1024,
  );
  if (!server) {
    throw new Error('缺少 --server（例如 --server https://debug.example.com）或 PROTOBENCH_SERVER');
  }
  if (!token) {
    throw new Error('缺少 --token（项目页创建 Agent 后得到）或 PROTOBENCH_AGENT_TOKEN');
  }
  return {
    server: server.replace(/\/+$/, ''),
    token,
    name,
    maxMessageBytes: Number.isFinite(maxMessageBytes) && maxMessageBytes > 0 ? maxMessageBytes : 2 * 1024 * 1024,
  };
}

function agentWsUrl(server: string): string {
  const url = new URL(server);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/agent';
  url.search = '';
  url.hash = '';
  return url.toString();
}

function log(message: string): void {
  console.log(`[protobench-agent ${new Date().toISOString()}] ${message}`);
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  const wsUrl = agentWsUrl(opts.server);
  let socket: WebSocket | null = null;
  let stopped = false;
  let attempt = 0;
  let heartbeat: NodeJS.Timeout | undefined;

  const send = (message: AgentToServerMessage): void => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message));
  };

  const handleJob = async (job: AgentJobMessage): Promise<void> => {
    if (job.kind !== 'probe') {
      send({ t: 'result', id: job.id, ok: false, error: `不支持的任务类型：${String(job.kind)}` });
      return;
    }
    const request = job.request as ClientProbeRequest;
    try {
      const result = await runLocalProbe(request, { maxMessageBytes: opts.maxMessageBytes });
      const message: AgentResultMessage = {
        t: 'result',
        id: job.id,
        ok: result.ok,
        result,
      };
      send(message);
    } catch (err) {
      send({
        t: 'result',
        id: job.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const connect = (): void => {
    if (stopped) return;
    log(`连接 ${wsUrl}${attempt > 0 ? `（第 ${attempt + 1} 次尝试）` : ''}`);
    const ws = new WebSocket(wsUrl, {
      headers: { Authorization: `Bearer ${opts.token}` },
      handshakeTimeout: 15_000,
    });
    socket = ws;
    ws.on('open', () => {
      attempt = 0;
      log('已连接平台，等待任务');
      send({
        t: 'ready',
        name: opts.name,
        hostname: os.hostname(),
        version: VERSION,
        capabilities: ['probe:udp', 'probe:tcp', 'probe:http', 'probe:ws', 'probe:mqtt'],
      });
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = setInterval(() => send({ t: 'ping', ts: Date.now() }), 15_000);
    });
    ws.on('message', (raw) => {
      let message: ServerToAgentMessage | AgentHelloMessage | { t: 'pong'; ts?: number } | { t: 'error'; message?: string };
      try {
        message = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (message.t === 'hello') {
        log(`平台已确认 Agent：${message.agentId}（项目 ${message.projectId}）`);
        return;
      }
      if (message.t === 'job') {
        void handleJob(message);
        return;
      }
      if (message.t === 'error') {
        log(`平台错误：${message.message ?? '未知错误'}`);
      }
    });
    ws.on('close', (code, reason) => {
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      if (stopped) return;
      const wait = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5));
      attempt++;
      log(`连接关闭（${code}${reason.length ? ` ${reason.toString()}` : ''}），${Math.round(wait / 100) / 10}s 后重连`);
      setTimeout(connect, wait);
    });
    ws.on('error', (err) => {
      log(`连接错误：${err.message}`);
    });
  };

  const stop = (): void => {
    stopped = true;
    if (heartbeat) clearInterval(heartbeat);
    try {
      socket?.close(1000, 'agent stopped');
    } catch {
      /* closed */
    }
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  connect();
}

try {
  main();
} catch (err) {
  console.error(`protobench-agent: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
