import type { Protocol } from './protocols.js';

/** 管理员看到的用户条目。 */
export interface AdminUserDto {
  id: string;
  username: string;
  role: 'admin' | 'user';
  disabled: boolean;
  createdAt: number;
  lastLoginAt: number | null;
  /** 当前有效的浏览器会话数。 */
  onlineSessions: number;
  /** 工作区里已分配的端点。 */
  endpoints: Array<{ protocol: Protocol; port: number }>;
  /** 是否有浏览器正连着工作区。 */
  online: boolean;
  /** 是否已启用 TOTP 两步验证。 */
  totpEnabled: boolean;
  /** 用户级配额覆盖：null 表示使用全局默认。 */
  maxPorts: number | null;
  maxSessions: number | null;
}

/** 当前账号的一条登录会话（设备）。 */
export interface AccountSessionDto {
  id: string;
  current: boolean;
  createdAt: number;
  lastSeen: number;
  expiresAt: number;
  ip: string | null;
  userAgent: string | null;
}

export interface AccountSessionsResponse {
  ok: true;
  sessions: AccountSessionDto[];
}

/** 审计记录。 */
export interface AdminAuditDto {
  id: number;
  ts: number;
  userId: string | null;
  action: string;
  detail: string | null;
}

export interface AdminUserListResponse {
  ok: true;
  users: AdminUserDto[];
}

/** 已知的审计动作（管理页筛选项用；服务端仍接受任意历史动作字符串）。 */
export const AUDIT_ACTIONS = [
  'login',
  'login.failed',
  'logout',
  'alloc',
  'release',
  'admin.user.create',
  'admin.user.update',
  'admin.user.delete',
  'admin.user.reset-password',
  'account.password.change',
  'account.totp.enable',
  'account.totp.disable',
  'admin.user.reset-totp',
  'admin.user.kick',
  'account.session.revoke',
  'account.token.create',
  'account.token.revoke',
  'scenario.run',
] as const;

export interface AdminAuditResponse {
  ok: true;
  entries: AdminAuditDto[];
  /** 当前筛选条件下的总条数（分页用）。 */
  total: number;
  limit: number;
  offset: number;
}

export interface AdminCreateUserBody {
  username: string;
  password: string;
  role?: 'admin' | 'user';
  maxPorts?: number | null;
  maxSessions?: number | null;
}

export interface AdminUpdateUserBody {
  disabled?: boolean;
  role?: 'admin' | 'user';
  password?: string;
  maxPorts?: number | null;
  maxSessions?: number | null;
  resetTotp?: boolean;
}

/** 用户名规则，前后端共用同一套。 */
export const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{3,32}$/;
export const MIN_PASSWORD_LENGTH = 8;
