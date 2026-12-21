import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configSlice, copyConfigRecord, parseConfig } from "../src/config";
import { editConfig, patchConfig } from "../src/config-edit";
import { withTempHome } from "./plugin-fixtures";

function slice(path: string, plugin = "demo") {
  return configSlice(parseConfig(readFileSync(path)), plugin);
}

test("removing the last dotted field keeps an empty table for later rebinding", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const key = "dms.123.sessionId";
    writeFileSync(path, '[demo]\ndms.123.sessionId = "first" # channel\ndms.456.sessionId = "other"\n');
    editConfig(path, "demo", key);
    expect(slice(path)).toEqual({ dms: { "123": {}, "456": { sessionId: "other" } } });
    expect(readFileSync(path, "utf8")).toContain("# channel");
    editConfig(path, "demo", key, '"next"');
    expect(slice(path)).toEqual({ dms: { "123": { sessionId: "next" }, "456": { sessionId: "other" } } });
  });
});

test("nested edits preserve TOML dates in the plugin and inside rewritten arrays", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    writeFileSync(path, "[demo]\nday = 2026-12-21\nitems = [2026-12-20, 1, 2026-12-22]\n");
    editConfig(path, "demo", "items[1]", "2026-12-21");
    expect(readFileSync(path, "utf8")).toContain("items = [2026-12-20, 2026-12-21, 2026-12-22]");
    editConfig(path, "demo", "items[1]");
    expect(readFileSync(path, "utf8")).toBe("[demo]\nday = 2026-12-21\nitems = [2026-12-20, 2026-12-22]\n");
  });
});

test("patches several fields in one rename and preserves untouched bytes, mode and comments", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const prefix = '\uFEFF# note\r\n["de\\u006do"] # demo\r\n\t"limit" =  ';
    const suffix = '\r\n# another plugin\r\n[other]\r\nnotes = """\r\n[demo]\r\nlimit = 42\r\n"""';
    writeFileSync(path, prefix + '1 # keep\r\nold = 1\r\nlist = [\r\n  2, # old item\r\n] # list\r\n' + suffix);
    chmodSync(path, 0o640);
    const mode = statSync(path).mode;
    const rename = spyOn(fs, "renameSync");
    try {
      patchConfig(path, "demo", slice(path), { limit: 10, old: null, list: ["#]", "two"], new: true });
      expect(rename).toHaveBeenCalledTimes(1);
    } finally {
      rename.mockRestore();
    }
    expect(readFileSync(path, "utf8")).toBe(prefix + '10 # keep\r\nlist = ["#]", "two"] # list\r\nnew = true\r\n' + suffix);
    expect(statSync(path).mode).toBe(mode);
  });
});

test("replaces nested tables and arrays of tables while retaining sibling tables", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const keep = "[demo.other]\nfoo='keep'\n";
    writeFileSync(path, '[demo.target] # keep note\nlabel = "one"\n[demo.target.auth]\na=1\n' + keep +
      '[[demo.items]]\na=2\n[[demo.items]]\na=3\n[other]\nvalue=5\n');
    const target = { "a.b": { key: 3 }, "name#": ["one", "two"] };
    patchConfig(path, "demo", slice(path), { target, items: null, added: [true] });
    expect(slice(path)).toEqual({ other: { foo: "keep" }, target, added: [true] });
    expect(readFileSync(path, "utf8")).toContain(keep);
    expect(readFileSync(path, "utf8")).toContain("# keep note");
  });
});

test.each([
  'demo.a.b = 1\ndemo.old = false\n[other]\nmore = 3\n',
  'demo = { a = { b = 1 }, old = false } # inline\n[other]\nmore = 3\n',
  '[demo]\na.b = 1\nold = false\n[other]\nmore = 3\n',
  '[demo]\nold = false\n[demo.a]\nb = 1\n[other]\nmore = 3\n',
])("patches values in %s", async text => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    writeFileSync(path, text);
    const patch = { a: { b: 2 }, old: null, "quoted.key": true };
    patchConfig(path, "demo", { a: { b: 1 }, old: false }, patch);
    expect(slice(path)).toEqual({ a: { b: 2 }, "quoted.key": true });
    expect(slice(path, "other")).toEqual({ more: 3 });
  });
});

test("new plugin and arbitrary literal keys round-trip without creating other tables", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const plugin = 'name."]\n[other';
    const patch = {
      ["__proto__"]: { ["__proto__"]: true, constructor: 1 },
      "a=b": [{ label: "line\n[other]\n# comment\t\\\"\x7f" }, { label: "" }],
      "empty": {}, "": false, n: 0.00001,
    };
    patchConfig(path, plugin, {}, patch);
    expect(slice(path, plugin)).toEqual(patch);
    expect(Object.keys(parseConfig(readFileSync(path)))).toEqual([plugin]);
    const inode = statSync(path).ino;
    patchConfig(path, plugin, slice(path, plugin), { ...patch, missing: null });
    expect(statSync(path).ino).toBe(inode);
  });
});

test("refuses stale or unrepresentable writes and preserves independent external edits", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const text = "[demo]\nenabled = true\n[other]\nx = 1\n";
    writeFileSync(path, text);
    const current = slice(path);
    expect(() => patchConfig(path, "demo", {}, { enabled: false })).toThrow(/changed/);
    for (const bad of [NaN, Infinity, [null], { x: null }, "x".repeat(1024 * 1024)]) {
      expect(() => patchConfig(path, "demo", current, { enabled: false, bad })).toThrow();
      expect(readFileSync(path, "utf8")).toBe(text);
    }
    writeFileSync(path, text.replace("x = 1", "x = 2"));
    patchConfig(path, "demo", current, { enabled: false });
    expect(slice(path, "other")).toEqual({ x: 2 });
  });
});

test("refuses symlinks, competing writers and non-table targets", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const link = join(home, "link");
    writeFileSync(path, "demo = 3\n");
    symlinkSync(path, link);
    expect(() => patchConfig(link, "demo", {}, { x: 1 })).toThrow(/regular file/);
    expect(() => patchConfig(path, "demo", {}, { x: 1 })).toThrow(/top-level table/);
    writeFileSync(join(home, ".config-edit.lock"), "");
    expect(() => patchConfig(path, "other", {}, { x: 1 })).toThrow(/locked/);
    expect(readFileSync(path, "utf8")).toBe("demo = 3\n");
  });
});

test("keeps temporal literals and nested arrays in unrelated inline fields", async () => {
  await withTempHome(async home => {
    const path = join(home, "config.toml");
    const other = "date = 2026-01-02, labels = ['a,b', { s = 'foo' }]";
    writeFileSync(path, "demo = { old = 1, " + other + " } # inline");
    patchConfig(path, "demo", slice(path), { old: null, enabled: true });
    expect(readFileSync(path, "utf8")).toBe("demo = { " + other + ", enabled = true } # inline");
  });
});

test("can compose and freeze a candidate using previously frozen config objects", () => {
  const previous = copyConfigRecord({ nested: { values: [1, 2] } });
  const next = copyConfigRecord(Object.assign(Object.create(null), previous, { newKey: true }));
  expect(next).toEqual({ nested: { values: [1, 2] }, newKey: true });
  expect(Object.getPrototypeOf(next)).toBeNull();
  expect(Object.isFrozen(next.nested)).toBe(true);
  expect(next.nested).not.toBe(previous.nested);
});
