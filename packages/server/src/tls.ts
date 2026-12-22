import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { generate } from 'selfsigned';

export interface TlsMaterial {
  key: string;
  cert: string;
  /** 证书来源：外部提供的文件，还是本地自签生成。 */
  source: 'file' | 'self-signed';
  subject: string;
  expiresAt: number;
}

const CERT_FILE = 'self-signed.crt';
const KEY_FILE = 'self-signed.key';
/** 剩余有效期少于这个天数就重新生成，避免设备那边突然报证书过期。 */
const RENEW_BEFORE_MS = 30 * 24 * 3600_000;
const VALID_DAYS = 3650;

function readIfExists(file: string): string | null {
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

function describe(cert: string, source: TlsMaterial['source']): Omit<TlsMaterial, 'key'> | null {
  try {
    const parsed = new X509Certificate(cert);
    return {
      cert,
      source,
      subject: parsed.subject.replace(/\n/g, ', '),
      expiresAt: new Date(parsed.validTo).getTime(),
    };
  } catch {
    return null;
  }
}

/**
 * 准备 HTTPS 调试端点用的证书。
 *
 * 优先用 `TLS_CERT_FILE` / `TLS_KEY_FILE` 指定的证书（推荐换成 Let's Encrypt 通配证书，
 * 这样设备校验也能通过）；没配就用自签证书，首次启动时生成并落盘，之后复用。
 */
export async function loadTls(options: {
  dir: string;
  certFile?: string;
  keyFile?: string;
  host: string;
}): Promise<TlsMaterial> {
  const { dir, certFile, keyFile, host } = options;

  if (certFile && keyFile) {
    const cert = readIfExists(certFile);
    const key = readIfExists(keyFile);
    if (!cert || !key) {
      throw new Error(`TLS 证书文件不存在：${certFile} / ${keyFile}`);
    }
    const meta = describe(cert, 'file');
    if (!meta) throw new Error(`证书无法解析：${certFile}`);
    return { ...meta, key };
  }

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const certPath = path.join(dir, CERT_FILE);
  const keyPath = path.join(dir, KEY_FILE);

  const existingCert = readIfExists(certPath);
  const existingKey = readIfExists(keyPath);
  if (existingCert && existingKey) {
    const meta = describe(existingCert, 'self-signed');
    if (meta && meta.expiresAt - Date.now() > RENEW_BEFORE_MS) {
      return { ...meta, key: existingKey };
    }
  }

  const pems = await generate([{ name: 'commonName', value: host }], {
    notBeforeDate: new Date(Date.now() - 3600_000),
    notAfterDate: new Date(Date.now() + VALID_DAYS * 24 * 3600_000),
    keySize: 2048,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: host },
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
          { type: 7, ip: '::1' },
        ],
      },
    ],
  });

  writeFileSync(certPath, pems.cert, { mode: 0o644 });
  writeFileSync(keyPath, pems.private, { mode: 0o600 });

  const meta = describe(pems.cert, 'self-signed');
  if (!meta) throw new Error('自签证书生成失败');
  return { ...meta, key: pems.private };
}
