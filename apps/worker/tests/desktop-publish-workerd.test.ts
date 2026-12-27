import { fileURLToPath } from "node:url";
import type { CreateReleaseResponse, ReleaseRecord } from "@jiaqili/downloads-contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { createDownloadCenter } from "../../../packages/client/src/index.ts";
import {
  ADMIN,
  APP,
  CURRENT,
  DMG,
  LEGACY,
  NEW,
  OLD,
  RELEASES,
  assetUrl,
  releaseBody,
  suite,
} from "./support/inkpoint-desktop.ts";

const PUBLISH = "https://downloads-publish.lijq1103.workers.dev";
const PREFLIGHT = "/api/publish/inkpoint/desktop-preflight";
const CATALOG = "/api/inkpoint/releases";
const UPDATER = "/inkpoint/desktop/updater.json";
const OTHER = "other-app";
const server = createTestHarness({
  root: fileURLToPath(new URL("../", import.meta.url)),
  workers: [
    { configPath: "../publish-service/wrangler.jsonc" },
    {
      config: {
        name: "downloads",
        main: "src/index.ts",
        compatibility_date: "2024-09-01",
        vars: {
          ADMIN_TOKEN: ADMIN,
          R2_ACCOUNT_ID: "fixture",
          R2_ACCESS_KEY_ID: "fixture",
          R2_SECRET_ACCESS_KEY: "fixture",
          R2_BUCKET_NAME: "inkpoint-releases",
        },
        r2_buckets: [{ binding: "RELEASE_BUCKET", bucket_name: "desktop-publish-test" }],
        d1_databases: [
          {
            binding: "DOWNLOAD_ANALYTICS",
            database_name: "desktop-publish-test",
            database_id: "00000000-0000-0000-0000-000000000000",
          },
        ],
      },
    },
  ],
});
const publish = server.getWorker("downloads-publish");
const downloads = server.getWorker<{ RELEASE_BUCKET: R2Bucket; DOWNLOAD_ANALYTICS: D1Database }>(
  "downloads",
);
let token: string;
let otherToken: string;
let bucket: R2Bucket;
let db: D1Database;

function post(credential: string, body?: unknown) {
  return {
    method: "POST",
    headers: {
      Authorization: `Bearer ${credential}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

async function mint(app: string) {
  const registered = await downloads.fetch(
    NEW + "/api/admin/apps",
    post(ADMIN, { id: app, displayName: app }),
  );
  expect(registered.status).toBe(201);
  const minted = await downloads.fetch(
    `${NEW}/api/admin/apps/${app}/tokens`,
    post(ADMIN, { scopes: "publish" }),
  );
  expect(minted.status).toBe(201);
  return ((await minted.json()) as { token: string }).token;
}

beforeAll(async () => {
  await server.listen();
  await downloads.applyD1Migrations("DOWNLOAD_ANALYTICS");
  const env = await downloads.getEnv();
  bucket = env.RELEASE_BUCKET;
  db = env.DOWNLOAD_ANALYTICS;
  token = await mint(APP);
  otherToken = await mint(OTHER);
  const legacy = suite(LEGACY);
  await bucket.put(`${APP}/desktop/updater.json`, legacy.get("updater.json")!);
  await bucket.put(
    `${APP}/releases.json`,
    JSON.stringify({
      app: APP,
      releases: [
        {
          version: LEGACY,
          tagName: `v${LEGACY}`,
          publishedAt: "2024-01-01T00:00:00.000Z",
          isLatest: true,
          isPrerelease: false,
          releaseNotesUrl: `https://github.com/wmasfoe/md-editor/releases/tag/v${LEGACY}`,
          category: "desktop",
          assets: [
            {
              fileName: DMG,
              downloadUrl: assetUrl(LEGACY, DMG),
              platform: "macos-arm64",
              platformLabel: "macOS ARM64",
              sizeBytes: LEGACY.length,
              formattedSize: `${LEGACY.length} B`,
              isR2Cached: true,
            },
          ],
        },
      ],
    }),
  );
}, 20_000);
afterAll(() => server.close());

it("delegates authentication and returns the existing public router data for both hosts", async () => {
  const input = { version: CURRENT, channel: "stable", probes: [DMG, DMG] };
  const invalid = await publish.fetch(PUBLISH + PREFLIGHT, post("invalid", input));
  expect(invalid.status).toBe(401);
  expect(await invalid.json()).toMatchObject({ code: "unauthorized" });
  const wrongApp = await publish.fetch(PUBLISH + PREFLIGHT, post(otherToken, input));
  expect(wrongApp.status).toBe(403);
  const oldVersion = await publish.fetch(
    PUBLISH + PREFLIGHT,
    post(token, { ...input, version: LEGACY }),
  );
  expect(oldVersion.status).toBe(409);
  expect(await oldVersion.json()).toMatchObject({ code: "conflict" });

  const result = await publish.fetch(PUBLISH + PREFLIGHT, post(token, input));
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  const [catalog, legacyCatalog, updater] = await Promise.all(
    [NEW + CATALOG, OLD + CATALOG, OLD + UPDATER].map(async (url) => {
      const response = await downloads.fetch(url);
      expect(response.status).toBe(200);
      return response.json();
    }),
  );
  expect(JSON.stringify(catalog)).toContain(assetUrl(LEGACY, DMG, NEW));
  expect(JSON.stringify(legacyCatalog)).toContain(assetUrl(LEGACY, DMG, OLD));
  expect(await result.json()).toEqual({
    app: APP,
    category: "desktop",
    version: CURRENT,
    channel: "stable",
    state: "available",
    catalog,
    legacyCatalog,
    updater,
    visibleFiles: [],
  });
});

it("rejects non-desktop drafts and published generations while preserving public completion", async () => {
  const version = "2.1.0";
  const body = { category: "android", ...releaseBody(version, new Map([["Inkpoint.apk", "apk"]])) };
  const throughPublish = await publish.fetch(PUBLISH + RELEASES, post(token, body));
  expect(throughPublish.status).toBe(400);

  const registered = await downloads.fetch(NEW + RELEASES, post(token, body));
  expect(registered.status).toBe(201);
  const { release } = (await registered.json()) as CreateReleaseResponse;
  await bucket.put(release.assets[0].objectKey, "apk");
  const path = `${RELEASES}/${release.id}/complete`;
  const readStatus = async () =>
    db
      .prepare("SELECT status FROM releases WHERE public_id = ?")
      .bind(release.id)
      .first<string>("status");
  expect((await publish.fetch(PUBLISH + path, post(token))).status).toBe(404);
  expect(await readStatus()).toBe("draft");
  expect((await bucket.list({ prefix: "release-objects/inkpoint/android/" })).objects).toEqual([]);

  const completed = await downloads.fetch(NEW + path, post(token));
  expect(completed.status).toBe(200);
  expect(await readStatus()).toBe("published");
  expect((await publish.fetch(PUBLISH + path, post(token))).status).toBe(404);
  expect((await downloads.fetch(NEW + path, post(token))).status).toBe(200);
});

it("supports desktop SDK registration and completion, stale IDs, checksums and idempotence", async () => {
  const version = "11.0.0";
  const artifacts = suite(version);
  const metadata = {
    ...releaseBody(version, artifacts, true),
    category: "desktop",
    channel: "stable",
    tagName: `v${version}`,
    releaseNotesUrl: `https://github.com/wmasfoe/md-editor/releases/tag/v${version}`,
  } as const;
  async function register(notes: string) {
    const response = await publish.fetch(PUBLISH + RELEASES, post(token, { ...metadata, notes }));
    expect([200, 201]).toContain(response.status);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return (await response.json()) as CreateReleaseResponse;
  }
  const before = await register("original notes");
  const { release, uploads } = await register("updated notes");
  expect(release.id).not.toBe(before.release.id);
  expect(release).toMatchObject({ app: APP, category: "desktop", status: "draft", version });
  const { url: localPublishUrl } = await server.listen();
  const sdk = createDownloadCenter({ baseUrl: localPublishUrl.origin, token, retries: 0 });
  expect((await sdk.createRelease(APP, { ...metadata, notes: "updated notes" })).release.id).toBe(
    release.id,
  );
  const stalePath = `${RELEASES}/${before.release.id}/complete`;
  expect((await publish.fetch(PUBLISH + stalePath, post(token))).status).toBe(409);

  expect(uploads).toHaveLength(artifacts.size);
  for (const { fileName, method, objectKey, url, headers } of uploads) {
    expect(method).toBe("PUT");
    expect(new URL(url).pathname).toBe(`/inkpoint-releases/${objectKey}`);
    expect(new URL(url).hostname).toBe("fixture.r2.cloudflarestorage.com");
    expect(new URL(url).searchParams.has("X-Amz-Signature")).toBe(true);
    expect(new Headers(headers).has("Authorization")).toBe(false);
    await bucket.put(objectKey, fileName === DMG ? "incorrect checksum" : artifacts.get(fileName)!);
  }
  const path = `${RELEASES}/${release.id}/complete`;
  const crossApp = await publish.fetch(PUBLISH + path, post(otherToken));
  expect(crossApp.status).toBe(403);
  const invalidUpload = await publish.fetch(PUBLISH + path, post(token));
  expect(invalidUpload.status).toBe(400);
  expect(await invalidUpload.json()).toMatchObject({ code: "upload_incomplete" });
  await bucket.put(
    uploads.find(({ fileName }) => fileName === DMG)!.objectKey,
    artifacts.get(DMG)!,
  );

  const completed = await publish.fetch(PUBLISH + path, post(token));
  expect(completed.status).toBe(200);
  expect(completed.headers.get("Cache-Control")).toBe("no-store");
  const { release: published } = (await completed.json()) as { release: ReleaseRecord };
  expect(published).toMatchObject({ id: release.id, status: "published" });
  const firstObjects = await bucket.list({ prefix: "release-objects/inkpoint/desktop/" });
  expect(await sdk.completeRelease(APP, release.id)).toMatchObject({ release: published });
  const secondObjects = await bucket.list({ prefix: "release-objects/inkpoint/desktop/" });
  expect(secondObjects.objects.map(({ key }) => key)).toEqual(
    firstObjects.objects.map(({ key }) => key),
  );

  for (const origin of [NEW, OLD]) {
    const asset = await downloads.fetch(assetUrl(version, DMG, origin));
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe(artifacts.get(DMG));
  }
}, 20_000);
