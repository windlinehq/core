import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { EventEnvelope, PluginContext, ScopeRef } from "@windline/sdk";
import { createEventBus, readEventHooks } from "../src/events";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const hookKey = "agent@1:ToolRun";

test("dispatches load events to active subscribers with immutable payload snapshots", async () => {
  const bus = createEventBus();
  const keys = ["core:PluginPreLoad", "core:PluginLoaded", "core:PluginPostLoad"];
  const received: EventEnvelope[] = [];
  const subscriber = bus.bindEmitter("plugin:observer", [], () => {});
  subscriber.start(readEventHooks(keys, {
    hooks: {
      "core:PluginPreLoad": { check(envelope: EventEnvelope) { received.push(envelope); } },
      "core:PluginLoaded": { check(envelope: EventEnvelope) { received.push(envelope); } },
      "core:PluginPostLoad": { check(envelope: EventEnvelope) { received.push(envelope); } },
    },
  }));

  const preload: { plugin: string; scopes: ScopeRef[] } = { plugin: "example", scopes: ["agent@1"] };
  await bus.emitCore("PluginPreLoad", preload);
  await bus.emitCore("PluginLoaded", { plugin: "example", scopes: ["agent@1"] as ScopeRef[] });
  await bus.emitCore("PluginPostLoad", { plugins: ["example"], failed: ["bad-example"] });

  expect(received.map(({ event }) => event)).toEqual(["PluginPreLoad", "PluginLoaded", "PluginPostLoad"]);
  const preloadedData = received[0].data as { plugin: string; scopes: readonly string[] };
  const postLoadData = received[2].data as { plugins: readonly string[]; failed: readonly string[] };
  expect(preloadedData).toEqual({ plugin: "example", scopes: ["agent@1"] });
  expect(postLoadData).toEqual({ plugins: ["example"], failed: ["bad-example"] });
  expect(received[0].data).not.toBe(preload);
  expect(preloadedData.scopes).not.toBe(preload.scopes);
  for (const envelope of received) {
    expect(Object.isFrozen(envelope)).toBe(true);
    expect(Object.isFrozen(envelope.data)).toBe(true);
  }
  expect(Object.isFrozen(preloadedData.scopes)).toBe(true);
  expect(Object.isFrozen(postLoadData.plugins)).toBe(true);
  expect(Reflect.set(received[0].data as object, "plugin", "changed")).toBe(false);
  preload.scopes.push("tools@1");
  expect(preloadedData.scopes).toEqual(["agent@1"]);

  subscriber.unregister(keys);
  await bus.emitCore("PluginPostLoad", { plugins: [], failed: [] });
  expect(received).toHaveLength(3);
});

test("validates load event payloads before dispatch", async () => {
  const bus = createEventBus();
  await expect(bus.emitCore("PluginPreLoad", { plugin: "", scopes: [] })).rejects.toThrow(
    'Core event "PluginPreLoad" payload must contain a plugin name and scopes array.',
  );
  await expect(bus.emitCore("PluginLoaded", { plugin: "example", scopes: [1] as never })).rejects.toThrow(
    'Core event "PluginLoaded" payload must contain a plugin name and scopes array.',
  );
  await expect(bus.emitCore("PluginPostLoad", { plugins: ["example"], failed: "bad-example" as never })).rejects.toThrow(
    'Core event "PluginPostLoad" payload must contain plugins and failed string arrays.',
  );
});

function loadPlugin(directory: string) {
  return import(pathToFileURL(join(directory, "main.ts")).href);
}

function writeProvider(home: string) {
  return writePlugin(home, "provider", { provides: ["agent@1", "agent@2"] }, `
    export let emit;
    export default {
      scopes: { "agent@1": {}, "agent@2": {} },
      init(context) { emit = context.emit; },
    };
  `);
}

test("runs pre, run, and end in order with the same envelope and untouched data", async () => {
  await withTempHome(async (home, start) => {
    const provider = await writeProvider(home);
    const observer = await writePlugin(home, "observer", { hooks: [hookKey] }, `
      export const stages = [];
      export let preEnvelope;
      export let endInfo;
      export default {
        hooks: { "${hookKey}": {
          async pre(envelope) {
            stages.push("pre start");
            await Promise.resolve();
            preEnvelope = envelope;
            stages.push("pre finish");
          },
          end(info) {
            endInfo = info;
            stages.push("end");
          },
        } },
        init() {},
      };
    `);

    const core = await start();
    expect(core.rejected).toEqual([]);
    expect(core.consumers("agent@1")).toEqual([]);
    const { emit }: Pick<PluginContext, "emit"> = await loadPlugin(provider);
    const hook = await loadPlugin(observer);
    const accessed: string[] = [];
    const data = new Proxy({ input: "example" }, {
      get() { accessed.push("get"); throw new Error("Unexpected read"); },
      ownKeys() { accessed.push("ownKeys"); throw new Error("Unexpected key lookup"); },
      set() { accessed.push("set"); throw new Error("Unexpected write"); },
      preventExtensions() { accessed.push("preventExtensions"); throw new Error("Unexpected freeze"); },
    });
    let runEnvelope;
    const outcome = await emit("agent@1", "ToolRun", data, async (envelope) => {
      runEnvelope = envelope;
      hook.stages.push("run start");
      await Promise.resolve();
      hook.stages.push("run finish");
      return { status: "done" };
    });

    expect(hook.stages).toEqual(["pre start", "pre finish", "run start", "run finish", "end"]);
    expect(hook.preEnvelope === runEnvelope).toBe(true);
    expect(hook.endInfo.envelope === runEnvelope).toBe(true);
    expect(hook.preEnvelope.data === data).toBe(true);
    expect(accessed).toEqual([]);
    expect(outcome).toEqual({ cancelled: false, cancels: [], result: { status: "done" }, errors: [] });
    expect(outcome.result?.status).toBe("done");
    expect(hook.endInfo.result).toBe(outcome.result);
  });
});

test("routes by exact scope ref and event name, including colons in the event name", async () => {
  await withTempHome(async (home, start) => {
    const provider = await writeProvider(home);
    const observer = await writePlugin(home, "observer", { hooks: [hookKey, "agent@1:Tool:Run"] }, `
      export const received = [];
      export default {
        hooks: {
          "${hookKey}": { pre(envelope) { received.push([envelope.scope, envelope.event]); } },
          "agent@1:Tool:Run": { pre(envelope) { received.push([envelope.scope, envelope.event]); } },
        },
        init() {},
      };
    `);
    expect((await start()).rejected).toEqual([]);
    const { emit } = await loadPlugin(provider);
    await emit("agent@1", "ToolRun", null);
    await emit("agent@2", "ToolRun", null);
    await emit("agent@1", "Other", null);
    await emit("agent@2", "Tool:Run", null);
    await emit("agent@1", "Tool:Run", null);
    const { received } = await loadPlugin(observer);
    expect(received).toEqual([["agent@1", "ToolRun"], ["agent@1", "Tool:Run"]]);
  });
});

test("only a started provider can emit for its declared ref", async () => {
  await withTempHome(async (home, start) => {
    const provider = await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      export let emit;
      export let initError;
      export default {
        scopes: { "agent@1": {} },
        async init(context) {
          emit = context.emit;
          try { await emit("agent@1", "ToolRun", null); }
          catch (error) { initError = error; }
        },
      };
    `);
    const captureEmit = `
      export let emit;
      export default { init(context) { emit = context.emit; } };
    `;
    const consumer = await writePlugin(home, "consumer", { require: ["agent@1"] }, captureEmit);
    const unrelated = await writePlugin(home, "unrelated", {}, captureEmit);
    const failed = await writePlugin(home, "failed", { provides: ["failed@1"], hooks: [hookKey] }, `
      export let emit;
      export default {
        scopes: { "failed@1": {} },
        hooks: { "${hookKey}": { pre() { throw new Error("Hook from failed init"); } } },
        init(context) {
          emit = context.emit;
          throw new Error("Init failed");
        },
      };
    `);

    const core = await start({ log() {} });
    expect(core.rejected.map(({ name }) => name)).toEqual(["failed"]);
    const startedProvider = await loadPlugin(provider);
    expect(startedProvider.initError.message).toContain('cannot emit for scope "agent@1" before it starts');
    for (const [directory, principal] of [[consumer, "plugin:consumer"], [unrelated, "plugin:unrelated"]]) {
      const { emit } = await loadPlugin(directory);
      await expect(Reflect.apply(emit, { name: "provider" }, ["agent@1", "ToolRun", null])).rejects.toThrow(
        `${principal} cannot emit for scope "agent@1". It does not provide that scope.`,
      );
    }
    const { emit } = await loadPlugin(failed);
    await expect(emit("failed@1", "ToolRun", null)).rejects.toThrow('Plugin "failed" failed to start.');
    core.plugins.find(({ manifest }) => manifest.name === "provider")?.manifest.provides.push("agent@2");
    await expect(startedProvider.emit("agent@2", "ToolRun", null)).rejects.toThrow('cannot emit for scope "agent@2"');
    for (const event of ["", 1]) {
      await expect(startedProvider.emit("agent@1", event, null)).rejects.toThrow("Event name must be a non-empty string.");
    }
    expect(await startedProvider.emit("agent@1", "ToolRun", null)).toEqual({
      cancelled: false, cancels: [], result: undefined, errors: [],
    });
  });
});

function barrier(participants: number) {
  const { promise, resolve } = Promise.withResolvers<void>();
  let arrivals = 0;
  return () => {
    if (++arrivals === participants) resolve();
    return promise;
  };
}

async function withDeadline<T>(promise: Promise<T>): Promise<T> {
  const { promise: deadline, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error("Hooks did not reach the barrier together")), 1000);
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

test.each(["original", "swapped"])("runs both hook stages concurrently with %s plugin names", async (names) => {
  await withTempHome(async (home, start) => {
    const provider = await writeProvider(home);
    const preBarrier = barrier(3);
    const endBarrier = barrier(3);
    const byName = new Map<string, string>();
    const directories: string[] = [];
    const cancelHookNames = names === "swapped" ? ["z-hook", "a-hook"] : ["a-hook", "z-hook"];
    for (const [name, role, preOutcome, endOutcome] of [
      [cancelHookNames[0], "first", 'return { cancel: true, reason: "first" };', 'throw new Error("first end");'],
      [cancelHookNames[1], "second", 'throw new Error("second");', 'return Promise.reject(new Error("second end"));'],
      ["observer", "observer", "", ""],
    ]) {
      const providesGate = name === "z-hook";
      byName.set(name, role);
      directories.push(await writePlugin(home, name, {
        hooks: [hookKey],
        require: name === "a-hook" ? ["gate@1"] : [],
        provides: providesGate ? ["gate@1"] : [],
      }, `
        let beforeRun;
        let afterRun;
        export let preFinished = false;
        export let endInfo;
        export function setBarriers(pre, end) { beforeRun = pre; afterRun = end; }
        export default {
          ${providesGate ? 'scopes: { "gate@1": {} },' : ""}
          hooks: { "${hookKey}": {
            async pre() {
              await beforeRun();
              preFinished = true;
              ${preOutcome}
            },
            async end(info) {
              await afterRun();
              endInfo = info;
              ${endOutcome}
            },
          } },
          init() {},
        };
      `));
    }

    const core = await start();
    expect(core.rejected).toEqual([]);
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["observer", "provider", "z-hook", "a-hook"]);
    const plugins = await Promise.all(directories.map(loadPlugin));
    for (const plugin of plugins) plugin.setBarriers(preBarrier, endBarrier);
    const { emit } = await loadPlugin(provider);
    let ran = false;
    const outcome = await withDeadline(emit("agent@1", "ToolRun", null, () => { ran = true; }));

    expect(ran).toBe(false);
    const sortedNames = ["a-hook", "z-hook"];
    const cancels = sortedNames.map((name) => ({ by: `plugin:${name}`, reason: byName.get(name) }));
    const errors = sortedNames.map((name) => ({ by: `plugin:${name}`, message: `${byName.get(name)} end` }));
    expect(outcome).toEqual({ cancelled: true, cancels, result: undefined, errors });
    for (const plugin of plugins) {
      expect(plugin.preFinished).toBe(true);
      expect(plugin.endInfo.cancelled).toBe(true);
      expect(plugin.endInfo.cancels).toEqual(cancels);
      expect(Object.hasOwn(plugin.endInfo, "result")).toBe(false);
    }
  });
});

test.each(["sync", "async"])("end hooks finish after a %s run failure and emit rejects with the original error", async (kind) => {
  await withTempHome(async (home, start) => {
    const provider = await writeProvider(home);
    await writePlugin(home, "a-failing", { hooks: [hookKey] }, `
      export default {
        hooks: { "${hookKey}": { end() { throw new Error("End failed"); } } },
        init() {},
      };
    `);
    const observer = await writePlugin(home, "observer", { hooks: [hookKey] }, `
      export const received = [];
      export default {
        hooks: { "${hookKey}": { async end(info) {
          await Promise.resolve();
          received.push(info);
        } } },
        init() {},
      };
    `);
    expect((await start()).rejected).toEqual([]);
    const { emit } = await loadPlugin(provider);
    const original = new Error("Run failed");
    const run = () => { throw original; };
    await expect(emit("agent@1", "ToolRun", null, kind === "async" ? async () => run() : run)).rejects.toBe(original);
    const { received } = await loadPlugin(observer);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ cancelled: false, cancels: [], runError: "Run failed" });
    expect(Object.hasOwn(received[0], "result")).toBe(false);
    expect(await emit("agent@1", "ToolRun", null, () => 7)).toEqual({
      cancelled: false, cancels: [], result: 7, errors: [{ by: "plugin:a-failing", message: "End failed" }],
    });
    expect(received).toHaveLength(2);
    expect(received[1].result).toBe(7);
  });
});

test("handles unusual pre decisions without invoking decision getters", async () => {
  await withTempHome(async (home, start) => {
    const provider = await writeProvider(home);
    const observer = await writePlugin(home, "observer", { hooks: [hookKey] }, `
      export const decisions = new Map();
      export default {
        hooks: { "${hookKey}": { pre(envelope) { return decisions.get(envelope.data); } } },
        init() {},
      };
    `);
    expect((await start()).rejected).toEqual([]);
    const [{ emit }, { decisions }] = await Promise.all([loadPlugin(provider), loadPlugin(observer)]);
    let cancelGetterCalls = 0;
    let reasonGetterCalls = 0;
    const throwingGetter = { get cancel() { cancelGetterCalls++; throw new Error("cancel getter ran"); } };
    const throwingReason = {
      cancel: true,
      get reason() { reasonGetterCalls++; throw new Error("reason getter ran"); },
    };
    let proxyDescriptorCalls = 0;
    const throwingProxy = new Proxy({}, {
      getOwnPropertyDescriptor(_target, key) {
        if (key === "cancel") {
          proxyDescriptorCalls++;
          throw new Error("decision proxy");
        }
        return undefined;
      },
    });
    decisions.set("null", null);
    decisions.set("number", 4);
    decisions.set("getter", throwingGetter);
    decisions.set("string-cancel", { cancel: "true" });
    decisions.set("promise", Promise.resolve({ cancel: true, reason: "async cancel" }));
    decisions.set("non-string-reason", { cancel: true, reason: 4 });
    decisions.set("reason-getter", throwingReason);
    decisions.set("proxy", throwingProxy);

    for (const value of ["null", "number", "getter", "string-cancel"]) {
      await expect(emit("agent@1", "ToolRun", value)).resolves.toMatchObject({ cancelled: false, cancels: [] });
    }
    expect(cancelGetterCalls).toBe(0);
    expect(reasonGetterCalls).toBe(0);
    expect(await emit("agent@1", "ToolRun", "promise")).toMatchObject({
      cancelled: true, cancels: [{ by: "plugin:observer", reason: "async cancel" }],
    });
    expect(await emit("agent@1", "ToolRun", "non-string-reason")).toMatchObject({
      cancelled: true, cancels: [{ by: "plugin:observer" }],
    });
    expect(await emit("agent@1", "ToolRun", "reason-getter")).toMatchObject({
      cancelled: true, cancels: [{ by: "plugin:observer" }],
    });
    expect(await emit("agent@1", "ToolRun", "proxy")).toMatchObject({
      cancelled: true, cancels: [{ by: "plugin:observer", reason: "decision proxy" }],
    });
    expect(proxyDescriptorCalls).toBe(1);
  });
});

test("recursive emits and scope calls keep the hook principal, and run cannot change stamps", async () => {
  await withTempHome(async (home, start) => {
    const provider = await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      export let emit;
      export default {
        scopes: { "agent@1": { who(call) { return call.caller; } } },
        init(context) { emit = context.emit; },
      };
    `);
    const safety = await writePlugin(home, "safety", {
      require: ["agent@1"],
      provides: ["tools@1"],
      hooks: ["agent@1:PreToolRun", "tools@1:Nested"],
    }, `
      export let nestedEnvelope;
      export let nestedCaller;
      export let nestedResult;
      export let outerEnd;
      export default {
        scopes: { "tools@1": {} },
        hooks: {
          "agent@1:PreToolRun": { async pre() {
            nestedResult = await emit("tools@1", "Nested", null, () => "nested run");
            return { cancel: true, reason: "safety policy" };
          }, end(info) { outerEnd = info; } },
          "tools@1:Nested": { pre(envelope) {
            nestedEnvelope = envelope;
            return scope.call("who").then((caller) => { nestedCaller = caller; });
          } },
        },
        init(context) {
          emit = context.emit;
          scope = context.scope("agent@1");
        },
      };
      let emit;
      let scope;
    `);
    expect((await start()).rejected).toEqual([]);
    const { emit } = await loadPlugin(provider);
    const hook = await loadPlugin(safety);
    const forged = { emitter: "plugin:forged" };
    let ran = false;
    const cancelled = await emit("agent@1", "PreToolRun", forged, () => { ran = true; });
    expect(ran).toBe(false);
    expect(cancelled).toMatchObject({
      cancelled: true, cancels: [{ by: "plugin:safety", reason: "safety policy" }],
    });
    expect(hook.outerEnd.cancelled).toBe(true);
    expect(hook.outerEnd.cancels).toEqual(cancelled.cancels);

    const outcome = await emit("agent@1", "Allowed", forged, (envelope: EventEnvelope) => {
      expect(Reflect.set(envelope, "emitter", "plugin:forged")).toBe(false);
      expect(Reflect.setPrototypeOf(envelope, forged)).toBe(false);
      return envelope.emitter;
    });
    expect(outcome.result).toBe("plugin:provider");
    expect(hook.nestedEnvelope.emitter).toBe("plugin:safety");
    expect(hook.nestedCaller).toBe("plugin:safety");
    expect(hook.nestedResult.result).toBe("nested run");
  });
});

test("stamps and freezes event principals despite forged inputs and patched builtins", async () => {
  await withTempHome(async (home, start) => {
    const provider = await writePlugin(home, "provider", { provides: ["agent@1"] }, `
      export let invoke;
      export default {
        scopes: { "agent@1": {} },
        init(context) {
          const { emit } = context;
          invoke = async () => {
            context.name = "other";
            const fake = { emitter: "plugin:other" };
            const apply = Reflect.apply;
            const freeze = Object.freeze;
            const descriptor = Object.getOwnPropertyDescriptor;
            const sort = Array.prototype.sort;
            const then = Promise.prototype.then;
            Reflect.apply = () => { throw new Error("Patched apply"); };
            Object.freeze = (value) => value;
            Object.getOwnPropertyDescriptor = () => undefined;
            Array.prototype.sort = () => { throw new Error("Patched sort"); };
            Promise.prototype.then = () => { throw new Error("Patched then"); };
            try {
              return await apply(emit, fake, ["agent@1", "ToolRun", fake, undefined, fake]);
            } finally {
              Reflect.apply = apply;
              Object.freeze = freeze;
              Object.getOwnPropertyDescriptor = descriptor;
              Array.prototype.sort = sort;
              Promise.prototype.then = then;
            }
          };
        },
      };
    `);
    const observer = await writePlugin(home, "observer", { hooks: [hookKey] }, `
      export const changes = [];
      export let received;
      const fake = { by: "plugin:other", emitter: "plugin:other" };
      const ownKeys = Reflect.ownKeys;
      Reflect.ownKeys = () => [];
      export default {
        hooks: { "${hookKey}": {
          pre(envelope) {
            changes.push(Reflect.set(envelope, "emitter", fake.emitter));
            changes.push(Reflect.setPrototypeOf(envelope, fake));
            return { cancel: true, by: fake.by };
          },
          end(info) {
            received = info;
            changes.push(Reflect.set(info, "envelope", fake));
            changes.push(Reflect.set(info.cancels, "0", fake));
            changes.push(Reflect.set(info.cancels[0], "by", fake.by));
            changes.push(Reflect.setPrototypeOf(info.cancels[0], fake));
            throw { by: fake.by, message: "End failed" };
          },
        } },
        init() { Reflect.ownKeys = ownKeys; },
      };
    `);

    const ownKeys = Reflect.ownKeys;
    try {
      expect((await start()).rejected).toEqual([]);
    } finally {
      Reflect.ownKeys = ownKeys;
    }
    const hook = await loadPlugin(observer);
    const { invoke } = await loadPlugin(provider);
    const outcome = await invoke();
    expect(hook.changes).toEqual([false, false, false, false, false, false]);
    expect(hook.received.envelope.emitter).toBe("plugin:provider");
    expect(hook.received.envelope.data.emitter).toBe("plugin:other");
    expect(outcome.cancels).toEqual([{ by: "plugin:observer" }]);
    expect(outcome.errors).toEqual([{ by: "plugin:observer", message: "End failed" }]);
    for (const stamp of [hook.received.envelope, outcome.cancels[0], outcome.errors[0]]) {
      expect(Object.isFrozen(stamp)).toBe(true);
      expect(Object.getPrototypeOf(stamp)).toBeNull();
    }
    expect(Reflect.set(outcome.errors[0], "by", "plugin:other")).toBe(false);
  });
});

test.each([
  ["a missing key", "", `Missing implementation for hook "${hookKey}".`],
  ["an extra key", `hooks: { "${hookKey}": {}, "agent@1:Other": {} },`,
    'Unexpected implementation for hook "agent@1:Other".'],
  ["an inherited key", `hooks: Object.create({ "${hookKey}": {} }),`, `Missing implementation for hook "${hookKey}".`],
  ["an array for a hook", `hooks: { "${hookKey}": [] },`, `Implementation for hook "${hookKey}" must be an object.`],
  ["a non-function stage", `hooks: { "${hookKey}": { pre: true } },`, `Stage "pre" of hook "${hookKey}" must be a function.`],
  ["an extra stage", `hooks: { "${hookKey}": { run() {} } },`, `Unexpected stage in hook "${hookKey}". Expected edit, check, pre, or end.`],
])("rejects hook declarations with %s before init", async (_description, fields, message) => {
  await withTempHome(async (home, start) => {
    const observer = await writePlugin(home, "observer", { hooks: [hookKey] }, `
      export let initialized = false;
      export default {
        ${fields}
        init() { initialized = true; },
      };
    `);
    const core = await start({ log() {} });
    expect(core.plugins).toEqual([]);
    expect(core.rejected).toEqual([{ name: "observer", reason: `Plugin failed to start. ${message}` }]);
    expect((await loadPlugin(observer)).initialized).toBe(false);
  });
});
