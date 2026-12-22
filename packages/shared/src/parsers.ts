/**
 * 旁路解析器：只用于页面展示，不改变任何原始字节。
 * 目前包含 Modbus RTU / TCP 的常见功能码解码。
 */

export interface ParsedField {
  label: string;
  value: string;
  mono?: boolean;
}

export interface ModbusParseResult {
  kind: 'tcp' | 'rtu';
  unitId: number;
  transactionId?: number;
  functionCode: number;
  functionName: string;
  isException: boolean;
  isRequest: boolean;
  summary: string;
  fields: ParsedField[];
}

const FUNCTION_NAMES: Record<number, string> = {
  0x01: '读线圈',
  0x02: '读离散输入',
  0x03: '读保持寄存器',
  0x04: '读输入寄存器',
  0x05: '写单个线圈',
  0x06: '写单个寄存器',
  0x0f: '写多个线圈',
  0x10: '写多个寄存器',
  0x16: '掩码写寄存器',
  0x17: '读写多个寄存器',
  0x2b: '读设备标识',
};

const EXCEPTION_NAMES: Record<number, string> = {
  0x01: '非法功能码',
  0x02: '非法数据地址',
  0x03: '非法数据值',
  0x04: '从站设备故障',
  0x05: '确认（处理中）',
  0x06: '从站设备忙',
  0x08: '存储奇偶校验错误',
  0x0a: '网关路径不可用',
  0x0b: '网关目标设备无响应',
};

function functionName(code: number): string {
  return FUNCTION_NAMES[code] ?? `未知功能码 0x${code.toString(16).padStart(2, '0')}`;
}

function hex(value: number, width = 2): string {
  return `0x${value.toString(16).toUpperCase().padStart(width, '0')}`;
}

function u16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function u16le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

/** Modbus RTU 的 CRC16（多项式 0xA001，初值 0xFFFF）。 */
export function modbusCrc16(bytes: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}

function hexBytes(bytes: Uint8Array, limit = 32): string {
  const shown = bytes.subarray(0, limit);
  const text = Array.from(shown, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
  return bytes.length > limit ? `${text} …` : text;
}

function decodeRegisters(data: Uint8Array, limit = 16): string {
  const count = Math.floor(data.length / 2);
  const parts: string[] = [];
  for (let i = 0; i < Math.min(count, limit); i++) {
    const value = u16(data, i * 2);
    parts.push(`${i}: ${value} (${hex(value, 4)})`);
  }
  if (count > limit) parts.push(`… 共 ${count} 个`);
  return parts.join('，');
}

function decodeCoils(data: Uint8Array, limit = 32): string {
  const bits: string[] = [];
  const total = Math.min(data.length * 8, limit);
  for (let i = 0; i < total; i++) {
    const byte = data[i >> 3] ?? 0;
    bits.push(`${i}:${(byte >> (i & 7)) & 1 ? 'ON' : 'OFF'}`);
  }
  if (data.length * 8 > limit) bits.push(`… 共 ${data.length * 8} 位`);
  return bits.join(' ');
}

interface DecodedPdu {
  functionCode: number;
  functionName: string;
  isException: boolean;
  isRequest: boolean;
  summary: string;
  fields: ParsedField[];
}

function decodePdu(pdu: Uint8Array): DecodedPdu | null {
  if (pdu.length === 0) return null;
  const rawFc = pdu[0]!;
  const baseFc = rawFc & 0x7f;
  if (baseFc === 0) return null;

  // 异常响应：功能码最高位置 1，第二个字节是异常码
  if (rawFc & 0x80) {
    if (pdu.length < 2) return null;
    const exceptionCode = pdu[1]!;
    const name = functionName(baseFc);
    const description = EXCEPTION_NAMES[exceptionCode] ?? '未知异常';
    return {
      functionCode: baseFc,
      functionName: name,
      isException: true,
      isRequest: false,
      summary: `${name} 异常响应：异常码 ${exceptionCode}（${description}）`,
      fields: [
        { label: '异常码', value: `${exceptionCode} · ${description}` },
        { label: '原始 PDU', value: hexBytes(pdu), mono: true },
      ],
    };
  }

  const name = functionName(rawFc);
  const fields: ParsedField[] = [];

  if (rawFc >= 0x01 && rawFc <= 0x04) {
    const noun = rawFc === 0x01 || rawFc === 0x02 ? '线圈/位' : '寄存器';
    // 请求固定 5 字节：功能码 + 起始地址(2) + 数量(2)
    if (pdu.length === 5) {
      const address = u16(pdu, 1);
      const quantity = u16(pdu, 3);
      fields.push({ label: '起始地址', value: `${address} (${hex(address, 4)})` });
      fields.push({ label: '数量', value: `${quantity} 个${noun}` });
      return {
        functionCode: rawFc,
        functionName: name,
        isException: false,
        isRequest: true,
        summary: `${name} 请求：起始地址 ${address}，数量 ${quantity}`,
        fields,
      };
    }
    // 响应：功能码 + 字节数 + 数据
    if (pdu.length >= 3 && pdu[1] === pdu.length - 2) {
      const byteCount = pdu[1]!;
      const data = pdu.subarray(2);
      fields.push({ label: '字节数', value: String(byteCount) });
      if (rawFc === 0x01 || rawFc === 0x02) {
        fields.push({ label: '数据', value: decodeCoils(data), mono: true });
        return {
          functionCode: rawFc,
          functionName: name,
          isException: false,
          isRequest: false,
          summary: `${name} 响应：${byteCount} 字节（${data.length * 8} 位）`,
          fields,
        };
      }
      const registerCount = Math.floor(data.length / 2);
      fields.push({ label: '数据', value: decodeRegisters(data), mono: true });
      return {
        functionCode: rawFc,
        functionName: name,
        isException: false,
        isRequest: false,
        summary: `${name} 响应：${registerCount} 个寄存器`,
        fields,
      };
    }
  }

  if (rawFc === 0x05 && pdu.length >= 5) {
    const address = u16(pdu, 1);
    const value = u16(pdu, 3);
    const state = value === 0xff00 ? 'ON' : value === 0x0000 ? 'OFF' : `未知值 ${hex(value, 4)}`;
    fields.push({ label: '线圈地址', value: `${address} (${hex(address, 4)})` });
    fields.push({ label: '写入值', value: state });
    return {
      functionCode: rawFc,
      functionName: name,
      isException: false,
      isRequest: true,
      summary: `${name}：地址 ${address} = ${state}`,
      fields,
    };
  }

  if (rawFc === 0x06 && pdu.length >= 5) {
    const address = u16(pdu, 1);
    const value = u16(pdu, 3);
    fields.push({ label: '寄存器地址', value: `${address} (${hex(address, 4)})` });
    fields.push({ label: '写入值', value: `${value} (${hex(value, 4)})` });
    return {
      functionCode: rawFc,
      functionName: name,
      isException: false,
      isRequest: true,
      summary: `${name}：地址 ${address} = ${value}`,
      fields,
    };
  }

  if (rawFc === 0x0f && pdu.length >= 5) {
    const address = u16(pdu, 1);
    const quantity = u16(pdu, 3);
    if (pdu.length > 6 && pdu[5] === pdu.length - 6) {
      const data = pdu.subarray(6);
      fields.push({ label: '起始地址', value: `${address} (${hex(address, 4)})` });
      fields.push({ label: '数量', value: `${quantity} 个线圈` });
      fields.push({ label: '数据', value: decodeCoils(data), mono: true });
      return {
        functionCode: rawFc,
        functionName: name,
        isException: false,
        isRequest: true,
        summary: `${name} 请求：起始地址 ${address}，数量 ${quantity}`,
        fields,
      };
    }
    fields.push({ label: '起始地址', value: `${address} (${hex(address, 4)})` });
    fields.push({ label: '数量', value: `${quantity} 个线圈` });
    return {
      functionCode: rawFc,
      functionName: name,
      isException: false,
      isRequest: false,
      summary: `${name} 响应：已写入 ${quantity} 个线圈`,
      fields,
    };
  }

  if (rawFc === 0x10 && pdu.length >= 5) {
    const address = u16(pdu, 1);
    const quantity = u16(pdu, 3);
    if (pdu.length > 6 && pdu[5] === pdu.length - 6) {
      const data = pdu.subarray(6);
      fields.push({ label: '起始地址', value: `${address} (${hex(address, 4)})` });
      fields.push({ label: '数量', value: `${quantity} 个寄存器` });
      fields.push({ label: '数据', value: decodeRegisters(data), mono: true });
      return {
        functionCode: rawFc,
        functionName: name,
        isException: false,
        isRequest: true,
        summary: `${name} 请求：起始地址 ${address}，数量 ${quantity}`,
        fields,
      };
    }
    fields.push({ label: '起始地址', value: `${address} (${hex(address, 4)})` });
    fields.push({ label: '数量', value: `${quantity} 个寄存器` });
    return {
      functionCode: rawFc,
      functionName: name,
      isException: false,
      isRequest: false,
      summary: `${name} 响应：已写入 ${quantity} 个寄存器`,
      fields,
    };
  }

  if (rawFc === 0x16 && pdu.length >= 7) {
    const address = u16(pdu, 1);
    const andMask = u16(pdu, 3);
    const orMask = u16(pdu, 5);
    fields.push({ label: '寄存器地址', value: `${address} (${hex(address, 4)})` });
    fields.push({ label: 'AND 掩码', value: hex(andMask, 4) });
    fields.push({ label: 'OR 掩码', value: hex(orMask, 4) });
    return {
      functionCode: rawFc,
      functionName: name,
      isException: false,
      isRequest: true,
      summary: `${name}：地址 ${address}，AND=${hex(andMask, 4)}，OR=${hex(orMask, 4)}`,
      fields,
    };
  }

  if (rawFc === 0x17 && pdu.length >= 10) {
    if (pdu.length === 10 + (pdu[9] ?? 0)) {
      const readAddress = u16(pdu, 1);
      const readQuantity = u16(pdu, 3);
      const writeAddress = u16(pdu, 5);
      const writeQuantity = u16(pdu, 7);
      const byteCount = pdu[9]!;
      const writeData = pdu.subarray(10, 10 + byteCount);
      fields.push({ label: '读地址/数量', value: `${readAddress} / ${readQuantity}` });
      fields.push({ label: '写地址/数量', value: `${writeAddress} / ${writeQuantity}` });
      fields.push({ label: '写入数据', value: decodeRegisters(writeData), mono: true });
      return {
        functionCode: rawFc,
        functionName: name,
        isException: false,
        isRequest: true,
        summary: `${name} 请求：读 ${readQuantity} 个、写 ${writeQuantity} 个寄存器`,
        fields,
      };
    }
    if (pdu.length >= 3 && pdu[1] === pdu.length - 2) {
      const data = pdu.subarray(2);
      fields.push({ label: '数据', value: decodeRegisters(data), mono: true });
      return {
        functionCode: rawFc,
        functionName: name,
        isException: false,
        isRequest: false,
        summary: `${name} 响应：${Math.floor(data.length / 2)} 个寄存器`,
        fields,
      };
    }
  }

  fields.push({ label: 'PDU', value: hexBytes(pdu), mono: true });
  return {
    functionCode: rawFc,
    functionName: name,
    isException: false,
    isRequest: true,
    summary: `${name}（0x${rawFc.toString(16).padStart(2, '0')}）`,
    fields,
  };
}

/** 解析 Modbus TCP（MBAP 头 + PDU）。结构不合法返回 null。 */
export function parseModbusTcp(bytes: Uint8Array): ModbusParseResult | null {
  if (bytes.length < 8) return null;
  const transactionId = u16(bytes, 0);
  const protocolId = u16(bytes, 2);
  if (protocolId !== 0) return null;
  const length = u16(bytes, 4);
  if (length < 2 || length !== bytes.length - 6) return null;
  const unitId = bytes[6]!;
  const decoded = decodePdu(bytes.subarray(7));
  if (!decoded) return null;
  const fields: ParsedField[] = [
    { label: '事务号', value: String(transactionId) },
    { label: '单元 ID', value: String(unitId) },
    ...decoded.fields,
  ];
  return {
    kind: 'tcp',
    unitId,
    transactionId,
    functionCode: decoded.functionCode,
    functionName: decoded.functionName,
    isException: decoded.isException,
    isRequest: decoded.isRequest,
    summary: `Modbus TCP · ${decoded.summary}`,
    fields,
  };
}

/** 解析 Modbus RTU（地址 + PDU + CRC16）。CRC 不匹配返回 null。 */
export function parseModbusRtu(bytes: Uint8Array): ModbusParseResult | null {
  if (bytes.length < 4) return null;
  const expected = u16le(bytes, bytes.length - 2);
  const actual = modbusCrc16(bytes.subarray(0, bytes.length - 2));
  if (expected !== actual) return null;
  const unitId = bytes[0]!;
  const decoded = decodePdu(bytes.subarray(1, bytes.length - 2));
  if (!decoded) return null;
  return {
    kind: 'rtu',
    unitId,
    functionCode: decoded.functionCode,
    functionName: decoded.functionName,
    isException: decoded.isException,
    isRequest: decoded.isRequest,
    summary: `Modbus RTU · ${decoded.summary}`,
    fields: [{ label: '从站地址', value: String(unitId) }, ...decoded.fields],
  };
}

/** 自动判断 Modbus TCP / RTU；无法识别返回 null。 */
export function detectModbus(bytes: Uint8Array): ModbusParseResult | null {
  return parseModbusTcp(bytes) ?? parseModbusRtu(bytes);
}
