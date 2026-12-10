import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureHome, startCore } from "@windline/core";
import { runCli } from "../src/cli";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const schema = { properties: { label: { type: "string" } } };
const configText = [
  "\uFEFF# Keep this comment.",
  'scalar = "example"',
  "[ready]",
  'label = "example"',
  "date = 2000-01-02",
  "[uninstalled]",
  '[".."]',
  'label = "dot"',
  "[constructor]",
  'label = "constructor"',
  "[__proto__]",
  'label = "proto"',
  '["slash/name"]',
  'label = "slash"',
].join("\r\n");
const schemaNotice = "Config schema validation is unavailable.";
const manifestError = 'Plugin folder "invalid", field "name". Must match the plugin folder name.';

async function withCliHome(run: (home: string, pluginDir: string) => Promise<void>): Promise<void> {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const pluginDir = await writePlugin(home, "ready", { config: schema }, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("./imported", import.meta.url), "");
      export default { init() {} };
    `);
    await writePlugin(home, "invalid", { name: "other", config: { ignored: true } });
    const configPath = join(home, "config.toml");
    await writeFile(configPath, configText);
    const timestamp = new Date("2000-01-01T00:00:00Z");
    await utimes(configPath, timestamp, timestamp);
    await mkdir(join(home, "data", "ready"));
    await writeFile(join(home, "data", "ready", "private.txt"), "plugin data");
    await run(home, pluginDir);
  });
}

async function snapshot(home: string) {
  const paths = [".", ...(await readdir(home, { recursive: true })).sort()];
  return Promise.all(paths.map(async (path) => {
    const fullPath = join(home, path);
    const info = await lstat(fullPath);
    const contents = info.isFile() ? await readFile(fullPath) : undefined;
    const target = info.isSymbolicLink() ? await readlink(fullPath) : undefined;
    return { path, mode: info.mode, mtime: info.mtimeMs, contents, target };
  }));
}

async function runReadOnly(args: string[], home: string, options: { home?: string } = { home }) {
  const before = await snapshot(home);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }, options);
  expect(await snapshot(home)).toEqual(before);
  return { code, out, err };
}

test("prints the home and config paths", async () => {
  await withCliHome(async (home) => {
    expect(await runReadOnly(["home"], home)).toEqual({ code: 0, out: [home], err: [] });
    expect(await runReadOnly(["config", "path"], home)).toEqual({
      code: 0, out: [join(home, "config.toml")], err: [],
    });
  });
});

test("resolves the home from WINDLINE_HOME", async () => {
  await withCliHome(async (home) => {
    const previous = process.env.WINDLINE_HOME;
    process.env.WINDLINE_HOME = home;
    try {
      expect(await runReadOnly(["home"], home, {})).toEqual({ code: 0, out: [home], err: [] });
    } finally {
      if (previous === undefined) delete process.env.WINDLINE_HOME;
      else process.env.WINDLINE_HOME = previous;
    }
  });
});

test("shows config text as written and prints a named table as JSON", async () => {
  await withCliHome(async (home) => {
    expect(await runReadOnly(["config", "show"], home)).toEqual({ code: 0, out: [configText], err: [] });
    expect(await runReadOnly(["config", "show", "ready"], home)).toEqual({
      code: 0, out: [JSON.stringify({ label: "example", date: "2000-01-02" }, null, 2)], err: [],
    });
    expect(await runReadOnly(["config", "show", "uninstalled"], home)).toEqual({
      code: 0, out: ["{}"], err: [],
    });
    for (const [name, label] of [["..", "dot"], ["constructor", "constructor"], ["__proto__", "proto"], ["slash/name", "slash"]]) {
      expect(await runReadOnly(["config", "show", name], home)).toEqual({
        code: 0, out: [JSON.stringify({ label }, null, 2)], err: [],
      });
    }
  });
});

test("rejects config slice names without a table", async () => {
  await withCliHome(async (home) => {
    for (const name of ["unknown", "scalar"]) {
      expect(await runReadOnly(["config", "show", name], home)).toEqual({
        code: 1, out: [], err: [`No config table for plugin ${JSON.stringify(name)}.`],
      });
    }
  });
});

test("treats plugin arguments as names and safely prints unusual folder names", async () => {
  await withCliHome(async (home) => {
    await writePlugin(home, "constructor", { config: schema });
    await writePlugin(home, "__proto__", { config: schema });
    await writePlugin(home, "odd\nname", { config: schema });

    for (const name of ["..", "slash/name"]) {
      expect(await runReadOnly(["schema", name], home)).toEqual({
        code: 1, out: [], err: [`Unknown plugin ${JSON.stringify(name)}.`],
      });
    }
    expect(await runReadOnly(["schema", "constructor"], home)).toEqual({
      code: 0, out: [JSON.stringify(schema, null, 2)], err: [],
    });
    expect(await runReadOnly(["schema", "__proto__"], home)).toEqual({
      code: 0, out: [JSON.stringify(schema, null, 2)], err: [],
    });

    const listed = await runReadOnly(["plugin", "list"], home);
    expect(listed.code).toBe(0);
    expect(listed.out).toContain('"odd\\nname" ok');
    expect(listed.out.every((line) => !/[\r\n\t]/.test(line))).toBe(true);

    const schemas = await runReadOnly(["schema"], home);
    expect(schemas.code).toBe(0);
    const parsed = JSON.parse(schemas.out[0]);
    expect(Object.keys(parsed)).toEqual(["__proto__", "constructor", "odd\nname", "ready"]);
    expect(Object.getOwnPropertyDescriptor(parsed, "__proto__")?.value).toEqual(schema);
    expect(parsed.constructor).toEqual(schema);
    expect(parsed["odd\nname"]).toEqual(schema);
    expect(parsed.ready).toEqual(schema);
  });
});

test("validates TOML and reports that schema validation is unavailable", async () => {
  await withCliHome(async (home) => {
    expect(await runReadOnly(["config", "validate"], home)).toEqual({
      code: 0, out: [`ok. ${schemaNotice}`], err: [],
    });
  });
});

test.each([
  ["malformed TOML", "[ready\n", "Invalid config.toml. TOML Parse error"],
  ["oversized TOML", " ".repeat(1024 * 1024 + 1), "Invalid config.toml. File exceeds the 1 MiB limit."],
])("reports core's error for %s", async (_name, contents, message) => {
  await withCliHome(async (home) => {
    await writeFile(join(home, "config.toml"), contents);
    const coreError = await startCore({ home }).then(async (core) => {
      await core.stop();
      throw new Error("Expected core startup to fail.");
    }, (error: Error) => error.message);
    expect(coreError).toContain(message);
    expect(await runReadOnly(["config", "validate"], home)).toEqual({
      code: 1, out: [], err: [coreError, schemaNotice],
    });
    expect(await runReadOnly(["config", "show"], home)).toEqual({ code: 0, out: [contents], err: [] });
  });
});

test("lists manifest results in folder order without importing plugins", async () => {
  await withCliHome(async (home, pluginDir) => {
    expect(await runReadOnly(["plugin", "list"], home)).toEqual({
      code: 0, out: [`"invalid" rejected. ${manifestError}`, '"ready" ok'], err: [],
    });
    expect(existsSync(join(pluginDir, "imported"))).toBe(false);
  });
});

test("prints declared schemas from valid manifests without importing plugins", async () => {
  await withCliHome(async (home, pluginDir) => {
    expect(await runReadOnly(["schema"], home)).toEqual({
      code: 0, out: [JSON.stringify({ ready: schema }, null, 2)], err: [],
    });
    expect(await runReadOnly(["schema", "ready"], home)).toEqual({
      code: 0, out: [JSON.stringify(schema, null, 2)], err: [],
    });
    expect(existsSync(join(pluginDir, "imported"))).toBe(false);
  });
});

test("does not run a throwing plugin entry reached through a symlink", async () => {
  await withCliHome(async (home) => {
    const pluginDir = await writePlugin(home, "throwing", { config: schema }, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("./marker", import.meta.url), "ran");
      throw new Error("plugin entry ran");
    `);
    await rename(join(pluginDir, "main.ts"), join(pluginDir, "target.ts"));
    await symlink("target.ts", join(pluginDir, "main.ts"));

    expect(await runReadOnly(["schema", "throwing"], home)).toEqual({
      code: 0, out: [JSON.stringify(schema, null, 2)], err: [],
    });
    expect(existsSync(join(pluginDir, "marker"))).toBe(false);
  });
});

test("reports unknown plugins, rejected manifests, and absent schemas", async () => {
  await withCliHome(async (home) => {
    expect(await runReadOnly(["schema", "unknown"], home)).toEqual({
      code: 1, out: [], err: ['Unknown plugin "unknown".'],
    });
    expect(await runReadOnly(["schema", "invalid"], home)).toEqual({
      code: 1, out: [], err: [manifestError],
    });
    await writePlugin(home, "ready");
    expect(await runReadOnly(["schema", "ready"], home)).toEqual({
      code: 1, out: [], err: ['Plugin "ready" has no declared config schema.'],
    });
  });
});

test("does not follow links from config or plugin paths into plugin data", async () => {
  await withCliHome(async (home) => {
    const dataDir = join(home, "data", "ready");
    const configPath = join(home, "config.toml");
    await rm(configPath);
    await symlink(join(dataDir, "private.txt"), configPath);
    expect(await runReadOnly(["config", "show"], home)).toEqual({
      code: 1, out: [], err: ["Expected config.toml to be a regular file."],
    });

    await symlink(dataDir, join(home, "plugins", "linked"), "dir");
    expect(await runReadOnly(["schema", "linked"], home)).toEqual({
      code: 1, out: [], err: ['Unknown plugin "linked".'],
    });
    await rename(join(home, "plugins"), join(home, "saved-plugins"));
    await symlink(dataDir, join(home, "plugins"), "dir");
    expect(await runReadOnly(["plugin", "list"], home)).toEqual({
      code: 1, out: [], err: ["Expected plugins/ to be a directory."],
    });
  });
});

test("reports a missing home and leaves it absent", async () => {
  await withTempHome(async (home) => {
    const missing = join(home, "missing");
    for (const args of [["home"], ["config", "path"], ["config", "show"], ["plugin", "list"], ["schema"]]) {
      expect(await runReadOnly(args, home, { home: missing })).toEqual({
        code: 1, out: [], err: [`Windline home does not exist at ${JSON.stringify(missing)}.`],
      });
    }
  });
});

test("reports missing files and leaves an existing empty home unchanged", async () => {
  await withTempHome(async (home) => {
    expect(await runReadOnly(["config", "path"], home)).toEqual({
      code: 0, out: [join(home, "config.toml")], err: [],
    });
    const config = await runReadOnly(["config", "show"], home);
    expect(config.code).toBe(1);
    expect(config.err[0]).toContain("config.toml");
    const plugins = await runReadOnly(["plugin", "list"], home);
    expect(plugins.code).toBe(1);
    expect(plugins.err[0]).toContain("plugins");
  });
});

test("prints help to stdout and usage errors to stderr", async () => {
  await withCliHome(async (home) => {
    const help = await runReadOnly(["--help"], home);
    expect(help.code).toBe(0);
    expect(help.err).toEqual([]);
    expect(help.out[0]).toContain("windline config show [plugin]");
    expect(help.out[0]).toContain("windline plugin install <source>");
    for (const args of [[], ["unknown"], ["config"], ["plugin"], ["config", "unknown"], ["home", "extra"],
      ["config", "show", "ready", "extra"], ["schema", "ready", "extra"], ["plugin", "list", "extra"],
      ["plugin", "install"], ["plugin", "install", "source", "extra"]]) {
      expect(await runReadOnly(args, home)).toEqual({ code: 2, out: [], err: help.out });
    }
    expect(await runReadOnly(["--help"], home, { home: join(home, "missing") })).toEqual(help);
  });
});
