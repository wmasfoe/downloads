import { WorkerEntrypoint } from "cloudflare:workers";

function json(data: unknown, status = 200, headers?: HeadersInit) {
  return Response.json(data, { status, headers });
}

export class DesktopPublish extends WorkerEntrypoint {
  async fetch(request: Request): Promise<Response> {
    const { pathname, origin, searchParams } = new URL(request.url);
    for (const header of ["Cookie", "Origin", "X-Publish-Override", "Range"]) {
      if (request.headers.has(header)) throw new Error("unexpected forwarded request header");
    }

    if (pathname === "/api/publish/inkpoint/preflight") {
      if (request.method !== "GET" || origin !== "https://downloads.jiaqi.im") {
        throw new Error("unexpected preflight destination");
      }
      if (request.headers.get("Authorization") !== "Bearer fixture") {
        return json({ error: "Unauthorized", code: "unauthorized" }, 401);
      }
      const version = searchParams.get("version");
      if (version === "1.1.0") return json({ error: "conflict", code: "conflict" }, 409);
      return json({
        app: "inkpoint",
        category: searchParams.get("category"),
        version,
        channel: searchParams.get("channel"),
        state: version === "1.2.0" ? "published" : "draft",
      });
    }

    if (pathname === "/api/publish/inkpoint/releases" && request.method === "POST") {
      if (request.headers.get("Authorization") !== "Bearer fixture") {
        throw new Error("registration is missing authorization");
      }
      return json({ release: await request.json(), uploads: [] }, 201, {
        "Set-Cookie": "fixture=fixture",
        "X-Publish-Override": "ignored",
        Location: "https://example.test/unrelated",
      });
    }

    if (request.headers.has("Authorization")) throw new Error("credentials reached a public read");
    if (pathname === "/api/inkpoint/releases" && request.method === "GET") {
      return json({ origin, releases: [{ tagName: "test" }] });
    }
    if (origin === "https://download.jiaqi.im" && pathname === "/inkpoint/desktop/updater.json") {
      return json({ version: "0.9.0", raw: true });
    }
    if (
      origin === "https://download.jiaqi.im" &&
      request.method === "HEAD" &&
      pathname.startsWith("/inkpoint/desktop/1.0.0/")
    ) {
      const name = pathname.split("/").at(-1);
      if (name === "redirect.dmg") {
        return new Response(null, { status: 302, headers: { Location: "/unrelated" } });
      }
      const statuses: Record<string, number> = {
        "Inkpoint_a%2Bb.dmg": 200,
        "unavailable.dmg": 503,
        "partial.dmg": 206,
      };
      return new Response(null, { status: statuses[name ?? ""] ?? 404 });
    }
    throw new Error("unexpected bound request");
  }
}

export default { fetch: () => new Response("default entrypoint", { status: 418 }) };
