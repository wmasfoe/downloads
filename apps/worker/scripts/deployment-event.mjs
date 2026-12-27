import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const mainRef = "refs/heads/main";
const mainTrackingRef = "refs/remotes/origin/main";
const productionTag =
  /^refs\/tags\/worker-v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
const shaPattern = /^[0-9a-f]{40}$/;
const absentSha = "0".repeat(40);

export function pushTarget({ name, ref, refType, sha, payload }) {
  if (
    name !== "push" ||
    typeof ref !== "string" ||
    ref !== ref.trim() ||
    !payload ||
    payload.ref !== ref ||
    payload.deleted !== false ||
    sha?.length !== 40 ||
    !shaPattern.test(sha) ||
    sha === absentSha ||
    payload.after?.length !== 40 ||
    !shaPattern.test(payload.after) ||
    payload.after === absentSha
  ) {
    return null;
  }

  if (refType === "branch" && ref === mainRef && payload.after === sha) return "staging";
  if (
    refType === "tag" &&
    productionTag.test(ref) &&
    payload.created === true &&
    payload.forced === false &&
    payload.before === absentSha
  ) {
    return "production";
  }
  return null;
}

export function readGitHubEvent(env) {
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_EVENT_NAME !== "push") {
    throw new Error("Remote Worker deployments require an eligible GitHub Actions push.");
  }
  return {
    name: env.GITHUB_EVENT_NAME,
    ref: env.GITHUB_REF,
    refType: env.GITHUB_REF_TYPE,
    sha: env.GITHUB_SHA,
    payload: JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")),
  };
}

export function verifyDeploymentCommit(event, cwd = process.cwd()) {
  const environment = pushTarget(event);
  if (!environment) throw new Error("This push cannot deploy a Worker.");

  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const peelCommit = (ref) => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
  try {
    const commit = peelCommit(event.sha);
    if (peelCommit(event.payload.after) !== commit) {
      throw new Error("The push payload and GitHub SHA resolve to different commits.");
    }
    if (environment === "production" && peelCommit(event.ref) !== commit) {
      throw new Error("The current tag and the push resolve to different commits.");
    }
    git("merge-base", "--is-ancestor", commit, mainTrackingRef);
    return { environment, commit };
  } catch (error) {
    throw new Error("Cannot verify the push commit and ref against origin/main.", { cause: error });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { environment, commit } = verifyDeploymentCommit(readGitHubEvent(process.env));
    appendFileSync(process.env.GITHUB_OUTPUT, `environment=${environment}\ncommit=${commit}\n`);
    console.log(`Verified ${environment} deployment for ${commit}.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
