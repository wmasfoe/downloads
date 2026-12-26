import {
  routes,
  type AppVersionManifest,
  type ReleasesManifest,
} from "@inkpoint/downloads-contract";
import { defaultRetryDelay, requestJson } from "./http.ts";

export { DownloadCenterError } from "./http.ts";
export type { AppVersionManifest, ReleasesManifest } from "@inkpoint/downloads-contract";

export interface DownloadCenterReaderOptions {
  /** 下载中心地址，例如 `https://download.jiaqi.im`。 */
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
  /** 单个请求的重试次数，默认 3。 */
  retries?: number;
  retryDelayMs?: (attempt: number) => number;
}

export interface DownloadCenterReader {
  listReleases(app: string): Promise<ReleasesManifest>;
  getVersionManifest(app: string): Promise<AppVersionManifest>;
}

export function createDownloadCenterReader(
  options: DownloadCenterReaderOptions,
): DownloadCenterReader {
  const get = <T>(path: string): Promise<T> =>
    requestJson<T>({
      baseUrl: options.baseUrl,
      path,
      method: "GET",
      retries: options.retries ?? 3,
      fetchImpl: options.fetch ?? globalThis.fetch,
      retryDelayMs: options.retryDelayMs ?? defaultRetryDelay,
    });

  return {
    listReleases: (app) => get(routes.releases(app)),
    getVersionManifest: (app) => get(routes.versionJson(app)),
  };
}
