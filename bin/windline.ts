#!/usr/bin/env bun
export {};

// Report unsupported Bun versions even if the frozen install failed before linking dependencies.
if (!Bun.semver.satisfies(Bun.version, ">=1.4.0")) {
  console.error(`Found Bun ${Bun.version}. Windline requires Bun 1.4.0 or newer. Upgrade Bun and rerun the installer.`);
  process.exit(1);
}

const { runCli } = await import("../src/cli");

let runtime = false;
let rawConfig = false;
process.exitCode = await runCli(process.argv.slice(2), {
  out(line) {
    if (rawConfig) process.stdout.write(line);
    else console.log(line);
  },
  err: console.error,
}, {
  interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  onCommand(args) {
    runtime = args[0] === "runtime";
    rawConfig = args.length === 2 && args[0] === "config" && args[1] === "show";
  },
});

// A plugin can leave active handles behind even after its unload hook returns.
if (runtime) process.exit(process.exitCode);
