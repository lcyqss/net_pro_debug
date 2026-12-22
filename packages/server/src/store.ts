import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  isProtocol,
  type ApiTokenDto,
  type ClientPresetDto,
  type ClientProbeRequest,
  type Protocol,
  type RuleMode,
  type RuleSet,
  type ScenarioDefinitionDto,
  type ScenarioStep,
} from '@protobench/shared';
import { clientProbeBodySchema, scenarioStepsListSchema } from '@protobench/shared/schema';

const RULE_MODES: RuleMode[] = ['off', 'auto', 'cycle', 'echo'];

interface ScenarioRow {
  id: string;
  user_id: string;
  name: string;
  steps_json: string;
  created_at: number;
  updated_at: number;
}

function toScenario(row: ScenarioRow): ScenarioDefinitionDto | null {
  try {
    const parsed = scenarioStepsListSchema.safeParse(JSON.parse(row.steps_json));
    if (!parsed.success) return null;
    return {
      id: row.id,
      name: row.name,
      steps: parsed.data as ScenarioStep[],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

/** 账号级保存的自动化场景脚本。 */
export class ScenarioStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): ScenarioDefinitionDto[] {
    const rows = this.db
      .prepare('SELECT * FROM scenarios WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC')
      .all(userId) as unknown as ScenarioRow[];
    return rows.map(toScenario).filter((item): item is ScenarioDefinitionDto => item !== null);
  }

  get(userId: string, id: string): ScenarioDefinitionDto | null {
    const row = this.db
      .prepare('SELECT * FROM scenarios WHERE id = ? AND user_id = ?')
      .get(id, userId) as ScenarioRow | undefined;
    return row ? toScenario(row) : null;
  }

  create(userId: string, input: { name: string; steps: ScenarioStep[] }): ScenarioDefinitionDto {
    const id = randomBytes(8).toString('hex');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO scenarios (id, user_id, name, steps_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, input.name, JSON.stringify(input.steps), now, now);
    return this.get(userId, id)!;
  }

  update(
    userId: string,
    id: string,
    input: { name: string; steps: ScenarioStep[] },
  ): ScenarioDefinitionDto | null {
    if (!this.get(userId, id)) return null;
    this.db
      .prepare('UPDATE scenarios SET name = ?, steps_json = ?, updated_at = ? WHERE id = ? AND user_id = ?')
      .run(input.name, JSON.stringify(input.steps), Date.now(), id, userId);
    return this.get(userId, id);
  }

  delete(userId: string, id: string): boolean {
    const result = this.db
      .prepare('DELETE FROM scenarios WHERE id = ? AND user_id = ?')
      .run(id, userId) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }
}

export interface NotificationRecord {
  userId: string;
  webhookUrl: string;
  secret: string | null;
  enabled: boolean;
  deviceOnline: boolean;
  deviceOffline: boolean;
  keyword: string;
  updatedAt: number;
  lastDeliveryAt: number | null;
  lastDeliveryOk: boolean | null;
  lastDeliveryStatus: number | null;
  lastDeliveryError: string | null;
}

interface ClientPresetRow {
  id: string;
  user_id: string;
  name: string;
  request_json: string;
  created_at: number;
  updated_at: number;
}

function toClientPreset(row: ClientPresetRow): ClientPresetDto | null {
  try {
    const parsed = clientProbeBodySchema.safeParse(JSON.parse(row.request_json));
    if (!parsed.success) return null;
    return {
      id: row.id,
      name: row.name,
      request: parsed.data as ClientProbeRequest,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  } catch {
    return null;
  }
}

/** 账号级保存的客户端探测请求预设。 */
export class ClientPresetStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): ClientPresetDto[] {
    const rows = this.db
      .prepare('SELECT * FROM client_presets WHERE user_id = ? ORDER BY updated_at DESC, created_at DESC')
      .all(userId) as unknown as ClientPresetRow[];
    return rows.map(toClientPreset).filter((item): item is ClientPresetDto => item !== null);
  }

  get(userId: string, id: string): ClientPresetDto | null {
    const row = this.db
      .prepare('SELECT * FROM client_presets WHERE id = ? AND user_id = ?')
      .get(id, userId) as ClientPresetRow | undefined;
    return row ? toClientPreset(row) : null;
  }

  create(
    userId: string,
    input: { name: string; request: ClientProbeRequest },
  ): ClientPresetDto {
    const id = randomBytes(8).toString('hex');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO client_presets (id, user_id, name, request_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, userId, input.name, JSON.stringify(input.request), now, now);
    return this.get(userId, id)!;
  }

  update(
    userId: string,
    id: string,
    input: { name: string; request: ClientProbeRequest },
  ): ClientPresetDto | null {
    if (!this.get(userId, id)) return null;
    this.db
      .prepare(
        'UPDATE client_presets SET name = ?, request_json = ?, updated_at = ? WHERE id = ? AND user_id = ?',
      )
      .run(input.name, JSON.stringify(input.request), Date.now(), id, userId);
    return this.get(userId, id);
  }

  delete(userId: string, id: string): boolean {
    const result = this.db
      .prepare('DELETE FROM client_presets WHERE id = ? AND user_id = ?')
      .run(id, userId) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }
}

interface NotificationRow {
  user_id: string;
  webhook_url: string;
  secret: string | null;
  enabled: number;
  notify_online: number;
  notify_offline: number;
  keyword: string;
  updated_at: number;
  last_delivery_at: number | null;
  last_delivery_ok: number | null;
  last_delivery_status: number | null;
  last_delivery_error: string | null;
}

/** 账号级 Webhook 通知配置存储。 */
export class NotificationStore {
  constructor(private readonly db: DatabaseSync) {}

  get(userId: string): NotificationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM notification_settings WHERE user_id = ?')
      .get(userId) as NotificationRow | undefined;
    if (!row) return null;
    return {
      userId: row.user_id,
      webhookUrl: row.webhook_url,
      secret: row.secret,
      enabled: row.enabled === 1,
      deviceOnline: row.notify_online === 1,
      deviceOffline: row.notify_offline === 1,
      keyword: row.keyword,
      updatedAt: row.updated_at,
      lastDeliveryAt: row.last_delivery_at ?? null,
      lastDeliveryOk: row.last_delivery_ok === null ? null : row.last_delivery_ok === 1,
      lastDeliveryStatus: row.last_delivery_status ?? null,
      lastDeliveryError: row.last_delivery_error ?? null,
    };
  }

  /** 记录最近一次 Webhook 投递结果（成功或失败）。 */
  recordDelivery(
    userId: string,
    result: { ok: boolean; status?: number; error?: string },
  ): void {
    this.db
      .prepare(
        `UPDATE notification_settings
         SET last_delivery_at = ?, last_delivery_ok = ?, last_delivery_status = ?, last_delivery_error = ?
         WHERE user_id = ?`,
      )
      .run(
        Date.now(),
        result.ok ? 1 : 0,
        result.status ?? null,
        result.ok ? null : (result.error ?? '发送失败').slice(0, 500),
        userId,
      );
  }

  save(
    userId: string,
    input: {
      webhookUrl: string;
      /** undefined 保留原密钥；空串清除密钥。 */
      secret?: string;
      enabled: boolean;
      deviceOnline: boolean;
      deviceOffline: boolean;
      keyword: string;
    },
  ): NotificationRecord {
    const existing = this.get(userId);
    const secret =
      input.secret === undefined
        ? (existing?.secret ?? null)
        : input.secret.length > 0
          ? input.secret
          : null;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO notification_settings
           (user_id, webhook_url, secret, enabled, notify_online, notify_offline, keyword, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           webhook_url = excluded.webhook_url,
           secret = excluded.secret,
           enabled = excluded.enabled,
           notify_online = excluded.notify_online,
           notify_offline = excluded.notify_offline,
           keyword = excluded.keyword,
           updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        input.webhookUrl,
        secret,
        input.enabled ? 1 : 0,
        input.deviceOnline ? 1 : 0,
        input.deviceOffline ? 1 : 0,
        input.keyword,
        now,
      );
    return this.get(userId)!;
  }
}

/** 路径 Token 持久化：账号模式下工作区重启后保留同一 443 入口地址。 */
export class WorkspaceTokenStore {
  constructor(private readonly db: DatabaseSync) {}

  getOrCreate(workspaceId: string): string {
    const existing = this.db
      .prepare('SELECT path_token FROM workspace_tokens WHERE workspace_id = ?')
      .get(workspaceId) as { path_token?: string } | undefined;
    if (existing?.path_token) return existing.path_token;
    for (let attempt = 0; attempt < 5; attempt++) {
      const token = randomBytes(18).toString('base64url');
      try {
        this.db
          .prepare(
            'INSERT INTO workspace_tokens (workspace_id, path_token, created_at) VALUES (?, ?, ?)',
          )
          .run(workspaceId, token, Date.now());
        return token;
      } catch {
        // 并发创建时可能与另一进程/请求冲突，重新读取或换一个 token
        const again = this.db
          .prepare('SELECT path_token FROM workspace_tokens WHERE workspace_id = ?')
          .get(workspaceId) as { path_token?: string } | undefined;
        if (again?.path_token) return again.path_token;
      }
    }
    throw new Error('无法生成路径入口令牌');
  }

  deleteWorkspace(workspaceId: string): void {
    this.db.prepare('DELETE FROM workspace_tokens WHERE workspace_id = ?').run(workspaceId);
  }
}

/** 自动响应规则的持久化存储（按工作区 + 协议保存，账号模式下重启/换浏览器后恢复）。 */
export class RuleStore {
  constructor(private readonly db: DatabaseSync) {}

  load(workspaceId: string): Array<{ protocol: Protocol; rules: RuleSet }> {
    const rows = this.db
      .prepare('SELECT protocol, rules_json FROM rules WHERE workspace_id = ?')
      .all(workspaceId) as unknown as Array<{ protocol: string; rules_json: string }>;
    const result: Array<{ protocol: Protocol; rules: RuleSet }> = [];
    for (const row of rows) {
      if (!isProtocol(row.protocol)) continue;
      try {
        const parsed = JSON.parse(row.rules_json) as RuleSet;
        if (!parsed || typeof parsed !== 'object' || !RULE_MODES.includes(parsed.mode)) continue;
        result.push({ protocol: row.protocol, rules: parsed });
      } catch {
        // 损坏的行直接跳过，不影响工作区启动
      }
    }
    return result;
  }

  save(workspaceId: string, protocol: Protocol, rules: RuleSet): void {
    this.db
      .prepare(
        `INSERT INTO rules (workspace_id, protocol, mode, rules_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, protocol) DO UPDATE SET
           mode = excluded.mode,
           rules_json = excluded.rules_json,
           updated_at = excluded.updated_at`,
      )
      .run(workspaceId, protocol, rules.mode, JSON.stringify(rules), Date.now());
  }

  deleteWorkspace(workspaceId: string): void {
    this.db.prepare('DELETE FROM rules WHERE workspace_id = ?').run(workspaceId);
  }

  /**
   * 单口令模式的规则键以 `pw:` 开头（浏览器偏好 id），每次新登录可能产生新 profile。
   * 仅保留最近活跃的 keep 个 profile，避免长期运行或自动化测试积累无用行。
   */
  prunePasswordProfiles(keep = 500): number {
    const rows = this.db
      .prepare(
        `SELECT workspace_id FROM rules
         WHERE workspace_id LIKE 'pw:%'
         GROUP BY workspace_id
         ORDER BY MAX(updated_at) DESC
         LIMIT -1 OFFSET ?`,
      )
      .all(Math.max(0, Math.floor(keep))) as unknown as Array<{ workspace_id: string }>;
    if (rows.length === 0) return 0;
    const remove = this.db.prepare('DELETE FROM rules WHERE workspace_id = ?');
    let removed = 0;
    for (const row of rows) {
      const result = remove.run(row.workspace_id) as { changes?: number };
      removed += Number(result?.changes ?? 0);
    }
    return removed;
  }
}

export type UserRole = 'admin' | 'user';

export interface UserRecord {
  id: string;
  username: string;
  passwordHash: string;
  role: UserRole;
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  maxSessions: number | null;
  maxPorts: number | null;
  totpSecret: string | null;
  totpEnabled: boolean;
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: string;
  disabled: number;
  created_at: number;
  last_login_at: number | null;
  max_sessions: number | null;
  max_ports: number | null;
  totp_secret: string | null;
  totp_enabled: number;
}

function toUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    role: row.role === 'admin' ? 'admin' : 'user',
    disabled: row.disabled === 1,
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at,
    maxSessions: row.max_sessions,
    maxPorts: row.max_ports,
    totpSecret: row.totp_secret ?? null,
    totpEnabled: row.totp_enabled === 1,
  };
}

export class UserStore {
  constructor(private readonly db: DatabaseSync) {}

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  create(input: {
    username: string;
    passwordHash: string;
    role?: UserRole;
    maxSessions?: number | null;
    maxPorts?: number | null;
  }): UserRecord {
    const id = randomBytes(16).toString('hex');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO users (id, username, password_hash, role, disabled, created_at, max_sessions, max_ports)
         VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(
        id,
        input.username,
        input.passwordHash,
        input.role ?? 'user',
        now,
        input.maxSessions ?? null,
        input.maxPorts ?? null,
      );
    return this.findById(id)!;
  }

  findById(id: string): UserRecord | null {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
    return row ? toUser(row) : null;
  }

  findByUsername(username: string): UserRecord | null {
    const row = this.db
      .prepare('SELECT * FROM users WHERE username = ?')
      .get(username) as UserRow | undefined;
    return row ? toUser(row) : null;
  }

  list(): UserRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM users ORDER BY created_at ASC')
      .all() as unknown as UserRow[];
    return rows.map(toUser);
  }

  update(
    id: string,
    patch: {
      passwordHash?: string;
      role?: UserRole;
      disabled?: boolean;
      maxSessions?: number | null;
      maxPorts?: number | null;
      totpSecret?: string | null;
      totpEnabled?: boolean;
    },
  ): UserRecord | null {
    const sets: string[] = [];
    const values: Array<string | number | null> = [];

    if (patch.passwordHash !== undefined) {
      sets.push('password_hash = ?');
      values.push(patch.passwordHash);
    }
    if (patch.role !== undefined) {
      sets.push('role = ?');
      values.push(patch.role);
    }
    if (patch.disabled !== undefined) {
      sets.push('disabled = ?');
      values.push(patch.disabled ? 1 : 0);
    }
    if (patch.maxSessions !== undefined) {
      sets.push('max_sessions = ?');
      values.push(patch.maxSessions);
    }
    if (patch.maxPorts !== undefined) {
      sets.push('max_ports = ?');
      values.push(patch.maxPorts);
    }
    if (patch.totpSecret !== undefined) {
      sets.push('totp_secret = ?');
      values.push(patch.totpSecret);
    }
    if (patch.totpEnabled !== undefined) {
      sets.push('totp_enabled = ?');
      values.push(patch.totpEnabled ? 1 : 0);
    }
    if (sets.length === 0) return this.findById(id);

    values.push(id);
    this.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.findById(id);
  }

  touchLogin(id: string): void {
    this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
  }
}

export interface SessionRecord {
  id: string;
  userId: string;
  createdAt: number;
  lastSeen: number;
  expiresAt: number;
  ip: string | null;
  userAgent: string | null;
}

interface SessionRow {
  id: string;
  user_id: string;
  created_at: number;
  last_seen: number;
  expires_at: number;
  ip: string | null;
  user_agent: string | null;
}

function toSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    userId: row.user_id,
    createdAt: row.created_at,
    lastSeen: row.last_seen,
    expiresAt: row.expires_at,
    ip: row.ip,
    userAgent: row.user_agent,
  };
}

export class SessionStore {
  constructor(private readonly db: DatabaseSync) {}

  create(input: { userId: string; ttlMs: number; ip?: string; userAgent?: string }): SessionRecord {
    const id = randomBytes(32).toString('hex');
    const now = Date.now();
    const expiresAt = now + input.ttlMs;
    this.db
      .prepare(
        `INSERT INTO sessions (id, user_id, created_at, last_seen, expires_at, ip, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.userId, now, now, expiresAt, input.ip ?? null, input.userAgent ?? null);
    return this.get(id)!;
  }

  /** 读取会话；过期或不存在返回 null（顺手清掉过期行）。 */
  get(id: string): SessionRecord | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      | SessionRow
      | undefined;
    if (!row) return null;
    if (row.expires_at <= Date.now()) {
      this.delete(id);
      return null;
    }
    return toSession(row);
  }

  countByUser(userId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?')
      .get(userId, Date.now()) as { n: number } | undefined;
    return Number(row?.n ?? 0);
  }

  listByUser(userId: string): SessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE user_id = ? AND expires_at > ? ORDER BY last_seen DESC')
      .all(userId, Date.now()) as unknown as SessionRow[];
    return rows.map(toSession);
  }

  /** 续期 + 刷新活跃时间（滚动过期）。 */
  touch(id: string, ttlMs: number): void {
    const now = Date.now();
    this.db
      .prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE id = ?')
      .run(now, now + ttlMs, id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  deleteByUser(userId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  /** 删除某个用户的其它会话，保留当前正在使用的这一条（自助改密用）。 */
  deleteByUserExcept(userId: string, keepSessionId: string): void {
    this.db
      .prepare('DELETE FROM sessions WHERE user_id = ? AND id <> ?')
      .run(userId, keepSessionId);
  }

  purgeExpired(): number {
    const result = this.db
      .prepare('DELETE FROM sessions WHERE expires_at <= ?')
      .run(Date.now()) as { changes?: number };
    return Number(result?.changes ?? 0);
  }
}

interface ApiTokenRow {
  id: string;
  user_id: string;
  name: string;
  token_hash: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  expires_at: number | null;
}

function toApiTokenDto(row: ApiTokenRow): ApiTokenDto {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
  };
}

/**
 * 账号级 API 令牌存储：令牌形如 `ndp_<id>_<secret>`，数据库只保存 secret 的 SHA-256，
 * 明文只在创建时返回一次。
 */
export class ApiTokenStore {
  constructor(private readonly db: DatabaseSync) {}

  list(userId: string): ApiTokenDto[] {
    const rows = this.db
      .prepare('SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as unknown as ApiTokenRow[];
    return rows.map(toApiTokenDto);
  }

  countByUser(userId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM api_tokens WHERE user_id = ?')
      .get(userId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  create(
    userId: string,
    input: { name: string; expiresInDays?: number | null },
  ): { token: string; record: ApiTokenDto } {
    const id = randomBytes(8).toString('hex');
    const secret = randomBytes(24).toString('base64url');
    const token = `ndp_${id}_${secret}`;
    const tokenHash = createHash('sha256').update(secret).digest('hex');
    const now = Date.now();
    const expiresAt =
      input.expiresInDays != null ? now + input.expiresInDays * 86_400_000 : null;
    this.db
      .prepare(
        `INSERT INTO api_tokens (id, user_id, name, token_hash, prefix, created_at, last_used_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(id, userId, input.name, tokenHash, `ndp_${id.slice(0, 8)}…`, now, expiresAt);
    const row = this.db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(id) as unknown as ApiTokenRow;
    return { token, record: toApiTokenDto(row) };
  }

  /** 校验令牌：格式、过期时间与哈希（恒定时间比较），成功时刷新最近使用时间。 */
  verify(token: string): { tokenId: string; userId: string } | null {
    const match = /^ndp_([a-f0-9]{16})_([A-Za-z0-9_-]{16,64})$/.exec(token);
    if (!match) return null;
    const id = match[1]!;
    const secret = match[2]!;
    const row = this.db.prepare('SELECT * FROM api_tokens WHERE id = ?').get(id) as
      | ApiTokenRow
      | undefined;
    if (!row) return null;
    const now = Date.now();
    if (row.expires_at !== null && row.expires_at <= now) {
      this.db.prepare('DELETE FROM api_tokens WHERE id = ?').run(row.id);
      return null;
    }
    const actual = createHash('sha256').update(secret).digest('hex');
    const actualBuf = Buffer.from(actual, 'hex');
    const expectedBuf = Buffer.from(row.token_hash, 'hex');
    if (
      actualBuf.length !== expectedBuf.length ||
      !timingSafeEqual(actualBuf, expectedBuf)
    ) {
      return null;
    }
    if (row.last_used_at === null || now - row.last_used_at > 60_000) {
      this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now, row.id);
    }
    return { tokenId: row.id, userId: row.user_id };
  }

  revoke(userId: string, id: string): boolean {
    const result = this.db
      .prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?')
      .run(id, userId) as { changes?: number };
    return Number(result?.changes ?? 0) > 0;
  }

  purgeExpired(): number {
    const result = this.db
      .prepare('DELETE FROM api_tokens WHERE expires_at IS NOT NULL AND expires_at <= ?')
      .run(Date.now()) as { changes?: number };
    return Number(result?.changes ?? 0);
  }
}

export type AuditAction =
  | 'login'
  | 'login.failed'
  | 'logout'
  | 'alloc'
  | 'release'
  | 'admin.user.create'
  | 'admin.user.update'
  | 'admin.user.delete'
  | 'admin.user.reset-password'
  | 'account.password.change'
  | 'account.totp.enable'
  | 'account.totp.disable'
  | 'admin.user.reset-totp'
  | 'admin.user.kick'
  | 'account.session.revoke'
  | 'account.token.create'
  | 'account.token.revoke'
  | 'scenario.run'
  | 'project.create'
  | 'project.update'
  | 'project.delete'
  | 'target.create'
  | 'target.update'
  | 'target.delete'
  | 'agent.create'
  | 'agent.delete'
  | 'agent.probe'
  | 'compare.run'
  | 'mcp.call';

export interface AuditEntry {
  id: number;
  ts: number;
  userId: string | null;
  action: string;
  detail: string | null;
}

export interface AuditQuery {
  limit?: number;
  offset?: number;
  userId?: string;
  action?: string;
  /** 起始时间（epoch 毫秒，含）。 */
  from?: number;
  /** 结束时间（epoch 毫秒，含）。 */
  to?: number;
  /** 关键字：匹配 detail / action / userId。 */
  q?: string;
}

interface AuditRow {
  id: number;
  ts: number;
  user_id: string | null;
  action: string;
  detail: string | null;
}

function toAuditEntry(row: AuditRow): AuditEntry {
  return {
    id: row.id,
    ts: row.ts,
    userId: row.user_id,
    action: row.action,
    detail: row.detail,
  };
}

export class AuditLog {
  constructor(private readonly db: DatabaseSync) {}

  record(userId: string | null, action: AuditAction, detail?: unknown): void {
    try {
      this.db
        .prepare('INSERT INTO audit_log (ts, user_id, action, detail) VALUES (?, ?, ?, ?)')
        .run(
          Date.now(),
          userId,
          action,
          detail === undefined ? null : JSON.stringify(detail).slice(0, 2000),
        );
    } catch {
      // 审计失败不能影响主流程
    }
  }

  private buildFilter(query: AuditQuery): { clause: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (query.userId) {
      clauses.push('user_id = ?');
      params.push(query.userId);
    }
    if (query.action) {
      clauses.push('action = ?');
      params.push(query.action);
    }
    if (typeof query.from === 'number' && Number.isFinite(query.from)) {
      clauses.push('ts >= ?');
      params.push(query.from);
    }
    if (typeof query.to === 'number' && Number.isFinite(query.to)) {
      clauses.push('ts <= ?');
      params.push(query.to);
    }
    const keyword = query.q?.trim();
    if (keyword) {
      // 转义 LIKE 通配符，避免用户输入的 % / _ 变成通配符
      const escaped = keyword.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const like = `%${escaped}%`;
      clauses.push("(detail LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR user_id LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    return { clause: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  list(query: AuditQuery = {}): { entries: AuditEntry[]; total: number } {
    const limit = Math.min(500, Math.max(1, Math.floor(query.limit ?? 100)));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const { clause, params } = this.buildFilter(query);
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS n FROM audit_log ${clause}`)
      .get(...params) as { n?: number } | undefined;
    const rows = this.db
      .prepare(`SELECT * FROM audit_log ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as unknown as AuditRow[];
    return { entries: rows.map(toAuditEntry), total: Number(totalRow?.n ?? 0) };
  }

  /** 导出用：不受分页 500 条上限约束，但仍有硬上限避免一次把内存打满。 */
  listForExport(query: AuditQuery = {}, maxRows = 10_000): AuditEntry[] {
    const { clause, params } = this.buildFilter(query);
    const rows = this.db
      .prepare(`SELECT * FROM audit_log ${clause} ORDER BY id DESC LIMIT ?`)
      .all(...params, Math.min(50_000, Math.max(1, maxRows))) as unknown as AuditRow[];
    return rows.map(toAuditEntry);
  }

  /** 清理 N 天前的审计记录。 */
  prune(days = 90): number {
    const cutoff = Date.now() - days * 86400_000;
    const result = this.db.prepare('DELETE FROM audit_log WHERE ts < ?').run(cutoff) as {
      changes?: number;
    };
    return Number(result?.changes ?? 0);
  }
}
