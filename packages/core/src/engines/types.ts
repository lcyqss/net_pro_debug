import type {
  ConnEvent,
  ConnInfo,
  EndpointConfig,
  EndpointInfo,
  MqttVersionMode,
  Protocol,
  WireEvent,
} from '@protobench/shared';

/** HTTPS / WSS / MQTTS 调试端点使用的 TLS 材料。 */
export interface EngineTls {
  key: string;
  cert: string;
  /** 可选：客户端证书 CA（启用 mTLS 时校验客户端证书）。 */
  ca?: string;
  /** 是否要求客户端提供由 ca 签发的证书。 */
  requireClientCert?: boolean;
}

/** 引擎运行时上下文：只暴露「产出事件」的能力，不暴露任何传输细节。 */
export interface EngineContext {
  /** 展示给用户的主机名/IP。 */
  readonly publicHost: string;
  /** 协议端点监听地址；默认 `::` 为 IPv6/IPv4 双栈。 */
  readonly bindHost: string;
  /** 单条报文最大字节数。 */
  readonly maxMessageBytes: number;
  /** 每个来源每秒允许的报文数，超出即丢弃。 */
  readonly maxMessagesPerSecond: number;
  /** HTTP 挂起请求的超时时间（毫秒）。 */
  readonly httpTimeoutMs: number;
  /** HTTPS / WSS / MQTTS 调试端点用的证书；没准备好时为空，此时只能跑明文。支持热更新。 */
  tls?: EngineTls | null;
  emit(sessionId: string, event: Omit<WireEvent, 'seq'>): void;
  emitConn(sessionId: string, conn: Omit<ConnEvent, 'ts'>): void;
}

export interface SendTarget {
  /** 定向到某个连接/对端。 */
  connId?: string;
  /** 广播到所有已知连接/对端。 */
  broadcast?: boolean;
  /** 以二进制帧发送（仅 WebSocket 使用）。 */
  binary?: boolean;
  /** MQTT 发布主题。 */
  topic?: string;
  /** MQTT QoS。 */
  qos?: number;
  /** MQTT retain。 */
  retain?: boolean;
  /** 附加备注，写进 out 事件便于区分手动发送与规则触发。 */
  note?: string;
}

/** 断开方式：graceful 发 FIN，force 直接 RST。 */
export type CloseMode = 'graceful' | 'force';

export interface EngineConfig {
  wsAutoBroadcast?: boolean;
  mqttVersion?: MqttVersionMode;
  /** 仅 UDP：以 DTLS（UDP over DTLS 1.2）方式提供服务。 */
  udpDtls?: boolean;
  /** 仅 TCP：以 TCP over TLS 方式提供服务。 */
  tcpTls?: boolean;
  /** 仅 HTTP：以 HTTPS 方式提供服务。 */
  httpTls?: boolean;
  /** 仅 WebSocket：以 WSS（TLS）方式提供服务。 */
  wsTls?: boolean;
  /** 仅 MQTT：以 MQTTS（TLS）方式提供服务。 */
  mqttTls?: boolean;
}

/** HTTP 响应内容。 */
export interface HttpResponsePayload {
  status: number;
  headers?: Record<string, string>;
  body: Uint8Array;
}

export interface Engine {
  readonly protocol: Protocol;
  /** 是否已有该会话的端点。 */
  has(sessionId: string): boolean;
  alloc(sessionId: string): Promise<EndpointInfo>;
  release(sessionId: string): Promise<void>;
  send(sessionId: string, data: Uint8Array, target?: SendTarget): void;
  closeConn(sessionId: string, connId?: string, mode?: CloseMode): void;
  conns(sessionId: string): ConnInfo[];
  /** 可选：应用协议相关的运行配置。返回 false 表示当前状态不允许修改。 */
  /** 返回是否接受；需要异步生效（例如重绑监听）时返回 Promise。 */
  configure?(sessionId: string, config: EngineConfig): boolean | Promise<boolean>;
  /** 可选：读取端点的当前配置，用于页面重连后同步。 */
  config?(sessionId: string): EndpointConfig | undefined;
  /** 可选：HTTP 专用——对某个挂起请求回写响应。返回是否命中。 */
  respond?(sessionId: string, reqId: string, payload: HttpResponsePayload): boolean;
  /** 可选：热更新 TLS 证书，让现有 TLS 端点的新握手立即使用新证书（已有连接不受影响）。 */
  updateTls?(tls: EngineTls | null): void;
}

export class EngineNotAvailable extends Error {
  constructor(protocol: string) {
    super(`协议 ${protocol} 尚未实现`);
    this.name = 'EngineNotAvailable';
  }
}
