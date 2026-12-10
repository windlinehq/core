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
      expect((await invoke()).call).not.toBe(call);
    }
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
            const first = await Reflect.apply(handle.call, child, ["plugin:other", fake.caller, fake]);
            const stampChanged = Reflect.set(first.call, "caller", fake.caller);
            const second = await handle.call("identify", first.call);
            return { handleChanged, callChanged, stampChanged, first, second, child: await child.call("identify") };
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
      stampChanged: false,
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
      export default {
        scopes: {
          "relay@1": {
            async forward(call) {
              const changed = Reflect.set(call, "caller", "plugin:other");
              const result = await handle.call("identify", call);
              return { changed, result };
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
      export default {
        init({ scope }) {
          const handle = scope("relay@1");
          invoke = () => handle.call("forward");
        },
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { invoke } = await import(pathToFileURL(join(consumer, "main.ts")).href);
    const first = await invoke();
    const second = await invoke();
    expect(first).toEqual({
      changed: false,
      result: { call: { caller: "plugin:relay" }, args: [{ caller: "plugin:consumer" }] },
    });
    expect(second).toEqual(first);
    expect(second.result.args[0]).not.toBe(first.result.args[0]);
  });
});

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
            const alice = scopeHandle.as("alice");
            const deep = scopeHandle.as("1").as("2").as("3").as("4").as("5").as("6").as("7").as("8").as("9");
            return Promise.all([alice, deep, scopeHandle.as(suffix), scopeHandle].map(async (handle) => {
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
      "plugin:consumer:alice",
      "plugin:consumer:1:2:3:4:5:6:7:8:9",
      `plugin:consumer:${suffix}`,
      "plugin:consumer",
    ]);
    for (const invalid of ["", null, undefined, 1]) {
      expect(() => scopeHandle.as(invalid)).toThrow(new TypeError("Principal suffix must be a non-empty string."));
    }
  });
});
