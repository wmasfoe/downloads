/**
 * @file types.ts
 * @description Worker 运行环境的绑定与密钥。
 *
 * 对外 API 的响应形状不在这里：它们属于发布契约，住在 `@inkpoint/downloads-contract`，
 * 由 Worker 反向依赖，避免 SDK 与 Worker 各写一份类型后悄悄漂移。
 */

export interface Env {
  RELEASE_BUCKET?: R2Bucket;
  /** D1：下载统计 + 应用注册表 + 发布记录（同一个库，避免跨库事务）。 */
  DOWNLOAD_ANALYTICS?: D1Database;
  GITHUB_REPO?: string;
  GITHUB_TOKEN?: string;
  DEFAULT_APP?: string;
  PUBLIC_DOMAIN?: string;
  /** R2 中供 downloads.jiaqi.im 使用的独立签名清单对的修订 ID。 */
  AI_RUNTIME_NEW_DOMAIN_MANIFEST_REVISION?: string;
  PURGE_TOKEN?: string;
  /** HMAC salt for privacy-safe IP deduplication */
  HMAC_SALT?: string;

  /** 管理端令牌：注册应用、签发/吊销发布令牌。只用于引导，不参与日常发布。 */
  ADMIN_TOKEN?: string;

  /** R2 的 S3 API 账号 ID（预签名直传需要，Worker binding 无法自行签名）。 */
  R2_ACCOUNT_ID?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_BUCKET_NAME?: string;
  /** 预签名有效期（秒），默认 3600。 */
  R2_PRESIGN_EXPIRES?: string;
}
