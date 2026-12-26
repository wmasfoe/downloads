#!/usr/bin/env node
/**
 * @file cli.ts
 * @description `downloads-publish` 命令行入口：CI 与本地发版都用它，GitHub Action 是同一条命令的包装。
 *
 * 刻意不引入参数解析依赖：参数面很小（十来个旗标，全部单值或可重复），
 * 引一个 CLI 框架只会把「发版失败时到底哪个参数没生效」变得更难排查。
 */

import { appendFile } from "node:fs/promises";
import { routes, type ReleaseCategory, type ReleaseChannel } from "@inkpoint/downloads-contract";
import { createDownloadCenter, type PublishFile, type PublishProgressEvent } from "./index.ts";
import { planPublish } from "./plan.ts";

const USAGE = `downloads-publish — publish a release to the download center

Usage:
  downloads-publish --app <app> --version <version> --file <path>... [options]

Required:
  --app <name>              Application id, e.g. inkpoint
  --version <semver>        Version being published, e.g. 0.21.2
  --file <path>...          Files to publish (repeatable; accepts shell-expanded globs)

Options:
  --file-path <path>        Alias of --file (matches the action input name)
  --url <baseUrl>           Download center base URL (env DOWNLOAD_CENTER_URL)
  --token <token>           Publish token (env DOWNLOAD_CENTER_TOKEN)
  --category <name>         desktop | android | ios (inferred for the batch; default desktop)
  --channel <name>          stable | beta (default: stable)
  --notes <text>            Release notes (markdown)
  --notes-file <path>       Read release notes from a file
  --release-notes-url <url> Public changelog URL
  --tag <tag>               Upstream tag name, recorded for traceability
  --concurrency <n>         Parallel uploads (default: 3)
  --dry-run                 Print the publish plan without uploading
  --help                    Show this message

Environment:
  DOWNLOAD_CENTER_URL, DOWNLOAD_CENTER_TOKEN, GITHUB_OUTPUT
`;

interface Args {
  app?: string;
  version?: string;
  files: string[];
  url?: string;
  token?: string;
  category?: string;
  channel?: string;
  notes?: string;
  notesFile?: string;
  releaseNotesUrl?: string;
  tag?: string;
  concurrency?: number;
  dryRun: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { files: [], dryRun: false, help: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      return value;
    };

    switch (arg) {
      case "--app":
        args.app = next();
        break;
      case "--version":
        args.version = next();
        break;
      case "--file":
      case "--file-path":
        args.files.push(next());
        while (argv[i + 1] !== undefined && !argv[i + 1].startsWith("-")) {
          args.files.push(next());
        }
        break;
      case "--url":
        args.url = next();
        break;
      case "--token":
        args.token = next();
        break;
      case "--category":
        args.category = next();
        break;
      case "--channel":
        args.channel = next();
        break;
      case "--notes":
        args.notes = next();
        break;
      case "--notes-file":
        args.notesFile = next();
        break;
      case "--release-notes-url":
        args.releaseNotesUrl = next();
        break;
      case "--tag":
        args.tag = next();
        break;
      case "--concurrency": {
        const parsed = Number(next());
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error("--concurrency must be a positive integer");
        }
        args.concurrency = parsed;
        break;
      }
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  return args;
}

function fail(message: string): never {
  process.stderr.write(`error: ${message}\n\n${USAGE}`);
  process.exit(1);
}

async function readNotes(args: Args): Promise<string | undefined> {
  if (!args.notesFile) return args.notes;
  const { readFile } = await import("node:fs/promises");
  return readFile(args.notesFile, "utf8");
}

function formatEvent(event: PublishProgressEvent): string | undefined {
  switch (event.stage) {
    case "hash":
      return `[${event.index + 1}/${event.total}] hashing ${event.fileName}`;
    case "upload":
      return `[${event.index + 1}/${event.total}] uploading ${event.fileName}`;
    case "uploaded":
      return `[${event.index + 1}/${event.total}] uploaded ${event.fileName}`;
    case "complete":
      return `publishing release ${event.releaseId}`;
  }
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const app = args.app;
  const version = args.version;
  if (!app) fail("--app is required");
  if (!version) fail("--version is required");
  if (args.files.length === 0) fail("at least one --file is required");

  const url = args.url ?? process.env.DOWNLOAD_CENTER_URL;
  if (!url) fail("--url or DOWNLOAD_CENTER_URL is required");

  const token = args.token ?? process.env.DOWNLOAD_CENTER_TOKEN;
  const notes = await readNotes(args);

  const files: PublishFile[] = args.files.map((filePath) => ({ path: filePath }));
  const selection = {
    files,
    category: args.category as ReleaseCategory | undefined,
    channel: args.channel as ReleaseChannel | undefined,
    concurrency: args.concurrency,
  };

  if (args.dryRun) {
    const plan = await planPublish(selection);
    process.stdout.write(`dry run: ${app}@${version} → ${url}\n`);
    for (const { asset, label } of plan.files) {
      const { fileName } = asset;
      const path = routes.asset(app, plan.category, version, fileName);
      process.stdout.write(`  ${fileName} → ${path} (${label})\n`);
    }
    return;
  }

  if (!token) fail("--token or DOWNLOAD_CENTER_TOKEN is required");

  const center = createDownloadCenter({ baseUrl: url, token });
  const result = await center.publish({
    ...selection,
    app,
    version,
    notes,
    releaseNotesUrl: args.releaseNotesUrl,
    tagName: args.tag,
    onProgress: (event) => {
      const line = formatEvent(event);
      if (line) process.stdout.write(`${line}\n`);
    },
  });

  process.stdout.write(
    `published ${result.release.app}@${result.release.version} (${result.release.assets.length} files)\n`,
  );
  await writeGitHubOutput({ releaseId: result.release.id, version: result.release.version });
}

/** 在 Actions 里把结果透出给后续 step；本地运行时该文件不存在，静默跳过。 */
async function writeGitHubOutput(values: Record<string, string>): Promise<void> {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const body = Object.entries(values)
    .map(([key, value]) => `${key}=${value}\n`)
    .join("");
  await appendFile(outputPath, body);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
});
