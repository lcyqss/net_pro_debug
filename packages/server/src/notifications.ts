import { createHmac } from 'node:crypto';
import {
  base64ToBytes,
  bytesToHex,
  decodeTextPayload,
  type ConnEvent,
  type WireEvent,
} from '@protobench/shared';
import {
  CH_CONN,
  CH_EVENT,
  type ConnEnvelope,
  type EventEnvelope,
  type WorkspaceManager,
} from '@protobench/core';
import type { NotificationRecord, NotificationStore } from './store.js';

export interface NotifierOptions {
  /** 可注入 fetch 便于测试；默认使用全局 fetch。 */
  fetchImpl?: typeof fetch;
  minIntervalMs?: number;
  maxPerMinute?: number;
  timeoutMs?: number;
  /** 事件通知失败后的最大重试次数（网络错误 / 429 / 5xx）与首次退避毫秒数。 */
  maxRetries?: number;
  retryDelayMs?: number;
  logger?: { warn: (obj: unknown, msg: string) => void };
}

interface NotificationContext {
  workspaceId: string;
  userId: string;
  config: NotificationRecord;
}

/**
 * 账号级 Webhook 通知。
 *
 * 监听工作区事件总线：设备连接上线/下线、入站报文命中关键字时向用户配置的
 * Webhook 推送 JSON；支持 HMAC-SHA256 签名（X-Netdebug-Signature）与简单限速，
 * 避免设备刷包把外部服务打爆。
 */
export class Notifier {
  private readonly fetchImpl: typeof fetch;
  private readonly minIntervalMs: number;
  private readonly maxPerMinute: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly logger?: { warn: (obj: unknown, msg: string) => void };
  /** 每个工作区最近触发时间，用于限速。 */
  private readonly recent = new Map<string, number[]>();

  constructor(
    private readonly manager: WorkspaceManager,
    private readonly store: NotificationStore,
    options: NotifierOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.minIntervalMs = options.minIntervalMs ?? 250;
    this.maxPerMinute = options.maxPerMinute ?? 30;
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.retryDelayMs = Math.max(1, options.retryDelayMs ?? 500);
    this.logger = options.logger;

    manager.bus.on<EventEnvelope>(CH_EVENT, ({ sessionId, event }) => {
      this.onEvent(sessionId, event);
    });
    manager.bus.on<ConnEnvelope>(CH_CONN, ({ sessionId, conn }) => {
      this.onConn(sessionId, conn);
    });
  }

  private contextFor(sessionId: string): NotificationContext | null {
    const workspace = this.manager.get(sessionId);
    if (!workspace?.userId) return null;
    const config = this.store.get(workspace.userId);
    if (!config || !config.enabled || !config.webhookUrl) return null;
    return { workspaceId: workspace.id, userId: workspace.userId, config };
  }

  private takeSlot(workspaceId: string): boolean {
    const now = Date.now();
    const list = (this.recent.get(workspaceId) ?? []).filter((ts) => now - ts < 60_000);
    if (list.length >= this.maxPerMinute) {
      this.recent.set(workspaceId, list);
      return false;
    }
    const last = list[list.length - 1] ?? 0;
    if (now - last < this.minIntervalMs) {
      this.recent.set(workspaceId, list);
      return false;
    }
    list.push(now);
    this.recent.set(workspaceId, list);
    return true;
  }

  private onEvent(sessionId: string, event: WireEvent): void {
    if (event.dir !== 'in') return;
    const ctx = this.contextFor(sessionId);
    if (!ctx) return;
    const keyword = ctx.config.keyword.trim();
    if (!keyword) return;

    const bytes = base64ToBytes(event.dataB64);
    const text = decodeTextPayload(bytes).text;
    const haystack = `${text}\n${event.topic ?? ''}\n${event.note ?? ''}\n${event.peer}`.toLowerCase();
    let matched = haystack.includes(keyword.toLowerCase());
    if (!matched) {
      const hexKeyword = keyword.replace(/[\s,:;\-_]/g, '').toUpperCase();
      if (hexKeyword.length >= 2 && /^[0-9A-F]+$/.test(hexKeyword)) {
        const hex = bytesToHex(bytes.subarray(0, 65_536));
        matched = hex.includes(hexKeyword);
      }
    }
    if (!matched) return;

    this.notify(ctx, {
      event: 'message',
      ts: Date.now(),
      workspaceId: ctx.workspaceId,
      protocol: event.protocol,
      seq: event.seq,
      peer: event.peer,
      ...(event.topic ? { topic: event.topic } : {}),
      bytes: event.bytes,
      ...(event.note ? { note: event.note } : {}),
      keyword,
      text: text.slice(0, 2000),
      hex: bytesToHex(bytes.subarray(0, 2048)),
    });
  }

  private onConn(sessionId: string, conn: ConnEvent): void {
    const ctx = this.contextFor(sessionId);
    if (!ctx) return;
    if (conn.action === 'open' && !ctx.config.deviceOnline) return;
    if (conn.action === 'close' && !ctx.config.deviceOffline) return;
    this.notify(ctx, {
      event: conn.action === 'open' ? 'device.online' : 'device.offline',
      ts: Date.now(),
      workspaceId: ctx.workspaceId,
      protocol: conn.protocol,
      connId: conn.connId,
      peer: conn.peer,
      ...(conn.note ? { note: conn.note } : {}),
    });
  }

  private async deliver(
    config: NotificationRecord,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    if (!config.webhookUrl) return { ok: false, error: '未配置 Webhook 地址' };
    const body = JSON.stringify({ ...payload, sentAt: new Date().toISOString() });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'netdebug-webhook/0.1',
    };
    const eventName = typeof payload.event === 'string' ? payload.event : 'unknown';
    headers['X-Netdebug-Event'] = eventName;
    if (config.secret) {
      headers['X-Netdebug-Signature'] =
        `sha256=${createHmac('sha256', config.secret).update(body).digest('hex')}`;
    }
    try {
      const response = await this.fetchImpl(config.webhookUrl, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.body) {
        try {
          await response.body.cancel();
        } catch {
          /* 忽略响应体清理失败 */
        }
      }
      if (!response.ok) {
        return { ok: false, status: response.status, error: `Webhook 返回 HTTP ${response.status}` };
      }
      return { ok: true, status: response.status };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private shouldRetry(result: { ok: boolean; status?: number }): boolean {
    if (result.status === undefined) return true;
    return result.status >= 500 || result.status === 429;
  }

  private async deliverWithRetry(
    config: NotificationRecord,
    payload: Record<string, unknown>,
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    let result = await this.deliver(config, payload);
    for (let attempt = 0; !result.ok && attempt < this.maxRetries && this.shouldRetry(result); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs * 2 ** attempt));
      result = await this.deliver(config, payload);
    }
    return result;
  }

  private recordResult(userId: string, result: { ok: boolean; status?: number; error?: string }): void {
    try {
      this.store.recordDelivery(userId, result);
    } catch {
      /* 投递结果记录失败不影响主流程 */
    }
  }

  private notify(ctx: NotificationContext, payload: Record<string, unknown>): void {
    if (!this.takeSlot(ctx.workspaceId)) return;
    void this.deliverWithRetry(ctx.config, payload).then((result) => {
      this.recordResult(ctx.userId, result);
      if (!result.ok && this.logger) {
        this.logger.warn(
          { workspaceId: ctx.workspaceId, event: payload.event, error: result.error },
          'Webhook 通知发送失败',
        );
      }
    });
  }

  /** 发送测试通知（不受限速影响，返回实际发送结果并记录最近投递状态）。 */
  async test(
    userId: string,
    workspaceId: string,
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    const config = this.store.get(userId);
    if (!config || !config.webhookUrl) {
      return { ok: false, error: '请先配置并保存 Webhook 地址' };
    }
    const result = await this.deliver(config, {
      event: 'test',
      ts: Date.now(),
      workspaceId,
      userId,
      message: '这是一条来自协议调试工作台的测试通知',
    });
    this.recordResult(userId, result);
    return result;
  }
}
