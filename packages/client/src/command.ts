import { appendFile, readFile } from "node:fs/promises";
import { routes, type ReleaseCategory, type ReleaseChannel } from "@jiaqili/downloads-contract";
import { configFiles, loadConfig } from "./config.ts";
import { createDownloadCenter, type PublishProgressEvent } from "./index.ts";
import { expandFilePatterns } from "./patterns.ts";
import { planPublish } from "./plan.ts";
import { redactPublishText } from "./redact.ts";

const USAGE = `downloads-publish — publish a release to the download center

Usage:
  downloads-publish --app <app> --version <version> --file <path>... [options]
  downloads-publish --version <version> --category <name> [--config <path>] [options]

Options:
  --app <name>              Application id (overrides config)
  --version <semver>        Required version being published
  --file <path>...          Files to publish (repeatable; overrides config files)
  --file-path <path>        Alias of --file
  --config <path>           Trusted config (default: ./downloads.config.ts if needed)
  --url <baseUrl>           Download center base URL (env DOWNLOAD_CENTER_URL)
  --token <token>           Publish token (prefer env DOWNLOAD_CENTER_TOKEN in CI)
  --category <name>         desktop | android | ios (required when using config files)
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
  config?: string;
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

function parseArgs(argv: string[]): Args {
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
      case "--config":
        args.config = next();
        if (!args.config.trim()) throw new Error("--config must be a nonempty path");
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
        throw new Error(
          arg.startsWith("-") ? `unknown option: ${arg}` : "unexpected positional argument",
        );
    }
  }

  return args;
}

function formatEvent(event: PublishProgressEvent): string {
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

/** Action filenames arrive as patterns. CLI arguments already contain shell-expanded paths. */
export async function runPublishCommand(argv: string[], filePatterns: readonly string[] = []) {
  const envToken = process.env.DOWNLOAD_CENTER_TOKEN;
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${singleLine(redactPublishText(message, envToken))}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const token = args.token ?? envToken;
  const safe = (message: string) => singleLine(redactPublishText(message, token));
  const log = (message: string) => process.stdout.write(`${safe(message)}\n`);
  try {
    await publish(args, filePatterns, token, log);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`error: ${safe(message)}\n`);
    process.exitCode = 1;
  }
}

function singleLine(value: string): string {
  // Keep user-controlled text on the prefixed log line, including in GitHub Actions.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, (char) => JSON.stringify(char).slice(1, -1));
}

async function publish(
  args: Args,
  filePatterns: readonly string[],
  token: string | undefined,
  log: (message: string) => void,
) {
  const version = args.version;
  if (!version) throw new Error("--version is required");
  const url = args.url ?? process.env.DOWNLOAD_CENTER_URL;
  if (!url) throw new Error("--url or DOWNLOAD_CENTER_URL is required");

  const cwd = process.cwd();
  const hasExplicitFiles = args.files.length > 0 || filePatterns.length > 0;
  const loaded =
    args.config !== undefined || !args.app || !hasExplicitFiles
      ? await loadConfig(cwd, args.config)
      : undefined;
  const app = args.app ?? loaded?.config.app;
  if (!app) throw new Error("--app or downloads config app is required");
  let files;
  if (filePatterns.length) {
    files = await expandFilePatterns(filePatterns, cwd);
  } else if (args.files.length) {
    files = args.files.map((path) => ({ path }));
  } else {
    if (!loaded) throw new Error("at least one --file or downloads config files are required");
    const patterns = configFiles(loaded.config, args.category);
    files = await expandFilePatterns(patterns, loaded.directory);
  }

  const selection = {
    files,
    category: args.category as ReleaseCategory | undefined,
    channel: args.channel as ReleaseChannel | undefined,
    concurrency: args.concurrency,
  };
  const notes = args.notesFile ? await readFile(args.notesFile, "utf8") : args.notes;

  if (args.dryRun) {
    const plan = await planPublish(selection);
    log(`dry run: ${app}@${version} → ${url}`);
    for (const { asset, label } of plan.files) {
      const { fileName } = asset;
      const path = routes.asset(app, plan.category, version, fileName);
      log(`  ${fileName} → ${path} (${label})`);
    }
    return;
  }

  if (!token) throw new Error("--token or DOWNLOAD_CENTER_TOKEN is required");

  const center = createDownloadCenter({ baseUrl: url, token });
  const result = await center.publish({
    ...selection,
    app,
    version,
    notes,
    releaseNotesUrl: args.releaseNotesUrl,
    tagName: args.tag,
    onProgress: (event) => log(formatEvent(event)),
  });

  log(
    `published ${result.release.app}@${result.release.version} (${result.release.assets.length} files)`,
  );
  await writeGitHubOutput({ releaseId: result.release.id, version: result.release.version }, token);
}

async function writeGitHubOutput(values: Record<string, string>, token: string): Promise<void> {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const body = Object.entries(values)
    .map(([key, value]) => {
      if (
        typeof value !== "string" ||
        /[\r\n]/.test(value) ||
        redactPublishText(value, token) !== value
      ) {
        throw new Error(`invalid GitHub output value for ${key}`);
      }
      return `${key}=${value}\n`;
    })
    .join("");
  await appendFile(outputPath, body);
}
