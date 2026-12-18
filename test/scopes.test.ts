import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";
import { scopes } from "@windline/sdk";
import type { CallInfo, PluginManifest, ScopeHandle, ScopeImplementation, ScopeRef } from "@windline/sdk";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const callerTypeCheck = {
  identify(call: CallInfo, value: string) {
    return `${call.caller}:${value}`;
  },
} satisfies ScopeImplementation;
const handleTypeCheck: ScopeHandle = {
  call: async (_method, ...args) => args[0],
  as: () => handleTypeCheck,
};

test("lists started providers and consumers by scope ref", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "a-required", { require: ["example@1"], want: ["example@1"] });
    await writePlugin(home, "b-wanted", { want: ["example@1", "absent@1"] });
    await writePlugin(home, "c-blocked", { require: ["missing@1"], want: ["example@1"] });
    await writePlugin(home, "provider", { provides: ["example@1", "example@2"] },
      'export default { scopes: { "example@1": {}, "example@2": {} }, init() {} };');

    const core = await startCore({ home, log() {} });
    expect(core.rejected.map(({ name }) => name)).toEqual(["c-blocked"]);
    expect(core.providers("example@1")).toEqual(["provider"]);
    expect(core.consumers("example@1")).toEqual(["b-wanted", "a-required"]);
    expect(core.providers("absent@1")).toEqual([]);
    expect(core.consumers("absent@1")).toEqual(["b-wanted"]);
    expect(core.providers("missing@1")).toEqual([]);
    expect(core.consumers("missing@1")).toEqual([]);
    expect(core.listScopes()).toEqual([
      { ref: "example@1", providers: ["provider"], consumers: ["b-wanted", "a-required"] },
      { ref: "absent@1", providers: [], consumers: ["b-wanted"] },
      { ref: "example@2", providers: ["provider"], consumers: [] },
    ]);

    const providerNames = core.providers("example@1");
    const consumerNames = core.consumers("example@1");
    const listings = core.listScopes();
    providerNames.push("unexpected");
    consumerNames.pop();
    listings[0].ref = "other@1";
    listings[0].providers.push("unexpected");
    listings[0].consumers.pop();
    listings.pop();
    expect(core.providers("example@1")).toEqual(["provider"]);
    expect(core.consumers("example@1")).toEqual(["b-wanted", "a-required"]);
    expect(core.listScopes()).toHaveLength(3);
    expect(core.listScopes()[0].ref).toBe("example@1");
  });
});

test("exports an immutable SDK scope catalog", () => {
  expect(Object.isFrozen(scopes)).toBe(true);
  expect(scopes.every(Object.isFrozen)).toBe(true);
  expect(Reflect.set(scopes[0], "name", "changed")).toBe(false);
  expect(Reflect.set(scopes, "8", { name: "changed", version: 1, cardinality: "multiple" })).toBe(false);
  expect(scopes).toEqual([
    { name: "agent", version: 1, cardinality: "single" },
    { name: "context", version: 1, cardinality: "single" },
    { name: "triggers", version: 1, cardinality: "single" },
    { name: "auth", version: 1, cardinality: "multiple" },
    { name: "inference", version: 1, cardinality: "multiple" },
    { name: "tools", version: 1, cardinality: "multiple" },
    { name: "secret", version: 1, cardinality: "multiple" },
    { name: "settings", version: 1, cardinality: "multiple" },
  ]);
});

test.each([
  ["agent", 1],
  ["context", 1],
  ["example", 1],
  ["agent", 2],
] as const)("rejects two providers of %s at versions 1 and %i before import", async (name, secondVersion) => {
  await withTempHome(async (home) => {
    const metadata = scopes.find((scope) => scope.name === name);
    if (name === "example") {
      expect(metadata).toBeUndefined();
    } else {
      expect(metadata).toEqual({ name, version: 1, cardinality: "single" });
    }

    for (const [plugin, version] of [["first", 1], ["second", secondVersion]] as const) {
      const ref: ScopeRef = `${name}@${version}`;
      await writePlugin(home, plugin, { provides: [ref] }, `
        import { writeFile } from "node:fs/promises";
        await writeFile(new URL("./imported", import.meta.url), "imported");
        export default {
          scopes: { "${ref}": {} },
          init() {
            return writeFile(new URL("./initialized", import.meta.url), "initialized");
          },
        };
      `);
    }

    await expect(startCore({ home })).rejects.toThrow(
      `Scope "${name}" allows one provider. Plugins "first" and "second" both provide it.`,
    );
    for (const plugin of ["first", "second"]) {
      expect(existsSync(join(home, "plugins", plugin, "imported"))).toBe(false);
      expect(existsSync(join(home, "plugins", plugin, "initialized"))).toBe(false);
    }
  });
});

test("calls sync and async provider methods with the given arguments", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, `
      export default {
        scopes: {
          "example@1": {
            combine(call: unknown, input: unknown, label: string) {
              return { input, label: this.format(call, label) };
            },
            format(_call: unknown, label: string) {
              return label.toUpperCase();
            },
            async later(_call: unknown, input: unknown) {
              return input;
            },
          },
        },
        init() {},
      };
    `);
    await writePlugin(home, "consumer", { require: ["example@1"] }, `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";

      export default {
        async init({ dataDir, scope }) {
          const input = { value: 7 };
          const handle = scope("example@1");
          const result = await handle.call("combine", input, "example");
          const asyncResult = await handle.call("later", input);
          await writeFile(join(dataDir, "result.json"), JSON.stringify({
            label: result.label, syncIdentity: result.input === input, asyncIdentity: asyncResult === input,
          }));
        },
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    expect(JSON.parse(await readFile(join(home, "data", "consumer", "result.json"), "utf8"))).toEqual({
      label: "EXAMPLE", syncIdentity: true, asyncIdentity: true,
    });
  });
});

test("calls a wanted scope after its provider starts", async () => {
  await withTempHome(async (home) => {
    const consumer = await writePlugin(home, "consumer", { want: ["example@1"] }, `
      export let callProvider: () => Promise<unknown>;
      export default {
        init({ scope }) {
          const handle = scope("example@1");
          callProvider = () => handle.call("run");
        },
      };
    `);
    await writePlugin(home, "provider", { provides: ["example@1"] }, `
      export default {
        scopes: { "example@1": { run(_call: unknown) { return "provider result"; } } },
        init() {},
      };
    `);

    const core = await startCore({ home });
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["consumer", "provider"]);
    const { callProvider } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    expect(await callProvider()).toBe("provider result");
  });
});

test("a wanted handle rejects calls if its provider never starts", async () => {
  await withTempHome(async (home) => {
    const consumer = await writePlugin(home, "consumer", { want: ["absent@1"] }, `
      export let savedHandle: { call(method: string, ...args: unknown[]): Promise<unknown> };
      export default {
        init({ scope }) {
          savedHandle = scope("absent@1");
        },
      };
    `);

    const core = await startCore({ home });
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["consumer"]);
    expect(core.rejected).toEqual([]);
    expect(core.listScopes()).toEqual([
      { ref: "absent@1", providers: [], consumers: ["consumer"] },
    ]);
    const { savedHandle } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    await expect(savedHandle.call("run")).rejects.toThrow('No started provider for scope "absent@1".');
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["consumer"]);
  });
});

const callErrors: [string, Partial<PluginManifest>, ScopeRef, string, string][] = [
  ["an undeclared scope", {}, "example@1", "run",
    'Plugin "b-consumer" did not declare scope "example@1" in require or want.'],
  ["a scope without a provider", { want: ["absent@1"] }, "absent@1", "run",
    'No started provider for scope "absent@1".'],
  ["a missing own method", { want: ["example@1"] }, "example@1", "toString",
    'Provider "a-provider" for scope "example@1" has no method "toString".'],
  ["an inherited method", { want: ["example@1"] }, "example@1", "inherited",
    'Provider "a-provider" for scope "example@1" has no method "inherited".'],
  ["the Object constructor", { want: ["example@1"] }, "example@1", "constructor",
    'Provider "a-provider" for scope "example@1" has no method "constructor".'],
  ["the prototype getter", { want: ["example@1"] }, "example@1", "__proto__",
    'Provider "a-provider" for scope "example@1" has no method "__proto__".'],
];

test.each(callErrors)("reports %s", async (_description, fields, ref, method, message) => {
  await withTempHome(async (home) => {
    const implementation = method === "inherited"
      ? `
        const inherited = { inherited(_call: unknown) { return "not declared"; } };
        const scope = Object.create(inherited);
        scope.run = (_call: unknown) => {};
        export default { scopes: { "example@1": scope }, init() {} };
      `
      : 'export default { scopes: { "example@1": { run(_call: unknown) {} } }, init() {} };';
    await writePlugin(home, "a-provider", { provides: ["example@1"] }, implementation);
    await writePlugin(home, "b-consumer", fields, `
      export default {
        init({ scope }) {
          return scope(${JSON.stringify(ref)}).call(${JSON.stringify(method)});
        },
      };
    `);

    const core = await startCore({ home, log() {} });
    expect(core.rejected).toEqual([{ name: "b-consumer", reason: `Plugin failed to start. ${message}` }]);
    expect(core.consumers(ref)).toEqual([]);
  });
});

test.each(["sync", "async"])("%s provider method errors reject calls without stopping core", async (kind) => {
  await withTempHome(async (home) => {
    const consumer = await writePlugin(home, "consumer", { require: ["example@1"] }, `
      export let invoke: (method: string) => Promise<unknown>;
      export default {
        init({ scope }) {
          const handle = scope("example@1");
          invoke = (method) => handle.call(method);
        },
      };
    `);
    await writePlugin(home, "provider", { provides: ["example@1"] }, `
      export default {
        scopes: { "example@1": {
          ${kind === "async" ? "async " : ""}run(_call: unknown) { throw new Error("provider failed"); },
          who(call) { return call.caller; },
        } },
        init() {},
      };
    `);

    const core = await startCore({ home });
    const { invoke } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    await expect(invoke("run")).rejects.toThrow("provider failed");
    expect(await invoke("who")).toBe("plugin:consumer");
    expect(core.rejected).toEqual([]);
    expect(core.providers("example@1")).toEqual(["provider"]);
  });
});

test.each([
  ["a missing ref", "", 'Missing implementation for scope "example@1".'],
  ["an extra ref", 'scopes: { "example@1": {}, "extra@1": {} },',
    'Unexpected implementation for scope "extra@1".'],
  ["an array as an implementation", 'scopes: { "example@1": [] },',
    'Implementation for scope "example@1" must be an object.'],
  ["a non-function method", 'scopes: { "example@1": { run: true } },',
    'Method "run" of scope "example@1" must be a function.'],
])("rejects a provider with %s before init", async (_description, fields, message) => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, `
      import { writeFile } from "node:fs/promises";
      await writeFile(new URL("./imported", import.meta.url), "imported");
      export default {
        ${fields}
        init() {
          return writeFile(new URL("./initialized", import.meta.url), "initialized");
        },
      };
    `);
    await writePlugin(home, "consumer", { require: ["example@1"] });

    const core = await startCore({ home, log() {} });
    expect(core.plugins).toEqual([]);
    expect(core.rejected).toEqual([
      { name: "provider", reason: `Plugin failed to start. ${message}` },
      { name: "consumer", reason: "No started provider for required scopes example@1." },
    ]);
    expect(existsSync(join(home, "plugins", "provider", "imported"))).toBe(true);
    expect(existsSync(join(home, "plugins", "provider", "initialized"))).toBe(false);
    expect(core.listScopes()).toEqual([]);
  });
});

test("calls the adapter for the exact version from one provider", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["agent@1", "agent@2"] }, `
      const agent2 = {
        run(_call: { readonly caller: string }, input: { text: string }) {
          return "agent@2 " + input.text;
        },
      };
      const agent1 = {
        run(call: { readonly caller: string }, text: string) {
          return agent2.run(call, { text }).toUpperCase();
        },
      };
      export default { scopes: { "agent@1": agent1, "agent@2": agent2 }, init() {} };
    `);
    await writePlugin(home, "consumer", { require: ["agent@1"] }, `
      import { writeFile } from "node:fs/promises";
      import { join } from "node:path";
      export default {
        async init({ dataDir, scope }) {
          const result = await scope("agent@1").call("run", "example");
          await writeFile(join(dataDir, "result.txt"), result);
        },
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    expect(core.providers("agent@1")).toEqual(["provider"]);
    expect(core.providers("agent@2")).toEqual(["provider"]);
    expect(core.consumers("agent@1")).toEqual(["consumer"]);
    expect(core.consumers("agent@2")).toEqual([]);
    expect(await readFile(join(home, "data", "consumer", "result.txt"), "utf8")).toBe("AGENT@2 EXAMPLE");
  });
});

test("logs provider and hook failures without caller suffixes, payloads, or exception text", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["inference@1"] }, `
      export default {
        scopes: { "inference@1": {
          listModels() { throw Object.assign(new Error("private"), { inferenceError: { code: "auth" } }); },
          async run() { throw new Error("private"); },
        } },
        init() {},
      };
    `);
    const path = await writePlugin(home, "client", { require: ["inference@1"], provides: ["agent@1"], hooks: ["agent@1:ToolRun"] }, `
      export let ctx;
      export default {
        init(context) { ctx = context; },
        scopes: { "agent@1": {} },
        hooks: { "agent@1:ToolRun": {
          check() { throw new Error("private"); },
          end() { throw new Error("private"); },
        } },
      };
    `);
    const lines: string[] = [];
    const core = await startCore({ home, log(line) { lines.push(line); throw new Error("broken sink"); } });
    try {
      const { ctx } = await import(pathToFileURL(join(path, "main.ts")).href);
      const handle = ctx.scopes.as("private");
      for (const method of ["listModels", "run"]) {
        await expect(handle.call("inference@1", "provider", method, "private")).rejects.toThrow("private");
      }
      const result = await ctx.emit("agent@1", "ToolRun", "private");
      expect(result.cancelled).toBe(true);
      expect(result.errors).toHaveLength(1);
      expect(lines).toEqual([
        "plugin provider: inference@1.listModels failed code=auth",
        "plugin provider: inference@1.run failed",
        "plugin client: Hook agent@1:ToolRun check failed.",
        "plugin client: Hook agent@1:ToolRun end failed.",
      ]);
    } finally {
      await core.stop();
    }
  });
});
