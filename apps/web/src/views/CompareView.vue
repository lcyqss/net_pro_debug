<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import {
  PROTOCOLS,
  PROTOCOL_LABELS,
  type AgentDto,
  type ClientProbeReply,
  type ClientProbeRequest,
  type ClientProbeResult,
  type CompareRunDto,
  type ProjectTargetDto,
  type Protocol,
} from '@protobench/shared';
import { apiFetch } from '@/lib/project';
import { formatDateTime } from '@/lib/format';

const props = defineProps<{ projectId: string }>();
const emit = defineEmits<{ 'go-mcp': [] }>();

const targets = ref<ProjectTargetDto[]>([]);
const agents = ref<AgentDto[]>([]);
const runs = ref<CompareRunDto[]>([]);
const selectedRun = ref<CompareRunDto | null>(null);
const loading = ref(false);
const running = ref(false);
const error = ref('');

const protocol = ref<Protocol>('http');
const method = ref('GET');
const localUrl = ref('http://127.0.0.1:8080/');
const remoteUrl = ref('');
const headersText = ref('');
const bodyText = ref('');
const localHost = ref('127.0.0.1');
const localPort = ref<number | ''>(8080);
const remoteHost = ref('');
const remotePort = ref<number | ''>(80);
const dataText = ref('');
const topic = ref('');
const subscribeTopic = ref('');
const selectedAgentId = ref('');
const localTargetId = ref('');
const remoteTargetId = ref('');

const newTargetName = ref('');
const newTargetSide = ref<'local' | 'remote'>('local');
const newTargetProtocol = ref<Protocol>('http');
const newTargetAddress = ref('');

const localTargets = computed(() => targets.value.filter((item) => item.side === 'local'));
const remoteTargets = computed(() => targets.value.filter((item) => item.side === 'remote'));
const onlineAgents = computed(() => agents.value.filter((agent) => agent.status === 'online'));

function parseAddress(address: string, proto: Protocol): { url?: string; host?: string; port?: number } {
  const text = address.trim();
  if (!text) return {};
  if (proto === 'http' || proto === 'ws') return { url: text };
  const match = /^\[?([^\]]+?)\]?:(\d+)$/.exec(text);
  if (match) return { host: match[1]!, port: Number(match[2]) };
  return { host: text, port: proto === 'mqtt' ? 1883 : 80 };
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = '';
  try {
    const [targetRes, agentRes, runRes] = await Promise.all([
      apiFetch(`/api/projects/${props.projectId}/targets`),
      apiFetch(`/api/projects/${props.projectId}/agents`),
      apiFetch(`/api/projects/${props.projectId}/compare?limit=20`),
    ]);
    const [targetJson, agentJson, runJson] = await Promise.all([
      targetRes.json(),
      agentRes.json(),
      runRes.json(),
    ]);
    if (targetJson.ok) targets.value = targetJson.targets;
    if (agentJson.ok) agents.value = agentJson.agents;
    if (runJson.ok) {
      runs.value = runJson.runs;
      if (selectedRun.value) {
        selectedRun.value = runs.value.find((run) => run.id === selectedRun.value?.id) ?? null;
      }
    }
    if (!selectedAgentId.value && onlineAgents.value[0]) {
      selectedAgentId.value = onlineAgents.value[0].id;
    }
    if (!localTargetId.value && localTargets.value[0]) {
      localTargetId.value = localTargets.value[0].id;
      applyTarget(localTargets.value[0], 'local');
    }
    if (!remoteTargetId.value && remoteTargets.value[0]) {
      remoteTargetId.value = remoteTargets.value[0].id;
      applyTarget(remoteTargets.value[0], 'remote');
    }
  } catch (err) {
    error.value = err instanceof Error ? err.message : '加载失败';
  } finally {
    loading.value = false;
  }
}

function applyTarget(target: ProjectTargetDto, side: 'local' | 'remote'): void {
  protocol.value = target.request.protocol;
  if (side === 'local') localTargetId.value = target.id;
  else remoteTargetId.value = target.id;
  const request = target.request;
  if (request.protocol === 'http') {
    method.value = request.method ?? 'GET';
    headersText.value = request.headers ? JSON.stringify(request.headers, null, 2) : '';
    bodyText.value = request.dataText ?? '';
    if (side === 'local') localUrl.value = request.url ?? '';
    else remoteUrl.value = request.url ?? '';
  } else {
    dataText.value = request.dataText ?? '';
    topic.value = request.topic ?? '';
    subscribeTopic.value = request.subscribeTopic ?? '';
    if (side === 'local') {
      localHost.value = request.host ?? '';
      localPort.value = request.port ?? '';
      if (request.url) localUrl.value = request.url;
    } else {
      remoteHost.value = request.host ?? '';
      remotePort.value = request.port ?? '';
      if (request.url) remoteUrl.value = request.url;
    }
  }
  if (target.agentId) selectedAgentId.value = target.agentId;
  selectedRun.value = null;
}

function buildRequest(side: 'local' | 'remote'): ClientProbeRequest {
  if (protocol.value === 'http') {
    let headers: Record<string, string> | undefined;
    if (headersText.value.trim()) {
      try {
        const parsed = JSON.parse(headersText.value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          headers = Object.fromEntries(
            Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [key, String(value)]),
          );
        }
      } catch {
        throw new Error('请求头必须是 JSON 对象，例如 {"Accept":"application/json"}');
      }
    }
    const url = side === 'local' ? localUrl.value.trim() : remoteUrl.value.trim();
    if (!url) throw new Error(`请填写${side === 'local' ? '本地' : '远端'} URL`);
    return {
      protocol: 'http',
      method: method.value.trim().toUpperCase() || 'GET',
      url,
      timeoutMs: 5000,
      ...(headers ? { headers } : {}),
      ...(bodyText.value ? { dataText: bodyText.value } : {}),
    };
  }
  if (protocol.value === 'ws') {
    const url = side === 'local' ? localUrl.value.trim() : remoteUrl.value.trim();
    if (!url) throw new Error(`请填写${side === 'local' ? '本地' : '远端'} WebSocket 地址`);
    return {
      protocol: 'ws',
      url,
      timeoutMs: 5000,
      ...(dataText.value ? { dataText: dataText.value } : {}),
    };
  }
  const host = side === 'local' ? localHost.value.trim() : remoteHost.value.trim();
  const port = Number(side === 'local' ? localPort.value : remotePort.value);
  if (!host) throw new Error(`请填写${side === 'local' ? '本地' : '远端'}主机`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`请填写合法的${side === 'local' ? '本地' : '远端'}端口`);
  }
  return {
    protocol: protocol.value,
    host,
    port,
    timeoutMs: 3000,
    ...(protocol.value === 'tcp' ? {} : { insecure: true }),
    ...(dataText.value ? { dataText: dataText.value } : {}),
    ...(protocol.value === 'mqtt' && topic.value ? { topic: topic.value } : {}),
    ...(protocol.value === 'mqtt' && subscribeTopic.value ? { subscribeTopic: subscribeTopic.value } : {}),
  };
}

async function runCompare(): Promise<void> {
  if (running.value) return;
  error.value = '';
  let localRequest: ClientProbeRequest;
  let remoteRequest: ClientProbeRequest;
  try {
    localRequest = buildRequest('local');
    remoteRequest = buildRequest('remote');
  } catch (err) {
    error.value = err instanceof Error ? err.message : '请求参数错误';
    return;
  }
  running.value = true;
  try {
    const response = await apiFetch(`/api/projects/${props.projectId}/compare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        local: {
          ...(selectedAgentId.value ? { agentId: selectedAgentId.value } : {}),
          request: localRequest,
        },
        remote: { request: remoteRequest },
      }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `对比失败（HTTP ${response.status}）`;
      return;
    }
    selectedRun.value = data.run;
    await load();
    selectedRun.value = data.run;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    running.value = false;
  }
}

async function saveTarget(): Promise<void> {
  error.value = '';
  if (!newTargetName.value.trim()) {
    error.value = '请填写目标名称';
    return;
  }
  const parsed = parseAddress(newTargetAddress.value, newTargetProtocol.value);
  const request: ClientProbeRequest =
    newTargetProtocol.value === 'http'
      ? { protocol: 'http', url: parsed.url || 'http://127.0.0.1:80/', method: 'GET', timeoutMs: 5000 }
      : newTargetProtocol.value === 'ws'
        ? { protocol: 'ws', url: parsed.url || 'ws://127.0.0.1:80/', timeoutMs: 5000 }
        : {
            protocol: newTargetProtocol.value,
            host: parsed.host || '127.0.0.1',
            port: parsed.port || 80,
            timeoutMs: 3000,
            ...(newTargetProtocol.value === 'tcp' ? {} : { insecure: true }),
          };
  try {
    const response = await apiFetch(`/api/projects/${props.projectId}/targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: newTargetName.value.trim(),
        side: newTargetSide.value,
        request,
        ...(newTargetSide.value === 'local' && selectedAgentId.value
          ? { agentId: selectedAgentId.value }
          : {}),
      }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? '保存目标失败';
      return;
    }
    newTargetName.value = '';
    newTargetAddress.value = '';
    await load();
    applyTarget(data.target, data.target.side);
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  }
}

async function removeTarget(target: ProjectTargetDto): Promise<void> {
  await apiFetch(`/api/projects/${props.projectId}/targets/${target.id}`, { method: 'DELETE' });
  if (localTargetId.value === target.id) localTargetId.value = '';
  if (remoteTargetId.value === target.id) remoteTargetId.value = '';
  await load();
}

function decodeReply(reply?: ClientProbeReply): string {
  if (!reply?.dataB64) return '';
  try {
    const bytes = Uint8Array.from(atob(reply.dataB64), (ch) => ch.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  } catch {
    return '';
  }
}

function resultBody(result: ClientProbeResult | null | undefined): string {
  if (!result) return '';
  if (result.http) {
    return decodeReply(result.replies[0]);
  }
  return result.replies
    .map((reply, index) => {
      const text = decodeReply(reply);
      return `[${index + 1}] ${reply.topic ? `${reply.topic} · ` : ''}${text || reply.dataB64}`;
    })
    .join('\n');
}

function openRun(run: CompareRunDto): void {
  selectedRun.value = run;
}

async function deleteRun(run: CompareRunDto): Promise<void> {
  await apiFetch(`/api/projects/${props.projectId}/compare/${run.id}`, { method: 'DELETE' });
  if (selectedRun.value?.id === run.id) selectedRun.value = null;
  await load();
}

watch(
  () => props.projectId,
  () => {
    selectedRun.value = null;
    targets.value = [];
    agents.value = [];
    runs.value = [];
    localTargetId.value = '';
    remoteTargetId.value = '';
    void load();
  },
);
onMounted(load);
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <header class="page-header">
      <div class="min-w-0">
        <h1 class="text-base font-semibold text-fg-1">对比调试</h1>
        <p class="mt-0.5 text-[12px] text-fg-3">
          本地请求由你的 Agent 执行，远端请求由 VPS 执行，自动对比状态码、响应头、JSON/文本响应与耗时。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <span
          class="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1"
          :class="
            onlineAgents.length
              ? 'border-success/40 bg-success/10 text-success'
              : 'border-warning/40 bg-warning/10 text-warning'
          "
        >
          <span
            class="h-1.5 w-1.5 rounded-full"
            :class="onlineAgents.length ? 'bg-success' : 'bg-warning'"
          />
          {{
            onlineAgents.length
              ? `本地 Agent 在线 ${onlineAgents.length} 个`
              : '本地 Agent 未上线'
          }}
        </span>
        <button class="btn-ghost px-2.5 py-1 text-xs" @click="emit('go-mcp')">管理 Agent / MCP</button>
      </div>
    </header>

    <div class="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
      <p
        v-if="error"
        class="rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
      >
        {{ error }}
      </p>

      <div class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
        <div class="space-y-4">
          <!-- 请求配置 -->
          <section class="card">
            <h2 class="card-title">
              <span>请求配置</span>
              <span class="font-mono text-[11px] font-normal normal-case text-fg-3">
                {{ PROTOCOL_LABELS[protocol] }}
              </span>
            </h2>
            <div class="space-y-3 p-4 text-xs">
              <div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label class="flex flex-col gap-1">
                  <span class="text-fg-3">协议</span>
                  <select v-model="protocol" class="rounded-md border border-line bg-inset px-2 py-1.5 text-fg-2">
                    <option v-for="item in PROTOCOLS" :key="item" :value="item">
                      {{ PROTOCOL_LABELS[item] }}
                    </option>
                  </select>
                </label>
                <label v-if="protocol === 'http'" class="flex flex-col gap-1">
                  <span class="text-fg-3">方法</span>
                  <select v-model="method" class="rounded-md border border-line bg-inset px-2 py-1.5 text-fg-2">
                    <option>GET</option>
                    <option>POST</option>
                    <option>PUT</option>
                    <option>PATCH</option>
                    <option>DELETE</option>
                    <option>HEAD</option>
                  </select>
                </label>
                <label class="flex flex-col gap-1 sm:col-span-2 lg:col-span-2">
                  <span class="text-fg-3">本地 Agent</span>
                  <select
                    v-model="selectedAgentId"
                    class="rounded-md border border-line bg-inset px-2 py-1.5 text-fg-2"
                  >
                    <option value="">自动选择第一个在线 Agent</option>
                    <option v-for="agent in agents" :key="agent.id" :value="agent.id">
                      {{ agent.name }}（{{ agent.status === 'online' ? '在线' : '离线' }}）
                    </option>
                  </select>
                </label>
              </div>

              <div v-if="protocol === 'http' || protocol === 'ws'" class="grid gap-3 lg:grid-cols-2">
                <label class="flex min-w-0 flex-col gap-1">
                  <span class="text-fg-3">
                    本地{{ protocol === 'http' ? ' URL' : ' WebSocket 地址' }}
                  </span>
                  <input
                    v-model="localUrl"
                    data-compare-local
                    class="field min-w-0 py-1.5 font-mono"
                    :placeholder="protocol === 'http' ? 'http://127.0.0.1:8080/' : 'ws://127.0.0.1:8080/'"
                  />
                </label>
                <label class="flex min-w-0 flex-col gap-1">
                  <span class="text-fg-3">
                    远端{{ protocol === 'http' ? ' URL' : ' WebSocket 地址' }}
                  </span>
                  <input
                    v-model="remoteUrl"
                    data-compare-remote
                    class="field min-w-0 py-1.5 font-mono"
                    :placeholder="protocol === 'http' ? 'https://example.com/' : 'wss://example.com/'"
                  />
                </label>
              </div>
              <div v-else class="grid gap-3 lg:grid-cols-2">
                <div class="flex min-w-0 items-end gap-2">
                  <label class="flex min-w-0 flex-1 flex-col gap-1">
                    <span class="text-fg-3">本地主机</span>
                    <input v-model="localHost" class="field min-w-0 py-1.5 font-mono" placeholder="127.0.0.1" />
                  </label>
                  <label class="flex w-24 flex-col gap-1">
                    <span class="text-fg-3">端口</span>
                    <input v-model.number="localPort" type="number" class="field py-1.5 font-mono" />
                  </label>
                </div>
                <div class="flex min-w-0 items-end gap-2">
                  <label class="flex min-w-0 flex-1 flex-col gap-1">
                    <span class="text-fg-3">远端主机</span>
                    <input v-model="remoteHost" class="field min-w-0 py-1.5 font-mono" placeholder="example.com" />
                  </label>
                  <label class="flex w-24 flex-col gap-1">
                    <span class="text-fg-3">端口</span>
                    <input v-model.number="remotePort" type="number" class="field py-1.5 font-mono" />
                  </label>
                </div>
              </div>

              <template v-if="protocol === 'http'">
                <label class="block">
                  <span class="text-fg-3">请求头（JSON，可选）</span>
                  <textarea
                    v-model="headersText"
                    rows="2"
                    spellcheck="false"
                    class="field mt-1 resize-y py-1.5 font-mono"
                    placeholder='{"Accept":"application/json"}'
                  />
                </label>
                <label class="block">
                  <span class="text-fg-3">请求体（可选）</span>
                  <textarea
                    v-model="bodyText"
                    rows="3"
                    spellcheck="false"
                    class="field mt-1 resize-y py-1.5 font-mono"
                    placeholder='{"hello":"world"}'
                  />
                </label>
              </template>
              <template v-else>
                <label class="block">
                  <span class="text-fg-3">发送内容（文本，可选）</span>
                  <textarea
                    v-model="dataText"
                    rows="2"
                    spellcheck="false"
                    class="field mt-1 resize-y py-1.5 font-mono"
                    placeholder="payload"
                  />
                </label>
                <div v-if="protocol === 'mqtt'" class="grid gap-3 sm:grid-cols-2">
                  <label class="flex flex-col gap-1">
                    <span class="text-fg-3">发布主题</span>
                    <input v-model="topic" class="field py-1.5 font-mono" placeholder="debug/request" />
                  </label>
                  <label class="flex flex-col gap-1">
                    <span class="text-fg-3">订阅主题</span>
                    <input v-model="subscribeTopic" class="field py-1.5 font-mono" placeholder="debug/reply" />
                  </label>
                </div>
              </template>

              <div class="flex flex-wrap items-center gap-2 pt-1">
                <button
                  class="btn-primary inline-flex items-center gap-2 px-4 py-2"
                  :disabled="running"
                  @click="runCompare"
                >
                  {{ running ? '对比中…' : '运行对比' }}
                </button>
                <span class="text-[11px] text-fg-3">
                  本地由 Agent 直连本机目标，远端由 VPS 发起同一请求。
                </span>
              </div>
            </div>
          </section>

          <!-- 结果 -->
          <section v-if="selectedRun" class="card">
            <h2 class="card-title">
              <span>对比结果</span>
              <span class="font-mono text-[11px] font-normal normal-case text-fg-3">
                {{ formatDateTime(selectedRun.createdAt) }}
              </span>
            </h2>
            <div class="space-y-4 p-4 text-xs">
              <div
                class="flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-[13px] font-medium"
                :class="
                  selectedRun.diff.equal
                    ? 'border-success/40 bg-success/10 text-success'
                    : 'border-warning/40 bg-warning/10 text-warning'
                "
              >
                <span class="h-2 w-2 rounded-full" :class="selectedRun.diff.equal ? 'bg-success' : 'bg-warning'" />
                {{ selectedRun.diff.summary }}
                <span class="ml-auto font-mono text-[11px] font-normal text-fg-3">
                  本地 {{ selectedRun.local.elapsedMs }} ms · 远端 {{ selectedRun.remote.elapsedMs }} ms
                </span>
              </div>

              <div class="grid gap-3 lg:grid-cols-2">
                <div
                  v-for="side in [
                    { key: 'local', label: '本地 Agent', result: selectedRun.local },
                    { key: 'remote', label: '远端 VPS', result: selectedRun.remote },
                  ]"
                  :key="side.key"
                  class="min-w-0 overflow-hidden rounded-md border border-line bg-inset/50"
                >
                  <div class="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2">
                    <span class="font-medium text-fg-1">{{ side.label }}</span>
                    <span
                      class="font-mono text-[11px]"
                      :class="side.result.ok ? 'text-success' : 'text-danger'"
                    >
                      {{
                        side.result.ok
                          ? side.result.http
                            ? `HTTP ${side.result.http.status}`
                            : `${side.result.replies.length} 条回复`
                          : '请求失败'
                      }}
                    </span>
                  </div>
                  <div class="space-y-2 p-3">
                    <div class="break-all font-mono text-[11px] text-fg-3">{{ side.result.target }}</div>
                    <p v-if="side.result.error" class="text-danger">{{ side.result.error }}</p>
                    <template v-if="side.result.http">
                      <details v-if="Object.keys(side.result.http.headers).length" class="text-[11px]">
                        <summary class="cursor-pointer text-fg-3">响应头</summary>
                        <pre class="mt-1 max-h-40 overflow-auto rounded bg-raised p-2 font-mono leading-5 text-fg-2">{{
                          Object.entries(side.result.http.headers)
                            .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`)
                            .join('\n')
                        }}</pre>
                      </details>
                    </template>
                    <div v-if="resultBody(side.result)" class="text-[11px]">
                      <div class="mb-1 text-fg-3">响应内容</div>
                      <pre class="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded bg-raised p-2 font-mono leading-5 text-fg-1">{{ resultBody(side.result) }}</pre>
                    </div>
                  </div>
                </div>
              </div>

              <div v-if="!selectedRun.diff.equal" class="overflow-x-auto rounded-md border border-line">
                <table class="w-full min-w-[560px] text-left text-[11px]">
                  <thead class="border-b border-line bg-inset/60 text-fg-3">
                    <tr>
                      <th class="w-40 px-3 py-2 font-medium">差异字段</th>
                      <th class="px-3 py-2 font-medium">本地</th>
                      <th class="px-3 py-2 font-medium">远端</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr
                      v-for="item in selectedRun.diff.differences"
                      :key="item.field"
                      class="border-b border-line/50 last:border-0"
                    >
                      <td class="px-3 py-2 align-top font-mono text-accent">{{ item.field }}</td>
                      <td class="break-all px-3 py-2 align-top font-mono text-fg-1">{{ item.local }}</td>
                      <td class="break-all px-3 py-2 align-top font-mono text-fg-1">{{ item.remote }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </section>
        </div>

        <!-- 右侧：目标库 + 历史 -->
        <div class="space-y-4">
          <section class="card">
            <h2 class="card-title">目标库</h2>
            <div class="space-y-3 p-3 text-xs">
              <div v-for="group in [
                { side: 'local', label: '本地目标（经 Agent 执行）', items: localTargets },
                { side: 'remote', label: '远端目标（经 VPS 执行）', items: remoteTargets },
              ]" :key="group.side">
                <div class="mb-1.5 text-[11px] font-medium text-fg-3">{{ group.label }}</div>
                <div v-if="group.items.length === 0" class="rounded-md border border-dashed border-line px-2.5 py-2 text-[11px] text-fg-3">
                  还没有目标
                </div>
                <div v-for="target in group.items" :key="target.id" class="mb-1.5 rounded-md border border-line bg-inset/40 px-2.5 py-2">
                  <div class="flex items-center gap-2">
                    <span class="min-w-0 flex-1 truncate font-medium text-fg-1">{{ target.name }}</span>
                    <button
                      class="rounded px-1.5 py-0.5 text-[11px] text-accent hover:bg-accent/10"
                      @click="applyTarget(target, target.side)"
                    >
                      {{ target.side === 'local' ? '用于本地' : '用于远端' }}
                    </button>
                    <button
                      class="rounded px-1.5 py-0.5 text-[11px] text-fg-3 hover:bg-danger/10 hover:text-danger"
                      @click="removeTarget(target)"
                    >
                      删除
                    </button>
                  </div>
                  <div class="mt-0.5 truncate font-mono text-[10px] text-fg-3">
                    {{ target.request.url ?? `${target.request.host}:${target.request.port}` }}
                  </div>
                </div>
              </div>

              <div class="space-y-2 border-t border-line pt-3">
                <div class="text-[11px] font-medium text-fg-3">新增目标</div>
                <input
                  v-model="newTargetName"
                  class="w-full rounded-md border border-line bg-inset px-2 py-1.5 text-fg-1"
                  placeholder="目标名称"
                />
                <div class="grid grid-cols-2 gap-2">
                  <select v-model="newTargetSide" class="rounded-md border border-line bg-inset px-2 py-1.5 text-fg-2">
                    <option value="local">本地</option>
                    <option value="remote">远端</option>
                  </select>
                  <select v-model="newTargetProtocol" class="rounded-md border border-line bg-inset px-2 py-1.5 text-fg-2">
                    <option v-for="item in PROTOCOLS" :key="item" :value="item">
                      {{ PROTOCOL_LABELS[item] }}
                    </option>
                  </select>
                </div>
                <input
                  v-model="newTargetAddress"
                  class="w-full rounded-md border border-line bg-inset px-2 py-1.5 font-mono text-fg-1"
                  :placeholder="newTargetProtocol === 'http' || newTargetProtocol === 'ws' ? '完整 URL' : 'host:port'"
                />
                <button class="btn-ghost w-full py-1.5 text-xs" @click="saveTarget">保存目标</button>
              </div>
            </div>
          </section>

          <section class="card">
            <h2 class="card-title">最近对比</h2>
            <div class="max-h-[420px] overflow-y-auto p-2 text-xs">
              <div v-if="loading" class="py-6 text-center text-fg-3">加载中…</div>
              <div v-else-if="runs.length === 0" class="py-6 text-center text-fg-3">还没有对比记录</div>
              <div
                v-for="run in runs"
                :key="run.id"
                class="group mb-1 rounded-md border px-2.5 py-2 transition-colors"
                :class="
                  selectedRun?.id === run.id
                    ? 'border-accent/50 bg-accent/10'
                    : 'border-transparent hover:border-line hover:bg-inset/60'
                "
              >
                <button class="block w-full text-left" @click="openRun(run)">
                  <div class="flex items-center gap-2">
                    <span
                      class="h-1.5 w-1.5 shrink-0 rounded-full"
                      :class="run.diff.equal ? 'bg-success' : 'bg-warning'"
                    />
                    <span class="min-w-0 flex-1 truncate font-medium text-fg-1">{{ run.name }}</span>
                    <span class="shrink-0 text-[10px] text-fg-3">{{ formatDateTime(run.createdAt) }}</span>
                  </div>
                  <div class="mt-1 truncate pl-3.5 font-mono text-[10px] text-fg-3">
                    {{ run.localRequest.url ?? `${run.localRequest.host}:${run.localRequest.port}` }}
                  </div>
                </button>
                <div class="mt-1 flex justify-end">
                  <button class="rounded px-1.5 py-0.5 text-[10px] text-fg-3 hover:text-danger" @click="deleteRun(run)">
                    删除记录
                  </button>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  </div>
</template>
