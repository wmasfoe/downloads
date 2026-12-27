import { createHash } from "node:crypto";
import { routes } from "@jiaqili/downloads-contract";

export const OLD = "https://download.jiaqi.im";
export const NEW = "https://downloads.jiaqi.im";
export const APP = "inkpoint";
export const ADMIN = "fixture-admin-secret";
export const RELEASES = routes.publishReleases(APP);
export const BASELINES = `/api/admin/apps/${APP}/desktop-baselines`;
export const LEGACY = "9.0.0";
export const CURRENT = "10.0.0";
export const DMG = "Inkpoint_aarch64.dmg";
export const MAC = "Inkpoint_aarch64.app.tar.gz";
export const HISTORICAL_MAC = "Inkpoint.app.tar.gz";
export const WINDOWS = "Inkpoint_x64-setup.exe";
export const APPIMAGE_X64 = "Inkpoint_amd64.AppImage";
export const APPIMAGE_ARM = "Inkpoint_aarch64.AppImage";
export const DEB_X64 = "Inkpoint_amd64.deb";
export const DEB_ARM = "Inkpoint_aarch64.deb";

export function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function assetUrl(version: string, file: string, origin = OLD) {
  return origin + routes.asset(APP, "desktop", version, file);
}

export function suite(version = CURRENT, mac = MAC, windowsArm64 = false) {
  const files = new Map<string, string>();
  const platforms: Record<string, { url: string; signature: string }> = {};
  const armInstaller = "Inkpoint_arm64-setup.exe";
  const targets: [string, string[]][] = [
    [mac, ["darwin-aarch64", "darwin-aarch64-app"]],
    [WINDOWS, ["windows-x86_64", "windows-x86_64-nsis"]],
    [APPIMAGE_X64, ["linux-x86_64", "linux-x86_64-appimage"]],
    [APPIMAGE_ARM, ["linux-aarch64", "linux-aarch64-appimage"]],
    [DEB_X64, ["linux-x86_64-deb"]],
    [DEB_ARM, ["linux-aarch64-deb"]],
  ];
  if (windowsArm64) targets.push([armInstaller, ["windows-aarch64", "windows-aarch64-nsis"]]);
  for (const [file, keys] of targets) {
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
      `$WinArm64Url = '${windowsArm64 ? assetUrl(version, armInstaller) : ""}'`,
      `$WinArm64Sha256 = '${windowsArm64 ? sha256(files.get(armInstaller)!) : ""}'`,
    ].join("\r\n"),
  );
  return files;
}

export function releaseBody(version: string, files: Map<string, string>, hashes = false) {
  return {
    version,
    assets: [...files].map(([fileName, body]) => ({
      fileName,
      ...(hashes ? { sha256: sha256(body) } : {}),
    })),
  };
}
