import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import type {
  AgentHelloMessage,
  AgentJobMessage,
  AgentPongMessage,
  AgentResultMessage,
  AgentToServerMessage,
  ClientProbeRequest,
  ClientProbeResult,
  ServerToAgentMessage,
} from '@protobench/shared';
import type { AgentStore } from './projectStore.js';

interface PendingJob {
  agentId: string;
  projectId: string;
  resolve: (result: ClientProbeResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1]! : null;
}

/** 本地 Agent 出站 WSS 通道：VPS 下发探测任务，Agent 在本机执行并回传结果。 */
export class AgentHub {
  private readonly sockets = new Map<string, WebSocket>();
  private readonly pending = new Map<string, PendingJob>();

  constructor(private readonly store: AgentStore) {}

  isOnline = (agentId: string): boolean => {
    const socket = this.sockets.get(agentId);
    return socket !== undefined && socket.readyState === WebSocket.OPEN;
  };

  register(app: FastifyInstance): void {
    app.get('/agent', { websocket: true }, (socket, request) => {
      let token = parseBearer(request.headers.authorization);
      if (!token) {
        try {
          const url = new URL(request.url, 'http://localhost');
          token = url.searchParams.get('token');
        } catch {
          token = null;
        }
      }
      if (!token) {
        socket.close(4001, '缺少 Agent Token');
        return;
      }
      const verified = this.store.verifyToken(token);
      if (!verified) {
        socket.close(4001, 'Agent Token 无效');
        return;
      }
      const existing = this.sockets.get(verified.agentId);
      if (existing && existing.readyState === WebSocket.OPEN) {
        try {
          existing.close(4004, '同一 Agent 建立了新连接');
        } catch {
          /* ignore */
        }
      }
      this.sockets.set(verified.agentId, socket);
      this.store.markSeen(verified.agentId, {});
      const record = this.store.getRecord(verified.agentId);
      const hello: AgentHelloMessage = {
        t: 'hello',
        agentId: verified.agentId,
        projectId: verified.projectId,
        name: record?.name ?? 'agent',
        serverTime: Date.now(),
      };
      this.send(socket, hello);

      socket.on('message', (raw) => {
        let message: AgentToServerMessage;
        try {
          message = JSON.parse(String(raw)) as AgentToServerMessage;
        } catch {
          return;
        }
        if (!message || typeof message !== 'object') return;
        if (message.t === 'ready') {
          this.store.markSeen(verified.agentId, {
            ...(message.name ? { name: message.name } : {}),
            ...(message.hostname ? { hostname: message.hostname } : {}),
            ...(message.version ? { version: message.version } : {}),
            ...(Array.isArray(message.capabilities)
              ? { capabilities: message.capabilities.filter((item): item is string => typeof item === 'string') }
              : {}),
          });
          return;
        }
        if (message.t === 'ping') {
          this.send(socket, { t: 'pong', ts: Date.now() });
          return;
        }
        if (message.t === 'result') {
          this.handleResult(message);
        }
      });

      const cleanup = (): void => {
        if (this.sockets.get(verified.agentId) === socket) {
          this.sockets.delete(verified.agentId);
        }
        for (const [id, job] of this.pending) {
          if (job.agentId !== verified.agentId) continue;
          clearTimeout(job.timer);
          this.pending.delete(id);
          job.reject(new Error('本地 Agent 连接已断开'));
        }
      };
      socket.on('close', cleanup);
      socket.on('error', cleanup);
    });
  }

  private send(
    socket: WebSocket,
    message: ServerToAgentMessage | AgentHelloMessage | AgentPongMessage,
  ): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message));
  }

  private handleResult(message: AgentResultMessage): void {
    const job = this.pending.get(message.id);
    if (!job) return;
    clearTimeout(job.timer);
    this.pending.delete(message.id);
    if (message.result) {
      job.resolve(message.result);
    } else {
      job.reject(new Error(message.error ?? '本地 Agent 执行失败'));
    }
  }

  /** 选择项目下在线的 Agent：显式指定优先，否则取第一个在线的。 */
  pickOnline(projectId: string, agentId?: string): string {
    if (agentId) {
      const agent = this.store.get(projectId, agentId, this.isOnline);
      if (!agent) throw new Error('指定的本地 Agent 不存在');
      if (agent.status !== 'online') throw new Error(`本地 Agent「${agent.name}」未上线`);
      return agent.id;
    }
    const online = this.store.list(projectId, this.isOnline).find((agent) => agent.status === 'online');
    if (!online) throw new Error('本地 Agent 未上线：请在「MCP 与 Agent」页面创建 Agent 并在本机启动 protobench-agent');
    return online.id;
  }

  /** 在指定本地 Agent（或项目内第一个在线 Agent）上执行一次探测。 */
  runProbe(projectId: string, request: ClientProbeRequest, agentId?: string): Promise<ClientProbeResult> {
    const id = this.pickOnline(projectId, agentId);
    const socket = this.sockets.get(id);
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('本地 Agent 未上线'));
    }
    const jobId = randomBytes(8).toString('hex');
    const waitMs = Math.max(2000, 4000 + (request.timeoutMs ?? 2000));
    return new Promise<ClientProbeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(jobId);
        reject(new Error(`等待本地 Agent 返回超时（${waitMs} ms）`));
      }, waitMs);
      this.pending.set(jobId, { agentId: id, projectId, resolve, reject, timer });
      const job: AgentJobMessage = {
        t: 'job',
        id: jobId,
        kind: 'probe',
        request,
        timeoutMs: request.timeoutMs ?? 2000,
      };
      this.send(socket, job);
      const cancel: ServerToAgentMessage = { t: 'cancel', id: jobId };
      void cancel;
    });
  }

  probe(request: ClientProbeRequest, agentId?: string, projectId?: string): Promise<ClientProbeResult> {
    if (!projectId) return Promise.reject(new Error('缺少项目'));
    return this.runProbe(projectId, request, agentId);
  }

  disconnect(agentId: string): void {
    const socket = this.sockets.get(agentId);
    if (!socket) return;
    try {
      socket.close(4005, 'Agent 已删除');
    } catch {
      /* ignore */
    }
    this.sockets.delete(agentId);
  }

  closeAll(): void {
    for (const socket of this.sockets.values()) {
      try {
        socket.close(1001, 'server shutting down');
      } catch {
        /* ignore */
      }
    }
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      job.reject(new Error('服务正在关闭'));
    }
    this.pending.clear();
    this.sockets.clear();
  }
}
