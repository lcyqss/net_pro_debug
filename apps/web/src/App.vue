<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import type { DebugProjectDto, EndpointInfo, Limits, Protocol } from '@protobench/shared';
import LoginView from './views/LoginView.vue';
import ConsoleView from './views/ConsoleView.vue';
import CompareView from './views/CompareView.vue';
import McpAgentsView from './views/McpAgentsView.vue';
import AutomationView from './views/AutomationView.vue';
import LibraryView from './views/LibraryView.vue';
import SettingsView from './views/SettingsView.vue';
import HelpView from './views/HelpView.vue';
import { readThemeMode, saveThemeMode, applyTheme, type ThemeMode } from './lib/theme';
import { setActiveProjectId } from './lib/project';

const AdminView = defineAsyncComponent(() => import('./views/AdminView.vue'));

export interface CurrentUser {
  id: string;
  username: string;
  role: 'admin' | 'user';
}

type ViewKey = 'workbench' | 'compare' | 'automation' | 'library' | 'mcp' | 'settings' | 'help' | 'admin';

interface MeResponse {
  authenticated: boolean;
  sessionId: string;
  workspaceId: string;
  projectId?: string;
  defaultProjectId?: string;
  projects?: DebugProjectDto[];
  authMode: 'password' | 'accounts' | 'both';
  user: CurrentUser | null;
  publicHost: string;
  limits: Limits;
  endpoints: Partial<Record<Protocol, EndpointInfo>>;
}

const checking = ref(true);
const me = ref<MeResponse | null>(null);
const authMode = ref<'password' | 'accounts' | 'both'>('password');
const view = ref<ViewKey>('workbench');
const projects = ref<DebugProjectDto[]>([]);
const currentProjectId = ref('');
const navOpen = ref(false);
const projectModalOpen = ref(false);
const projectError = ref('');
const newProjectName = ref('');
const newProjectDescription = ref('');
const themeMode = ref<ThemeMode>(readThemeMode());

const currentProject = computed(() => projects.value.find((item) => item.id === currentProjectId.value) ?? null);
const canUseTokens = computed(() => !!me.value?.user && me.value.authMode !== 'password');
const canUseHistory = computed(() => !!me.value?.user && me.value.authMode !== 'password');
const canUseNotifications = computed(() => !!me.value?.user && me.value.authMode !== 'password');
const canChangePassword = computed(() => !!me.value?.user && me.value.authMode !== 'password');

const navItems = computed(() => {
  const items: Array<{ key: ViewKey; label: string; icon: string; sections: 'main' | 'bottom' }> = [
    {
      key: 'workbench',
      label: '实时工作台',
      sections: 'main',
      icon: 'M4 5h16v11H4zM8 20h8M12 16v4M7 9l2 2-2 2M12 13h4',
    },
    {
      key: 'compare',
      label: '对比调试',
      sections: 'main',
      icon: 'M4 5h6v14H4zM14 5h6v14h-6zM7 9h0M17 9h0',
    },
    {
      key: 'automation',
      label: '自动化与探测',
      sections: 'main',
      icon: 'M13 3L5 13h6l-1 8 8-11h-6z',
    },
    {
      key: 'library',
      label: '记录库',
      sections: 'main',
      icon: 'M4 7h16v13H4zM4 7l2-3h12l2 3M8 11h8M8 15h5',
    },
    {
      key: 'mcp',
      label: 'MCP 与 Agent',
      sections: 'main',
      icon: 'M9 7V4a3 3 0 016 0v3M5 7h14v6a7 7 0 01-14 0zM12 13v5',
    },
    {
      key: 'settings',
      label: '设置与帮助',
      sections: 'main',
      icon: 'M12 8a4 4 0 100 8 4 4 0 000-8zM12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1',
    },
  ];
  if (me.value?.user?.role === 'admin') {
    items.push({
      key: 'admin',
      label: '管理后台',
      sections: 'main',
      icon: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z',
    });
  }
  return items;
});

const viewTitle = computed(() => {
  const item = navItems.value.find((entry) => entry.key === view.value);
  if (item) return item.label;
  return view.value === 'help' ? '使用教程' : '工作台';
});

function applyProjectTheme(mode: ThemeMode): void {
  themeMode.value = mode;
  saveThemeMode(mode);
}

function cycleTheme(): void {
  const order: ThemeMode[] = ['system', 'light', 'dark'];
  const index = order.indexOf(themeMode.value);
  applyProjectTheme(order[(index + 1) % order.length]!);
}

const themeLabel = computed(() => ({ system: '跟随系统', light: '浅色', dark: '深色' })[themeMode.value]);

async function loadProjects(): Promise<void> {
  const response = await fetch('/api/projects');
  const data = (await response.json().catch(() => null)) as
    | { ok?: boolean; projects?: DebugProjectDto[] }
    | null;
  if (response.ok && data?.ok && data.projects) projects.value = data.projects;
}

async function refresh(): Promise<void> {
  try {
    const response = await fetch('/api/me');
    const data = (await response.json().catch(() => null)) as
      | (MeResponse & { authMode?: 'password' | 'accounts' | 'both' })
      | null;
    if (data?.authMode) authMode.value = data.authMode;
    if (!response.ok || !data?.authenticated) {
      me.value = null;
      projects.value = [];
      currentProjectId.value = '';
      return;
    }
    let list = data.projects ?? [];
    if (list.length === 0) {
      const projRes = await fetch('/api/projects');
      const projData = (await projRes.json().catch(() => null)) as
        | { ok?: boolean; projects?: DebugProjectDto[] }
        | null;
      if (projRes.ok && projData?.ok && projData.projects) list = projData.projects;
    }
    projects.value = list;
    let stored = '';
    try {
      stored = localStorage.getItem('nd.project') ?? '';
    } catch {
      /* ignore */
    }
    const fallback = data.projectId ?? data.defaultProjectId ?? list[0]?.id ?? '';
    const chosen =
      (stored && list.some((project) => project.id === stored) ? stored : '') ||
      (fallback && list.some((project) => project.id === fallback) ? fallback : '') ||
      list[0]?.id ||
      '';
    currentProjectId.value = chosen;
    setActiveProjectId(chosen);
    me.value = data;
  } catch {
    me.value = null;
  } finally {
    checking.value = false;
  }
}

async function onLogin(): Promise<void> {
  view.value = 'workbench';
  await refresh();
}

async function logout(): Promise<void> {
  await fetch('/api/logout', { method: 'POST' });
  me.value = null;
  projects.value = [];
  view.value = 'workbench';
  navOpen.value = false;
}

function onSessionExpired(): void {
  me.value = null;
  projects.value = [];
  view.value = 'workbench';
}

function switchProject(id: string): void {
  if (!id || id === currentProjectId.value) return;
  currentProjectId.value = id;
  setActiveProjectId(id);
  try {
    localStorage.setItem('nd.project', id);
  } catch {
    /* ignore */
  }
  projectError.value = '';
}

function go(next: ViewKey): void {
  view.value = next;
  navOpen.value = false;
}

async function createProject(): Promise<void> {
  projectError.value = '';
  const name = newProjectName.value.trim();
  if (!name) {
    projectError.value = '请填写项目名称';
    return;
  }
  try {
    const response = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description: newProjectDescription.value.trim() }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      projectError.value = data?.error ?? `创建项目失败（HTTP ${response.status}）`;
      return;
    }
    projects.value = [data.project, ...projects.value.filter((item) => item.id !== data.project.id)];
    newProjectName.value = '';
    newProjectDescription.value = '';
    projectModalOpen.value = false;
    switchProject(data.project.id);
    view.value = 'workbench';
  } catch (err) {
    projectError.value = err instanceof Error ? err.message : '网络错误';
  }
}

async function deleteProject(project: DebugProjectDto): Promise<void> {
  if (project.isDefault) return;
  if (!window.confirm(`删除调试项目「${project.name}」？项目内的目标、对比记录与 Agent 会一并删除。`)) return;
  projectError.value = '';
  const response = await fetch(`/api/projects/${project.id}`, { method: 'DELETE' });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    projectError.value = data?.error ?? '删除项目失败';
    return;
  }
  projects.value = projects.value.filter((item) => item.id !== project.id);
  if (currentProjectId.value === project.id) {
    const next = projects.value.find((item) => item.isDefault) ?? projects.value[0];
    if (next) switchProject(next.id);
  }
}

watch(currentProjectId, (id) => {
  if (!id) return;
  setActiveProjectId(id);
  try {
    localStorage.setItem('nd.project', id);
  } catch {
    /* ignore */
  }
});

function onSystemThemeChange(): void {
  if (themeMode.value === 'system') applyTheme('system');
}

onMounted(() => {
  applyTheme(themeMode.value);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', onSystemThemeChange);
  void refresh();
});

onBeforeUnmount(() => {
  window.matchMedia('(prefers-color-scheme: dark)').removeEventListener('change', onSystemThemeChange);
});
</script>

<template>
  <div v-if="checking" class="grid h-full place-items-center text-sm text-fg-3">加载中…</div>
  <div v-else-if="me" class="flex h-full overflow-hidden bg-base">
    <!-- 移动端导航遮罩 -->
    <div
      v-if="navOpen"
      class="fixed inset-0 z-30 bg-black/50 lg:hidden"
      @click="navOpen = false"
    />

    <!-- 左侧导航 -->
    <aside
      class="fixed inset-y-0 left-0 z-40 flex w-60 shrink-0 transform flex-col border-r border-line bg-raised transition-transform duration-200 lg:static lg:translate-x-0"
      :class="navOpen ? 'translate-x-0' : '-translate-x-full'"
    >
      <div class="flex h-12 shrink-0 items-center gap-2.5 border-b border-line px-3.5">
        <span class="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-accent text-on-accent">
          <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round">
            <path d="M5 7h14M5 12h9M5 17h11" />
          </svg>
        </span>
        <div class="min-w-0 leading-tight">
          <div class="text-[13px] font-semibold tracking-wide text-fg-1">ProtoBench</div>
          <div class="text-[10px] text-fg-3">协议调试工作台</div>
        </div>
        <button class="ml-auto rounded p-1 text-fg-3 hover:bg-inset lg:hidden" aria-label="关闭导航" @click="navOpen = false">
          ✕
        </button>
      </div>

      <!-- 当前项目切换 -->
      <div class="shrink-0 space-y-1.5 border-b border-line p-3">
        <div class="flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-fg-3">
          <span>调试项目</span>
          <button class="rounded px-1 text-[11px] text-accent hover:bg-accent/10" title="新建项目" @click="projectModalOpen = true">
            ＋ 新建
          </button>
        </div>
        <select
          :value="currentProjectId"
          data-project-select
          class="w-full rounded-md border border-line bg-inset px-2 py-1.5 text-[12px] text-fg-1 outline-none focus:border-accent"
          @change="switchProject(($event.target as HTMLSelectElement).value)"
        >
          <option v-for="project in projects" :key="project.id" :value="project.id">
            {{ project.name }}{{ project.isDefault ? ' · 默认' : '' }}
          </option>
        </select>
      </div>

      <nav class="min-h-0 flex-1 space-y-1 overflow-y-auto p-2.5" aria-label="主导航">
        <button
          v-for="item in navItems"
          :key="item.key"
          class="sidebar-item"
          :class="view === item.key ? 'sidebar-item-active' : ''"
          :data-nav="item.key"
          :aria-current="view === item.key ? 'page' : undefined"
          @click="go(item.key)"
        >
          <svg viewBox="0 0 24 24" class="h-4 w-4 shrink-0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path :d="item.icon" />
          </svg>
          <span class="truncate">{{ item.label }}</span>
        </button>
      </nav>

      <div class="shrink-0 space-y-2 border-t border-line p-3">
        <button
          class="flex w-full items-center justify-between rounded-md border border-line bg-inset/50 px-2.5 py-1.5 text-[11px] text-fg-2 hover:bg-inset"
          title="切换主题"
          @click="cycleTheme"
        >
          <span>主题</span>
          <span class="text-fg-1">{{ themeLabel }}</span>
        </button>
        <div v-if="me.user" class="flex items-center gap-2 px-1">
          <span class="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-accent/15 text-[11px] font-semibold text-accent">
            {{ me.user.username.slice(0, 1).toUpperCase() }}
          </span>
          <div class="min-w-0 flex-1 leading-tight">
            <div class="truncate text-[12px] text-fg-1">{{ me.user.username }}</div>
            <div class="text-[10px] text-fg-3">{{ me.user.role === 'admin' ? '管理员' : '普通用户' }}</div>
          </div>
        </div>
        <button class="btn-ghost w-full py-1.5 text-[12px]" @click="logout">退出登录</button>
      </div>
    </aside>

    <!-- 右侧内容 -->
    <div class="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header class="flex h-12 shrink-0 items-center gap-2 border-b border-line bg-raised px-3 lg:hidden">
        <button class="btn-ghost px-2 py-1" aria-label="打开导航" data-mobile-nav @click="navOpen = true">☰</button>
        <div class="min-w-0 flex-1">
          <div class="truncate text-[13px] font-medium text-fg-1">{{ viewTitle }}</div>
          <div class="truncate text-[10px] text-fg-3">{{ currentProject?.name ?? '调试项目' }}</div>
        </div>
        <button class="btn-ghost px-2 py-1 text-[11px]" @click="cycleTheme">{{ themeLabel }}</button>
      </header>

      <main class="min-h-0 flex-1 overflow-hidden">
        <ConsoleView
          v-show="view === 'workbench'"
          :key="currentProjectId"
          :project-id="currentProjectId"
          :session-id="me.sessionId"
          :public-host="me.publicHost"
          :limits="me.limits"
          :user="me.user"
          @session-expired="onSessionExpired"
        />

        <CompareView
          v-if="view === 'compare'"
          :key="`compare-${currentProjectId}`"
          :project-id="currentProjectId"
          @go-mcp="go('mcp')"
        />
        <AutomationView v-else-if="view === 'automation'" />
        <LibraryView v-else-if="view === 'library'" :can-use-history="canUseHistory" />
        <McpAgentsView
          v-else-if="view === 'mcp'"
          :key="`mcp-${currentProjectId}`"
          :project-id="currentProjectId"
          :project-name="currentProject?.name ?? '调试项目'"
          :can-use-tokens="canUseTokens"
          @go-settings="go('settings')"
        />
        <SettingsView
          v-else-if="view === 'settings'"
          :theme="themeMode"
          :auth-mode="me.authMode"
          :user="me.user"
          :can-use-notifications="canUseNotifications"
          :can-change-password="canChangePassword"
          @update:theme="applyProjectTheme"
          @open-help="go('help')"
        />
        <HelpView v-else-if="view === 'help'" :public-host="me.publicHost" @back="go('workbench')" />
        <AdminView
          v-else-if="view === 'admin'"
          :user="me.user"
          @back="go('workbench')"
          @open-help="go('help')"
          @logout="logout"
        />
      </main>
    </div>

    <!-- 新建项目管理 -->
    <div
      v-if="projectModalOpen"
      class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="presentation"
      @click.self="projectModalOpen = false"
    >
      <section
        class="card flex max-h-[88vh] w-full min-w-0 max-w-lg flex-col"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-modal-title"
      >
        <div class="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 id="project-modal-title" class="text-sm font-semibold text-fg-1">调试项目</h2>
          <button class="btn-ghost px-2 py-1" @click="projectModalOpen = false">关闭</button>
        </div>
        <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          <p class="rounded-md border border-line bg-inset/50 px-3 py-2 text-[11px] leading-5 text-fg-3">
            每个项目拥有独立的协议端点、报文流、目标库、对比记录与本地 Agent。默认项目承载原有工作区。
          </p>
          <div class="space-y-2">
            <label class="block">
              <span class="text-fg-3">项目名称</span>
              <input
                v-model="newProjectName"
                class="mt-1 w-full rounded-md border border-line bg-inset px-2.5 py-1.5 text-fg-1"
                placeholder="例如：设备 A 固件联调"
                @keydown.enter="createProject"
              />
            </label>
            <label class="block">
              <span class="text-fg-3">备注（可选）</span>
              <textarea
                v-model="newProjectDescription"
                rows="2"
                class="mt-1 w-full resize-y rounded-md border border-line bg-inset px-2.5 py-1.5 text-fg-1"
                placeholder="目标环境、复现条件等"
              />
            </label>
            <p v-if="projectError" class="text-danger">{{ projectError }}</p>
            <button class="btn-primary px-4 py-1.5" @click="createProject">创建并切换</button>
          </div>

          <div class="border-t border-line pt-3">
            <div class="mb-2 text-[11px] font-medium text-fg-3">已有项目</div>
            <div class="space-y-1.5">
              <div
                v-for="project in projects"
                :key="project.id"
                class="flex items-center gap-2 rounded-md border border-line bg-inset/40 px-3 py-2"
              >
                <div class="min-w-0 flex-1">
                  <div class="truncate font-medium text-fg-1">
                    {{ project.name }}
                    <span v-if="project.isDefault" class="ml-1 text-[10px] text-fg-3">默认</span>
                  </div>
                  <div v-if="project.description" class="truncate text-[10px] text-fg-3">{{ project.description }}</div>
                </div>
                <button
                  v-if="!project.isDefault"
                  class="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-fg-3 hover:bg-danger/10 hover:text-danger"
                  @click="deleteProject(project)"
                >
                  删除
                </button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>
  <LoginView v-else :mode="authMode" @success="onLogin" />
</template>
