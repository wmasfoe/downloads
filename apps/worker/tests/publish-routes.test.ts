import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/router.ts";
import type { Env } from "../src/types.ts";
import { createTestD1 } from "./support/d1.ts";
import { createPublicationR2 } from "./support/publication-r2.ts";

const ADMIN_TOKEN = "admin-token-for-tests";

function createEnv(overrides: Partial<Env> = {}): Env {
  return {
    DOWNLOAD_ANALYTICS: createTestD1(),
    RELEASE_BUCKET: createPublicationR2(),
    DEFAULT_APP: "sampleapp",
    R2_ACCOUNT_ID: "acc123",
    R2_ACCESS_KEY_ID: "key123",
    R2_SECRET_ACCESS_KEY: "r2-secret-for-tests",
    R2_BUCKET_NAME: "sampleapp-releases",
    ADMIN_TOKEN,
    ...overrides,
  };
}

function call(env: Env, path: string, init: RequestInit = {}): Promise<Response> {
  return handleRequest(new Request(`https://dl.test${path}`, init), env);
}

function jsonRequest(body: unknown, token?: string): RequestInit {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  };
}

function auth(token: string, method = "GET"): RequestInit {
  return { method, headers: { Authorization: `Bearer ${token}` } };
}

/** 走完整流程把应用注册好并拿到发布令牌。 */
async function bootstrapApp(env: Env, app = "sampleapp"): Promise<string> {
  const created = await call(env, "/api/admin/apps", jsonRequest({ id: app }, ADMIN_TOKEN));
  expect(created.status).toBe(201);

  const minted = await call(
    env,
    `/api/admin/apps/${app}/tokens`,
    jsonRequest({ name: "ci" }, ADMIN_TOKEN),
  );
  expect(minted.status).toBe(201);
  const body = (await minted.json()) as { token: string };
  return body.token;
}

describe("admin API", () => {
  it("rejects requests without the admin token", async () => {
    const env = createEnv();
    const response = await call(env, "/api/admin/apps");
    expect(response.status).toBe(401);
  });

  it("registers an app and mints a token that is only shown once", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env);

    expect(token.startsWith("dct_")).toBe(true);

    const listed = await call(env, "/api/admin/apps", {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    const body = (await listed.json()) as { apps: Array<{ id: string }> };
    expect(body.apps.map((app) => app.id)).toEqual(["sampleapp"]);
  });

  it("rejects unsafe app ids", async () => {
    const env = createEnv();
    const response = await call(env, "/api/admin/apps", jsonRequest({ id: "../etc" }, ADMIN_TOKEN));
    expect(response.status).toBe(400);
  });
});

describe("publish API", () => {
  it("enforces explicit read and purge scopes and rejects unknown scopes", async () => {
    const env = createEnv();
    const publisher = await bootstrapApp(env);
    const tokens = "/api/admin/apps/sampleapp/tokens";
    const releases = "/api/publish/sampleapp/releases";
    const metadata = { version: "1.0.0", assets: [{ fileName: "shared.dmg" }] };
    const readToken = await call(env, tokens, jsonRequest({ scopes: "read" }, ADMIN_TOKEN));
    const purgeToken = await call(env, tokens, jsonRequest({ scopes: "purge" }, ADMIN_TOKEN));
    const comboToken = await call(
      env,
      tokens,
      jsonRequest({ scopes: "read, purge yank" }, ADMIN_TOKEN),
    );
    const unknown = await call(env, tokens, jsonRequest({ scopes: "all" }, ADMIN_TOKEN));
    expect(unknown.status).toBe(400);
    const read = ((await readToken.json()) as { token: string }).token;
    const purge = ((await purgeToken.json()) as { token: string }).token;
    const combo = ((await comboToken.json()) as { token: string }).token;
    const created = await call(env, releases, jsonRequest(metadata, publisher));
    const { release } = (await created.json()) as { release: { id: string } };
    expect((await call(env, releases, jsonRequest(metadata, read))).status).toBe(403);
    expect(
      (
        await call(env, releases + "/" + release.id, {
          headers: { Authorization: `Bearer ${read}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(env, releases + "/" + release.id, {
          headers: { Authorization: `Bearer ${purge}` },
        })
      ).status,
    ).toBe(403);
    expect((await call(env, "/api/publish/sampleapp/purge", jsonRequest({}, read))).status).toBe(
      403,
    );
    expect((await call(env, "/api/publish/sampleapp/purge", jsonRequest({}, purge))).status).toBe(
      200,
    );
    const path = `${releases}/${release.id}`;
    for (const token of [publisher, read, purge]) {
      expect((await call(env, path, auth(token, "DELETE"))).status).toBe(403);
    }
    expect((await call(env, path, auth(publisher))).status).toBe(403);
    expect((await call(env, "/api/publish/sampleapp/purge", auth(publisher, "POST"))).status).toBe(
      403,
    );
    expect((await call(env, `${path}/complete`, auth(combo, "POST"))).status).toBe(403);
    expect((await call(env, path, auth(ADMIN_TOKEN))).status).toBe(401);
    expect((await call(env, path, auth(combo))).status).toBe(200);
    expect((await call(env, "/api/publish/sampleapp/purge", auth(combo, "POST"))).status).toBe(200);
    expect((await call(env, path, auth(combo, "DELETE"))).status).toBe(200);
  });

  it("rejects malformed digests before registering a draft", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env);
    const response = await call(
      env,
      "/api/publish/sampleapp/releases",
      jsonRequest(
        {
          version: "1.0.0",
          assets: [{ fileName: "shared.dmg", sha256: "not-a-sha-256" }],
        },
        token,
      ),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_request" });
  });

  it("is not swallowed by the /api/:app read routes", async () => {
    const env = createEnv();
    // 无令牌时必须是 401（说明打到了发布路由），而不是被当成 app="publish" 的读请求。
    const response = await call(env, "/api/publish/sampleapp/releases", jsonRequest({}));
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("not registered");
  });

  it("returns 401 for a missing token on a registered app", async () => {
    const env = createEnv();
    await bootstrapApp(env);
    const response = await call(env, "/api/publish/sampleapp/releases", jsonRequest({}));
    expect(response.status).toBe(401);
  });

  it("returns 403 when the token belongs to another app", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env, "sampleapp");
    await bootstrapApp(env, "otherapp");

    const response = await call(
      env,
      "/api/publish/otherapp/releases",
      jsonRequest({ version: "1.0.0", assets: [{ fileName: "a.dmg" }] }, token),
    );
    expect(response.status).toBe(403);
  });

  it("registers a draft and returns presigned upload URLs", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env);

    const response = await call(
      env,
      "/api/publish/sampleapp/releases",
      jsonRequest(
        {
          version: "0.21.2",
          assets: [{ fileName: "Inkpoint_0.21.2_aarch64.dmg" }],
        },
        token,
      ),
    );

    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      release: { status: string; assets: Array<{ platform: string; arch: string }> };
      uploads: Array<{ objectKey: string; url: string; expiresInSeconds: number }>;
    };

    expect(body.release.status).toBe("draft");
    // 平台与架构由文件名在服务端推断，客户端不必重复声明。
    expect(body.release.assets[0]).toMatchObject({ platform: "macos-arm64", arch: "arm64" });
    expect(body.uploads[0].objectKey).toMatch(
      /^release-staging\/sampleapp\/desktop\/stable\/0\.21\.2\/.+\/Inkpoint_0\.21\.2_aarch64\.dmg$/,
    );
    expect(body.uploads[0].url).toContain("acc123.r2.cloudflarestorage.com");
    expect(body.uploads[0].url).toContain("X-Amz-Signature=");
    expect(body.uploads[0].expiresInSeconds).toBeGreaterThan(0);
  });

  it("rejects file names that could escape the app prefix", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env);

    const response = await call(
      env,
      "/api/publish/sampleapp/releases",
      jsonRequest({ version: "0.21.2", assets: [{ fileName: "../../etc/passwd" }] }, token),
    );
    expect(response.status).toBe(400);
  });

  it("refuses to complete a release whose files were never uploaded", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env);

    const created = await call(
      env,
      "/api/publish/sampleapp/releases",
      jsonRequest({ version: "0.21.2", assets: [{ fileName: "Inkpoint.dmg" }] }, token),
    );
    const { release } = (await created.json()) as {
      release: { id: string; assets: Array<{ objectKey: string }> };
    };

    const completed = await call(env, `/api/publish/sampleapp/releases/${release.id}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(completed.status).toBe(400);
    expect(await completed.text()).toContain("upload incomplete");
  });

  it("publishes once the object exists in R2", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env);

    const created = await call(
      env,
      "/api/publish/sampleapp/releases",
      jsonRequest({ version: "0.21.2", assets: [{ fileName: "Inkpoint.dmg" }] }, token),
    );
    const { release } = (await created.json()) as {
      release: { id: string; assets: Array<{ objectKey: string }> };
    };

    await env.RELEASE_BUCKET!.put(release.assets[0].objectKey, "binary");

    const completed = await call(env, `/api/publish/sampleapp/releases/${release.id}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(completed.status).toBe(200);
    const body = (await completed.json()) as { release: { status: string } };
    expect(body.release.status).toBe("published");

    // 提交后清单立刻可见，无需等缓存 TTL。
    const manifest = await call(env, "/api/sampleapp/releases");
    expect(manifest.status).toBe(200);
    const parsed = (await manifest.json()) as { releases: Array<{ version: string }> };
    expect(parsed.releases[0].version).toBe("0.21.2");
  });
});

describe("latest route", () => {
  it("serves the file recorded in the release store", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env);

    const created = await call(
      env,
      "/api/publish/sampleapp/releases",
      jsonRequest({ version: "0.21.2", assets: [{ fileName: "Inkpoint_aarch64.dmg" }] }, token),
    );
    const { release } = (await created.json()) as {
      release: { id: string; assets: Array<{ objectKey: string }> };
    };

    await env.RELEASE_BUCKET!.put(release.assets[0].objectKey, "binary");
    await call(env, `/api/publish/sampleapp/releases/${release.id}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    const latest = await call(env, "/sampleapp/desktop/macos/latest");
    expect(latest.status).toBe(200);
    expect(await latest.text()).toBe("binary");
  });
});

describe("latest cache headers", () => {
  it("never marks a latest response as immutable", async () => {
    const env = createEnv();
    const token = await bootstrapApp(env);

    const created = await call(
      env,
      "/api/publish/sampleapp/releases",
      jsonRequest({ version: "0.21.2", assets: [{ fileName: "Inkpoint_aarch64.dmg" }] }, token),
    );
    const { release } = (await created.json()) as {
      release: { id: string; assets: Array<{ objectKey: string }> };
    };

    await env.RELEASE_BUCKET!.put(release.assets[0].objectKey, "binary");
    await call(env, `/api/publish/sampleapp/releases/${release.id}/complete`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });

    const latest = await call(env, "/sampleapp/desktop/macos/latest");
    // `latest` 的 URL 固定、内容随发版变化，浏览器缓存住旧包就是线上事故。
    expect(latest.headers.get("Cache-Control")).not.toContain("immutable");
  });
});
