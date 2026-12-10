import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";
import { scopes } from "@windline/sdk";
import type { PluginManifest, ScopeRef } from "@windline/sdk";
import { withTempHome, writePlugin } from "./plugin-fixtures";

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
  });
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
            combine(input: unknown, label: string) {
              return { input, label: this.format(label) };
            },
            format(label: string) {
              return label.toUpperCase();
            },
            async later(input: unknown) {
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
          callProvider = () => scope("example@1").call("run");
        },
      };
    `);
    await writePlugin(home, "provider", { provides: ["example@1"] }, `
      export default {
        scopes: { "example@1": { run() { return "provider result"; } } },
        init() {},
      };
    `);

    const core = await startCore({ home });
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["consumer", "provider"]);
    const { callProvider } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    expect(await callProvider()).toBe("provider result");
  });
});

const callErrors: [string, Partial<PluginManifest>, ScopeRef, string, string][] = [
  ["an undeclared scope", {}, "example@1", "run",
    'Plugin "b-consumer" did not declare scope "example@1" in require or want.'],
  ["a scope without a provider", { want: ["absent@1"] }, "absent@1", "run",
    'No started provider for scope "absent@1".'],
  ["a missing own method", { want: ["example@1"] }, "example@1", "toString",
    'Provider "a-provider" for scope "example@1" has no method "toString".'],
];

test.each(callErrors)("reports %s", async (_description, fields, ref, method, message) => {
  await withTempHome(async (home) => {
    await writePlugin(home, "a-provider", { provides: ["example@1"] },
      'export default { scopes: { "example@1": { run() {} } }, init() {} };');
    await writePlugin(home, "b-consumer", fields, `
      export default {
        init({ scope }) {
          return scope("${ref}").call("${method}");
        },
      };
    `);

    const core = await startCore({ home, log() {} });
    expect(core.rejected).toEqual([{ name: "b-consumer", reason: `Plugin failed to start. ${message}` }]);
    expect(core.consumers(ref)).toEqual([]);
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
    expect(existsSync(join(home, "plugins", "provider", "initialized"))).toBe(false);
    expect(core.listScopes()).toEqual([]);
  });
});

test("calls the adapter for the exact version from one provider", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["agent@1", "agent@2"] }, `
      const agent2 = {
        run(input: { text: string }) {
          return "agent@2 " + input.text;
        },
      };
      const agent1 = {
        run(text: string) {
          return agent2.run({ text }).toUpperCase();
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
