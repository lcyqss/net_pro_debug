import type { ConnEvent, WireEvent } from '@protobench/shared';

export interface EventEnvelope {
  sessionId: string;
  event: WireEvent;
}

export interface ConnEnvelope {
  sessionId: string;
  conn: ConnEvent;
}

/**
 * 进程内事件总线。
 *
 * 所有协议引擎只往这里抛「归一化事件」，控制层订阅后按 sessionId 路由到对应的
 * WebSocket。这一层刻意保持极薄：将来要横向扩展，把 emit/on 换成 Redis pub/sub 即可，
 * 引擎代码不用动。
 */
export class Bus {
  private readonly handlers = new Map<string, Set<(payload: unknown) => void>>();

  on<T>(channel: string, handler: (payload: T) => void): () => void {
    let set = this.handlers.get(channel);
    if (!set) {
      set = new Set();
      this.handlers.set(channel, set);
    }
    set.add(handler as (payload: unknown) => void);
    return () => {
      set!.delete(handler as (payload: unknown) => void);
    };
  }

  emit<T>(channel: string, payload: T): void {
    const set = this.handlers.get(channel);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(payload);
      } catch {
        // 单个订阅者失败不得影响其他订阅者，也不得影响引擎收包。
      }
    }
  }
}

export const CH_EVENT = 'event';
export const CH_CONN = 'conn';
