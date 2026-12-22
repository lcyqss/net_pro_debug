/** 账号级 Webhook 通知配置（接口返回，不包含明文密钥）。 */
export interface NotificationConfigDto {
  enabled: boolean;
  webhookUrl: string;
  /** 是否已经设置签名密钥（密钥本身不回传）。 */
  secretSet: boolean;
  events: {
    deviceOnline: boolean;
    deviceOffline: boolean;
    /** 报文关键字（空串表示关闭关键字通知）。 */
    keyword: string;
  };
  /** 最近一次投递 Webhook 的结果（没有投递过为 null）。 */
  lastDelivery: {
    at: number;
    ok: boolean;
    status: number | null;
    error: string | null;
  } | null;
}

export interface NotificationConfigResponse {
  ok: true;
  config: NotificationConfigDto;
}
