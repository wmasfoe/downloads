import { clearReleaseCache } from "../distribution/github-releases.ts";
import { LEGACY_APP_ID } from "../records/apps.ts";
import type { Env } from "../types.ts";

const DISTRIBUTION_ORIGINS = [
  "https://download.jiaqi.im",
  "https://downloads.jiaqi.im",
  "https://download.justdev.cn",
];

export function getEdgeCache(): Cache | null {
  return typeof caches !== "undefined" && "default" in caches
    ? (caches as unknown as { default: Cache }).default
    : null;
}

export function distributionOrigins(origin: string): Set<string> {
  return new Set([new URL(origin).origin, ...DISTRIBUTION_ORIGINS]);
}

export function rewriteDistributionUrl(value: string, origin: string): string {
  try {
    const url = new URL(value);
    if (distributionOrigins(origin).has(url.origin) && !url.username && !url.password) {
      return `${origin}${url.pathname}${url.search}${url.hash}`;
    }
  } catch {
    // Relative URLs already follow the current origin.
  }
  return value;
}

/** Include the aliases the previous Worker could have cached on each distribution domain. */
export function defaultPurgeUrls(
  origin: string,
  app: string,
  defaultApp = LEGACY_APP_ID,
): string[] {
  const segment = encodeURIComponent(app);
  const appPath = `/${segment}`;
  const api = `/api/${segment}`;
  const paths = new Set(["/", appPath]);
  const categories = ["desktop", "android", "mobile", "ios", "ios-ipa"];
  const desktopSlugs = [
    "macos",
    "macos-arm64",
    "macos-x64",
    "mac",
    "mac-arm64",
    "mac-intel",
    "windows",
    "windows-x64",
    "windows-arm64",
    "win",
    "win-x64",
    "win-arm64",
    "linux",
    "linux-x64",
    "linux-amd64",
    "linux-arm64",
    "linux-aarch64",
    "appimage",
    "appimage-arm64",
    "linux-deb",
    "linux-deb-arm64",
    "linux-deb-aarch64",
    "deb",
    "deb-x64",
    "deb-arm64",
    "deb-aarch64",
  ];

  for (const name of ["releases", "history", "version"]) {
    paths.add(`${api}/${name}`);
    paths.add(`${api}/${name}.json`);
    if (app === defaultApp) {
      paths.add(`/api/${name}`);
      paths.add(`/api/${name}.json`);
    }
  }

  for (const category of categories) {
    paths.add(`${appPath}/${category}`);
    for (const extension of ["", ".json"]) {
      for (const name of ["releases", "latest"]) {
        paths.add(`${api}/${category}/${name}${extension}`);
        if (app === defaultApp) paths.add(`/api/${category}/${name}${extension}`);
      }
      paths.add(`${api}/releases/${category}${extension}`);
      if (app === defaultApp) paths.add(`/api/releases/${category}${extension}`);
    }
    if (app === defaultApp) {
      paths.add(`/${category}`);
      paths.add(`/releases/${category}`);
      paths.add(`/api/${category}/version`);
      paths.add(`/api/${category}/version.json`);
    }
  }

  const artifacts = [
    "/desktop/updater",
    "/desktop/updater.json",
    "/install.sh",
    "/install.ps1",
    "/desktop/install.sh",
    "/desktop/install.ps1",
    "/android/latest",
    "/android/latest.apk",
    "/mobile/latest",
    "/mobile/latest.apk",
    "/ios/latest",
    "/ios/latest.ipa",
    "/ios-ipa/latest",
    "/ios-ipa/latest.ipa",
    ...desktopSlugs.map((slug) => `/desktop/${slug}/latest`),
  ];
  for (const artifact of artifacts) {
    paths.add(`${appPath}${artifact}`);
    if (app === defaultApp) paths.add(artifact);
  }
  if (app === defaultApp) {
    paths.add("/releases");
    paths.add("/portal");
  }

  return [...distributionOrigins(origin)].flatMap((base) =>
    [...paths].flatMap((path) => (path === "/" ? [base + path] : [base + path, base + path + "/"])),
  );
}

/** Clear a local cache and keep the legacy response's list of processed URLs. */
export async function purgeEdgeCache(cache: Cache | null, urls: string[]): Promise<string[]> {
  if (!cache) return [];
  const results = await Promise.allSettled(
    [...new Set(urls)].map(async (url) => {
      // Cache API stores GET entries and uses the same URL key for HEAD lookups.
      await cache.delete(new Request(url));
      return url;
    }),
  );
  return results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
}

export async function purgeAppCaches(request: Request, env: Env, app: string): Promise<void> {
  await purgeAppCacheUrls(request, env, app);
}

export async function purgeAppCacheUrls(
  request: Request,
  env: Env,
  app: string,
): Promise<string[]> {
  if (app === LEGACY_APP_ID) clearReleaseCache();
  return purgeEdgeCache(
    getEdgeCache(),
    defaultPurgeUrls(new URL(request.url).origin, app, env.DEFAULT_APP || LEGACY_APP_ID),
  );
}
