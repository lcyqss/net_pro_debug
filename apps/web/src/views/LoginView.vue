<script setup lang="ts">
import { computed, ref } from 'vue';

const props = defineProps<{
  /** 认证模式：accounts 必须填用户名；both 可选；password 不显示用户名。 */
  mode: 'password' | 'accounts' | 'both';
}>();

const emit = defineEmits<{ success: [] }>();

const username = ref('');
const password = ref('');
const totpRequired = ref(false);
const totpCode = ref('');
const error = ref('');
const submitting = ref(false);

const showUsername = computed(() => props.mode !== 'password');
const usernameRequired = computed(() => props.mode === 'accounts');
const canSubmit = computed(
  () =>
    password.value.length > 0 &&
    (!usernameRequired.value || username.value.trim().length > 0) &&
    (!totpRequired.value || totpCode.value.trim().length === 6),
);

async function submit(): Promise<void> {
  if (submitting.value) return;
  error.value = '';
  submitting.value = true;
  try {
    const payload: { password: string; username?: string; totpCode?: string } = {
      password: password.value,
    };
    if (showUsername.value && username.value.trim()) payload.username = username.value.trim();
    if (totpRequired.value) payload.totpCode = totpCode.value.trim();

    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await response.json()) as {
      ok: boolean;
      error?: string;
      requireTotp?: boolean;
    };
    if (!response.ok || !data.ok) {
      if (data.requireTotp) {
        totpRequired.value = true;
        totpCode.value = '';
        error.value = '';
        return;
      }
      error.value = data.error ?? `登录失败（HTTP ${response.status}）`;
      return;
    }
    emit('success');
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <div class="relative grid h-full place-items-center overflow-y-auto px-4 py-8">
    <div class="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_20%_10%,rgb(var(--accent)/0.10),transparent_45%),radial-gradient(circle_at_85%_90%,rgb(var(--success)/0.06),transparent_45%)]" />
    <form class="card relative w-full max-w-sm p-6 sm:p-7" @submit.prevent="submit">
      <div class="mb-4 flex items-center gap-3">
        <span class="grid h-9 w-9 place-items-center rounded-lg bg-accent text-on-accent">
          <svg viewBox="0 0 24 24" class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
            <path d="M5 7h14M5 12h9M5 17h11" />
          </svg>
        </span>
        <div>
          <h1 class="text-lg font-semibold tracking-wide text-fg-1">ProtoBench 协议调试工作台</h1>
          <p class="mt-0.5 text-xs text-fg-3">UDP · TCP · HTTP · WebSocket · MQTT</p>
        </div>
      </div>
      <p class="text-[11px] leading-5 text-fg-3">
        实时抓包、规则响应、自动化验证、本地 / 远端对照调试与 MCP AI 协作。
      </p>

      <template v-if="showUsername">
        <label class="mt-6 block text-xs font-medium text-fg-2" for="username">
          用户名<span v-if="!usernameRequired" class="text-fg-3">（单口令模式可留空）</span>
        </label>
        <input
          id="username"
          v-model="username"
          type="text"
          autocomplete="username"
          class="field mt-1"
          placeholder="请输入用户名"
          autofocus
        />
      </template>

      <label
        class="block text-xs font-medium text-fg-2"
        :class="showUsername ? 'mt-3' : 'mt-6'"
        for="password"
      >
        {{ showUsername ? '密码' : '访问密码' }}
      </label>
      <input
        id="password"
        v-model="password"
        type="password"
        autocomplete="current-password"
        class="field mt-1"
        :placeholder="showUsername ? '请输入密码' : '请输入访问密码'"
        :autofocus="!showUsername"
      />

      <template v-if="totpRequired">
        <label class="mt-3 block text-xs font-medium text-fg-2" for="totp-code">
          两步验证码
        </label>
        <input
          id="totp-code"
          v-model="totpCode"
          type="text"
          inputmode="numeric"
          maxlength="6"
          autocomplete="one-time-code"
          class="field mt-1 tracking-[0.3em]"
          placeholder="认证器中的 6 位数字"
          autofocus
        />
        <p class="mt-1 text-[11px] leading-4 text-fg-3">
          该账号已启用 TOTP 两步验证，请输入认证器 App 当前显示的 6 位动态验证码。
        </p>
      </template>

      <p v-if="error" class="mt-3 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
        {{ error }}
      </p>

      <button type="submit" class="btn-primary mt-4 w-full" :disabled="submitting || !canSubmit">
        {{ submitting ? '登录中…' : '登录' }}
      </button>
    </form>
  </div>
</template>
