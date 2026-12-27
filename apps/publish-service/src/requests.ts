import { isAssetFileName, isDesktopVersion } from "../../worker/src/desktop-publish-paths.ts";

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_PROBES = 32;
const MAX_ASSETS = 64;
const RELEASE_FIELDS = [
  "version",
  "category",
  "channel",
  "notes",
  "releaseNotesUrl",
  "tagName",
  "assets",
];
const ASSET_FIELDS = ["fileName", "platform", "arch", "contentType", "sha256"];
const DESKTOP_PLATFORMS = new Set([
  "macos-arm64",
  "macos-x64",
  "windows-x64",
  "windows-arm64",
  "linux-appimage",
  "linux-deb",
  "updater",
  "other",
]);
const ARCHITECTURES = new Set(["arm64", "x64", "universal", "none"]);
const JSON_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/iu;

export class RequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

class BodyTooLarge extends Error {}

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function readText(
  source: Pick<Request | Response, "body" | "headers">,
  maxBytes: number,
): Promise<string> {
  if (Number(source.headers.get("Content-Length")) > maxBytes) throw new BodyTooLarge();
  if (!source.body) return "";
  const reader = source.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBytes) throw new BodyTooLarge();
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function readRequest(request: Request, limit: number): Promise<string> {
  try {
    return await readText(request, limit);
  } catch (error) {
    if (error instanceof BodyTooLarge) throw new RequestError("request body is too large", 413);
    throw new RequestError("request body could not be read as UTF-8");
  }
}

export async function readMetadata(request: Request): Promise<unknown> {
  if (!JSON_TYPE.test(request.headers.get("Content-Type") ?? "")) {
    throw new RequestError("expected application/json", 415);
  }
  if (!["", "identity"].includes(request.headers.get("Content-Encoding")?.toLowerCase() ?? "")) {
    throw new RequestError("unsupported content encoding", 415);
  }
  const text = await readRequest(request, MAX_REQUEST_BYTES);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RequestError("request body must be valid JSON");
  }
}

export async function requireEmptyBody(request: Request): Promise<void> {
  try {
    await readText(request, 0);
  } catch {
    throw new RequestError("completion requires an empty request body");
  }
}

function isChannel(value: unknown): value is "stable" | "beta" {
  return value === "stable" || value === "beta";
}

export function parsePreflight(value: unknown) {
  if (
    !isObject(value) ||
    Object.keys(value).length !== 3 ||
    !isDesktopVersion(value.version) ||
    !isChannel(value.channel) ||
    !Array.isArray(value.probes) ||
    value.probes.length > MAX_PROBES ||
    !value.probes.every(isAssetFileName)
  ) {
    throw new RequestError("expected version, channel and up to 32 candidate file names");
  }
  return { version: value.version, channel: value.channel, probes: [...new Set(value.probes)] };
}

function isAsset(value: unknown): value is Record<string, unknown> & { fileName: string } {
  return (
    isObject(value) &&
    Object.keys(value).every((key) => ASSET_FIELDS.includes(key)) &&
    isAssetFileName(value.fileName) &&
    (value.platform === undefined ||
      (typeof value.platform === "string" && DESKTOP_PLATFORMS.has(value.platform))) &&
    (value.arch === undefined ||
      (typeof value.arch === "string" && ARCHITECTURES.has(value.arch))) &&
    (value.contentType === undefined ||
      (typeof value.contentType === "string" &&
        value.contentType.length > 0 &&
        Array.from(value.contentType).every(
          (character) => character >= " " && character <= "~",
        ))) &&
    (value.sha256 === undefined ||
      (typeof value.sha256 === "string" &&
        value.sha256.length === 64 &&
        /^[0-9a-f]+$/iu.test(value.sha256)))
  );
}

export function parseRegistration(value: unknown) {
  if (
    !isObject(value) ||
    !Object.keys(value).every((key) => RELEASE_FIELDS.includes(key)) ||
    !isDesktopVersion(value.version) ||
    (value.category !== undefined && value.category !== "desktop") ||
    (value.channel !== undefined && !isChannel(value.channel)) ||
    ![value.notes, value.releaseNotesUrl, value.tagName].every(
      (field) => field === undefined || typeof field === "string",
    ) ||
    !Array.isArray(value.assets) ||
    value.assets.length === 0 ||
    value.assets.length > MAX_ASSETS ||
    !value.assets.every(isAsset) ||
    new Set(value.assets.map((asset) => asset.fileName)).size !== value.assets.length
  ) {
    throw new RequestError("invalid desktop release metadata");
  }
  return { ...value, category: "desktop" };
}
