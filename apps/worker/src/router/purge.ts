/**
 * @file purge.ts
 * @description 边缘缓存清理：默认 URL 清单与批量删除。
 *
 * 发布流程与运维端点共用同一套清单，避免「发版脚本清了 A、手工端点清了 B」导致
 * 下载页与服务端清单出现两个不同版本的窗口期。
 */

/** 某应用发布后需要失效的地址（HTML 目录页 + 清单 API + updater 清单）。 */
export function defaultPurgeUrls(origin: string, app: string): string[] {
  const base = origin.replace(/\/+$/, "");
  const urls = [
    `${base}/`,
    `${base}/${app}/`,
    `${base}/${app}`,
    `${base}/${app}/desktop/`,
    `${base}/${app}/desktop`,
    `${base}/${app}/android/`,
    `${base}/${app}/android`,
    `${base}/${app}/ios/`,
    `${base}/${app}/ios`,
    `${base}/releases`,
    `${base}/releases/desktop`,
    `${base}/releases/android`,
    `${base}/api/${app}/version.json`,
    `${base}/api/${app}/releases`,
    `${base}/api/${app}/releases.json`,
    `${base}/api/${app}/desktop/releases`,
    `${base}/api/${app}/android/releases`,
    `${base}/${app}/desktop/updater.json`,
  ];
  return urls;
}

/** 逐个删除缓存条目（Cache API 没有批量接口），返回成功清掉的地址。 */
export async function purgeEdgeCache(cache: Cache | null, urls: string[]): Promise<string[]> {
  if (!cache) return [];
  const purged: string[] = [];
  for (const purgeUrl of urls) {
    try {
      await cache.delete(new Request(purgeUrl, { method: "GET" }));
      await cache.delete(new Request(purgeUrl, { method: "HEAD" }));
      purged.push(purgeUrl);
    } catch {
      // 单条失败不影响其余地址：缓存本来就会自然过期。
    }
  }
  return purged;
}
