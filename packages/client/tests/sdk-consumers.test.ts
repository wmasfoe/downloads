import { execFile } from "node:child_process";
import { readFile, mkdir, mkdtemp, rm, writeFile, copyFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

const run = promisify(execFile);
const clientDir = fileURLToPath(new URL("../", import.meta.url));
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const token = "dct_local_consumer_fixture";
const signature = "local_presign_fixture";
const fixtureBytes = "fixture contents";
const artifact = "release artifacts/Shared ARM64.apk";
const cliArgs = ["--app", "fieldnotes", "--version", "1.2.3"];

interface RequestLog {
  method?: string;
  path: string;
  authorization?: string;
  body: string;
}

async function listen(
  requests: RequestLog[],
  handler: (request: RequestLog, response: ServerResponse) => void,
) {
  const server = createServer(async (req: IncomingMessage, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = {
      method: req.method,
      path: req.url ?? "",
      authorization: req.headers.authorization,
      body: Buffer.concat(chunks).toString(),
    };
    requests.push(request);
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no loopback address");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function json(response: ServerResponse, data: unknown, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
}

const apiRequests: RequestLog[] = [];
const uploads: RequestLog[] = [];
let api: Awaited<ReturnType<typeof listen>>;
let storage: Awaited<ReturnType<typeof listen>>;
let registrationStatus: number[];
let uploadStatus: number[];
let completeStatus: number[];
let drafts: Map<string, { version: string; category: string; assets: { fileName: string }[] }>;
let temp: string;
let nodeApp: string;
let siteApp: string;
let actionPath: string;
let actionShell: string;
let actionMetadata: string;
let outputVersion: string | undefined;
let env: NodeJS.ProcessEnv;

beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "downloads sdk consumers "));
  nodeApp = join(temp, "studio");
  siteApp = join(temp, "fieldnotes");
  actionPath = join(temp, "action checkout");
  const contractTar = join(temp, "contract.tgz");
  const clientTar = join(temp, "client.tgz");
  const npmConfig = join(temp, "empty-npmrc");
  await writeFile(npmConfig, "");
  env = {
    PATH: process.env.PATH,
    npm_config_userconfig: npmConfig,
    npm_config_globalconfig: join(temp, "empty-global-npmrc"),
    npm_config_cache: join(temp, "npm cache"),
  };
  await run("pnpm", ["pack", "--out", contractTar], { cwd: join(repo, "packages/contract"), env });
  await run("pnpm", ["pack", "--out", clientTar], { cwd: clientDir, env });
  for (const app of [nodeApp, siteApp]) {
    await mkdir(join(app, "release artifacts"), { recursive: true });
    await writeFile(join(app, "package.json"), JSON.stringify({ private: true, type: "module" }));
    await writeFile(join(app, artifact), fixtureBytes);
    await writeFile(join(app, "release artifacts/Second x64.apk"), fixtureBytes);
    await writeFile(join(app, "release artifacts/Build notes.txt"), "notes fixture");
    await writeFile(join(app, "release artifacts/Desktop.dmg"), "dmg fixture");
    await run(
      "npm",
      [
        "install",
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        contractTar,
        clientTar,
      ],
      { cwd: app, env },
    );
  }
  await mkdir(join(actionPath, "action"), { recursive: true });
  await copyFile(join(repo, "action/publish.mjs"), join(actionPath, "action/publish.mjs"));
  actionMetadata = await readFile(join(repo, "action.yml"), "utf8");
  actionShell = actionMetadata.split("      run: |\n")[1].replace(/^ {8}/gm, "");

  storage = await listen(uploads, (_request, response) => {
    const status = uploadStatus.shift() ?? 200;
    if (status === 307) response.setHeader("Location", `${api.origin}/leak`);
    response.writeHead(status).end(status === 200 ? "" : `server echoed ${signature}`);
  });
  api = await listen(apiRequests, (request, response) => {
    const [, , first, second, operation, releaseId, complete] = request.path.split("/");
    if (first !== "publish") {
      if (request.path === "/leak") return json(response, {}, 500);
      response.setHeader("Access-Control-Allow-Origin", "*");
      return json(
        response,
        second === "version.json"
          ? { app: first, updatedAt: "today", android: { version: "1.2.3" } }
          : { app: first, updatedAt: "today", total: 0, latestVersion: "", releases: [] },
      );
    }
    if (request.authorization !== `Bearer ${token}`) return json(response, {}, 401);
    if (operation === "purge") return json(response, { purged: [] });
    if (request.method === "DELETE") {
      return json(response, { release: { id: releaseId, app: second, status: "yanked" } });
    }
    const id = `rel-${second}`;
    if (operation === "releases" && !releaseId) {
      const status = registrationStatus.shift() ?? 201;
      if (status === 307) response.setHeader("Location", `${storage.origin}/leak`);
      if (status !== 201) {
        return json(
          response,
          { error: `registration failed for ${token}?X-Amz-Signature=${signature}` },
          status,
        );
      }
      const draft = JSON.parse(request.body) as NonNullable<ReturnType<typeof drafts.get>>;
      drafts.set(second, draft);
      return json(
        response,
        {
          release: { id },
          uploads: draft.assets.map(({ fileName }) => ({
            fileName,
            url: `${storage.origin}/${second}/${draft.category}/${draft.version}/${encodeURIComponent(fileName)}?X-Amz-Signature=${signature}`,
            headers: {},
          })),
        },
        201,
      );
    }
    if (complete) {
      const status = completeStatus.shift() ?? 200;
      if (status !== 200) return json(response, { error: "temporary complete failure" }, status);
      const draft = drafts.get(second);
      return json(response, {
        release: {
          id,
          app: second,
          status: "published",
          ...draft,
          ...(outputVersion === undefined ? {} : { version: outputVersion }),
        },
      });
    }
    json(response, { error: "unexpected mock request" }, 404);
  });
}, 30_000);

beforeEach(async () => {
  apiRequests.length = 0;
  uploads.length = 0;
  registrationStatus = [];
  uploadStatus = [];
  completeStatus = [];
  drafts = new Map();
  outputVersion = undefined;
  await rm(join(siteApp, "downloads.config.ts"), { force: true });
});

afterAll(async () => {
  await Promise.all([api?.close(), storage?.close()]);
  if (temp) await rm(temp, { recursive: true, force: true });
});

function installedCli(args: string[], publishToken?: string) {
  return run(join(siteApp, "node_modules/.bin/downloads-publish"), args, {
    cwd: siteApp,
    env: { ...env, DOWNLOAD_CENTER_URL: api.origin, DOWNLOAD_CENTER_TOKEN: publishToken },
  });
}

function cli(args: string[], publishToken?: string) {
  return installedCli([...cliArgs, ...args], publishToken);
}

function action(
  files: string,
  output: string,
  category = "",
  overrides: NodeJS.ProcessEnv = {},
  cwd = siteApp,
) {
  return run("bash", ["-c", actionShell], {
    cwd,
    env: {
      ...env,
      GITHUB_ACTION_PATH: actionPath,
      GITHUB_OUTPUT: output,
      DOWNLOAD_CENTER_URL: api.origin,
      DOWNLOAD_CENTER_TOKEN: token,
      INPUT_APP: "fieldnotes",
      INPUT_VERSION: "1.2.3",
      INPUT_FILES: files,
      INPUT_CATEGORY: category,
      INPUT_CHANNEL: "beta",
      INPUT_NOTES: "release notes",
      INPUT_NOTES_FILE: "",
      INPUT_RELEASE_NOTES_URL: "https://example.test/releases/1.2.3",
      INPUT_TAG: "v1.2.3",
      INPUT_CONCURRENCY: "2",
      ...overrides,
    },
  });
}

it("installs both public npm packages with their release metadata and license", async () => {
  const { version: contractVersion } = JSON.parse(
    await readFile(join(repo, "packages/contract/package.json"), "utf8"),
  ) as { version: string };
  const { version: clientVersion } = JSON.parse(
    await readFile(join(repo, "packages/client/package.json"), "utf8"),
  ) as { version: string };
  expect(contractVersion).toMatch(/\S/);
  expect(clientVersion).toBe(contractVersion);

  for (const [name, directory, version, dependencies] of [
    ["@jiaqili/downloads-contract", "contract", contractVersion, {}],
    [
      "@jiaqili/downloads",
      "client",
      clientVersion,
      { "@jiaqili/downloads-contract": contractVersion },
    ],
  ] as const) {
    const installed = join(nodeApp, "node_modules", name);
    const manifest = await readFile(join(installed, "package.json"), "utf8");
    expect(manifest).not.toMatch(/"(?:workspace|catalog|file|link):/);
    const pkg = JSON.parse(manifest);
    expect(pkg).toMatchObject({
      name,
      version,
      license: "GPL-3.0-or-later",
      publishConfig: { access: "public" },
      repository: {
        type: "git",
        url: "git+https://github.com/wmasfoe/downloads.git",
        directory: `packages/${directory}`,
      },
    });
    expect(pkg.private).not.toBe(true);
    expect(pkg.dependencies ?? {}).toEqual(dependencies);
    expect(await readFile(join(installed, "LICENSE"), "utf8")).toBe(
      await readFile(join(repo, "LICENSE"), "utf8"),
    );
  }
});

it("runs the packed Node client against v1 endpoints and retries registration, PUT and complete", async () => {
  registrationStatus = [503];
  uploadStatus = [429];
  completeStatus = [502];
  await writeFile(
    join(nodeApp, "publish.mjs"),
    `import assert from "node:assert/strict";
import { createDownloadCenter, sha256File } from "@jiaqili/downloads";
import { createTauriManifest } from "@jiaqili/downloads/tauri";
const baseUrl = process.argv[2];
const center = createDownloadCenter({ baseUrl: baseUrl + "/", token: process.env.DOWNLOAD_CENTER_TOKEN, retryDelayMs: () => 0 });
const app = "studio";
const path = ${JSON.stringify(artifact)};
const digest = await sha256File(path);
const result = await center.publish({ app, version: "1.2.3", files: [{ path, sha256: digest.sha256 }] });
assert.equal(result.release.category, "android");
assert.equal((await center.listReleases(app)).app, app);
assert.equal((await center.getVersionManifest(app)).app, app);
assert.equal((await center.yankRelease(app, result.release.id)).status, "yanked");
assert.deepEqual(await center.purge(app), { purged: [] });
const raw = await center.createRelease(app, { version: "1.2.4", assets: [{ fileName: "opaque.bin" }] });
assert.equal(raw.release.id, "rel-studio");
assert.equal((await center.completeRelease(app, raw.release.id)).release.version, "1.2.4");
const updater = createTauriManifest({ app, baseUrl, version: "1.2.4", artifacts: [
  { fileName: "App Setup.exe", signature: "synthetic", platforms: ["windows-x86_64"] },
] });
assert.equal(updater.platforms["windows-x86_64"].url, baseUrl + "/studio/desktop/1.2.4/App%20Setup.exe");`,
  );
  const result = await run(process.execPath, ["publish.mjs", api.origin], {
    cwd: nodeApp,
    env: { ...env, DOWNLOAD_CENTER_TOKEN: token },
  });
  expect(result.stdout + result.stderr).not.toContain(token);
  expect(apiRequests.map(({ method }) => method)).toEqual([
    "POST",
    "POST",
    "POST",
    "POST",
    "GET",
    "GET",
    "DELETE",
    "POST",
    "POST",
    "POST",
  ]);
  expect(apiRequests[1].body).toBe(apiRequests[0].body);
  expect(JSON.parse(apiRequests[1].body)).toMatchObject({
    category: "android",
    assets: [
      {
        fileName: "Shared ARM64.apk",
        platform: "android",
        arch: "arm64",
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    ],
  });
  expect(JSON.parse(apiRequests[8].body)).not.toHaveProperty("category");
  expect(
    apiRequests.filter(({ method }) => method === "GET").every((request) => !request.authorization),
  ).toBe(true);
  expect(uploads).toEqual(
    Array.from({ length: 2 }, () => ({
      method: "PUT",
      path: `/studio/android/1.2.3/Shared%20ARM64.apk?X-Amz-Signature=${signature}`,
      body: fixtureBytes,
      authorization: undefined,
    })),
  );
});

it("compiles packed declarations and builds and executes the public example without Node or upload code", async () => {
  await copyFile(join(clientDir, "examples/read-releases.mjs"), join(siteApp, "read-releases.mjs"));
  await writeFile(
    join(siteApp, "types.ts"),
    `
import { createDownloadCenterReader, type AppVersionManifest } from "@jiaqili/downloads/read";
import { createDownloadCenter, defineConfig, type PublishOptions } from "@jiaqili/downloads";
import { createTauriManifest, type TauriManifest } from "@jiaqili/downloads/tauri";
import { routes, type ReleasesManifest } from "@jiaqili/downloads-contract";
const baseUrl = "https://example.test";
const reader = createDownloadCenterReader({ baseUrl });
const version: Promise<AppVersionManifest> = reader.getVersionManifest("fieldnotes");
const releases: Promise<ReleasesManifest> = reader.listReleases("fieldnotes");
const options: PublishOptions = { app: "fieldnotes", version: "1.2.3", files: [{ path: "test.apk" }] };
const publisher = createDownloadCenter({ baseUrl });
const config = defineConfig({ app: "fieldnotes", desktop: { files: [] } });
const updater: TauriManifest = createTauriManifest({ app: config.app, baseUrl, version: "1.2.3", artifacts: [] });
void [version, releases, routes, publisher.publish(options), updater];
// @ts-expect-error No token option in config.
defineConfig({ app: "fieldnotes", token: "fixture" });
// @ts-expect-error No token option in the read entry.
createDownloadCenterReader({ baseUrl, token: "fixture" });
// @ts-expect-error The reader exposes public GETs only.
void reader.publish(options);
`,
  );
  await run(
    process.execPath,
    [
      join(repo, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--target",
      "ES2022",
      "--module",
      "NodeNext",
      "--lib",
      "ES2022,DOM,DOM.Iterable",
      "--typeRoots",
      "node_modules/@types",
      "types.ts",
    ],
    { cwd: siteApp, env },
  );
  const output = await build({
    absWorkingDir: siteApp,
    entryPoints: ["read-releases.mjs"],
    bundle: true,
    platform: "browser",
    format: "iife",
    globalName: "site",
    write: false,
    metafile: true,
  });
  const browserInputs = Object.keys(output.metafile.inputs);
  expect(browserInputs).toContain("node_modules/@jiaqili/downloads/dist/read.js");
  expect(browserInputs).not.toEqual(
    expect.arrayContaining([
      expect.stringMatching(/node:|@jiaqili\/downloads\/dist\/(cli|index|plan|upload)\.js/),
    ]),
  );
  const source = output.outputFiles[0].text;
  expect(source).not.toMatch(/Authorization|node:|uploadFile|createRelease/);
  const browser = {
    fetch: (input: string, init: RequestInit) => {
      expect(init.credentials).toBe("omit");
      return fetch(input, init);
    },
    Headers,
    setTimeout,
    site: undefined as unknown as { loadDownloads(baseUrl: string, app: string): Promise<unknown> },
  };
  runInNewContext(source, browser);
  await expect(browser.site.loadDownloads(api.origin, "fieldnotes")).resolves.toMatchObject({
    version: { app: "fieldnotes", android: { version: "1.2.3" } },
    releases: { app: "fieldnotes", releases: [] },
  });
  expect(apiRequests).toHaveLength(2);
  for (const request of apiRequests) {
    expect(request).toMatchObject({ method: "GET", authorization: undefined });
  }
  expect(uploads).toHaveLength(0);
});

it("uses the npm-installed executable and passes a shell-expanded batch with spaces", async () => {
  await expect(cli(["--help"])).resolves.toMatchObject({
    stdout: expect.stringContaining("Usage:"),
  });
  const { stdout } = await run(
    "bash",
    [
      "-c",
      './node_modules/.bin/downloads-publish "$@" --file "release artifacts"/*.apk --dry-run',
      "--",
      ...cliArgs,
    ],
    { cwd: siteApp, env: { ...env, DOWNLOAD_CENTER_URL: api.origin } },
  );
  expect(stdout).toContain("/fieldnotes/android/1.2.3/Shared%20ARM64.apk");
  expect(stdout).toContain("/fieldnotes/android/1.2.3/Second%20x64.apk");
  expect(apiRequests).toHaveLength(0);
  await cli(["--file-path", artifact, "release artifacts/Second x64.apk"], token);
  expect(drafts.get("fieldnotes")).toMatchObject({
    category: "android",
    assets: [{ fileName: "Shared ARM64.apk" }, { fileName: "Second x64.apk" }],
  });
});

it("selects one config category using only version and category in the installed CLI", async () => {
  await writeFile(
    join(siteApp, "downloads.config.ts"),
    `import { defineConfig } from "@jiaqili/downloads";
export default defineConfig({
  app: "configapp",
  desktop: { files: ["release artifacts/does not exist/*.dmg"] },
  android: { files: ["release artifacts/**/*.apk"] },
  ios: { files: [] },
});`,
  );
  const runtime = ["--version", "1.2.3", "--category", "android"];
  const preview = await installedCli([...runtime, "--dry-run"]);
  expect(preview.stdout).toContain("/configapp/android/1.2.3/Shared%20ARM64.apk");
  expect(preview.stdout).toContain("/configapp/android/1.2.3/Second%20x64.apk");
  expect(apiRequests).toHaveLength(0);
  await installedCli(runtime, token);
  expect(drafts.get("configapp")).toMatchObject({
    category: "android",
    assets: [{ fileName: "Second x64.apk" }, { fileName: "Shared ARM64.apk" }],
  });
});

it("resolves an explicit config relative to cwd and its patterns relative to that config", async () => {
  const configPath = "publish settings/download center.ts";
  const literal = "apk files/Shared [ARM64].apk";
  await mkdir(join(siteApp, "publish settings/apk files"), { recursive: true });
  await writeFile(join(siteApp, "publish settings", literal), fixtureBytes);
  await writeFile(
    join(siteApp, configPath),
    `export default { app: "configapp", android: { files: [${JSON.stringify(literal)}] } };`,
  );
  await writeFile(join(siteApp, "downloads.config.ts"), "throw new Error('wrong config');");
  const options = ["--config", configPath, "--version", "1.2.3"];
  await installedCli([...options, "--category", "android"], token);
  expect(uploads[0]?.path).toContain("/configapp/android/1.2.3/Shared%20%5BARM64%5D.apk");

  await installedCli(
    [...options, "--app", "override", "--file", "release artifacts/Desktop.dmg"],
    token,
  );
  expect(drafts.get("override")).toMatchObject({
    category: "desktop",
    assets: [{ fileName: "Desktop.dmg" }],
  });
  await cli(["--file", artifact], token);
  expect(drafts.get("fieldnotes")?.category).toBe("android");
});

it.each([
  { args: [], error: "--category is required" },
  { args: ["--category", "ios"], error: "downloads config has no files for ios" },
  { args: ["--category", "android"], error: "no files matched" },
  { args: ["--category", "desktop"], error: "conflicts with android" },
  {
    args: ["--config", "missing.ts", "--app", "override", "--file", artifact],
    error: "downloads config not found",
  },
])("fails before publishing invalid config selections ($error)", async ({ args, error }) => {
  await writeFile(
    join(siteApp, "downloads.config.ts"),
    `export default { app: "configapp", desktop: { files: [${JSON.stringify(artifact)}] },
      android: { files: ["release artifacts/no matches *.apk"] }, ios: { files: [] } };`,
  );
  await expect(installedCli(["--version", "1.2.3", ...args], token)).rejects.toMatchObject({
    stderr: expect.stringContaining(error),
  });
  expect(apiRequests).toHaveLength(0);
});

it("rejects invalid explicit config even with overrides and omits config execution errors from logs", async () => {
  const config = join(siteApp, "downloads.config.ts");
  const args = ["--config", "downloads.config.ts", "--file", artifact];
  await writeFile(
    config,
    'export default { app: "configapp", token: process.env.DOWNLOAD_CENTER_TOKEN };',
  );
  await expect(cli(args, token)).rejects.toMatchObject({
    stderr: expect.stringContaining("downloads config only supports app, desktop, android and ios"),
  });
  await writeFile(config, "throw new Error(process.env.DOWNLOAD_CENTER_TOKEN);");
  const stderr = await cli(args, token).catch((error: { stderr: string }) => error.stderr);
  expect(stderr).toContain("could not load downloads config");
  expect(stderr).not.toContain(token);
  expect(apiRequests).toHaveLength(0);
});

it.each([
  {
    args: ["--file", artifact, "release artifacts/Desktop.dmg"],
    error: "mixed release categories",
  },
  { args: ["--file", artifact, "--category", "ios"], error: "conflicts with android" },
  { args: ["--file", artifact, "--category", "mobile"], error: "category must be one of" },
  { args: ["--file", "release artifacts"], error: "not a regular file" },
  { args: ["--file", "release artifacts/missing.apk"], error: "ENOENT" },
])("rejects the same invalid plan in dry-run and publish ($error)", async ({ args, error }) => {
  await expect(cli([...args, "--dry-run"])).rejects.toMatchObject({
    stderr: expect.stringContaining(error),
  });
  await expect(cli(args, token)).rejects.toMatchObject({ stderr: expect.stringContaining(error) });
  expect(apiRequests).toHaveLength(0);
  expect(uploads).toHaveLength(0);
});

it("keeps explicit categories for generic files", async () => {
  const args = ["--file", "release artifacts/Build notes.txt", "--category", "ios"];
  await expect(cli([...args, "--dry-run"])).resolves.toMatchObject({
    stdout: expect.stringContaining("/fieldnotes/ios/1.2.3/Build%20notes.txt"),
  });
  await cli(args, token);
  expect(drafts.get("fieldnotes")?.category).toBe("ios");
});

it("executes the real Action shell, handles CRLF and globs, and writes the v1 outputs", async () => {
  expect(actionMetadata).toContain("INPUT_FILES: ${{ inputs.files }}");
  const output = join(siteApp, "github-output");
  const result = await action(
    "release artifacts/*.apk\r\nrelease artifacts/Build notes.txt\r\n",
    output,
  );
  expect(await readFile(output, "utf8")).toBe("releaseId=rel-fieldnotes\nversion=1.2.3\n");
  expect(result.stdout + result.stderr).not.toMatch(new RegExp(`${token}|${signature}`));
  expect(drafts.get("fieldnotes")).toMatchObject({
    category: "android",
    channel: "beta",
    notes: "release notes",
    releaseNotesUrl: "https://example.test/releases/1.2.3",
    tagName: "v1.2.3",
    assets: expect.arrayContaining([
      {
        fileName: "Build notes.txt",
        platform: "other",
        arch: "none",
        contentType: "application/octet-stream",
        sha256: expect.any(String),
      },
    ]),
  });
  expect(uploads.every(({ authorization }) => authorization === undefined)).toBe(true);
});

it("runs the bundled Action with a config from a separate checkout without SDK dependencies", async () => {
  const cwd = join(temp, "action consumer");
  const configDir = join(cwd, "config folder");
  await mkdir(join(configDir, "apk files"), { recursive: true });
  await writeFile(join(configDir, "apk files", "My App.apk"), fixtureBytes);
  await writeFile(
    join(configDir, "publish.ts"),
    'export default { app: "standalone", android: { files: ["apk files/*.apk"] } };',
  );
  const output = join(cwd, "output");
  await action(
    "",
    output,
    "android",
    { INPUT_APP: "", INPUT_CONFIG: "config folder/publish.ts" },
    cwd,
  );
  expect(await readFile(output, "utf8")).toBe("releaseId=rel-standalone\nversion=1.2.3\n");
  expect(drafts.get("standalone")).toMatchObject({
    category: "android",
    assets: [{ fileName: "My App.apk" }],
  });
});

it("passes Action filenames and notes as data and rejects injected GitHub output lines", async () => {
  const marker = join(siteApp, "injected");
  const file = "release artifacts/$(touch injected).apk";
  const notes = "$(touch injected)\n::warning::literal notes";
  const output = join(siteApp, "injection-output");
  await writeFile(join(siteApp, file), fixtureBytes);
  outputVersion = "1.2.3\nspoofed=yes\n::warning::injection";
  const result = await action(file, output, "android", { INPUT_NOTES: notes }).catch(
    (error: { stdout: string; stderr: string }) => error,
  );
  expect(result.stderr).toContain("invalid GitHub output value for version");
  expect(result.stdout).not.toMatch(/^::/m);
  expect(drafts.get("fieldnotes")).toMatchObject({
    notes,
    assets: [{ fileName: "$(touch injected).apk" }],
  });
  await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  await rm(join(siteApp, file));
});

it("rejects unmatched Action globs and mixed categories before network access", async () => {
  const output = join(siteApp, "negative-github-output");
  await expect(action("release artifacts/*.missing", output)).rejects.toMatchObject({
    stderr: expect.stringContaining("no files matched"),
  });
  await expect(action(`${artifact}\nrelease artifacts/*.dmg`, output)).rejects.toMatchObject({
    stderr: expect.stringContaining("mixed release categories"),
  });
  await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  expect(apiRequests).toHaveLength(0);
});

it("reports failed authentication and expired uploads without logging credentials", async () => {
  registrationStatus = [401];
  const report = await cli(["--file", artifact], token).catch(
    (error: { stderr: string }) => error.stderr,
  );
  expect(report).toContain("registration failed");
  expect(report).not.toContain(token);
  expect(report).not.toContain(signature);
  expect(apiRequests).toHaveLength(1);
  uploadStatus = [403];
  const output = join(siteApp, "expired-github-output");
  const result = await action(artifact, output).catch((error: { stderr: string }) => error.stderr);
  expect(result).toContain("Upload failed with 403");
  expect(result).not.toContain(signature);
  await expect(readFile(output)).rejects.toMatchObject({ code: "ENOENT" });
  expect(uploads).toHaveLength(1);
  expect(apiRequests).toHaveLength(2);
  await action(artifact, output);
  expect(await readFile(output, "utf8")).toContain("releaseId=rel-fieldnotes");
});

it("fails registration and upload redirects without forwarding the original request", async () => {
  registrationStatus = [307];
  await expect(cli(["--file", artifact], token)).rejects.toMatchObject({
    stderr: expect.stringContaining("registration failed"),
  });
  expect(apiRequests).toHaveLength(1);
  expect(uploads).toHaveLength(0);
  uploadStatus = [307];
  await expect(cli(["--file", artifact], token)).rejects.toMatchObject({
    stderr: expect.stringContaining("Upload failed with 307"),
  });
  expect(apiRequests).toHaveLength(2);
  expect(uploads).toHaveLength(1);
});
