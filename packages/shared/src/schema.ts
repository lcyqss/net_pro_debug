import { z } from 'zod';
import { MIN_PASSWORD_LENGTH } from './admin.js';
import type { C2SMessage } from './control.js';
import { PROTOCOLS } from './protocols.js';

export const protocolSchema = z.enum(PROTOCOLS);

const entrySchema = z.object({
  dataB64: z.string().max(2 * 1024 * 1024),
  topic: z.string().max(65535).optional(),
  status: z.number().int().min(100).max(599).optional(),
  contentType: z.string().max(256).optional(),
});

export const c2sSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('alloc'), protocol: protocolSchema }),
  z.object({ t: z.literal('release'), protocol: protocolSchema }),
  z.object({
    t: z.literal('send'),
    protocol: protocolSchema,
    dataB64: z.string().max(2 * 1024 * 1024),
    connId: z.string().max(128).optional(),
    broadcast: z.boolean().optional(),
    binary: z.boolean().optional(),
    topic: z.string().max(65535).optional(),
    qos: z.number().int().min(0).max(2).optional(),
    retain: z.boolean().optional(),
  }),
  z.object({
    t: z.literal('close'),
    protocol: protocolSchema,
    connId: z.string().max(128).optional(),
    mode: z.enum(['graceful', 'force']).optional(),
  }),
  z.object({
    t: z.literal('config'),
    protocol: protocolSchema,
    config: z.object({
      wsAutoBroadcast: z.boolean().optional(),
      mqttVersion: z.enum(['3.1.1', '5.0', 'both']).optional(),
      udpDtls: z.boolean().optional(),
      tcpTls: z.boolean().optional(),
      httpTls: z.boolean().optional(),
      wsTls: z.boolean().optional(),
      mqttTls: z.boolean().optional(),
    }),
  }),
  z.object({
    t: z.literal('http.respond'),
    reqId: z.string().max(64),
    status: z.number().int().min(100).max(599),
    headers: z.record(z.string().max(256), z.string().max(8192)).optional(),
    // 允许省略：204 / 304 这类响应本来就没有 body
    bodyB64: z.string().max(2 * 1024 * 1024).default(''),
  }),
  z.object({
    t: z.literal('rules'),
    protocol: protocolSchema,
    rules: z.object({
      mode: z.enum(['off', 'auto', 'cycle', 'echo']),
      auto: entrySchema.optional(),
      cycle: z.array(entrySchema).max(20).optional(),
    }),
  }),
  z.object({
    t: z.literal('log.subscribe'),
    protocol: protocolSchema.optional(),
    since: z.number().int().nonnegative().optional(),
  }),
  z.object({ t: z.literal('ping'), ts: z.number().optional() }),
]) satisfies z.ZodType<C2SMessage>;

export const loginBodySchema = z.object({
  /** 多账号模式必填；单口令模式忽略。 */
  username: z.string().min(1).max(64).optional(),
  password: z.string().min(1).max(256),
  /** 已启用两步验证的账号需要填写 6 位 TOTP 动态码（第二次提交时携带）。 */
  totpCode: z.string().trim().max(16).optional(),
});

export const totpCodeSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, '验证码必须是 6 位数字'),
});

export const totpEnableBodySchema = z.object({
  secret: z.string().trim().min(16).max(128),
  code: z.string().trim().regex(/^\d{6}$/, '验证码必须是 6 位数字'),
});

export const totpDisableBodySchema = z.object({
  password: z.string().min(1).max(256),
  code: z.string().trim().regex(/^\d{6}$/, '验证码必须是 6 位数字'),
});

export const notificationSaveBodySchema = z
  .object({
    enabled: z.boolean(),
    webhookUrl: z.string().trim().max(2048),
    secret: z.string().max(256).optional(),
    events: z.object({
      deviceOnline: z.boolean(),
      deviceOffline: z.boolean(),
      keyword: z.string().max(200),
    }),
  })
  .superRefine((value, ctx) => {
    const hasEvents =
      value.events.deviceOnline ||
      value.events.deviceOffline ||
      value.events.keyword.trim().length > 0;
    if (value.enabled && !value.webhookUrl) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['webhookUrl'],
        message: '启用通知时必须填写 Webhook 地址',
      });
    }
    if (value.enabled && !hasEvents) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['events'],
        message: '至少选择一种通知事件（上线 / 下线 / 关键字）',
      });
    }
    if (value.webhookUrl) {
      try {
        const url = new URL(value.webhookUrl);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocol');
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['webhookUrl'],
          message: 'Webhook 地址必须是 http:// 或 https:// URL',
        });
      }
    }
  });

export const apiTokenCreateBodySchema = z.object({
  name: z.string().trim().min(1, '令牌名称不能为空').max(60, '令牌名称最多 60 个字符'),
  expiresInDays: z
    .number()
    .int()
    .min(1, '有效期至少 1 天')
    .max(3650, '有效期最多 3650 天')
    .nullable()
    .optional(),
});

export const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z
    .string()
    .min(MIN_PASSWORD_LENGTH, `新密码至少 ${MIN_PASSWORD_LENGTH} 位`)
    .max(256),
});

const scenarioPayloadSchema = {
  dataB64: z.string().max(2 * 1024 * 1024).optional(),
  dataText: z.string().max(2 * 1024 * 1024).optional(),
  dataHex: z.string().max(4 * 1024 * 1024).optional(),
};

const scenarioStepSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('send'),
    protocol: protocolSchema,
    ...scenarioPayloadSchema,
    connId: z.string().max(128).optional(),
    broadcast: z.boolean().optional(),
    binary: z.boolean().optional(),
    topic: z.string().max(65535).optional(),
    qos: z.number().int().min(0).max(2).optional(),
    retain: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('wait'),
    ms: z.number().int().min(0).max(60_000),
  }),
  z.object({
    type: z.literal('expect'),
    protocol: protocolSchema.optional(),
    topic: z.string().max(65535).optional(),
    text: z.string().max(65535).optional(),
    hex: z.string().max(131072).optional(),
    regex: z.string().max(1024).optional(),
    timeoutMs: z.number().int().min(1).max(60_000).optional(),
    optional: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('respond'),
    reqId: z.string().max(64).optional(),
    status: z.number().int().min(100).max(599).optional(),
    headers: z.record(z.string().max(256), z.string().max(8192)).optional(),
    ...scenarioPayloadSchema,
  }),
]);

export const clientProbeBodySchema = z.object({
  protocol: protocolSchema,
  host: z.string().trim().min(1).max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  url: z.string().trim().max(2048).optional(),
  path: z.string().max(1024).optional(),
  method: z.string().trim().max(16).optional(),
  headers: z.record(z.string().max(256), z.string().max(8192)).optional(),
  tls: z.boolean().optional(),
  insecure: z.boolean().optional(),
  dataB64: z.string().max(2 * 1024 * 1024).optional(),
  dataText: z.string().max(2 * 1024 * 1024).optional(),
  dataHex: z.string().max(4 * 1024 * 1024).optional(),
  timeoutMs: z.number().int().min(100).max(15_000).optional(),
  topic: z.string().max(65535).optional(),
  subscribeTopic: z.string().max(65535).optional(),
  username: z.string().max(256).optional(),
  password: z.string().max(512).optional(),
  qos: z.number().int().min(0).max(2).optional(),
  retain: z.boolean().optional(),
  binary: z.boolean().optional(),
});

export const clientPresetSaveBodySchema = z.object({
  name: z.string().trim().min(1, '预设名称不能为空').max(80, '预设名称最多 80 个字符'),
  request: clientProbeBodySchema,
});

const scenarioStepsSchema = z.array(scenarioStepSchema).min(1).max(50);

function validateScenarioSteps(
  steps: Array<z.infer<typeof scenarioStepSchema>>,
  ctx: z.RefinementCtx,
): void {
  steps.forEach((step, index) => {
    if (step.type !== 'send' && step.type !== 'respond') return;
    const count = [step.dataB64, step.dataText, step.dataHex].filter((v) => v !== undefined).length;
    if (step.type === 'send' && count !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['steps', index],
        message: 'send 步骤必须且只能指定 dataB64 / dataText / dataHex 之一',
      });
    }
    if (step.type === 'respond' && count > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['steps', index],
        message: 'respond 步骤最多只能指定 dataB64 / dataText / dataHex 之一',
      });
    }
  });
}

export const scenarioRunBodySchema = z
  .object({
    steps: scenarioStepsSchema,
  })
  .superRefine((value, ctx) => validateScenarioSteps(value.steps, ctx));

export const scenarioSaveBodySchema = z
  .object({
    name: z.string().trim().min(1, '脚本名称不能为空').max(80, '脚本名称最多 80 个字符'),
    steps: scenarioStepsSchema,
  })
  .superRefine((value, ctx) => validateScenarioSteps(value.steps, ctx));

/** 存储层读取时校验步骤结构是否合法（防止损坏的记录进入接口）。 */
export const scenarioStepsListSchema = scenarioStepsSchema;

export const projectCreateBodySchema = z.object({
  name: z.string().trim().min(1, '项目名称不能为空').max(80, '项目名称最多 80 个字符'),
  description: z.string().max(500).optional(),
});

export const projectUpdateBodySchema = z.object({
  name: z.string().trim().min(1, '项目名称不能为空').max(80, '项目名称最多 80 个字符').optional(),
  description: z.string().max(500).optional(),
});

export const targetSideSchema = z.enum(['local', 'remote']);

export const targetSaveBodySchema = z.object({
  name: z.string().trim().min(1, '目标名称不能为空').max(80, '目标名称最多 80 个字符'),
  side: targetSideSchema,
  request: clientProbeBodySchema,
  agentId: z.string().trim().min(1).max(64).nullable().optional(),
});

export const compareRunBodySchema = z.object({
  name: z.string().trim().max(120).optional(),
  local: z.object({
    targetId: z.string().trim().min(1).max(64).optional(),
    agentId: z.string().trim().min(1).max(64).optional(),
    request: clientProbeBodySchema.optional(),
  }),
  remote: z.object({
    targetId: z.string().trim().min(1).max(64).optional(),
    request: clientProbeBodySchema.optional(),
  }),
});

export const agentCreateBodySchema = z.object({
  name: z.string().trim().min(1, 'Agent 名称不能为空').max(80, 'Agent 名称最多 80 个字符'),
});
