/**
 * @file index.ts
 * @description 下载中心客户端：读写公开清单，并把一次发布拆成「登记 → 直传 → 提交」。
 *
 * 典型用法见 README；GitHub Action 只是本模块的一层壳，因此 harness 里的行为
 * （重试、校验、并发）与在 Node 脚本里手写调用完全一致，不会出现两套语义。
 */

import { basename } from "node:path";
import {
  classifyAssetFile,
  getMimeType,
  routes,
  type AppVersionManifest,
  type AssetArch,
  type CompleteReleaseResponse,
  type CreateReleaseRequest,
  type CreateReleaseResponse,
  type PublishAssetRequest,
  type ReleaseCategory,
  type ReleaseChannel,
  type ReleasePlatform,
  type ReleaseRecord,
  type ReleasesManifest,
} from "@inkpoint/downloads-contract";
import { DownloadCenterError, defaultRetryDelay, requestJson } from "./http.ts";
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

export interface DownloadCenterOptions {
  /** 下载中心地址，例如 `https://download.jiaqi.im`。 */
  baseUrl: string;
  /** 发布令牌（`dct_` 前缀）。读取公开清单时不需要。 */
  token?: string;
  fetch?: typeof globalThis.fetch;
  /** 单个请求的重试次数，默认 3。 */
  retries?: number;
  retryDelayMs?: (attempt: number) => number;
}

export interface DownloadCenter {
  listReleases(app: string): Promise<ReleasesManifest>;
  getVersionManifest(app: string): Promise<AppVersionManifest>;
  createRelease(app: string, request: CreateReleaseRequest): Promise<CreateReleaseResponse>;
  completeRelease(app: string, releaseId: string): Promise<CompleteReleaseResponse>;
  yankRelease(app: string, releaseId: string): Promise<ReleaseRecord>;
  purge(app: string): Promise<{ purged: string[] }>;
  publish(options: PublishOptions): Promise<CompleteReleaseResponse>;
}

export function createDownloadCenter(options: DownloadCenterOptions): DownloadCenter {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const retries = options.retries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? defaultRetryDelay;

  const call = <T>(path: string, method: string, body?: unknown, auth = true): Promise<T> =>
    requestJson<T>({
      baseUrl,
      path,
      method,
      body,
      retries,
      fetchImpl,
      retryDelayMs,
      token: auth ? requireToken(options.token) : undefined,
    });

  const center: DownloadCenter = {
    listReleases: (app) => call(routes.releases(app), "GET", undefined, false),
    getVersionManifest: (app) => call(routes.versionJson(app), "GET", undefined, false),
    createRelease: (app, request) => call(routes.publishReleases(app), "POST", request),
    completeRelease: (app, releaseId) => call(routes.completeRelease(app, releaseId), "POST"),
    yankRelease: (app, releaseId) => call(routes.yankRelease(app, releaseId), "DELETE"),
    purge: (app) => call(routes.publishPurge(app), "POST"),

    async publish(publishOptions) {
      const { app, version, files, onProgress } = publishOptions;
      if (files.length === 0) {
        throw new DownloadCenterError("publish requires at least one file", {
          code: "invalid_request",
        });
      }

      // 1. 计算摘要并确定最终文件名：文件名会进入对象键与下载 URL，重复即冲突。
      const seen = new Set<string>();
      const assets: PublishAssetRequest[] = [];
      const digests = new Map<string, { sha256: string; sizeBytes: number }>();

      for (const [index, file] of files.entries()) {
        const fileName = file.fileName ?? basename(file.path);
        if (seen.has(fileName)) {
          throw new DownloadCenterError(`duplicate file name in publish request: ${fileName}`, {
            code: "invalid_request",
          });
        }
        seen.add(fileName);

        onProgress?.({ stage: "hash", fileName, index, total: files.length });
        const digest =
          file.sha256 !== undefined
            ? { sha256: file.sha256, sizeBytes: (await sha256File(file.path)).sizeBytes }
            : await sha256File(file.path);
        digests.set(fileName, digest);

        const classification = classifyAssetFile(fileName);
        assets.push({
          fileName,
          platform: file.platform ?? classification.platform,
          arch: file.arch ?? classification.arch,
          contentType: file.contentType ?? getMimeType(fileName),
          sha256: digest.sha256,
        });
      }

      // 2. 登记发布，换取预签名直传地址。
      const created = await center.createRelease(app, {
        version,
        category: publishOptions.category,
        channel: publishOptions.channel,
        notes: publishOptions.notes,
        releaseNotesUrl: publishOptions.releaseNotesUrl,
        tagName: publishOptions.tagName,
        assets,
      });

      const uploadsByFile = new Map(created.uploads.map((upload) => [upload.fileName, upload]));
      const queue = files.map((file, index) => ({ file, index }));
      let cursor = 0;
      const total = files.length;

      // 3. 限并发上传：每个 worker 从队列里取下一个文件，直到取完。
      const worker = async (): Promise<void> => {
        while (cursor < queue.length) {
          const { file, index } = queue[cursor++];
          const fileName = file.fileName ?? basename(file.path);
          const upload = uploadsByFile.get(fileName);
          if (!upload) {
            throw new DownloadCenterError(`server did not return an upload URL for ${fileName}`, {
              code: "invalid_request",
            });
          }
          onProgress?.({ stage: "upload", fileName, index, total });
          await uploadFile({
            filePath: file.path,
            url: upload.url,
            headers: upload.headers,
            retries,
            fetchImpl,
            retryDelayMs,
          });
          onProgress?.({ stage: "uploaded", fileName, index, total });
        }
      };

      const concurrency = Math.max(1, Math.min(publishOptions.concurrency ?? 3, total));
      await Promise.all(Array.from({ length: concurrency }, worker));

      // 4. 提交：服务端核对对象已落盘，写发布记录并让新版本对外可见。
      onProgress?.({ stage: "complete", releaseId: created.release.id });
      return center.completeRelease(app, created.release.id);
    },
  };

  return center;
}

function requireToken(token: string | undefined): string {
  if (!token) {
    throw new DownloadCenterError("publish requires a token (dct_...)", {
      code: "unauthorized",
    });
  }
  return token;
}
