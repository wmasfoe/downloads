import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDownloadCenter, DownloadCenterError } from "../src/index.ts";
import { sha256File } from "../src/upload.ts";

interface Call {
  method: string;
  url: string;
  body?: unknown;
}

/**
 * 最小的 fetch 替身：按 URL 分派，记录调用顺序。
 * 上传时的请求体是 Node 流，必须显式销毁，否则临时文件句柄会泄漏到后续用例。
 */
function createFakeFetch(handlers: {
  create?: () => unknown;
  complete?: () => unknown;
  uploadStatus?: number;
}) {
  const calls: Call[] = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: init?.body });

    if (method === "PUT") {
      const body = init?.body as { destroy?: () => void } | undefined;
      body?.destroy?.();
      const status = handlers.uploadStatus ?? 200;
      return new Response(status === 200 ? "" : "nope", { status });
    }

    if (url.endsWith("/complete")) {
      return Response.json(
        handlers.complete?.() ?? {
          release: { id: "rel_1", app: "inkpoint", version: "0.21.2", status: "published" },
          manifest: { version: "0.21.2", assets: 1 },
        },
      );
    }

    if (url.endsWith("/releases")) {
      return Response.json(
        handlers.create?.() ?? {
          release: { id: "rel_1", app: "inkpoint", version: "0.21.2", status: "draft", assets: [] },
          uploads: [
            {
              fileName: "Inkpoint.dmg",
              objectKey: "inkpoint/desktop/0.21.2/Inkpoint.dmg",
              method: "PUT",
              url: "https://r2.test/inkpoint/desktop/0.21.2/Inkpoint.dmg?X-Amz-Signature=x",
              headers: {},
              expiresInSeconds: 3600,
            },
          ],
        },
        { status: 201 },
      );
    }

    return new Response("unexpected", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  return { fetchImpl, calls };
}

let workDir: string;
let fixture: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "downloads-client-test-"));
  fixture = join(workDir, "Inkpoint.dmg");
  await writeFile(fixture, "fake-installer-bytes");
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

describe("sha256File", () => {
  it("streams the file and reports both digest and size", async () => {
    const digest = await sha256File(fixture);
    expect(digest.sizeBytes).toBe(20);
    expect(digest.sha256).toHaveLength(64);
  });
});

describe("publish", () => {
  it("returns the yanked record from the Worker's response", async () => {
    const release = { id: "rel_1.gen_1", app: "inkpoint", version: "0.21.2", status: "yanked" };
    const fetchImpl = vi.fn(async () => Response.json({ release }));
    const center = createDownloadCenter({
      baseUrl: "https://dl.test",
      token: "dct_test",
      fetch: fetchImpl,
    });

    expect(await center.yankRelease("inkpoint", release.id)).toEqual(release);
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://dl.test/api/publish/inkpoint/releases/${release.id}`,
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("registers, uploads and completes in one call", async () => {
    const { fetchImpl, calls } = createFakeFetch({});
    const center = createDownloadCenter({
      baseUrl: "https://dl.test/",
      token: "dct_test",
      fetch: fetchImpl,
    });

    const result = await center.publish({
      app: "inkpoint",
      version: "0.21.2",
      files: [{ path: fixture }],
    });

    expect(result.release.status).toBe("published");
    expect(calls.map((call) => call.method)).toEqual(["POST", "PUT", "POST"]);
    expect(calls[0].url).toBe("https://dl.test/api/publish/inkpoint/releases");
    expect(JSON.parse(calls[0].body as string)).toMatchObject({
      version: "0.21.2",
      assets: [{ fileName: "Inkpoint.dmg", platform: "macos-arm64", arch: "none" }],
    });
  });

  it("rejects duplicate file names before touching the network", async () => {
    const { fetchImpl, calls } = createFakeFetch({});
    const center = createDownloadCenter({
      baseUrl: "https://dl.test",
      token: "dct_test",
      fetch: fetchImpl,
    });

    await expect(
      center.publish({
        app: "inkpoint",
        version: "0.21.2",
        files: [
          { path: fixture, fileName: "same.dmg" },
          { path: fixture, fileName: "same.dmg" },
        ],
      }),
    ).rejects.toBeInstanceOf(DownloadCenterError);

    expect(calls).toHaveLength(0);
  });

  it("surfaces a 401 as a non-retryable DownloadCenterError", async () => {
    const fetchImpl = (async () =>
      Response.json(
        { error: "token is invalid or revoked", code: "unauthorized" },
        { status: 401 },
      )) as unknown as typeof globalThis.fetch;

    const center = createDownloadCenter({
      baseUrl: "https://dl.test",
      token: "bad",
      fetch: fetchImpl,
    });

    await expect(
      center.publish({ app: "inkpoint", version: "0.21.2", files: [{ path: fixture }] }),
    ).rejects.toMatchObject({ status: 401, retryable: false });
  });

  it("fails fast when the presigned upload is rejected", async () => {
    const { fetchImpl } = createFakeFetch({ uploadStatus: 403 });
    const center = createDownloadCenter({
      baseUrl: "https://dl.test",
      token: "dct_test",
      fetch: fetchImpl,
      retries: 0,
    });

    await expect(
      center.publish({ app: "inkpoint", version: "0.21.2", files: [{ path: fixture }] }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
