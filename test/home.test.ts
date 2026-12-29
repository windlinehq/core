import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, ensurePluginDataDir, pluginDataDir, resolveHome } from "@windline/core";

async function withTempDir(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "windline-test-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("resolves the default home, then prefers the environment and the explicit option", async () => {
  await withTempDir(async (directory) => {
    const previousHome = process.env.WINDLINE_HOME;
    try {
      delete process.env.WINDLINE_HOME;
      expect(resolveHome()).toBe(join(homedir(), ".windline"));

      const envHome = join(directory, "env-home");
      process.env.WINDLINE_HOME = envHome;
      expect(resolveHome()).toBe(envHome);

      const optionHome = join(directory, "option-home");
      expect(resolveHome({ home: optionHome })).toBe(optionHome);
      expect(resolveHome({ home: "relative-home" })).toBe(join(process.cwd(), "relative-home"));
      expect(resolveHome({ home: "" })).toBe(envHome);
    } finally {
      if (previousHome === undefined) {
        delete process.env.WINDLINE_HOME;
      } else {
        process.env.WINDLINE_HOME = previousHome;
      }
    }
  });
});

test("creates the base directories and an empty config, then preserves the config", async () => {
  await withTempDir(async (directory) => {
    const home = join(directory, "home");
    await ensureHome(home);

    const entries = await readdir(home, { withFileTypes: true });
    expect(entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()).toEqual([
      "core", "data", "plugins",
    ]);
    expect((await readdir(home, { recursive: true })).sort()).toEqual(["config.toml", "core", "data", "plugins"]);

    const config = join(home, "config.toml");
    expect(await readFile(config)).toHaveLength(0);
    const contents = "[example-plugin]\nenabled = true\n";
    await writeFile(config, contents);
    await ensureHome(home);
    expect(await readFile(config, "utf8")).toBe(contents);
    expect(await readdir(directory)).toEqual(["home"]);
  });
});

test("rejects a directory at the config path", async () => {
  await withTempDir(async (home) => {
    await mkdir(join(home, "config.toml"));
    await expect(ensureHome(home)).rejects.toThrow();
  });
});

test("returns a plugin data path without creating the directory", async () => {
  await withTempDir(async (home) => {
    await ensureHome(home);
    expect(pluginDataDir(home, "example-plugin")).toBe(join(home, "data", "example-plugin"));
    expect(await readdir(join(home, "data"))).toEqual([]);
  });
});

test("creates a plugin data directory and preserves its contents on repeat calls", async () => {
  await withTempDir(async (home) => {
    const data = await ensurePluginDataDir(home, "example-plugin");
    expect(data).toBe(join(home, "data", "example-plugin"));
    const stamp = join(data, ".windline-created");
    const created = await readFile(stamp, "utf8");
    expect(new Date(created).toISOString()).toBe(created);

    const state = join(data, "state.txt");
    await writeFile(state, "example state\n");
    expect(await ensurePluginDataDir(home, "example-plugin")).toBe(data);
    expect(await readFile(stamp, "utf8")).toBe(created);
    expect(await readFile(state, "utf8")).toBe("example state\n");
  });
});

test.each([
  "", ".", "..", "../example", "example/child", "example\\child", "/example", "C:example", "plugin:child", ".. ", "example\0",
])("rejects invalid plugin name %j", async (name) => {
  await withTempDir(async (home) => {
    expect(() => pluginDataDir(home, name)).toThrow("Invalid plugin name");
    await expect(ensurePluginDataDir(home, name)).rejects.toThrow("Invalid plugin name");
    expect(await readdir(home)).toEqual([]);
  });
});

test("older empty plugin directories remain unmarked", async () => {
  await withTempDir(async home => {
    await mkdir(pluginDataDir(home, "legacy"), { recursive: true });
    const legacy = await ensurePluginDataDir(home, "legacy");
    expect(await readdir(legacy)).toEqual([]);
  });
});
