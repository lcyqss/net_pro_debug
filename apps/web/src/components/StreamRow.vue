<script setup lang="ts">
import { computed } from 'vue';
import { base64ToBytes, bytesToHex, decodeTextPayload, type WireEvent } from '@protobench/shared';
import { formatBytes, formatTime, toSingleLine } from '@/lib/format';

const props = defineProps<{
  event: WireEvent;
  selected: boolean;
  view: 'hex' | 'text';
}>();

const emit = defineEmits<{ select: [] }>();

const bytes = computed(() => base64ToBytes(props.event.dataB64));
const decoded = computed(() => decodeTextPayload(bytes.value));

/** 文本占比高的按文本显示（HTTP/MQTT 尤其明显），否则按 HEX。 */
const asText = computed(() => {
  if (props.event.dir === 'sys') return true;
  return props.view === 'text' || decoded.value.isText;
});

const content = computed(() => {
  if (props.event.dir === 'sys') return props.event.note ?? '';
  if (bytes.value.length === 0) return '（空）';
  if (asText.value) return toSingleLine(decoded.value.text);
  return bytesToHex(bytes.value);
});

const dirLabel = computed(() =>
  props.event.dir === 'in' ? '收' : props.event.dir === 'out' ? '发' : '系统',
);

const dirClass = computed(() => {
  if (props.event.dir === 'in') return 'bg-accent/15 text-accent';
  if (props.event.dir === 'out') return 'bg-success/15 text-success';
  return 'bg-warning/15 text-warning';
});

/** 系统消息以外的补充标签：HTTP 的方法/路径、MQTT 的帧类型等。 */
const tag = computed(() => {
  const event = props.event;
  if (event.http) {
    return event.http.kind === 'request'
      ? `${event.http.method} ${event.http.url}`
      : `HTTP ${event.http.status}`;
  }
  return event.note && event.dir !== 'sys' ? event.note : '';
});
</script>

<template>
  <div
    data-row="1"
    class="flex h-12 cursor-pointer items-center gap-3 border-b border-line/50 px-3 transition-colors"
    :class="selected ? 'bg-accent/10' : 'hover:bg-inset'"
    @click="emit('select')"
  >
    <div class="min-w-0 flex-1">
      <div class="flex items-center gap-2 text-[11px] leading-4">
        <span class="shrink-0 tabular-nums text-fg-3">{{ formatTime(event.ts) }}</span>
        <span class="tag shrink-0" :class="dirClass">{{ dirLabel }}</span>
        <span class="max-w-[220px] shrink-0 truncate text-fg-2">{{ event.peer }}</span>
        <span v-if="event.topic" class="shrink-0 truncate text-accent">[{{ event.topic }}]</span>
        <span v-if="tag" class="min-w-0 truncate text-fg-3">{{ tag }}</span>
        <span class="ml-auto shrink-0 tabular-nums text-fg-3">{{ formatBytes(event.bytes) }}</span>
      </div>
      <div class="mt-0.5 truncate font-mono text-[12px] leading-4" :class="event.dir === 'sys' ? 'text-fg-3' : 'text-fg-1'">
        {{ content }}
      </div>
    </div>
  </div>
</template>
