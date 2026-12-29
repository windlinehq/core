import { expect, test } from "bun:test";
import { rename, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { configPermissions, type ConfigHandle } from "@windline/sdk";
import { startCore } from "../src/core";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const schema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "Demo settings",
  type: "object",
  properties: {
    model: { $ref: "#/$defs/Model", "x-windline": { editable: true, live: true, options: "models" } },
    restart: { type: "string", "x-windline": { editable: true } },
    theme: { type: "string", default: "dark", "x-windline": { editable: true } },
    hidden: { type: "string" },
    password: { type: "string", writeOnly: true, "x-windline": { editable: true } },
    apiKey: { type: "string", "x-windline": { editable: true } },
  },
  $defs: {
    Model: { type: "string", enum: ["small", "medium", "large"] },
    Private: { type: "string", writeOnly: true },
  },
  additionalProperties: false,
};

const pluginSource = `
  export let config;
  export const changes = [];
  export const invalidations = [];
  export let actions = 0;
  export let received = "";
  export default {
    config: {
      validate(values) {
        if (values.model === "large" && values.restart === "blocked") throw new Error("Large model is blocked.");
      },
      describe({ values }) {
        return {
          options: { models: ["small", "medium", "large"].map(value => ({ value, label: value })) },
          actions: [{
            id: "rotate",
            title: "Rotate credential",
            confirmation: "Replace the current credential?",
            input: {
              type: "object",
              required: ["credential"],
              properties: { credential: { type: "string", writeOnly: true, default: "must-not-leak" } },
              additionalProperties: false,
            },
          }],
        };
      },
      async action({ id, input }) {
        if (id === "rotate") { actions++; received = input.credential; }
      },
    },
    init(context) {
      config = context.config;
      context.config.onChange((next, previous) => changes.push({ next, previous }));
      context.config.onInvalidate(plugin => invalidations.push(plugin));
    },
  };
`;

const clientSource = `
  export let config;
  export const invalidations = [];
  export default { init(context) {
    config = context.config;
    context.config.onInvalidate(plugin => invalidations.push(plugin));
  } };
`;

async function replaceFile(path: string, contents: string): Promise<void> {
  const temporary = `${path}.replacement`;
  await writeFile(temporary, contents);
  // A Windows reader can briefly prevent replacement while Core reloads the file.
  for (let retries = 0; ; retries++) {
    try {
      return await rename(temporary, path);
    } catch (error) {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM" || retries >= 5) throw error;
      await Bun.sleep(20 * (retries + 1));
    }
  }
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for config reload.");
    await Bun.sleep(10);
  }
}

async function setup(home: string) {
  const target = await writePlugin(home, "demo", { config: schema }, pluginSource);
  const client = await writePlugin(home, "client", {}, clientSource);
  const path = join(home, "config.toml");
  await writeFile(path, '[demo]\nmodel = "small"\nrestart = "initial"\nhidden = "private"\npassword = "do-not-return"\napiKey = "private-api-key"\n');
  const core = await startCore({ home, log() {} });
  return { core, target, client, path };
}

test("Core exposes only editable schema values and separates live from restart config", async () => {
  await withTempHome(async (home) => {
    const { core, target, client, path } = await setup(home);
    try {
      expect(core.rejected).toEqual([]);
      const targetModule = await loadPlugin(target);
      const clientModule = await loadPlugin(client);
      const api: ConfigHandle = clientModule.config;
      const token = core.getRootCliToken();
      const listed = await api.list(token);
      expect(listed).toEqual(["demo"]);
      expect(await api.list(token, { includeTitles: true })).toEqual([{ plugin: "demo", title: "Demo settings" }]);

      expect(await api.list(token, { includeTitles: true, contextualOnly: true })).toEqual([]);

      const description = await api.describe(token, "demo");
      expect(description.schema.properties).toEqual({
        model: { $ref: "#/$defs/Model", "x-windline": { editable: true, live: true, options: "models" } },
        restart: { type: "string", "x-windline": { editable: true } },
        theme: { type: "string", default: "dark", "x-windline": { editable: true } },
      });
      expect(description.schema.$defs).toEqual({ Model: { type: "string", enum: ["small", "medium", "large"] } });
      expect(description.values).toEqual({ model: "small", restart: "initial" });
      expect(description.actions?.map(({ id }) => id)).toEqual(["rotate"]);
      expect(JSON.stringify(description)).not.toContain("do-not-return");
      expect(JSON.stringify(description)).not.toContain("private-api-key");
      expect(JSON.stringify(description)).not.toContain("must-not-leak");

      const saved = await api.patch(token, "demo", description.revision, { model: "large", restart: "saved" });
      expect(saved.values).toEqual({ model: "large", restart: "saved" });
      expect(saved.restartPending).toEqual(["restart"]);
      expect(targetModule.config.get()).toEqual({ model: "large", restart: "initial", hidden: "private", password: "do-not-return", apiKey: "private-api-key" });
      expect(targetModule.changes).toHaveLength(1);
      expect(targetModule.invalidations).toContain("demo");
      expect(clientModule.invalidations).toContain("demo");
      expect(await readFile(path, "utf8")).toContain('restart = "saved"');

      const unchanged = await api.describe(token, "demo");
      await expect(api.patch(token, "demo", unchanged.revision, { model: "large", restart: "blocked" }))
        .rejects.toThrow("Large model is blocked.");
      expect(targetModule.config.get()).toEqual({ model: "large", restart: "initial", hidden: "private", password: "do-not-return", apiKey: "private-api-key" });
      expect(await readFile(path, "utf8")).toContain('restart = "saved"');
    } finally {
      await core.stop();
    }
  });
});

test("model choices expose frozen capabilities and validate picker metadata", async () => {
  await withTempHome(async home => {
    const target = await writePlugin(home, "demo", { config: schema }, `
      export let config;
      export const option = {
        value: { provider: "demo", model: "small" }, label: "Small",
        efforts: ["low", "high"], supportsFast: true, privateInfo: "ignored"
      };
      export default {
        init(context) { config = context.config; },
        config: { describe() { return { options: {
          models: [option], tools: [{ value: "files/read", label: "Read", provider: "files" }]
        } }; } }
      };
    `);
    const core = await startCore({ home, log() {} });
    try {
      const { config, option } = await loadPlugin(target);
      const describe = () => (config as ConfigHandle).describe(core.getRootCliToken(), "demo");
      const { options } = await describe();
      expect(options?.models).toEqual([{
        value: { provider: "demo", model: "small" }, label: "Small",
        efforts: ["low", "high"], supportsFast: true,
      }]);
      expect(options?.tools[0].provider).toBe("files");
      expect(Object.isFrozen(options?.models[0].efforts)).toBe(true);
      option.efforts.pop();
      expect(options?.models[0].efforts).toEqual(["low", "high"]);
      const valid = { ...option };
      for (const invalid of [{ efforts: ["unknown"] }, { efforts: ["low", "low"] }, { efforts: "high" },
        { supportsFast: 1 }, { provider: {} }]) {
        Object.assign(option, valid, invalid);
        await expect(describe()).rejects.toThrow("Cannot describe plugin configuration");
      }
    } finally {
      await core.stop();
    }
  });
});

test("manual atomic file replacement reloads live fields and invalid edits preserve the last good state", async () => {
  await withTempHome(async (home) => {
    const { core, target, path } = await setup(home);
    try {
      const targetModule = await loadPlugin(target);
      await replaceFile(path, '[demo]\nmodel = "large"\nrestart = "next"\nhidden = "private"\npassword = "secret"\n');
      await until(() => targetModule.config.get().model === "large");
      expect(targetModule.config.get().restart).toBe("initial");
      expect(targetModule.changes).toHaveLength(1);

      await replaceFile(path, '[demo]\nmodel = 42\nrestart = "invalid"\n');
      await Bun.sleep(100);
      expect(targetModule.config.get()).toEqual({ model: "large", restart: "initial", hidden: "private", password: "do-not-return", apiKey: "private-api-key" });

      await replaceFile(path, '[demo]\nmodel = "small"\nrestart = "last"\nhidden = "private"\npassword = "secret"\n');
      await until(() => targetModule.config.get().model === "small");
      expect(targetModule.config.get().restart).toBe("initial");
    } finally {
      await core.stop();
    }
  });
});

test("serialized edits reject stale revisions and preserve concurrent manual changes", async () => {
  await withTempHome(async (home) => {
    const { core, client, target, path } = await setup(home);
    try {
      const api: ConfigHandle = (await loadPlugin(client)).config;
      const targetModule = await loadPlugin(target);
      const token = core.getRootCliToken();
      const initial = await api.describe(token, "demo");
      const edits = await Promise.allSettled([
        api.patch(token, "demo", initial.revision, { model: "large" }),
        api.patch(token, "demo", initial.revision, { model: "medium" }),
      ]);
      expect(edits.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
      expect(edits.filter(({ status }) => status === "rejected")).toHaveLength(1);
      const current = await api.describe(token, "demo");
      await replaceFile(path, '[demo]\nmodel = "small"\nrestart = "external"\nhidden = "private"\npassword = "secret"\n');
      await expect(api.patch(token, "demo", current.revision, { model: "large" })).rejects.toThrow(/stale|invalid update/i);
      await until(() => targetModule.config.get().model === "small");
      expect(await readFile(path, "utf8")).toContain('restart = "external"');
    } finally {
      await core.stop();
    }
  });
});

test("config API checks user and calling principal permissions and gates actions", async () => {
  await withTempHome(async (home) => {
    const { core, client, target, path } = await setup(home);
    try {
      const api: ConfigHandle = (await loadPlugin(client)).config;
      const targetModule = await loadPlugin(target);
      const rootToken = core.getRootCliToken();
      const reader = core.permissions.createUser("reader");
      core.permissions.grantUserPermission(reader.id, configPermissions.read("demo"));
      const { token: readerToken } = core.tokens.mint({ userId: reader.id });
      await expect(api.patch(readerToken, "demo", 0, { model: "large" })).rejects.toThrow(/permission denied/i);

      const caller = core.permissions.createUser("caller");
      core.permissions.attachPrincipal("plugin:client", caller.id);
      expect(await api.list(rootToken, { includeTitles: true })).toEqual([]);
      await expect(api.describe(rootToken, "demo")).rejects.toThrow(/permission denied/i);
      core.permissions.grantUserPermission(caller.id, configPermissions.read("demo"));
      core.permissions.grantUserPermission(caller.id, configPermissions.write("demo"));
      core.permissions.grantUserPermission(caller.id, configPermissions.action("demo", "rotate"));

      const described = await api.describe(rootToken, "demo");
      await expect(api.action(rootToken, "demo", described.revision, "rotate", { credential: "transient-secret" }))
        .rejects.toThrow(/confirmation/i);
      await expect(api.action(rootToken, "demo", described.revision, "rotate", {}, true)).rejects.toThrow();
      expect(targetModule.actions).toBe(0);
      const result = await api.action(rootToken, "demo", described.revision, "rotate", { credential: "transient-secret" }, true);
      expect(targetModule.actions).toBe(1);
      expect(targetModule.received).toBe("transient-secret");
      expect(JSON.stringify(result)).not.toContain("transient-secret");
      expect(await readFile(path, "utf8")).not.toContain("transient-secret");
    } finally {
      await core.stop();
    }
  });
});

test("unload and stop release subscriptions and the file watcher", async () => {
  await withTempHome(async (home) => {
    const { core, target, client, path } = await setup(home);
    const targetModule = await loadPlugin(target);
    const clientModule = await loadPlugin(client);
    try {
      await core.unload("client");
      await replaceFile(path, '[demo]\nmodel = "large"\nrestart = "initial"\nhidden = "private"\npassword = "secret"\n');
      await until(() => targetModule.config.get().model === "large");
      expect(clientModule.invalidations).toEqual([]);
      expect(() => clientModule.config.get()).toThrow(/unloaded/i);
    } finally {
      await core.stop();
    }
    const afterStop = targetModule.changes.length;
    await replaceFile(path, '[demo]\nmodel = "small"\nrestart = "initial"\nhidden = "private"\npassword = "secret"\n');
    await Bun.sleep(100);
    expect(targetModule.changes).toHaveLength(afterStop);
    expect(() => targetModule.config.get()).toThrow("Core has stopped.");
  });
});
