import type { Protocol } from './protocols.js';
import type {
  ConnEvent,
  EndpointConfig,
  EndpointInfo,
  Limits,
  RuleSet,
  WireEvent,
} from './types.js';

/* ------------------------------------------------------------------ */
/* 浏览器 → 服务端（结构定义；校验 schema 见 @protobench/shared/schema）  */
/* ------------------------------------------------------------------ */

export interface AllocMessage {
  t: 'alloc';
  protocol: Protocol;
}

export interface ReleaseMessage {
  t: 'release';
  protocol: Protocol;
}

export interface SendMessage {
  t: 'send';
  protocol: Protocol;
  /** base64 编码的报文内容。 */
  dataB64: string;
  /** 定向到某个连接；省略则按引擎默认策略。 */
  connId?: string;
  /** 显式广播到所有连接。 */
  broadcast?: boolean;
  /**
   * 是否以二进制帧发送（仅 WebSocket 有意义）。
   * 省略时按二进制处理；ASCII 报文应为 false，用文本帧发送。
   */
  binary?: boolean;
  /** MQTT 发布主题。 */
  topic?: string;
  /** MQTT QoS，0 / 1。 */
  qos?: number;
  /** MQTT retain 标志。 */
  retain?: boolean;
}

export interface CloseMessage {
  t: 'close';
  protocol: Protocol;
  /** 省略表示断开全部连接。 */
  connId?: string;
  /** graceful 发送 FIN（默认），force 直接 RST。 */
  mode?: 'graceful' | 'force';
}

export interface ConfigMessage {
  t: 'config';
  protocol: Protocol;
  config: EndpointConfig;
}

export interface RulesMessage {
  t: 'rules';
  protocol: Protocol;
  rules: RuleSet;
}

export interface LogSubscribeMessage {
  t: 'log.subscribe';
  protocol?: Protocol;
  since?: number;
}

export interface PingMessage {
  t: 'ping';
  ts?: number;
}

export interface HttpRespondMessage {
  t: 'http.respond';
  reqId: string;
  status: number;
  headers?: Record<string, string>;
  /** 响应体；204 / 304 这类可以省略。 */
  bodyB64?: string;
}

export type C2SMessage =
  | AllocMessage
  | ReleaseMessage
  | SendMessage
  | CloseMessage
  | ConfigMessage
  | HttpRespondMessage
  | RulesMessage
  | LogSubscribeMessage
  | PingMessage;

/* ------------------------------------------------------------------ */
/* 服务端 → 浏览器                                                     */
/* ------------------------------------------------------------------ */

export interface WelcomeMessage {
  t: 'welcome';
  /** cookie 里的会话标识（一个浏览器一个）。 */
  sessionId: string;
  /** 工作区标识：多账号模式下同一用户的所有浏览器相同。 */
  workspaceId?: string;
  /** 归属用户；单口令模式下没有。 */
  userId?: string;
  endpoints: Partial<Record<Protocol, EndpointInfo>>;
  limits: Limits;
  /** 路径 Token 入口令牌（443 统一入口：https://host/s/<pathToken>、wss://host/s/<pathToken>）。 */
  pathToken?: string;
  /** 当前连接所属的调试项目 id（默认项目与旧 workspaceId 相同）。 */
  projectId?: string;
  serverTime: number;
}

export interface EndpointMessage {
  t: 'endpoint';
  protocol: Protocol;
  info: EndpointInfo | null;
}

export interface EventMessage extends WireEvent {
  t: 'event';
}

export interface ConnMessage extends ConnEvent {
  t: 'conn';
}

export interface ErrorMessage {
  t: 'error';
  code: string;
  message: string;
  /** 出错时对应的协议（能确定时才有），前端据此只重置该协议的状态。 */
  protocol?: Protocol;
}

export interface LogBatchMessage {
  t: 'log.batch';
  protocol: Protocol;
  events: WireEvent[];
}

/** 服务端同步当前生效的规则（连接建立时下发）。 */
export interface RulesInfoMessage {
  t: 'rules';
  protocol: Protocol;
  rules: RuleSet;
}

/** 服务端同步端点配置（连接建立时下发）。 */
export interface ConfigInfoMessage {
  t: 'config';
  protocol: Protocol;
  config: EndpointConfig;
}

export interface PongMessage {
  t: 'pong';
  ts: number;
}

export type S2CMessage =
  | WelcomeMessage
  | EndpointMessage
  | EventMessage
  | ConnMessage
  | ErrorMessage
  | LogBatchMessage
  | RulesInfoMessage
  | ConfigInfoMessage
  | PongMessage;
