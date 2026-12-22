import { existsSync, readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyRequest } from 'fastify';
import {
  isProtocol,
  type AccountSessionDto,
  type AccountSessionsResponse,
  type EndpointInfo,
  type HistorySearchResponse,
  type Limits,
  type Protocol,
} from '@protobench/shared';
import {
  apiTokenCreateBodySchema,
  changePasswordBodySchema,
  clientPresetSaveBodySchema,
  clientProbeBodySchema,
  loginBodySchema,
  notificationSaveBodySchema,
  scenarioRunBodySchema,
  scenarioSaveBodySchema,
  totpDisableBodySchema,
  totpEnableBodySchema,
} from '@protobench/shared/schema';
import {
  ScenarioBusyError,
  ScenarioRunner,
  WorkspaceManager,
  type Workspace,
} from '@protobench/core';
import { LoginRateLimiter, hashPassword, verifyPasswordAsync } from './auth.js';
import { loadConfig, type AppConfig } from './config.js';
import { registerAdminRoutes } from './admin.js';
import { AgentHub } from './agents.js';
import { runClientProbe } from './clientProbe.js';
import { ControlHub, type ResolvedConnection } from './control.js';
import { openDatabase } from './db.js';
import { HistoryRecorder, HistoryStore } from './history.js';
import { registerMcpRoutes } from './mcp.js';
import { renderMetrics, type HttpMetrics } from './metrics.js';
import { Notifier } from './notifications.js';
import {
  AgentStore,
  CompareRunStore,
  ProjectStore,
  ProjectTargetStore,
} from './projectStore.js';
import { registerProjectRoutes, type ProjectActor } from './projects.js';
import { loadTls, type TlsMaterial } from './tls.js';
import { buildOtpauthUrl, generateTotpSecret, verifyTotpCode } from './totp.js';
import { startSharedGateway, type SharedGateway } from './sharedGateway.js';
import {
  ApiTokenStore,
  AuditLog,
  ClientPresetStore,
  NotificationStore,
  RuleStore,
  ScenarioStore,
  SessionStore,
  UserStore,
  WorkspaceTokenStore,
  type NotificationRecord,
  type UserRecord,
} from './store.js';

const SESSION_COOKIE = 'nd_sid';
/** 单口令模式浏览器偏好标识：用于按浏览器持久化规则（不跨浏览器共享，账号模式不使用）。 */
const PREFS_COOKIE = 'nd_prefs';
/** 当前进程实例标识：蓝绿升级时用于确认 Caddy 已把流量切到新实例。 */
const INSTANCE_ID = randomBytes(8).toString('hex');

async function main(): Promise<void> {
  const config = loadConfig();

  // HTTPS 调试端点的证书：没配置就用自签证书；生成失败不影响明文调试
  let tls: TlsMaterial | null = null;
  let tlsError: string | null = null;
  try {
    tls = await loadTls({
      dir: config.tlsDir,
      ...(config.tlsCertFile ? { certFile: config.tlsCertFile } : {}),
      ...(config.tlsKeyFile ? { keyFile: config.tlsKeyFile } : {}),
      host: config.publicHost,
    });
  } catch (err) {
    tlsError = err instanceof Error ? err.message : String(err);
  }

  // mTLS 客户端证书 CA：配置了 TLS_CLIENT_CA_FILE 才可以要求客户端证书
  let clientCa: string | undefined;
  let clientCaError: string | null = null;
  if (config.tlsClientCaFile) {
    try {
      clientCa = readFileSync(config.tlsClientCaFile, 'utf8');
    } catch (err) {
      clientCaError = err instanceof Error ? err.message : String(err);
    }
  }
  let requireClientCert = config.tlsRequireClientCert && Boolean(clientCa);

  // 客户端模式对外发起 TLS 连接时可选的客户端证书 / 自定义 CA
  const readOptionalFile = (file: string | undefined): string | undefined => {
    if (!file) return undefined;
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  };
  const clientTlsCert = readOptionalFile(config.clientTlsCertFile);
  const clientTlsKey = readOptionalFile(config.clientTlsKeyFile);
  const clientTlsCa = readOptionalFile(config.clientTlsCaFile);
  const clientTls =
    clientTlsCert || clientTlsKey || clientTlsCa
      ? {
          ...(clientTlsCert && clientTlsKey
            ? { cert: clientTlsCert, key: clientTlsKey }
            : {}),
          ...(clientTlsCa ? { ca: clientTlsCa } : {}),
        }
      : undefined;

  const app = Fastify({
    logger: {
      level: config.logLevel,
      transport:
        process.env.NODE_ENV === 'production'
          ? undefined
          : { target: 'pino-pretty', options: { translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } },
    },
    // 部署在 Caddy/Nginx 后面时要信任 X-Forwarded-For，才能拿到真实客户端 IP；
    // 直接暴露端口时用 TRUST_PROXY=false 关掉，否则客户端可以伪造 IP 绕过限流。
    trustProxy: config.trustProxy,
  });

  await app.register(cookie);
  await app.register(websocket);

  const httpMetrics: HttpMetrics = { requests: 0, errors: 0, durationMs: 0 };
  app.addHook('onResponse', async (_request, reply) => {
    httpMetrics.requests++;
    httpMetrics.durationMs += reply.elapsedTime ?? 0;
    if (reply.statusCode >= 500) httpMetrics.errors++;
  });

  /** Prometheus 文本指标；配置 METRICS_TOKEN 时要求 Bearer 令牌，否则公开聚合指标。 */
  app.get('/metrics', async (request, reply) => {
    if (config.metricsToken) {
      const header = request.headers.authorization ?? '';
      const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      const expectedBuf = Buffer.from(config.metricsToken);
      const providedBuf = Buffer.from(provided);
      if (
        providedBuf.length !== expectedBuf.length ||
        !timingSafeEqual(providedBuf, expectedBuf)
      ) {
        return reply.code(401).send({ ok: false, error: '需要有效的 METRICS_TOKEN' });
      }
    }
    return reply
      .header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
      .send(renderMetrics(manager, httpMetrics));
  });

  /* ------------------------------------------------------------------ */
  /* 存储与账号                                                          */
  /* ------------------------------------------------------------------ */

  // 数据库在所有模式都会打开：账号模式保存账号/会话/审计等；单口令模式只用于按浏览器偏好持久化规则
  const accountsEnabled = config.authMode !== 'password';
  let db: DatabaseSync | null = null;
  let users: UserStore | null = null;
  let sessions: SessionStore | null = null;
  let audit: AuditLog | null = null;
  let rules: RuleStore | null = null;
  let pathTokens: WorkspaceTokenStore | null = null;
  let notificationSettings: NotificationStore | null = null;
  let scenarioStore: ScenarioStore | null = null;
  let clientPresetStore: ClientPresetStore | null = null;
  let apiTokens: ApiTokenStore | null = null;
  let historyStore: HistoryStore | null = null;
  let historyRecorder: HistoryRecorder | null = null;
  // 账号登录时若用户名不存在，也用它跑一遍完整 scrypt，避免用响应时间枚举用户名
  const dummyPasswordHash = accountsEnabled
    ? hashPassword(randomBytes(16).toString('hex'))
    : '';

  db = openDatabase(config.dbPath);
  const projectStore = new ProjectStore(db);
  const targetStore = new ProjectTargetStore(db);
  const agentStore = new AgentStore(db);
  const compareStore = new CompareRunStore(db);
  rules = new RuleStore(db);
  if (accountsEnabled) {
    users = new UserStore(db);
    sessions = new SessionStore(db);
    audit = new AuditLog(db);
    pathTokens = new WorkspaceTokenStore(db);
    notificationSettings = new NotificationStore(db);
    scenarioStore = new ScenarioStore(db);
    clientPresetStore = new ClientPresetStore(db);
    apiTokens = new ApiTokenStore(db);
    historyStore = new HistoryStore(db);

    // 首次启动且用户表为空时，用环境变量里的管理员账号初始化
    if (users.count() === 0) {
      const username = config.adminUser ?? 'admin';
      const plain = config.adminPassword ?? randomBytes(9).toString('base64url');
      users.create({ username, passwordHash: hashPassword(plain), role: 'admin' });
      app.log.warn(
        { username, password: config.adminPassword ? '(来自 ADMIN_PASSWORD)' : plain },
        '已创建初始管理员账号，请登录后妥善保管密码',
      );
    }
  }

  const manager = new WorkspaceManager({
    publicHost: config.publicHost,
    bindHost: config.bindHost,
    maxSessions: config.maxSessions,
    maxSessionsPerIp: config.maxSessionsPerIp,
    maxMessageBytes: config.maxMessageBytes,
    maxMessagesPerSecond: config.maxMessagesPerSecond,
    maxPortsPerUser: config.maxPortsPerUser,
    maxSocketsPerUser: config.maxSocketsPerUser,
    logCapacity: config.logCapacity,
    logByteBudget: config.logMaxBytes,
    httpTimeoutMs: config.httpTimeoutMs,
    tls: tls
      ? {
          key: tls.key,
          cert: tls.cert,
          ...(clientCa ? { ca: clientCa } : {}),
          requireClientCert,
        }
      : null,
    ...(rules ? { rulesPersistence: rules } : {}),
    ...(pathTokens ? { pathTokenStore: pathTokens } : {}),
    udpPoolBase: config.udpPoolBase,
    udpPoolSize: config.udpPoolSize,
    tcpPoolBase: config.tcpPoolBase,
    tcpPoolSize: config.tcpPoolSize,
  });

  const scenarios = new ScenarioRunner(manager, { maxMessageBytes: config.maxMessageBytes });
  const notifier = notificationSettings
    ? new Notifier(manager, notificationSettings, { logger: app.log })
    : null;
  if (historyStore) {
    historyRecorder = new HistoryRecorder(manager, historyStore, {
      maxPerUser: config.historyMaxPerUser,
    });
  }

  /**
   * 运行期 TLS 证书热重载：
   * - 自签证书在剩余不足 30 天时由 loadTls 自动重新生成（这里按周期触发检查）；
   * - 外部证书文件（Let's Encrypt 续期等）内容变化后自动加载；
   * - 新证书通过 setSecureContext 应用到已开启 HTTPS / WSS / MQTTS 的端点，新握手立即生效、已有连接不中断；
   * - 读取/解析失败时保留当前证书并记录告警，不影响线上服务。
   */
  let tlsReloading = false;
  const reloadTlsMaterial = async (reason: string): Promise<void> => {
    if (tlsReloading) return;
    tlsReloading = true;
    try {
      const next = await loadTls({
        dir: config.tlsDir,
        ...(config.tlsCertFile ? { certFile: config.tlsCertFile } : {}),
        ...(config.tlsKeyFile ? { keyFile: config.tlsKeyFile } : {}),
        host: config.publicHost,
      });
      let nextCa = clientCa;
      if (config.tlsClientCaFile) {
        try {
          nextCa = readFileSync(config.tlsClientCaFile, 'utf8');
        } catch (err) {
          app.log.warn(
            { error: err instanceof Error ? err.message : String(err), reason },
            '客户端证书 CA 文件读取失败，继续使用当前配置',
          );
        }
      }
      const nextRequire = config.tlsRequireClientCert && Boolean(nextCa);
      const changed =
        !tls ||
        tls.cert !== next.cert ||
        tls.key !== next.key ||
        clientCa !== nextCa ||
        requireClientCert !== nextRequire;
      if (!changed) return;
      tls = next;
      clientCa = nextCa;
      requireClientCert = nextRequire;
      manager.updateTls({
        key: next.key,
        cert: next.cert,
        ...(nextCa ? { ca: nextCa } : {}),
        requireClientCert: nextRequire,
      });
      app.log.info(
        {
          source: next.source,
          subject: next.subject,
          expiresAt: new Date(next.expiresAt).toISOString(),
          reason,
        },
        '调试端点 TLS 证书已热重载',
      );
    } catch (err) {
      app.log.warn(
        { error: err instanceof Error ? err.message : String(err), reason },
        '调试端点 TLS 证书重载失败，继续使用当前证书',
      );
    } finally {
      tlsReloading = false;
    }
  };

  let tlsReloadTimer: NodeJS.Timeout | null = null;
  if (config.tlsReloadIntervalMs > 0) {
    tlsReloadTimer = setInterval(() => {
      void reloadTlsMaterial('interval');
    }, config.tlsReloadIntervalMs);
    tlsReloadTimer.unref();
  }
  if (process.platform !== 'win32') {
    process.on('SIGHUP', () => {
      void reloadTlsMaterial('SIGHUP');
    });
  }

  const toNotificationDto = (cfg: NotificationRecord | null) =>
    cfg
      ? {
          enabled: cfg.enabled,
          webhookUrl: cfg.webhookUrl,
          secretSet: Boolean(cfg.secret),
          events: {
            deviceOnline: cfg.deviceOnline,
            deviceOffline: cfg.deviceOffline,
            keyword: cfg.keyword,
          },
          lastDelivery:
            cfg.lastDeliveryAt !== null
              ? {
                  at: cfg.lastDeliveryAt,
                  ok: cfg.lastDeliveryOk === true,
                  status: cfg.lastDeliveryStatus,
                  error: cfg.lastDeliveryError,
                }
              : null,
        }
      : {
          enabled: false,
          webhookUrl: '',
          secretSet: false,
          events: { deviceOnline: true, deviceOffline: true, keyword: '' },
          lastDelivery: null,
        };

  /** 兼容辅助：默认项目 id（账号模式 = userId，密码模式 = 浏览器工作区 id）。 */
  const ensureDefaultProject = (ownerId: string, defaultId: string) =>
    projectStore.ensureDefault(ownerId, defaultId);

  /**
   * cookie 会话标识 + 可选项目 id → 工作区。
   *
   * - 单口令模式：cookie 本身就是默认工作区 id；
   * - 多账号模式：默认项目沿用 userId 作为工作区 id，新项目使用项目 id 作为独立工作区；
   * - 同一用户的多个浏览器仍共享同一项目的端口与报文流。
   */
  const resolveConnection = (
    sessionId: string,
    ip: string,
    projectId?: string,
  ): ResolvedConnection | null => {
    let accountUser: UserRecord | null = null;
    if (sessions && users) {
      const dbSession = sessions.get(sessionId);
      if (dbSession) {
        const found = users.findById(dbSession.userId);
        if (found && !found.disabled) accountUser = found;
      }
    }

    if (accountUser) {
      const ownerId = accountUser.id;
      let project = projectId ? projectStore.get(ownerId, projectId) : null;
      if (projectId && !project) return null;
      if (!project) project = ensureDefaultProject(ownerId, accountUser.id);
      try {
        return {
          workspace: manager.ensureWorkspace(project.id, ip, accountUser.id),
          sessionId,
          projectId: project.id,
        };
      } catch {
        return null;
      }
    }

    // 单口令（或 both 模式下的口令登录）会话：cookie 对应运行中的浏览器工作区
    const direct = manager.get(sessionId);
    if (!direct) return null;
    const ownerId = `pw:${sessionId}`;
    let project = projectId ? projectStore.get(ownerId, projectId) : null;
    if (projectId && !project) return null;
    if (!project) project = ensureDefaultProject(ownerId, sessionId);
    try {
      return {
        workspace: project.id === sessionId ? direct : manager.ensureWorkspace(project.id, ip, null),
        sessionId,
        projectId: project.id,
      };
    } catch {
      return null;
    }
  };

  /** 只查询不创建，登录态无效时返回 null。 */
  const findConnection = (sessionId: string): ResolvedConnection | null => {
    const direct = manager.get(sessionId);
    if (direct) return { workspace: direct, sessionId };
    if (!sessions || !users) return null;
    const dbSession = sessions.get(sessionId);
    if (!dbSession) return null;
    const workspace = manager.get(dbSession.userId);
    return workspace ? { workspace, sessionId } : null;
  };

  /** 工作区生效的配额：优先取用户级覆盖，否则用全局默认。 */
  const effectiveLimits = (workspace: Workspace | null): Limits => {
    const user = workspace?.userId && users ? users.findById(workspace.userId) : null;
    return {
      ...manager.limits,
      maxPortsPerUser: user?.maxPorts ?? config.maxPortsPerUser,
      maxSocketsPerUser: user?.maxSessions ?? config.maxSocketsPerUser,
    };
  };

  const limitsFor = (workspace: Workspace): { maxPorts: number; maxSockets: number } => {
    const limits = effectiveLimits(workspace);
    return { maxPorts: limits.maxPortsPerUser ?? config.maxPortsPerUser, maxSockets: limits.maxSocketsPerUser ?? config.maxSocketsPerUser };
  };

  const hub = new ControlHub(manager, config, resolveConnection, limitsFor);
  hub.register(app);
  const agentHub = new AgentHub(agentStore);
  agentHub.register(app);

  /** 从请求 cookie 解析出当前账号（账号安全管理 / 管理后台用，不接受 API 令牌）。 */
  const resolveCookieUser = (request: FastifyRequest): UserRecord | null => {
    if (!users || !sessions) return null;
    const sessionId = request.cookies[SESSION_COOKIE];
    if (!sessionId) return null;
    const dbSession = sessions.get(sessionId);
    if (!dbSession) return null;
    const user = users.findById(dbSession.userId);
    if (!user || user.disabled) return null;
    return user;
  };

  /** 从 `Authorization: Bearer ndp_...` 解析 API 令牌对应的启用账号。 */
  const resolveTokenUser = (request: FastifyRequest): UserRecord | null => {
    if (!apiTokens || !users) return null;
    const header = request.headers.authorization;
    if (typeof header !== 'string') return null;
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    if (!match) return null;
    const verified = apiTokens.verify(match[1]!);
    if (!verified) return null;
    const user = users.findById(verified.userId);
    if (!user || user.disabled) return null;
    return user;
  };

  /**
   * 用户级接口鉴权：优先 cookie 会话，其次 API 令牌（Bearer）。
   * 账号安全设置、令牌管理与管理员接口只走 cookie，避免泄露的令牌越权改密/管理。
   */
  const resolveUser = (request: FastifyRequest): UserRecord | null =>
    resolveCookieUser(request) ?? resolveTokenUser(request);

  /** 解析请求对应的项目操作者（cookie 会话优先，其次账号 API 令牌）。 */
  const resolveProjectActor = (request: FastifyRequest): ProjectActor | null => {
    const sessionId = request.cookies[SESSION_COOKIE];
    if (sessionId) {
      if (sessions && users) {
        const dbSession = sessions.get(sessionId);
        const user = dbSession ? users.findById(dbSession.userId) : null;
        if (user && !user.disabled) {
          return { ownerId: user.id, defaultProjectId: user.id, userId: user.id, ip: request.ip };
        }
      }
      const direct = manager.get(sessionId);
      if (direct) {
        return {
          ownerId: `pw:${sessionId}`,
          defaultProjectId: sessionId,
          userId: null,
          ip: request.ip,
        };
      }
    }
    const tokenUser = resolveTokenUser(request);
    if (tokenUser) {
      return { ownerId: tokenUser.id, defaultProjectId: tokenUser.id, userId: tokenUser.id, ip: request.ip };
    }
    return null;
  };

  const workspaceForProject = (actor: ProjectActor, project: { id: string }): Workspace =>
    manager.ensureWorkspace(project.id, actor.ip, actor.userId);

  /** 从 query/header 解析当前项目；不存在或不属于当前用户时返回 null。 */
  const resolveProjectForRequest = (
    request: FastifyRequest,
  ): { actor: ProjectActor; project: ReturnType<ProjectStore['ensureDefault']> } | null => {
    const actor = resolveProjectActor(request);
    if (!actor) return null;
    const query = request.query as { project?: string } | undefined;
    const header = request.headers['x-netdebug-project'];
    const raw = typeof header === 'string' && header.trim() ? header.trim() : query?.project?.trim();
    if (raw) {
      const project = projectStore.get(actor.ownerId, raw);
      return project ? { actor, project } : null;
    }
    return { actor, project: ensureDefaultProject(actor.ownerId, actor.defaultProjectId) };
  };

  /**
   * 把请求解析到当前项目的工作区：cookie 会话或 API 令牌；支持 X-NetDebug-Project / ?project=。
   * 失败返回 null。
   */
  const resolveWorkspaceForRequest = (request: FastifyRequest): ResolvedConnection | null => {
    const resolvedProject = resolveProjectForRequest(request);
    if (!resolvedProject) return null;
    try {
      return {
        workspace: workspaceForProject(resolvedProject.actor, resolvedProject.project),
        sessionId: request.cookies[SESSION_COOKIE] ?? '',
        projectId: resolvedProject.project.id,
      };
    } catch {
      return null;
    }
  };

  registerProjectRoutes(app, {
    projects: projectStore,
    targets: targetStore,
    agentsStore: agentStore,
    agentHub,
    compareRuns: compareStore,
    manager,
    audit,
    ...(clientTls ? { clientTls } : {}),
    maxMessageBytes: config.maxMessageBytes,
    resolveActor: resolveProjectActor,
    workspaceForProject,
  });

  registerMcpRoutes(app, {
    projects: projectStore,
    targets: targetStore,
    agentsStore: agentStore,
    agentHub,
    compareRuns: compareStore,
    manager,
    scenarios,
    historyStore,
    audit,
    hub,
    ...(clientTls ? { clientTls } : {}),
    maxMessageBytes: config.maxMessageBytes,
    publicHost: config.publicHost,
    instanceId: INSTANCE_ID,
    resolveTokenUser,
    limitsFor,
  });

  if (accountsEnabled && users && sessions && audit && rules && pathTokens) {
    registerAdminRoutes(app, {
      users,
      sessions,
      audit,
      rules,
      pathTokens,
      manager,
      hub,
      resolveUser: resolveCookieUser,
    });
  }

  const ipLimiter = new LoginRateLimiter(20, 60_000, 10 * 60_000);
  const accountLimiter = new LoginRateLimiter(5, 60_000, 10 * 60_000);

  function setSessionCookie(reply: { setCookie: (n: string, v: string, o: object) => void }, id: string) {
    reply.setCookie(SESSION_COOKIE, id, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: config.cookieSecure,
      maxAge: Math.floor(config.sessionTtlMs / 1000),
    });
  }

  /** 单口令登录：验全局密码，建一个无主会话；规则按浏览器偏好 id 持久化。 */
  async function loginWithPassword(ip: string, password: string, prefsId: string) {
    if (!(await verifyPasswordAsync(password, config.passwordHash))) {
      return { ok: false as const, status: 401, error: '密码错误', lockKey: ip };
    }
    const workspace = manager.create(ip, null, `pw:${prefsId}`);
    return { ok: true as const, workspace, sessionId: workspace.id };
  }

  /** 账号登录：验用户密码，落库会话，并确保内存工作区存在。 */
  async function loginWithAccount(
    ip: string,
    userAgent: string,
    username: string,
    password: string,
    totpCode?: string,
  ) {
    const user = users!.findByUsername(username);
    const wrong = { ok: false as const, status: 401, error: '用户名或密码错误', lockKey: username };

    if (!user) {
      // 用户不存在也走一次完整成本的哈希校验，避免用响应时间探测账号是否存在
      await verifyPasswordAsync(password, dummyPasswordHash);
      return wrong;
    }
    if (user.disabled) {
      return { ok: false as const, status: 403, error: '账号已被禁用', lockKey: username };
    }
    if (!(await verifyPasswordAsync(password, user.passwordHash))) return wrong;

    if (user.totpEnabled) {
      const code = totpCode?.trim() ?? '';
      if (!code) {
        // 密码正确但尚未输入动态码：提示前端进入第二步，不计入失败次数
        return {
          ok: false as const,
          status: 401,
          error: '该账号已启用两步验证，请输入 6 位动态验证码',
          requireTotp: true,
          lockKey: username,
        };
      }
      if (!user.totpSecret || !verifyTotpCode(user.totpSecret, code)) {
        return { ok: false as const, status: 401, error: '两步验证码不正确', lockKey: username };
      }
    }

    const record = sessions!.create({
      userId: user.id,
      ttlMs: config.sessionTtlMs,
      ip,
      userAgent,
    });
    // 工作区按 **用户** 共享：同一账号的多个浏览器复用同一套端口。
    // 注意 cookie 里放的必须是数据库会话 id，而不是工作区 id（后者等于 userId）。
    const workspace = manager.ensureWorkspace(user.id, ip, user.id);
    users!.touchLogin(user.id);
    audit?.record(user.id, 'login', { ip, userAgent, sessionId: record.id });
    return { ok: true as const, workspace, sessionId: record.id, user };
  }

  app.post('/api/login', async (request, reply) => {
    const ip = request.ip;
    const ipLock = ipLimiter.lockedFor(ip);
    if (ipLock > 0) {
      return reply
        .code(429)
        .send({ ok: false, error: `尝试过于频繁，请 ${Math.ceil(ipLock / 1000)} 秒后再试` });
    }

    const parsed = loginBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: '请求格式错误' });
    }

    const { password } = parsed.data;
    const username = parsed.data.username?.trim() ?? '';
    // both 模式下带了用户名就按账号走，否则按单口令走
    const useAccount = accountsEnabled && (config.authMode === 'accounts' || username.length > 0);

    if (useAccount && username.length === 0) {
      return reply.code(400).send({ ok: false, error: '请输入用户名' });
    }

    if (useAccount) {
      const accountLock = accountLimiter.lockedFor(username);
      if (accountLock > 0) {
        return reply
          .code(429)
          .send({ ok: false, error: `该账号尝试过于频繁，请 ${Math.ceil(accountLock / 1000)} 秒后再试` });
      }
    }

    const existingPrefs = request.cookies[PREFS_COOKIE];
    const prefsId =
      existingPrefs && /^[a-f0-9]{32}$/.test(existingPrefs)
        ? existingPrefs
        : randomBytes(16).toString('hex');

    let result;
    try {
      result = useAccount
        ? await loginWithAccount(
            ip,
            request.headers['user-agent'] ?? '',
            username,
            password,
            parsed.data.totpCode,
          )
        : await loginWithPassword(ip, password, prefsId);
    } catch (err) {
      const message = err instanceof Error ? err.message : '会话创建失败';
      return reply.code(429).send({ ok: false, error: message });
    }

    if (!result.ok) {
      // 启用两步验证的账号：密码已通过但缺少动态码时只提示输入验证码，不计失败次数
      if ('requireTotp' in result && result.requireTotp) {
        return reply.code(401).send({ ok: false, error: result.error, requireTotp: true });
      }
      // 账号登录也要计入 IP 维度：只按用户名限流的话，
      // 攻击者换用户名就能无限尝试，而每次尝试都会跑一次 scrypt（阻塞事件循环）。
      const ipLocked = ipLimiter.recordFailure(ip);
      const accountLocked = useAccount ? accountLimiter.recordFailure(username) : false;
      if (useAccount && audit && username) audit.record(null, 'login.failed', { username, ip });
      return reply.code(ipLocked || accountLocked ? 429 : result.status).send({
        ok: false,
        error: accountLocked
          ? '失败次数过多，账号已锁定 10 分钟'
          : ipLocked
            ? '失败次数过多，该来源已锁定 10 分钟'
            : result.error,
      });
    }

    ipLimiter.recordSuccess(ip);
    if (useAccount) accountLimiter.recordSuccess(username);
    setSessionCookie(reply, result.sessionId);
    if (!useAccount) {
      // 浏览器偏好 cookie 独立于登录会话：退出登录后再次登录仍能恢复该浏览器保存的规则
      reply.setCookie(PREFS_COOKIE, prefsId, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        secure: config.cookieSecure,
        maxAge: 365 * 24 * 3600,
      });
    }
    const resultUser =
      'user' in result ? (result as { user?: UserRecord }).user : undefined;
    return reply.send({
      ok: true,
      sessionId: result.sessionId,
      workspaceId: result.workspace.id,
      ...(useAccount && resultUser
        ? {
            user: {
              id: resultUser.id,
              username: resultUser.username,
              role: resultUser.role,
            },
          }
        : {}),
    });
  });

  app.post('/api/logout', async (request, reply) => {
    const sessionId = request.cookies[SESSION_COOKIE];
    if (sessionId) {
      const found = findConnection(sessionId);
      if (found) {
        audit?.record(found.workspace.userId, 'logout', { sessionId });
        // 只关掉当前这个浏览器的连接，同工作区的其他标签页不受影响
        hub.closeSessionSockets(sessionId);
        sessions?.delete(sessionId);
        if (!hub.hasSockets(found.workspace.id)) {
          await manager.destroy(found.workspace);
        }
      } else {
        sessions?.delete(sessionId);
      }
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.send({ ok: true });
  });

  app.get('/api/me', async (request, reply) => {
    // API 令牌调用 /api/me：返回用户信息但不创建/返回浏览器会话
    const tokenUser = resolveTokenUser(request);
    if (tokenUser) {
      const defaultProject = ensureDefaultProject(tokenUser.id, tokenUser.id);
      const workspace =
        manager.get(tokenUser.id) ?? manager.ensureWorkspace(defaultProject.id, request.ip, tokenUser.id);
      const endpoints: Partial<Record<Protocol, EndpointInfo>> = {};
      if (workspace) {
        for (const [protocol, info] of workspace.endpoints) endpoints[protocol] = info;
      }
      return reply.send({
        ok: true,
        authenticated: true,
        sessionId: null,
        workspaceId: workspace.id,
        projectId: defaultProject.id,
        defaultProjectId: defaultProject.id,
        projects: projectStore.list(tokenUser.id),
        authMode: config.authMode,
        user: { id: tokenUser.id, username: tokenUser.username, role: tokenUser.role },
        endpoints,
        publicHost: config.publicHost,
        limits: effectiveLimits(workspace),
        sessionsFromIp: manager.countByIp(request.ip),
        serverTime: Date.now(),
        tokenAuth: true,
      });
    }
    const sessionId = request.cookies[SESSION_COOKIE];
    if (!sessionId) {
      return reply.code(401).send({ ok: false, authenticated: false, authMode: config.authMode });
    }
    const resolved = resolveConnection(sessionId, request.ip);
    if (!resolved) {
      return reply.code(401).send({ ok: false, authenticated: false, authMode: config.authMode });
    }
    const session = resolved.workspace;

    // 多账号模式下滚动续期：库里的会话和浏览器 cookie 都要往后推，
    // 否则 cookie 固定在登录时的那一刻，活跃用户也会到期被踢。
    if (sessions) {
      sessions.touch(sessionId, config.sessionTtlMs);
      setSessionCookie(reply, sessionId);
    }

    const user: UserRecord | null =
      session.userId && users ? users.findById(session.userId) : null;
    if (session.userId && !user) {
      return reply.code(401).send({ ok: false, authenticated: false, authMode: config.authMode });
    }

    const ownerId = user ? user.id : `pw:${sessionId}`;
    const ownerDefaultId = user ? user.id : sessionId;
    const defaultProject = ensureDefaultProject(ownerId, ownerDefaultId);
    const endpoints: Partial<Record<Protocol, EndpointInfo>> = {};
    for (const [protocol, info] of session.endpoints) endpoints[protocol] = info;
    return reply.send({
      ok: true,
      authenticated: true,
      sessionId,
      workspaceId: session.id,
      projectId: resolved.projectId ?? defaultProject.id,
      defaultProjectId: defaultProject.id,
      projects: projectStore.list(ownerId),
      authMode: config.authMode,
      user: user ? { id: user.id, username: user.username, role: user.role } : null,
      endpoints,
      publicHost: config.publicHost,
      limits: effectiveLimits(session),
      /** 当前 IP 已占用的会话数，页面和自动化测试可据此判断剩余配额。 */
      sessionsFromIp: manager.countByIp(session.ip),
      serverTime: Date.now(),
    });
  });

  /** 账号自助改密：校验旧密码，成功后保留当前窗口、踢掉该账号的其它会话。 */
  app.post('/api/account/password', async (request, reply) => {
    if (!accountsEnabled || !users || !sessions) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持修改密码' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });

    const lock = accountLimiter.lockedFor(user.username);
    if (lock > 0) {
      return reply
        .code(429)
        .send({ ok: false, error: `尝试过于频繁，请 ${Math.ceil(lock / 1000)} 秒后再试` });
    }

    const parsed = changePasswordBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.issues[0]?.message ?? '参数错误' });
    }
    const { currentPassword, newPassword } = parsed.data;
    if (!(await verifyPasswordAsync(currentPassword, user.passwordHash))) {
      const locked = accountLimiter.recordFailure(user.username);
      return reply
        .code(locked ? 429 : 401)
        .send({ ok: false, error: locked ? '失败次数过多，账号已锁定 10 分钟' : '当前密码不正确' });
    }
    accountLimiter.recordSuccess(user.username);

    users.update(user.id, { passwordHash: hashPassword(newPassword) });

    const sessionId = request.cookies[SESSION_COOKIE] ?? '';
    // 其它浏览器会话立即失效，当前窗口不受影响
    sessions.deleteByUserExcept(user.id, sessionId);
    hub.closeOtherSessionSockets(user.id, sessionId);
    audit?.record(user.id, 'account.password.change', { username: user.username });
    return reply.send({ ok: true });
  });

  /** 自动化场景：在当前登录用户的工作区上顺序执行步骤，供页面与 CI 调用。 */
  app.post('/api/scenarios/run', async (request, reply) => {
    const resolved = resolveWorkspaceForRequest(request);
    if (!resolved) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });

    const parsed = scenarioRunBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      });
    }

    try {
      const result = await scenarios.run(resolved.workspace, parsed.data.steps);
      audit?.record(resolved.workspace.userId ?? null, 'scenario.run', {
        steps: parsed.data.steps.length,
        ok: result.ok,
        elapsedMs: result.elapsedMs,
      });
      return reply.send({ ok: true, result });
    } catch (err) {
      if (err instanceof ScenarioBusyError) {
        return reply.code(409).send({ ok: false, error: err.message });
      }
      return reply
        .code(500)
        .send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  /** 账号级保存的客户端探测请求预设：列表 / 新建 / 更新 / 删除。 */
  app.get('/api/client/presets', async (request, reply) => {
    if (!accountsEnabled || !clientPresetStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持保存请求预设（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    return reply.send({ ok: true, presets: clientPresetStore.list(user.id) });
  });

  app.post('/api/client/presets', async (request, reply) => {
    if (!accountsEnabled || !clientPresetStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持保存请求预设（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const parsed = clientPresetSaveBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: parsed.error.issues.map((issue) => issue.message).join('; '),
      });
    }
    const preset = clientPresetStore.create(user.id, {
      name: parsed.data.name,
      request: parsed.data.request,
    });
    return reply.code(201).send({ ok: true, preset });
  });

  app.put('/api/client/presets/:id', async (request, reply) => {
    if (!accountsEnabled || !clientPresetStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持保存请求预设（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const { id } = request.params as { id: string };
    const parsed = clientPresetSaveBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: parsed.error.issues.map((issue) => issue.message).join('; '),
      });
    }
    const updated = clientPresetStore.update(user.id, id, {
      name: parsed.data.name,
      request: parsed.data.request,
    });
    if (!updated) return reply.code(404).send({ ok: false, error: '请求预设不存在' });
    return reply.send({ ok: true, preset: updated });
  });

  app.delete('/api/client/presets/:id', async (request, reply) => {
    if (!accountsEnabled || !clientPresetStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持保存请求预设（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const { id } = request.params as { id: string };
    if (!clientPresetStore.delete(user.id, id)) {
      return reply.code(404).send({ ok: false, error: '请求预设不存在' });
    }
    return reply.send({ ok: true });
  });

  const activeProbes = new Map<string, number>();

  /** 客户端模式：平台主动外连目标设备或服务，结果与报文写入当前工作区日志。 */
  app.post('/api/client/request', async (request, reply) => {
    const resolved = resolveWorkspaceForRequest(request);
    if (!resolved) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });

    const parsed = clientProbeBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      });
    }

    const workspaceId = resolved.workspace.id;
    const active = activeProbes.get(workspaceId) ?? 0;
    if (active >= 5) {
      return reply
        .code(429)
        .send({ ok: false, error: '同一工作区最多同时运行 5 个客户端探测，请等待当前请求完成' });
    }
    activeProbes.set(workspaceId, active + 1);
    try {
      const result = await runClientProbe(manager, resolved.workspace, parsed.data, {
        maxMessageBytes: config.maxMessageBytes,
        ...(clientTls ? { clientTls } : {}),
      });
      return reply.send({ ok: true, result });
    } catch (err) {
      return reply
        .code(500)
        .send({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      const remaining = (activeProbes.get(workspaceId) ?? 1) - 1;
      if (remaining <= 0) activeProbes.delete(workspaceId);
      else activeProbes.set(workspaceId, remaining);
    }
  });

  /** TOTP 两步验证：状态 / 生成新密钥 / 启用 / 关闭（仅账号模式）。 */
  app.get('/api/account/totp', async (request, reply) => {
    if (!accountsEnabled || !users) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持两步验证' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    return reply.send({ ok: true, enabled: user.totpEnabled });
  });

  app.post('/api/account/totp/setup', async (request, reply) => {
    if (!accountsEnabled || !users) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持两步验证' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const secret = generateTotpSecret(20);
    const issuer = 'NetDebug';
    return reply.send({
      ok: true,
      secret,
      issuer,
      account: user.username,
      otpauthUrl: buildOtpauthUrl(issuer, user.username, secret),
    });
  });

  app.post('/api/account/totp/enable', async (request, reply) => {
    if (!accountsEnabled || !users) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持两步验证' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const parsed = totpEnableBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.issues[0]?.message ?? '参数错误' });
    }
    if (!verifyTotpCode(parsed.data.secret, parsed.data.code)) {
      return reply.code(400).send({ ok: false, error: '验证码不正确，请确认认证器时间同步后重试' });
    }
    users.update(user.id, { totpSecret: parsed.data.secret, totpEnabled: true });
    audit?.record(user.id, 'account.totp.enable', { username: user.username });
    return reply.send({ ok: true, enabled: true });
  });

  app.post('/api/account/totp/disable', async (request, reply) => {
    if (!accountsEnabled || !users) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持两步验证' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const lock = accountLimiter.lockedFor(user.username);
    if (lock > 0) {
      return reply
        .code(429)
        .send({ ok: false, error: `尝试过于频繁，请 ${Math.ceil(lock / 1000)} 秒后再试` });
    }
    const parsed = totpDisableBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.issues[0]?.message ?? '参数错误' });
    }
    if (!(await verifyPasswordAsync(parsed.data.password, user.passwordHash))) {
      const locked = accountLimiter.recordFailure(user.username);
      return reply
        .code(locked ? 429 : 401)
        .send({ ok: false, error: locked ? '失败次数过多，账号已锁定 10 分钟' : '密码不正确' });
    }
    if (!user.totpEnabled || !user.totpSecret) {
      return reply.code(400).send({ ok: false, error: '两步验证尚未启用' });
    }
    if (!verifyTotpCode(user.totpSecret, parsed.data.code)) {
      const locked = accountLimiter.recordFailure(user.username);
      return reply
        .code(locked ? 429 : 400)
        .send({ ok: false, error: locked ? '失败次数过多，账号已锁定 10 分钟' : '两步验证码不正确' });
    }
    accountLimiter.recordSuccess(user.username);
    users.update(user.id, { totpSecret: null, totpEnabled: false });
    audit?.record(user.id, 'account.totp.disable', { username: user.username });
    return reply.send({ ok: true, enabled: false });
  });

  /** 账号安全：查看当前账号的登录设备会话，并支持撤销其他会话。 */
  app.get('/api/account/sessions', async (request, reply) => {
    if (!accountsEnabled || !sessions || !users) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持登录设备管理' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const currentSessionId = request.cookies[SESSION_COOKIE] ?? '';
    const list: AccountSessionDto[] = sessions
      .listByUser(user.id)
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((record) => ({
        id: record.id,
        current: record.id === currentSessionId,
        createdAt: record.createdAt,
        lastSeen: record.lastSeen,
        expiresAt: record.expiresAt,
        ip: record.ip,
        userAgent: record.userAgent,
      }));
    const body: AccountSessionsResponse = { ok: true, sessions: list };
    return reply.send(body);
  });

  app.delete('/api/account/sessions/:id', async (request, reply) => {
    if (!accountsEnabled || !sessions || !users) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持登录设备管理' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const { id } = request.params as { id: string };
    const currentSessionId = request.cookies[SESSION_COOKIE] ?? '';
    if (!id) return reply.code(400).send({ ok: false, error: '缺少会话标识' });
    if (id === currentSessionId) {
      return reply
        .code(400)
        .send({ ok: false, error: '不能在登录设备中撤销当前会话，请使用退出登录' });
    }
    const target = sessions.get(id);
    if (!target || target.userId !== user.id) {
      return reply.code(404).send({ ok: false, error: '会话不存在或已失效' });
    }
    sessions.delete(id);
    hub.closeSessionSockets(id);
    audit?.record(user.id, 'account.session.revoke', { sessionId: id });
    return reply.send({ ok: true });
  });

  app.post('/api/account/sessions/revoke-others', async (request, reply) => {
    if (!accountsEnabled || !sessions || !users) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持登录设备管理' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const currentSessionId = request.cookies[SESSION_COOKIE] ?? '';
    const others = sessions.listByUser(user.id).filter((record) => record.id !== currentSessionId);
    sessions.deleteByUserExcept(user.id, currentSessionId);
    hub.closeOtherSessionSockets(user.id, currentSessionId);
    if (others.length > 0) {
      audit?.record(user.id, 'account.session.revoke', {
        revokeOthers: true,
        count: others.length,
      });
    }
    return reply.send({ ok: true, revoked: others.length });
  });

  /** 账号级 API 令牌：列表 / 新建（明文仅返回一次）/ 吊销（仅浏览器 cookie 会话可管理）。 */
  app.get('/api/account/tokens', async (request, reply) => {
    if (!accountsEnabled || !apiTokens) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持 API 令牌（需要账号模式）' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    return reply.send({ ok: true, tokens: apiTokens.list(user.id) });
  });

  app.post('/api/account/tokens', async (request, reply) => {
    if (!accountsEnabled || !apiTokens) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持 API 令牌（需要账号模式）' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const parsed = apiTokenCreateBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: parsed.error.issues.map((issue) => issue.message).join('; '),
      });
    }
    if (apiTokens.countByUser(user.id) >= 20) {
      return reply.code(400).send({ ok: false, error: '每个账号最多保存 20 个 API 令牌，请先吊销不用的令牌' });
    }
    const created = apiTokens.create(user.id, {
      name: parsed.data.name,
      ...(parsed.data.expiresInDays !== undefined ? { expiresInDays: parsed.data.expiresInDays } : {}),
    });
    audit?.record(user.id, 'account.token.create', {
      tokenId: created.record.id,
      name: created.record.name,
      expiresAt: created.record.expiresAt,
    });
    return reply.code(201).send({ ok: true, token: created.token, record: created.record });
  });

  app.delete('/api/account/tokens/:id', async (request, reply) => {
    if (!accountsEnabled || !apiTokens) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持 API 令牌（需要账号模式）' });
    }
    const user = resolveCookieUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const { id } = request.params as { id: string };
    if (!apiTokens.revoke(user.id, id)) {
      return reply.code(404).send({ ok: false, error: 'API 令牌不存在或已吊销' });
    }
    audit?.record(user.id, 'account.token.revoke', { tokenId: id });
    return reply.send({ ok: true });
  });

  /** 账号级保存的自动化场景脚本：列表 / 新建 / 更新 / 删除。 */
  app.get('/api/scenarios', async (request, reply) => {
    if (!accountsEnabled || !scenarioStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持保存场景（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    return reply.send({ ok: true, scenarios: scenarioStore.list(user.id) });
  });

  app.post('/api/scenarios', async (request, reply) => {
    if (!accountsEnabled || !scenarioStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持保存场景（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const parsed = scenarioSaveBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: parsed.error.issues.map((issue) => issue.message).join('; '),
      });
    }
    const scenario = scenarioStore.create(user.id, {
      name: parsed.data.name,
      steps: parsed.data.steps,
    });
    return reply.code(201).send({ ok: true, scenario });
  });

  app.put('/api/scenarios/:id', async (request, reply) => {
    if (!accountsEnabled || !scenarioStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持保存场景（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const { id } = request.params as { id: string };
    const parsed = scenarioSaveBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: parsed.error.issues.map((issue) => issue.message).join('; '),
      });
    }
    const updated = scenarioStore.update(user.id, id, {
      name: parsed.data.name,
      steps: parsed.data.steps,
    });
    if (!updated) return reply.code(404).send({ ok: false, error: '场景脚本不存在' });
    return reply.send({ ok: true, scenario: updated });
  });

  app.delete('/api/scenarios/:id', async (request, reply) => {
    if (!accountsEnabled || !scenarioStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持保存场景（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const { id } = request.params as { id: string };
    if (!scenarioStore.delete(user.id, id)) {
      return reply.code(404).send({ ok: false, error: '场景脚本不存在' });
    }
    return reply.send({ ok: true });
  });

  /** 事件历史搜索（仅 accounts/both 模式且有登录账号时可用，仅返回当前账号自己的历史）。 */
  app.get('/api/history', async (request, reply) => {
    if (!accountsEnabled || !historyStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持事件历史（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const query = request.query as Record<string, string | undefined>;
    if (query.protocol && !isProtocol(query.protocol)) {
      return reply.code(400).send({ ok: false, error: 'protocol 参数不合法' });
    }
    if (query.dir && !['in', 'out', 'sys'].includes(query.dir)) {
      return reply.code(400).send({ ok: false, error: 'dir 参数不合法' });
    }
    const from = query.from !== undefined && query.from !== '' ? Number(query.from) : undefined;
    const to = query.to !== undefined && query.to !== '' ? Number(query.to) : undefined;
    const limit = Math.min(200, Math.max(1, Math.floor(Number(query.limit ?? 50) || 50)));
    const offset = Math.max(0, Math.floor(Number(query.offset ?? 0) || 0));
    const protocol = query.protocol && isProtocol(query.protocol) ? query.protocol : undefined;
    const dir =
      query.dir === 'in' || query.dir === 'out' || query.dir === 'sys' ? query.dir : undefined;
    const result = historyStore.search(user.id, {
      ...(query.q ? { q: query.q } : {}),
      ...(protocol ? { protocol } : {}),
      ...(dir ? { dir } : {}),
      ...(from !== undefined && Number.isFinite(from) ? { from } : {}),
      ...(to !== undefined && Number.isFinite(to) ? { to } : {}),
      limit,
      offset,
    });
    const body: HistorySearchResponse = {
      ok: true,
      entries: result.entries,
      total: result.total,
      limit,
      offset,
    };
    return reply.send(body);
  });

  app.get('/api/history/export', async (request, reply) => {
    if (!accountsEnabled || !historyStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持事件历史（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const query = request.query as Record<string, string | undefined>;
    if (query.protocol && !isProtocol(query.protocol)) {
      return reply.code(400).send({ ok: false, error: 'protocol 参数不合法' });
    }
    if (query.dir && !['in', 'out', 'sys'].includes(query.dir)) {
      return reply.code(400).send({ ok: false, error: 'dir 参数不合法' });
    }
    const from = query.from !== undefined && query.from !== '' ? Number(query.from) : undefined;
    const to = query.to !== undefined && query.to !== '' ? Number(query.to) : undefined;
    const protocol = query.protocol && isProtocol(query.protocol) ? query.protocol : undefined;
    const dir =
      query.dir === 'in' || query.dir === 'out' || query.dir === 'sys' ? query.dir : undefined;
    const entries = historyStore.exportEntries(
      user.id,
      {
        ...(query.q ? { q: query.q } : {}),
        ...(protocol ? { protocol } : {}),
        ...(dir ? { dir } : {}),
        ...(from !== undefined && Number.isFinite(from) ? { from } : {}),
        ...(to !== undefined && Number.isFinite(to) ? { to } : {}),
      },
      10_000,
    );
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    if (query.format === 'jsonl') {
      reply
        .header('Content-Disposition', `attachment; filename="history-${stamp}.jsonl"`)
        .type('application/x-ndjson; charset=utf-8');
      return reply.send(`${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`);
    }
    const csvCell = (value: string | number | boolean | null): string => {
      const text = value === null ? '' : String(value);
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const lines = [
      'id,seq,ts,time,protocol,dir,peer,connId,topic,note,bytes,truncated,text,hex',
    ];
    for (const entry of entries) {
      lines.push(
        [
          entry.id,
          entry.seq,
          entry.ts,
          new Date(entry.ts).toISOString(),
          entry.protocol,
          entry.dir,
          entry.peer,
          entry.connId,
          entry.topic,
          entry.note,
          entry.bytes,
          entry.truncated,
          entry.text,
          entry.hex,
        ]
          .map(csvCell)
          .join(','),
      );
    }
    reply
      .header('Content-Disposition', `attachment; filename="history-${stamp}.csv"`)
      .type('text/csv; charset=utf-8');
    return reply.send(`\uFEFF${lines.join('\n')}\n`);
  });

  app.delete('/api/history', async (request, reply) => {
    if (!accountsEnabled || !historyStore) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持事件历史（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    // 先把队列中的新事件写入后再清空，避免清空后旧队列继续写回来
    historyRecorder?.flush();
    historyStore.clear(user.id);
    return reply.send({ ok: true });
  });

  /** 账号级 Webhook 通知配置（仅 accounts/both 模式且有登录账号时可用）。 */
  app.get('/api/notifications', async (request, reply) => {
    if (!notificationSettings) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持通知设置（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    return reply.send({ ok: true, config: toNotificationDto(notificationSettings.get(user.id)) });
  });

  app.put('/api/notifications', async (request, reply) => {
    if (!notificationSettings) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持通知设置（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });

    const parsed = notificationSaveBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        error: parsed.error.issues.map((issue) => issue.message).join('; '),
      });
    }
    const data = parsed.data;
    const saved = notificationSettings.save(user.id, {
      webhookUrl: data.webhookUrl.trim(),
      ...(data.secret !== undefined ? { secret: data.secret } : {}),
      enabled: data.enabled,
      deviceOnline: data.events.deviceOnline,
      deviceOffline: data.events.deviceOffline,
      keyword: data.events.keyword.trim(),
    });
    return reply.send({ ok: true, config: toNotificationDto(saved) });
  });

  app.post('/api/notifications/test', async (request, reply) => {
    if (!notificationSettings || !notifier) {
      return reply.code(400).send({ ok: false, error: '当前认证模式不支持通知设置（需要账号模式）' });
    }
    const user = resolveUser(request);
    if (!user) return reply.code(401).send({ ok: false, error: '未登录或会话已失效' });
    const sessionId = request.cookies[SESSION_COOKIE];
    const resolved = sessionId ? resolveConnection(sessionId, request.ip) : null;
    const result = await notifier.test(user.id, resolved?.workspace.id ?? user.id);
    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error ?? '测试通知发送失败' });
    }
    return reply.send({
      ok: true,
      status: result.status ?? 200,
      config: toNotificationDto(notificationSettings.get(user.id)),
    });
  });

  app.get('/api/health', async () => {
    const memory = process.memoryUsage();
    const udpFree = manager.udpPool.available;
    const tcpFree = manager.tcpPool.available;
    const warnings: string[] = [];
    const logUsage = manager.logUsage();
    const stats = manager.stats();
    if (udpFree <= 2) warnings.push(`UDP 端口池即将耗尽（剩 ${udpFree} 个）`);
    if (tcpFree <= 8) warnings.push(`TCP 端口池即将耗尽（剩 ${tcpFree} 个）`);
    if (manager.sessionCount >= config.maxSessions) warnings.push('会话数已达上限');
    if (!tls) warnings.push('TLS 证书未加载，HTTPS / WSS / MQTTS 调试端点不可用');
    const tlsDaysLeft = tls ? Math.floor((tls.expiresAt - Date.now()) / 86_400_000) : null;
    if (tls && tlsDaysLeft !== null && tlsDaysLeft < 30) {
      warnings.push(
        tlsDaysLeft < 0
          ? '调试端点 TLS 证书已过期'
          : `调试端点 TLS 证书将在 ${tlsDaysLeft} 天内到期`,
      );
    }
    if (memory.rss > 1_000_000_000) warnings.push('进程内存超过 1GB');
    if (logUsage.bytes > 512 * 1024 * 1024) {
      warnings.push(`报文缓冲占用超过 512MB（${logUsage.events} 条）`);
    }

    return {
      ok: warnings.length === 0,
      instanceId: INSTANCE_ID,
      uptimeSeconds: Math.round(process.uptime()),
      sessions: manager.sessionCount,
      limits: {
        maxSessions: config.maxSessions,
        maxSessionsPerIp: config.maxSessionsPerIp,
        maxMessageBytes: config.maxMessageBytes,
        maxMessagesPerSecond: config.maxMessagesPerSecond,
        httpTimeoutMs: config.httpTimeoutMs,
    maxPortsPerUser: config.maxPortsPerUser,
    maxSocketsPerUser: config.maxSocketsPerUser,
      },
      pools: {
        udp: { base: config.udpPoolBase, size: config.udpPoolSize, inUse: manager.udpPool.inUse, available: udpFree },
        tcp: { base: config.tcpPoolBase, size: config.tcpPoolSize, inUse: manager.tcpPool.inUse, available: tcpFree },
      },
      memory: {
        rssMb: Math.round(memory.rss / 1024 / 1024),
        heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
      },
      logs: {
        events: logUsage.events,
        mb: Math.round((logUsage.bytes / 1024 / 1024) * 10) / 10,
      },
      // 各协议已分配端点数与当前活跃连接数，便于排查容量与异常占用
      endpoints: stats.endpoints,
      connections: stats.connections,
      tls: {
        // 客户端 TLS 握手失败的累计次数：配合「试一次后看是否 +1」
        // 可以判断 ClientHello 有没有到达服务端
        handshakeErrors: manager.tlsHandshakeErrors,
        source: tls?.source ?? null,
        subject: tls?.subject ?? null,
        expiresAt: tls ? new Date(tls.expiresAt).toISOString() : null,
        daysLeft: tlsDaysLeft,
        clientCertRequired: requireClientCert,
      },
      warnings,
    };
  });

  if (existsSync(config.webDist)) {
    await app.register(fastifyStatic, { root: config.webDist, prefix: '/' });
  } else {
    app.get('/', async (_request, reply) =>
      reply
        .type('text/plain; charset=utf-8')
        .send('前端尚未构建。请先执行：pnpm --filter @protobench/web build'),
    );
  }

  // 单个会话的 Promise 失败不应该拖垮整个服务
  process.on('unhandledRejection', (reason) => {
    app.log.error({ reason: reason instanceof Error ? reason.message : reason }, '未处理的 Promise 拒绝');
  });

  // 会话回收：每分钟扫一次空闲/超期会话。
  const sweeper = setInterval(() => {
    void manager
      .sweep(config.idleTtlMs, config.hardTtlMs, (id) => hub.hasSockets(id))
      .then((removed) => {
        if (removed.length > 0) app.log.info({ removed: removed.length }, '回收空闲会话');
      })
      .catch((err: Error) => app.log.error(err, '会话回收失败'));
    ipLimiter.sweep();
    accountLimiter.sweep();
    // 清掉过期的数据库会话与陈旧审计
    sessions?.purgeExpired();
    apiTokens?.purgeExpired();
    audit?.prune(90);
    try {
      rules?.prunePasswordProfiles(500);
    } catch (err) {
      app.log.warn({ error: err instanceof Error ? err.message : String(err) }, '清理单口令规则偏好失败');
    }

    // 端口池水位告警，方便提前扩容
    const udpFree = manager.udpPool.available;
    const tcpFree = manager.tcpPool.available;
    if (udpFree <= Math.max(2, config.udpPoolSize * 0.1)) {
      app.log.warn({ free: udpFree, size: config.udpPoolSize }, 'UDP 端口池余量不足 10%');
    }
    if (tcpFree <= Math.max(8, config.tcpPoolSize * 0.1)) {
      app.log.warn({ free: tcpFree, size: config.tcpPoolSize }, 'TCP 端口池余量不足 10%');
    }
  }, 60_000);
  sweeper.unref();

  let gateway: SharedGateway | null = null;
  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, '正在关闭');
    clearInterval(sweeper);
    if (tlsReloadTimer) clearInterval(tlsReloadTimer);
    // 兜底：清理卡住时 3 秒后强制退出，systemd 重启不应被残留连接无限拖延
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref();
    try {
      // 先关闭浏览器控制通道，避免 app.close 等待残留的 WebSocket 连接
      hub.closeAll();
      agentHub.closeAll();
      await gateway?.close();
      await app.close();
      historyRecorder?.close();
      await manager.destroyAll();
      db?.close();
    } catch (err) {
      app.log.error({ error: err instanceof Error ? err.message : String(err) }, '关闭过程出错');
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  if (tls) {
    app.log.info(
      {
        source: tls.source,
        subject: tls.subject,
        expiresAt: new Date(tls.expiresAt).toISOString(),
      },
      tls.source === 'file' ? 'HTTPS 调试端点使用外部证书' : 'HTTPS 调试端点使用自签证书',
    );
  } else {
    app.log.warn({ error: tlsError }, '未加载 TLS 证书，HTTPS 调试端点不可用');
  }
  if (clientCaError) {
    app.log.warn({ error: clientCaError }, '客户端证书 CA 文件加载失败，mTLS 不可用');
  } else if (config.tlsRequireClientCert && !clientCa) {
    app.log.warn('已设置 TLS_REQUIRE_CLIENT_CERT 但未配置 TLS_CLIENT_CA_FILE，已忽略客户端证书要求');
  } else if (requireClientCert) {
    app.log.info('调试端点已启用 mTLS：HTTPS / WSS / MQTTS 将要求客户端提供受信任证书');
  }

  try {
    gateway = await startSharedGateway(manager, config);
    if (gateway) {
      app.log.info(
        { host: gateway.host, port: gateway.port },
        '443 路径入口网关已启动（由 Caddy 将 /s/* 反代到此端口）',
      );
    }
  } catch (err) {
    app.log.error(
      { error: err instanceof Error ? err.message : String(err) },
      '443 路径入口网关启动失败，控制台与端口池模式不受影响',
    );
  }

  await app.listen({ port: config.httpPort, host: config.httpHost });

  app.log.info(
    {
      publicHost: config.publicHost,
      udpPool: `${config.udpPoolBase}-${config.udpPoolBase + config.udpPoolSize - 1}`,
      tcpPool: `${config.tcpPoolBase}-${config.tcpPoolBase + config.tcpPoolSize - 1}`,
      maxSessions: config.maxSessions,
      webDist: existsSync(config.webDist) ? config.webDist : '(未构建)',
    },
    '协议调试工作台已启动',
  );

  if (config.generatedPassword) {
    app.log.warn(
      { 访问密码: config.generatedPassword },
      '未配置 PASSWORD，已生成临时访问密码（重启后会变，请设置 PASSWORD 环境变量）',
    );
  }
}

main().catch((err) => {
  console.error('启动失败：', err);
  process.exit(1);
});
