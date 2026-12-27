import {
  classifyAssetFile,
  desktopLatestSlug,
  routes,
  type AppVersionManifest,
  type PlatformAssetInfo,
  type ReleaseAssetInfo,
  type ReleaseCategory,
  type ReleaseInfo,
  type ReleasesManifest,
} from "@jiaqili/downloads-contract";
import { fetchAllGitHubReleases } from "../distribution/github-releases.ts";
import { getDb, LEGACY_APP_ID } from "../records/apps.ts";
import {
  buildVersionManifestFromRecords,
  newestStableRelease,
  RELEASE_CATEGORIES,
  summarizeReleases,
  toReleaseInfo,
} from "../records/manifest.ts";
import { listAppReleases, type CatalogRecord } from "../records/releases.ts";
import { rewriteDistributionUrl } from "../router/purge.ts";
import { formatBytes } from "../shared/format-bytes.ts";
import type { Env } from "../types.ts";
import fallbackManifest from "../fallback-releases.json";
import { isStableVersion } from "./semver.ts";

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SNAPSHOT = fallbackManifest as ReleasesManifest;

export function legacyVersion(value: string): string | undefined {
  const version = value.replace(/^(?:(?:desktop|android|mobile|ios-ipa)-)?v/i, "");
  return VERSION.test(version) ? version : undefined;
}

function releaseKey(category: string | undefined, version: string): string {
  return `${category}/${version}`;
}

async function readStoredJson<T>(env: Env, key: string): Promise<T | undefined> {
  const object = await env.RELEASE_BUCKET?.get(key);
  if (!object) return undefined;
  return JSON.parse(await object.text()) as T;
}

export async function readLegacyVersion(env: Env): Promise<AppVersionManifest | undefined> {
  const manifest = await readStoredJson<AppVersionManifest>(env, `${LEGACY_APP_ID}/version.json`);
  return manifest && (!manifest.app || manifest.app === LEGACY_APP_ID) ? manifest : undefined;
}

function legacyAsset(
  origin: string,
  category: ReleaseCategory,
  version: string,
  fileName: string,
  sizeBytes: number,
  isR2Cached: boolean,
): ReleaseAssetInfo {
  const { platform, platformLabel } = classifyAssetFile(fileName);
  return {
    platform,
    platformLabel,
    fileName,
    downloadUrl: origin + routes.asset(LEGACY_APP_ID, category, version, fileName),
    sizeBytes,
    formattedSize: formatBytes(sizeBytes),
    isR2Cached,
  };
}

function legacyTag(category: ReleaseCategory, version: string): string {
  if (category === "desktop") return `v${version}`;
  return `${category === "ios" ? "ios-ipa" : "android"}-v${version}`;
}

function categoryFromTag(tag: string): ReleaseCategory | undefined {
  if (/^(android|mobile)-v/i.test(tag)) return "android";
  if (/^ios-ipa-v/i.test(tag)) return "ios";
  if (/^(desktop-)?v/i.test(tag)) return "desktop";
  return undefined;
}

function mergeAssets(
  preferred: ReleaseAssetInfo[],
  additional: ReleaseAssetInfo[],
): ReleaseAssetInfo[] {
  const byName = new Map(preferred.map((asset) => [asset.fileName, asset]));
  for (const asset of additional) {
    if (!byName.has(asset.fileName)) byName.set(asset.fileName, asset);
  }
  return [...byName.values()];
}

export function isLegacyLatestEligible(release: ReleaseInfo): boolean {
  // Inkpoint's old mobile channels label their artifacts Beta or unsigned.
  // Their fixed historical links select by the numeric version without changing those labels.
  return (
    isStableVersion(release.version) && (!release.isPrerelease || release.category !== "desktop")
  );
}

export async function loadLegacyReleases(
  githubRepo: string,
  env: Env,
  origin: string,
  versionManifest: AppVersionManifest | undefined,
  options: {
    includeGitHub?: boolean;
    includeUnlistedMobileObjects?: boolean;
    drafts?: Set<string>;
  } = {},
): Promise<ReleaseInfo[]> {
  const releases = new Map<string, ReleaseInfo>();
  const stored = await readStoredJson<ReleasesManifest>(env, `${LEGACY_APP_ID}/releases.json`);

  function add(entry: ReleaseInfo, preferEntry = false): void {
    const category =
      entry.category && entry.category !== "all" ? entry.category : categoryFromTag(entry.tagName);
    const version = legacyVersion(entry.version);
    if (!category || !version || !RELEASE_CATEGORIES.includes(category)) return;
    const key = releaseKey(category, version);
    const previous = releases.get(key);
    const assets = (entry.assets ?? []).map((asset) => ({
      ...asset,
      downloadUrl: rewriteDistributionUrl(asset.downloadUrl, origin),
    }));
    if (!previous || preferEntry) {
      releases.set(key, {
        ...entry,
        category,
        version,
        assets: mergeAssets(assets, previous?.assets ?? []),
      });
    } else {
      previous.assets = mergeAssets(previous.assets, assets);
    }
  }

  if (stored && (!stored.app || stored.app === LEGACY_APP_ID) && Array.isArray(stored.releases)) {
    for (const release of stored.releases) add(release);
  }
  if (!releases.size && options.includeGitHub !== false) {
    const upstream = await fetchAllGitHubReleases(githubRepo, env);
    for (const raw of upstream) {
      const category = categoryFromTag(raw.tag_name);
      const version = legacyVersion(raw.tag_name);
      if (!category || !version) continue;
      add({
        version,
        category,
        tagName: raw.tag_name,
        publishedAt: raw.published_at ?? "",
        isLatest: false,
        isPrerelease: Boolean(raw.prerelease),
        releaseNotesUrl:
          raw.html_url ||
          `https://github.com/${githubRepo}/releases/tag/${encodeURIComponent(raw.tag_name)}`,
        assets: (raw.assets ?? []).map((asset) =>
          legacyAsset(origin, category, version, asset.name, asset.size, false),
        ),
      });
    }
  }

  const hasLegacyDesktop = [...releases.values()].some((release) => release.category === "desktop");
  for (const release of SNAPSHOT.releases) {
    if (!hasLegacyDesktop || release.category === "android") add(release);
  }

  for (const category of RELEASE_CATEGORIES) {
    const section = versionManifest?.[category];
    const version = section && legacyVersion(section.version);
    if (!version) continue;
    const tagName = legacyTag(category, version);
    const assets =
      category === "desktop"
        ? Object.values(versionManifest?.desktop?.assets ?? {})
        : [category === "android" ? versionManifest?.android?.apk : versionManifest?.ios?.ipa];
    add(
      {
        version,
        category,
        tagName,
        publishedAt: versionManifest?.updatedAt ?? "",
        isLatest: false,
        isPrerelease: category !== "desktop",
        releaseNotesUrl:
          section.releaseNotesUrl ?? `https://github.com/${githubRepo}/releases/tag/${tagName}`,
        assets: assets.flatMap((asset) =>
          asset?.fileName
            ? [legacyAsset(origin, category, version, asset.fileName, asset.sizeBytes ?? 0, true)]
            : [],
        ),
      },
      true,
    );
  }

  const bucket = env.RELEASE_BUCKET;
  if (options.includeUnlistedMobileObjects !== false && typeof bucket?.list === "function") {
    for (const category of ["android", "ios"] as const) {
      const prefix = `${LEGACY_APP_ID}/${category}/`;
      let cursor: string | undefined;
      do {
        const page = await bucket.list({ prefix, cursor });
        for (const object of page.objects) {
          const [version, fileName, extra] = object.key.slice(prefix.length).split("/");
          const normalized = legacyVersion(version);
          if (
            !object.key.startsWith(prefix) ||
            extra !== undefined ||
            !normalized ||
            options.drafts?.has(releaseKey(category, normalized)) ||
            !fileName ||
            fileName.includes("unaligned") ||
            classifyAssetFile(fileName).platform !== category
          )
            continue;
          const tagName = legacyTag(category, version);
          add({
            version,
            category,
            tagName,
            publishedAt: object.uploaded?.toISOString() ?? "",
            isLatest: false,
            isPrerelease: true,
            releaseNotesUrl: `https://github.com/${githubRepo}/releases/tag/${tagName}`,
            assets: [legacyAsset(origin, category, version, fileName, object.size, true)],
          });
        }
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor);
    }
  }
  return [...releases.values()];
}

async function readCatalogRecords(app: string, env: Env): Promise<CatalogRecord[]> {
  const db = getDb(env);
  return db ? listAppReleases(db, app, env.RELEASE_BUCKET) : [];
}

async function buildCatalog(
  app: string,
  githubRepo: string,
  env: Env,
  origin: string,
  records: CatalogRecord[],
  legacy: AppVersionManifest | undefined,
) {
  const claimed = new Map<string, (typeof records)[number]>();
  const hardClaims = new Set<string>();
  for (const record of records) {
    const key = releaseKey(record.category, record.version);
    if (!claimed.has(key) || record.channel === "stable") claimed.set(key, record);
    if (record.status !== "draft") hardClaims.add(key);
  }
  const releases = new Map<string, ReleaseInfo>();
  for (const [key, record] of claimed) {
    if (record.status === "published" && !record.unavailable)
      releases.set(key, toReleaseInfo(record, origin));
  }
  const authoritative = new Set(
    records
      .filter(
        (record) =>
          record.channel === "stable" && (record.status === "published" || record.publishedAt),
      )
      .map((record) => record.category),
  );
  if (app === LEGACY_APP_ID) {
    const drafts = new Set([...claimed.keys()].filter((key) => !hardClaims.has(key)));
    for (const release of await loadLegacyReleases(githubRepo, env, origin, legacy, { drafts })) {
      const key = releaseKey(release.category, release.version);
      if (!hardClaims.has(key)) releases.set(key, release);
    }
  }
  const activeRecords = [...claimed.values()];
  const currentByCategory = new Map(
    RELEASE_CATEGORIES.map((category) => [
      category,
      newestStableRelease(activeRecords, category)?.version,
    ]),
  );
  const preferredLegacy = new Map(
    RELEASE_CATEGORIES.map((category) => {
      const metadata = legacy?.[category];
      const version = metadata && legacyVersion(metadata.version);
      return [
        category,
        version && !hardClaims.has(releaseKey(category, version)) && isStableVersion(version)
          ? version
          : undefined,
      ];
    }),
  );
  const manifest = summarizeReleases(app, [...releases.values()], (release) => {
    const category = release.category as ReleaseCategory;
    if (authoritative.has(category)) return currentByCategory.get(category) === release.version;
    const preferred = preferredLegacy.get(category);
    return (
      isLegacyLatestEligible(release) &&
      (!preferred || preferred === release.version) &&
      !hardClaims.has(releaseKey(category, release.version))
    );
  });
  for (const category of RELEASE_CATEGORIES) {
    const summary = manifest.latestReleases?.[category];
    if (!summary || hardClaims.has(releaseKey(category, summary.version))) continue;
    summary.downloadUrl =
      category === "desktop"
        ? `${origin}/${app}/${encodeURIComponent(summary.version)}/`
        : origin + (category === "android" ? routes.androidLatest(app) : routes.iosLatest(app));
    if (category === "ios") summary.platformLabel = "iOS · 未签名 IPA（自签安装）";
  }
  return manifest;
}

export async function buildReleasesManifest(
  app: string,
  githubRepo: string,
  env: Env,
  origin: string,
): Promise<ReleasesManifest> {
  const records = await readCatalogRecords(app, env);
  const legacy = app === LEGACY_APP_ID ? await readLegacyVersion(env) : undefined;
  return buildCatalog(app, githubRepo, env, origin, records, legacy);
}

type DesktopAssets = NonNullable<AppVersionManifest["desktop"]>["assets"];
const DESKTOP_SLOTS = new Map<string, keyof DesktopAssets>([
  ["macos", "macos_arm64"],
  ["macos-x64", "macos_x64"],
  ["windows", "windows_x64"],
  ["windows-arm64", "windows_arm64"],
  ["linux", "linux_appimage"],
  ["linux-arm64", "linux_appimage_arm64"],
  ["linux-deb", "linux_deb"],
  ["linux-deb-arm64", "linux_deb_arm64"],
]);

function inferLegacyDesktopAssets(release: ReleaseInfo): DesktopAssets {
  const assets: DesktopAssets = {};
  for (const asset of release.assets) {
    const { platform, arch } = classifyAssetFile(asset.fileName);
    const slug = desktopLatestSlug(platform, arch);
    const slot = slug && DESKTOP_SLOTS.get(slug);
    if (slot && !assets[slot]) {
      assets[slot] = { ...legacyPlatformAsset(release, asset), downloadUrl: asset.downloadUrl };
    }
  }
  return assets;
}

function legacyPlatformAsset(release: ReleaseInfo, asset: ReleaseAssetInfo): PlatformAssetInfo {
  return {
    version: release.version,
    fileName: asset.fileName,
    sizeBytes: asset.sizeBytes,
    downloadUrl: asset.downloadUrl,
  };
}

export async function buildVersionManifest(
  app: string,
  githubRepo: string,
  env: Env,
  origin: string,
): Promise<AppVersionManifest> {
  const records = await readCatalogRecords(app, env);
  const legacy = app === LEGACY_APP_ID ? await readLegacyVersion(env) : undefined;
  if (records.length === 0 && legacy) return rewriteVersionAssetUrls({ ...legacy, app }, origin);
  const manifest = await buildCatalog(app, githubRepo, env, origin, records, legacy);
  const selected = await buildVersionManifestFromRecords(app, records, origin);
  const result: AppVersionManifest = { ...selected, app, updatedAt: manifest.updatedAt };
  const desktop = manifest.releases.find(
    (release) => release.category === "desktop" && release.isLatest,
  );
  const android = manifest.releases.find(
    (release) => release.category === "android" && release.isLatest,
  );
  const ios = manifest.releases.find((release) => release.category === "ios" && release.isLatest);
  if (!result.desktop && desktop) {
    result.desktop =
      legacy?.desktop?.version === desktop.version
        ? legacy.desktop
        : {
            version: desktop.version,
            releaseNotesUrl: desktop.releaseNotesUrl,
            assets: inferLegacyDesktopAssets(desktop),
          };
  }
  const apk = android?.assets.find((asset) => asset.platform === "android");
  if (!result.android && android) {
    if (legacy?.android?.version === android.version && legacy.android.apk) {
      result.android = legacy.android;
    } else if (apk) {
      result.android = {
        version: android.version,
        releaseNotesUrl: android.releaseNotesUrl,
        apk: legacyPlatformAsset(android, apk),
      };
    }
  }
  const ipa = ios?.assets.find((asset) => asset.platform === "ios");
  if (!result.ios && ios) {
    result.ios =
      legacy?.ios?.version === ios.version
        ? legacy.ios
        : {
            version: ios.version,
            releaseNotesUrl: ios.releaseNotesUrl,
            ipa: ipa ? { ...legacyPlatformAsset(ios, ipa), unsigned: true } : undefined,
          };
  }
  return rewriteVersionAssetUrls(result, origin);
}

function rewriteVersionAssetUrls(result: AppVersionManifest, origin: string): AppVersionManifest {
  const rewrite = (asset: PlatformAssetInfo): void => {
    if (asset.downloadUrl) asset.downloadUrl = rewriteDistributionUrl(asset.downloadUrl, origin);
  };
  for (const asset of Object.values(result.desktop?.assets ?? {})) if (asset) rewrite(asset);
  if (result.android?.apk) rewrite(result.android.apk);
  if (result.ios?.ipa) rewrite(result.ios.ipa);
  return result;
}
