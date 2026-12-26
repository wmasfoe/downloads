/**
 * @file presign.ts
 * @description 为安装包直传生成 R2 预签名 PUT 地址。
 *
 * 为什么必须预签名而不是让 CI 把文件 POST 给 Worker：Cloudflare 的入站请求体上限是
 * 100MB（Free/Pro 域），而 AppImage 已有 92MB，走 Worker 中转等于给发布通道设了个硬顶。
 * 预签名让字节流直接从 CI 进 R2 的暂存区。URL 到期前可用于重试，不能写正式对象。
 *
 * 注意：R2 的 Workers binding 无法签名，签名走 S3 兼容 API（aws4fetch 在 Workers 里可用）。
 */

import { AwsClient } from "aws4fetch";
import type { ReleaseCategory, ReleaseChannel } from "@inkpoint/downloads-contract";
import type { Env } from "../types.ts";
import { RecordError } from "./db.ts";

const DEFAULT_EXPIRES_SECONDS = 3600;
/** S3 预签名上限 7 天。 */
const MAX_EXPIRES_SECONDS = 604800;
const STAGING_PREFIX = "release-staging/";

export function releaseStagingKey(
  release: { app: string; category: ReleaseCategory; channel: ReleaseChannel; version: string },
  generation: string,
  fileName: string,
): string {
  const { app, category, channel, version } = release;
  return STAGING_PREFIX + [app, category, channel, version, generation, fileName].join("/");
}

interface PresignConfig {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
}

function readConfig(env: Env): PresignConfig | null {
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET_NAME) {
    return null;
  }
  return {
    accountId: R2_ACCOUNT_ID,
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
    bucket: R2_BUCKET_NAME,
  };
}

export function isPresignConfigured(env: Env): boolean {
  return readConfig(env) !== null;
}

function resolveExpires(env: Env, override?: number): number {
  const raw = override ?? Number(env.R2_PRESIGN_EXPIRES ?? DEFAULT_EXPIRES_SECONDS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_EXPIRES_SECONDS;
  return Math.min(Math.floor(raw), MAX_EXPIRES_SECONDS);
}

export interface PresignedUpload {
  url: string;
  headers: Record<string, string>;
  expiresInSeconds: number;
}

/** 对象键的每一段单独编码：文件名里可能有空格、`+` 或中文，整体 encodeURIComponent 会吃掉 `/`。 */
function encodeKey(key: string): string {
  return key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export async function presignPut(
  env: Env,
  objectKey: string,
  options: { contentType?: string; expiresInSeconds?: number } = {},
): Promise<PresignedUpload> {
  if (!objectKey.startsWith(STAGING_PREFIX)) {
    throw new RecordError("only staging objects may be presigned", {
      status: 400,
      code: "invalid_request",
    });
  }
  const config = readConfig(env);
  if (!config) {
    throw new RecordError(
      "presigned upload is not configured: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET_NAME",
      { status: 503, code: "invalid_request" },
    );
  }

  const expiresInSeconds = resolveExpires(env, options.expiresInSeconds);
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    service: "s3",
    region: "auto",
  });

  const url = new URL(
    `https://${config.accountId}.r2.cloudflarestorage.com/${config.bucket}/${encodeKey(objectKey)}`,
  );
  url.searchParams.set("X-Amz-Expires", String(expiresInSeconds));

  const signed = await client.sign(new Request(url, { method: "PUT" }), {
    aws: { signQuery: true },
  });

  return {
    url: signed.url,
    // Content-Type 不参与签名，因此客户端可自由设置；返回值只是给调用方一个默认值。
    headers: options.contentType ? { "Content-Type": options.contentType } : {},
    expiresInSeconds,
  };
}
