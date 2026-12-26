import { stat } from "node:fs/promises";
import { basename } from "node:path";
import {
  classifyAssetFile,
  getMimeType,
  platformLabel,
  type PublishAssetRequest,
  type ReleaseCategory,
  type ReleasePlatform,
} from "@inkpoint/downloads-contract";
import { DownloadCenterError } from "./http.ts";
import type { PublishOptions } from "./index.ts";

function invalidRequest(message: string): never {
  throw new DownloadCenterError(message, { code: "invalid_request" });
}

function platformCategory(platform: ReleasePlatform): ReleaseCategory | undefined {
  if (platform === "other" || platform === "updater") return undefined;
  return platform === "android" || platform === "ios" ? platform : "desktop";
}

function fileCategory(fileName: string, platform: ReleasePlatform): ReleaseCategory | undefined {
  const lower = fileName.toLowerCase();
  const base = lower.replace(/\.(?:sig|zsync)$/, "");
  if (
    ["updater.json", "install.sh", "install.ps1"].includes(base) ||
    /(?:\.app\.tar\.gz|\.(?:nsis|msi)\.zip)$/.test(base)
  ) {
    return "desktop";
  }
  return platformCategory(base === lower ? platform : classifyAssetFile(base).platform);
}

export async function planPublish({
  files,
  category,
  channel,
  concurrency,
}: Pick<PublishOptions, "files" | "category" | "channel" | "concurrency">) {
  if (!files.length) invalidRequest("publish requires at least one file");
  if (category !== undefined && !["desktop", "android", "ios"].includes(category)) {
    invalidRequest("category must be one of desktop, android, ios");
  }
  if (channel !== undefined && !["stable", "beta"].includes(channel)) {
    invalidRequest("channel must be one of stable, beta");
  }
  if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
    invalidRequest("concurrency must be a positive integer");
  }

  const seen = new Set<string>();
  const categories = new Set<ReleaseCategory>();
  const plannedFiles = files.map((file) => {
    const fileName = file.fileName ?? basename(file.path);
    if (seen.has(fileName)) invalidRequest(`duplicate file name in publish request: ${fileName}`);
    seen.add(fileName);

    const inferred = classifyAssetFile(fileName);
    const namedCategory = fileCategory(fileName, inferred.platform);
    const declaredCategory = file.platform && platformCategory(file.platform);
    if (namedCategory && declaredCategory && namedCategory !== declaredCategory) {
      invalidRequest(
        `${fileName} indicates ${namedCategory}, but platform ${file.platform} indicates ${declaredCategory}`,
      );
    }
    const detectedCategory = namedCategory ?? declaredCategory;
    if (detectedCategory) categories.add(detectedCategory);

    const platform = file.platform ?? inferred.platform;
    const arch = file.arch ?? inferred.arch;
    const asset = {
      fileName,
      platform,
      arch,
      contentType: file.contentType ?? getMimeType(fileName),
      sha256: file.sha256,
    } satisfies PublishAssetRequest;
    return {
      path: file.path,
      asset,
      label: file.platform || file.arch ? platformLabel(platform, arch) : inferred.platformLabel,
    };
  });

  if (categories.size > 1) {
    invalidRequest(
      `mixed release categories (${[...categories].join(", ")}); publish each category separately`,
    );
  }
  const [detectedCategory] = categories;
  if (category && detectedCategory && category !== detectedCategory) {
    invalidRequest(`category ${category} conflicts with ${detectedCategory} artifacts`);
  }
  for (const { path } of plannedFiles) {
    if (!(await stat(path)).isFile()) invalidRequest(`not a regular file: ${path}`);
  }
  return { category: category ?? detectedCategory ?? "desktop", files: plannedFiles };
}
