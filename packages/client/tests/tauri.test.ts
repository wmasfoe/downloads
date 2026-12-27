import { expect, it } from "vitest";
import { createTauriManifest, type TauriManifestOptions } from "../src/tauri.ts";

const mac = {
  fileName: "Other App + #1.app.tar.gz",
  signature: "fixture-signature-1\n",
  platforms: ["darwin-aarch64", "darwin-x86_64"],
};
const linux = {
  fileName: "Other App.AppImage",
  signature: "fixture-signature-2",
  platforms: ["linux-x86_64", "linux-x86_64-appimage"],
};
const windows = {
  fileName: "Other App Setup.exe",
  signature: "fixture-signature-3",
  platforms: ["windows-x86_64"],
};
const options: TauriManifestOptions = {
  app: "other-app",
  baseUrl: "https://downloads.example.test/",
  version: "1.2.3-beta.1",
  artifacts: [mac, linux, windows],
};

it("creates a static manifest with versioned URLs and preserves signatures for target aliases", () => {
  const manifest = createTauriManifest({
    ...options,
    notes: "Fixed the export menu.",
    publishedAt: new Date("2026-02-10T12:34:56Z"),
  });
  const base = "https://downloads.example.test/other-app/desktop/1.2.3-beta.1";
  const macEntry = { url: `${base}/Other%20App%20%2B%20%231.app.tar.gz`, signature: mac.signature };
  const linuxEntry = { url: `${base}/Other%20App.AppImage`, signature: linux.signature };
  expect(manifest).toEqual({
    version: options.version,
    notes: "Fixed the export menu.",
    pub_date: "2026-02-10T12:34:56.000Z",
    platforms: {
      "darwin-aarch64": macEntry,
      "darwin-x86_64": macEntry,
      "linux-x86_64": linuxEntry,
      "linux-x86_64-appimage": linuxEntry,
      "windows-x86_64": { url: `${base}/Other%20App%20Setup.exe`, signature: windows.signature },
    },
  });
});

it("keeps a configured base path, percent-encodes build metadata, and omits optional fields", () => {
  expect(
    createTauriManifest({
      ...options,
      app: "another-app",
      baseUrl: "https://downloads.example.test/prefix/",
      version: "1.2.3+build.1",
      artifacts: [windows],
    }),
  ).toEqual({
    version: "1.2.3+build.1",
    platforms: {
      "windows-x86_64": {
        url: "https://downloads.example.test/prefix/another-app/desktop/1.2.3%2Bbuild.1/Other%20App%20Setup.exe",
        signature: windows.signature,
      },
    },
  });
});

it.each<[Partial<TauriManifestOptions>, string]>([
  [{ app: "../other" }, "invalid Downloads app id"],
  [{ baseUrl: "file:///tmp/releases" }, "public HTTP(S) base URL"],
  [{ baseUrl: "https://user:password@example.test" }, "public HTTP(S) base URL"],
  [{ baseUrl: "https://example.test/?signature=fixture" }, "public HTTP(S) base URL"],
  [{ version: "latest" }, "must be a SemVer"],
  [{ version: "1.2.3-beta.01" }, "must be a SemVer"],
  [{ artifacts: [] }, "at least one signed artifact"],
  [{ artifacts: [{ ...mac, fileName: "../payload" }] }, "plain Downloads file name"],
  [{ artifacts: [{ ...mac, signature: "\n" }] }, "requires a signature"],
  [{ artifacts: [{ ...mac, platforms: [] }] }, "requires at least one platform"],
  [{ artifacts: [{ ...mac, platforms: ["windows x86_64"] }] }, "invalid Tauri platform key"],
  [{ artifacts: [mac, { ...mac, platforms: ["extra-alias"] }] }, "duplicate Tauri artifact"],
  [{ artifacts: [mac, { ...linux, platforms: ["darwin-aarch64"] }] }, "duplicate Tauri platform"],
])("rejects malformed input (%j)", (overrides, error) => {
  expect(() => createTauriManifest({ ...options, ...overrides })).toThrow(error);
});
