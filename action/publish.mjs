// 由 scripts/build-action.mjs 生成，请勿手改。改动后请运行 pnpm build:action。

// packages/client/src/command.ts
import { appendFile, readFile } from "node:fs/promises";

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

// packages/client/src/config.ts
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
var categories = ["desktop", "android", "ios"];
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validateConfig(config, path) {
  if (!isRecord(config) || typeof config.app !== "string" || !config.app.trim()) {
    throw new Error(`downloads config must default export an object with an app: ${path}`);
  }
  if (Object.keys(config).some((key) => !["app", ...categories].includes(key))) {
    throw new Error(`downloads config only supports app, desktop, android and ios: ${path}`);
  }
  for (const category of categories) {
    const section = config[category];
    if (section === void 0) continue;
    if (!isRecord(section) || Object.keys(section).some((key) => key !== "files") || !Array.isArray(section.files) || section.files.some((file) => typeof file !== "string" || !file.trim())) {
      throw new Error(`downloads config ${category}.files must be an array of paths: ${path}`);
    }
  }
}
async function loadConfig(cwd, configPath) {
  const path = resolve(cwd, configPath ?? "downloads.config.ts");
  try {
    if (!(await stat(path)).isFile()) throw new Error(`downloads config is not a file: ${path}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (configPath === void 0) return void 0;
    throw new Error(`downloads config not found: ${path}`, { cause: error });
  }
  let config;
  try {
    ({ default: config } = await import(pathToFileURL(path).href));
  } catch (error) {
    const code = error?.code;
    const detail = typeof code === "string" && /^ERR_[A-Z0-9_]+$/.test(code) ? ` (${code})` : "";
    throw new Error(`could not load downloads config: ${path}${detail}`, { cause: error });
  }
  validateConfig(config, path);
  return { config, directory: dirname(path) };
}
function configFiles(config, category) {
  if (category === void 0) throw new Error("--category is required when using config files");
  if (category !== "desktop" && category !== "android" && category !== "ios") {
    throw new Error("category must be one of desktop, android, ios");
  }
  const files2 = config[category]?.files;
  if (!files2?.length) throw new Error(`downloads config has no files for ${category}`);
  return files2;
}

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
  return new Promise((resolve3) => setTimeout(resolve3, ms));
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
import { stat as stat2 } from "node:fs/promises";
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
  files: files2,
  category,
  channel,
  concurrency
}) {
  if (!files2.length) invalidRequest("publish requires at least one file");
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
  const categories2 = /* @__PURE__ */ new Set();
  const plannedFiles = files2.map((file) => {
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
    if (detectedCategory2) categories2.add(detectedCategory2);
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
  if (categories2.size > 1) {
    invalidRequest(
      `mixed release categories (${[...categories2].join(", ")}); publish each category separately`
    );
  }
  const [detectedCategory] = categories2;
  if (category && detectedCategory && category !== detectedCategory) {
    invalidRequest(`category ${category} conflicts with ${detectedCategory} artifacts`);
  }
  for (const { path } of plannedFiles) {
    if (!(await stat2(path)).isFile()) invalidRequest(`not a regular file: ${path}`);
  }
  return { category: category ?? detectedCategory ?? "desktop", files: plannedFiles };
}

// packages/client/src/redact.ts
function redactPublishText(value, token) {
  const redacted = token ? value.replaceAll(token, "[redacted]") : value;
  return redacted.replace(
    /(X-Amz-(?:Credential|Security-Token|Signature)=)[^&\s"'<>]+/gi,
    "$1[redacted]"
  );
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
import { stat as stat3 } from "node:fs/promises";
async function sha256File(filePath) {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  await new Promise((resolve3, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      sizeBytes += buffer.length;
      hash.update(buffer);
    });
    stream.on("error", reject);
    stream.on("end", resolve3);
  });
  return { sha256: hash.digest("hex"), sizeBytes };
}
async function uploadFile(options) {
  const { filePath, url, headers, retries, fetchImpl, retryDelayMs } = options;
  const { size } = await stat3(filePath);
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
      const { category, files: files2 } = await planPublish(publishOptions);
      requireToken(options.token);
      const total = files2.length;
      const assets = [];
      for (const [index, { path, asset }] of files2.entries()) {
        const { fileName } = asset;
        onProgress?.({ stage: "hash", fileName, index, total: files2.length });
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
      const queue = files2.map(({ path, asset }, index) => {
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
  const redact = (value) => redactPublishText(value, token);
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

// packages/client/src/patterns.ts
import { stat as stat4 } from "node:fs/promises";
import { resolve as resolve2 } from "node:path";
async function pathInfo(path) {
  try {
    return await stat4(path);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes(error.code ?? "")) throw error;
    return void 0;
  }
}
async function expandFilePatterns(patterns, directory) {
  const files2 = [];
  for (const pattern of patterns) {
    const literal = resolve2(directory, pattern);
    if (await pathInfo(literal)) {
      files2.push({ path: literal });
      continue;
    }
    const { glob } = await import("node:fs/promises");
    if (typeof glob !== "function") throw new Error("file patterns require Node.js 22.18 or newer");
    const matches = [];
    for await (const path of glob(pattern, { cwd: directory })) {
      const absolute = resolve2(directory, path);
      if ((await pathInfo(absolute))?.isFile()) matches.push(absolute);
    }
    if (!matches.length) throw new Error(`no files matched '${pattern}'`);
    for (const path of matches.toSorted()) files2.push({ path });
  }
  return files2;
}

// packages/client/src/command.ts
var USAGE = `downloads-publish \u2014 publish a release to the download center

Usage:
  downloads-publish --app <app> --version <version> --file <path>... [options]
  downloads-publish --version <version> --category <name> [--config <path>] [options]

Options:
  --app <name>              Application id (overrides config)
  --version <semver>        Required version being published
  --file <path>...          Files to publish (repeatable; overrides config files)
  --file-path <path>        Alias of --file
  --config <path>           Trusted config (default: ./downloads.config.ts if needed)
  --url <baseUrl>           Download center base URL (env DOWNLOAD_CENTER_URL)
  --token <token>           Publish token (prefer env DOWNLOAD_CENTER_TOKEN in CI)
  --category <name>         desktop | android | ios (required when using config files)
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
  const args2 = { files: [], dryRun: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === void 0) throw new Error(`missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--app":
        args2.app = next();
        break;
      case "--version":
        args2.version = next();
        break;
      case "--file":
      case "--file-path":
        args2.files.push(next());
        while (argv[i + 1] !== void 0 && !argv[i + 1].startsWith("-")) {
          args2.files.push(next());
        }
        break;
      case "--config":
        args2.config = next();
        if (!args2.config.trim()) throw new Error("--config must be a nonempty path");
        break;
      case "--url":
        args2.url = next();
        break;
      case "--token":
        args2.token = next();
        break;
      case "--category":
        args2.category = next();
        break;
      case "--channel":
        args2.channel = next();
        break;
      case "--notes":
        args2.notes = next();
        break;
      case "--notes-file":
        args2.notesFile = next();
        break;
      case "--release-notes-url":
        args2.releaseNotesUrl = next();
        break;
      case "--tag":
        args2.tag = next();
        break;
      case "--concurrency": {
        const parsed = Number(next());
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error("--concurrency must be a positive integer");
        }
        args2.concurrency = parsed;
        break;
      }
      case "--dry-run":
        args2.dryRun = true;
        break;
      case "--help":
      case "-h":
        args2.help = true;
        break;
      default:
        throw new Error(
          arg.startsWith("-") ? `unknown option: ${arg}` : "unexpected positional argument"
        );
    }
  }
  return args2;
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
async function runPublishCommand(argv, filePatterns = []) {
  const envToken = process.env.DOWNLOAD_CENTER_TOKEN;
  let args2;
  try {
    args2 = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${singleLine(redactPublishText(message, envToken))}

${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (args2.help) {
    process.stdout.write(USAGE);
    return;
  }
  const token = args2.token ?? envToken;
  const safe = (message) => singleLine(redactPublishText(message, token));
  const log = (message) => process.stdout.write(`${safe(message)}
`);
  try {
    await publish(args2, filePatterns, token, log);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${safe(message)}
`);
    process.exitCode = 1;
  }
}
function singleLine(value) {
  return value.replace(/[\u0000-\u001f\u007f]/g, (char) => JSON.stringify(char).slice(1, -1));
}
async function publish(args2, filePatterns, token, log) {
  const version = args2.version;
  if (!version) throw new Error("--version is required");
  const url = args2.url ?? process.env.DOWNLOAD_CENTER_URL;
  if (!url) throw new Error("--url or DOWNLOAD_CENTER_URL is required");
  const cwd = process.cwd();
  const hasExplicitFiles = args2.files.length > 0 || filePatterns.length > 0;
  const loaded = args2.config !== void 0 || !args2.app || !hasExplicitFiles ? await loadConfig(cwd, args2.config) : void 0;
  const app = args2.app ?? loaded?.config.app;
  if (!app) throw new Error("--app or downloads config app is required");
  let files2;
  if (filePatterns.length) {
    files2 = await expandFilePatterns(filePatterns, cwd);
  } else if (args2.files.length) {
    files2 = args2.files.map((path) => ({ path }));
  } else {
    if (!loaded) throw new Error("at least one --file or downloads config files are required");
    const patterns = configFiles(loaded.config, args2.category);
    files2 = await expandFilePatterns(patterns, loaded.directory);
  }
  const selection = {
    files: files2,
    category: args2.category,
    channel: args2.channel,
    concurrency: args2.concurrency
  };
  const notes = args2.notesFile ? await readFile(args2.notesFile, "utf8") : args2.notes;
  if (args2.dryRun) {
    const plan = await planPublish(selection);
    log(`dry run: ${app}@${version} \u2192 ${url}`);
    for (const { asset, label } of plan.files) {
      const { fileName } = asset;
      const path = routes.asset(app, plan.category, version, fileName);
      log(`  ${fileName} \u2192 ${path} (${label})`);
    }
    return;
  }
  if (!token) throw new Error("--token or DOWNLOAD_CENTER_TOKEN is required");
  const center = createDownloadCenter({ baseUrl: url, token });
  const result = await center.publish({
    ...selection,
    app,
    version,
    notes,
    releaseNotesUrl: args2.releaseNotesUrl,
    tagName: args2.tag,
    onProgress: (event) => log(formatEvent(event))
  });
  log(
    `published ${result.release.app}@${result.release.version} (${result.release.assets.length} files)`
  );
  await writeGitHubOutput({ releaseId: result.release.id, version: result.release.version }, token);
}
async function writeGitHubOutput(values, token) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const body = Object.entries(values).map(([key, value]) => {
    if (typeof value !== "string" || /[\r\n]/.test(value) || redactPublishText(value, token) !== value) {
      throw new Error(`invalid GitHub output value for ${key}`);
    }
    return `${key}=${value}
`;
  }).join("");
  await appendFile(outputPath, body);
}

// action/run.ts
var inputs = {
  app: "INPUT_APP",
  version: "INPUT_VERSION",
  config: "INPUT_CONFIG",
  category: "INPUT_CATEGORY",
  channel: "INPUT_CHANNEL",
  notes: "INPUT_NOTES",
  "notes-file": "INPUT_NOTES_FILE",
  "release-notes-url": "INPUT_RELEASE_NOTES_URL",
  tag: "INPUT_TAG",
  concurrency: "INPUT_CONCURRENCY"
};
var args = [];
for (const [name, variable] of Object.entries(inputs)) {
  const value = process.env[variable];
  if (value) args.push(`--${name}`, value);
}
var files = (process.env.INPUT_FILES ?? "").split(/\r?\n/).filter((line) => line.trim());
await runPublishCommand(args, files);
