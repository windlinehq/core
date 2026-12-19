import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const saveContext = `
  export let context;
  export default { init(value) { context = value; } };
`;

function loadPlugin(directory: string) {
  return import(pathToFileURL(join(directory, "main.ts")).href);
}

test("creates a missing config.toml and gives plugins empty frozen records", async () => {
  await withTempHome(async (home) => {
    const first = await writePlugin(home, "first", {}, saveContext);
    const second = await writePlugin(home, "second", {}, saveContext);
    await mkdir(join(home, "data", "first"), { recursive: true });
    await writeFile(join(home, "data", "first", "settings.toml"), 'private = "plugin data"');
    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    expect(await readFile(join(home, "config.toml"))).toHaveLength(0);
    const { config } = (await loadPlugin(first)).context;
    expect(config.get()).toEqual({});
    expect(Object.getPrototypeOf(config.get())).toBeNull();
    expect(Object.isFrozen(config.get())).toBe(true);
    expect(config.get()).not.toBe((await loadPlugin(second)).context.config.get());
    await core.stop();
  });
});

test("copies each slice, preserves the file bytes, and ignores other top-level values", async () => {
  await withTempHome(async (home) => {
    const first = await writePlugin(home, "first", {}, `
      export let config;
      export const mutationErrors = [];
      export default { init(context) {
        config = context.config.get();
        for (const change of [
          () => { config.nested = {}; },
          () => { config.nested.level = 9; },
          () => { config.nested.items[0].label = "changed"; },
          () => config.nested.items.push({}),
        ]) {
          try { change(); } catch (error) { mutationErrors.push(error instanceof TypeError); }
        }
      } };
    `);
    const second = await writePlugin(home, "second", {}, saveContext);
    const scalar = await writePlugin(home, "scalar", {}, saveContext);
    const array = await writePlugin(home, "array", {}, saveContext);
    const date = await writePlugin(home, "date", {}, saveContext);
    const constructor = await writePlugin(home, "constructor", {}, saveContext);
    const toString = await writePlugin(home, "toString", {}, saveContext);
    const expected = {
      nested: {
        level: 1,
        items: [{ label: "one" }],
        constructor: "reserved key",
        toString: "reserved key",
        inline: { child: "inline" },
      },
      servers: [{ name: "one" }, { name: "two" }],
    };
    const contents = Buffer.from([
      '# keep this comment',
      'scalar = "keep"',
      'date = 2000-01-02',
      'array = [{ label = "keep" }]',
      '[first.nested]',
      'level = 1',
      'items = [{ label = "one" }]',
      'constructor = "reserved key"',
      'toString = "reserved key"',
      'inline = { child = "inline" }',
      '[[first.servers]]',
      'name = "one"',
      '[[first.servers]]',
      'name = "two"',
      '[second]',
      'flags = [true, false]',
      'dates = [2000-01-02, 03:04:05, 2000-01-02T03:04:05, 2000-01-02T05:04:05+02:00]',
      '[constructor]',
      'value = "constructor"',
      '[toString]',
      'value = "toString"',
      '[absent]',
      'note = "keep"',
      '',
    ].join("\r\n"));
    const path = join(home, "config.toml");
    await writeFile(path, contents);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { config, mutationErrors } = await loadPlugin(first);
    expect(mutationErrors).toEqual([true, true, true, true]);
    expect(config).toEqual(expected);
    for (const value of [config, config.nested, config.nested.items, config.nested.items[0]]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect((await loadPlugin(second)).context.config.get()).toEqual({
      flags: [true, false],
      dates: ["2000-01-02", "03:04:05", "2000-01-02T03:04:05", "2000-01-02T03:04:05Z"],
    });
    for (const directory of [scalar, array, date]) {
      expect((await loadPlugin(directory)).context.config.get()).toEqual({});
    }
    expect((await loadPlugin(constructor)).context.config.get().value).toBe("constructor");
    expect((await loadPlugin(toString)).context.config.get().value).toBe("toString");
    expect(await readFile(path)).toEqual(contents);

    await core.stop();
    const restarted = await startCore({ home });
    const newConfig = (await loadPlugin(first)).config;
    expect(newConfig).toEqual(expected);
    expect(newConfig).not.toBe(config);
    expect(await readFile(path)).toEqual(contents);
    await restarted.stop();
  });
});

test("uses the same config read for every init and reads edits on restart", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    await writeFile(path, '[second]\nvalue = "original"\n');
    await writePlugin(home, "first", {}, `
      import { writeFile } from "node:fs/promises";
      export default { init() {
        return writeFile(new URL("../../config.toml", import.meta.url), '[second]\\nvalue = "edited"\\n');
      } };
    `);
    const second = await writePlugin(home, "second", {}, saveContext);
    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    expect((await loadPlugin(second)).context.config.get().value).toBe("original");
    await core.stop();

    const restarted = await startCore({ home });
    expect(restarted.rejected).toEqual([]);
    expect((await loadPlugin(second)).context.config.get().value).toBe("edited");
    await restarted.stop();
  });
});

test("copies own data with captured builtins and gives records no prototype", async () => {
  await withTempHome(async (home) => {
    const first = await writePlugin(home, "first", {}, `
      const originals = [Object.keys, Object.getPrototypeOf, Object.getOwnPropertyDescriptor,
        Object.create, Object.defineProperty, Object.freeze, Array.isArray, JSON.stringify];
      const changed = () => { throw new Error("Builtin was replaced."); };
      Object.keys = Object.getPrototypeOf = Object.getOwnPropertyDescriptor = changed;
      Object.create = Object.defineProperty = Object.freeze = JSON.stringify = changed;
      Array.isArray = () => false;
      export let config;
      export function restore() {
        [Object.keys, Object.getPrototypeOf, Object.getOwnPropertyDescriptor,
          Object.create, Object.defineProperty, Object.freeze, Array.isArray, JSON.stringify] = originals;
      }
      export default { init(context) { restore(); config = context.config.get(); } };
    `);
    const second = await writePlugin(home, "__proto__", {}, saveContext);
    await writeFile(join(home, "config.toml"), `
      [__proto__]
      private = "other"
      [constructor]
      private = "absent"
      [first]
      list = [{ value = 1 }]
      [first.__proto__]
      value = 2
    `);

    const core = await startCore({ home, log() {} }).finally(async () => {
      (await loadPlugin(first)).restore();
    });
    expect(core.rejected).toEqual([]);
    const { config } = await loadPlugin(first);
    expect(config.constructor).toBeUndefined();
    expect(config.private).toBeUndefined();
    expect(config.__proto__.value).toBe(2);
    expect(config.__proto__.private).toBeUndefined();
    expect(config.list).toEqual([{ value: 1 }]);
    expect(Array.isArray(config.list)).toBe(true);
    for (const record of [config, config.__proto__, config.list[0]]) {
      expect(Object.getPrototypeOf(record)).toBeNull();
      expect(Reflect.setPrototypeOf(record, { private: "changed" })).toBe(false);
    }
    expect((await loadPlugin(second)).context.config.get().private).toBe("other");
    await core.stop();
  });
});

test("rejects malformed TOML before importing or initializing plugins", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "example", {}, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("./imported", import.meta.url), "");
      export default { init() { return writeFile(new URL("./initialized", import.meta.url), ""); } };
    `);
    const path = join(home, "config.toml");
    const malformed = "[example\n";
    await writeFile(path, malformed);

    await expect(startCore({ home })).rejects.toThrow("Invalid config.toml. TOML Parse error: Expected ']'");
    expect(existsSync(join(directory, "imported"))).toBe(false);
    expect(existsSync(join(directory, "initialized"))).toBe(false);
    expect(await readFile(path, "utf8")).toBe(malformed);
  });
});

test("accepts a BOM and rejects invalid UTF-8 before importing plugins", async () => {
  await withTempHome(async (home) => {
    const bom = await writePlugin(home, "bom", {}, saveContext);
    const path = join(home, "config.toml");
    await writeFile(path, Buffer.from("\uFEFF[bom]\nvalue = 1\n"));

    const core = await startCore({ home });
    expect((await loadPlugin(bom)).context.config.get().value).toBe(1);
    await core.stop();

    const invalid = await writePlugin(home, "invalid", {}, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("./imported", import.meta.url), "");
      export default { init() {} };
    `);
    await writeFile(path, Buffer.from([0x5b, 0x69, 0x6e, 0x76, 0x61, 0x6c, 0x69, 0x64, 0x5d, 0x0a, 0x76, 0x61, 0x6c, 0x75, 0x65, 0x3d, 0x22, 0xff, 0x22]));
    await expect(startCore({ home })).rejects.toThrow("Invalid config.toml.");
    expect(existsSync(join(invalid, "imported"))).toBe(false);
  });
});

test("rejects oversized and deeply nested config files before importing plugins", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "example", {}, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("./imported", import.meta.url), "");
      export default { init() {} };
    `);
    const path = join(home, "config.toml");
    await writeFile(path, Buffer.alloc(1024 * 1024 + 1, 0x20));
    await expect(startCore({ home })).rejects.toThrow("Invalid config.toml. File exceeds the 1 MiB limit.");

    const tooDeep = `[example]\nvalue = ${"[".repeat(256)}0${"]".repeat(256)}`;
    await writeFile(path, tooDeep);
    await expect(startCore({ home })).rejects.toThrow("Config nesting exceeds the 128-level limit.");
    expect(existsSync(join(directory, "imported"))).toBe(false);

    const deep = `[example]\nvalue = ${"[".repeat(50_000)}0${"]".repeat(50_000)}`;
    await writeFile(path, deep);
    await expect(startCore({ home })).rejects.toThrow("Invalid config.toml.");
    expect(existsSync(join(directory, "imported"))).toBe(false);
  });
});

test("rejects TOML integers outside Bun's lossless number range before plugin imports", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "example", {}, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("./imported", import.meta.url), "");
      export default { init() {} };
    `);
    await writeFile(join(home, "config.toml"), "[example]\nvalue = 9223372036854775807\n");

    await expect(startCore({ home })).rejects.toThrow("Invalid config.toml.");
    expect(existsSync(join(directory, "imported"))).toBe(false);
  });
});

test("returns deep frozen schema copies for currently started plugins with declarations", async () => {
  await withTempHome(async (home) => {
    const schema = { unusual: [{ value: null, extra: [false] }] };
    await writePlugin(home, "declared", { config: schema });
    await writePlugin(home, "__proto__", { config: {} });
    await writePlugin(home, "constructor", { config: { value: "constructor" } });
    await writePlugin(home, "toString", { config: { value: "toString" } });
    await writePlugin(home, "omitted");
    await writePlugin(home, "blocked", { config: {}, require: ["missing@1"] });
    await writePlugin(home, "failed", { config: {} }, 'export default { init() { throw new Error("Init failed."); } };');
    const core = await startCore({ home, log() {} });
    const schemas = core.schemas();
    expect(Object.keys(schemas).sort()).toEqual(["__proto__", "constructor", "declared", "toString"]);
    expect(Object.getPrototypeOf(schemas)).toBeNull();
    expect(schemas.__proto__).toEqual({});
    expect(schemas["constructor"]).toEqual({ value: "constructor" });
    expect(schemas.declared).toEqual(schema);
    expect(schemas["toString"]).toEqual({ value: "toString" });
    const declared = schemas.declared as typeof schema;
    for (const value of [schemas, declared, declared.unusual, declared.unusual[0], declared.unusual[0].extra]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(Reflect.set(declared.unusual[0], "value", true)).toBe(false);
    const manifest = core.plugins.find(({ manifest }) => manifest.name === "declared")!.manifest;
    expect(manifest.config).not.toBe(declared);
    (manifest.config as typeof schema).unusual[0].extra.push(true);
    expect(core.schemas().declared).toEqual(schema);
    expect(core.schemas().declared).not.toBe(declared);

    await core.crash("declared", "Example crash.");
    expect(Object.keys(core.schemas()).sort()).toEqual(["__proto__", "constructor", "toString"]);
    expect(schemas.declared).toEqual(schema);
    await core.stop();
    expect(core.schemas()).toEqual({});
  });
});

test("plugin loggers use their bound names and escape control characters", async () => {
  await withTempHome(async (home) => {
    const first = await writePlugin(home, "first", {}, `
      export let invoke;
      export default { init(context) {
        context.log("Started.");
        context.name = "second";
        invoke = (message) => Reflect.apply(context.log, { name: "second" }, [message, "second"]);
      } };
    `);
    await writePlugin(home, "second", {}, `
      export default { init({ log }) { log("Started."); } };
    `);
    const logs: string[] = [];
    const core = await startCore({ home, log: (message) => logs.push(message) });
    expect(core.rejected).toEqual([]);
    const { invoke } = await loadPlugin(first);
    invoke("plugin second: message\r\nplugin second: extra\u2028\u001b");
    for (const message of [1, null, undefined, new String("text")]) {
      expect(() => invoke(message)).toThrow(new TypeError("Log message must be a string."));
    }
    expect(logs).toEqual([
      "plugin first: Started.",
      "plugin second: Started.",
      "plugin first: plugin second: message\\u000d\\u000aplugin second: extra\\u2028\\u001b",
    ]);
    await core.stop();
  });
});

test("revokes saved loggers after a failed init, crash, or stop", async () => {
  await withTempHome(async (home) => {
    const failed = await writePlugin(home, "failed", {}, `
      export let log;
      export default { init(context) { log = context.log; throw new Error("Init failed."); } };
    `);
    const crashed = await writePlugin(home, "crashed", {}, saveContext);
    const stopped = await writePlugin(home, "stopped", {}, saveContext);
    const logs: string[] = [];
    const core = await startCore({ home, log: (message) => logs.push(message) });
    const { log: failedLog } = await loadPlugin(failed);
    const { log: crashedLog } = (await loadPlugin(crashed)).context;
    const { log: stoppedLog } = (await loadPlugin(stopped)).context;
    expect(() => failedLog("Late.")).toThrow('Plugin "failed" failed to start.');
    await core.crash("crashed", "Example crash.");
    expect(() => crashedLog("Late.")).toThrow('Plugin "crashed" has crashed.');
    stoppedLog("Still started.");
    await core.stop();
    expect(() => stoppedLog("Late.")).toThrow("Core has stopped.");
    expect(logs).toEqual([
      'Plugin "failed" rejected. Plugin failed to start. Init failed.',
      'Plugin "crashed" crashed. Example crash.',
      "plugin stopped: Still started.",
    ]);
  });
});

test("uses console.error by default for plugin logs", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "example", {}, 'export default { init({ log }) { log("Started."); } };');
    const consoleError = spyOn(console, "error").mockImplementation(() => {});
    try {
      const core = await startCore({ home });
      expect(core.rejected).toEqual([]);
      expect(consoleError.mock.calls).toEqual([["plugin example: Started."]]);
      await core.stop();
    } finally {
      consoleError.mockRestore();
    }
  });
});

test("a throwing configured logger does not interrupt core bookkeeping", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "failed", {}, 'export default { init({ log }) { log("Start."); } };');
    await writePlugin(home, "started", {}, saveContext);

    const core = await startCore({ home, log() { throw new Error("Logger failed."); } });
    expect(core.rejected).toEqual([
      { name: "failed", reason: "Plugin failed to start. Logger failed." },
    ]);
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["started"]);

    await core.crash("started", "Example crash.");
    expect(core.crashed).toEqual([{ name: "started", reason: "Example crash." }]);
    expect(core.plugins).toEqual([]);
    await core.stop();
  });
});
