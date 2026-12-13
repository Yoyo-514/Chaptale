/** 表单中的密钥决策只作用于本次请求，不随连接配置写入磁盘。 */
export interface ConnectionCredentials {
  apiKey?: string;
  clearApiKey?: boolean;
  /** 仅在这两个服务来源之间转用作者明确选中的旧值。 */
  transfer?: { from: string; to: string; apiKey?: boolean; headers?: string[] };
}
