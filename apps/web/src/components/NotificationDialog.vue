<script setup lang="ts">
import { onMounted, ref } from 'vue';
import type { NotificationConfigDto } from '@protobench/shared';
import { formatDateTime } from '@/lib/format';

const emit = defineEmits<{ close: [] }>();

const loading = ref(true);
const saving = ref(false);
const testing = ref(false);
const error = ref('');
const notice = ref('');

const enabled = ref(false);
const webhookUrl = ref('');
const secret = ref('');
const secretSet = ref(false);
const clearSecret = ref(false);
const deviceOnline = ref(true);
const deviceOffline = ref(true);
const keyword = ref('');
const lastDelivery = ref<NotificationConfigDto['lastDelivery']>(null);

function applyConfig(config: NotificationConfigDto): void {
  enabled.value = config.enabled;
  webhookUrl.value = config.webhookUrl;
  secretSet.value = config.secretSet;
  deviceOnline.value = config.events.deviceOnline;
  deviceOffline.value = config.events.deviceOffline;
  keyword.value = config.events.keyword;
  lastDelivery.value = config.lastDelivery ?? null;
  secret.value = '';
  clearSecret.value = false;
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const response = await fetch('/api/notifications');
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; config?: NotificationConfigDto }
      | null;
    if (!response.ok || !data?.ok || !data.config) {
      error.value = data?.error ?? `加载失败（HTTP ${response.status}）`;
      return;
    }
    applyConfig(data.config);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    loading.value = false;
  }
}

async function save(): Promise<void> {
  if (saving.value) return;
  error.value = '';
  notice.value = '';
  const payload: Record<string, unknown> = {
    enabled: enabled.value,
    webhookUrl: webhookUrl.value.trim(),
    events: {
      deviceOnline: deviceOnline.value,
      deviceOffline: deviceOffline.value,
      keyword: keyword.value.trim(),
    },
  };
  if (clearSecret.value) payload.secret = '';
  else if (secret.value.trim()) payload.secret = secret.value.trim();

  saving.value = true;
  try {
    const response = await fetch('/api/notifications', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; config?: NotificationConfigDto }
      | null;
    if (!response.ok || !data?.ok || !data.config) {
      error.value = data?.error ?? `保存失败（HTTP ${response.status}）`;
      return;
    }
    applyConfig(data.config);
    notice.value = '通知设置已保存';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    saving.value = false;
  }
}

async function sendTest(): Promise<void> {
  if (testing.value) return;
  error.value = '';
  notice.value = '';
  testing.value = true;
  try {
    const response = await fetch('/api/notifications/test', { method: 'POST' });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; status?: number; config?: NotificationConfigDto }
      | null;
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `测试发送失败（HTTP ${response.status}）`;
      return;
    }
    if (data.config) applyConfig(data.config);
    notice.value = `测试通知已发送（HTTP ${data.status ?? 200}），请检查接收端`;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    testing.value = false;
  }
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
      class="card flex max-h-[88vh] w-full min-w-0 max-w-lg flex-col"
      role="dialog"
      aria-modal="true"
      aria-labelledby="notifications-title"
    >
      <div class="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5 sm:px-4 sm:py-3">
        <div class="min-w-0 flex-1">
          <h2 id="notifications-title" class="text-sm font-semibold text-fg-1">事件通知 Webhook</h2>
          <p class="mt-0.5 text-[11px] leading-4 text-fg-3">
            设备上线/下线和报文关键字命中时，服务端向你的 Webhook 地址 POST JSON。
          </p>
        </div>
        <button class="btn-ghost shrink-0 whitespace-nowrap px-2 py-1" @click="emit('close')">关闭</button>
      </div>

      <div class="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-xs">
        <div v-if="loading" class="py-8 text-center text-fg-3">加载中…</div>
        <template v-else>
          <label class="flex cursor-pointer items-center justify-between gap-3">
            <span class="text-fg-2">
              启用通知
              <span class="mt-0.5 block text-[11px] text-fg-3">关闭后保留配置但不发送</span>
            </span>
            <button
              type="button"
              role="switch"
              :aria-checked="enabled"
              aria-label="启用通知"
              class="relative h-5 w-9 shrink-0 rounded-full transition-colors"
              :class="enabled ? 'bg-accent' : 'bg-line'"
              @click="enabled = !enabled"
            >
              <span
                class="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
                :class="enabled ? 'left-4' : 'left-0.5'"
              />
            </button>
          </label>

          <label class="block">
            <span class="text-[11px] text-fg-3">Webhook 地址（POST JSON）</span>
            <input
              v-model="webhookUrl"
              class="field mt-1 py-1.5"
              placeholder="https://example.com/protobench-hook"
              spellcheck="false"
            />
          </label>

          <label class="block">
            <span class="text-[11px] text-fg-3">
              签名密钥（可选，用于 X-Netdebug-Signature 的 HMAC-SHA256）
              <span v-if="secretSet" class="text-success">· 已设置</span>
            </span>
            <input
              v-model="secret"
              type="password"
              autocomplete="new-password"
              class="field mt-1 py-1.5"
              :placeholder="secretSet ? '留空保持不变' : '可选，与服务端约定一个密钥'"
            />
          </label>
          <label
            v-if="secretSet"
            class="flex cursor-pointer items-center gap-1.5 text-[11px] text-fg-3"
          >
            <input v-model="clearSecret" type="checkbox" class="accent-accent" />
            保存时清除已设置的签名密钥
          </label>

          <div class="rounded-md border border-line bg-inset/50 p-2.5">
            <div class="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-3">
              通知事件
            </div>
            <div class="space-y-2">
              <label class="flex cursor-pointer items-center gap-2 text-fg-2">
                <input v-model="deviceOnline" type="checkbox" class="accent-accent" />
                设备上线（连接建立 / 新来源）
              </label>
              <label class="flex cursor-pointer items-center gap-2 text-fg-2">
                <input v-model="deviceOffline" type="checkbox" class="accent-accent" />
                设备下线（连接断开 / 来源移除）
              </label>
              <label class="block">
                <span class="block text-fg-2">报文关键字匹配（可选）</span>
                <input
                  v-model="keyword"
                  class="field mt-1 py-1.5"
                  placeholder="例如 ALERT，或 HEX 片段 68 06"
                />
                <span class="mt-1 block text-[10px] leading-4 text-fg-3">
                  匹配入站报文的文本、HEX、主题、备注或对端地址；留空关闭。对同一工作区有速率限制（约 30 条/分钟）。
                </span>
              </label>
            </div>
          </div>

          <p v-if="error" class="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            {{ error }}
          </p>
          <p v-if="notice" class="rounded border border-success/40 bg-success/10 px-3 py-2 text-success">
            {{ notice }}
          </p>

          <div
            v-if="lastDelivery"
            class="rounded border px-3 py-2 text-[11px] leading-4"
            :class="
              lastDelivery.ok
                ? 'border-success/40 bg-success/10 text-success'
                : 'border-danger/40 bg-danger/10 text-danger'
            "
          >
            最近投递：{{ lastDelivery.ok ? '成功' : '失败' }}
            <span v-if="lastDelivery.status !== null">（HTTP {{ lastDelivery.status }}）</span>
            · {{ formatDateTime(lastDelivery.at) }}
            <div v-if="lastDelivery.error" class="mt-0.5 break-all">
              {{ lastDelivery.error }}
            </div>
          </div>

          <div class="rounded-md border border-line bg-inset/50 p-2 text-[10px] leading-5 text-fg-3">
            <div>事件名：<code>device.online</code> / <code>device.offline</code> / <code>message</code> / <code>test</code></div>
            <div>请求头 <code>X-Netdebug-Event</code> 标识事件；签名头为 <code>X-Netdebug-Signature: sha256=...</code></div>
            <div>负载包含 workspaceId、protocol、peer、topic、text、hex、keyword 等字段，详情见 README。</div>
          </div>

          <div class="flex items-center gap-2">
            <button class="btn-primary px-3 py-1.5" :disabled="saving" @click="save">
              {{ saving ? '保存中…' : '保存设置' }}
            </button>
            <button class="btn-ghost px-3 py-1.5" :disabled="testing" @click="sendTest">
              {{ testing ? '发送中…' : '发送测试通知' }}
            </button>
          </div>
        </template>
      </div>
    </section>
  </div>
</template>
