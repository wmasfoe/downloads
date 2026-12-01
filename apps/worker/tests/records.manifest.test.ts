import { describe, expect, it } from "vitest";
import type { ReleaseAssetRecord, ReleaseRecord } from "@inkpoint/downloads-contract";
import { completeRelease, listPublishedReleases, upsertDraft } from "../src/records/releases.ts";
import {
  buildManifestFromRecords,
  buildVersionManifestFromRecords,
  findLatestAsset,
} from "../src/records/manifest.ts";
import { createTestD1, seedApp } from "./support/d1.ts";
import { createFakeR2, uploadToFakeR2 } from "./support/r2.ts";

function asset(
  fileName: string,
  platform: ReleaseAssetRecord["platform"],
  arch: ReleaseAssetRecord["arch"],
): ReleaseAssetRecord {
  return {
    fileName,
    objectKey: `inkpoint/desktop/${fileName}`,
    platform,
    arch,
    contentType: "application/octet-stream",
    sizeBytes: 100,
    primary: true,
  };
}

function release(
  version: string,
  assets: ReleaseAssetRecord[],
  publishedAt: string,
): ReleaseRecord {
  return {
    id: `rel_${version}`,
    app: "inkpoint",
    version,
    category: "desktop",
    channel: "stable",
    status: "published",
    createdAt: publishedAt,
    publishedAt,
    assets,
  };
}

describe("findLatestAsset", () => {
  it("picks the highest semver even when an older version was published later", () => {
    const records = [
      release("0.21.3", [asset("A.dmg", "macos-arm64", "arm64")], "2026-01-01T00:00:00Z"),
      release("0.20.9", [asset("B.dmg", "macos-arm64", "arm64")], "2026-02-01T00:00:00Z"),
    ];

    expect(findLatestAsset(records, "macos")?.version).toBe("0.21.3");
  });

  it("never hands an arm64 build to an x64 request", () => {
    const records = [
      release(
        "0.21.3",
        [asset("A_aarch64.AppImage", "linux-appimage", "arm64")],
        "2026-01-01T00:00:00Z",
      ),
    ];

    expect(findLatestAsset(records, "linux-arm64")?.fileName).toBe("A_aarch64.AppImage");
    expect(findLatestAsset(records, "linux")).toBeNull();
  });

  it("skips beta releases for latest", () => {
    const beta = {
      ...release("0.22.0", [asset("A.dmg", "macos-arm64", "arm64")], "2026-03-01T00:00:00Z"),
      channel: "beta" as const,
    };
    const stable = release(
      "0.21.3",
      [asset("B.dmg", "macos-arm64", "arm64")],
      "2026-01-01T00:00:00Z",
    );

    expect(findLatestAsset([beta, stable], "macos")?.version).toBe("0.21.3");
  });

  it("returns null for an unknown slug instead of guessing", () => {
    const records = [
      release("0.21.3", [asset("A.dmg", "macos-arm64", "arm64")], "2026-01-01T00:00:00Z"),
    ];
    expect(findLatestAsset(records, "solaris")).toBeNull();
  });
});

describe("buildVersionManifestFromRecords", () => {
  it("fills the desktop slots the client contract expects", async () => {
    const records = [
      release(
        "0.21.2",
        [
          asset("Inkpoint_aarch64.dmg", "macos-arm64", "arm64"),
          asset("Inkpoint_x64.dmg", "macos-x64", "x64"),
          asset("Inkpoint_x64-setup.exe", "windows-x64", "x64"),
          asset("Inkpoint_amd64.AppImage", "linux-appimage", "x64"),
          asset("Inkpoint_aarch64.AppImage", "linux-appimage", "arm64"),
          asset("Inkpoint_amd64.deb", "linux-deb", "x64"),
          asset("Inkpoint_arm64.deb", "linux-deb", "arm64"),
        ],
        "2026-01-01T00:00:00Z",
      ),
    ];

    const manifest = await buildVersionManifestFromRecords("inkpoint", records, "https://dl.test");
    expect(manifest?.desktop?.version).toBe("0.21.2");
    expect(manifest?.desktop?.assets.macos_arm64?.fileName).toBe("Inkpoint_aarch64.dmg");
    expect(manifest?.desktop?.assets.macos_x64?.fileName).toBe("Inkpoint_x64.dmg");
    expect(manifest?.desktop?.assets.linux_appimage?.downloadUrl).toBe(
      "https://dl.test/inkpoint/desktop/linux/latest",
    );
    expect(manifest?.desktop?.assets.linux_appimage_arm64?.downloadUrl).toBe(
      "https://dl.test/inkpoint/desktop/linux-arm64/latest",
    );
    expect(manifest?.desktop?.assets.linux_deb_arm64?.fileName).toBe("Inkpoint_arm64.deb");
  });

  it("points both macOS slots at a universal build so Intel users are not left with a 404", async () => {
    const records = [
      release(
        "1.0.0",
        [asset("Inkpoint_universal.dmg", "macos-arm64", "universal")],
        "2026-01-01T00:00:00Z",
      ),
    ];

    const manifest = await buildVersionManifestFromRecords("inkpoint", records, "https://dl.test");
    expect(manifest?.desktop?.assets.macos_arm64?.fileName).toBe("Inkpoint_universal.dmg");
    expect(manifest?.desktop?.assets.macos_x64?.fileName).toBe("Inkpoint_universal.dmg");
  });

  it("returns null when the app has no records so callers can fall back", async () => {
    expect(await buildVersionManifestFromRecords("inkpoint", [], "https://dl.test")).toBeNull();
  });
});

describe("buildManifestFromRecords", () => {
  it("groups releases by category and flags the newest of each", async () => {
    const records = [
      release("0.21.2", [asset("A.dmg", "macos-arm64", "arm64")], "2026-01-02T00:00:00Z"),
      release("0.21.1", [asset("B.dmg", "macos-arm64", "arm64")], "2026-01-01T00:00:00Z"),
    ];

    const manifest = await buildManifestFromRecords("inkpoint", records, "https://dl.test");
    expect(manifest?.total).toBe(2);
    expect(manifest?.latestDesktopVersion).toBe("0.21.2");
    expect(manifest?.releases[0].isLatest).toBe(true);
    expect(manifest?.releases[1].isLatest).toBe(false);
    expect(manifest?.releases[0].assets[0].downloadUrl).toBe(
      "https://dl.test/inkpoint/desktop/0.21.2/A.dmg",
    );
  });
});

describe("record-driven manifest ignores stale fallback data", () => {
  it("end to end: draft → upload → publish → latest resolves the new object", async () => {
    const db = createTestD1();
    const bucket = createFakeR2();
    seedApp(db);

    const { release: draft } = await upsertDraft(db, {
      app: "inkpoint",
      version: "0.21.2",
      category: "desktop",
      channel: "stable",
      assets: [
        {
          fileName: "Inkpoint_0.21.2_aarch64.dmg",
          objectKey: "inkpoint/desktop/0.21.2/Inkpoint_0.21.2_aarch64.dmg",
          platform: "macos-arm64",
          arch: "arm64",
          contentType: "application/x-apple-diskimage",
          isPrimary: true,
        },
      ],
    });

    await uploadToFakeR2(bucket, "inkpoint/desktop/0.21.2/Inkpoint_0.21.2_aarch64.dmg", "binary");
    await completeRelease(db, bucket, "inkpoint", draft.id);

    const records = await listPublishedReleases(db, "inkpoint");
    expect(findLatestAsset(records, "macos")).toMatchObject({
      version: "0.21.2",
      objectKey: "inkpoint/desktop/0.21.2/Inkpoint_0.21.2_aarch64.dmg",
    });

    const manifest = await buildVersionManifestFromRecords("inkpoint", records, "https://dl.test");
    expect(manifest?.desktop?.assets.macos_arm64?.sha256).toBeUndefined();
    expect(manifest?.desktop?.assets.macos_arm64?.sizeBytes).toBe(6);
  });
});

describe("beta channel", () => {
  it("lists beta releases but never lets them take over latest", () => {
    const stable = release(
      "0.21.2",
      [asset("Stable.dmg", "macos-arm64", "arm64")],
      "2026-01-01T00:00:00Z",
    );
    const beta = {
      ...release("0.22.0", [asset("Beta.dmg", "macos-arm64", "arm64")], "2026-02-01T00:00:00Z"),
      channel: "beta" as const,
    };

    return buildManifestFromRecords("inkpoint", [beta, stable], "https://dl.test").then(
      (manifest) => {
        expect(manifest?.total).toBe(2);
        expect(manifest?.latestDesktopVersion).toBe("0.21.2");
        expect(manifest?.releases.find((r) => r.version === "0.22.0")?.isPrerelease).toBe(true);
        expect(manifest?.releases.find((r) => r.version === "0.22.0")?.isLatest).toBe(false);
        expect(manifest?.releases.find((r) => r.version === "0.21.2")?.isLatest).toBe(true);
      },
    );
  });
});

describe("macOS slot safety", () => {
  it("never points the Intel slot at an ARM-only build", async () => {
    const records = [
      release(
        "1.0.0",
        [asset("Inkpoint_aarch64.dmg", "macos-arm64", "arm64")],
        "2026-01-01T00:00:00Z",
      ),
    ];

    const manifest = await buildVersionManifestFromRecords("inkpoint", records, "https://dl.test");
    expect(manifest?.desktop?.assets.macos_arm64?.fileName).toBe("Inkpoint_aarch64.dmg");
    // 没有 x64 / universal 产物时宁可留空（客户端会看不到该架构的更新），也不发错包。
    expect(manifest?.desktop?.assets.macos_x64).toBeUndefined();
  });

  it("prefers a native arm64 build over universal for the Apple Silicon slot", async () => {
    const records = [
      release(
        "1.0.0",
        [
          asset("Inkpoint_universal.dmg", "macos-arm64", "universal"),
          asset("Inkpoint_aarch64.dmg", "macos-arm64", "arm64"),
        ],
        "2026-01-01T00:00:00Z",
      ),
    ];

    const manifest = await buildVersionManifestFromRecords("inkpoint", records, "https://dl.test");
    expect(manifest?.desktop?.assets.macos_arm64?.fileName).toBe("Inkpoint_aarch64.dmg");
    expect(manifest?.desktop?.assets.macos_x64?.fileName).toBe("Inkpoint_universal.dmg");
  });
});
