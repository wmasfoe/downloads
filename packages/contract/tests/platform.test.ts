import { describe, expect, it } from "vitest";
import {
  classifyAssetFile,
  desktopLatestSlug,
  getMimeType,
  isPrimaryDownloadAsset,
  isX64AssetName,
  platformLabel,
} from "../src/platform.ts";
import { buildObjectKey, routes } from "../src/routes.ts";

describe("classifyAssetFile", () => {
  it("treats aarch64 as arm64 (regression: aarch64 does not contain arm64)", () => {
    const result = classifyAssetFile("Inkpoint_0.21.2_aarch64.dmg");
    expect(result.platform).toBe("macos-arm64");
    expect(result.arch).toBe("arm64");
  });

  it("defaults an unmarked dmg to Apple Silicon", () => {
    expect(classifyAssetFile("Inkpoint.dmg")).toMatchObject({
      platform: "macos-arm64",
      arch: "none",
    });
  });

  it("detects Intel dmg by name marker", () => {
    expect(classifyAssetFile("Inkpoint_0.21.2_x64.dmg")).toMatchObject({
      platform: "macos-x64",
      arch: "x64",
    });
  });

  it("keeps AppImage and DEB in separate platform slots with arch split", () => {
    expect(classifyAssetFile("Inkpoint_0.21.2_amd64.AppImage")).toMatchObject({
      platform: "linux-appimage",
      arch: "x64",
      platformLabel: "Linux (x86_64) · AppImage",
    });
    expect(classifyAssetFile("Inkpoint_0.21.2_arm64.deb")).toMatchObject({
      platform: "linux-deb",
      arch: "arm64",
      platformLabel: "Linux (ARM64) · DEB",
    });
  });

  it("classifies windows installers by arch", () => {
    expect(classifyAssetFile("Inkpoint_0.21.2_x64-setup.exe").platform).toBe("windows-x64");
    expect(classifyAssetFile("Inkpoint_0.21.2_arm64-setup.exe").platform).toBe("windows-arm64");
  });

  it("routes mobile packages to their own category", () => {
    expect(classifyAssetFile("Inkpoint_0.2.1.apk")).toMatchObject({
      platform: "android",
      category: "android",
    });
    expect(classifyAssetFile("Inkpoint-0.2.1-unsigned.ipa")).toMatchObject({
      platform: "ios",
      category: "ios",
    });
  });

  it("treats tauri update artifacts as updater, not installers", () => {
    expect(classifyAssetFile("Inkpoint.app.tar.gz").platform).toBe("updater");
    expect(classifyAssetFile("Inkpoint.app.tar.gz.sig").platform).toBe("updater");
    expect(classifyAssetFile("updater.json").platform).toBe("other");
  });

  it("marks universal dmg explicitly", () => {
    expect(classifyAssetFile("Inkpoint_universal.dmg")).toMatchObject({
      arch: "universal",
      platformLabel: "macOS (Universal) · DMG",
    });
  });
});

describe("isX64AssetName", () => {
  it("never reports an arm64 name as x64", () => {
    expect(isX64AssetName("Inkpoint_aarch64.dmg")).toBe(false);
    expect(isX64AssetName("Inkpoint_x86_64.dmg")).toBe(true);
  });
});

describe("isPrimaryDownloadAsset", () => {
  it("hides signature, zsync and manifest sidecars from the download list", () => {
    expect(isPrimaryDownloadAsset("Inkpoint.app.tar.gz.sig")).toBe(false);
    expect(isPrimaryDownloadAsset("Inkpoint.AppImage.zsync")).toBe(false);
    expect(isPrimaryDownloadAsset("updater.json")).toBe(false);
    expect(isPrimaryDownloadAsset("Inkpoint.dmg")).toBe(true);
  });
});

describe("desktopLatestSlug", () => {
  it("maps platform and arch to the slug the worker routes on", () => {
    expect(desktopLatestSlug("macos-arm64", "arm64")).toBe("macos");
    expect(desktopLatestSlug("macos-x64", "x64")).toBe("macos-x64");
    expect(desktopLatestSlug("linux-appimage", "x64")).toBe("linux");
    expect(desktopLatestSlug("linux-appimage", "arm64")).toBe("linux-arm64");
    expect(desktopLatestSlug("linux-deb", "arm64")).toBe("linux-deb-arm64");
    expect(desktopLatestSlug("windows-x64", "x64")).toBe("windows");
  });

  it("falls back to the arch-less slug for unmarked artifacts", () => {
    expect(desktopLatestSlug("linux-deb", "none")).toBe("linux-deb");
  });

  it("returns undefined for platforms without a latest route", () => {
    expect(desktopLatestSlug("android", "none")).toBeUndefined();
    expect(desktopLatestSlug("updater", "none")).toBeUndefined();
  });
});

describe("path builders", () => {
  it("encodes user-controlled segments", () => {
    expect(routes.asset("ink point", "desktop", "0.21.2", "a b+c.dmg")).toBe(
      "/ink%20point/desktop/0.21.2/a%20b%2Bc.dmg",
    );
  });

  it("builds the object key used by uploads and downloads alike", () => {
    expect(buildObjectKey("inkpoint", "desktop", "0.21.2", "Inkpoint.dmg")).toBe(
      "inkpoint/desktop/0.21.2/Inkpoint.dmg",
    );
  });

  it("builds publish routes", () => {
    expect(routes.publishReleases("inkpoint")).toBe("/api/publish/inkpoint/releases");
    expect(routes.completeRelease("inkpoint", "rel_1")).toBe(
      "/api/publish/inkpoint/releases/rel_1/complete",
    );
  });
});

describe("getMimeType", () => {
  it("is case insensitive", () => {
    expect(getMimeType("Inkpoint_amd64.AppImage")).toBe("application/x-executable");
    expect(getMimeType("Inkpoint.dmg")).toBe("application/x-apple-diskimage");
    expect(getMimeType("unknown.bin")).toBe("application/octet-stream");
  });
});

describe("platformLabel", () => {
  it("keeps linux arch wording stable", () => {
    expect(platformLabel("linux-appimage", "arm64")).toBe("Linux (ARM64) · AppImage");
    expect(platformLabel("linux-appimage", "none")).toBe("Linux · AppImage");
  });
});
