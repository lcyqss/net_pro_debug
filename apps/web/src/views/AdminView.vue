<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  AUDIT_ACTIONS,
  PROTOCOL_LABELS,
  type AdminAuditDto,
  type AdminUserDto,
} from '@protobench/shared';
import UserQuotaDialog from '@/components/UserQuotaDialog.vue';
import { formatTime } from '@/lib/format';

const props = defineProps<{
  user: { id: string; username: string; role: 'admin' | 'user' } | null;
}>();

const emit = defineEmits<{ back: []; 'open-help': []; logout: [] }>();

const users = ref<AdminUserDto[]>([]);
const audit = ref<AdminAuditDto[]>([]);
const loading = ref(true);
const error = ref('');
const notice = ref('');
const busyId = ref<string | null>(null);

const newUsername = ref('');
const newPassword = ref('');
const newRole = ref<'admin' | 'user'>('user');
const newMaxPorts = ref('');
const newMaxSessions = ref('');
const quotaTarget = ref<AdminUserDto | null>(null);

let noticeTimer: number | undefined;
function showNotice(message: string): void {
  notice.value = message;
  if (noticeTimer !== undefined) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => (notice.value = ''), 8000);
}

async function api<T>(path: string, init?: RequestInit): Promise<T | null> {
  error.value = '';
  try {
    // 只有真的带 body 时才声明 JSON，否则 Fastify 会因为「空 JSON 体」直接 400
    const headers: Record<string, string> = { ...(init?.headers as Record<string, string> | undefined) };
    if (init?.body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await fetch(path, { ...init, headers });
    const data = (await response.json().catch(() => null)) as
      | (T & { ok?: boolean; error?: string })
      | null;
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `请求失败（HTTP ${response.status}）`;
      return null;
    }
    return data as T;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
    return null;
  }
}

async function loadUsers(): Promise<void> {
  const data = await api<{ users: AdminUserDto[] }>('/api/admin/users');
  if (data) users.value = data.users;
}

const auditUser = ref('');
const auditAction = ref('');
const auditQuery = ref('');
const auditFrom = ref('');
const auditTo = ref('');
const auditPage = ref(0);
const auditTotal = ref(0);
const auditLoading = ref(false);
const AUDIT_PAGE_SIZE = 100;

function auditFilterParams(): URLSearchParams {
  const params = new URLSearchParams();
  if (auditUser.value) params.set('userId', auditUser.value);
  if (auditAction.value) params.set('action', auditAction.value);
  if (auditQuery.value.trim()) params.set('q', auditQuery.value.trim());
  if (auditFrom.value) {
    const ts = new Date(auditFrom.value).getTime();
    if (Number.isFinite(ts)) params.set('from', String(ts));
  }
  if (auditTo.value) {
    const ts = new Date(auditTo.value).getTime();
    // datetime-local 精确到分钟：结束时间包含整分钟
    if (Number.isFinite(ts)) params.set('to', String(ts + 59_999));
  }
  return params;
}

async function loadAudit(page = auditPage.value): Promise<void> {
  auditLoading.value = true;
  try {
    const params = auditFilterParams();
    params.set('limit', String(AUDIT_PAGE_SIZE));
    params.set('offset', String(Math.max(0, page) * AUDIT_PAGE_SIZE));
    const data = await api<{
      entries: AdminAuditDto[];
      total: number;
      limit: number;
      offset: number;
    }>(`/api/admin/audit?${params.toString()}`);
    if (data) {
      audit.value = data.entries;
      auditTotal.value = data.total;
      auditPage.value = Math.floor(data.offset / data.limit);
    }
  } finally {
    auditLoading.value = false;
  }
}

const auditPages = computed(() => Math.max(1, Math.ceil(auditTotal.value / AUDIT_PAGE_SIZE)));

async function applyAuditFilters(): Promise<void> {
  auditPage.value = 0;
  await loadAudit(0);
}

async function resetAuditFilters(): Promise<void> {
  auditUser.value = '';
  auditAction.value = '';
  auditQuery.value = '';
  auditFrom.value = '';
  auditTo.value = '';
  await applyAuditFilters();
}

async function goAuditPage(delta: number): Promise<void> {
  const next = Math.min(auditPages.value - 1, Math.max(0, auditPage.value + delta));
  if (next === auditPage.value) return;
  await loadAudit(next);
}

async function exportAudit(format: 'csv' | 'json'): Promise<void> {
  error.value = '';
  try {
    const params = auditFilterParams();
    params.set('format', format);
    const response = await fetch(`/api/admin/audit/export?${params.toString()}`);
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as { error?: string } | null;
      error.value = data?.error ?? `导出失败（HTTP ${response.status}）`;
      return;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    link.href = url;
    link.download = `audit-${stamp}.${format}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showNotice(`已导出 ${format.toUpperCase()} 文件`);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  }
}

function userName(userId: string | null): string {
  if (!userId) return '—';
  return users.value.find((u) => u.id === userId)?.username ?? userId;
}

async function reload(): Promise<void> {
  loading.value = true;
  await Promise.all([loadUsers(), loadAudit()]);
  loading.value = false;
}

async function createUser(): Promise<void> {
  if (!newUsername.value.trim() || newPassword.value.length < 8) {
    error.value = '用户名必填，密码至少 8 位';
    return;
  }
  const body: Record<string, unknown> = {
    username: newUsername.value.trim(),
    password: newPassword.value,
    role: newRole.value,
  };
  if (newMaxPorts.value.trim()) body.maxPorts = Number(newMaxPorts.value);
  if (newMaxSessions.value.trim()) body.maxSessions = Number(newMaxSessions.value);
  if (body.maxPorts !== undefined && (!Number.isInteger(body.maxPorts) || Number(body.maxPorts) < 1 || Number(body.maxPorts) > 5)) {
    error.value = '端点上限必须是 1-5 的整数';
    return;
  }
  if (body.maxSessions !== undefined && (!Number.isInteger(body.maxSessions) || Number(body.maxSessions) < 1 || Number(body.maxSessions) > 100)) {
    error.value = '连接上限必须是 1-100 的整数';
    return;
  }
  const data = await api('/api/admin/users', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  if (!data) return;
  showNotice(`已创建用户 ${newUsername.value.trim()}`);
  newUsername.value = '';
  newPassword.value = '';
  newRole.value = 'user';
  newMaxPorts.value = '';
  newMaxSessions.value = '';
  await reload();
}

async function onQuotaSaved(message: string): Promise<void> {
  quotaTarget.value = null;
  showNotice(message);
  await reload();
}

async function toggleDisabled(target: AdminUserDto): Promise<void> {
  busyId.value = target.id;
  const data = await api(`/api/admin/users/${target.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ disabled: !target.disabled }),
  });
  busyId.value = null;
  if (!data) return;
  showNotice(`${target.username} 已${target.disabled ? '启用' : '禁用'}`);
  await reload();
}

async function resetPassword(target: AdminUserDto): Promise<void> {
  const self = props.user?.id === target.id;
  const hint = self
    ? '重置你自己的密码？重置后你会被立即退出登录，需要用新密码重新登录。'
    : `重置 ${target.username} 的密码？该用户会立即下线。`;
  if (!window.confirm(hint)) return;
  busyId.value = target.id;
  const data = await api<{ password: string }>(`/api/admin/users/${target.id}/reset-password`, {
    method: 'POST',
  });
  busyId.value = null;
  if (!data) return;
  showNotice(`新密码（仅显示一次）：${data.password}`);
  await reload();
}

async function kickUser(target: AdminUserDto): Promise<void> {
  if (
    !window.confirm(
      `强制下线 ${target.username}？该用户所有浏览器会话将立即断开（账号仍可重新登录）。`,
    )
  ) {
    return;
  }
  busyId.value = target.id;
  const data = await api(`/api/admin/users/${target.id}/kick`, { method: 'POST' });
  busyId.value = null;
  if (!data) return;
  showNotice(`${target.username} 已强制下线`);
  await reload();
}

async function resetTotp(target: AdminUserDto): Promise<void> {
  if (
    !window.confirm(
      `重置 ${target.username} 的两步验证？重置后该用户下次登录只需密码，之后可重新启用。`,
    )
  ) {
    return;
  }
  busyId.value = target.id;
  const data = await api(`/api/admin/users/${target.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ resetTotp: true }),
  });
  busyId.value = null;
  if (!data) return;
  showNotice(`已重置 ${target.username} 的两步验证`);
  await reload();
}

async function removeUser(target: AdminUserDto): Promise<void> {
  if (!window.confirm(`删除用户 ${target.username}？此操作不可撤销。`)) return;
  busyId.value = target.id;
  const data = await api(`/api/admin/users/${target.id}`, { method: 'DELETE' });
  busyId.value = null;
  if (!data) return;
  showNotice(`已删除 ${target.username}`);
  await reload();
}

const adminCount = computed(() => users.value.filter((u) => u.role === 'admin' && !u.disabled).length);
const onlineCount = computed(() => users.value.filter((u) => u.online).length);

/** 审计详情存的是 JSON 字符串，展开成 `key=value` 更好读。 */
function formatDetail(detail: string | null): string {
  if (!detail) return '';
  try {
    const parsed = JSON.parse(detail) as Record<string, unknown>;
    return Object.entries(parsed)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join('  ');
  } catch {
    return detail;
  }
}

function endpointLabel(endpoint: { protocol: keyof typeof PROTOCOL_LABELS; port: number }): string {
  return `${PROTOCOL_LABELS[endpoint.protocol]}:${endpoint.port}`;
}

onMounted(reload);
</script>

<template>
  <div class="flex h-full flex-col">
    <header class="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-line bg-raised px-3 py-2 sm:gap-x-4 sm:px-4">
      <span class="whitespace-nowrap text-sm font-semibold text-fg-1">用户管理</span>
      <span class="hidden whitespace-nowrap rounded bg-line px-1.5 py-0.5 text-[10px] text-fg-2 sm:inline">
        MULTIUSER
      </span>
      <span class="hidden whitespace-nowrap text-xs text-fg-3 md:inline">
        共 {{ users.length }} 个账号 · {{ onlineCount }} 个在线 · {{ adminCount }} 个管理员
      </span>

      <div class="ml-auto flex shrink-0 items-center gap-1.5 text-xs sm:gap-3">
        <span v-if="props.user" class="hidden text-fg-2 sm:inline">{{ props.user.username }}</span>
        <button class="btn-ghost whitespace-nowrap" @click="emit('back')">返回控制台</button>
        <button class="btn-ghost whitespace-nowrap" @click="emit('open-help')">教程</button>
        <button class="btn-ghost whitespace-nowrap" @click="emit('logout')">退出</button>
      </div>
      <span class="w-full text-[11px] text-fg-3 md:hidden">
        共 {{ users.length }} 个账号 · {{ onlineCount }} 个在线 · {{ adminCount }} 个管理员
      </span>
    </header>

    <main class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <p
        v-if="error"
        class="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
      >
        {{ error }}
      </p>
      <p
        v-if="notice"
        class="rounded border border-success/40 bg-success/10 px-3 py-2 text-xs text-success"
      >
        {{ notice }}
      </p>

      <section class="card">
        <h2 class="card-title">新建账号</h2>
        <div class="flex flex-wrap items-end gap-2 p-3 text-xs">
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">用户名</span>
            <input
              v-model="newUsername"
              class="w-48 rounded border border-line bg-base px-2 py-1.5 font-mono text-fg-1"
              placeholder="3-32 位字母数字"
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">初始密码</span>
            <input
              v-model="newPassword"
              type="text"
              class="w-56 rounded border border-line bg-base px-2 py-1.5 font-mono text-fg-1"
              placeholder="至少 8 位"
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">角色</span>
            <select
              v-model="newRole"
              class="rounded border border-line bg-base px-2 py-1.5 text-fg-2"
            >
              <option value="user">普通用户</option>
              <option value="admin">管理员</option>
            </select>
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">端点上限（可选）</span>
            <input
              v-model="newMaxPorts"
              type="number"
              min="1"
              max="5"
              class="w-24 rounded border border-line bg-base px-2 py-1.5 text-fg-1"
              placeholder="默认 5"
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">连接上限（可选）</span>
            <input
              v-model="newMaxSessions"
              type="number"
              min="1"
              max="100"
              class="w-24 rounded border border-line bg-base px-2 py-1.5 text-fg-1"
              placeholder="默认 10"
            />
          </label>
          <button class="btn-primary" :disabled="!newUsername || newPassword.length < 8" @click="createUser">
            创建
          </button>
        </div>
      </section>

      <section class="card">
        <h2 class="card-title flex items-center justify-between gap-2">
          <span>账号列表</span>
          <span class="text-[10px] font-normal normal-case text-fg-3 lg:hidden">左右滑动查看完整列与操作</span>
        </h2>
        <div class="overflow-x-auto">
          <table class="w-full min-w-[960px] text-left text-xs">
            <thead class="border-b border-line text-fg-3">
              <tr>
                <th class="whitespace-nowrap px-3 py-2 font-normal">用户名</th>
                <th class="whitespace-nowrap px-3 py-2 font-normal">角色</th>
                <th class="whitespace-nowrap px-3 py-2 font-normal">状态</th>
                <th class="whitespace-nowrap px-3 py-2 font-normal">两步验证</th>
                <th class="whitespace-nowrap px-3 py-2 font-normal">会话</th>
                <th class="whitespace-nowrap px-3 py-2 font-normal">端口</th>
                <th class="whitespace-nowrap px-3 py-2 font-normal">配额覆盖</th>
                <th class="whitespace-nowrap px-3 py-2 font-normal">最后登录</th>
                <th class="whitespace-nowrap px-3 py-2 text-right font-normal">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="loading">
                <td colspan="9" class="px-3 py-6 text-center text-fg-3">加载中…</td>
              </tr>
              <tr
                v-for="row in users"
                :key="row.id"
                class="border-b border-line hover:bg-inset"
              >
                <td class="px-3 py-2 font-mono text-fg-1">
                  {{ row.username }}
                  <span v-if="props.user?.id === row.id" class="ml-1 text-[10px] text-fg-3">(我)</span>
                </td>
                <td class="whitespace-nowrap px-3 py-2">
                  <span
                    class="whitespace-nowrap rounded px-1.5 py-0.5 text-[10px]"
                    :class="
                      row.role === 'admin'
                        ? 'bg-warning/15 text-warning'
                        : 'bg-line text-fg-2'
                    "
                  >
                    {{ row.role === 'admin' ? '管理员' : '普通用户' }}
                  </span>
                </td>
                <td class="whitespace-nowrap px-3 py-2">
                  <span :class="row.disabled ? 'text-danger' : 'text-success'">
                    {{ row.disabled ? '已禁用' : '正常' }}
                  </span>
                  <span v-if="row.online" class="ml-1 text-[10px] text-accent">● 在线</span>
                </td>
                <td class="px-3 py-2">
                  <span :class="row.totpEnabled ? 'text-success' : 'text-fg-3'">
                    {{ row.totpEnabled ? '已启用' : '未启用' }}
                  </span>
                </td>
                <td class="px-3 py-2 text-fg-2">{{ row.onlineSessions }}</td>
                <td class="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-fg-2">
                  <span v-if="row.endpoints.length === 0" class="text-fg-3">—</span>
                  <span v-for="ep in row.endpoints" :key="ep.protocol" class="mr-2">
                    {{ endpointLabel(ep) }}
                  </span>
                </td>
                <td class="whitespace-nowrap px-3 py-2 text-fg-3">
                  <span v-if="row.maxPorts == null && row.maxSessions == null">默认</span>
                  <span v-else class="font-mono text-[11px]">
                    端点 {{ row.maxPorts ?? '默认' }} · 连接 {{ row.maxSessions ?? '默认' }}
                  </span>
                </td>
                <td class="px-3 py-2 text-fg-3">
                  {{ row.lastLoginAt ? formatTime(row.lastLoginAt) : '从未登录' }}
                </td>
                <td class="px-3 py-2 text-right">
                  <div class="flex justify-end gap-1">
                    <button
                      class="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-line disabled:opacity-40"
                      :disabled="busyId === row.id || props.user?.id === row.id"
                      @click="toggleDisabled(row)"
                    >
                      {{ row.disabled ? '启用' : '禁用' }}
                    </button>
                    <button
                      v-if="row.online && props.user?.id !== row.id"
                      class="rounded border border-warning/40 px-1.5 py-0.5 text-[10px] text-warning hover:bg-warning/15 disabled:opacity-40"
                      :disabled="busyId === row.id"
                      @click="kickUser(row)"
                    >
                      下线
                    </button>
                    <button
                      class="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-line disabled:opacity-40"
                      :disabled="busyId === row.id"
                      @click="quotaTarget = row"
                    >
                      配额
                    </button>
                    <button
                      class="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-line disabled:opacity-40"
                      :disabled="busyId === row.id"
                      @click="resetPassword(row)"
                    >
                      重置密码
                    </button>
                    <button
                      v-if="row.totpEnabled"
                      class="rounded border border-warning/40 px-1.5 py-0.5 text-[10px] text-warning hover:bg-warning/15 disabled:opacity-40"
                      :disabled="busyId === row.id"
                      @click="resetTotp(row)"
                    >
                      重置2FA
                    </button>
                    <button
                      class="rounded border border-danger/40 px-1.5 py-0.5 text-[10px] text-danger hover:bg-danger/15 disabled:opacity-40"
                      :disabled="busyId === row.id || props.user?.id === row.id"
                      @click="removeUser(row)"
                    >
                      删除
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <h2 class="card-title flex-wrap gap-x-2 gap-y-1">
          <span class="whitespace-nowrap">审计日志（共 {{ auditTotal }} 条）</span>
          <span class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <button
              class="whitespace-nowrap rounded px-1 py-0.5 text-[11px] font-normal normal-case text-accent hover:bg-inset hover:underline"
              @click="loadAudit()"
            >
              刷新
            </button>
            <button
              class="whitespace-nowrap rounded px-1 py-0.5 text-[11px] font-normal normal-case text-accent hover:bg-inset hover:underline"
              @click="exportAudit('csv')"
            >
              导出 CSV
            </button>
            <button
              class="whitespace-nowrap rounded px-1 py-0.5 text-[11px] font-normal normal-case text-accent hover:bg-inset hover:underline"
              @click="exportAudit('json')"
            >
              导出 JSON
            </button>
          </span>
        </h2>

        <form class="flex flex-wrap items-end gap-2 p-3 text-xs" @submit.prevent="applyAuditFilters">
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">用户</span>
            <select v-model="auditUser" class="rounded border border-line bg-base px-2 py-1 text-fg-2">
              <option value="">全部用户</option>
              <option v-for="u in users" :key="u.id" :value="u.id">{{ u.username }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">动作</span>
            <select v-model="auditAction" class="rounded border border-line bg-base px-2 py-1 text-fg-2">
              <option value="">全部动作</option>
              <option v-for="action in AUDIT_ACTIONS" :key="action" :value="action">{{ action }}</option>
            </select>
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">关键字</span>
            <input
              v-model="auditQuery"
              class="w-40 rounded border border-line bg-base px-2 py-1 text-fg-1"
              placeholder="详情 / 动作 / 用户"
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">开始时间</span>
            <input
              v-model="auditFrom"
              type="datetime-local"
              class="rounded border border-line bg-base px-2 py-1 text-fg-2"
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-fg-3">结束时间</span>
            <input
              v-model="auditTo"
              type="datetime-local"
              class="rounded border border-line bg-base px-2 py-1 text-fg-2"
            />
          </label>
          <button type="submit" class="btn-primary px-3 py-1">筛选</button>
          <button type="button" class="btn-ghost px-3 py-1" @click="resetAuditFilters">重置</button>
        </form>

        <div class="px-3 pb-1 text-right text-[10px] text-fg-3 md:hidden">左右滑动查看完整审计记录</div>
        <div class="max-h-80 overflow-auto border-t border-line">
          <table class="w-full min-w-[620px] table-fixed text-left text-xs">
            <tbody>
              <tr v-if="auditLoading">
                <td colspan="4" class="px-3 py-4 text-center text-fg-3">加载中…</td>
              </tr>
              <tr v-else-if="audit.length === 0">
                <td colspan="4" class="px-3 py-4 text-center text-fg-3">暂无记录</td>
              </tr>
              <template v-else>
                <tr v-for="entry in audit" :key="entry.id" class="border-b border-line/50">
                  <td class="w-32 px-3 py-1.5 align-top text-fg-3">{{ formatTime(entry.ts) }}</td>
                  <td class="w-24 truncate px-3 py-1.5 align-top text-fg-2" :title="entry.userId ?? ''">
                    {{ userName(entry.userId) }}
                  </td>
                  <td class="w-44 px-3 py-1.5 align-top font-mono text-[11px] text-fg-2">{{ entry.action }}</td>
                  <td class="truncate px-3 py-1.5 align-top text-fg-3" :title="entry.detail ?? ''">
                    {{ formatDetail(entry.detail) }}
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>

        <div class="flex items-center justify-between border-t border-line px-3 py-2 text-[11px] text-fg-3">
          <span>第 {{ auditPage + 1 }} / {{ auditPages }} 页</span>
          <div class="flex gap-2">
            <button
              class="btn-ghost px-2 py-1"
              :disabled="auditLoading || auditPage <= 0"
              @click="goAuditPage(-1)"
            >
              上一页
            </button>
            <button
              class="btn-ghost px-2 py-1"
              :disabled="auditLoading || auditPage >= auditPages - 1"
              @click="goAuditPage(1)"
            >
              下一页
            </button>
          </div>
        </div>
      </section>
    </main>

    <UserQuotaDialog
      v-if="quotaTarget"
      :user="quotaTarget"
      @close="quotaTarget = null"
      @saved="onQuotaSaved"
    />
  </div>
</template>
