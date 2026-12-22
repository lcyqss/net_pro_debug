/** 时间展示：HH:MM:SS.mmm，与日志流对齐。 */
export function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** 完整时间：YYYY-MM-DD HH:MM:SS.mmm，用于详情面板。 */
export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`
  );
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

export interface HexLine {
  offset: string;
  hex: string;
  ascii: string;
}

/**
 * 生成带偏移量的十六进制视图，每行 `bytesPerLine` 字节。
 * ASCII 列里不可打印字符用 `.` 占位，保证列宽固定。
 */
export function hexDump(bytes: Uint8Array, bytesPerLine = 16): HexLine[] {
  const lines: HexLine[] = [];
  for (let offset = 0; offset < bytes.length; offset += bytesPerLine) {
    const slice = bytes.subarray(offset, offset + bytesPerLine);
    const hex: string[] = [];
    let ascii = '';
    for (const byte of slice) {
      hex.push(byte.toString(16).padStart(2, '0').toUpperCase());
      ascii += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.';
    }
    lines.push({
      offset: offset.toString(16).padStart(4, '0').toUpperCase(),
      // 不足一行的用空格补齐，保证等宽对齐
      hex: hex.join(' ').padEnd(bytesPerLine * 3 - 1, ' '),
      ascii,
    });
  }
  return lines;
}

/**
 * 把控制字符转成可见形式，**只用于显示**。
 * 换行保持真正的换行（不插任何符号），制表符和其余控制字符才转义，
 * 这样从面板里选中或复制的文本不会被标记污染。
 */
export function escapeControl(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\n') out += '\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return out;
}

/** 单行摘要用：把换行/制表压成空格，去掉其余控制字符。 */
export function toSingleLine(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\n' || ch === '\r' || ch === '\t') out += ' ';
    else if (code < 0x20 || code === 0x7f) out += '';
    else out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/** 是合法 JSON 就返回缩进后的版本，否则返回 null。 */
export function prettyJson(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return null;
  }
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
