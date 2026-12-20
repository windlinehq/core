import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configPermissions, type ConfigContext, type ConfigHandle } from "@windline/sdk";
import { startCore } from "../src/core";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const demoSchema = {
  type: "object",
  properties: {
    model: {
      type: "string",
      enum: ["small", "medium", "large"],
      "x-windline": { editable: true, live: true, contextual: true },
    },
    region: {
      type: "string",
      enum: ["east", "west", "north"],
      "x-windline": { editable: true, live: true, contextual: true },
    },
    selection: {
      type: "object",
      properties: { provider: { type: "string" }, model: { type: "string" } },
      additionalProperties: false,
      "x-windline": { editable: true, live: true, contextual: true },
    },
    restartOnly: {
      type: "string",
      "x-windline": { editable: true, contextual: true },
    },
    locked: {
      type: "string",
      "x-windline": { live: true, contextual: true },
    },
    notContextual: {
      type: "string",
      "x-windline": { editable: true, live: true },
    },
    password: {
      type: "string",
      writeOnly: true,
      "x-windline": { editable: true, live: true, contextual: true },
    },
    apiKey: {
      type: "string",
      "x-windline": { editable: true, live: true, contextual: true },
    },
  },
  additionalProperties: false,
};

const auxSchema = {
  type: "object",
  properties: {
    label: {
      type: "string",
      enum: ["global", "changed", "local"],
      "x-windline": { editable: true, live: true, contextual: true },
    },
  },
  additionalProperties: false,
};

const demoSource = `
  export let config;
  export default {
    init(context) { config = context.config; },
    scopes: {
      "example@1": {
        read() { return config.get(); },
      },
    },
  };
`;

const clientSource = `
  export let config;
  export let readDownstream;
  export default {
    init(context) {
      config = context.config;
      const downstream = context.scope("example@1");
      readDownstream = () => downstream.call("read");
    },
  };
`;

const auxSource = `
  export let config;
  export default { init(context) { config = context.config; } };
`;

async function setup(home: string) {
  const demoPath = await writePlugin(home, "demo", {
    provides: ["example@1"],
    config: demoSchema,
  }, demoSource);
  const clientPath = await writePlugin(home, "client", { require: ["example@1"] }, clientSource);
  const auxPath = await writePlugin(home, "aux", { config: auxSchema }, auxSource);
  await writeFile(join(home, "config.toml"), [
    "[demo]",
    'model = "small"',
    'region = "east"',
    'selection = { provider = "global", model = "small" }',
    'restartOnly = "restart-value"',
    'locked = "locked-value"',
    'notContextual = "global-only"',
    'password = "private-value"',
    'apiKey = "private-key"',
    "[aux]",
    'label = "global"',
    "",
  ].join("\n"));
  const core = await startCore({ home, log() {} });
  return { core, demoPath, clientPath, auxPath };
}

function grantOverrides(core: Awaited<ReturnType<typeof startCore>>, ...plugins: string[]) {
  const owner = core.permissions.createUser("context-owner");
  core.permissions.attachPrincipal("plugin:client", owner.id);
  for (const plugin of plugins) {
    core.permissions.grantUserPermission(owner.id, configPermissions.override(plugin));
  }
  return owner;
}

test("effective config snapshots are frozen and explain contextual and global values", async () => {
  await withTempHome(async home => {
    const { core, demoPath } = await setup(home);
    try {
      expect(core.rejected).toEqual([]);
      const demo = await loadPlugin(demoPath);
      const config = demo.config as ConfigHandle;
      const headings = await config.list(core.getRootCliToken(), { includeTitles: true, contextualOnly: true });
      expect(headings.map(item => item.plugin)).toEqual(["aux", "demo"]);
      const global = config.get();
      expect(global).toEqual({
        model: "small",
        region: "east",
        selection: { provider: "global", model: "small" },
        restartOnly: "restart-value",
        locked: "locked-value",
        notContextual: "global-only",
        password: "private-value",
        apiKey: "private-key",
      });
      expect(Object.isFrozen(global)).toBe(true);
      expect(Object.isFrozen(global.selection)).toBe(true);
      expect(config.explain("model")).toEqual({ value: "small" });

      const context = await config.createContext({ id: "self-preview", title: "Self preview" });
      expect(context.owner).toBe("demo");
      expect(context.id).toBe("self-preview");
      expect(context.title).toBe("Self preview");
      expect(context.persistent).toBe(false);
      expect(context.revision).toBe(0);
      expect(context.overrides).toEqual({});

      await context.patch("demo", { model: "large", region: "west" }, context.revision);
      expect(context.revision).toBe(1);
      expect(context.overrides).toEqual({ demo: { model: "large", region: "west" } });
      expect(Object.isFrozen(context.overrides)).toBe(true);
      expect(Object.isFrozen(context.overrides.demo)).toBe(true);

      await config.run([context], async () => {
        expect(config.get()).toEqual({ ...global, model: "large", region: "west" });
        expect(Object.isFrozen(config.get())).toBe(true);
        expect(config.explain("model")).toEqual({
          value: "large",
          source: { owner: "demo", id: "self-preview", title: "Self preview" },
        });
        expect(config.explain("region")).toEqual({
          value: "west",
          source: { owner: "demo", id: "self-preview", title: "Self preview" },
        });
        expect(config.explain("restartOnly")).toEqual({ value: "restart-value" });
      });
      expect(config.get()).toEqual(global);
      expect(config.explain("model")).toEqual({ value: "small" });

      await context.patch("demo", { region: null }, context.revision);
      expect(context.overrides.demo).toEqual({ model: "large" });
      await config.run([context], async () => {
        expect(config.get().region).toBe("east");
        expect(config.explain("region")).toEqual({ value: "east" });
      });
      const revision = context.revision;
      await expect(context.patch("demo", { model: "unknown" }, revision)).rejects.toThrow();
      expect(context.revision).toBe(revision);
      expect(context.overrides.demo).toEqual({ model: "large" });
      await expect(context.patch("demo", { model: "medium" }, revision - 1)).rejects.toThrow();
      expect(context.revision).toBe(revision);

      await context.delete();
      await expect(config.run([context], async () => "unreachable")).rejects.toThrow();
      expect(await config.getContext("self-preview")).toBeUndefined();
    } finally {
      await core.stop();
    }
  });
});

test("context layers nest, replace whole fields, and propagate through downstream plugin calls", async () => {
  await withTempHome(async home => {
    const { core, demoPath, clientPath } = await setup(home);
    try {
      expect(core.rejected).toEqual([]);
      grantOverrides(core, "demo");
      const demo = await loadPlugin(demoPath);
      const client = await loadPlugin(clientPath);
      const targetConfig = demo.config as ConfigHandle;
      const ownerConfig = client.config as ConfigHandle;
      const first = await ownerConfig.createContext({ id: "outer", title: "Outer" });
      const second = await ownerConfig.createContext({ id: "inner", title: "Inner" });
      await first.patch("demo", {
        selection: { provider: "first", model: "large" },
        region: "west",
      });
      await second.patch("demo", { selection: { provider: "second" } });

      await ownerConfig.run([first], async () => {
        const outer = targetConfig.get();
        expect(outer.selection).toEqual({ provider: "first", model: "large" });
        expect((await client.readDownstream()).selection).toEqual({ provider: "first", model: "large" });
        await expect(ownerConfig.run([second], async () => {
          expect(targetConfig.get().selection).toEqual({ provider: "second" });
          expect(targetConfig.get().region).toBe("west");
          expect(targetConfig.explain("selection").source).toEqual({ owner: "client", id: "inner", title: "Inner" });
          expect(targetConfig.explain("region").source).toEqual({ owner: "client", id: "outer", title: "Outer" });
          expect((await client.readDownstream()).selection).toEqual({ provider: "second" });
          expect((await client.readDownstream()).region).toBe("west");
          throw new Error("inner failure");
        })).rejects.toThrow("inner failure");
        expect(targetConfig.get().selection).toEqual({ provider: "first", model: "large" });
        expect(targetConfig.get().region).toBe("west");
        expect(outer.selection).toEqual({ provider: "first", model: "large" });
      });
      expect(targetConfig.get().selection).toEqual({ provider: "global", model: "small" });
      expect(targetConfig.get().region).toBe("east");

      await expect(ownerConfig.run([first], async () => {
        expect(targetConfig.get().region).toBe("west");
        throw new Error("outer failure");
      })).rejects.toThrow("outer failure");
      expect(targetConfig.get().region).toBe("east");
    } finally {
      await core.stop();
    }
  });
});

test("overlapping async runs keep isolated snapshots across async and downstream work", async () => {
  await withTempHome(async home => {
    const { core, demoPath, clientPath } = await setup(home);
    try {
      expect(core.rejected).toEqual([]);
      grantOverrides(core, "demo");
      const demo = await loadPlugin(demoPath);
      const client = await loadPlugin(clientPath);
      const targetConfig = demo.config as ConfigHandle;
      const ownerConfig = client.config as ConfigHandle;
      const first = await ownerConfig.createContext({ id: "async-first" });
      const second = await ownerConfig.createContext({ id: "async-second" });
      await first.patch("demo", { model: "large" });
      await second.patch("demo", { model: "medium" });

      const enteredFirst = Promise.withResolvers<void>();
      const enteredSecond = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      const releaseSecond = Promise.withResolvers<void>();
      const run = (context: ConfigContext, entered: PromiseWithResolvers<void>, release: PromiseWithResolvers<void>) =>
        ownerConfig.run([context], async () => {
          const before = targetConfig.get().model;
          entered.resolve();
          await release.promise;
          await Promise.resolve();
          return { before, after: targetConfig.get().model, downstream: (await client.readDownstream()).model };
        });

      const firstRun = run(first, enteredFirst, releaseFirst);
      const secondRun = run(second, enteredSecond, releaseSecond);
      await Promise.all([enteredFirst.promise, enteredSecond.promise]);
      releaseSecond.resolve();
      releaseFirst.resolve();
      await expect(firstRun).resolves.toEqual({ before: "large", after: "large", downstream: "large" });
      await expect(secondRun).resolves.toEqual({ before: "medium", after: "medium", downstream: "medium" });
      expect(targetConfig.get().model).toBe("small");
    } finally {
      await core.stop();
    }
  });
});

test("run snapshots every plugin config while global values change", async () => {
  await withTempHome(async home => {
    const { core, demoPath, clientPath, auxPath } = await setup(home);
    try {
      expect(core.rejected).toEqual([]);
      grantOverrides(core, "demo", "aux");
      const demo = await loadPlugin(demoPath);
      const aux = await loadPlugin(auxPath);
      const client = await loadPlugin(clientPath);
      const targetConfig = demo.config as ConfigHandle;
      const auxConfig = aux.config as ConfigHandle;
      const ownerConfig = client.config as ConfigHandle;
      const context = await ownerConfig.createContext({ id: "snapshot", title: "Snapshot" });
      await context.patch("demo", { region: "west" });

      const entered = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const running = ownerConfig.run([context], async () => {
        const demoBefore = targetConfig.get();
        const auxBefore = auxConfig.get();
        expect(targetConfig.explain("region").source).toEqual({ owner: "client", id: "snapshot", title: "Snapshot" });
        expect(auxConfig.explain("label")).toEqual({ value: "global" });
        entered.resolve();
        await proceed.promise;
        return {
          demoBefore,
          auxBefore,
          demoAfter: targetConfig.get(),
          auxAfter: auxConfig.get(),
        };
      });
      await entered.promise;

      const token = core.getRootCliToken();
      const demoDescription = await targetConfig.describe(token, "demo");
      const auxDescription = await auxConfig.describe(token, "aux");
      await targetConfig.patch(token, "demo", demoDescription.revision, { model: "medium" });
      await auxConfig.patch(token, "aux", auxDescription.revision, { label: "changed" });
      proceed.resolve();

      const snapshots = await running;
      expect(snapshots.demoAfter).toEqual(snapshots.demoBefore);
      expect(snapshots.auxAfter).toEqual(snapshots.auxBefore);
      expect(snapshots.demoAfter.model).toBe("small");
      expect(snapshots.demoAfter.region).toBe("west");
      expect(snapshots.auxAfter.label).toBe("global");
      expect(targetConfig.get().model).toBe("medium");
      expect(auxConfig.get().label).toBe("changed");
    } finally {
      await core.stop();
    }
  });
});

test("only safe contextual fields can be overridden and cross-plugin access is owner-authorized", async () => {
  await withTempHome(async home => {
    const { core, demoPath, clientPath } = await setup(home);
    try {
      expect(core.rejected).toEqual([]);
      expect(configPermissions.override("demo")).toBe("config.plugins.demo.override");
      const demo = await loadPlugin(demoPath);
      const client = await loadPlugin(clientPath);
      const targetConfig = demo.config as ConfigHandle;
      const ownerConfig = client.config as ConfigHandle;
      const context = await ownerConfig.createContext({ id: "authorization" });

      await expect(context.patch("demo", { model: "large" })).rejects.toThrow(/denied|permission/i);
      const forged = {
        owner: "client",
        id: "forged",
        title: "Forged",
        persistent: false,
        revision: 0,
        overrides: {},
        patch: async () => {},
        delete: async () => {},
      } as ConfigContext;
      await expect(ownerConfig.run([forged], async () => "unreachable")).rejects.toThrow();
      expect(await targetConfig.getContext(context.id)).toBeUndefined();

      const principal = grantOverrides(core, "demo");
      await context.patch("demo", { model: "large" });
      core.permissions.revokeUserPermission(principal.id, configPermissions.override("demo"));
      let ran = false;
      await expect(ownerConfig.run([context], async () => { ran = true; })).rejects.toThrow(/denied|permission/i);
      expect(ran).toBe(false);

      core.permissions.grantUserPermission(principal.id, configPermissions.override("demo"));
      await expect(targetConfig.run([context], async () => "unreachable")).rejects.toThrow();
      await ownerConfig.run([context], async () => expect(targetConfig.get().model).toBe("large"));

      const self = await targetConfig.createContext({ id: "self" });
      await self.patch("demo", { model: "medium" });
      await targetConfig.run([self], async () => expect(targetConfig.get().model).toBe("medium"));

      for (const field of ["restartOnly", "locked", "notContextual", "password", "apiKey"]) {
        await expect(self.patch("demo", { [field]: "blocked" })).rejects.toThrow();
      }
      expect(self.overrides).toEqual({ demo: { model: "medium" } });
    } finally {
      await core.stop();
    }
  });
});

test("persistent contexts reopen by owner and ID after a core restart", async () => {
  await withTempHome(async home => {
    const first = await setup(home);
    let core = first.core;
    try {
      expect(core.rejected).toEqual([]);
      grantOverrides(core, "demo");
      let client = await loadPlugin(first.clientPath);
      let ownerConfig = client.config as ConfigHandle;
      const persistent = await ownerConfig.createContext({ id: "saved-job", title: "Saved job", persistent: true });
      const ephemeral = await ownerConfig.createContext({ id: "temporary" });
      await persistent.patch("demo", { model: "large" });
      const revision = persistent.revision;
      await core.stop();

      const restarted = await startCore({ home, log() {} });
      core = restarted;
      try {
        expect(core.rejected).toEqual([]);
        client = await loadPlugin(first.clientPath);
        ownerConfig = client.config as ConfigHandle;
        const reopened = await ownerConfig.getContext("saved-job");
        expect(reopened).toBeDefined();
        expect(reopened?.owner).toBe("client");
        expect(reopened?.id).toBe("saved-job");
        expect(reopened?.title).toBe("Saved job");
        expect(reopened?.persistent).toBe(true);
        expect(reopened?.revision).toBe(revision);
        expect(reopened?.overrides).toEqual({ demo: { model: "large" } });
        expect(await ownerConfig.getContext("temporary")).toBeUndefined();

        const demo = await loadPlugin(first.demoPath);
        const targetConfig = demo.config as ConfigHandle;
        expect(await targetConfig.getContext("saved-job")).toBeUndefined();
        await ownerConfig.run([reopened!], async () => expect(targetConfig.get().model).toBe("large"));
        await reopened!.delete();
        expect(await ownerConfig.getContext("saved-job")).toBeUndefined();
      } finally {
        if (core === restarted) await restarted.stop();
      }
    } finally {
      if (core === first.core) await first.core.stop();
    }
  });
});
