<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import {
  base64ToBytes,
  bytesToHex,
  decodeTextPayload,
  PROTOCOLS,
  PROTOCOL_LABELS,
  type ClientPresetDto,
  type ClientProbeReply,
  type ClientProbeRequest,
  type ClientProbeResult,
  type Protocol,
} from '@protobench/shared';
import { copyText, formatTime } from '@/lib/format';
import { apiFetch } from '@/lib/project';

const emit = defineEmits<{ close: [] }>();

const protocol = ref<Protocol>('http');
const method = ref('GET');
const url = ref('http://127.0.0.1:8080/api/health');
const headersText = ref('');
const host = ref('127.0.0.1');
const port = ref(8080);
const path = ref('/');
const tls = ref(false);
const insecure = ref(true);
const binary = ref(true);
const format = ref<'text' | 'hex'>('text');
const data = ref('');
const timeoutMs = ref(2000);
const topic = ref('debug/topic');
const subscribeTopic = ref('');
const mqttUsername = ref('');
const mqttPassword = ref('');
const qos = ref(0);
const retain = ref(false);

const running = ref(false);
const error = ref('');
const result = ref<ClientProbeResult | null>(null);
const copied = ref('');

const savedAvailable = ref(false);
const savedList = ref<ClientPresetDto[]>([]);
const selectedPresetId = ref('');
const presetName = ref('');
const savingPreset = ref(false);
const presetNotice = ref('');

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const isHttp = computed(() => protocol.value === 'http');
const tlsLabel = computed(() =>
  protocol.value === 'ws' ? 'WSS（TLS）' : protocol.value === 'mqtt' ? 'MQTTS（TLS）' : 'TLS',
);

function replyBytes(reply: ClientProbeReply): Uint8Array {
  return base64ToBytes(reply.dataB64);
}

function replyText(reply: ClientProbeReply): string {
  return decodeTextPayload(replyBytes(reply)).text;
}

function replyHex(reply: ClientProbeReply): string {
  return bytesToHex(replyBytes(reply));
}

async function copy(label: string, text: string): Promise<void> {
  const ok = await copyText(text);
  if (!ok) return;
  copied.value = label;
  window.setTimeout(() => {
    if (copied.value === label) copied.value = '';
  }, 1500);
}

function parseHeaders(): Record<string, string> | null {
  const text = headersText.value.trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    error.value = '请求头必须是合法 JSON 对象，例如 {"Content-Type":"application/json"}';
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    error.value = '请求头必须是 JSON 对象';
    return null;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') {
      error.value = `请求头 ${key} 的值必须是字符串`;
      return null;
    }
    out[key] = value;
  }
  return out;
}

function buildRequest(): Record<string, unknown> | null {
  const body: Record<string, unknown> = {
    protocol: protocol.value,
    timeoutMs: Number(timeoutMs.value) || 2000,
    insecure: insecure.value,
    tls: tls.value,
  };
  if (isHttp.value) {
    const headers = parseHeaders();
    if (headers === null) return null;
    const urlText = url.value.trim();
    if (!urlText) {
      error.value = '请填写 URL';
      return null;
    }
    body.url = urlText;
    body.method = method.value;
    if (Object.keys(headers).length > 0) body.headers = headers;
  } else {
    const hostText = host.value.trim();
    if (!hostText) {
      error.value = '请填写目标主机';
      return null;
    }
    const portNumber = Number(port.value);
    if (!Number.isInteger(portNumber) || portNumber < 1 || portNumber > 65535) {
      error.value = '端口必须在 1-65535 之间';
      return null;
    }
    body.host = hostText;
    body.port = portNumber;
    if (protocol.value === 'ws') {
      body.path = path.value.trim() || '/';
      body.binary = binary.value;
    }
    if (protocol.value === 'mqtt') {
      const publishTopic = topic.value.trim();
      const subTopic = subscribeTopic.value.trim();
      if (!publishTopic && !subTopic) {
        error.value = 'MQTT 至少填写发布主题或订阅主题之一';
        return null;
      }
      if (publishTopic) body.topic = publishTopic;
      if (subTopic) body.subscribeTopic = subTopic;
      if (mqttUsername.value.trim()) body.username = mqttUsername.value.trim();
      if (mqttPassword.value) body.password = mqttPassword.value;
      body.qos = Number(qos.value) || 0;
      body.retain = retain.value;
    }
  }
  if (data.value.length > 0) {
    if (format.value === 'hex') body.dataHex = data.value;
    else body.dataText = data.value;
  }
  return body;
}

async function loadPresets(): Promise<void> {
  try {
    const response = await apiFetch('/api/client/presets');
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; presets?: ClientPresetDto[] }
      | null;
    if (response.ok && data?.ok) {
      savedAvailable.value = true;
      savedList.value = data.presets ?? [];
    }
  } catch {
    /* 非账号模式或网络问题时隐藏预设面板 */
  }
}

function applyRequest(request: ClientProbeRequest): void {
  protocol.value = request.protocol;
  if (request.method !== undefined) method.value = request.method;
  if (request.url !== undefined) url.value = request.url;
  headersText.value = request.headers ? JSON.stringify(request.headers, null, 2) : '';
  if (request.host !== undefined) host.value = request.host;
  if (request.port !== undefined) port.value = request.port;
  path.value = request.path ?? '/';
  tls.value = Boolean(request.tls);
  insecure.value = request.insecure !== false;
  binary.value = request.binary !== false;
  timeoutMs.value = request.timeoutMs ?? 2000;
  topic.value = request.topic ?? '';
  subscribeTopic.value = request.subscribeTopic ?? '';
  mqttUsername.value = request.username ?? '';
  mqttPassword.value = request.password ?? '';
  qos.value = request.qos ?? 0;
  retain.value = Boolean(request.retain);
  if (request.dataText !== undefined) {
    format.value = 'text';
    data.value = request.dataText;
  } else if (request.dataHex !== undefined) {
    format.value = 'hex';
    data.value = request.dataHex;
  } else if (request.dataB64 !== undefined) {
    format.value = 'hex';
    try {
      data.value = bytesToHex(base64ToBytes(request.dataB64));
    } catch {
      data.value = '';
    }
  } else {
    format.value = 'text';
    data.value = '';
  }
}

function loadSelectedPreset(): void {
  if (!selectedPresetId.value) return;
  const item = savedList.value.find((entry) => entry.id === selectedPresetId.value);
  if (!item) return;
  applyRequest(item.request);
  presetName.value = item.name;
  result.value = null;
  error.value = '';
  presetNotice.value = '';
}

function newPreset(): void {
  selectedPresetId.value = '';
  presetName.value = '';
  presetNotice.value = '';
  result.value = null;
  error.value = '';
}

async function savePreset(): Promise<void> {
  if (savingPreset.value) return;
  error.value = '';
  presetNotice.value = '';
  const name = presetName.value.trim();
  if (!name) {
    error.value = '请填写预设名称';
    return;
  }
  const request = buildRequest();
  if (!request) return;
  const id = selectedPresetId.value;
  savingPreset.value = true;
  try {
    const response = await apiFetch(id ? `/api/client/presets/${encodeURIComponent(id)}` : '/api/client/presets', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, request }),
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; preset?: ClientPresetDto }
      | null;
    if (!response.ok || !data?.ok || !data.preset) {
      error.value = data?.error ?? `保存失败（HTTP ${response.status}）`;
      return;
    }
    const saved = data.preset;
    savedAvailable.value = true;
    if (id) {
      savedList.value = savedList.value
        .map((item) => (item.id === saved.id ? saved : item))
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } else {
      savedList.value = [saved, ...savedList.value];
    }
    selectedPresetId.value = saved.id;
    presetName.value = saved.name;
    presetNotice.value = id ? '已更新预设' : '已保存预设';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    savingPreset.value = false;
  }
}

async function deletePreset(): Promise<void> {
  const id = selectedPresetId.value;
  if (!id) return;
  if (!window.confirm('删除该保存的客户端请求预设？此操作不可撤销。')) return;
  error.value = '';
  presetNotice.value = '';
  try {
    const response = await apiFetch(`/api/client/presets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string }
      | null;
    if (!response.ok || !data?.ok) {
      error.value = data?.error ?? `删除失败（HTTP ${response.status}）`;
      return;
    }
    savedList.value = savedList.value.filter((item) => item.id !== id);
    selectedPresetId.value = '';
    presetName.value = '';
    presetNotice.value = '已删除预设';
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  }
}

async function run(): Promise<void> {
  if (running.value) return;
  error.value = '';
  const body = buildRequest();
  if (!body) return;

  running.value = true;
  result.value = null;
  try {
    const response = await apiFetch('/api/client/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = (await response.json().catch(() => null)) as
      | { ok?: boolean; error?: string; result?: ClientProbeResult }
      | null;
    if (!response.ok || !payload?.ok || !payload.result) {
      error.value = payload?.error ?? `请求失败（HTTP ${response.status}）`;
      return;
    }
    result.value = payload.result;
  } catch (err) {
    error.value = err instanceof Error ? err.message : '网络错误';
  } finally {
    running.value = false;
  }
}

onMounted(() => void loadPresets());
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
      aria-labelledby="client-title"
    >
      <div class="flex items-start justify-between gap-3 border-b border-line px-3 py-2.5 sm:px-4 sm:py-3">
        <div class="min-w-0 flex-1">
          <h2 id="client-title" class="text-sm font-semibold text-fg-1">客户端模式</h2>
          <p class="mt-0.5 text-[11px] leading-4 text-fg-3">
            平台作为客户端主动连接目标设备或第三方服务；收发的报文会写入当前工作区日志，可在报文流查看与录制。
          </p>
        </div>
        <button class="btn-ghost shrink-0 whitespace-nowrap px-2 py-1" @click="emit('close')">关闭</button>
      </div>

      <div class="grid min-h-0 flex-1 gap-3 overflow-y-auto p-3 text-xs md:grid-cols-2">
        <div class="space-y-2">
          <div v-if="savedAvailable" class="space-y-1.5 rounded-md border border-line bg-inset/50 p-2">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-[11px] text-fg-3">已保存请求</span>
              <select
                v-model="selectedPresetId"
                class="min-w-0 flex-1 rounded border border-line bg-base px-2 py-1 text-fg-2"
                @change="loadSelectedPreset"
              >
                <option value="">（新建请求）</option>
                <option v-for="item in savedList" :key="item.id" :value="item.id">
                  {{ item.name }}
                </option>
              </select>
              <button
                type="button"
                class="rounded border border-line px-2 py-1 text-[11px] text-fg-2 hover:bg-inset"
                @click="newPreset"
              >
                新建
              </button>
            </div>
            <div class="flex flex-wrap items-center gap-1.5">
              <input
                v-model="presetName"
                maxlength="80"
                class="min-w-0 flex-1 rounded border border-line bg-base px-2 py-1 text-fg-1"
                placeholder="预设名称"
              />
              <button
                type="button"
                class="btn-primary px-2.5 py-1 text-[11px]"
                :disabled="savingPreset"
                @click="savePreset"
              >
                {{ savingPreset ? '保存中…' : selectedPresetId ? '更新' : '保存' }}
              </button>
              <button
                v-if="selectedPresetId"
                type="button"
                class="rounded border border-danger/40 px-2 py-1 text-[11px] text-danger hover:bg-danger/15"
                @click="deletePreset"
              >
                删除
              </button>
            </div>
            <p v-if="presetNotice" class="text-[11px] text-success">{{ presetNotice }}</p>
          </div>

          <div class="flex flex-wrap gap-1">
            <button
              v-for="item in PROTOCOLS"
              :key="item"
              class="rounded border px-2 py-1 text-[12px]"
              :class="
                protocol === item
                  ? 'border-accent bg-accent/15 text-accent'
                  : 'border-line text-fg-2 hover:bg-inset'
              "
              @click="protocol = item"
            >
              {{ PROTOCOL_LABELS[item] }}
            </button>
          </div>

          <template v-if="isHttp">
            <div class="flex items-end gap-2">
              <label class="flex w-24 flex-col gap-1">
                <span class="text-fg-3">方法</span>
                <select v-model="method" class="rounded border border-line bg-base px-2 py-1.5 text-fg-2">
                  <option v-for="item in METHODS" :key="item" :value="item">{{ item }}</option>
                </select>
              </label>
              <label class="flex min-w-0 flex-1 flex-col gap-1">
                <span class="text-fg-3">URL</span>
                <input v-model="url" class="field py-1.5" placeholder="https://device.example.com/path?x=1" />
              </label>
            </div>
            <label class="block">
              <span class="text-[11px] text-fg-3">请求头（可选，JSON 对象）</span>
              <textarea
                v-model="headersText"
                rows="2"
                spellcheck="false"
                class="field mt-1 resize-y font-mono text-[12px]"
                placeholder='{"Content-Type":"application/json"}'
              />
            </label>
          </template>

          <template v-else>
            <div class="flex items-end gap-2">
              <label class="flex min-w-0 flex-1 flex-col gap-1">
                <span class="text-fg-3">目标主机</span>
                <input v-model="host" class="field py-1.5" placeholder="192.168.1.50 或 example.com" />
              </label>
              <label class="flex w-24 flex-col gap-1">
                <span class="text-fg-3">端口</span>
                <input v-model.number="port" type="number" min="1" max="65535" class="field py-1.5" />
              </label>
            </div>

            <div v-if="protocol === 'ws'" class="flex items-end gap-3">
              <label class="flex min-w-0 flex-1 flex-col gap-1">
                <span class="text-fg-3">路径</span>
                <input v-model="path" class="field py-1.5" placeholder="/" />
              </label>
              <label class="flex cursor-pointer items-center gap-1.5 py-1.5 text-fg-2">
                <input v-model="binary" type="checkbox" class="accent-accent" />
                二进制帧
              </label>
            </div>

            <div v-if="protocol === 'mqtt'" class="space-y-2">
              <div class="flex items-end gap-2">
                <label class="flex min-w-0 flex-1 flex-col gap-1">
                  <span class="text-fg-3">发布主题（可留空仅订阅）</span>
                  <input v-model="topic" class="field py-1.5" placeholder="debug/topic" />
                </label>
                <label class="flex w-20 flex-col gap-1">
                  <span class="text-fg-3">QoS</span>
                  <select v-model.number="qos" class="rounded border border-line bg-base px-2 py-1.5 text-fg-2">
                    <option :value="0">0</option>
                    <option :value="1">1</option>
                    <option :value="2">2</option>
                  </select>
                </label>
              </div>
              <label class="block">
                <span class="text-[11px] text-fg-3">订阅主题（可选，填写后等待并收集消息）</span>
                <input v-model="subscribeTopic" class="field mt-1 py-1.5" placeholder="debug/ack" />
              </label>
              <div class="grid grid-cols-2 gap-2">
                <label class="block">
                  <span class="text-[11px] text-fg-3">用户名（可选）</span>
                  <input v-model="mqttUsername" class="field mt-1 py-1.5" placeholder="device-1" autocomplete="off" />
                </label>
                <label class="block">
                  <span class="text-[11px] text-fg-3">密码（可选）</span>
                  <input
                    v-model="mqttPassword"
                    type="password"
                    class="field mt-1 py-1.5"
                    placeholder="MQTT 密码"
                    autocomplete="new-password"
                  />
                </label>
              </div>
              <label class="flex cursor-pointer items-center gap-1.5 text-fg-2">
                <input v-model="retain" type="checkbox" class="accent-accent" />
                发布时设置 retain
              </label>
            </div>
          </template>

          <div class="flex flex-wrap items-center gap-3">
            <label
              v-if="protocol === 'tcp' || protocol === 'ws' || protocol === 'mqtt'"
              class="flex cursor-pointer items-center gap-1.5 text-fg-2"
            >
              <input v-model="tls" type="checkbox" class="accent-accent" />
              {{ tlsLabel }}
            </label>
            <label class="flex cursor-pointer items-center gap-1.5 text-fg-2">
              <input v-model="insecure" type="checkbox" class="accent-accent" />
              忽略证书校验（自签证书）
            </label>
            <label class="ml-auto flex items-center gap-1 text-fg-3">
              超时
              <input
                v-model.number="timeoutMs"
                type="number"
                min="100"
                max="15000"
                step="100"
                class="w-20 rounded border border-line bg-base px-1.5 py-1 text-fg-2"
              />
              ms
            </label>
          </div>

          <label class="block">
            <span class="text-[11px] text-fg-3">发送内容（可留空）</span>
            <div class="mt-1 flex gap-2">
              <div class="flex shrink-0 overflow-hidden rounded border border-line self-start">
                <button
                  type="button"
                  class="px-2 py-1 text-[11px]"
                  :class="format === 'text' ? 'bg-accent text-on-accent' : 'text-fg-2 hover:bg-inset'"
                  @click="format = 'text'"
                >
                  文本
                </button>
                <button
                  type="button"
                  class="px-2 py-1 text-[11px]"
                  :class="format === 'hex' ? 'bg-accent text-on-accent' : 'text-fg-2 hover:bg-inset'"
                  @click="format = 'hex'"
                >
                  HEX
                </button>
              </div>
              <textarea
                v-model="data"
                rows="3"
                spellcheck="false"
                class="field min-w-0 flex-1 resize-y font-mono text-[12px]"
                :placeholder="format === 'hex' ? '例如：68 06 00 0A' : '例如：hello'"
              />
            </div>
          </label>

          <div class="flex items-center gap-2">
            <button class="btn-primary px-3 py-1.5" :disabled="running" @click="run">
              {{ running ? '请求中…' : '发起请求' }}
            </button>
            <span class="text-[11px] text-fg-3">UDP / TCP / WS 收到回复后空闲 150 ms 自动结束</span>
          </div>
          <p v-if="error" class="rounded border border-danger/40 bg-danger/10 px-3 py-2 text-danger">
            {{ error }}
          </p>
        </div>

        <div class="flex min-h-0 flex-col gap-2">
          <div class="flex items-center justify-between">
            <span class="text-[11px] uppercase tracking-wider text-fg-3">响应结果</span>
            <span
              v-if="result"
              class="text-[12px] font-medium"
              :class="result.ok ? 'text-success' : 'text-danger'"
            >
              {{ result.ok ? '成功' : '失败' }} · {{ result.elapsedMs }} ms
            </span>
          </div>

          <div class="min-h-[260px] rounded-md border border-line bg-inset/50 p-2">
            <div v-if="!result" class="grid h-full min-h-[240px] place-items-center text-center text-[12px] text-fg-3">
              填写左侧参数后点击「发起请求」，结果会显示在这里并同步到报文流
            </div>
            <div v-else class="space-y-2">
              <div class="flex flex-wrap items-center gap-2 text-[11px]">
                <span class="tag bg-accent/15 text-accent">{{ PROTOCOL_LABELS[result.protocol] }}</span>
                <span class="break-all font-mono text-fg-2">{{ result.target }}</span>
              </div>
              <p v-if="result.error" class="rounded border border-danger/40 bg-danger/10 px-2 py-1.5 text-[11px] text-danger">
                {{ result.error }}
              </p>
              <div v-if="result.http" class="rounded border border-line bg-raised p-2">
                <div class="flex items-center gap-2 text-[11px]">
                  <span class="tag bg-success/15 text-success">HTTP {{ result.http.status }}</span>
                  <span class="text-fg-3">{{ result.http.method }}</span>
                  <span class="min-w-0 truncate font-mono text-fg-2">{{ result.http.url }}</span>
                </div>
              </div>
              <div v-if="result.replies.length === 0 && result.ok" class="rounded border border-line bg-raised p-2 text-[11px] text-fg-3">
                没有收到回复（已成功完成发送）。如需等待回复，请填写订阅主题或确认目标会应答。
              </div>
              <div
                v-for="(reply, idx) in result.replies"
                :key="idx"
                class="rounded border border-line bg-raised p-2"
              >
                <div class="mb-1 flex flex-wrap items-center gap-2 text-[10px] text-fg-3">
                  <span class="tabular-nums">{{ formatTime(reply.ts) }}</span>
                  <span class="font-mono">{{ reply.peer }}</span>
                  <span v-if="reply.topic" class="font-mono text-accent">{{ reply.topic }}</span>
                  <span>{{ reply.bytes }} 字节</span>
                  <span v-if="reply.note">{{ reply.note }}</span>
                  <span class="ml-auto flex gap-2">
                    <button class="text-accent hover:underline" @click="copy(`t${idx}`, replyText(reply))">
                      {{ copied === `t${idx}` ? '已复制' : '复制文本' }}
                    </button>
                    <button class="text-accent hover:underline" @click="copy(`h${idx}`, replyHex(reply))">
                      {{ copied === `h${idx}` ? '已复制' : '复制 HEX' }}
                    </button>
                  </span>
                </div>
                <pre class="max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-5 text-fg-1">{{ replyText(reply) || '（空内容）' }}</pre>
                <div class="mt-1 break-all font-mono text-[10px] text-fg-3">{{ replyHex(reply) }}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
