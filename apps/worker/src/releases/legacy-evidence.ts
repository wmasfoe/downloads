import type { ReleaseCategory, ReleaseInfo } from "@jiaqili/downloads-contract";
import { LEGACY_APP_ID } from "../records/apps.ts";
import { RecordError } from "../records/db.ts";
import { distributionOrigins } from "../router/purge.ts";
import type { Env } from "../types.ts";
import { legacyVersion, loadLegacyReleases, readLegacyVersion } from "./manifest.ts";

type LegacySources = { env: Env; githubRepo: string; origin: string };

type UpdaterEvidence = { version: string; files: Set<string> };

export async function readLegacyUpdaterEvidence(
  { env, origin }: LegacySources,
  strict = false,
): Promise<UpdaterEvidence | undefined> {
  const object = await env.RELEASE_BUCKET?.get(`${LEGACY_APP_ID}/desktop/updater.json`);
  if (!object) return undefined;
  try {
    const evidence = legacyUpdaterEvidence(JSON.parse(await object.text()), origin);
    if (evidence) return evidence;
  } catch {
    // Invalid metadata cannot authorize a read or prove a release coordinate is unclaimed.
  }
  if (strict)
    throw new RecordError("legacy updater pointer cannot be verified", {
      status: 503,
      code: "invalid_request",
    });
  return undefined;
}

export function legacyUpdaterEvidence(
  manifest: {
    version?: string;
    platforms?: Record<string, { url?: string; signature?: string }>;
  } | null,
  origin: string,
): UpdaterEvidence | undefined {
  const version = typeof manifest?.version === "string" && legacyVersion(manifest.version);
  if (
    !version ||
    !manifest.platforms ||
    typeof manifest.platforms !== "object" ||
    Array.isArray(manifest.platforms)
  )
    return undefined;
  const files = new Set<string>();
  for (const platform of Object.values(manifest.platforms)) {
    if (!platform?.url || typeof platform.signature !== "string" || !platform.signature.trim())
      continue;
    try {
      const url = new URL(platform.url, origin);
      if (!distributionOrigins(origin).has(url.origin) || url.username || url.password) continue;
      const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
      if (parts.length === 4 && parts[1] === "desktop") parts.splice(1, 1);
      const [app, targetVersion, fileName] = parts;
      if (
        parts.length === 3 &&
        app === LEGACY_APP_ID &&
        legacyVersion(targetVersion) === version &&
        fileName &&
        !/[\\/]/.test(fileName)
      )
        files.add(fileName);
    } catch {
      // A URL outside the Inkpoint version namespace proves no file is public there.
    }
  }
  return { version, files };
}

async function readLegacyMetadata(
  sources: LegacySources,
  includeGitHub = true,
): Promise<ReleaseInfo[]> {
  const { env, githubRepo, origin } = sources;
  return loadLegacyReleases(githubRepo, env, origin, await readLegacyVersion(env), {
    includeGitHub,
    includeUnlistedMobileObjects: false,
  });
}

export async function legacyFileEvidence(
  sources: LegacySources,
  category: ReleaseCategory,
  version: string,
  fileName: string,
): Promise<{ kind: "r2"; size?: number } | { kind: "github" } | undefined> {
  const release = (await readLegacyMetadata(sources)).find(
    (entry) => entry.category === category && entry.version === version,
  );
  const asset = release?.assets.find((item) => item.fileName === fileName);
  if (asset?.isR2Cached)
    return { kind: "r2", size: asset.sizeBytes > 0 ? asset.sizeBytes : undefined };
  const updater = category === "desktop" && (await readLegacyUpdaterEvidence(sources));
  if (updater && updater.version === version && updater.files.has(fileName)) return { kind: "r2" };
  return asset ? { kind: "github" } : undefined;
}

export async function isLegacyStableDesktop(
  sources: LegacySources,
  version: string,
): Promise<boolean> {
  return (
    (await readLegacyMetadata(sources)).some(
      (entry) => entry.category === "desktop" && entry.version === version && !entry.isPrerelease,
    ) || (await readLegacyUpdaterEvidence(sources))?.version === version
  );
}

export async function assertFreeLegacyCoordinate(
  sources: LegacySources,
  app: string,
  category: ReleaseCategory,
  version: string,
): Promise<void> {
  if (app !== LEGACY_APP_ID) return;
  const { env } = sources;
  // A fresh GitHub Release is published independently before the SDK writes to R2.
  const claimed =
    (await readLegacyMetadata(sources, false)).some(
      (entry) => entry.category === category && entry.version === version,
    ) ||
    (category === "desktop" &&
      (await readLegacyUpdaterEvidence(sources, true))?.version === version);
  if (claimed || (await hasLegacyObjects(env.RELEASE_BUCKET, category, version))) {
    throw new RecordError("version is already owned by Inkpoint legacy distribution", {
      status: 409,
      code: "conflict",
    });
  }
}

async function hasLegacyObjects(
  bucket: R2Bucket | undefined,
  category: ReleaseCategory,
  version: string,
): Promise<boolean> {
  if (typeof bucket?.list !== "function")
    throw new RecordError("R2 binding RELEASE_BUCKET cannot list objects", {
      status: 503,
      code: "invalid_request",
    });
  const prefixes = [`${LEGACY_APP_ID}/${category}/`];
  if (category === "desktop") prefixes.push(`${LEGACY_APP_ID}/`);
  for (const prefix of prefixes) {
    let cursor: string | undefined;
    do {
      const page: R2Objects = await bucket.list({ prefix, delimiter: "/", cursor });
      if (
        page.delimitedPrefixes.some(
          (key) => legacyVersion(key.slice(prefix.length, -1)) === version,
        )
      ) {
        return true;
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
  }
  return false;
}
