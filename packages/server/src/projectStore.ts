import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  type AgentDto,
  type CompareDiffResult,
  type CompareRunDto,
  type ClientProbeRequest,
  type ClientProbeResult,
  type DebugProjectDto,
  type ProjectSide,
  type ProjectTargetDto,
  type Protocol,
} from '@protobench/shared';
import { clientProbeBodySchema } from '@protobench/shared/schema';

interface ProjectRow {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  is_default: number;
  created_at: number;
  updated_at: number;
}

function toProject(row: ProjectRow): DebugProjectDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    isDefault: row.is_default === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 账号密码模式下 owner_id 带前缀，避免与真实 user id 冲突。 */
export function ownerKeyFor(passwordMode: boolean, workspaceId: string, userId?: string | null): string {
  if (passwordMode || !userId) return `pw:${workspaceId}`;
  return userId;
}

export function workspaceIdForOwner(ownerId: string, accountDefaultId: string): string {
  return ownerId === accountDefaultId ? accountDefaultId : ownerId.startsWith('pw:') ? ownerId.slice(3) : accountDefaultId;
}

/** 调试项目存储：账号/工作区级隔离；默认项目 id 与旧工作区 id 保持一致，平滑迁移。 */
export class ProjectStore {
  constructor(private readonly db: DatabaseSync) {}

  private getDefaultRow(ownerId: string): ProjectRow | undefined {
    return this.db
      .prepare('SELECT * FROM projects WHERE owner_id = ? AND is_default = 1 LIMIT 1')
      .get(ownerId) as unknown as ProjectRow | undefined;
  }

  ensureDefault(ownerId: string, defaultId: string): DebugProjectDto {
    const existing = this.getDefaultRow(ownerId);
    if (existing) return toProject(existing);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO projects (id, owner_id, name, description, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(defaultId, ownerId, '默认调试项目', '', now, now);
    return toProject(this.db.prepare('SELECT * FROM projects WHERE id = ?').get(defaultId) as unknown as ProjectRow);
  }

  list(ownerId: string): DebugProjectDto[] {
    const rows = this.db
      .prepare('SELECT * FROM projects WHERE owner_id = ? ORDER BY is_default DESC, updated_at DESC, created_at DESC')
      .all(ownerId) as unknown as ProjectRow[];
    return rows.map(toProject);
  }

  get(ownerId: string, id: string): DebugProjectDto | null {
    const row = this.db
      .prepare('SELECT * FROM projects WHERE id = ? AND owner_id = ?')
      .get(id, ownerId) as unknown as ProjectRow | undefined;
    return row ? toProject(row) : null;
  }

  create(ownerId: string, input: { name: string; description?: string }): DebugProjectDto {
    const id = randomBytes(8).toString('hex');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO projects (id, owner_id, name, description, is_default, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, ownerId, input.name, input.description ?? '', now, now);
    return this.get(ownerId, id)!;
  }

  update(ownerId: string, id: string, input: { name?: string; description?: string }): DebugProjectDto | null {
    const current = this.get(ownerId, id);
    if (!current) return null;
    this.db
      .prepare('UPDATE projects SET name = ?, description = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
      .run(
        input.name ?? current.name,
        input.description ?? current.description,
        Date.now(),
        id,
        ownerId,
      );
    return this.get(ownerId, id);
  }

  delete(ownerId: string, id: string): boolean {
    const current = this.get(ownerId, id);
    if (!current || current.isDefault) return false;
    const result = this.db
      .prepare('DELETE FROM projects WHERE id = ? AND owner_id = ?')
      .run(id, ownerId) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }

  count(ownerId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM projects WHERE owner_id = ?')
      .get(ownerId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }
}

interface TargetRow {
  id: string;
  project_id: string;
  name: string;
  side: string;
  protocol: string;
  request_json: string;
  agent_id: string | null;
  created_at: number;
  updated_at: number;
}

function toTarget(row: TargetRow): ProjectTargetDto | null {
  try {
    const parsed = clientProbeBodySchema.safeParse(JSON.parse(row.request_json));
    if (!parsed.success) return null;
    const side: ProjectSide = row.side === 'local' ? 'local' : 'remote';
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      side,
      protocol: row.protocol as Protocol,
      request: parsed.data as ClientProbeRequest,
      agentId: row.agent_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

export class ProjectTargetStore {
  constructor(private readonly db: DatabaseSync) {}

  list(projectId: string): ProjectTargetDto[] {
    const rows = this.db
      .prepare('SELECT * FROM project_targets WHERE project_id = ? ORDER BY created_at ASC')
      .all(projectId) as unknown as TargetRow[];
    return rows.map(toTarget).filter((row): row is ProjectTargetDto => row !== null);
  }

  get(projectId: string, id: string): ProjectTargetDto | null {
    const row = this.db
      .prepare('SELECT * FROM project_targets WHERE id = ? AND project_id = ?')
      .get(id, projectId) as unknown as TargetRow | undefined;
    return row ? toTarget(row) : null;
  }

  create(
    projectId: string,
    input: { name: string; side: ProjectSide; request: ClientProbeRequest; agentId?: string | null },
  ): ProjectTargetDto {
    const id = randomBytes(8).toString('hex');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO project_targets (id, project_id, name, side, protocol, request_json, agent_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        projectId,
        input.name,
        input.side,
        input.request.protocol,
        JSON.stringify(input.request),
        input.agentId ?? null,
        now,
        now,
      );
    return this.get(projectId, id)!;
  }

  update(
    projectId: string,
    id: string,
    input: { name: string; side: ProjectSide; request: ClientProbeRequest; agentId?: string | null },
  ): ProjectTargetDto | null {
    if (!this.get(projectId, id)) return null;
    this.db
      .prepare(
        `UPDATE project_targets
         SET name = ?, side = ?, protocol = ?, request_json = ?, agent_id = ?, updated_at = ?
         WHERE id = ? AND project_id = ?`,
      )
      .run(
        input.name,
        input.side,
        input.request.protocol,
        JSON.stringify(input.request),
        input.agentId ?? null,
        Date.now(),
        id,
        projectId,
      );
    return this.get(projectId, id);
  }

  delete(projectId: string, id: string): boolean {
    const result = this.db
      .prepare('DELETE FROM project_targets WHERE id = ? AND project_id = ?')
      .run(id, projectId) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }
}

interface AgentRow {
  id: string;
  project_id: string;
  name: string;
  token_hash: string;
  prefix: string;
  created_at: number;
  last_seen_at: number | null;
  hostname: string | null;
  version: string | null;
  capabilities_json: string;
}

export interface AgentRecord extends AgentDto {
  tokenHash: string;
}

function parseCapabilities(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    /* ignore */
  }
  return [];
}

function toAgent(row: AgentRow, online: (id: string) => boolean): AgentDto {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    status: online(row.id) ? 'online' : 'offline',
    hostname: row.hostname,
    version: row.version,
    capabilities: parseCapabilities(row.capabilities_json),
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
  };
}

export class AgentStore {
  constructor(private readonly db: DatabaseSync) {}

  list(projectId: string, isOnline: (id: string) => boolean): AgentDto[] {
    const rows = this.db
      .prepare('SELECT * FROM agents WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as unknown as AgentRow[];
    return rows.map((row) => toAgent(row, isOnline));
  }

  getRecord(id: string): AgentRecord | null {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as unknown as AgentRow | undefined;
    if (!row) return null;
    return {
      id: row.id,
      projectId: row.project_id,
      name: row.name,
      status: 'offline',
      hostname: row.hostname,
      version: row.version,
      capabilities: parseCapabilities(row.capabilities_json),
      lastSeenAt: row.last_seen_at,
      createdAt: row.created_at,
      tokenHash: row.token_hash,
    };
  }

  get(projectId: string, id: string, isOnline: (id: string) => boolean): AgentDto | null {
    const row = this.db
      .prepare('SELECT * FROM agents WHERE id = ? AND project_id = ?')
      .get(id, projectId) as unknown as AgentRow | undefined;
    return row ? toAgent(row, isOnline) : null;
  }

  create(projectId: string, name: string): { agent: AgentDto; token: string } {
    const id = randomBytes(8).toString('hex');
    const secret = randomBytes(24).toString('base64url');
    const token = `nda_${id}_${secret}`;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO agents (id, project_id, name, token_hash, prefix, created_at, last_seen_at, hostname, version, capabilities_json)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, '[]')`,
      )
      .run(id, projectId, name, createHash('sha256').update(secret).digest('hex'), `nda_${id.slice(0, 8)}…`, now);
    const agent: AgentDto = {
      id,
      projectId,
      name,
      status: 'offline',
      hostname: null,
      version: null,
      capabilities: [],
      lastSeenAt: null,
      createdAt: now,
    };
    return { agent, token };
  }

  verifyToken(token: string): { agentId: string; projectId: string } | null {
    const match = /^nda_([a-f0-9]{16})_([A-Za-z0-9_-]{16,64})$/.exec(token);
    if (!match) return null;
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(match[1]!) as unknown as AgentRow | undefined;
    if (!row) return null;
    const actual = createHash('sha256').update(match[2]!).digest('hex');
    const actualBuf = Buffer.from(actual, 'hex');
    const expectedBuf = Buffer.from(row.token_hash, 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) return null;
    return { agentId: row.id, projectId: row.project_id };
  }

  markSeen(
    id: string,
    info: { hostname?: string; version?: string; capabilities?: string[]; name?: string },
  ): void {
    const current = this.getRecord(id);
    if (!current) return;
    this.db
      .prepare(
        'UPDATE agents SET last_seen_at = ?, hostname = ?, version = ?, capabilities_json = ?, name = ? WHERE id = ?',
      )
      .run(
        Date.now(),
        info.hostname ?? current.hostname,
        info.version ?? current.version,
        JSON.stringify(info.capabilities ?? current.capabilities),
        info.name?.trim() || current.name,
        id,
      );
  }

  delete(projectId: string, id: string): boolean {
    const result = this.db
      .prepare('DELETE FROM agents WHERE id = ? AND project_id = ?')
      .run(id, projectId) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }
}

interface CompareRunRow {
  id: string;
  project_id: string;
  name: string;
  local_request_json: string;
  remote_request_json: string;
  local_result_json: string;
  remote_result_json: string;
  diff_json: string;
  created_by: string | null;
  created_at: number;
}

function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function toCompareRun(row: CompareRunRow): CompareRunDto {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    localRequest: parseJson<ClientProbeRequest>(row.local_request_json, { protocol: 'http' } as ClientProbeRequest),
    remoteRequest: parseJson<ClientProbeRequest>(row.remote_request_json, { protocol: 'http' } as ClientProbeRequest),
    local: parseJson<ClientProbeResult>(row.local_result_json, {
      ok: false,
      protocol: 'http',
      target: '-',
      elapsedMs: 0,
      replies: [],
    }),
    remote: parseJson<ClientProbeResult>(row.remote_result_json, {
      ok: false,
      protocol: 'http',
      target: '-',
      elapsedMs: 0,
      replies: [],
    }),
    diff: parseJson<CompareDiffResult>(row.diff_json, {
      equal: false,
      differences: [],
      checked: [],
      summary: '',
    }),
    createdAt: row.created_at,
    createdBy: row.created_by,
  };
}

export class CompareRunStore {
  constructor(private readonly db: DatabaseSync) {}

  create(input: Omit<CompareRunDto, 'id' | 'createdAt'>): CompareRunDto {
    const id = randomBytes(8).toString('hex');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO compare_runs
           (id, project_id, name, local_request_json, remote_request_json, local_result_json, remote_result_json, diff_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.name,
        JSON.stringify(input.localRequest),
        JSON.stringify(input.remoteRequest),
        JSON.stringify(input.local),
        JSON.stringify(input.remote),
        JSON.stringify(input.diff),
        input.createdBy,
        now,
      );
    return this.get(input.projectId, id)!;
  }

  get(projectId: string, id: string): CompareRunDto | null {
    const row = this.db
      .prepare('SELECT * FROM compare_runs WHERE id = ? AND project_id = ?')
      .get(id, projectId) as unknown as CompareRunRow | undefined;
    return row ? toCompareRun(row) : null;
  }

  list(projectId: string, limit = 30): CompareRunDto[] {
    const rows = this.db
      .prepare('SELECT * FROM compare_runs WHERE project_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(projectId, Math.min(100, Math.max(1, limit))) as unknown as CompareRunRow[];
    return rows.map(toCompareRun);
  }

  delete(projectId: string, id: string): boolean {
    const result = this.db
      .prepare('DELETE FROM compare_runs WHERE id = ? AND project_id = ?')
      .run(id, projectId) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }
}
