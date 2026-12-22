import assert from 'node:assert/strict';
import test from 'node:test';
import { openDatabase } from '../dist/db.js';
import { UserStore } from '../dist/store.js';
import {
  base32Decode,
  base32Encode,
  buildOtpauthUrl,
  generateTotpCode,
  generateTotpSecret,
  hotp,
  verifyTotpCode,
} from '../dist/totp.js';

test('TOTP Base32 编解码与 RFC 6238 测试向量', () => {
  const raw = Buffer.from('12345678901234567890', 'utf8');
  const encoded = base32Encode(raw);
  assert.equal(encoded, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(Buffer.from(base32Decode(encoded)), raw);
  assert.equal(base32Decode('not base32!'), null);

  // RFC 6238 SHA1 在 T=59 秒的 8 位结果是 94287082，取 6 位为 287082
  assert.equal(hotp(raw, Math.floor(59 / 30), 8), '94287082');
  assert.equal(generateTotpCode(encoded, 59_000), '287082');
});

test('verifyTotpCode：正确码通过，错误码拒绝，允许 ±1 窗口', () => {
  const secret = generateTotpSecret();
  const code = generateTotpCode(secret, 1_700_000_000_000);
  assert.equal(verifyTotpCode(secret, code, { nowMs: 1_700_000_000_000 }), true);
  assert.equal(verifyTotpCode(secret, code, { nowMs: 1_700_000_000_000 + 25_000 }), true);
  assert.equal(verifyTotpCode(secret, 'abc123', { nowMs: 1_700_000_000_000 }), false);
  assert.equal(verifyTotpCode(secret, '000000', { nowMs: 1_700_000_000_000 }), false);
  assert.equal(
    verifyTotpCode(secret, code, { nowMs: 1_700_000_000_000 + 5 * 30_000 }),
    false,
  );
  assert.equal(verifyTotpCode('$$$$', code), false);
});

test('otpauth URI 与生成的密钥长度', () => {
  const secret = generateTotpSecret(20);
  assert.equal(base32Decode(secret).length, 20);
  const url = buildOtpauthUrl('NetDebug', 'alice', secret);
  assert.match(url, /^otpauth:\/\/totp\/NetDebug:alice\?/);
  assert.match(url, new RegExp(`secret=${secret}`));
  assert.match(url, /issuer=NetDebug/);
  assert.match(url, /digits=6/);
  assert.match(url, /period=30/);
});

test('UserStore 支持保存与重置 TOTP 字段', () => {
  const db = openDatabase(':memory:');
  const users = new UserStore(db);
  const user = users.create({ username: 'totp-user', passwordHash: 'scrypt$00$00' });
  assert.equal(user.totpEnabled, false);
  assert.equal(user.totpSecret, null);
  const enabled = users.update(user.id, { totpSecret: 'GEZDGNBVGY3TQOJQ', totpEnabled: true });
  assert.equal(enabled.totpEnabled, true);
  assert.equal(enabled.totpSecret, 'GEZDGNBVGY3TQOJQ');
  const reset = users.update(user.id, { totpSecret: null, totpEnabled: false });
  assert.equal(reset.totpEnabled, false);
  assert.equal(reset.totpSecret, null);
  db.close();
});
