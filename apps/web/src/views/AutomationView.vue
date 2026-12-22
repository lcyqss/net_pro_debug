<script setup lang="ts">
import { ref } from 'vue';
import ClientDialog from '@/components/ClientDialog.vue';
import ScenarioDialog from '@/components/ScenarioDialog.vue';

const scenarioOpen = ref(false);
const clientOpen = ref(false);
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <header class="page-header">
      <div class="min-w-0">
        <h1 class="text-base font-semibold text-fg-1">自动化与探测</h1>
        <p class="mt-0.5 text-[12px] text-fg-3">
          用场景脚本验证协议交互，或让 VPS 作为客户端主动探测目标服务；二者也可通过 MCP 由 AI 调用。
        </p>
      </div>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto p-4">
      <div class="mx-auto grid max-w-5xl gap-4 md:grid-cols-2">
        <section class="card flex flex-col">
          <h2 class="card-title">自动化场景</h2>
          <div class="flex flex-1 flex-col gap-3 p-4 text-xs">
            <p class="leading-5 text-fg-3">
              通过 <code class="font-mono text-fg-2">send</code> / <code class="font-mono text-fg-2">wait</code> /
              <code class="font-mono text-fg-2">expect</code> / <code class="font-mono text-fg-2">respond</code>
              顺序执行步骤，验证设备或服务的协议交互并保存为可复用脚本。
            </p>
            <ul class="list-disc space-y-1 pl-4 leading-5 text-fg-3">
              <li>支持五种协议与二进制 / 文本 / HEX 载荷</li>
              <li>步骤失败会返回每一步的校验详情</li>
              <li>账号模式下脚本保存到当前项目，可被 MCP 的 scenario_run 调用</li>
            </ul>
            <div class="mt-auto pt-2">
              <button class="btn-primary px-4 py-2" data-open-scenario @click="scenarioOpen = true">
                打开场景脚本
              </button>
            </div>
          </div>
        </section>

        <section class="card flex flex-col">
          <h2 class="card-title">客户端探测</h2>
          <div class="flex flex-1 flex-col gap-3 p-4 text-xs">
            <p class="leading-5 text-fg-3">
              让平台主动向 HTTP / TCP / UDP / WebSocket / MQTT 目标发起请求，查看状态码、响应头、响应内容以及原始收发报文。
            </p>
            <ul class="list-disc space-y-1 pl-4 leading-5 text-fg-3">
              <li>HTTP 支持方法、请求头、请求体与自签证书</li>
              <li>TCP / WS / MQTT 支持 TLS、发送载荷与等待回复</li>
              <li>结果与报文自动写入当前项目日志；也可保存为预设</li>
              <li>本地目标可用 MCP 的 agent_probe 通过本地 Agent 发起</li>
            </ul>
            <div class="mt-auto pt-2">
              <button class="btn-primary px-4 py-2" data-open-client @click="clientOpen = true">
                打开客户端探测
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>

    <ScenarioDialog v-if="scenarioOpen" @close="scenarioOpen = false" />
    <ClientDialog v-if="clientOpen" @close="clientOpen = false" />
  </div>
</template>
