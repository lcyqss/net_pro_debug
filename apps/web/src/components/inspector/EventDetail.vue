<script setup lang="ts">
import { computed, ref } from 'vue';
import {
  base64ToBytes,
  bytesToHex,
  decodeTextPayload,
  detectModbus,
  type WireEvent,
} from '@protobench/shared';
import {
  copyText,
  escapeControl,
  formatBytes,
  formatDateTime,
  hexDump,
  prettyJson,
} from '@/lib/format';

const props = defineProps<{ event: WireEvent | null }>();

const bytes = computed(() => (props.event ? base64ToBytes(props.event.dataB64) : new Uint8Array()));
const lines = computed(() => hexDump(bytes.value));

/** 原始文本：换行就是换行，复制出去可直接使用。 */
const decoded = computed(() => decodeTextPayload(bytes.value));
/** 合法 JSON 的缩进版本，没有则为 null。 */
const formatted = computed(() => prettyJson(decoded.value.text));

const pretty = ref(true);

const displayText = computed(() => {
  if (decoded.value.text.length === 0) return '';
  if (pretty.value && formatted.value) return formatted.value;
  return escapeControl(decoded.value.text);
});

/** 复制的是原文（或格式化后的 JSON），不带任何可视化转义。 */
const copyValue = computed(() =>
  pretty.value && formatted.value ? formatted.value : decoded.value.text,
);

const dirLabel = computed(() =>
  props.event?.dir === 'in' ? '接收' : props.event?.dir === 'out' ? '发送' : '系统',
);

const dirClass = computed(() =>
  props.event?.dir === 'in'
    ? 'bg-accent/15 text-accent'
    : props.event?.dir === 'out'
      ? 'bg-success/15 text-success'
      : 'bg-warning/15 text-warning',
);

/** 报文的附加信息行，空值直接不显示。 */
const fields = computed(() => {
  const event = props.event;
  if (!event) return [];
  const rows: Array<{ label: string; value: string; mono?: boolean }> = [
    { label: '时间', value: formatDateTime(event.ts) },
    { label: '方向', value: dirLabel.value },
    { label: '对端', value: event.peer, mono: true },
  ];
  if (event.connId) rows.push({ label: '连接', value: event.connId, mono: true });
  if (event.topic) rows.push({ label: '主题', value: event.topic, mono: true });
  rows.push({ label: '长度', value: `${event.bytes} 字节（${formatBytes(event.bytes)}）` });
  if (event.http) {
    const http = event.http;
    rows.push({
      label: http.kind === 'request' ? '请求' : '响应',
      value:
        http.kind === 'request'
          ? `${http.method ?? ''} ${http.url ?? ''}`.trim()
          : `HTTP ${http.status ?? ''}`.trim(),
      mono: true,
    });
  }
  return rows;
});

/** Modbus RTU/TCP 旁路解析：只在被识别为合法 Modbus 帧时展示，不改动原始数据。 */
const modbus = computed(() =>
  props.event && props.event.dir !== 'sys' ? detectModbus(bytes.value) : null,
);

const headers = computed<Array<[string, string]>>(() => {
  const http = props.event?.http;
  if (!http?.headers) return [];
  return Object.entries(http.headers)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => [
      name,
      Array.isArray(value) ? value.join(', ') : String(value),
    ] as [string, string]);
});

async function copy(value: string): Promise<void> {
  await copyText(value);
}
</script>

<template>
  <div v-if="!event" class="grid h-full place-items-center px-6 text-center text-[12px] leading-6 text-fg-3">
    <div>
      <div class="mb-1 text-fg-2">未选中报文</div>
      <div>点击左侧列表里的任意一条，这里显示完整内容</div>
    </div>
  </div>

  <div v-else class="flex min-h-0 flex-col gap-3 overflow-y-auto p-3">
    <div class="flex items-center gap-2">
      <span class="tag" :class="dirClass">{{ dirLabel }}</span>
      <span class="font-mono text-[11px] text-fg-3">#{{ event.seq }}</span>
      <span v-if="event.note" class="truncate text-[12px] text-fg-2">{{ event.note }}</span>
    </div>

    <dl class="grid grid-cols-[52px_1fr] gap-x-2 gap-y-1 text-[12px]">
      <template v-for="row in fields" :key="row.label">
        <dt class="text-fg-3">{{ row.label }}</dt>
        <dd class="break-all" :class="row.mono ? 'font-mono text-fg-1' : 'text-fg-1'">{{ row.value }}</dd>
      </template>
    </dl>

    <div v-if="headers.length > 0">
      <div class="mb-1 text-[11px] uppercase tracking-wider text-fg-3">消息头</div>
      <div class="rounded-md border border-line bg-inset p-2">
        <div v-for="[name, value] in headers" :key="name" class="font-mono text-[11px] leading-5">
          <span class="text-fg-3">{{ name }}:</span>
          <span class="ml-1 break-all text-fg-1">{{ value }}</span>
        </div>
      </div>
    </div>

    <div v-if="modbus">
      <div class="mb-1 flex items-center justify-between">
        <span class="text-[11px] uppercase tracking-wider text-fg-3">协议解析 · Modbus</span>
        <span
          class="tag"
          :class="modbus.isException ? 'bg-danger/15 text-danger' : 'bg-accent/15 text-accent'"
        >
          {{ modbus.kind.toUpperCase() }} · {{ modbus.functionName }}
        </span>
      </div>
      <div class="rounded-md border border-line bg-inset p-2">
        <div class="mb-1.5 text-[12px] text-fg-1">{{ modbus.summary }}</div>
        <dl class="grid grid-cols-[72px_1fr] gap-x-2 gap-y-1 text-[11px]">
          <template v-for="field in modbus.fields" :key="field.label">
            <dt class="text-fg-3">{{ field.label }}</dt>
            <dd class="break-all text-fg-2" :class="field.mono ? 'font-mono' : ''">{{ field.value }}</dd>
          </template>
        </dl>
      </div>
    </div>

    <div v-if="event.dir !== 'sys'">
      <div class="mb-1 flex items-center justify-between">
        <span class="text-[11px] uppercase tracking-wider text-fg-3">十六进制</span>
        <button class="text-[11px] text-accent hover:underline" @click="copy(bytesToHex(bytes))">
          复制 HEX
        </button>
      </div>
      <div class="max-h-80 overflow-auto rounded-md border border-line bg-inset p-2">
        <div
          v-for="line in lines"
          :key="line.offset"
          class="whitespace-pre font-mono text-[11px] leading-5"
        >
          <span class="text-fg-3">{{ line.offset }}</span>
          <span class="ml-2 text-fg-1">{{ line.hex }}</span>
          <span class="ml-2 text-fg-3">|{{ line.ascii }}|</span>
        </div>
        <div v-if="lines.length === 0" class="font-mono text-[11px] text-fg-3">（空报文）</div>
      </div>
    </div>

    <div v-if="event.dir !== 'sys'">
      <div class="mb-1 flex items-center justify-between gap-2">
        <span class="text-[11px] uppercase tracking-wider text-fg-3">文本</span>
        <span class="flex items-center gap-3 text-[11px]">
          <button
            v-if="formatted"
            class="text-fg-3 hover:text-fg-2"
            :title="pretty ? '按原始内容显示' : '按缩进格式显示'"
            @click="pretty = !pretty"
          >
            {{ pretty ? '原始' : '格式化' }}
          </button>
          <button class="text-accent hover:underline" @click="copy(copyValue)">复制文本</button>
        </span>
      </div>
      <pre class="max-h-60 overflow-auto whitespace-pre-wrap break-all rounded-md border border-line bg-inset p-2 font-mono text-[11px] leading-5 text-fg-1">{{ displayText || '（空报文）' }}</pre>
    </div>
  </div>
</template>
