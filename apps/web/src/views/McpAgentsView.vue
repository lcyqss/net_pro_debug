<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { AgentDto, ApiTokenDto } from '@protobench/shared';
import { copyText, formatDateTime } from '@/lib/format';
import { apiFetch } from '@/lib/project';

const props = defineProps<{
  projectId: string;
  projectName: string;
  canUseTokens: boolean;
}>();
const emit = defineEmits<{ 'go-settings': [] }>();

const agents = ref<AgentDto[]>([]);
const tokens = ref<ApiTokenDto[]>([]);
const loading = ref(false);
const error = ref('');
const notice = ref('');
const agentName = ref('');
const newAgentToken = ref('');
const newAgentName = ref('');
const tokenName = ref('');
const tokenExpiry = ref('90');
const newApiToken = ref('');
const creating = ref(false);
const mcpUrl = computed(() => `${window.location.origin}/mcp`);

const mcpConfig = computed(() =>
  JSON.stringify(
    {
      mcpServers: {
        protobench: {
          type: 'http',
          url: mcpUrl.value,
          headers: {
            Authorization: 'Bearer <在这里替换为 API 令牌 ndp_...>',
          },
        },
      },
    },
    null,
    2,
  ),
);

const curlExample = computed(
  () => `curl -sS ${mcpUrl.value} \\
  -H "Authorization: Bearer <API令牌>" \\
  -H "Content-Type: application/json" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`,
);

const agentCommand = computed(() => {
  const token = newAgentToken.value || '<Agent Token>';
  return `node packages/agent/dist/index.js --server ${window.location.origin} --token ${token}`;
});

function copyAgentCommand(): void {
  void copyText(agentCommand.value).then((ok) => {
    if (ok) {
      notice.value = '已复制 Agent 启动命令';
      window.setTimeout(() => (notice.value = ''), 3000);
    }
  });
}

function copyMcpConfig(): void {
  void copyText(mcpConfig.value).then((ok) => {
    if (ok) {
      notice.value = '已复制 MCP 客户端配置';
      window.setTimeout(() => (notice.value = ''), 3000);
    }
  });
}

function copyApiToken(): void {
  if (!newApiToken.value) return;
  void copyText(newApiToken.value).then((ok) => {
    if (ok) {
      notice.value = '已复制 API 令牌';
      window.setTimeout(() => (notice.value = ''), 3000);
    }
  });
}

async function loadAgents(): Promise<void> {
  try {
    const response = await apiFetch(`/api/projects/${props.projectId}/agents`);
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok) agents.value = data.agents;
  } catch {
    /* ignore polling error */
  }
}

async function loadTokens(): Promise<void> {
  if (!props.canUseTokens) return;
  try {
    const response = await fetch('/api/account/tokens');
    const data = await response.json().catch(() => null);
    if (response.ok && data?.ok) tokens.value = data.tokens;
  } catch {
    /* ignore */
  }
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  await Promise.all([loadAgents(), loadTokens()]);
  loading.value = false;
}

async function createAgent(): Promise<void> {
  error.value = '';
  notice.value = '';
  const name = agentName.value.trim();
  if (!name) {
    error.value = '请填写 Agent 名称，例如：我的 MacBook';
    return;
  }
  creating.value = true;
  try {
    const response = await apiFetch(`/api/projects/${props.projectId}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `创建 Agent 失败（HTTP ${response.status}）`;
      return;
    }
    newAgentToken.value = data.token;
    newAgentName.value = data.agent.name;
    agentName.value = '';
    notice.value = 'Agent 已创建：Token 只显示一次，请复制后立即启动本地 Agent';
    await loadAgents();
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    creating.value = false;
  }
}

async function removeAgent(agent: AgentDto): Promise<void> {
  if (!window.confirm(`删除本地 Agent「${agent.name}」？使用该 Token 的进程会立即断开。`)) return;
  await apiFetch(`/api/projects/${props.projectId}/agents/${agent.id}`, { method: 'DELETE' });
  await loadAgents();
}

async function createToken(): Promise<void> {
  error.value = '';
  notice.value = '';
  const name = tokenName.value.trim();
  if (!name) {
    error.value = '请填写令牌名称';
    return;
  }
  creating.value = true;
  try {
    const expiresInDays = tokenExpiry.value === 'never' ? null : Number(tokenExpiry.value);
    const response = await fetch('/api/account/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, expiresInDays }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `创建 API 令牌失败（HTTP ${response.status}）`;
      return;
    }
    newApiToken.value = data.token;
    tokenName.value = '';
    tokens.value = [data.record, ...tokens.value];
    notice.value = 'API 令牌已创建：明文只显示一次，请复制保存';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    creating.value = false;
  }
}

async function revokeToken(item: ApiTokenDto): Promise<void> {
  if (!window.confirm(`吊销 API 令牌「${item.name}」？使用该令牌的 MCP 客户端会立即失效。`)) return;
  const response = await fetch(`/api/account/tokens/${encodeURIComponent(item.id)}`, {
    method: 'DELETE',
  });
  if (response.ok) {
    tokens.value = tokens.value.filter((token) => token.id !== item.id);
    if (newApiToken.value) newApiToken.value = '';
  }
}

watch(
  () => props.projectId,
  () => {
    newAgentToken.value = '';
    agents.value = [];
    void load();
  },
);
onMounted(load);
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <header class="page-header">
      <div class="min-w-0">
        <h1 class="text-base font-semibold text-fg-1">MCP 与本地 Agent</h1>
        <p class="mt-0.5 text-[12px] text-fg-3">
          让 AI 通过 MCP 控制项目端点，并把探测任务交给本地 Agent 执行，实现本地与远端对照排障。
        </p>
      </div>
      <span
        class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px]"
        :class="
          agents.some((agent) => agent.status === 'online')
            ? 'border-success/40 bg-success/10 text-success'
            : 'border-warning/40 bg-warning/10 text-warning'
        "
      >
        <span
          class="h-1.5 w-1.5 rounded-full"
          :class="agents.some((agent) => agent.status === 'online') ? 'bg-success' : 'bg-warning'"
        />
        {{ agents.filter((agent) => agent.status === 'online').length }} / {{ agents.length }} 个 Agent 在线
      </span>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto p-4">
      <div class="mx-auto max-w-6xl space-y-4">
        <p v-if="error" class="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger">{{ error }}</p>
        <p v-if="notice" class="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-xs text-success">{{ notice }}</p>

        <div class="grid gap-4 xl:grid-cols-2">
          <!-- MCP 服务 -->
          <section class="card min-w-0">
            <h2 class="card-title">
              <span>MCP 服务</span>
              <span class="font-mono text-[11px] font-normal normal-case text-emerald-500">Streamable HTTP</span>
            </h2>
            <div class="space-y-3 p-4 text-xs">
              <div>
                <div class="mb-1 text-fg-3">MCP 端点（给 AI 客户端配置）</div>
                <div class="flex min-w-0 items-center gap-2 rounded-md border border-line bg-inset px-3 py-2">
                  <code class="min-w-0 flex-1 truncate font-mono text-accent">{{ mcpUrl }}</code>
                  <span class="shrink-0 rounded bg-accent/10 px-1.5 py-0.5 text-[10px] text-accent">POST</span>
                </div>
              </div>

              <div>
                <div class="mb-1 text-fg-3">客户端配置示例（Claude / Cursor / OpenCode 等支持 HTTP MCP 的客户端）</div>
                <pre class="max-h-56 overflow-auto rounded-md border border-line bg-inset p-3 font-mono text-[11px] leading-5 text-fg-2">{{ mcpConfig }}</pre>
                <button class="btn-ghost mt-2 px-2.5 py-1 text-[11px]" @click="copyMcpConfig">复制配置</button>
              </div>

              <div>
                <div class="mb-1 text-fg-3">curl 验证 tools/list</div>
                <pre class="max-h-40 overflow-auto rounded-md border border-line bg-inset p-3 font-mono text-[11px] leading-5 text-fg-2">{{ curlExample }}</pre>
              </div>

              <div class="rounded-md border border-line bg-inset/50 p-3 text-[11px] leading-5 text-fg-3">
                可用工具：项目/目标管理、端点分配与释放、读/发报文、HTTP 响应、规则、场景、VPS 客户端探测、本地 Agent 探测、对比调试、历史检索。
              </div>
            </div>
          </section>

          <!-- 本地 Agent -->
          <section class="card min-w-0">
            <h2 class="card-title">
              <span>本地 Agent</span>
              <span class="font-mono text-[11px] font-normal normal-case text-fg-3">{{ projectName }}</span>
            </h2>
            <div class="space-y-3 p-4 text-xs">
              <p class="text-[12px] leading-5 text-fg-3">
                在你的电脑上运行 <code class="font-mono text-fg-2">protobench-agent</code>，它主动通过 WSS 连接平台，无需开放本机入站端口。
                创建后把 Token 填进启动命令即可上线。
              </p>

              <div class="flex flex-wrap gap-2">
                <input
                  v-model="agentName"
                  class="min-w-0 flex-1 rounded-md border border-line bg-inset px-2.5 py-1.5 text-fg-1"
                  placeholder="Agent 名称，例如 我的笔记本"
                  @keydown.enter="createAgent"
                />
                <button class="btn-primary px-3 py-1.5 text-xs" :disabled="creating" @click="createAgent">
                  创建 Agent
                </button>
              </div>

              <div v-if="newAgentToken" class="rounded-md border border-warning/40 bg-warning/10 p-3">
                <div class="font-medium text-warning">Agent「{{ newAgentName }}」Token（明文只显示一次）</div>
                <code class="mt-1.5 block break-all rounded bg-raised px-2 py-1.5 font-mono text-[11px] text-fg-1">{{ newAgentToken }}</code>
                <div class="mt-2 text-[11px] text-fg-3">启动命令（在仓库根目录执行，需先构建 agent）：</div>
                <div class="mt-1 flex items-start gap-2">
                  <pre class="min-w-0 flex-1 overflow-x-auto rounded bg-raised p-2 font-mono text-[11px] leading-5 text-fg-2">{{ agentCommand }}</pre>
                  <button class="btn-ghost shrink-0 px-2 py-1 text-[11px]" @click="copyAgentCommand">复制</button>
                </div>
              </div>

              <div class="space-y-2">
                <div v-if="loading" class="py-4 text-center text-fg-3">加载中…</div>
                <div v-else-if="agents.length === 0" class="rounded-md border border-dashed border-line px-3 py-4 text-center text-fg-3">
                  还没有 Agent。创建后会给出一次性的 Token 与启动命令。
                </div>
                <div
                  v-for="agent in agents"
                  :key="agent.id"
                  class="rounded-md border border-line bg-inset/40 p-3"
                >
                  <div class="flex flex-wrap items-center gap-2">
                    <span
                      class="h-2 w-2 rounded-full"
                      :class="agent.status === 'online' ? 'bg-success' : 'bg-fg-3/50'"
                    />
                    <span class="font-medium text-fg-1">{{ agent.name }}</span>
                    <span class="text-[11px]" :class="agent.status === 'online' ? 'text-success' : 'text-fg-3'">
                      {{ agent.status === 'online' ? '在线' : '离线' }}
                    </span>
                    <span v-if="agent.hostname" class="text-[11px] text-fg-3">{{ agent.hostname }}</span>
                    <span v-if="agent.version" class="font-mono text-[10px] text-fg-3">v{{ agent.version }}</span>
                    <button
                      class="ml-auto rounded px-1.5 py-0.5 text-[11px] text-fg-3 hover:bg-danger/10 hover:text-danger"
                      @click="removeAgent(agent)"
                    >
                      删除
                    </button>
                  </div>
                  <div class="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-[10px] text-fg-3">
                    <span>最近心跳：{{ agent.lastSeenAt ? formatDateTime(agent.lastSeenAt) : '从未连接' }}</span>
                    <span>能力：{{ agent.capabilities.length ? agent.capabilities.join(' / ') : '—' }}</span>
                  </div>
                </div>
              </div>
            </div>
          </section>
        </div>

        <!-- API Token / MCP Token -->
        <section v-if="canUseTokens" class="card">
          <h2 class="card-title">
            <span>MCP 用 API 令牌</span>
            <span class="font-mono text-[11px] font-normal normal-case text-fg-3">Bearer ndp_...</span>
          </h2>
          <div class="space-y-3 p-4 text-xs">
            <p class="text-[12px] leading-5 text-fg-3">
              MCP 请求使用个人 API 令牌鉴权（请求头带 <code class="font-mono text-fg-2">Authorization: Bearer ndp_...</code>）。
              令牌只能访问当前用户自己的项目，不会暴露密码或管理员接口。
            </p>
            <div class="flex flex-wrap gap-2">
              <input
                v-model="tokenName"
                class="min-w-0 flex-1 rounded-md border border-line bg-inset px-2.5 py-1.5 text-fg-1"
                placeholder="令牌名称，例如 Cursor MCP"
                @keydown.enter="createToken"
              />
              <select v-model="tokenExpiry" class="rounded-md border border-line bg-inset px-2 py-1.5 text-fg-2">
                <option value="30">30 天有效</option>
                <option value="90">90 天有效</option>
                <option value="365">1 年有效</option>
                <option value="never">永不过期</option>
              </select>
              <button class="btn-primary px-3 py-1.5 text-xs" :disabled="creating" @click="createToken">
                创建令牌
              </button>
            </div>
            <div v-if="newApiToken" class="rounded-md border border-warning/40 bg-warning/10 p-3">
              <div class="font-medium text-warning">新 API 令牌（明文只显示一次）</div>
              <div class="mt-1.5 flex items-center gap-2">
                <code class="min-w-0 flex-1 break-all rounded bg-raised px-2 py-1.5 font-mono text-[11px] text-fg-1">{{ newApiToken }}</code>
                <button class="btn-ghost shrink-0 px-2 py-1 text-[11px]" @click="copyApiToken">复制</button>
              </div>
            </div>
            <div class="overflow-x-auto rounded-md border border-line">
              <table class="w-full min-w-[520px] text-left text-[11px]">
                <thead class="border-b border-line bg-inset/60 text-fg-3">
                  <tr>
                    <th class="px-3 py-2 font-medium">名称</th>
                    <th class="px-3 py-2 font-medium">前缀</th>
                    <th class="px-3 py-2 font-medium">创建时间</th>
                    <th class="px-3 py-2 font-medium">最近使用</th>
                    <th class="px-3 py-2 font-medium">过期时间</th>
                    <th class="px-3 py-2 text-right font-medium">操作</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="tokens.length === 0">
                    <td colspan="6" class="px-3 py-5 text-center text-fg-3">暂无 API 令牌</td>
                  </tr>
                  <tr v-for="item in tokens" :key="item.id" class="border-b border-line/50 last:border-0">
                    <td class="px-3 py-2 text-fg-1">{{ item.name }}</td>
                    <td class="px-3 py-2 font-mono text-fg-3">{{ item.prefix }}</td>
                    <td class="px-3 py-2 text-fg-3">{{ formatDateTime(item.createdAt) }}</td>
                    <td class="px-3 py-2 text-fg-3">{{ item.lastUsedAt ? formatDateTime(item.lastUsedAt) : '未使用' }}</td>
                    <td class="px-3 py-2 text-fg-3">
                      {{ item.expiresAt ? formatDateTime(item.expiresAt) : '永不过期' }}
                    </td>
                    <td class="px-3 py-2 text-right">
                      <button class="rounded px-1.5 py-0.5 text-danger hover:bg-danger/10" @click="revokeToken(item)">
                        吊销
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </section>
        <section v-else class="card p-4 text-xs text-fg-3">
          MCP 令牌需要账号模式登录：
          <button class="text-accent hover:underline" @click="emit('go-settings')">前往设置与安全</button>
          或使用管理员创建的账号登录后在此生成 API 令牌。
        </section>
      </div>
    </div>
  </div>
</template>
