#!/usr/bin/env node
// 由 scripts/build-action.mjs 生成，请勿手改。改动后请运行 pnpm build:action。

// packages/client/src/cli.ts
import { appendFile } from "node:fs/promises";

// packages/contract/src/platform.ts
function isArm64AssetName(name) {
  const lower = name.toLowerCase();
  return lower.includes("arm64") || lower.includes("aarch64");
}
function isX64AssetName(name) {
  const lower = name.toLowerCase();
  if (isArm64AssetName(lower)) return false;
  return lower.includes("x64") || lower.includes("x86_64") || lower.includes("amd64");
}
function isUniversalAssetName(name) {
  return name.toLowerCase().includes("universal");
}
var LABELS = {
  "macos-arm64": "macOS (Apple Silicon) \xB7 DMG",
  "macos-x64": "macOS (Intel) \xB7 DMG",
  "windows-x64": "Windows (x64) \xB7 Setup",
  "windows-arm64": "Windows (ARM64) \xB7 Setup",
  "linux-appimage": "Linux \xB7 AppImage",
  "linux-deb": "Linux \xB7 DEB",
  android: "Android \xB7 APK",
  ios: "iOS \xB7 \u672A\u7B7E\u540D IPA\uFF08\u81EA\u7B7E\u5B89\u88C5\uFF09",
  updater: "Tauri \u81EA\u52A8\u66F4\u65B0\u5305",
  other: "\u5176\u4ED6\u9644\u4EF6"
};
function platformLabel(platform, arch = "none") {
  if (platform === "linux-appimage" || platform === "linux-deb") {
    const kind = platform === "linux-deb" ? "DEB" : "AppImage";
    if (arch === "arm64") return `Linux (ARM64) \xB7 ${kind}`;
    if (arch === "x64") return `Linux (x86_64) \xB7 ${kind}`;
    return `Linux \xB7 ${kind}`;
  }
  return LABELS[platform];
}
function classifyAssetFile(fileName) {
  const lower = fileName.toLowerCase();
  const arm64 = isArm64AssetName(lower);
  const x64 = isX64AssetName(lower);
  const universal = isUniversalAssetName(lower);
  const arch = universal ? "universal" : arm64 ? "arm64" : x64 ? "x64" : "none";
  const make = (platform) => {
    const category = platform === "android" ? "android" : platform === "ios" ? "ios" : "desktop";
    return { platform, arch, platformLabel: platformLabel(platform, arch), category };
  };
  if (lower.endsWith(".dmg")) {
    if (universal) return { ...make("macos-arm64"), platformLabel: "macOS (Universal) \xB7 DMG" };
    return make(x64 ? "macos-x64" : "macos-arm64");
  }
  if (lower.endsWith(".exe")) return make(arm64 ? "windows-arm64" : "windows-x64");
  if (lower.endsWith(".msi")) return make(arm64 ? "windows-arm64" : "windows-x64");
  if (lower.endsWith(".appimage")) return make("linux-appimage");
  if (lower.endsWith(".deb")) return make("linux-deb");
  if (lower.endsWith(".apk")) return make("android");
  if (lower.endsWith(".ipa")) return make("ios");
  if (lower.endsWith(".sig") || lower.endsWith(".tar.gz") || lower.endsWith(".nsis.zip")) {
    return make("updater");
  }
  return make("other");
}
var MIME_TYPES = {
  dmg: "application/x-apple-diskimage",
  exe: "application/x-msdownload",
  msi: "application/x-msi",
  appimage: "application/x-executable",
  deb: "application/vnd.debian.binary-package",
  apk: "application/vnd.android.package-archive",
  ipa: "application/octet-stream",
  gz: "application/gzip",
  zip: "application/zip",
  zsync: "application/octet-stream",
  sig: "text/plain",
  json: "application/json"
};
function getMimeType(fileName) {
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  return MIME_TYPES[ext] || "application/octet-stream";
}

// packages/contract/src/routes.ts
var enc = encodeURIComponent;
var routes = {
  /** 全量历史版本清单 */
  releases: (app) => `/api/${enc(app)}/releases`,
  /** 跨端最新版本元数据 */
  versionJson: (app) => `/api/${enc(app)}/version.json`,
  /** 某端的版本清单 */
  categoryReleases: (app, category) => `/api/${enc(app)}/${enc(category)}/releases`,
  /** 桌面端最新安装包直链（`slug` 见 `desktopLatestSlug`） */
  desktopLatest: (app, slug) => `/${enc(app)}/desktop/${enc(slug)}/latest`,
  /** Android 最新 APK */
  androidLatest: (app) => `/${enc(app)}/android/latest`,
  /** iOS 最新未签名 IPA */
  iosLatest: (app) => `/${enc(app)}/ios/latest`,
  /** 版本化文件直链，也是 R2 对象键的 URL 形态 */
  asset: (app, category, version, fileName) => `/${enc(app)}/${enc(category)}/${enc(version)}/${enc(fileName)}`,
  /** 桌面端自动更新清单 */
  updaterManifest: (app) => `/${enc(app)}/desktop/updater.json`,
  /** 登记发布（返回预签名上传地址） */
  publishReleases: (app) => `/api/publish/${enc(app)}/releases`,
  /** 查询单个发布记录 */
  publishRelease: (app, releaseId) => `/api/publish/${enc(app)}/releases/${enc(releaseId)}`,
  /** 提交发布（校验文件已落盘并对外生效） */
  completeRelease: (app, releaseId) => `/api/publish/${enc(app)}/releases/${enc(releaseId)}/complete`,
  /** 撤回发布 */
  yankRelease: (app, releaseId) => `/api/publish/${enc(app)}/releases/${enc(releaseId)}`,
  /** 清理某应用的边缘缓存 */
  publishPurge: (app) => `/api/publish/${enc(app)}/purge`,
  /** 管理端：注册应用 */
  adminApps: () => `/api/admin/apps`,
  /** 管理端：签发发布令牌 */
  adminTokens: (app) => `/api/admin/apps/${enc(app)}/tokens`,
  /** 管理端：吊销发布令牌 */
  adminToken: (app, tokenId) => `/api/admin/apps/${enc(app)}/tokens/${enc(tokenId)}`
};

// packages/client/src/http.ts
var DownloadCenterError = class extends Error {
  status;
  code;
  body;
  constructor(message, options = {}) {
    super(message);
    this.name = "DownloadCenterError";
    this.status = options.status ?? 0;
    this.code = options.code;
    this.body = options.body;
  }
  get retryable() {
    return this.status === 0 || this.status === 429 || this.status >= 500;
  }
};
var defaultRetryDelay = (attempt) => Math.min(8e3, 250 * 2 ** attempt);
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function joinUrl(baseUrl, path) {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}
async function requestJson(options) {
  const { baseUrl, path, method, init, body, retries, fetchImpl, retryDelayMs } = options;
  const url = joinUrl(baseUrl, path);
  const headers = new Headers(init?.headers);
  headers.set("Accept", "application/json");
  if (body !== void 0) headers.set("Content-Type", "application/json");
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetchImpl(url, {
        ...init,
        credentials: "omit",
        method,
        headers,
        body: body === void 0 ? void 0 : JSON.stringify(body)
      });
      const text = await response.text();
      const parsed = text ? safeJsonParse(text) : void 0;
      if (!response.ok) {
        const error = parsed;
        throw new DownloadCenterError(
          error?.message || error?.error || `${method} ${path} failed with ${response.status}`,
          { status: response.status, code: error?.code, body: parsed }
        );
      }
      return parsed;
    } catch (error) {
      const isRetryable = error instanceof DownloadCenterError ? error.retryable : true;
      if (!isRetryable || attempt >= retries) throw error;
      await delay(retryDelayMs(attempt));
    }
  }
}
function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return { error: text };
  }
}

// packages/client/src/plan.ts
import { stat } from "node:fs/promises";
import { basename } from "node:path";
function invalidRequest(message) {
  throw new DownloadCenterError(message, { code: "invalid_request" });
}
function platformCategory(platform) {
  if (platform === "other" || platform === "updater") return void 0;
  return platform === "android" || platform === "ios" ? platform : "desktop";
}
function fileCategory(fileName, platform) {
  const lower = fileName.toLowerCase();
  const base = lower.replace(/\.(?:sig|zsync)$/, "");
  if (["updater.json", "install.sh", "install.ps1"].includes(base) || /(?:\.app\.tar\.gz|\.(?:nsis|msi)\.zip)$/.test(base)) {
    return "desktop";
  }
  return platformCategory(base === lower ? platform : classifyAssetFile(base).platform);
}
async function planPublish({
  files,
  category,
  channel,
  concurrency
}) {
  if (!files.length) invalidRequest("publish requires at least one file");
  if (category !== void 0 && !["desktop", "android", "ios"].includes(category)) {
    invalidRequest("category must be one of desktop, android, ios");
  }
  if (channel !== void 0 && !["stable", "beta"].includes(channel)) {
    invalidRequest("channel must be one of stable, beta");
  }
  if (concurrency !== void 0 && (!Number.isInteger(concurrency) || concurrency < 1)) {
    invalidRequest("concurrency must be a positive integer");
  }
  const seen = /* @__PURE__ */ new Set();
  const categories = /* @__PURE__ */ new Set();
  const plannedFiles = files.map((file) => {
    const fileName = file.fileName ?? basename(file.path);
    if (seen.has(fileName)) invalidRequest(`duplicate file name in publish request: ${fileName}`);
    seen.add(fileName);
    const inferred = classifyAssetFile(fileName);
    const namedCategory = fileCategory(fileName, inferred.platform);
    const declaredCategory = file.platform && platformCategory(file.platform);
    if (namedCategory && declaredCategory && namedCategory !== declaredCategory) {
      invalidRequest(
        `${fileName} indicates ${namedCategory}, but platform ${file.platform} indicates ${declaredCategory}`
      );
    }
    const detectedCategory2 = namedCategory ?? declaredCategory;
    if (detectedCategory2) categories.add(detectedCategory2);
    const platform = file.platform ?? inferred.platform;
    const arch = file.arch ?? inferred.arch;
    const asset = {
      fileName,
      platform,
      arch,
      contentType: file.contentType ?? getMimeType(fileName),
      sha256: file.sha256
    };
    return {
      path: file.path,
      asset,
      label: file.platform || file.arch ? platformLabel(platform, arch) : inferred.platformLabel
    };
  });
  if (categories.size > 1) {
    invalidRequest(
      `mixed release categories (${[...categories].join(", ")}); publish each category separately`
    );
  }
  const [detectedCategory] = categories;
  if (category && detectedCategory && category !== detectedCategory) {
    invalidRequest(`category ${category} conflicts with ${detectedCategory} artifacts`);
  }
  for (const { path } of plannedFiles) {
    if (!(await stat(path)).isFile()) invalidRequest(`not a regular file: ${path}`);
  }
  return { category: category ?? detectedCategory ?? "desktop", files: plannedFiles };
}

// packages/client/src/read.ts
function createDownloadCenterReader(options) {
  const get = (path) => requestJson({
    baseUrl: options.baseUrl,
    path,
    method: "GET",
    retries: options.retries ?? 3,
    fetchImpl: options.fetch ?? globalThis.fetch,
    retryDelayMs: options.retryDelayMs ?? defaultRetryDelay
  });
  return {
    listReleases: (app) => get(routes.releases(app)),
    getVersionManifest: (app) => get(routes.versionJson(app))
  };
}

// packages/client/src/upload.ts
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat as stat2 } from "node:fs/promises";
async function sha256File(filePath) {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  await new Promise((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      sizeBytes += buffer.length;
      hash.update(buffer);
    });
    stream.on("error", reject);
    stream.on("end", resolve);
  });
  return { sha256: hash.digest("hex"), sizeBytes };
}
async function uploadFile(options) {
  const { filePath, url, headers, retries, fetchImpl, retryDelayMs } = options;
  const { size } = await stat2(filePath);
  for (let attempt = 0; ; attempt++) {
    const stream = createReadStream(filePath);
    let error;
    try {
      const init = {
        method: "PUT",
        headers: { ...headers, "Content-Length": String(size) },
        body: stream,
        duplex: "half",
        redirect: "manual"
      };
      const response = await fetchImpl(url, init);
      await response.body?.cancel().catch(() => {
      });
      if (response.ok) return;
      error = new DownloadCenterError(`Upload failed with ${response.status}`, {
        status: response.status
      });
    } catch {
      error = new DownloadCenterError("Upload request failed");
    } finally {
      stream.destroy();
    }
    if (!error.retryable || attempt >= retries) throw error;
    await delay(retryDelayMs(attempt));
  }
}

// packages/client/src/index.ts
function createDownloadCenter(options) {
  const { baseUrl } = options;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const retries = options.retries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? defaultRetryDelay;
  const call = (path, method, body) => {
    const token = requireToken(options.token);
    return requestJson({
      baseUrl,
      path,
      method,
      body,
      retries,
      fetchImpl,
      retryDelayMs,
      init: { headers: { Authorization: `Bearer ${token}` }, redirect: "manual" }
    }).catch((error) => {
      throw redactPublishError(error, token, method, path);
    });
  };
  const center = {
    ...createDownloadCenterReader({ baseUrl, fetch: fetchImpl, retries, retryDelayMs }),
    createRelease: (app, request) => call(routes.publishReleases(app), "POST", request),
    completeRelease: (app, releaseId) => call(routes.completeRelease(app, releaseId), "POST"),
    async yankRelease(app, releaseId) {
      const { release } = await call(
        routes.yankRelease(app, releaseId),
        "DELETE"
      );
      return release;
    },
    purge: (app) => call(routes.publishPurge(app), "POST"),
    async publish(publishOptions) {
      const { app, version, onProgress } = publishOptions;
      const { category, files } = await planPublish(publishOptions);
      requireToken(options.token);
      const total = files.length;
      const assets = [];
      for (const [index, { path, asset }] of files.entries()) {
        const { fileName } = asset;
        onProgress?.({ stage: "hash", fileName, index, total: files.length });
        const sha256 = asset.sha256 ?? (await sha256File(path)).sha256;
        assets.push({ ...asset, sha256 });
      }
      const created = await center.createRelease(app, {
        version,
        category,
        channel: publishOptions.channel,
        notes: publishOptions.notes,
        releaseNotesUrl: publishOptions.releaseNotesUrl,
        tagName: publishOptions.tagName,
        assets
      });
      const uploadsByFile = new Map(created.uploads.map((upload) => [upload.fileName, upload]));
      const queue = files.map(({ path, asset }, index) => {
        const { fileName } = asset;
        const upload = uploadsByFile.get(fileName);
        if (!upload) {
          throw new DownloadCenterError(`server did not return an upload URL for ${fileName}`, {
            code: "invalid_request"
          });
        }
        return { path, fileName, index, upload };
      });
      let cursor = 0;
      let uploadFailed = false;
      const worker = async () => {
        try {
          while (cursor < queue.length) {
            if (uploadFailed) return;
            const { path, fileName, index, upload } = queue[cursor++];
            onProgress?.({ stage: "upload", fileName, index, total });
            await uploadFile({
              filePath: path,
              url: upload.url,
              headers: upload.headers,
              retries,
              fetchImpl,
              retryDelayMs
            });
            onProgress?.({ stage: "uploaded", fileName, index, total });
          }
        } catch (error) {
          uploadFailed = true;
          throw error;
        }
      };
      const concurrency = Math.min(publishOptions.concurrency ?? 3, total);
      const results = await Promise.allSettled(Array.from({ length: concurrency }, worker));
      const failure = results.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
      onProgress?.({ stage: "complete", releaseId: created.release.id });
      return center.completeRelease(app, created.release.id);
    }
  };
  return center;
}
function redactPublishError(error, token, method, path) {
  if (!(error instanceof DownloadCenterError)) {
    return new DownloadCenterError(`${method} ${path} request failed`);
  }
  const redact = (value) => value.replaceAll(token, "[redacted]").replace(/(X-Amz-(?:Credential|Security-Token|Signature)=)[^&\s"'<>]+/gi, "$1[redacted]");
  const body = error.body === void 0 ? void 0 : JSON.parse(
    JSON.stringify(
      error.body,
      (_key, value) => typeof value === "string" ? redact(value) : value
    )
  );
  return new DownloadCenterError(redact(error.message), {
    status: error.status,
    code: error.code,
    body
  });
}
function requireToken(token) {
  if (!token) {
    throw new DownloadCenterError("publish requires a token (dct_...)", {
      code: "unauthorized"
    });
  }
  return token;
}

// packages/client/src/cli.ts
var USAGE = `downloads-publish \u2014 publish a release to the download center

Usage:
  downloads-publish --app <app> --version <version> --file <path>... [options]

Required:
  --app <name>              Application id, e.g. inkpoint
  --version <semver>        Version being published, e.g. 0.21.2
  --file <path>...          Files to publish (repeatable; accepts shell-expanded globs)

Options:
  --file-path <path>        Alias of --file (matches the action input name)
  --url <baseUrl>           Download center base URL (env DOWNLOAD_CENTER_URL)
  --token <token>           Publish token (env DOWNLOAD_CENTER_TOKEN)
  --category <name>         desktop | android | ios (inferred for the batch; default desktop)
  --channel <name>          stable | beta (default: stable)
  --notes <text>            Release notes (markdown)
  --notes-file <path>       Read release notes from a file
  --release-notes-url <url> Public changelog URL
  --tag <tag>               Upstream tag name, recorded for traceability
  --concurrency <n>         Parallel uploads (default: 3)
  --dry-run                 Print the publish plan without uploading
  --help                    Show this message

Environment:
  DOWNLOAD_CENTER_URL, DOWNLOAD_CENTER_TOKEN, GITHUB_OUTPUT
`;
function parseArgs(argv) {
  const args = { files: [], dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === void 0) throw new Error(`missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--app":
        args.app = next();
        break;
      case "--version":
        args.version = next();
        break;
      case "--file":
      case "--file-path":
        args.files.push(next());
        while (argv[i + 1] !== void 0 && !argv[i + 1].startsWith("-")) {
          args.files.push(next());
        }
        break;
      case "--url":
        args.url = next();
        break;
      case "--token":
        args.token = next();
        break;
      case "--category":
        args.category = next();
        break;
      case "--channel":
        args.channel = next();
        break;
      case "--notes":
        args.notes = next();
        break;
      case "--notes-file":
        args.notesFile = next();
        break;
      case "--release-notes-url":
        args.releaseNotesUrl = next();
        break;
      case "--tag":
        args.tag = next();
        break;
      case "--concurrency": {
        const parsed = Number(next());
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error("--concurrency must be a positive integer");
        }
        args.concurrency = parsed;
        break;
      }
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}
function fail(message) {
  process.stderr.write(`error: ${message}

${USAGE}`);
  process.exit(1);
}
async function readNotes(args) {
  if (!args.notesFile) return args.notes;
  const { readFile } = await import("node:fs/promises");
  return readFile(args.notesFile, "utf8");
}
function formatEvent(event) {
  switch (event.stage) {
    case "hash":
      return `[${event.index + 1}/${event.total}] hashing ${event.fileName}`;
    case "upload":
      return `[${event.index + 1}/${event.total}] uploading ${event.fileName}`;
    case "uploaded":
      return `[${event.index + 1}/${event.total}] uploaded ${event.fileName}`;
    case "complete":
      return `publishing release ${event.releaseId}`;
  }
}
async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }
  const app = args.app;
  const version = args.version;
  if (!app) fail("--app is required");
  if (!version) fail("--version is required");
  if (args.files.length === 0) fail("at least one --file is required");
  const url = args.url ?? process.env.DOWNLOAD_CENTER_URL;
  if (!url) fail("--url or DOWNLOAD_CENTER_URL is required");
  const token = args.token ?? process.env.DOWNLOAD_CENTER_TOKEN;
  const notes = await readNotes(args);
  const files = args.files.map((filePath) => ({ path: filePath }));
  const selection = {
    files,
    category: args.category,
    channel: args.channel,
    concurrency: args.concurrency
  };
  if (args.dryRun) {
    const plan = await planPublish(selection);
    process.stdout.write(`dry run: ${app}@${version} \u2192 ${url}
`);
    for (const { asset, label } of plan.files) {
      const { fileName } = asset;
      const path = routes.asset(app, plan.category, version, fileName);
      process.stdout.write(`  ${fileName} \u2192 ${path} (${label})
`);
    }
    return;
  }
  if (!token) fail("--token or DOWNLOAD_CENTER_TOKEN is required");
  const center = createDownloadCenter({ baseUrl: url, token });
  const result = await center.publish({
    ...selection,
    app,
    version,
    notes,
    releaseNotesUrl: args.releaseNotesUrl,
    tagName: args.tag,
    onProgress: (event) => {
      const line = formatEvent(event);
      if (line) process.stdout.write(`${line}
`);
    }
  });
  process.stdout.write(
    `published ${result.release.app}@${result.release.version} (${result.release.assets.length} files)
`
  );
  await writeGitHubOutput({ releaseId: result.release.id, version: result.release.version });
}
async function writeGitHubOutput(values) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const body = Object.entries(values).map(([key, value]) => `${key}=${value}
`).join("");
  await appendFile(outputPath, body);
}
main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`error: ${message}
`);
  process.exit(1);
});
export {
  parseArgs
};
