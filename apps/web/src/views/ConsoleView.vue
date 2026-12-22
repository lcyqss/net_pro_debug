<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import {
  PROTOCOL_LABELS,
  PROTOCOLS,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  decodeTextPayload,
  type ConnInfo,
  type EndpointInfo,
  type Limits,
  type MqttVersionMode,
  type Protocol,
  type RuleSet,
  type S2CMessage,
  type WireEvent,
} from '@protobench/shared';
import AppHeader from '@/components/AppHeader.vue';
import Composer from '@/components/Composer.vue';
import HttpResponder from '@/components/HttpResponder.vue';
import Inspector from '@/components/Inspector.vue';
import MqttComposer from '@/components/MqttComposer.vue';
import MqttTopics from '@/components/MqttTopics.vue';
import RecordingsDialog from '@/components/RecordingsDialog.vue';
import RulesPanel from '@/components/RulesPanel.vue';
import StreamList from '@/components/StreamList.vue';
import StreamToolbar from '@/components/StreamToolbar.vue';
import ReplayView from '@/views/ReplayView.vue';
import { ControlClient, TERMINAL_CLOSE_CODES, type ConnectionStatus } from '@/lib/control';
import { copyText } from '@/lib/format';
import { saveRecording, type StoredRecording } from '@/lib/recordings';

const props = defineProps<{
  sessionId: string;
  publicHost: string;
  limits: Limits;
  projectId: string;
  user?: { id: string; username: string; role: 'admin' | 'user' } | null;
}>();

const emit = defineEmits<{
  'session-expired': [];
}>();

/** 五个协议全部实现。 */
const IMPLEMENTED: Protocol[] = ['udp', 'tcp', 'ws', 'http', 'mqtt'];
const MAX_EVENTS = 2000;

interface ProtoState {
  endpoint: EndpointInfo | null;
  events: WireEvent[];
  conns: ConnInfo[];
  lastSeq: number;
  paused: boolean;
  allocating: boolean;
  /** 仅 WebSocket：客户端消息是否转发给其他客户端。 */
  autoBroadcast: boolean;
  /** 仅 MQTT：允许的协议版本。 */
  mqttVersion: MqttVersionMode;
  /** 仅 MQTT：已有客户端连过，版本已锁定。 */
  mqttLocked: boolean;
  /** 仅 UDP：当前是否以 DTLS（UDP over DTLS 1.2）提供服务。 */
  udpDtls: boolean;
  /** 仅 UDP：服务端是否具备启用 DTLS 的条件。 */
  udpDtlsAvailable: boolean;
  /** 仅 UDP：切换中（禁用开关避免连点）。 */
  udpDtlsSwitching: boolean;
  /** 仅 TCP：当前是否以 TCP over TLS 提供服务。 */
  tcpTls: boolean;
  /** 仅 TCP：服务端是否具备启用 TLS 的条件。 */
  tcpTlsAvailable: boolean;
  /** 仅 TCP：切换中（重绑监听期间禁用开关）。 */
  tcpTlsSwitching: boolean;
  /** 仅 HTTP：当前是否以 HTTPS 提供服务。 */
  httpTls: boolean;
  /** 仅 HTTP：服务端是否具备启用 HTTPS 的条件。 */
  httpTlsAvailable: boolean;
  /** 仅 HTTP：切换中（重绑需要一点时间，期间禁用开关避免连点） */
  httpTlsSwitching: boolean;
  /** 仅 WebSocket：WSS（TLS）开关状态。 */
  wsTls: boolean;
  wsTlsAvailable: boolean;
  wsTlsSwitching: boolean;
  /** 仅 MQTT：MQTTS（TLS）开关状态。 */
  mqttTls: boolean;
  mqttTlsAvailable: boolean;
  mqttTlsSwitching: boolean;
  /** 服务端生效中的自动响应规则。 */
  rules: RuleSet;
  /** 报文流筛选与视图状态（按协议各自保留）。 */
  query: string;
  dirFilter: 'all' | 'in' | 'out' | 'sys';
  view: 'hex' | 'text';
  selectedSeq: number | null;
  /** 自己的协议，方便在回调里定位，避免依赖 active。 */
  protocol: Protocol;
}

function createState(protocol: Protocol): ProtoState {
  return {
    endpoint: null,
    events: [],
    conns: [],
    lastSeq: 0,
    paused: false,
    allocating: false,
    autoBroadcast: true,
    mqttVersion: 'both',
    mqttLocked: false,
    udpDtls: false,
    udpDtlsAvailable: false,
    udpDtlsSwitching: false,
    tcpTls: false,
    tcpTlsAvailable: false,
    tcpTlsSwitching: false,
    httpTls: false,
    httpTlsAvailable: false,
    httpTlsSwitching: false,
    wsTls: false,
    wsTlsAvailable: false,
    wsTlsSwitching: false,
    mqttTls: false,
    mqttTlsAvailable: false,
    mqttTlsSwitching: false,
    rules: { mode: 'off' },
    query: '',
    dirFilter: 'all',
    view: 'hex',
    selectedSeq: null,
    protocol,
  };
}

const states = reactive<Record<Protocol, ProtoState>>({
  udp: createState('udp'),
  tcp: createState('tcp'),
  http: createState('http'),
  ws: createState('ws'),
  mqtt: createState('mqtt'),
});

const active = ref<Protocol>('udp');
const current = computed(() => states[active.value]);
const isImplemented = (protocol: Protocol): boolean => IMPLEMENTED.includes(protocol);

/** 窄屏下的两个抽屉：左栏（端点/连接）与右栏（规则/设置）。 */
const leftOpen = ref(readPanel('left', window.innerWidth >= 1024));
// 1024 起检查器就是常驻栏了，但默认收起，点报文时才展开，避免一开始就挤窄报文区
const rightOpen = ref(readPanel('right', window.innerWidth >= 1280));

/**
 * 窄屏断点（与 Tailwind 的 lg / xl 对齐）。
 * 抽屉在窄屏是浮层、宽屏是常驻栏，所以「关闭按钮 / 遮罩」只在窄屏显示。
 */
const leftQuery = window.matchMedia('(max-width: 1023px)');
const rightQuery = window.matchMedia('(max-width: 1023px)');
const narrowLeft = ref(leftQuery.matches);
const narrowRight = ref(rightQuery.matches);
const syncNarrow = (): void => {
  const wasNarrow = narrowLeft.value;
  narrowLeft.value = leftQuery.matches;
  narrowRight.value = rightQuery.matches;
  // 从桌面宽度缩到窄屏时自动收起两侧抽屉，避免固定定位抽屉直接盖住报文流
  if (!wasNarrow && leftQuery.matches) {
    leftOpen.value = false;
    rightOpen.value = false;
  }
};
leftQuery.addEventListener('change', syncNarrow);
rightQuery.addEventListener('change', syncNarrow);

function closeDrawers(): void {
  if (narrowLeft.value) leftOpen.value = false;
  if (narrowRight.value) rightOpen.value = false;
}

/** 记住面板开合状态；窄屏每次进来都从收起开始，避免挡住内容。 */
function readPanel(key: string, fallback: boolean): boolean {
  if (window.innerWidth < 1024) return false;
  try {
    const saved = localStorage.getItem(`nd.ui.${key}`);
    if (saved === '1') return true;
    if (saved === '0') return false;
  } catch {
    /* 隐私模式忽略 */
  }
  return fallback;
}

function persistPanel(key: string, value: boolean): void {
  try {
    localStorage.setItem(`nd.ui.${key}`, value ? '1' : '0');
  } catch {
    /* 忽略 */
  }
}

watch(leftOpen, (value) => persistPanel('left', value));
watch(rightOpen, (value) => persistPanel('right', value));

/** 窄屏抽屉打开时把焦点移到关闭按钮，关闭后还回顶栏开关，键盘用户不会迷路。 */
const headerRef = ref<{
  focusLeftToggle: () => void;
  focusRightToggle: () => void;
} | null>(null);
const leftCloseBtn = ref<HTMLButtonElement | null>(null);
const rightCloseBtn = ref<HTMLButtonElement | null>(null);

watch(leftOpen, (open, was) => {
  if (!narrowLeft.value) return;
  if (open) {
    void nextTick(() => leftCloseBtn.value?.focus());
  } else if (was) {
    headerRef.value?.focusLeftToggle();
  }
});

watch(rightOpen, (open, was) => {
  if (!narrowRight.value) return;
  if (open) {
    void nextTick(() => rightCloseBtn.value?.focus());
  } else if (was) {
    headerRef.value?.focusRightToggle();
  }
});

/** 传给顶栏，用来在协议标签上显示端点状态。 */
const endpointMap = computed<Partial<Record<Protocol, EndpointInfo | null>>>(() => ({
  udp: states.udp.endpoint,
  tcp: states.tcp.endpoint,
  http: states.http.endpoint,
  ws: states.ws.endpoint,
  mqtt: states.mqtt.endpoint,
}));

const allocatingMap = computed<Partial<Record<Protocol, boolean>>>(() => ({
  udp: states.udp.allocating,
  tcp: states.tcp.allocating,
  http: states.http.allocating,
  ws: states.ws.allocating,
  mqtt: states.mqtt.allocating,
}));
const isConnectionOriented = computed(() => active.value === 'tcp' || active.value === 'ws');
const isHttp = computed(() => active.value === 'http');
const isMqtt = computed(() => active.value === 'mqtt');
const canSend = computed(() => status.value === 'open' && current.value.endpoint !== null);

/** 整个工作区已分配的端点数（五个协议共享同一份配额）。 */
const allocatedEndpoints = computed(
  () => PROTOCOLS.filter((protocol) => states[protocol].endpoint !== null).length,
);
const maxEndpoints = computed(() => props.limits.maxPortsPerUser ?? 5);
/** HTTP 的「连接」是挂起请求，MQTT 的是客户端，用不同文案区分。 */
/** 挂起请求的剩余秒数需要每秒刷新；只在 HTTP 有挂起请求时开定时器。 */
const nowTick = ref(Date.now());
let tickTimer: number | undefined;

function syncTicker(): void {
  const need = isHttp.value && current.value.conns.length > 0;
  if (need && tickTimer === undefined) {
    nowTick.value = Date.now();
    tickTimer = window.setInterval(() => (nowTick.value = Date.now()), 1000);
  } else if (!need && tickTimer !== undefined) {
    window.clearInterval(tickTimer);
    tickTimer = undefined;
  }
}

watch([isHttp, () => current.value.conns.length], syncTicker, { immediate: true });

/** 距离自动回 504 还剩多少秒。 */
function httpRemaining(conn: ConnInfo): number {
  const total = props.limits.httpTimeoutMs ?? 30_000;
  return Math.max(0, Math.ceil((conn.openedAt + total - nowTick.value) / 1000));
}

const connLabel = computed(() =>
  isHttp.value ? '挂起请求' : isMqtt.value ? '在线客户端' : '在线连接',
);
/** MQTT 发布框里做主题提示用。 */
const recentTopics = computed(() =>
  current.value.events
    .map((event) => event.topic)
    .filter((topic): topic is string => typeof topic === 'string' && topic.length > 0)
    .slice(-50)
    .reverse(),
);

const client = new ControlClient();
const status = ref<ConnectionStatus>('connecting');
/* --------------------------- 服务端健康告警 --------------------------- */
const healthWarnings = ref<string[]>([]);
const healthBannerDismissed = ref(false);

async function loadHealthWarnings(): Promise<void> {
  try {
    const response = await fetch('/api/health');
    const data = (await response.json().catch(() => null)) as
      | { ok?: boolean; warnings?: string[] }
      | null;
    if (!response.ok || !data) return;
    healthWarnings.value = Array.isArray(data.warnings) ? data.warnings : [];
  } catch {
    /* 健康检查失败不打断控制台 */
  }
}

const toast = ref('');
let toastTimer: number | undefined;

function showToast(message: string): void {
  toast.value = message;
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (toast.value = ''), 4000);
}

/* ------------------------------------------------------------------ */
/* 日志归并                                                            */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 录制与回放                                                          */
/* ------------------------------------------------------------------ */

const recordingActive = ref(false);
const recordingStartedAt = ref(0);
const recordingCount = ref(0);
const recordingBuffer: WireEvent[] = [];
const recordingsOpen = ref(false);
const replaying = ref<StoredRecording | null>(null);
/** 443 路径 Token 入口令牌（来自 welcome）。 */
const pathToken = ref('');

function appendRecording(events: WireEvent[]): void {
  if (!recordingActive.value || events.length === 0) return;
  for (const event of events) recordingBuffer.push(event);
  recordingCount.value = recordingBuffer.length;
}

function toggleRecording(): void {
  if (!recordingActive.value) {
    recordingBuffer.length = 0;
    recordingCount.value = 0;
    recordingStartedAt.value = Date.now();
    recordingActive.value = true;
    showToast('开始录制：切换协议也会继续记录，停止后保存到本地');
    return;
  }
  recordingActive.value = false;
  const events = recordingBuffer.slice();
  recordingBuffer.length = 0;
  recordingCount.value = 0;
  if (events.length === 0) {
    showToast('本次没有录到报文');
    return;
  }
  const createdAt = recordingStartedAt.value || Date.now();
  let firstTs = events[0]!.ts;
  let lastTs = events[0]!.ts;
  for (const event of events) {
    if (event.ts < firstTs) firstTs = event.ts;
    if (event.ts > lastTs) lastTs = event.ts;
  }
  const recording: StoredRecording = {
    id: `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: `录制 ${new Date(createdAt).toLocaleString('zh-CN', { hour12: false })}`,
    createdAt,
    durationMs: Math.max(0, lastTs - firstTs),
    protocols: [...new Set(events.map((event) => event.protocol))],
    events,
  };
  void saveRecording(recording)
    .then(() => showToast(`已保存录制（${events.length} 条），点击「回放」可查看`))
    .catch((err: unknown) => showToast(err instanceof Error ? err.message : '保存录制失败'));
}

function startReplay(recording: StoredRecording): void {
  recordingsOpen.value = false;
  replaying.value = recording;
}

function mergeEvents(protocol: Protocol, incoming: WireEvent[]): void {
  if (incoming.length === 0) return;
  const state = states[protocol];
  const oldLastSeq = state.lastSeq;

  // 快路径：实时事件和补齐批次都是严格递增的，直接追加即可。
  // 之前每条报文都重建整张 Map 再排序，2000 条满载时白白消耗 CPU。
  let previousSeq =
    state.events.length > 0 ? state.events[state.events.length - 1]!.seq : 0;
  let ascending = true;
  const fresh: WireEvent[] = [];
  for (const event of incoming) {
    if (event.seq <= state.lastSeq) continue;
    if (event.seq <= previousSeq) {
      ascending = false;
      break;
    }
    fresh.push(event);
    previousSeq = event.seq;
  }

  if (ascending) {
    if (fresh.length > 0) {
      for (const event of fresh) state.events.push(event);
      if (state.events.length > MAX_EVENTS) {
        state.events.splice(0, state.events.length - MAX_EVENTS);
      }
      state.lastSeq = Math.max(state.lastSeq, previousSeq);
      appendRecording(fresh);
    }
  } else {
    // 慢路径：真的出现乱序/缺口时才整体去重排序
    const bySeq = new Map<number, WireEvent>();
    for (const event of state.events) bySeq.set(event.seq, event);
    for (const event of incoming) bySeq.set(event.seq, event);
    const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    state.events = merged.slice(-MAX_EVENTS);
    const latest = merged[merged.length - 1];
    if (latest) state.lastSeq = Math.max(state.lastSeq, latest.seq);
    appendRecording(incoming.filter((event) => event.seq > oldLastSeq));
  }

  for (const event of incoming) {
    if (!event.connId) continue;
    const index = state.conns.findIndex((c) => c.connId === event.connId);
    if (index < 0) continue;
    const prev = state.conns[index]!;
    state.conns[index] = {
      ...prev,
      lastSeen: event.ts,
      rxBytes: prev.rxBytes + (event.dir === 'in' ? event.bytes : 0),
      txBytes: prev.txBytes + (event.dir === 'out' ? event.bytes : 0),
    };
  }
}

/* ------------------------------------------------------------------ */
/* 控制通道                                                            */
/* ------------------------------------------------------------------ */

function maybeAlloc(protocol: Protocol): void {
  if (!isImplemented(protocol)) return;
  const state = states[protocol];
  if (state.endpoint || state.allocating) return;
  state.allocating = true;
  // 控制通道还没就绪时 send 会返回 false：必须把标志回滚，
  // 否则 welcome 之后的再次尝试会被这个 true 挡住，界面永远停在「分配中…」
  if (!client.send({ t: 'alloc', protocol })) {
    state.allocating = false;
  }
}

function handleMessage(message: S2CMessage): void {
  switch (message.t) {
    case 'welcome': {
      if (message.pathToken) pathToken.value = message.pathToken;
      for (const protocol of PROTOCOLS) {
        // 连接列表以服务端快照为准（随后会逐条推 conn 事件），
        // 否则刷新后本地的旧连接会和真实状态混在一起
        states[protocol].conns = [];
        // welcome 是服务端给的权威状态：之前的「分配中」都作废，
        // 否则断线期间点过标签会把这个标志卡死
        states[protocol].allocating = false;
        const state = states[protocol];
        const info = message.endpoints[protocol] ?? null;
        // 蓝绿升级后控制通道可能重连到新实例：端点列表以 welcome 为准，
        // 旧实例的端点在新实例不存在时清空本地报文/端点，避免页面停在过期状态。
        const changed = (state.endpoint?.port ?? null) !== (info?.port ?? null);
        if (changed) {
          state.events = [];
          state.lastSeq = 0;
          state.selectedSeq = null;
          clearSearchCache(protocol);
        }
        state.endpoint = info;
      }
      const protocol = active.value;
      client.send({ t: 'log.subscribe', protocol, since: states[protocol].lastSeq });
      maybeAlloc(protocol);
      return;
    }
    case 'endpoint': {
      const state = states[message.protocol];
      state.allocating = false;
      state.endpoint = message.info;
      if (!message.info) {
        state.events = [];
        state.conns = [];
        state.lastSeq = 0;
        clearSearchCache(message.protocol);
      } else {
        showToast(`已分配 ${PROTOCOL_LABELS[message.protocol]} 端口 ${message.info.port}`);
      }
      return;
    }
    case 'event': {
      const state = states[message.protocol];
      if (message.seq <= state.lastSeq) return;
      if (state.paused) return;
      mergeEvents(message.protocol, [message as WireEvent]);
      return;
    }
    case 'log.batch': {
      mergeEvents(message.protocol, message.events);
      return;
    }
    case 'rules': {
      states[message.protocol].rules = message.rules;
      return;
    }
    case 'config': {
      const state = states[message.protocol];
      if (typeof message.config.wsAutoBroadcast === 'boolean') {
        state.autoBroadcast = message.config.wsAutoBroadcast;
      }
      if (message.config.mqttVersion) state.mqttVersion = message.config.mqttVersion;
      if (typeof message.config.mqttLocked === 'boolean') {
        state.mqttLocked = message.config.mqttLocked;
      }
      if (typeof message.config.udpDtls === 'boolean') {
        const changed = states.udp.udpDtls !== message.config.udpDtls;
        states.udp.udpDtls = message.config.udpDtls;
        states.udp.udpDtlsSwitching = false;
        if (changed) showToast(`已切换为 ${message.config.udpDtls ? 'DTLS' : 'UDP'}`);
      }
      if (typeof message.config.udpDtlsAvailable === 'boolean') {
        states.udp.udpDtlsAvailable = message.config.udpDtlsAvailable;
      }
      if (typeof message.config.tcpTls === 'boolean') {
        const changed = states.tcp.tcpTls !== message.config.tcpTls;
        states.tcp.tcpTls = message.config.tcpTls;
        states.tcp.tcpTlsSwitching = false;
        if (changed) showToast(`已切换为 ${message.config.tcpTls ? 'TCP+TLS' : 'TCP'}`);
      }
      if (typeof message.config.tcpTlsAvailable === 'boolean') {
        states.tcp.tcpTlsAvailable = message.config.tcpTlsAvailable;
      }
      if (typeof message.config.httpTls === 'boolean') {
        const changed = states.http.httpTls !== message.config.httpTls;
        states.http.httpTls = message.config.httpTls;
        states.http.httpTlsSwitching = false;
        if (changed) {
          showToast(`已切换为 ${message.config.httpTls ? 'HTTPS' : 'HTTP'}`);
        }
      }
      if (typeof message.config.httpTlsAvailable === 'boolean') {
        states.http.httpTlsAvailable = message.config.httpTlsAvailable;
      }
      if (typeof message.config.wsTls === 'boolean') {
        const changed = states.ws.wsTls !== message.config.wsTls;
        states.ws.wsTls = message.config.wsTls;
        states.ws.wsTlsSwitching = false;
        if (changed) showToast(`已切换为 ${message.config.wsTls ? 'WSS（TLS）' : 'WS'}`);
      }
      if (typeof message.config.wsTlsAvailable === 'boolean') {
        states.ws.wsTlsAvailable = message.config.wsTlsAvailable;
      }
      if (typeof message.config.mqttTls === 'boolean') {
        const changed = states.mqtt.mqttTls !== message.config.mqttTls;
        states.mqtt.mqttTls = message.config.mqttTls;
        states.mqtt.mqttTlsSwitching = false;
        if (changed) showToast(`已切换为 ${message.config.mqttTls ? 'MQTTS（TLS）' : 'MQTT'}`);
      }
      if (typeof message.config.mqttTlsAvailable === 'boolean') {
        states.mqtt.mqttTlsAvailable = message.config.mqttTlsAvailable;
      }
      return;
    }
    case 'conn': {
      const state = states[message.protocol];
      if (message.action === 'open') {
        if (!state.conns.some((c) => c.connId === message.connId)) {
          state.conns = [
            {
              connId: message.connId,
              peer: message.peer,
              openedAt: message.ts,
              lastSeen: message.ts,
              rxBytes: 0,
              txBytes: 0,
              ...(message.note ? { note: message.note } : {}),
            },
            ...state.conns,
          ];
        }
      } else {
        state.conns = state.conns.filter((c) => c.connId !== message.connId);
      }
      return;
    }
    case 'error': {
      showToast(message.message);
      // 只重置出错的那个协议，避免把别的协议的分配状态一起清掉
      const target = message.protocol ?? active.value;
      states[target].allocating = false;
      if (target === 'udp') states.udp.udpDtlsSwitching = false;
      if (target === 'tcp') states.tcp.tcpTlsSwitching = false;
      if (target === 'http') states.http.httpTlsSwitching = false;
      if (target === 'ws') states.ws.wsTlsSwitching = false;
      if (target === 'mqtt') states.mqtt.mqttTlsSwitching = false;
      return;
    }
  }
}

let lastConnectionStatus: ConnectionStatus = 'connecting';
client.onStatus((next) => {
  if (lastConnectionStatus === 'closed' && next === 'open') showToast('控制通道已恢复，报文会自动补齐');
  lastConnectionStatus = next;
  status.value = next;
  // 断线时清掉「分配中」，否则重连后 maybeAlloc 会一直早退，界面卡在「分配中…」
  if (next === 'closed') {
    for (const protocol of PROTOCOLS) states[protocol].allocating = false;
  }
});
client.onMessage(handleMessage);
// 被服务端踢下线（登出 / 禁用 / 改密 / 连接数超限）时，回登录页，
// 否则用户会对着一个永远连不上的控制台发呆
client.onClose((code) => {
  if (!TERMINAL_CLOSE_CODES.has(code)) return;
  showToast(code === 4029 ? '同时打开的窗口过多，请关闭一个再试' : '登录状态已失效，请重新登录');
  emit('session-expired');
});

/* ------------------------------------------------------------------ */
/* 交互                                                                */
/* ------------------------------------------------------------------ */

function selectTab(protocol: Protocol): void {
  if (!isImplemented(protocol)) return;
  active.value = protocol;
  maybeAlloc(protocol);
  client.send({ t: 'log.subscribe', protocol, since: states[protocol].lastSeq });
}

function togglePause(): void {
  const state = current.value;
  state.paused = !state.paused;
  if (!state.paused) {
    client.send({ t: 'log.subscribe', protocol: active.value, since: state.lastSeq });
  }
}

function clearLogs(): void {
  current.value.events = [];
  current.value.selectedSeq = null;
  current.value.lastSeq = 0;
  clearSearchCache(active.value);
}

/* ------------------------------------------------------------------ */
/* 筛选与导出                                                          */
/* ------------------------------------------------------------------ */

/** 每条报文的可搜索文本缓存。seq 是**每个协议各自**从 1 开始，所以键必须带协议前缀。 */
const searchCache = new Map<string, string>();

function clearSearchCache(protocol: Protocol): void {
  const prefix = `${protocol}:`;
  for (const key of searchCache.keys()) {
    if (key.startsWith(prefix)) searchCache.delete(key);
  }
}

function searchableText(event: WireEvent, protocol: Protocol): string {
  const key = `${protocol}:${event.seq}`;
  let cached = searchCache.get(key);
  if (cached !== undefined) return cached;

  const bytes = base64ToBytes(event.dataB64);
  const hex = bytesToHex(bytes);
  cached = [
    event.peer,
    event.topic ?? '',
    event.note ?? '',
    event.http?.method ?? '',
    event.http?.url ?? '',
    event.http?.status !== undefined ? String(event.http.status) : '',
    hex,
    // 同时收录去掉空格的紧凑形式，搜 "a1b2" 也能命中 "A1 B2 C3 D4"
    hex.replace(/\s+/g, ''),
    bytes.length > 0 ? decodeTextPayload(bytes).text : '',
  ]
    .join(' ')
    .toLowerCase();

  if (searchCache.size > 6000) searchCache.clear();
  searchCache.set(key, cached);
  return cached;
}

const filteredEvents = computed<WireEvent[]>(() => {
  const state = current.value;
  const query = state.query.trim().toLowerCase();
  const dir = state.dirFilter;
  if (!query && dir === 'all') return state.events;

  return state.events.filter((event) => {
    if (dir !== 'all' && event.dir !== dir) return false;
    if (!query) return true;
    return searchableText(event, state.protocol).includes(query);
  });
});

/** 检查器里展示的报文：按 seq 从当前协议的缓冲区里取。 */
const selectedEvent = computed<WireEvent | null>(() => {
  const seq = current.value.selectedSeq;
  if (seq === null) return null;
  return current.value.events.find((event) => event.seq === seq) ?? null;
});

function onSelectEvent(seq: number): void {
  current.value.selectedSeq = seq;
  // 窄屏下检查器是抽屉，选中报文后自动弹出
  rightOpen.value = true;
}

function download(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportStream(format: 'jsonl' | 'txt'): void {
  const list = filteredEvents.value;
  if (list.length === 0) {
    showToast('当前筛选结果为空');
    return;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = `${active.value}-${stamp}`;

  if (format === 'jsonl') {
    const lines = list.map((event) => {
      const bytes = base64ToBytes(event.dataB64);
      return JSON.stringify({
        seq: event.seq,
        ts: event.ts,
        time: new Date(event.ts).toISOString(),
        dir: event.dir,
        peer: event.peer,
        connId: event.connId,
        topic: event.topic,
        bytes: event.bytes,
        hex: bytesToHex(bytes),
        text: bytes.length > 0 ? decodeTextPayload(bytes).text : '',
        note: event.note,
        http: event.http,
      });
    });
    download(`${base}.jsonl`, lines.join('\n'), 'application/jsonl');
  } else {
    const lines = list.map((event) => {
      const bytes = base64ToBytes(event.dataB64);
      const dir = event.dir === 'in' ? '收' : event.dir === 'out' ? '发' : '系统';
      const header = [
        `[${new Date(event.ts).toISOString()}]`,
        dir,
        event.peer,
        `${event.bytes} B`,
        event.topic ? `topic=${event.topic}` : '',
        event.note ? `(${event.note})` : '',
      ]
        .filter(Boolean)
        .join(' ');
      const body =
        event.dir === 'sys'
          ? ''
          : bytes.length > 0
            ? `\n    HEX: ${bytesToHex(bytes)}\n    TXT: ${decodeTextPayload(bytes).text}`
            : '\n    （空报文）';
      return header + body;
    });
    download(`${base}.txt`, lines.join('\n\n'), 'text/plain');
  }
  showToast(`已导出 ${list.length} 条`);
}

/* ------------------------------------------------------------------ */
/* 快捷键                                                              */
/* ------------------------------------------------------------------ */

const toolbarRef = ref<{ focusSearch: () => void } | null>(null);

function onGlobalKeydown(event: KeyboardEvent): void {
  const target = event.target;
  const typing =
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLElement && target.isContentEditable);
  if (event.key === '/' && !typing) {
    event.preventDefault();
    toolbarRef.value?.focusSearch();
    return;
  }
  // Esc 收起抽屉（窄屏），和遮罩点击等价
  if (event.key === 'Escape' && ((narrowLeft.value && leftOpen.value) || (narrowRight.value && rightOpen.value))) {
    closeDrawers();
  }
}

function realloc(): void {
  const protocol = active.value;
  client.send({ t: 'release', protocol });
  states[protocol].allocating = false;
  window.setTimeout(() => maybeAlloc(protocol), 300);
}

async function copyAddress(): Promise<void> {
  const endpoint = current.value.endpoint;
  if (!endpoint) return;
  const ok = await copyText(`${props.publicHost}:${endpoint.port}`);
  showToast(ok ? '已复制连接地址' : '复制失败，请手动选择');
}

const pathEntryUrl = computed(() => {
  if (!pathToken.value) return '';
  if (active.value === 'ws') return `wss://${props.publicHost}/s/${pathToken.value}`;
  if (active.value === 'mqtt') return `wss://${props.publicHost}/s/${pathToken.value}/mqtt`;
  return `https://${props.publicHost}/s/${pathToken.value}/`;
});

async function copyPathAddress(): Promise<void> {
  if (!pathEntryUrl.value) return;
  const ok = await copyText(pathEntryUrl.value);
  showToast(ok ? '已复制 443 入口地址' : '复制失败，请手动选择');
}

function onSend(payload: {
  data: Uint8Array;
  target: { connId?: string; broadcast?: boolean };
  binary: boolean;
}): void {
  const ok = client.send({
    t: 'send',
    protocol: active.value,
    dataB64: bytesToBase64(payload.data),
    binary: payload.binary,
    ...payload.target,
  });
  if (!ok) showToast('控制通道未连接，发送失败');
}

function onRespond(payload: {
  reqId: string;
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}): void {
  const ok = client.send({
    t: 'http.respond',
    reqId: payload.reqId,
    status: payload.status,
    headers: payload.headers,
    bodyB64: bytesToBase64(payload.body),
  });
  if (!ok) showToast('控制通道未连接，响应发送失败');
}

function onPublish(payload: {
  topic: string;
  payload: Uint8Array;
  qos: number;
  retain: boolean;
}): void {
  const ok = client.send({
    t: 'send',
    protocol: 'mqtt',
    topic: payload.topic,
    qos: payload.qos,
    retain: payload.retain,
    dataB64: bytesToBase64(payload.payload),
  });
  if (!ok) showToast('控制通道未连接，发布失败');
}

function onApplyRules(rules: RuleSet): void {
  const protocol = active.value;
  const ok = client.send({ t: 'rules', protocol, rules });
  if (!ok) {
    showToast('控制通道未连接，规则未生效');
    return;
  }
  // 乐观更新，避免等服务器回传
  states[protocol].rules = rules;
  showToast(
    rules.mode === 'off'
      ? `已关闭 ${PROTOCOL_LABELS[protocol]} 自动响应`
      : `${PROTOCOL_LABELS[protocol]} 规则已生效`,
  );
}

function closeConn(connId?: string, mode: 'graceful' | 'force' = 'graceful'): void {
  if (!isConnectionOriented.value) {
    client.send({ t: 'close', protocol: active.value, connId });
    return;
  }
  client.send({ t: 'close', protocol: active.value, connId, mode });
}

function toggleAutoBroadcast(): void {
  const state = states.ws;
  const next = !state.autoBroadcast;
  const ok = client.send({
    t: 'config',
    protocol: 'ws',
    config: { wsAutoBroadcast: next },
  });
  if (!ok) {
    showToast('控制通道未连接');
    return;
  }
  state.autoBroadcast = next;
  showToast(next ? '已开启自动转发' : '已关闭自动转发');
}

/** 版本一旦有客户端连过就锁定；本地连接列表非空也视为锁定。 */
const mqttLocked = computed(() => states.mqtt.mqttLocked || states.mqtt.conns.length > 0);

const MQTT_VERSIONS: Array<{ value: MqttVersionMode; label: string; hint: string }> = [
  { value: '3.1.1', label: 'MQTT 3.1.1', hint: '只接受 3.1.1，5.0 客户端会被拒绝' },
  { value: '5.0', label: 'MQTT 5.0', hint: '只接受 5.0，3.x 客户端会被拒绝' },
  { value: 'both', label: '自动识别', hint: '同时接受 3.1 / 3.1.1 / 5.0' },
];

function setMqttVersion(version: MqttVersionMode): void {
  if (mqttLocked.value) return;
  const ok = client.send({ t: 'config', protocol: 'mqtt', config: { mqttVersion: version } });
  if (!ok) {
    showToast('控制通道未连接');
    return;
  }
  // 不乐观更新：等服务端回传最终生效的配置
}

const mqttVersionHint = computed(
  () => MQTT_VERSIONS.find((v) => v.value === states.mqtt.mqttVersion)?.hint ?? '',
);

/** 切换 UDP / DTLS。端口不变，已有 DTLS 会话与明文来源会清空重建。 */
function setUdpDtls(enabled: boolean): void {
  if (!states.udp.udpDtlsAvailable) {
    showToast('服务端未准备好支持 DTLS 的证书，DTLS 不可用');
    return;
  }
  if (states.udp.udpDtlsSwitching) return;
  states.udp.udpDtlsSwitching = true;
  const ok = client.send({ t: 'config', protocol: 'udp', config: { udpDtls: enabled } });
  if (!ok) {
    states.udp.udpDtlsSwitching = false;
    showToast('控制通道未连接');
    return;
  }
  window.setTimeout(() => {
    states.udp.udpDtlsSwitching = false;
  }, 3000);
}

/** 切换 TCP / TCP+TLS。端口不变，服务端会原地重绑监听。 */
function setTcpTls(enabled: boolean): void {
  if (!states.tcp.tcpTlsAvailable) {
    showToast('服务端未准备好证书，TCP+TLS 不可用');
    return;
  }
  if (states.tcp.tcpTlsSwitching) return;
  states.tcp.tcpTlsSwitching = true;
  const ok = client.send({ t: 'config', protocol: 'tcp', config: { tcpTls: enabled } });
  if (!ok) {
    states.tcp.tcpTlsSwitching = false;
    showToast('控制通道未连接');
    return;
  }
  window.setTimeout(() => {
    states.tcp.tcpTlsSwitching = false;
  }, 3000);
}

/** 切换 HTTP / HTTPS。端口不变，服务端会原地重绑监听。 */
function setHttpTls(enabled: boolean): void {
  if (!states.http.httpTlsAvailable) {
    showToast('服务端未准备好证书，HTTPS 不可用');
    return;
  }
  // 重绑需要几十毫秒，期间忽略重复点击：
  // 否则连点两下会「先开再关」，页面停在 HTTPS 而端口其实是明文
  if (states.http.httpTlsSwitching) return;
  states.http.httpTlsSwitching = true;
  const ok = client.send({ t: 'config', protocol: 'http', config: { httpTls: enabled } });
  if (!ok) {
    states.http.httpTlsSwitching = false;
    showToast('控制通道未连接');
    return;
  }
  // 兜底：服务端没回执时也要把开关放开
  window.setTimeout(() => {
    states.http.httpTlsSwitching = false;
  }, 3000);
}

/** 启用 TLS 时地址前面要带对应 scheme。 */
const endpointScheme = computed(() => {
  if (active.value === 'udp' && states.udp.udpDtls) return 'dtls://';
  if (active.value === 'tcp' && states.tcp.tcpTls) return 'tls://';
  if (active.value === 'http' && states.http.httpTls) return 'https://';
  if (active.value === 'ws' && states.ws.wsTls) return 'wss://';
  if (active.value === 'mqtt' && states.mqtt.mqttTls) return 'mqtts://';
  return '';
});

/** 通用 TLS 切换：与服务端回执对齐，期间禁用开关避免连点。 */
function toggleProtocolTls(protocol: 'ws' | 'mqtt', enabled: boolean): void {
  if (protocol === 'ws') {
    if (!states.ws.wsTlsAvailable) {
      showToast('服务端未准备好证书，TLS 不可用');
      return;
    }
    if (states.ws.wsTlsSwitching) return;
    states.ws.wsTlsSwitching = true;
  } else {
    if (!states.mqtt.mqttTlsAvailable) {
      showToast('服务端未准备好证书，TLS 不可用');
      return;
    }
    if (states.mqtt.mqttTlsSwitching) return;
    states.mqtt.mqttTlsSwitching = true;
  }
  const ok =
    protocol === 'ws'
      ? client.send({ t: 'config', protocol: 'ws', config: { wsTls: enabled } })
      : client.send({ t: 'config', protocol: 'mqtt', config: { mqttTls: enabled } });
  if (!ok) {
    if (protocol === 'ws') states.ws.wsTlsSwitching = false;
    else states.mqtt.mqttTlsSwitching = false;
    showToast('控制通道未连接');
    return;
  }
  // 兜底：服务端没回执时也要把开关放开
  window.setTimeout(() => {
    if (protocol === 'ws') states.ws.wsTlsSwitching = false;
    else states.mqtt.mqttTlsSwitching = false;
  }, 3000);
}

function setWsTls(enabled: boolean): void {
  toggleProtocolTls('ws', enabled);
}

function setMqttTls(enabled: boolean): void {
  toggleProtocolTls('mqtt', enabled);
}

const commandHint = computed(() => {
  const endpoint = current.value.endpoint;
  const target = endpoint ? `${props.publicHost} ${endpoint.port}` : `${props.publicHost} <port>`;
  switch (active.value) {
    case 'udp':
      return states.udp.udpDtls
        ? `openssl s_client -dtls1_2 -connect ${target} -quiet`
        : `printf 'aa bb' | nc -u -w1 ${target}`;
    case 'tcp':
      return states.tcp.tcpTls
        ? `printf 'aa bb' | openssl s_client -connect ${target} -quiet`
        : `printf 'aa bb' | nc ${target}`;
    case 'ws':
      return `websocat ${states.ws.wsTls ? 'wss' : 'ws'}://${props.publicHost}:${endpoint?.port ?? '<port>'}`;
    case 'http':
      // 自签证书时 curl 需要 -k，否则会报证书校验失败
      return states.http.httpTls
        ? `curl -kv "https://${props.publicHost}:${endpoint?.port ?? '<port>'}/api/status"`
        : `curl -v "http://${props.publicHost}:${endpoint?.port ?? '<port>'}/api/status"`;
    case 'mqtt':
      return `mosquitto_sub -h ${props.publicHost} -p ${endpoint?.port ?? '<port>'}${states.mqtt.mqttTls ? ' --insecure' : ''} -t 'debug/#' -v`;
    default:
      return '';
  }
});

const protocolHint = computed(() => {
  switch (active.value) {
    case 'udp':
      return [
        '报文按原始字节透传，不做任何改写。',
        'UDP 无连接，来源按最近活跃排序，60 秒空闲后淡出。',
        '默认回给最后一次发来报文的设备。',
        '设置里可原地切换 DTLS（UDP over DTLS 1.2），端口不变，开关会重建会话。',
      ];
    case 'tcp':
      return [
        '不做分帧：每次收到的数据就是一条日志。',
        '已关闭 Nagle，报文即时上送，不会被攒包。',
        '断开默认发 FIN，选「RST」则直接强制断开。',
        '设置里可原地切换 TCP+TLS，端口不变。',
      ];
    case 'ws':
      return [
        '文本帧与二进制帧分别标注。',
        '默认把客户端消息转发给其他客户端（可关闭）。',
        '发送时按 HEX / ASCII 决定二进制帧或文本帧。',
        '设置里可原地切换 WSS（TLS），端口不变。',
      ];
    case 'http':
      return [
        '收到请求后不会自动响应，等你在下方回写。',
        `${Math.round((props.limits.httpTimeoutMs ?? 30_000) / 1000)} 秒内未响应会自动回 504。`,
        '最多同时挂起 20 个请求，设备重试会占满。',
        '请求行、请求头、请求体原样展示，不做改写。',
      ];
    case 'mqtt':
      return [
        '真实的 aedes broker，支持 MQTT 3.1 / 3.1.1 / 5.0。',
        '版本在连接前选择，有客户端连上后锁定，避免中途换协议。',
        '客户端上线、订阅、取消订阅、发布、离线都会记录下来。',
        '支持 QoS 0/1/2 与 retain，payload 二进制安全。',
        '设置里可原地切换 MQTTS（TLS），端口不变。',
      ];
    default:
      return [];
  }
});

let healthTimer: number | undefined;

onMounted(() => {
  client.connect(props.projectId);
  window.addEventListener('keydown', onGlobalKeydown);
  void loadHealthWarnings();
  healthTimer = window.setInterval(() => void loadHealthWarnings(), 60_000);
});
onBeforeUnmount(() => {
  if (tickTimer !== undefined) window.clearInterval(tickTimer);
  if (healthTimer !== undefined) window.clearInterval(healthTimer);
  leftQuery.removeEventListener('change', syncNarrow);
  rightQuery.removeEventListener('change', syncNarrow);
  client.close();
  window.removeEventListener('keydown', onGlobalKeydown);
});
</script>

<template>
  <div class="flex h-full flex-col">
    <AppHeader
      ref="headerRef"
      :active="active"
      :endpoints="endpointMap"
      :allocating="allocatingMap"
      :status="status"
      :left-open="leftOpen"
      :right-open="rightOpen"
      @select="selectTab"
      @toggle-left="leftOpen = !leftOpen"
      @toggle-right="rightOpen = !rightOpen"
    />

    <div
      v-if="healthWarnings.length > 0 && !healthBannerDismissed"
      role="alert"
      data-health-banner
      class="flex shrink-0 items-start gap-2 border-b border-warning/40 bg-warning/10 px-3 py-1.5 text-[12px] text-warning"
    >
      <div class="min-w-0 flex-1">
        <span class="font-semibold">服务端告警：</span>
        <span>{{ healthWarnings.join('；') }}</span>
      </div>
      <button
        type="button"
        class="shrink-0 rounded border border-warning/40 px-1.5 py-0.5 text-[11px] hover:bg-warning/15"
        @click="healthBannerDismissed = true"
      >
        知道了
      </button>
    </div>

    <div
      v-if="status !== 'open'"
      role="status"
      class="flex shrink-0 items-center justify-center border-b border-warning/40 bg-warning/10 px-3 py-1.5 text-[12px] text-warning"
    >
      {{
        status === 'connecting'
          ? '正在连接控制通道…'
          : '控制通道已断开，正在自动重连… 恢复后会按序号自动补齐报文'
      }}
    </div>

    <main class="flex min-h-0 flex-1 gap-3 p-3">
      <!--
        只有左侧导航抽屉带遮罩：它是「进来选一项」的模态面板。
        检查器不能加遮罩 —— 边看报文边切下一条是主要用法，
        遮罩会吃掉第一次点击（先关抽屉再点列表），而且整屏变暗很割裂。
      -->
      <div
        v-if="narrowLeft && leftOpen"
        class="fixed inset-0 z-20 bg-black/40"
        @click="leftOpen = false"
      />

      <!-- 左栏：端点 + 在线连接。窄屏时变成抽屉 -->
      <aside
        id="endpoint-panel"
        aria-label="端点与连接"
        class="z-30 flex w-72 shrink-0 flex-col gap-3 overflow-y-auto max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:w-[85vw] max-lg:max-w-[20rem] max-lg:border-r max-lg:border-line max-lg:bg-raised max-lg:p-3 max-lg:shadow-xl lg:static lg:w-[220px] lg:translate-x-0"
        :class="leftOpen ? 'max-lg:translate-x-0' : 'max-lg:-translate-x-full lg:hidden'"
      >
        <!-- 抽屉模式下必须有关闭入口：顶栏的开关会被抽屉自己盖住 -->
        <div v-if="narrowLeft" class="flex items-center justify-between">
          <span class="text-[11px] uppercase tracking-wider text-fg-3">端点与连接</span>
          <button ref="leftCloseBtn" class="btn-ghost px-2 py-1" @click="leftOpen = false">关闭</button>
        </div>
        <section class="card">
          <h2 class="card-title">连接信息</h2>
          <div class="space-y-3 p-3 text-xs">
            <div>
              <div class="text-fg-3">{{ PROTOCOL_LABELS[active] }} 服务端地址</div>
              <template v-if="current.endpoint">
                <code
                  class="mt-1 block break-all rounded bg-inset px-2 py-1.5 font-mono text-[12px] leading-5 text-accent select-all"
                >
                  {{ endpointScheme }}{{ publicHost }}:{{ current.endpoint.port }}
                </code>
                <div class="mt-1.5 flex items-center gap-3 text-[11px]">
                  <button class="text-accent hover:underline" @click="copyAddress">复制地址</button>
                  <button class="text-fg-3 hover:text-fg-2" @click="realloc">重新分配</button>
                  <span
                    class="ml-auto"
                    :class="allocatedEndpoints >= maxEndpoints ? 'text-warning' : 'text-fg-3'"
                    :title="`每个工作区最多同时分配 ${maxEndpoints} 个端点`"
                  >
                    端点 {{ allocatedEndpoints }}/{{ maxEndpoints }}
                  </span>
                </div>
                <div
                  v-if="pathToken && (active === 'http' || active === 'ws' || active === 'mqtt')"
                  class="mt-2.5 border-t border-line/70 pt-2"
                >
                  <div class="text-[11px] text-fg-3">
                    443 统一入口（{{
                      active === 'mqtt' ? 'MQTT over WebSocket' : active === 'ws' ? 'WSS' : 'HTTP'
                    }}，设备免开放高位端口）
                  </div>
                  <code
                    class="mt-1 block break-all rounded bg-inset px-2 py-1.5 font-mono text-[11px] leading-5 text-accent select-all"
                  >
                    {{ pathEntryUrl }}
                  </code>
                  <button class="mt-1 text-[11px] text-accent hover:underline" @click="copyPathAddress">
                    复制 443 入口地址
                  </button>
                </div>
              </template>
              <div v-else class="mt-1 text-fg-3">
                {{ current.allocating ? '分配中…' : '未分配' }}
                <button v-if="!current.allocating" class="ml-2 text-accent hover:underline" @click="realloc">
                  立即分配
                </button>
              </div>
            </div>

            <details class="rounded-md border border-line bg-inset/60">
              <summary class="cursor-pointer px-2 py-1 text-[11px] text-fg-3 hover:text-fg-2">
                命令行测试
              </summary>
              <div class="break-all px-2 pb-2 font-mono text-[11px] leading-5 text-fg-2">
                {{ commandHint }}
              </div>
            </details>
          </div>
        </section>

        <section class="card">
          <h2 class="card-title flex items-center justify-between">
            <span>{{ connLabel }}（{{ current.conns.length }}）</span>
            <button
              v-if="(isConnectionOriented || isHttp || isMqtt) && current.conns.length > 0"
              class="text-[11px] font-normal normal-case text-danger hover:underline"
              @click="closeConn(undefined, 'graceful')"
            >
              {{ isHttp ? '全部放弃' : '全部断开' }}
            </button>
          </h2>
          <div class="p-2 text-xs">
            <div v-if="current.conns.length === 0" class="px-1 py-2 text-fg-3">
              {{
                isHttp
                  ? '暂无挂起请求。设备发起 HTTP 请求后会在这里等待你响应。'
                  : isConnectionOriented
                    ? '暂无连接。设备连上来后会出现在这里。'
                    : '暂无来源。设备发送报文后会出现在这里。'
              }}
            </div>
            <div
              v-for="conn in current.conns"
              :key="conn.connId"
              class="group flex items-center justify-between gap-2 rounded px-1 py-1.5 hover:bg-inset"
            >
              <div class="min-w-0">
                <div class="truncate font-mono text-fg-2">
                  <span v-if="isConnectionOriented || isHttp || isMqtt" class="mr-1 text-fg-3">{{ conn.connId }}</span>
                  <span v-if="isHttp">{{ conn.note ?? conn.peer }}</span>
                  <span v-else>{{ conn.peer }}</span>
                </div>
                <div class="truncate text-[11px] text-fg-3">
                  <template v-if="isHttp">
                    剩余
                    <span
                      :class="httpRemaining(conn) <= 10 ? 'text-warning' : 'text-fg-2'"
                    >{{ httpRemaining(conn) }}</span>
                    秒 · 超时自动回 504
                  </template>
                  <template v-else>
                    <span v-if="isMqtt && conn.note">{{ conn.note }} · </span>↓{{ conn.rxBytes }} ↑{{ conn.txBytes }}
                  </template>
                </div>
              </div>
              <div class="flex shrink-0 gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                <template v-if="isConnectionOriented">
                  <button class="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-line" title="发送 FIN 优雅断开" @click="closeConn(conn.connId, 'graceful')">
                    FIN
                  </button>
                  <button class="rounded border border-danger/40 px-1.5 py-0.5 text-[10px] text-danger hover:bg-danger/15" title="直接 RST 强制断开" @click="closeConn(conn.connId, 'force')">
                    RST
                  </button>
                </template>
                <template v-else-if="isMqtt">
                  <button class="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-line" title="按规范断开（发 DISCONNECT）" @click="closeConn(conn.connId, 'graceful')">
                    断开
                  </button>
                  <button class="rounded border border-danger/40 px-1.5 py-0.5 text-[10px] text-danger hover:bg-danger/15" title="直接掐断 TCP" @click="closeConn(conn.connId, 'force')">
                    强制
                  </button>
                </template>
                <button
                  v-else-if="isHttp"
                  class="rounded border border-danger/40 px-1.5 py-0.5 text-[10px] text-danger hover:bg-danger/15"
                  title="回 503 放弃该请求"
                  @click="closeConn(conn.connId)"
                >
                  放弃
                </button>
                <button v-else class="rounded border border-line px-1.5 py-0.5 text-[10px] hover:bg-line" @click="closeConn(conn.connId)">
                  移除
                </button>
              </div>
            </div>
          </div>
        </section>

        <MqttTopics
          v-if="active === 'mqtt'"
          :events="states.mqtt.events"
          @select="states.mqtt.query = $event"
        />

        <details class="rounded-lg border border-line bg-raised">
          <summary class="cursor-pointer px-3 py-2 text-[11px] uppercase tracking-wider text-fg-3 hover:text-fg-2">
            提示
          </summary>
          <ul class="list-disc space-y-1 px-3 pb-3 pl-7 text-[12px] leading-5 text-fg-3">
            <li v-for="hint in protocolHint" :key="hint">{{ hint }}</li>
            <li>页面刷新不丢端口，断开 5 分钟内仍保留。</li>
          </ul>
        </details>
      </aside>

      <section
        id="stream-panel"
        class="card flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <StreamToolbar
          ref="toolbarRef"
          :query="current.query"
          :dir="current.dirFilter"
          :view="current.view"
          :paused="current.paused"
          :shown="filteredEvents.length"
          :total="current.events.length"
          :recording="recordingActive"
          :recording-count="recordingCount"
          @update:query="current.query = $event"
          @update:dir="current.dirFilter = $event"
          @update:view="current.view = $event"
          @toggle-pause="togglePause"
          @toggle-record="toggleRecording"
          @open-recordings="recordingsOpen = true"
          @clear="clearLogs"
          @export="exportStream"
        />

        <div class="relative flex min-h-0 flex-1 flex-col">
          <StreamList
            :events="filteredEvents"
            :selected-seq="current.selectedSeq"
            :view="current.view"
            :paused="current.paused"
            :total-count="current.events.length"
            @select="onSelectEvent"
          />
          <!-- 操作提示浮在报文区域顶部，不遮挡左侧端点栏、右侧检查器和下方发送区 -->
          <div
            v-if="toast"
            data-console-toast
            role="status"
            aria-live="polite"
            class="pointer-events-none absolute left-1/2 top-3 z-20 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-md border border-accent/40 bg-raised px-3 py-1.5 text-[12px] font-medium text-fg-1 shadow-lg"
          >
            <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
            <span class="min-w-0 break-words">{{ toast }}</span>
          </div>
        </div>

        <HttpResponder
          v-if="isHttp"
          :pending="current.conns"
          :disabled="!canSend"
          @respond="onRespond"
        />
        <MqttComposer
          v-else-if="isMqtt"
          :topics="recentTopics"
          :disabled="!canSend"
          @publish="onPublish"
        />
        <Composer
          v-else
          :conns="current.conns"
          :disabled="!canSend"
          :protocol="active"
          :default-target="active === 'udp' ? 'last' : 'all'"
          :show-targets="isConnectionOriented"
          @send="onSend"
        />
      </section>

      <!-- 右栏：检查器（规则 / 协议设置）。窄屏时变成覆盖式抽屉 -->
      <aside
        id="inspector-panel"
        aria-label="检查器"
        class="z-30 flex w-80 shrink-0 flex-col gap-3 overflow-y-auto max-lg:fixed max-lg:inset-y-0 max-lg:right-0 max-lg:w-[88vw] max-lg:max-w-[24rem] max-lg:border-l max-lg:border-line max-lg:bg-raised max-lg:p-3 max-lg:shadow-xl lg:static lg:w-[320px] xl:w-[360px]"
        :class="rightOpen ? 'max-lg:translate-x-0' : 'max-lg:translate-x-full lg:hidden'"
      >
        <div class="flex items-center justify-between lg:hidden">
          <span class="text-[11px] uppercase tracking-wider text-fg-3">检查器</span>
          <button ref="rightCloseBtn" class="btn-ghost px-2 py-1" @click="rightOpen = false">关闭</button>
        </div>

        <Inspector
          class="min-h-0 flex-1"
          :event="selectedEvent"
          :show-settings="active === 'udp' || active === 'tcp' || active === 'ws' || active === 'mqtt' || active === 'http'"
          :settings-label="
            active === 'udp'
              ? 'UDP 设置'
              : active === 'tcp'
                ? 'TCP 设置'
                : active === 'ws'
                  ? 'WebSocket 设置'
                  : active === 'mqtt'
                    ? 'MQTT 设置'
                    : 'HTTPS 设置'
          "
          :rules-active="current.rules.mode !== 'off'"
        >
          <template #rules>
            <RulesPanel
              :protocol="active"
              :rules="current.rules"
              :disabled="!canSend"
              @apply="onApplyRules"
            />
          </template>

          <template #settings>
            <div v-if="active === 'udp'" class="space-y-3 p-3 text-xs">
              <label class="flex cursor-pointer items-center justify-between gap-3">
                <span class="text-fg-2">
                  以 DTLS（UDP over DTLS 1.2）提供服务
                  <span class="mt-0.5 block text-[11px] leading-4 text-fg-3">
                    切换后端口不变，地址变成 dtls://；自签证书客户端需要信任或跳过证书校验
                    <span v-if="states.udp.udpDtlsSwitching" class="text-warning">（切换中…）</span>
                  </span>
                </span>
                <button
                  data-udp-dtls-toggle
                  role="switch"
                  :aria-checked="states.udp.udpDtls"
                  aria-label="以 DTLS 提供服务"
                  class="relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                  :class="states.udp.udpDtls ? 'bg-accent' : 'bg-line'"
                  :disabled="!states.udp.udpDtlsAvailable || states.udp.udpDtlsSwitching"
                  @click="setUdpDtls(!states.udp.udpDtls)"
                >
                  <span
                    class="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
                    :class="states.udp.udpDtls ? 'left-4' : 'left-0.5'"
                  />
                </button>
              </label>

              <p v-if="!states.udp.udpDtlsAvailable" class="text-[11px] leading-4 text-warning">
                服务端没有准备好可用于 DTLS 的证书（需要 RSA 或 EC 密钥），暂时只能跑明文 UDP。
              </p>
              <p v-else class="text-[11px] leading-4 text-fg-3">
                切换只影响新收到的报文：已建立的 DTLS 会话与明文来源列表会清空，需要设备重新握手。开启 mTLS 时 DTLS 同样要求客户端证书。
              </p>
            </div>

            <div v-else-if="active === 'tcp'" class="space-y-3 p-3 text-xs">
              <label class="flex cursor-pointer items-center justify-between gap-3">
                <span class="text-fg-2">
                  以 TCP+TLS 提供服务
                  <span class="mt-0.5 block text-[11px] leading-4 text-fg-3">
                    切换后端口不变，地址变成 tls://；自签证书客户端需要忽略证书校验
                    <span v-if="states.tcp.tcpTlsSwitching" class="text-warning">（切换中…）</span>
                  </span>
                </span>
                <button
                  data-tcp-tls-toggle
                  role="switch"
                  :aria-checked="states.tcp.tcpTls"
                  aria-label="以 TCP+TLS 提供服务"
                  class="relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                  :class="states.tcp.tcpTls ? 'bg-accent' : 'bg-line'"
                  :disabled="!states.tcp.tcpTlsAvailable || states.tcp.tcpTlsSwitching"
                  @click="setTcpTls(!states.tcp.tcpTls)"
                >
                  <span
                    class="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
                    :class="states.tcp.tcpTls ? 'left-4' : 'left-0.5'"
                  />
                </button>
              </label>

              <p v-if="!states.tcp.tcpTlsAvailable" class="text-[11px] leading-4 text-warning">
                服务端没有准备好证书，暂时只能跑明文。检查启动日志里的 TLS 相关提示。
              </p>
              <p v-else class="text-[11px] leading-4 text-fg-3">
                切换只影响新连接，已建立的 TCP 连接保持不断。设备发明文过来时，报文流里会出现「TLS 握手失败」提示。
              </p>
            </div>

            <div v-else-if="active === 'ws'" class="space-y-3 p-3 text-xs">
              <label class="flex cursor-pointer items-center justify-between gap-3">
                <span class="text-fg-2">
                  客户端消息转发给其他客户端
                  <span class="mt-0.5 block text-[11px] text-fg-3">
                    打开后，任一客户端发来的消息会自动转给其余在线客户端
                  </span>
                </span>
                <button
                  role="switch"
                  :aria-checked="states.ws.autoBroadcast"
                  aria-label="客户端消息转发给其他客户端"
                  class="relative h-5 w-9 shrink-0 rounded-full transition-colors"
                  :class="states.ws.autoBroadcast ? 'bg-accent' : 'bg-line'"
                  @click="toggleAutoBroadcast"
                >
                  <span
                    class="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
                    :class="states.ws.autoBroadcast ? 'left-4' : 'left-0.5'"
                  />
                </button>
              </label>

              <label class="flex cursor-pointer items-center justify-between gap-3">
                <span class="text-fg-2">
                  以 WSS（TLS）提供服务
                  <span class="mt-0.5 block text-[11px] leading-4 text-fg-3">
                    切换后端口不变，地址变成 wss://；自签证书客户端需要忽略证书校验
                    <span v-if="states.ws.wsTlsSwitching" class="text-warning">（切换中…）</span>
                  </span>
                </span>
                <button
                  data-ws-tls-toggle
                  role="switch"
                  :aria-checked="states.ws.wsTls"
                  aria-label="以 WSS 提供服务"
                  class="relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                  :class="states.ws.wsTls ? 'bg-accent' : 'bg-line'"
                  :disabled="!states.ws.wsTlsAvailable || states.ws.wsTlsSwitching"
                  @click="setWsTls(!states.ws.wsTls)"
                >
                  <span
                    class="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
                    :class="states.ws.wsTls ? 'left-4' : 'left-0.5'"
                  />
                </button>
              </label>

              <p v-if="!states.ws.wsTlsAvailable" class="text-[11px] leading-4 text-warning">
                服务端没有准备好证书，暂时只能跑明文。检查启动日志里的 TLS 相关提示。
              </p>
              <p v-else class="text-[11px] leading-4 text-fg-3">
                切换只影响新连接，已建立的 WebSocket 连接保持不断。设备发明文 ws 过来时，报文流里会出现「WSS 握手失败」提示。
              </p>
            </div>

            <div v-else-if="active === 'http'" class="space-y-3 p-3 text-xs">
              <label class="flex cursor-pointer items-center justify-between gap-3">
                <span class="text-fg-2">
                  以 HTTPS 提供服务
                  <span class="mt-0.5 block text-[11px] leading-4 text-fg-3">
                    切换后端口不变，地址变成 https://；用自签证书时 curl 需要加 -k
                    <span v-if="states.http.httpTlsSwitching" class="text-warning">（切换中…）</span>
                  </span>
                </span>
                <button
                  data-tls-toggle
                  role="switch"
                  :aria-checked="states.http.httpTls"
                  aria-label="以 HTTPS 提供服务"
                  class="relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                  :class="states.http.httpTls ? 'bg-accent' : 'bg-line'"
                  :disabled="!states.http.httpTlsAvailable || states.http.httpTlsSwitching"
                  @click="setHttpTls(!states.http.httpTls)"
                >
                  <span
                    class="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
                    :class="states.http.httpTls ? 'left-4' : 'left-0.5'"
                  />
                </button>
              </label>

              <p v-if="!states.http.httpTlsAvailable" class="text-[11px] leading-4 text-warning">
                服务端没有准备好证书，暂时只能跑明文。检查启动日志里的 TLS 相关提示。
              </p>
              <p v-else class="text-[11px] leading-4 text-fg-3">
                切换只影响新连接，已经建立的连接不受影响。设备发明文过来时，报文流里会出现
                「TLS 握手失败」提示。
              </p>
            </div>

            <div v-else-if="active === 'mqtt'" class="space-y-2 p-3 text-xs">
              <div class="flex items-center justify-between">
                <span class="text-fg-2">协议版本</span>
                <span class="text-[11px]" :class="mqttLocked ? 'text-warning' : 'text-success'">
                  {{ mqttLocked ? '已锁定' : '可修改' }}
                </span>
              </div>
              <div class="flex flex-wrap gap-1">
                <button
                  v-for="option in MQTT_VERSIONS"
                  :key="option.value"
                  class="rounded border px-2 py-1 disabled:cursor-not-allowed disabled:opacity-50"
                  :class="
                    states.mqtt.mqttVersion === option.value
                      ? 'border-accent bg-accent/20 text-accent'
                      : 'border-line text-fg-2 hover:bg-inset'
                  "
                  :disabled="mqttLocked"
                  @click="setMqttVersion(option.value)"
                >
                  {{ option.label }}
                </button>
              </div>
              <p class="text-[11px] leading-4" :class="mqttLocked ? 'text-warning/80' : 'text-fg-3'">
                {{
                  mqttLocked
                    ? '已有客户端连接过，版本不可再切换。需要改用「重新分配」拿一个新端口。'
                    : mqttVersionHint
                }}
              </p>

              <div class="space-y-2 border-t border-line pt-2">
                <label class="flex cursor-pointer items-center justify-between gap-3">
                  <span class="text-fg-2">
                    以 MQTTS（TLS）提供服务
                    <span class="mt-0.5 block text-[11px] leading-4 text-fg-3">
                      切换后端口不变，地址变成 mqtts://；自签证书客户端需要忽略证书校验
                      <span v-if="states.mqtt.mqttTlsSwitching" class="text-warning">（切换中…）</span>
                    </span>
                  </span>
                  <button
                    data-mqtt-tls-toggle
                    role="switch"
                    :aria-checked="states.mqtt.mqttTls"
                    aria-label="以 MQTTS 提供服务"
                    class="relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                    :class="states.mqtt.mqttTls ? 'bg-accent' : 'bg-line'"
                    :disabled="!states.mqtt.mqttTlsAvailable || states.mqtt.mqttTlsSwitching"
                    @click="setMqttTls(!states.mqtt.mqttTls)"
                  >
                    <span
                      class="absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all"
                      :class="states.mqtt.mqttTls ? 'left-4' : 'left-0.5'"
                    />
                  </button>
                </label>
                <p v-if="!states.mqtt.mqttTlsAvailable" class="text-[11px] leading-4 text-warning">
                  服务端没有准备好证书，暂时只能跑明文。检查启动日志里的 TLS 相关提示。
                </p>
                <p v-else class="text-[11px] leading-4 text-fg-3">
                  切换只影响新连接，已连接的客户端保持在线。设备发明文 mqtt 过来时，报文流里会出现「MQTTS 握手失败」提示。
                </p>
              </div>
            </div>
          </template>
        </Inspector>
      </aside>
    </main>

    <RecordingsDialog
      v-if="recordingsOpen"
      @close="recordingsOpen = false"
      @replay="startReplay"
    />
    <ReplayView v-if="replaying" :recording="replaying" @close="replaying = null" />
  </div>
</template>
