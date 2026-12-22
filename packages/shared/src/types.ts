import type { Protocol } from './protocols.js';

/** HTTP 请求/响应的结构化元信息，用于页面展示。 */
export interface HttpMeta {
  kind: 'request' | 'response';
  reqId: string;
  method?: string;
  url?: string;
  status?: number;
  headers?: Record<string, string | string[] | undefined>;
}

/** 一条报文的归一化表示。所有协议引擎都产出这个结构。 */
export interface WireEvent {
  protocol: Protocol;
  /** 会话内单调递增序号，前端据此去重与断线补齐。 */
  seq: number;
  /** 事件发生时刻（epoch 毫秒，取自内核事件到达时的单调时钟换算）。 */
  ts: number;
  dir: 'in' | 'out' | 'sys';
  /** 对端标识：UDP 是 "ip:port"，TCP/WS 是连接对端，MQTT 是 clientId。 */
  peer: string;
  /** 连接标识，用于定向回复。 */
  connId?: string;
  /** MQTT 主题。 */
  topic?: string;
  /** 报文内容（base64）。系统消息为空串。 */
  dataB64: string;
  /** 原始字节数。 */
  bytes: number;
  /** 系统消息或附加说明。 */
  note?: string;
  /** HTTP 专用元信息。 */
  http?: HttpMeta;
}

/** 连接建立/断开事件。HTTP 用它表示「挂起请求」的加入与完成。 */
export interface ConnEvent {
  protocol: Protocol;
  action: 'open' | 'close';
  connId: string;
  peer: string;
  ts: number;
  note?: string;
}

/** 会话持有的端点信息，展示给用户。 */
export interface EndpointInfo {
  protocol: Protocol;
  port: number;
  /** 完整连接地址，例如 udp://example.com:50000 */
  address: string;
  /** 主机名（用于展示与复制）。 */
  host: string;
}

/**
 * 自动响应规则的一条。
 * 内容以 base64 保存：内部一律用字节，避免 HEX / 文本两种表示来回转换出错。
 */
export interface RuleEntry {
  /** 报文内容（base64）。 */
  dataB64: string;
  /** MQTT 专用：发布到哪个主题；省略则沿用收到的主题。 */
  topic?: string;
  /** HTTP 专用：响应状态码，默认 200。 */
  status?: number;
  /** HTTP 专用：Content-Type。 */
  contentType?: string;
}

export type RuleMode = 'off' | 'auto' | 'cycle' | 'echo';

export interface RuleSet {
  mode: RuleMode;
  /** mode=auto 时生效。 */
  auto?: RuleEntry;
  /** mode=cycle 时生效，按顺序轮转。 */
  cycle?: RuleEntry[];
}

/** 在线客户端/连接。 */
export interface ConnInfo {
  connId: string;
  peer: string;
  openedAt: number;
  lastSeen: number;
  rxBytes: number;
  txBytes: number;
  /** 附加说明，HTTP 挂起请求用于显示「GET /path」。 */
  note?: string;
}

/** MQTT 端点允许的协议版本。 */
export type MqttVersionMode = '3.1.1' | '5.0' | 'both';

/** 服务端下发的端点运行配置。 */
export interface EndpointConfig {
  /** 仅 UDP：是否以 DTLS（UDP over DTLS 1.2）方式提供服务。 */
  udpDtls?: boolean;
  /** 仅 UDP：服务端是否具备启用 DTLS 的条件（证书未就绪或密钥类型不支持时为 false）。 */
  udpDtlsAvailable?: boolean;
  /** 仅 WebSocket：客户端消息是否转发给其他客户端。 */
  wsAutoBroadcast?: boolean;
  /** 仅 MQTT：允许的协议版本。 */
  mqttVersion?: MqttVersionMode;
  /** 仅 MQTT：已有客户端连过，版本选择已锁定。 */
  mqttLocked?: boolean;
  /** 仅 TCP：是否以 TCP over TLS 方式提供服务。 */
  tcpTls?: boolean;
  /** 仅 TCP：服务端是否具备启用 TLS 的条件（证书未就绪时为 false）。 */
  tcpTlsAvailable?: boolean;
  /** 仅 HTTP：是否以 HTTPS 方式提供服务。 */
  httpTls?: boolean;
  /** 仅 HTTP：服务端是否具备启用 TLS 的条件（未配置证书时为 false）。 */
  httpTlsAvailable?: boolean;
  /** 仅 WebSocket：是否以 WSS（TLS）方式提供服务。 */
  wsTls?: boolean;
  /** 仅 WebSocket：服务端是否具备启用 TLS 的条件。 */
  wsTlsAvailable?: boolean;
  /** 仅 MQTT：是否以 MQTTS（TLS）方式提供服务。 */
  mqttTls?: boolean;
  /** 仅 MQTT：服务端是否具备启用 TLS 的条件。 */
  mqttTlsAvailable?: boolean;
}

/** 服务端下发的配额信息。 */
export interface Limits {
  maxSessions: number;
  /** 单个 IP 最多同时持有的会话数。 */
  maxSessionsPerIp: number;
  poolSize: number;
  maxMessageBytes: number;
  maxPendingHttp: number;
  /** HTTP 挂起请求的超时时间（毫秒）。 */
  httpTimeoutMs?: number;
  /** 单个工作区最多可分配的端点（协议）数。 */
  maxPortsPerUser?: number;
  /** 单个用户最多可同时维持的浏览器连接数。 */
  maxSocketsPerUser?: number;
}

export interface SessionSnapshot {
  sessionId: string;
  endpoints: Partial<Record<Protocol, EndpointInfo>>;
  limits: Limits;
  serverTime: number;
}
