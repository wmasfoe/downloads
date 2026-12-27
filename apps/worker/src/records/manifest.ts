/**
 * @file manifest.ts
 * @description 把发布记录投影成对外清单（`/api/:app/releases` 与 `version.json`）。
 *
 */

import {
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
} from "@jiaqili/downloads-contract";
import { formatBytes } from "../shared/format-bytes.ts";
import { compareStableChannelVersions, isStableVersion } from "../releases/semver.ts";
import type { CatalogRecord } from "./releases.ts";

function tagNameFor(record: ReleaseRecord): string {
  if (record.tagName) return record.tagName;
  if (record.category === "android") return `android-v${record.version}`;
  if (record.category === "ios") return `ios-ipa-v${record.version}`;
  return `v${record.version}`;
}

export function toReleaseInfo(record: ReleaseRecord, baseUrl: string): ReleaseInfo {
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
    isPrerelease: record.channel !== "stable" || !isStableVersion(record.version),
    releaseNotesUrl: record.releaseNotesUrl ?? `${baseUrl}/${record.app}/${record.category}/`,
    assets,
    category: record.category,
  };
}

export const RELEASE_CATEGORIES = ["desktop", "android", "ios"] as const;

export function newestStableRelease(
  records: CatalogRecord[],
  category: ReleaseCategory,
): CatalogRecord | undefined {
  const selected = records
    .filter(
      (record) =>
        record.status === "published" &&
        record.category === category &&
        record.channel === "stable",
    )
    .toSorted(
      (a, b) =>
        Number(Boolean(a.legacyBaseline)) - Number(Boolean(b.legacyBaseline)) ||
        compareStableChannelVersions(b.version, a.version) ||
        b.createdAt.localeCompare(a.createdAt) ||
        b.id.localeCompare(a.id),
    )
    .at(0);
  return selected?.unavailable ? undefined : selected;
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
  const published = records.filter((record) => record.status === "published");
  const latest = new Map(
    RELEASE_CATEGORIES.map((category) => [
      category,
      newestStableRelease(published, category)?.version,
    ]),
  );
  return published.length
    ? summarizeReleases(
        app,
        published.map((record) => toReleaseInfo(record, baseUrl)),
        (release) => latest.get(release.category as ReleaseCategory) === release.version,
      )
    : null;
}

export function summarizeReleases(
  app: string,
  entries: ReleaseInfo[],
  eligibleForLatest: (release: ReleaseInfo) => boolean = (release) =>
    !release.isPrerelease && isStableVersion(release.version),
): ReleasesManifest {
  const releases = entries
    .map((release) => ({ ...release, isLatest: false }))
    .toSorted((a, b) => b.publishedAt.localeCompare(a.publishedAt));

  function latest(category: ReleaseCategory): ReleaseInfo | undefined {
    const release = releases
      .filter((entry) => entry.category === category && eligibleForLatest(entry))
      .toSorted((a, b) => compareStableChannelVersions(b.version, a.version))
      .at(0);
    if (release) release.isLatest = true;
    return release;
  }

  const desktop = latest("desktop");
  const android = latest("android");
  const ios = latest("ios");

  return {
    app,
    updatedAt: releases[0]?.publishedAt ?? new Date().toISOString(),
    total: releases.length,
    latestVersion: desktop?.version ?? android?.version ?? ios?.version ?? "",
    latestDesktopVersion: desktop?.version,
    latestAndroidVersion: android?.version,
    latestIosVersion: ios?.version,
    latestReleases: {
      desktop: latestSummary(desktop),
      android: latestSummary(android),
      ios: latestSummary(ios),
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
    .toSorted(
      (a, b) =>
        (ARCH_PRIORITY[a.arch] ?? 3) - (ARCH_PRIORITY[b.arch] ?? 3) ||
        (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0),
    )[0];
}

function toPlatformAsset(
  record: ReleaseRecord,
  asset: ReleaseRecord["assets"][number] | undefined,
  baseUrl: string,
  slug: string,
): PlatformAssetInfo | undefined {
  if (!asset) return undefined;
  return {
    version: record.version,
    fileName: asset.fileName,
    downloadUrl: `${baseUrl}${routes.desktopLatest(record.app, slug)}`,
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

  const desktop = newestStableRelease(records, "desktop");
  const android = newestStableRelease(records, "android");
  const ios = newestStableRelease(records, "ios");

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
        macos_arm64: toPlatformAsset(desktop, macArmAsset, baseUrl, "macos"),
        macos_x64: toPlatformAsset(desktop, macX64Asset, baseUrl, "macos-x64"),
        windows_x64: toPlatformAsset(desktop, winX64, baseUrl, "windows"),
        windows_arm64: toPlatformAsset(desktop, winArm, baseUrl, "windows-arm64"),
        linux_appimage: toPlatformAsset(desktop, linuxX64, baseUrl, "linux"),
        linux_appimage_arm64: toPlatformAsset(desktop, linuxArm, baseUrl, "linux-arm64"),
        linux_deb: toPlatformAsset(desktop, debX64, baseUrl, "linux-deb"),
        linux_deb_arm64: toPlatformAsset(desktop, debArm, baseUrl, "linux-deb-arm64"),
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
  "macos-x64": (platform, arch) =>
    platform === "macos-x64" || (platform === "macos-arm64" && arch === "universal"),
  windows: (platform) => platform === "windows-x64",
  "windows-x64": (platform) => platform === "windows-x64",
  "windows-arm64": (platform) => platform === "windows-arm64",
  linux: (platform, arch) => platform === "linux-appimage" && arch !== "arm64",
  "linux-arm64": (platform, arch) => platform === "linux-appimage" && arch === "arm64",
  "linux-deb": (platform, arch) => platform === "linux-deb" && arch !== "arm64",
  "linux-deb-arm64": (platform, arch) => platform === "linux-deb" && arch === "arm64",
};

const DESKTOP_ALIASES = new Map([
  ["mac", "macos"],
  ["mac-arm64", "macos-arm64"],
  ["mac-intel", "macos-x64"],
  ["win", "windows"],
  ["win-x64", "windows-x64"],
  ["win-arm64", "windows-arm64"],
  ["linux-x64", "linux"],
  ["linux-amd64", "linux"],
  ["appimage", "linux"],
  ["linux-aarch64", "linux-arm64"],
  ["appimage-arm64", "linux-arm64"],
  ["deb", "linux-deb"],
  ["deb-x64", "linux-deb"],
  ["linux-deb-aarch64", "linux-deb-arm64"],
  ["deb-arm64", "linux-deb-arm64"],
  ["deb-aarch64", "linux-deb-arm64"],
]);

export function desktopSlug(value: string): string | undefined {
  const slug = value.toLowerCase();
  return DESKTOP_ALIASES.get(slug) ?? (Object.hasOwn(SLUG_MATCHERS, slug) ? slug : undefined);
}

export function matchDesktopSlot(slug: string, platform: string, arch: string): boolean {
  return SLUG_MATCHERS[slug]?.(platform, arch) ?? false;
}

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
    SLUG_MATCHERS[desktopSlug(slug) ?? ""] ??
    (slug === "android" || slug === "ios" ? (platform: string) => platform === slug : undefined);
  if (!matcher) return null;

  const record = newestStableRelease(records, category);
  if (!record) return null;
  const asset = pickDesktopAsset(record, matcher);
  return asset
    ? { version: record.version, fileName: asset.fileName, objectKey: asset.objectKey }
    : null;
}
