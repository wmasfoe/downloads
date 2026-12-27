import { createHash } from "node:crypto";
import {
  routes,
  type AppVersionManifest,
  type ReleaseRecord,
  type ReleasesManifest,
} from "@jiaqili/downloads-contract";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { legacyBaselineImportKey, upsertDraft } from "../src/records/releases.ts";
import { mintToken } from "../src/records/tokens.ts";
import { handleRequest } from "../src/router.ts";
import type { Env } from "../src/types.ts";
import { createTestD1, seedApp } from "./support/d1.ts";
import { createPublicationR2 } from "./support/publication-r2.ts";

const OLD = "https://download.jiaqi.im";
const NEW = "https://downloads.jiaqi.im";
const APP = "inkpoint";
const ADMIN = "fixture-admin-secret";
const RELEASES = routes.publishReleases(APP);
const BASELINES = `/api/admin/apps/${APP}/desktop-baselines`;
const LEGACY = "9.0.0";
const CURRENT = "10.0.0";
const DMG = "Inkpoint_aarch64.dmg";
const MAC = "Inkpoint_aarch64.app.tar.gz";
const HISTORICAL_MAC = "Inkpoint.app.tar.gz";
const WINDOWS = "Inkpoint_x64-setup.exe";
const APPIMAGE_X64 = "Inkpoint_amd64.AppImage";
const APPIMAGE_ARM = "Inkpoint_aarch64.AppImage";
const DEB_X64 = "Inkpoint_amd64.deb";
const DEB_ARM = "Inkpoint_aarch64.deb";

function preflight(version: string, channel = "stable", app = APP) {
  return `/api/publish/${app}/preflight?category=desktop&version=${encodeURIComponent(version)}&channel=${channel}`;
}

function setup() {
  const db = createTestD1();
  seedApp(db, APP);
  seedApp(db, "sampleapp");
  const bucket = createPublicationR2();
  const env: Env = {
    DOWNLOAD_ANALYTICS: db,
    RELEASE_BUCKET: bucket,
    ADMIN_TOKEN: ADMIN,
    R2_ACCOUNT_ID: "synthetic",
    R2_ACCESS_KEY_ID: "fixture-key",
    R2_SECRET_ACCESS_KEY: "fixture-secret",
    R2_BUCKET_NAME: "fixture-downloads",
  };
  function call(path: string, init?: RequestInit, origin = OLD) {
    return handleRequest(new Request(origin + path, init), env);
  }
  return { db, bucket, env, call };
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
});

function request(token: string, body?: unknown, method = "POST"): RequestInit {
  return {
    method,
    headers: { Authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function assetUrl(version: string, file: string, origin = OLD) {
  return origin + routes.asset(APP, "desktop", version, file);
}

function suite(version = CURRENT, mac = MAC) {
  const files = new Map<string, string>();
  const platforms: Record<string, { url: string; signature: string }> = {};
  for (const [file, keys] of [
    [mac, ["darwin-aarch64", "darwin-aarch64-app"]],
    [WINDOWS, ["windows-x86_64", "windows-x86_64-nsis"]],
    [APPIMAGE_X64, ["linux-x86_64", "linux-x86_64-appimage"]],
    [APPIMAGE_ARM, ["linux-aarch64", "linux-aarch64-appimage"]],
    [DEB_X64, ["linux-x86_64-deb"]],
    [DEB_ARM, ["linux-aarch64-deb"]],
  ] as const) {
    files.set(file, `${version}-${file}`);
    const signature = `test-signature-${file}`;
    files.set(`${file}.sig`, `${signature}\r\n`);
    for (const key of keys) platforms[key] = { url: assetUrl(version, file), signature };
  }
  files.set(DMG, version);
  files.set("updater.json", JSON.stringify({ version, platforms }));
  files.set(
    "install.sh",
    [
      "#!/bin/sh",
      `VERSION='${version}'`,
      ...[
        ["DMG", DMG],
        ["LINUX_X64", APPIMAGE_X64],
        ["LINUX_ARM64", APPIMAGE_ARM],
      ].flatMap(([name, file]) => [
        `${name}_URL='${assetUrl(version, file)}'`,
        `${name}_SHA256='${sha256(files.get(file)!)}'`,
      ]),
    ].join("\n"),
  );
  files.set(
    "install.ps1",
    [
      `# Windows fixture`,
      `$Version = '${version}'`,
      `$WinX64Url = '${assetUrl(version, WINDOWS)}'`,
      `$WinX64Sha256 = '${sha256(files.get(WINDOWS)!)}'`,
      `$WinArm64Url = ''`,
      `$WinArm64Sha256 = ''`,
    ].join("\r\n"),
  );
  return files;
}

function releaseBody(version: string, files: Map<string, string>, hashes = false) {
  return {
    version,
    assets: [...files].map(([fileName, body]) => ({
      fileName,
      ...(hashes ? { sha256: sha256(body) } : {}),
    })),
  };
}

async function register(
  f: ReturnType<typeof setup>,
  token: string,
  files: Map<string, string>,
  version = CURRENT,
) {
  const response = await f.call(RELEASES, request(token, releaseBody(version, files)));
  expect(response.status).toBe(201);
  const { release } = await response.json<{ release: ReleaseRecord }>();
  for (const asset of release.assets)
    await f.bucket.put(asset.objectKey, files.get(asset.fileName)!);
  return release;
}

async function seedLegacy(f: ReturnType<typeof setup>, version = LEGACY) {
  const asset = {
    fileName: DMG,
    version,
    downloadUrl: assetUrl(version, DMG),
    sizeBytes: version.length,
  };
  await f.bucket.put(
    "inkpoint/releases.json",
    JSON.stringify({
      app: APP,
      releases: [
        {
          version,
          category: "desktop",
          tagName: `v${version}`,
          publishedAt: "2026-01-01T00:00:00Z",
          assets: [{ ...asset, platform: "macos-arm64" }],
        },
      ],
    }),
  );
  await f.bucket.put(
    "inkpoint/version.json",
    JSON.stringify({
      app: APP,
      desktop: {
        version,
        assets: { macos_arm64: asset },
      },
    }),
  );
  const files = suite(version);
  for (const file of [DMG, MAC])
    await f.bucket.put(`${APP}/desktop/${version}/${file}`, files.get(file)!);
  for (const file of ["updater.json", "install.sh", "install.ps1"]) {
    await f.bucket.put(`${APP}/desktop/${file}`, files.get(file)!);
  }
}

async function checkPointers(f: ReturnType<typeof setup>, version: string, mac = MAC) {
  for (const origin of [OLD, NEW]) {
    const latest = await f.call(`/${APP}/desktop/macos/latest`, undefined, origin);
    expect(await latest.text()).toBe(version);
    const updater = await (
      await f.call(`/${APP}/desktop/updater.json`, undefined, origin)
    ).json<{
      version: string;
      platforms: Record<string, { url: string; signature: string }>;
    }>();
    expect(updater.version).toBe(version);
    for (const key of ["darwin-aarch64", "darwin-aarch64-app"]) {
      expect(updater.platforms[key].url).toBe(assetUrl(version, mac, origin));
      expect(updater.platforms[key].signature).toBe(`test-signature-${mac}`);
    }
    for (const file of ["install.sh", "install.ps1"]) {
      expect(await (await f.call(`/${APP}/desktop/${file}`, undefined, origin)).text()).toContain(
        `'${version}'`,
      );
    }
    const history = await (
      await f.call(routes.releases(APP), undefined, origin)
    ).json<ReleasesManifest>();
    const versions = await (
      await f.call(routes.versionJson(APP), undefined, origin)
    ).json<AppVersionManifest>();
    expect(history.latestDesktopVersion).toBe(version);
    expect(versions.desktop?.version).toBe(version);
    expect(
      await (await f.call(routes.asset(APP, "desktop", version, DMG), undefined, origin)).text(),
    ).toBe(version);
  }
}

async function checkHistoricalMac(f: ReturnType<typeof setup>, version: string) {
  await checkPointers(f, version, HISTORICAL_MAC);
  const path = routes.asset(APP, "desktop", version, HISTORICAL_MAC);
  for (const origin of [OLD, NEW]) {
    expect(await (await f.call(path, undefined, origin)).text()).toBe(
      `${version}-${HISTORICAL_MAC}`,
    );
    expect(await (await f.call(`${path}.sig`, undefined, origin)).text()).toBe(
      `test-signature-${HISTORICAL_MAC}\r\n`,
    );
  }
}

describe("legacy coordinate ownership", () => {
  it("rejects conflicts from history, each version pointer and existing keys before making a draft", async () => {
    const f = setup();
    const publisher = (await mintToken(f.db, APP)).token;
    await seedLegacy(f);
    await f.bucket.put("inkpoint/version.json", JSON.stringify({ desktop: { version: "9.0.1" } }));
    await f.bucket.put("inkpoint/desktop/updater.json", suite("9.0.2").get("updater.json")!);
    await f.bucket.put("inkpoint/desktop/9.0.3/historical-file.dmg", "unlisted bytes");
    await f.bucket.put("inkpoint/android/Mobile-V9.0.4/old.apk", "old APK");
    for (const version of [LEGACY, "9.0.1", "9.0.2", "9.0.3", "9.0.4"]) {
      const category = version === "9.0.4" ? "android" : "desktop";
      const response = await f.call(
        RELEASES,
        request(publisher, { version, category, assets: [{ fileName: "different.dmg" }] }),
      );
      expect(response.status).toBe(409);
      expect(
        (
          await f.call(
            preflight(version).replace("category=desktop", `category=${category}`),
            request(publisher, undefined, "GET"),
          )
        ).status,
      ).toBe(409);
    }
    expect(await f.db.prepare("SELECT id FROM releases LIMIT 1").first()).toBeNull();
    const unrelated = await mintToken(f.db, "sampleapp");
    expect(
      (
        await f.call(
          routes.publishReleases("sampleapp"),
          request(unrelated.token, {
            version: LEGACY,
            assets: [{ fileName: DMG }],
          }),
        )
      ).status,
    ).toBe(201);
  });

  it("keeps proven history, direct links and pointers public around a same-version draft", async () => {
    const f = setup();
    await seedLegacy(f);
    const asset = {
      fileName: "private.dmg",
      platform: "macos-arm64",
      arch: "arm64",
      contentType: "application/octet-stream",
      isPrimary: true,
    } as const;
    const { release } = await upsertDraft(f.db, {
      app: APP,
      version: LEGACY,
      category: "desktop",
      channel: "stable",
      assets: [asset],
    });
    await f.bucket.put(release.assets[0].objectKey, "unpublished staging bytes");
    await f.bucket.put(`inkpoint/desktop/${LEGACY}/private.dmg`, "unproven old key");
    const publisher = await mintToken(f.db, APP);
    expect(
      (await f.call(routes.completeRelease(APP, release.id), request(publisher.token))).status,
    ).toBe(409);
    await checkPointers(f, LEGACY);
    for (const origin of [OLD, NEW]) {
      expect(
        (await f.call(routes.asset(APP, "desktop", LEGACY, "private.dmg"), undefined, origin))
          .status,
      ).toBe(404);
      expect(
        (await f.call(routes.asset("sampleapp", "desktop", LEGACY, DMG), undefined, origin)).status,
      ).toBe(404);
      expect(
        await (await f.call(routes.asset(APP, "desktop", LEGACY, MAC), undefined, origin)).text(),
      ).toBe(`${LEGACY}-${MAC}`);
    }
    const yanker = await mintToken(f.db, APP, { scopes: "yank" });
    expect(
      (
        await f.call(
          routes.yankRelease(APP, release.id),
          request(yanker.token, undefined, "DELETE"),
        )
      ).status,
    ).toBe(200);
    for (const path of [
      routes.asset(APP, "desktop", LEGACY, DMG),
      `/${APP}/desktop/updater.json`,
      `/${APP}/desktop/install.sh`,
    ]) {
      expect((await f.call(path)).status).toBe(404);
    }
  });
});

describe("read-only preflight", () => {
  it("distinguishes GitHub-only releases from owned coordinates and leaves retries on the same draft", async () => {
    const f = setup();
    const files = suite();
    const publisher = (await mintToken(f.db, APP)).token;
    const read = (await mintToken(f.db, APP, { scopes: "read" })).token;
    const foreign = (await mintToken(f.db, "sampleapp")).token;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input.startsWith("https://api.github.com/"))
          return Response.json([
            {
              tag_name: `v${CURRENT}`,
              published_at: "2026-01-01T00:00:00Z",
              assets: [
                {
                  name: DMG,
                  size: CURRENT.length,
                  browser_download_url: `https://github.com/wmasfoe/md-editor/releases/download/v${CURRENT}/${DMG}`,
                },
              ],
            },
          ]);
        return new Response(CURRENT);
      }),
    );
    const publicPath = routes.asset(APP, "desktop", CURRENT, DMG);
    expect(await (await f.call(publicPath)).text()).toBe(CURRENT);
    const inspect = (version: string, channel = "stable") =>
      f.call(preflight(version, channel), request(publisher, undefined, "GET"));
    const empty = await inspect(CURRENT);
    expect(empty.status).toBe(200);
    expect(empty.headers.get("Cache-Control")).toBe("no-store");
    expect(await empty.json()).toEqual({
      app: APP,
      version: CURRENT,
      category: "desktop",
      channel: "stable",
      state: "available",
    });
    expect(await f.db.prepare("SELECT id FROM releases LIMIT 1").first()).toBeNull();
    expect((await f.call(preflight(CURRENT))).status).toBe(401);
    for (const token of [read, foreign]) {
      expect((await f.call(preflight(CURRENT), request(token, undefined, "GET"))).status).toBe(403);
    }
    expect((await inspect(`v${CURRENT}`)).status).toBe(400);
    expect(
      (
        await f.call(
          `${preflight(CURRENT)}&version=${CURRENT}`,
          request(publisher, undefined, "GET"),
        )
      ).status,
    ).toBe(400);
    const release = await register(f, publisher, files);
    const missing = release.assets.find((asset) => asset.fileName === MAC)!;
    f.bucket.objects.delete(missing.objectKey);
    const complete = () => f.call(routes.completeRelease(APP, release.id), request(publisher));
    expect((await complete()).status).toBe(400);
    expect(await (await inspect(CURRENT)).json()).toMatchObject({ state: "draft" });
    expect((await inspect(CURRENT, "beta")).status).toBe(409);
    const reregister = await f.call(RELEASES, request(publisher, releaseBody(CURRENT, files)));
    expect(reregister.status).toBe(200);
    expect(await reregister.json()).toMatchObject({ release: { id: release.id } });
    await f.bucket.put(missing.objectKey, files.get(MAC)!);
    const published = await complete();
    expect(published.status).toBe(200);
    expect((await complete()).status).toBe(200);
    expect((await inspect(CURRENT)).status).toBe(409);
    const history = await (await f.call(routes.releases(APP))).json<ReleasesManifest>();
    expect(history.releases.filter((entry) => entry.version === CURRENT)).toHaveLength(1);
    const yanker = (await mintToken(f.db, APP, { scopes: "yank" })).token;
    expect(
      (await f.call(routes.yankRelease(APP, release.id), request(yanker, undefined, "DELETE")))
        .status,
    ).toBe(200);
    expect((await inspect(CURRENT)).status).toBe(409);
    expect((await f.call(publicPath)).status).toBe(404);
  });

  it("fails closed when a legacy check cannot read state", async () => {
    const f = setup();
    const publisher = (await mintToken(f.db, APP)).token;
    await f.bucket.put("inkpoint/desktop/updater.json", "{invalid");
    expect((await f.call(preflight(CURRENT), request(publisher, undefined, "GET"))).status).toBe(
      503,
    );
    await f.bucket.delete("inkpoint/desktop/updater.json");
    vi.spyOn(f.bucket, "list").mockRejectedValue(new Error("private storage details"));
    const unavailable = await f.call(preflight(CURRENT), request(publisher, undefined, "GET"));
    expect(unavailable.status).toBe(503);
    expect(await unavailable.text()).not.toContain("private storage details");
    expect(await f.db.prepare("SELECT id FROM releases LIMIT 1").first()).toBeNull();
  });
});

describe("Inkpoint desktop publication gate", () => {
  it.each([
    "missing script",
    "missing detached signature",
    "wrong signature",
    "missing updater alias",
    "wrong updater version",
    "foreign URL",
    "incorrect architecture",
    "wrong script checksum",
    "empty DMG",
    "reused AppImage signature and sidecar",
    "replaced AppImage sidecar",
  ])("keeps all new assets private for %s", async (fault) => {
    const f = setup();
    await seedLegacy(f);
    const publisher = (await mintToken(f.db, APP)).token;
    const files = suite();
    const manifest = JSON.parse(files.get("updater.json")!);
    switch (fault) {
      case "missing script":
        files.delete("install.ps1");
        break;
      case "missing detached signature":
        files.delete(`${APPIMAGE_X64}.sig`);
        break;
      case "wrong signature":
        manifest.platforms["darwin-aarch64"].signature = "wrong";
        break;
      case "missing updater alias":
        delete manifest.platforms["darwin-aarch64-app"];
        break;
      case "wrong updater version":
        manifest.version = LEGACY;
        break;
      case "foreign URL":
        manifest.platforms["darwin-aarch64"].url = assetUrl(CURRENT, MAC).replace(
          "/inkpoint/",
          "/sampleapp/",
        );
        break;
      case "incorrect architecture":
        manifest.platforms["linux-aarch64-deb"].url = assetUrl(CURRENT, DEB_X64);
        break;
      case "wrong script checksum":
        files.set("install.sh", files.get("install.sh")!.replace(sha256(CURRENT), "f".repeat(64)));
        break;
      case "empty DMG":
        files.set(DMG, "");
        break;
      case "reused AppImage signature and sidecar": {
        const signature = files.get(`${APPIMAGE_ARM}.sig`)!;
        files.set(`${APPIMAGE_X64}.sig`, signature);
        manifest.platforms["linux-x86_64"].signature = signature;
        manifest.platforms["linux-x86_64-appimage"].signature = signature;
        break;
      }
      case "replaced AppImage sidecar":
        files.set(`${APPIMAGE_X64}.sig`, files.get(`${APPIMAGE_ARM}.sig`)!);
        break;
    }
    files.set("updater.json", JSON.stringify(manifest));
    const release = await register(f, publisher, files);
    const response = await f.call(routes.completeRelease(APP, release.id), request(publisher));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "upload_incomplete" });
    expect((await f.call(routes.asset(APP, "desktop", CURRENT, DMG))).status).toBe(404);
    expect(
      [...f.bucket.objects.keys()].filter((key) => key.startsWith("release-objects/")),
    ).toEqual([]);
    await checkPointers(f, LEGACY);
  });

  it.each([
    ["Other.app.tar.gz", "darwin-aarch64"],
    ["inkpoint.app.tar.gz", "darwin-aarch64"],
    ["Inkpoint_x64.app.tar.gz", "darwin-aarch64"],
    [HISTORICAL_MAC, "darwin-x86_64"],
    [HISTORICAL_MAC, "darwin-aarch64-msi"],
  ])("rejects %s as target for %s", async (file, target) => {
    const f = setup();
    await seedLegacy(f);
    const publisher = (await mintToken(f.db, APP)).token;
    const files = suite(CURRENT, file);
    const manifest = JSON.parse(files.get("updater.json")!);
    manifest.platforms[target] = manifest.platforms["darwin-aarch64"];
    files.set("updater.json", JSON.stringify(manifest));
    const release = await register(f, publisher, files);
    const response = await f.call(routes.completeRelease(APP, release.id), request(publisher));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "upload_incomplete",
      error: `Inkpoint desktop stable: invalid target for ${target}`,
    });
    await checkPointers(f, LEGACY);
  });

  it("publishes the historical macOS bundle and sidecar for both ARM64 aliases", async () => {
    const f = setup();
    await seedLegacy(f);
    const publisher = (await mintToken(f.db, APP)).token;
    const release = await register(f, publisher, suite(CURRENT, HISTORICAL_MAC));
    const response = await f.call(routes.completeRelease(APP, release.id), request(publisher));
    expect(response.status).toBe(200);
    await checkHistoricalMac(f, CURRENT);
  });

  it("rejects the historical macOS bundle when its detached signature is missing", async () => {
    const f = setup();
    await seedLegacy(f);
    const publisher = (await mintToken(f.db, APP)).token;
    const files = suite(CURRENT, HISTORICAL_MAC);
    files.delete(`${HISTORICAL_MAC}.sig`);
    const release = await register(f, publisher, files);
    const response = await f.call(routes.completeRelease(APP, release.id), request(publisher));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "upload_incomplete",
      error: `Inkpoint desktop stable: missing or oversized ${HISTORICAL_MAC}.sig`,
    });
    await checkPointers(f, LEGACY);
  });

  it("takes over both domains on concurrent completion and leaves Inkpoint beta isolated", async () => {
    const f = setup();
    await seedLegacy(f);
    const publisher = (await mintToken(f.db, APP)).token;
    const release = await register(f, publisher, suite());
    const del = vi.fn(async () => true);
    vi.stubGlobal("caches", { default: { delete: del } });
    const complete = routes.completeRelease(APP, release.id);
    const responses = await Promise.all([
      f.call(complete, request(publisher)),
      f.call(complete, request(publisher)),
    ]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const results = await Promise.all(
      responses.map((response) => response.json<{ release: ReleaseRecord; purgedCount: number }>()),
    );
    expect(results[0].release).toEqual(results[1].release);
    expect(results[0].purgedCount).toBeGreaterThan(0);
    expect(del).toHaveBeenCalled();
    expect(
      [...f.bucket.objects.keys()].filter((key) => key.startsWith("release-objects/")).length,
    ).toBe(suite().size);
    const beta = await f.call(
      RELEASES,
      request(publisher, {
        version: "11.0.0-beta.1",
        channel: "beta",
        assets: [{ fileName: DMG }],
      }),
    );
    expect(beta.status).toBe(201);
    const { release: betaRelease } = await beta.json<{ release: ReleaseRecord }>();
    await f.bucket.put(betaRelease.assets[0].objectKey, "beta");
    expect(
      (await f.call(routes.completeRelease(APP, betaRelease.id), request(publisher))).status,
    ).toBe(200);
    await checkPointers(f, CURRENT);
  });

  it("rechecks legacy ownership when a version object appears during completion", async () => {
    const f = setup();
    await seedLegacy(f);
    const publisher = (await mintToken(f.db, APP)).token;
    const release = await register(f, publisher, suite());
    const r2: R2Bucket = f.bucket;
    const head = r2.head.bind(r2);
    vi.spyOn(r2, "head").mockImplementationOnce(async (key: string) => {
      await f.bucket.put(`inkpoint/desktop/${CURRENT}/older.dmg`, "late legacy bytes");
      return head(key);
    });
    expect((await f.call(routes.completeRelease(APP, release.id), request(publisher))).status).toBe(
      409,
    );
    expect((await f.call(preflight(CURRENT), request(publisher, undefined, "GET"))).status).toBe(
      409,
    );
    expect((await f.call(routes.asset(APP, "desktop", CURRENT, "older.dmg"))).status).toBe(404);
    expect(
      [...f.bucket.objects.keys()].filter((key) => key.startsWith("release-objects/")),
    ).toEqual([]);
    await checkPointers(f, LEGACY);
  });
});

describe("approved legacy rollback", () => {
  it("uses a digest-bound approved snapshot and never resurrects a withdrawal", async () => {
    const f = setup();
    await seedLegacy(f);
    const files = suite(LEGACY, HISTORICAL_MAC);
    const publisher = (await mintToken(f.db, APP)).token;
    const yanker = (await mintToken(f.db, APP, { scopes: "yank" })).token;
    const release = await register(f, publisher, suite());
    expect((await f.call(routes.completeRelease(APP, release.id), request(publisher))).status).toBe(
      200,
    );
    const approval = releaseBody(LEGACY, files, true);
    const { release: oldDraft } = await upsertDraft(f.db, {
      app: APP,
      version: LEGACY,
      category: "desktop",
      channel: "beta",
      assets: [],
    });
    expect((await f.call(BASELINES, request(publisher, approval))).status).toBe(401);
    for (const [fileName, body] of files)
      await f.bucket.put(legacyBaselineImportKey(LEGACY, fileName), body);
    await f.bucket.put(legacyBaselineImportKey(LEGACY, HISTORICAL_MAC), "bad digest");
    expect((await f.call(BASELINES, request(ADMIN, approval))).status).toBe(400);
    await f.bucket.put(legacyBaselineImportKey(LEGACY, HISTORICAL_MAC), files.get(HISTORICAL_MAC)!);
    const attempts = await Promise.all([
      f.call(BASELINES, request(ADMIN, approval)),
      f.call(BASELINES, request(ADMIN, approval)),
    ]);
    expect(attempts.map((response) => response.status).toSorted()).toEqual([201, 409]);
    const { release: baseline } = await attempts
      .find((response) => response.status === 201)!
      .json<{ release: ReleaseRecord }>();
    expect(baseline.id).not.toBe(oldDraft.id);
    expect(
      (await f.call(routes.completeRelease(APP, oldDraft.id), request(publisher))).status,
    ).toBe(409);
    expect(
      [...f.bucket.objects.keys()].filter((key) => key.startsWith("release-objects/")).length,
    ).toBe(files.size * 2);
    expect(
      (await f.call(routes.yankRelease(APP, baseline.id), request(yanker, undefined, "DELETE")))
        .status,
    ).toBe(403);
    await checkPointers(f, CURRENT);
    expect(
      (await f.call(routes.yankRelease(APP, release.id), request(yanker, undefined, "DELETE")))
        .status,
    ).toBe(200);
    await checkHistoricalMac(f, LEGACY);
    expect((await f.call(routes.asset(APP, "desktop", CURRENT, DMG))).status).toBe(404);
    const pinned = baseline.assets.find((asset) => asset.fileName === DMG)!;
    await f.bucket.put(pinned.objectKey, files.get(DMG)!);
    for (const origin of [OLD, NEW]) {
      for (const path of [
        routes.asset(APP, "desktop", LEGACY, DMG),
        `/${APP}/desktop/macos/latest`,
        `/${APP}/desktop/install.sh`,
        `/${APP}/desktop/updater.json`,
      ]) {
        expect((await f.call(path, undefined, origin)).status).toBe(404);
      }
      const history = await (
        await f.call(routes.releases(APP), undefined, origin)
      ).json<ReleasesManifest>();
      expect(history.releases.some((entry) => entry.version === LEGACY)).toBe(false);
      expect(history.latestDesktopVersion).toBeUndefined();
    }
    expect(
      (await f.call(`${BASELINES}/${baseline.id}`, request(ADMIN, undefined, "DELETE"))).status,
    ).toBe(200);
    expect((await f.call(BASELINES, request(ADMIN, approval))).status).toBe(409);
    expect((await f.call(`/${APP}/desktop/macos/latest`)).status).toBe(404);
  });

  it("rejects an approved baseline whose macOS aliases refer to different ARM64 bundles", async () => {
    const f = setup();
    await seedLegacy(f);
    const files = suite(LEGACY, HISTORICAL_MAC);
    const explicit = suite(LEGACY);
    files.set(MAC, explicit.get(MAC)!);
    files.set(`${MAC}.sig`, explicit.get(`${MAC}.sig`)!);
    const manifest = JSON.parse(files.get("updater.json")!);
    manifest.platforms["darwin-aarch64-app"] = JSON.parse(explicit.get("updater.json")!).platforms[
      "darwin-aarch64-app"
    ];
    files.set("updater.json", JSON.stringify(manifest));
    for (const [fileName, body] of files)
      await f.bucket.put(legacyBaselineImportKey(LEGACY, fileName), body);
    const response = await f.call(BASELINES, request(ADMIN, releaseBody(LEGACY, files, true)));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      code: "upload_incomplete",
      error:
        "Inkpoint desktop stable: missing or inconsistent updater target darwin-aarch64 / darwin-aarch64-app",
    });
    await checkPointers(f, LEGACY);
  });
});
