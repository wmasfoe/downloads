/**
 * @file manifest.ts
 * @description 把发布记录投影成对外清单（`/api/:app/releases` 与 `version.json`）。
 *
 * 这层是「记录驱动」的关键：清单不再猜 GitHub Release 的 tag 语义，而是直接读
 * `releases` / `release_assets`。返回值 `null` 表示该应用在记录库里还没有任何已发布版本，
 * 调用方据此回落到历史链路（R2 releases.json → GitHub → 内置快照）。
 */

import {
  desktopLatestSlug,
  platformLabel,
  type AppVersionManifest,
  type PlatformAssetInfo,
  type PlatformLatestSummary,
  type ReleaseAssetInfo,
  type ReleaseCategory,
  type ReleaseInfo,
  routes,
  type ReleaseRecord,
  type ReleasesManifest,
} from "@inkpoint/downloads-contract";
import { formatBytes } from "../shared/format-bytes.ts";
import { compareSemver } from "../releases/semver.ts";

function tagNameFor(record: ReleaseRecord): string {
  if (record.tagName) return record.tagName;
  if (record.category === "android") return `android-v${record.version}`;
  if (record.category === "ios") return `ios-ipa-v${record.version}`;
  return `v${record.version}`;
}

function toReleaseInfo(record: ReleaseRecord, baseUrl: string): ReleaseInfo {
  const assets: ReleaseAssetInfo[] = record.assets
    .filter((asset) => asset.primary)
    .map((asset) => ({
      platform: asset.platform,
      // 标签按记录里的 platform+arch 重算，保证与上传侧的分类规则一致。
      platformLabel: platformLabel(asset.platform, asset.arch),
      fileName: asset.fileName,
      downloadUrl: `${baseUrl}${routes.asset(record.app, record.category, record.version, asset.fileName)}`,
      sizeBytes: asset.sizeBytes,
      formattedSize: formatBytes(asset.sizeBytes),
      // 记录驱动的版本一律有 R2 实体（提交阶段已校验），与 GitHub 代理版本区分开。
      isR2Cached: true,
    }));

  return {
    version: record.version,
    tagName: tagNameFor(record),
    publishedAt: record.publishedAt ?? record.createdAt,
    isLatest: false,
    isPrerelease: record.channel === "beta",
    releaseNotesUrl: record.releaseNotesUrl ?? `${baseUrl}/${record.app}/${record.category}/`,
    assets,
    category: record.category,
  };
}

/** beta 通道的版本会出现在历史列表里，但不能抢走 `latest`：客户端只应被引导到稳定版。 */
function stableOnly(list: ReleaseInfo[]): ReleaseInfo[] {
  return list.filter((release) => !release.isPrerelease);
}

/** 一组版本里的最大 semver（与发布顺序无关）。 */
function newestVersion(list: ReleaseInfo[]): string | undefined {
  return list
    .map((release) => release.version)
    .toSorted(compareSemver)
    .at(-1);
}

function latestSummary(release: ReleaseInfo | undefined): PlatformLatestSummary | undefined {
  if (!release) return undefined;
  const primary = release.assets[0];
  return {
    version: release.version,
    downloadUrl: primary?.downloadUrl,
    fileName: primary?.fileName,
    formattedSize: primary?.formattedSize,
    assets: release.assets,
  };
}

/**
 * 记录 → 全量清单。`publishedAt` 只决定展示顺序，`latest*` 一律按 semver 取最大值：
 * 补发一个旧版本（例如 0.20.9 的热修）不应该把 `latest` 抢走。
 */
export async function buildManifestFromRecords(
  app: string,
  records: ReleaseRecord[],
  baseUrl: string,
): Promise<ReleasesManifest | null> {
  if (records.length === 0) return null;

  const releases = records
    .map((record) => toReleaseInfo(record, baseUrl))
    .toSorted((a, b) => b.publishedAt.localeCompare(a.publishedAt));

  const byCategory = (category: ReleaseCategory): ReleaseInfo[] =>
    releases.filter((release) => release.category === category);

  const desktop = byCategory("desktop");
  const android = byCategory("android");
  const ios = byCategory("ios");

  const latestDesktopVersion = newestVersion(stableOnly(desktop));
  const latestAndroidVersion = newestVersion(stableOnly(android));
  const latestIosVersion = newestVersion(stableOnly(ios));

  // 每个分类只标记排序后的第一条稳定版，与历史清单的 isLatest 语义保持一致。
  for (const list of [desktop, android, ios]) {
    const first = stableOnly(list)[0];
    if (first) first.isLatest = true;
  }

  return {
    app,
    updatedAt: releases[0]?.publishedAt ?? new Date().toISOString(),
    total: releases.length,
    latestVersion: latestDesktopVersion ?? latestAndroidVersion ?? latestIosVersion ?? "",
    latestDesktopVersion,
    latestAndroidVersion,
    latestIosVersion,
    latestReleases: {
      desktop: latestSummary(desktop.find((release) => release.version === latestDesktopVersion)),
      android: latestSummary(android.find((release) => release.version === latestAndroidVersion)),
      ios: latestSummary(ios.find((release) => release.version === latestIosVersion)),
    },
    releases,
  };
}

/**
 * 桌面端槽位优先级：精确架构优先于未标架构与 universal。
 * 同一版本里同时存在 `_aarch64.dmg` 与 `_universal.dmg` 时，Apple Silicon 用户应拿到原生包。
 */
const ARCH_PRIORITY = { arm64: 0, x64: 0, universal: 1, none: 2 } as const;

function pickDesktopAsset(
  record: ReleaseRecord,
  match: (platform: string, arch: string) => boolean,
): ReleaseRecord["assets"][number] | undefined {
  return record.assets
    .filter((asset) => asset.primary && match(asset.platform, asset.arch))
    .toSorted((a, b) => (ARCH_PRIORITY[a.arch] ?? 3) - (ARCH_PRIORITY[b.arch] ?? 3))[0];
}

function toPlatformAsset(
  record: ReleaseRecord,
  asset: ReleaseRecord["assets"][number],
  baseUrl: string,
): PlatformAssetInfo {
  const slug = desktopLatestSlug(asset.platform, asset.arch);
  return {
    version: record.version,
    fileName: asset.fileName,
    downloadUrl: slug
      ? `${baseUrl}${routes.desktopLatest(record.app, slug)}`
      : `${baseUrl}${routes.asset(record.app, record.category, record.version, asset.fileName)}`,
    sizeBytes: asset.sizeBytes,
    sha256: asset.sha256,
  };
}

/**
 * 记录 → 跨端最新版本清单。
 *
 * 桌面端按 arch 分槽（`macos_arm64` / `linux_appimage_arm64` 等），槽位名属于既有契约，
 * 不能随内部字段改名，否则桌面端读 `version.json` 时会静默拿不到更新。
 */
export async function buildVersionManifestFromRecords(
  app: string,
  records: ReleaseRecord[],
  baseUrl: string,
): Promise<AppVersionManifest | null> {
  if (records.length === 0) return null;

  const stable = records.filter((record) => record.channel === "stable");
  const newest = (category: ReleaseCategory): ReleaseRecord | undefined =>
    stable
      .filter((record) => record.category === category)
      .toSorted((a, b) => compareSemver(a.version, b.version))
      .at(-1);

  const desktop = newest("desktop");
  const android = newest("android");
  const ios = newest("ios");

  const manifest: AppVersionManifest = {
    app,
    updatedAt: (desktop ?? android ?? ios)?.publishedAt ?? new Date().toISOString(),
  };

  if (desktop) {
    const macArm = pickDesktopAsset(
      desktop,
      (platform, arch) => platform === "macos-arm64" && arch !== "universal",
    );
    const macUniversal = pickDesktopAsset(
      desktop,
      (platform, arch) => platform === "macos-arm64" && arch === "universal",
    );
    const macX64 = pickDesktopAsset(desktop, (platform) => platform === "macos-x64");
    const winX64 = pickDesktopAsset(desktop, (platform) => platform === "windows-x64");
    const winArm = pickDesktopAsset(desktop, (platform) => platform === "windows-arm64");
    const linuxX64 = pickDesktopAsset(
      desktop,
      (platform, arch) => platform === "linux-appimage" && arch !== "arm64",
    );
    const linuxArm = pickDesktopAsset(
      desktop,
      (platform, arch) => platform === "linux-appimage" && arch === "arm64",
    );
    const debX64 = pickDesktopAsset(
      desktop,
      (platform, arch) => platform === "linux-deb" && arch !== "arm64",
    );
    const debArm = pickDesktopAsset(
      desktop,
      (platform, arch) => platform === "linux-deb" && arch === "arm64",
    );

    // Universal 包两个槽位都能用；但只有 ARM 包时绝不能填 x64 槽位——
    // 那会让 Intel 用户下到一个跑不起来的 dmg，比 404 更糟。
    const macArmAsset = macArm ?? macUniversal;
    const macX64Asset = macX64 ?? macUniversal;

    manifest.desktop = {
      version: desktop.version,
      releaseNotesUrl: desktop.releaseNotesUrl,
      assets: {
        macos_arm64: macArmAsset ? toPlatformAsset(desktop, macArmAsset, baseUrl) : undefined,
        macos_x64: macX64Asset ? toPlatformAsset(desktop, macX64Asset, baseUrl) : undefined,
        windows_x64: winX64 ? toPlatformAsset(desktop, winX64, baseUrl) : undefined,
        windows_arm64: winArm ? toPlatformAsset(desktop, winArm, baseUrl) : undefined,
        linux_appimage: linuxX64 ? toPlatformAsset(desktop, linuxX64, baseUrl) : undefined,
        linux_appimage_arm64: linuxArm ? toPlatformAsset(desktop, linuxArm, baseUrl) : undefined,
        linux_deb: debX64 ? toPlatformAsset(desktop, debX64, baseUrl) : undefined,
        linux_deb_arm64: debArm ? toPlatformAsset(desktop, debArm, baseUrl) : undefined,
      },
    };
  }

  if (android) {
    const apk = pickDesktopAsset(android, (platform) => platform === "android");
    if (apk) {
      manifest.android = {
        version: android.version,
        releaseNotesUrl: android.releaseNotesUrl,
        apk: {
          version: android.version,
          fileName: apk.fileName,
          downloadUrl: `${baseUrl}${routes.androidLatest(app)}`,
          sizeBytes: apk.sizeBytes,
          sha256: apk.sha256,
        },
      };
    }
  }

  if (ios) {
    const ipa = pickDesktopAsset(ios, (platform) => platform === "ios");
    if (ipa) {
      manifest.ios = {
        version: ios.version,
        releaseNotesUrl: ios.releaseNotesUrl,
        ipa: {
          version: ios.version,
          fileName: ipa.fileName,
          downloadUrl: `${baseUrl}${routes.iosLatest(app)}`,
          sizeBytes: ipa.sizeBytes,
          sha256: ipa.sha256,
          unsigned: true,
        },
      };
    }
  }

  return manifest;
}

/** `latest` 路由的 slug → 记录里的 (platform, arch) 谓词。 */
const SLUG_MATCHERS: Record<string, (platform: string, arch: string) => boolean> = {
  macos: (platform, arch) => platform === "macos-arm64" && arch !== "x64",
  "macos-arm64": (platform, arch) => platform === "macos-arm64" && arch !== "x64",
  "macos-x64": (platform) => platform === "macos-x64",
  windows: (platform) => platform === "windows-x64",
  "windows-x64": (platform) => platform === "windows-x64",
  "windows-arm64": (platform) => platform === "windows-arm64",
  linux: (platform, arch) => platform === "linux-appimage" && arch !== "arm64",
  "linux-arm64": (platform, arch) => platform === "linux-appimage" && arch === "arm64",
  "linux-deb": (platform, arch) => platform === "linux-deb" && arch !== "arm64",
  "linux-deb-arm64": (platform, arch) => platform === "linux-deb" && arch === "arm64",
};

export interface LatestAsset {
  version: string;
  fileName: string;
  objectKey: string;
}

/**
 * 解析 `/:app/desktop/:slug/latest`。
 *
 * 版本比较用 semver 而不是发布时间：先发 0.21.3 再补 0.20.9 的热修时，
 * 「latest」必须还是 0.21.3。
 */
export function findLatestAsset(
  records: ReleaseRecord[],
  slug: string,
  category: ReleaseCategory = "desktop",
): LatestAsset | null {
  const matcher =
    SLUG_MATCHERS[slug] ??
    (slug === "android" || slug === "ios" ? (platform: string) => platform === slug : undefined);
  if (!matcher) return null;

  const candidates = records
    .filter((record) => record.category === category && record.channel === "stable")
    .toSorted((a, b) => compareSemver(b.version, a.version));

  for (const record of candidates) {
    const asset = pickDesktopAsset(record, matcher);
    if (asset) {
      return { version: record.version, fileName: asset.fileName, objectKey: asset.objectKey };
    }
  }
  return null;
}
