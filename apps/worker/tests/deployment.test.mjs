import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deployWorker } from "../scripts/deploy-worker.mjs";
import { pushTarget, verifyDeploymentCommit } from "../scripts/deployment-event.mjs";

const sha = "a".repeat(40);
const zero = "0".repeat(40);
const productionRef = "refs/tags/worker-v1.2.3";
const mainRef = "refs/heads/main";

function tagPush(ref = productionRef, payload = {}, context = {}) {
  return {
    name: "push",
    ref,
    refType: "tag",
    sha,
    payload: {
      ref,
      before: zero,
      after: sha,
      created: true,
      deleted: false,
      forced: false,
      ...payload,
    },
    ...context,
  };
}

function mainPush(payload = {}, context = {}) {
  return tagPush(
    mainRef,
    { before: "b".repeat(40), created: false, ...payload },
    { refType: "branch", ...context },
  );
}

describe("deployment event routing", () => {
  it.each([
    ["main push", mainPush(), "staging"],
    ["new Worker release tag", tagPush(), "production"],
    ["canonical versions with zero", tagPush("refs/tags/worker-v0.12.0"), "production"],
    ["PR targeting main", mainPush({}, { name: "pull_request" }), null],
    ["PR target context", mainPush({}, { name: "pull_request_target" }), null],
    ["manual dispatch", tagPush(productionRef, {}, { name: "workflow_dispatch" }), null],
    ["release event", tagPush(productionRef, {}, { name: "release" }), null],
    ["feature branch", tagPush("refs/heads/feature", {}, { refType: "branch" }), null],
    ["same tag name as main", tagPush("refs/tags/main"), null],
    [
      "branch named as a Worker tag",
      tagPush("refs/heads/worker-v1.2.3", {}, { refType: "branch" }),
      null,
    ],
    ["v1 SDK tag", tagPush("refs/tags/v1"), null],
    ["v2 SDK tag", tagPush("refs/tags/v2"), null],
    ["SDK release tag", tagPush("refs/tags/@jiaqili/downloads-client@1.2.3"), null],
    ["SDK semver tag", tagPush("refs/tags/v1.2.3"), null],
    ["pre-release tag", tagPush("refs/tags/worker-v1.2.3-rc.1"), null],
    ["build metadata", tagPush("refs/tags/worker-v1.2.3+build"), null],
    ["leading zeros", tagPush("refs/tags/worker-v1.02.3"), null],
    ["mixed case", tagPush("refs/tags/Worker-v1.2.3"), null],
    ["missing patch version", tagPush("refs/tags/worker-v1.2"), null],
    ["excess version component", tagPush("refs/tags/worker-v1.2.3.4"), null],
    ["malformed ref", tagPush("refs/tags/worker-v1.2.3\n"), null],
    ["nested ref", tagPush("refs/tags/releases/worker-v1.2.3"), null],
    ["tag deletion", tagPush(productionRef, { deleted: true, after: zero }), null],
    ["main deletion", mainPush({ deleted: true, after: zero }), null],
    ["tag update", tagPush(productionRef, { created: false }), null],
    ["forced tag push", tagPush(productionRef, { forced: true }), null],
    ["update with an invalid created field", tagPush(productionRef, { before: sha }), null],
    ["unexpected payload ref", tagPush(productionRef, { ref: mainRef }), null],
    ["ref type mismatch", tagPush(productionRef, {}, { refType: "branch" }), null],
    ["absent push payload", tagPush(productionRef, {}, { payload: undefined }), null],
    ["malformed payload SHA", tagPush(productionRef, { after: "not-a-sha" }), null],
    ["missing payload SHA", tagPush(productionRef, { after: undefined }), null],
    ["main payload and context SHA mismatch", mainPush({ after: "b".repeat(40) }), null],
  ])("handles %s", (_label, event, expected) => {
    expect(pushTarget(event)).toBe(expected);
  });
});

describe("deployment commit gate", () => {
  let repo;
  let mainCommit;
  let previousMainCommit;
  let offMainCommit;
  let annotatedTag;

  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();

  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "downloads-deploy-test-"));
    git("init", "-b", "main");
    git("config", "user.name", "Test User");
    git("config", "user.email", "deploy@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("commit", "--allow-empty", "-m", "previous main");
    previousMainCommit = git("rev-parse", "HEAD");
    git("commit", "--allow-empty", "-m", "main");
    mainCommit = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", mainCommit);
    git(
      "tag",
      "--annotate",
      "--no-sign",
      "worker-v1.2.3",
      "-m",
      "test release",
      previousMainCommit,
    );
    annotatedTag = git("rev-parse", productionRef);
    git("switch", "-c", "off-main", previousMainCommit);
    git("commit", "--allow-empty", "-m", "off main");
    offMainCommit = git("rev-parse", "HEAD");
    git("tag", "--no-sign", "worker-v1.2.4", offMainCommit);
    git("tag", "--no-sign", "worker-v1.2.5", mainCommit);
  });

  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("returns the precisely verified main checkout for staging", () => {
    expect(
      verifyDeploymentCommit(mainPush({ after: mainCommit }, { sha: mainCommit }), repo),
    ).toEqual({
      environment: "staging",
      commit: mainCommit,
    });
  });

  it("peels a lightweight tag at main", () => {
    const event = tagPush("refs/tags/worker-v1.2.5", { after: mainCommit }, { sha: mainCommit });
    expect(verifyDeploymentCommit(event, repo)).toEqual({
      environment: "production",
      commit: mainCommit,
    });
  });

  it.each(["commit SHA", "tag object SHA"])(
    "peels an annotated tag with %s in GitHub context",
    (kind) => {
      const contextSha = kind === "commit SHA" ? previousMainCommit : annotatedTag;
      const event = tagPush(productionRef, { after: annotatedTag }, { sha: contextSha });
      expect(verifyDeploymentCommit(event, repo)).toEqual({
        environment: "production",
        commit: previousMainCommit,
      });
    },
  );

  it("rejects a tag at an off-main commit", () => {
    const event = tagPush(
      "refs/tags/worker-v1.2.4",
      { after: offMainCommit },
      { sha: offMainCommit },
    );
    expect(() => verifyDeploymentCommit(event, repo)).toThrow(/against origin\/main/);
  });

  it("rejects a tag whose current target differs from the push", () => {
    const event = tagPush(productionRef, { after: mainCommit }, { sha: mainCommit });
    expect(() => verifyDeploymentCommit(event, repo)).toThrow(/against origin\/main/);
  });

  it("rejects a tag when the event and payload point to different commits", () => {
    const event = tagPush(productionRef, { after: mainCommit }, { sha: previousMainCommit });
    expect(() => verifyDeploymentCommit(event, repo)).toThrow(/against origin\/main/);
  });

  it("rejects a tag no longer present", () => {
    const event = tagPush("refs/tags/worker-v1.2.6", { after: mainCommit }, { sha: mainCommit });
    expect(() => verifyDeploymentCommit(event, repo)).toThrow(/against origin\/main/);
  });
});

const stagingId = "11111111-aaaa-4aaa-8aaa-111111111111";
const productionId = "e8886ad5-358d-49dc-9c6d-2c092dc321d8";
const stageHost = "downloads-staging.lijq1103.workers.dev";
const account = "a".repeat(32);
const auth = { CLOUDFLARE_API_TOKEN: "test-deploy-token", CLOUDFLARE_ACCOUNT_ID: account };
const stagingEnv = { ...auth, STAGING_D1_DATABASE_ID: stagingId, STAGING_PUBLIC_DOMAIN: stageHost };
const stagingDatabase = { name: "downloads-staging", uuid: stagingId };

function cloudflareResult(result) {
  return Response.json({ success: true, result });
}

function mockCloudflare(database, subdomain = "lijq1103") {
  return vi
    .fn()
    .mockImplementationOnce(async () => cloudflareResult(database))
    .mockImplementationOnce(async () => cloudflareResult({ subdomain }))
    .mockRejectedValue(new Error("Unexpected Cloudflare request"));
}

describe("isolated Worker deployment", () => {
  it.each([
    [
      "staging",
      stagingEnv,
      "downloads-staging",
      "downloads-staging-releases",
      stageHost,
      stagingDatabase,
      true,
    ],
    [
      "production",
      auth,
      "downloads",
      "inkpoint-releases",
      "download.jiaqi.im",
      { name: "inkpoint-download-analytics", uuid: productionId },
      false,
    ],
  ])(
    "verifies, bundles, migrates, and deploys only %s",
    async (target, env, name, bucket, host, database, workersDev) => {
      const request = mockCloudflare(database);
      const wrangler = vi.fn((args) => {
        const configPath = args[args.indexOf("--config") + 1];
        const config = JSON.parse(readFileSync(configPath, "utf8"));
        expect(request).toHaveBeenCalledTimes(workersDev ? 2 : 1);
        expect(config).toMatchObject({
          name,
          workers_dev: workersDev,
          vars: { PUBLIC_DOMAIN: host, R2_BUCKET_NAME: bucket },
          r2_buckets: [{ binding: "RELEASE_BUCKET", bucket_name: bucket }],
          d1_databases: [
            {
              binding: "DOWNLOAD_ANALYTICS",
              database_id: database.uuid,
              database_name: database.name,
            },
          ],
        });
        expect(config).not.toHaveProperty("route");
        expect(config).not.toHaveProperty("routes");
        expect(config).not.toHaveProperty("account_id");
        expect(config.preview_urls).toBe(workersDev ? undefined : false);
        expect(
          existsSync(
            new URL("migrations/0004_release_upload_generations.sql", pathToFileURL(configPath)),
          ),
        ).toBe(true);
      });

      await deployWorker(target, { env, request, wrangler });
      expect(wrangler).toHaveBeenCalledTimes(3);
      const [[bundleArgs, bundleEnv], [migrationArgs, migrationEnv], [deployArgs, deployEnv]] =
        wrangler.mock.calls;
      expect(bundleArgs).toEqual(
        expect.arrayContaining(["deploy", "--dry-run", "--no-experimental-provision"]),
      );
      expect(bundleEnv).not.toHaveProperty("CLOUDFLARE_API_TOKEN");
      expect(bundleEnv).not.toHaveProperty("CLOUDFLARE_ACCOUNT_ID");
      expect(migrationArgs.slice(0, 5)).toEqual([
        "d1",
        "migrations",
        "apply",
        "DOWNLOAD_ANALYTICS",
        "--remote",
      ]);
      expect(migrationEnv).toMatchObject(auth);
      expect(deployArgs.slice(0, 2)).toEqual(["deploy", "--no-experimental-provision"]);
      expect(deployArgs).not.toContain("--dry-run");
      expect(deployEnv).toMatchObject(auth);

      const api = `https://api.cloudflare.com/client/v4/accounts/${account}`;
      const paths = [`${api}/d1/database/${database.uuid}`];
      if (workersDev) paths.push(`${api}/workers/subdomain`);
      expect(request.mock.calls.map(([url]) => url)).toEqual(paths);
      for (const [, options] of request.mock.calls) {
        expect(options).toMatchObject({
          method: "GET",
          headers: { Authorization: "Bearer test-deploy-token" },
        });
      }
    },
  );

  it.each([
    ["missing deployment token", { CLOUDFLARE_API_TOKEN: "" }],
    ["missing account ID", { CLOUDFLARE_ACCOUNT_ID: "" }],
    ["invalid account ID", { CLOUDFLARE_ACCOUNT_ID: "../some-account" }],
    ["missing staging D1 UUID", { STAGING_D1_DATABASE_ID: "" }],
    ["malformed staging D1 UUID", { STAGING_D1_DATABASE_ID: "downloads-staging" }],
    ["production D1 UUID in staging", { STAGING_D1_DATABASE_ID: productionId.toUpperCase() }],
    ["missing staging hostname", { STAGING_PUBLIC_DOMAIN: "" }],
    ["wrong staging subdomain", { STAGING_PUBLIC_DOMAIN: "downloads-staging.other.workers.dev" }],
    ["production hostname in staging", { STAGING_PUBLIC_DOMAIN: "download.jiaqi.im" }],
    ["URL instead of hostname", { STAGING_PUBLIC_DOMAIN: `https://${stageHost}` }],
  ])("does not contact Cloudflare or Wrangler with %s", async (_label, overrides) => {
    const request = vi.fn();
    const wrangler = vi.fn();
    await expect(
      deployWorker("staging", { env: { ...stagingEnv, ...overrides }, request, wrangler }),
    ).rejects.toThrow(/Cloudflare API token and account ID|STAGING_/);
    expect(request).not.toHaveBeenCalled();
    expect(wrangler).not.toHaveBeenCalled();
  });

  it.each([
    [
      "the wrong D1 name",
      async () => cloudflareResult({ ...stagingDatabase, name: "inkpoint-download-analytics" }),
    ],
    ["the wrong D1 UUID", async () => cloudflareResult({ ...stagingDatabase, uuid: productionId })],
    ["no D1 identity", async () => cloudflareResult({})],
    ["an unsuccessful response", async () => Response.json({ success: false })],
    ["a missing D1 database", async () => new Response(null, { status: 404 })],
    ["a forbidden D1 lookup", async () => new Response(null, { status: 403 })],
    ["an invalid D1 response", async () => new Response("invalid JSON")],
    [
      "a failed D1 lookup",
      async () => {
        throw new Error("network unavailable");
      },
    ],
  ])("performs zero writes when the D1 query returns %s", async (_label, response) => {
    const request = vi.fn(response);
    const wrangler = vi.fn();
    await expect(deployWorker("staging", { env: stagingEnv, request, wrangler })).rejects.toThrow(
      /D1 metadata/,
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(wrangler).not.toHaveBeenCalled();
  });

  it("performs zero writes if the configured account has a different workers.dev subdomain", async () => {
    const request = mockCloudflare(stagingDatabase, "other");
    const wrangler = vi.fn();
    await expect(deployWorker("staging", { env: stagingEnv, request, wrangler })).rejects.toThrow(
      /workers\.dev subdomain/,
    );
    expect(request).toHaveBeenCalledTimes(2);
    expect(wrangler).not.toHaveBeenCalled();
  });

  it("performs zero writes if the workers.dev lookup is unavailable", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(cloudflareResult(stagingDatabase))
      .mockRejectedValue(new Error("lookup failed"));
    const wrangler = vi.fn();
    await expect(deployWorker("staging", { env: stagingEnv, request, wrangler })).rejects.toThrow(
      /workers\.dev metadata/,
    );
    expect(request).toHaveBeenCalledTimes(2);
    expect(wrangler).not.toHaveBeenCalled();
  });

  it("performs zero writes if the production D1 lookup matches staging", async () => {
    const request = mockCloudflare(stagingDatabase);
    const wrangler = vi.fn();
    await expect(
      deployWorker("production", { env: stagingEnv, request, wrangler }),
    ).rejects.toThrow(/D1 metadata/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(wrangler).not.toHaveBeenCalled();
  });

  it("performs zero writes if bundling fails", async () => {
    const wrangler = vi.fn(() => {
      throw new Error("bundle failed");
    });
    await expect(
      deployWorker("staging", {
        env: stagingEnv,
        request: mockCloudflare(stagingDatabase),
        wrangler,
      }),
    ).rejects.toThrow("bundle failed");
    expect(wrangler).toHaveBeenCalledTimes(1);
    expect(wrangler).toHaveBeenCalledWith(
      expect.arrayContaining(["--dry-run"]),
      expect.any(Object),
    );
  });

  it("does not deploy when migrations fail", async () => {
    const wrangler = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error("migration failed");
      });
    await expect(
      deployWorker("staging", {
        env: stagingEnv,
        request: mockCloudflare(stagingDatabase),
        wrangler,
      }),
    ).rejects.toThrow("migration failed");
    expect(wrangler).toHaveBeenCalledTimes(2);
    expect(wrangler.mock.calls[1][0]).toContain("--remote");
  });

  it.each([
    ["staging", stagingEnv],
    ["production", auth],
  ])("dry-runs %s without Cloudflare requests or credentials", async (target, env) => {
    const request = vi.fn();
    const wrangler = vi.fn();
    await deployWorker(target, { dryRun: true, env, request, wrangler });
    expect(request).not.toHaveBeenCalled();
    expect(wrangler).toHaveBeenCalledTimes(1);
    expect(wrangler).toHaveBeenCalledWith(
      expect.arrayContaining(["--dry-run"]),
      expect.not.objectContaining(auth),
    );
  });
});
