import type { EndpointInfo, Protocol, RuleSet } from '@protobench/shared';
import { RingLog } from './ringLog.js';

/** 一个浏览器会话的内存态。所有端点、规则、日志都挂在这里。 */
export class Workspace {
  readonly createdAt: number = Date.now();
  lastSeen: number = Date.now();
  /** 路径 Token 入口（443 统一入口）的不可猜测令牌，由管理器生成或持久化读取。 */
  pathToken = '';

  /** 已分配的端点，按协议索引。 */
  readonly endpoints = new Map<Protocol, EndpointInfo>();

  private readonly ruleSets = new Map<Protocol, RuleSet>();
  private readonly logs = new Map<Protocol, RingLog>();

  constructor(
    readonly id: string,
    /** 建立会话的客户端 IP，用于单 IP 配额。 */
    readonly ip: string,
    /** 归属用户；单口令模式下为 null。 */
    readonly userId: string | null,
    private readonly logCapacity: number,
    /** 每个协议的日志缓冲上限（字节），防止大报文把内存吃光。 */
    private readonly logByteBudget: number = 16 * 1024 * 1024,
    /** 规则持久化键：账号模式默认用 id（userId），单口令模式用浏览器偏好 id。 */
    readonly rulesKey: string | null = null,
  ) {}

  touch(): void {
    this.lastSeen = Date.now();
  }

  log(protocol: Protocol): RingLog {
    let log = this.logs.get(protocol);
    if (!log) {
      log = new RingLog(this.logCapacity, this.logByteBudget);
      this.logs.set(protocol, log);
    }
    return log;
  }

  /** 所有协议日志的占用合计，用于健康检查。 */
  logUsage(): { events: number; bytes: number } {
    let events = 0;
    let bytes = 0;
    for (const log of this.logs.values()) {
      const usage = log.usage;
      events += usage.events;
      bytes += usage.bytes;
    }
    return { events, bytes };
  }

  rules(protocol: Protocol): RuleSet {
    return this.ruleSets.get(protocol) ?? { mode: 'off' };
  }

  setRules(protocol: Protocol, rules: RuleSet): void {
    this.ruleSets.set(protocol, rules);
  }
}
