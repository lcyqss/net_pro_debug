<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  bytesToLatin1,
  hexToBytes,
  printableRatio,
  textToBytes,
  type Protocol,
  type RuleEntry,
  type RuleMode,
  type RuleSet,
} from '@protobench/shared';

const props = defineProps<{
  protocol: Protocol;
  rules: RuleSet;
  disabled: boolean;
}>();

const emit = defineEmits<{ apply: [RuleSet] }>();

interface EditorEntry {
  text: string;
  format: 'hex' | 'text';
  topic: string;
  status: number;
  contentType: string;
}

function toEditor(entry: RuleEntry | undefined): EditorEntry {
  const base: EditorEntry = {
    text: '',
    format: 'text',
    topic: entry?.topic ?? '',
    status: entry?.status ?? 200,
    contentType: entry?.contentType ?? 'text/plain; charset=utf-8',
  };
  if (!entry) return base;
  const bytes = base64ToBytes(entry.dataB64);
  if (bytes.length === 0) return base;
  if (printableRatio(bytes) > 0.7) {
    base.text = bytesToLatin1(bytes);
    base.format = 'text';
  } else {
    base.text = bytesToHex(bytes);
    base.format = 'hex';
  }
  return base;
}

function fromEditor(editor: EditorEntry): RuleEntry {
  const bytes =
    editor.format === 'hex' ? hexToBytes(editor.text) : textToBytes(editor.text);
  const entry: RuleEntry = { dataB64: bytesToBase64(bytes) };
  if (props.protocol === 'mqtt' && editor.topic.trim()) entry.topic = editor.topic.trim();
  if (props.protocol === 'http') {
    entry.status = Number(editor.status) || 200;
    if (editor.contentType.trim()) entry.contentType = editor.contentType.trim();
  }
  return entry;
}

const mode = ref<RuleMode>(props.rules.mode ?? 'off');
const autoEntry = ref<EditorEntry>(toEditor(props.rules.auto));
const cycleEntries = ref<EditorEntry[]>(
  (props.rules.cycle ?? []).map(toEditor).length > 0
    ? (props.rules.cycle ?? []).map(toEditor)
    : [toEditor(undefined), toEditor(undefined), toEditor(undefined)],
);
const lastApplied = ref<string>(JSON.stringify(snapshot()));
const error = ref('');

watch(
  () => props.rules,
  (next) => {
    mode.value = next.mode ?? 'off';
    autoEntry.value = toEditor(next.auto);
    const list = (next.cycle ?? []).map(toEditor);
    cycleEntries.value = list.length > 0 ? list : [toEditor(undefined)];
    lastApplied.value = JSON.stringify(snapshot());
  },
  { deep: true },
);

function snapshot(): RuleSet {
  const result: RuleSet = { mode: mode.value };
  result.auto = fromEditor(autoEntry.value);
  result.cycle = cycleEntries.value.map(fromEditor);
  return result;
}

const dirty = computed(() => JSON.stringify(snapshot()) !== lastApplied.value);

const canEcho = true;

function addEntry(): void {
  if (cycleEntries.value.length >= 20) return;
  cycleEntries.value.push(toEditor(undefined));
}

function removeEntry(index: number): void {
  cycleEntries.value.splice(index, 1);
  if (cycleEntries.value.length === 0) cycleEntries.value.push(toEditor(undefined));
}

function apply(): void {
  error.value = '';
  const result: RuleSet = { mode: mode.value };
  try {
    result.auto = fromEditor(autoEntry.value);
    result.cycle = cycleEntries.value.map(fromEditor);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '报文格式错误';
    return;
  }

  if (mode.value === 'auto' && autoEntry.value.text.length === 0) {
    error.value = '自动响应内容不能为空';
    return;
  }
  if (mode.value === 'cycle' && cycleEntries.value.every((e) => e.text.length === 0)) {
    error.value = '循环响应至少要填一条';
    return;
  }

  emit('apply', result);
  lastApplied.value = JSON.stringify(result);
}

const modeOptions: Array<{ value: RuleMode; label: string }> = [
  { value: 'off', label: '关闭' },
  { value: 'auto', label: '自动响应' },
  { value: 'cycle', label: '循环响应' },
  { value: 'echo', label: '回声' },
];

const entryLabel = computed(() => (props.protocol === 'mqtt' ? 'Payload' : '响应内容'));
</script>

<template>
  <section class="flex flex-col">
    <div class="flex items-center px-3 pt-2 text-[11px]">
      <span :class="rules.mode !== 'off' ? 'text-success' : 'text-fg-3'">
        {{ rules.mode !== 'off' ? `生效中 · ${modeOptions.find((m) => m.value === rules.mode)?.label}` : '未启用' }}
      </span>
    </div>

    <div class="space-y-2 p-3 text-xs">
      <div class="flex flex-wrap gap-1">
        <button
          v-for="option in modeOptions"
          :key="option.value"
          class="rounded border px-2 py-1"
          :class="
            mode === option.value
              ? 'border-accent bg-accent/20 text-accent'
              : 'border-line text-fg-2 hover:bg-inset'
          "
          :disabled="disabled && option.value !== 'off'"
          @click="mode = option.value"
        >
          {{ option.label }}
        </button>
      </div>

      <p v-if="mode === 'echo'" class="text-[11px] leading-4 text-fg-3">
        把收到的报文原样回给发送方，不需要填内容。
      </p>

      <template v-if="mode === 'auto'">
        <div class="rounded border border-line p-2">
          <div class="mb-1 flex items-center gap-1">
            <span class="text-fg-3">{{ entryLabel }}</span>
            <div class="ml-auto flex overflow-hidden rounded border border-line">
              <button
                class="px-1.5 py-0.5"
                :class="autoEntry.format === 'text' ? 'bg-accent text-on-accent' : 'text-fg-2'"
                @click="autoEntry.format = 'text'"
              >
                文本
              </button>
              <button
                class="px-1.5 py-0.5"
                :class="autoEntry.format === 'hex' ? 'bg-accent text-on-accent' : 'text-fg-2'"
                @click="autoEntry.format = 'hex'"
              >
                HEX
              </button>
            </div>
          </div>
          <input
            v-model="autoEntry.text"
            class="field text-xs"
            :placeholder="autoEntry.format === 'hex' ? '例如：4F 4B' : '例如：OK'"
          />
          <div v-if="protocol === 'mqtt'" class="mt-1 flex items-center gap-1">
            <span class="shrink-0 text-fg-3">主题</span>
            <input
              v-model="autoEntry.topic"
              class="w-full rounded border border-line bg-base px-2 py-1 font-mono text-xs text-fg-2"
              placeholder="留空则沿用收到的主题"
            />
          </div>
          <div v-if="protocol === 'http'" class="mt-1 flex items-center gap-1">
            <span class="shrink-0 text-fg-3">状态码</span>
            <input
              v-model.number="autoEntry.status"
              type="number"
              min="100"
              max="599"
              class="w-16 rounded border border-line bg-base px-2 py-1 font-mono text-xs text-fg-2"
            />
            <input
              v-model="autoEntry.contentType"
              class="min-w-0 flex-1 rounded border border-line bg-base px-2 py-1 font-mono text-xs text-fg-2"
              placeholder="Content-Type"
            />
          </div>
        </div>
      </template>

      <template v-if="mode === 'cycle'">
        <div
          v-for="(entry, index) in cycleEntries"
          :key="index"
          class="rounded border border-line p-2"
        >
          <div class="mb-1 flex items-center gap-1">
            <span class="text-fg-3">第 {{ index + 1 }} 条</span>
            <div class="ml-auto flex items-center gap-1">
              <div class="flex overflow-hidden rounded border border-line">
                <button
                  class="px-1.5 py-0.5"
                  :class="entry.format === 'text' ? 'bg-accent text-on-accent' : 'text-fg-2'"
                  @click="entry.format = 'text'"
                >
                  文本
                </button>
                <button
                  class="px-1.5 py-0.5"
                  :class="entry.format === 'hex' ? 'bg-accent text-on-accent' : 'text-fg-2'"
                  @click="entry.format = 'hex'"
                >
                  HEX
                </button>
              </div>
              <button class="px-1 text-danger hover:text-danger" title="删除" @click="removeEntry(index)">
                ×
              </button>
            </div>
          </div>
          <input
            v-model="entry.text"
            class="field text-xs"
            :placeholder="entry.format === 'hex' ? '例如：01 02' : '例如：OK'"
          />
          <div v-if="protocol === 'mqtt'" class="mt-1 flex items-center gap-1">
            <span class="shrink-0 text-fg-3">主题</span>
            <input
              v-model="entry.topic"
              class="w-full rounded border border-line bg-base px-2 py-1 font-mono text-xs text-fg-2"
              placeholder="留空则沿用收到的主题"
            />
          </div>
          <div v-if="protocol === 'http'" class="mt-1 flex items-center gap-1">
            <span class="shrink-0 text-fg-3">状态码</span>
            <input
              v-model.number="entry.status"
              type="number"
              min="100"
              max="599"
              class="w-16 rounded border border-line bg-base px-2 py-1 font-mono text-xs text-fg-2"
            />
            <input
              v-model="entry.contentType"
              class="min-w-0 flex-1 rounded border border-line bg-base px-2 py-1 font-mono text-xs text-fg-2"
              placeholder="Content-Type"
            />
          </div>
        </div>
        <button class="w-full rounded border border-dashed border-line py-1 text-fg-3 hover:bg-inset" @click="addEntry">
          + 添加一条
        </button>
      </template>

      <div class="flex items-center gap-2 pt-1">
        <button class="btn-primary text-xs" :disabled="!dirty" @click="apply">应用规则</button>
        <span v-if="dirty" class="text-[11px] text-warning">有未应用的修改</span>
        <span v-else class="text-[11px] text-fg-3">
          {{ rules.mode === 'off' ? '未启用' : '与服务器一致' }}
        </span>
      </div>

      <p v-if="error" class="text-[11px] text-danger">{{ error }}</p>

      <p class="text-[11px] leading-4 text-fg-3">
        规则在服务端执行，关掉浏览器仍然生效；账号模式下会持久化保存，重启服务后自动恢复。
      </p>
    </div>
  </section>
</template>
