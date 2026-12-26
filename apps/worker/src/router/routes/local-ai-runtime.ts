import { serveR2BucketObject, serveR2Object } from "../../distribution/object-responses.ts";
import type { Env } from "../../types.ts";

const RUNTIME_ROOT = "inkpoint/ai/runtime";
const LEGACY_ORIGIN = "https://download.jiaqi.im";
const NEW_ORIGIN = "https://downloads.jiaqi.im";
const NEW_MANIFEST_ROOT = "inkpoint/ai/runtime-manifests/downloads.jiaqi.im";
const VERSION_PATTERN = /^[a-z0-9][a-z0-9.-]*$/;
const PLATFORMS = ["linux-aarch64", "linux-x86_64", "macos-aarch64", "windows-x86_64"];
const MANIFEST = "manifest.json";
const SIGNATURE = "manifest.json.sig";
const MANIFEST_CACHE_CONTROL = "public, max-age=60, s-maxage=600, stale-while-revalidate=86400";
const ARCHIVE_CACHE_CONTROL = "public, max-age=2592000, s-maxage=31536000, immutable";
const ARCHIVE_TYPE = "application/gzip";

function runtimeError(request: Request, status: number, error: string): Response {
  const headers = new Headers({
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "no-store",
  });
  if (status === 405) headers.set("Allow", "GET, HEAD");
  return new Response(request.method === "HEAD" ? null : JSON.stringify({ error }), {
    status,
    headers,
  });
}

export async function handleLocalAiRuntimeRoutes(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  if (!/^\/[^/]+\/ai\/runtime(?:\/|$)/.test(path)) return undefined;

  const root = `/${RUNTIME_ROOT}`;
  if (path !== root && !path.startsWith(`${root}/`)) {
    return runtimeError(request, 404, "Local AI runtime not found");
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return runtimeError(request, 405, "Method Not Allowed");
  }

  const legacy = url.origin === LEGACY_ORIGIN;
  const revision = env.AI_RUNTIME_NEW_DOMAIN_MANIFEST_REVISION;
  if (!legacy && (url.origin !== NEW_ORIGIN || !revision || !VERSION_PATTERN.test(revision))) {
    return runtimeError(request, 404, "Local AI runtime is unavailable on this origin");
  }

  const relative = path.slice(root.length + 1);
  const bucket = env.RELEASE_BUCKET;
  if (!bucket) return runtimeError(request, 404, "Local AI runtime not found");

  if (relative === MANIFEST || relative === SIGNATURE) {
    if (legacy) return serveLegacyManifest(bucket, relative, request, ctx);
    const prefix = `${NEW_MANIFEST_ROOT}/${revision}`;
    const other = relative === MANIFEST ? SIGNATURE : MANIFEST;
    // 配置只选择已签名的一对对象。新域不会回退到旧域清单或其签名。
    const counterpart = await bucket.head(`${prefix}/${other}`);
    if (!counterpart?.size) {
      return runtimeError(request, 404, "Local AI runtime manifest pair not found");
    }
    return serveManifest(bucket, prefix, relative, request, true);
  }

  const segments = relative.split("/");
  const [version, archive] = segments;
  if (
    segments.length !== 2 ||
    !VERSION_PATTERN.test(version) ||
    !PLATFORMS.some((platform) => archive === `${version}-${platform}.tar.gz`)
  ) {
    return runtimeError(request, 404, "Local AI runtime archive not found");
  }

  // 两个域使用相同的不可变归档字节。运行时下载无桌面安装包统计。
  const response = await serveArchive(bucket, `${RUNTIME_ROOT}/${version}/${archive}`, request);
  return response ?? runtimeError(request, 404, "Local AI runtime archive not found");
}

async function serveLegacyManifest(
  bucket: R2Bucket,
  filename: string,
  request: Request,
  ctx?: ExecutionContext,
): Promise<Response> {
  const cache =
    typeof caches !== "undefined" && "default" in caches ? (caches.default as Cache) : undefined;
  const cacheKey = new Request(`${LEGACY_ORIGIN}/${RUNTIME_ROOT}/${filename}`);
  const bypass =
    request.headers.get("Cache-Control")?.includes("no-cache") ||
    request.headers.get("Pragma")?.includes("no-cache");
  if (!bypass && cache) {
    const cached = await cache.match(cacheKey);
    if (cached?.ok) {
      return request.method === "HEAD" ? new Response(null, cached) : cached;
    }
  }

  const response = await serveManifest(bucket, RUNTIME_ROOT, filename, request);
  if (request.method === "GET" && response.ok && cache && ctx) {
    ctx.waitUntil(cache.put(cacheKey, response.clone()));
  }
  return response;
}

async function serveManifest(
  bucket: R2Bucket,
  prefix: string,
  filename: string,
  request: Request,
  requireNonempty = false,
): Promise<Response> {
  const key = `${prefix}/${filename}`;
  const download = request.method === "GET" ? await bucket.get(key) : null;
  const object = request.method === "HEAD" ? await bucket.head(key) : download;
  if (!object || (requireNonempty && object.size === 0)) {
    return runtimeError(request, 404, "Local AI runtime manifest or signature not found");
  }
  const contentType = filename === MANIFEST ? "application/json" : "text/plain";
  return new Response(download?.body ?? null, {
    headers: {
      "Content-Type": `${contentType}; charset=utf-8`,
      "Content-Length": String(object.size),
      "Cache-Control": MANIFEST_CACHE_CONTROL,
      "Access-Control-Allow-Origin": "*",
    },
  });
}

async function serveArchive(
  bucket: R2Bucket,
  key: string,
  request: Request,
): Promise<Response | null> {
  if (request.method === "HEAD") {
    const object = await bucket.head(key);
    if (!object) return null;
    const headers = new Headers();
    object.writeHttpMetadata(headers);
    headers.set("Content-Type", ARCHIVE_TYPE);
    headers.set("Content-Length", String(object.size));
    headers.set("ETag", object.httpEtag);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Cache-Control", ARCHIVE_CACHE_CONTROL);
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(null, { headers });
  }

  if (request.headers.get("Range")) {
    const response = await serveR2BucketObject(bucket, key, request, { contentType: ARCHIVE_TYPE });
    // Ranges the shared parser ignores still return a full 200 with the archive length.
    if (response?.status === 200) {
      const object = await bucket.head(key);
      if (object) response.headers.set("Content-Length", String(object.size));
    }
    return response;
  }

  const object = await bucket.get(key);
  if (!object) return null;
  const response = await serveR2Object(object, undefined, ARCHIVE_TYPE);
  response.headers.set("Content-Length", String(object.size));
  return response;
}
