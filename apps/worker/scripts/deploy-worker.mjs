import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readGitHubEvent, verifyDeploymentCommit } from "./deployment-event.mjs";

const workerDir = fileURLToPath(new URL("../", import.meta.url));
const wranglerBin = join(workerDir, "node_modules/wrangler/bin/wrangler.js");
const databaseBinding = "DOWNLOAD_ANALYTICS";
const productionDatabaseId = "e8886ad5-358d-49dc-9c6d-2c092dc321d8";
const stagingDomain = "downloads-staging.lijq1103.workers.dev";
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const usage =
  "Usage: pnpm --filter @inkpoint/downloads-worker run deploy <staging|production> [--dry-run]";

function targetConfig(environment, env) {
  const staging = environment === "staging";
  const stagingId = staging ? env.STAGING_D1_DATABASE_ID?.toLowerCase() : undefined;
  if (staging) {
    if (
      stagingId?.length !== 36 ||
      !uuidPattern.test(stagingId) ||
      stagingId === productionDatabaseId
    ) {
      throw new Error("Set STAGING_D1_DATABASE_ID to the existing staging D1 UUID.");
    }
    if (env.STAGING_PUBLIC_DOMAIN !== stagingDomain) {
      throw new Error(`Set STAGING_PUBLIC_DOMAIN to ${stagingDomain} (host only).`);
    }
  }

  const bucket = staging ? "downloads-staging-releases" : "inkpoint-releases";
  return {
    name: staging ? "downloads-staging" : "downloads",
    main: join(workerDir, "src/index.ts"),
    compatibility_date: "2024-09-01",
    workers_dev: staging,
    ...(staging ? {} : { preview_urls: false }),
    vars: {
      GITHUB_REPO: "wmasfoe/md-editor",
      DEFAULT_APP: "inkpoint",
      PUBLIC_DOMAIN: staging ? env.STAGING_PUBLIC_DOMAIN : "download.jiaqi.im",
      R2_BUCKET_NAME: bucket,
      R2_PRESIGN_EXPIRES: "3600",
    },
    r2_buckets: [{ binding: "RELEASE_BUCKET", bucket_name: bucket }],
    d1_databases: [
      {
        binding: databaseBinding,
        database_name: staging ? "downloads-staging" : "inkpoint-download-analytics",
        database_id: staging ? stagingId : productionDatabaseId,
      },
    ],
  };
}

function credentials(env) {
  const token = env.CLOUDFLARE_API_TOKEN;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || /\s/.test(token) || account?.length !== 32 || !/^[0-9a-f]{32}$/.test(account)) {
    throw new Error("Set the selected GitHub Environment's Cloudflare API token and account ID.");
  }
  return { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account };
}

async function cloudflareMetadata(path, description, auth, request) {
  const account = auth.CLOUDFLARE_ACCOUNT_ID;
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/${path}`;
  try {
    const response = await request(url, {
      method: "GET",
      headers: { Authorization: `Bearer ${auth.CLOUDFLARE_API_TOKEN}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const body = await response.json();
    if (body.success !== true || !body.result) throw new Error("Invalid Cloudflare response");
    return body.result;
  } catch {
    throw new Error(`Cannot read ${description}.`);
  }
}

async function verifyBindings(config, auth, request) {
  const [database] = config.d1_databases;
  const result = await cloudflareMetadata(
    `d1/database/${database.database_id}`,
    `D1 metadata for ${database.database_name}`,
    auth,
    request,
  );
  if (result?.uuid !== database.database_id || result?.name !== database.database_name) {
    throw new Error(
      `D1 metadata does not match the configured UUID and name for ${database.database_name}.`,
    );
  }
  if (config.workers_dev) {
    const { subdomain } = await cloudflareMetadata(
      "workers/subdomain",
      "workers.dev metadata",
      auth,
      request,
    );
    if (`${config.name}.${subdomain}.workers.dev` !== config.vars.PUBLIC_DOMAIN) {
      throw new Error("Cloudflare's workers.dev subdomain does not match STAGING_PUBLIC_DOMAIN.");
    }
  }
}

function runWrangler(args, env) {
  execFileSync(process.execPath, [wranglerBin, ...args], {
    cwd: workerDir,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...env },
    stdio: "inherit",
  });
}

export async function deployWorker(
  environment,
  { dryRun = false, env = process.env, request = fetch, wrangler = runWrangler } = {},
) {
  if (environment !== "staging" && environment !== "production") {
    throw new Error(usage);
  }
  const config = targetConfig(environment, env);
  const auth = dryRun ? null : credentials(env);
  if (auth) {
    await verifyBindings(config, auth, request);
  }

  const temp = mkdtempSync(join(tmpdir(), "downloads-deploy-"));
  try {
    const file = join(temp, "wrangler.json");
    const envFile = join(temp, "empty.env");
    symlinkSync(join(workerDir, "migrations"), join(temp, "migrations"), "junction");
    writeFileSync(file, JSON.stringify(config));
    writeFileSync(envFile, "");

    const options = ["--config", file, "--env-file", envFile];
    const deploy = ["deploy", "--no-experimental-provision", ...options];
    const localEnv = { HOME: temp, USERPROFILE: temp, CI: "true", WRANGLER_SEND_METRICS: "false" };
    wrangler([...deploy, "--dry-run", "--outdir", join(temp, "bundle")], localEnv);
    if (auth) {
      const remoteEnv = { ...localEnv, ...auth };
      wrangler(["d1", "migrations", "apply", databaseBinding, "--remote", ...options], remoteEnv);
      wrangler(deploy, remoteEnv);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const [environment, mode, ...rest] = process.argv.slice(2);
    if (!environment || rest.length > 0 || (mode !== undefined && mode !== "--dry-run")) {
      throw new Error(usage);
    }
    const dryRun = mode === "--dry-run";
    if (!dryRun) {
      const verified = verifyDeploymentCommit(readGitHubEvent(process.env));
      const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
      if (
        verified.environment !== environment ||
        verified.commit !== commit ||
        process.env.WORKER_DEPLOY_COMMIT !== commit
      ) {
        throw new Error("The verified GitHub push does not match this Worker target or checkout.");
      }
    }
    await deployWorker(environment, { dryRun });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
