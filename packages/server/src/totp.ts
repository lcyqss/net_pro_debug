import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const DEFAULT_PERIOD = 30;
const DEFAULT_DIGITS = 6;

/** Base32 编码（RFC 4648，无填充）。 */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(value >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Base32 解码；忽略空格与 '='，含非法字符返回 null。 */
export function base32Decode(input: string): Uint8Array | null {
  const clean = input.toUpperCase().replace(/[\s=]+/g, '');
  if (!clean) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const index = ALPHABET.indexOf(ch);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

export function generateTotpSecret(byteLength = 20): string {
  return base32Encode(randomBytes(byteLength));
}

export function hotp(secret: Uint8Array, counter: number, digits = DEFAULT_DIGITS): string {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', secret).update(buffer).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    (digest[offset + 1]! << 16) |
    (digest[offset + 2]! << 8) |
    digest[offset + 3]!;
  const modulo = 10 ** digits;
  return String(binary % modulo).padStart(digits, '0');
}

/** 生成指定时刻的 6 位验证码（测试/脚本用）。 */
export function generateTotpCode(
  secretBase32: string,
  nowMs = Date.now(),
  period = DEFAULT_PERIOD,
): string {
  const secret = base32Decode(secretBase32);
  if (!secret) throw new Error('TOTP 密钥不是合法 Base32');
  return hotp(secret, Math.floor(nowMs / 1000 / period), DEFAULT_DIGITS);
}

export interface VerifyTotpOptions {
  nowMs?: number;
  /** 允许的时间窗口偏移（±30 秒 × window），默认 1 以容忍时钟偏差。 */
  window?: number;
  period?: number;
  digits?: number;
}

export function verifyTotpCode(
  secretBase32: string,
  code: string,
  options: VerifyTotpOptions = {},
): boolean {
  const digits = options.digits ?? DEFAULT_DIGITS;
  const trimmed = code.trim();
  if (trimmed.length !== digits || !/^\d+$/.test(trimmed)) return false;
  const secret = base32Decode(secretBase32);
  if (!secret || secret.length < 10) return false;
  const period = options.period ?? DEFAULT_PERIOD;
  const window = options.window ?? 1;
  const now = options.nowMs ?? Date.now();
  const counter = Math.floor(now / 1000 / period);
  const expected = Buffer.from(trimmed, 'utf8');
  for (let offset = -window; offset <= window; offset++) {
    const candidate = Buffer.from(hotp(secret, counter + offset, digits), 'utf8');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return true;
    }
  }
  return false;
}

/** 生成认证器可识别的 otpauth:// URI。 */
export function buildOtpauthUrl(issuer: string, account: string, secret: string): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(DEFAULT_DIGITS),
    period: String(DEFAULT_PERIOD),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
