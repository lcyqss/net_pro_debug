import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  MIN_PASSWORD_LENGTH,
  USERNAME_PATTERN,
  type AdminAuditResponse,
  type AdminUserDto,
  type AdminUserListResponse,
} from '@protobench/shared';
import { hashPassword } from './auth.js';
import type { ControlHub } from './control.js';
import type {
  AuditLog,
  RuleStore,
  SessionStore,
  UserRecord,
  UserStore,
  WorkspaceTokenStore,
} from './store.js';
import type { WorkspaceManager } from '@protobench/core';
import { randomBytes } from 'node:crypto';

export interface AdminContext {
  users: UserStore;
  sessions: SessionStore;
  audit: AuditLog;
  rules: RuleStore;
  pathTokens: WorkspaceTokenStore;
  manager: WorkspaceManager;
  hub: ControlHub;
  /** 从请求的 cookie 解析出当前用户（未登录返回 null）。 */
  resolveUser: (request: FastifyRequest) => UserRecord | null;
}

const quotaFields = {
  /** 端点（协议）数量上限，1-5；null 表示恢复全局默认。 */
  maxPorts: z
    .number()
    .int()
    .min(1, '端点上限至少为 1')
    .max(5, '端点上限最多为 5（五种协议各一个）')
    .nullable()
    .optional(),
  /** 浏览器连接数上限，1-100；null 表示恢复全局默认。 */
  maxSessions: z
    .number()
    .int()
    .min(1, '连接上限至少为 1')
    .max(100, '连接上限最多为 100')
    .nullable()
    .optional(),
};

const createBodySchema = z.object({
  username: z.string().regex(USERNAME_PATTERN, '用户名只能包含字母、数字、下划线和短横线，长度 3-32'),
  password: z.string().min(MIN_PASSWORD_LENGTH, `密码至少 ${MIN_PASSWORD_LENGTH} 位`),
  role: z.enum(['admin', 'user']).optional(),
  ...quotaFields,
});

const updateBodySchema = z.object({
  disabled: z.boolean().optional(),
  role: z.enum(['admin', 'user']).optional(),
  password: z.string().min(MIN_PASSWORD_LENGTH, `密码至少 ${MIN_PASSWORD_LENGTH} 位`).optional(),
  ...quotaFields,
  /** 管理员重置某用户的两步验证（清除 TOTP 密钥并关闭）。 */
  resetTotp: z.boolean().optional(),
});

/** 生成一个便于口头转述的随机密码。 */
function generatePassword(): string {
  return randomBytes(9).toString('base64url');
}

export function registerAdminRoutes(app: FastifyInstance, ctx: AdminContext): void {
  /** 管理员守卫：未登录 401，非管理员 403。 */
  function requireAdmin(request: FastifyRequest, reply: FastifyReply): UserRecord | null {
    const user = ctx.resolveUser(request);
    if (!user) {
      void reply.code(401).send({ ok: false, error: '未登录' });
      return null;
    }
    if (user.role !== 'admin') {
      void reply.code(403).send({ ok: false, error: '需要管理员权限' });
      return null;
    }
    return user;
  }

  /** 管理员总数，用于阻止「删掉最后一个管理员」。 */
  function adminCount(): number {
    return ctx.users.list().filter((u) => u.role === 'admin' && !u.disabled).length;
  }

  function toDto(user: UserRecord): AdminUserDto {
    const workspace = ctx.manager.get(user.id);
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      disabled: user.disabled,
      createdAt: user.createdAt,
      lastLoginAt: user.lastLoginAt,
      onlineSessions: ctx.sessions.countByUser(user.id),
      endpoints: workspace
        ? [...workspace.endpoints.values()].map((e) => ({ protocol: e.protocol, port: e.port }))
        : [],
      online: ctx.hub.hasSockets(user.id),
      totpEnabled: user.totpEnabled,
      maxPorts: user.maxPorts,
      maxSessions: user.maxSessions,
    };
  }

  /** 让某个用户立即下线：断开所有连接、销毁工作区、清空数据库会话。 */
  async function kick(userId: string): Promise<void> {
    ctx.hub.closeWorkspace(userId);
    const workspace = ctx.manager.get(userId);
    if (workspace) await ctx.manager.destroy(workspace);
    ctx.sessions.deleteByUser(userId);
  }

  app.get('/api/admin/users', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const body: AdminUserListResponse = {
      ok: true,
      users: ctx.users.list().map(toDto),
    };
    return reply.send(body);
  });

  app.post('/api/admin/users', async (request, reply) => {
    const actor = requireAdmin(request, reply);
    if (!actor) return;

    const parsed = createBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.issues[0]?.message ?? '参数错误' });
    }
    const { username, password, role } = parsed.data;
    if (ctx.users.findByUsername(username)) {
      return reply.code(409).send({ ok: false, error: '用户名已存在' });
    }

    const user = ctx.users.create({
      username,
      passwordHash: hashPassword(password),
      role: role ?? 'user',
      maxPorts: parsed.data.maxPorts ?? null,
      maxSessions: parsed.data.maxSessions ?? null,
    });
    ctx.audit.record(actor.id, 'admin.user.create', {
      username,
      role: user.role,
      ...(parsed.data.maxPorts != null ? { maxPorts: parsed.data.maxPorts } : {}),
      ...(parsed.data.maxSessions != null ? { maxSessions: parsed.data.maxSessions } : {}),
    });
    return reply.code(201).send({ ok: true, user: toDto(user) });
  });

  app.patch('/api/admin/users/:id', async (request, reply) => {
    const actor = requireAdmin(request, reply);
    if (!actor) return;

    const { id } = request.params as { id: string };
    const target = ctx.users.findById(id);
    if (!target) return reply.code(404).send({ ok: false, error: '用户不存在' });

    const parsed = updateBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.issues[0]?.message ?? '参数错误' });
    }
    const patch = parsed.data;

    // 不允许把自己降级或禁用，避免把自己锁在门外
    if (target.id === actor.id && (patch.role === 'user' || patch.disabled === true)) {
      return reply.code(400).send({ ok: false, error: '不能降级或禁用自己' });
    }
    // 不允许把最后一个管理员降级或禁用
    if (target.role === 'admin' && (patch.role === 'user' || patch.disabled === true)) {
      if (adminCount() <= 1) {
        return reply.code(400).send({ ok: false, error: '至少要保留一个启用的管理员' });
      }
    }

    const updated = ctx.users.update(target.id, {
      ...(patch.disabled !== undefined ? { disabled: patch.disabled } : {}),
      ...(patch.role !== undefined ? { role: patch.role } : {}),
      ...(patch.password !== undefined ? { passwordHash: hashPassword(patch.password) } : {}),
      ...(patch.maxPorts !== undefined ? { maxPorts: patch.maxPorts } : {}),
      ...(patch.maxSessions !== undefined ? { maxSessions: patch.maxSessions } : {}),
      ...(patch.resetTotp === true ? { totpSecret: null, totpEnabled: false } : {}),
    });
    if (!updated) return reply.code(500).send({ ok: false, error: '更新失败' });

    // 禁用或改密码后强制下线，防止旧会话继续用
    if (patch.disabled === true || patch.password !== undefined) {
      await kick(target.id);
    }

    if (patch.resetTotp === true) {
      ctx.audit.record(actor.id, 'admin.user.reset-totp', { username: target.username });
    } else {
      ctx.audit.record(actor.id, 'admin.user.update', {
        username: target.username,
        disabled: patch.disabled,
        role: patch.role,
        passwordChanged: patch.password !== undefined,
        ...(patch.maxPorts !== undefined ? { maxPorts: patch.maxPorts } : {}),
        ...(patch.maxSessions !== undefined ? { maxSessions: patch.maxSessions } : {}),
      });
    }
    return reply.send({ ok: true, user: toDto(updated) });
  });

  /** 强制下线：断开该用户所有浏览器会话并销毁工作区，但不改变账号禁用状态。 */
  app.post('/api/admin/users/:id/kick', async (request, reply) => {
    const actor = requireAdmin(request, reply);
    if (!actor) return;

    const { id } = request.params as { id: string };
    const target = ctx.users.findById(id);
    if (!target) return reply.code(404).send({ ok: false, error: '用户不存在' });
    if (target.id === actor.id) {
      return reply.code(400).send({ ok: false, error: '不能强制下线自己，请使用退出登录' });
    }
    await kick(target.id);
    ctx.audit.record(actor.id, 'admin.user.kick', { username: target.username });
    return reply.send({ ok: true });
  });

  app.post('/api/admin/users/:id/reset-password', async (request, reply) => {
    const actor = requireAdmin(request, reply);
    if (!actor) return;

    const { id } = request.params as { id: string };
    const target = ctx.users.findById(id);
    if (!target) return reply.code(404).send({ ok: false, error: '用户不存在' });

    const password = generatePassword();
    ctx.users.update(target.id, { passwordHash: hashPassword(password) });
    await kick(target.id);
    ctx.audit.record(actor.id, 'admin.user.reset-password', { username: target.username });
    // 明文只在这里返回一次，服务端不保存
    return reply.send({ ok: true, password });
  });

  app.delete('/api/admin/users/:id', async (request, reply) => {
    const actor = requireAdmin(request, reply);
    if (!actor) return;

    const { id } = request.params as { id: string };
    const target = ctx.users.findById(id);
    if (!target) return reply.code(404).send({ ok: false, error: '用户不存在' });
    if (target.id === actor.id) {
      return reply.code(400).send({ ok: false, error: '不能删除自己' });
    }
    if (target.role === 'admin' && adminCount() <= 1) {
      return reply.code(400).send({ ok: false, error: '至少要保留一个启用的管理员' });
    }

    await kick(target.id);
    ctx.users.delete(target.id);
    ctx.rules.deleteWorkspace(target.id);
    ctx.pathTokens.deleteWorkspace(target.id);
    ctx.audit.record(actor.id, 'admin.user.delete', { username: target.username });
    return reply.send({ ok: true });
  });

  function parseAuditFilter(raw: Record<string, string | undefined>) {
    const from = raw.from !== undefined && raw.from !== '' ? Number(raw.from) : undefined;
    const to = raw.to !== undefined && raw.to !== '' ? Number(raw.to) : undefined;
    return {
      ...(raw.userId ? { userId: raw.userId } : {}),
      ...(raw.action ? { action: raw.action } : {}),
      ...(from !== undefined && Number.isFinite(from) ? { from } : {}),
      ...(to !== undefined && Number.isFinite(to) ? { to } : {}),
      ...(raw.q ? { q: raw.q } : {}),
    };
  }

  app.get('/api/admin/audit', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const query = request.query as Record<string, string | undefined>;
    const limit = Math.min(500, Math.max(1, Number(query.limit ?? 100) || 100));
    const offset = Math.max(0, Math.floor(Number(query.offset ?? 0) || 0));
    const result = ctx.audit.list({ ...parseAuditFilter(query), limit, offset });
    const body: AdminAuditResponse = {
      ok: true,
      entries: result.entries,
      total: result.total,
      limit,
      offset,
    };
    return reply.send(body);
  });

  app.get('/api/admin/audit/export', async (request, reply) => {
    if (!requireAdmin(request, reply)) return;
    const query = request.query as Record<string, string | undefined>;
    const format = query.format === 'json' ? 'json' : 'csv';
    const entries = ctx.audit.listForExport(parseAuditFilter(query), 10_000);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    if (format === 'json') {
      reply
        .header('Content-Disposition', `attachment; filename="audit-${stamp}.json"`)
        .type('application/json; charset=utf-8');
      return reply.send(JSON.stringify(entries, null, 2));
    }
    const csvCell = (value: string | number | null): string => {
      const text = value === null ? '' : String(value);
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const lines = ['id,ts,time,userId,action,detail'];
    for (const entry of entries) {
      lines.push(
        [
          entry.id,
          entry.ts,
          new Date(entry.ts).toISOString(),
          entry.userId ?? '',
          entry.action,
          entry.detail ?? '',
        ]
          .map(csvCell)
          .join(','),
      );
    }
    reply
      .header('Content-Disposition', `attachment; filename="audit-${stamp}.csv"`)
      .type('text/csv; charset=utf-8');
    // 带 BOM，Excel 直接打开中文不乱码
    return reply.send(`\uFEFF${lines.join('\n')}\n`);
  });
}
