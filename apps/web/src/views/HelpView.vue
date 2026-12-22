<script setup lang="ts">
import { computed, ref } from 'vue';
import { PROTOCOLS, PROTOCOL_LABELS, type Protocol } from '@protobench/shared';
import { copyText } from '@/lib/format';

const props = defineProps<{ publicHost: string }>();
const emit = defineEmits<{ back: [] }>();

const active = ref<Protocol>('udp');
const copied = ref('');

interface Guide {
  intro: string;
  steps: string[];
  commands: Array<{ label: string; cmd: string }>;
  tips: string[];
}

const host = computed(() => props.publicHost || '<服务器地址>');

const guides = computed<Record<Protocol, Guide>>(() => ({
  udp: {
    intro: 'UDP 是无连接协议，设备只要把数据发到分配到的端口即可，不需要先握手。',
    steps: [
      '在控制台切到 UDP 标签，等待页面自动分配端口（左侧会显示 udp://地址:端口）。',
      '让设备或测试命令向这个端口发送数据，报文会实时出现在报文流。',
      '在下方发送框填入 HEX 或文本，选择目标「最近来源」或某个具体来源后发送。',
    ],
    commands: [
      {
        label: '发送一条报文',
        cmd: `printf '\\x68\\x06\\x00\\x0a' | nc -u -w1 ${host.value} <port>`,
      },
      {
        label: '监听回包（先发一条让服务端记住来源）',
        cmd: `nc -u -l -p 9000`,
      },
    ],
    tips: [
      'UDP 不保证送达，回包源端口与设备发送的目标端口一致。',
      '来源按最近活跃排序，60 秒无活动会自动从在线来源中移除。',
      '默认回复给最后一次发来报文的来源，也可以定向到指定来源或广播全部。',
      '设置里可原地切换 DTLS（UDP over DTLS 1.2，地址变为 dtls://），端口不变。',
    ],
  },
  tcp: {
    intro: 'TCP 端点本质是一个监听服务端，设备主动连上来后双方可以任意收发字节流。',
    steps: [
      '切到 TCP 标签，页面会分配 tcp://地址:端口。',
      '让设备或 nc / 调试工具连接该地址，左侧「在线连接」会出现这条连接。',
      '每次收到数据都会作为一条独立日志展示，不会按行切包；在发送框选择目标连接或全部后发送。',
    ],
    commands: [
      { label: '连接并发送一段文本', cmd: `printf 'hello\\n' | nc ${host.value} <port>` },
      { label: '交互式连接', cmd: `nc ${host.value} <port>` },
    ],
    tips: [
      '不做隐式分帧：一次 data 事件就是一条日志，原样透传、不补换行。',
      '页面支持「FIN 优雅断开」与「RST 强制断开」两种断开方式。',
      '已关闭 Nagle，报文即时上送，适合低延迟联调。',
      '设置里可原地切换 TCP+TLS（tls://），端口不变，已建立的连接不受影响。',
    ],
  },
  ws: {
    intro: 'WebSocket 端点可以同时接入多个客户端，默认会把任一客户端消息转发给其它客户端。',
    steps: [
      '切到 WebSocket 标签并分配端口，得到 ws://地址:端口（开启 TLS 后为 wss://）。',
      '客户端直接连接根路径即可，不需要额外路径。',
      '客户端消息会在报文流里标出文本帧 / 二进制帧；发送时按 HEX 或文本决定帧类型。',
    ],
    commands: [
      { label: '连接并发送文本', cmd: `websocat ws://${host.value}:<port>` },
      { label: '用 Node 发送一条消息', cmd: `node -e "const ws=new WebSocket('ws://${host.value}:<port>');ws.onopen=()=>ws.send('hello')"` },
    ],
    tips: [
      '检查器「设置」里可以关闭/开启「客户端消息转发给其他客户端」。',
      '发送默认广播给全部在线客户端，也可以定向到某一条连接。',
      '开启 WSS 后端口不变，自签证书客户端需要忽略证书校验。',
    ],
  },
  http: {
    intro: 'HTTP 端点收到请求后会先「挂起」，等你设置状态码、响应头与响应体后再回给设备。',
    steps: [
      '切到 HTTP 标签分配端口，设备请求 http://地址:端口/任意路径。',
      '左侧「挂起请求」会出现这条请求，并显示距自动 504 的剩余秒数。',
      '在下方选择请求、填写状态码和 Content-Type 与响应体，点击「发送响应」。',
    ],
    commands: [
      { label: '发起一个 GET 请求', cmd: `curl -v "http://${host.value}:<port>/api/status"` },
      { label: '发起一个 POST JSON 请求', cmd: `curl -v -X POST -H 'Content-Type: application/json' -d '{"a":1}' "http://${host.value}:<port>/api/data"` },
      { label: 'HTTPS（自签证书加 -k）', cmd: `curl -kv "https://${host.value}:<port>/api/status"` },
    ],
    tips: [
      '默认 30 秒内未响应自动回 504，可用环境变量 HTTP_REQUEST_TIMEOUT 调整。',
      '单会话最多同时挂起 20 个请求；请求头、请求体、响应内容都原样展示，不改写。',
      '检查器「HTTPS」标签可一键切到 HTTPS，端口不变；首次启动会自动生成自签证书。',
      '也可以在「规则」里配置自动响应，设备请求会立刻拿到预设的状态码与内容。',
    ],
  },
  mqtt: {
    intro: 'MQTT 端点是一个真实的 aedes broker，支持 MQTT 3.1 / 3.1.1 / 5.0 与 QoS 0/1/2、retain。',
    steps: [
      '切到 MQTT 标签，分配端口后在「设置」里选择允许的协议版本（连接过客户端后会锁定）。',
      '让设备或 mosquitto 客户端连接 mqtt://地址:端口（开启 TLS 后为 mqtts://）。',
      '订阅与发布都会记录：报文流显示主题、QoS 与 payload，下方发布框可指定主题、QoS、retain。',
    ],
    commands: [
      { label: '订阅所有 debug 主题', cmd: `mosquitto_sub -h ${host.value} -p <port> -t 'debug/#' -v` },
      { label: '发布一条消息', cmd: `mosquitto_pub -h ${host.value} -p <port> -t 'debug/topic' -m 'hello'` },
      { label: '使用 MQTT 5', cmd: `mosquitto_pub -V mqttv5 -h ${host.value} -p <port> -t 'debug/topic' -m 'hello'` },
    ],
    tips: [
      '每个端点独立起一个 broker，多个客户端可以互相收发，天然广播。',
      '协议版本在连接前可选 3.1.1 / 5.0 / 自动识别；有客户端连过即锁定，需要改版本请重新分配端口。',
      '开启 MQTTS 后端口不变，自签证书客户端需要跳过证书校验（或配置 CA）。',
    ],
  },
}));

const guide = computed(() => guides.value[active.value]);

async function copy(label: string, text: string): Promise<void> {
  const ok = await copyText(text);
  if (!ok) return;
  copied.value = label;
  window.setTimeout(() => {
    if (copied.value === label) copied.value = '';
  }, 1500);
}
</script>

<template>
  <div class="flex h-full flex-col">
    <header class="flex h-12 shrink-0 items-center gap-4 border-b border-line bg-raised px-4">
      <span class="text-sm font-semibold text-fg-1">使用教程</span>
      <span class="hidden text-xs text-fg-3 sm:inline">当前服务器：{{ publicHost }}</span>
      <button class="btn-ghost ml-auto px-2 py-1" @click="emit('back')">返回工作台</button>
    </header>

    <main class="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
      <section class="card">
        <h2 class="card-title">三步开始调试</h2>
        <ol class="list-decimal space-y-1.5 px-6 py-3 text-xs leading-5 text-fg-2">
          <li>在控制台顶部选择协议，页面会自动为该工作区分配一个公网端口（左侧卡片显示完整地址）。</li>
          <li>让设备向这个地址发报文，接收、发送与系统事件会实时出现在中间报文流，可按关键字与方向筛选或导出。</li>
          <li>需要回包时在下方发送框回复；选择一条报文可在右侧检查器查看十六进制、文本、HTTP 头等详情。</li>
        </ol>
      </section>

      <section class="card">
        <div class="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5" role="tablist" aria-label="协议教程">
          <button
            v-for="protocol in PROTOCOLS"
            :key="protocol"
            role="tab"
            :aria-selected="active === protocol"
            class="rounded-md px-3 py-1 text-[12px]"
            :class="active === protocol ? 'bg-accent/10 text-accent' : 'text-fg-2 hover:bg-inset'"
            @click="active = protocol"
          >
            {{ PROTOCOL_LABELS[protocol] }}
          </button>
        </div>

        <div class="space-y-4 p-4 text-xs leading-5">
          <p class="text-fg-2">{{ guide.intro }}</p>

          <div>
            <h3 class="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-3">操作步骤</h3>
            <ol class="list-decimal space-y-1 pl-5 text-fg-2">
              <li v-for="step in guide.steps" :key="step">{{ step }}</li>
            </ol>
          </div>

          <div>
            <h3 class="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-3">命令行示例</h3>
            <div class="space-y-2">
              <div v-for="item in guide.commands" :key="item.label" class="rounded-md border border-line bg-inset/60">
                <div class="flex items-center justify-between border-b border-line/60 px-2.5 py-1.5">
                  <span class="text-[11px] text-fg-3">{{ item.label }}</span>
                  <button
                    class="text-[11px] text-accent hover:underline"
                    @click="copy(item.label, item.cmd)"
                  >
                    {{ copied === item.label ? '已复制' : '复制' }}
                  </button>
                </div>
                <code class="block break-all px-2.5 py-2 font-mono text-[12px] text-fg-2">{{ item.cmd }}</code>
              </div>
            </div>
            <p class="mt-1.5 text-[11px] text-fg-3">把 <code>&lt;port&gt;</code> 替换成左侧卡片里实际分配的端口。</p>
          </div>

          <div>
            <h3 class="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-3">提示</h3>
            <ul class="list-disc space-y-1 pl-5 text-fg-2">
              <li v-for="tip in guide.tips" :key="tip">{{ tip }}</li>
            </ul>
          </div>
        </div>
      </section>

      <section class="card">
        <h2 class="card-title">常见问题</h2>
        <div class="space-y-2.5 p-4 text-xs leading-5 text-fg-2">
          <div>
            <div class="text-fg-1">刷新页面端口会变吗？</div>
            <div class="text-fg-3">不会。端口按工作区保留；关闭页面后端口还会保留一段时间，重新打开会继续使用同一套端口与规则。</div>
          </div>
          <div>
            <div class="text-fg-1">规则为什么要放在服务端？</div>
            <div class="text-fg-3">自动响应、循环响应、回声都在服务端执行，关掉浏览器或断开控制通道依然生效；账号模式下规则会持久化，重启服务后也会恢复。</div>
          </div>
          <div>
            <div class="text-fg-1">为什么页面上的报文不会丢？</div>
            <div class="text-fg-3">服务端为每个协议保留最近一段环形日志，断线重连后会按序号自动补齐；报文流最多在前端展示最近 2000 条。</div>
          </div>
          <div>
            <div class="text-fg-1">HTTPS / WSS / MQTTS 的证书怎么处理？</div>
            <div class="text-fg-3">调试端点默认使用服务端自动生成的自签证书，客户端需要加 -k 或忽略证书校验；也可以在服务器上配置正式证书后重启。</div>
          </div>
        </div>
      </section>
    </main>
  </div>
</template>
