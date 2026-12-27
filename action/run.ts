import { runPublishCommand } from "../packages/client/src/command.ts";

const inputs = {
  app: "INPUT_APP",
  version: "INPUT_VERSION",
  config: "INPUT_CONFIG",
  category: "INPUT_CATEGORY",
  channel: "INPUT_CHANNEL",
  notes: "INPUT_NOTES",
  "notes-file": "INPUT_NOTES_FILE",
  "release-notes-url": "INPUT_RELEASE_NOTES_URL",
  tag: "INPUT_TAG",
  concurrency: "INPUT_CONCURRENCY",
};

const args: string[] = [];
for (const [name, variable] of Object.entries(inputs)) {
  const value = process.env[variable];
  if (value) args.push(`--${name}`, value);
}
const files = (process.env.INPUT_FILES ?? "").split(/\r?\n/).filter((line) => line.trim());
await runPublishCommand(args, files);
