/**
 * @file refresh-fallback.mjs
 * @description 用线上清单刷新 Worker 内置的兜底快照 `src/fallback-releases.json`。
 *
 * 兜底快照只在记录库与历史链路同时不可用时才会被读到（D1 故障、迁移未跑）。
 * 它天然会变旧，因此不参与发版流程，由维护者在需要时手动刷新：
 *
 *   node scripts/refresh-fallback.mjs --app inkpoint
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WORKER_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEFAULT_OUT = path.join(WORKER_ROOT, "src", "fallback-releases.json");

export function parseArgs(argv) {
  const args = { app: "inkpoint", url: "https://download.jiaqi.im", out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${key}`);
      return value;
    };
    if (key === "--app") args.app = next();
    else if (key === "--url") args.url = next().replace(/\/+$/, "");
    else if (key === "--out") args.out = path.resolve(next());
    else throw new Error(`unknown argument: ${key}`);
  }
  return args;
}

/** 只保留清单里对兜底有意义的字段，避免把整份 API 响应（含体积很大的字段）固化进仓库。 */
export function slimManifest(manifest) {
  return {
    app: manifest.app,
    updatedAt: manifest.updatedAt,
    total: Array.isArray(manifest.releases) ? manifest.releases.length : 0,
    latestVersion: manifest.latestVersion,
    latestDesktopVersion: manifest.latestDesktopVersion,
    latestAndroidVersion: manifest.latestAndroidVersion,
    latestIosVersion: manifest.latestIosVersion,
    releases: (manifest.releases ?? []).map((release) => ({
      version: release.version,
      tagName: release.tagName,
      publishedAt: release.publishedAt,
      isLatest: release.isLatest,
      isPrerelease: release.isPrerelease,
      releaseNotesUrl: release.releaseNotesUrl,
      category: release.category,
      assets: (release.assets ?? []).map((asset) => ({
        platform: asset.platform,
        platformLabel: asset.platformLabel,
        fileName: asset.fileName,
        downloadUrl: asset.downloadUrl,
        sizeBytes: asset.sizeBytes,
        formattedSize: asset.formattedSize,
        isR2Cached: asset.isR2Cached,
      })),
    })),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const endpoint = `${args.url}/api/${args.app}/releases`;

  const response = await fetch(endpoint, { headers: { Accept: "application/json" } });
  if (!response.ok) {
    throw new Error(`${endpoint} returned ${response.status}`);
  }

  const manifest = await response.json();
  if (!Array.isArray(manifest.releases) || manifest.releases.length === 0) {
    throw new Error(`${endpoint} returned no releases; refusing to overwrite the snapshot`);
  }

  fs.writeFileSync(args.out, `${JSON.stringify(slimManifest(manifest), null, 2)}\n`);
  console.log(`wrote ${manifest.releases.length} releases to ${args.out}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
