/**
 * @file manifest.ts
 * @description 读 API 的响应形状（`/api/:app/releases`、`/api/:app/version.json`）。
 *
 * 这些类型被官网、桌面端更新器与第三方消费方直接读取，属于**对外契约**，
 * 因此从 Worker 内部搬到本包，并由 Worker 反向依赖。字段名不要为了内部整洁而重命名。
 */

import type { ReleaseCategory, ReleasePlatform } from "./platform.ts";

/** `version.json` 里的单个平台安装包描述。 */
export interface PlatformAssetInfo {
  version: string;
  fileName: string;
  downloadUrl: string;
  sizeBytes?: number;
  sha256?: string;
}

/** 应用的跨端最新版本清单（`/api/:app/version.json`）。 */
export interface AppVersionManifest {
  app: string;
  updatedAt: string;
  desktop?: {
    version: string;
    releaseNotesUrl?: string;
    assets: {
      macos_arm64?: PlatformAssetInfo;
      macos_x64?: PlatformAssetInfo;
      windows_x64?: PlatformAssetInfo;
      windows_arm64?: PlatformAssetInfo;
      linux_appimage?: PlatformAssetInfo;
      /** Linux ARM64 AppImage（与 linux_appimage 固定为 x64 对应，避免按架构发错包） */
      linux_appimage_arm64?: PlatformAssetInfo;
      linux_deb?: PlatformAssetInfo;
      /** Linux ARM64 DEB（与 linux_deb 固定为 x64 对应） */
      linux_deb_arm64?: PlatformAssetInfo;
    };
  };
  android?: {
    version: string;
    releaseNotesUrl?: string;
    apk: PlatformAssetInfo;
  };
  /**
   * iOS 未签名 IPA 通道：分发网关通过 `/:app/ios/latest` 提供直链，
   * 用户侧自签后安装。
   */
  ios?: {
    version: string;
    releaseNotesUrl?: string;
    ipa?: PlatformAssetInfo & {
      /** 未签名包（自签工具重签后方可安装） */
      unsigned?: boolean;
      minimumOSVersion?: string;
    };
    /** 历史字段：曾经预留的 TestFlight / App Store 通道 */
    testFlightUrl?: string;
    appStoreUrl?: string;
  };
}

/** 历史版本列表里的单个文件。 */
export interface ReleaseAssetInfo {
  platform: ReleasePlatform;
  platformLabel: string;
  fileName: string;
  downloadUrl: string;
  sizeBytes: number;
  formattedSize: string;
  /** 是否已经落在 R2 上（未落盘的历史版本走 GitHub 边缘代理） */
  isR2Cached?: boolean;
}

/** 历史版本列表里的单个版本。 */
export interface ReleaseInfo {
  version: string;
  tagName: string;
  publishedAt: string;
  isLatest: boolean;
  isPrerelease: boolean;
  releaseNotesUrl: string;
  assets: ReleaseAssetInfo[];
  category?: ReleaseCategory | "all";
}

/** 单个平台的最新版本摘要。 */
export interface PlatformLatestSummary {
  version: string;
  downloadUrl?: string;
  fileName?: string;
  formattedSize?: string;
  /** 平台说明文案（如 iOS 的「未签名 IPA（自签安装）」） */
  platformLabel?: string;
  assets?: ReleaseAssetInfo[];
}

/** 全量历史版本清单（`/api/:app/releases`）。 */
export interface ReleasesManifest {
  app: string;
  updatedAt: string;
  total: number;
  latestVersion: string;
  latestDesktopVersion?: string;
  latestAndroidVersion?: string;
  latestIosVersion?: string;
  latestReleases?: {
    desktop?: PlatformLatestSummary;
    android?: PlatformLatestSummary;
    ios?: PlatformLatestSummary;
  };
  releases: ReleaseInfo[];
}
