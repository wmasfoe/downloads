import { classifyAssetFile, getMimeType, type ReleaseCategory } from "@inkpoint/downloads-contract";
import {
  proxyGitHubAsset,
  serveFirstR2BucketObject,
  serveR2BucketObject,
} from "../../distribution/object-responses.ts";
import { selectDesktopManifestAsset } from "../../distribution/platform-assets.ts";
import { getDb, LEGACY_APP_ID } from "../../records/apps.ts";
import {
  desktopSlug,
  findLatestAsset,
  matchDesktopSlot,
  summarizeReleases,
} from "../../records/manifest.ts";
import {
  lookupStableAsset,
  lookupStableRelease,
  lookupVersionAsset,
} from "../../records/releases.ts";
import {
  isLegacyLatestEligible,
  legacyVersion,
  loadLegacyReleases,
  readLegacyVersion,
} from "../../releases/manifest.ts";
import { readError, type RouterContext } from "../context.ts";

const LEGACY_DESKTOP_ALIASES: Record<string, string[]> = {
  macos: ["macos/latest.dmg", "latest.dmg"],
  "macos-arm64": ["macos/latest.dmg"],
  "macos-x64": ["macos-x64/latest.dmg"],
  windows: ["windows/latest.exe", "latest.exe"],
  "windows-x64": ["windows/latest.exe"],
  "windows-arm64": ["windows-arm64/latest.exe"],
  linux: ["linux/latest.AppImage", "latest.AppImage"],
  "linux-deb": ["linux/latest.deb"],
};

export async function handleLatestArtifactsRoutes(
  context: RouterContext,
): Promise<Response | undefined> {
  const { path, defaultApp } = context;
  const desktop = path.match(/^(?:\/([^/]+))?\/desktop\/([^/]+)\/latest$/);
  if (desktop) {
    const app = desktop[1] || defaultApp;
    const slug = desktopSlug(desktop[2]);
    return context.readApp(app, () =>
      slug
        ? serveLatest(context, app, "desktop", slug)
        : Promise.resolve(readError("Download platform not found")),
    );
  }

  const mobile = path.match(
    /^(?:\/([^/]+))?\/(android|mobile|ios|ios-ipa)\/(latest|latest\.apk|latest\.ipa)$/,
  );
  if (mobile) {
    const [, segment, device, alias] = mobile;
    const category = device === "android" || device === "mobile" ? "android" : "ios";
    if (
      (category === "android" && alias.endsWith(".ipa")) ||
      (category === "ios" && alias.endsWith(".apk"))
    )
      return undefined;
    const app = segment || defaultApp;
    return context.readApp(app, () => serveLatest(context, app, category, category));
  }

  // Match the category-less aliases separately so /desktop/install.sh never treats desktop as an app.
  const script =
    path.match(/^\/(install\.(?:sh|ps1))$/) ?? path.match(/^\/desktop\/(install\.(?:sh|ps1))$/);
  if (script)
    return context.readApp(defaultApp, () => serveInstallScript(context, defaultApp, script[1]));
  const appScript = path.match(/^\/([^/]+)(?:\/desktop)?\/(install\.(?:sh|ps1))$/);
  if (appScript)
    return context.readApp(appScript[1], () =>
      serveInstallScript(context, appScript[1], appScript[2]),
    );
  return undefined;
}

function missingArtifact(category: ReleaseCategory, app: string): Response {
  if (category === "android" || category === "ios") {
    const description =
      category === "android" ? "Android release artifact" : "iOS release artifact";
    return Response.json(
      {
        error: `${description} not found in R2 bucket`,
        app,
        help: `Packages are no longer published; build from source (apps/mobile/${category}).`,
      },
      { status: 404 },
    );
  }
  return readError("Desktop release artifact not found");
}

async function serveLatest(
  context: RouterContext,
  app: string,
  category: ReleaseCategory,
  slug: string,
): Promise<Response> {
  const { env, request, trackDownload } = context;
  const db = getDb(env);
  const current = db ? await lookupStableRelease(db, app, category) : undefined;
  if (current?.kind === "found") {
    const selected = findLatestAsset([current.release], slug, category);
    if (!selected) return missingArtifact(category, app);
    const response = await serveR2BucketObject(env.RELEASE_BUCKET, selected.objectKey, request, {
      customFileName: selected.fileName,
      contentType: getMimeType(selected.fileName),
      isImmutable: false,
    });
    if (!response) return missingArtifact(category, app);
    if (response.ok) trackDownload(app, selected.version, selected.fileName);
    return response;
  }
  if (current?.kind === "blocked" || app !== LEGACY_APP_ID) return missingArtifact(category, app);
  return serveLegacyLatest(context, category, slug);
}

async function serveLegacyLatest(
  context: RouterContext,
  category: ReleaseCategory,
  slug: string,
): Promise<Response> {
  const { env, githubRepo, url, request, trackDownload } = context;
  const app = LEGACY_APP_ID;
  const db = getDb(env);
  const manifest = await readLegacyVersion(env);
  const metadata =
    category === "desktop"
      ? selectDesktopManifestAsset(manifest ?? null, slug)
      : category === "android"
        ? manifest?.android?.apk
        : manifest?.ios?.ipa;
  const publishedVersion = manifest?.[category]?.version;
  const version = publishedVersion && legacyVersion(publishedVersion);
  const filename = metadata?.fileName;

  if (
    version &&
    filename &&
    (!db || (await lookupVersionAsset(db, app, category, version, filename)).kind === "missing")
  ) {
    const keys = [`${app}/${category}/${version}/${filename}`];
    if (category === "android") {
      keys.push(
        `${app}/android/${version}/Inkpoint_${version}.apk`,
        `${app}/android/${version}/app-debug.apk`,
        `${app}/android/${version}/inkpoint-${version}.apk`,
      );
    } else if (category === "ios") {
      keys.push(`${app}/ios/${version}/latest.ipa`);
    }
    const hit = await serveFirstR2BucketObject(env.RELEASE_BUCKET, keys, request, {
      customFileName: filename,
      contentType: getMimeType(filename),
      isImmutable: false,
    });
    if (hit) {
      if (hit.response.ok) trackDownload(app, version, filename);
      return hit.response;
    }
  }

  // The old aliases can be used with matching version metadata, or in the legacy-only
  // configuration where there are no D1-managed publishes or withdrawals.
  if (
    !db ||
    (version &&
      filename &&
      (await lookupVersionAsset(db, app, category, version, filename)).kind === "missing")
  ) {
    const aliases =
      category === "desktop"
        ? (LEGACY_DESKTOP_ALIASES[slug] ?? []).map((key) => `${app}/desktop/${key}`)
        : category === "android"
          ? [`${app}/android/latest.apk`]
          : [];
    const alias = aliases[0]?.split("/").at(-1);
    if (alias && (!version || filename)) {
      const hit = await serveFirstR2BucketObject(env.RELEASE_BUCKET, aliases, request, {
        customFileName: `${app}-${slug}-${alias}`,
        contentType: getMimeType(alias),
        isImmutable: false,
      });
      if (hit) {
        if (version && filename && metadata?.version === publishedVersion && hit.response.ok) {
          trackDownload(app, version, filename);
        }
        return hit.response;
      }
    }
  }

  const history = await loadLegacyReleases(githubRepo, env, url.origin, manifest);
  const latest = summarizeReleases(app, history, isLegacyLatestEligible).releases.find(
    (release) => release.category === category && release.isLatest,
  );
  const asset = latest?.assets.find((entry) => {
    if (category !== "desktop") return entry.platform === category;
    const { platform, arch } = classifyAssetFile(entry.fileName);
    return matchDesktopSlot(slug, platform, arch);
  });
  if (!latest || !asset) return missingArtifact(category, app);
  if (
    db &&
    (await lookupVersionAsset(db, app, category, latest.version, asset.fileName)).kind !== "missing"
  ) {
    return missingArtifact(category, app);
  }
  const response = await serveR2BucketObject(
    env.RELEASE_BUCKET,
    `${app}/${category}/${latest.version}/${asset.fileName}`,
    request,
    {
      customFileName: asset.fileName,
      contentType: getMimeType(asset.fileName),
      isImmutable: false,
    },
  );
  if (response) {
    if (response.ok) trackDownload(app, latest.version, asset.fileName);
    return response;
  }
  if (category !== "desktop") return missingArtifact(category, app);
  const upstream = `https://github.com/${githubRepo}/releases/download/${encodeURIComponent(latest.tagName)}/${encodeURIComponent(asset.fileName)}`;
  const proxy = await proxyGitHubAsset(upstream, request, asset.fileName);
  if (proxy.ok) trackDownload(app, latest.version, asset.fileName);
  return proxy;
}

async function serveInstallScript(
  context: RouterContext,
  app: string,
  fileName: string,
): Promise<Response> {
  const { env, githubRepo, request } = context;
  const db = getDb(env);
  const powershell = fileName.endsWith(".ps1");
  const alias = powershell ? "install-md-editor.ps1" : "install-md-editor.sh";
  const contentType = powershell
    ? "text/plain; charset=utf-8"
    : "text/x-shellscript; charset=utf-8";
  const options = { customFileName: fileName, contentType, isImmutable: false };
  const current = db ? await lookupStableAsset(db, app, "desktop", fileName) : undefined;
  if (current?.kind === "found") {
    return (
      (await serveR2BucketObject(env.RELEASE_BUCKET, current.asset.objectKey, request, options)) ??
      readError("Install script not found")
    );
  }
  if (app !== LEGACY_APP_ID) return readError("Install script not found");
  if (current?.kind === "blocked") {
    const alternate = db && (await lookupStableAsset(db, app, "desktop", alias));
    if (alternate?.kind !== "found") return readError("Install script not found");
    return (
      (await serveR2BucketObject(
        env.RELEASE_BUCKET,
        alternate.asset.objectKey,
        request,
        options,
      )) ?? readError("Install script not found")
    );
  }

  const keys = [
    `${app}/desktop/${fileName}`,
    `${app}/${fileName}`,
    `desktop/${fileName}`,
    fileName,
  ];
  const hit = await serveFirstR2BucketObject(env.RELEASE_BUCKET, keys, request, options);
  if (hit) return hit.response;

  for (const source of [
    `https://raw.githubusercontent.com/wmasfoe/homebrew-tap/main/${alias}`,
    `https://raw.githubusercontent.com/${githubRepo}/main/${fileName}`,
  ]) {
    try {
      const upstream = await fetch(source, {
        headers: { "User-Agent": "Inkpoint-Distribution-Worker/1.0" },
      });
      if (upstream.ok)
        return new Response(upstream.body, { headers: { "Content-Type": contentType } });
    } catch {
      // The legacy script also lived in the project repository.
    }
  }
  return readError("Install script not found");
}
