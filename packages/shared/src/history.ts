import type { Protocol } from './protocols.js';

/** 持久化历史中的一条报文事件（内容可能按大小上限截断）。 */
export interface HistoryEntryDto {
  id: number;
  seq: number;
  ts: number;
  protocol: Protocol;
  dir: 'in' | 'out' | 'sys';
  peer: string;
  connId: string | null;
  topic: string | null;
  note: string | null;
  bytes: number;
  text: string;
  hex: string;
  truncated: boolean;
}

export interface HistorySearchResponse {
  ok: true;
  entries: HistoryEntryDto[];
  total: number;
  limit: number;
  offset: number;
}
