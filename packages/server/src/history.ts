import type { DatabaseSync } from 'node:sqlite';
import {
  base64ToBytes,
  bytesToHex,
  decodeTextPayload,
  type HistoryEntryDto,
  type Protocol,
  type WireEvent,
} from '@protobench/shared';
import { CH_EVENT, type EventEnvelope, type WorkspaceManager } from '@protobench/core';

export interface HistoryEventInput {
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

export interface HistoryQuery {
  q?: string;
  protocol?: Protocol;
  dir?: 'in' | 'out' | 'sys';
  from?: number;
  to?: number;
  limit?: number;
  offset?: number;
}

interface HistoryRow {
  id: number;
  user_id: string;
  seq: number;
  ts: number;
  protocol: string;
  dir: string;
  peer: string;
  conn_id: string | null;
  topic: string | null;
  note: string | null;
  bytes: number;
  text: string;
  hex: string;
  truncated: number;
}

function toDto(row: HistoryRow): HistoryEntryDto {
  return {
    id: row.id,
    seq: row.seq,
    ts: row.ts,
    protocol: row.protocol as Protocol,
    dir: row.dir as HistoryEntryDto['dir'],
    peer: row.peer,
    connId: row.conn_id,
    topic: row.topic,
    note: row.note,
    bytes: row.bytes,
    text: row.text,
    hex: row.hex,
    truncated: row.truncated === 1,
  };
}

/** 事件历史持久化（SQLite，按用户隔离；单条内容在写入前已按上限截断）。 */
export class HistoryStore {
  constructor(private readonly db: DatabaseSync) {}

  insertBatch(userId: string, rows: HistoryEventInput[]): void {
    if (rows.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO event_history
         (user_id, seq, ts, protocol, dir, peer, conn_id, topic, note, bytes, text, hex, truncated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.db.exec('BEGIN');
    try {
      for (const row of rows) {
        stmt.run(
          userId,
          row.seq,
          row.ts,
          row.protocol,
          row.dir,
          row.peer,
          row.connId,
          row.topic,
          row.note,
          row.bytes,
          row.text,
          row.hex,
          row.truncated ? 1 : 0,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private buildFilter(
    userId: string,
    query: HistoryQuery,
  ): { where: string; params: Array<string | number> } {
    const clauses = ['user_id = ?'];
    const params: Array<string | number> = [userId];
    if (query.protocol) {
      clauses.push('protocol = ?');
      params.push(query.protocol);
    }
    if (query.dir) {
      clauses.push('dir = ?');
      params.push(query.dir);
    }
    if (typeof query.from === 'number' && Number.isFinite(query.from)) {
      clauses.push('ts >= ?');
      params.push(query.from);
    }
    if (typeof query.to === 'number' && Number.isFinite(query.to)) {
      clauses.push('ts <= ?');
      params.push(query.to);
    }
    const keyword = query.q?.trim();
    if (keyword) {
      const escaped = keyword.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const like = `%${escaped}%`;
      clauses.push(
        "(text LIKE ? ESCAPE '\\' OR hex LIKE ? ESCAPE '\\' OR IFNULL(note,'') LIKE ? ESCAPE '\\' OR peer LIKE ? ESCAPE '\\' OR IFNULL(topic,'') LIKE ? ESCAPE '\\' OR IFNULL(conn_id,'') LIKE ? ESCAPE '\\')",
      );
      params.push(like, like, like, like, like, like);
    }
    return { where: clauses.join(' AND '), params };
  }

  search(
    userId: string,
    query: HistoryQuery = {},
  ): { entries: HistoryEntryDto[]; total: number } {
    const limit = Math.min(200, Math.max(1, Math.floor(query.limit ?? 50)));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const { where, params } = this.buildFilter(userId, query);
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS n FROM event_history WHERE ${where}`)
      .get(...params) as { n?: number } | undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM event_history WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as HistoryRow[];
    return { entries: rows.map(toDto), total: Number(totalRow?.n ?? 0) };
  }

  /** 导出用：不受分页 200 条上限约束（上限 maxRows，默认 10000）。 */
  exportEntries(
    userId: string,
    query: HistoryQuery = {},
    maxRows = 10_000,
  ): HistoryEntryDto[] {
    const { where, params } = this.buildFilter(userId, query);
    const limit = Math.min(50_000, Math.max(1, maxRows));
    const rows = this.db
      .prepare(`SELECT * FROM event_history WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(...params, limit) as unknown as HistoryRow[];
    return rows.map(toDto);
  }

  clear(userId: string): void {
    this.db.prepare('DELETE FROM event_history WHERE user_id = ?').run(userId);
  }

  /** 每个用户只保留最近 maxPerUser 条。 */
  pruneAll(maxPerUser: number): void {
    if (maxPerUser <= 0) return;
    const users = this.db
      .prepare('SELECT DISTINCT user_id FROM event_history')
      .all() as unknown as Array<{ user_id: string }>;
    const prune = this.db.prepare(
      `DELETE FROM event_history
       WHERE user_id = ? AND id NOT IN (
         SELECT id FROM event_history WHERE user_id = ? ORDER BY id DESC LIMIT ?
       )`,
    );
    for (const { user_id } of users) prune.run(user_id, user_id, maxPerUser);
  }
}

export interface HistoryRecorderOptions {
  /** 每个用户最多保留多少条历史，默认 2000。 */
  maxPerUser?: number;
  /** 队列批量写入间隔（毫秒），默认 1000。 */
  flushMs?: number;
  /** 单条事件最多保存多少原始字节的文本/HEX，默认 2730（约 8K HEX 字符）。 */
  maxPayloadBytes?: number;
}

/**
 * 事件历史记录器：仅记录归属账号（workspace.userId 存在）的工作区事件；
 * 缓存在队列中批量写入 SQLite，避免每条事件一次事务阻塞事件循环。
 */
export class HistoryRecorder {
  private readonly maxPerUser: number;
  private readonly flushMs: number;
  private readonly maxPayloadBytes: number;
  private readonly queue = new Map<string, HistoryEventInput[]>();
  private timer: NodeJS.Timeout | null = null;
  private lastPrune = Date.now();
  private closed = false;

  constructor(
    private readonly manager: WorkspaceManager,
    private readonly store: HistoryStore,
    options: HistoryRecorderOptions = {},
  ) {
    this.maxPerUser = Math.max(1, options.maxPerUser ?? 2000);
    this.flushMs = Math.max(10, options.flushMs ?? 1000);
    this.maxPayloadBytes = Math.max(16, options.maxPayloadBytes ?? 2730);
    manager.bus.on<EventEnvelope>(CH_EVENT, ({ sessionId, event }) => {
      this.onEvent(sessionId, event);
    });
  }

  private onEvent(sessionId: string, event: WireEvent): void {
    if (this.closed) return;
    const workspace = this.manager.get(sessionId);
    if (!workspace?.userId) return;
    let bytes: Uint8Array = new Uint8Array(0);
    try {
      bytes = base64ToBytes(event.dataB64);
    } catch {
      /* 非法 base64 不阻断历史记录 */
    }
    const truncated = bytes.length > this.maxPayloadBytes;
    const slice = truncated ? bytes.subarray(0, this.maxPayloadBytes) : bytes;
    const text = bytes.length > 0 ? decodeTextPayload(slice).text.slice(0, 8192) : '';
    const hex = bytes.length > 0 ? bytesToHex(slice).slice(0, 8192) : '';
    const row: HistoryEventInput = {
      seq: event.seq,
      ts: event.ts,
      protocol: event.protocol,
      dir: event.dir,
      peer: event.peer,
      connId: event.connId ?? null,
      topic: event.topic ?? null,
      note: event.note ?? null,
      bytes: event.bytes,
      text,
      hex,
      truncated,
    };
    let list = this.queue.get(workspace.userId);
    if (!list) {
      list = [];
      this.queue.set(workspace.userId, list);
    }
    list.push(row);
    if (list.length >= 200) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.flushMs);
      this.timer.unref();
    }
  }

  /** 立即把队列中的事件批量写入 SQLite。 */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.queue.size === 0) return;
    const entries = [...this.queue.entries()];
    this.queue.clear();
    for (const [userId, rows] of entries) {
      try {
        this.store.insertBatch(userId, rows);
      } catch {
        /* 历史写入失败不影响主流程 */
      }
    }
    const now = Date.now();
    if (now - this.lastPrune > 60_000) {
      this.lastPrune = now;
      try {
        this.store.pruneAll(this.maxPerUser);
      } catch {
        /* 忽略清理失败 */
      }
    }
  }

  /** 进程关闭前刷新队列。 */
  close(): void {
    this.flush();
    this.closed = true;
  }
}
