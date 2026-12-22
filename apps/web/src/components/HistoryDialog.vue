<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  PROTOCOL_LABELS,
  PROTOCOLS,
  type HistoryEntryDto,
  type HistorySearchResponse,
  type Protocol,
} from '@protobench/shared';
import { copyText, formatDateTime, formatTime } from '@/lib/format';
import { downloadBlob } from '@/lib/recordings';
import { apiFetch } from '@/lib/project';

const emit = defineEmits<{ close: [] }>();
const PAGE_SIZE = 50;

const keyword = ref('');
const protocolFilter = ref<'' | Protocol>('');
const dirFilter = ref<'' | 'in' | 'out' | 'sys'>('');
const fromTime = ref('');
const toTime = ref('');

const entries = ref<HistoryEntryDto[]>([]);
const total = ref(0);
const page = ref(0);
const loading = ref(false);
const error = ref('');
const selectedId = ref<number | null>(null);
const copied = ref('');
const exporting = ref(false);

const pages = computed(() => Math.max(1, Math.ceil(total.value / PAGE_SIZE)));
const selected = computed(
  () => entries.value.find((entry) => entry.id === selectedId.value) ?? null,
);

function filterParams(): URLSearchParams {
  const params = new URLSearchParams();
  if (keyword.value.trim()) params.set('q', keyword.value.trim());
  if (protocolFilter.value) params.set('protocol', protocolFilter.value);
  if (dirFilter.value) params.set('dir', dirFilter.value);
  if (fromTime.value) {
    const ts = new Date(fromTime.value).getTime();
    if (Number.isFinite(ts)) params.set('from', String(ts));
  }
  if (toTime.value) {
    const ts = new Date(toTime.value).getTime();
    if (Number.isFinite(ts)) params.set('to', String(ts + 59_999));
  }
  return params;
}

async function load(targetPage = page.value): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const params = filterParams();
    params.set('limit', String(PAGE_SIZE));
    params.set('offset', String(Math.max(0, targetPage) * PAGE_SIZE));
    const response = await apiFetch(`/api/history?${params.toString()}`);
    const data = (await response.json().catch(() => null)) as
      | (HistorySearchResponse & { error?: string })
      | { ok?: false; error?: string }
      | null;
    if (!response.ok || !data?.ok || !('entries' in data)) {
      error.value = (data && 'error' in data && data.error) || `加载失败（HTTP ${response.status}）`;
      return;
    }
    entries.value = data.entries;
    total.value = data.total;
    page.value = Math.floor(data.offset / data.limit);
    if (!data.entries.some((entry) => entry.id === selectedId.value)) {
      selectedId.value = data.entries[0]?.id ?? null;
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    loading.value = false;
  }
}

function search(): void {
  void load(0);
}

function resetFilters(): void {
  keyword.value = '';
  protocolFilter.value = '';
  dirFilter.value = '';
  fromTime.value = '';
  toTime.value = '';
  void load(0);
}

function goPage(delta: number): void {
  const next = Math.min(pages.value - 1, Math.max(0, page.value + delta));
  if (next === page.value) return;
  void load(next);
}

async function exportHistory(format: 'csv' | 'jsonl'): Promise<void> {
  if (exporting.value) return;
  error.value = '';
  exporting.value = true;
  try {
    const params = filterParams();
    params.set('format', format);
    const response = await apiFetch(`/api/history/export?${params.toString()}`);
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      error.value = data?.error ?? `导出失败（HTTP ${response.status}）`;
      return;
    }
    const blob = await response.blob();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    downloadBlob(
      `history-${stamp}.${format}`,
      [blob],
      format === 'csv' ? 'text/csv' : 'application/x-ndjson',
    );
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    exporting.value = false;
  }
}

async function clearHistory(): Promise<void> {
  if (!window.confirm('清空当前账号的全部历史报文？此操作不可撤销。')) return;
  error.value = '';
  try {
    const response = await apiFetch('/api/history', { method: 'DELETE' });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `清空失败（HTTP ${response.status}）`;
      return;
    }
    await load(0);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  }
}

async function copy(label: string, text: string): Promise<void> {
  const ok = await copyText(text);
  if (!ok) return;
  copied.value = label;
  window.setTimeout(() => {
    if (copied.value === label) copied.value = '';
  }, 1500);
}

function dirLabel(dir: HistoryEntryDto['dir']): string {
  return dir === 'in' ? '收' : dir === 'out' ? '发' : '系统';
}

function dirClass(dir: HistoryEntryDto['dir']): string {
  if (dir === 'in') return 'bg-accent/15 text-accent';
  if (dir === 'out') return 'bg-success/15 text-success';
  return 'bg-warning/15 text-warning';
}

function preview(entry: HistoryEntryDto): string {
  if (entry.dir === 'sys') return entry.note ?? '';
  const source = entry.text || entry.hex;
  if (!source) return '（空）';
  return source.replace(/\s+/g, ' ').slice(0, 120);
}

onMounted(() => void load(0));
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    role="presentation"
    @click.self="emit('close')"
  >
    <section
      class="card flex h-[88vh] max-h-[88vh] w-full min-w-0 max-w-5xl flex-col"
      role="dialog"
      aria-modal="true"
      aria-labelledby="history-title"
    >
      <div class="flex flex-wrap items-start justify-between gap-2 border-b border-line px-3 py-2.5 sm:px-4 sm:py-3">
        <div class="min-w-0 flex-1 basis-full sm:basis-0">
          <h2 id="history-title" class="text-sm font-semibold text-fg-1">历史报文</h2>
          <p class="mt-0.5 text-[11px] leading-4 text-fg-3">
            账号模式下持久化保存的最近事件（每账号最多保留配置上限，单条内容按大小截断），支持关键字 / 协议 / 方向 / 时间筛选。
          </p>
        </div>
        <div class="flex flex-wrap items-center justify-end gap-1.5 sm:gap-2">
          <button
            type="button"
            class="btn-ghost whitespace-nowrap px-2 py-1 text-[11px] disabled:opacity-40"
            :disabled="exporting"
            @click="exportHistory('csv')"
          >
            导出 CSV
          </button>
          <button
            type="button"
            class="btn-ghost whitespace-nowrap px-2 py-1 text-[11px] disabled:opacity-40"
            :disabled="exporting"
            @click="exportHistory('jsonl')"
          >
            导出 JSONL
          </button>
          <button
            type="button"
            class="whitespace-nowrap rounded border border-danger/40 px-2 py-1 text-[11px] text-danger hover:bg-danger/15"
            @click="clearHistory"
          >
            清空历史
          </button>
          <button class="btn-ghost shrink-0 whitespace-nowrap px-2 py-1" @click="emit('close')">关闭</button>
        </div>
      </div>

      <form class="flex flex-wrap items-end gap-2 border-b border-line px-3 py-2 text-xs" @submit.prevent="search">
        <label class="flex flex-col gap-1">
          <span class="text-fg-3">关键字</span>
          <input
            v-model="keyword"
            class="w-44 rounded border border-line bg-inset px-2 py-1 text-fg-1"
            placeholder="文本 / HEX / 备注 / 对端"
          />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-fg-3">协议</span>
          <select v-model="protocolFilter" class="rounded border border-line bg-inset px-2 py-1 text-fg-2">
            <option value="">全部</option>
            <option v-for="item in PROTOCOLS" :key="item" :value="item">{{ PROTOCOL_LABELS[item] }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-fg-3">方向</span>
          <select v-model="dirFilter" class="rounded border border-line bg-inset px-2 py-1 text-fg-2">
            <option value="">全部</option>
            <option value="in">收</option>
            <option value="out">发</option>
            <option value="sys">系统</option>
          </select>
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-fg-3">开始时间</span>
          <input
            v-model="fromTime"
            type="datetime-local"
            class="rounded border border-line bg-inset px-2 py-1 text-fg-2"
          />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-fg-3">结束时间</span>
          <input
            v-model="toTime"
            type="datetime-local"
            class="rounded border border-line bg-inset px-2 py-1 text-fg-2"
          />
        </label>
        <button type="submit" class="btn-primary px-3 py-1">搜索</button>
        <button type="button" class="btn-ghost px-3 py-1" @click="resetFilters">重置</button>
      </form>

      <p v-if="error" class="mx-3 mt-2 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
        {{ error }}
      </p>

      <div class="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)_minmax(0,1fr)] gap-3 overflow-hidden p-3 text-xs md:grid-cols-[1fr_1fr] md:grid-rows-[minmax(0,1fr)]">
        <div class="flex min-h-0 flex-col rounded-md border border-line bg-inset/40">
          <div class="flex items-center justify-between border-b border-line px-2.5 py-1.5 text-[11px] text-fg-3">
            <span>共 {{ total }} 条</span>
            <span>第 {{ page + 1 }} / {{ pages }} 页</span>
          </div>
          <div class="min-h-0 flex-1 overflow-y-auto">
            <div v-if="loading" class="py-10 text-center text-fg-3">加载中…</div>
            <div v-else-if="entries.length === 0" class="py-10 text-center leading-6 text-fg-3">
              暂无匹配的历史事件。设备收发报文后会自动记录（账号模式）。
            </div>
            <button
              v-for="entry in entries"
              v-else
              :key="entry.id"
              type="button"
              class="block w-full border-b border-line/50 px-2.5 py-2 text-left transition-colors"
              :class="entry.id === selectedId ? 'bg-accent/10' : 'hover:bg-inset'"
              @click="selectedId = entry.id"
            >
              <div class="flex items-center gap-1.5 text-[10px]">
                <span class="shrink-0 tabular-nums text-fg-3">{{ formatTime(entry.ts) }}</span>
                <span class="tag shrink-0" :class="dirClass(entry.dir)">{{ dirLabel(entry.dir) }}</span>
                <span class="shrink-0 rounded bg-line px-1 font-mono text-[10px] text-fg-2">
                  {{ PROTOCOL_LABELS[entry.protocol] }}
                </span>
                <span class="min-w-0 flex-1 truncate font-mono text-fg-3">{{ entry.peer }}</span>
                <span class="shrink-0 tabular-nums text-fg-3">{{ entry.bytes }} B</span>
              </div>
              <div v-if="entry.topic" class="mt-0.5 truncate font-mono text-[10px] text-accent">
                {{ entry.topic }}
              </div>
              <div class="mt-0.5 truncate font-mono text-[11px] text-fg-1">{{ preview(entry) }}</div>
            </button>
          </div>
          <div class="flex items-center justify-end gap-2 border-t border-line px-2.5 py-1.5">
            <button class="btn-ghost px-2 py-1 text-[11px]" :disabled="loading || page <= 0" @click="goPage(-1)">
              上一页
            </button>
            <button
              class="btn-ghost px-2 py-1 text-[11px]"
              :disabled="loading || page >= pages - 1"
              @click="goPage(1)"
            >
              下一页
            </button>
          </div>
        </div>

        <div class="min-h-0 overflow-y-auto rounded-md border border-line bg-inset/40 p-3">
          <div v-if="!selected" class="grid h-full min-h-[200px] place-items-center text-center text-fg-3">
            点击左侧历史记录查看详情
          </div>
          <div v-else class="space-y-3">
            <div class="flex flex-wrap items-center gap-2">
              <span class="tag" :class="dirClass(selected.dir)">{{ dirLabel(selected.dir) }}</span>
              <span class="rounded bg-line px-1.5 py-0.5 font-mono text-[11px] text-fg-2">
                {{ PROTOCOL_LABELS[selected.protocol] }}
              </span>
              <span class="font-mono text-[11px] text-fg-3">#{{ selected.seq }}</span>
              <span class="ml-auto text-[11px] text-fg-3">{{ formatDateTime(selected.ts) }}</span>
            </div>
            <dl class="grid grid-cols-[48px_1fr] gap-x-2 gap-y-1 text-[11px]">
              <dt class="text-fg-3">对端</dt>
              <dd class="break-all font-mono text-fg-1">{{ selected.peer }}</dd>
              <template v-if="selected.connId">
                <dt class="text-fg-3">连接</dt>
                <dd class="break-all font-mono text-fg-1">{{ selected.connId }}</dd>
              </template>
              <template v-if="selected.topic">
                <dt class="text-fg-3">主题</dt>
                <dd class="break-all font-mono text-fg-1">{{ selected.topic }}</dd>
              </template>
              <template v-if="selected.note">
                <dt class="text-fg-3">备注</dt>
                <dd class="break-all text-fg-1">{{ selected.note }}</dd>
              </template>
              <dt class="text-fg-3">长度</dt>
              <dd class="text-fg-1">
                {{ selected.bytes }} 字节
                <span v-if="selected.truncated" class="ml-1 text-warning">（内容已按存储上限截断）</span>
              </dd>
            </dl>

            <div v-if="selected.dir !== 'sys'">
              <div class="mb-1 flex items-center justify-between">
                <span class="text-[11px] uppercase tracking-wider text-fg-3">文本</span>
                <button class="text-[11px] text-accent hover:underline" @click="copy('text', selected.text)">
                  {{ copied === 'text' ? '已复制' : '复制文本' }}
                </button>
              </div>
              <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-line bg-base p-2 font-mono text-[11px] leading-5 text-fg-1">{{ selected.text || '（空）' }}</pre>
            </div>
            <div v-if="selected.dir !== 'sys'">
              <div class="mb-1 flex items-center justify-between">
                <span class="text-[11px] uppercase tracking-wider text-fg-3">十六进制</span>
                <button class="text-[11px] text-accent hover:underline" @click="copy('hex', selected.hex)">
                  {{ copied === 'hex' ? '已复制' : '复制 HEX' }}
                </button>
              </div>
              <pre class="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-line bg-base p-2 font-mono text-[11px] leading-5 text-fg-2">{{ selected.hex || '（空）' }}</pre>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
