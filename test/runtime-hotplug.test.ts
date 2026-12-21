import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { readDisabledPlugins, setPluginDisabled } from "../src/plugin-state";
import { requestPluginAction } from "../src/runtime";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const cli = join(import.meta.dir, "../bin/windline.ts");

function runtime(home: string, ...args: string[]) {
  return Bun.spawn([process.execPath, cli, "runtime", ...args], {
    env: { ...process.env, WINDLINE_HOME: home }, stdout: "pipe", stderr: "pipe",
  });
}

async function ready(child: ReturnType<typeof runtime>) {
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toContain(`Windline runtime started (PID ${child.pid})`);
}

async function stop(home: string, child: ReturnType<typeof runtime>) {
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === "win32") await runtime(home, "stop").exited;
    else child.kill("SIGTERM");
  }
  await child.exited;
}

async function pluginCommand(home: string, action: string, name: string, temp: string) {
  const child = Bun.spawn([process.execPath, cli, "plugin", action, name], {
    env: { ...process.env, WINDLINE_HOME: home, TMPDIR: temp }, stdout: "pipe", stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, out, err };
}

async function waitForLog(path: string, expected: string) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const contents = await readFile(path, "utf8").catch(() => "");
    if (contents === expected) return;
    await Bun.sleep(25);
  }
  expect(await readFile(path, "utf8").catch(() => "")).toBe(expected);
}

test("runtime hotplug commands round trip, reject failures, and persist disabled state", async () => {
  await withTempHome(async (home) => {
    const log = join(home, "hotplug-events");
    await setPluginDisabled(home, "hotplug", true);
    expect(await readDisabledPlugins(home)).toEqual(new Set(["hotplug"]));

    const child = runtime(home);
    try {
      await ready(child);
      expect(await readFile(log, "utf8").catch(() => "")).toBe("");

      await writePlugin(home, "hotplug", {}, `
        import { appendFileSync } from "node:fs";
        const log = ${JSON.stringify(log)};
        export default {
          init() { appendFileSync(log, "init\\n"); },
          async unload() { appendFileSync(log, "unload\\n"); },
        };
      `);
      await writePlugin(home, "loaded");

      expect(await requestPluginAction(home, "load", "loaded")).toBe(true);

      expect(await requestPluginAction(home, "enable", "hotplug")).toBe(true);
      await waitForLog(log, "init\n");
      expect(await readDisabledPlugins(home)).toEqual(new Set());

      expect(await requestPluginAction(home, "reload", "hotplug")).toBe(true);
      await waitForLog(log, "init\nunload\ninit\n");

      let clientTmpDir = join(home, "client-temp");
      for (let index = 0; index < 7; index++) clientTmpDir = join(clientTmpDir, `segment-${"x".repeat(18)}`);
      await mkdir(clientTmpDir, { recursive: true });
      expect(await pluginCommand(home, "reload", "hotplug", clientTmpDir)).toMatchObject({ code: 0 });
      await waitForLog(log, "init\nunload\ninit\nunload\ninit\n");

      expect(await requestPluginAction(home, "disable", "hotplug")).toBe(true);
      await waitForLog(log, "init\nunload\ninit\nunload\ninit\nunload\n");
      expect(await readDisabledPlugins(home)).toEqual(new Set(["hotplug"]));

      await expect(requestPluginAction(home, "reload", "missing")).rejects.toThrow("missing");
      await expect(requestPluginAction(home, "load", "../hotplug")).rejects.toThrow("Invalid plugin name");
    } finally {
      await stop(home, child);
    }

    expect(await requestPluginAction(home, "reload", "hotplug")).toBe(false);
    expect(await readDisabledPlugins(home)).toEqual(new Set(["hotplug"]));

    const next = runtime(home);
    try {
      await ready(next);
      expect(await readFile(log, "utf8")).toBe("init\nunload\ninit\nunload\ninit\nunload\n");
    } finally {
      await stop(home, next);
    }
  });
}, 20_000);
