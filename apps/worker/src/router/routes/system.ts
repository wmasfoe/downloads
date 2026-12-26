/**
 * @file system.ts
 * @description 系统路由：缓存清理端点与首页（HTML 目录 / 网关描述）。
 *
 * 自 handleRequest 按路由族整体平移（行为不变）；返回 `undefined` 表示未命中，交由下一族处理。
 */

import type { RouterContext } from "../context.ts";
import { renderAppIndexHtml } from "../../portal.ts";
import { getDb, LEGACY_APP_ID, listApps } from "../../records/apps.ts";
import { clearReleaseCache } from "../../distribution/github-releases.ts";
import { SUPPORTED_APPS } from "../config.ts";
import { defaultPurgeUrls, distributionOrigins, purgeEdgeCache } from "../purge.ts";

/**
 * 首页目录的应用列表：以注册表为准，注册表缺失或为空时退回内置常量。
 * Worker 的 HTML 目录页只是给直接访问 `download.<domain>` 的人一个入口，
 * 多应用以后由注册表驱动，不必再改代码。
 */
async function listIndexApps(
  env: RouterContext["env"],
): Promise<Array<{ name: string; title: string; description?: string }>> {
  const db = getDb(env);
  if (!db) return SUPPORTED_APPS;
  try {
    const apps = await listApps(db);
    const registered = apps.map((app) => ({
      name: app.id,
      title: app.displayName,
      description: app.homepageUrl,
    }));
    return registered.some((app) => app.name === LEGACY_APP_ID)
      ? registered
      : [...SUPPORTED_APPS, ...registered];
  } catch {
    return SUPPORTED_APPS;
  }
}

export async function handleSystemRoutes(context: RouterContext): Promise<Response | undefined> {
  const { request, url, path, defaultApp, env, cache, respond, githubRepo } = context;

  // 1.0 缓存清理端点: POST /api/purge-cache
  if (path === "/api/purge-cache") {
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "Method Not Allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      });
    }

    const authHeader = request.headers.get("Authorization");
    const tokenHeader = request.headers.get("X-Purge-Token");
    const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
    const token = tokenHeader || bearer || url.searchParams.get("token");
    if (!env.PURGE_TOKEN || token !== env.PURGE_TOKEN) {
      return respond(Response.json({ error: "Unauthorized" }, { status: 401 }));
    }

    let purgeUrls: string[] = [];
    try {
      const body = (await request.json().catch(() => ({}))) as { urls?: string[] };
      if (Array.isArray(body.urls) && body.urls.length > 0) {
        purgeUrls = body.urls;
      }
    } catch {
      // ignore
    }

    if (purgeUrls.length === 0) {
      purgeUrls = defaultPurgeUrls(url.origin, LEGACY_APP_ID, defaultApp);
    } else {
      const origins = distributionOrigins(url.origin);
      purgeUrls = purgeUrls.flatMap((value) => {
        try {
          const target = new URL(value);
          if (!origins.has(target.origin) || target.username || target.password) return [];
          return [...origins].map((origin) => `${origin}${target.pathname}${target.search}`);
        } catch {
          return [];
        }
      });
    }

    clearReleaseCache();
    const purged = await purgeEdgeCache(cache, purgeUrls);

    return respond(
      new Response(
        JSON.stringify({
          success: true,
          message: "Cache purged successfully",
          purgedCount: purged.length,
          purgedUrls: purged,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
        },
      ),
    );
  }

  // 1. 首页路由：浏览器访问返回应用目录索引 (Index of /)，CLI / API 访问返回网关路由描述
  if (path === "/") {
    const accept = request.headers.get("Accept") || "";
    if (accept.includes("text/html")) {
      const html = renderAppIndexHtml(await listIndexApps(env), url.origin);
      return respond(
        new Response(html, {
          headers: {
            "Content-Type": "text/html; charset=utf-8",
          },
        }),
      );
    }

    return respond(
      new Response(
        JSON.stringify(
          {
            name: "Inkpoint Global Distribution Gateway",
            description:
              "Cloudflare Worker & R2 Edge Distribution for Inkpoint and Multi-App Ecosystem",
            repo: githubRepo,
            routes: {
              appIndex: "/",
              appReleases: "/:app/",
              versionFiles: "/:app/:version/",
              versionDownload: "/:app/:version/:filename",
              releasesPortal: "/releases",
              releasesApi: "/api/:app/releases",
              versionManifest: "/api/:app/version.json",
              desktopUpdater: "/:app/desktop/updater.json",
              desktopLatest: "/:app/desktop/:platform/latest",
              androidLatest: "/:app/android/latest",
              iosLatest: "/:app/ios/latest",
              githubMirror: "/gh/:org/:repo/releases/download/:tag/:filename",
            },
            supportedPlatforms: [
              "macos",
              "macos-x64",
              "windows",
              "windows-arm64",
              "linux",
              "linux-arm64",
              "linux-deb",
              "linux-deb-arm64",
              "android",
            ],
          },
          null,
          2,
        ),
        {
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          },
        },
      ),
    );
  }

  return undefined;
}
