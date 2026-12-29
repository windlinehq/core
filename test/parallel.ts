import { buildLauncher } from "./tool-fixtures";

// Keep the shared launcher alive until every Windows worker has exited.
const env = { ...process.env };
if (process.platform === "win32") env.WINDLINE_TEST_LAUNCHER = await buildLauncher();

// Bun schedules unknown files first, so seed the whole suite. Times in ms
// from a Linux --update-timings run, except update.test.ts from Windows CI.
const suite = Bun.spawn([
  process.execPath, "test", "--parallel=4", "--no-isolate", "--timings=test/ci-timings.json",
], {
  env,
  stdio: ["inherit", "inherit", "inherit"],
});
process.exitCode = await suite.exited;
