import type tls from 'node:tls';
import type { EngineTls } from './types.js';

type SecureServer = { setSecureContext?: tls.Server['setSecureContext'] };

/** 把证书材料转成 https/tls.createServer 与 setSecureContext 都接受的选项。 */
export function tlsServerOptions(material: EngineTls): tls.SecureContextOptions {
  return {
    key: material.key,
    cert: material.cert,
    ...(material.ca ? { ca: material.ca } : {}),
    ...(material.requireClientCert ? { requestCert: true, rejectUnauthorized: true } : {}),
  };
}

/**
 * 给所有处于 TLS 模式的端点热更新证书上下文。
 * 新握手立即使用新证书；已建立的连接保持不变，不中断现有会话。
 */
export function applyTlsUpdate(
  endpoints: Iterable<{ secure: boolean; server: unknown }>,
  material: EngineTls | null,
): void {
  if (!material) return;
  const options = tlsServerOptions(material);
  for (const endpoint of endpoints) {
    if (!endpoint.secure) continue;
    const server = endpoint.server as SecureServer | null;
    if (!server || typeof server.setSecureContext !== 'function') continue;
    try {
      server.setSecureContext(options);
    } catch {
      /* 监听器尚未就绪或已关闭：下次热更新/重连再应用 */
    }
  }
}
