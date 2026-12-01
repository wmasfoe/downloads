/**
 * @file platform.ts
 * @description 安装包文件名 → 平台/架构的分类规则，以及平台标签、MIME 与 latest 路由 slug。
 *
 * 这些规则原先分散在仓库里的三处（Worker 的 manifest 构建、`scripts/release/sync-r2-releases-manifest.mjs`
 * 的上传侧、官网的下载面板），三份实现经常互相漂移（历史事故：`aarch64` 不含 `arm64` 子串导致 ARM 包发给了 Intel 用户）。
 * 现在只有这一份：SDK 上传时用它决定 `platform/arch`，Worker 展示与路由匹配也用它。
 */

/** 资产平台分类。`updater` 是 Tauri 自动更新产物，`other` 是其余附件。 */
export type ReleasePlatform =
  | "macos-arm64"
  | "macos-x64"
  | "windows-x64"
  | "windows-arm64"
  | "linux-appimage"
  | "linux-deb"
  | "android"
  | "ios"
  | "updater"
  | "other";

/** 资产架构。`universal` 用于同时支持双架构的产物（如 macOS Universal DMG）。 */
export type AssetArch = "arm64" | "x64" | "universal" | "none";

/** 设备的粗分类，决定下载页分组与清单 API 的 `category` 过滤。 */
export type ReleaseCategory = "desktop" | "android" | "ios";

/** 发布通道。`beta` 通道的版本不参与 `latest` 解析。 */
export type ReleaseChannel = "stable" | "beta";

export interface PlatformClassification {
  readonly platform: ReleasePlatform;
  readonly arch: AssetArch;
  readonly platformLabel: string;
  readonly category: ReleaseCategory;
}

/**
 * 架构归一化：安装包文件名混用 `aarch64/arm64` 与 `amd64/x86_64/x64` 四种写法，必须同时识别。
 * `aarch64` 不包含 `arm64` 子串，因此不能用 `includes("arm64")` 单独判断。
 */
export function isArm64AssetName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.includes("arm64") || lower.includes("aarch64");
}

export function isX64AssetName(name: string): boolean {
  const lower = name.toLowerCase();
  if (isArm64AssetName(lower)) return false;
  return lower.includes("x64") || lower.includes("x86_64") || lower.includes("amd64");
}

/** 是否明确标称 Universal（双架构）产物。 */
export function isUniversalAssetName(name: string): boolean {
  return name.toLowerCase().includes("universal");
}

const LABELS: Record<ReleasePlatform, string> = {
  "macos-arm64": "macOS (Apple Silicon) · DMG",
  "macos-x64": "macOS (Intel) · DMG",
  "windows-x64": "Windows (x64) · Setup",
  "windows-arm64": "Windows (ARM64) · Setup",
  "linux-appimage": "Linux · AppImage",
  "linux-deb": "Linux · DEB",
  android: "Android · APK",
  ios: "iOS · 未签名 IPA（自签安装）",
  updater: "Tauri 自动更新包",
  other: "其他附件",
};

export function platformLabel(platform: ReleasePlatform, arch: AssetArch = "none"): string {
  if (platform === "linux-appimage" || platform === "linux-deb") {
    const kind = platform === "linux-deb" ? "DEB" : "AppImage";
    if (arch === "arm64") return `Linux (ARM64) · ${kind}`;
    if (arch === "x64") return `Linux (x86_64) · ${kind}`;
    return `Linux · ${kind}`;
  }
  return LABELS[platform];
}

/**
 * 按文件名推断平台与架构。
 *
 * 判据只看文件名（发版产物的命名是仓库约定的一部分），不做 MIME/内容嗅探：
 * 上传侧与展示侧必须得出完全一致的结果，否则会产生「页面显示 ARM 包、实际文件是 x64」的错配。
 */
export function classifyAssetFile(fileName: string): PlatformClassification {
  const lower = fileName.toLowerCase();
  const arm64 = isArm64AssetName(lower);
  const x64 = isX64AssetName(lower);
  const universal = isUniversalAssetName(lower);

  const arch: AssetArch = universal ? "universal" : arm64 ? "arm64" : x64 ? "x64" : "none";

  const make = (platform: ReleasePlatform): PlatformClassification => {
    const category: ReleaseCategory =
      platform === "android" ? "android" : platform === "ios" ? "ios" : "desktop";
    // 签名文件与自动更新压缩包属于 desktop 发布的一部分，但不是用户直接下载的安装包。
    return { platform, arch, platformLabel: platformLabel(platform, arch), category };
  };

  if (lower.endsWith(".dmg")) {
    // Apple Silicon 产物历史上没有架构后缀，因此「非 x64」默认按 arm64 处理。
    if (universal) return { ...make("macos-arm64"), platformLabel: "macOS (Universal) · DMG" };
    return make(x64 ? "macos-x64" : "macos-arm64");
  }
  if (lower.endsWith(".exe")) return make(arm64 ? "windows-arm64" : "windows-x64");
  if (lower.endsWith(".msi")) return make(arm64 ? "windows-arm64" : "windows-x64");
  if (lower.endsWith(".appimage")) return make("linux-appimage");
  if (lower.endsWith(".deb")) return make("linux-deb");
  if (lower.endsWith(".apk")) return make("android");
  if (lower.endsWith(".ipa")) return make("ios");
  if (lower.endsWith(".sig") || lower.endsWith(".tar.gz") || lower.endsWith(".nsis.zip")) {
    return make("updater");
  }
  return make("other");
}

/**
 * 资产是否参与「用户可直接下载」的展示。
 *
 * `.sig`、`.zsync`、`updater.json` 这类附属产物必须能上传（客户端更新要用），
 * 但不能出现在下载页的主列表里，否则用户会点到一个 420 字节的签名文件。
 */
export function isPrimaryDownloadAsset(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".sig") || lower.endsWith(".zsync")) return false;
  if (lower.endsWith(".json")) return false;
  return true;
}

/**
 * 键一律是 `platform:arch`，不留「裸 platform 键」：
 * 混用两种键形会让 `macos-x64` 这种自带架构的平台名查不到自己（历史 bug）。
 */
const DESKTOP_LATEST_SLUG: Record<string, string> = {
  "macos-arm64:arm64": "macos",
  "macos-arm64:universal": "macos",
  "macos-arm64:none": "macos",
  "macos-x64:x64": "macos-x64",
  "macos-x64:none": "macos-x64",
  "windows-x64:x64": "windows",
  "windows-x64:none": "windows",
  "windows-arm64:arm64": "windows-arm64",
  "windows-arm64:none": "windows-arm64",
  "linux-appimage:none": "linux",
  "linux-appimage:x64": "linux",
  "linux-appimage:arm64": "linux-arm64",
  "linux-deb:none": "linux-deb",
  "linux-deb:x64": "linux-deb",
  "linux-deb:arm64": "linux-deb-arm64",
};

/**
 * 平台 + 架构 → `/<app>/desktop/<slug>/latest` 里的 slug。
 *
 * 未知组合返回 `undefined`：宁可让调用方显式回退到版本化下载地址，
 * 也不要拼一个 Worker 不认识的 slug（会 404）。
 */
export function desktopLatestSlug(platform: ReleasePlatform, arch: AssetArch): string | undefined {
  return DESKTOP_LATEST_SLUG[`${platform}:${arch}`];
}

const MIME_TYPES: Record<string, string> = {
  dmg: "application/x-apple-diskimage",
  exe: "application/x-msdownload",
  msi: "application/x-msi",
  appimage: "application/x-executable",
  deb: "application/vnd.debian.binary-package",
  apk: "application/vnd.android.package-archive",
  ipa: "application/octet-stream",
  gz: "application/gzip",
  zip: "application/zip",
  zsync: "application/octet-stream",
  sig: "text/plain",
  json: "application/json",
};

/** 按扩展名推断 MIME。`AppImage` 大小写混用，因此统一转小写后比较。 */
export function getMimeType(fileName: string): string {
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  return MIME_TYPES[ext] || "application/octet-stream";
}
