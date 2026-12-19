import { expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startCore } from "@windline/core";
import type { CallInfo } from "@windline/sdk";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const saveContext = `
  export let context;
  export default { init(value) { context = value; } };
`;

function writeEmitter(home: string) {
  return writePlugin(home, "provider", { provides: ["agent@1"] }, `
    export let emit;
    export default { init(context) { emit = context.emit; }, scopes: { "agent@1": {} } };
  `);
}

test("cardinality conflict fails boot and identifies both providers", async () => {
  await withTempHome(async (home) => {
    for (const name of ["first", "second"]) {
      await writePlugin(home, name, { provides: ["example@1"] },
        'export default { init() {}, scopes: { "example@1": {} } };');
    }
    // Core has no rule for disabling a conflicting provider yet.
    await expect(startCore({ home })).rejects.toThrow(
      /Scope "example" allows one provider\. Plugins "(?:first" and "second|second" and "first)" both provide it\./,
    );
  });
});

test("require blocks startup while want reports an absent scope", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "required", { require: ["example@1"] });
    const wanted = await writePlugin(home, "wanted", { want: ["example@1"] }, saveContext);
    const core = await startCore({ home, log() {} });
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["wanted"]);
    expect(core.rejected).toEqual([{ name: "required", reason: "No started provider for required scopes example@1." }]);
    expect((await loadPlugin(wanted)).context.missingWantedScopes).toEqual(["example@1"]);
    await core.stop();
  });
});

test("the caller stamp cannot be set through call inputs", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["example@1"] }, `
      export default { init() {}, scopes: { "example@1": {
        identify(stamp, input) { return { stamp, input }; },
      } } };
    `);
    const consumer = await writePlugin(home, "consumer", { require: ["example@1"] }, saveContext);
    const core = await startCore({ home });
    const { context } = await loadPlugin(consumer);
    const forged = { caller: "plugin:other" };
    context.name = "other";
    const { call } = context.scope("example@1");
    const { stamp, input } = await Reflect.apply(call, forged, ["identify", forged]) as {
      stamp: CallInfo;
      input: unknown;
    };
    expect(stamp.caller).toBe("plugin:consumer");
    expect(Reflect.set(stamp, "caller", forged.caller)).toBe(false);
    expect(input).toBe(forged);
    await core.stop();
  });
});

test("pre hooks start concurrently", async () => {
  await withTempHome(async (home) => {
    const provider = await writeEmitter(home);
    for (const name of ["first", "second"]) {
      await writePlugin(home, name, { hooks: ["agent@1:Check"] }, `
        export default {
          init() {},
          hooks: { "agent@1:Check": { pre({ data: record }) { return record("${name}"); } } },
        };
      `);
    }
    const core = await startCore({ home });
    const { emit } = await loadPlugin(provider);
    const started = new Set<string>();
    const observed: string[] = [];
    // The change log is still open. Record whether both hooks start before either resumes.
    async function record(name: string) {
      started.add(name);
      await Promise.resolve();
      observed.push([...started].sort().join(","));
    }
    await emit("agent@1", "Check", record);
    expect(observed).toEqual(["first,second", "first,second"]);
    await core.stop();
  });
});

test("any cancel skips run and end hooks see the cancellation", async () => {
  await withTempHome(async (home) => {
    const provider = await writeEmitter(home);
    await writePlugin(home, "z-cancel", { hooks: ["agent@1:Check"] }, `
      export default {
        init() {},
        hooks: { "agent@1:Check": { pre() { return { cancel: true, reason: "Check blocked." }; } } },
      };
    `);
    const observer = await writePlugin(home, "observer", { hooks: ["agent@1:Check"] }, `
      export const stages = [];
      export let received;
      export default {
        init() {},
        hooks: { "agent@1:Check": {
          pre() { stages.push("pre"); },
          end(info) { stages.push("end"); received = info; },
        } },
      };
    `);
    const core = await startCore({ home });
    const { emit } = await loadPlugin(provider);
    const { stages } = await loadPlugin(observer);
    const outcome = await emit("agent@1", "Check", null, () => { stages.push("run"); });
    const { received } = await loadPlugin(observer);
    expect(stages).toEqual(["pre", "end"]);
    expect(outcome).toMatchObject({ cancelled: true, cancels: [{ by: "plugin:z-cancel", reason: "Check blocked." }] });
    expect(received.cancelled).toBe(true);
    expect(received.cancels).toEqual(outcome.cancels);
    expect(received).not.toHaveProperty("result");
    await core.stop();
  });
});

test("crashing the sole provider stops required consumers and leaves wanted consumers running", async () => {
  await withTempHome(async (home) => {
    await writePlugin(home, "provider", { provides: ["agent@1"] },
      'export default { init() {}, scopes: { "agent@1": { read() { return "ready"; } } } };');
    await writePlugin(home, "required", { require: ["agent@1"] });
    const wanted = await writePlugin(home, "wanted", { want: ["agent@1"] }, saveContext);
    const core = await startCore({ home, log() {} });
    const { context } = await loadPlugin(wanted);
    const handle = context.scope("agent@1");
    expect(core.rejected).toEqual([]);
    expect(await handle.call("read")).toBe("ready");

    await core.crash("provider", "Provider stopped.");
    expect(core.crashed.map(({ name }) => name)).toEqual(["provider", "required"]);
    expect(core.plugins.map(({ manifest }) => manifest.name)).toEqual(["wanted"]);
    expect(core.providers("agent@1")).toEqual([]);
    await expect(handle.call("read")).rejects.toThrow('No started provider for scope "agent@1".');
    await core.stop();
  });
});

test("config slices are isolated by plugin", async () => {
  await withTempHome(async (home) => {
    // Schema validation is unbuilt. Check which slice each plugin gets.
    await writeFile(join(home, "config.toml"), '[first.settings]\nmode = "first"\n[second.settings]\nmode = "second"\n');
    const first = await writePlugin(home, "first", {}, saveContext);
    const second = await writePlugin(home, "second", {}, saveContext);
    const core = await startCore({ home });
    const firstConfig = (await loadPlugin(first)).context.config.get();
    const secondConfig = (await loadPlugin(second)).context.config.get();
    expect(firstConfig).toEqual({ settings: { mode: "first" } });
    expect(secondConfig).toEqual({ settings: { mode: "second" } });
    expect(firstConfig.settings).not.toBe(secondConfig.settings);
    expect(Reflect.set(firstConfig.settings, "mode", "changed")).toBe(false);
    await core.stop();
  });
});

test("parallel starts keep data, config, and registries in their own homes", async () => {
  await withTempHome(async (firstHome) => {
    await withTempHome(async (secondHome) => {
      const homes = [firstHome, secondHome];
      const refs = ["first@1", "second@1"] as const;
      const plugins = await Promise.all(homes.map(async (home, index) => {
        const ref = refs[index];
        await writeFile(join(home, "config.toml"), `[example]\nvalue = "${ref}"\n`);
        return writePlugin(home, "example", { provides: [ref] }, `
          import { writeFile } from "node:fs/promises";
          import { join } from "node:path";
          export let context;
          export default {
            scopes: { "${ref}": {} },
            async init(value) {
              context = value;
              await writeFile(join(context.dataDir, "state.txt"), context.config.get().value);
            },
          };
        `);
      }));

      const cores = await Promise.all([startCore({ home: firstHome }), startCore({ home: secondHome })]);
      for (const [index, core] of cores.entries()) {
        const { context } = await loadPlugin(plugins[index]);
        const dataDir = join(homes[index], "data", "example");
        expect(core.rejected).toEqual([]);
        expect(context.dataDir).toBe(dataDir);
        expect(context.config.get()).toEqual({ value: refs[index] });
        expect(await readFile(join(dataDir, "state.txt"), "utf8")).toBe(refs[index]);
        expect(core.listScopes()).toEqual([{ ref: refs[index], providers: ["example"], consumers: [] }]);
      }
      await cores[0].stop();
      expect(cores[1].providers("second@1")).toEqual(["example"]);
      await cores[1].stop();
    });
  });
});

test("the repository tests use the core implementation", async () => {
  const source = fileURLToPath(new URL("../src", import.meta.url));
  const transpiler = new Bun.Transpiler({ loader: "ts" });

  // Look for alternate startCore exports in literal imports. Fixture entry paths come from temporary homes.
  for (const root of ["src", "test", "packages"]) {
    const directory = new URL(`../${root}/`, import.meta.url);
    for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
      if (entry.isDirectory()) continue;
      expect(join(entry.parentPath, entry.name)).not.toMatch(/mock|fake|stub-core/i);
      if (root !== "test" || !/\.[cm]?[jt]sx?$/.test(entry.name)) continue;
      const imports = transpiler.scanImports(await readFile(join(entry.parentPath, entry.name), "utf8"));
      for (const { path } of imports) {
        if (isBuiltin(path)) continue;
        const target = Bun.resolveSync(path, entry.parentPath);
        if (dirname(target) === source && target.endsWith(".ts")) continue;
        if (!/\.[cm]?[jt]sx?$/.test(target)) continue;
        const { exports } = transpiler.scan(await readFile(target, "utf8"));
        expect(exports).not.toContain("startCore");
      }
    }
  }
});

test("a PR wake-up reaches inference and safety cancels the exec tool", async () => {
  await withTempHome(async (home) => {
    // The methods and payloads below are for this test. The SDK lists agent@1 without methods.
    const github = await writePlugin(home, "github", { provides: ["github@1"], require: ["agent@1"] }, `
      export const reviews = [];
      export let prOpened;
      export default {
        init({ scope }) {
          const agent = scope("agent@1").as("child");
          prOpened = async (project) => {
            const session = await agent.call("createSession", project);
            return agent.call("sendMessage", { session, type: "internal" });
          };
        },
        scopes: { "github@1": {
          postReview({ caller }, session, review) { reviews.push({ caller, session, review }); },
        } },
      };
    `);
    const agent = await writePlugin(home, "agent", {
      provides: ["agent@1"], require: ["inference@1", "computer@1"],
    }, `
      let emit, computer, scopes;
      export const calls = [];
      export default {
        init(context) {
          emit = context.emit;
          computer = context.scope("computer@1");
          scopes = context.scopes;
        },
        scopes: { "agent@1": {
          createSession({ caller }, project) {
            calls.push({ method: "createSession", caller, project });
            return { id: "pr-1", project };
          },
          sendMessage({ caller }, message) {
            calls.push({ method: "sendMessage", caller, message });
            const provider = scopes.providers("inference@1")[0];
            return scopes.call("inference@1", provider, "startRun", message);
          },
          runTool({ caller }, tool) {
            calls.push({ method: "runTool", caller, tool });
            return emit("agent@1", "PreToolRun", { tool, caller }, () => computer.call(tool));
          },
        } },
      };
    `);
    const inference = await writePlugin(home, "inference", {
      provides: ["inference@1"], want: ["agent@1", "github@1"],
    }, `
      let agent, github;
      export const runs = [];
      export default {
        init({ scope }) { agent = scope("agent@1"); github = scope("github@1"); },
        scopes: { "inference@1": {
          async startRun({ caller }, message) {
            runs.push({ caller, message });
            const read = await agent.call("runTool", "read");
            const exec = await agent.call("runTool", "exec");
            await github.call("postReview", message.session, { source: read.result, execCancelled: exec.cancelled });
            return exec;
          },
        } },
      };
    `);
    const computer = await writePlugin(home, "computer", { provides: ["computer@1"] }, `
      export const calls = [];
      export default {
        init() {},
        scopes: { "computer@1": {
          read({ caller }) { calls.push({ method: "read", caller }); return "plugin source"; },
          exec({ caller }) { calls.push({ method: "exec", caller }); },
        } },
      };
    `);
    const safety = await writePlugin(home, "safety", { hooks: ["agent@1:PreToolRun"] }, `
      export const events = [];
      export default {
        init() {},
        hooks: { "agent@1:PreToolRun": {
          pre({ data }) {
            if (data.tool === "exec") return { cancel: true, reason: "Exec blocked." };
          },
          end(info) { events.push(info); },
        } },
      };
    `);

    const core = await startCore({ home });
    expect(core.rejected).toEqual([]);
    const { prOpened, reviews } = await loadPlugin(github);
    const outcome = await prOpened("example-project");
    const session = { id: "pr-1", project: "example-project" };
    const message = { session, type: "internal" };
    expect((await loadPlugin(agent)).calls).toEqual([
      { method: "createSession", caller: "plugin:github:child", project: session.project },
      { method: "sendMessage", caller: "plugin:github:child", message },
      { method: "runTool", caller: "plugin:inference", tool: "read" },
      { method: "runTool", caller: "plugin:inference", tool: "exec" },
    ]);
    expect((await loadPlugin(inference)).runs).toEqual([{ caller: "plugin:agent", message }]);
    expect((await loadPlugin(computer)).calls).toEqual([{ method: "read", caller: "plugin:agent" }]);
    const cancels = [{ by: "plugin:safety", reason: "Exec blocked." }];
    expect(outcome).toEqual({ cancelled: true, cancels, result: undefined, errors: [] });
    const { events } = await loadPlugin(safety);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ cancelled: false, envelope: { emitter: "plugin:agent" } });
    expect(events[1]).toMatchObject({
      cancelled: true, cancels,
      envelope: {
        scope: "agent@1", event: "PreToolRun", emitter: "plugin:agent",
        data: { tool: "exec", caller: "plugin:inference" },
      },
    });
    expect(reviews).toEqual([{
      caller: "plugin:inference", session, review: { source: "plugin source", execCancelled: true },
    }]);
    await core.stop();
  });
});
