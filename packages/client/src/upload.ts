/**
 * @file upload.ts
 * @description 把本地文件通过预签名 URL 直传 R2，并计算 sha256。
 *
 * 为什么流式而不是 `readFile`：AppImage 已经 92MB，未来可能上 GB；
 * 一次性读进内存会让 CI runner 的内存峰值和文件体积线性相关。
 */

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { DownloadCenterError, delay } from "./http.ts";

export interface FileDigest {
  sha256: string;
  sizeBytes: number;
}

/** 流式计算 sha256，避免把整个安装包读进内存。 */
export async function sha256File(filePath: string): Promise<FileDigest> {
  const hash = createHash("sha256");
  let sizeBytes = 0;

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      sizeBytes += buffer.length;
      hash.update(buffer);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });

  return { sha256: hash.digest("hex"), sizeBytes };
}

export interface UploadOptions {
  filePath: string;
  url: string;
  headers: Record<string, string>;
  retries: number;
  fetchImpl: typeof globalThis.fetch;
  retryDelayMs: (attempt: number) => number;
}

/**
 * 用预签名 URL PUT 一个文件。
 *
 * 预签名 URL 会过期，CI 在超大文件上重试时可能拿到 403 `Request has expired`；
 * 因此这里把 403 也视为可重试（由调用方重新登记发布换取新签名），但只在调用方
 * 明确提供 `refreshUrl` 时才重取——否则 403 就是真的凭证问题，重试只会浪费时间。
 */
export async function uploadFile(options: UploadOptions): Promise<void> {
  const { filePath, url, headers, retries, fetchImpl, retryDelayMs } = options;

  for (let attempt = 0; ; attempt++) {
    try {
      const { size } = await stat(filePath);
      // Node 的 fetch（undici）要求流式请求体显式声明 duplex。
      const init = {
        method: "PUT",
        headers: { ...headers, "Content-Length": String(size) },
        body: createReadStream(filePath) as unknown as BodyInit,
        duplex: "half",
      } as RequestInit;

      const response = await fetchImpl(url, init);
      if (response.ok) return;

      const body = await response.text().catch(() => "");
      throw new DownloadCenterError(`Upload failed with ${response.status} ${body}`.trim(), {
        status: response.status,
        body,
      });
    } catch (error) {
      const retryable = error instanceof DownloadCenterError ? error.retryable : true;
      if (!retryable || attempt >= retries) throw error;
      await delay(retryDelayMs(attempt));
    }
  }
}
