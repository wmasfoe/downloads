import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDownloadCenter } from "../src/index.ts";
import { planPublish } from "../src/plan.ts";

let workDir: string;
let artifact: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "downloads-publish-plan-"));
  artifact = join(workDir, "compiled artifact");
  await writeFile(artifact, "fixture");
});

afterAll(async () => {
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

it.each([
  { names: ["app.ipa", "app.ipa.sig", "release-notes.txt"], category: "ios" },
  { names: ["app.apk", "app.apk.sig", "metadata.json"], category: "android" },
  { names: ["bundle.tar.gz", "bundle.sig"], category: "desktop" },
  {
    names: [
      "Inkpoint_aarch64.dmg",
      "Inkpoint_aarch64.app.tar.gz",
      "Inkpoint_aarch64.app.tar.gz.sig",
      "Inkpoint_x64-setup.exe",
      "Inkpoint_x64-setup.exe.sig",
      "Inkpoint_x64.AppImage",
      "Inkpoint_x64.AppImage.sig",
      "Inkpoint_x64.AppImage.zsync",
      "Inkpoint_amd64.deb",
      "Inkpoint_amd64.deb.sig",
      "updater.json",
      "install.sh",
      "install.ps1",
    ],
    category: "desktop",
  },
])("selects $category for a compatible batch ($names)", async ({ names, category }) => {
  await expect(
    planPublish({ files: names.map((fileName) => ({ path: artifact, fileName })) }),
  ).resolves.toMatchObject({ category });
});

it("accepts metadata overrides and uses a platform override for a generic filename", async () => {
  await expect(
    planPublish({
      files: [
        {
          path: artifact,
          fileName: "opaque.bin",
          platform: "ios",
          arch: "arm64",
          contentType: "application/custom",
        },
        { path: artifact, fileName: "bundle.tar.gz" },
      ],
    }),
  ).resolves.toMatchObject({
    category: "ios",
    files: [
      {
        asset: {
          fileName: "opaque.bin",
          platform: "ios",
          arch: "arm64",
          contentType: "application/custom",
        },
      },
      { asset: { fileName: "bundle.tar.gz" } },
    ],
  });
});

it("rejects a cross-category platform override before hashing or registering", async () => {
  const center = createDownloadCenter({
    baseUrl: "http://unused.test",
    token: "dct_fixture",
    fetch: () => {
      throw new Error("unexpected request");
    },
  });
  await expect(
    center.publish({
      app: "fieldnotes",
      version: "1.2.3",
      files: [{ path: artifact, fileName: "mislabelled.apk", platform: "ios" }],
      onProgress: () => {
        throw new Error("unexpected hashing");
      },
    }),
  ).rejects.toThrow("mislabelled.apk indicates android, but platform ios indicates ios");
});

it("rejects a mobile batch that includes a desktop updater pointer", async () => {
  await expect(
    planPublish({
      files: [
        { path: artifact, fileName: "installer.apk" },
        { path: artifact, fileName: "updater.json" },
      ],
    }),
  ).rejects.toThrow("mixed release categories (android, desktop)");
});
