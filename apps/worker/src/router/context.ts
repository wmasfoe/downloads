import { inferDownloadEvent, recordDownload } from "../analytics.ts";
import { getApp, getDb, isPublicAppId, knownAppIds, LEGACY_APP_ID } from "../records/apps.ts";
import type { Env } from "../types.ts";
import { getEdgeCache } from "./purge.ts";

export interface RouterContext {
  readonly request: Request;
  readonly env: Env;
  readonly ctx?: ExecutionContext;
  readonly url: URL;
  readonly path: string;
  readonly defaultApp: string;
  readonly githubRepo: string;
  readonly cache: Cache | null;
  readonly isDevHost: boolean;
  respond(response: Response, isStatic?: boolean): Response;
  readApp(app: string, read: () => Promise<Response>): Promise<Response>;
  trackDownload(app: string, version: string, fileName: string): void;
}

export function readError(error: string, status = 404): Response {
  return Response.json({ error }, { status });
}

export function decodePathSegment(segment: string): string | null {
  try {
    const decoded = decodeURIComponent(segment);
    if (
      !decoded.trim() ||
      decoded === "." ||
      decoded === ".." ||
      /[/\\\u0000-\u001f\u007f]/.test(decoded)
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export async function createRouterContext(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<{ context: RouterContext; cachedResponse: Response | null }> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const defaultApp = env.DEFAULT_APP || LEGACY_APP_ID;
  const githubRepo = env.GITHUB_REPO || "wmasfoe/md-editor";
  const isDevHost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  const db = getDb(env);

  function trackDownload(app: string, version: string, fileName: string): void {
    if (!ctx || request.method !== "GET" || /\.(sig|sha256|json)$/i.test(fileName)) return;
    ctx.waitUntil(
      (async () => {
        if (app !== LEGACY_APP_ID && !(await knownAppIds(db)).has(app)) return;
        await recordDownload(
          ctx,
          env,
          request,
          inferDownloadEvent(request, app, version, fileName),
        );
      })().catch(() => undefined),
    );
  }

  function respond(response: Response, isStatic = false): Response {
    const headers = new Headers(response.headers);
    if (!headers.has("Access-Control-Allow-Origin"))
      headers.set("Access-Control-Allow-Origin", "*");
    if (!isStatic || isDevHost) {
      headers.set("Cache-Control", "no-store");
    } else if (!headers.has("Cache-Control")) {
      headers.set("Cache-Control", "public, max-age=2592000, s-maxage=31536000, immutable");
    }
    return new Response(request.method === "HEAD" ? null : response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  async function readApp(app: string, read: () => Promise<Response>): Promise<Response> {
    if (!isPublicAppId(app)) return respond(readError("Application not found"));
    try {
      if (app !== LEGACY_APP_ID && (!db || !(await getApp(db, app)))) {
        return respond(readError("Application not found"));
      }
      return respond(await read());
    } catch {
      return respond(readError("Download catalog unavailable", 503));
    }
  }

  // Public downloads must check release state on every request, including version URLs.
  // This also bypasses stale Cache API entries written by previous Worker versions.
  return {
    context: {
      request,
      env,
      ctx,
      url,
      path,
      defaultApp,
      githubRepo,
      cache: getEdgeCache(),
      isDevHost,
      respond,
      readApp,
      trackDownload,
    },
    cachedResponse: null,
  };
}
