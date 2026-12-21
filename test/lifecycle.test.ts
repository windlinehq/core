import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";
import { withTempHome, writePlugin } from "./plugin-fixtures";

function loadPlugin(directory: string) {
  return import(pathToFileURL(join(directory, "main.ts")).href);
}

test.each(["crash", "unload"] as const)("an unrelated install leaves a provider stopped after %s", async action => {
  await withTempHome(async (home, start) => {
    await writePlugin(home, "provider", { provides: ["sample@1"] },
      'export default { init() {}, scopes: { "sample@1": {} } };');
    await writePlugin(home, "consumer", { require: ["sample@1"] });
    const core = await start({ log() {} });
    await core[action]("provider", "Stopped for maintenance.");
    await writePlugin(home, "other");
    await core.load("other");
    expect(core.plugins.map(p => p.manifest.name)).toEqual(["other"]);
    await core.load("provider");
    expect(core.providers("sample@1")).toEqual(["provider"]);
    expect(core.consumers("sample@1")).toEqual(["consumer"]);
  });
});

test("stop awaits unloads in reverse start order and reports an unload rejection", async () => {
  await withTempHome(async (home) => {
    for (const name of ["a-dependent", "b-independent", "z-provider"]) {
      const provider = name === "z-provider";
      await writePlugin(home, name, {
        provides: provider ? ["agent@1"] : [],
        require: name === "a-dependent" ? ["agent@1"] : [],
      }, `
        export let onUnload;
        export function setUnload(fn) { onUnload = fn; }
        export default {
          ${provider ? 'scopes: { "agent@1": {} },' : ""}
          init() {},
          unload() { return onUnload(); },
        };
      `);
    }

    const logs: string[] = [];
    const order: string[] = [];
    const core = await startCore({ home, log: (message) => logs.push(message) });
    const names = core.plugins.map(({ manifest }) => manifest.name);
    expect(names).toEqual(["b-independent", "z-provider", "a-dependent"]);
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    for (const name of names) {
      const { setUnload } = await loadPlugin(join(home, "plugins", name));
      setUnload(async () => {
        order.push(name);
        if (name === "a-dependent") {
          entered.resolve();
          await release.promise;
          throw new Error("Cleanup failed.");
        }
      });
    }

    const stopping = core.stop();
    expect(core.stop()).toBe(stopping);
    try {
      await entered.promise;
      expect(order).toEqual(["a-dependent"]);
    } finally {
      release.resolve();
    }
    await stopping;
    await core.stop();
    expect(order).toEqual(["a-dependent", "z-provider", "b-independent"]);
    expect(core.plugins).toEqual([]);
    expect(core.listScopes()).toEqual([]);
    expect(core.unloadErrors).toEqual([{ name: "a-dependent", reason: "Cleanup failed." }]);
    expect(logs).toEqual(['Plugin "a-dependent" failed to unload. Cleanup failed.']);
  });
});

test("stopped contexts and saved handles reject calls, including after another start", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "provider", { provides: ["agent@1"], want: ["example@1"] }, `
      export let context;
      export default {
        scopes: { "agent@1": {} },
        init(value) { context = value; },
      };
    `);
    await writePlugin(home, "example", { provides: ["example@1"] }, `
      export default { init() {}, scopes: { "example@1": { who(call) { return call.caller; } } } };
    `);
    const first = await startCore({ home });
    const { context } = await loadPlugin(directory);
    const handle = context.scope("example@1").as("member");
    expect(await handle.call("who")).toBe("plugin:provider:member");

    await first.stop();
    const second = await startCore({ home });
    await expect(context.emit("agent@1", "Check", null)).rejects.toThrow("Core has stopped.");
    expect(() => context.scope("example@1")).toThrow("Core has stopped.");
    expect(() => handle.as("child")).toThrow("Core has stopped.");
    await expect(handle.call("who")).rejects.toThrow("Core has stopped.");
    const restarted = (await loadPlugin(directory)).context;
    expect(await restarted.scope("example@1").call("who")).toBe("plugin:provider");
    await second.stop();
  });
});

test("a second start on the same home reads new plugin files", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider");
    const first = await startCore({ home });
    expect(first.plugins.map(({ manifest }) => manifest.name)).toEqual(["provider"]);
    await first.stop();

    await writePlugin(home, "provider", { entry: "next.ts", provides: ["agent@1"] }, `
      export default { init() {}, scopes: { "agent@1": { read() { return "new entry"; } } } };
    `);
    const consumer = await writePlugin(home, "consumer", { require: ["agent@1"] }, `
      export let result;
      export default { async init({ scope }) { result = await scope("agent@1").call("read"); } };
    `);
    const second = await startCore({ home });
    expect(second.rejected).toEqual([]);
    expect(second.plugins.map(({ manifest }) => manifest.name)).toEqual(["provider", "consumer"]);
    expect((await loadPlugin(consumer)).result).toBe("new entry");
    await second.stop();
  });
});

test("an invalid unload declaration is rejected before init", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "invalid", {}, `
      export let initialized = false;
      export default {
        init() { initialized = true; },
        get unload() { throw new Error("Getter was called."); },
      };
    `);
    const core = await startCore({ home, log() {} });
    expect(core.rejected).toEqual([{ name: "invalid", reason: "Plugin failed to start. The unload field must be a function." }]);
    expect((await loadPlugin(directory)).initialized).toBe(false);
    await core.stop();
  });
});

test("failed init revokes saved handles and does not register partial state", async () => {
  await withTempHome(async (home) => {
    const provider = await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      export const callers = [];
      export default { init() {}, scopes: { "agent@1": { who(call) { callers.push(call.caller); return call.caller; } } } };
    `);
    const failed = await writePlugin(home, "failed", { provides: ["context@1"], want: ["agent@1"] }, `
      export let context;
      export let handle;
      export default {
        scopes: { "context@1": {} },
        init(value) { context = value; handle = value.scope("agent@1"); throw new Error("Init failed."); },
      };
    `);

    const core = await startCore({ home, log() {} });
    const plugin = await loadPlugin(failed);
    expect(core.rejected).toEqual([{ name: "failed", reason: "Plugin failed to start. Init failed." }]);
    await expect(plugin.handle.call("who")).rejects.toThrow('Plugin "failed" failed to start.');
    await expect(plugin.context.emit("context@1", "Check", null)).rejects.toThrow('Plugin "failed" failed to start.');
    expect(core.providers("context@1")).toEqual([]);
    expect(core.consumers("agent@1")).toEqual([]);
    expect((await loadPlugin(provider)).callers).toEqual([]);
    await core.stop();
  });
});

test("crash removes a provider, revokes its handles, and keeps a wanted consumer running", async () => {
  await withTempHome(async (home) => {
    const provider = await writePlugin(home, "provider", { provides: ["agent@1"], want: ["context@1"] }, `
      export let context;
      export let saved;
      export let unloaded = 0;
      export default {
        scopes: { "agent@1": { who(call) { return call.caller; } } },
        init(value) { context = value; saved = context.scope("context@1").as("member"); },
        unload() { unloaded++; throw new Error("Unload failed."); },
      };
    `);
    const consumer = await writePlugin(home, "consumer", { want: ["agent@1", "context@1"] }, `
      export let wanted;
      export let other;
      export default {
        init({ scope }) { wanted = scope("agent@1"); other = scope("context@1").as("member"); },
      };
    `);
    await writePlugin(home, "support", { provides: ["context@1"] }, `
      export default { init() {}, scopes: { "context@1": { who(call) { return call.caller; } } } };
    `);

    const logs: string[] = [];
    const core = await startCore({ home, log: (message) => logs.push(message) });
    const dropped = await loadPlugin(provider);
    const { wanted, other } = await loadPlugin(consumer);
    expect(await wanted.call("who")).toBe("plugin:consumer");
    expect(await dropped.saved.call("who")).toBe("plugin:provider:member");
    expect(await other.call("who")).toBe("plugin:consumer:member");

    await core.crash("provider", new Error("Example crash."));
    expect(core.crashed).toEqual([{ name: "provider", reason: "Example crash." }]);
    expect(core.unloadErrors).toEqual([{ name: "provider", reason: "Unload failed." }]);
    expect(logs).toEqual(['Plugin "provider" crashed. Example crash.', 'Plugin "provider" failed to unload. Unload failed.']);
    expect(dropped.unloaded).toBe(1);
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["support", "consumer"]);
    expect(core.providers("agent@1")).toEqual([]);
    expect(core.consumers("agent@1")).toEqual(["consumer"]);
    expect(core.consumers("context@1")).toEqual(["consumer"]);
    await expect(wanted.call("who")).rejects.toThrow('No started provider for scope "agent@1".');
    await expect(dropped.saved.call("who")).rejects.toThrow('Plugin "provider" has crashed.');
    await expect(dropped.context.emit("agent@1", "Check", null)).rejects.toThrow('Plugin "provider" has crashed.');
    expect(await other.call("who")).toBe("plugin:consumer:member");
    await core.stop();
    expect(dropped.unloaded).toBe(1);
  });
});

test("crash unloads requirers transitively in plugin name order", async () => {
  await withTempHome(async (home) => {
    const order: string[] = [];
    for (const [name, provided, required] of [
      ["a-leaf", "", "bridge@1"],
      ["b-bridge", "bridge@1", "agent@1"],
      ["independent", "context@1", ""],
      ["provider", "agent@1", ""],
      ["z-requirer", "", "agent@1"],
    ] as const) {
      const directory = await writePlugin(home, name, {
        provides: provided ? [provided] : [], require: required ? [required] : [],
      }, `
        let onUnload;
        export function setUnload(fn) { onUnload = fn; }
        export default {
          ${provided ? `scopes: { "${provided}": {} },` : ""}
          init() {}, unload() { onUnload(); },
        };
      `);
      const { setUnload } = await loadPlugin(directory);
      setUnload(() => order.push(name));
    }

    const core = await startCore({ home, log() {} });
    core.plugins.find(({ manifest }) => manifest.name === "b-bridge")!.manifest.require.length = 0;
    await core.crash("provider", "Example crash.");
    expect(order).toEqual(["provider", "b-bridge", "a-leaf", "z-requirer"]);
    expect(core.crashed).toEqual([
      { name: "provider", reason: "Example crash." },
      { name: "b-bridge", reason: 'Lost required scope "agent@1" after plugin "provider" crashed.' },
      { name: "a-leaf", reason: 'Lost required scope "bridge@1" after plugin "b-bridge" crashed.' },
      { name: "z-requirer", reason: 'Lost required scope "agent@1" after plugin "provider" crashed.' },
    ]);
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["independent"]);
    expect(core.listScopes()).toEqual([{ ref: "context@1", providers: ["independent"], consumers: [] }]);
    await core.stop();
    expect(order.at(-1)).toBe("independent");
  });
});

test.each([
  ["agent", "agent@1", "context", "context@2"],
  ["context", "context@1", "agent", "agent@2"],
] as const)("crashing %s leaves the other provider and its requirer started", async (failed, lost, survivor, kept) => {
  await withTempHome(async (home) => {
    for (const [name, ref] of [[failed, lost], [survivor, kept]] as const) {
      await writePlugin(home, name, { provides: [ref] }, `
        export default { init() {}, scopes: { "${ref}": { who(call) { return call.caller; } } } };
      `);
      await writePlugin(home, `${name}-consumer`, { require: [ref] }, `
        export let handle;
        export default { init({ scope }) { handle = scope("${ref}"); } };
      `);
    }
    const core = await startCore({ home, log() {} });
    expect(core.rejected).toEqual([]);
    await core.crash(failed, "Example crash.");
    expect(core.crashed.map(({ name }) => name)).toEqual([failed, `${failed}-consumer`]);
    expect(core.providers(lost)).toEqual([]);
    expect(core.providers(kept)).toEqual([survivor]);
    expect(core.consumers(kept)).toEqual([`${survivor}-consumer`]);
    const { handle } = await loadPlugin(join(home, "plugins", `${survivor}-consumer`));
    expect(await handle.call("who")).toBe(`plugin:${survivor}-consumer`);
    await core.stop();
  });
});

test("an emit in progress uses its original hooks when a hook plugin crashes", async () => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      export let emit;
      export default { init(context) { emit = context.emit; }, scopes: { "agent@1": {} } };
    `);
    await writePlugin(home, "observer", { hooks: ["agent@1:Check"] }, `
      export default {
        init() {},
        hooks: { "agent@1:Check": {
          async pre({ data }) {
            data.entered();
            await data.release;
            throw new Error("Pre failed.");
          },
          end() { throw new Error("End failed."); },
        } },
      };
    `);
    const core = await startCore({ home, log() {} });
    const { emit } = await loadPlugin(directory);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = emit("agent@1", "Check", { entered: entered.resolve, release: release.promise });
    try {
      await entered.promise;
      await core.crash("observer", "Example crash.");
      expect(await emit("agent@1", "Check", null, ({ emitter }: { emitter: string }) => emitter)).toEqual({
        cancelled: false, cancels: [], result: "plugin:provider", errors: [],
      });
    } finally {
      release.resolve();
    }
    expect(await first).toEqual({
      cancelled: true,
      cancels: [{ by: "plugin:observer", reason: "Pre failed." }],
      result: undefined,
      errors: [{ by: "plugin:observer", message: "End failed." }],
    });
    await core.stop();
  });
});

test("a scope call in progress finishes while later calls from a crashed caller fail", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      export default {
        init() {},
        scopes: { "agent@1": { async read(call, gate) { gate.entered(); await gate.release; return call.caller; } } },
      };
    `);
    const consumer = await writePlugin(home, "consumer", { require: ["agent@1"] }, `
      export let handle;
      export default { init(context) { handle = context.scope("agent@1"); } };
    `);
    const core = await startCore({ home, log() {} });
    const { handle } = await loadPlugin(consumer);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const call = handle.call("read", { entered: entered.resolve, release: release.promise });
    try {
      await entered.promise;
      await core.crash("consumer", "Example crash.");
      await expect(handle.call("read", { entered() {}, release: Promise.resolve() })).rejects.toThrow('Plugin "consumer" has crashed.');
    } finally {
      release.resolve();
    }
    await expect(call).resolves.toBe("plugin:consumer");
    expect(core.consumers("agent@1")).toEqual([]);
    await core.stop();
  });
});

test("concurrent provider crashes unload a shared dependent once", async () => {
  await withTempHome(async (home) => {
    const unloaded: string[] = [];
    for (const [name, ref] of [["agent-provider", "agent@1"], ["context-provider", "context@1"]] as const) {
      const directory = await writePlugin(home, name, { provides: [ref] }, `
        let onUnload;
        export function setUnload(fn) { onUnload = fn; }
        export default { init() {}, scopes: { "${ref}": {} }, unload() { onUnload(); } };
      `);
      (await loadPlugin(directory)).setUnload(() => unloaded.push(name));
    }
    const dependent = await writePlugin(home, "dependent", { require: ["agent@1", "context@1"] }, `
      let onUnload;
      export function setUnload(fn) { onUnload = fn; }
      export default { init() {}, unload() { onUnload(); } };
    `);
    (await loadPlugin(dependent)).setUnload(() => unloaded.push("dependent"));

    const core = await startCore({ home, log() {} });
    await Promise.all([
      core.crash("agent-provider", "Agent failed."),
      core.crash("context-provider", "Context failed."),
    ]);
    expect(unloaded.sort()).toEqual(["agent-provider", "context-provider", "dependent"].sort());
    expect(core.crashed.map(({ name }) => name).sort()).toEqual(["agent-provider", "context-provider", "dependent"].sort());
    expect(core.plugins).toEqual([]);
    expect(core.listScopes()).toEqual([]);
    await core.stop();
    expect(unloaded).toHaveLength(3);
  });
});

test.each(["crash", "stop"] as const)("plugin changes to array prototype methods cannot prevent cleanup during %s", async (action) => {
  await withTempHome(async (home) => {
    const directory = await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      export function poison() {
        Array.prototype.filter = () => { throw new Error("patched filter"); };
        Array.prototype.find = () => { throw new Error("patched find"); };
        Array.prototype.some = () => { throw new Error("patched some"); };
        Array.prototype.reverse = () => { throw new Error("patched reverse"); };
      }
      export default {
        init() {},
        scopes: { "agent@1": {} },
      };
    `);
    const core = await startCore({ home, log() {} });
    const original = {
      filter: Array.prototype.filter,
      find: Array.prototype.find,
      some: Array.prototype.some,
      reverse: Array.prototype.reverse,
    };
    try {
      (await loadPlugin(directory)).poison();
    } finally {
      Array.prototype.filter = original.filter;
      Array.prototype.find = original.find;
      Array.prototype.some = original.some;
      Array.prototype.reverse = original.reverse;
    }
    if (action === "crash") await core.crash("provider", "Example crash.");
    else await core.stop();
    expect(core.plugins).toEqual([]);
    expect(core.listScopes()).toEqual([]);
    await core.stop();
  });
});

test("a provider crash does not wait for its in-flight scope call", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      export default {
        init() {},
        scopes: { "agent@1": { async read(call, gate) { gate.entered(); await gate.release; return call.caller; } } },
      };
    `);
    const consumer = await writePlugin(home, "consumer", { want: ["agent@1"] }, `
      export let handle;
      export default { init(context) { handle = context.scope("agent@1"); } };
    `);
    const core = await startCore({ home, log() {} });
    const { handle } = await loadPlugin(consumer);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const call = handle.call("read", { entered: entered.resolve, release: release.promise });
    await entered.promise;

    await core.crash("provider", "Example crash.");
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["consumer"]);
    await expect(handle.call("read", { entered() {}, release: Promise.resolve() })).rejects.toThrow('No started provider for scope "agent@1".');
    release.resolve();
    await expect(call).resolves.toBe("plugin:consumer");
    await core.stop();
  });
});

test("stop waits for a crash unload before unloading the remaining plugins", async () => {
  await withTempHome(async (home) => {
    const source = `
      let onUnload;
      export function setUnload(fn) { onUnload = fn; }
      export default { init() {}, unload() { return onUnload(); } };
    `;
    const failed = await writePlugin(home, "failed", {}, source);
    const remaining = await writePlugin(home, "remaining", {}, source);
    const core = await startCore({ home, log() {} });
    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const order: string[] = [];
    (await loadPlugin(failed)).setUnload(async () => {
      order.push("failed");
      entered.resolve();
      await release.promise;
    });
    (await loadPlugin(remaining)).setUnload(() => order.push("remaining"));

    const crashing = core.crash("failed", "Example crash.");
    await entered.promise;
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["remaining"]);
    await expect(core.crash("failed", "Again.")).rejects.toThrow('No started plugin named "failed".');
    const stopping = core.stop();
    try {
      await expect(core.crash("remaining", "Too late.")).rejects.toThrow("Core has stopped.");
      expect(order).toEqual(["failed"]);
    } finally {
      release.resolve();
    }
    await Promise.all([crashing, stopping]);
    expect(order).toEqual(["failed", "remaining"]);
  });
});

test("crash rejects unknown plugins and core leaves process error listeners alone", async () => {
  await withTempHome(async (home) => {
    const uncaught = process.listeners("uncaughtException");
    const unhandled = process.listeners("unhandledRejection");
    await writePlugin(home, "example");
    const core = await startCore({ home });
    expect(process.listeners("uncaughtException")).toEqual(uncaught);
    expect(process.listeners("unhandledRejection")).toEqual(unhandled);
    await expect(core.crash("missing", "Example crash.")).rejects.toThrow('No started plugin named "missing".');
    expect(core.crashed).toEqual([]);
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["example"]);
    await core.stop();
  });
});
