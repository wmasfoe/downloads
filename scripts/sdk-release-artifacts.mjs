import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sdkPackages, stableVersion } from "./sdk-release-packages.mjs";

const registry = "https://registry.npmjs.org";

export function readArchives(directory, version) {
  if (!stableVersion(version)) throw new Error("Expected a stable SDK release version.");
  return sdkPackages.map(({ name, archive }, index) => {
    const path = resolve(directory, archive);
    const list = execFileSync("tar", ["-tzf", path], { encoding: "utf8" }).trim().split("\n");
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOzf", path, "package/package.json"], { encoding: "utf8" }),
    );
    if (
      manifest.name !== name ||
      manifest.version !== version ||
      manifest.private ||
      manifest.publishConfig?.access !== "public"
    ) {
      throw new Error(`${archive} must contain public package ${name}@${version}.`);
    }
    for (const field of [
      "dependencies",
      "peerDependencies",
      "optionalDependencies",
      "devDependencies",
    ]) {
      if (
        Object.values(manifest[field] ?? {}).some((range) =>
          /^(workspace|catalog|link|file):/.test(range),
        )
      ) {
        throw new Error(`${archive} contains an unresolved local dependency.`);
      }
    }
    const entrypoints = [manifest.main, manifest.types, ...Object.values(manifest.bin ?? {})];
    for (const entry of Object.values(manifest.exports ?? {})) {
      entrypoints.push(entry.import, entry.types);
    }
    if (
      entrypoints.some(
        (entry) => !entry?.startsWith("./dist/") || !list.includes(`package/${entry.slice(2)}`),
      )
    ) {
      throw new Error(`${archive} is missing a built entrypoint.`);
    }
    if (index === 1 && manifest.dependencies?.[sdkPackages[0].name] !== version) {
      throw new Error(`The SDK tarball must depend on the exact contract version ${version}.`);
    }
    const integrity = `sha512-${createHash("sha512").update(readFileSync(path)).digest("base64")}`;
    return { name, version, path, integrity };
  });
}

export async function lookupIntegrity({ name, version }, request = fetch) {
  const response = await request(`${registry}/${encodeURIComponent(name)}/${version}`, {
    headers: { "Cache-Control": "no-cache" },
    signal: AbortSignal.timeout(20_000),
    redirect: "error",
  });
  if (response.status === 404) return null;
  if (!response.ok)
    throw new Error(`npm lookup for ${name}@${version} failed (${response.status}).`);
  const metadata = await response.json();
  if (metadata.name !== name || metadata.version !== version || !metadata.dist?.integrity) {
    throw new Error(`Unexpected npm metadata for ${name}@${version}.`);
  }
  return metadata.dist.integrity;
}

export async function publishArchives(archives, { lookup, publish }) {
  // Preflight both versions before writing either one. A rerun uses the same immutable tarballs.
  const existing = await Promise.all(archives.map((archive) => lookup(archive)));
  for (const [index, { name, version, integrity }] of archives.entries()) {
    if (existing[index] !== null && existing[index] !== integrity) {
      throw new Error(`npm already has different contents for ${name}@${version}.`);
    }
  }
  for (const [index, archive] of archives.entries()) {
    if (existing[index] === archive.integrity) {
      console.log(`Already published: ${archive.name}@${archive.version}`);
    } else {
      await publish(archive);
    }
  }
}

async function main() {
  const [command, directory, version] = process.argv.slice(2);
  if (!directory || !stableVersion(version) || !["pack", "publish"].includes(command)) {
    throw new Error(
      "Usage: node scripts/sdk-release-artifacts.mjs <pack|publish> <directory> <version>",
    );
  }
  if (command === "pack") {
    mkdirSync(directory, { recursive: true });
    for (const { dir, archive } of sdkPackages) {
      execFileSync("pnpm", ["pack", "--out", resolve(directory, archive)], {
        cwd: dir,
        stdio: "inherit",
      });
    }
    readArchives(directory, version);
    return;
  }

  if (process.env.GITHUB_ACTIONS !== "true" || !process.env.ACTIONS_ID_TOKEN_REQUEST_URL) {
    throw new Error("SDK publishing requires the GitHub Actions OIDC job.");
  }
  await publishArchives(readArchives(directory, version), {
    lookup: lookupIntegrity,
    publish: ({ path }) =>
      execFileSync(
        "npm",
        ["publish", path, "--access=public", "--ignore-scripts", `--registry=${registry}`],
        {
          stdio: "inherit",
        },
      ),
  });
}

if (import.meta.main) await main();
