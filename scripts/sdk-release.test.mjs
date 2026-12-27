import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pushTarget } from "../apps/worker/scripts/deployment-event.mjs";
import { lookupIntegrity, publishArchives, readArchives } from "./sdk-release-artifacts.mjs";
import { sdkPackages } from "./sdk-release-packages.mjs";
import { getSdkRelease, releaseBranch } from "./sdk-release-plan.mjs";

const repository = "wmasfoe/downloads";
const sha = "a".repeat(40);
const before = "b".repeat(40);
const bot = "sdk-release[bot]";
const event = { ref: "refs/heads/main", before, after: sha };
const pull = {
  merged_at: "2026-01-01T00:00:00Z",
  merge_commit_sha: sha,
  base: { ref: "main", repo: { full_name: repository } },
  head: { ref: releaseBranch, repo: { full_name: repository } },
  user: { login: bot, type: "Bot" },
};
const plan = {
  event,
  eventName: "push",
  repository,
  sha,
  bot,
  manifestsChanged: () => true,
  readVersions: (ref) => (ref === before ? ["0.1.0", "0.1.0"] : ["0.2.0", "0.2.0"]),
  associatedPulls: async () => [pull],
  checkChanges: () => {},
};
const rejectRead = () => assert.fail("this event should have been rejected before reading Git");
const rejectPublish = () => assert.fail("lookup must succeed for both archives before publishing");

test("only an authenticated same-repo Changesets merge can propose a release", async () => {
  const changes = [];
  assert.equal(
    await getSdkRelease({ ...plan, checkChanges: (...args) => changes.push(args) }),
    "0.2.0",
  );
  assert.deepEqual(changes, [[before, sha, "0.2.0"]]);
});

test("tag pushes, PR events, forced updates and initial branch creation are ignored", async () => {
  for (const updatedEvent of [
    { ...event, ref: "refs/tags/v0.2.0" },
    { ...event, forced: true },
    { ...event, before: "0".repeat(40) },
  ]) {
    assert.equal(
      await getSdkRelease({ ...plan, event: updatedEvent, manifestsChanged: rejectRead }),
      "",
    );
  }
  assert.equal(
    await getSdkRelease({ ...plan, eventName: "pull_request", manifestsChanged: rejectRead }),
    "",
  );
});

test("ordinary merges, fake release branches from forks and unmerged PRs do not release", async () => {
  for (const pr of [
    { ...pull, head: { ...pull.head, ref: "feature/sdk" } },
    { ...pull, head: { ...pull.head, repo: { full_name: "someone/downloads" } } },
    { ...pull, merged_at: null },
    { ...pull, merge_commit_sha: before },
  ]) {
    assert.equal(await getSdkRelease({ ...plan, associatedPulls: async () => [pr] }), "");
  }
  assert.equal(await getSdkRelease({ ...plan, associatedPulls: async () => [] }), "");
});

test("SDK release and Worker deployment gates select independent targets", async (t) => {
  const cases = [
    ["feature PR", "pull_request", "branch", "refs/heads/feature", false, false, null, ""],
    ["feature push", "push", "branch", "refs/heads/feature", true, false, null, ""],
    ["ordinary main push", "push", "branch", "refs/heads/main", false, false, "staging", ""],
    ["SDK release on main", "push", "branch", "refs/heads/main", false, true, "staging", "0.2.0"],
    ["new Worker tag", "push", "tag", "refs/tags/worker-v1.2.3", true, false, "production", ""],
    ["SDK release tag", "push", "tag", "refs/tags/@jiaqili/downloads@0.2.0", true, false, null, ""],
    ["existing Action tag", "push", "tag", "refs/tags/v1", true, false, null, ""],
    ["future Action tag", "push", "tag", "refs/tags/v2", true, false, null, ""],
  ];
  for (const [name, eventName, refType, ref, created, release, worker, version] of cases) {
    await t.test(name, async () => {
      const payload = {
        ...event,
        ref,
        created,
        forced: false,
        deleted: false,
        before: created ? "0".repeat(40) : before,
      };
      assert.equal(pushTarget({ name: eventName, ref, refType, sha, payload }), worker);
      assert.equal(
        await getSdkRelease({
          ...plan,
          event: payload,
          eventName,
          manifestsChanged: () => release,
        }),
        version,
      );
    });
  }
});

test("no manifest changes or identical versions do not release", async () => {
  assert.equal(
    await getSdkRelease({
      ...plan,
      manifestsChanged: () => false,
      associatedPulls: () => assert.fail("unchanged manifests should skip the API"),
    }),
    "",
  );
  assert.equal(await getSdkRelease({ ...plan, readVersions: () => ["0.1.0", "0.1.0"] }), "");
});

test("wrong bot, mismatched packages, downgrades and missing changesets fail closed", async () => {
  await assert.rejects(
    getSdkRelease({ ...plan, bot: "another[bot]" }),
    /configured SDK release App/,
  );
  await assert.rejects(
    getSdkRelease({
      ...plan,
      readVersions: (ref) => (ref === before ? ["0.1.0", "0.1.0"] : ["0.2.0", "0.1.0"]),
    }),
    /matching stable versions/,
  );
  await assert.rejects(
    getSdkRelease({
      ...plan,
      readVersions: (ref) => (ref === before ? ["0.2.0", "0.2.0"] : ["0.1.0", "0.1.0"]),
    }),
    /must increase/,
  );
  await assert.rejects(
    getSdkRelease({
      ...plan,
      checkChanges: () => {
        throw new Error("no changeset consumed");
      },
    }),
    /no changeset consumed/,
  );
});

const archives = sdkPackages.map(({ name }, index) => ({
  name,
  version: "0.2.0",
  integrity: `sha512-fixture-${index}`,
}));

test("publishes the contract before the SDK and skips both on the same-version rerun", async () => {
  const registry = new Map();
  const writes = [];
  const publisher = {
    lookup: async ({ name }) => registry.get(name) ?? null,
    publish: async ({ name, integrity }) => {
      writes.push(name);
      registry.set(name, integrity);
    },
  };
  await publishArchives(archives, publisher);
  await publishArchives(archives, publisher);
  assert.deepEqual(
    writes,
    sdkPackages.map(({ name }) => name),
  );
});

test("a rejected contract publish stops the SDK and a later run resumes safely", async () => {
  const writes = [];
  await assert.rejects(
    publishArchives(archives, {
      lookup: async () => null,
      publish: async ({ name }) => {
        writes.push(name);
        throw new Error("registry rejected the contract");
      },
    }),
    /rejected the contract/,
  );
  assert.deepEqual(writes, [sdkPackages[0].name]);
});

test("retry after a failed SDK publish skips the existing contract", async () => {
  const state = new Map();
  let failSdk = true;
  const writes = [];
  const publisher = {
    lookup: async ({ name }) => state.get(name) ?? null,
    publish: async ({ name, integrity }) => {
      writes.push(name);
      if (name === sdkPackages[1].name && failSdk) throw new Error("registry rejected the SDK");
      state.set(name, integrity);
    },
  };
  await assert.rejects(publishArchives(archives, publisher), /rejected the SDK/);
  failSdk = false;
  await publishArchives(archives, publisher);
  assert.deepEqual(writes, [sdkPackages[0].name, sdkPackages[1].name, sdkPackages[1].name]);
});

test("an integrity conflict or transient lookup error blocks both uploads", async () => {
  await assert.rejects(
    publishArchives(archives, {
      lookup: async ({ name }) => (name === sdkPackages[1].name ? "sha512-different" : null),
      publish: rejectPublish,
    }),
    /different contents/,
  );
  await assert.rejects(
    publishArchives(archives, {
      lookup: async () => {
        throw new Error("registry unavailable");
      },
      publish: rejectPublish,
    }),
    /registry unavailable/,
  );
});

test("the registry lookup treats only 404 as absent and checks response identity", async () => {
  const [{ name, version, integrity }] = archives;
  const request = (body, status) => async (url) => {
    assert.equal(url, `https://registry.npmjs.org/${encodeURIComponent(name)}/${version}`);
    return new Response(body, { status });
  };
  assert.equal(await lookupIntegrity(archives[0], request(null, 404)), null);
  await assert.rejects(lookupIntegrity(archives[0], request(null, 503)), /503/);
  await assert.rejects(lookupIntegrity(archives[0], request("{}", 200)), /Unexpected npm metadata/);
  const body = JSON.stringify({ name, version, dist: { integrity } });
  assert.equal(await lookupIntegrity(archives[0], request(body, 200)), integrity);
});

test("tarball validation checks entrypoints, public access and the exact contract dependency", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "sdk-release-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "package", "dist"), { recursive: true });
  writeFileSync(join(directory, "package", "dist", "index.js"), "");
  writeFileSync(join(directory, "package", "dist", "index.d.ts"), "");
  const pack = ({ name, archive }, extra = {}) => {
    writeFileSync(
      join(directory, "package", "package.json"),
      JSON.stringify({
        name,
        version: "0.2.0",
        publishConfig: { access: "public" },
        main: "./dist/index.js",
        types: "./dist/index.d.ts",
        ...extra,
      }),
    );
    execFileSync("tar", ["-czf", join(directory, archive), "-C", directory, "package"]);
  };
  const [contract, sdk] = sdkPackages;
  const dependencies = { [contract.name]: "0.2.0" };
  pack(contract);
  pack(sdk, { dependencies });
  assert.deepEqual(
    readArchives(directory, "0.2.0").map(({ name }) => name),
    [contract.name, sdk.name],
  );
  pack(sdk, { dependencies: { [contract.name]: "workspace:*" } });
  assert.throws(() => readArchives(directory, "0.2.0"), /unresolved local dependency/);
  pack(sdk, { dependencies: { [contract.name]: "^0.2.0" } });
  assert.throws(() => readArchives(directory, "0.2.0"), /exact contract version/);
  pack(sdk, { dependencies, main: "./dist/missing.js" });
  assert.throws(() => readArchives(directory, "0.2.0"), /missing a built entrypoint/);
  pack(sdk, { dependencies, publishConfig: { access: "restricted" } });
  assert.throws(() => readArchives(directory, "0.2.0"), /must contain public package/);
});
