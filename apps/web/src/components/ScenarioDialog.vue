<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import type {
  ScenarioDefinitionDto,
  ScenarioRunResult,
  ScenarioStep,
} from '@protobench/shared';
import { copyText } from '@/lib/format';
import { apiFetch } from '@/lib/project';

const emit = defineEmits<{ close: [] }>();
const STORAGE_KEY = 'nd.scenario.script';

const TEMPLATES: Array<{ name: string; script: string }> = [
  {
    name: 'UDP 发送并等待回复',
    script: JSON.stringify(
      {
        steps: [
          { type: 'wait', ms: 100 },
          { type: 'send', protocol: 'udp', dataText: 'PING' },
          { type: 'expect', protocol: 'udp', timeoutMs: 3000 },
        ],
      },
      null,
      2,
    ),
  },
  {
    name: 'HTTP 自动回写响应',
    script: JSON.stringify(
      {
        steps: [
          { type: 'expect', protocol: 'http', timeoutMs: 10000 },
          {
            type: 'respond',
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            dataText: '{"ok":true}',
          },
        ],
      },
      null,
      2,
    ),
  },
  {
    name: 'MQTT 发布并断言回复',
    script: JSON.stringify(
      {
        steps: [
          { type: 'send', protocol: 'mqtt', topic: 'debug/topic', qos: 0, dataText: 'hello' },
          { type: 'expect', protocol: 'mqtt', topic: 'debug/ack', text: 'OK', timeoutMs: 3000 },
        ],
      },
      null,
      2,
    ),
  },
];

function initialScript(): string {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved && saved.trim()) return saved;
  } catch {
    /* 忽略隐私模式 */
  }
  return TEMPLATES[0]!.script;
}

const script = ref(initialScript());
const running = ref(false);
const error = ref('');
const result = ref<ScenarioRunResult | null>(null);
const copied = ref('');

const ciCommand = computed(() => {
  const origin = window.location.origin;
  return [
    `# 1) 登录并保存 cookie（账号模式请同时传 username 字段）`,
    `curl -sS -c cookies.txt -H 'Content-Type: application/json' \\`,
    `  -d '{"password":"<访问密码>"}' ${origin}/api/login`,
    `# 2) 把左侧脚本保存为 scenario.json 后运行，检查返回的 result.ok`,
    `curl -sS -b cookies.txt -H 'Content-Type: application/json' \\`,
    `  -d @scenario.json ${origin}/api/scenarios/run`,
  ].join('\n');
});

const savedAvailable = ref(false);
const savedList = ref<ScenarioDefinitionDto[]>([]);
const selectedSavedId = ref('');
const scenarioName = ref('');
const savingScenario = ref(false);
const savedNotice = ref('');

async function loadSaved(): Promise<void> {
  try {
    const response = await apiFetch('/api/scenarios');
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; scenarios?: ScenarioDefinitionDto[] }
      | null;
    if (response.ok && data?.ok) {
      savedAvailable.value = true;
      savedList.value = data.scenarios ?? [];
    }
  } catch {
    /* 非账号模式或网络问题时隐藏保存面板 */
  }
}

function loadSelectedScenario(): void {
  if (!selectedSavedId.value) return;
  const item = savedList.value.find((entry) => entry.id === selectedSavedId.value);
  if (!item) return;
  script.value = JSON.stringify({ steps: item.steps }, null, 2);
  scenarioName.value = item.name;
  result.value = null;
  error.value = '';
  savedNotice.value = '';
}

function newScenario(): void {
  selectedSavedId.value = '';
  scenarioName.value = '';
  script.value = TEMPLATES[0]!.script;
  result.value = null;
  error.value = '';
  savedNotice.value = '';
}

function parseScript(): { steps: ScenarioStep[] } | null {
  try {
    const parsed = JSON.parse(script.value) as { steps?: unknown };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.steps)) {
      throw new Error('脚本必须是 { "steps": [ ... ] } 形式');
    }
    return parsed as { steps: ScenarioStep[] };
  } catch (err) {
    error.value = err instanceof Error ? err.message : '脚本不是合法 JSON';
    return null;
  }
}

async function saveScenario(): Promise<void> {
  if (savingScenario.value) return;
  error.value = '';
  savedNotice.value = '';
  const name = scenarioName.value.trim();
  if (!name) {
    error.value = '请填写脚本名称';
    return;
  }
  const payload = parseScript();
  if (!payload) return;
  const id = selectedSavedId.value;
  savingScenario.value = true;
  try {
    const response = await apiFetch(id ? `/api/scenarios/${encodeURIComponent(id)}` : '/api/scenarios', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, steps: payload.steps }),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; scenario?: ScenarioDefinitionDto }
      | null;
    if (!response.ok || !data?.ok || !data.scenario) {
      error.value = data?.error ?? `保存失败（HTTP ${response.status}）`;
      return;
    }
    const saved = data.scenario;
    savedAvailable.value = true;
    if (id) {
      savedList.value = savedList.value
        .map((item) => (item.id === saved.id ? saved : item))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } else {
      savedList.value = [saved, ...savedList.value];
    }
    selectedSavedId.value = saved.id;
    scenarioName.value = saved.name;
    savedNotice.value = id ? '已更新脚本' : '已保存脚本';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    savingScenario.value = false;
  }
}

async function deleteScenario(): Promise<void> {
  const id = selectedSavedId.value;
  if (!id) return;
  if (!window.confirm('删除该保存的场景脚本？此操作不可撤销。')) return;
  error.value = '';
  savedNotice.value = '';
  try {
    const response = await apiFetch(`/api/scenarios/${encodeURIComponent(id)}`, { method: 'DELETE' });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `删除失败（HTTP ${response.status}）`;
      return;
    }
    savedList.value = savedList.value.filter((item) => item.id !== id);
    selectedSavedId.value = '';
    scenarioName.value = '';
    savedNotice.value = '已删除脚本';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  }
}

function useTemplate(item: { name: string; script: string }): void {
  script.value = item.script;
  selectedSavedId.value = '';
  result.value = null;
  error.value = '';
  savedNotice.value = '';
}

async function runScenario(): Promise<void> {
  if (running.value) return;
  error.value = '';
  const payload = parseScript();
  if (!payload) return;
  try {
    localStorage.setItem(STORAGE_KEY, script.value);
  } catch {
    /* 忽略 */
  }
  running.value = true;
  result.value = null;
  try {
    const response = await apiFetch('/api/scenarios/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; result?: ScenarioRunResult }
      | null;
    if (!response.ok || !data?.ok || !data.result) {
      error.value = data?.error ?? `运行失败（HTTP ${response.status}）`;
      return;
    }
    result.value = data.result;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    running.value = false;
  }
}

const TYPE_LABELS: Record<ScenarioStep['type'], string> = {
  send: '发送',
  wait: '等待',
  expect: '期望',
  respond: '回写',
};

function statusClass(status: string): string {
  if (status === 'passed') return 'text-success';
  if (status === 'failed') return 'text-danger';
  return 'text-warning';
}

function statusIcon(status: string): string {
  if (status === 'passed') return '✓';
  if (status === 'failed') return '✗';
  return '–';
}

async function copy(label: string, text: string): Promise<void> {
  const ok = await copyText(text);
  if (!ok) return;
  copied.value = label;
  window.setTimeout(() => {
    if (copied.value === label) copied.value = '';
  }, 1500);
}

onMounted(() => void loadSaved());
</script>

<template>
  <div
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
    role="presentation"
    @click.self="emit('close')"
  >
    <section
      class="card flex max-h-[88vh] w-full min-w-0 max-w-5xl flex-col"
      role="dialog"
      aria-modal="true"
      aria-labelledby="scenario-title"
    >
      <div class="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5 sm:px-4 sm:py-3">
        <div class="min-w-0 flex-1">
          <h2 id="scenario-title" class="text-sm font-semibold text-fg-1">自动化场景</h2>
          <p class="mt-0.5 text-[11px] leading-4 text-fg-3">
            在当前工作区顺序执行 send / wait / expect / respond，报文照常进入日志；需先为目标协议分配端口并让设备就绪。
          </p>
        </div>
        <button class="btn-ghost shrink-0 whitespace-nowrap px-2 py-1" @click="emit('close')">关闭</button>
      </div>

      <div class="grid min-h-0 flex-1 gap-3 overflow-y-auto p-3 text-xs md:grid-cols-2">
        <div class="flex min-w-0 flex-col gap-2">
          <div v-if="savedAvailable" class="space-y-1.5 rounded-md border border-line bg-inset/50 p-2">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-[11px] text-fg-3">已保存脚本</span>
              <select
                v-model="selectedSavedId"
                class="min-w-0 flex-1 rounded border border-line bg-base px-2 py-1 text-fg-2"
                @change="loadSelectedScenario"
              >
                <option value="">（新建脚本）</option>
                <option v-for="item in savedList" :key="item.id" :value="item.id">
                  {{ item.name }}
                </option>
              </select>
              <button
                type="button"
                class="rounded border border-line px-2 py-1 text-[11px] text-fg-2 hover:bg-inset"
                @click="newScenario"
              >
                新建
              </button>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <input
                v-model="scenarioName"
                maxlength="80"
                class="min-w-0 flex-1 rounded border border-line bg-base px-2 py-1 text-fg-1"
                placeholder="脚本名称"
              />
              <button
                type="button"
                class="btn-primary px-2.5 py-1 text-[11px]"
                :disabled="savingScenario"
                @click="saveScenario"
              >
                {{ savingScenario ? '保存中…' : selectedSavedId ? '更新' : '保存' }}
              </button>
              <button
                v-if="selectedSavedId"
                type="button"
                class="rounded border border-danger/40 px-2 py-1 text-[11px] text-danger hover:bg-danger/15"
                @click="deleteScenario"
              >
                删除
              </button>
            </div>
            <p v-if="savedNotice" class="text-[11px] text-success">{{ savedNotice }}</p>
          </div>

          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-fg-3">模板：</span>
            <button
              v-for="item in TEMPLATES"
              :key="item.name"
              class="rounded border border-line px-2 py-1 text-[11px] text-fg-2 hover:bg-inset"
              @click="useTemplate(item)"
            >
              {{ item.name }}
            </button>
          </div>

          <label class="text-[11px] text-fg-3" for="scenario-script">脚本（JSON，最多 50 步）</label>
          <textarea
            id="scenario-script"
            v-model="script"
            spellcheck="false"
            class="field min-h-[220px] flex-1 resize-y font-mono text-[12px] leading-5 md:min-h-[300px]"
          />

          <div class="flex items-center gap-2">
            <button class="btn-primary px-3 py-1.5" :disabled="running" @click="runScenario">
              {{ running ? '运行中…' : '运行场景' }}
            </button>
            <span v-if="running" class="text-[11px] text-fg-3">等待步骤完成，请勿重复点击</span>
          </div>
          <p v-if="error" class="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            {{ error }}
          </p>

          <div class="rounded-md border border-line bg-inset/50 p-2 text-[11px] leading-5 text-fg-3">
            <div><span class="text-fg-2">send</span>：protocol、dataText / dataHex / dataB64 三选一，可带 connId / topic / qos</div>
            <div><span class="text-fg-2">wait</span>：ms</div>
            <div><span class="text-fg-2">expect</span>：protocol、topic、text、hex、regex、timeoutMs、optional</div>
            <div><span class="text-fg-2">respond</span>：回写最近挂起 HTTP 请求（可指定 reqId / status / headers / dataText）</div>
          </div>
        </div>

        <div class="flex min-w-0 flex-col gap-2" data-scenario-result>
          <div class="flex items-center justify-between">
            <span class="text-[11px] uppercase tracking-wider text-fg-3">运行结果</span>
            <span
              v-if="result"
              class="text-[12px] font-medium"
              :class="result.ok ? 'text-success' : 'text-danger'"
            >
              {{ result.ok ? '场景通过' : '场景失败' }} · {{ result.elapsedMs }} ms
            </span>
          </div>

          <div class="min-h-[180px] rounded-md border border-line bg-inset/50 p-2">
            <div v-if="!result" class="grid h-full min-h-[160px] place-items-center text-center text-[12px] text-fg-3">
              点击「运行场景」后在这里查看每一步的结果
            </div>
            <div v-else class="space-y-1.5">
              <div
                v-for="step in result.steps"
                :key="step.index"
                class="rounded border border-line/70 bg-raised px-2.5 py-1.5"
              >
                <div class="flex items-center gap-2">
                  <span class="font-mono" :class="statusClass(step.status)">{{ statusIcon(step.status) }}</span>
                  <span class="text-[11px] text-fg-3">#{{ step.index + 1 }}</span>
                  <span class="text-fg-2">{{ TYPE_LABELS[step.type] ?? step.type }}</span>
                  <span class="ml-auto tabular-nums text-[10px] text-fg-3">{{ step.elapsedMs }} ms</span>
                </div>
                <div class="mt-0.5 break-all font-mono text-[11px]" :class="statusClass(step.status)">
                  {{ step.detail }}
                </div>
              </div>
            </div>
          </div>

          <div class="rounded-md border border-line bg-inset/50 p-2">
            <div class="mb-1 flex items-center justify-between">
              <span class="text-[11px] uppercase tracking-wider text-fg-3">CI 调用示例</span>
              <button class="rounded px-2 py-1 text-[11px] text-accent hover:bg-inset hover:underline" @click="copy('ci', ciCommand)">
                {{ copied === 'ci' ? '已复制' : '复制' }}
              </button>
            </div>
            <pre class="overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-5 text-fg-3">{{ ciCommand }}</pre>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
