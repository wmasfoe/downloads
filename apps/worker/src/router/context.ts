import { inferDownloadEvent, recordDownload } from "../analytics.ts";
import { getApp, getDb, isPublicAppId, knownAppIds, LEGACY_APP_ID } from "../records/apps.ts";
import type { Env } from "../types.ts";
import { getEdgeCache } from "./purge.ts";

const LEGACY_CATALOG_CACHE = "public, max-age=60, s-maxage=600, stale-while-revalidate=86400";

export interface RouterContext {
  readonly request: Request;
  readonly env: Env;
  readonly ctx?: ExecutionContext;
  readonly url: URL;
  readonly path: string;
  readonly defaultApp: string;
  readonly githubRepo: string;
  readonly cache: Cache | null;
  respond(response: Response): Response;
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
      decoded.includes("/") ||
      decoded.includes("\\") ||
      Array.from(decoded).some((character) => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
      })
    ) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function createRouterContext(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): RouterContext {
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

  function respond(response: Response): Response {
    const headers = new Headers(response.headers);
    if (!headers.has("Access-Control-Allow-Origin"))
      headers.set("Access-Control-Allow-Origin", "*");
    const legacyCatalog =
      !db &&
      response.ok &&
      (headers.get("Content-Type")?.startsWith("text/html") ||
        path.startsWith(`/api/${LEGACY_APP_ID}/`));
    headers.set("Cache-Control", legacyCatalog && !isDevHost ? LEGACY_CATALOG_CACHE : "no-store");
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
    request,
    env,
    ctx,
    url,
    path,
    defaultApp,
    githubRepo,
    cache: getEdgeCache(),
    respond,
    readApp,
    trackDownload,
  };
}
