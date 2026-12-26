import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configPermissions, isConfigValidationError, type ConfigPatch, type ConfigRecord, type PluginRunInvocation } from "@windline/sdk";
import { runCli } from "../src/cli";
import type { Prompts } from "../src/cli-prompts";
import { createPluginCliHost } from "../src/plugin-cli";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const schema = {
  type: "object",
  properties: {
    model: { type: "string", "x-windline": { editable: true, live: true } },
    tokenSecret: { type: "string", writeOnly: true, "x-windline": { setup: true } },
    hidden: { type: "string" },
    apiKey: { type: "string", "x-windline": { editable: true } },
    nested: { type: "object", properties: { child: { type: "string", "x-windline": { setup: true } } } },
  },
  additionalProperties: false,
};

const initial = '[demo]\nmodel = "small" # keep comment\ntokenSecret = "old-ref"\nhidden = "private"\napiKey = "hidden-key"\n\n[other]\nmode = "untouched"\n';

async function fixture(home: string) {
  const target = await writePlugin(home, "demo", { config: schema }, `
    export let run;
    export let validate;
    export function onRun(fn) { run = fn; }
    export function onValidate(fn) { validate = fn; }
    export default {
      init() {},
      run(invocation) { return run(invocation); },
      config: { validate(values) { return validate?.(values); } },
    };
  `);
  const path = join(home, "config.toml");
  await writeFile(path, initial);
  const plugin: {
    onRun(handler: (invocation: PluginRunInvocation) => void | Promise<void>): void;
    onValidate(handler: (values: ConfigRecord) => void | Promise<void>): void;
  } = await loadPlugin(target);
  return { path, ...plugin };
}

test("an unbound plugin can save setup config through direct CLI and the interactive menu", async () => {
  await withTempHome(async home => {
    await writePlugin(home, "demo", { shortname: "d", config: schema }, `
      export default {
        init(context) {
          if ("setupConfig" in context) throw new Error("Unexpected setup capability in init.");
        },
        async run({ args, setupConfig }) {
          await setupConfig.patch({ tokenSecret: args[0] ?? "menu-ref" });
        },
      };
    `);
    const path = join(home, "config.toml");
    const errors: string[] = [];
    const io = { out() {}, err(line: string) { errors.push(line); } };
    expect(await runCli(["plugin", "d", "direct-ref"], io, { home, interactive: false })).toBe(0);
    expect(await readFile(path, "utf8")).toContain('tokenSecret = "direct-ref"');

    const answers = ["plugin", "run", "demo"];
    const prompts: Prompts = {
      async select() { return answers.shift()!; },
      async text() { return ""; },
      async confirm() { return false; },
    };
    expect(await runCli([], io, { home, interactive: true, prompts })).toBe(0);
    expect(answers).toEqual([]);
    expect(errors).toEqual([]);
    expect(await readFile(path, "utf8")).toContain('tokenSecret = "menu-ref"');
  });
});

test.each([undefined, false])("programmatic runs omit setupConfig with cliInvocation=%s", async cliInvocation => {
  await withTempHome(async (home, start) => {
    const { onRun } = await fixture(home);
    onRun(invocation => {
      expect("setupConfig" in invocation).toBe(false);
      expect("setupConfig" in invocation.context).toBe(false);
    });
    const core = await start({ log() {}, cliInvocation });
    expect(await core.runPlugin("demo", [], createPluginCliHost())).toBe(0);
  });
});

test("setup patches only eligible fields of the invoked plugin and public config stays filtered", async () => {
  await withTempHome(async (home, start) => {
    const { path, onRun } = await fixture(home);
    const core = await start({ log() {}, cliInvocation: true });
    onRun(async ({ setupConfig: setup, context, token }) => {
      const before = await context.config.describe(token, "demo");
      expect(before.values).toEqual({ model: "small" });
      expect(Object.keys(before.schema.properties as object)).toEqual(["model"]);
      await expect(context.config.describe(token, "demo", { tokenSecret: "invalid-draft" })).rejects.toThrow("not editable");
      await expect(context.config.patch(token, "demo", before.revision, { tokenSecret: "invalid-patch" })).rejects.toThrow("not editable");
      const denied: ConfigPatch[] = [{ model: "invalid", hidden: null }, { apiKey: null }, { nested: { child: "value" } }, { other: { mode: "changed" } }];
      for (const patch of denied) {
        await expect(setup!.patch(patch)).rejects.toThrow("not editable");
      }
      expect(await setup!.patch({ model: "large", tokenSecret: null })).toBeUndefined();
      expect(context.config.get().tokenSecret).toBe("old-ref");
      const after = await context.config.describe(token, "demo");
      expect(after.schema).toEqual(before.schema);
      expect(after.values).toEqual({ model: "large" });
      expect(after.restartPending).toEqual([]);
      await expect(setup!.patch({ model: "second-save" })).rejects.toThrow("stale");
    });
    await core.runPlugin("demo");
    expect(await readFile(path, "utf8")).toBe(initial.replace('model = "small"', 'model = "large"').replace('tokenSecret = "old-ref"\n', ""));
  });
});

test("setup detects changes during an invocation and pending values on touched fields", async () => {
  await withTempHome(async (home, start) => {
    const { path, onRun } = await fixture(home);
    const core = await start({ log() {}, cliInvocation: true });
    const pending = initial.replace("old-ref", "manual-ref");
    onRun(async ({ setupConfig }) => {
      await writeFile(path, pending);
      await expect(setupConfig!.patch({ model: "stale" })).rejects.toThrow("stale");
    });
    await core.runPlugin("demo");
    expect(await readFile(path, "utf8")).toBe(pending);
    onRun(async ({ setupConfig }) => {
      await expect(setupConfig!.patch({ tokenSecret: "overwrite-pending" })).rejects.toThrow("stale");
      await setupConfig!.patch({ model: "large" });
    });
    await core.runPlugin("demo");
    expect(await readFile(path, "utf8")).toBe(pending.replace('model = "small"', 'model = "large"'));
  });
});

test("setup preserves an external edit made during validation", async () => {
  await withTempHome(async (home, start) => {
    const { path, onRun, onValidate } = await fixture(home);
    const core = await start({ log() {}, cliInvocation: true });
    const external = initial.replace("old-ref", "external-ref");
    onValidate(async values => {
      if (values.tokenSecret === "setup-ref") await writeFile(path, external);
    });
    onRun(async ({ setupConfig }) => {
      await expect(setupConfig!.patch({ tokenSecret: "setup-ref" })).rejects.toThrow(/^Cannot save config\.toml\.$/);
    });
    await core.runPlugin("demo");
    expect(await readFile(path, "utf8")).toBe(external);
  });
});

test("setup hides schema, plugin validation and patch input details", async () => {
  await withTempHome(async (home, start) => {
    const { path, onRun, onValidate } = await fixture(home);
    const core = await start({ log() {}, cliInvocation: true });
    onValidate(values => {
      if (values.tokenSecret === "rejected-ref") throw new Error(`Invalid reference ${values.tokenSecret}; previous hidden value ${values.hidden}`);
    });
    onRun(async ({ setupConfig }) => {
      for (const tokenSecret of [12, "rejected-ref"]) {
        const result = await setupConfig!.patch({ tokenSecret }).catch(error => error);
        expect(isConfigValidationError(result)).toBe(true);
        expect(result.message).toBe("Setup config validation failed.");
        expect(result.cause).toBeUndefined();
      }
      const input = new Proxy({}, { ownKeys() { throw new Error("private input details"); } });
      await expect(setupConfig!.patch(input)).rejects.toThrow(/^Invalid setup config patch\.$/);
    });
    await core.runPlugin("demo");
    expect(await readFile(path, "utf8")).toBe(initial);
  });
});

test("setup checks bound principal permissions before writing", async () => {
  await withTempHome(async (home, start) => {
    const { path, onRun } = await fixture(home);
    const core = await start({ log() {}, cliInvocation: true });
    const user = core.permissions.createUser("setup-user");
    core.permissions.attachPrincipal("plugin:demo", user.id);
    const read = configPermissions.read("demo");
    const write = configPermissions.write("demo");
    onRun(async ({ setupConfig }) => { await setupConfig!.patch({ tokenSecret: "new-ref" }); });
    core.permissions.grantUserPermission(user.id, read);
    await expect(core.runPlugin("demo")).rejects.toThrow("Permission denied");
    core.permissions.revokeUserPermission(user.id, read);
    core.permissions.grantUserPermission(user.id, write);
    await expect(core.runPlugin("demo")).rejects.toThrow("Permission denied");
    expect(await readFile(path, "utf8")).toBe(initial);
    core.permissions.grantUserPermission(user.id, read);
    await core.runPlugin("demo");
    expect(await readFile(path, "utf8")).toBe(initial.replace("old-ref", "new-ref"));
  });
});

test.each(["permission", "binding", "token"])("setup rechecks %s after asynchronous validation", async changed => {
  await withTempHome(async (home, start) => {
    const { path, onRun, onValidate } = await fixture(home);
    const core = await start({ log() {}, cliInvocation: true });
    const user = core.permissions.createUser("setup-user");
    const write = configPermissions.write("demo");
    core.permissions.grantUserPermission(user.id, configPermissions.read("demo"));
    core.permissions.grantUserPermission(user.id, write);
    core.permissions.attachPrincipal("plugin:demo", user.id);
    onValidate(async () => {
      await Promise.resolve();
      if (changed === "permission") core.permissions.revokeUserPermission(user.id, write);
      if (changed === "binding") core.permissions.detachPrincipal("plugin:demo");
      if (changed === "token") core.tokens.revoke(core.getRootCliToken());
    });
    onRun(async ({ setupConfig }) => { await setupConfig!.patch({ tokenSecret: "new-ref" }); });
    await expect(core.runPlugin("demo")).rejects.toThrow("Permission denied");
    expect(await readFile(path, "utf8")).toBe(initial);
  });
});

test("retained setup capabilities expire when run settles, including a patch awaiting validation", async () => {
  await withTempHome(async (home, start) => {
    const { path, onRun, onValidate } = await fixture(home);
    const core = await start({ log() {}, cliInvocation: true });
    const validating = Promise.withResolvers<void>();
    const finishValidation = Promise.withResolvers<void>();
    onValidate(async () => {
      validating.resolve();
      await finishValidation.promise;
    });
    let retained: PluginRunInvocation["setupConfig"];
    let pending: Promise<void> | undefined;
    onRun(async ({ setupConfig }) => {
      retained = setupConfig;
      pending = setupConfig!.patch({ tokenSecret: "late-ref" });
      await validating.promise;
      throw new Error("Setup canceled.");
    });
    try {
      await expect(core.runPlugin("demo")).rejects.toThrow("Setup canceled.");
      await expect(retained!.patch({ tokenSecret: "retained-ref" })).rejects.toThrow("invocation has ended");
      finishValidation.resolve();
      await expect(pending!).rejects.toThrow("invocation has ended");
      expect(await readFile(path, "utf8")).toBe(initial);
    } finally {
      finishValidation.resolve();
    }
  });
});
