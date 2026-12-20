import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigContextStore, type StoredContext } from "../src/config-context-store";

const homes: string[] = [];
const stores: ConfigContextStore[] = [];

function createHome(): string {
  const home = mkdtempSync(join(tmpdir(), "windline-config-context-test-"));
  homes.push(home);
  return home;
}

function createStore(home: string): ConfigContextStore {
  const store = new ConfigContextStore(home);
  stores.push(store);
  return store;
}

afterEach(() => {
  while (stores.length > 0) stores.pop()?.close();
  while (homes.length > 0) {
    const home = homes.pop();
    if (home) rmSync(home, { recursive: true, force: true });
  }
});

describe("ConfigContextStore", () => {
  test("opens storage lazily and persists contexts with private SQLite permissions", () => {
    const home = createHome();
    const store = createStore(home);
    const dbPath = join(home, "data", "config-contexts.sqlite");

    expect(existsSync(join(home, "data"))).toBe(false);
    expect(store.read("alice", "work")).toBeUndefined();
    expect(store.list("alice")).toEqual([]);
    expect(existsSync(dbPath)).toBe(false);

    const first = store.open("alice", "work", "Work settings");
    expect(first).toEqual({ id: "work", title: "Work settings", revision: 0, overrides: {} });
    expect(existsSync(join(home, "data", "core.sqlite"))).toBe(false);
    if (process.platform !== "win32") expect(statSync(dbPath).mode & 0o777).toBe(0o600);

    const saved = store.save("alice", "work", first.revision, {
      plugin: { greeting: "こんにちは", nested: { enabled: true }, values: [1, null, "x"] },
    });
    expect(saved.revision).toBe(1);
    expect(saved.title).toBe("Work settings");
    store.close();

    const reopened = createStore(home);
    expect(reopened.read("alice", "work")).toEqual(saved);
    expect(reopened.open("alice", "work", "Ignored replacement")).toEqual(saved);
    expect(reopened.list("alice")).toEqual([saved]);
  });

  test("preserves JSON data, including special property names and negative zero", () => {
    const store = createStore(createHome());
    const initial = store.open("alice", "json", "JSON");
    const specialRecord = JSON.parse('{"__proto__":{"safe":true},"negativeZero":-0,"large":9007199254740991}') as Record<string, unknown>;

    const saved = store.save("alice", "json", initial.revision, { plugin: specialRecord as StoredContext["overrides"][string] });
    const read = store.read("alice", "json")!;
    const plugin = read.overrides.plugin as unknown as Record<string, unknown>;
    expect(saved).toEqual(read);
    expect(Object.hasOwn(plugin, "__proto__")).toBe(true);
    expect(plugin.__proto__).toEqual({ safe: true });
    expect(Object.is(plugin.negativeZero, -0)).toBe(true);
    expect(plugin.large).toBe(9007199254740991);
  });

  test("isolates owners and orders each owner's list by context id", () => {
    const store = createStore(createHome());
    const aliceB = store.open("alice", "b", "B");
    const aliceA = store.open("alice", "a", "A");
    const bob = store.open("bob", "b", "Bob's B");
    store.save("alice", "a", aliceA.revision, { plugin: { value: "alice" } });

    expect(store.read("bob", "a")).toBeUndefined();
    expect(store.read("bob", "b")).toEqual(bob);
    expect(store.list("alice").map(context => context.id)).toEqual(["a", "b"]);
    expect(store.list("bob")).toEqual([bob]);
    expect(store.read("alice", "b")).toEqual(aliceB);
  });

  test("rejects stale saves and deletes, including after delete and recreate", () => {
    const home = createHome();
    const firstStore = createStore(home);
    const secondStore = createStore(home);
    const opened = firstStore.open("alice", "work", "Work");

    const saved = firstStore.save("alice", "work", opened.revision, { plugin: { count: 1 } });
    expect(() => secondStore.save("alice", "work", opened.revision, { plugin: { count: 2 } })).toThrow(/Stale context revision/);
    expect(() => secondStore.delete("alice", "work", opened.revision)).toThrow(/Stale context revision/);

    firstStore.delete("alice", "work", saved.revision);
    expect(secondStore.read("alice", "work")).toBeUndefined();
    const recreated = secondStore.open("alice", "work", "New work");
    expect(recreated.revision).toBeGreaterThan(saved.revision);
    expect(recreated.title).toBe("New work");
    expect(() => firstStore.save("alice", "work", saved.revision, {})).toThrow(/Stale context revision/);
    expect(() => firstStore.delete("alice", "work", saved.revision)).toThrow(/Stale context revision/);
  });

  test("rejects values that JSON cannot preserve and enforces the 1 MiB context limit", () => {
    const store = createStore(createHome());
    const opened = store.open("alice", "bounded", "Bounded");

    expect(() => store.save("alice", "bounded", opened.revision, { plugin: { bad: undefined } })).toThrow(/JSON/);
    expect(() => store.save("alice", "bounded", opened.revision, { plugin: { bad: Number.POSITIVE_INFINITY } })).toThrow(/JSON/);
    expect(() => store.save("alice", "bounded", opened.revision, { plugin: { text: "x".repeat(1024 * 1024) } })).toThrow(/1 MiB/);
    expect(store.read("alice", "bounded")).toEqual(opened);

    const saved = store.save("alice", "bounded", opened.revision, { plugin: { valid: true } });
    expect(saved.revision).toBe(1);
  });
});
