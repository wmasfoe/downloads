import { strictEqual } from "node:assert";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { routes, type ReleaseRecord, type ReleasesManifest } from "@jiaqili/downloads-contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestHarness } from "wrangler";
import { legacyBaselineImportKey } from "../src/records/releases.ts";
import {
  ADMIN,
  APP,
  BASELINES,
  CURRENT,
  DMG,
  HISTORICAL_MAC,
  LEGACY,
  MAC,
  NEW,
  OLD,
  RELEASES,
  releaseBody,
  sha256,
  suite,
} from "./support/inkpoint-desktop.ts";

const server = createTestHarness({
  root: fileURLToPath(new URL("../", import.meta.url)),
  workers: [
    {
      config: {
        name: "publication-test",
        main: "tests/support/publication-worker.ts",
        compatibility_date: "2024-09-01",
        vars: {
          ADMIN_TOKEN: ADMIN,
          R2_ACCOUNT_ID: "fixture",
          R2_ACCESS_KEY_ID: "fixture",
          R2_SECRET_ACCESS_KEY: "fixture",
          R2_BUCKET_NAME: "publication-test",
        },
        r2_buckets: [{ binding: "RELEASE_BUCKET", bucket_name: "publication-test" }],
        d1_databases: [
          {
            binding: "DOWNLOAD_ANALYTICS",
            database_name: "publication-test",
            database_id: "00000000-0000-0000-0000-000000000000",
          },
        ],
      },
    },
  ],
});
const worker = server.getWorker<{ RELEASE_BUCKET: R2Bucket; DOWNLOAD_ANALYTICS: D1Database }>();

beforeAll(async () => {
  await server.listen();
  await worker.applyD1Migrations("DOWNLOAD_ANALYTICS");
  const app = await worker.fetch(
    `${OLD}/api/admin/apps`,
    api(ADMIN, { id: APP, displayName: "Inkpoint" }),
  );
  strictEqual(app.status, 201, await app.text());
}, 20_000);
afterAll(() => server.close());

function api(token: string, body?: unknown, method = "POST") {
  return {
    method,
    headers: { Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

const fixedRoutes = [
  `/${APP}/desktop/updater.json`,
  `/${APP}/desktop/install.sh`,
  `/${APP}/desktop/install.ps1`,
  `/${APP}/desktop/macos/latest`,
];
const historyPath = routes.releases(APP);
const latestPath = routes.versionJson(APP);
const assetPath = (version: string) => routes.asset(APP, "desktop", version, DMG);
const cachedPaths = [
  ...fixedRoutes,
  historyPath,
  latestPath,
  assetPath(CURRENT),
  assetPath(LEGACY),
];

async function readPublic(
  origin: string,
  path: string,
  status = 200,
  init?: Parameters<typeof worker.fetch>[1],
) {
  const response = await worker.fetch(origin + path, init);
  strictEqual(response.status, status, path);
  strictEqual(response.headers.get("Cache-Control"), "no-store", path);
  return response;
}

async function checkPointers(version: string) {
  for (const origin of [OLD, NEW]) {
    const manifest = (await (await readPublic(origin, fixedRoutes[0])).json()) as {
      version: string;
    };
    expect(manifest.version).toBe(version);
    for (const path of fixedRoutes.slice(1, 3)) {
      expect(await (await readPublic(origin, path)).text()).toContain(`'${version}'`);
    }
    expect(await (await readPublic(origin, fixedRoutes[3])).text()).toBe(version);
    expect(await (await readPublic(origin, assetPath(version))).text()).toBe(version);
    const history = (await (await readPublic(origin, historyPath)).json()) as ReleasesManifest;
    expect(history.latestDesktopVersion).toBe(version);
    const latest = (await (await readPublic(origin, latestPath)).json()) as {
      desktop: { version: string };
    };
    expect(latest.desktop.version).toBe(version);
  }
}

function releaseFiles(version: string, windowsArm64: boolean) {
  const files = suite(version, windowsArm64 ? MAC : HISTORICAL_MAC, windowsArm64);
  for (const name of [DMG, "Inkpoint_x64-setup.exe"]) {
    files.set(name + ".sha256", sha256(files.get(name)!));
  }
  return files;
}

it("streams native checksum copies and reuses the versioned baseline through both public domains", async () => {
  const { RELEASE_BUCKET: bucket, DOWNLOAD_ANALYTICS: db } = await worker.getEnv();
  const tokens = await worker.fetch(
    `${OLD}/api/admin/apps/${APP}/tokens`,
    api(ADMIN, {
      scopes: "publish read yank",
    }),
  );
  strictEqual(tokens.status, 201, await tokens.clone().text());
  const { token } = (await tokens.json()) as { token: string };
  await bucket.put(
    "inkpoint/releases.json",
    JSON.stringify({
      app: APP,
      releases: [{ version: LEGACY, tagName: `v${LEGACY}`, category: "desktop", assets: [] }],
    }),
  );

  for (const origin of [OLD, NEW]) {
    for (const path of cachedPaths) {
      const seeded = await worker.fetch(
        `${origin}/__test/old-cache?path=${encodeURIComponent(path)}`,
        {
          method: "PUT",
        },
      );
      expect(seeded.status).toBe(204);
    }
  }

  const imports = releaseFiles(LEGACY, false);
  expect(imports.size).toBe(18);
  const approval = {
    version: LEGACY,
    mode: "reuse",
    assets: [] as {
      fileName: string;
      sha256: string;
      sizeBytes: number;
      objectVersion: string;
    }[],
  };
  for (const [fileName, content] of imports) {
    await bucket.put(
      legacyBaselineImportKey(LEGACY, fileName),
      content,
      fileName === DMG
        ? { sha256: sha256(content), httpMetadata: { contentEncoding: "gzip" } }
        : undefined,
    );
    const path = `${BASELINES}/imports/${LEGACY}/${encodeURIComponent(fileName)}`;
    const response = await worker.fetch(OLD + path, api(ADMIN, undefined, "GET"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Content-Encoding")).toBeNull();
    const downloaded = Buffer.from(await response.arrayBuffer());
    const digest = sha256(content);
    expect(createHash("sha256").update(downloaded).digest("hex")).toBe(digest);
    approval.assets.push({
      fileName,
      sha256: digest,
      sizeBytes: downloaded.byteLength,
      objectVersion: response.headers.get("X-R2-Object-Version")!,
    });
  }
  const baselineResult = await worker.fetch(OLD + BASELINES, api(ADMIN, approval));
  strictEqual(baselineResult.status, 201, await baselineResult.clone().text());
  const { release: baseline } = (await baselineResult.json()) as { release: ReleaseRecord };
  const baselineObjects = await db
    .prepare(
      "SELECT file_name, object_key, object_version FROM release_assets WHERE release_id = ? ORDER BY file_name",
    )
    .bind(baseline.id.split(".")[0])
    .all();
  expect(baselineObjects.results).toEqual(
    approval.assets
      .map((asset) => ({
        file_name: asset.fileName,
        object_key: legacyBaselineImportKey(LEGACY, asset.fileName),
        object_version: asset.objectVersion,
      }))
      .toSorted((left, right) => (left.file_name < right.file_name ? -1 : 1)),
  );
  expect((await bucket.list({ prefix: "release-objects/" })).objects).toHaveLength(0);
  await checkPointers(LEGACY);
  for (const origin of [OLD, NEW]) {
    const head = await readPublic(origin, assetPath(LEGACY), 200, { method: "HEAD" });
    expect(head.headers.get("Content-Encoding")).toBeNull();
    expect(await head.text()).toBe("");
    const range = await readPublic(origin, assetPath(LEGACY), 206, {
      headers: { Range: "bytes=0-1" },
    });
    expect(range.headers.get("Content-Encoding")).toBeNull();
    expect(range.headers.get("Content-Range")).toBe(`bytes 0-1/${LEGACY.length}`);
    expect(await range.text()).toBe(LEGACY.slice(0, 2));
  }

  const files = releaseFiles(CURRENT, true);
  expect(files.size).toBe(20);
  const created = await worker.fetch(OLD + RELEASES, api(token, releaseBody(CURRENT, files, true)));
  strictEqual(created.status, 201, await created.clone().text());
  const { release: draft } = (await created.json()) as { release: ReleaseRecord };
  const badFile = "updater.json";
  for (const asset of draft.assets) {
    await bucket.put(
      asset.objectKey,
      asset.fileName === badFile ? "wrong body" : files.get(asset.fileName)!,
    );
  }
  const completePath = routes.completeRelease(APP, draft.id);
  const failed = await worker.fetch(OLD + completePath, api(token));
  strictEqual(failed.status, 400, await failed.clone().text());
  expect(await failed.json()).toMatchObject({ code: "upload_incomplete" });
  expect((await bucket.list({ prefix: "release-objects/" })).objects).toHaveLength(0);
  await checkPointers(LEGACY);
  const retryAsset = draft.assets.find((asset) => asset.fileName === badFile)!;
  await bucket.put(retryAsset.objectKey, files.get(badFile)!);
  const completed = await worker.fetch(OLD + completePath, api(token));
  strictEqual(completed.status, 200, await completed.clone().text());
  const publication = (await completed.json()) as { release: ReleaseRecord; purgedCount: number };
  expect(publication.purgedCount).toBe(0);
  expect(publication.release.assets).toHaveLength(20);
  for (const asset of publication.release.assets) {
    expect(asset.objectKey).toMatch(/^release-objects\//);
    const object = await bucket.head(asset.objectKey);
    expect(object?.checksums.toJSON().sha256).toBe(sha256(files.get(asset.fileName)!));
  }
  await checkPointers(CURRENT);
  for (const origin of [OLD, NEW]) {
    const arm64 = await readPublic(origin, `/${APP}/desktop/windows-arm64/latest`);
    expect(await arm64.text()).toBe(files.get("Inkpoint_arm64-setup.exe"));
  }

  const yank = await worker.fetch(
    OLD + routes.yankRelease(APP, draft.id),
    api(token, undefined, "DELETE"),
  );
  expect(yank.status).toBe(200);
  await checkPointers(LEGACY);
  const withdrawn = await worker.fetch(
    `${OLD}${BASELINES}/${baseline.id}`,
    api(ADMIN, undefined, "DELETE"),
  );
  expect(withdrawn.status).toBe(200);
  for (const origin of [OLD, NEW]) {
    for (const path of [...fixedRoutes, assetPath(CURRENT), assetPath(LEGACY)]) {
      await readPublic(origin, path, 404);
    }
    const history = (await (await readPublic(origin, historyPath)).json()) as ReleasesManifest;
    expect(history.latestDesktopVersion).toBeUndefined();
    expect(history.releases.some((release) => [CURRENT, LEGACY].includes(release.version))).toBe(
      false,
    );
    for (const path of cachedPaths) {
      const cached = await worker.fetch(
        `${origin}/__test/old-cache?path=${encodeURIComponent(path)}`,
      );
      expect(await cached.text()).toBe("stale content");
    }
  }
  for (const { fileName, objectVersion } of approval.assets) {
    expect((await bucket.head(legacyBaselineImportKey(LEGACY, fileName)))?.version).toBe(
      objectVersion,
    );
  }
}, 30_000);
