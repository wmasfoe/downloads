import {
  classifyAssetFile,
  routes,
  type ReleaseAssetRecord,
  type ReleaseRecord,
} from "@jiaqili/downloads-contract";
import { LEGACY_APP_ID } from "../records/apps.ts";
import { RecordError } from "../records/db.ts";
import { findLatestAsset } from "../records/manifest.ts";

const PUBLIC_ORIGINS = new Set(["https://download.jiaqi.im", "https://downloads.jiaqi.im"]);
const REQUIRED_TARGETS = [
  ["darwin-aarch64", "darwin-aarch64-app"],
  ["windows-x86_64", "windows-x86_64-nsis"],
  ["linux-x86_64", "linux-x86_64-appimage"],
  ["linux-aarch64", "linux-aarch64-appimage"],
  ["linux-x86_64-deb"],
  ["linux-aarch64-deb"],
] as const;
const MAX_TEXT_BYTES = 128 * 1024;

export function needsInkpointDesktopValidation(app: string, category: string, channel: string) {
  return app === LEGACY_APP_ID && category === "desktop" && channel === "stable";
}

function invalid(message: string): never {
  throw new RecordError(`Inkpoint desktop stable: ${message}`, {
    status: 400,
    code: "upload_incomplete",
  });
}

export function inkpointDesktopFile(value: unknown, version: string): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    const fileName = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    if (
      PUBLIC_ORIGINS.has(url.origin) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      fileName &&
      !/[\\/]/.test(fileName) &&
      value === url.origin + routes.asset(LEGACY_APP_ID, "desktop", version, fileName)
    )
      return fileName;
  } catch {
    // A target must be a canonical versioned download URL.
  }
  return undefined;
}

function targetMatches(key: string, file: string): boolean {
  // Inkpoint's ARM64 app updater historically used this exact name without an architecture suffix.
  if (file === "Inkpoint.app.tar.gz" && (key === "darwin-aarch64" || key === "darwin-aarch64-app"))
    return true;
  const match = /^(darwin|windows|linux)-(aarch64|x86_64)(?:-(app|nsis|msi|appimage|deb))?$/.exec(
    key,
  );
  if (!match) return false;
  const [, system, architecture, bundle] = match;
  const arch = architecture === "aarch64" ? "arm64" : "x64";
  if (classifyAssetFile(file).arch !== arch) return false;
  const name = file.toLowerCase();
  if (system === "darwin") return (!bundle || bundle === "app") && name.endsWith(".app.tar.gz");
  if (system === "windows") {
    if (bundle === "msi") return /\.msi(?:\.zip)?$/.test(name);
    return (!bundle || bundle === "nsis") && /(?:-setup\.exe|\.nsis\.zip)$/.test(name);
  }
  if (bundle === "deb") return name.endsWith(".deb");
  return (!bundle || bundle === "appimage") && name.endsWith(".appimage");
}

function assign(script: string, name: string): string | undefined {
  const assignment = new RegExp(`^${name}\\s*=\\s*'([^'\\r\\n]*)'\\s*$`);
  const lines = script.split(/\r?\n/).filter((line) => new RegExp(`^${name}\\s*=`).test(line));
  return lines.length === 1 ? assignment.exec(lines[0])?.[1] : undefined;
}

export async function verifyInkpointDesktop(
  bucket: R2Bucket,
  release: ReleaseRecord,
  objectVersions: ReadonlyMap<string, string>,
): Promise<void> {
  const { version } = release;
  const files = new Map(release.assets.map((asset) => [asset.fileName, asset]));
  for (const asset of files.values()) {
    if (asset.sizeBytes <= 0) invalid(`${asset.fileName} is empty`);
    const { platform, arch } = classifyAssetFile(asset.fileName);
    if (platform !== asset.platform || arch !== asset.arch) {
      invalid(`incorrect platform or architecture for ${asset.fileName}`);
    }
  }
  const readText = async (file: string): Promise<string> => {
    const asset = files.get(file);
    if (!asset || asset.sizeBytes > MAX_TEXT_BYTES) invalid(`missing or oversized ${file}`);
    const object = await bucket.get(asset.objectKey);
    if (!object) invalid(`missing or changed ${file}`);
    if (object.size !== asset.sizeBytes || object.version !== objectVersions.get(file)) {
      await object.body.cancel().catch(() => undefined);
      invalid(`missing or changed ${file}`);
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(await object.arrayBuffer());
    } catch {
      invalid(`${file} is not valid UTF-8`);
    }
  };

  const raw = await readText("updater.json");
  let manifest: {
    version?: unknown;
    platforms?: Record<string, { url?: unknown; signature?: unknown }>;
  };
  try {
    manifest = JSON.parse(raw) as typeof manifest;
  } catch {
    invalid("updater.json is malformed");
  }
  const entries = manifest?.platforms;
  if (
    manifest?.version !== version ||
    !entries ||
    typeof entries !== "object" ||
    Array.isArray(entries)
  ) {
    invalid("updater.json must contain the release version and platforms");
  }
  const targets = new Map<string, string>();
  const signatures = new Map<string, string>();
  const signedDigests = new Map<string, string | undefined>();
  for (const [key, entry] of Object.entries(entries)) {
    const file = inkpointDesktopFile(entry?.url, version);
    if (!file || !files.has(file) || !targetMatches(key, file))
      invalid(`invalid target for ${key}`);
    const signature = signatures.get(file) ?? (await readText(`${file}.sig`)).trim();
    if (!signature || typeof entry.signature !== "string" || entry.signature.trim() !== signature) {
      invalid(`signature does not match ${file}.sig for ${key}`);
    }
    const digest = files.get(file)?.sha256;
    if (signedDigests.has(signature) && signedDigests.get(signature) !== digest) {
      invalid(`the same signature is assigned to different payload bytes for ${key}`);
    }
    signedDigests.set(signature, digest);
    signatures.set(file, signature);
    targets.set(key, file);
  }
  for (const [key, alias] of REQUIRED_TARGETS) {
    if (!targets.has(key) || (alias && targets.get(key) !== targets.get(alias))) {
      invalid(`missing or inconsistent updater target ${key}${alias ? ` / ${alias}` : ""}`);
    }
  }

  const shell = await readText("install.sh");
  const powershell = await readText("install.ps1");
  if (
    !shell.startsWith("#!/bin/sh") ||
    assign(shell, "VERSION") !== version ||
    assign(powershell, "\\$Version") !== version
  )
    invalid("install script version or format is invalid");

  function checkScriptTarget(
    script: string,
    urlName: string,
    digestName: string,
    slug: string,
    matches: (asset: ReleaseAssetRecord) => boolean,
    optional = false,
  ): void {
    const value = assign(script, urlName);
    const digest = assign(script, digestName);
    if (optional && value === "" && digest === "") return;
    const file = inkpointDesktopFile(value, version);
    const asset = file && files.get(file);
    if (
      !asset ||
      !matches(asset) ||
      digest?.toLowerCase() !== asset.sha256 ||
      findLatestAsset([release], slug)?.fileName !== asset.fileName
    ) {
      invalid(`install script target or checksum is invalid for ${slug}`);
    }
  }

  checkScriptTarget(
    shell,
    "DMG_URL",
    "DMG_SHA256",
    "macos",
    (asset) => asset.fileName.toLowerCase().endsWith(".dmg") && asset.platform === "macos-arm64",
  );
  checkScriptTarget(
    shell,
    "LINUX_X64_URL",
    "LINUX_X64_SHA256",
    "linux",
    (asset) => asset.fileName === targets.get("linux-x86_64"),
  );
  checkScriptTarget(
    shell,
    "LINUX_ARM64_URL",
    "LINUX_ARM64_SHA256",
    "linux-arm64",
    (asset) => asset.fileName === targets.get("linux-aarch64"),
  );
  const windows = (asset: ReleaseAssetRecord, key: string): boolean => {
    const payload = targets.get(key);
    return (
      /-setup\.exe$/i.test(asset.fileName) &&
      (asset.fileName === payload || Boolean(payload?.toLowerCase().endsWith(".nsis.zip")))
    );
  };
  checkScriptTarget(
    powershell,
    "\\$WinX64Url",
    "\\$WinX64Sha256",
    "windows",
    (asset) => windows(asset, "windows-x86_64") && asset.arch === "x64",
  );
  checkScriptTarget(
    powershell,
    "\\$WinArm64Url",
    "\\$WinArm64Sha256",
    "windows-arm64",
    (asset) => windows(asset, "windows-aarch64") && asset.arch === "arm64",
    true,
  );
  for (const [slug, key] of [
    ["linux-deb", "linux-x86_64-deb"],
    ["linux-deb-arm64", "linux-aarch64-deb"],
  ]) {
    if (findLatestAsset([release], slug)?.fileName !== targets.get(key))
      invalid(`inconsistent latest target for ${slug}`);
  }
}
