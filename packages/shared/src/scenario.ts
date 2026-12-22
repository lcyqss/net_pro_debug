import type { Protocol } from './protocols.js';

/** 自动化场景的一步。报文内容三选一：dataB64 / dataText / dataHex。 */
export interface ScenarioSendStep {
  type: 'send';
  protocol: Protocol;
  dataB64?: string;
  dataText?: string;
  dataHex?: string;
  connId?: string;
  broadcast?: boolean;
  binary?: boolean;
  topic?: string;
  qos?: number;
  retain?: boolean;
}

export interface ScenarioWaitStep {
  type: 'wait';
  ms: number;
}

/** 等待一条入站报文满足条件；超时时普通步骤失败，optional 步骤记为跳过。 */
export interface ScenarioExpectStep {
  type: 'expect';
  protocol?: Protocol;
  topic?: string;
  /** 解码后的文本包含该子串。 */
  text?: string;
  /** 十六进制字节序列包含该片段（忽略分隔符与大小写）。 */
  hex?: string;
  /** 解码后的文本匹配该正则。 */
  regex?: string;
  timeoutMs?: number;
  optional?: boolean;
}

/** 回写最近的挂起 HTTP 请求（或显式指定 reqId）。 */
export interface ScenarioRespondStep {
  type: 'respond';
  reqId?: string;
  status?: number;
  headers?: Record<string, string>;
  dataB64?: string;
  dataText?: string;
  dataHex?: string;
}

export type ScenarioStep =
  | ScenarioSendStep
  | ScenarioWaitStep
  | ScenarioExpectStep
  | ScenarioRespondStep;

export type ScenarioStepStatus = 'passed' | 'failed' | 'skipped';

export interface ScenarioStepResult {
  index: number;
  type: ScenarioStep['type'];
  status: ScenarioStepStatus;
  detail: string;
  elapsedMs: number;
}

export interface ScenarioRunResult {
  ok: boolean;
  elapsedMs: number;
  steps: ScenarioStepResult[];
}

/** 账号模式下保存的命名场景脚本。 */
export interface ScenarioDefinitionDto {
  id: string;
  name: string;
  steps: ScenarioStep[];
  createdAt: number;
  updatedAt: number;
}

export interface ScenarioListResponse {
  ok: true;
  scenarios: ScenarioDefinitionDto[];
}
