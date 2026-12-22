import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectModbus,
  modbusCrc16,
  parseModbusRtu,
  parseModbusTcp,
} from '../dist/index.js';

const bytes = (...values) => Uint8Array.from(values);

test('Modbus TCP 读保持寄存器请求', () => {
  const frame = bytes(0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x01, 0x03, 0x00, 0x00, 0x00, 0x0a);
  const result = parseModbusTcp(frame);
  assert.ok(result);
  assert.equal(result.kind, 'tcp');
  assert.equal(result.unitId, 1);
  assert.equal(result.transactionId, 1);
  assert.equal(result.functionCode, 3);
  assert.equal(result.functionName, '读保持寄存器');
  assert.equal(result.isRequest, true);
  assert.match(result.summary, /起始地址 0，数量 10/);
  assert.deepEqual(result.fields.find((f) => f.label === '起始地址').value, '0 (0x0000)');
});

test('Modbus TCP 读保持寄存器响应与异常响应', () => {
  const response = parseModbusTcp(
    bytes(0x00, 0x01, 0x00, 0x00, 0x00, 0x05, 0x01, 0x03, 0x02, 0x00, 0x2a),
  );
  assert.ok(response);
  assert.equal(response.isRequest, false);
  assert.match(response.summary, /1 个寄存器/);
  assert.match(response.fields.find((f) => f.label === '数据').value, /42 \(0x002A\)/);

  const exception = parseModbusTcp(
    bytes(0x00, 0x02, 0x00, 0x00, 0x00, 0x03, 0x01, 0x83, 0x02),
  );
  assert.ok(exception);
  assert.equal(exception.isException, true);
  assert.equal(exception.functionCode, 3);
  assert.match(exception.summary, /异常码 2（非法数据地址）/);
});

test('Modbus TCP 写单个线圈与多个寄存器', () => {
  const coil = parseModbusTcp(
    bytes(0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x01, 0x05, 0x00, 0x10, 0xff, 0x00),
  );
  assert.ok(coil);
  assert.match(coil.summary, /写单个线圈：地址 16 = ON/);

  const multi = parseModbusTcp(
    bytes(
      0x00, 0x03, 0x00, 0x00, 0x00, 0x0b, 0x01, 0x10, 0x00, 0x00, 0x00, 0x02, 0x04,
      0x00, 0x0a, 0x00, 0x0b,
    ),
  );
  assert.ok(multi);
  assert.match(multi.summary, /写多个寄存器 请求：起始地址 0，数量 2/);
  assert.match(multi.fields.find((f) => f.label === '数据').value, /0: 10 \(0x000A\)/);
});

test('Modbus RTU 校验 CRC 并解码', () => {
  const body = bytes(0x01, 0x03, 0x00, 0x00, 0x00, 0x0a);
  const crc = modbusCrc16(body);
  const frame = Uint8Array.from([...body, crc & 0xff, (crc >> 8) & 0xff]);
  const result = parseModbusRtu(frame);
  assert.ok(result);
  assert.equal(result.kind, 'rtu');
  assert.equal(result.unitId, 1);
  assert.equal(result.functionCode, 3);
  assert.match(result.summary, /Modbus RTU · 读保持寄存器 请求/);
  assert.ok(detectModbus(frame));
});

test('CRC 不匹配或非法 MBAP 不会被误判为 Modbus', () => {
  assert.equal(parseModbusRtu(bytes(0x01, 0x03, 0x00, 0x00, 0x00, 0x0a, 0x00, 0x00)), null);
  assert.equal(parseModbusTcp(bytes(0x00, 0x01, 0x00, 0x01, 0x00, 0x06, 0x01, 0x03, 0x00, 0x00, 0x00, 0x0a)), null);
  assert.equal(detectModbus(bytes(0xde, 0xad, 0xbe, 0xef)), null);
});
