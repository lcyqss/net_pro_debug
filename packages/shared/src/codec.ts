/**
 * 字节 <-> 文本 编解码工具。
 *
 * 设计原则：内部一律使用 Uint8Array/Buffer 承载报文，只在「显示」和「用户输入」
 * 这两个边界上做转换。任何转换都必须是无损或显式报错的，绝不静默改写数据。
 */

const HEX_TABLE: string[] = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).toUpperCase().padStart(2, '0'),
);

/** 分隔符：空格、制表、换行、逗号、冒号、短横线、下划线。必须带 g 标志，否则只会替换第一处。 */
const SEPARATOR_RE = /[\s,:;\-_]+/g;

/**
 * 把字节序列格式化为大写 HEX 字符串。
 * @param separator 字节间分隔符，默认单空格
 */
export function bytesToHex(bytes: Uint8Array, separator = ' '): string {
  if (bytes.length === 0) return '';
  const out = new Array<string>(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = HEX_TABLE[bytes[i]!]!;
  return out.join(separator);
}

export class HexParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HexParseError';
  }
}

/**
 * 解析 HEX 字符串为字节。容忍常见分隔符与大小写，其他字符一律报错。
 * 奇数长度、非十六进制字符都会抛出 HexParseError —— 与「静默丢弃」相反，
 * 我们始终让用户看到问题。
 */
export function hexToBytes(input: string): Uint8Array {
  const cleaned = input.trim().replace(SEPARATOR_RE, '');
  if (cleaned.length === 0) return new Uint8Array(0);

  if (cleaned.length % 2 !== 0) {
    throw new HexParseError('HEX 报文长度必须为偶数（两个字符表示一个字节）');
  }
  if (!/^[0-9a-fA-F]+$/.test(cleaned)) {
    const bad = cleaned.match(/[^0-9a-fA-F]/)?.[0];
    throw new HexParseError(`HEX 报文包含非法字符 "${bad ?? '?'}"`);
  }

  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** 宽松判断：字符串能否作为 HEX 报文解析。 */
export function isValidHex(input: string): boolean {
  try {
    hexToBytes(input);
    return true;
  } catch {
    return false;
  }
}

/** 把字节按 UTF-8 解码，非法序列用替换字符表示。 */
export function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/** 把字节按 Latin-1（逐字节）解码，保证任何字节都能显示为可打印字符。 */
export function bytesToLatin1(bytes: Uint8Array): string {
  let out = '';
  const CHUNK = 4096;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    out += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return out;
}

/** UTF-8 编码。 */
export function textToBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Latin-1 编码（每个字符取低 8 位），用于「按字节录入」的场景。 */
export function latin1ToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

/** 可打印 ASCII 占比，用于决定默认展示成文本还是 HEX。 */
export function printableRatio(bytes: Uint8Array): number {
  if (bytes.length === 0) return 0;
  let printable = 0;
  for (const b of bytes) {
    if (b === 9 || b === 10 || b === 13 || (b >= 32 && b <= 126)) printable++;
  }
  return printable / bytes.length;
}

/** 严格按 UTF-8 解码；出现非法序列时返回 null，而不是塞一堆替换字符。 */
export function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** 控制字符（保留换行、制表、回车）在字符串里的占比。 */
export function controlRatio(text: string): number {
  if (text.length === 0) return 0;
  let control = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) control++;
    else if (code === 0x7f) control++;
  }
  return control / text.length;
}

/**
 * 解码报文内容，并判断它「像不像文本」。
 *
 * 优先严格 UTF-8（这样中文、emoji 都能正确显示），失败再退回 Latin-1。
 * 注意：返回的是**原始文本**，换行就是换行，不含任何可视化标记——
 * 复制出去必须是可直接使用的原文，不能被 `⏎` 之类的符号污染。
 */
export function decodeTextPayload(bytes: Uint8Array): { text: string; isText: boolean } {
  if (bytes.length === 0) return { text: '', isText: true };

  const utf8 = tryDecodeUtf8(bytes);
  if (utf8 !== null && controlRatio(utf8) <= 0.1) return { text: utf8, isText: true };

  const latin1 = bytesToLatin1(bytes);
  return { text: latin1, isText: printableRatio(bytes) > 0.9 };
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** 字节 -> base64。用查表实现，避免依赖 Node 的 Buffer 或浏览器的 btoa 差异。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out += B64_CHARS[(n >> 18) & 63]! + B64_CHARS[(n >> 12) & 63]! +
      B64_CHARS[(n >> 6) & 63]! + B64_CHARS[n & 63]!;
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i]! << 16;
    out += B64_CHARS[(n >> 18) & 63]! + B64_CHARS[(n >> 12) & 63]! + '==';
  } else if (rest === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += B64_CHARS[(n >> 18) & 63]! + B64_CHARS[(n >> 12) & 63]! +
      B64_CHARS[(n >> 6) & 63]! + '=';
  }
  return out;
}

const B64_LOOKUP: Record<string, number> = (() => {
  const map: Record<string, number> = {};
  for (let i = 0; i < B64_CHARS.length; i++) map[B64_CHARS[i]!] = i;
  return map;
})();

/** base64 -> 字节。 */
export function base64ToBytes(input: string): Uint8Array {
  const cleaned = input.replace(/[\s\r\n]/g, '');
  const withoutPad = cleaned.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor((withoutPad.length * 3) / 4));
  let o = 0;
  let buffer = 0;
  let bits = 0;
  for (const ch of withoutPad) {
    const v = B64_LOOKUP[ch];
    if (v === undefined) throw new Error(`非法 base64 字符 "${ch}"`);
    buffer = (buffer << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (buffer >> bits) & 0xff;
    }
  }
  return out.subarray(0, o);
}

/** 人类可读的字节数。 */
export function formatByteCount(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * 把报文渲染成一格一格的 HEX，每 16 字节换行，带偏移量。
 * 用于日志详情面板。
 */
export function hexDump(bytes: Uint8Array): string {
  const lines: string[] = [];
  const WIDTH = 16;
  for (let offset = 0; offset < bytes.length; offset += WIDTH) {
    const slice = bytes.subarray(offset, offset + WIDTH);
    const hex = Array.from(slice, (b) => HEX_TABLE[b]!).join(' ').padEnd(WIDTH * 3 - 1, ' ');
    const ascii = Array.from(slice, (b) =>
      b >= 32 && b <= 126 ? String.fromCharCode(b) : '.',
    ).join('');
    lines.push(`${offset.toString(16).padStart(6, '0')}  ${hex}  |${ascii}|`);
  }
  return lines.join('\n');
}
