import { WorkerEntrypoint } from "cloudflare:workers";
import {
  CATALOG_PATH,
  COMPLETE_PATH,
  LEGACY_ORIGIN,
  PREFLIGHT_PATH,
  PRIMARY_ORIGIN,
  PROBE_PATH,
  RELEASES_PATH,
  UPDATER_PATH,
  isAssetFileName,
  isDesktopVersion,
} from "./desktop-publish-paths.ts";
import { handleRequest } from "./router.ts";
import { createRouterContext, decodePathSegment } from "./router/context.ts";
import { handlePublishRoutes } from "./router/routes/publish.ts";
import type { Env } from "./types.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await handleRequest(request, env, ctx);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return new Response(
        JSON.stringify({
          error: "Unhandled Edge Exception",
          message,
        }),
        {
          status: 500,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          },
        },
      );
    }
  },
};

/** Only callers with a binding to this named entrypoint can invoke the restricted publish API. */
export class DesktopPublish extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { origin, pathname, searchParams } = url;
    const { method } = request;
    const hasQuery = request.url.includes("?");
    if (
      origin === PRIMARY_ORIGIN &&
      ((!hasQuery &&
        method === "POST" &&
        (pathname === RELEASES_PATH || COMPLETE_PATH.test(pathname))) ||
        (method === "GET" &&
          pathname === PREFLIGHT_PATH &&
          searchParams.getAll("category").length === 1 &&
          searchParams.get("category") === "desktop"))
    ) {
      const context = createRouterContext(request, this.env, this.ctx);
      const response = await handlePublishRoutes(context, "desktop");
      if (response) return response;
    }

    const probe = origin === LEGACY_ORIGIN && method === "HEAD" && PROBE_PATH.exec(pathname);
    if (
      !hasQuery &&
      ((method === "GET" &&
        ((pathname === CATALOG_PATH && (origin === PRIMARY_ORIGIN || origin === LEGACY_ORIGIN)) ||
          (pathname === UPDATER_PATH && origin === LEGACY_ORIGIN))) ||
        (probe &&
          isDesktopVersion(decodePathSegment(probe[1])) &&
          isAssetFileName(decodePathSegment(probe[2]))))
    ) {
      // Preserve the public router's hostname semantics without making a network request.
      return handleRequest(new Request(url, { method, redirect: "manual" }), this.env, this.ctx);
    }

    return Response.json(
      { error: "Route not found", code: "not_found" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }
}
