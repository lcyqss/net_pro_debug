import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  decodeTextPayload,
  hexToBytes,
  textToBytes,
  isProtocol,
  PROTOCOLS,
  type ClientProbeRequest,
  type CompareRunInput,
  type DebugProjectDto,
  type Protocol,
  type RuleSet,
  type ScenarioStep,
  type S2CMessage,
  type WireEvent,
} from '@protobench/shared';
import {
  clientProbeBodySchema,
  compareRunBodySchema,
  scenarioRunBodySchema,
  targetSaveBodySchema,
} from '@protobench/shared/schema';
import { CH_EVENT, type EventEnvelope, type ScenarioRunner, type Workspace, type WorkspaceManager } from '@protobench/core';
import type { AgentHub } from './agents.js';
import { runClientProbe, type ClientTlsMaterial } from './clientProbe.js';
import { executeCompare } from './compare.js';
import type { ControlHub } from './control.js';
import type { HistoryStore } from './history.js';
import type {
  AgentStore,
  CompareRunStore,
  ProjectStore,
  ProjectTargetStore,
} from './projectStore.js';
import type { AuditLog, UserRecord } from './store.js';

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpDeps {
  projects: ProjectStore;
  targets: ProjectTargetStore;
  agentsStore: AgentStore;
  agentHub: AgentHub;
  compareRuns: CompareRunStore;
  manager: WorkspaceManager;
  scenarios: ScenarioRunner;
  historyStore: HistoryStore | null;
  audit: AuditLog | null;
  hub: ControlHub;
  clientTls?: ClientTlsMaterial;
  maxMessageBytes: number;
  publicHost: string;
  instanceId: string;
  resolveTokenUser: (request: FastifyRequest) => UserRecord | null;
  limitsFor: (workspace: Workspace) => { maxPorts: number; maxSockets: number };
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (user: UserRecord, args: Record<string, unknown>, request: FastifyRequest) => Promise<unknown>;
}

const p = (type: string, description?: string): Record<string, unknown> => ({
  type,
  ...(description ? { description } : {}),
});

const requestSchema = {
  type: 'object',
  properties: {
    protocol: { type: 'string', enum: [...PROTOCOLS] },
    host: p('string'),
    port: p('integer'),
    url: p('string'),
    path: p('string'),
    method: p('string'),
    headers: p('object'),
    tls: p('boolean'),
    insecure: p('boolean'),
    dataText: p('string'),
    dataHex: p('string'),
    dataB64: p('string'),
    timeoutMs: p('integer'),
    topic: p('string'),
    subscribeTopic: p('string'),
    username: p('string'),
    password: p('string'),
    qos: p('integer'),
    retain: p('boolean'),
    binary: p('boolean'),
  },
  required: ['protocol'],
};

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function matchEventQuery(event: WireEvent, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (!needle) return true;
  if (
    event.peer.toLowerCase().includes(needle) ||
    (event.note ?? '').toLowerCase().includes(needle) ||
    (event.topic ?? '').toLowerCase().includes(needle)
  ) {
    return true;
  }
  try {
    const bytes = base64ToBytes(event.dataB64);
    const text = decodeTextPayload(bytes).text.toLowerCase();
    if (text.includes(needle) || bytesToHex(bytes).toLowerCase().replace(/\s+/g, '').includes(needle.replace(/\s+/g, ''))) {
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

function formatEvent(event: WireEvent): Record<string, unknown> {
  let text = '';
  let hex = '';
  try {
    const bytes = base64ToBytes(event.dataB64);
    if (bytes.length > 0) {
      text = decodeTextPayload(bytes).text.slice(0, 16_384);
      hex = bytesToHex(bytes).slice(0, 16_384);
    }
  } catch {
    /* ignore */
  }
  return {
    seq: event.seq,
    ts: event.ts,
    protocol: event.protocol,
    dir: event.dir,
    peer: event.peer,
    ...(event.connId ? { connId: event.connId } : {}),
    ...(event.topic ? { topic: event.topic } : {}),
    ...(event.note ? { note: event.note } : {}),
    bytes: event.bytes,
    dataB64: event.dataB64,
    text,
    hex,
    ...(event.http ? { http: event.http } : {}),
  };
}

function resolvePayload(args: Record<string, unknown>): Uint8Array {
  const count = [args.dataB64, args.dataText, args.dataHex].filter(
    (value) => value !== undefined,
  ).length;
  if (count > 1) throw new Error('dataB64 / dataText / dataHex 只能指定一个');
  if (typeof args.dataB64 === 'string') return base64ToBytes(args.dataB64);
  if (typeof args.dataText === 'string') return textToBytes(args.dataText);
  if (typeof args.dataHex === 'string') return hexToBytes(args.dataHex);
  return new Uint8Array(0);
}

function formatProxyUrl(protocol: Protocol, host: string, port: number, config: { udpDtls?: boolean; tcpTls?: boolean; httpTls?: boolean; wsTls?: boolean; mqttTls?: boolean } | undefined): string {
  if (protocol === 'http') return `${config?.httpTls ? 'https' : 'http'}://${host}:${port}`;
  if (protocol === 'ws') return `${config?.wsTls ? 'wss' : 'ws'}://${host}:${port}`;
  if (protocol === 'mqtt') return `${config?.mqttTls ? 'mqtts' : 'mqtt'}://${host}:${port}`;
  if (protocol === 'tcp') return `${config?.tcpTls ? 'tls' : 'tcp'}://${host}:${port}`;
  return `${config?.udpDtls ? 'dtls' : 'udp'}://${host}:${port}`;
}

export function buildMcpTools(deps: McpDeps): ToolDefinition[] {
  const projectFor = (user: UserRecord, args: Record<string, unknown>): DebugProjectDto => {
    const projectId = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : null;
    if (projectId) {
      const project = deps.projects.get(user.id, projectId);
      if (!project) throw new Error(`项目不存在：${projectId}`);
      return project;
    }
    return deps.projects.ensureDefault(user.id, user.id);
  };
  const workspaceFor = (user: UserRecord, project: DebugProjectDto, request: FastifyRequest): Workspace =>
    deps.manager.ensureWorkspace(project.id, request.ip, user.id);
  const endpointList = (workspace: Workspace, project: DebugProjectDto) => {
    const endpoints = [];
    for (const protocol of PROTOCOLS) {
      const info = workspace.endpoints.get(protocol);
      if (!info) continue;
      const config = deps.manager.getConfig(workspace, protocol);
      endpoints.push({
        protocol,
        port: info.port,
        url: formatProxyUrl(protocol, deps.publicHost, info.port, config),
        ...(config ? { config } : {}),
        connections: deps.manager.conns(workspace, protocol).length,
      });
    }
    return {
      projectId: project.id,
      projectName: project.name,
      publicHost: deps.publicHost,
      pathToken: workspace.pathToken,
      endpoints,
    };
  };

  return [
    {
      name: 'protobench_health',
      description: '检查网调平台健康状态、协议端点统计与端口池水位。',
      inputSchema: { type: 'object', properties: {} },
      run: async () => ({
        ok: true,
        publicHost: deps.publicHost,
        instanceId: deps.instanceId,
        endpoints: deps.manager.stats().endpoints,
        connections: deps.manager.stats().connections,
        udpPoolAvailable: deps.manager.udpPool.available,
        tcpPoolAvailable: deps.manager.tcpPool.available,
      }),
    },
    {
      name: 'project_list',
      description: '列出当前用户的调试项目（含默认项目）。',
      inputSchema: { type: 'object', properties: {} },
      run: async (user) => {
        deps.projects.ensureDefault(user.id, user.id);
        return { projects: deps.projects.list(user.id) };
      },
    },
    {
      name: 'project_create',
      description: '创建一个新的调试项目，用于隔离一组协议端点、目标、Agent 与对比记录。',
      inputSchema: {
        type: 'object',
        properties: { name: p('string'), description: p('string') },
        required: ['name'],
      },
      run: async (user, args) => {
        const name = String(args.name ?? '').trim();
        if (!name) throw new Error('缺少项目名称');
        if (deps.projects.count(user.id) >= 20) throw new Error('最多创建 20 个调试项目');
        const project = deps.projects.create(user.id, {
          name,
          ...(typeof args.description === 'string' ? { description: args.description } : {}),
        });
        deps.audit?.record(user.id, 'project.create', { id: project.id, name, via: 'mcp' });
        return { project };
      },
    },
    {
      name: 'target_list',
      description: '列出调试项目中的本地/远端目标。',
      inputSchema: {
        type: 'object',
        properties: { projectId: p('string') },
      },
      run: async (user, args) => {
        const project = projectFor(user, args);
        return { projectId: project.id, targets: deps.targets.list(project.id) };
      },
    },
    {
      name: 'target_add',
      description:
        '向项目添加一个调试目标。side=local 表示由本地 Agent 执行，side=remote 表示由 VPS 执行；request 为客户端探测请求（HTTP 用 url）。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          name: p('string'),
          side: { type: 'string', enum: ['local', 'remote'] },
          agentId: p('string'),
          request: requestSchema,
        },
        required: ['name', 'side', 'request'],
      },
      run: async (user, args) => {
        const project = projectFor(user, args);
        const parsed = targetSaveBodySchema.safeParse({
          name: args.name,
          side: args.side,
          agentId: typeof args.agentId === 'string' ? args.agentId : null,
          request: args.request,
        });
        if (!parsed.success) {
          throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        }
        if (parsed.data.agentId && !deps.agentsStore.get(project.id, parsed.data.agentId, deps.agentHub.isOnline)) {
          throw new Error('指定的 Agent 不属于当前项目');
        }
        const target = deps.targets.create(project.id, {
          name: parsed.data.name,
          side: parsed.data.side,
          request: parsed.data.request as ClientProbeRequest,
          agentId: parsed.data.agentId ?? null,
        });
        return { target };
      },
    },
    {
      name: 'target_remove',
      description: '删除项目中的调试目标。',
      inputSchema: {
        type: 'object',
        properties: { projectId: p('string'), targetId: p('string') },
        required: ['targetId'],
      },
      run: async (user, args) => {
        const project = projectFor(user, args);
        const targetId = String(args.targetId ?? '');
        if (!deps.targets.delete(project.id, targetId)) throw new Error('目标不存在');
        return { removed: true, targetId };
      },
    },
    {
      name: 'agent_list',
      description: '列出项目下的本地 Agent 及其在线状态。',
      inputSchema: {
        type: 'object',
        properties: { projectId: p('string') },
      },
      run: async (user, args) => {
        const project = projectFor(user, args);
        return { projectId: project.id, agents: deps.agentsStore.list(project.id, deps.agentHub.isOnline) };
      },
    },
    {
      name: 'endpoint_list',
      description: '查看项目当前已分配的协议端点、连接数与 443 路径 Token。',
      inputSchema: {
        type: 'object',
        properties: { projectId: p('string') },
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        const workspace = workspaceFor(user, project, request);
        return endpointList(workspace, project);
      },
    },
    {
      name: 'endpoint_allocate',
      description: '为项目分配一个协议调试端点（UDP/TCP/HTTP/WS/MQTT），重复调用返回已有端点。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          protocol: { type: 'string', enum: [...PROTOCOLS] },
        },
        required: ['protocol'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        if (!isProtocol(args.protocol)) throw new Error('协议不合法');
        const workspace = workspaceFor(user, project, request);
        const limits = deps.limitsFor(workspace);
        const info = await deps.manager.alloc(workspace, args.protocol, { maxPorts: limits.maxPorts });
        const config = deps.manager.getConfig(workspace, args.protocol);
        deps.hub.notifyWorkspace(workspace.id, { t: 'endpoint', protocol: args.protocol, info });
        if (config) deps.hub.notifyWorkspace(workspace.id, { t: 'config', protocol: args.protocol, config });
        deps.audit?.record(user.id, 'alloc', { projectId: project.id, protocol: args.protocol, port: info.port, via: 'mcp' });
        const out = endpointList(workspace, project);
        return { ...out, allocated: out.endpoints.find((item) => item.protocol === args.protocol) ?? null };
      },
    },
    {
      name: 'endpoint_release',
      description: '释放项目的某个协议调试端点。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          protocol: { type: 'string', enum: [...PROTOCOLS] },
        },
        required: ['protocol'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        if (!isProtocol(args.protocol)) throw new Error('协议不合法');
        const workspace = workspaceFor(user, project, request);
        await deps.manager.release(workspace, args.protocol);
        deps.hub.notifyWorkspace(workspace.id, { t: 'endpoint', protocol: args.protocol, info: null });
        deps.audit?.record(user.id, 'release', { projectId: project.id, protocol: args.protocol, via: 'mcp' });
        return { released: true, protocol: args.protocol };
      },
    },
    {
      name: 'events_list',
      description: '读取项目中捕获的实时报文/系统事件，可按协议、方向、关键字、seq 过滤。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          protocol: { type: 'string', enum: [...PROTOCOLS] },
          dir: { type: 'string', enum: ['in', 'out', 'sys'] },
          q: p('string'),
          sinceSeq: p('integer'),
          limit: p('integer'),
        },
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        const workspace = workspaceFor(user, project, request);
        const protocols: Protocol[] = isProtocol(args.protocol) ? [args.protocol] : [...PROTOCOLS];
        const sinceSeq = typeof args.sinceSeq === 'number' ? args.sinceSeq : 0;
        const limit = Math.min(200, Math.max(1, typeof args.limit === 'number' ? Math.floor(args.limit) : 50));
        const collected: WireEvent[] = [];
        const lastSeqByProtocol: Record<string, number> = {};
        for (const protocol of protocols) {
          const log = workspace.log(protocol);
          lastSeqByProtocol[protocol] = log.lastSeq;
          for (const event of log.since(sinceSeq, 2000)) collected.push(event);
        }
        collected.sort((a, b) => a.ts - b.ts || a.seq - b.seq);
        const filtered = collected.filter((event) => {
          if (args.dir && event.dir !== args.dir) return false;
          if (typeof args.q === 'string' && !matchEventQuery(event, args.q)) return false;
          return true;
        });
        const picked = filtered.slice(-limit);
        return {
          projectId: project.id,
          total: filtered.length,
          lastSeqByProtocol,
          events: picked.map(formatEvent),
        };
      },
    },
    {
      name: 'events_tail',
      description: '等待并收集项目接下来产生的新报文（超时或达到条数后返回），用于实时观察设备/服务行为。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          protocol: { type: 'string', enum: [...PROTOCOLS] },
          dir: { type: 'string', enum: ['in', 'out', 'sys'] },
          q: p('string'),
          timeoutMs: { type: 'integer', description: '等待时长，100-30000，默认 3000' },
          limit: p('integer'),
        },
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        const workspace = workspaceFor(user, project, request);
        const timeoutMs = Math.min(30_000, Math.max(100, typeof args.timeoutMs === 'number' ? args.timeoutMs : 3000));
        const limit = Math.min(200, Math.max(1, typeof args.limit === 'number' ? args.limit : 50));
        const events: WireEvent[] = [];
        return new Promise((resolve) => {
          let finished = false;
          const finish = (): void => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            off();
            resolve({ projectId: project.id, timedOut: events.length === 0, events: events.map(formatEvent) });
          };
          const off = deps.manager.bus.on<EventEnvelope>(CH_EVENT, ({ sessionId, event }) => {
            if (sessionId !== workspace.id) return;
            if (isProtocol(args.protocol) && event.protocol !== args.protocol) return;
            if (args.dir && event.dir !== args.dir) return;
            if (typeof args.q === 'string' && !matchEventQuery(event, args.q)) return;
            events.push(event);
            if (events.length >= limit) finish();
          });
          const timer = setTimeout(finish, timeoutMs);
        });
      },
    },
    {
      name: 'message_send',
      description: '通过项目已分配的协议端点向在线设备/客户端发送报文。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          protocol: { type: 'string', enum: [...PROTOCOLS] },
          dataText: p('string'),
          dataHex: p('string'),
          dataB64: p('string'),
          connId: p('string'),
          broadcast: p('boolean'),
          binary: p('boolean'),
          topic: p('string'),
          qos: p('integer'),
          retain: p('boolean'),
        },
        required: ['protocol'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        if (!isProtocol(args.protocol)) throw new Error('协议不合法');
        const workspace = workspaceFor(user, project, request);
        if (!workspace.endpoints.has(args.protocol)) {
          throw new Error(`${args.protocol} 端点尚未分配，请先调用 endpoint_allocate`);
        }
        const payload = resolvePayload(args);
        if (payload.length > deps.maxMessageBytes) throw new Error('报文超过大小上限');
        deps.manager.send(workspace, args.protocol, payload, {
          ...(typeof args.connId === 'string' ? { connId: args.connId } : {}),
          ...(typeof args.broadcast === 'boolean' ? { broadcast: args.broadcast } : {}),
          ...(typeof args.binary === 'boolean' ? { binary: args.binary } : {}),
          ...(typeof args.topic === 'string' ? { topic: args.topic } : {}),
          ...(typeof args.qos === 'number' ? { qos: args.qos } : {}),
          ...(typeof args.retain === 'boolean' ? { retain: args.retain } : {}),
        });
        return { sent: true, bytes: payload.length, protocol: args.protocol };
      },
    },
    {
      name: 'http_respond',
      description: '响应项目 HTTP 端点中挂起的请求。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          reqId: p('string'),
          status: p('integer'),
          headers: p('object'),
          dataText: p('string'),
          dataHex: p('string'),
          dataB64: p('string'),
        },
        required: ['reqId', 'status'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        const workspace = workspaceFor(user, project, request);
        const reqId = String(args.reqId ?? '');
        const status = Number(args.status ?? 200);
        const body = resolvePayload(args);
        const headers =
          args.headers && typeof args.headers === 'object'
            ? Object.fromEntries(
                Object.entries(args.headers as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
              )
            : undefined;
        const hit = deps.manager.respondHttp(workspace, reqId, {
          status,
          ...(headers ? { headers } : {}),
          body,
        });
        return { hit, reqId, status };
      },
    },
    {
      name: 'rules_get',
      description: '读取项目某协议的自动响应规则。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          protocol: { type: 'string', enum: [...PROTOCOLS] },
        },
        required: ['protocol'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        if (!isProtocol(args.protocol)) throw new Error('协议不合法');
        const workspace = workspaceFor(user, project, request);
        return { rules: deps.manager.rules(workspace, args.protocol) };
      },
    },
    {
      name: 'rules_set',
      description: '设置项目某协议的自动响应规则（off / auto / cycle / echo），立即生效并持久化。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          protocol: { type: 'string', enum: [...PROTOCOLS] },
          rules: p('object'),
        },
        required: ['protocol', 'rules'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        if (!isProtocol(args.protocol)) throw new Error('协议不合法');
        const workspace = workspaceFor(user, project, request);
        const rules = args.rules as RuleSet | undefined;
        if (!rules || typeof rules !== 'object' || !['off', 'auto', 'cycle', 'echo'].includes(String(rules.mode))) {
          throw new Error('rules.mode 必须是 off / auto / cycle / echo');
        }
        deps.manager.setRules(workspace, args.protocol, rules);
        deps.hub.notifyWorkspace(workspace.id, { t: 'rules', protocol: args.protocol, rules } as S2CMessage);
        return { rules };
      },
    },
    {
      name: 'client_probe',
      description: '让 VPS 作为客户端主动探测目标（HTTP/TCP/UDP/WS/MQTT），结果写入项目事件流。',
      inputSchema: {
        type: 'object',
        properties: { projectId: p('string'), request: requestSchema },
        required: ['request'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        const parsed = clientProbeBodySchema.safeParse(args.request);
        if (!parsed.success) {
          throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        }
        const workspace = workspaceFor(user, project, request);
        const result = await runClientProbe(deps.manager, workspace, parsed.data as ClientProbeRequest, {
          maxMessageBytes: deps.maxMessageBytes,
          ...(deps.clientTls ? { clientTls: deps.clientTls } : {}),
        });
        return result;
      },
    },
    {
      name: 'agent_probe',
      description: '让项目的本地 Agent 在用户本机执行一次客户端探测，用于验证本地服务。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          agentId: p('string'),
          request: requestSchema,
        },
        required: ['request'],
      },
      run: async (user, args) => {
        const project = projectFor(user, args);
        const parsed = clientProbeBodySchema.safeParse(args.request);
        if (!parsed.success) {
          throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        }
        const result = await deps.agentHub.runProbe(
          project.id,
          parsed.data as ClientProbeRequest,
          typeof args.agentId === 'string' ? args.agentId : undefined,
        );
        return result;
      },
    },
    {
      name: 'compare_run',
      description:
        '核心工具：对本地（经 Agent）与远端（经 VPS）目标执行同一协议请求并返回结构化差异。local/remote 可给 targetId 或 request。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          name: p('string'),
          local: {
            type: 'object',
            properties: { targetId: p('string'), agentId: p('string'), request: requestSchema },
          },
          remote: {
            type: 'object',
            properties: { targetId: p('string'), request: requestSchema },
          },
        },
        required: ['local', 'remote'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        const parsed = compareRunBodySchema.safeParse({
          ...(typeof args.name === 'string' ? { name: args.name } : {}),
          local: args.local,
          remote: args.remote,
        });
        if (!parsed.success) {
          throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        }
        const workspace = workspaceFor(user, project, request);
        const run = await executeCompare(parsed.data as CompareRunInput, {
          projectId: project.id,
          workspace,
          manager: deps.manager,
          agents: deps.agentHub,
          targets: deps.targets,
          runs: deps.compareRuns,
          maxMessageBytes: deps.maxMessageBytes,
          ...(deps.clientTls ? { clientTls: deps.clientTls } : {}),
          createdBy: user.id,
        });
        deps.audit?.record(user.id, 'compare.run', {
          projectId: project.id,
          runId: run.id,
          equal: run.diff.equal,
          via: 'mcp',
        });
        return run;
      },
    },
    {
      name: 'compare_list',
      description: '列出项目最近的本地 ↔ 远端对照记录。',
      inputSchema: {
        type: 'object',
        properties: { projectId: p('string'), limit: p('integer') },
      },
      run: async (user, args) => {
        const project = projectFor(user, args);
        const limit = typeof args.limit === 'number' ? Math.min(100, Math.max(1, args.limit)) : 20;
        return { runs: deps.compareRuns.list(project.id, limit) };
      },
    },
    {
      name: 'compare_get',
      description: '获取指定对照记录详情。',
      inputSchema: {
        type: 'object',
        properties: { projectId: p('string'), runId: p('string') },
        required: ['runId'],
      },
      run: async (user, args) => {
        const project = projectFor(user, args);
        const run = deps.compareRuns.get(project.id, String(args.runId ?? ''));
        if (!run) throw new Error('对照记录不存在');
        return run;
      },
    },
    {
      name: 'scenario_run',
      description: '在项目工作区运行自动化场景步骤（send / wait / expect / respond）。',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: p('string'),
          steps: { type: 'array', items: { type: 'object' } },
        },
        required: ['steps'],
      },
      run: async (user, args, request) => {
        const project = projectFor(user, args);
        const parsed = scenarioRunBodySchema.safeParse({ steps: args.steps });
        if (!parsed.success) {
          throw new Error(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '));
        }
        const workspace = workspaceFor(user, project, request);
        const result = await deps.scenarios.run(workspace, parsed.data.steps as ScenarioStep[]);
        deps.audit?.record(user.id, 'scenario.run', {
          projectId: project.id,
          steps: parsed.data.steps.length,
          ok: result.ok,
          via: 'mcp',
        });
        return result;
      },
    },
    {
      name: 'history_search',
      description: '检索项目持久化的历史报文记录。',
      inputSchema: {
        type: 'object',
        properties: {
          q: p('string'),
          protocol: { type: 'string', enum: [...PROTOCOLS] },
          dir: { type: 'string', enum: ['in', 'out', 'sys'] },
          from: p('integer'),
          to: p('integer'),
          limit: p('integer'),
          offset: p('integer'),
        },
      },
      run: async (user, args) => {
        if (!deps.historyStore) throw new Error('当前认证模式不支持历史报文');
        if (args.protocol !== undefined && !isProtocol(args.protocol)) throw new Error('协议不合法');
        const dir = args.dir === 'in' || args.dir === 'out' || args.dir === 'sys' ? args.dir : undefined;
        return deps.historyStore.search(user.id, {
          ...(typeof args.q === 'string' ? { q: args.q } : {}),
          ...(isProtocol(args.protocol) ? { protocol: args.protocol } : {}),
          ...(dir ? { dir } : {}),
          ...(typeof args.from === 'number' ? { from: args.from } : {}),
          ...(typeof args.to === 'number' ? { to: args.to } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
          ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
        });
      },
    },
  ];
}

function jsonRpcError(reply: FastifyReply, status: number, id: string | number | null, code: number, message: string) {
  return reply.code(status).send({ jsonrpc: '2.0', id, error: { code, message } });
}

export function registerMcpRoutes(app: FastifyInstance, deps: McpDeps): void {
  const tools = buildMcpTools(deps);
  const toolMap = new Map(tools.map((tool) => [tool.name, tool]));

  app.get('/mcp', async (_request, reply) => {
    reply.header('Allow', 'POST');
    return reply.code(405).send({ ok: false, error: '请使用 POST /mcp 发送 MCP JSON-RPC 请求' });
  });

  app.post('/mcp', async (request, reply) => {
    const user = deps.resolveTokenUser(request);
    if (!user) {
      return jsonRpcError(reply, 401, null, -32001, '需要账号模式 API 令牌：Authorization: Bearer ndp_...');
    }
    const body = request.body as JsonRpcRequest | JsonRpcRequest[] | undefined;
    if (!body || typeof body !== 'object') {
      return jsonRpcError(reply, 400, null, -32700, 'JSON-RPC body 无效');
    }
    if (Array.isArray(body)) {
      return jsonRpcError(reply, 400, null, -32600, '暂不支持批量 JSON-RPC 请求');
    }
    const id = body.id ?? null;
    const method = typeof body.method === 'string' ? body.method : '';
    const params = body.params && typeof body.params === 'object' ? body.params : {};
    const isNotification = body.id === undefined || body.id === null;

    if (isNotification) {
      // notifications/initialized / notifications/cancelled 等无需响应
      return reply.code(202).send();
    }
    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
      const supported = ['2024-11-05', '2025-03-26', '2025-06-18'];
      return reply.send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: supported.includes(requested) ? requested : '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'protobench', version: '0.2.0' },
          instructions:
            '协议调试工作台 MCP：可创建项目和目标、分配协议端点、读取/发送报文、设置规则、运行场景、执行 VPS 客户端探测、通过本地 Agent 对照调试本地与远端协议。',
        },
      });
    }
    if (method === 'ping') {
      return reply.send({ jsonrpc: '2.0', id, result: {} });
    }
    if (method === 'tools/list') {
      return reply.send({
        jsonrpc: '2.0',
        id,
        result: {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        },
      });
    }
    if (method === 'tools/call') {
      const name = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};
      const tool = toolMap.get(name);
      if (!tool) {
        return reply.send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `未知工具：${name}` }],
            isError: true,
          },
        });
      }
      try {
        const result = await tool.run(user, args, request);
        const safeResult =
          result !== null && typeof result === 'object' && !Array.isArray(result)
            ? (result as Record<string, unknown>)
            : { value: result };
        deps.audit?.record(user.id, 'mcp.call', { tool: name, ok: true });
        return reply.send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: safeResult,
            isError: false,
          },
        });
      } catch (err) {
        deps.audit?.record(user.id, 'mcp.call', { tool: name, ok: false, error: errText(err).slice(0, 300) });
        return reply.send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `工具执行失败：${errText(err)}` }],
            isError: true,
          },
        });
      }
    }
    return jsonRpcError(reply, 200, id, -32601, `未知方法：${method}`);
  });
}
