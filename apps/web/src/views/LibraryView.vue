<script setup lang="ts">
import { ref } from 'vue';
import HistoryDialog from '@/components/HistoryDialog.vue';
import RecordingsDialog from '@/components/RecordingsDialog.vue';
import ReplayView from '@/views/ReplayView.vue';
import type { StoredRecording } from '@/lib/recordings';

defineProps<{ canUseHistory: boolean }>();

const historyOpen = ref(false);
const recordingsOpen = ref(false);
const replaying = ref<StoredRecording | null>(null);
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <ReplayView v-if="replaying" :recording="replaying" @close="replaying = null" />
    <template v-else>
      <header class="page-header">
        <div class="min-w-0">
          <h1 class="text-base font-semibold text-fg-1">记录库</h1>
          <p class="mt-0.5 text-[12px] text-fg-3">
            回放浏览器本地录制、查询服务端持久化历史报文，支持 JSONL / PCAP / HAR / CSV 导出。
          </p>
        </div>
      </header>
      <div class="min-h-0 flex-1 overflow-y-auto p-4">
        <div class="mx-auto grid max-w-5xl gap-4 md:grid-cols-2">
          <section class="card flex flex-col">
            <h2 class="card-title">录制与回放</h2>
            <div class="flex flex-1 flex-col gap-3 p-4 text-xs">
              <p class="leading-5 text-fg-3">
                录制保存在当前浏览器本地 IndexedDB，可回放时间线并导出 JSONL / PCAP / HAR。
                在工作台工具栏点击「录制」开始采集，停止时会自动保存。
              </p>
              <ul class="list-disc space-y-1 pl-4 leading-5 text-fg-3">
                <li>适合复现和分享一次完整抓包过程</li>
                <li>回放支持速度调节、拖动与单条详情</li>
              </ul>
              <div class="mt-auto pt-2">
                <button class="btn-primary px-4 py-2" data-open-recordings @click="recordingsOpen = true">
                  打开录制与回放
                </button>
              </div>
            </div>
          </section>

          <section class="card flex flex-col">
            <h2 class="card-title">历史报文</h2>
            <div class="flex flex-1 flex-col gap-3 p-4 text-xs">
              <p v-if="canUseHistory" class="leading-5 text-fg-3">
                账号模式下，平台把收发的报文持久化到服务端，可按关键字、协议、方向、时间检索，并导出 CSV / JSONL。
              </p>
              <p v-else class="leading-5 text-fg-3">
                历史报文需要账号模式登录后使用；当前单口令模式下仅保留实时日志与本地录制。
              </p>
              <ul v-if="canUseHistory" class="list-disc space-y-1 pl-4 leading-5 text-fg-3">
                <li>每账号保留最近若干条，单条按大小截断</li>
                <li>支持从历史中定位失败请求与重放分析</li>
                <li>AI 可通过 MCP 的 history_search 工具检索</li>
              </ul>
              <div class="mt-auto pt-2">
                <button
                  class="btn-primary px-4 py-2 disabled:opacity-40"
                  :disabled="!canUseHistory"
                  data-open-history
                  @click="historyOpen = true"
                >
                  打开历史报文
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>

      <HistoryDialog v-if="historyOpen" @close="historyOpen = false" />
      <RecordingsDialog
        v-if="recordingsOpen"
        @close="recordingsOpen = false"
        @replay="replaying = $event; recordingsOpen = false"
      />
    </template>
  </div>
</template>
