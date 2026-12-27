import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { ReleaseCategory } from "@jiaqili/downloads-contract";

const categories = ["desktop", "android", "ios"] as const satisfies readonly ReleaseCategory[];

export interface DownloadsConfig {
  app: string;
  desktop?: { files: readonly string[] };
  android?: { files: readonly string[] };
  ios?: { files: readonly string[] };
}

/** Type a repository's default configuration export. Its paths are resolved by the CLI. */
export function defineConfig(config: DownloadsConfig): DownloadsConfig {
  return config;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateConfig(config: unknown, path: string): asserts config is DownloadsConfig {
  if (!isRecord(config) || typeof config.app !== "string" || !config.app.trim()) {
    throw new Error(`downloads config must default export an object with an app: ${path}`);
  }
  if (Object.keys(config).some((key) => !["app", ...categories].includes(key))) {
    throw new Error(`downloads config only supports app, desktop, android and ios: ${path}`);
  }
  for (const category of categories) {
    const section = config[category];
    if (section === undefined) continue;
    if (
      !isRecord(section) ||
      Object.keys(section).some((key) => key !== "files") ||
      !Array.isArray(section.files) ||
      section.files.some((file: unknown) => typeof file !== "string" || !file.trim())
    ) {
      throw new Error(`downloads config ${category}.files must be an array of paths: ${path}`);
    }
  }
}

export async function loadConfig(cwd: string, configPath?: string) {
  const path = resolve(cwd, configPath ?? "downloads.config.ts");
  try {
    if (!(await stat(path)).isFile()) throw new Error(`downloads config is not a file: ${path}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    if (configPath === undefined) return undefined;
    throw new Error(`downloads config not found: ${path}`, { cause: error });
  }

  let config: unknown;
  try {
    ({ default: config } = await import(pathToFileURL(path).href));
  } catch (error) {
    // Module errors can quote executable source (including values read from the environment).
    const code = (error as NodeJS.ErrnoException | null)?.code;
    const detail = typeof code === "string" && /^ERR_[A-Z0-9_]+$/.test(code) ? ` (${code})` : "";
    throw new Error(`could not load downloads config: ${path}${detail}`, { cause: error });
  }
  validateConfig(config, path);
  return { config, directory: dirname(path) };
}

export function configFiles(config: DownloadsConfig, category?: string): readonly string[] {
  if (category === undefined) throw new Error("--category is required when using config files");
  if (category !== "desktop" && category !== "android" && category !== "ios") {
    throw new Error("category must be one of desktop, android, ios");
  }
  const files = config[category]?.files;
  if (!files?.length) throw new Error(`downloads config has no files for ${category}`);
  return files;
}
