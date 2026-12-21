import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

async function cleanup(child: ReturnType<typeof runtime>) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await child.exited;
}

test("plugin install and reload reach the same runtime and finish after post-load", async () => {
  await withTempHome(async (home) => {
    const trace = join(home, "load-events");
    const events = ["core:PluginPreLoad", "core:PluginLoaded", "core:PluginPostLoad"];
    await writePlugin(home, "observer", { want: ["sample@1"], hooks: events }, `
      import { appendFileSync } from "node:fs";
      let context;
      async function end({ envelope: { event } }) {
        const value = context.missingWantedScopes.length
          ? "absent" : await context.scope("sample@1").call("value");
        appendFileSync(${JSON.stringify(trace)}, process.pid + " " + event + " " + value + "\\n");
      }
      export default {
        init(ctx) { context = ctx; },
        hooks: Object.fromEntries(${JSON.stringify(events)}.map(key => [key, { end }])),
      };
    `);
    const source = await writePlugin(join(home, "source"), "windline-sample", {
      shortname: "sample", provides: ["sample@1"],
    }, `
      import { value } from "./helper";
      export default { init() {}, scopes: { "sample@1": { value() { return value; } } } };
    `);
    const helper = join(source, "helper.ts");
    await writeFile(helper, 'export const value = "original";');
    const child = runtime(home);
    try {
      await ready(child);
      async function change(value: string, ...args: string[]) {
        await writeFile(trace, "");
        const command = Bun.spawn([process.execPath, cli, "plugin", ...args], {
          env: { ...process.env, WINDLINE_HOME: home }, stdout: "pipe", stderr: "pipe",
        });
        expect(await command.exited).toBe(0);
        expect(await readFile(trace, "utf8")).toBe(
          `${child.pid} PluginPreLoad absent\n${child.pid} PluginLoaded ${value}\n${child.pid} PluginPostLoad ${value}\n`,
        );
      }
      await change("original", "install", "--local", source, "--symlink");
      await writeFile(helper, 'export const value = "edited";');
      await change("edited", "reload", "sample");
      expect(await runtime(home, "stop").exited).toBe(0);
      expect(await child.exited).toBe(0);
    } finally {
      await cleanup(child);
    }
  });
}, 20_000);

test("runtime starts inline once per home, restarts in order and stops even with leaked plugin handles", async () => {
  await withTempHome(async (home) => {
    const log = join(home, "events");
    await writePlugin(home, "observer", {}, `
      import { appendFileSync } from "node:fs";
      const log = event => appendFileSync(${JSON.stringify(log)}, event + " " + process.pid + "\\n");
      export default {
        init(ctx) {
          if ("cliInvocation" in ctx) throw new Error("Runtime start must not set cliInvocation.");
          log("init");
          setInterval(() => {}, 1000);
        },
        async unload() { await Bun.sleep(50); log("unload"); }
      };
    `);
    const first = runtime(home);
    try {
      await ready(first);
      const duplicate = runtime(home, "start");
      expect(await duplicate.exited).toBe(1);
      expect(await new Response(duplicate.stderr).text()).toContain("already running");
      const next = runtime(home, "restart");
      try {
        await ready(next);
        expect(await first.exited).toBe(0);
        expect(next.exitCode).toBeNull();
        expect(await runtime(home, "stop").exited).toBe(0);
        expect(await next.exited).toBe(0);
        expect(await runtime(home, "stop").exited).toBe(0);
        expect(await readFile(log, "utf8")).toBe(
          `init ${first.pid}\nunload ${first.pid}\ninit ${next.pid}\nunload ${next.pid}\n`,
        );
      } finally {
        await cleanup(next);
      }
    } finally {
      await cleanup(first);
    }
  });
}, 10_000);

test("an idle runtime stays alive and releases its lock on crashes, startup errors and SIGTERM", async () => {
  await withTempHome(async (home) => {
    const first = runtime(home, "start");
    try {
      await ready(first);
      await Bun.sleep(150);
      expect(first.exitCode).toBeNull();
    } finally {
      await cleanup(first);
    }
    await writeFile(join(home, "config.toml"), "[broken");
    expect(await runtime(home, "start").exited).toBe(1);
    await writeFile(join(home, "config.toml"), "");
    const next = runtime(join(home, "unused"), "start", "--home", home);
    try {
      await ready(next);
      if (process.platform === "win32") {
        expect(await runtime(home, "stop").exited).toBe(0);
      } else {
        next.kill("SIGTERM");
      }
      expect(await next.exited).toBe(0);
    } finally {
      await cleanup(next);
    }
  });
}, 10_000);
