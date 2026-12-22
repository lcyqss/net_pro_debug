<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { PROTOCOL_LABELS, type Protocol } from '@protobench/shared';
import StreamList from '@/components/StreamList.vue';
import EventDetail from '@/components/inspector/EventDetail.vue';
import { formatDateTime } from '@/lib/format';
import {
  downloadBlob,
  recordingHar,
  recordingJsonl,
  recordingPcap,
  recordingProtocols,
  type StoredRecording,
} from '@/lib/recordings';

const props = defineProps<{ recording: StoredRecording }>();
const emit = defineEmits<{ close: [] }>();

const protocolOptions = computed(() => {
  const list = recordingProtocols(props.recording);
  return list.length > 0 ? list : (['udp'] as Protocol[]);
});
const activeProtocol = ref<Protocol>(protocolOptions.value[0] ?? 'udp');

const events = computed(() =>
  props.recording.events
    .filter((event) => event.protocol === activeProtocol.value)
    .sort((a, b) => a.ts - b.ts || a.seq - b.seq),
);
const baseTs = computed(() => events.value[0]?.ts ?? props.recording.createdAt);
const durationMs = computed(() => {
  const list = events.value;
  if (list.length === 0) return 1;
  return Math.max(1, list[list.length - 1]!.ts - baseTs.value);
});

const currentMs = ref(0);
const playing = ref(false);
const speed = ref(1);
const selectedSeq = ref<number | null>(null);

const revealed = computed(() =>
  events.value.filter((event) => event.ts - baseTs.value <= currentMs.value),
);
const selectedEvent = computed(
  () => revealed.value.find((event) => event.seq === selectedSeq.value) ?? null,
);

let timer: number | undefined;
let lastTick = 0;

function pause(): void {
  playing.value = false;
  if (timer !== undefined) {
    window.clearInterval(timer);
    timer = undefined;
  }
}

function tick(): void {
  const now = performance.now();
  const delta = (now - lastTick) * speed.value;
  lastTick = now;
  currentMs.value = Math.min(durationMs.value, currentMs.value + delta);
  if (currentMs.value >= durationMs.value) pause();
}

function play(): void {
  if (currentMs.value >= durationMs.value) currentMs.value = 0;
  pause();
  playing.value = true;
  lastTick = performance.now();
  timer = window.setInterval(tick, 50);
}

function togglePlay(): void {
  if (playing.value) pause();
  else play();
}

function onSeek(event: Event): void {
  currentMs.value = Number((event.target as HTMLInputElement).value);
  if (playing.value) lastTick = performance.now();
}

watch(activeProtocol, () => {
  pause();
  currentMs.value = 0;
  selectedSeq.value = null;
});

onBeforeUnmount(pause);

function exportJsonl(): void {
  downloadBlob(`${props.recording.id}.jsonl`, [recordingJsonl(props.recording)], 'application/jsonl');
}

function exportPcap(): void {
  const pcap = recordingPcap(props.recording);
  downloadBlob(`${props.recording.id}.pcap`, [pcap.buffer as ArrayBuffer], 'application/vnd.tcpdump.pcap');
}

function exportHar(): void {
  downloadBlob(`${props.recording.id}.har`, [recordingHar(props.recording)], 'application/json');
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)} s`;
}
</script>

<template>
  <div class="fixed inset-0 z-40 flex flex-col bg-base" role="dialog" aria-modal="true" aria-label="录制回放">
    <header class="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-raised px-3">
      <span class="tag bg-warning/15 text-warning">回放</span>
      <span class="truncate text-sm font-semibold text-fg-1">{{ recording.name }}</span>
      <span class="hidden text-[11px] text-fg-3 md:inline">
        {{ formatDateTime(recording.createdAt) }} · {{ recording.events.length }} 条
      </span>
      <div class="ml-auto flex items-center gap-1.5">
        <button class="btn-ghost px-2 py-1 text-[11px]" @click="exportJsonl">JSONL</button>
        <button class="btn-ghost px-2 py-1 text-[11px]" @click="exportPcap">PCAP</button>
        <button class="btn-ghost px-2 py-1 text-[11px]" @click="exportHar">HAR</button>
        <button class="btn-primary px-2.5 py-1 text-[11px]" @click="emit('close')">退出回放</button>
      </div>
    </header>

    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-line bg-raised px-3 py-2 text-xs">
      <div class="flex overflow-hidden rounded-md border border-line">
        <button
          v-for="protocol in protocolOptions"
          :key="protocol"
          class="px-2 py-1 text-[12px]"
          :class="
            activeProtocol === protocol ? 'bg-accent/15 text-accent' : 'text-fg-2 hover:bg-inset'
          "
          @click="activeProtocol = protocol"
        >
          {{ PROTOCOL_LABELS[protocol] }}
        </button>
      </div>

      <button
        class="btn-primary min-w-[64px] px-3 py-1 text-[12px]"
        :disabled="events.length === 0"
        @click="togglePlay"
      >
        {{ playing ? '暂停' : '播放' }}
      </button>

      <input
        type="range"
        class="min-w-[120px] flex-1 accent-accent"
        aria-label="回放进度"
        min="0"
        :max="durationMs"
        step="1"
        :value="currentMs"
        :disabled="events.length === 0"
        @input="onSeek"
      />

      <span class="shrink-0 tabular-nums font-mono text-[11px] text-fg-2">
        {{ formatSeconds(currentMs) }} / {{ formatSeconds(durationMs) }}
      </span>

      <label class="flex shrink-0 items-center gap-1 text-fg-3">
        速度
        <select
          v-model.number="speed"
          aria-label="回放速度"
          class="rounded border border-line bg-base px-1.5 py-1 text-fg-2"
        >
          <option :value="0.5">0.5×</option>
          <option :value="1">1×</option>
          <option :value="2">2×</option>
          <option :value="4">4×</option>
          <option :value="10">10×</option>
        </select>
      </label>

      <span class="shrink-0 tabular-nums text-[11px] text-fg-3">
        {{ revealed.length }} / {{ events.length }} 条
      </span>
    </div>

    <main class="flex min-h-0 flex-1 gap-3 p-3">
      <section class="card flex min-h-0 min-w-0 flex-1 flex-col">
        <StreamList
          :events="revealed"
          :selected-seq="selectedSeq"
          view="hex"
          :paused="!playing"
          :total-count="events.length"
          @select="selectedSeq = $event"
        />
      </section>
      <aside class="card flex w-80 shrink-0 flex-col overflow-hidden xl:w-96">
        <div class="min-h-0 flex-1 overflow-y-auto">
          <EventDetail :event="selectedEvent" />
        </div>
      </aside>
    </main>
  </div>
</template>
