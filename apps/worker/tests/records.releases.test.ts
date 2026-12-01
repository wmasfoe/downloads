import { describe, expect, it } from "vitest";
import { RecordError } from "../src/records/db.ts";
import {
  completeRelease,
  getRelease,
  listPublishedReleases,
  upsertDraft,
  yankRelease,
} from "../src/records/releases.ts";
import { createTestD1, seedApp } from "./support/d1.ts";
import { createFakeR2, uploadToFakeR2 } from "./support/r2.ts";

const dmg = {
  fileName: "Inkpoint_0.21.2_aarch64.dmg",
  objectKey: "inkpoint/desktop/0.21.2/Inkpoint_0.21.2_aarch64.dmg",
  platform: "macos-arm64" as const,
  arch: "arm64" as const,
  contentType: "application/x-apple-diskimage",
  isPrimary: true,
};

function makeDraft(overrides: Partial<Parameters<typeof upsertDraft>[1]> = {}) {
  return {
    app: "inkpoint",
    version: "0.21.2",
    category: "desktop" as const,
    channel: "stable" as const,
    assets: [dmg],
    ...overrides,
  };
}

describe("upsertDraft", () => {
  it("creates a draft with the normalized asset list", async () => {
    const db = createTestD1();
    seedApp(db);

    const { release, created } = await upsertDraft(db, makeDraft());

    expect(created).toBe(true);
    expect(release.status).toBe("draft");
    expect(release.assets).toHaveLength(1);
    expect(release.assets[0]).toMatchObject({ fileName: dmg.fileName, arch: "arm64" });
  });

  it("reuses the same draft when CI retries the same version", async () => {
    const db = createTestD1();
    seedApp(db);

    const first = await upsertDraft(db, makeDraft());
    const second = await upsertDraft(db, makeDraft());

    expect(second.created).toBe(false);
    expect(second.release.id).toBe(first.release.id);
  });

  it("drops assets that are no longer part of the retried request", async () => {
    const db = createTestD1();
    seedApp(db);

    await upsertDraft(
      db,
      makeDraft({
        assets: [
          dmg,
          {
            ...dmg,
            fileName: "Inkpoint_0.21.2_x64.dmg",
            objectKey: "inkpoint/desktop/0.21.2/Inkpoint_0.21.2_x64.dmg",
            platform: "macos-x64",
            arch: "x64",
          },
        ],
      }),
    );

    const retried = await upsertDraft(db, makeDraft());
    expect(retried.release.assets.map((asset) => asset.fileName)).toEqual([dmg.fileName]);
  });

  it("refuses to overwrite an already published version", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const { release } = await upsertDraft(db, makeDraft());
    await uploadToFakeR2(bucket, dmg.objectKey, "binary");
    await completeRelease(db, bucket, "inkpoint", release.id);

    await expect(upsertDraft(db, makeDraft())).rejects.toBeInstanceOf(RecordError);
    await expect(upsertDraft(db, makeDraft())).rejects.toMatchObject({ status: 409 });
  });
});

describe("completeRelease", () => {
  it("reports which files never made it into R2 and keeps the release as draft", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const { release } = await upsertDraft(db, makeDraft());

    await expect(completeRelease(db, bucket, "inkpoint", release.id)).rejects.toMatchObject({
      code: "upload_incomplete",
      status: 400,
    });

    const stored = await getRelease(db, "inkpoint", release.id);
    expect(stored?.status).toBe("draft");
  });

  it("publishes once every object exists and records the server-side size and checksum", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const { release } = await upsertDraft(db, makeDraft());
    await uploadToFakeR2(bucket, dmg.objectKey, "0123456789", "ab".repeat(32));

    const published = await completeRelease(db, bucket, "inkpoint", release.id);

    expect(published.status).toBe("published");
    expect(published.publishedAt).toBeTruthy();
    expect(published.assets[0]).toMatchObject({ sizeBytes: 10, sha256: "ab".repeat(32) });
  });

  it("keeps the client-provided checksum when R2 has none", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const { release } = await upsertDraft(
      db,
      makeDraft({ assets: [{ ...dmg, sha256: "cd".repeat(32) }] }),
    );
    await uploadToFakeR2(bucket, dmg.objectKey, "binary");

    const published = await completeRelease(db, bucket, "inkpoint", release.id);
    expect(published.assets[0].sha256).toBe("cd".repeat(32));
  });

  it("is idempotent so a retried CI step does not fail", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const { release } = await upsertDraft(db, makeDraft());
    await uploadToFakeR2(bucket, dmg.objectKey, "binary");
    const first = await completeRelease(db, bucket, "inkpoint", release.id);
    const second = await completeRelease(db, bucket, "inkpoint", release.id);

    expect(second.publishedAt).toBe(first.publishedAt);
  });

  it("404s for a release that belongs to another app", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);
    seedApp(db, "otherapp");

    const { release } = await upsertDraft(db, makeDraft());
    await expect(completeRelease(db, bucket, "otherapp", release.id)).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("yankRelease", () => {
  it("hides the release from published listings without deleting it", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const { release } = await upsertDraft(db, makeDraft());
    await uploadToFakeR2(bucket, dmg.objectKey, "binary");
    await completeRelease(db, bucket, "inkpoint", release.id);
    expect(await listPublishedReleases(db, "inkpoint")).toHaveLength(1);

    const yanked = await yankRelease(db, "inkpoint", release.id);
    expect(yanked.status).toBe("yanked");
    expect(await listPublishedReleases(db, "inkpoint")).toHaveLength(0);
    // 记录仍可读取：已经发出去的下载链接不能因为撤回而 404。
    expect(await getRelease(db, "inkpoint", release.id)).not.toBeNull();
  });
});

describe("pointer assets", () => {
  const updaterAsset = {
    fileName: "updater.json",
    objectKey: "inkpoint/desktop/0.21.2/updater.json",
    platform: "other" as const,
    arch: "none" as const,
    contentType: "application/json",
    isPrimary: false,
  };

  it("promotes updater.json to the stable key clients read", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const { release } = await upsertDraft(db, makeDraft({ assets: [dmg, updaterAsset] }));
    await uploadToFakeR2(bucket, dmg.objectKey, "binary");
    await uploadToFakeR2(bucket, updaterAsset.objectKey, '{"version":"0.21.2"}');

    await completeRelease(db, bucket, "inkpoint", release.id);

    const pointer = await bucket.get("inkpoint/desktop/updater.json");
    expect(pointer).not.toBeNull();
    expect(await pointer!.text()).toBe('{"version":"0.21.2"}');
  });

  it("never moves the pointer backwards when an older version is published later", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const newest = await upsertDraft(db, makeDraft({ assets: [dmg, updaterAsset] }));
    await uploadToFakeR2(bucket, dmg.objectKey, "binary");
    await uploadToFakeR2(bucket, updaterAsset.objectKey, '{"version":"0.21.2"}');
    await completeRelease(db, bucket, "inkpoint", newest.release.id);

    const olderDmg = {
      ...dmg,
      fileName: "Inkpoint_0.20.9_aarch64.dmg",
      objectKey: "inkpoint/desktop/0.20.9/Inkpoint_0.20.9_aarch64.dmg",
    };
    const olderUpdater = { ...updaterAsset, objectKey: "inkpoint/desktop/0.20.9/updater.json" };
    const older = await upsertDraft(
      db,
      makeDraft({ version: "0.20.9", assets: [olderDmg, olderUpdater] }),
    );
    await uploadToFakeR2(bucket, olderDmg.objectKey, "binary");
    await uploadToFakeR2(bucket, olderUpdater.objectKey, '{"version":"0.20.9"}');
    await completeRelease(db, bucket, "inkpoint", older.release.id);

    const pointer = await bucket.get("inkpoint/desktop/updater.json");
    expect(await pointer!.text()).toBe('{"version":"0.21.2"}');
  });
});
