import { buildLauncher } from "./tool-fixtures";

// Keep the shared launcher alive until every Windows worker has exited.
const env = { ...process.env };
if (process.platform === "win32") env.WINDLINE_TEST_LAUNCHER = await buildLauncher();

const suite = Bun.spawn([process.execPath, "test", "--parallel=3", "--no-isolate"], {
  env,
  stdio: ["inherit", "inherit", "inherit"],
});
process.exitCode = await suite.exited;
