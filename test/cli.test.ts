import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureHome, startCore } from "@windline/core";
import { runCli } from "../src/cli";
import { parseConfig } from "../src/config";
import { editConfig } from "../src/config-edit";
import * as runtime from "../src/runtime";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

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

async function invokeCli(args: string[], options: { home?: string }) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(args, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  }, options);
  return { code, out, err };
}

async function setPluginShortname(directory: string, shortname: string) {
  const path = join(directory, "windline.json");
  const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  await writeFile(path, JSON.stringify({ ...manifest, shortname }));
}

async function runReadOnly(args: string[], home: string, options: { home?: string } = { home }) {
  const before = await snapshot(home);
  const result = await invokeCli(args, options);
  expect(await snapshot(home)).toEqual(before);
  return result;
}

test("sets a key before the next table header", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const first = "[ready]\nold = 1\n\n# Next table.\n";
    const next = "[[other.items]]\nlabel = 'other'\n";
    await writeFile(path, first + next);
    expect(await invokeCli(["config", "set", "ready", "added", "[1, 2]"], { home })).toEqual({
      code: 0, out: [], err: [],
    });
    expect(await readFile(path, "utf8")).toBe(first + "added = [1, 2]\n" + next);
  });
});

test("edits a nested array table field and preserves later assignments and tables", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const original = [
      "[ready]",
      'label = "keep"',
      "[[ready.routes]]",
      'channel = "old" # channel note',
      "enabled = true",
      "[[ready.routes]]",
      'channel = "second"',
      "[other]",
      "value = 3",
      "",
    ].join("\n");
    await writeFile(path, original);
    expect((await invokeCli(["config", "set", "ready", "routes.0.channel", '"new"'], { home })).code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(original.replace('channel = "old"', 'channel = "new"'));
  });
});

test("inserts a missing nested key inside an existing array table", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const original = "[ready]\nlabel = 'keep'\n[[ready.routes]]\nchannel = 'first'\n[[ready.routes]]\nchannel = 'second'\n[other]\nvalue = 3\n";
    await writeFile(path, original);
    expect((await invokeCli(["config", "set", "ready", "routes[0].sessionId", '"session"'], { home })).code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(
      "[ready]\nlabel = 'keep'\n[[ready.routes]]\nchannel = 'first'\nsessionId = \"session\"\n" +
      "[[ready.routes]]\nchannel = 'second'\n[other]\nvalue = 3\n",
    );
  });
});

test("inserts a missing nested key inside an existing dotted table", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const original = "[ready.guilds.123.channels.456]\nrequireMention = false\n[other]\nvalue = 3\n";
    await writeFile(path, original);
    expect((await invokeCli(["config", "set", "ready", "guilds.123.channels.456.sessionId", '"session"'], { home })).code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(
      "[ready.guilds.123.channels.456]\nrequireMention = false\nsessionId = \"session\"\n[other]\nvalue = 3\n",
    );
  });
});

test("updates a channel key addressed through a literal wildcard table", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const original = '[ready.guilds."123".channels."*"]\nrequireMention = false\n[other]\nvalue = 3\n';
    await writeFile(path, original);
    expect((await invokeCli(["config", "set", "ready", "guilds.123.channels.*.requireMention", "true"], { home })).code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(original.replace("requireMention = false", "requireMention = true"));
  });
});

test("creates and extends arrays through explicit indices", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    await writeFile(path, '[ready]\nlabel = "keep"\n');
    expect((await invokeCli(["config", "set", "ready", "routes[0]", '{ channel = "first" }'], { home })).code).toBe(0);
    expect((await invokeCli(["config", "set", "ready", "routes[1]", '{ channel = "second" }'], { home })).code).toBe(0);
    const parsed = parseConfig(await readFile(path)) as Record<string, Record<string, unknown>>;
    expect(parsed.ready).toEqual({ label: "keep", routes: [{ channel: "first" }, { channel: "second" }] });
  });
});

test("unsets one nested field in an array table", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const original = "[[ready.routes]]\nchannel = 'first'\nsessionId = 'remove'\nenabled = true\n[[ready.routes]]\nchannel = 'second'\n";
    await writeFile(path, original);
    expect((await invokeCli(["config", "unset", "ready", "routes[0].sessionId"], { home })).code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(
      "[[ready.routes]]\nchannel = 'first'\nenabled = true\n[[ready.routes]]\nchannel = 'second'\n",
    );
  });
});

test("unsets one array table entry while retaining sibling routes", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    await writeFile(path, "[ready]\nlabel = 'keep'\n[[ready.routes]]\nchannel = 'first'\n[[ready.routes]]\nchannel = 'second'\n[other]\nvalue = 3\n");
    expect((await invokeCli(["config", "unset", "ready", "routes[0]"], { home })).code).toBe(0);
    const parsed = parseConfig(await readFile(path)) as Record<string, Record<string, unknown>>;
    expect(parsed.ready).toEqual({ label: "keep", routes: [{ channel: "second" }] });
    expect(parsed.other).toEqual({ value: 3 });
  });
});

test("edits inline array entries through the nested path and preserves sibling settings", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    await writeFile(path, '[ready]\nlabel = "keep"\nroutes = [{ channel = "old", enabled = true }, { channel = "second" }]\n[other]\nvalue = 3\n');
    expect((await invokeCli(["config", "set", "ready", "routes[0].channel", '"new"'], { home })).code).toBe(0);
    const parsed = parseConfig(await readFile(path)) as Record<string, Record<string, unknown>>;
    expect(parsed.ready).toEqual({ label: "keep", routes: [{ channel: "new", enabled: true }, { channel: "second" }] });
    expect(parsed.other).toEqual({ value: 3 });
  });
});

test("appends a table using the first line ending", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const original = "# Comment.\r\n[ready]\nold = 1";
    await writeFile(path, original);
    expect((await invokeCli(["config", "set", "new", "enabled", "true"], { home })).code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(original + "\r\n[new]\r\nenabled = true\r\n");
  });
});

test("sets a direct key in an explicit table after a dotted table", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const original = "[ready.nested]\nvalue = 1\n[ready]\n";
    await writeFile(path, original);
    expect((await invokeCli(["config", "set", "ready", "__proto__", "2"], { home })).code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(original + "__proto__ = 2\n");
  });
});

test("creates a missing config file without leaving a temporary file", async () => {
  await withTempHome(async (home) => {
    expect((await invokeCli(["config", "set", "ready", "enabled", "true"], { home })).code).toBe(0);
    expect(await readFile(join(home, "config.toml"), "utf8")).toBe("[ready]\nenabled = true\n");
    expect(await readdir(home)).toEqual(["config.toml"]);
  });
});

test("refuses a competing unset between the final config check and rename", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    await writeFile(path, "[ready]\nold = 1\n");
    const rename = fs.renameSync;
    const publish = spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      expect(() => editConfig(path, "ready", "old")).toThrow("config.toml is locked");
      rename(from, to);
    });
    try {
      editConfig(path, "ready", "added", "2");
      expect(publish).toHaveBeenCalledTimes(1);
    } finally {
      publish.mockRestore();
    }
    expect(await readFile(path, "utf8")).toBe("[ready]\nold = 1\nadded = 2\n");
    expect(await readdir(home)).toEqual(["config.toml"]);
  });
});

test("cleans up a failed config replacement and allows a retry", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const original = "[ready]\nold = 1\n";
    await writeFile(path, original);
    const publish = spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("Rename failed.");
    });
    try {
      expect(() => editConfig(path, "ready", "old")).toThrow("Rename failed.");
    } finally {
      publish.mockRestore();
    }
    expect(await readdir(home)).toEqual(["config.toml"]);
    expect(await readFile(path, "utf8")).toBe(original);
    editConfig(path, "ready", "old");
    expect(await readFile(path, "utf8")).toBe("[ready]\n");
  });
});

test("replaces only the value and core reads it at startup", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const beforeValue = [
      "\uFEFF# Keep this comment.",
      '  ["re\\u0061dy"]  # Table.',
      'notes = """',
      "[other]",
      "enabled = false",
      '"""',
      "",
      "\tenabled  =\t ",
    ].join("\r\n");
    const afterValue = " \t# Keep this comment too.\r\nlabel = 'keep'\r\n\r\n[other]\r\nlast = 1";
    await writeFile(path, beforeValue + "false" + afterValue);
    await chmod(path, 0o640);
    const original = await lstat(path);
    const plugin = await writePlugin(home, "ready", {}, `
      export let config;
      export default { init(context) { config = context.config.get(); } };
    `);
    expect((await invokeCli(["config", "set", "ready", "enabled", ' "a#b"\t'], { home })).code).toBe(0);
    expect(await readFile(path)).toEqual(Buffer.from(beforeValue + '"a#b"' + afterValue));
    const installed = await lstat(path);
    expect(installed.mode).toBe(original.mode);
    expect(installed.ino).not.toBe(original.ino);
    expect((await readdir(home)).sort()).toEqual(["config.toml", "plugins"]);

    const core = await startCore({ home });
    try {
      expect((await loadPlugin(plugin)).config.enabled).toBe("a#b");
    } finally {
      await core.stop();
    }
  });
});

test("unsets only the requested line and keeps the table header", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    const header = "['ready']\r\n# Keep this comment.\r\n";
    const rest = "\r\n[other]\r\nvalue = 2\r\n";
    await writeFile(path, header + "value = 1 # Remove this comment.\r\n" + rest);
    expect((await invokeCli(["config", "unset", "ready", "value"], { home })).code).toBe(0);
    expect(await readFile(path, "utf8")).toBe(header + rest);
  });
});

test.each([
  ["quoted key", '[ready]\n"value" = 1\n', /direct bare key/],
  ["multiline string", '[ready]\nvalue = """one\ntwo"""\n', /multiline/],
  ["multiline array", "[ready]\nvalue = [\n  1, # First item.\n  2,\n]\n", /multiline/],
  ["dotted key", "[ready]\nvalue.part = 1\n", /dotted/],
  ["dotted table", "[ready.value]\npart = 1\n", /dotted/],
  ["dotted table with an absent key", "[ready.nested]\npart = 1\n", /direct plugin table header/],
  ["dotted array table", "[[ready.nested]]\npart = 1\n", /direct plugin table header/],
  ["top-level dotted key", "ready.nested = 1\n[other]\nvalue = 1\n", /direct plugin table header/],
  ["top-level scalar", "ready = 1\n[other]\nvalue = 1\n", /top-level table/],
  ["inline table", "ready = { value = 1 }\n", /inline table/],
  ["inline table with an absent key", "ready = { nested = 1 }\n", /direct plugin table header/],
  ["array table", "[[ready]]\nvalue = 1\n", /top-level table/],
  ["duplicate key", "[ready]\nvalue = 1\nvalue = 2\n", /Cannot redefine key/],
  ["invalid file", "[ready\n", /Invalid config.toml/],
])("refuses config edits for %s", async (_name, contents, error) => {
  await withTempHome(async (home) => {
    await writeFile(join(home, "config.toml"), contents);
    for (const args of [["set", "ready", "value", "2"], ["unset", "ready", "value"]]) {
      const result = await runReadOnly(["config", ...args], home);
      expect(result.code).toBe(1);
      expect(result.err[0]).toMatch(error);
    }
  });
});

test.each([
  ["missing key", ["unset", "ready", "missing"], /absent/],
  ["invalid value", ["set", "ready", "value", "[1,"], /Invalid TOML value/],
  ["multiline value", ["set", "ready", "value", "1\nextra = 2"], /one line/],
  ["value with a comment", ["set", "ready", "value", "1 # comment"], /trailing comment/],
  ["quoted plugin argument", ["set", '"ready"', "value", "2"], /bare TOML keys/],
  ["absent nested dotted key", ["unset", "ready", "value.child"], /absent/],
])("keeps the config file on %s error", async (_name, args, error) => {
  await withTempHome(async (home) => {
    await writeFile(join(home, "config.toml"), "[ready]\nvalue = 1\n");
    const result = await runReadOnly(["config", ...args], home);
    expect(result.code).toBe(1);
    expect(result.err[0]).toMatch(error);
  });
});

test("refuses edits through a config symlink", async () => {
  await withTempHome(async (home) => {
    await writeFile(join(home, "target"), "[ready]\nvalue = 1\n");
    await symlink("target", join(home, "config.toml"));
    for (const args of [["set", "ready", "value", "2"], ["unset", "ready", "value"]]) {
      expect(await runReadOnly(["config", ...args], home)).toEqual({
        code: 1, out: [], err: ["Expected config.toml to be a regular file."],
      });
    }
  });
});

test("checks the size limit before and after a config edit", async () => {
  await withTempHome(async (home) => {
    const path = join(home, "config.toml");
    for (const size of [1024 * 1024 + 1, 1024 * 1024]) {
      await writeFile(path, "#" + " ".repeat(size - 1));
      const result = await runReadOnly(["config", "set", "ready", "value", "2"], home);
      expect(result.code).toBe(1);
      expect(result.err[0]).toContain("File exceeds the 1 MiB limit.");
    }
  });
});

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
    const unusual = process.platform === "win32" ? "odd\u202ename" : "odd\nname";
    await writePlugin(home, unusual, { config: schema });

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
    expect(listed.out).toContain(process.platform === "win32" ? '"odd\\u{202e}name" ok' : '"odd\\nname" ok');
    expect(listed.out.every((line) => !/[\r\n\t]/.test(line))).toBe(true);

    const schemas = await runReadOnly(["schema"], home);
    expect(schemas.code).toBe(0);
    const parsed = JSON.parse(schemas.out[0]);
    expect(Object.keys(parsed)).toEqual(["__proto__", "constructor", unusual, "ready"]);
    expect(Object.getOwnPropertyDescriptor(parsed, "__proto__")?.value).toEqual(schema);
    expect(parsed.constructor).toEqual(schema);
    expect(parsed[unusual]).toEqual(schema);
    expect(parsed.ready).toEqual(schema);
  });
});

test("validates TOML and declared plugin config schemas", async () => {
  await withCliHome(async (home) => {
    expect(await runReadOnly(["config", "validate"], home)).toEqual({
      code: 0, out: ["ok."], err: [],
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
      code: 1, out: [], err: [coreError],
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
    expect(help.out[0]).toContain("windline config set <plugin> <key> <value>");
    expect(help.out[0]).toContain("windline config unset <plugin> <key>");
    expect(help.out[0]).toContain("windline plugin install <source>");
    expect(help.out[0]).toContain("windline plugin <plugin> [args...]");
    for (const args of [[], ["unknown"], ["update", "extra"], ["runtime", "status"], ["runtime", "stop", "extra"],
      ["runtime", "start", "--home"], ["service"], ["service", "unknown"], ["service", "install", "extra"],
      ["service", "logs", "-f"], ["service", "logs", "--watch", "--watch"], ["service", "start", "--watch"],
      ["config"], ["plugin"], ["config", "unknown"], ["home", "extra"],
      ["config", "show", "ready", "extra"], ["config", "set", "ready", "value"],
      ["config", "unset", "ready", "value", "extra"], ["schema", "ready", "extra"], ["plugin", "list", "extra"]]) {
      expect(await runReadOnly(args, home)).toEqual({ code: 2, out: [], err: help.out });
    }
    expect(await runReadOnly(["--help"], home, { home: join(home, "missing") })).toEqual(help);
  });
});

test.each(["config.toml", "data", "data/core.sqlite", "data/ready"])(
  "plugin run refuses a symlink at %s before importing the target plugin", async (relativePath) => {
    await withTempHome(async (home) => {
      await ensureHome(home);
      const plugin = await writePlugin(home, "ready", {}, `
        import { writeFile } from "node:fs/promises";
        await writeFile(new URL("./imported", import.meta.url), "");
        export default { init() {}, run() {} };
      `);
      const target = join(home, "target");
      const path = join(home, relativePath);
      const dir = relativePath === "data" || relativePath === "data/ready";
      if (dir) await mkdir(target);
      else await writeFile(target, "");
      await rm(path, { force: true, recursive: true });
      await symlink(target, path, dir ? "dir" : "file");
      const result = await invokeCli(["plugin", "run", "ready"], { home });
      expect(result.code).toBe(1);
      expect(result.err.join(" ")).toMatch(/regular file|directory/);
      expect(existsSync(join(plugin, "imported"))).toBe(false);
      if (dir) expect(await readdir(target)).toEqual([]);
      else expect(await readFile(target, "utf8")).toBe("");
    });
  },
);

test("config validate refuses a linked plugin directory instead of skipping all schemas", async () => {
  await withCliHome(async (home) => {
    await rename(join(home, "plugins"), join(home, "saved"));
    await symlink("saved", join(home, "plugins"), "dir");
    expect(await runReadOnly(["config", "validate"], home)).toEqual({
      code: 1, out: [], err: ["Expected plugins/ to be a directory."],
    });
  });
});

test("plugin run treats names and arguments literally and escapes plugin errors", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "runner", {}, `
      export const calls = [];
      export default {
        init() {},
        run({ args }) {
          calls.push(args);
          if (args.length === 0) throw new Error("failed\\nline\\u001b[0m");
          return 7;
        },
      };
    `);
    const run = (...args: string[]) => invokeCli(["plugin", "run", ...args], { home });
    expect((await run("../runner")).code).toBe(1);
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);
    const args = ["two words", "$value", "a|b", "--help"];
    expect(await run("runner", ...args)).toEqual({ code: 7, out: [], err: [] });
    expect(await run("runner")).toEqual({ code: 1, out: [], err: ["failed\\u{a}line\\u{1b}[0m"] });
    expect((await loadPlugin(directory)).calls).toEqual([args, []]);
  });
});

test("direct plugin commands resolve canonical names and shortnames and preserve arguments", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "runner", {}, `
      export const calls = [];
      export default {
        init() {},
        run({ args }) { calls.push(args); return 7; },
      };
    `);
    await setPluginShortname(directory, "short");
    const args = ["two words", "$value", "a|b", "--help", "--literal=value"];

    for (const command of [
      ["plugin", "runner", ...args],
      ["plugin", "short", ...args],
      ["plugin", "run", "runner", ...args],
    ]) {
      expect(await invokeCli(command, { home })).toEqual({ code: 7, out: [], err: [] });
    }
    const differentCase = await invokeCli(["plugin", "SHORT"], { home });
    expect(differentCase.code).toBe(1);
    expect(differentCase.err.join("\n")).toContain('No started plugin named "SHORT".');
    expect((await loadPlugin(directory)).calls).toEqual([args, args, args]);
    expect((await readFile(join(home, "data", "root-cli.token"), "utf8")).trim()).toMatch(/^wlt_/);
  });
});

test("plugin hotplug actions resolve shortnames and persist stopped-runtime state", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const directory = await writePlugin(home, "ready", {}, "export default { init() {} };");
    await setPluginShortname(directory, "r");

    expect(await invokeCli(["plugin", "disable", "r"], { home })).toEqual({
      code: 0,
      out: ['Plugin "ready" disabled. Windline runtime is stopped; the change applies on next start.'],
      err: [],
    });
    expect(await runReadOnly(["plugin", "list"], home)).toEqual({
      code: 0, out: ['"ready" disabled'], err: [],
    });
    const disabledCore = await startCore({ home });
    try {
      expect(disabledCore.plugins.map(plugin => plugin.manifest.name)).not.toContain("ready");
    } finally {
      await disabledCore.stop();
    }

    expect(await invokeCli(["plugin", "enable", "ready"], { home })).toEqual({
      code: 0,
      out: ['Plugin "ready" enabled. Windline runtime is stopped; the change applies on next start.'],
      err: [],
    });
    expect(await runReadOnly(["plugin", "list"], home)).toEqual({
      code: 0, out: ['"ready" ok'], err: [],
    });
    const enabledCore = await startCore({ home });
    try {
      expect(enabledCore.plugins.map(plugin => plugin.manifest.name)).toContain("ready");
    } finally {
      await enabledCore.stop();
    }
    expect(await invokeCli(["plugin", "reload", "r"], { home })).toEqual({
      code: 1, out: [], err: ['Windline runtime is stopped. Start it with "windline runtime" before reloading plugin "ready".'],
    });

    for (const args of [["plugin", "enable"], ["plugin", "disable", "ready", "extra"], ["plugin", "reload", "../ready"]]) {
      const result = await invokeCli(args, { home });
      expect(result.code).not.toBe(0);
    }
  });
});

test("plugin hotplug actions prefer exact canonical names and reject ambiguous shortnames", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    const canonical = await writePlugin(home, "claimed", {}, "export default { init() {} };");
    const alias = await writePlugin(home, "other", {}, "export default { init() {} };");
    await setPluginShortname(canonical, "shared");
    await setPluginShortname(alias, "shared");

    const ambiguous = await invokeCli(["plugin", "disable", "shared"], { home });
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.err[0]).toContain('Plugin identifier "shared" is ambiguous.');
    expect(ambiguous.err[0]).toContain('"claimed"');
    expect(ambiguous.err[0]).toContain('"other"');
    expect(await invokeCli(["plugin", "disable", "claimed"], { home })).toMatchObject({ code: 0 });
    expect(await runReadOnly(["plugin", "list"], home)).toEqual({
      code: 0, out: ['"claimed" disabled', '"other" ok'], err: [],
    });
  });
});

test("offline enable cannot leave the next startup with two single-scope providers", async () => {
  await withTempHome(async home => {
    await ensureHome(home);
    for (const name of ["primary", "replacement"]) {
      await writePlugin(home, name, { provides: ["agent@1"] },
        'export default { init() {}, scopes: { "agent@1": {} } };');
    }
    expect((await invokeCli(["plugin", "disable", "replacement"], { home })).code).toBe(0);
    const result = await invokeCli(["plugin", "enable", "replacement"], { home });
    expect(result.code).toBe(1);
    expect(result.err[0]).toContain('Scope "agent" allows one provider');
    const core = await startCore({ home });
    try {
      expect(core.providers("agent@1")).toEqual(["primary"]);
    } finally {
      await core.stop();
    }
    expect((await invokeCli(["plugin", "disable", "primary"], { home })).code).toBe(0);
    expect((await invokeCli(["plugin", "enable", "replacement"], { home })).code).toBe(0);
  });
});

test("plugin hotplug actions signal the running runtime", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await writePlugin(home, "ready", {});
    const action = spyOn(runtime, "requestPluginAction").mockResolvedValue(true);
    try {
      expect(await invokeCli(["plugin", "enable", "ready"], { home })).toEqual({
        code: 0, out: ['Plugin "ready" enabled.'], err: [],
      });
      expect(await invokeCli(["plugin", "disable", "ready"], { home })).toEqual({
        code: 0, out: ['Plugin "ready" disabled.'], err: [],
      });
      expect(await invokeCli(["plugin", "reload", "ready"], { home })).toEqual({
        code: 0, out: ['Plugin "ready" reloaded.'], err: [],
      });
      expect(action.mock.calls).toEqual([
        [home, "enable", "ready"], [home, "disable", "ready"], [home, "reload", "ready"],
      ]);
    } finally {
      action.mockRestore();
    }
  });
});

test("reserved plugin verbs keep their arity and canonical-name escape hatch", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    for (const name of ["list", "install", "run", "enable", "disable", "reload"]) {
      await writePlugin(home, name, {}, `export default { init() {}, run() { return 6; } };`);
    }

    const list = await invokeCli(["plugin", "list"], { home });
    expect(list.code).toBe(0);
    expect(list.out).toEqual(['"disable" ok', '"enable" ok', '"install" ok', '"list" ok', '"reload" ok', '"run" ok']);
    for (const args of [["plugin", "list", "extra"], ["plugin", "install"], ["plugin", "install", "source", "extra"],
      ["plugin", "run"], ["plugin", "enable"], ["plugin", "disable", "ready", "extra"], ["plugin", "reload", "ready", "extra"]]) {
      expect(await invokeCli(args, { home })).toMatchObject({ code: 2, out: [] });
    }
    for (const name of ["list", "install", "run", "enable", "disable", "reload"]) {
      expect(await invokeCli(["plugin", "run", name], { home })).toEqual({ code: 6, out: [], err: [] });
    }
  });
});

test("direct plugin collisions are rejected before startup and explicit run stays exact", async () => {
  await withTempHome(async (home) => {
    await ensureHome(home);
    await writePlugin(home, "claimed", {}, `
      export default {
        init() { throw new Error("startup failed"); },
        run() { throw new Error("failed plugin must not run"); },
      };
    `);
    const runMarker = join(home, "claimed-alias-ran");
    const unloadMarker = join(home, "claimed-alias-unloaded");
    const alias = await writePlugin(home, "claimed-alias", {}, `
      import { writeFile } from "node:fs/promises";
      export default {
        init() {},
        run() { return writeFile(${JSON.stringify(runMarker)}, "ran"); },
        unload() { return writeFile(${JSON.stringify(unloadMarker)}, "unloaded"); },
      };
    `);
    await setPluginShortname(alias, "claimed");

    const ambiguous = await invokeCli(["plugin", "claimed"], { home });
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.err[0]).toContain('Plugin identifier "claimed" is ambiguous.');
    expect(ambiguous.err[0]).toContain('"claimed-alias"');
    expect(ambiguous.err[0]).toContain('windline plugin run <canonical-name>');
    expect(existsSync(unloadMarker)).toBe(false);
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);

    const exact = await invokeCli(["plugin", "run", "claimed"], { home });
    expect(exact.code).toBe(1);
    expect(exact.err.join("\n")).toContain('No started plugin named "claimed".');
    expect(existsSync(runMarker)).toBe(false);
    expect(await readFile(unloadMarker, "utf8")).toBe("unloaded");
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);

    const invalid = await writePlugin(home, "invalid-canonical", { name: "other" });
    const invalidRunMarker = join(home, "invalid-alias-ran");
    const invalidUnloadMarker = join(home, "invalid-alias-unloaded");
    const invalidAlias = await writePlugin(home, "invalid-alias", {}, `
      import { writeFile } from "node:fs/promises";
      export default {
        init() {},
        run() { return writeFile(${JSON.stringify(invalidRunMarker)}, "ran"); },
        unload() { return writeFile(${JSON.stringify(invalidUnloadMarker)}, "unloaded"); },
      };
    `);
    await setPluginShortname(invalidAlias, "invalid-canonical");

    const invalidAmbiguous = await invokeCli(["plugin", "invalid-canonical"], { home });
    expect(invalidAmbiguous.code).toBe(1);
    expect(invalidAmbiguous.err[0]).toContain('Plugin identifier "invalid-canonical" is ambiguous.');
    expect(invalidAmbiguous.err[0]).toContain('"invalid-alias"');
    expect(existsSync(invalidUnloadMarker)).toBe(false);
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);

    const invalidExact = await invokeCli(["plugin", "run", "invalid-canonical"], { home });
    expect(invalidExact.code).toBe(1);
    expect(invalidExact.err.join("\n")).toContain('No started plugin named "invalid-canonical".');
    expect(existsSync(invalidRunMarker)).toBe(false);
    expect(await readFile(invalidUnloadMarker, "utf8")).toBe("unloaded");
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);
    expect(await readFile(join(invalid, "windline.json"), "utf8")).toContain('"name":"other"');
  });
});

test("user commands manage Core accounts without starting plugins or granting a login", async () => {
  await withCliHome(async (home, pluginDir) => {
    const run = (...args: string[]) => invokeCli(["user", ...args], { home });
    expect((await run("list")).out).toEqual(["root"]);
    expect(await run("create", "asher")).toEqual({ code: 0, out: ['Created user "asher".'], err: [] });
    expect((await run("create", "asher")).code).toBe(1);
    expect((await run("create", "invalid id")).code).toBe(1);
    expect((await run("list")).out).toEqual(["asher", "root"]);
    expect(JSON.parse((await run("info", "asher")).out[0])).toMatchObject({
      id: "asher", groups: [], authAttachments: [],
      effectivePermissions: { allow: ["authentication.asher.mintToken"], deny: [] },
    });
    expect(JSON.parse((await run("info", "root")).out[0]).effectivePermissions).toEqual({
      allow: ["*"], deny: [],
    });
    expect((await run("delete", "root")).code).toBe(1);
    expect((await run("delete", "asher")).code).toBe(0);
    for (const action of ["info", "delete"]) expect((await run(action, "asher")).code).toBe(1);
    expect((await run("list")).out).toEqual(["root"]);
    expect(existsSync(join(pluginDir, "imported"))).toBe(false);
    expect(existsSync(join(home, "data", "root-cli.token"))).toBe(false);
  });
});

test("user info includes identities, group grants and denies, and delete invalidates login tokens", async () => {
  await withTempHome(async (home) => {
    const core = await startCore({ home });
    try {
      const p = core.permissions;
      p.createUser("member", { displayName: "Example" });
      p.createGroup("editors");
      p.addUserToGroup("member", "editors");
      p.grantGroupPermission("editors", "notes.*");
      p.denyUserPermission("member", "notes.delete");
      p.attachAuth("member", "local", "alice");
      p.attachAuth("member", "oidc", "alice");
      const login = core.tokens.mint({ userId: "member" });
      const info = await invokeCli(["user", "info", "member"], { home });
      expect(JSON.parse(info.out[0])).toEqual({
        ...p.getUser("member"),
        groups: ["editors"],
        authAttachments: p.listAuthAttachments("member"),
        effectivePermissions: { allow: ["authentication.member.mintToken", "notes.*"], deny: ["notes.delete"] },
      });
      expect((await invokeCli(["user", "delete", "member"], { home })).code).toBe(0);
      expect(p.resolveAuthAttachment("local", "alice")).toBeNull();
      expect(p.resolveAuthAttachment("oidc", "alice")).toBeNull();
      expect(() => core.tokens.verify(login.token)).toThrow();
    } finally {
      await core.stop();
    }
  });
});

test("rejects malformed user commands before opening the database", async () => {
  await withTempHome(async (home) => {
    for (const args of [[], ["create"], ["info"], ["list", "extra"], ["delete"], ["delete", "a", "b"],
      ["revoke", "a"], ["revoke", "a", "local", "id", "extra"], ["other"]]) {
      expect((await invokeCli(["user", ...args], { home })).code).toBe(2);
    }
    expect(existsSync(join(home, "data"))).toBe(false);
  });
});
