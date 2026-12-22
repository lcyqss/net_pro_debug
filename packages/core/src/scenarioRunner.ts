import {
  base64ToBytes,
  bytesToHex,
  decodeTextPayload,
  hexToBytes,
  textToBytes,
  type Protocol,
  type ScenarioExpectStep,
  type ScenarioRunResult,
  type ScenarioStep,
  type ScenarioStepResult,
  type WireEvent,
} from '@protobench/shared';
import { CH_EVENT, type EventEnvelope } from './bus.js';
import type { Workspace } from './workspace.js';
import type { WorkspaceManager } from './workspaceManager.js';

export class ScenarioBusyError extends Error {
  constructor() {
    super('当前工作区已有场景正在运行');
    this.name = 'ScenarioBusyError';
  }
}

interface ScenarioRunnerOptions {
  maxMessageBytes?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function payloadBytes(step: {
  dataB64?: string;
  dataText?: string;
  dataHex?: string;
}): Uint8Array {
  const count = [step.dataB64, step.dataText, step.dataHex].filter((v) => v !== undefined).length;
  if (count > 1) throw new Error('只能指定 dataB64 / dataText / dataHex 之一');
  if (step.dataB64 !== undefined) return base64ToBytes(step.dataB64);
  if (step.dataText !== undefined) return textToBytes(step.dataText);
  if (step.dataHex !== undefined) return hexToBytes(step.dataHex);
  return new Uint8Array(0);
}

function normalizeHex(input: string): string {
  return input.replace(/[\s,:;\-_]/g, '').toUpperCase();
}

/**
 * 服务端自动化场景执行器。
 *
 * 在真实工作区上顺序执行 send / wait / expect / respond 步骤：
 * - 报文照常进入工作区日志并推送到页面；
 * - expect 通过订阅工作区事件总线匹配入站报文，超时则失败（optional 步骤记为跳过）；
 * - 同一工作区同一时间只允许一个场景运行。
 */
export class ScenarioRunner {
  private readonly busy = new Set<string>();
  private readonly maxMessageBytes: number;

  constructor(
    private readonly manager: WorkspaceManager,
    options: ScenarioRunnerOptions = {},
  ) {
    this.maxMessageBytes = options.maxMessageBytes ?? 1024 * 1024;
  }

  isBusy(sessionId: string): boolean {
    return this.busy.has(sessionId);
  }

  async run(session: Workspace, steps: ScenarioStep[]): Promise<ScenarioRunResult> {
    if (this.busy.has(session.id)) throw new ScenarioBusyError();
    this.busy.add(session.id);
    try {
      return await this.execute(session, steps);
    } finally {
      this.busy.delete(session.id);
    }
  }

  private async execute(session: Workspace, steps: ScenarioStep[]): Promise<ScenarioRunResult> {
    const startedAt = Date.now();
    const inbox: WireEvent[] = [];
    let cursor = 0;
    let lastHttpReqId: string | null = null;
    const off = this.manager.bus.on<EventEnvelope>(CH_EVENT, ({ sessionId, event }) => {
      if (sessionId !== session.id || event.dir !== 'in') return;
      inbox.push(event);
      if (event.http?.kind === 'request' && event.http.reqId) lastHttpReqId = event.http.reqId;
    });

    const results: ScenarioStepResult[] = [];
    let ok = true;
    try {
      for (let index = 0; index < steps.length; index++) {
        const step = steps[index]!;
        const stepStart = Date.now();
        const finish = (
          status: ScenarioStepResult['status'],
          detail: string,
        ): ScenarioStepResult => ({
          index,
          type: step.type,
          status,
          detail,
          elapsedMs: Date.now() - stepStart,
        });

        if (step.type === 'wait') {
          await sleep(step.ms);
          results.push(finish('passed', `等待 ${step.ms} ms`));
          continue;
        }

        if (this.manager.get(session.id) !== session) {
          results.push(finish('failed', '工作区已失效'));
          ok = false;
          break;
        }

        if (step.type === 'send') {
          try {
            const bytes = payloadBytes(step);
            if (bytes.length > this.maxMessageBytes) {
              throw new Error(`报文超过 ${this.maxMessageBytes} 字节上限`);
            }
            this.manager.send(session, step.protocol, bytes, {
              ...(step.connId ? { connId: step.connId } : {}),
              ...(step.broadcast !== undefined ? { broadcast: step.broadcast } : {}),
              ...(step.binary !== undefined ? { binary: step.binary } : {}),
              ...(step.topic !== undefined ? { topic: step.topic } : {}),
              ...(step.qos !== undefined ? { qos: step.qos } : {}),
              ...(step.retain !== undefined ? { retain: step.retain } : {}),
            });
            results.push(finish('passed', `${step.protocol.toUpperCase()} 已发送 ${bytes.length} 字节`));
          } catch (err) {
            results.push(finish('failed', err instanceof Error ? err.message : String(err)));
            ok = false;
            break;
          }
          continue;
        }

        if (step.type === 'respond') {
          const reqId = step.reqId ?? lastHttpReqId;
          if (!reqId) {
            results.push(finish('failed', '没有可回写的 HTTP 请求（请先 expect 到请求或显式指定 reqId）'));
            ok = false;
            break;
          }
          try {
            const body = payloadBytes(step);
            if (body.length > this.maxMessageBytes) {
              throw new Error(`响应体超过 ${this.maxMessageBytes} 字节上限`);
            }
            const status = step.status ?? 200;
            const hit = this.manager.respondHttp(session, reqId, {
              status,
              ...(step.headers ? { headers: step.headers } : {}),
              body,
            });
            if (!hit) {
              results.push(finish('failed', `请求 ${reqId} 不存在或已结束`));
              ok = false;
              break;
            }
            results.push(finish('passed', `已回写 HTTP ${status}（${reqId}）`));
          } catch (err) {
            results.push(finish('failed', err instanceof Error ? err.message : String(err)));
            ok = false;
            break;
          }
          continue;
        }

        // expect
        const expectStep: ScenarioExpectStep = step;
        const timeoutMs = expectStep.timeoutMs ?? 5000;
        let regexp: RegExp | null = null;
        if (expectStep.regex !== undefined) {
          try {
            regexp = new RegExp(expectStep.regex);
          } catch (err) {
            results.push(
              finish('failed', `正则表达式非法：${err instanceof Error ? err.message : String(err)}`),
            );
            ok = false;
            break;
          }
        }
        const expectedHex = expectStep.hex !== undefined ? normalizeHex(expectStep.hex) : null;
        const matches = (event: WireEvent): boolean => {
          if (expectStep.protocol && event.protocol !== expectStep.protocol) return false;
          if (expectStep.topic !== undefined && event.topic !== expectStep.topic) return false;
          const bytes = base64ToBytes(event.dataB64);
          if (expectStep.text !== undefined) {
            if (!decodeTextPayload(bytes).text.includes(expectStep.text)) return false;
          }
          if (expectedHex !== null) {
            const eventHex = bytesToHex(bytes).replace(/\s+/g, '').toUpperCase();
            if (!eventHex.includes(expectedHex)) return false;
          }
          if (regexp) {
            if (!regexp.test(decodeTextPayload(bytes).text)) return false;
          }
          return true;
        };

        const scan = (): { event: WireEvent; index: number } | null => {
          for (let i = cursor; i < inbox.length; i++) {
            const event = inbox[i]!;
            if (matches(event)) return { event, index: i };
          }
          return null;
        };

        const deadline = Date.now() + timeoutMs;
        let found = scan();
        while (!found && Date.now() < deadline && this.manager.get(session.id) === session) {
          await sleep(Math.min(20, Math.max(1, deadline - Date.now())));
          found = scan();
        }
        if (found) {
          cursor = found.index + 1;
          if (found.event.http?.kind === 'request' && found.event.http.reqId) {
            lastHttpReqId = found.event.http.reqId;
          }
          const event = found.event;
          results.push(
            finish(
              'passed',
              `匹配到 ${event.protocol} #${event.seq}（${event.peer}${event.topic ? ` · ${event.topic}` : ''}）`,
            ),
          );
          continue;
        }
        if (expectStep.optional) {
          results.push(finish('skipped', `等待 ${timeoutMs} ms 未匹配到报文（可选步骤）`));
          continue;
        }
        results.push(finish('failed', `等待 ${timeoutMs} ms 未匹配到报文`));
        ok = false;
        break;
      }
    } finally {
      off();
    }

    return { ok, elapsedMs: Date.now() - startedAt, steps: results };
  }
}
