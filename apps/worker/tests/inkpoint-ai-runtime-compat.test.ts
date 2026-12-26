import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleRequest } from "../src/router.ts";
import type { Env } from "../src/types.ts";
import { createFakeR2 } from "./support/r2.ts";

const OLD = "https://download.jiaqi.im";
const NEW = "https://downloads.jiaqi.im";
const ROOT = "inkpoint/ai/runtime";
const REVISION = "test-r1";
const PAIR = `inkpoint/ai/runtime-manifests/downloads.jiaqi.im/${REVISION}`;
const VERSION = "llama-b9789-r1";
const MANIFEST = "manifest.json";
const SIGNATURE = "manifest.json.sig";
const SHORT_CACHE = "public, max-age=60, s-maxage=600, stale-while-revalidate=86400";
const LONG_CACHE = "public, max-age=2592000, s-maxage=31536000, immutable";
const ARCHIVE = `${VERSION}/${VERSION}-linux-x86_64.tar.gz`;

const requestFor = (file: string, origin = OLD, init?: RequestInit) =>
  new Request(`${origin}/${ROOT}/${file}`, init);

function testBucket() {
  const bucket: R2Bucket = createFakeR2();
  const read = bucket.get.bind(bucket);
  const head = vi.spyOn(bucket, "head").mockImplementation((key) => read(key));
  const get = vi.spyOn(bucket, "get").mockImplementation(async (key, options?: R2GetOptions) => {
    const object = await read(key);
    if (!object || !options?.range || !("offset" in options.range)) return object;
    const { offset = 0, length = object.size - offset } = options.range;
    const bytes = new Uint8Array(await object.arrayBuffer()).slice(offset, offset + length);
    return {
      ...object,
      body: new Response(bytes).body!,
      writeHttpMetadata: (headers: Headers) => object.writeHttpMetadata(headers),
    };
  });
  return { bucket, head, get };
}

describe("Inkpoint AI runtime compatibility", () => {
  const upstream = vi.fn(() => {
    throw new Error("Runtime routes must not fetch upstream");
  });

  beforeEach(() => {
    upstream.mockClear();
    vi.stubGlobal("fetch", upstream);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (upstream.mock.calls.length > 0) throw new Error("Runtime route fetched upstream");
  });

  it("serves the existing signed bytes unchanged on the old origin", async () => {
    const { bucket, get } = testBucket();
    const manifest = `  { "archive": "${OLD}/${ROOT}/${ARCHIVE}", "note": "运行时" }\r\n`;
    const signature = "fixture-signature-with-line-ending\r\n";
    await bucket.put(`${ROOT}/${MANIFEST}`, manifest);
    await bucket.put(`${ROOT}/${SIGNATURE}`, signature);
    const env: Env = { RELEASE_BUCKET: bucket, AI_RUNTIME_NEW_DOMAIN_MANIFEST_REVISION: REVISION };

    for (const [filename, contents, type] of [
      [MANIFEST, manifest, "application/json"],
      [SIGNATURE, signature, "text/plain"],
    ]) {
      const response = await handleRequest(requestFor(filename), env);
      const bytes = new TextEncoder().encode(contents);
      expect(response.status).toBe(200);
      expect(response.headers.get("Location")).toBeNull();
      expect(response.headers.get("Cache-Control")).toBe(SHORT_CACHE);
      expect(response.headers.get("Content-Type")).toBe(`${type}; charset=utf-8`);
      expect(response.headers.get("Content-Length")).toBe(String(bytes.byteLength));
      expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    }
    expect(get.mock.calls).toEqual([[`${ROOT}/${MANIFEST}`], [`${ROOT}/${SIGNATURE}`]]);
  });

  it("serves the separate manifest pair from the configured new-origin revision", async () => {
    const { bucket, get, head } = testBucket();
    const newManifest = ` { "archive": "${NEW}/${ROOT}/${ARCHIVE}" }\n`;
    await bucket.put(`${ROOT}/${MANIFEST}`, "old domain fixture");
    await bucket.put(`${ROOT}/${SIGNATURE}`, "old signature fixture");
    await bucket.put(`${PAIR}/${MANIFEST}`, newManifest);
    await bucket.put(`${PAIR}/${SIGNATURE}`, "new signature fixture");
    const env: Env = { RELEASE_BUCKET: bucket, AI_RUNTIME_NEW_DOMAIN_MANIFEST_REVISION: REVISION };

    const manifest = await handleRequest(requestFor(MANIFEST, NEW), env);
    const signature = await handleRequest(requestFor(SIGNATURE, NEW), env);
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get("Cache-Control")).toBe(SHORT_CACHE);
    expect(manifest.headers.get("Location")).toBeNull();
    expect(await manifest.text()).toBe(newManifest);
    expect(signature.status).toBe(200);
    expect(await signature.text()).toBe("new signature fixture");
    expect(get.mock.calls).toEqual([[`${PAIR}/${MANIFEST}`], [`${PAIR}/${SIGNATURE}`]]);
    expect(head.mock.calls).toEqual([[`${PAIR}/${SIGNATURE}`], [`${PAIR}/${MANIFEST}`]]);
  });

  it.each([undefined, "", "../runtime", "wrong%2frevision"])(
    "rejects the new origin with missing or invalid revision %j before reading cache or objects",
    async (revision) => {
      const { bucket, get, head } = testBucket();
      const match = vi.fn(async () => new Response("unrelated cached success"));
      vi.stubGlobal("caches", { default: { match } });
      const env: Env = {
        RELEASE_BUCKET: bucket,
        AI_RUNTIME_NEW_DOMAIN_MANIFEST_REVISION: revision,
      };
      for (const file of [MANIFEST, SIGNATURE, ARCHIVE]) {
        const response = await handleRequest(requestFor(file, NEW), env);
        expect(response.status).toBe(404);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.get("Location")).toBeNull();
      }
      expect(match).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
      expect(head).not.toHaveBeenCalled();
    },
  );

  it.each([MANIFEST, SIGNATURE])("rejects both new URLs if only %s exists", async (file) => {
    const { bucket } = testBucket();
    await bucket.put(`${ROOT}/${MANIFEST}`, "old fixture");
    await bucket.put(`${ROOT}/${SIGNATURE}`, "old signature fixture");
    await bucket.put(`${PAIR}/${file}`, "one half of the new pair");
    const env: Env = { RELEASE_BUCKET: bucket, AI_RUNTIME_NEW_DOMAIN_MANIFEST_REVISION: REVISION };
    for (const filename of [MANIFEST, SIGNATURE]) {
      const response = await handleRequest(requestFor(filename, NEW), env);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("answers HEAD for the manifest and signature using only metadata", async () => {
    const { bucket, head, get } = testBucket();
    for (const file of [MANIFEST, SIGNATURE]) {
      await bucket.put(`${ROOT}/${file}`, "signed bytes");
      const response = await handleRequest(requestFor(file, OLD, { method: "HEAD" }), {
        RELEASE_BUCKET: bucket,
      });
      expect(response.status).toBe(200);
      expect(response.body).toBeNull();
      expect(response.headers.get("Content-Length")).toBe("12");
      expect(response.headers.get("Cache-Control")).toBe(SHORT_CACHE);
    }
    expect(get).not.toHaveBeenCalled();
    expect(head.mock.calls).toEqual([[`${ROOT}/${MANIFEST}`], [`${ROOT}/${SIGNATURE}`]]);
  });

  it("uses one legacy manifest cache key per public file and never stores a HEAD response", async () => {
    const { bucket, get } = testBucket();
    await bucket.put(`${ROOT}/${MANIFEST}`, "cached bytes");
    let cached: Response | undefined;
    const match = vi.fn(async (_key: Request) => cached?.clone());
    const put = vi.fn(async (_key: Request, response: Response) => {
      cached = response;
    });
    vi.stubGlobal("caches", { default: { match, put } });
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
      },
    } as unknown as ExecutionContext;
    const env: Env = { RELEASE_BUCKET: bucket };

    const first = await handleRequest(requestFor(`${MANIFEST}?probe=1`), env, ctx);
    expect(await first.text()).toBe("cached bytes");
    await Promise.all(pending);
    expect(put).toHaveBeenCalledOnce();
    expect(put.mock.calls[0][0].url).toBe(`${OLD}/${ROOT}/${MANIFEST}`);

    await bucket.put(`${ROOT}/${MANIFEST}`, "fresh bytes");
    const head = await handleRequest(requestFor(MANIFEST, OLD, { method: "HEAD" }), env, ctx);
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get("Content-Length")).toBe("12");
    expect(put).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledOnce();

    const fresh = await handleRequest(
      requestFor(MANIFEST, OLD, { headers: { "Cache-Control": "no-cache" } }),
      env,
      ctx,
    );
    expect(await fresh.text()).toBe("fresh bytes");
    expect(put).toHaveBeenCalledTimes(2);
    await Promise.all(pending);
  });

  it.each(["linux-aarch64", "linux-x86_64", "macos-aarch64", "windows-x86_64"])(
    "serves the same immutable %s archive on both configured origins without analytics",
    async (platform) => {
      const { bucket } = testBucket();
      const prepare = vi.fn();
      const relative = `${VERSION}/${VERSION}-${platform}.tar.gz`;
      const bytes = new Uint8Array([31, 139, 0, 255]);
      await bucket.put(`${ROOT}/${relative}`, bytes);
      const env: Env = {
        RELEASE_BUCKET: bucket,
        DOWNLOAD_ANALYTICS: { prepare } as unknown as D1Database,
        AI_RUNTIME_NEW_DOMAIN_MANIFEST_REVISION: REVISION,
      };
      for (const origin of [OLD, NEW]) {
        const response = await handleRequest(requestFor(relative, origin), env);
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("application/gzip");
        expect(response.headers.get("Content-Length")).toBe(String(bytes.byteLength));
        expect(response.headers.get("Cache-Control")).toBe(LONG_CACHE);
        expect(response.headers.get("Accept-Ranges")).toBe("bytes");
        expect(response.headers.get("ETag")).toBe('"4"');
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      }
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["bytes=2-4", "bytes 2-4/10", "234"],
    ["bytes=8-", "bytes 8-9/10", "89"],
    ["bytes=-3", "bytes 7-9/10", "789"],
  ])("returns 206 for a satisfiable %s archive range", async (range, contentRange, payload) => {
    const { bucket } = testBucket();
    await bucket.put(`${ROOT}/${ARCHIVE}`, "0123456789");
    const response = await handleRequest(requestFor(ARCHIVE, OLD, { headers: { Range: range } }), {
      RELEASE_BUCKET: bucket,
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("Content-Range")).toBe(contentRange);
    expect(response.headers.get("Content-Length")).toBe(String(payload.length));
    expect(response.headers.get("Cache-Control")).toBe(LONG_CACHE);
    expect(await response.text()).toBe(payload);
  });

  it("returns 416 past the archive and a full-length 200 for a malformed Range", async () => {
    const { bucket } = testBucket();
    await bucket.put(`${ROOT}/${ARCHIVE}`, "0123456789");
    const env: Env = { RELEASE_BUCKET: bucket };
    const getRange = (range: string) =>
      handleRequest(requestFor(ARCHIVE, OLD, { headers: { Range: range } }), env);
    const unsatisfiable = await getRange("bytes=10-");
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers.get("Content-Range")).toBe("bytes */10");
    const ignored = await getRange("bytes=0-1,3-4");
    expect(ignored.status).toBe(200);
    expect(ignored.headers.get("Content-Length")).toBe("10");
    expect(await ignored.text()).toBe("0123456789");
  });

  it("answers archive HEAD without downloading bytes, ignoring Range", async () => {
    const { bucket, head, get } = testBucket();
    await bucket.put(`${ROOT}/${ARCHIVE}`, "0123456789");
    const response = await handleRequest(
      requestFor(ARCHIVE, OLD, { method: "HEAD", headers: { Range: "bytes=2-4" } }),
      { RELEASE_BUCKET: bucket },
    );
    expect(response.status).toBe(200);
    expect(response.body).toBeNull();
    expect(response.headers.get("Content-Range")).toBeNull();
    expect(response.headers.get("Content-Length")).toBe("10");
    expect(response.headers.get("Cache-Control")).toBe(LONG_CACHE);
    expect(head).toHaveBeenCalledWith(`${ROOT}/${ARCHIVE}`);
    expect(get).not.toHaveBeenCalled();
  });

  it("returns no-store 404 for missing runtime assets", async () => {
    const { bucket } = testBucket();
    for (const path of [MANIFEST, SIGNATURE, ARCHIVE]) {
      const response = await handleRequest(requestFor(path), { RELEASE_BUCKET: bucket });
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  it("rejects invalid apps, origins and runtime paths before cache or R2 lookup", async () => {
    const { bucket, get, head } = testBucket();
    const match = vi.fn();
    vi.stubGlobal("caches", { default: { match } });
    const paths = [
      `${OLD}/other/ai/runtime/${MANIFEST}`,
      `${OLD}/${ROOT}`,
      `${OLD}/${ROOT}/subdir/${MANIFEST}`,
      `${OLD}/${ROOT}/${VERSION}/llama-b0-r1-linux-x86_64.tar.gz`,
      `${OLD}/${ROOT}/${VERSION}/${VERSION}-macos-x86_64.tar.gz`,
      `${OLD}/${ROOT}/%2F${ARCHIVE}`,
      `${OLD}/${ROOT}/${ARCHIVE}/extra`,
      `https://download.justdev.cn/${ROOT}/${MANIFEST}`,
      `http://download.jiaqi.im/${ROOT}/${MANIFEST}`,
      `https://download.jiaqi.im:8443/${ROOT}/${MANIFEST}`,
    ];
    const env: Env = { RELEASE_BUCKET: bucket, DEFAULT_APP: "other" };
    for (const url of paths) {
      const response = await handleRequest(new Request(url), env);
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
    }
    expect(match).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
  });

  it("rejects a non-read method with Allow and no-store", async () => {
    const response = await handleRequest(requestFor(MANIFEST, OLD, { method: "POST" }), {});
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET, HEAD");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  });
});
