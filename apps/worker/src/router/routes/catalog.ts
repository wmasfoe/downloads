import {
  classifyAssetFile,
  getMimeType,
  type ReleaseCategory,
  type ReleaseInfo,
} from "@inkpoint/downloads-contract";
import {
  proxyGitHubAsset,
  serveFirstR2BucketObject,
  serveR2BucketObject,
} from "../../distribution/object-responses.ts";
import {
  renderAppDevicesHtml,
  renderDeviceVersionsHtml,
  renderVersionFilesHtml,
} from "../../portal.ts";
import { getDb, LEGACY_APP_ID } from "../../records/apps.ts";
import { lookupVersionAsset } from "../../records/releases.ts";
import {
  buildReleasesManifest,
  isSnapshotAsset,
  legacyVersion,
  loadLegacyReleases,
  readLegacyVersion,
} from "../../releases/manifest.ts";
import { decodePathSegment, readError, type RouterContext } from "../context.ts";

const CATEGORY_ALIASES = new Map<string, ReleaseCategory>([
  ["desktop", "desktop"],
  ["android", "android"],
  ["mobile", "android"],
  ["ios", "ios"],
  ["ios-ipa", "ios"],
]);
const DOWNLOAD_ALIASES = new Map<string, ReleaseCategory>([
  ...CATEGORY_ALIASES,
  ["macos", "desktop"],
  ["windows", "desktop"],
  ["linux", "desktop"],
]);

export async function handleCatalogRoutes(context: RouterContext): Promise<Response | undefined> {
  const { url, path, defaultApp, env, githubRepo, respond } = context;
  const alias = CATEGORY_ALIASES.get(path.replace(/^\/(?:releases\/)?/, ""));
  if (alias) return respond(Response.redirect(`${url.origin}/${defaultApp}/${alias}/`, 302));
  if (path === "/releases" || path === "/portal") {
    return respond(Response.redirect(`${url.origin}/${defaultApp}/`, 302));
  }

  const [app, device, version, fileName, ...extra] = path.slice(1).split("/");
  if (!app || ["api", "gh", "favicon.ico"].includes(app) || extra.length) return undefined;

  if (fileName !== undefined) {
    const category = DOWNLOAD_ALIASES.get(device);
    if (!category) return undefined;
    return context.readApp(app, () => serveVersionAsset(context, app, category, version, fileName));
  }

  const category = CATEGORY_ALIASES.get(device);
  if (version !== undefined && !category) {
    const decoded = decodePathSegment(version);
    if (decoded && legacyVersion(device)) {
      const kind = classifyAssetFile(decoded).category;
      return context.readApp(app, () => serveVersionAsset(context, app, kind, device, version));
    }
    return undefined;
  }

  if (device === "" || version === "") return undefined;
  return context.readApp(app, async () => {
    const manifest = await buildReleasesManifest(app, githubRepo, env, url.origin);
    if (!device) return html(renderAppDevicesHtml(app, manifest, url.origin));
    if (category && !version)
      return html(renderDeviceVersionsHtml(app, category, manifest, url.origin));

    const input = decodePathSegment(version ?? device);
    if (!input) return readError("Version not found");
    const match = (release: ReleaseInfo): boolean =>
      release.version === legacyVersion(input) || release.tagName === input;
    const candidates = manifest.releases.filter(
      (release) => (!category || release.category === category) && match(release),
    );
    const release =
      candidates.find((entry) => entry.tagName === input) ??
      (!category ? candidates.find((entry) => entry.category === "desktop") : undefined) ??
      candidates[0];
    if (!release) return readError("Version not found");
    return html(
      renderVersionFilesHtml(
        app,
        category ?? (release.category as ReleaseCategory),
        release,
        url.origin,
      ),
    );
  });
}

function html(body: string): Response {
  return new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function serveVersionAsset(
  context: RouterContext,
  app: string,
  category: ReleaseCategory,
  rawVersion: string,
  rawFileName: string,
): Promise<Response> {
  const { env, githubRepo, request, trackDownload, url } = context;
  const decodedVersion = decodePathSegment(rawVersion);
  const version = decodedVersion && legacyVersion(decodedVersion);
  const fileName = decodePathSegment(rawFileName);
  if (!decodedVersion || !version || !fileName) return readError("Release asset not found");

  const db = getDb(env);
  const record = db ? await lookupVersionAsset(db, app, category, version, fileName) : undefined;
  if (record?.kind === "found") {
    const { asset } = record;
    const response = await serveR2BucketObject(env.RELEASE_BUCKET, asset.objectKey, request, {
      contentType: asset.contentType,
      customFileName: asset.fileName,
    });
    if (!response) return readError("Release asset not found");
    if (response.ok) trackDownload(app, version, fileName);
    return response;
  }
  if (record?.kind === "blocked" || app !== LEGACY_APP_ID)
    return readError("Release asset not found");

  const findLegacyRelease = async () =>
    (await loadLegacyReleases(githubRepo, env, url.origin, await readLegacyVersion(env))).find(
      (entry) => entry.category === category && entry.version === version,
    );
  const snapshotAsset = isSnapshotAsset(category, version, fileName);
  // Historical tagged prereleases could ship to R2 without touching either mutable manifest.
  const taggedPreview =
    version.split("+", 1)[0].includes("-") &&
    /^(inkpoint|md-editor)[._ -]/i.test(fileName) &&
    classifyAssetFile(fileName).category === category;
  const release = snapshotAsset || taggedPreview ? undefined : await findLegacyRelease();
  const knownAsset = release?.assets.some(
    (asset) => asset.fileName === fileName || `${asset.fileName}.zsync` === fileName,
  );
  if (!knownAsset && !snapshotAsset && !taggedPreview) return readError("Release asset not found");

  const keys = [`${app}/${category}/${version}/${fileName}`];
  if (decodedVersion !== version) keys.push(`${app}/${category}/${decodedVersion}/${fileName}`);
  if (category === "desktop") keys.push(`${app}/${version}/${fileName}`);
  const hit = await serveFirstR2BucketObject(env.RELEASE_BUCKET, keys, request, {
    customFileName: fileName,
    contentType: getMimeType(fileName),
  });
  if (hit) {
    if (hit.response.ok) trackDownload(app, version, fileName);
    return hit.response;
  }
  if (category === "ios") return readError("Release asset not found");
  const upstreamRelease = release ?? (await findLegacyRelease());
  if (
    !upstreamRelease?.assets.some(
      (asset) => asset.fileName === fileName || `${asset.fileName}.zsync` === fileName,
    )
  ) {
    return readError("Release asset not found");
  }
  const source = `https://github.com/${githubRepo}/releases/download/${encodeURIComponent(upstreamRelease.tagName)}/${encodeURIComponent(fileName)}`;
  const response = await proxyGitHubAsset(source, request, fileName);
  if (response.ok) trackDownload(app, version, fileName);
  return response;
}
