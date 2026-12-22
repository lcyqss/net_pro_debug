import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Workspace, WorkspaceManager } from '@protobench/core';
import type { ClientProbeRequest, DebugProjectDto } from '@protobench/shared';
import {
  agentCreateBodySchema,
  clientProbeBodySchema,
  compareRunBodySchema,
  projectCreateBodySchema,
  projectUpdateBodySchema,
  targetSaveBodySchema,
} from '@protobench/shared/schema';
import type { AgentHub } from './agents.js';
import type { ClientTlsMaterial } from './clientProbe.js';
import { executeCompare } from './compare.js';
import type {
  AgentStore,
  CompareRunStore,
  ProjectStore,
  ProjectTargetStore,
} from './projectStore.js';
import type { AuditLog } from './store.js';

export interface ProjectActor {
  ownerId: string;
  defaultProjectId: string;
  userId: string | null;
  ip: string;
}

export interface ProjectRouteDeps {
  projects: ProjectStore;
  targets: ProjectTargetStore;
  agentsStore: AgentStore;
  agentHub: AgentHub;
  compareRuns: CompareRunStore;
  manager: WorkspaceManager;
  audit: AuditLog | null;
  clientTls?: ClientTlsMaterial;
  maxMessageBytes: number;
  resolveActor: (request: FastifyRequest) => ProjectActor | null;
  workspaceForProject: (actor: ProjectActor, project: DebugProjectDto) => Workspace;
}

function parseBody<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: { issues: Array<{ path: Array<string | number>; message: string }> } } }, body: unknown):
  | { ok: true; data: T }
  | { ok: false; error: string } {
  const parsed = schema.safeParse(body);
  if (parsed.success) return { ok: true, data: parsed.data };
  return {
    ok: false,
    error: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
  };
}

export function registerProjectRoutes(app: FastifyInstance, deps: ProjectRouteDeps): void {
  const actorOf = (request: FastifyRequest): ProjectActor | null => deps.resolveActor(request);
  const defaultProject = (actor: ProjectActor): DebugProjectDto =>
    deps.projects.ensureDefault(actor.ownerId, actor.defaultProjectId);
  const ownedProject = (request: FastifyRequest, actor: ProjectActor): DebugProjectDto | null => {
    const { id } = request.params as { id?: string };
    if (!id) return defaultProject(actor);
    return deps.projects.get(actor.ownerId, id);
  };
  const unauthorized = (reply: { code: (n: number) => { send: (body: unknown) => unknown } }) =>
    reply.code(401).send({ ok: false, error: '未登录或会话已失效' });

  app.get('/api/projects', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    defaultProject(actor);
    return reply.send({ ok: true, projects: deps.projects.list(actor.ownerId) });
  });

  app.post('/api/projects', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const parsed = parseBody(projectCreateBodySchema, request.body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    if (deps.projects.count(actor.ownerId) >= 20) {
      return reply.code(400).send({ ok: false, error: '最多创建 20 个调试项目' });
    }
    const project = deps.projects.create(actor.ownerId, {
      name: parsed.data.name,
      ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
    });
    deps.audit?.record(actor.userId, 'project.create', { id: project.id, name: project.name });
    return reply.code(201).send({ ok: true, project });
  });

  app.put('/api/projects/:id', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const parsed = parseBody(projectUpdateBodySchema, request.body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    const updated = deps.projects.update(actor.ownerId, project.id, parsed.data);
    deps.audit?.record(actor.userId, 'project.update', { id: project.id });
    return reply.send({ ok: true, project: updated });
  });

  app.delete('/api/projects/:id', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    if (project.isDefault) return reply.code(400).send({ ok: false, error: '默认调试项目不能删除' });
    const workspace = deps.manager.get(project.id);
    if (workspace) await deps.manager.destroy(workspace);
    const deleted = deps.projects.delete(actor.ownerId, project.id);
    if (!deleted) return reply.code(404).send({ ok: false, error: '项目不存在' });
    deps.audit?.record(actor.userId, 'project.delete', { id: project.id });
    return reply.send({ ok: true });
  });

  /* ------------------------------ 项目目标 ------------------------------ */

  app.get('/api/projects/:id/targets', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    return reply.send({ ok: true, targets: deps.targets.list(project.id) });
  });

  app.post('/api/projects/:id/targets', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const parsed = parseBody(targetSaveBodySchema, request.body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    const agentId = parsed.data.agentId ?? null;
    if (agentId && !deps.agentsStore.get(project.id, agentId, deps.agentHub.isOnline)) {
      return reply.code(400).send({ ok: false, error: '指定的 Agent 不属于当前项目' });
    }
    const target = deps.targets.create(project.id, {
      name: parsed.data.name,
      side: parsed.data.side,
      request: parsed.data.request as ClientProbeRequest,
      agentId,
    });
    deps.audit?.record(actor.userId, 'target.create', { projectId: project.id, targetId: target.id });
    return reply.code(201).send({ ok: true, target });
  });

  app.put('/api/projects/:id/targets/:targetId', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const { targetId } = request.params as { targetId: string };
    if (!deps.targets.get(project.id, targetId)) {
      return reply.code(404).send({ ok: false, error: '目标不存在' });
    }
    const parsed = parseBody(targetSaveBodySchema, request.body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    const agentId = parsed.data.agentId ?? null;
    if (agentId && !deps.agentsStore.get(project.id, agentId, deps.agentHub.isOnline)) {
      return reply.code(400).send({ ok: false, error: '指定的 Agent 不属于当前项目' });
    }
    const target = deps.targets.update(project.id, targetId, {
      name: parsed.data.name,
      side: parsed.data.side,
      request: parsed.data.request as ClientProbeRequest,
      agentId,
    });
    deps.audit?.record(actor.userId, 'target.update', { projectId: project.id, targetId });
    return reply.send({ ok: true, target });
  });

  app.delete('/api/projects/:id/targets/:targetId', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const { targetId } = request.params as { targetId: string };
    if (!deps.targets.delete(project.id, targetId)) {
      return reply.code(404).send({ ok: false, error: '目标不存在' });
    }
    deps.audit?.record(actor.userId, 'target.delete', { projectId: project.id, targetId });
    return reply.send({ ok: true });
  });

  /* ------------------------------ 本地 Agent ------------------------------ */

  app.get('/api/projects/:id/agents', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    return reply.send({
      ok: true,
      agents: deps.agentsStore.list(project.id, deps.agentHub.isOnline),
    });
  });

  app.post('/api/projects/:id/agents', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const parsed = parseBody(agentCreateBodySchema, request.body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    if (deps.agentsStore.list(project.id, deps.agentHub.isOnline).length >= 20) {
      return reply.code(400).send({ ok: false, error: '每个项目最多创建 20 个本地 Agent' });
    }
    const created = deps.agentsStore.create(project.id, parsed.data.name);
    deps.audit?.record(actor.userId, 'agent.create', {
      projectId: project.id,
      agentId: created.agent.id,
      name: created.agent.name,
    });
    return reply.code(201).send({ ok: true, agent: created.agent, token: created.token });
  });

  app.delete('/api/projects/:id/agents/:agentId', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const { agentId } = request.params as { agentId: string };
    deps.agentHub.disconnect(agentId);
    if (!deps.agentsStore.delete(project.id, agentId)) {
      return reply.code(404).send({ ok: false, error: 'Agent 不存在' });
    }
    deps.audit?.record(actor.userId, 'agent.delete', { projectId: project.id, agentId });
    return reply.send({ ok: true });
  });

  app.post('/api/projects/:id/agents/:agentId/probe', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const { agentId } = request.params as { agentId: string };
    const parsed = parseBody(clientProbeBodySchema, request.body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    try {
      const result = await deps.agentHub.runProbe(project.id, parsed.data as ClientProbeRequest, agentId);
      deps.audit?.record(actor.userId, 'agent.probe', { projectId: project.id, agentId });
      return reply.send({ ok: true, result });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  /* ------------------------------ 本地与远端对照 ------------------------------ */

  app.post('/api/projects/:id/compare', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const parsed = parseBody(compareRunBodySchema, request.body);
    if (!parsed.ok) return reply.code(400).send({ ok: false, error: parsed.error });
    try {
      const workspace = deps.workspaceForProject(actor, project);
      const run = await executeCompare(
        {
          ...(parsed.data.name ? { name: parsed.data.name } : {}),
          local: parsed.data.local as Parameters<typeof executeCompare>[0]['local'],
          remote: parsed.data.remote as Parameters<typeof executeCompare>[0]['remote'],
        },
        {
          projectId: project.id,
          workspace,
          manager: deps.manager,
          agents: deps.agentHub,
          targets: deps.targets,
          runs: deps.compareRuns,
          maxMessageBytes: deps.maxMessageBytes,
          ...(deps.clientTls ? { clientTls: deps.clientTls } : {}),
          createdBy: actor.userId,
        },
      );
      deps.audit?.record(actor.userId, 'compare.run', {
        projectId: project.id,
        runId: run.id,
        equal: run.diff.equal,
        protocol: run.local.protocol,
      });
      return reply.send({ ok: true, run });
    } catch (err) {
      return reply.code(400).send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/projects/:id/compare', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const query = request.query as { limit?: string };
    const limit = Number(query.limit ?? 30);
    return reply.send({
      ok: true,
      runs: deps.compareRuns.list(project.id, Number.isFinite(limit) ? limit : 30),
    });
  });

  app.get('/api/projects/:id/compare/:runId', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const { runId } = request.params as { runId: string };
    const run = deps.compareRuns.get(project.id, runId);
    if (!run) return reply.code(404).send({ ok: false, error: '对比记录不存在' });
    return reply.send({ ok: true, run });
  });

  app.delete('/api/projects/:id/compare/:runId', async (request, reply) => {
    const actor = actorOf(request);
    if (!actor) return unauthorized(reply);
    const project = ownedProject(request, actor);
    if (!project) return reply.code(404).send({ ok: false, error: '项目不存在' });
    const { runId } = request.params as { runId: string };
    if (!deps.compareRuns.delete(project.id, runId)) {
      return reply.code(404).send({ ok: false, error: '对比记录不存在' });
    }
    return reply.send({ ok: true });
  });
}
