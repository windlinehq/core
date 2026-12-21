import { expect, test } from "bun:test";
import { startCore } from "@windline/core";
import type { PluginContext, ScopeRef } from "@windline/sdk";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const consumerSource = `
  export let context;
  export default { init(value) { context = value; } };
`;

function providerSource(ref: ScopeRef, name: string) {
  return `
    export default {
      init() {},
      scopes: { "${ref}": {
        run(call, first, second) {
          const caller = call.caller;
          const changedCaller = Reflect.set(call, "caller", "plugin:forged");
          return { provider: "${name}", caller, changedCaller, callerAfterWrite: call.caller, first, second };
        },
      } },
    };
  `;
}

test("two providers of each multi-provider scope start together", async () => {
  await withTempHome(async (home) => {
    const refs = ["auth@1", "inference@1", "tools@1", "secret@1"] as const;
    const names = [];
    for (const ref of refs) {
      for (const suffix of ["first", "second"]) {
        const name = `${ref.split("@")[0]}-${suffix}`;
        names.push(name);
        await writePlugin(home, name, { provides: [ref] }, providerSource(ref, name));
      }
    }
    const core = await startCore({ home });
    try {
      expect(core.rejected).toEqual([]);
      expect(core.plugins.map(({ manifest }) => manifest.name).sort()).toEqual(names.sort());
      for (const ref of refs) {
        const prefix = ref.split("@")[0];
        expect(core.providers(ref).sort()).toEqual([`${prefix}-first`, `${prefix}-second`]);
      }
    } finally {
      await core.stop();
    }
  });
});

test.each(["context@1", "unlisted@1"] as const)("duplicate providers for %s fail before import", async (ref) => {
  await withTempHome(async (home) => {
    const imported: string[] = [];
    const probe = Symbol.for(`windline.test.duplicate-import.${ref}`);
    Object.defineProperty(globalThis, probe, { value: imported, configurable: true });
    let core: Awaited<ReturnType<typeof startCore>> | undefined;
    try {
      for (const name of ["first-provider", "second-provider"]) {
        await writePlugin(home, name, { provides: [ref] }, `
          globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(probe))})].push("${name}");
          ${providerSource(ref, name)}
        `);
      }

      await expect(startCore({ home, log() {} }).then((started) => { core = started; }))
        .rejects.toThrow(`Scope "${ref.split("@")[0]}" allows one provider. Plugins "first-provider" and "second-provider" both provide it.`);
      expect(imported).toEqual([]);
    } finally {
      if (core) await core.stop();
      Reflect.deleteProperty(globalThis, probe);
    }
  });
});

test("init can call a named optional provider even when another provider starts first", async () => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "agent", { provides: ["agent@1"] }, providerSource("agent@1", "agent"));
    await writePlugin(home, "backup", { provides: ["secret@1"] }, providerSource("secret@1", "backup"));
    const directory = await writePlugin(home, "discord", { require: ["agent@1"], want: ["secret@1"] }, `
      export let result;
      export default {
        async init({ scopes }) {
          result = await scopes.call("secret@1", "localsecret", "run");
        },
      };
    `);
    await writePlugin(home, "localsecret", { provides: ["secret@1"], require: ["store@1"] },
      providerSource("secret@1", "localsecret"));
    await writePlugin(home, "store", { provides: ["store@1"] }, providerSource("store@1", "store"));

    const core = await start({ log() {} });
    expect(core.rejected).toEqual([]);
    expect((await loadPlugin(directory)).result.provider).toBe("localsecret");
  });
});

test("provider lists are sorted snapshots of started providers", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "a-second", { provides: ["tools@1"], require: ["gate@1"] }, providerSource("tools@1", "a-second"));
    const directory = await writePlugin(home, "consumer", { want: ["secret@1"] }, consumerSource);
    await writePlugin(home, "z-first", { provides: ["tools@1", "gate@1"] }, `
      export default { init() {}, scopes: { "tools@1": {}, "gate@1": {} } };
    `);
    await writePlugin(home, "waiting", { provides: ["secret@1"], require: ["missing@1"] }, providerSource("secret@1", "waiting"));

    const core = await startCore({ home, log() {} });
    try {
      const { context }: { context: PluginContext } = await loadPlugin(directory);
      expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["z-first", "a-second", "consumer"]);
      const names = context.scopes.providers("tools@1");
      expect(names).toEqual(["a-second", "z-first"]);
      expect(context.scopes.providers("secret@1")).toEqual([]);
      expect(context.scopes.providers("absent@1")).toEqual([]);
      names.splice(0, 2, "forged");
      expect(context.scopes.providers("tools@1")).toEqual(["a-second", "z-first"]);
    } finally {
      await core.stop();
    }
  });
});

test("named calls route to each provider and stamp the caller and nested principals", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "consumer", { require: ["tools@1", "agent@1"] }, consumerSource);
    for (const name of ["tools-one", "tools-two"]) {
      await writePlugin(home, name, { provides: ["tools@1"] }, providerSource("tools@1", name));
    }
    await writePlugin(home, "agent-plugin", { provides: ["agent@1"] }, providerSource("agent@1", "agent-plugin"));

    const core = await startCore({ home });
    try {
      const { context }: { context: PluginContext } = await loadPlugin(directory);
      const spoof = { caller: "plugin:forged" };
      const expected = (provider: string, caller: string) => ({
        provider, caller, changedCaller: false, callerAfterWrite: caller, first: spoof, second: 42,
      });
      for (const name of ["tools-one", "tools-two"]) {
        expect(await context.scopes.call("tools@1", name, "run", spoof, 42)).toEqual(expected(name, "plugin:consumer"));
      }
      const member = context.scopes.as("member");
      expect(await member.call("tools@1", "tools-one", "run", spoof, 42)).toEqual(expected("tools-one", "plugin:consumer:member"));
      expect(await member.as("sub").call("tools@1", "tools-two", "run", spoof, 42))
        .toEqual(expected("tools-two", "plugin:consumer:member:sub"));
      expect(await context.scope("agent@1").call("run", spoof, 42)).toEqual(expected("agent-plugin", "plugin:consumer"));
      expect(await context.scopes.call("agent@1", "agent-plugin", "run", spoof, 42)).toEqual(expected("agent-plugin", "plugin:consumer"));
    } finally {
      await core.stop();
    }
  });
});

test("calls reject missing provider selection, unavailable providers, and undeclared scopes", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "consumer", { require: ["tools@1"] }, consumerSource);
    await writePlugin(home, "tools-plugin", { provides: ["tools@1"] }, providerSource("tools@1", "tools-plugin"));
    await writePlugin(home, "agent-plugin", { provides: ["agent@1"] }, providerSource("agent@1", "agent-plugin"));
    await writePlugin(home, "waiting", { provides: ["tools@1"], require: ["missing@1"] }, providerSource("tools@1", "waiting"));

    const core = await startCore({ home, log() {} });
    try {
      const { context }: { context: PluginContext } = await loadPlugin(directory);
      await expect(context.scope("tools@1").call("run")).rejects.toThrow('Scope "tools@1" is a multi-provider scope.');
      for (const name of ["missing", "waiting", "agent-plugin"]) {
        await expect(context.scopes.call("tools@1", name, "run"))
          .rejects.toThrow(`Provider "${name}" is not a started provider for scope "tools@1".`);
      }
      await expect(context.scopes.call("agent@1", "agent-plugin", "run"))
        .rejects.toThrow('Plugin "consumer" did not declare scope "agent@1" in require or want.');
    } finally {
      await core.stop();
    }
  });
});

test("a required multi-provider scope remains callable after one provider crashes", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "consumer", { require: ["tools@1"] }, consumerSource);
    for (const name of ["failed", "survivor"]) {
      await writePlugin(home, name, { provides: ["tools@1"] }, providerSource("tools@1", name));
    }
    const core = await startCore({ home, log() {} });
    try {
      const { context }: { context: PluginContext } = await loadPlugin(directory);
      expect(context.scopes.providers("tools@1")).toEqual(["failed", "survivor"]);
      await core.crash("failed", "Provider failed.");
      expect(context.scopes.providers("tools@1")).toEqual(["survivor"]);
      expect(await context.scopes.call("tools@1", "survivor", "run")).toMatchObject({
        provider: "survivor",
        caller: "plugin:consumer",
      });
      await expect(context.scopes.call("tools@1", "failed", "run"))
        .rejects.toThrow('Provider "failed" is not a started provider for scope "tools@1".');
    } finally {
      await core.stop();
    }
  });
});
