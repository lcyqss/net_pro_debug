<script setup lang="ts">
import { computed } from 'vue';
import { base64ToBytes, decodeTextPayload, type WireEvent } from '@protobench/shared';
import { formatTime } from '@/lib/format';

const props = defineProps<{ events: WireEvent[] }>();
const emit = defineEmits<{ select: [string] }>();

interface TopicSummary {
  topic: string;
  count: number;
  lastTs: number;
  lastPreview: string;
  lastNote: string;
}

const topics = computed<TopicSummary[]>(() => {
  const map = new Map<string, TopicSummary>();
  for (const event of props.events) {
    if (!event.topic || event.dir === 'sys') continue;
    let item = map.get(event.topic);
    if (!item) {
      item = { topic: event.topic, count: 0, lastTs: 0, lastPreview: '', lastNote: '' };
      map.set(event.topic, item);
    }
    item.count++;
    if (event.ts >= item.lastTs) {
      item.lastTs = event.ts;
      const bytes = base64ToBytes(event.dataB64);
      const preview = bytes.length > 0 ? decodeTextPayload(bytes).text : '';
      item.lastPreview = preview.replace(/\s+/g, ' ').slice(0, 80);
      item.lastNote = event.note ?? '';
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || b.lastTs - a.lastTs);
});

function previewOf(item: TopicSummary): string {
  const flags = [
    item.lastNote.includes('retain') ? 'retain' : '',
    item.lastNote.includes('QoS') ? item.lastNote.match(/QoS\s*\d+/)?.[0] ?? '' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return flags ? `${item.lastPreview || '（空）'} · ${flags}` : item.lastPreview || '（空）';
}
</script>

<template>
  <section class="card">
    <h2 class="card-title">
      <span>主题（{{ topics.length }}）</span>
      <span class="text-[10px] font-normal normal-case text-fg-3">点击按主题筛选</span>
    </h2>
    <div class="max-h-56 overflow-y-auto p-2 text-xs">
      <div v-if="topics.length === 0" class="px-1 py-2 text-fg-3">
        暂无发布或订阅主题。客户端收发消息后会在这里汇总。
      </div>
      <button
        v-for="item in topics"
        :key="item.topic"
        class="block w-full rounded px-1.5 py-1.5 text-left hover:bg-inset"
        :title="`筛选主题 ${item.topic}`"
        @click="emit('select', item.topic)"
      >
        <div class="flex items-center gap-2">
          <span class="min-w-0 flex-1 truncate font-mono text-[11px] text-accent">{{ item.topic }}</span>
          <span class="shrink-0 tabular-nums text-[10px] text-fg-3">×{{ item.count }}</span>
        </div>
        <div class="mt-0.5 flex items-center gap-2 text-[10px] text-fg-3">
          <span class="shrink-0 tabular-nums">{{ formatTime(item.lastTs) }}</span>
          <span class="min-w-0 truncate font-mono">{{ previewOf(item) }}</span>
        </div>
      </button>
    </div>
  </section>
</template>
