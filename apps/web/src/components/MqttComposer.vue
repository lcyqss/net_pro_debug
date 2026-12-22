<script setup lang="ts">
import { computed, ref } from 'vue';
import { hexToBytes, textToBytes } from '@protobench/shared';

const props = defineProps<{
  disabled: boolean;
  /** 最近出现过的主题，用作输入提示。 */
  topics: string[];
}>();

const emit = defineEmits<{
  publish: [{ topic: string; payload: Uint8Array; qos: number; retain: boolean }];
}>();

const topic = ref('debug/topic');
const payload = ref('hello');
const format = ref<'text' | 'hex'>('text');
const qos = ref(0);
const retain = ref(false);
const error = ref('');

const canPublish = computed(() => !props.disabled && topic.value.trim().length > 0);
const uniqueTopics = computed(() => [...new Set(props.topics.filter(Boolean))].slice(0, 20));

function submit(): void {
  error.value = '';
  if (!topic.value.trim()) {
    error.value = '主题不能为空';
    return;
  }

  let bytes: Uint8Array;
  try {
    bytes = format.value === 'hex' ? hexToBytes(payload.value) : textToBytes(payload.value);
  } catch (err) {
    error.value = err instanceof Error ? err.message : 'Payload 格式错误';
    return;
  }

  emit('publish', {
    topic: topic.value.trim(),
    payload: bytes,
    qos: qos.value,
    retain: retain.value,
  });
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    submit();
  }
}
</script>

<template>
  <div class="border-t border-line px-3 py-2">
    <div class="flex flex-wrap items-center gap-2 text-xs">
      <span class="text-fg-3">主题</span>
      <input
        v-model="topic"
        list="mqtt-topics"
        class="min-w-[220px] flex-1 rounded border border-line bg-base px-2 py-1 font-mono text-fg-1"
        placeholder="例如：device/1/status"
        :disabled="disabled"
        @keydown="onKeydown"
      />
      <datalist id="mqtt-topics">
        <option v-for="item in uniqueTopics" :key="item" :value="item" />
      </datalist>

      <span class="text-fg-3">QoS</span>
      <select
        v-model.number="qos"
        class="rounded border border-line bg-base px-2 py-1 text-fg-2"
        :disabled="disabled"
      >
        <option :value="0">0</option>
        <option :value="1">1</option>
        <option :value="2">2</option>
      </select>

      <label class="flex cursor-pointer items-center gap-1 text-fg-2">
        <input v-model="retain" type="checkbox" :disabled="disabled" />
        retain
      </label>

      <div class="ml-auto flex overflow-hidden rounded border border-line">
        <button
          class="px-2 py-1"
          :class="format === 'text' ? 'bg-accent text-on-accent' : 'text-fg-2 hover:bg-inset'"
          @click="format = 'text'"
        >
          文本
        </button>
        <button
          class="px-2 py-1"
          :class="format === 'hex' ? 'bg-accent text-on-accent' : 'text-fg-2 hover:bg-inset'"
          @click="format = 'hex'"
        >
          HEX
        </button>
      </div>
    </div>

    <div class="mt-2 flex gap-2">
      <textarea
        v-model="payload"
        rows="2"
        class="field flex-1 resize-y font-mono text-xs"
        :placeholder="format === 'hex' ? 'Payload HEX，例如：01 02 03' : 'Payload 文本'"
        :disabled="disabled"
        @keydown="onKeydown"
      />
      <button class="btn-primary self-end" :disabled="!canPublish" @click="submit">发布</button>
    </div>

    <p v-if="error" class="mt-1 text-xs text-danger">{{ error }}</p>
  </div>
</template>
