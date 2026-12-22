import type { WireEvent } from '@protobench/shared';

/** 估算一条事件占用的字节数（base64 与字符串本身 + 固定开销）。 */
function sizeOf(event: WireEvent): number {
  return (
    200 +
    event.dataB64.length +
    (event.note?.length ?? 0) +
    (event.topic?.length ?? 0) +
    event.peer.length
  );
}

/**
 * 会话级环形日志。
 *
 * 只保留最近 capacity 条、且总量不超过 byteBudget 字节。
 * 只按条数限制是不够的：单条报文最大 1MB，2000 条就能吃掉 2GB。
 *
 * seq 在会话内单调递增，即使旧条目被淘汰也不会回退。
 */
export class RingLog {
  private readonly buffer: WireEvent[] = [];
  private bytes = 0;
  private seq = 0;

  constructor(
    private readonly capacity = 2000,
    private readonly byteBudget = 16 * 1024 * 1024,
  ) {}

  append(partial: Omit<WireEvent, 'seq'>): WireEvent {
    const event: WireEvent = { ...partial, seq: ++this.seq };
    this.buffer.push(event);
    this.bytes += sizeOf(event);
    this.trim();
    return event;
  }

  private trim(): void {
    while (this.buffer.length > this.capacity) {
      this.bytes -= sizeOf(this.buffer.shift()!);
    }
    // 单条超大报文也要能进来，但不能把整块预算撑爆：至少保留最近一条
    while (this.bytes > this.byteBudget && this.buffer.length > 1) {
      this.bytes -= sizeOf(this.buffer.shift()!);
    }
  }

  /**
   * 取 seq 之后的事件（不含边界）。
   *
   * 同时受条数与字节上限约束：客户端 `since: 0` 时不能把整个缓冲一次性推过去。
   */
  since(
    seq: number,
    maxEvents = 500,
    maxBytes = 8 * 1024 * 1024,
  ): WireEvent[] {
    const picked: WireEvent[] = [];
    let bytes = 0;
    // 从新往旧取，保证拿到的是「最近的」那批
    for (let i = this.buffer.length - 1; i >= 0; i--) {
      const event = this.buffer[i]!;
      if (event.seq <= seq) break;
      const size = sizeOf(event);
      if (picked.length >= maxEvents || bytes + size > maxBytes) break;
      picked.push(event);
      bytes += size;
    }
    return picked.reverse();
  }

  all(): WireEvent[] {
    return this.buffer.slice();
  }

  get lastSeq(): number {
    return this.seq;
  }

  /** 当前占用字节数与条数，健康检查用。 */
  get usage(): { events: number; bytes: number } {
    return { events: this.buffer.length, bytes: this.bytes };
  }

  clear(): void {
    this.buffer.length = 0;
    this.bytes = 0;
  }
}
