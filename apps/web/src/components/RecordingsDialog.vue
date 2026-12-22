<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { PROTOCOL_LABELS } from '@protobench/shared';
import {
  deleteRecording,
  downloadBlob,
  listRecordings,
  recordingHar,
  recordingJsonl,
  recordingPcap,
  type StoredRecording,
} from '@/lib/recordings';
import { formatDateTime } from '@/lib/format';

const emit = defineEmits<{ close: []; replay: [StoredRecording] }>();

const recordings = ref<StoredRecording[]>([]);
const loading = ref(true);
const error = ref('');

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    recordings.value = await listRecordings();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '读取录制失败';
  } finally {
    loading.value = false;
  }
}

function exportJsonl(item: StoredRecording): void {
  downloadBlob(`${item.id}.jsonl`, [recordingJsonl(item)], 'application/jsonl');
}

function exportPcap(item: StoredRecording): void {
  const pcap = recordingPcap(item);
  downloadBlob(`${item.id}.pcap`, [pcap.buffer as ArrayBuffer], 'application/vnd.tcpdump.pcap');
}

function exportHar(item: StoredRecording): void {
  downloadBlob(`${item.id}.har`, [recordingHar(item)], 'application/json');
}

async function remove(item: StoredRecording): Promise<void> {
  if (!window.confirm(`删除录制「${item.name}」？`)) return;
  try {
    await deleteRecording(item.id);
    await load();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '删除失败';
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  return `${Math.floor(seconds / 60)} 分 ${(seconds % 60).toFixed(0)} 秒`;
}

onMounted(load);
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    role="presentation"
    @click.self="emit('close')"
  >
    <section
      class="card flex max-h-[82vh] w-full min-w-0 max-w-2xl flex-col"
      role="dialog"
      aria-modal="true"
      aria-labelledby="recordings-title"
    >
      <div class="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5 sm:px-4 sm:py-3">
        <div class="min-w-0 flex-1">
          <h2 id="recordings-title" class="text-sm font-semibold text-fg-1">录制与回放</h2>
          <p class="mt-0.5 text-[11px] leading-4 text-fg-3">
            录制保存在当前浏览器本地（IndexedDB），可回放或导出 JSONL / PCAP / HAR。
          </p>
        </div>
        <button class="btn-ghost shrink-0 whitespace-nowrap px-2 py-1" @click="emit('close')">关闭</button>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto p-3 text-xs">
        <p v-if="error" class="mb-2 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
          {{ error }}
        </p>
        <div v-if="loading" class="py-8 text-center text-fg-3">加载中…</div>
        <div v-else-if="recordings.length === 0" class="py-8 text-center leading-6 text-fg-3">
          还没有录制。关闭此窗口后点击工具栏「录制」，再收发一些报文，停止录制即可保存。
        </div>
        <div v-else class="space-y-2">
          <div
            v-for="item in recordings"
            :key="item.id"
            class="rounded-md border border-line bg-inset/50 p-3"
          >
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium text-fg-1">{{ item.name }}</span>
              <span class="text-[11px] text-fg-3">{{ formatDateTime(item.createdAt) }}</span>
              <span class="ml-auto tabular-nums text-[11px] text-fg-3">
                {{ item.events.length }} 条 · {{ formatDuration(item.durationMs) }}
              </span>
            </div>
            <div class="mt-1.5 flex flex-wrap items-center gap-1.5">
              <span
                v-for="protocol in item.protocols"
                :key="protocol"
                class="tag bg-accent/10 text-accent"
              >
                {{ PROTOCOL_LABELS[protocol] }}
              </span>
            </div>
            <div class="mt-2.5 flex flex-wrap gap-1.5">
              <button class="btn-primary px-2.5 py-1 text-[11px]" @click="emit('replay', item)">
                回放
              </button>
              <button class="btn-ghost px-2 py-1 text-[11px]" @click="exportJsonl(item)">JSONL</button>
              <button class="btn-ghost px-2 py-1 text-[11px]" @click="exportPcap(item)">PCAP</button>
              <button class="btn-ghost px-2 py-1 text-[11px]" @click="exportHar(item)">HAR</button>
              <button
                class="ml-auto rounded border border-danger/40 px-2 py-1 text-[11px] text-danger hover:bg-danger/15"
                @click="remove(item)"
              >
                删除
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
