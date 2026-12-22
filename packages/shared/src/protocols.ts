/**
 * 协议标识与展示元数据。
 * 顺序即为控制台标签页顺序。
 */
export const PROTOCOLS = ['udp', 'tcp', 'http', 'ws', 'mqtt'] as const;

export type Protocol = (typeof PROTOCOLS)[number];

export const PROTOCOL_LABELS: Record<Protocol, string> = {
  udp: 'UDP',
  tcp: 'TCP',
  http: 'HTTP',
  ws: 'WebSocket',
  mqtt: 'MQTT',
};

/** URL scheme 与默认端口展示用的前缀。 */
export const PROTOCOL_SCHEMES: Record<Protocol, string> = {
  udp: 'udp',
  tcp: 'tcp',
  http: 'http',
  ws: 'ws',
  mqtt: 'mqtt',
};

/** 哪些协议有「连接」概念（可断开指定连接）。 */
export const CONNECTION_ORIENTED: ReadonlySet<Protocol> = new Set<Protocol>(['tcp', 'ws', 'mqtt']);

/** 哪些协议支持 HEX / ASCII 双格式输入。 */
export const BINARY_FORMAT_PROTOCOLS: ReadonlySet<Protocol> = new Set<Protocol>(['udp', 'tcp', 'ws']);

export function isProtocol(value: unknown): value is Protocol {
  return typeof value === 'string' && (PROTOCOLS as readonly string[]).includes(value);
}
