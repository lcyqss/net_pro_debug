import type { Protocol } from './protocols.js';

/** 客户端模式请求：平台主动作为客户端连接目标设备或第三方服务。 */
export interface ClientProbeRequest {
  protocol: Protocol;
  /** UDP / TCP / WS / MQTT 目标主机（HTTP 使用 url）。 */
  host?: string;
  port?: number;
  /** HTTP / WS 的完整地址；HTTP 必填。 */
  url?: string;
  /** WS 路径（未填 url 时使用，默认 /）。 */
  path?: string;
  /** HTTP 方法，默认 GET。 */
  method?: string;
  /** HTTP / WS 请求头。 */
  headers?: Record<string, string>;
  /** TCP / WS / MQTT 是否启用 TLS（wss / mqtts / tls）。 */
  tls?: boolean;
  /** 是否跳过证书校验；默认 true（调试端点常用自签证书），设 false 时严格校验证书。 */
  insecure?: boolean;
  /** 发送内容三选一。 */
  dataB64?: string;
  dataText?: string;
  dataHex?: string;
  timeoutMs?: number;
  /** MQTT 发布主题（仅订阅时可省略）。 */
  topic?: string;
  /** MQTT 订阅主题，填写后会在超时时间内收集消息。 */
  subscribeTopic?: string;
  /** MQTT 认证用户名 / 密码（可选）。 */
  username?: string;
  password?: string;
  qos?: number;
  retain?: boolean;
  /** WebSocket 是否以二进制帧发送，默认 true。 */
  binary?: boolean;
}

export interface ClientProbeReply {
  ts: number;
  peer: string;
  dataB64: string;
  bytes: number;
  note?: string;
  topic?: string;
}

export interface ClientProbeResult {
  ok: boolean;
  protocol: Protocol;
  target: string;
  elapsedMs: number;
  replies: ClientProbeReply[];
  error?: string;
  http?: {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    method: string;
    url: string;
  };
}

/** 账号模式下保存的命名客户端探测请求。 */
export interface ClientPresetDto {
  id: string;
  name: string;
  request: ClientProbeRequest;
  createdAt: number;
  updatedAt: number;
}

export interface ClientPresetListResponse {
  ok: true;
  presets: ClientPresetDto[];
}
