<script setup lang="ts">
import { ref } from 'vue';
import ChangePasswordDialog from '@/components/ChangePasswordDialog.vue';
import NotificationDialog from '@/components/NotificationDialog.vue';
import type { ThemeMode } from '@/lib/theme';

defineProps<{
  theme: ThemeMode;
  authMode: 'password' | 'accounts' | 'both';
  user: { id: string; username: string; role: 'admin' | 'user' } | null;
  canUseNotifications: boolean;
  canChangePassword: boolean;
}>();

const emit = defineEmits<{
  'update:theme': [ThemeMode];
  'open-help': [];
}>();

const securityOpen = ref(false);
const notificationsOpen = ref(false);

const themeOptions: Array<{ value: ThemeMode; label: string; hint: string }> = [
  { value: 'system', label: '跟随系统', hint: '自动匹配操作系统深浅色' },
  { value: 'light', label: '浅色', hint: '明亮清爽，适合白天与投屏' },
  { value: 'dark', label: '深色', hint: '低亮度专业网络工作台' },
];
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <header class="page-header">
      <div class="min-w-0">
        <h1 class="text-base font-semibold text-fg-1">设置与帮助</h1>
        <p class="mt-0.5 text-[12px] text-fg-3">外观主题、账号安全、通知与使用说明。</p>
      </div>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto p-4">
      <div class="mx-auto max-w-4xl space-y-4">
        <section class="card">
          <h2 class="card-title">外观主题</h2>
          <div class="grid gap-3 p-4 sm:grid-cols-3">
            <button
              v-for="option in themeOptions"
              :key="option.value"
              class="rounded-lg border p-3 text-left transition-colors"
              :class="
                theme === option.value
                  ? 'border-accent bg-accent/10'
                  : 'border-line bg-inset/40 hover:border-fg-3/40 hover:bg-inset'
              "
              @click="emit('update:theme', option.value)"
            >
              <div class="flex items-center gap-2 text-[13px] font-medium" :class="theme === option.value ? 'text-accent' : 'text-fg-1'">
                <span
                  class="h-3 w-3 rounded-full border"
                  :class="theme === option.value ? 'border-accent bg-accent' : 'border-fg-3'"
                />
                {{ option.label }}
              </div>
              <div class="mt-1 text-[11px] leading-4 text-fg-3">{{ option.hint }}</div>
            </button>
          </div>
        </section>

        <div class="grid gap-4 md:grid-cols-2">
          <section class="card">
            <h2 class="card-title">账号与安全</h2>
            <div class="space-y-10 p-4 text-xs">
              <div v-if="user" class="space-y-2">
                <div class="flex items-center justify-between">
                  <span class="text-fg-3">当前账号</span>
                  <span class="font-mono text-fg-1">{{ user.username }}</span>
                </div>
                <div class="flex items-center justify-between">
                  <span class="text-fg-3">角色</span>
                  <span class="text-fg-1">{{ user.role === 'admin' ? '管理员' : '普通用户' }}</span>
                </div>
                <div class="flex items-center justify-between">
                  <span class="text-fg-3">认证模式</span>
                  <span class="font-mono text-fg-1">{{ authMode }}</span>
                </div>
              </div>
              <p v-else class="leading-5 text-fg-3">
                当前是单口令模式；修改密码 / API 令牌 / 设备管理需要在账号模式下使用。
              </p>
              <button
                v-if="canChangePassword"
                class="btn-ghost px-3 py-1.5 text-xs"
                data-security-settings
                @click="securityOpen = true"
              >
                修改密码、TOTP 与登录设备
              </button>
            </div>
          </section>

          <section class="card">
            <h2 class="card-title">通知与教程</h2>
            <div class="space-y-10 p-4 text-xs">
              <div class="space-y-3">
                <p class="leading-5 text-fg-3">
                  设备上下线或报文命中关键字时向 Webhook 发送 POST JSON，可配置 HMAC 签名密钥。
                </p>
                <button
                  class="btn-ghost px-3 py-1.5 text-xs disabled:opacity-40"
                  :disabled="!canUseNotifications"
                  data-notifications-settings
                  @click="notificationsOpen = true"
                >
                  {{ canUseNotifications ? '配置 Webhook 通知' : '通知需要账号模式' }}
                </button>
              </div>
              <div class="space-y-3 border-t border-line pt-3">
                <p class="leading-5 text-fg-3">
                  查看五种协议调试方法、433/443 入口、命令行示例与 MCP 接入说明。
                </p>
                <button class="btn-ghost px-3 py-1.5 text-xs" data-settings-help @click="emit('open-help')">
                  打开使用教程
                </button>
              </div>
            </div>
          </section>
        </div>

        <section class="card p-4 text-[11px] leading-5 text-fg-3">
          <span class="font-medium text-fg-2">关于：</span>
          协议调试工作台 v0.2 · UDP / TCP / HTTP / WebSocket / MQTT · TLS / DTLS / mTLS · MCP + 本地 Agent 对照调试
        </section>
      </div>
    </div>

    <ChangePasswordDialog v-if="securityOpen" @close="securityOpen = false" />
    <NotificationDialog v-if="notificationsOpen" @close="notificationsOpen = false" />
  </div>
</template>
