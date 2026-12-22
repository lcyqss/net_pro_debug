/**
 * 令牌桶限流。
 *
 * 用于保护控制通道和浏览器：设备一旦刷包，事件流会瞬间打爆 WebSocket，
 * 页面直接卡死。宁可丢报文也不能把调试台拖垮，丢了多少条会记在日志里。
 */
interface BucketState {
  tokens: number;
  last: number;
  dropped: number;
}

export class FloodGuard {
  private readonly states = new Map<string, BucketState>();

  constructor(
    /** 每秒允许的报文数，同时也是桶容量（允许一秒的突发）。 */
    private readonly perSecond: number,
    /** 发生丢弃时的回调，用于写系统日志。 */
    private readonly onDrop?: (key: string, totalDropped: number) => void,
  ) {}

  /** 取一个令牌；false 表示应当丢弃这条报文。 */
  allow(key: string): boolean {
    const now = Date.now();
    let state = this.states.get(key);
    if (!state) {
      state = { tokens: this.perSecond, last: now, dropped: 0 };
      this.states.set(key, state);
    }

    const elapsed = (now - state.last) / 1000;
    if (elapsed > 0) {
      state.tokens = Math.min(this.perSecond, state.tokens + elapsed * this.perSecond);
      state.last = now;
    }

    if (state.tokens >= 1) {
      state.tokens -= 1;
      return true;
    }

    state.dropped++;
    // 只在第一次和每 100 条时提醒，避免日志本身被刷爆
    if (state.dropped === 1 || state.dropped % 100 === 0) {
      this.onDrop?.(key, state.dropped);
    }
    return false;
  }

  /** 连接断开后清理状态，避免 Map 无限增长。 */
  forget(key: string): void {
    this.states.delete(key);
  }

  get size(): number {
    return this.states.size;
  }
}
