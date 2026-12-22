import {
  base64ToBytes,
  bytesToHex,
  decodeTextPayload,
  type ClientProbeReply,
  type ClientProbeRequest,
  type ClientProbeResult,
  type CompareDiffItem,
  type CompareDiffResult,
  type CompareRunDto,
  type CompareRunInput,
  type ProjectTargetDto,
} from '@protobench/shared';
import type { Workspace, WorkspaceManager } from '@protobench/core';
import type { AgentHub } from './agents.js';
import { runClientProbe, type ClientTlsMaterial } from './clientProbe.js';
import type { CompareRunStore, ProjectTargetStore } from './projectStore.js';

const MAX_DIFF_VALUE = 400;

function truncateValue(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const rendered = text === undefined ? 'undefined' : text;
  return rendered.length > MAX_DIFF_VALUE ? `${rendered.slice(0, MAX_DIFF_VALUE)}…` : rendered;
}

function normalizeHeaderValue(value: string | string[] | undefined): string {
  if (value === undefined) return '';
  return Array.isArray(value) ? value.join(', ') : value;
}

function replyBytes(reply: ClientProbeReply): Uint8Array {
  try {
    return base64ToBytes(reply.dataB64);
  } catch {
    return new Uint8Array(0);
  }
}

function decodeReply(reply: ClientProbeReply): { text: string; hex: string } {
  const bytes = replyBytes(reply);
  const decoded = bytes.length > 0 ? decodeTextPayload(bytes).text : '';
  return {
    text: decoded.length > 0 && decoded.replace(/\uFFFD/g, '').length > 0 ? decoded : '',
    hex: bytes.length > 0 ? bytesToHex(bytes) : '',
  };
}

function tryParseJson(text: string): { value: unknown } | null {
  const trimmed = text.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null;
  try {
    return { value: JSON.parse(trimmed) };
  } catch {
    return null;
  }
}

function deepJsonDiff(
  local: unknown,
  remote: unknown,
  path: string,
  out: CompareDiffItem[],
  depth = 0,
): void {
  if (out.length >= 60 || depth > 12) return;
  if (local === remote) return;
  const like = (value: unknown, kind: 'array' | 'object') =>
    kind === 'array' ? Array.isArray(value) : value !== null && typeof value === 'object' && !Array.isArray(value);
  if (like(local, 'array') && like(remote, 'array')) {
    const a = local as unknown[];
    const b = remote as unknown[];
    if (a.length !== b.length) {
      out.push({ field: `${path}.length`, local: String(a.length), remote: String(b.length) });
    }
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max && out.length < 60; i++) {
      if (i >= a.length) {
        out.push({ field: `${path}[${i}]`, local: '(缺失)', remote: truncateValue(b[i]) });
      } else if (i >= b.length) {
        out.push({ field: `${path}[${i}]`, local: truncateValue(a[i]), remote: '(缺失)' });
      } else {
        deepJsonDiff(a[i], b[i], `${path}[${i}]`, out, depth + 1);
      }
    }
    return;
  }
  if (like(local, 'object') && like(remote, 'object')) {
    const a = local as Record<string, unknown>;
    const b = remote as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      if (out.length >= 60) break;
      const inA = Object.prototype.hasOwnProperty.call(a, key);
      const inB = Object.prototype.hasOwnProperty.call(b, key);
      const child = `${path}.${key}`;
      if (!inA) out.push({ field: child, local: '(缺失)', remote: truncateValue(b[key]) });
      else if (!inB) out.push({ field: child, local: truncateValue(a[key]), remote: '(缺失)' });
      else deepJsonDiff(a[key], b[key], child, out, depth + 1);
    }
    return;
  }
  out.push({ field: path, local: truncateValue(local), remote: truncateValue(remote) });
}

/** 对本地与远端探测结果做结构化差异比较。 */
export function diffProbeResults(local: ClientProbeResult, remote: ClientProbeResult): CompareDiffResult {
  const differences: CompareDiffItem[] = [];
  const checked: string[] = [];
  const add = (field: string, left: unknown, right: unknown): void => {
    if (differences.length >= 80) return;
    differences.push({ field, local: String(left), remote: String(right) });
  };

  checked.push('ok');
  if (local.ok !== remote.ok) add('ok', local.ok, remote.ok);
  checked.push('protocol');
  if (local.protocol !== remote.protocol) add('protocol', local.protocol, remote.protocol);
  if (!local.ok || !remote.ok) {
    checked.push('error');
    if (local.error || remote.error) add('error', local.error ?? '(无)', remote.error ?? '(无)');
    return {
      equal: differences.length === 0,
      differences,
      checked,
      summary: differences.length === 0 ? '双方都失败且错误一致' : `存在 ${differences.length} 处差异`,
    };
  }

  if (local.protocol === 'http' && remote.protocol === 'http') {
    checked.push('http.status');
    const ls = local.http?.status ?? 0;
    const rs = remote.http?.status ?? 0;
    if (ls !== rs) add('http.status', ls, rs);
    checked.push('http.headers');
    const lh = local.http?.headers ?? {};
    const rh = remote.http?.headers ?? {};
    const names = new Set<string>([...Object.keys(lh), ...Object.keys(rh)].map((name) => name.toLowerCase()));
    for (const name of [...names].sort()) {
      const find = (headers: Record<string, string | string[] | undefined>) => {
        const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
        return key ? normalizeHeaderValue(headers[key]) : '(缺失)';
      };
      const left = find(lh);
      const right = find(rh);
      if (left !== right) add(`http.header.${name}`, truncateValue(left), truncateValue(right));
    }
    checked.push('body');
    const localReply = local.replies[0];
    const remoteReply = remote.replies[0];
    const left = localReply ? decodeReply(localReply) : { text: '', hex: '' };
    const right = remoteReply ? decodeReply(remoteReply) : { text: '', hex: '' };
    const sameBytes =
      Boolean(localReply && remoteReply) && localReply!.dataB64 === remoteReply!.dataB64;
    if (!sameBytes) {
      const lj = left.text ? tryParseJson(left.text) : null;
      const rj = right.text ? tryParseJson(right.text) : null;
      if (lj && rj) {
        deepJsonDiff(lj.value, rj.value, '$', differences);
      } else if (left.text || right.text) {
        add('body', left.text ? truncateValue(left.text) : '(空/二进制)', right.text ? truncateValue(right.text) : '(空/二进制)');
      } else {
        add('body.hex', truncateValue(left.hex || '(空)'), truncateValue(right.hex || '(空)'));
      }
    }
  } else {
    checked.push('replies');
    if (local.replies.length !== remote.replies.length) {
      add('replies.count', local.replies.length, remote.replies.length);
    }
    const count = Math.max(local.replies.length, remote.replies.length);
    for (let i = 0; i < count; i++) {
      const lr = local.replies[i];
      const rr = remote.replies[i];
      if (!lr || !rr) {
        const left = lr ? decodeReply(lr).text || lr.dataB64 : '(无)';
        const right = rr ? decodeReply(rr).text || rr.dataB64 : '(无)';
        add(`replies[${i}].data`, truncateValue(left), truncateValue(right));
        continue;
      }
      if ((lr.topic ?? '') !== (rr.topic ?? '')) add(`replies[${i}].topic`, lr.topic ?? '', rr.topic ?? '');
      if (lr.dataB64 !== rr.dataB64) {
        const ld = decodeReply(lr);
        const rd = decodeReply(rr);
        add(
          `replies[${i}].data`,
          truncateValue(ld.text || ld.hex || '(空)'),
          truncateValue(rd.text || rd.hex || '(空)'),
        );
      }
    }
  }
  checked.push('elapsedMs');
  return {
    equal: differences.length === 0,
    differences,
    checked,
    summary:
      differences.length === 0
        ? '本地与远端结果一致'
        : `本地与远端存在 ${differences.length} 处差异`,
  };
}

export interface ExecuteCompareDeps {
  projectId: string;
  workspace: Workspace;
  manager: WorkspaceManager;
  agents: AgentHub;
  targets: ProjectTargetStore;
  runs: CompareRunStore;
  maxMessageBytes: number;
  clientTls?: ClientTlsMaterial;
  createdBy: string | null;
}

function resolveSide(
  projectId: string,
  side: 'local' | 'remote',
  input: CompareRunInput['local'],
  targets: ProjectTargetStore,
): { request: ClientProbeRequest; agentId?: string } {
  let target: ProjectTargetDto | null = null;
  if (input.targetId) {
    target = targets.get(projectId, input.targetId);
    if (!target) throw new Error(`${side === 'local' ? '本地' : '远端'}目标不存在`);
  }
  if (!target && !input.request) {
    throw new Error(`${side === 'local' ? '本地' : '远端'}缺少目标或请求定义`);
  }
  const request = (input.request
    ? target
      ? { ...target.request, ...input.request }
      : input.request
    : target!.request) as ClientProbeRequest;
  const agentId = (side === 'local' ? input.agentId ?? target?.agentId ?? undefined : undefined) as
    | string
    | undefined;
  return { request, ...(agentId ? { agentId } : {}) };
}

/** 执行一次本地 ↔ 远端对照调试并持久化结果。 */
export async function executeCompare(
  input: CompareRunInput,
  deps: ExecuteCompareDeps,
): Promise<CompareRunDto> {
  const localSide = resolveSide(deps.projectId, 'local', input.local, deps.targets);
  const remoteSide = resolveSide(deps.projectId, 'remote', input.remote, deps.targets);
  if (localSide.request.protocol !== remoteSide.request.protocol) {
    throw new Error('对照调试要求本地与远端目标使用同一协议');
  }
  if (!deps.agents.isOnline(deps.agents.pickOnline(deps.projectId, localSide.agentId))) {
    throw new Error('本地 Agent 未上线');
  }
  const local = await deps.agents.runProbe(deps.projectId, localSide.request, localSide.agentId);
  const remote = await runClientProbe(deps.manager, deps.workspace, remoteSide.request, {
    maxMessageBytes: deps.maxMessageBytes,
    ...(deps.clientTls ? { clientTls: deps.clientTls } : {}),
  });
  const diff = diffProbeResults(local, remote);
  const fallbackName =
    localSide.request.protocol === 'http'
      ? `${localSide.request.method ?? 'GET'} ${localSide.request.url ?? ''}`.trim()
      : `${localSide.request.protocol.toUpperCase()} ${localSide.request.host ?? ''}:${localSide.request.port ?? ''}`;
  return deps.runs.create({
    projectId: deps.projectId,
    name: input.name?.trim() || fallbackName || '对照调试',
    localRequest: localSide.request,
    remoteRequest: remoteSide.request,
    local,
    remote,
    diff,
    createdBy: deps.createdBy,
  });
}
