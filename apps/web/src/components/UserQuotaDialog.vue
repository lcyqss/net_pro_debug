<script setup lang="ts">
import { ref } from 'vue';
import type { AdminUserDto } from '@protobench/shared';

const props = defineProps<{ user: AdminUserDto }>();
const emit = defineEmits<{ close: []; saved: [string] }>();

const maxPorts = ref(props.user.maxPorts == null ? '' : String(props.user.maxPorts));
const maxSessions = ref(props.user.maxSessions == null ? '' : String(props.user.maxSessions));
const saving = ref(false);
const error = ref('');

function parseQuota(
  raw: string,
  min: number,
  max: number,
  label: string,
): number | null {
  const text = raw.trim();
  if (!text) return null;
  const value = Number(text);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label}必须是 ${min}-${max} 的整数，留空表示恢复默认`);
  }
  return value;
}

async function save(): Promise<void> {
  if (saving.value) return;
  error.value = '';
  let ports: number | null;
  let sessions: number | null;
  try {
    ports = parseQuota(maxPorts.value, 1, 5, '端点上限');
    sessions = parseQuota(maxSessions.value, 1, 100, '连接上限');
  } catch (err) {
    error.value = err instanceof Error ? err.message : '参数错误';
    return;
  }
  saving.value = true;
  try {
    const response = await fetch(`/api/admin/users/${props.user.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxPorts: ports, maxSessions: sessions }),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `保存失败（HTTP ${response.status}）`;
      return;
    }
    emit('saved', `已更新 ${props.user.username} 的配额覆盖`);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    role="presentation"
    @click.self="emit('close')"
  >
    <form
      class="card w-full min-w-0 max-w-sm p-4 text-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="quota-title"
      @submit.prevent="save"
    >
      <div class="flex items-center justify-between gap-3">
        <h2 id="quota-title" class="min-w-0 break-all text-sm font-semibold text-fg-1">
          配额覆盖 · <span class="font-mono">{{ user.username }}</span>
        </h2>
        <button type="button" class="btn-ghost shrink-0 whitespace-nowrap px-2 py-1" @click="emit('close')">
          关闭
        </button>
      </div>
      <p class="mt-1.5 text-[11px] leading-4 text-fg-3">
        留空表示使用全局默认值（端点默认 5 个，浏览器连接默认 10 个）。修改后立即生效，页面重新连接后显示新的上限。
      </p>

      <label class="mt-3 block">
        <span class="text-fg-2">端点（协议）数量上限（1-5）</span>
        <input
          v-model="maxPorts"
          type="number"
          min="1"
          max="5"
          step="1"
          class="field mt-1 py-1.5"
          placeholder="留空使用全局默认"
        />
      </label>

      <label class="mt-3 block">
        <span class="text-fg-2">浏览器连接数上限（1-100）</span>
        <input
          v-model="maxSessions"
          type="number"
          min="1"
          max="100"
          step="1"
          class="field mt-1 py-1.5"
          placeholder="留空使用全局默认"
        />
      </label>

      <p v-if="error" class="mt-3 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
        {{ error }}
      </p>

      <div class="mt-4 flex justify-end gap-2">
        <button type="button" class="btn-ghost" @click="emit('close')">取消</button>
        <button type="submit" class="btn-primary" :disabled="saving">
          {{ saving ? '保存中…' : '保存配额' }}
        </button>
      </div>
    </form>
  </div>
</template>
