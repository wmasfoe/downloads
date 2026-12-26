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

/** 用预签名 URL PUT 一个文件；签名过期后由调用方重新登记草稿。 */
export async function uploadFile(options: UploadOptions): Promise<void> {
  const { filePath, url, headers, retries, fetchImpl, retryDelayMs } = options;
  const { size } = await stat(filePath);

  for (let attempt = 0; ; attempt++) {
    const stream = createReadStream(filePath);
    let error: DownloadCenterError;
    try {
      // Node 的 fetch（undici）要求流式请求体显式声明 duplex。
      const init = {
        method: "PUT",
        headers: { ...headers, "Content-Length": String(size) },
        body: stream as unknown as BodyInit,
        duplex: "half",
        redirect: "manual",
      } as RequestInit;

      const response = await fetchImpl(url, init);
      await response.body?.cancel().catch(() => {});
      if (response.ok) return;

      // S3 错误正文可能包含预签名请求中的凭据。
      error = new DownloadCenterError(`Upload failed with ${response.status}`, {
        status: response.status,
      });
    } catch {
      error = new DownloadCenterError("Upload request failed");
    } finally {
      stream.destroy();
    }
    if (!error.retryable || attempt >= retries) throw error;
    await delay(retryDelayMs(attempt));
  }
}
