import { buildLauncher } from "./tool-fixtures";

// Keep the shared launcher alive until every Windows worker has exited.
const windows = process.platform === "win32";
const env = { ...process.env };
if (windows) env.WINDLINE_TEST_LAUNCHER = await buildLauncher();

// Four workers stalled together on Windows CI. Schedule both platforms
// using per-file times (ms) from a passing three-worker Windows run.
const suite = Bun.spawn([
  process.execPath, "test", windows ? "--parallel=3" : "--parallel=4", "--no-isolate", "--timings=test/ci-timings.json",
], {
  env,
  stdio: ["inherit", "inherit", "inherit"],
});
process.exitCode = await suite.exited;
