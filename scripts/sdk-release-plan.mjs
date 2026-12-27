import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { sdkPackages, stableVersion } from "./sdk-release-packages.mjs";

export const releaseBranch = "changeset-release/main";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trimEnd();

export async function getSdkRelease({
  event,
  eventName,
  repository,
  sha,
  bot,
  manifestsChanged,
  readVersions,
  associatedPulls,
  checkChanges,
}) {
  if (
    eventName !== "push" ||
    event.ref !== "refs/heads/main" ||
    event.created ||
    event.deleted ||
    event.forced ||
    event.after !== sha ||
    !/^[a-f\d]{40}$/.test(sha) ||
    !/^[a-f\d]{40}$/.test(event.before) ||
    event.before === "0".repeat(40)
  ) {
    return "";
  }

  if (!manifestsChanged(event.before, sha)) return "";

  const pulls = await associatedPulls(sha);
  const release = pulls.find(
    (pull) =>
      pull.merged_at &&
      pull.merge_commit_sha === sha &&
      pull.base.ref === "main" &&
      pull.base.repo?.full_name === repository &&
      pull.head.ref === releaseBranch &&
      pull.head.repo?.full_name === repository,
  );
  if (!release) return "";

  const previous = readVersions(event.before);
  const current = readVersions(sha);
  if (previous.every((version, index) => version === current[index])) return "";

  if (!bot || release.user?.type !== "Bot" || release.user.login !== bot) {
    throw new Error("The version PR was not opened by the configured SDK release App.");
  }

  const [oldVersion, oldSdkVersion] = previous;
  const [version, sdkVersion] = current;
  if (
    !stableVersion(oldVersion) ||
    !stableVersion(version) ||
    oldSdkVersion !== oldVersion ||
    sdkVersion !== version
  ) {
    throw new Error("Both SDK packages must move together between matching stable versions.");
  }
  const next = version.split(".").map(BigInt);
  const old = oldVersion.split(".").map(BigInt);
  const firstChange = next.findIndex((part, index) => part !== old[index]);
  if (next[firstChange] <= old[firstChange]) {
    throw new Error("The SDK release version must increase.");
  }

  checkChanges(event.before, sha, version);
  return version;
}

async function main() {
  const {
    GITHUB_EVENT_PATH,
    GITHUB_EVENT_NAME,
    GITHUB_REPOSITORY,
    GITHUB_API_URL,
    GITHUB_SHA,
    GITHUB_OUTPUT,
    GH_TOKEN,
    RELEASE_APP_BOT,
  } = process.env;
  const releaseVersion = await getSdkRelease({
    event: JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8")),
    eventName: GITHUB_EVENT_NAME,
    repository: GITHUB_REPOSITORY,
    sha: GITHUB_SHA,
    bot: RELEASE_APP_BOT,
    manifestsChanged: (before, after) =>
      Boolean(
        git(
          "diff",
          "--name-only",
          before,
          after,
          "--",
          ...sdkPackages.map(({ dir }) => `${dir}/package.json`),
        ),
      ),
    readVersions: (ref) =>
      sdkPackages.map(({ name, dir }) => {
        const manifest = JSON.parse(git("show", `${ref}:${dir}/package.json`));
        if (manifest.name !== name || manifest.private) {
          throw new Error(`Unexpected package manifest for ${name} at ${ref}.`);
        }
        return manifest.version;
      }),
    associatedPulls: async (sha) => {
      const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/commits/${sha}/pulls?per_page=100`;
      const response = await fetch(url, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${GH_TOKEN}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok)
        throw new Error(`GitHub could not list associated PRs (${response.status}).`);
      return response.json();
    },
    checkChanges: (before, after, version) => {
      git("merge-base", "--is-ancestor", before, after);
      const removed = git(
        "diff",
        "--name-only",
        "--diff-filter=D",
        before,
        after,
        "--",
        ".changeset",
      );
      if (
        !removed.split("\n").some((file) => /^\.changeset\/(?!README\.md$)[^/]+\.md$/.test(file))
      ) {
        throw new Error("The version PR must consume a changeset.");
      }
      for (const { dir } of sdkPackages) {
        const file = `${dir}/CHANGELOG.md`;
        const headings = git("show", `${after}:${file}`).split("\n");
        if (
          headings.find((line) => line.startsWith("## ")) !== `## ${version}` ||
          !git("diff", "--name-only", before, after, "--", file)
        ) {
          throw new Error(`${file} must contain a new entry for ${version}.`);
        }
      }
    },
  });
  console.log(
    releaseVersion
      ? `Verified SDK release ${releaseVersion}.`
      : "No merged SDK version PR on this push.",
  );
  appendFileSync(GITHUB_OUTPUT, `version=${releaseVersion}\n`);
}

if (import.meta.main) await main();
