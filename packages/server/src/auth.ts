import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const KEY_LEN = 64;
const SALT_LEN = 16;
const PREFIX = 'scrypt';

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;

/** 生成 `scrypt$<saltHex>$<hashHex>` 形式的密码哈希。 */
export function hashPassword(plain: string): string {
  const salt = randomBytes(SALT_LEN);
  const hash = scryptSync(plain, salt, KEY_LEN);
  return `${PREFIX}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

/** 恒定时间校验密码，格式非法一律返回 false。 */
export function verifyPassword(plain: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== PREFIX) return false;
  const salt = Buffer.from(parts[1]!, 'hex');
  const expected = Buffer.from(parts[2]!, 'hex');
  if (salt.length !== SALT_LEN || expected.length !== KEY_LEN) return false;
  const actual = scryptSync(plain, salt, KEY_LEN);
  try {
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * 异步版校验。
 *
 * 登录接口必须用这个：scrypt 单次约几十毫秒，同步版会阻塞事件循环，
 * 攻击者并发打登录就能把整个服务卡住。
 */
export async function verifyPasswordAsync(plain: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== PREFIX) return false;
  const salt = Buffer.from(parts[1]!, 'hex');
  const expected = Buffer.from(parts[2]!, 'hex');
  if (salt.length !== SALT_LEN || expected.length !== KEY_LEN) return false;
  const actual = await scryptAsync(plain, salt, KEY_LEN);
  try {
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

interface Attempt {
  count: number;
  windowStart: number;
  lockedUntil: number;
}

/** 登录尝试限速：窗口内最多 N 次，超限锁定一段时间。 */
export class LoginRateLimiter {
  private readonly attempts = new Map<string, Attempt>();

  constructor(
    private readonly maxAttempts = 5,
    private readonly windowMs = 60_000,
    private readonly lockMs = 10 * 60_000,
  ) {}

  /** 返回剩余锁定毫秒数，0 表示可以尝试。 */
  lockedFor(key: string): number {
    const record = this.attempts.get(key);
    if (!record) return 0;
    const now = Date.now();
    if (record.lockedUntil > now) return record.lockedUntil - now;
    return 0;
  }

  /** 记录一次失败，返回是否因此被锁定。 */
  recordFailure(key: string): boolean {
    const now = Date.now();
    let record = this.attempts.get(key);
    if (!record || now - record.windowStart > this.windowMs) {
      record = { count: 0, windowStart: now, lockedUntil: 0 };
      this.attempts.set(key, record);
    }
    record.count++;
    if (record.count >= this.maxAttempts) {
      record.lockedUntil = now + this.lockMs;
      record.count = 0;
      record.windowStart = now;
      return true;
    }
    return false;
  }

  recordSuccess(key: string): void {
    this.attempts.delete(key);
  }

  /** 清理过期记录，避免 Map 无限增长。 */
  sweep(): void {
    const now = Date.now();
    for (const [key, record] of this.attempts) {
      if (record.lockedUntil < now && now - record.windowStart > this.windowMs) {
        this.attempts.delete(key);
      }
    }
  }
}
