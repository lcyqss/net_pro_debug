import type { ClientProbeRequest, ClientProbeResult } from './client.js';

/** VPS 平台 → 本地 Agent 的任务消息。 */
export interface AgentJobMessage {
  t: 'job';
  id: string;
  kind: 'probe';
  request: ClientProbeRequest;
  /** 任务总超时（毫秒），Agent 侧用于兜底。 */
  timeoutMs?: number;
}

export interface AgentCancelMessage {
  t: 'cancel';
  id: string;
}

export type ServerToAgentMessage = AgentJobMessage | AgentCancelMessage;

/** 本地 Agent → VPS 平台的握手 / 心跳 / 结果消息。 */
export interface AgentReadyMessage {
  t: 'ready';
  name?: string;
  hostname?: string;
  version?: string;
  capabilities: string[];
}

export interface AgentResultMessage {
  t: 'result';
  id: string;
  ok: boolean;
  result?: ClientProbeResult;
  error?: string;
}

export interface AgentPingMessage {
  t: 'ping';
  ts?: number;
}

export interface AgentPongMessage {
  t: 'pong';
  ts: number;
}

export type AgentToServerMessage =
  | AgentReadyMessage
  | AgentResultMessage
  | AgentPingMessage;

export interface AgentHelloMessage {
  t: 'hello';
  agentId: string;
  projectId: string;
  name: string;
  serverTime: number;
}
