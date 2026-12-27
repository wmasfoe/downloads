/**
 * @file publish.ts
 * @description 发布/管理 API：登记发布、提交上线、撤回，以及应用与令牌的管理。
 *
 * 这些端点**不入边缘缓存、不加 CORS**：它们是凭证保护的写接口，由 CI 或运维终端调用。
 * 读写分离是刻意的——公共读路径走 `/:app/...` 与 `/api/:app/...`，写路径统一在
 * `/api/publish/*` 与 `/api/admin/*` 下，避免和「应用名恰好叫 publish」的读路径混淆。
 */

import {
  classifyAssetFile,
  getMimeType,
  isPrimaryDownloadAsset,
  type AssetArch,
  type CreateReleaseRequest,
  type CreateReleaseResponse,
  type PublishAssetRequest,
  type PublishUpload,
  type ReleaseCategory,
  type ReleaseChannel,
  type ReleasePlatform,
} from "@jiaqili/downloads-contract";
import { decodePathSegment, type RouterContext } from "../context.ts";
import { clearReleaseCache } from "../../distribution/github-releases.ts";
import { RecordError } from "../../records/db.ts";
import { getDb, getApp, LEGACY_APP_ID, listApps, registerApp } from "../../records/apps.ts";
import { isPresignConfigured, presignPut } from "../../records/presign.ts";
import {
  approveDesktopBaseline,
  completeRelease,
  draftCoordinateState,
  getRelease,
  legacyBaselineImportKey,
  listDesktopBaselines,
  upsertDraft,
  yankRelease,
  type DesktopBaselineInput,
} from "../../records/releases.ts";
import {
  authenticateAdmin,
  authenticatePublish,
  listTokens,
  mintToken,
  revokeToken,
} from "../../records/tokens.ts";
import {
  assertFreeLegacyCoordinate,
  isLegacyStableDesktop,
} from "../../releases/legacy-evidence.ts";
import { isStableVersion } from "../../releases/semver.ts";
import { purgeAppCacheUrls } from "../purge.ts";

const CATEGORIES = new Set<ReleaseCategory>(["desktop", "android", "ios"]);
const CHANNELS = new Set<ReleaseChannel>(["stable", "beta"]);
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const ASSET_PLATFORMS = new Set<ReleasePlatform>([
  "macos-arm64",
  "macos-x64",
  "windows-x64",
  "windows-arm64",
  "linux-appimage",
  "linux-deb",
  "android",
  "ios",
  "updater",
  "other",
]);
const ASSET_ARCHES = new Set<AssetArch>(["arm64", "x64", "universal", "none"]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json",
      // 凭证保护的写接口，任何中间层都不许缓存。
      "Cache-Control": "no-store",
    },
  });
}

function errorResponse(error: unknown): Response {
  if (error instanceof RecordError) {
    return json({ error: error.message, code: error.code }, error.status);
  }
  const message = error instanceof Error ? error.message : String(error);
  return json({ error: "publish request failed", message, code: "invalid_request" }, 500);
}

async function readJsonBody<T>(request: Request): Promise<T> {
  const text = await request.text();
  if (text.length > 1024 * 1024) {
    throw new RecordError("request body too large (max 1MB of metadata)", {
      status: 413,
      code: "invalid_request",
    });
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new RecordError("request body must be valid JSON", {
      status: 400,
      code: "invalid_request",
    });
  }
}

function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new RecordError(`${name} must be a string`, { status: 400, code: "invalid_request" });
  }
  return value;
}

/**
 * 文件名会进入对象键与 URL，必须挡掉路径穿越与控制字符：
 * 一个 `../other-app/x` 就能把发布写到别的应用目录下。
 */
function validateFileName(fileName: unknown): string {
  if (typeof fileName !== "string" || fileName.trim() === "") {
    throw new RecordError("asset.fileName is required", { status: 400, code: "invalid_request" });
  }
  if (fileName.length > 200) {
    throw new RecordError(`asset.fileName is too long: ${fileName.slice(0, 40)}…`, {
      status: 400,
      code: "invalid_request",
    });
  }
  if (
    fileName === "." ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("..")
  ) {
    throw new RecordError(`asset.fileName must be a plain file name: ${fileName}`, {
      status: 400,
      code: "invalid_request",
    });
  }
  // eslint-disable-next-line no-control-regex -- 明确要拒绝控制字符
  if (/[\u0000-\u001f\u007f]/.test(fileName)) {
    throw new RecordError("asset.fileName contains control characters", {
      status: 400,
      code: "invalid_request",
    });
  }
  return fileName;
}

function validateVersion(version: unknown): string {
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw new RecordError("version must look like 1.2.3 (semver)", {
      status: 400,
      code: "invalid_request",
    });
  }
  return version;
}

function resolveCategory(raw: unknown, fallback: ReleaseCategory): ReleaseCategory {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !CATEGORIES.has(raw as ReleaseCategory)) {
    throw new RecordError("category must be one of desktop, android, ios", {
      status: 400,
      code: "invalid_request",
    });
  }
  return raw as ReleaseCategory;
}

function resolveChannel(raw: unknown): ReleaseChannel {
  if (raw === undefined) return "stable";
  if (typeof raw !== "string" || !CHANNELS.has(raw as ReleaseChannel)) {
    throw new RecordError("channel must be one of stable, beta", {
      status: 400,
      code: "invalid_request",
    });
  }
  return raw as ReleaseChannel;
}

interface NormalizedAsset extends PublishAssetRequest {
  fileName: string;
  platform: ReleasePlatform;
  arch: AssetArch;
  contentType: string;
  isPrimary: boolean;
}

function normalizeAssets(assets: unknown): NormalizedAsset[] {
  if (!Array.isArray(assets) || assets.length === 0) {
    throw new RecordError("assets must be a non-empty array", {
      status: 400,
      code: "invalid_request",
    });
  }

  const seen = new Set<string>();
  return assets.map((raw) => {
    if (typeof raw !== "object" || raw === null) {
      throw new RecordError("each asset must be an object", {
        status: 400,
        code: "invalid_request",
      });
    }
    const asset = raw as PublishAssetRequest;
    const fileName = validateFileName(asset.fileName);
    if (seen.has(fileName)) {
      throw new RecordError(`duplicate asset.fileName: ${fileName}`, {
        status: 400,
        code: "invalid_request",
      });
    }
    seen.add(fileName);

    const sha256 = optionalText(asset.sha256, "asset.sha256")?.toLowerCase();
    const contentType = optionalText(asset.contentType, "asset.contentType");
    if (
      (sha256 !== undefined && !/^[0-9a-f]{64}$/.test(sha256)) ||
      (contentType !== undefined && !/^[\x20-\x7e]+$/.test(contentType)) ||
      (asset.platform !== undefined && !ASSET_PLATFORMS.has(asset.platform)) ||
      (asset.arch !== undefined && !ASSET_ARCHES.has(asset.arch))
    ) {
      throw new RecordError(`invalid asset metadata for ${fileName}`, {
        status: 400,
        code: "invalid_request",
      });
    }
    const inferred = classifyAssetFile(fileName);
    return {
      fileName,
      // 分类与发布声明不一致时以声明为准，但默认相信文件名推断。
      platform: asset.platform ?? inferred.platform,
      arch: asset.arch ?? inferred.arch,
      contentType: contentType ?? getMimeType(fileName),
      sha256,
      isPrimary: isPrimaryDownloadAsset(fileName),
    };
  });
}

/** 应用必须已注册；未注册返回 404，避免任意路径都能创建发布记录。 */
async function requireRegisteredApp(db: D1Database, app: string): Promise<void> {
  const record = await getApp(db, app);
  if (!record) {
    throw new RecordError(`app "${app}" is not registered (create it with POST /api/admin/apps)`, {
      status: 404,
      code: "not_found",
    });
  }
}

function legacySources({ env, githubRepo, url }: RouterContext) {
  return { env, githubRepo, origin: url.origin };
}

async function handlePreflight(context: RouterContext, app: string): Promise<Response> {
  const { request, url, env } = context;
  if (request.method !== "GET")
    return json({ error: "method not allowed", code: "invalid_request" }, 405);
  const db = getDb(env);
  if (!db) return json({ error: "preflight unavailable", code: "invalid_request" }, 503);
  try {
    const auth = await authenticatePublish(db, request, app, "publish");
    if (!auth.ok)
      return json(
        { error: auth.status === 401 ? "unauthorized" : "forbidden", code: auth.code },
        auth.status,
      );
    const values = ["category", "version", "channel"].map((key) => url.searchParams.getAll(key));
    if (values.some((value) => value.length !== 1)) {
      return json(
        { error: "category, version and channel are required once each", code: "invalid_request" },
        400,
      );
    }
    const [[rawCategory], [rawVersion], [rawChannel]] = values;
    const category = resolveCategory(rawCategory, "desktop");
    const version = validateVersion(rawVersion);
    const channel = resolveChannel(rawChannel);
    await assertFreeLegacyCoordinate(legacySources(context), app, category, version);
    const state = await draftCoordinateState(db, { app, category, version, channel });
    return json({ app, category, version, channel, state });
  } catch (error) {
    if (error instanceof RecordError && error.status === 409) {
      return json({ error: "release coordinate is unavailable", code: "conflict" }, 409);
    }
    if (error instanceof RecordError && error.status === 400) return errorResponse(error);
    return json({ error: "preflight unavailable", code: "invalid_request" }, 503);
  }
}

async function handleCreateRelease(
  context: RouterContext,
  app: string,
  expectedCategory?: ReleaseCategory,
): Promise<Response> {
  const db = getDb(context.env);
  if (!db)
    throw new RecordError("D1 binding DOWNLOAD_ANALYTICS is missing", {
      status: 503,
      code: "invalid_request",
    });

  // 先判应用是否存在：未注册的应用返回 404，避免让人以为是凭证问题。
  await requireRegisteredApp(db, app);

  const auth = await authenticatePublish(db, context.request, app, "publish", context.ctx);
  if (!auth.ok) return json({ error: auth.message, code: auth.code }, auth.status);

  if (!isPresignConfigured(context.env)) {
    throw new RecordError(
      "presigned upload is not configured: set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET_NAME",
      { status: 503, code: "invalid_request" },
    );
  }

  const body = await readJsonBody<CreateReleaseRequest>(context.request);
  if (typeof body !== "object" || body === null) {
    throw new RecordError("release metadata must be an object", {
      status: 400,
      code: "invalid_request",
    });
  }
  const version = validateVersion(body.version);
  const category = resolveCategory(body.category, "desktop");
  if (expectedCategory !== undefined && category !== expectedCategory) {
    throw new RecordError("release category is not allowed", {
      status: 400,
      code: "invalid_request",
    });
  }
  const channel = resolveChannel(body.channel);
  const assets = normalizeAssets(body.assets);
  await assertFreeLegacyCoordinate(legacySources(context), app, category, version);

  const draft = await upsertDraft(db, {
    app,
    version,
    category,
    channel,
    notes: optionalText(body.notes, "notes"),
    releaseNotesUrl: optionalText(body.releaseNotesUrl, "releaseNotesUrl"),
    tagName: optionalText(body.tagName, "tagName"),
    assets,
  });

  // 按与 upsert 相同的顺序生成签名地址（SDK 用 fileName 匹配，顺序无关）。
  const uploads: PublishUpload[] = [];
  for (const asset of draft.release.assets) {
    const signed = await presignPut(context.env, asset.objectKey, {
      contentType: asset.contentType,
    });
    uploads.push({
      fileName: asset.fileName,
      objectKey: asset.objectKey,
      method: "PUT",
      url: signed.url,
      headers: signed.headers,
      expiresInSeconds: signed.expiresInSeconds,
    });
  }

  const response: CreateReleaseResponse = { release: draft.release, uploads };
  return json(response, draft.created ? 201 : 200);
}

async function handleCompleteRelease(
  context: RouterContext,
  app: string,
  releaseId: string,
  expectedCategory?: ReleaseCategory,
): Promise<Response> {
  const db = getDb(context.env);
  if (!db)
    throw new RecordError("D1 binding DOWNLOAD_ANALYTICS is missing", {
      status: 503,
      code: "invalid_request",
    });
  const bucket = context.env.RELEASE_BUCKET;
  if (!bucket)
    throw new RecordError("R2 binding RELEASE_BUCKET is missing", {
      status: 503,
      code: "invalid_request",
    });

  const auth = await authenticatePublish(db, context.request, app, "publish", context.ctx);
  if (!auth.ok) return json({ error: auth.message, code: auth.code }, auth.status);

  const release = await completeRelease(
    db,
    bucket,
    app,
    releaseId,
    (draft) =>
      assertFreeLegacyCoordinate(legacySources(context), app, draft.category, draft.version),
    expectedCategory,
  );

  // Public reads bypass the Cache API and consult D1 on each request.
  if (app === LEGACY_APP_ID) clearReleaseCache();

  return json({
    release,
    manifest: { version: release.version, assets: release.assets.length },
    purgedCount: 0,
  });
}

async function handleYankRelease(
  context: RouterContext,
  app: string,
  releaseId: string,
): Promise<Response> {
  const db = getDb(context.env);
  if (!db)
    throw new RecordError("D1 binding DOWNLOAD_ANALYTICS is missing", {
      status: 503,
      code: "invalid_request",
    });

  const auth = await authenticatePublish(db, context.request, app, "yank", context.ctx);
  if (!auth.ok) return json({ error: auth.message, code: auth.code }, auth.status);

  const release = await yankRelease(db, app, releaseId);
  if (app === LEGACY_APP_ID) clearReleaseCache();
  return json({ release });
}

function baselineVersion(raw: unknown): string {
  const version = validateVersion(raw);
  if (!isStableVersion(version)) {
    throw invalidBaselineRequest("baseline requires a final version");
  }
  return version;
}

function requireReleaseBucket(env: RouterContext["env"]): R2Bucket {
  if (!env.RELEASE_BUCKET) {
    throw new RecordError("R2 binding RELEASE_BUCKET is missing", {
      status: 503,
      code: "invalid_request",
    });
  }
  return env.RELEASE_BUCKET;
}

async function readDesktopBaselineImport(
  context: RouterContext,
  rawVersion: string,
  rawFileName: string,
): Promise<Response> {
  if (context.request.method !== "GET") {
    return json({ error: "method not allowed", code: "invalid_request" }, 405);
  }
  const version = baselineVersion(decodePathSegment(rawVersion));
  const fileName = validateFileName(decodePathSegment(rawFileName));
  const object = await requireReleaseBucket(context.env).get(
    legacyBaselineImportKey(version, fileName),
  );
  if (!object) return json({ error: "baseline import not found", code: "not_found" }, 404);
  return new Response(object.body, {
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/octet-stream",
      "Content-Length": String(object.size),
      "X-Content-Type-Options": "nosniff",
      "X-R2-Object-Version": object.version,
    },
  });
}

function invalidBaselineRequest(message: string): RecordError {
  return new RecordError(message, { status: 400, code: "invalid_request" });
}

function normalizeDesktopBaseline(body: Record<string, unknown>): DesktopBaselineInput {
  const mode = body?.mode === undefined ? "copy" : body.mode;
  if (mode !== "copy" && mode !== "reuse")
    throw invalidBaselineRequest("baseline mode must be copy or reuse");

  const version = baselineVersion(body?.version);
  const assets = normalizeAssets(body.assets).map((asset) => {
    if (!asset.sha256) throw invalidBaselineRequest("baseline requires the SHA-256 of every file");
    return { ...asset, sha256: asset.sha256 };
  });
  const metadata = {
    app: LEGACY_APP_ID,
    category: "desktop",
    channel: "stable",
    version,
    notes: optionalText(body.notes, "notes"),
    releaseNotesUrl: optionalText(body.releaseNotesUrl, "releaseNotesUrl"),
    tagName: optionalText(body.tagName, "tagName"),
  } as const;
  if (mode === "copy") return { ...metadata, mode, assets };

  const allowedFields = new Set([
    "version",
    "mode",
    "assets",
    "notes",
    "releaseNotesUrl",
    "tagName",
  ]);
  if (Object.keys(body).some((key) => !allowedFields.has(key))) {
    throw invalidBaselineRequest("unexpected field in baseline reuse request");
  }
  const allowedAssetFields = new Set([
    "fileName",
    "sha256",
    "platform",
    "arch",
    "contentType",
    "sizeBytes",
    "objectVersion",
  ]);
  const submitted = body.assets as Record<string, unknown>[];
  return {
    ...metadata,
    mode,
    assets: assets.map((asset, index) => {
      const entry = submitted[index];
      const { sizeBytes, objectVersion } = entry;
      if (
        Object.keys(entry).some((key) => !allowedAssetFields.has(key)) ||
        typeof sizeBytes !== "number" ||
        !Number.isSafeInteger(sizeBytes) ||
        sizeBytes <= 0 ||
        typeof objectVersion !== "string" ||
        !objectVersion.trim()
      ) {
        throw invalidBaselineRequest(
          `invalid baseline size, R2 version or fields for ${asset.fileName}`,
        );
      }
      return { ...asset, sizeBytes, objectVersion };
    }),
  };
}

async function handleDesktopBaselines(
  context: RouterContext,
  db: D1Database,
  segments: string[],
): Promise<Response> {
  const { request } = context;
  if (segments[3] !== LEGACY_APP_ID) {
    return json({ error: "unknown admin route", code: "not_found" }, 404);
  }
  await requireRegisteredApp(db, LEGACY_APP_ID);
  if (segments.length === 8 && segments[5] === "imports") {
    return readDesktopBaselineImport(context, segments[6], segments[7]);
  }
  if (segments.length > 6) {
    return json({ error: "unknown admin route", code: "not_found" }, 404);
  }
  if (segments.length === 5 && request.method === "GET") {
    return json({ releases: await listDesktopBaselines(db, LEGACY_APP_ID) });
  }
  if (segments.length === 6 && request.method === "DELETE") {
    const release = await yankRelease(db, LEGACY_APP_ID, segments[5], true);
    clearReleaseCache();
    return json({ release });
  }
  if (segments.length !== 5 || request.method !== "POST") {
    return json({ error: "method not allowed", code: "invalid_request" }, 405);
  }
  const bucket = requireReleaseBucket(context.env);
  const input = normalizeDesktopBaseline(await readJsonBody<Record<string, unknown>>(request));
  if (!(await isLegacyStableDesktop(legacySources(context), input.version))) {
    throw new RecordError("baseline version has no public Inkpoint desktop stable evidence", {
      status: 409,
      code: "conflict",
    });
  }
  const release = await approveDesktopBaseline(db, bucket, input);
  clearReleaseCache();
  return json({ release }, 201);
}

/** 管理端：注册应用 / 签发令牌 / 吊销令牌。 */
async function handleAdmin(context: RouterContext, segments: string[]): Promise<Response> {
  if (!authenticateAdmin(context.env, context.request)) {
    return json({ error: "admin token required", code: "unauthorized" }, 401);
  }

  const db = getDb(context.env);
  if (!db)
    throw new RecordError("D1 binding DOWNLOAD_ANALYTICS is missing", {
      status: 503,
      code: "invalid_request",
    });

  if (segments.length >= 5 && segments[2] === "apps" && segments[4] === "desktop-baselines") {
    return handleDesktopBaselines(context, db, segments);
  }

  // /api/admin/apps
  if (segments.length === 3) {
    if (context.request.method === "GET") {
      return json({ apps: await listApps(db) });
    }
    if (context.request.method === "POST") {
      const body = await readJsonBody<{
        id?: string;
        displayName?: string;
        homepageUrl?: string;
        repository?: string;
      }>(context.request);
      if (!body.id) {
        throw new RecordError("id is required", { status: 400, code: "invalid_request" });
      }
      const app = await registerApp(db, {
        id: body.id,
        displayName: body.displayName,
        homepageUrl: body.homepageUrl,
        repository: body.repository,
      });
      return json({ app }, 201);
    }
    return json({ error: "method not allowed", code: "invalid_request" }, 405);
  }

  // /api/admin/apps/:app/tokens
  const app = segments[3];
  if (segments[4] !== "tokens") {
    return json({ error: "unknown admin route", code: "not_found" }, 404);
  }
  await requireRegisteredApp(db, app);

  if (segments.length === 5) {
    if (context.request.method === "GET") {
      return json({ tokens: await listTokens(db, app) });
    }
    if (context.request.method === "POST") {
      const body = await readJsonBody<{ name?: string; scopes?: string }>(context.request);
      const minted = await mintToken(db, app, { name: body.name, scopes: body.scopes });
      // 明文令牌只在这里出现一次，调用方必须立刻存进 CI secret。
      return json({ token: minted.token, record: minted.record }, 201);
    }
    return json({ error: "method not allowed", code: "invalid_request" }, 405);
  }

  // /api/admin/apps/:app/tokens/:id
  const tokenId = segments[5];
  if (context.request.method === "DELETE") {
    const revoked = await revokeToken(db, app, tokenId);
    return revoked
      ? json({ revoked: true })
      : json({ error: "token not found", code: "not_found" }, 404);
  }
  return json({ error: "method not allowed", code: "invalid_request" }, 405);
}

/**
 * 路由入口。返回 `undefined` 表示不是发布/管理请求，交给后续路由族处理。
 *
 * 必须排在其它路由族之前：`/api/publish/...` 里的 `publish` 会被 `/api/:app/...`
 * 当作应用名匹配，`/api/admin/...` 同理。
 */
export async function handlePublishRoutes(
  context: RouterContext,
  expectedCategory?: ReleaseCategory,
): Promise<Response | undefined> {
  const { path, request } = context;

  if (path.startsWith("/api/admin/")) {
    try {
      return await handleAdmin(context, path.split("/").filter(Boolean));
    } catch (error) {
      return errorResponse(error);
    }
  }

  const match = /^\/api\/publish\/([^/]+)\/(.+)$/.exec(path);
  if (!match) return undefined;

  const [, app, rest] = match;
  const parts = rest.split("/").filter(Boolean);

  try {
    if (parts.length === 1 && parts[0] === "preflight") return await handlePreflight(context, app);

    // POST /api/publish/:app/releases
    if (parts.length === 1 && parts[0] === "releases") {
      if (request.method !== "POST") {
        return json({ error: "method not allowed", code: "invalid_request" }, 405);
      }
      return await handleCreateRelease(context, app, expectedCategory);
    }

    // POST /api/publish/:app/purge
    if (parts.length === 1 && parts[0] === "purge") {
      if (request.method !== "POST") {
        return json({ error: "method not allowed", code: "invalid_request" }, 405);
      }
      const db = getDb(context.env);
      if (!db)
        throw new RecordError("D1 binding DOWNLOAD_ANALYTICS is missing", {
          status: 503,
          code: "invalid_request",
        });
      const auth = await authenticatePublish(db, request, app, "purge", context.ctx);
      if (!auth.ok) return json({ error: auth.message, code: auth.code }, auth.status);
      const purged = await purgeAppCacheUrls(context.request, context.env, app);
      return json({ purged });
    }

    // /api/publish/:app/releases/:id[/complete]
    if (parts[0] === "releases" && parts.length >= 2) {
      const releaseId = parts[1];
      const isComplete = parts[2] === "complete";
      if (parts.length > 3 || (parts.length === 3 && !isComplete)) {
        return json({ error: "unknown publish route", code: "not_found" }, 404);
      }

      if (isComplete) {
        if (request.method !== "POST") {
          return json({ error: "method not allowed", code: "invalid_request" }, 405);
        }
        return await handleCompleteRelease(context, app, releaseId, expectedCategory);
      }

      if (request.method === "DELETE") {
        return await handleYankRelease(context, app, releaseId);
      }

      if (request.method === "GET") {
        const db = getDb(context.env);
        if (!db)
          throw new RecordError("D1 binding DOWNLOAD_ANALYTICS is missing", {
            status: 503,
            code: "invalid_request",
          });
        const auth = await authenticatePublish(db, request, app, "read", context.ctx);
        if (!auth.ok) return json({ error: auth.message, code: auth.code }, auth.status);
        const release = await getRelease(db, app, releaseId);
        return release
          ? json({ release })
          : json({ error: "release not found", code: "not_found" }, 404);
      }

      return json({ error: "method not allowed", code: "invalid_request" }, 405);
    }

    return json({ error: "unknown publish route", code: "not_found" }, 404);
  } catch (error) {
    return errorResponse(error);
  }
}
