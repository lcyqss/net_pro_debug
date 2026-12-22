<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type { AccountSessionDto, ApiTokenDto } from '@protobench/shared';
import { copyText, formatDateTime } from '@/lib/format';

const emit = defineEmits<{ close: [] }>();

/* ------------------------------ 修改密码 ------------------------------ */
const currentPassword = ref('');
const newPassword = ref('');
const confirmPassword = ref('');
const error = ref('');
const success = ref('');
const submitting = ref(false);

const canSubmit = computed(
  () => currentPassword.value.length > 0 && newPassword.value.length >= 8 && !submitting.value,
);

async function submit(): Promise<void> {
  if (submitting.value) return;
  error.value = '';
  success.value = '';
  if (newPassword.value.length < 8) {
    error.value = '新密码至少 8 位';
    return;
  }
  if (newPassword.value !== confirmPassword.value) {
    error.value = '两次输入的新密码不一致';
    return;
  }
  submitting.value = true;
  try {
    const response = await fetch('/api/account/password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: currentPassword.value,
        newPassword: newPassword.value,
      }),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `修改失败（HTTP ${response.status}）`;
      return;
    }
    currentPassword.value = '';
    newPassword.value = '';
    confirmPassword.value = '';
    success.value = '密码已修改，其它浏览器上的登录已失效。';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    submitting.value = false;
  }
}

/* --------------------------- TOTP 两步验证 --------------------------- */
const totpEnabled = ref(false);
const totpLoading = ref(true);
const totpError = ref('');
const totpNotice = ref('');
const totpBusy = ref(false);
const setupSecret = ref('');
const setupOtpauth = ref('');
const setupCode = ref('');
const disablePassword = ref('');
const disableCode = ref('');
const copied = ref('');

async function loadTotp(): Promise<void> {
  totpLoading.value = true;
  totpError.value = '';
  try {
    const response = await fetch('/api/account/totp');
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; enabled?: boolean }
      | null;
    if (!response.ok || !data?.ok) {
      totpError.value = data?.error ?? `读取两步验证状态失败（HTTP ${response.status}）`;
      return;
    }
    totpEnabled.value = data.enabled === true;
  } catch (err) {
    totpError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    totpLoading.value = false;
  }
}

async function startTotpSetup(): Promise<void> {
  if (totpBusy.value) return;
  totpError.value = '';
  totpNotice.value = '';
  totpBusy.value = true;
  try {
    const response = await fetch('/api/account/totp/setup', { method: 'POST' });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; secret?: string; otpauthUrl?: string }
      | null;
    if (!response.ok || !data?.ok || !data.secret || !data.otpauthUrl) {
      totpError.value = data?.error ?? `生成密钥失败（HTTP ${response.status}）`;
      return;
    }
    setupSecret.value = data.secret;
    setupOtpauth.value = data.otpauthUrl;
    setupCode.value = '';
  } catch (err) {
    totpError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    totpBusy.value = false;
  }
}

async function confirmEnableTotp(): Promise<void> {
  if (totpBusy.value) return;
  totpError.value = '';
  totpNotice.value = '';
  if (!/^\d{6}$/.test(setupCode.value.trim())) {
    totpError.value = '请输入 6 位数字验证码';
    return;
  }
  totpBusy.value = true;
  try {
    const response = await fetch('/api/account/totp/enable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: setupSecret.value, code: setupCode.value.trim() }),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      totpError.value = data?.error ?? `启用失败（HTTP ${response.status}）`;
      return;
    }
    totpEnabled.value = true;
    setupSecret.value = '';
    setupOtpauth.value = '';
    setupCode.value = '';
    totpNotice.value = '两步验证已启用，下次登录需要输入动态验证码。';
  } catch (err) {
    totpError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    totpBusy.value = false;
  }
}

async function disableTotp(): Promise<void> {
  if (totpBusy.value) return;
  totpError.value = '';
  totpNotice.value = '';
  if (!disablePassword.value) {
    totpError.value = '请输入当前密码';
    return;
  }
  if (!/^\d{6}$/.test(disableCode.value.trim())) {
    totpError.value = '请输入当前认证器上的 6 位验证码';
    return;
  }
  totpBusy.value = true;
  try {
    const response = await fetch('/api/account/totp/disable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        password: disablePassword.value,
        code: disableCode.value.trim(),
      }),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      totpError.value = data?.error ?? `关闭失败（HTTP ${response.status}）`;
      return;
    }
    totpEnabled.value = false;
    disablePassword.value = '';
    disableCode.value = '';
    totpNotice.value = '两步验证已关闭。';
  } catch (err) {
    totpError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    totpBusy.value = false;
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

/* ----------------------------- 登录设备 ----------------------------- */
const loginSessions = ref<AccountSessionDto[]>([]);
const sessionsLoading = ref(true);
const sessionsError = ref('');
const sessionsNotice = ref('');
const sessionsBusyId = ref<string | null>(null);

async function loadSessions(): Promise<void> {
  sessionsLoading.value = true;
  sessionsError.value = '';
  try {
    const response = await fetch('/api/account/sessions');
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; sessions?: AccountSessionDto[] }
      | null;
    if (!response.ok || !data?.ok) {
      sessionsError.value = data?.error ?? `加载登录设备失败（HTTP ${response.status}）`;
      return;
    }
    loginSessions.value = data.sessions ?? [];
  } catch (err) {
    sessionsError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    sessionsLoading.value = false;
  }
}

async function revokeSession(session: AccountSessionDto): Promise<void> {
  if (sessionsBusyId.value !== null) return;
  if (!window.confirm('撤销该设备的登录会话？对应浏览器会被立即退出登录。')) return;
  sessionsBusyId.value = session.id;
  sessionsError.value = '';
  sessionsNotice.value = '';
  try {
    const response = await fetch(`/api/account/sessions/${encodeURIComponent(session.id)}`, {
      method: 'DELETE',
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      sessionsError.value = data?.error ?? `撤销失败（HTTP ${response.status}）`;
      return;
    }
    sessionsNotice.value = '已撤销该设备的登录会话';
    await loadSessions();
  } catch (err) {
    sessionsError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    sessionsBusyId.value = null;
  }
}

async function revokeOtherSessions(): Promise<void> {
  if (sessionsBusyId.value !== null) return;
  if (!window.confirm('撤销除当前设备外的全部登录会话？这些浏览器会被立即退出登录。')) return;
  sessionsBusyId.value = 'others';
  sessionsError.value = '';
  sessionsNotice.value = '';
  try {
    const response = await fetch('/api/account/sessions/revoke-others', { method: 'POST' });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; revoked?: number }
      | null;
    if (!response.ok || !data?.ok) {
      sessionsError.value = data?.error ?? `撤销失败（HTTP ${response.status}）`;
      return;
    }
    sessionsNotice.value = `已撤销 ${data.revoked ?? 0} 个其它登录会话`;
    await loadSessions();
  } catch (err) {
    sessionsError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    sessionsBusyId.value = null;
  }
}

/* ----------------------------- API 令牌 ----------------------------- */
const apiTokenList = ref<ApiTokenDto[]>([]);
const tokensLoading = ref(true);
const tokensError = ref('');
const tokensNotice = ref('');
const tokenName = ref('');
const tokenExpiry = ref('90');
const tokenBusy = ref(false);
const newToken = ref('');

async function loadTokens(): Promise<void> {
  tokensLoading.value = true;
  tokensError.value = '';
  try {
    const response = await fetch('/api/account/tokens');
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; tokens?: ApiTokenDto[] }
      | null;
    if (!response.ok || !data?.ok) {
      tokensError.value = data?.error ?? `加载 API 令牌失败（HTTP ${response.status}）`;
      return;
    }
    apiTokenList.value = data.tokens ?? [];
  } catch (err) {
    tokensError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    tokensLoading.value = false;
  }
}

async function createToken(): Promise<void> {
  if (tokenBusy.value) return;
  tokensError.value = '';
  tokensNotice.value = '';
  const name = tokenName.value.trim();
  if (!name) {
    tokensError.value = '请填写令牌名称';
    return;
  }
  const expiresInDays = tokenExpiry.value === 'never' ? null : Number(tokenExpiry.value);
  tokenBusy.value = true;
  try {
    const response = await fetch('/api/account/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, expiresInDays }),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; token?: string; record?: ApiTokenDto }
      | null;
    if (!response.ok || !data?.ok || !data.token || !data.record) {
      tokensError.value = data?.error ?? `创建失败（HTTP ${response.status}）`;
      return;
    }
    newToken.value = data.token;
    apiTokenList.value = [data.record, ...apiTokenList.value];
    tokenName.value = '';
    tokensNotice.value = 'API 令牌已创建，请立即复制保存（明文只显示一次）';
  } catch (err) {
    tokensError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    tokenBusy.value = false;
  }
}

async function revokeToken(item: ApiTokenDto): Promise<void> {
  if (tokenBusy.value) return;
  if (!window.confirm(`吊销 API 令牌「${item.name}」？使用该令牌的 CI / 脚本会立即失效。`)) return;
  tokensError.value = '';
  tokensNotice.value = '';
  tokenBusy.value = true;
  try {
    const response = await fetch(`/api/account/tokens/${encodeURIComponent(item.id)}`, {
      method: 'DELETE',
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      tokensError.value = data?.error ?? `吊销失败（HTTP ${response.status}）`;
      return;
    }
    apiTokenList.value = apiTokenList.value.filter((entry) => entry.id !== item.id);
    tokensNotice.value = 'API 令牌已吊销';
  } catch (err) {
    tokensError.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    tokenBusy.value = false;
  }
}

onMounted(() => {
  void loadTotp();
  void loadSessions();
  void loadTokens();
});
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    role="presentation"
    @click.self="emit('close')"
  >
    <section
      class="card flex max-h-[88vh] w-full min-w-0 max-w-md flex-col"
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-security-title"
    >
      <div class="flex items-center justify-between gap-3 border-b border-line px-3 py-2.5 sm:px-4 sm:py-3">
        <h2 id="account-security-title" class="min-w-0 text-sm font-semibold text-fg-1">账号安全</h2>
        <button class="btn-ghost shrink-0 whitespace-nowrap px-2 py-1" @click="emit('close')">关闭</button>
      </div>

      <div class="min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
        <form @submit.prevent="submit">
          <h3 class="text-xs font-semibold text-fg-1">修改密码</h3>
          <label class="mt-3 block text-xs text-fg-2" for="current-password">当前密码</label>
          <input
            id="current-password"
            v-model="currentPassword"
            type="password"
            autocomplete="current-password"
            class="field mt-1"
          />

          <label class="mt-3 block text-xs text-fg-2" for="new-password">新密码（至少 8 位）</label>
          <input
            id="new-password"
            v-model="newPassword"
            type="password"
            autocomplete="new-password"
            class="field mt-1"
          />

          <label class="mt-3 block text-xs text-fg-2" for="confirm-password">确认新密码</label>
          <input
            id="confirm-password"
            v-model="confirmPassword"
            type="password"
            autocomplete="new-password"
            class="field mt-1"
          />

          <p v-if="error" class="mt-3 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            {{ error }}
          </p>
          <p v-if="success" class="mt-3 rounded border border-success/40 bg-success/10 px-3 py-2 text-xs text-success">
            {{ success }}
          </p>

          <div class="mt-3 flex justify-end">
            <button type="submit" class="btn-primary" :disabled="!canSubmit">
              {{ submitting ? '提交中…' : '确认修改密码' }}
            </button>
          </div>
          <p class="mt-2 text-[11px] leading-4 text-fg-3">
            修改成功后当前窗口保持登录，该账号在其它浏览器上的会话会立即失效。
          </p>
        </form>

        <div class="border-t border-line pt-4">
          <div class="flex items-center justify-between">
            <h3 class="text-xs font-semibold text-fg-1">两步验证（TOTP）</h3>
            <span
              v-if="!totpLoading"
              class="text-[11px]"
              :class="totpEnabled ? 'text-success' : 'text-fg-3'"
            >
              {{ totpEnabled ? '已启用' : '未启用' }}
            </span>
          </div>

          <div v-if="totpLoading" class="py-3 text-xs text-fg-3">读取状态中…</div>
          <template v-else>
            <p class="mt-1.5 text-[11px] leading-4 text-fg-3">
              启用后，账号登录时在密码之外还需要输入认证器 App 的 6 位动态验证码。
            </p>

            <p v-if="totpError" class="mt-3 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
              {{ totpError }}
            </p>
            <p v-if="totpNotice" class="mt-3 rounded border border-success/40 bg-success/10 px-3 py-2 text-xs text-success">
              {{ totpNotice }}
            </p>

            <!-- 未启用：生成密钥并验证启用 -->
            <template v-if="!totpEnabled">
              <div v-if="!setupSecret" class="mt-3">
                <button type="button" class="btn-primary px-3 py-1.5 text-xs" :disabled="totpBusy" @click="startTotpSetup">
                  {{ totpBusy ? '生成中…' : '生成密钥并启用' }}
                </button>
              </div>
              <div v-else class="mt-3 space-y-2 rounded-md border border-line bg-inset/60 p-3 text-xs">
                <div class="text-fg-2">1. 在认证器 App 中手动添加以下密钥（基于时间，SHA1，6 位，30 秒）：</div>
                <div class="flex items-center gap-2">
                  <code class="min-w-0 flex-1 break-all rounded bg-base px-2 py-1.5 font-mono text-[12px] text-accent">{{ setupSecret }}</code>
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap rounded px-2 py-1 text-[11px] text-accent hover:bg-inset hover:underline"
                    @click="copy('secret', setupSecret)"
                  >
                    {{ copied === 'secret' ? '已复制' : '复制密钥' }}
                  </button>
                </div>
                <div class="flex items-center gap-2">
                  <code class="min-w-0 flex-1 break-all rounded bg-base px-2 py-1.5 font-mono text-[10px] leading-4 text-fg-3">{{ setupOtpauth }}</code>
                  <button
                    type="button"
                    class="shrink-0 whitespace-nowrap rounded px-2 py-1 text-[11px] text-accent hover:bg-inset hover:underline"
                    @click="copy('uri', setupOtpauth)"
                  >
                    {{ copied === 'uri' ? '已复制' : '复制链接' }}
                  </button>
                </div>
                <div class="text-fg-2">2. 输入认证器当前显示的 6 位验证码完成启用：</div>
                <div class="flex items-center gap-2">
                  <input
                    v-model="setupCode"
                    type="text"
                    inputmode="numeric"
                    maxlength="6"
                    class="field w-32 py-1.5 text-center tracking-[0.3em]"
                    placeholder="6 位数字"
                  />
                  <button type="button" class="btn-primary px-3 py-1.5 text-xs" :disabled="totpBusy" @click="confirmEnableTotp">
                    {{ totpBusy ? '验证中…' : '确认启用' }}
                  </button>
                  <button type="button" class="btn-ghost px-2 py-1.5 text-xs" @click="setupSecret = ''; setupOtpauth = ''; setupCode = ''">
                    取消
                  </button>
                </div>
              </div>
            </template>

            <!-- 已启用：关闭需要密码 + 当前验证码 -->
            <template v-else>
              <div class="mt-3 space-y-2 rounded-md border border-line bg-inset/60 p-3 text-xs">
                <div class="text-[11px] text-fg-3">
                  如需关闭两步验证，请输入当前密码和认证器上的 6 位验证码。若手机丢失，可请管理员在用户管理中重置两步验证。
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <input
                    v-model="disablePassword"
                    type="password"
                    autocomplete="current-password"
                    class="field min-w-0 flex-1 py-1.5"
                    placeholder="当前密码"
                  />
                  <input
                    v-model="disableCode"
                    type="text"
                    inputmode="numeric"
                    maxlength="6"
                    class="field w-32 py-1.5 text-center tracking-[0.3em]"
                    placeholder="6 位验证码"
                  />
                  <button
                    type="button"
                    class="rounded border border-danger/40 px-2.5 py-1.5 text-xs text-danger hover:bg-danger/15 disabled:opacity-40"
                    :disabled="totpBusy"
                    @click="disableTotp"
                  >
                    {{ totpBusy ? '处理中…' : '关闭两步验证' }}
                  </button>
                </div>
              </div>
            </template>
          </template>
        </div>

        <div class="border-t border-line pt-4">
          <div class="flex items-center justify-between">
            <h3 class="text-xs font-semibold text-fg-1">登录设备</h3>
            <button
              v-if="loginSessions.some((item) => !item.current)"
              type="button"
              class="rounded px-1.5 py-1 text-[11px] text-danger hover:bg-danger/10 hover:underline disabled:opacity-40"
              :disabled="sessionsBusyId !== null"
              @click="revokeOtherSessions"
            >
              撤销其它全部会话
            </button>
          </div>
          <p class="mt-1.5 text-[11px] leading-4 text-fg-3">
            同一账号在不同浏览器或设备上的登录会话；发现陌生设备时可单独撤销。
          </p>
          <p v-if="sessionsError" class="mt-2 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            {{ sessionsError }}
          </p>
          <p v-if="sessionsNotice" class="mt-2 rounded border border-success/40 bg-success/10 px-3 py-2 text-xs text-success">
            {{ sessionsNotice }}
          </p>
          <div v-if="sessionsLoading" class="py-3 text-xs text-fg-3">加载中…</div>
          <div v-else-if="loginSessions.length === 0" class="py-3 text-xs text-fg-3">暂无登录会话</div>
          <div v-else class="mt-2 space-y-2">
            <div
              v-for="item in loginSessions"
              :key="item.id"
              class="rounded-md border border-line bg-inset/60 p-2.5 text-xs"
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-mono text-[11px] text-fg-1">{{ item.ip || '未知 IP' }}</span>
                <span v-if="item.current" class="tag bg-success/15 text-success">当前设备</span>
                <span class="ml-auto text-[10px] tabular-nums text-fg-3">
                  {{ formatDateTime(item.lastSeen) }}
                </span>
              </div>
              <div class="mt-1 truncate text-[10px] text-fg-3" :title="item.userAgent ?? ''">
                {{ item.userAgent || '未知客户端' }}
              </div>
              <div class="mt-1.5 flex items-center justify-between gap-2">
                <span class="text-[10px] text-fg-3">登录于 {{ formatDateTime(item.createdAt) }}</span>
                <button
                  v-if="!item.current"
                  type="button"
                  class="rounded border border-danger/40 px-2 py-0.5 text-[11px] text-danger hover:bg-danger/15 disabled:opacity-40"
                  :disabled="sessionsBusyId !== null"
                  @click="revokeSession(item)"
                >
                  {{ sessionsBusyId === item.id ? '撤销中…' : '撤销' }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="border-t border-line pt-4">
          <div class="flex items-center justify-between">
            <h3 class="text-xs font-semibold text-fg-1">API 令牌</h3>
            <span class="text-[11px] text-fg-3">用于 CI / 脚本调用</span>
          </div>
          <p class="mt-1.5 text-[11px] leading-4 text-fg-3">
            请求头携带 <code class="font-mono text-fg-2">Authorization: Bearer &lt;令牌&gt;</code>
            即可调用场景运行、客户端探测、历史导出与账号数据接口，无需先登录拿 cookie。
            令牌不能修改密码、两步验证、登录设备或管理账号。明文只在创建时显示一次。
          </p>
          <p v-if="tokensError" class="mt-2 rounded border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">
            {{ tokensError }}
          </p>
          <p v-if="tokensNotice" class="mt-2 rounded border border-success/40 bg-success/10 px-3 py-2 text-xs text-success">
            {{ tokensNotice }}
          </p>

          <div v-if="newToken" class="mt-2 space-y-1.5 rounded-md border border-accent/40 bg-accent/10 p-2.5 text-xs">
            <div class="text-[11px] text-fg-2">请立即复制保存，关闭后无法再次查看：</div>
            <div class="flex items-center gap-2">
              <code class="min-w-0 flex-1 break-all rounded bg-base px-2 py-1.5 font-mono text-[11px] text-accent">{{ newToken }}</code>
              <button type="button" class="text-[11px] text-accent hover:underline" @click="copy('new-token', newToken)">
                {{ copied === 'new-token' ? '已复制' : '复制令牌' }}
              </button>
            </div>
            <button type="button" class="text-[11px] text-fg-3 hover:underline" @click="newToken = ''">
              我已保存，隐藏令牌
            </button>
          </div>

          <div class="mt-3 flex flex-wrap items-center gap-2">
            <input
              v-model="tokenName"
              maxlength="60"
              class="field min-w-0 flex-1 py-1.5 text-xs"
              placeholder="令牌名称，例如 GitHub Actions"
              @keydown.enter.prevent="createToken"
            />
            <select v-model="tokenExpiry" class="field w-auto py-1.5 text-xs">
              <option value="30">30 天有效</option>
              <option value="90">90 天有效</option>
              <option value="365">1 年有效</option>
              <option value="never">永不过期</option>
            </select>
            <button
              type="button"
              class="btn-primary px-3 py-1.5 text-xs"
              :disabled="tokenBusy"
              @click="createToken"
            >
              {{ tokenBusy ? '处理中…' : '创建令牌' }}
            </button>
          </div>

          <div v-if="tokensLoading" class="py-3 text-xs text-fg-3">加载中…</div>
          <div v-else-if="apiTokenList.length === 0" class="py-3 text-xs text-fg-3">暂无 API 令牌</div>
          <div v-else class="mt-2 space-y-2">
            <div
              v-for="item in apiTokenList"
              :key="item.id"
              class="rounded-md border border-line bg-inset/60 p-2.5 text-xs"
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-semibold text-fg-1">{{ item.name }}</span>
                <code class="font-mono text-[10px] text-fg-3">{{ item.prefix }}</code>
                <button
                  type="button"
                  class="ml-auto rounded border border-danger/40 px-2 py-0.5 text-[11px] text-danger hover:bg-danger/15 disabled:opacity-40"
                  :disabled="tokenBusy"
                  @click="revokeToken(item)"
                >
                  吊销
                </button>
              </div>
              <div class="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[10px] text-fg-3">
                <span>创建于 {{ formatDateTime(item.createdAt) }}</span>
                <span>最近使用：{{ item.lastUsedAt ? formatDateTime(item.lastUsedAt) : '从未使用' }}</span>
                <span>到期：{{ item.expiresAt ? formatDateTime(item.expiresAt) : '永不过期' }}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
