<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { hexToBytes, textToBytes, type ConnInfo, type Protocol } from '@protobench/shared';

const props = defineProps<{
  conns: ConnInfo[];
  disabled: boolean;
  /** 用于按协议分别保存发送历史。 */
  protocol: Protocol;
  /** 默认发送目标：UDP 用「最近来源」，连接型协议用「全部」。 */
  defaultTarget?: 'last' | 'all';
  /** 允许选择目标连接（仅连接型协议）。 */
  showTargets?: boolean;
}>();

const emit = defineEmits<{
  send: [{ data: Uint8Array; target: { connId?: string; broadcast?: boolean }; binary: boolean }];
}>();

type Format = 'hex' | 'ascii';
const HISTORY_KEY = 'nd.composer.history';
const HISTORY_LIMIT = 8;

const format = ref<Format>('hex');
const text = ref('');
const target = ref<string>(props.defaultTarget ?? 'all');
const error = ref('');
const clearAfterSend = ref(true);
/** ↑/↓ 浏览历史时的游标，-1 表示正在编辑新内容。 */
const historyIndex = ref(-1);
const draft = ref('');

const history = ref<string[]>([]);

function readStore(): Record<string, Partial<Record<Format, string[]>>> {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '{}') as Record<
      string,
      Partial<Record<Format, string[]>>
    >;
  } catch {
    return {};
  }
}

function loadHistory(): void {
  history.value = readStore()[props.protocol]?.[format.value] ?? [];
  historyIndex.value = -1;
}

function remember(payload: string): void {
  const store = readStore();
  const bucket = (store[props.protocol] ??= {});
  const list = (bucket[format.value] ??= []);
  const next = [payload, ...list.filter((item) => item !== payload)].slice(0, HISTORY_LIMIT);
  bucket[format.value] = next;
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(store));
  } catch {
    /* 隐私模式下 localStorage 可能不可用，忽略即可 */
  }
  history.value = next;
  historyIndex.value = -1;
}

watch(() => props.protocol, loadHistory, { immediate: true });
watch(format, loadHistory);

watch(
  () => props.defaultTarget,
  (value) => {
    target.value = value ?? 'all';
  },
);

const placeholder = computed(() =>
  format.value === 'hex' ? '输入 HEX 报文，例如：68 66 00 0A' : '输入文本报文，例如：hello',
);

const targetOptions = computed(() => {
  const options: Array<{ value: string; label: string }> = [];
  if ((props.defaultTarget ?? 'all') === 'last') {
    options.push({ value: 'last', label: '最近来源' });
  }
  options.push({ value: 'all', label: '全部客户端' });
  if (props.showTargets !== false) {
    for (const conn of props.conns) {
      options.push({ value: conn.connId, label: `${conn.connId} · ${conn.peer}` });
    }
  }
  return options;
});

/** 最近用过的几条，点一下就能回填。 */
const recent = computed(() => history.value.slice(0, 3));

function submit(): void {
  error.value = '';
  const payload = text.value.trim();
  if (!payload) return;

  let data: Uint8Array;
  try {
    data = format.value === 'hex' ? hexToBytes(payload) : textToBytes(text.value);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '报文格式错误';
    return;
  }
  if (data.length === 0) {
    error.value = '报文为空';
    return;
  }

  const binary = format.value === 'hex';
  if (target.value === 'all') {
    emit('send', { data, target: { broadcast: true }, binary });
  } else if (target.value === 'last') {
    emit('send', { data, target: {}, binary });
  } else {
    emit('send', { data, target: { connId: target.value }, binary });
  }

  remember(payload);
  if (clearAfterSend.value) {
    text.value = '';
    historyIndex.value = -1;
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    submit();
    return;
  }
  if (event.key === 'Escape') {
    error.value = '';
    return;
  }
  // ↑/↓ 翻发送历史
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    if (history.value.length === 0) return;
    event.preventDefault();
    if (event.key === 'ArrowUp') {
      if (historyIndex.value === -1) draft.value = text.value;
      historyIndex.value = Math.min(history.value.length - 1, historyIndex.value + 1);
      text.value = history.value[historyIndex.value] ?? '';
    } else {
      if (historyIndex.value === -1) return;
      historyIndex.value -= 1;
      text.value = historyIndex.value === -1 ? draft.value : (history.value[historyIndex.value] ?? '');
    }
    error.value = '';
  }
}

function fill(payload: string): void {
  text.value = payload;
  historyIndex.value = -1;
  error.value = '';
}
</script>

<template>
  <div data-composer class="border-t border-line px-3 py-2">
    <div class="flex flex-wrap items-center gap-2 text-[12px]">
      <select
        v-model="format"
        aria-label="报文格式"
        class="rounded-md border border-line bg-inset px-2 py-1 text-fg-2 outline-none focus:border-accent"
      >
        <option value="hex">HEX</option>
        <option value="ascii">文本</option>
      </select>

      <select
        v-model="target"
        aria-label="发送目标"
        class="rounded-md border border-line bg-inset px-2 py-1 text-fg-2 outline-none focus:border-accent"
      >
        <option v-for="option in targetOptions" :key="option.value" :value="option.value">
          {{ option.label }}
        </option>
      </select>

      <span class="ml-auto hidden text-fg-3 sm:inline">Ctrl/⌘ + Enter 发送</span>
    </div>

    <div class="mt-2 flex gap-2">
      <input
        v-model="text"
        class="field flex-1"
        :class="error ? 'border-danger' : ''"
        :placeholder="placeholder"
        :disabled="disabled"
        spellcheck="false"
        @keydown="onKeydown"
      />
      <button class="btn-primary shrink-0" :disabled="disabled || !text.trim()" @click="submit">
        发送
      </button>
    </div>

    <div class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
      <span v-if="error" class="text-danger">{{ error }}</span>
      <template v-else-if="recent.length > 0">
        <span class="text-fg-3">最近：</span>
        <button
          v-for="item in recent"
          :key="item"
          class="max-w-[140px] truncate rounded bg-inset px-1.5 py-0.5 font-mono text-fg-2 hover:text-fg-1"
          :title="item"
          @click="fill(item)"
        >
          {{ item }}
        </button>
      </template>
      <span v-else class="text-fg-3">
        {{ format === 'hex' ? '十六进制，分隔符可用空格或逗号' : '按 UTF-8 编码发送' }}
      </span>

      <label class="ml-auto flex cursor-pointer items-center gap-1 text-fg-3">
        <input v-model="clearAfterSend" type="checkbox" class="accent-accent" />
        发送后清空
      </label>
    </div>
  </div>
</template>
