import type { C2SMessage, S2CMessage } from '@protobench/shared';

export type ConnectionStatus = 'connecting' | 'open' | 'closed';

type MessageHandler = (message: S2CMessage) => void;
type StatusHandler = (status: ConnectionStatus) => void;
type CloseHandler = (code: number) => void;

/** 这些关闭码代表「重连也不会成功」，不要自动重试。 */
export const TERMINAL_CLOSE_CODES = new Set([4001, 4002, 4003, 4029]);

/**
 * 控制通道客户端。
 *
 * 断线自动重连（指数退避，上限 10s），重连后由上层用 log.subscribe since=lastSeq 补齐。
 */
export class ControlClient {
  private socket: WebSocket | null = null;
  private readonly messageHandlers = new Set<MessageHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  private readonly closeHandlers = new Set<CloseHandler>();
  private retry = 0;
  private closedByUser = false;
  private reconnectTimer: number | undefined;

  private projectId = '';

  connect(projectId = ''): void {
    this.projectId = projectId;
    this.closedByUser = false;
    this.open();
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onStatus(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    handler(this.socket?.readyState === WebSocket.OPEN ? 'open' : 'connecting');
    return () => this.statusHandlers.delete(handler);
  }

  /** 连接被关闭时回调，附带关闭码（用来区分「被踢」和「只是断网」）。 */
  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  send(message: C2SMessage): boolean {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  close(): void {
    this.closedByUser = true;
    if (this.reconnectTimer !== undefined) window.clearTimeout(this.reconnectTimer);
    this.socket?.close();
    this.socket = null;
  }

  private open(): void {
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const query = this.projectId ? `?project=${encodeURIComponent(this.projectId)}` : '';
    const socket = new WebSocket(`${scheme}://${window.location.host}/control${query}`);
    this.socket = socket;
    this.emitStatus('connecting');

    socket.onopen = () => {
      this.retry = 0;
      this.emitStatus('open');
    };

    socket.onmessage = (event) => {
      let parsed: S2CMessage;
      try {
        parsed = JSON.parse(String(event.data)) as S2CMessage;
      } catch {
        return;
      }
      for (const handler of this.messageHandlers) handler(parsed);
    };

    socket.onclose = (event) => {
      this.emitStatus('closed');
      // 只清理「自己这个」socket，避免快速 close→connect 时把新连接置空
      if (this.socket === socket) this.socket = null;
      this.emitClose(event.code);
      // 4001 未登录 / 4002 已登出 / 4003 账号变更 / 4029 连接数超限：
      // 这些是「重连也没用」的终止码，交给上层处理
      if (this.closedByUser || TERMINAL_CLOSE_CODES.has(event.code)) return;
      const delay = Math.min(10_000, 500 * 2 ** this.retry++);
      this.reconnectTimer = window.setTimeout(() => this.open(), delay);
    };

    socket.onerror = () => {
      /* onclose 会跟着触发 */
    };
  }

  private emitStatus(status: ConnectionStatus): void {
    for (const handler of this.statusHandlers) handler(status);
  }

  private emitClose(code: number): void {
    for (const handler of this.closeHandlers) handler(code);
  }
}
