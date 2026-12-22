<script setup lang="ts">
import { ref } from 'vue';

const props = defineProps<{
  query: string;
  dir: 'all' | 'in' | 'out' | 'sys';
  view: 'hex' | 'text';
  paused: boolean;
  shown: number;
  total: number;
  recording: boolean;
  recordingCount: number;
}>();

const emit = defineEmits<{
  'update:query': [string];
  'update:dir': ['all' | 'in' | 'out' | 'sys'];
  'update:view': ['hex' | 'text'];
  'toggle-pause': [];
  'toggle-record': [];
  'open-recordings': [];
  clear: [];
  export: ['jsonl' | 'txt'];
}>();

const searchInput = ref<HTMLInputElement | null>(null);

const DIRS: Array<{ value: 'all' | 'in' | 'out' | 'sys'; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'in', label: '收' },
  { value: 'out', label: '发' },
  { value: 'sys', label: '系统' },
];

function focusSearch(): void {
  searchInput.value?.focus();
  searchInput.value?.select();
}

defineExpose({ focusSearch });
</script>

<template>
  <div class="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
    <div class="relative min-w-[150px] flex-1">
      <input
        ref="searchInput"
        :value="query"
        class="w-full rounded-md border border-line bg-inset py-1 pl-7 pr-2 text-[12px] text-fg-1 outline-none placeholder:text-fg-3 focus:border-accent"
        placeholder="搜索报文 / 对端 / 主题"
        title="按 / 聚焦搜索"
        aria-label="搜索报文 / 对端 / 主题"
        @input="emit('update:query', ($event.target as HTMLInputElement).value)"
      />
      <span class="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[12px] text-fg-3">
        ⌕
      </span>
    </div>

    <!-- 控件组在窄屏内部也允许换行，避免把整个页面撑出最小宽度 -->
    <div class="flex min-w-0 flex-wrap items-center gap-1.5 sm:gap-2">
      <div class="flex overflow-hidden rounded-md border border-line">
        <button
          v-for="option in DIRS"
          :key="option.value"
          class="px-2 py-1 text-[12px]"
          :class="dir === option.value ? 'bg-accent/15 text-accent' : 'text-fg-2 hover:bg-inset'"
          @click="emit('update:dir', option.value)"
        >
          {{ option.label }}
        </button>
      </div>

      <div class="flex overflow-hidden rounded-md border border-line">
        <button
          class="px-2 py-1 text-[12px]"
          :class="view === 'hex' ? 'bg-accent/15 text-accent' : 'text-fg-2 hover:bg-inset'"
          @click="emit('update:view', 'hex')"
        >
          HEX
        </button>
        <button
          class="px-2 py-1 text-[12px]"
          :class="view === 'text' ? 'bg-accent/15 text-accent' : 'text-fg-2 hover:bg-inset'"
          @click="emit('update:view', 'text')"
        >
          文本
        </button>
      </div>

      <span class="shrink-0 tabular-nums text-[11px] text-fg-3">
        {{ shown === total ? `${total} 条` : `${shown} / ${total} 条` }}
      </span>

      <button class="btn-ghost px-2 py-1" @click="emit('toggle-pause')">
        {{ paused ? '恢复' : '暂停' }}
      </button>
      <button
        class="px-2 py-1"
        :class="
          recording
            ? 'btn rounded-md bg-danger/15 text-danger hover:bg-danger/25'
            : 'btn-ghost'
        "
        :title="recording ? '停止录制并保存' : '录制当前所有协议的新报文'"
        @click="emit('toggle-record')"
      >
        <span v-if="recording" class="mr-1 inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-danger" />
        {{ recording ? `停止 ${recordingCount}` : '录制' }}
      </button>
      <button class="btn-ghost px-2 py-1" @click="emit('open-recordings')">回放</button>
      <button class="btn-ghost px-2 py-1" @click="emit('clear')">清空</button>

      <details class="relative">
        <summary class="btn-ghost cursor-pointer list-none px-2 py-1 select-none">导出</summary>
        <div class="absolute right-0 z-20 mt-1 w-44 rounded-md border border-line bg-raised p-1 shadow-lg">
          <button
            class="w-full rounded px-2 py-1 text-left text-[12px] text-fg-2 hover:bg-inset hover:text-fg-1"
            @click="emit('export', 'jsonl'); ($event.target as HTMLElement).closest('details')?.removeAttribute('open')"
          >
            JSONL（结构化）
          </button>
          <button
            class="w-full rounded px-2 py-1 text-left text-[12px] text-fg-2 hover:bg-inset hover:text-fg-1"
            @click="emit('export', 'txt'); ($event.target as HTMLElement).closest('details')?.removeAttribute('open')"
          >
            TXT（可读）
          </button>
        </div>
      </details>
    </div>
  </div>
</template>
