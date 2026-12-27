import {
  CATALOG_PATH,
  COMPLETE_PATH,
  LEGACY_ORIGIN,
  PREFLIGHT_PATH,
  PRIMARY_ORIGIN,
  RELEASES_PATH,
  UPDATER_PATH,
} from "../../worker/src/desktop-publish-paths.ts";
import {
  RequestError,
  isObject,
  parsePreflight,
  parseRegistration,
  readMetadata,
  readText,
  requireEmptyBody,
} from "./requests.ts";

const DESKTOP_PREFLIGHT_PATH = "/api/publish/inkpoint/desktop-preflight";
const MAX_PUBLIC_JSON_BYTES = 4 * 1024 * 1024;
const MAX_STATUS_JSON_BYTES = 16 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };

class UpstreamError extends Error {}

function errorResponse(
  status: number,
  error: string,
  code: string,
  headers?: Record<string, string>,
) {
  return Response.json({ error, code }, { status, headers: { ...headers, ...NO_STORE } });
}

function boundRequest(
  downloads: Env["DOWNLOADS"],
  url: string | URL,
  method: "GET" | "HEAD" | "POST",
  authorization?: string,
  body?: unknown,
) {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (method !== "HEAD") headers.set("Accept", "application/json");
  if (authorization) headers.set("Authorization", authorization);
  const init: RequestInit = { method, headers, redirect: "manual" };
  if (method === "POST" && body !== undefined) {
    headers.set("Content-Type", "application/json");
    init.body = JSON.stringify(body);
  }
  return downloads.fetch(new Request(url, init));
}

function isJson(response: Response): boolean {
  return (
    response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase() ===
    "application/json"
  );
}

async function readObject(response: Response, limit: number, error: string) {
  try {
    if (response.status === 200 && !response.redirected && isJson(response)) {
      const body: unknown = JSON.parse(await readText(response, limit));
      if (isObject(body)) return body;
    }
  } catch {
    throw new UpstreamError(error);
  }
  await response.body?.cancel();
  throw new UpstreamError(error);
}

async function publishResult(response: Response, success: number[]) {
  if (
    !response.redirected &&
    success.includes(response.status) &&
    isJson(response) &&
    response.body
  ) {
    return new Response(response.body, {
      status: response.status,
      headers: { ...NO_STORE, "Content-Type": "application/json" },
    });
  }

  if (response.status >= 400 && response.status < 500 && isJson(response)) {
    try {
      const body: unknown = JSON.parse(await readText(response, MAX_STATUS_JSON_BYTES));
      if (isObject(body) && typeof body.error === "string" && typeof body.code === "string") {
        return errorResponse(response.status, body.error, body.code);
      }
    } catch {
      // A usable status is still available when upstream returned an invalid error body.
    }
  }

  await response.body?.cancel().catch(() => undefined);
  if (response.status >= 400 && response.status < 600) {
    const code = response.status >= 500 ? "upstream_error" : "invalid_request";
    return errorResponse(response.status, "downloads request failed", code);
  }
  throw new UpstreamError("unexpected downloads response");
}

async function desktopPreflight(
  request: Request,
  downloads: Env["DOWNLOADS"],
  authorization: string,
) {
  const { version, channel, probes } = parsePreflight(await readMetadata(request));
  const check = new URL(PREFLIGHT_PATH, PRIMARY_ORIGIN);
  check.search = new URLSearchParams({ category: "desktop", version, channel }).toString();
  const checked = await boundRequest(downloads, check, "GET", authorization);
  if (checked.status !== 200) return publishResult(checked, []);

  const state = await readObject(
    checked,
    MAX_STATUS_JSON_BYTES,
    "invalid downloads preflight response",
  );
  if (
    state.app !== "inkpoint" ||
    state.category !== "desktop" ||
    state.version !== version ||
    state.channel !== channel ||
    (state.state !== "available" && state.state !== "draft")
  ) {
    throw new UpstreamError("invalid downloads preflight response");
  }

  const [catalog, legacyCatalog, updater, results] = await Promise.all([
    boundRequest(downloads, PRIMARY_ORIGIN + CATALOG_PATH, "GET").then((response) =>
      readObject(response, MAX_PUBLIC_JSON_BYTES, "could not read downloads release catalog"),
    ),
    boundRequest(downloads, LEGACY_ORIGIN + CATALOG_PATH, "GET").then((response) =>
      readObject(response, MAX_PUBLIC_JSON_BYTES, "could not read legacy release catalog"),
    ),
    boundRequest(downloads, LEGACY_ORIGIN + UPDATER_PATH, "GET").then((response) =>
      readObject(response, MAX_PUBLIC_JSON_BYTES, "could not read legacy updater"),
    ),
    Promise.all(
      probes.map(async (name) => {
        const url = `${LEGACY_ORIGIN}/inkpoint/desktop/${encodeURIComponent(version)}/${encodeURIComponent(name)}`;
        const response = await boundRequest(downloads, url, "HEAD");
        await response.body?.cancel();
        if (!response.redirected && response.status === 200) return name;
        if (!response.redirected && response.status === 404) return null;
        throw new UpstreamError("could not check legacy desktop file");
      }),
    ),
  ]);

  return Response.json(
    {
      app: state.app,
      category: state.category,
      version: state.version,
      channel: state.channel,
      state: state.state,
      catalog,
      legacyCatalog,
      updater,
      visibleFiles: results.filter((name) => name !== null),
    },
    { headers: NO_STORE },
  );
}

export default {
  async fetch(request, env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (
      request.url.includes("?") ||
      (pathname !== DESKTOP_PREFLIGHT_PATH &&
        pathname !== RELEASES_PATH &&
        !COMPLETE_PATH.test(pathname))
    ) {
      return errorResponse(404, "route not found", "not_found");
    }
    if (request.method !== "POST") {
      return errorResponse(405, "method not allowed", "invalid_request", { Allow: "POST" });
    }
    const authorization = request.headers.get("Authorization");
    if (!authorization || !/^Bearer [A-Za-z0-9._~+/-]+=*$/iu.test(authorization)) {
      return errorResponse(401, "Bearer publish token is required", "unauthorized");
    }
    if (!env.DOWNLOADS) {
      return errorResponse(503, "downloads binding unavailable", "upstream_error");
    }

    try {
      if (pathname === DESKTOP_PREFLIGHT_PATH) {
        return await desktopPreflight(request, env.DOWNLOADS, authorization);
      }
      const url = PRIMARY_ORIGIN + pathname;
      if (pathname === RELEASES_PATH) {
        const body = parseRegistration(await readMetadata(request));
        const response = await boundRequest(env.DOWNLOADS, url, "POST", authorization, body);
        return await publishResult(response, [200, 201]);
      }
      await requireEmptyBody(request);
      const response = await boundRequest(env.DOWNLOADS, url, "POST", authorization);
      return await publishResult(response, [200]);
    } catch (error) {
      if (error instanceof RequestError) {
        return errorResponse(error.status, error.message, "invalid_request");
      }
      return errorResponse(
        502,
        error instanceof UpstreamError ? error.message : "downloads service unavailable",
        "upstream_error",
      );
    }
  },
} satisfies ExportedHandler<Env>;
