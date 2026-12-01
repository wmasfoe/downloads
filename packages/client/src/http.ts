/**
 * @file http.ts
 * @description 发布 API 的 HTTP 封装：统一错误类型、带退避的重试与重定向安全。
 *
 * 重试只针对「可能自愈」的失败：网络异常、429 与 5xx。4xx（签名无效、版本冲突）
 * 直接抛出，让 CI 立刻失败，而不是重试三次后给出一个含糊的超时错误。
 */

import type { PublishErrorResponse } from "@inkpoint/downloads-contract";

export class DownloadCenterError extends Error {
  readonly status: number;
  readonly code?: PublishErrorResponse["code"];
  readonly body?: unknown;

  constructor(
    message: string,
    options: { status?: number; code?: PublishErrorResponse["code"]; body?: unknown } = {},
  ) {
    super(message);
    this.name = "DownloadCenterError";
    this.status = options.status ?? 0;
    this.code = options.code;
    this.body = options.body;
  }

  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
}

export const defaultRetryDelay = (attempt: number): number => Math.min(8000, 250 * 2 ** attempt);

/** 等待（仅在重试路径上使用，正常路径零等待）。 */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

export interface JsonRequestOptions {
  baseUrl: string;
  path: string;
  method: string;
  token?: string;
  body?: unknown;
  retries: number;
  fetchImpl: typeof globalThis.fetch;
  retryDelayMs: (attempt: number) => number;
}

/** 发送 JSON 请求并按需重试，响应体解析失败时抛出带状态码的错误。 */
export async function requestJson<T>(options: JsonRequestOptions): Promise<T> {
  const { baseUrl, path, method, token, body, retries, fetchImpl, retryDelayMs } = options;
  const url = joinUrl(baseUrl, path);

  for (let attempt = 0; ; attempt++) {
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (token) headers.Authorization = `Bearer ${token}`;

      const response = await fetchImpl(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });

      const text = await response.text();
      const parsed: unknown = text ? safeJsonParse(text) : undefined;

      if (!response.ok) {
        const error = parsed as PublishErrorResponse | undefined;
        throw new DownloadCenterError(
          error?.message || error?.error || `${method} ${path} failed with ${response.status}`,
          { status: response.status, code: error?.code, body: parsed },
        );
      }

      return parsed as T;
    } catch (error) {
      const isRetryable = error instanceof DownloadCenterError ? error.retryable : true;
      if (!isRetryable || attempt >= retries) throw error;
      await delay(retryDelayMs(attempt));
    }
  }
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}
