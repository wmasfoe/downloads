import worker from "../../src/index.ts";
import { getEdgeCache } from "../../src/router/purge.ts";
import type { Env } from "../../src/types.ts";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__test/old-cache") {
      const cache = getEdgeCache()!;
      const key = new Request(new URL(url.searchParams.get("path")!, url.origin));
      if (request.method === "PUT") {
        await cache.put(
          key,
          new Response("stale content", { headers: { "Cache-Control": "public, max-age=600" } }),
        );
        return new Response(null, { status: 204 });
      }
      return (await cache.match(key)) ?? new Response(null, { status: 404 });
    }
    return worker.fetch(request, env, ctx);
  },
};
