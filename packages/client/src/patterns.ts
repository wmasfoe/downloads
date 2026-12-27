import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { PublishFile } from "./index.ts";

async function pathInfo(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return undefined;
  }
}

/** Each line is a literal path first, then a glob. Shell syntax is never evaluated. */
export async function expandFilePatterns(patterns: readonly string[], directory: string) {
  const files: PublishFile[] = [];
  for (const pattern of patterns) {
    const literal = resolve(directory, pattern);
    if (await pathInfo(literal)) {
      files.push({ path: literal });
      continue;
    }

    const { glob } = await import("node:fs/promises");
    if (typeof glob !== "function") throw new Error("file patterns require Node.js 22.18 or newer");
    const matches: string[] = [];
    for await (const path of glob(pattern, { cwd: directory })) {
      const absolute = resolve(directory, path);
      if ((await pathInfo(absolute))?.isFile()) matches.push(absolute);
    }
    if (!matches.length) throw new Error(`no files matched '${pattern}'`);
    for (const path of matches.toSorted()) files.push({ path });
  }
  return files;
}
