<script setup lang="ts">
import { ref, watch } from 'vue';
import type { WireEvent } from '@protobench/shared';
import EventDetail from './inspector/EventDetail.vue';

const props = defineProps<{
  event: WireEvent | null;
  /** 当前协议是否有专属设置（WebSocket / MQTT）。 */
  showSettings: boolean;
  settingsLabel: string;
  /** 规则是否已启用，用于在标签上标个点。 */
  rulesActive: boolean;
}>();

type Tab = 'detail' | 'rules' | 'settings';
const tab = ref<Tab>('detail');

// 选中一条报文时自动跳到详情，不用手动切标签
watch(
  () => props.event?.seq,
  (seq) => {
    if (seq !== undefined) tab.value = 'detail';
  },
);

const tabs = ref<Array<{ value: Tab; label: string }>>([]);
watch(
  () => [props.showSettings, props.settingsLabel] as const,
  () => {
    tabs.value = [
      { value: 'detail', label: '详情' },
      { value: 'rules', label: '规则' },
      ...(props.showSettings ? [{ value: 'settings' as Tab, label: props.settingsLabel.replace(' 设置', '') }] : []),
    ];
  },
  { immediate: true },
);

// 协议切换后设置标签可能消失，回退到详情
watch(
  () => props.showSettings,
  (show) => {
    if (!show && tab.value === 'settings') tab.value = 'detail';
  },
);
</script>

<template>
  <div data-inspector class="card flex min-h-0 flex-col">
    <div class="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
      <button
        v-for="item in tabs"
        :key="item.value"
        class="relative rounded-md px-2.5 py-1 text-[12px]"
        :class="tab === item.value ? 'bg-accent/10 text-accent' : 'text-fg-2 hover:bg-inset'"
        @click="tab = item.value"
      >
        {{ item.label }}
        <span
          v-if="item.value === 'rules' && rulesActive"
          class="absolute right-0.5 top-0.5 h-1 w-1 rounded-full bg-success"
        />
      </button>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto">
      <EventDetail v-if="tab === 'detail'" :event="event" />
      <slot v-else-if="tab === 'rules'" name="rules" />
      <slot v-else name="settings" />
    </div>
  </div>
</template>
