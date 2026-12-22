import { randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword } from './auth.js';

export type AuthMode = 'password' | 'accounts' | 'both';

export interface AppConfig {
  /** 控制台 HTTP 监听端口（生产环境由 Caddy 反代）。 */
  httpPort: number;
  httpHost: string;
  /** 展示给用户的公网主机名，用于拼连接地址。 */
  publicHost: string;
  /** 协议端点监听地址；有 IPv6 网卡时默认 `::` 双栈，否则 `0.0.0.0` 仅 IPv4。 */
  bindHost: string;
  /** 443 路径 Token 网关监听地址与端口（只由 Caddy 本机反代访问；端口 <= 0 表示关闭）。 */
  sharedGatewayHost: string;
  sharedGatewayPort: number;
  /** 认证模式：单口令 / 多账号 / 两者都接受（迁移期）。 */
  authMode: AuthMode;
  /** SQLite 数据库文件；accounts 模式下必填。 */
  dbPath: string;
  /** 首次启动时用于创建管理员的账号密码（仅 accounts 模式且用户表为空时生效）。 */
  adminUser?: string;
  adminPassword?: string;
  /** scrypt 哈希后的访问密码（password 模式用）。 */
  passwordHash: string;
  /** cookie 是否加 Secure 标记（HTTPS 部署时开启）。 */
  cookieSecure: boolean;
  /** 是否信任反向代理传来的 X-Forwarded-For。直接暴露端口时应设为 false。 */
  trustProxy: boolean;
  /** HTTP 挂起请求的超时时间（毫秒）。 */
  httpTimeoutMs: number;
  /** HTTPS / WSS / MQTTS 调试端点证书；为空则用自签证书。 */
  tlsCertFile?: string;
  tlsKeyFile?: string;
  /** 客户端证书 CA 文件（PEM）；配置后可选择要求客户端提供证书（mTLS）。 */
  tlsClientCaFile?: string;
  /** 是否要求客户端证书（需要同时配置 TLS_CLIENT_CA_FILE，否则自动忽略）。 */
  tlsRequireClientCert: boolean;
  /** 客户端模式对外发起 TLS 连接时使用的客户端证书 / 私钥 / 自定义 CA。 */
  clientTlsCertFile?: string;
  clientTlsKeyFile?: string;
  clientTlsCaFile?: string;
  /** 自签证书的存放目录。 */
  tlsDir: string;
  /** 运行期证书热重载检查间隔（毫秒）；0 表示关闭。 */
  tlsReloadIntervalMs: number;
  /** 登录有效期。 */
  sessionTtlMs: number;
  /** 无活动回收时间。 */
  idleTtlMs: number;
  /** 强制回收时间。 */
  hardTtlMs: number;
  /** 控制通道断开后保留端口的宽限期。 */
  disconnectGraceMs: number;
  maxSessions: number;
  /** 单个 IP 最多同时持有的会话数。 */
  maxSessionsPerIp: number;
  maxMessageBytes: number;
  /** 每个来源每秒允许的报文数，超出丢弃。 */
  maxMessagesPerSecond: number;
  /** 每个工作区最多同时分配的端点（协议）数。 */
  maxPortsPerUser: number;
  /** 每个用户最多同时维持的浏览器连接数。 */
  maxSocketsPerUser: number;
  logCapacity: number;
  /** 每个协议日志缓冲的字节上限（MB）。 */
  logMaxBytes: number;
  udpPoolBase: number;
  udpPoolSize: number;
  /** TCP 系协议（tcp / http / ws / mqtt）共用的端口池。 */
  tcpPoolBase: number;
  tcpPoolSize: number;
  webDist: string;
  logLevel: string;
  /** 可选：设置后访问 /metrics 需要 Authorization: Bearer <token>。 */
  metricsToken?: string;
  /** 账号模式事件历史每个用户最多保留条数。 */
  historyMaxPerUser: number;
  /** 启动时若密码是随机生成的，这里带出来供打印。 */
  generatedPassword?: string;
}

/**
 * 自动选择端点监听地址：系统启用了 IPv6（存在 IPv6 网卡）时用 `::` 双栈，
 * 否则退回 `0.0.0.0`。避免在 IPv6 被禁用的主机上绑定 `::` 直接失败。
 */
function defaultBindHost(): string {
  try {
    for (const addresses of Object.values(networkInterfaces())) {
      for (const address of addresses ?? []) {
        if (address.family === 'IPv6') return '::';
      }
    }
  } catch {
    // 某些禁用了 IPv6 或受限的环境里 uv_interface_addresses 会直接报错，退回 IPv4
  }
  return '0.0.0.0';
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) throw new Error(`环境变量 ${name} 不是合法整数：${raw}`);
  return value;
}

function envBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const publicHost = env.PUBLIC_HOST ?? 'localhost';

  const rawMode = (env.AUTH_MODE ?? 'password').toLowerCase();
  const authMode: AuthMode =
    rawMode === 'accounts' || rawMode === 'both' ? rawMode : 'password';

  let passwordHash = env.PASSWORD_HASH ?? '';
  let generatedPassword: string | undefined;

  // accounts 模式下不依赖口令哈希，只有 password / both 才需要
  if (authMode !== 'accounts') {
    if (!passwordHash) {
      const plain = env.PASSWORD ?? '';
      if (plain.length > 0) {
        if (plain.length < 6) {
          throw new Error('PASSWORD 太短，至少 6 个字符');
        }
        passwordHash = hashPassword(plain);
      } else {
        // 没有配置密码时生成一个随机密码并打印，绝不留空口令。
        generatedPassword = randomBytes(9).toString('base64url');
        passwordHash = hashPassword(generatedPassword);
      }
    }
  }

  const dbPath =
    env.DB_PATH ?? fileURLToPath(new URL('../../../data/netdebug.db', import.meta.url));

  const reloadRaw = env.TLS_RELOAD_MINUTES;
  const tlsReloadMinutes = reloadRaw === undefined || reloadRaw === '' ? 60 : Number(reloadRaw);
  if (!Number.isFinite(tlsReloadMinutes) || tlsReloadMinutes < 0) {
    throw new Error(`环境变量 TLS_RELOAD_MINUTES 不是合法数字：${reloadRaw}`);
  }

  return {
    httpPort: envInt(env, 'HTTP_PORT', 8080),
    httpHost: env.HTTP_HOST ?? '0.0.0.0',
    publicHost,
    bindHost: env.BIND_HOST?.trim() || defaultBindHost(),
    sharedGatewayHost: env.SHARED_GATEWAY_HOST?.trim() || '127.0.0.1',
    sharedGatewayPort: envInt(env, 'SHARED_GATEWAY_PORT', 8082),
    authMode,
    dbPath,
    ...(env.ADMIN_USER ? { adminUser: env.ADMIN_USER } : {}),
    ...(env.ADMIN_PASSWORD ? { adminPassword: env.ADMIN_PASSWORD } : {}),
    passwordHash,
    cookieSecure: envBool(env, 'COOKIE_SECURE', false),
    trustProxy: envBool(env, 'TRUST_PROXY', true),
    httpTimeoutMs: envInt(env, 'HTTP_REQUEST_TIMEOUT', 30) * 1000,
    tlsCertFile: env.TLS_CERT_FILE?.trim() || undefined,
    tlsKeyFile: env.TLS_KEY_FILE?.trim() || undefined,
    tlsClientCaFile: env.TLS_CLIENT_CA_FILE?.trim() || undefined,
    tlsRequireClientCert: envBool(env, 'TLS_REQUIRE_CLIENT_CERT', false),
    clientTlsCertFile: env.CLIENT_TLS_CERT_FILE?.trim() || undefined,
    clientTlsKeyFile: env.CLIENT_TLS_KEY_FILE?.trim() || undefined,
    clientTlsCaFile: env.CLIENT_TLS_CA_FILE?.trim() || undefined,
    tlsDir: env.TLS_DIR?.trim() || path.join(path.dirname(dbPath), 'tls'),
    tlsReloadIntervalMs: Math.round(Math.max(0, tlsReloadMinutes) * 60_000),
    sessionTtlMs: envInt(env, 'SESSION_TTL_HOURS', 24 * 7) * 3600_000,
    idleTtlMs: envInt(env, 'IDLE_TTL_MINUTES', 30) * 60_000,
    hardTtlMs: envInt(env, 'HARD_TTL_HOURS', 24) * 3600_000,
    disconnectGraceMs: envInt(env, 'DISCONNECT_GRACE_MINUTES', 5) * 60_000,
    maxSessions: envInt(env, 'MAX_SESSIONS', 100),
    // 多账号模式下这里限制的是「同一 IP 的工作区数」，一个人开 2-3 个浏览器是常态，
    // 真正的防滥用靠每用户端口配额，这里放宽一些
    maxSessionsPerIp: envInt(env, 'MAX_SESSIONS_PER_IP', 10),
    maxMessageBytes: envInt(env, 'MAX_MESSAGE_BYTES', 1024 * 1024),
    maxMessagesPerSecond: envInt(env, 'MAX_MSG_PER_SECOND', 200),
    // 一个工作区最多 5 个端点：udp + tcp + http + ws + mqtt
    maxPortsPerUser: envInt(env, 'MAX_PORTS_PER_USER', 5),
    maxSocketsPerUser: envInt(env, 'MAX_SOCKETS_PER_USER', 10),
    logCapacity: envInt(env, 'LOG_CAPACITY', 2000),
    // 只限条数不够：单条最大 1MB，2000 条能吃掉 2GB
    logMaxBytes: envInt(env, 'LOG_MAX_MB', 16) * 1024 * 1024,
    udpPoolBase: envInt(env, 'UDP_POOL_BASE', 50000),
    udpPoolSize: envInt(env, 'UDP_POOL_SIZE', 32),
    tcpPoolBase: envInt(env, 'TCP_POOL_BASE', 50000),
    // 一个会话最多同时持有 tcp/http/ws/mqtt 四个 TCP 端点，
    // 池子要能覆盖 MAX_SESSIONS × 4，否则并发会话数会被端口数卡死
    tcpPoolSize: envInt(env, 'TCP_POOL_SIZE', 400),
    webDist:
      env.WEB_DIST ??
      fileURLToPath(new URL('../../../apps/web/dist', import.meta.url)),
    logLevel: env.LOG_LEVEL ?? 'info',
    ...(env.METRICS_TOKEN?.trim() ? { metricsToken: env.METRICS_TOKEN.trim() } : {}),
    historyMaxPerUser: envInt(env, 'HISTORY_MAX_PER_USER', 2000),
    ...(generatedPassword ? { generatedPassword } : {}),
  };
}
