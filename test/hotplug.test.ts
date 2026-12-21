import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginManifest } from "@windline/sdk";
import { readDisabledPlugins } from "../src/plugin-state";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const loadHooks = ["core:PluginPreLoad", "core:PluginLoaded", "core:PluginPostLoad"];

test("live actions respect discovery exclusions and a rejected reload keeps the original provider", async () => {
  await withTempHome(async (home, start) => {
    const directory = await writePlugin(home, "active", { provides: ["sample@1"] },
      'export default { init() {}, scopes: { "sample@1": {} } };');
    await writePlugin(home, "other", { provides: ["other@1"] },
      'export default { init() {}, scopes: { "other@1": {} } };');
    const core = await start({ log() {} });
    await writePlugin(home, ".install-staging");
    await expect(core.load(".install-staging")).rejects.toThrow("No installed plugin");
    await expect(core.enable(".install-staging")).rejects.toThrow("No installed plugin");
    await writeFile(join(home, "config.toml"), "[invalid");
    await expect(core.reload("active")).rejects.toThrow("Cannot read config.toml");
    expect(core.providers("sample@1")).toEqual(["active"]);
    await writeFile(join(home, "config.toml"), "");
    await writeFile(join(directory, "windline.json"), JSON.stringify({
      name: "active", entry: "main.ts", provides: ["other@1"],
    }));
    await expect(core.reload("active")).rejects.toThrow("allows one provider");
    expect(core.providers("sample@1")).toEqual(["active"]);
    expect(await readDisabledPlugins(home)).toEqual(new Set());
  });
});

test("cold and live load batches notify observers and retry newly satisfied dependencies", async () => {
  await withTempHome(async (home, start) => {
    const observerDir = await writePlugin(home, "observer", {
      want: ["agent@1"],
      hooks: loadHooks,
    }, `
      export let context;
      export const events = [];
      export default {
        init(value) { context = value; },
        hooks: {
          "core:PluginPreLoad": { end({ envelope }) { events.push(envelope); } },
          "core:PluginLoaded": { end({ envelope }) { events.push(envelope); } },
          "core:PluginPostLoad": { end({ envelope }) { events.push(envelope); } },
        },
      };
    `);
    await writePlugin(home, "bridge", { require: ["agent@1"], provides: ["bridge@1"] }, `
      export default { init() {}, scopes: { "bridge@1": { ready() { return true; } } } };
    `);
    await writePlugin(home, "leaf", { require: ["bridge@1"] });

    const core = await start({ log() {} });
    const observer = await loadPlugin(observerDir);
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["observer"]);
    expect(observer.context.missingWantedScopes).toEqual(["agent@1"]);
    expect(observer.events.at(-1)).toMatchObject({
      event: "PluginPostLoad",
      data: { plugins: ["observer"], failed: ["bridge", "leaf"] },
    });

    const providerDir = await writePlugin(home, "agent", {
      provides: ["agent@1"],
      hooks: ["core:PluginLoaded"],
    }, `
      export const loadedEvents = [];
      export default {
        init() {},
        scopes: { "agent@1": { version() { return "first"; } } },
        hooks: { "core:PluginLoaded": { end({ envelope }) { loadedEvents.push(envelope); } } },
      };
    `);
    await core.load("agent");
    expect(core.plugins.map(({ manifest }) => manifest.name).sort()).toEqual(["agent", "bridge", "leaf", "observer"]);
    expect(observer.context.missingWantedScopes).toEqual([]);
    const liveEvents = observer.events.slice(-7) as {
      event: string;
      data: { plugin?: string; plugins?: string[] };
    }[];
    expect(liveEvents.map(({ event, data }) => [event, data.plugin ?? data.plugins])).toEqual([
      ["PluginPreLoad", "agent"],
      ["PluginLoaded", "agent"],
      ["PluginPreLoad", "bridge"],
      ["PluginLoaded", "bridge"],
      ["PluginPreLoad", "leaf"],
      ["PluginLoaded", "leaf"],
      ["PluginPostLoad", ["agent", "bridge", "leaf"]],
    ]);
    expect((await loadPlugin(providerDir)).loadedEvents).toHaveLength(3);

    await core.unload("agent", "Temporary removal.");
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["observer"]);
    await core.load("agent");
    expect(core.plugins.map(({ manifest }) => manifest.name).sort()).toEqual(["agent", "bridge", "leaf", "observer"]);

    await core.disable("agent");
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["observer"]);
    expect(await readDisabledPlugins(home)).toEqual(new Set(["agent"]));
    await core.enable("agent");
    expect(core.plugins.map(({ manifest }) => manifest.name).sort()).toEqual(["agent", "bridge", "leaf", "observer"]);
    expect(await readDisabledPlugins(home)).toEqual(new Set());
  });
});

test("reload imports fresh source and a live provider collision stays disabled across restart", async () => {
  await withTempHome(async (home, start) => {
    const observerDir = await writePlugin(home, "observer", { want: ["agent@1"] }, `
      export let context;
      export default { init(value) { context = value; } };
    `);
    const providerDir = await writePlugin(home, "agent", { provides: ["agent@1"] }, `
      export default { init() {}, scopes: { "agent@1": { version() { return "first"; } } } };
    `);
    let core = await start({ log() {} });
    const observer = await loadPlugin(observerDir);
    expect(await observer.context.scope("agent@1").call("version")).toBe("first");

    await writeFile(join(providerDir, "main.ts"), `
      export default { init() {}, scopes: { "agent@1": { version() { return "second"; } } } };
    `);
    await core.reload("agent");
    expect(await observer.context.scope("agent@1").call("version")).toBe("second");

    await writePlugin(home, "duplicate", { provides: ["agent@1"] });
    await expect(core.load("duplicate")).rejects.toThrow('Scope "agent" allows one provider.');
    expect(await readDisabledPlugins(home)).toEqual(new Set(["duplicate"]));

    await core.stop();
    core = await start({ log() {} });
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["agent", "observer"]);
    expect(await readDisabledPlugins(home)).toEqual(new Set(["duplicate"]));
  });
});

test("invalid cold manifests appear in PluginPostLoad.failed", async () => {
  await withTempHome(async (home, start) => {
    const observerDir = await writePlugin(home, "observer", { hooks: ["core:PluginPostLoad"] }, `
      export const batches = [];
      export default {
        init() {},
        hooks: { "core:PluginPostLoad": { end({ envelope }) { batches.push(envelope.data); } } },
      };
    `);
    const invalidDir = await writePlugin(home, "invalid");
    await writeFile(join(invalidDir, "windline.json"), JSON.stringify({
      name: "mismatch",
      entry: "main.ts",
    } satisfies Partial<PluginManifest>));
    const core = await start({ log() {} });
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["observer"]);
    expect((await loadPlugin(observerDir)).batches).toEqual([
      { plugins: ["observer"], failed: ["invalid"] },
    ]);
  });
});

test("a drain timeout resumes calls and leaves the plugin enabled", async () => {
  await withTempHome(async (home, start) => {
    const observerDir = await writePlugin(home, "observer", { want: ["agent@1"] }, `
      export let context;
      export default { init(value) { context = value; } };
    `);
    const providerDir = await writePlugin(home, "agent", { provides: ["agent@1"] }, `
      export let finish;
      export let calls = 0;
      export default {
        init() {},
        scopes: {
          "agent@1": {
            wait() {
              calls++;
              if (calls > 1) return "resumed";
              return new Promise((resolve) => { finish = resolve; });
            },
          },
        },
      };
    `);
    const core = await start({ log() {}, drainTimeoutMs: 20 });
    const observer = await loadPlugin(observerDir);
    const provider = await loadPlugin(providerDir);
    const pending = observer.context.scope("agent@1").call("wait");

    await expect(core.disable("agent")).rejects.toThrow("Timed out draining providers");
    expect(await readDisabledPlugins(home)).toEqual(new Set());
    await expect(observer.context.scope("agent@1").call("wait")).resolves.toBe("resumed");
    provider.finish("finished");
    await expect(pending).resolves.toBe("finished");

    await core.disable("agent");
    expect(core.providers("agent@1")).toEqual([]);
    expect(await readDisabledPlugins(home)).toEqual(new Set(["agent"]));
  });
});
