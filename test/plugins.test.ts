import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginManifest } from "@windline/sdk";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

test("loads a TypeScript plugin in core's process and registers all its scopes", async () => {
  await withTempHome(async (home, start) => {
    const fields = {
      provides: ["first@1", "second@2"],
      hooks: ["first@1:ExampleEvent"],
      permissions: ["example.items.read"],
      config: { properties: { mode: { enum: ["basic", null] } } },
    } satisfies Partial<PluginManifest>;
    await writePlugin(home, "example", fields, `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";

      export default {
        scopes: { "first@1": {}, "second@2": {} },
        hooks: { "first@1:ExampleEvent": { end() {} } },
        async init(context: { dataDir: string }) {
          await writeFile(join(context.dataDir, "init.json"), JSON.stringify({ pid: process.pid, context }));
        },
      };
    `);

    const core = await start();
    const dataDir = join(home, "data", "example");
    expect(core.home).toBe(home);
    expect(core.plugins.map((plugin) => plugin.manifest.name)).toEqual(["example"]);
    expect(core.plugins[0].manifest).toEqual({
      name: "example",
      entry: "main.ts",
      ...fields,
      require: [],
      want: [],
    });
    expect(core.plugins[0].dataDir).toBe(dataDir);
    expect(core.rejected).toEqual([]);
    expect(core.providers("first@1")).toEqual(["example"]);
    expect(core.providers("second@2")).toEqual(["example"]);
    expect(core.providers("second@1")).toEqual([]);
    expect(JSON.parse(await readFile(join(dataDir, "init.json"), "utf8"))).toEqual({
      pid: process.pid,
      context: {
        name: "example",
        dataDir,
        missingWantedScopes: [],
        config: {},
        scopes: {},
        permissions: {},
        tokens: {},
      },
    });
    await core.stop();
  });
});

test("logs a missing entry before importing a valid plugin", async () => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "active", {}, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("../../data/active/imported", import.meta.url), "imported");
      export default { init() {} };
    `);
    const missing = await writePlugin(home, "missing");
    await rm(join(missing, "main.ts"));

    const marker = join(home, "data", "active", "imported");
    const logs: string[] = [];
    const core = await start({
      log(message) {
        expect(existsSync(marker)).toBe(false);
        logs.push(message);
      },
    });

    expect(core.plugins.map((plugin) => plugin.manifest.name)).toEqual(["active"]);
    expect(core.rejected).toEqual([{
      name: "missing",
      reason: 'Plugin folder "missing", field "entry". Entry file is missing.',
    }]);
    expect(logs).toEqual([`Plugin "missing" rejected. ${core.rejected[0].reason}`]);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(join(home, "data", "missing"))).toBe(false);
  });
});

test("logs an invalid scope manifest and keeps starting valid plugins", async () => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "invalid", { provides: ["Invalid@1"] }, 'throw new Error("Must not import.");');
    await writePlugin(home, "active");

    const logs: string[] = [];
    const core = await start({ log: (message) => logs.push(message) });
    expect(core.plugins.map((plugin) => plugin.manifest.name)).toEqual(["active"]);
    expect(core.rejected).toEqual([{
      name: "invalid",
      reason: 'Plugin folder "invalid", field "provides". Invalid scope reference "Invalid@1". Expected a reference like example@1.',
    }]);
    expect(logs).toEqual([`Plugin "invalid" rejected. ${core.rejected[0].reason}`]);
    expect(existsSync(join(home, "data", "invalid"))).toBe(false);
  });
});

test("preserves existing plugin data when starting core", async () => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "example");
    const dataDir = join(home, "data", "example");
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(dataDir, "state.json"), "plugin data");

    const core = await start();
    expect(core.plugins.map((plugin) => plugin.manifest.name)).toEqual(["example"]);
    expect(await readdir(dataDir)).toEqual(["state.json"]);
    expect(await readFile(join(dataDir, "state.json"), "utf8")).toBe("plugin data");
  });
});

test("registers valid plugins and skips missing required scopes transitively", async () => {
  await withTempHome(async (home, start) => {
    const blocked = 'throw new Error("Blocked plugin was imported.");';
    await writePlugin(home, "blocked", { provides: ["feature@1"], require: ["base@1"] }, blocked);
    await writePlugin(home, "consumer", { require: ["feature@1"] }, blocked);
    await writePlugin(home, "provider", { provides: ["base@2"] }, `
      import { stat } from "node:fs/promises";
      export default {
        scopes: { "base@2": {} },
        async init() {
          await stat(new URL("../../data/blocked", import.meta.url));
          await stat(new URL("../../data/consumer", import.meta.url));
        },
      };
    `);

    const core = await start({ log() {} });
    expect(core.plugins.map((plugin) => plugin.manifest.name)).toEqual(["provider"]);
    expect(core.rejected).toEqual([
      { name: "blocked", reason: "No started provider for required scopes base@1." },
      { name: "consumer", reason: "No started provider for required scopes feature@1." },
    ]);
    expect((await stat(join(home, "data", "blocked"))).isDirectory()).toBe(true);
    expect(core.providers("feature@1")).toEqual([]);
  });
});

test("starts required and wanted providers before init and reports absent scopes", async () => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "z-provider", { provides: ["separate@1"] },
      'export default { scopes: { "separate@1": {} }, init() {} };');
    await writePlugin(home, "y-provider", { provides: ["feature@1", "available@1"] },
      'export default { scopes: { "feature@1": {}, "available@1": {} }, init() {} };');
    await writePlugin(home, "a-consumer", {
      require: ["feature@1"],
      want: ["available@1", "absent@1", "later@1"],
    }, `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";
      export default {
        init({ dataDir, missingWantedScopes }: { dataDir: string; missingWantedScopes: string[] }) {
          return writeFile(join(dataDir, "wanted.json"), JSON.stringify(missingWantedScopes));
        },
      };
    `);
    await writePlugin(home, "z-later", { provides: ["later@1"] },
      'export default { scopes: { "later@1": {} }, init() {} };');

    const core = await start();
    expect(core.plugins.map((plugin) => plugin.manifest.name)).toEqual([
      "y-provider", "z-later", "a-consumer", "z-provider",
    ]);
    expect(core.rejected).toEqual([]);
    expect(core.providers("feature@1")).toEqual(["y-provider"]);
    expect(core.providers("separate@1")).toEqual(["z-provider"]);
    expect(core.providers("later@1")).toEqual(["z-later"]);
    expect(JSON.parse(await readFile(join(home, "data", "a-consumer", "wanted.json"), "utf8"))).toEqual([
      "absent@1",
    ]);
  });
});

test("wanted cycles and failed providers do not block startup", async () => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "first", { provides: ["first@1"], want: ["second@1", "failed@1"] },
      'export default { scopes: { "first@1": {} }, init() {} };');
    await writePlugin(home, "second", { provides: ["second@1"], want: ["first@1"] },
      'export default { scopes: { "second@1": {} }, init() {} };');
    await writePlugin(home, "third", { provides: ["failed@1"] },
      'export default { scopes: { "failed@1": {} }, init() { throw new Error("Unavailable"); } };');

    const core = await start({ log() {} });
    expect(core.rejected.map(({ name }) => name)).toEqual(["third"]);
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["first", "second"]);
    expect(core.providers("failed@1")).toEqual([]);
  });
});

test("skips plugins with a required scope cycle", async () => {
  await withTempHome(async (home, start) => {
    const blocked = 'throw new Error("Blocked plugin was imported.");';
    await writePlugin(home, "first", { provides: ["first@1"], require: ["second@1"] }, blocked);
    await writePlugin(home, "second", { provides: ["second@1"], require: ["first@1"] }, blocked);

    const core = await start({ log() {} });
    expect(core.plugins).toEqual([]);
    expect(core.rejected).toEqual([
      { name: "first", reason: "No started provider for required scopes second@1." },
      { name: "second", reason: "No started provider for required scopes first@1." },
    ]);
  });
});

test.each(["sync", "async"])("isolates import and %s init failures and skips their dependents", async (kind) => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "a-import", {}, 'throw new Error("Import failed.");');
    await writePlugin(home, "b-export", {}, "export default {};");
    await writePlugin(home, "c-init", { provides: ["feature@1"] }, `
      export default {
        scopes: { "feature@1": {} },
        ${kind === "async" ? "async " : ""}init() { throw new Error("Init failed."); },
      };
    `);
    await writePlugin(home, "d-consumer", { require: ["feature@1"] });
    await writePlugin(home, "e-active", { entry: "main.js" });

    const logs: string[] = [];
    const core = await start({ log: (message) => logs.push(message) });
    expect(core.plugins.map((plugin) => plugin.manifest.name)).toEqual(["e-active"]);
    expect(core.rejected).toEqual([
      { name: "a-import", reason: "Plugin failed to start. Import failed." },
      { name: "b-export", reason: "Plugin failed to start. Entry module must default export an object with an init function." },
      { name: "c-init", reason: "Plugin failed to start. Init failed." },
      { name: "d-consumer", reason: "No started provider for required scopes feature@1." },
    ]);
    expect(logs).toEqual(core.rejected.map(({ name, reason }) => `Plugin "${name}" rejected. ${reason}`));
    expect(core.providers("feature@1")).toEqual([]);
  });
});

test("skips a plugin whose data directory cannot be created", async () => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "a-blocked", {}, 'throw new Error("Blocked plugin was imported.");');
    await writePlugin(home, "b-active");
    const data = join(home, "data");
    await mkdir(data);
    await writeFile(join(data, "a-blocked"), "existing file");

    const core = await start({ log() {} });
    expect(core.plugins.map((plugin) => plugin.manifest.name)).toEqual(["b-active"]);
    expect(core.rejected).toHaveLength(1);
    expect(core.rejected[0].name).toBe("a-blocked");
    expect(core.rejected[0].reason).toContain("Cannot create the data directory.");
    expect(await readFile(join(data, "a-blocked"), "utf8")).toBe("existing file");
  });
});

test("plugin metadata exposes immutable icons only while the plugin is started", async () => {
  await withTempHome(async (home, start) => {
    const dir = await writePlugin(home, "art", {
      displayName: "Art", icon: { path: "mark.svg", monochrome: true }, permissions: ["private.read"],
    });
    await writeFile(join(dir, "mark.svg"), "<svg/>");
    const consumer = await writePlugin(home, "viewer", {}, `
      export let lookup;
      export default { init(ctx) { lookup = ctx.pluginMetadata; } };
    `);
    const core = await start();
    try {
      const { lookup } = await loadPlugin(consumer);
      const data = lookup("art");
      expect(data).toEqual({
        name: "art", displayName: "Art",
        icon: { mimeType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64"), monochrome: true },
      });
      expect(Object.isFrozen(data)).toBeTrue();
      expect(Object.isFrozen(data.icon)).toBeTrue();
      expect(lookup("viewer")).toEqual({ name: "viewer" });
      await core.unload("art");
      expect(lookup("art")).toBeUndefined();
      await core.unload("viewer");
      expect(() => lookup("viewer")).toThrow();
    } finally {
      await core.stop();
    }
  });
});
