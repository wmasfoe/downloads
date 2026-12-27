import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppVersionManifest, ReleasesManifest } from "@jiaqili/downloads-contract";
import { handleRequest } from "../src/router.ts";
import { defaultPurgeUrls } from "../src/router/purge.ts";
import { registerApp } from "../src/records/apps.ts";
import { clearReleaseCache } from "../src/distribution/github-releases.ts";
import type { Env } from "../src/types.ts";
import { createTestD1, seedApp } from "./support/d1.ts";
import { createFakeR2 } from "./support/r2.ts";

const OLD = "https://download.jiaqi.im";
const NEW = "https://downloads.jiaqi.im";
const androidLatestPaths = [
  "/inkpoint/android/latest",
  "/inkpoint/android/latest.apk",
  "/inkpoint/mobile/latest",
  "/inkpoint/mobile/latest.apk",
  "/android/latest",
  "/android/latest.apk",
  "/mobile/latest",
  "/mobile/latest.apk",
];

function setup() {
  const db = createTestD1();
  const bucket = createFakeR2();
  seedApp(db, "otherapp");
  seedApp(db, "inkpoint");
  const env: Env = { DOWNLOAD_ANALYTICS: db, RELEASE_BUCKET: bucket };

  async function release(
    app: string,
    version: string,
    category: "desktop" | "android" | "ios",
    options: {
      status?: "draft" | "published" | "yanked";
      channel?: "stable" | "beta";
      date?: string;
      files?: Array<[fileName: string, platform: string, arch: string, body: string]>;
    } = {},
  ) {
    const id = `${app}/${category}/${version}/${options.channel ?? "stable"}`;
    const date = options.date ?? "2026-12-25T00:00:00Z";
    await db
      .prepare(
        `INSERT INTO releases (id, app_id, version, category, channel, status, created_at, published_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        app,
        version,
        category,
        options.channel ?? "stable",
        options.status ?? "published",
        date,
        options.status === "draft" ? null : date,
      )
      .run();
    for (const [fileName, platform, arch, body] of options.files ?? []) {
      const key = `test-storage/${id}/${fileName}`;
      await bucket.put(key, body);
      await db
        .prepare(
          `INSERT INTO release_assets
          (release_id, file_name, object_key, platform, arch, content_type, size_bytes, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(id, fileName, key, platform, arch, "application/octet-stream", body.length, date)
        .run();
    }
    return id;
  }

  return { db, bucket, env, release };
}

function get(env: Env, path: string, origin = OLD, init?: RequestInit) {
  return handleRequest(new Request(origin + path, init), env);
}

function updater(version: string) {
  return JSON.stringify({
    version,
    platforms: {
      local: {
        signature: "test",
        url: `${OLD}/inkpoint/desktop/${version}/Inkpoint.app.tar.gz?q=1#sig`,
      },
      external: { signature: "test", url: "https://third-party.test/files/asset?download=1#sig" },
    },
  });
}

beforeEach(() => {
  clearReleaseCache();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(null, { status: 404 })),
  );
});

afterEach(() => vi.unstubAllGlobals());

describe("public read state and isolation", () => {
  it("keeps Inkpoint on the index when another app is the only registration", async () => {
    const { db, env } = setup();
    await db.prepare("DELETE FROM apps WHERE id = 'inkpoint'").run();
    const index = await get(env, "/", OLD, { headers: { Accept: "text/html" } });
    const body = await index.text();
    expect(body).toContain('href="/inkpoint/"');
    expect(body).toContain('href="/otherapp/"');
    await expect(registerApp(db, { id: "android" })).rejects.toMatchObject({ status: 400 });
    expect((await get(env, "/api/desktop/history")).status).toBe(404);
  });

  it("returns empty registered-app manifests and never looks up assets for unknown apps", async () => {
    const { env, bucket } = setup();
    await bucket.put("inkpoint/desktop/install.sh", "legacy script");
    await bucket.put("otherapp/desktop/install.sh", "unregistered pointer");
    await bucket.put("stranger/desktop/1.0.0/file.dmg", "unknown app");
    const history = await get(env, "/api/otherapp/history");
    expect(await history.json()).toMatchObject({ app: "otherapp", total: 0, releases: [] });
    const version = await get(env, "/api/otherapp/version.json");
    expect(Object.keys(await version.json()).toSorted()).toEqual(["app", "updatedAt"]);
    for (const path of [
      "/otherapp/desktop/install.sh",
      "/otherapp/desktop/updater.json",
      "/otherapp/desktop/macos/latest",
      "/otherapp/android/latest.apk",
      "/otherapp/ios/latest.ipa",
      "/otherapp/desktop/1.0.0/file.dmg",
      "/stranger/desktop/1.0.0/file.dmg",
      "/api/stranger/releases",
      "/stranger/",
    ]) {
      expect({ path, status: (await get(env, path)).status }).toEqual({ path, status: 404 });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("returns 503 on a D1 exception without reading legacy data", async () => {
    const { env, bucket } = setup();
    const getObject = vi.spyOn(bucket, "get");
    env.DOWNLOAD_ANALYTICS = {
      prepare: () => {
        throw new Error("unavailable");
      },
    } as unknown as D1Database;
    for (const path of [
      "/api/inkpoint/history",
      "/api/inkpoint/version.json",
      "/inkpoint/desktop/updater",
      "/inkpoint/install.ps1",
      "/inkpoint/desktop/macos/latest",
      "/inkpoint/android/latest",
      "/inkpoint/desktop/0.10.2/Inkpoint_0.10.2_aarch64.dmg",
      "/api/otherapp/releases",
    ]) {
      expect({ path, status: (await get(env, path)).status }).toEqual({ path, status: 503 });
    }
    expect(getObject).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { state: "a stable draft", draft: true, beta: false },
    { state: "a published beta", draft: false, beta: true },
    { state: "a stable draft and a published beta", draft: true, beta: true },
  ])("keeps the unversioned Android APK with $state on both domains", async ({ draft, beta }) => {
    const { env, bucket, release } = setup();
    const raw = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00]);
    const missingAsset = expect.stringContaining("Release asset not found");
    await bucket.put("inkpoint/android/latest.apk", raw);
    await bucket.put("otherapp/android/latest.apk", "isolated fixed apk");
    if (draft) {
      await release("inkpoint", "1.0.0", "android", {
        status: "draft",
        files: [["draft.apk", "android", "none", "staged draft"]],
      });
      await bucket.put("inkpoint/android/1.0.0/draft.apk", "old key occupied by draft");
    }
    if (beta) {
      await release("inkpoint", "2.0.0", "android", {
        channel: "beta",
        files: [["beta.apk", "android", "none", "published beta"]],
      });
    }
    for (const origin of [OLD, NEW]) {
      for (const path of androidLatestPaths) {
        const apk = await get(env, path, origin);
        expect(apk.status).toBe(200);
        expect(apk.headers.get("Cache-Control")).toBe("no-store");
        expect(apk.headers.get("Content-Type")).toBe("application/vnd.android.package-archive");
        expect(new Uint8Array(await apk.arrayBuffer())).toEqual(raw);

        const head = await get(env, path, origin, { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(head.headers.get("ETag")).toBe(apk.headers.get("ETag"));
        expect(await head.text()).toBe("");

        const partial = await get(env, path, origin, { headers: { Range: "bytes=2-4" } });
        expect(partial.status).toBe(206);
        expect(partial.headers.get("Content-Range")).toBe("bytes 2-4/6");
        expect(new Uint8Array(await partial.arrayBuffer())).toEqual(raw.subarray(2, 5));
      }
      expect((await get(env, "/otherapp/android/latest", origin)).status).toBe(404);
      expect((await get(env, "/inkpoint/android/1.0.0/draft.apk", origin)).status).toBe(404);
      const versioned = await get(env, "/inkpoint/android/2.0.0/beta.apk", origin);
      expect(versioned.status).toBe(beta ? 200 : 404);
      expect(await versioned.text()).toEqual(beta ? "published beta" : missingAsset);
    }
  });

  it("replaces the fixed legacy APK on stable completion and keeps it hidden after withdrawal", async () => {
    const { env, bucket, db, release } = setup();
    await bucket.put("inkpoint/android/latest.apk", "legacy fixed apk");
    const missingApk = expect.stringContaining("Android release artifact not found");
    const assertLatest = async (status: number, body?: string) => {
      for (const origin of [OLD, NEW]) {
        for (const path of androidLatestPaths) {
          const response = await get(env, path, origin);
          expect(response.status).toBe(status);
          expect(await response.text()).toEqual(body ?? missingApk);
        }
      }
    };

    await assertLatest(200, "legacy fixed apk");
    const id = await release("inkpoint", "1.0.0", "android", {
      status: "draft",
      files: [["stable.apk", "android", "none", "stable bytes"]],
    });
    await assertLatest(200, "legacy fixed apk");
    await db
      .prepare("UPDATE releases SET status = 'published', published_at = created_at WHERE id = ?")
      .bind(id)
      .run();
    await assertLatest(200, "stable bytes");
    bucket.objects.delete(`test-storage/${id}/stable.apk`);
    await assertLatest(404);
    await db.prepare("UPDATE releases SET status = 'yanked' WHERE id = ?").bind(id).run();
    await assertLatest(404);
  });

  it("merges the old mobile catalog, deduplicates by category and keeps tombstones authoritative", async () => {
    const { env, bucket, release } = setup();
    await bucket.put(
      "inkpoint/version.json",
      JSON.stringify({
        app: "inkpoint",
        updatedAt: "2026-10-01T00:00:00Z",
        ios: {
          version: "0.2.1",
          ipa: { version: "0.2.1", fileName: "Inkpoint-0.2.1-unsigned.ipa", unsigned: true },
        },
      }),
    );
    await release("inkpoint", "0.21.2", "desktop", { status: "yanked" });
    await release("inkpoint", "0.2.1", "android", {
      files: [["New App.apk", "android", "none", "apk"]],
    });
    await release("inkpoint", "5.0.0", "desktop", {
      files: [["Desktop.dmg", "macos-arm64", "arm64", "dmg"]],
    });
    const history = await (await get(env, "/api/inkpoint/releases")).json<ReleasesManifest>();
    expect(
      history.releases.filter((entry) => entry.version === "0.2.1" && entry.category === "android"),
    ).toHaveLength(1);
    expect(history.releases).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ version: "0.21.2" })]),
    );
    expect(history.latestAndroidVersion).toBe("0.2.1");
    expect(history.latestIosVersion).toBe("0.2.1");
    const versions = await (await get(env, "/api/inkpoint/version.json")).json();
    expect(versions).toMatchObject({
      desktop: { version: "5.0.0" },
      android: { apk: { fileName: "New App.apk" } },
      ios: { ipa: { unsigned: true } },
    });
    expect((await get(env, "/inkpoint/desktop/0.21.2/")).status).toBe(404);
    const ios = await (await get(env, "/api/inkpoint/releases/ios")).json<ReleasesManifest>();
    expect(ios.releases).toEqual([expect.objectContaining({ isPrerelease: true, isLatest: true })]);
    const details = await get(env, "/inkpoint/android/0.2.1/");
    expect(await details.text()).toContain("New%20App.apk");
  });

  it("serves prereleases by encoded version URL but rejects an uploaded draft, traversal and malformed escapes", async () => {
    const { env, bucket, release } = setup();
    const filename = 'Build #1+100% "test".dmg';
    const encoded = encodeURIComponent(filename);
    await release("otherapp", "3.0.0-beta.1", "desktop", {
      channel: "beta",
      files: [[filename, "macos-arm64", "arm64", "preview"]],
    });
    await release("inkpoint", "0.10.2", "desktop", { status: "draft" });
    await bucket.put("inkpoint/desktop/0.10.2/Inkpoint_0.10.2_aarch64.dmg", "draft legacy path");
    const res = await get(env, `/otherapp/desktop/3.0.0-beta.1/${encoded}`, NEW);
    expect(await res.text()).toBe("preview");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const head = await get(env, `/otherapp/desktop/3.0.0-beta.1/${encoded}`, OLD, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const path of [
      "/inkpoint/desktop/0.10.2/Inkpoint_0.10.2_aarch64.dmg",
      "/inkpoint/0.10.2/Inkpoint_0.10.2_aarch64.dmg",
      "/otherapp/desktop/3.0.0-beta.1/%2Ffile.dmg",
      "/otherapp/desktop/3.0.0-beta.1/%broken",
      "/otherapp/desktop/macos/latest",
    ])
      expect({ path, status: (await get(env, path)).status }).toEqual({ path, status: 404 });
  });

  it("marks the same highest stable version in both manifests and refuses older or wrong-platform assets", async () => {
    const { env, release } = setup();
    await release("otherapp", "9.1.0", "desktop", {
      date: "2026-12-26T00:00:00Z",
      files: [["win-x64.exe", "windows-x64", "x64", "old Windows"]],
    });
    await release("otherapp", "9.10.0+build.5", "desktop", {
      files: [["mac-arm64.dmg", "macos-arm64", "arm64", "stable Mac"]],
    });
    await release("otherapp", "10.0.0-rc.1", "desktop", {
      files: [["mac-arm64.dmg", "macos-arm64", "arm64", "preview Mac"]],
    });
    for (const path of [
      "/api/otherapp/releases",
      "/api/otherapp/desktop/releases",
      "/api/otherapp/releases/desktop.json",
    ]) {
      const history = await (await get(env, path)).json<ReleasesManifest>();
      expect(history.latestDesktopVersion).toBe("9.10.0+build.5");
      expect(history.releases.filter((entry: { isLatest: boolean }) => entry.isLatest)).toEqual([
        expect.objectContaining({ version: "9.10.0+build.5" }),
      ]);
    }
    expect(await (await get(env, "/otherapp/desktop/macos/latest")).text()).toBe("stable Mac");
    expect((await get(env, "/otherapp/desktop/windows/latest")).status).toBe(404);
    expect((await get(env, "/otherapp/desktop/macos-x64/latest")).status).toBe(404);
    expect((await get(env, "/otherapp/desktop/invalid/latest")).status).toBe(404);
  });

  it("uses consistent stable-channel prerelease ordering and platform links", async () => {
    const { env, release } = setup();
    for (const version of ["2.0.0-rc.2", "2.0.0-rc.10"]) {
      await release("otherapp", version, "desktop", {
        files: [
          ["mac-arm64.dmg", "macos-arm64", "arm64", `arm ${version}`],
          ["mac-universal.dmg", "macos-arm64", "universal", `universal ${version}`],
          ["install-md-editor.sh", "other", "none", version],
        ],
      });
    }
    for (const origin of [OLD, NEW]) {
      const history = await (
        await get(env, "/api/otherapp/releases", origin)
      ).json<ReleasesManifest>();
      expect(history.latestDesktopVersion).toBe("2.0.0-rc.10");
      const manifest = await (
        await get(env, "/api/otherapp/version.json", origin)
      ).json<AppVersionManifest>();
      expect(manifest.desktop?.version).toBe("2.0.0-rc.10");
      expect(manifest.desktop?.assets.macos_x64).toMatchObject({
        fileName: "mac-universal.dmg",
        downloadUrl: `${origin}/otherapp/desktop/macos-x64/latest`,
      });
      expect(await (await get(env, "/otherapp/desktop/macos-x64/latest", origin)).text()).toBe(
        "universal 2.0.0-rc.10",
      );
      expect(await (await get(env, "/otherapp/install.sh", origin)).text()).toBe("2.0.0-rc.10");
    }
  });

  it("rolls back updater, scripts and latest together on both domains and bypasses stale cache", async () => {
    const { env, db, bucket, release } = setup();
    const match = vi.fn(async () => new Response("stale cache"));
    const put = vi.fn();
    vi.stubGlobal("caches", { default: { match, put } });
    for (const version of ["3.0.0", "4.0.0"]) {
      await release("inkpoint", version, "desktop", {
        files: [
          ["mac-arm64.dmg", "macos-arm64", "arm64", version],
          ["updater.json", "other", "none", updater(version)],
          ["install.sh", "other", "none", version],
          ["install.ps1", "other", "none", version],
        ],
      });
    }
    await bucket.put("inkpoint/desktop/updater.json", updater("4.0.0"));
    await bucket.put("inkpoint/desktop/install.sh", "4.0.0");
    const check = async (version: string) => {
      for (const origin of [OLD, NEW]) {
        for (const path of [
          "/inkpoint/desktop/macos/latest",
          "/install.sh",
          "/desktop/install.ps1",
        ]) {
          const res = await get(env, path, origin);
          expect(res.headers.get("Cache-Control")).toBe("no-store");
          expect(await res.text()).toBe(version);
        }
        for (const path of ["/desktop/updater", "/inkpoint/desktop/updater.json"]) {
          const response = await get(env, path, origin);
          const body = await response.json<{
            version: string;
            platforms: Record<string, { url: string }>;
          }>();
          expect(body.version).toBe(version);
          expect(body.platforms.local.url).toBe(
            `${origin}/inkpoint/desktop/${version}/Inkpoint.app.tar.gz?q=1#sig`,
          );
          expect(body.platforms.external.url).toBe(
            "https://third-party.test/files/asset?download=1#sig",
          );
        }
        const history = await (
          await get(env, "/api/inkpoint/history.json", origin)
        ).json<ReleasesManifest>();
        expect(history.latestDesktopVersion).toBe(version);
      }
    };
    await check("4.0.0");
    await db.prepare("UPDATE releases SET status = 'yanked' WHERE version = '4.0.0'").run();
    await check("3.0.0");
    expect((await get(env, "/inkpoint/desktop/4.0.0/mac-arm64.dmg")).status).toBe(404);
    await db.prepare("UPDATE releases SET status = 'yanked' WHERE version = '3.0.0'").run();
    expect((await get(env, "/inkpoint/desktop/updater.json")).status).toBe(404);
    expect((await get(env, "/inkpoint/install.sh")).status).toBe(404);
    expect((await get(env, "/inkpoint/desktop/macos/latest")).status).toBe(404);
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("does not substitute old pointers or legacy assets when the active release has a missing object", async () => {
    const { env, bucket, release } = setup();
    const version = "5.0.0";
    const id = await release("inkpoint", version, "desktop", {
      files: [
        ["mac-arm64.dmg", "macos-arm64", "arm64", "current"],
        ["updater.json", "other", "none", updater(version)],
        ["install.sh", "other", "none", "current"],
      ],
    });
    for (const file of ["mac-arm64.dmg", "updater.json", "install.sh"]) {
      bucket.objects.delete(`test-storage/${id}/${file}`);
    }
    await bucket.put("inkpoint/desktop/5.0.0/mac-arm64.dmg", "old object");
    await bucket.put("inkpoint/desktop/updater.json", updater("4.0.0"));
    await bucket.put("inkpoint/desktop/install.sh", "old script");
    for (const path of [
      "/inkpoint/desktop/5.0.0/mac-arm64.dmg",
      "/inkpoint/desktop/macos/latest",
      "/inkpoint/desktop/updater.json",
      "/inkpoint/install.sh",
    ])
      expect({ path, status: (await get(env, path)).status }).toEqual({ path, status: 404 });
  });

  it("purges app-scoped aliases on both domains and refuses an unconfigured legacy purge", async () => {
    const own = defaultPurgeUrls(NEW, "otherapp");
    const legacy = defaultPurgeUrls(OLD, "inkpoint");
    for (const origin of [OLD, NEW]) {
      expect(own).toContain(origin + "/api/otherapp/releases/ios.json/");
      expect(own).toContain(origin + "/otherapp/desktop/updater");
      expect(own).not.toContain(origin + "/desktop/updater");
      expect(legacy).toContain(origin + "/desktop/updater");
      expect(legacy).toContain(origin + "/api/inkpoint/history.json");
    }
    const del = vi.fn(async () => true);
    vi.stubGlobal("caches", { default: { delete: del } });
    const req = { method: "POST", body: JSON.stringify({ urls: [OLD + "/inkpoint/desktop"] }) };
    expect((await get({}, "/api/purge-cache", OLD, req)).status).toBe(401);
    expect(del).not.toHaveBeenCalled();
    const authorized = await get({ PURGE_TOKEN: "test" }, "/api/purge-cache", OLD, {
      ...req,
      headers: { "X-Purge-Token": "test" },
    });
    expect(await authorized.json()).toMatchObject({
      success: true,
      purgedUrls: expect.arrayContaining([OLD + "/inkpoint/desktop", NEW + "/inkpoint/desktop"]),
    });
    del.mockClear();
    const credentials: HeadersInit[] = [
      {},
      { "X-Purge-Token": "test" },
      { Authorization: "Bearer test" },
    ];
    for (const headers of credentials) {
      expect(
        (
          await get({ PURGE_TOKEN: "test" }, "/api/purge-cache?token=test", OLD, {
            ...req,
            headers,
          })
        ).status,
      ).toBe(401);
    }
    expect(del).not.toHaveBeenCalled();
    expect(
      (
        await get({ PURGE_TOKEN: "test" }, "/api/purge-cache", OLD, {
          ...req,
          headers: { Authorization: "Bearer test" },
        })
      ).status,
    ).toBe(200);
  });
});
