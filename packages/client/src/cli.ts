#!/usr/bin/env node
import { runPublishCommand } from "./command.ts";

await runPublishCommand(process.argv.slice(2));
