/** 账号级 API 令牌（用于 CI / 脚本调用，不依赖浏览器 cookie）。 */
export interface ApiTokenDto {
  id: string;
  name: string;
  /** 便于识别的展示前缀，不包含完整密钥。 */
  prefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** null 表示永不过期。 */
  expiresAt: number | null;
}

export interface ApiTokenListResponse {
  ok: true;
  tokens: ApiTokenDto[];
}

export interface ApiTokenCreateResponse {
  ok: true;
  /** 完整明文令牌，仅在创建时返回一次，服务端只存哈希。 */
  token: string;
  record: ApiTokenDto;
}
