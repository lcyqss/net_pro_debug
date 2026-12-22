<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { WireEvent } from '@protobench/shared';
import StreamRow from './StreamRow.vue';

const ROW_HEIGHT = 48;
/** 上下各多渲染几行，滚动时不会露白。 */
const OVERSCAN = 10;

const props = defineProps<{
  events: WireEvent[];
  selectedSeq: number | null;
  view: 'hex' | 'text';
  paused: boolean;
  /** 未经过筛选的总数，用来区分「本来就没有报文」和「筛选后没有」。 */
  totalCount: number;
}>();

const emit = defineEmits<{ select: [number] }>();

const viewport = ref<HTMLElement | null>(null);
const scrollTop = ref(0);
const viewportHeight = ref(600);
/** 是否贴着底部：贴着就跟新，滚上去了就别抢用户的滚动位置。 */
const stick = ref(true);

const totalHeight = computed(() => props.events.length * ROW_HEIGHT);
const startIndex = computed(() =>
  Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN),
);
const endIndex = computed(() =>
  Math.min(
    props.events.length,
    Math.ceil((scrollTop.value + viewportHeight.value) / ROW_HEIGHT) + OVERSCAN,
  ),
);
const visible = computed(() => props.events.slice(startIndex.value, endIndex.value));
const offsetY = computed(() => startIndex.value * ROW_HEIGHT);

function onScroll(): void {
  const el = viewport.value;
  if (!el) return;
  scrollTop.value = el.scrollTop;
  stick.value = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
}

function scrollToBottom(): void {
  const el = viewport.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
  stick.value = true;
}

// 新报文到达：只有贴着底部时才自动跟随。
// 注意要盯「最后一条的 seq」而不是 length —— 缓冲到上限后长度不再变化，
// 用 length 会导致满 2000 条之后列表再也不跟新。
watch(
  () => (props.events.length > 0 ? props.events[props.events.length - 1]!.seq : 0),
  async () => {
    if (!stick.value || props.paused) return;
    await nextTick();
    scrollToBottom();
  },
);

// 筛选后行数变少，把滚动位置收回到合法范围
watch(
  () => props.events,
  () => {
    const el = viewport.value;
    if (!el) return;
    const maxTop = Math.max(0, totalHeight.value - el.clientHeight);
    if (el.scrollTop > maxTop) {
      el.scrollTop = maxTop;
      scrollTop.value = maxTop;
    }
  },
);

let observer: ResizeObserver | null = null;

onMounted(() => {
  const el = viewport.value;
  if (!el) return;
  viewportHeight.value = el.clientHeight;
  observer = new ResizeObserver(() => {
    viewportHeight.value = el.clientHeight;
  });
  observer.observe(el);
});

onBeforeUnmount(() => observer?.disconnect());

defineExpose({ scrollToBottom });
</script>

<template>
  <div class="relative min-h-0 flex-1">
    <div ref="viewport" class="h-full overflow-y-auto" @scroll="onScroll">
      <div
        v-if="events.length === 0"
        class="grid h-full place-items-center px-6 text-center text-[12px] leading-6 text-fg-3"
      >
        <div v-if="totalCount > 0">
          <div class="mb-1 text-fg-2">没有匹配的报文</div>
          <div>试试换个关键字，或把方向筛选切回「全部」</div>
        </div>
        <div v-else>
          <div class="mb-1 text-fg-2">暂无报文</div>
          <div>让设备向左侧地址发送数据，或在下方的发送框里发一条</div>
        </div>
      </div>

      <div v-else :style="{ height: `${totalHeight}px`, position: 'relative' }">
        <div :style="{ transform: `translateY(${offsetY}px)` }">
          <StreamRow
            v-for="event in visible"
            :key="event.seq"
            :event="event"
            :selected="event.seq === selectedSeq"
            :view="view"
            @select="emit('select', event.seq)"
          />
        </div>
      </div>
    </div>

    <button
      v-if="!stick && events.length > 0"
      class="absolute bottom-3 right-4 rounded-full border border-line bg-raised px-3 py-1 text-[12px] text-fg-2 shadow-lg hover:text-fg-1"
      @click="scrollToBottom"
    >
      ↓ 跳到最新
    </button>
  </div>
</template>
