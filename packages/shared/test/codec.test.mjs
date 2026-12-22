import assert from 'node:assert/strict';
import test from 'node:test';
import {
  bytesToBase64,
  bytesToHex,
  bytesToLatin1,
  base64ToBytes,
  controlRatio,
  decodeTextPayload,
  hexToBytes,
  hexDump,
  isValidHex,
  printableRatio,
  textToBytes,
  tryDecodeUtf8,
} from '../dist/index.js';

test('HEX 解析：忽略各种分隔符', () => {
  const expected = Buffer.from('68060A', 'hex');
  for (const input of ['68 06 0A', '68,06,0A', '68:06:0A', '68-06-0A', '68_06_0A', '68060A', '  68 06 0A  ']) {
    assert.deepEqual(Buffer.from(hexToBytes(input)), expected, `输入 ${JSON.stringify(input)}`);
  }
});

test('HEX 解析：奇数长度报错', () => {
  assert.throws(() => hexToBytes('686'), /偶数/);
});

test('HEX 解析：非法字符报错并指出字符', () => {
  assert.throws(() => hexToBytes('68 GG'), /非法字符 "G"/);
});

test('HEX 解析：空串得到空字节', () => {
  assert.equal(hexToBytes('   ').length, 0);
});

test('HEX 格式化：大写空格分隔，无尾部空格', () => {
  assert.equal(bytesToHex(new Uint8Array([0x68, 0x06, 0x0a])), '68 06 0A');
  assert.equal(bytesToHex(new Uint8Array([])), '');
});

test('HEX 往返：随机字节', () => {
  for (let round = 0; round < 50; round++) {
    const bytes = new Uint8Array(Array.from({ length: 1 + (round % 17) }, () => round * 7 + 3));
    assert.deepEqual(Buffer.from(hexToBytes(bytesToHex(bytes))), Buffer.from(bytes));
  }
});

test('base64 往返：所有长度余数', () => {
  for (let length = 0; length < 40; length++) {
    const bytes = new Uint8Array(Array.from({ length }, (_, i) => (i * 37 + 11) & 0xff));
    const encoded = bytesToBase64(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString('base64'), `长度 ${length}`);
    assert.deepEqual(Buffer.from(base64ToBytes(encoded)), Buffer.from(bytes));
  }
});

test('ASCII 编解码', () => {
  assert.equal(bytesToLatin1(textToBytes('hello')), 'hello');
  assert.deepEqual(Buffer.from(textToBytes('报文')), Buffer.from('报文', 'utf8'));
});

test('可打印占比', () => {
  assert.equal(printableRatio(textToBytes('abcd')), 1);
  assert.equal(printableRatio(new Uint8Array([0, 0])), 0);
  assert.equal(printableRatio(new Uint8Array([])), 0);
});

test('isValidHex', () => {
  assert.equal(isValidHex('68 06'), true);
  assert.equal(isValidHex('68 0'), false);
  assert.equal(isValidHex('zz'), false);
});

test('hexDump 每行 16 字节并带偏移', () => {
  const dump = hexDump(new Uint8Array(18).fill(0x41));
  const lines = dump.split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^000000 {2}41 41/);
  assert.match(lines[1], /^000010 {2}41 41/);
});

test('decodeTextPayload：换行必须原样保留，不能插入可见标记', () => {
  const payload = '{"type":"shell",\n"data":{"command":"get_log"}}';
  const { text, isText } = decodeTextPayload(textToBytes(payload));
  assert.equal(text, payload);
  assert.equal(isText, true);
  // 关键：复制出去的内容不能被 ⏎ 之类的记号污染
  assert.ok(!text.includes('⏎'));
  assert.deepEqual(text.split('\n'), ['{"type":"shell",', '"data":{"command":"get_log"}}']);
});

test('decodeTextPayload：中文按 UTF-8 正确解码', () => {
  const { text, isText } = decodeTextPayload(textToBytes('{"msg":"温度过高"}'));
  assert.equal(text, '{"msg":"温度过高"}');
  assert.equal(isText, true);
});

test('decodeTextPayload：二进制内容判为非文本', () => {
  const { isText } = decodeTextPayload(new Uint8Array([0x00, 0x00, 0xff, 0xfe, 0x01]));
  assert.equal(isText, false);
});

test('tryDecodeUtf8：非法序列返回 null 而不是替换字符', () => {
  assert.equal(tryDecodeUtf8(new Uint8Array([0xff, 0xfe])), null);
  assert.equal(tryDecodeUtf8(textToBytes('正常')), '正常');
});

test('controlRatio：换行与制表不算控制字符', () => {
  assert.equal(controlRatio('a\nb\tc'), 0);
  assert.equal(controlRatio('\u0000\u0001'), 1);
});
