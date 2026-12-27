import { describe, expect, it } from "vitest";
import {
  completeRelease,
  lookupVersionAsset,
  upsertDraft,
  yankRelease,
} from "../src/records/releases.ts";
import type { UpsertDraftInput } from "../src/records/releases.ts";
import { createTestD1, seedApp } from "./support/d1.ts";
import { createPublicationR2 } from "./support/publication-r2.ts";

function promiseLatch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

function setup() {
  const db = createTestD1();
  const bucket = createPublicationR2();
  seedApp(db, "sampleapp");
  const input: UpsertDraftInput = {
    app: "sampleapp",
    category: "desktop",
    channel: "stable",
    version: "1.3.0",
    assets: [
      {
        fileName: "shared_aarch64.dmg",
        platform: "macos-arm64",
        arch: "arm64",
        contentType: "application/octet-stream",
        isPrimary: true,
      },
    ],
  };
  return { db, bucket, input };
}

describe("register and complete interleavings", () => {
  it("commits one generation for two concurrent initial registrations", async () => {
    const { db, input } = setup();
    const [a, b] = await Promise.all([upsertDraft(db, input), upsertDraft(db, input)]);
    expect(a.release).toEqual(b.release);
    expect([a.created, b.created].toSorted()).toEqual([false, true]);
  });

  it("keeps one published copy when two completion requests race", async () => {
    const { db, bucket, input } = setup();
    const { release } = await upsertDraft(db, input);
    await bucket.put(release.assets[0].objectKey, "payload");

    const [a, b] = await Promise.all([
      completeRelease(db, bucket, input.app, release.id),
      completeRelease(db, bucket, input.app, release.id),
    ]);
    expect(a).toEqual(b);
    expect([...bucket.objects.keys()].filter((key) => key.startsWith("release-objects/"))).toEqual([
      a.assets[0].objectKey,
    ]);
    expect(await (await bucket.get(a.assets[0].objectKey))!.text()).toBe("payload");
  });

  it("aborts a failed copy promptly and permits a new completion attempt", async () => {
    const { db, bucket, input } = setup();
    const { release } = await upsertDraft(db, input);
    await bucket.put(release.assets[0].objectKey, "payload");
    const put = bucket.put.bind(bucket);
    Object.assign(bucket, {
      put: async () => {
        throw new Error("fixture R2 unavailable");
      },
    });
    await expect(completeRelease(db, bucket, input.app, release.id)).rejects.toThrow(
      "fixture R2 unavailable",
    );
    expect(
      await lookupVersionAsset(
        db,
        input.app,
        input.category,
        input.version,
        release.assets[0].fileName,
      ),
    ).toEqual({ kind: "blocked" });
    Object.assign(bucket, { put });
    expect(await completeRelease(db, bucket, input.app, release.id)).toMatchObject({
      status: "published",
    });
  });

  it.each(["withdraw", "replace"] as const)(
    "blocks a completion superseded by %s mid-copy",
    async (action) => {
      const { db, bucket, input } = setup();
      const { release } = await upsertDraft(db, input);
      const asset = release.assets[0];
      await bucket.put(asset.objectKey, "payload");

      const entered = promiseLatch();
      const ready = promiseLatch();
      const put = bucket.put.bind(bucket);
      Object.assign(bucket, {
        async put(key: string, body: ReadableStream) {
          const written = await put(key, body);
          entered.open();
          await ready.wait;
          return written;
        },
      });
      const trying = completeRelease(db, bucket, input.app, release.id).catch(
        (error: unknown) => error,
      );
      await entered.wait;
      try {
        expect(
          await lookupVersionAsset(db, input.app, input.category, input.version, asset.fileName),
        ).toEqual({ kind: "blocked" });
        const next =
          action === "replace"
            ? (await upsertDraft(db, { ...input, notes: "second generation" })).release
            : await yankRelease(db, input.app, release.id);
        const previousGeneration = next.id === release.id;
        expect(previousGeneration).toBe(action === "withdraw");
      } finally {
        ready.open();
      }
      expect(await trying).toMatchObject({ status: 409 });
      expect(
        await lookupVersionAsset(db, input.app, input.category, input.version, asset.fileName),
      ).toEqual({ kind: "blocked" });
      expect(
        [...bucket.objects.keys()].filter((key) => key.startsWith("release-objects/")),
      ).toEqual([]);
    },
  );
});
