import { routes } from "@jiaqili/downloads-contract";

export interface TauriSignedArtifact {
  /** Published file name of the signed payload, including its extension. */
  fileName: string;
  /** Complete contents of the corresponding upstream .sig file. */
  signature: string;
  /** Tauri platform keys, including any aliases that use this same payload. */
  platforms: readonly string[];
}

export interface TauriManifestOptions {
  app: string;
  baseUrl: string;
  version: string;
  artifacts: readonly TauriSignedArtifact[];
  notes?: string;
  publishedAt?: Date;
}

export interface TauriManifest {
  version: string;
  notes?: string;
  pub_date?: string;
  platforms: Record<string, { url: string; signature: string }>;
}

const appId = /^[a-z0-9][a-z0-9-]{0,31}$/;
// The publish API accepts one pre-release or build suffix. Tauri also requires valid SemVer.
const versionPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:([-+])([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** Build the static updater JSON from upstream-signed artifacts and public Downloads URLs. */
export function createTauriManifest({
  app,
  baseUrl,
  version,
  artifacts,
  notes,
  publishedAt,
}: TauriManifestOptions): TauriManifest {
  if (typeof app !== "string" || !appId.test(app)) throw new Error("invalid Downloads app id");
  const match = typeof version === "string" ? versionPattern.exec(version) : null;
  if (!match || (match[1] === "-" && match[2].split(".").some((id) => /^0\d+$/.test(id)))) {
    throw new Error("Tauri manifest version must be a SemVer accepted by Downloads");
  }

  const base = URL.parse(baseUrl);
  if (
    !base ||
    !["https:", "http:"].includes(base.protocol) ||
    base.username ||
    base.password ||
    /[?#]/.test(base.href)
  ) {
    throw new Error("Tauri manifest baseUrl must be a public HTTP(S) base URL");
  }
  if (!Array.isArray(artifacts) || !artifacts.length) {
    throw new Error("Tauri manifest requires at least one signed artifact");
  }

  const files = new Set<string>();
  const platforms = new Map<string, { url: string; signature: string }>();
  for (const { fileName, signature, platforms: targets } of artifacts) {
    if (
      typeof fileName !== "string" ||
      !fileName.trim() ||
      fileName.length > 200 ||
      fileName === "." ||
      fileName.includes("..") ||
      // eslint-disable-next-line no-control-regex
      /[/\\\u0000-\u001f\u007f]/.test(fileName)
    ) {
      throw new Error("Tauri artifact fileName must be a plain Downloads file name");
    }
    if (files.has(fileName)) throw new Error(`duplicate Tauri artifact: ${fileName}`);
    files.add(fileName);
    if (typeof signature !== "string" || !signature.trim()) {
      throw new Error(`Tauri artifact requires a signature: ${fileName}`);
    }
    if (!Array.isArray(targets) || !targets.length) {
      throw new Error(`Tauri artifact requires at least one platform: ${fileName}`);
    }

    const url = `${base.href.replace(/\/+$/, "")}${routes.asset(app, "desktop", version, fileName)}`;
    for (const target of targets) {
      if (typeof target !== "string" || !target || /\s/.test(target)) {
        throw new Error(`invalid Tauri platform key for ${fileName}`);
      }
      if (platforms.has(target)) throw new Error(`duplicate Tauri platform: ${target}`);
      platforms.set(target, { url, signature });
    }
  }

  return {
    version,
    ...(notes === undefined ? {} : { notes }),
    ...(publishedAt === undefined ? {} : { pub_date: publishedAt.toISOString() }),
    platforms: Object.fromEntries(platforms),
  };
}
