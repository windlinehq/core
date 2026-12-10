import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";
import { scopes } from "@windline/sdk";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const permissionName = /permission|authoriz|grant|deny|deni|approv/i;

test("manifest permissions are stored without making permission decisions", async () => {
  await withTempHome(async (home) => {
    const permissions = ["example.unlisted.*", "an opaque permission label"];
    await writePlugin(home, "provider", { provides: ["example@1"] }, `
      export default { init() {}, scopes: { "example@1": { read() { return "provider result"; } } } };
    `);
    const consumer = await writePlugin(home, "consumer", { require: ["example@1"], permissions }, `
      export let context;
      export let result;
      export default { async init(value) {
        context = value;
        result = await context.scope("example@1").call("read");
      } };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    expect(core.providers("iam@1")).toEqual([]);
    expect(core.plugins.find(({ manifest }) => manifest.name === "consumer")?.manifest.permissions).toEqual(permissions);
    const { context, result } = await loadPlugin(consumer);
    expect(result).toBe("provider result");
    for (const api of [core, context, context.scope("example@1")]) {
      expect(Object.getOwnPropertyNames(api).filter((name) => permissionName.test(name))).toEqual([]);
    }
    await core.stop();
  });
});

test("core modules export no permission checks", async () => {
  const source = new URL("../src/", import.meta.url);
  // Check export names so manifest fields, local code, and comments do not count as an API.
  for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name)) {
      const module = await import(pathToFileURL(join(entry.parentPath, entry.name)).href);
      expect(Object.keys(module).filter((name) => permissionName.test(name))).toEqual([]);
    }
  }
});

test("iam receives stamped callers and its results and errors pass through", async () => {
  await withTempHome(async (home) => {
    expect(scopes.some(({ name }) => name === "iam")).toBe(false);
    const provider = await writePlugin(home, "identity", { provides: ["iam@1"] }, `
      export const callers = [];
      export const decision = { status: "denied" };
      export const failure = new Error("Permission check failed.");
      export default {
        init() {},
        scopes: { "iam@1": {
          check({ caller }) { callers.push(caller); return decision; },
          ask({ caller }) { callers.push(caller); throw failure; },
          async checkLater({ caller }) { callers.push(caller); throw failure; },
        } },
      };
    `);
    const consumer = await writePlugin(home, "consumer", { require: ["iam@1"] }, `
      export let iam;
      export default { init({ scope }) { iam = scope("iam@1"); } };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    expect(core.providers("iam@1")).toEqual(["identity"]);
    const { iam } = await loadPlugin(consumer);
    const { callers, decision, failure } = await loadPlugin(provider);
    const child = iam.as("alice");
    expect(await iam.call("check")).toBe(decision);
    expect(await child.call("check")).toBe(decision);
    expect(await child.as("project").as("review").call("check")).toBe(decision);
    await expect(iam.call("ask")).rejects.toBe(failure);
    await expect(child.call("checkLater")).rejects.toBe(failure);
    expect(callers).toEqual([
      "plugin:consumer", "plugin:consumer:alice", "plugin:consumer:alice:project:review",
      "plugin:consumer", "plugin:consumer:alice",
    ]);
    await core.stop();
  });
});

test("calls, event emitters, and hook cancels use plugin principals", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      let emit;
      export default {
        init(context) { emit = context.emit; },
        scopes: { "agent@1": {
          run({ caller }) { return emit("agent@1", "Check", { caller }); },
        } },
      };
    `);
    const consumer = await writePlugin(home, "consumer", { require: ["agent@1"] }, `
      export let run;
      export default { init({ scope }) { run = () => scope("agent@1").call("run"); } };
    `);
    const observer = await writePlugin(home, "observer", { hooks: ["agent@1:Check"] }, `
      export let received;
      export default {
        init() {},
        hooks: { "agent@1:Check": { pre(envelope) {
          received = envelope;
          return { cancel: true };
        } } },
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { run } = await loadPlugin(consumer);
    expect(await run()).toMatchObject({ cancelled: true, cancels: [{ by: "plugin:observer" }] });
    expect((await loadPlugin(observer)).received).toEqual({
      scope: "agent@1", event: "Check", emitter: "plugin:provider", data: { caller: "plugin:consumer" },
    });
    await core.stop();
  });
});
