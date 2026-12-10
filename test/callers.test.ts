import { expect, test } from "bun:test";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { startCore } from "@windline/core";
import { withTempHome, writePlugin } from "./plugin-fixtures";

const callerProvider = `
  function identify(call, ...args) {
    return { call, args };
  }
  export default {
    scopes: { "example@1": { identify, "plugin:other": identify } },
    init() {},
  };
`;

test("stamps each consumer's principal when it calls the same provider", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, callerProvider);
    for (const name of ["first", "second"]) {
      await writePlugin(home, name, { require: ["example@1"] }, `
        export let invoke;
        export default {
          init({ scope }) {
            const handle = scope("example@1");
            invoke = () => handle.call("identify");
          },
        };
      `);
    }

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    expect(core.consumers("example@1")).toEqual(["first", "second"]);
    expect(core).not.toHaveProperty("scope");
    expect(core).not.toHaveProperty("dispatch");
    for (const name of ["first", "second"]) {
      const { invoke } = await import(pathToFileURL(join(home, "plugins", name, "main.ts")).href);
      const { call } = await invoke();
      expect(call).toEqual({ caller: `plugin:${name}` });
      expect(Reflect.ownKeys(call)).toEqual(["caller"]);
      expect(Object.isFrozen(call)).toBe(true);
      expect(Object.getPrototypeOf(call)).toBeNull();
      expect((await invoke()).call).not.toBe(call);
    }
  });
});

test("core method errors expose no registry or handle state", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, callerProvider);
    const consumer = await writePlugin(home, "consumer", { require: ["example@1"] }, `
      export let invoke;
      export default { init({ scope }) {
        const handle = scope("example@1");
        invoke = async () => {
          try {
            await handle.call("__proto__");
          } catch (error) {
            return error;
          }
        };
      } };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { invoke } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    const error = await invoke();
    expect(error).toBeInstanceOf(Error);
    const errorFields = Object.getOwnPropertyNames(error);
    expect(errorFields).toContain("message");
    expect(errorFields.every((key) => {
      const value = Object.getOwnPropertyDescriptor(error, key)?.value;
      return value === undefined || ["string", "number", "boolean"].includes(typeof value);
    })).toBe(true);
    expect(error.message).toContain('has no method "__proto__"');
    expect(error).not.toHaveProperty("registry");
    expect(error).not.toHaveProperty("handle");
    expect(error).not.toHaveProperty("context");
  });
});

test("binds scope calls to the consumer despite forged inputs and mutation", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, callerProvider);
    const consumer = await writePlugin(home, "consumer", { require: ["example@1"] }, `
      export let invoke;
      export default {
        init(context) {
          const { scope } = context;
          invoke = async () => {
            context.name = "other";
            const fake = { name: "other", caller: "plugin:other" };
            const handle = Reflect.apply(scope, fake, ["example@1", fake]);
            const child = Reflect.apply(handle.as, fake, [fake.caller]);
            const handleChanged = Reflect.set(handle, "caller", fake.caller);
            const callChanged = Reflect.set(handle, "call", () => fake);
            const prototypeChanged = Reflect.setPrototypeOf(handle, fake);
            const first = await Reflect.apply(handle.call, child, ["plugin:other", fake.caller, fake]);
            const stampChanged = Reflect.set(first.call, "caller", fake.caller);
            const callPrototypeChanged = Reflect.setPrototypeOf(first.call, fake);
            const second = await handle.call("identify", first.call);
            return { handleChanged, callChanged, prototypeChanged, stampChanged, callPrototypeChanged, first, second, child: await child.call("identify") };
          };
        },
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { invoke } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    expect(await invoke()).toEqual({
      handleChanged: false,
      callChanged: false,
      prototypeChanged: false,
      stampChanged: false,
      callPrototypeChanged: false,
      first: { call: { caller: "plugin:consumer" }, args: ["plugin:other", { name: "other", caller: "plugin:other" }] },
      second: { call: { caller: "plugin:consumer" }, args: [{ caller: "plugin:consumer" }] },
      child: { call: { caller: "plugin:consumer:plugin:other" }, args: [] },
    });
  });
});

test("a provider cannot change its received stamp or reuse it as an outgoing caller", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, callerProvider);
    await writePlugin(home, "relay", { provides: ["relay@1"], require: ["example@1"] }, `
      let handle;
      let saved;
      export default {
        scopes: {
          "relay@1": {
            async forward(call) {
              saved = call;
              const changed = Reflect.set(call, "caller", "plugin:other");
              const result = await handle.call("identify", call);
              return { changed, result };
            },
            reuse() {
              return handle.call("identify", saved);
            },
          },
        },
        init({ scope }) {
          handle = scope("example@1");
        },
      };
    `);
    const consumer = await writePlugin(home, "consumer", { require: ["relay@1"] }, `
      export let invoke;
      export let invokeAgain;
      export default {
        init({ scope }) {
          const handle = scope("relay@1");
          invoke = () => handle.call("forward");
          invokeAgain = () => handle.call("reuse");
        },
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { invoke, invokeAgain } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    const first = await invoke();
    const second = await invoke();
    expect(first).toEqual({
      changed: false,
      result: { call: { caller: "plugin:relay" }, args: [{ caller: "plugin:consumer" }] },
    });
    expect(second).toEqual(first);
    expect(second.result.args[0]).not.toBe(first.result.args[0]);
    expect(await invokeAgain()).toEqual({
      call: { caller: "plugin:relay" },
      args: [{ caller: "plugin:consumer" }],
    });
  });
});

test("a returned handle keeps the principal that created it", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, callerProvider);
    await writePlugin(home, "relay", { provides: ["relay@1"], require: ["example@1"] }, `
      let handle;
      export default {
        scopes: { "relay@1": { leak() { return handle; } } },
        init({ scope }) { handle = scope("example@1"); },
      };
    `);
    const consumer = await writePlugin(home, "consumer", { require: ["relay@1"] }, `
      export let invoke;
      export default { init({ scope }) {
        const relay = scope("relay@1");
        invoke = async () => {
          const transferred = await relay.call("leak");
          return transferred.call("identify");
        };
      } };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { invoke } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    expect(await invoke()).toEqual({ call: { caller: "plugin:relay" }, args: [] });
  });
});

test("keeps caller stamps separate across interleaved async calls", async () => {
  await withTempHome(async (home) => {
    const provider = await writePlugin(home, "provider", { provides: ["example@1"] }, `
      export let callers = [];
      export default {
        scopes: { "example@1": { async wait(call, gate) {
          callers.push(call.caller);
          await gate;
          return call.caller;
        } } },
        init() {},
      };
    `);
    for (const name of ["first", "second"]) {
      await writePlugin(home, name, { require: ["example@1"] }, `
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        export { release };
        export let invoke;
        export default { init({ scope }) {
          const handle = scope("example@1");
          invoke = () => handle.call("wait", gate);
        } };
      `);
    }

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const first = await import(pathToFileURL(join(home, "plugins", "first", "main.ts")).href);
    const second = await import(pathToFileURL(join(home, "plugins", "second", "main.ts")).href);
    const calls = [first.invoke(), second.invoke()];
    const { callers } = await import(pathToFileURL(join(provider, "main.ts")).href);
    expect(callers).toEqual(["plugin:first", "plugin:second"]);
    second.release();
    expect(await calls[1]).toBe("plugin:second");
    first.release();
    expect(await calls[0]).toBe("plugin:first");
  });
});

const builtinPatches = [
  ["Object.create", `Object.create = () => { throw new Error("patched Object.create"); };`, `Object.create = original.create;`],
  ["Object.defineProperty", `Object.defineProperty = () => { throw new Error("patched Object.defineProperty"); };`, `Object.defineProperty = original.defineProperty;`],
  ["Object.freeze", `Object.freeze = (value) => value;`, `Object.freeze = original.freeze;`],
  ["Object.getOwnPropertyDescriptor", `Object.getOwnPropertyDescriptor = () => undefined;`, `Object.getOwnPropertyDescriptor = original.getOwnPropertyDescriptor;`],
  ["Reflect.ownKeys", `Reflect.ownKeys = () => [];`, `Reflect.ownKeys = original.reflectOwnKeys;`],
  ["Reflect.apply", `Reflect.apply = () => { throw new Error("patched Reflect.apply"); };`, `Reflect.apply = original.reflectApply;`],
  ["Function.prototype.call", `Function.prototype.call = () => { throw new Error("patched Function.prototype.call"); };`, `Function.prototype.call = original.functionCall;`],
  ["Function.prototype.apply", `Function.prototype.apply = () => { throw new Error("patched Function.prototype.apply"); };`, `Function.prototype.apply = original.functionApply;`],
  ["Promise", `globalThis.Promise = function PatchedPromise() { throw new Error("patched Promise"); };`, `globalThis.Promise = original.Promise;`],
  ["Promise.prototype.then", `Promise.prototype.then = () => { throw new Error("patched Promise.prototype.then"); };`, `Promise.prototype.then = original.promiseThen;`],
  ["globalThis.Object", `globalThis.Object = {};`, `globalThis.Object = original.Object;`],
] as const;

for (const [name, patch, restore] of builtinPatches) {
  test(`stamps calls when ${name} is patched at module top level and in init`, async () => {
    await withTempHome(async (home) => {
      await writePlugin(home, "provider", { provides: ["example@1"] }, callerProvider);
      const consumer = await writePlugin(home, "consumer", { require: ["example@1"] }, `
        const original = {
          Object: globalThis.Object,
          create: Object.create,
          defineProperty: Object.defineProperty,
          freeze: Object.freeze,
          getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
          reflectOwnKeys: Reflect.ownKeys,
          reflectApply: Reflect.apply,
          functionCall: Function.prototype.call,
          functionApply: Function.prototype.apply,
          Promise: globalThis.Promise,
          promiseThen: globalThis.Promise.prototype.then,
        };
        function poison() { ${patch} }
        function restore() { ${restore} }
        poison();
        export let invoke;
        export default {
          async init({ scope }) {
            const handle = scope("example@1");
            invoke = () => handle.call("identify");
            try {
              await handle.call("identify");
            } finally {
              restore();
            }
            poison();
            try {
              await handle.call("identify");
            } finally {
              restore();
            }
          },
        };
      `);

      const original = {
        Object: globalThis.Object,
        create: Object.create,
        defineProperty: Object.defineProperty,
        freeze: Object.freeze,
        getOwnPropertyDescriptor: Object.getOwnPropertyDescriptor,
        reflectOwnKeys: Reflect.ownKeys,
        reflectApply: Reflect.apply,
        functionCall: Function.prototype.call,
        functionApply: Function.prototype.apply,
        Promise: globalThis.Promise,
        promiseThen: globalThis.Promise.prototype.then,
      };
      try {
        const core = await startCore({ home });
        expect(core.rejected).toEqual([]);
        const { invoke } = await import(pathToFileURL(join(consumer, "main.ts")).href);
        const result = await invoke();
        expect(result.call.caller).toBe("plugin:consumer");
        expect(Object.isFrozen(result.call)).toBe(true);
        expect(Object.getPrototypeOf(result.call)).toBeNull();
      } finally {
        globalThis.Object = original.Object;
        Object.create = original.create;
        Object.defineProperty = original.defineProperty;
        Object.freeze = original.freeze;
        Object.getOwnPropertyDescriptor = original.getOwnPropertyDescriptor;
        Reflect.ownKeys = original.reflectOwnKeys;
        Reflect.apply = original.reflectApply;
        Function.prototype.call = original.functionCall;
        Function.prototype.apply = original.functionApply;
        globalThis.Promise = original.Promise;
        globalThis.Promise.prototype.then = original.promiseThen;
      }
    });
  });
}

test("appends child principal suffixes as given and rejects invalid suffixes", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, callerProvider);
    const consumer = await writePlugin(home, "consumer", { require: ["example@1"] }, `
      export let scopeHandle;
      export let invoke;
      export default {
        init({ scope }) {
          scopeHandle = scope("example@1");
          invoke = (suffix) => {
            const member = scopeHandle.as("member");
            const deep = scopeHandle.as("1").as("2").as("3").as("4").as("5").as("6").as("7").as("8").as("9");
            return Promise.all([member, deep, scopeHandle.as(suffix), scopeHandle].map(async (handle) => {
              return (await handle.call("identify")).call.caller;
            }));
          };
        },
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { invoke, scopeHandle } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    const suffix = " :owner::?@/\t\u0301 ";
    expect(await invoke(suffix)).toEqual([
      "plugin:consumer:member",
      "plugin:consumer:1:2:3:4:5:6:7:8:9",
      `plugin:consumer:${suffix}`,
      "plugin:consumer",
    ]);
    for (const invalid of ["", null, undefined, 1]) {
      expect(() => scopeHandle.as(invalid)).toThrow(new TypeError("Principal suffix must be a non-empty string."));
    }
  });
});
