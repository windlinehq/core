#!/usr/bin/env bun
import { runCli } from "../src/cli";

const args = process.argv.slice(2);
const rawConfig = args.length === 2 && args[0] === "config" && args[1] === "show";
process.exitCode = await runCli(args, {
  out(line) {
    if (rawConfig) process.stdout.write(line);
    else console.log(line);
  },
  err: console.error,
});
