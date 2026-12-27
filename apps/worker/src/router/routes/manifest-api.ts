import type { ReleaseCategory } from "@jiaqili/downloads-contract";
import { proxyGitHubAsset } from "../../distribution/object-responses.ts";
import { getDb, LEGACY_APP_ID } from "../../records/apps.ts";
import { lookupStableAsset, lookupVersionAsset } from "../../records/releases.ts";
import { isLegacyStableDesktop, legacyUpdaterEvidence } from "../../releases/legacy-evidence.ts";
import {
  buildReleasesManifest,
  buildVersionManifest,
  legacyVersion,
} from "../../releases/manifest.ts";
import { compareSemver } from "../../releases/semver.ts";
import { decodePathSegment, readError, type RouterContext } from "../context.ts";
import { rewriteDistributionUrl } from "../purge.ts";

const GITHUB_ASSET_PATH = /^\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/;

function normalizeCategory(value: string): ReleaseCategory {
  if (value === "mobile") return "android";
  if (value === "ios-ipa") return "ios";
  return value as ReleaseCategory;
}

export async function handleManifestApiRoutes(
  context: RouterContext,
): Promise<Response | undefined> {
  const { url, path, defaultApp, env, githubRepo, respond, request } = context;
  const noAppCategory =
    path.match(/^\/api\/(android|desktop|mobile|ios|ios-ipa)\/(?:releases|latest)(?:\.json)?$/) ??
    path.match(/^\/api\/releases\/(android|desktop|mobile|ios|ios-ipa)(?:\.json)?$/);
  if (noAppCategory) {
    return respond(
      Response.redirect(
        `${url.origin}/api/${defaultApp}/${normalizeCategory(noAppCategory[1])}/releases`,
        302,
      ),
    );
  }

  if (/^\/api\/releases(?:\.json)?$/.test(path)) {
    return respond(Response.redirect(`${url.origin}/api/${defaultApp}/releases`, 302));
  }

  const appCategory =
    path.match(
      /^\/api\/([^/]+)\/(android|desktop|mobile|ios|ios-ipa)\/(?:releases|latest)(?:\.json)?$/,
    ) ?? path.match(/^\/api\/([^/]+)\/releases\/(android|desktop|mobile|ios|ios-ipa)(?:\.json)?$/);
  if (appCategory) {
    const [, app, alias] = appCategory;
    const category = normalizeCategory(alias);
    return context.readApp(app, async () => {
      const manifest = await buildReleasesManifest(app, githubRepo, env, url.origin);
      const releases = manifest.releases
        .filter((entry) => entry.category === category)
        .toSorted((a, b) => compareSemver(b.version, a.version));
      return Response.json({ ...manifest, total: releases.length, releases });
    });
  }

  const appReleases = path.match(/^\/api\/([^/]+)\/(?:releases|history)(?:\.json)?$/);
  if (appReleases) {
    const [, app] = appReleases;
    return context.readApp(app, async () =>
      Response.json(await buildReleasesManifest(app, githubRepo, env, url.origin)),
    );
  }

  const versionApi = path.match(/^\/api(?:\/([^/]+))?\/version(?:\.json)?$/);
  if (versionApi) {
    const segment = versionApi[1];
    const app =
      !segment || ["android", "desktop", "mobile", "ios", "ios-ipa"].includes(segment)
        ? defaultApp
        : segment;
    return context.readApp(app, async () =>
      Response.json(await buildVersionManifest(app, githubRepo, env, url.origin)),
    );
  }

  if (path.startsWith("/gh/")) {
    const match = path.slice(3).match(GITHUB_ASSET_PATH);
    if (!match) return respond(readError("GitHub release asset not found"));
    const [owner, repo, tag, fileName] = match.slice(1).map(decodePathSegment);
    if (!owner || !repo || !tag || !fileName)
      return respond(readError("GitHub release asset not found"));
    const source = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(fileName)}`;
    return proxyGitHubAsset(source, request);
  }

  const updater = path.match(/^(?:\/([^/]+))?\/desktop\/updater(?:\.json)?$/);
  if (updater) {
    const app = updater[1] || defaultApp;
    return context.readApp(app, () => serveUpdater(context, app));
  }

  return undefined;
}

interface UpdaterManifest {
  version: string;
  platforms: Record<string, { signature: string; url: string }>;
}

function updaterBody(raw: string): UpdaterManifest | undefined {
  try {
    const manifest = JSON.parse(raw) as UpdaterManifest;
    if (
      typeof manifest?.version !== "string" ||
      !legacyVersion(manifest.version) ||
      !manifest.platforms ||
      typeof manifest.platforms !== "object" ||
      Array.isArray(manifest.platforms)
    ) {
      return undefined;
    }
    return manifest;
  } catch {
    return undefined;
  }
}

function rewriteUpdater(manifest: UpdaterManifest, origin: string, githubMirror = false): Response {
  for (const platform of Object.values(manifest.platforms)) {
    if (typeof platform?.url !== "string") continue;
    const url = platform.url;
    if (githubMirror && url.startsWith("https://github.com/")) {
      const parsed = new URL(url);
      if (GITHUB_ASSET_PATH.test(parsed.pathname)) {
        platform.url = `${origin}/gh${parsed.pathname}${parsed.search}${parsed.hash}`;
        continue;
      }
    }
    platform.url = rewriteDistributionUrl(url, origin);
  }
  return Response.json(manifest);
}

async function serveUpdater(context: RouterContext, app: string): Promise<Response> {
  const { env, url } = context;
  const db = getDb(env);
  const bucket = env.RELEASE_BUCKET;
  const current = db
    ? await lookupStableAsset(db, app, "desktop", "updater.json", bucket)
    : undefined;
  if (current?.kind === "found") {
    const object = await bucket?.get(current.asset.objectKey);
    if (!object || (current.objectVersion && object.version !== current.objectVersion)) {
      return readError("Updater manifest not found");
    }
    const manifest = updaterBody(await object.text());
    return manifest
      ? rewriteUpdater(manifest, url.origin)
      : readError("Invalid updater manifest", 502);
  }
  if (current?.kind === "blocked" || app !== LEGACY_APP_ID)
    return readError("Updater manifest not found");

  async function lookupLegacyVersion(manifest: UpdaterManifest, stored: boolean): Promise<boolean> {
    const version = legacyVersion(manifest.version);
    if (!version) return false;
    const ownership =
      db && (await lookupVersionAsset(db, app, "desktop", version, "updater.json", bucket)).kind;
    if (!ownership || ownership === "missing") return true;
    if (ownership !== "draft") return false;
    const sources = { env, githubRepo: context.githubRepo, origin: url.origin };
    return (
      (stored && Boolean(legacyUpdaterEvidence(manifest, url.origin)?.files.size)) ||
      isLegacyStableDesktop(sources, version)
    );
  }

  const object = await bucket?.get(`${app}/desktop/updater.json`);
  if (object) {
    const manifest = updaterBody(await object.text());
    if (!manifest) return readError("Invalid updater manifest", 502);
    if (!(await lookupLegacyVersion(manifest, true)))
      return readError("Updater manifest not found");
    return rewriteUpdater(manifest, url.origin);
  }

  const upstream = await fetch(
    "https://raw.githubusercontent.com/wmasfoe/homebrew-tap/main/md-editor-latest.json",
    { headers: { "User-Agent": "Inkpoint-Distribution-Worker/1.0" } },
  );
  if (!upstream.ok) return readError("Updater manifest not found", upstream.status);
  const manifest = updaterBody(await upstream.text());
  if (!manifest) return readError("Invalid updater manifest", 502);
  if (!(await lookupLegacyVersion(manifest, false))) return readError("Updater manifest not found");
  return rewriteUpdater(manifest, url.origin, true);
}
