<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { hexToBytes, textToBytes, type ConnInfo } from '@protobench/shared';

const props = defineProps<{
  pending: ConnInfo[];
  disabled: boolean;
}>();

const emit = defineEmits<{
  respond: [
    {
      reqId: string;
      status: number;
      headers: Record<string, string>;
      body: Uint8Array;
    },
  ];
}>();

const reqId = ref<string>('');
const status = ref(200);
const contentType = ref('application/json; charset=utf-8');
const format = ref<'hex' | 'ascii'>('ascii');
const body = ref('{"ok":true}');
const error = ref('');

const QUICK_STATUS = [200, 201, 204, 400, 404, 500];

const options = computed(() =>
  props.pending.map((conn) => ({
    value: conn.connId,
    label: `${conn.connId} · ${conn.note ?? conn.peer}`,
  })),
);

watch(
  () => props.pending,
  (list) => {
    if (list.length === 0) {
      reqId.value = '';
      return;
    }
    if (!list.some((c) => c.connId === reqId.value)) {
      reqId.value = list[0]!.connId;
    }
  },
  { immediate: true, deep: true },
);

const canSend = computed(() => !props.disabled && reqId.value !== '');

/** Ctrl/⌘ + Enter 发送，与其它协议的发送框一致。 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    submit();
  }
}

function submit(): void {
  error.value = '';
  if (!reqId.value) return;

  let bytes: Uint8Array;
  try {
    bytes = format.value === 'hex' ? hexToBytes(body.value) : textToBytes(body.value);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '响应体格式错误';
    return;
  }

  const headers: Record<string, string> = {};
  if (contentType.value.trim()) headers['Content-Type'] = contentType.value.trim();

  emit('respond', {
    reqId: reqId.value,
    status: Number(status.value) || 200,
    headers,
    body: bytes,
  });
}
</script>

<template>
  <div class="border-t border-line px-3 py-2">
    <div class="flex flex-wrap items-center gap-2 text-xs">
      <span class="text-fg-3">响应请求</span>
      <select
        v-model="reqId"
        class="max-w-[280px] rounded border border-line bg-base px-2 py-1 text-fg-2"
        :disabled="pending.length === 0"
      >
        <option v-if="pending.length === 0" value="">暂无挂起请求</option>
        <option v-for="option in options" :key="option.value" :value="option.value">
          {{ option.label }}
        </option>
      </select>

      <input
        v-model.number="status"
        type="number"
        min="100"
        max="599"
        class="w-20 rounded border border-line bg-base px-2 py-1 font-mono text-fg-1"
      />
      <button
        v-for="code in QUICK_STATUS"
        :key="code"
        class="rounded border border-line px-1.5 py-0.5 font-mono text-[11px] hover:bg-inset"
        :class="status === code ? 'border-accent text-accent' : 'text-fg-2'"
        @click="status = code"
      >
        {{ code }}
      </button>

      <div class="ml-auto flex overflow-hidden rounded border border-line">
        <button
          class="px-2 py-1"
          :class="format === 'ascii' ? 'bg-accent text-on-accent' : 'text-fg-2 hover:bg-inset'"
          @click="format = 'ascii'"
        >
          文本
        </button>
        <button
          class="px-2 py-1"
          :class="format === 'hex' ? 'bg-accent text-on-accent' : 'text-fg-2 hover:bg-inset'"
          @click="format = 'hex'"
        >
          HEX
        </button>
      </div>
    </div>

    <div class="mt-2 flex items-center gap-2">
      <span class="shrink-0 text-xs text-fg-3">Content-Type</span>
      <input
        v-model="contentType"
        class="min-w-0 flex-1 rounded border border-line bg-base px-2 py-1 font-mono text-xs text-fg-2"
        placeholder="留空则不带 Content-Type"
      />
    </div>

    <div class="mt-2 flex gap-2">
      <textarea
        v-model="body"
        rows="3"
        class="field flex-1 resize-y font-mono text-xs"
        :placeholder="format === 'hex' ? '响应体 HEX，例如：4F 4B' : '响应体文本'"
        @keydown="onKeydown"
      />
      <button class="btn-primary self-end" :disabled="!canSend" @click="submit">发送响应</button>
    </div>

    <p v-if="error" class="mt-1 text-xs text-danger">{{ error }}</p>
  </div>
</template>
