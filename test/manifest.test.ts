import { expect, test } from "bun:test";
import { mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PluginManifest } from "@windline/sdk";
import { readPluginManifest, readInstallManifest } from "../src/manifest";
import { withTempHome, writePlugin } from "./plugin-fixtures";

test("reads a manifest with a nested entry and every optional field", async () => {
  await withTempHome(async (home) => {
    const fields = {
      name: "example",
      shortname: "ex-2",
      entry: "src/main.js",
      provides: ["example@2", "search-2@1"],
      require: ["example@1"],
      want: ["extra@1"],
      hooks: [
        "example@2:ExampleEvent",
        "search-2@1:Example:Event",
        "core:PluginPreLoad",
        "core:PluginLoaded",
        "core:PluginPostLoad",
      ],
      permissions: ["example.items.read"],
      config: { properties: { mode: { enum: ["basic", null] } } },
    } satisfies PluginManifest;
    const directory = await writePlugin(home, fields.name, fields);
    expect(await readPluginManifest(home, fields.name)).toEqual({
      manifest: fields,
      entryPath: await realpath(join(directory, fields.entry)),
    });
  });
});

test("defaults omitted manifest lists to empty arrays", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "example");
    const { manifest } = await readPluginManifest(home, "example");
    expect(manifest).toEqual({
      name: "example",
      entry: "main.ts",
      provides: [],
      require: [],
      want: [],
      hooks: [],
      permissions: [],
    });
  });
});

const baseManifest = { name: "example", entry: "main.ts" };
const invalidManifests: [string, string, string, Record<string, unknown> | [] | string | undefined][] = [
  ["a missing manifest", "windline.json", "Manifest file is missing", undefined],
  ["bad JSON", "windline.json", "Invalid JSON", "{"],
  ["a list as the manifest", "windline.json", "Expected a JSON object", []],
  ["a missing name", "name", "Expected a string", { name: undefined }],
  ["a name mismatch", "name", "Must match the plugin folder name", { name: "other" }],
  ["a non-string shortname", "shortname", "Expected a string", { shortname: 1 }],
  ["an uppercase shortname", "shortname", "Expected a lowercase CLI identifier", { shortname: "Example" }],
  ["a shortname starting with a digit", "shortname", "Expected a lowercase CLI identifier", { shortname: "1example" }],
  ["a shortname with an underscore", "shortname", "Expected a lowercase CLI identifier", { shortname: "example_name" }],
  ["the reserved list shortname", "shortname", "Reserved shortname", { shortname: "list" }],
  ["the reserved install shortname", "shortname", "Reserved shortname", { shortname: "install" }],
  ["the reserved run shortname", "shortname", "Reserved shortname", { shortname: "run" }],
  ["a missing entry", "entry", "Expected a relative path", { entry: undefined }],
  ["an unsupported entry extension", "entry", "Expected a relative path", { entry: "main.json" }],
  ["an absolute entry path", "entry", "Expected a relative path", { entry: "/example.ts" }],
  ["a drive-relative entry path", "entry", "Expected a relative path", { entry: "C:example.ts" }],
  ["an entry outside the folder", "entry", "Entry path must stay inside", { entry: "../example-extra/main.ts" }],
  ["a bad scope name", "provides", "Invalid scope reference", { provides: ["2example@1"] }],
  ["a zero scope version", "require", "Invalid scope reference", { require: ["example@0"] }],
  ["a fractional scope version", "want", "Invalid scope reference", { want: ["example@1.5"] }],
  ["a version with a leading zero", "provides", "Invalid scope reference", { provides: ["example@01"] }],
  ["an unknown field", "extra", "Unknown field", { extra: true }],
  ["duplicate scopes", "provides", "Duplicate entries", { provides: ["example@1", "example@1"] }],
  ["duplicate hooks", "hooks", "Duplicate entries", { hooks: ["example@1:Event", "example@1:Event"] }],
  ["a hook without a separator", "hooks", "Invalid hook key", { hooks: ["example@1"] }],
  ["a hook without an event", "hooks", "Invalid hook key", { hooks: ["example@1:"] }],
  ["a hook without a scope", "hooks", "Invalid hook key", { hooks: [":Event"] }],
  ["a hook with a bad scope name", "hooks", "Invalid hook key", { hooks: ["Example@1:Event"] }],
  ["a hook with a bad scope version", "hooks", "Invalid hook key", { hooks: ["example@01:Event"] }],
  ["an empty permission", "permissions", "Expected an array of non-empty strings", { permissions: [""] }],
  ["a want list given as a string", "want", "Expected an array of non-empty strings", { want: "example@1" }],
  ["a list as config", "config", "Expected a JSON object", { config: [] }],
  ["a required scope the plugin provides", "require", "Plugin already provides", {
    provides: ["example@1"], require: ["example@1"],
  }],
  ["a wanted scope the plugin provides", "want", "Plugin already provides", {
    provides: ["example@1"], want: ["example@1"],
  }],
];

test.each(invalidManifests)("rejects %s", async (_description, field, reason, fields) => {
  await withTempHome(async (home) => {
    const directory = join(home, "plugins", "example");
    const file = join(directory, "windline.json");
    await mkdir(directory, { recursive: true });
    if (fields !== undefined) {
      const source = typeof fields === "string" ? fields : JSON.stringify(
        Array.isArray(fields) ? fields : { ...baseManifest, ...fields },
      );
      await writeFile(file, source);
    }

    await expect(readPluginManifest(home, "example")).rejects.toThrow(
      `Plugin folder "example", field "${field}". ${reason}`,
    );
  });
});

test("applies the data directory name rule to the manifest name", async () => {
  await withTempHome(async (home) => {
    await expect(readPluginManifest(home, "example.")).rejects.toThrow(
      'Plugin folder "example.", field "name". Invalid plugin name',
    );
  });
});

test("validates shortnames in staged manifests without changing canonical plugin identity", async () => {
  await withTempHome(async (home) => {
    const stagingFolder = ".install-example-123";
    const directory = join(home, "plugins", stagingFolder);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "windline.json"), JSON.stringify({
      name: "example-plugin",
      shortname: "example",
      entry: "main.ts",
    }));
    await writeFile(join(directory, "main.ts"), "export default { init() {} };");

    const { manifest } = await readInstallManifest(home, directory);
    expect(manifest.name).toBe("example-plugin");
    expect(manifest.shortname).toBe("example");
  });

  await withTempHome(async (home) => {
    const stagingFolder = ".install-example-123";
    const directory = join(home, "plugins", stagingFolder);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "windline.json"), JSON.stringify({
      name: "example-plugin",
      shortname: "Run",
      entry: "main.ts",
    }));
    await writeFile(join(directory, "main.ts"), "export default { init() {} };");

    await expect(readInstallManifest(home, directory)).rejects.toThrow(
      `Plugin folder "${stagingFolder}", field "shortname". Expected a lowercase CLI identifier`,
    );
  });
});

test("rejects a linked entry that resolves outside the plugin folder", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "example");
    const outside = await writePlugin(home, "example-extra");
    const entry = join(directory, "main.ts");
    await rm(entry);
    await symlink(join(outside, "main.ts"), entry);

    await expect(readPluginManifest(home, "example")).rejects.toThrow(
      'Plugin folder "example", field "entry". Entry path must stay inside',
    );
  });
});

test("plugin icons must be small, local images inside the plugin directory", async () => {
  await withTempHome(async home => {
    const dir = await writePlugin(home, "example");
    const outside = join(home, "secret.svg");
    await writeFile(outside, "<svg/>");
    await symlink(outside, join(dir, "linked.svg"));
    await writeFile(join(dir, "large.png"), Buffer.alloc(65_537));
    await writeFile(join(dir, "empty.webp"), "");
    for (const icon of [
      outside, "../../secret.svg", "linked.svg", "large.png", "empty.webp", "missing.svg",
      "main.ts", "https://example.org/icon.png", { path: "icon.svg", monochrome: "true" },
    ]) {
      await writeFile(join(dir, "windline.json"), JSON.stringify({ ...baseManifest, icon }));
      await expect(readInstallManifest(home, dir)).rejects.toThrow('field "icon"');
    }
  });
});
