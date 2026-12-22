import type { ClientProbeRequest, ClientProbeResult } from './client.js';
import type { Protocol } from './protocols.js';

/** 调试项目：一次持续排障任务的容器（个人/小团队场景）。 */
export interface DebugProjectDto {
  id: string;
  name: string;
  description: string;
  isDefault: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface DebugProjectListResponse {
  ok: true;
  projects: DebugProjectDto[];
}

export interface DebugProjectResponse {
  ok: true;
  project: DebugProjectDto;
}

export type ProjectSide = 'local' | 'remote';

/** 项目中的一个调试目标：本地（由 Agent 执行）或远端（由 VPS 执行）。 */
export interface ProjectTargetDto {
  id: string;
  projectId: string;
  name: string;
  side: ProjectSide;
  protocol: Protocol;
  request: ClientProbeRequest;
  agentId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectTargetListResponse {
  ok: true;
  targets: ProjectTargetDto[];
}

export interface ProjectTargetResponse {
  ok: true;
  target: ProjectTargetDto;
}

/** 本地 Agent：运行在用户机器上，通过出站 WSS 连接平台执行本地探测。 */
export interface AgentDto {
  id: string;
  projectId: string;
  name: string;
  status: 'online' | 'offline';
  hostname: string | null;
  version: string | null;
  capabilities: string[];
  lastSeenAt: number | null;
  createdAt: number;
}

export interface AgentListResponse {
  ok: true;
  agents: AgentDto[];
}

export interface AgentCreateResponse {
  ok: true;
  agent: AgentDto;
  token: string;
}

export interface CompareSideInput {
  targetId?: string;
  agentId?: string;
  request?: ClientProbeRequest;
}

export interface CompareRunInput {
  name?: string;
  local: CompareSideInput;
  remote: CompareSideInput;
}

export interface CompareDiffItem {
  field: string;
  local: string;
  remote: string;
}

export interface CompareDiffResult {
  equal: boolean;
  differences: CompareDiffItem[];
  checked: string[];
  summary: string;
}

export interface CompareRunDto {
  id: string;
  projectId: string;
  name: string;
  localRequest: ClientProbeRequest;
  remoteRequest: ClientProbeRequest;
  local: ClientProbeResult;
  remote: ClientProbeResult;
  diff: CompareDiffResult;
  createdAt: number;
  createdBy: string | null;
}

export interface CompareRunResponse {
  ok: true;
  run: CompareRunDto;
}

export interface CompareRunListResponse {
  ok: true;
  runs: CompareRunDto[];
}
