import { expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { configPermissions, type ConfigHandle } from "@windline/sdk";
import { startCore } from "../src/core";
import { loadPlugin, withTempHome, writePlugin } from "./plugin-fixtures";

const schema = {
  type: "object",
  properties: {
    limit: { type: "integer", "x-windline": { editable: true, live: true } },
    ceiling: { type: "integer", "x-windline": { editable: true } },
    binary: { type: "string" },
  },
  additionalProperties: false,
};

const source = `
  export let calls = 0;
  let pending;
  export function pause(stage) {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    pending = { stage, entered, resume };
    return { entered: entered.promise, resume: resume.resolve };
  }
  async function checkpoint(stage) {
    if (pending?.stage !== stage) return;
    const {entered, resume} = pending;
    pending = undefined;
    entered.resolve();
    await resume.promise;
  }
  export let config;
  export default {
    init(ctx) { config = ctx.config; },
    config: {
      async validate(values) {
        await checkpoint("validate");
        if (values.limit > values.ceiling) throw new Error("Above ceiling");
      },
      async describe() {
        await checkpoint("describe");
        return { actions: [{ id: "refresh", title: "Refresh" }] };
      },
      action() { calls++; }
    }
  };
`;

for (const operation of ["patch", "action"] as const) {
  test(`a permission revoked during async ${operation} checks prevents dispatch`, async () => {
    await withTempHome(async home => {
      const plugin = await writePlugin(home, "demo", { config: schema }, source);
      const client = await writePlugin(home, "client", {}, `
        export let api;
        export default { init(context) { api = context.config; } };
      `);
      const core = await startCore({ home });
      try {
        expect(core.rejected).toEqual([]);
        const { permissions, tokens } = core;
        const user = permissions.createUser("reader");
        const grant = operation === "patch" ? configPermissions.write("demo") : configPermissions.action("demo", "refresh");
        permissions.grantUserPermission(user.id, configPermissions.read("demo"));
        permissions.grantUserPermission(user.id, grant);
        const { token } = tokens.mint({ userId: user.id });
        const api: ConfigHandle = (await loadPlugin(client)).api;
        const target = await loadPlugin(plugin);
        const { revision } = await api.describe(token, "demo");
        const gate = target.pause(operation === "patch" ? "validate" : "describe");
        const attempt = operation === "patch" ? api.patch(token, "demo", revision, { limit: 2 })
          : api.action(token, "demo", revision, "refresh");
        await gate.entered;
        permissions.revokeUserPermission(user.id, grant);
        gate.resume();
        await expect(attempt).rejects.toThrow(/denied/i);
        expect(target.calls).toBe(0);
        expect(await readFile(join(home, "config.toml"), "utf8")).toBe("");
      } finally {
        await core.stop();
      }
    });
  });
}

test("config actions have their own grants, independent of field writes", async () => {
  await withTempHome(async home => {
    const plugin = await writePlugin(home, "demo", { config: schema }, source);
    const core = await startCore({ home });
    try {
      const { permissions, tokens } = core;
      const user = permissions.createUser("operator");
      permissions.grantUserPermission(user.id, configPermissions.read("demo"));
      const { token } = tokens.mint({ userId: user.id });
      const target = await loadPlugin(plugin);
      const api: ConfigHandle = target.config;
      const readOnly = await api.describe(token, "demo");
      expect(readOnly.actions ?? []).toEqual([]);
      await expect(api.action(token, "demo", readOnly.revision, "refresh")).rejects.toThrow(/denied/i);
      permissions.grantUserPermission(user.id, configPermissions.action("demo", "refresh"));
      const canRefresh = await api.describe(token, "demo");
      expect(canRefresh.writable).toBe(false);
      expect(canRefresh.actions?.map(a => a.id)).toEqual(["refresh"]);
      await expect(api.patch(token, "demo", canRefresh.revision, { limit: 1 })).rejects.toThrow(/denied/i);
      await api.action(token, "demo", canRefresh.revision, "refresh");
      expect(target.calls).toBe(1);
    } finally {
      await core.stop();
    }
  });
});

test("a synchronous description failure cannot expose private config to a client", async () => {
  await withTempHome(async home => {
    const plugin = await writePlugin(home, "demo", { config: schema }, `
      export let api;
      export default {
        init(ctx) { api = ctx.config; },
        config: { describe({ values }) { throw new Error(values.binary); } }
      };
    `);
    await writeFile(join(home, "config.toml"), "[demo]\nbinary = 'private-path'\n");
    const core = await startCore({ home });
    try {
      const api: ConfigHandle = (await loadPlugin(plugin)).api;
      await expect(api.describe(core.getRootCliToken(), "demo")).rejects.toThrow("Cannot describe plugin configuration.");
    } finally {
      await core.stop();
    }
  });
});

test("client discovery keeps token budgets and secret references but omits private fields and empty pages", async () => {
  await withTempHome(async home => {
    const visible = { "x-windline": { editable: true } };
    const plugin = await writePlugin(home, "demo", { config: { type: "object", properties: {
      bytesPerToken: { type: "number", ...visible },
      handoffTokenCap: { type: "integer", ...visible },
      apiKeySecret: { type: "string", pattern: "^secret:", ...visible },
      providerApiKey: { type: "string", ...visible },
      accessToken: { type: "string", ...visible },
    } } }, source);
    await writePlugin(home, "private", { config: { type: "object", properties: { host: { type: "string" } } } });
    const core = await startCore({ home });
    try {
      const api: ConfigHandle = (await loadPlugin(plugin)).config;
      const token = core.getRootCliToken();
      await expect(api.list("invalid-token")).rejects.toThrow(/denied/i);
      expect(await api.list(token)).toEqual(["demo"]);
      const description = await api.describe(token, "demo");
      expect(Object.keys(description.schema.properties ?? {}).sort()).toEqual(["apiKeySecret", "bytesPerToken", "handoffTokenCap"]);
    } finally {
      await core.stop();
    }
  });
});

test("write-only action inputs retain private validation constraints without exposing their values", async () => {
  await withTempHome(async home => {
    const plugin = await writePlugin(home, "demo", {}, `
      export let api, calls = 0;
      export default {
        init(ctx) { api = ctx.config; },
        config: {
          describe() {
            return { actions: [{ id: "connect", title: "Connect", input: {
              type: "object", required: ["key"],
              properties: { key: { type: "string", writeOnly: true, enum: ["test-canary"], examples: ["test-canary"] } }
            }}] };
          },
          action() { calls++; }
        }
      };
    `);
    const core = await startCore({ home });
    try {
      const target = await loadPlugin(plugin);
      const api: ConfigHandle = target.api;
      const token = core.getRootCliToken();
      expect(await api.list(token)).toEqual(["demo"]);
      const description = await api.describe(token, "demo");
      expect(JSON.stringify(description)).not.toContain("test-canary");
      await expect(api.action(token, "demo", description.revision, "connect", { key: "wrong" })).rejects.toThrow();
      expect(target.calls).toBe(0);
      const updated = await api.action(token, "demo", description.revision, "connect", { key: "test-canary" });
      expect(target.calls).toBe(1);
      expect(JSON.stringify(updated)).not.toContain("test-canary");
      expect(await readFile(join(home, "config.toml"), "utf8")).toBe("");
    } finally {
      await core.stop();
    }
  });
});

test("a mixed live and restart patch cannot activate an invalid combination", async () => {
  await withTempHome(async home => {
    const plugin = await writePlugin(home, "demo", { config: schema }, source);
    const path = join(home, "config.toml");
    await writeFile(path, "[demo]\nlimit = 1\nceiling = 2\n");
    const core = await startCore({ home });
    try {
      const api: ConfigHandle = (await loadPlugin(plugin)).config;
      const token = core.getRootCliToken();
      const { revision } = await api.describe(token, "demo");
      // Valid on restart, invalid if applied piecemeal to the running instance.
      await expect(api.patch(token, "demo", revision, { limit: 4, ceiling: 5 })).rejects.toThrow();
      expect(api.get()).toEqual({ limit: 1, ceiling: 2 });
      expect(await readFile(path, "utf8")).toBe("[demo]\nlimit = 1\nceiling = 2\n");
    } finally {
      await core.stop();
    }
  });
});

test("restart-only writes notify open clients while private fields stay out of their descriptions", async () => {
  await withTempHome(async home => {
    const plugin = await writePlugin(home, "demo", { config: schema }, source);
    const path = join(home, "config.toml");
    await writeFile(path, "[demo]\nlimit = 1\nceiling = 2\nbinary = 'original'\n");
    const core = await startCore({ home });
    try {
      const api: ConfigHandle = (await loadPlugin(plugin)).config;
      const token = core.getRootCliToken();
      const old = api.get();
      const invalidations: string[] = [];
      const off = api.onInvalidate(name => { invalidations.push(name); });
      const { revision } = await api.describe(token, "demo");
      const changed = await api.patch(token, "demo", revision, { ceiling: 5 });
      expect(changed.restartPending).toEqual(["ceiling"]);
      expect(changed.values).toEqual({ limit: 1, ceiling: 5 });
      expect(invalidations).toEqual(["demo"]);
      off();
      expect(api.get()).toEqual(old);
      await writeFile(path, "[demo]\nlimit = 2\nceiling = 5\nbinary = 'private'\n");
      for (let i = 0; i < 100 && api.get().limit !== 2; i++) await Bun.sleep(20);
      expect(api.get()).toEqual({ limit: 2, ceiling: 2, binary: "original" });
      const result = await api.describe(token, "demo");
      expect(result.restartPending).toEqual(["ceiling"]);
      expect(JSON.stringify(result)).not.toMatch(/private|binary/);
      expect(invalidations).toEqual(["demo"]);
    } finally {
      await core.stop();
    }
  });
});

test("a status refresh raised by an action does not immediately stale its returned revision", async () => {
  await withTempHome(async home => {
    const plugin = await writePlugin(home, "demo", { config: schema }, `
      export let api;
      export default {
        init(ctx) { api = ctx.config; },
        config: {
          describe() { return { actions: [{ id: "refresh", title: "Refresh" }] }; },
          action() { api.invalidate(); },
        },
      };
    `);
    const core = await startCore({ home });
    try {
      const api: ConfigHandle = (await loadPlugin(plugin)).api;
      const token = core.getRootCliToken();
      const events: string[] = [];
      api.onInvalidate(name => { events.push(name); });
      const { revision } = await api.describe(token, "demo");
      const refreshed = await api.action(token, "demo", revision, "refresh");
      const edited = await api.patch(token, "demo", refreshed.revision, { limit: 3 });
      expect(edited.values.limit).toBe(3);
      expect(events).toEqual(["demo", "demo"]);
    } finally {
      await core.stop();
    }
  });
});

test("a file edit during asynchronous action discovery cancels the stale action", async () => {
  await withTempHome(async home => {
    const plugin = await writePlugin(home, "demo", { config: schema }, source);
    const core = await startCore({ home });
    try {
      const target = await loadPlugin(plugin);
      const api: ConfigHandle = target.config;
      const token = core.getRootCliToken();
      const { revision } = await api.describe(token, "demo");
      const gate = target.pause("describe");
      const action = api.action(token, "demo", revision, "refresh");
      await gate.entered;
      await writeFile(join(home, "config.toml"), "[demo]\nlimit = 4\n");
      gate.resume();
      await expect(action).rejects.toThrow(/stale/i);
      expect(target.calls).toBe(0);
      expect(api.get().limit).toBe(4);
    } finally {
      await core.stop();
    }
  });
});

test("file-only extra properties survive a live edit without appearing in the client schema", async () => {
  await withTempHome(async home => {
    const plugin = await writePlugin(home, "demo", { config: { ...schema, additionalProperties: true } }, source);
    await writeFile(join(home, "config.toml"), "[demo]\noperator = true\n");
    const core = await startCore({ home });
    try {
      const api: ConfigHandle = (await loadPlugin(plugin)).config;
      const token = core.getRootCliToken();
      const description = await api.describe(token, "demo");
      const updated = await api.patch(token, "demo", description.revision, { limit: 2 });
      expect(api.get()).toEqual({ operator: true, limit: 2 });
      expect(updated.values).toEqual({ limit: 2 });
      expect(JSON.stringify(updated)).not.toContain("operator");
    } finally {
      await core.stop();
    }
  });
});

test("a plugin cannot finish a write after its service grant is revoked during validation", async () => {
  await withTempHome(async (home, start) => {
    const directory = await writePlugin(home, "demo", { config: schema }, source);
    const { permissions } = await start();
    const user = permissions.createUser("service");
    permissions.attachPrincipal("plugin:demo", user.id);
    const grant = configPermissions.write("demo");
    permissions.grantUserPermission(user.id, grant);
    const plugin = await loadPlugin(directory);
    const gate = plugin.pause("validate");
    const attempt = plugin.config.set(["limit"], 2);
    await gate.entered;
    permissions.revokeUserPermission(user.id, grant);
    gate.resume();
    await expect(attempt).rejects.toThrow(/denied/i);
    expect(await readFile(join(home, "config.toml"), "utf8")).toBe("");
  });
});
