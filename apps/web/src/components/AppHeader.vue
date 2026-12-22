<script setup lang="ts">
import { computed, ref } from 'vue';
import { PROTOCOLS, PROTOCOL_LABELS, type EndpointInfo, type Protocol } from '@protobench/shared';

const props = defineProps<{
  active: Protocol;
  endpoints: Partial<Record<Protocol, EndpointInfo | null>>;
  allocating: Partial<Record<Protocol, boolean>>;
  status: 'connecting' | 'open' | 'closed';
  leftOpen: boolean;
  rightOpen: boolean;
}>();

const emit = defineEmits<{
  select: [Protocol];
  'toggle-left': [];
  'toggle-right': [];
}>();

const statusLabel = computed(
  () => ({ connecting: '连接中', open: '已连接', closed: '已断开' })[props.status],
);

function dotClass(protocol: Protocol): string {
  if (props.endpoints[protocol]) return 'bg-accent';
  if (props.allocating[protocol]) return 'bg-warning animate-pulse';
  return 'border border-fg-3';
}

const leftToggle = ref<HTMLButtonElement | null>(null);
const rightToggle = ref<HTMLButtonElement | null>(null);

defineExpose({
  focusLeftToggle: () => leftToggle.value?.focus(),
  focusRightToggle: () => rightToggle.value?.focus(),
});
</script>

<template>
  <header
    data-workbench-header
    class="flex h-12 shrink-0 items-center gap-1.5 border-b border-line bg-raised px-2 sm:gap-2 sm:px-3"
  >
    <button
      ref="leftToggle"
      data-panel-left
      class="btn-ghost px-2 py-1"
      :class="leftOpen ? 'text-accent' : ''"
      :title="leftOpen ? '隐藏端点面板' : '显示端点面板'"
      :aria-label="leftOpen ? '隐藏端点面板' : '显示端点面板'"
      :aria-expanded="leftOpen"
      aria-controls="endpoint-panel"
      @click="emit('toggle-left')"
    >
      ☰
    </button>

    <nav class="flex min-w-0 items-center gap-1 overflow-x-auto" role="tablist" aria-label="协议切换">
      <button
        v-for="protocol in PROTOCOLS"
        :key="protocol"
        role="tab"
        :aria-selected="protocol === active"
        class="tab shrink-0"
        :class="protocol === active ? 'tab-active' : 'tab-idle'"
        :title="
          endpoints[protocol]
            ? `${PROTOCOL_LABELS[protocol]} · 端口 ${endpoints[protocol]?.port}`
            : `${PROTOCOL_LABELS[protocol]} · 未分配`
        "
        @click="emit('select', protocol)"
      >
        <span class="h-1.5 w-1.5 shrink-0 rounded-full" :class="dotClass(protocol)" />
        {{ PROTOCOL_LABELS[protocol] }}
      </button>
    </nav>

    <div class="ml-auto flex shrink-0 items-center gap-2 text-[12px]">
      <span class="hidden items-center gap-1.5 sm:flex" :title="statusLabel">
        <span
          class="h-1.5 w-1.5 rounded-full"
          :class="{
            'bg-success': status === 'open',
            'bg-warning animate-pulse': status === 'connecting',
            'bg-danger': status === 'closed',
          }"
        />
        <span class="text-fg-3">{{ statusLabel }}</span>
      </span>
      <button
        ref="rightToggle"
        data-panel-right
        class="btn-ghost px-2 py-1"
        :class="rightOpen ? 'text-accent' : ''"
        :title="rightOpen ? '隐藏检查器' : '显示检查器'"
        :aria-label="rightOpen ? '隐藏检查器' : '显示检查器'"
        :aria-expanded="rightOpen"
        aria-controls="inspector-panel"
        @click="emit('toggle-right')"
      >
        检查器
      </button>
    </div>
  </header>
</template>
