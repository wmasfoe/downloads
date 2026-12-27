import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  completeRelease,
  getRelease,
  listAppReleases,
  listPublishedReleases,
  lookupStableAsset,
  lookupStableRelease,
  lookupVersionAsset,
  upsertDraft,
  yankRelease,
} from "../src/records/releases.ts";
import type { CreateReleaseAssetInput, UpsertDraftInput } from "../src/records/releases.ts";
import { createTestD1, seedApp } from "./support/d1.ts";
import { createPublicationR2 } from "./support/publication-r2.ts";

const dmg: CreateReleaseAssetInput = {
  fileName: "shared_aarch64.dmg",
  platform: "macos-arm64",
  arch: "arm64",
  contentType: "application/x-apple-diskimage",
  isPrimary: true,
};

const updater: CreateReleaseAssetInput = {
  fileName: "updater.json",
  platform: "other",
  arch: "none",
  contentType: "application/json",
  isPrimary: false,
};

function fixture() {
  const db = createTestD1();
  const bucket = createPublicationR2();
  seedApp(db, "sampleapp");
  seedApp(db, "otherapp");
  return {
    db,
    bucket,
    draft(overrides: Partial<UpsertDraftInput> = {}) {
      return upsertDraft(db, {
        app: "sampleapp",
        version: "1.2.3",
        category: "desktop",
        channel: "stable",
        assets: [dmg],
        ...overrides,
      });
    },
    complete(id: string, app = "sampleapp") {
      return completeRelease(db, bucket, app, id);
    },
    async ship(overrides: Partial<UpsertDraftInput> = {}, bytes = "binary") {
      const { release } = await this.draft(overrides);
      await Promise.all(release.assets.map((asset) => bucket.put(asset.objectKey, bytes)));
      return this.complete(release.id, release.app);
    },
  };
}

describe("draft generations", () => {
  it("creates a draft with normalized assets only in its staging namespace", async () => {
    const f = fixture();
    const { release, created } = await f.draft();
    expect(created).toBe(true);
    expect(release.status).toBe("draft");
    expect(release.assets).toMatchObject([
      {
        fileName: dmg.fileName,
        arch: "arm64",
        objectKey: [
          "release-staging/sampleapp/desktop/stable/1.2.3",
          release.id,
          dmg.fileName,
        ].join("/"),
      },
    ]);
  });

  it("reuses the ID for identical requests even when asset order differs", async () => {
    const f = fixture();
    const first = await f.draft({ assets: [dmg, updater] });
    const second = await f.draft({ assets: [updater, dmg] });
    expect(second.created).toBe(false);
    expect(second.release).toEqual(first.release);
  });

  it("changes generation when metadata or assets change and rejects superseded IDs", async () => {
    const f = fixture();
    const first = (await f.draft({ assets: [dmg, updater] })).release;
    const second = (await f.draft({ assets: [dmg], notes: "rerun" })).release;
    expect(second.id).not.toBe(first.id);
    expect(second.assets.map((asset) => asset.fileName)).toEqual([dmg.fileName]);
    const stale = [first.id, second.id.split(".")[0]];
    for (const id of stale) {
      await expect(f.complete(id)).rejects.toMatchObject({ status: 409 });
      await expect(getRelease(f.db, "sampleapp", id)).rejects.toMatchObject({ status: 409 });
      await expect(yankRelease(f.db, "sampleapp", id)).rejects.toMatchObject({ status: 409 });
    }
    await f.bucket.put(first.assets[0].objectKey, "stale upload");
    await expect(f.complete(second.id)).rejects.toMatchObject({ code: "upload_incomplete" });
  });

  it("reserves a public URL for one channel, but allows an independent prerelease version", async () => {
    const f = fixture();
    await f.ship();
    await expect(f.draft()).rejects.toMatchObject({ status: 409 });
    await expect(f.draft({ channel: "beta" })).rejects.toMatchObject({ status: 409 });
    await expect(f.draft({ channel: "beta", version: "1.2.4-beta.1" })).resolves.toMatchObject({
      release: { channel: "beta" },
    });
  });

  it("isolates the same version and filename for two apps", async () => {
    const f = fixture();
    const p = await f.ship({}, "A");
    const q = await f.ship({ app: "otherapp" }, "B");
    expect(p.id).not.toBe(q.id);
    expect(p.assets[0].objectKey).not.toBe(q.assets[0].objectKey);
    expect(await (await f.bucket.get(p.assets[0].objectKey))!.text()).toBe("A");
    expect(await (await f.bucket.get(q.assets[0].objectKey))!.text()).toBe("B");
    await expect(f.complete(q.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe("completion and public lookup", () => {
  it("keeps the entire release private while one upload is missing", async () => {
    const f = fixture();
    const { release } = await f.draft({ assets: [dmg, updater] });
    await f.bucket.put(release.assets[0].objectKey, "partial");
    await expect(f.complete(release.id)).rejects.toMatchObject({
      status: 400,
      code: "upload_incomplete",
    });
    expect((await getRelease(f.db, "sampleapp", release.id))?.status).toBe("draft");
    expect(await listPublishedReleases(f.db, "sampleapp")).toEqual([]);
    expect(await listAppReleases(f.db, "sampleapp")).toMatchObject([
      { status: "draft", assets: [] },
    ]);
    expect(await lookupVersionAsset(f.db, "sampleapp", "desktop", "1.2.3", dmg.fileName)).toEqual({
      kind: "blocked",
    });
    expect(await lookupStableRelease(f.db, "sampleapp", "desktop")).toEqual({ kind: "missing" });
  });

  it("rejects a client checksum mismatch without publishing any assets", async () => {
    const f = fixture();
    const { release } = await f.draft({ assets: [dmg, { ...updater, sha256: "cd".repeat(32) }] });
    await Promise.all(release.assets.map((asset) => f.bucket.put(asset.objectKey, "actual")));
    await expect(f.complete(release.id)).rejects.toMatchObject({
      status: 400,
      code: "upload_incomplete",
    });
    expect([...f.bucket.objects.keys()].every((key) => key.startsWith("release-staging/"))).toBe(
      true,
    );
    expect(await listPublishedReleases(f.db, "sampleapp")).toEqual([]);
  });

  it("computes SHA-256 with no R2 checksum or client assertion and validates a correct client assertion", async () => {
    const f = fixture();
    const head = vi.spyOn(f.bucket, "head");
    const sha256 = createHash("sha256").update("binary").digest("hex");
    const published = await f.ship({ assets: [dmg, { ...updater, sha256 }] });
    expect(published.assets).toMatchObject([
      { sizeBytes: 6, sha256 },
      { sizeBytes: 6, sha256 },
    ]);
    expect(head).not.toHaveBeenCalled();
  });

  it("will not change immutable bytes after a staging overwrite and subsequent completion", async () => {
    const f = fixture();
    const { release } = await f.draft();
    await f.bucket.put(release.assets[0].objectKey, "first body");
    const first = await f.complete(release.id);
    await f.bucket.put(release.assets[0].objectKey, "second body");
    const second = await f.complete(release.id);
    expect(second).toEqual(first);
    expect(second.assets[0].objectKey).toMatch(/^release-objects\//);
    expect(await (await f.bucket.get(second.assets[0].objectKey))!.text()).toBe("first body");
    expect(await lookupVersionAsset(f.db, "sampleapp", "desktop", "1.2.3", dmg.fileName)).toEqual({
      kind: "found",
      asset: second.assets[0],
    });
  });

  it("uses the highest stable release and blocks missing files without picking older assets", async () => {
    const f = fixture();
    const newest = await f.ship({ version: "1.3.0" });
    await f.ship({ version: "1.2.0", assets: [dmg, updater] });
    await f.ship({ version: "1.4.0-beta.1", channel: "beta", assets: [updater] });
    await f.draft({ version: "1.5.0", assets: [updater] });
    expect(await lookupStableRelease(f.db, "sampleapp", "desktop")).toEqual({
      kind: "found",
      release: newest,
    });
    expect(await lookupStableAsset(f.db, "sampleapp", "desktop", updater.fileName)).toEqual({
      kind: "blocked",
    });
    expect(await f.bucket.get("sampleapp/desktop/updater.json")).toBeNull();

    await yankRelease(f.db, "sampleapp", newest.id);
    const recovered = await lookupStableAsset(f.db, "sampleapp", "desktop", updater.fileName);
    expect(recovered).toMatchObject({ kind: "found", asset: { fileName: updater.fileName } });
    if (recovered.kind !== "found") throw new Error("expected updater");
    expect(recovered.asset.objectKey).toContain("1.2.0");
  });

  it("does not resurrect a withdrawn release and disallows fallback to a stale pointer", async () => {
    const f = fixture();
    const published = await f.ship({ assets: [updater] });
    await yankRelease(f.db, "sampleapp", published.id);
    expect(await yankRelease(f.db, "sampleapp", published.id)).toMatchObject({ status: "yanked" });
    expect(await listAppReleases(f.db, "sampleapp")).toMatchObject([
      { status: "yanked", assets: [] },
    ]);
    expect(await getRelease(f.db, "sampleapp", published.id)).toMatchObject({ status: "yanked" });
    await expect(f.complete(published.id)).rejects.toMatchObject({ status: 409 });
    expect(await lookupStableRelease(f.db, "sampleapp", "desktop")).toEqual({ kind: "blocked" });
    expect(
      await lookupVersionAsset(f.db, "sampleapp", "desktop", "1.2.3", updater.fileName),
    ).toEqual({ kind: "blocked" });
    expect(
      await lookupVersionAsset(f.db, "sampleapp", "desktop", "1.0.0", updater.fileName),
    ).toEqual({ kind: "missing" });
  });

  it("compares prerelease identifiers numerically and picks a final stable version at the same core version", async () => {
    const f = fixture();
    const later = await f.ship({ version: "1.2.3-rc.10" });
    await f.ship({ version: "1.2.3-rc.2" });
    expect(await lookupStableRelease(f.db, "sampleapp", "desktop")).toEqual({
      kind: "found",
      release: later,
    });
    const final = await f.ship({ version: "1.2.3" });
    expect(await lookupStableRelease(f.db, "sampleapp", "desktop")).toEqual({
      kind: "found",
      release: final,
    });
  });

  it("preserves old published IDs and requires old drafts to register again", async () => {
    const f = fixture();
    f.db.exec(
      "INSERT INTO releases (id, app_id, version, category, channel, status, created_at, published_at) VALUES " +
        "('old_published', 'sampleapp', '1.0.0', 'desktop', 'stable', 'published', '2026', '2026')," +
        "('old_draft', 'sampleapp', '1.2.3', 'desktop', 'stable', 'draft', '2026', NULL)",
    );
    expect(await f.complete("old_published")).toMatchObject({
      id: "old_published",
      status: "published",
    });
    await expect(f.complete("old_draft")).rejects.toMatchObject({ status: 409 });
    const upgraded = await f.draft();
    expect(upgraded.release.id).toMatch(/^old_draft\./);
    expect(upgraded.created).toBe(false);
    expect(await yankRelease(f.db, "sampleapp", "old_published")).toMatchObject({
      id: "old_published",
      status: "yanked",
    });
  });

  it("propagates database errors instead of classifying them as missing", async () => {
    const f = fixture();
    f.db.exec("DROP TABLE release_assets");
    await expect(lookupStableRelease(f.db, "sampleapp", "desktop")).rejects.toThrow(
      "no such table",
    );
    await expect(
      lookupVersionAsset(f.db, "sampleapp", "desktop", "1.2.3", dmg.fileName),
    ).rejects.toThrow("no such table");
  });
});
