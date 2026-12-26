import { createDownloadCenterReader } from "@inkpoint/downloads-client/read";

export async function loadDownloads(baseUrl, app) {
  const reader = createDownloadCenterReader({ baseUrl });
  const [version, releases] = await Promise.all([
    reader.getVersionManifest(app),
    reader.listReleases(app),
  ]);
  return { version, releases };
}
