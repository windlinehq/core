import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { ensureHome, pluginDataDir, resolveHome } from "@windline/core";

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

test("creates only the base directories and can run again", async () => {
  await withTempDir(async (directory) => {
    const home = join(directory, "home");
    await ensureHome(home);

    const entries = await readdir(home, { withFileTypes: true });
    expect(entries.map((entry) => entry.name).sort()).toEqual(["core", "data", "plugins"]);
    expect(entries.every((entry) => entry.isDirectory())).toBe(true);
    expect(await readdir(home, { recursive: true })).toHaveLength(3);

    await ensureHome(home);
    expect((await readdir(home, { recursive: true })).sort()).toEqual(["core", "data", "plugins"]);
    expect(await readdir(directory)).toEqual(["home"]);

    await rm(home, { recursive: true });
    expect(await readdir(directory)).toEqual([]);
  });
});

test("copying the home backs up its layout, config, and plugin data", async () => {
  await withTempDir(async (directory) => {
    const home = join(directory, "home");
    await ensureHome(home);
    const data = pluginDataDir(home, "example-plugin");
    await mkdir(data);
    await writeFile(join(data, "state.txt"), "example state\n");
    await writeFile(join(home, "config.toml"), "[example-plugin]\n");
    await ensureHome(home);

    const backup = join(directory, "backup");
    await cp(home, backup, { recursive: true });

    expect((await readdir(backup, { recursive: true })).sort()).toEqual(
      (await readdir(home, { recursive: true })).sort(),
    );
    expect(await readFile(join(backup, "config.toml"), "utf8")).toBe("[example-plugin]\n");
    expect(await readFile(join(pluginDataDir(backup, "example-plugin"), "state.txt"), "utf8")).toBe(
      "example state\n",
    );
  });
});

test("returns a plugin data path without creating the directory", async () => {
  await withTempDir(async (home) => {
    await ensureHome(home);
    expect(pluginDataDir(home, "example-plugin")).toBe(join(home, "data", "example-plugin"));
    expect(await readdir(join(home, "data"))).toEqual([]);
  });
});

test.each([
  "", ".", "..", "../example", "example/child", "example\\child", "/example", "C:example", ".. ", "example\0",
])("rejects invalid plugin name %j", (name) => {
  expect(() => pluginDataDir("home", name)).toThrow("Invalid plugin name");
});

test("source has no reference to the old install path", async () => {
  const source = new URL("../src/", import.meta.url);
  const oldPath = ["/opt", "windline"].join("/");

  for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      expect(await readFile(join(entry.parentPath, entry.name), "utf8")).not.toContain(oldPath);
    }
  }
});
