#!/usr/bin/env bun
import { runCli } from "../src/ui/web/cli.ts";

process.exit(await runCli(process.argv.slice(2)));
