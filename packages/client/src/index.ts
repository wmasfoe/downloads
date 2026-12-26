/**
 * @file index.ts
 * @description 下载中心客户端：读写公开清单，并把一次发布拆成「登记 → 直传 → 提交」。
 *
 * 典型用法见 README；GitHub Action 只是本模块的一层壳，因此 harness 里的行为
 * （重试、校验、并发）与在 Node 脚本里手写调用完全一致，不会出现两套语义。
 */

import {
  routes,
  type AssetArch,
  type CompleteReleaseResponse,
  type CreateReleaseRequest,
  type CreateReleaseResponse,
  type ReleaseCategory,
  type ReleaseChannel,
  type ReleasePlatform,
  type ReleaseRecord,
} from "@inkpoint/downloads-contract";
import { DownloadCenterError, defaultRetryDelay, requestJson } from "./http.ts";
import { planPublish } from "./plan.ts";
import {
  createDownloadCenterReader,
  type DownloadCenterReader,
  type DownloadCenterReaderOptions,
} from "./read.ts";
import { sha256File, uploadFile } from "./upload.ts";

export { DownloadCenterError } from "./http.ts";
export { sha256File } from "./upload.ts";

// 契约类型从 SDK 再导出一次是刻意的：调用方只想 `npm i @inkpoint/downloads-client`，
// 不该被迫再引一个包才能给 `publish()` 的返回值标注类型。实现仍然只有契约包一份。
export type {
  AppVersionManifest,
  CompleteReleaseResponse,
  CreateReleaseRequest,
  CreateReleaseResponse,
  PublishAssetRequest,
  ReleaseAssetRecord,
  ReleaseCategory,
  ReleaseChannel,
  ReleasePlatform,
  ReleaseRecord,
  ReleasesManifest,
} from "@inkpoint/downloads-contract";

/** 一个待发布文件。`fileName` 默认取磁盘文件名（它同时决定最终 URL）。 */
export interface PublishFile {
  path: string;
  fileName?: string;
  platform?: ReleasePlatform;
  arch?: AssetArch;
  contentType?: string;
  /** 预计算的 sha256；省略时由 SDK 流式计算。 */
  sha256?: string;
}

export interface PublishOptions {
  app: string;
  version: string;
  files: PublishFile[];
  category?: ReleaseCategory;
  channel?: ReleaseChannel;
  notes?: string;
  releaseNotesUrl?: string;
  tagName?: string;
  /** 并行上传数，默认 3。GitHub runner 的出口带宽通常在这个量级就饱和。 */
  concurrency?: number;
  /** 进度回调（CLI 用它打印，Action 用它写日志分组）。 */
  onProgress?: (event: PublishProgressEvent) => void;
}

export type PublishProgressEvent =
  | { stage: "hash"; fileName: string; index: number; total: number }
  | { stage: "upload"; fileName: string; index: number; total: number }
  | { stage: "uploaded"; fileName: string; index: number; total: number }
  | { stage: "complete"; releaseId: string };

export interface DownloadCenterOptions extends DownloadCenterReaderOptions {
  /** 发布令牌（`dct_` 前缀）。读取公开清单时不需要。 */
  token?: string;
}

export interface DownloadCenter extends DownloadCenterReader {
  createRelease(app: string, request: CreateReleaseRequest): Promise<CreateReleaseResponse>;
  completeRelease(app: string, releaseId: string): Promise<CompleteReleaseResponse>;
  yankRelease(app: string, releaseId: string): Promise<ReleaseRecord>;
  purge(app: string): Promise<{ purged: string[] }>;
  publish(options: PublishOptions): Promise<CompleteReleaseResponse>;
}

export function createDownloadCenter(options: DownloadCenterOptions): DownloadCenter {
  const { baseUrl } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const retries = options.retries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? defaultRetryDelay;

  const call = <T>(path: string, method: string, body?: unknown): Promise<T> => {
    const token = requireToken(options.token);
    return requestJson<T>({
      baseUrl,
      path,
      method,
      body,
      retries,
      fetchImpl,
      retryDelayMs,
      init: { headers: { Authorization: `Bearer ${token}` }, redirect: "manual" },
    }).catch((error: unknown) => {
      throw redactPublishError(error, token, method, path);
    });
  };

  const center: DownloadCenter = {
    ...createDownloadCenterReader({ baseUrl, fetch: fetchImpl, retries, retryDelayMs }),
    createRelease: (app, request) => call(routes.publishReleases(app), "POST", request),
    completeRelease: (app, releaseId) => call(routes.completeRelease(app, releaseId), "POST"),
    async yankRelease(app, releaseId) {
      const { release } = await call<{ release: ReleaseRecord }>(
        routes.yankRelease(app, releaseId),
        "DELETE",
      );
      return release;
    },
    purge: (app) => call(routes.publishPurge(app), "POST"),

    async publish(publishOptions) {
      const { app, version, onProgress } = publishOptions;
      const { category, files } = await planPublish(publishOptions);
      requireToken(options.token);
      const total = files.length;
      const assets = [];
      for (const [index, { path, asset }] of files.entries()) {
        const { fileName } = asset;
        onProgress?.({ stage: "hash", fileName, index, total: files.length });
        const sha256 = asset.sha256 ?? (await sha256File(path)).sha256;
        assets.push({ ...asset, sha256 });
      }

      // 2. 登记发布，换取预签名直传地址。
      const created = await center.createRelease(app, {
        version,
        category,
        channel: publishOptions.channel,
        notes: publishOptions.notes,
        releaseNotesUrl: publishOptions.releaseNotesUrl,
        tagName: publishOptions.tagName,
        assets,
      });

      const uploadsByFile = new Map(created.uploads.map((upload) => [upload.fileName, upload]));
      const queue = files.map(({ path, asset }, index) => {
        const { fileName } = asset;
        const upload = uploadsByFile.get(fileName);
        if (!upload) {
          throw new DownloadCenterError(`server did not return an upload URL for ${fileName}`, {
            code: "invalid_request",
          });
        }
        return { path, fileName, index, upload };
      });

      // 上传失败后等已经开始的 PUT 结束，再允许调用方重试同一草稿。
      let cursor = 0;
      let uploadFailed = false;
      const worker = async (): Promise<void> => {
        try {
          while (cursor < queue.length) {
            if (uploadFailed) return;
            const { path, fileName, index, upload } = queue[cursor++];
            onProgress?.({ stage: "upload", fileName, index, total });
            await uploadFile({
              filePath: path,
              url: upload.url,
              headers: upload.headers,
              retries,
              fetchImpl,
              retryDelayMs,
            });
            onProgress?.({ stage: "uploaded", fileName, index, total });
          }
        } catch (error) {
          uploadFailed = true;
          throw error;
        }
      };

      const concurrency = Math.min(publishOptions.concurrency ?? 3, total);
      const results = await Promise.allSettled(Array.from({ length: concurrency }, worker));
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;

      // 4. 提交：服务端核对对象已落盘，写发布记录并让新版本对外可见。
      onProgress?.({ stage: "complete", releaseId: created.release.id });
      return center.completeRelease(app, created.release.id);
    },
  };

  return center;
}

function redactPublishError(
  error: unknown,
  token: string,
  method: string,
  path: string,
): DownloadCenterError {
  if (!(error instanceof DownloadCenterError)) {
    return new DownloadCenterError(`${method} ${path} request failed`);
  }
  const redact = (value: string) =>
    value
      .replaceAll(token, "[redacted]")
      .replace(/(X-Amz-(?:Credential|Security-Token|Signature)=)[^&\s"'<>]+/gi, "$1[redacted]");
  const body =
    error.body === undefined
      ? undefined
      : JSON.parse(
          JSON.stringify(error.body, (_key, value: unknown) =>
            typeof value === "string" ? redact(value) : value,
          ),
        );
  return new DownloadCenterError(redact(error.message), {
    status: error.status,
    code: error.code,
    body,
  });
}

function requireToken(token: string | undefined): string {
  if (!token) {
    throw new DownloadCenterError("publish requires a token (dct_...)", {
      code: "unauthorized",
    });
  }
  return token;
}
